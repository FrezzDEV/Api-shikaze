import * as cheerio from 'cheerio';
import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import {
  BROWSER_UA,
  fetchWithTimeout,
  makeProxyImageUrl,
  READMANGA_ALLOWED_HOSTS,
  SourceError,
  validateExternalUrl,
} from './utils.ts';

const SEARCH_BASE = 'https://b.zazaza.me';

function encodeId(url: string): string {
  return Buffer.from(url, 'utf8').toString('base64url');
}

function decodeAndValidateId(encoded: string): string {
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  } catch {
    throw new SourceError('Некорректный идентификатор ReadManga', 400);
  }
  const parsed = validateExternalUrl(decoded, READMANGA_ALLOWED_HOSTS);
  return parsed.toString();
}

export async function searchReadManga(query: string): Promise<SearchItem[]> {
  const url = `${SEARCH_BASE}/search/suggestion?query=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: `${SEARCH_BASE}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`ReadManga вернул ошибку (${res.status}). Попробуйте другой источник.`);
  }

  const data = (await res.json()) as {
    suggestions?: Array<{
      value?: string;
      link?: string;
      thumbnail?: string | null;
      elementId?: { type?: string };
    }>;
  };

  const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
  const items: SearchItem[] = [];

  for (const s of suggestions) {
    if (s.elementId?.type && s.elementId.type !== 'MANGA') continue;
    if (!s.link || !s.value) continue;

    const fullUrl = s.link.startsWith('http://') || s.link.startsWith('https://')
      ? s.link
      : `${SEARCH_BASE}${s.link.startsWith('/') ? '' : '/'}${s.link}`;

    try {
      const validated = validateExternalUrl(fullUrl, READMANGA_ALLOWED_HOSTS).toString();
      items.push({
        id: encodeId(validated),
        source: 'readmanga',
        title: s.value,
        coverUrl: makeProxyImageUrl(s.thumbnail, 'readmanga'),
      });
    } catch {
      // Skip links pointing outside allowed ReadManga mirrors
    }
  }

  return items;
}

export async function getReadMangaChapters(mangaId: string): Promise<ChapterItem[]> {
  const mangaUrl = decodeAndValidateId(mangaId);
  const res = await fetchWithTimeout(mangaUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось открыть страницу тайтла на ReadManga (${res.status}).`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const chapters: ChapterItem[] = [];
  const seen = new Set<string>();

  $('a.chapter-link').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;

    let chapUrl: string;
    try {
      const resolved = new URL(href, mangaUrl).toString();
      chapUrl = validateExternalUrl(resolved, READMANGA_ALLOWED_HOSTS).toString();
    } catch {
      return;
    }

    if (seen.has(chapUrl)) return;
    seen.add(chapUrl);

    const rawText = $(el).text().replace(/\s+/g, ' ').trim();
    const volMatch = chapUrl.match(/\/vol(\d+)\/([^/?#]+)/i);
    const volume = volMatch?.[1] || '1';
    const number = volMatch?.[2] || '';

    // Extract optional title after "Том X - Y " or similar
    const cleanedTitle = rawText
      .replace(/^.*?Глава\s+\d+(?:\.\d+)?\s*/i, '')
      .replace(/^[\d\s\-–—]+/, '')
      .trim();

    chapters.push({
      id: encodeId(chapUrl),
      volume,
      number: number || rawText,
      title: cleanedTitle && cleanedTitle !== rawText ? cleanedTitle : '',
    });
  });

  return chapters;
}

export async function getReadMangaPages(chapterId: string): Promise<string[]> {
  const baseChapUrl = decodeAndValidateId(chapterId);
  const chapUrl = baseChapUrl.includes('mtr=1')
    ? baseChapUrl
    : `${baseChapUrl}${baseChapUrl.includes('?') ? '&' : '?'}mtr=1`;

  const res = await fetchWithTimeout(chapUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: baseChapUrl,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить главу с ReadManga (${res.status}).`);
  }

  const html = await res.text();
  const match =
    html.match(/rm_h\.readerInit\s*\(\s*[^,]+,\s*(\[\[[\s\S]*?\]\])/) ||
    html.match(/rm_h\.init\s*\(\s*(\[\[[\s\S]*?\]\])/);

  if (!match) {
    if (html.includes('Для просмотра этого произведения') || html.includes('Запрещено')) {
      throw new SourceError('Доступ к этой главе ограничен на источнике ReadManga.', 403);
    }
    throw new SourceError('Не удалось извлечь страницы главы с ReadManga.');
  }

  const arrayBlock = match[1];
  const rowRegex = /\[\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]+)['"]/g;
  const rawUrls: string[] = [];
  let row: RegExpExecArray | null;

  while ((row = rowRegex.exec(arrayBlock)) !== null) {
    const server1 = row[1];
    const server2 = row[2];
    const path = row[3];
    const host = server1 || server2;
    if (!host && path.startsWith('/static/deleted')) {
      continue;
    }
    const full = host
      ? `${host.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
      : path;
    rawUrls.push(full);
  }

  if (rawUrls.length === 0) {
    throw new SourceError('Глава удалена по требованию правообладателя на ReadManga.', 404);
  }

  return rawUrls
    .map((u) => makeProxyImageUrl(u, 'readmanga'))
    .filter((u): u is string => Boolean(u));
}
