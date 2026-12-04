import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import { BROWSER_UA, fetchWithTimeout, makeProxyImageUrl, SourceError } from './utils.ts';

const API_BASE = 'https://api.remanga.org/api/v2';

interface ReMangaChapterRaw {
  id: number;
  tome?: number;
  chapter?: string | number;
  index?: number;
  name?: string;
  is_paid?: boolean;
  is_bought?: boolean;
}

interface ReMangaChaptersPage {
  next?: number | string | null;
  results?: ReMangaChapterRaw[];
}

function resolveRemangaCover(rawPath: string | undefined): string | null {
  if (!rawPath) return null;
  if (rawPath.startsWith('//')) {
    return makeProxyImageUrl(`https:${rawPath}`, 'remanga');
  }
  if (rawPath.startsWith('http://') || rawPath.startsWith('https://')) {
    return makeProxyImageUrl(rawPath, 'remanga');
  }
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return makeProxyImageUrl(`https://api.remanga.org${normalized}`, 'remanga');
}

export async function searchReManga(query: string): Promise<SearchItem[]> {
  const url = `${API_BASE}/search/?query=${encodeURIComponent(query)}&count=24`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: 'https://remanga.org/',
    },
  });

  if (!res.ok) {
    throw new SourceError(`ReManga вернул ошибку (${res.status}). Попробуйте позже или выберите другой источник.`);
  }

  const data = (await res.json()) as {
    results?: Array<{
      dir?: string;
      main_name?: string;
      secondary_name?: string;
      cover?: { high?: string; mid?: string; low?: string };
    }>;
  };

  const results = Array.isArray(data.results) ? data.results : [];
  return results
    .filter((item) => Boolean(item.dir))
    .map((item) => ({
      id: String(item.dir),
      source: 'remanga' as const,
      title: item.main_name || item.secondary_name || 'Без названия',
      coverUrl: resolveRemangaCover(item.cover?.high || item.cover?.mid || item.cover?.low),
    }));
}

async function fetchBranchPage(branchId: number, page: number): Promise<ReMangaChaptersPage> {
  const chUrl = `${API_BASE}/titles/chapters/?branch_id=${branchId}&count=50&page=${page}`;
  const chRes = await fetchWithTimeout(chUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: 'https://remanga.org/',
    },
  });

  if (!chRes.ok) {
    throw new SourceError(`Не удалось загрузить главы с ReManga (${chRes.status}).`);
  }

  return (await chRes.json()) as ReMangaChaptersPage;
}

async function fetchAllBranchChapters(branchId: number, expectedCount = 0): Promise<ChapterItem[]> {
  const firstPage = await fetchBranchPage(branchId, 1);
  const allRaw: ReMangaChapterRaw[] = [...(firstPage.results || [])];

  if (firstPage.next) {
    const perPage = Math.max(allRaw.length, 50);
    const estimatedTotalPages = expectedCount > 0 ? Math.ceil(expectedCount / perPage) : 1;
    const maxPages = 200; // Up to 10,000 chapters
    const targetPages = Math.min(Math.max(estimatedTotalPages, 2), maxPages);

    // Fetch pages 2..targetPages in parallel batches of 8
    const batchSize = 8;
    let reachedEnd = false;
    for (let start = 2; start <= targetPages && !reachedEnd; start += batchSize) {
      const end = Math.min(start + batchSize - 1, targetPages);
      const pageNums: number[] = [];
      for (let p = start; p <= end; p++) pageNums.push(p);

      const batchResults = await Promise.all(
        pageNums.map((p) => fetchBranchPage(branchId, p).catch(() => null))
      );

      for (const pageData of batchResults) {
        if (!pageData || !pageData.results?.length) {
          reachedEnd = true;
          break;
        }
        allRaw.push(...pageData.results);
        if (!pageData.next) {
          reachedEnd = true;
        }
      }
    }

    // In case expectedCount underestimated total pages and the last batch still had `next`
    let nextPage = targetPages + 1;
    while (!reachedEnd && nextPage <= maxPages) {
      const pageData = await fetchBranchPage(branchId, nextPage).catch(() => null);
      if (!pageData || !pageData.results?.length) break;
      allRaw.push(...pageData.results);
      if (!pageData.next) break;
      nextPage += 1;
    }
  }

  const seenIds = new Set<number>();
  const chapters: ChapterItem[] = [];
  for (const ch of allRaw) {
    if (seenIds.has(ch.id)) continue;
    seenIds.add(ch.id);
    chapters.push({
      id: String(ch.id),
      volume: String(ch.tome ?? 1),
      number: String(ch.chapter ?? ch.index ?? ''),
      title: ch.name?.trim() || (ch.is_paid && !ch.is_bought ? 'Платная глава' : ''),
    });
  }
  return chapters;
}

