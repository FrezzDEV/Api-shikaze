import * as cheerio from 'cheerio';
import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import { BROWSER_UA, fetchWithTimeout, makeProxyImageUrl, SourceError } from './utils.ts';

const BASE_URL = 'https://desu.uno';

function sanitizeId(rawId: string): string {
  const cleaned = rawId.replace(/[^0-9]/g, '');
  if (!cleaned) {
    throw new SourceError('Некорректный идентификатор манги Desu.uno', 400);
  }
  return cleaned;
}

export async function searchDesu(query: string): Promise<SearchItem[]> {
  const url = `${BASE_URL}/manga/search/?q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Desu.uno вернул ошибку (${res.status}). Попробуйте другой источник.`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const items: SearchItem[] = [];
  const seen = new Set<string>();

  $('li.AniMangaSearchCard').each((_, el) => {
    const linkEl = $(el).find('a.AniMangaSearchCard__link').first();
    const href = linkEl.attr('href') || '';
    const idMatch = href.match(/\.(\d+)\/?$/);
    if (!idMatch) return;

    const id = idMatch[1];
    if (seen.has(id)) return;
    seen.add(id);

    const title =
      $(el).find('.AniMangaSearchCard__title').text().trim() ||
      $(el).find('.AniMangaSearchCard__subtitle').text().trim() ||
      'Без названия';

    const rawCover = $(el).find('img.AniMangaSearchCard__cover').attr('src') || null;
    const coverUrl = rawCover?.startsWith('//')
      ? `https:${rawCover}`
      : rawCover?.startsWith('/')
      ? `${BASE_URL}${rawCover}`
      : rawCover;

    items.push({
      id,
      source: 'desu',
      title,
      coverUrl: makeProxyImageUrl(coverUrl, 'desu'),
    });
  });

  return items;
}

export async function getDesuChapters(rawId: string): Promise<ChapterItem[]> {
  const id = sanitizeId(rawId);
  const url = `${BASE_URL}/api/manga/${id}/chapters`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить главы с Desu.uno (${res.status}).`);
  }

  const data = (await res.json()) as {
    chapters?: Array<{
      id: number;
      volume?: string | number;
      number?: string | number;
      title?: string | null;
    }>;
  };

  const list = Array.isArray(data.chapters) ? data.chapters : [];
  return list.map((ch) => ({
    id: String(ch.id),
    volume: String(ch.volume ?? '1'),
    number: String(ch.number ?? '0'),
    title: ch.title?.trim() || '',
  }));
}

export async function getDesuPages(rawMangaId: string, rawChapterId: string): Promise<string[]> {
  const mangaId = sanitizeId(rawMangaId);
  const chapterId = sanitizeId(rawChapterId);
  const url = `${BASE_URL}/api/manga/${mangaId}/chapters/${chapterId}`;

  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить страницы главы с Desu.uno (${res.status}).`);
  }

  const data = (await res.json()) as {
    chapter?: {
      pages?: Array<{ url?: string }>;
    };
  };

  const pages = Array.isArray(data.chapter?.pages) ? data.chapter.pages : [];
  return pages
    .map((p) => (p.url ? makeProxyImageUrl(p.url, 'desu') : null))
    .filter((u): u is string => Boolean(u));
}
