import * as cheerio from 'cheerio';
import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import { BROWSER_UA, fetchWithTimeout, makeProxyImageUrl, SourceError } from './utils.ts';

const BASE_URL = 'https://mangapoisk.me';

function sanitizeSlug(rawSlug: string): string {
  const cleaned = rawSlug.replace(/^\/manga\//, '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) {
    throw new SourceError('Некорректный идентификатор тайтла MangaPoisk', 400);
  }
  return cleaned;
}

export async function searchMangaPoisk(query: string): Promise<SearchItem[]> {
  const url = `${BASE_URL}/search?q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`MangaPoisk вернул ошибку (${res.status}). Попробуйте другой источник.`);
  }

  const html = await res.text();
  const $ = cheerio.load(html);
  const items: SearchItem[] = [];
  const seen = new Set<string>();

  $('article.flex-item').each((_, el) => {
    const linkEl = $(el).find('a[href^="/manga/"]').first();
    const href = linkEl.attr('href');
    if (!href) return;

    const slug = href.replace(/^\/manga\//, '').split(/[/?#]/)[0];
    if (!slug || seen.has(slug)) return;
    seen.add(slug);

    const title =
      $(el).find('h2.entry-title').text().trim() ||
      linkEl.attr('title')?.trim() ||
      'Без названия';

    const imgEl = $(el).find('img').first();
    const rawCover = imgEl.attr('data-src') || imgEl.attr('src') || null;
    const coverUrl = rawCover?.startsWith('//')
      ? `https:${rawCover}`
      : rawCover?.startsWith('/')
      ? `${BASE_URL}${rawCover}`
      : rawCover;

    items.push({
      id: slug,
      source: 'mangapoisk',
      title,
      coverUrl: makeProxyImageUrl(coverUrl, 'mangapoisk'),
    });
  });

  return items;
}

function parseChaptersFromHtml(html: string, chapters: ChapterItem[], seen: Set<string>) {
  const $ = cheerio.load(html);
  $('li.chapter-item a[href*="/chapter/"]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    const chapterPath = href.split('?')[0];
    if (seen.has(chapterPath)) return;
    seen.add(chapterPath);

    const spanText = $(el).find('span.chapter-title').text().replace(/\s+/g, ' ').trim();
    const fullText = $(el).text().replace(/\s+/g, ' ').trim();
    const extraTitle = fullText.replace(spanText, '').trim();

    const volMatch = spanText.match(/Том\s+(\d+(?:\.\d+)?)/i);
    const numMatch = spanText.match(/Глава\s+(\d+(?:\.\d+)?)/i);
    const slugMatch = chapterPath.match(/\/chapter\/(\d+)-([^/_]+)/);

    const volume = volMatch?.[1] || slugMatch?.[1] || '1';
    const number = numMatch?.[1] || slugMatch?.[2] || spanText;

    chapters.push({
      id: Buffer.from(chapterPath, 'utf8').toString('base64url'),
      volume,
      number,
      title: extraTitle,
    });
  });
}

export async function getMangaPoiskChapters(rawSlug: string): Promise<ChapterItem[]> {
  const slug = sanitizeSlug(rawSlug);
  const firstUrl = `${BASE_URL}/manga/${encodeURIComponent(slug)}/chaptersList`;
  const firstRes = await fetchWithTimeout(firstUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: `${BASE_URL}/manga/${encodeURIComponent(slug)}`,
    },
  });

  if (!firstRes.ok) {
    throw new SourceError(`Не удалось загрузить главы с MangaPoisk (${firstRes.status}).`);
  }

  const firstHtml = await firstRes.text();
  const chapters: ChapterItem[] = [];
  const seen = new Set<string>();
  parseChaptersFromHtml(firstHtml, chapters, seen);

  // Detect pagination pages (?infinite=1&page=N)
  const $ = cheerio.load(firstHtml);
  let maxPage = 1;
  $('a.page-link').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/[?&]page=(\d+)/);
    if (m) {
      const n = Number(m[1]);
      if (n > maxPage) maxPage = n;
    }
  });

  const cappedPages = Math.min(maxPage, 100);
  const batchSize = 6;
  for (let start = 2; start <= cappedPages; start += batchSize) {
    const end = Math.min(start + batchSize - 1, cappedPages);
    const nums: number[] = [];
    for (let p = start; p <= end; p++) nums.push(p);

    const htmlList = await Promise.all(
      nums.map(async (p) => {
        const pageUrl = `${BASE_URL}/manga/${encodeURIComponent(slug)}/chaptersList?infinite=1&page=${p}`;
        const r = await fetchWithTimeout(pageUrl, {
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'text/html',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: `${BASE_URL}/manga/${encodeURIComponent(slug)}`,
          },
        }).catch(() => null);
        return r && r.ok ? r.text() : '';
      })
    );

    for (const h of htmlList) {
      if (h) parseChaptersFromHtml(h, chapters, seen);
    }
  }

  return chapters;
}

export async function getMangaPoiskPages(chapterId: string): Promise<string[]> {
  let chapterPath: string;
  try {
    chapterPath = Buffer.from(chapterId, 'base64url').toString('utf8');
  } catch {
    throw new SourceError('Некорректный идентификатор главы MangaPoisk', 400);
  }

  if (!chapterPath.startsWith('/manga/') || !chapterPath.includes('/chapter/')) {
    throw new SourceError('Некорректный путь главы MangaPoisk', 400);
  }

  const url = `${BASE_URL}${chapterPath}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}/`,
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить страницы главы с MangaPoisk (${res.status}).`);
  }

  const rawHtml = await res.text();
  const decoded = rawHtml.replace(/&quot;/g, '"').replace(/\\\//g, '/');

  const urls: string[] = [];
  const seen = new Set<string>();
  const linkRegex = /"link"\s*:\s*"(https?:\/\/[^"]+\/pages\/[^"]+)"/g;
  let match: RegExpExecArray | null;

  while ((match = linkRegex.exec(decoded)) !== null) {
    const imgUrl = match[1];
    if (seen.has(imgUrl)) continue;
    seen.add(imgUrl);
    const proxied = makeProxyImageUrl(imgUrl, 'mangapoisk');
    if (proxied) urls.push(proxied);
  }

  // Fallback: match <img data-src/src> inside reader container
  if (urls.length === 0) {
    const $ = cheerio.load(rawHtml);
    $('img.page-image, .chapter-images img').each((_, el) => {
      const src = $(el).attr('data-src') || $(el).attr('src');
      if (src && !seen.has(src)) {
        seen.add(src);
        const proxied = makeProxyImageUrl(src, 'mangapoisk');
        if (proxied) urls.push(proxied);
      }
    });
  }

  return urls;
}