export async function getReMangaChapters(mangaDir: string): Promise<ChapterItem[]> {
  const titleUrl = `${API_BASE}/titles/${encodeURIComponent(mangaDir)}/`;
  const titleRes = await fetchWithTimeout(titleUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: 'https://remanga.org/',
    },
  });

  if (!titleRes.ok) {
    throw new SourceError(`Не удалось загрузить данные тайтла на ReManga (${titleRes.status}).`);
  }

  const titleData = (await titleRes.json()) as {
    branches?: Array<{ id: number; count_chapters?: number }>;
  };

  const branches = Array.isArray(titleData.branches) ? titleData.branches : [];
  if (branches.length === 0) {
    return [];
  }

  const sortedBranches = [...branches]
    .sort((a, b) => (b.count_chapters ?? 0) - (a.count_chapters ?? 0))
    .slice(0, 4);

  const primaryChapters = await fetchAllBranchChapters(
    sortedBranches[0].id,
    sortedBranches[0].count_chapters ?? 0
  );

  if (sortedBranches.length === 1) {
    return primaryChapters;
  }

  // Merge missing chapters from secondary branches without over-fetching redundant pages
  const existingKeys = new Set(primaryChapters.map((c) => `${c.volume}::${c.number}`));
  const merged = [...primaryChapters];

  const secondaryLists = await Promise.all(
    sortedBranches.slice(1).map(async (b) => {
      try {
        const page1 = await fetchBranchPage(b.id, 1);
        const page1Items = page1.results || [];
        const hasMissingOnPage1 = page1Items.some(
          (ch) => !existingKeys.has(`${ch.tome ?? 1}::${ch.chapter ?? ch.index ?? ''}`)
        );
        if (!hasMissingOnPage1 && primaryChapters.length > 0 && (b.count_chapters ?? 0) <= primaryChapters.length) {
          return [];
        }
        return await fetchAllBranchChapters(b.id, b.count_chapters ?? 0);
      } catch {
        return [];
      }
    })
  );

  for (const list of secondaryLists) {
    for (const ch of list) {
      const key = `${ch.volume}::${ch.number}`;
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        merged.push(ch);
      }
    }
  }

  return merged;
}

export async function getReMangaPages(chapterId: string): Promise<string[]> {
  const url = `${API_BASE}/titles/chapters/${encodeURIComponent(chapterId)}/`;
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json',
      Referer: 'https://remanga.org/',
    },
  });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить страницы главы с ReManga (${res.status}).`);
  }

  const data = (await res.json()) as {
    is_paid?: boolean;
    pages?: unknown;
  };

  const rawPages = Array.isArray(data.pages) ? data.pages : [];
  const flattened: Array<{ link?: string }> = [];
  for (const entry of rawPages) {
    if (Array.isArray(entry)) {
      for (const sub of entry) {
        if (sub && typeof sub === 'object') flattened.push(sub as { link?: string });
      }
    } else if (entry && typeof entry === 'object') {
      flattened.push(entry as { link?: string });
    }
  }

  const urls = flattened
    .map((p) => (typeof p.link === 'string' ? makeProxyImageUrl(p.link, 'remanga') : null))
    .filter((u): u is string => Boolean(u));

  if (urls.length === 0 && data.is_paid) {
    throw new SourceError('Эта глава является платной на ReManga и недоступна без покупки.', 403);
  }

  return urls;
}
