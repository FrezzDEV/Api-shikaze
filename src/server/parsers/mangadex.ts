import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import { fetchWithTimeout, makeProxyImageUrl, SourceError } from './utils.ts';

const API_BASE = 'https://api.mangadex.org';
export const MANGADEX_UA = 'MangaLentaParser/1.0';

function pickTitle(
  titleObj: Record<string, string> | undefined,
  altTitles: Array<Record<string, string>> | undefined
): string {
  const ruAlt = altTitles?.find((t) => t.ru)?.ru;
  if (titleObj?.ru) return titleObj.ru;
  if (ruAlt) return ruAlt;
  if (titleObj?.en) return titleObj.en;
  if (titleObj) {
    const first = Object.values(titleObj)[0];
    if (first) return first;
  }
  return 'Без названия';
}

export async function searchMangaDex(query: string): Promise<SearchItem[]> {
  const url = `${API_BASE}/manga?title=${encodeURIComponent(query)}&availableTranslatedLanguage[]=ru&limit=24&includes[]=cover_art`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': MANGADEX_UA,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    throw new SourceError(`MangaDex вернул ошибку (${res.status}). Попробуйте другой источник.`);
  }

  const json = (await res.json()) as {
    data?: Array<{
      id: string;
      attributes?: {
        title?: Record<string, string>;
        altTitles?: Array<Record<string, string>>;
      };
      relationships?: Array<{
        type: string;
        attributes?: { fileName?: string };
      }>;
    }>;
  };

  const items = Array.isArray(json.data) ? json.data : [];
  return items.map((item) => {
    const coverRel = item.relationships?.find((r) => r.type === 'cover_art');
    const fileName = coverRel?.attributes?.fileName;
    const rawCover = fileName
      ? `https://uploads.mangadex.org/covers/${item.id}/${fileName}.512.jpg`
      : null;

    return {
      id: item.id,
      source: 'mangadex' as const,
      title: pickTitle(item.attributes?.title, item.attributes?.altTitles),
      coverUrl: makeProxyImageUrl(rawCover, 'mangadex'),
    };
  });
}

export async function getMangaDexChapters(mangaId: string): Promise<ChapterItem[]> {
  const cleanId = mangaId.replace(/[^a-zA-Z0-9-]/g, '');
  if (!cleanId) {
    throw new SourceError('Некорректный идентификатор манги MangaDex', 400);
  }

  const chapters: ChapterItem[] = [];
  let offset = 0;
  const limit = 500;
  const maxRequests = 6;

  for (let i = 0; i < maxRequests; i++) {
    const url = `${API_BASE}/manga/${cleanId}/feed?translatedLanguage[]=ru&limit=${limit}&offset=${offset}&order[volume]=asc&order[chapter]=asc&contentRating[]=safe&contentRating[]=suggestive&contentRating[]=erotica`;
    const res = await fetchWithTimeout(url, {
      headers: {
        'User-Agent': MANGADEX_UA,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      if (chapters.length > 0) break;
      throw new SourceError(`Не удалось загрузить главы с MangaDex (${res.status}).`);
    }

    const json = (await res.json()) as {
      total?: number;
      data?: Array<{
        id: string;
        attributes?: {
          volume?: string | null;
          chapter?: string | null;
          title?: string | null;
          pages?: number;
          externalUrl?: string | null;
        };
      }>;
    };

    const list = Array.isArray(json.data) ? json.data : [];
    for (const ch of list) {
      if (ch.attributes?.externalUrl || (ch.attributes?.pages ?? 1) === 0) continue;
      chapters.push({
        id: ch.id,
        volume: ch.attributes?.volume || '1',
        number: ch.attributes?.chapter || '0',
        title: ch.attributes?.title?.trim() || '',
      });
    }

    offset += limit;
    if (list.length < limit || (json.total !== undefined && offset >= json.total)) {
      break;
    }
  }

  return chapters;
}

export async function getMangaDexPages(chapterId: string): Promise<string[]> {
  const cleanId = chapterId.replace(/[^a-zA-Z0-9-]/g, '');
  if (!cleanId) {
    throw new SourceError('Некорректный идентификатор главы MangaDex', 400);
  }

  const url = `${API_BASE}/at-home/server/${cleanId}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': MANGADEX_UA,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить страницы главы с MangaDex (${res.status}).`);
  }

  const json = (await res.json()) as {
    baseUrl?: string;
    chapter?: {
      hash?: string;
      data?: string[];
      dataSaver?: string[];
    };
  };

  const baseUrl = json.baseUrl?.replace(/\/+$/, '');
  const hash = json.chapter?.hash;
  const files = json.chapter?.data?.length ? json.chapter.data : json.chapter?.dataSaver || [];

  if (!baseUrl || !hash) return [];

  return files
    .map((file) => makeProxyImageUrl(`${baseUrl}/data/${hash}/${file}`, 'mangadex'))
    .filter((u): u is string => Boolean(u));
}
