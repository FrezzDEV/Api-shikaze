import * as cheerio from 'cheerio';
import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import { BROWSER_UA, fetchWithTimeout, makeProxyImageUrl, SourceError } from './utils.ts';

const BASE_URL = 'https://mangahub.ru';

function sanitizeSlug(rawSlug: string): string {
  const cleaned = rawSlug.replace(/^\/title\//, '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) {
    throw new SourceError('Некорректный идентификатор манги MangaHub', 400);
  }
  return cleaned;
}

function sanitizeChapterId(rawId: string): string {
  const cleaned = rawId.replace(/[^0-9]/g, '');
  if (!cleaned) {
    throw new SourceError('Некорректный идентификатор главы MangaHub', 400);
  }
  return cleaned;
}

export async function searchMangaHub(query: string): Promise<SearchItem[]> {
  const url = `${BASE_URL}/search?query=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`MangaHub вернул ошибку (${res.status}). Попробуйте другой источник.`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const items: SearchItem[] = [];
  const seen = new Set<string>();

  $('.item-slide, .comic-grid-item').each((_, el) => {
    const linkEl = $(el).find('a[href^="/title/"]').first();
    const href = linkEl.attr('href');
    if (!href) return;

    const slug = href.replace(/^\/title\//, '').split(/[/?#]/)[0];
    if (!slug || seen.has(slug)) return;
    seen.add(slug);

    const imgEl = $(el).find('img').first();
    const title =
      imgEl.attr('alt')?.trim() ||
      $(el).find('.comic-grid-name, .item-slide-title').text().trim() ||
      linkEl.text().trim() ||
      'Без названия';

    const rawCover = imgEl.attr('data-src') || imgEl.attr('src') || null;
    const coverUrl = rawCover?.startsWith('//')
      ? `https:${rawCover}`
      : rawCover?.startsWith('/')
      ? `${BASE_URL}${rawCover}`
      : rawCover;

    items.push({
      id: slug,
      source: 'mangahub',
      title,
      coverUrl: makeProxyImageUrl(coverUrl, 'mangahub'),
    });
  });

  return items;
}

export async function getMangaHubChapters(rawSlug: string): Promise<ChapterItem[]> {
  const slug = sanitizeSlug(rawSlug);
  const url = `${BASE_URL}/title/${encodeURIComponent(slug)}/chapters`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}/title/${encodeURIComponent(slug)}`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить главы с MangaHub (${res.status}).`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const chapters: ChapterItem[] = [];
  const seen = new Set<string>();

  $('a.text-reset[href^="/read/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const match = href.match(/^\/read\/(\d+)/);
    if (!match) return;

    const id = match[1];
    if (seen.has(id)) return;
    seen.add(id);

    const text = $(el).text().replace(/\s+/g, ' ').trim();
    const parsed = text.match(/Том\s+(\d+(?:\.\d+)?)\.\s*Глава\s+(\d+(?:\.\d+)?)\s*(?:-\s*(.*))?/i);

    if (parsed) {
      chapters.push({
        id,
        volume: parsed[1],
        number: parsed[2],
        title: parsed[3]?.trim() || '',
      });
    } else {
      const numOnly = text.match(/Глава\s+(\d+(?:\.\d+)?)\s*(?:-\s*(.*))?/i);
      chapters.push({
        id,
        volume: '1',
        number: numOnly?.[1] || text,
        title: numOnly?.[2]?.trim() || '',
      });
    }
  });

  return chapters;
}

export async function getMangaHubPages(rawChapterId: string): Promise<string[]> {
  const chapterId = sanitizeChapterId(rawChapterId);
  const url = `${BASE_URL}/read/${chapterId}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить страницы главы с MangaHub (${res.status}).`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const urls: string[] = [];
  const seen = new Set<string>();

  $('img').each((_, el) => {
    const raw = $(el).attr('data-src') || $(el).attr('src') || '';
    if (!raw.includes('/uploads/media/scan/')) return;
    const normalized = raw.startsWith('//')
      ? `https:${raw}`
      : raw.startsWith('/')
      ? `${BASE_URL}${raw}`
      : raw;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    const proxied = makeProxyImageUrl(normalized, 'mangahub');
    if (proxied) urls.push(proxied);
  });

  return urls;
}
