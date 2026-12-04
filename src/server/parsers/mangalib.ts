import type { ChapterItem, SearchItem } from '../../types/manga.ts';
import { BROWSER_UA, fetchWithTimeout, makeProxyImageUrl, SourceError } from './utils.ts';

const API_BASE = 'https://api.cdnlibs.org/api';
const MANGALIB_HEADERS = {
  'User-Agent': BROWSER_UA,
  Accept: 'application/json',
  Referer: 'https://mangalib.me/',
  Origin: 'https://mangalib.me',
  'Site-Id': '1',
};

let cachedServerUrl: { url: string; expiresAt: number } | null = null;
let inFlightServerPromise: Promise<string> | null = null;

async function getImageServerUrl(): Promise<string> {
  if (cachedServerUrl && Date.now() < cachedServerUrl.expiresAt) {
    return cachedServerUrl.url;
  }
  if (inFlightServerPromise) {
    return inFlightServerPromise;
  }

  const fallback = 'https://img3.cdnlibs.org';
  inFlightServerPromise = (async () => {
    try {
      const res = await fetchWithTimeout(`${API_BASE}/constants?fields[]=imageServers`, {
        headers: MANGALIB_HEADERS,
      });
      if (!res.ok) return fallback;

      const json = (await res.json()) as {
        data?: {
          imageServers?: Array<{ id: string; url: string; site_ids?: number[] }>;
        };
      };

      const servers = (json.data?.imageServers || []).filter(
        (s) => !s.site_ids || s.site_ids.includes(1)
      );
      // compress (img3.cdnlibs.org) and secondary (img3.cdnrulib.link) consistently allow Referer: mangalib.me
      const preferred =
        servers.find((s) => s.id === 'compress') ||
        servers.find((s) => s.id === 'secondary') ||
        servers.find((s) => s.id === 'main');

      const resolved = preferred?.url?.replace(/\/+$/, '') || fallback;
      cachedServerUrl = { url: resolved, expiresAt: Date.now() + 60 * 60 * 1000 };
      return resolved;
    } catch {
      return fallback;
    } finally {
      inFlightServerPromise = null;
    }
  })();

  return inFlightServerPromise;
}

export async function searchMangaLib(query: string): Promise<SearchItem[]> {
  const url = `${API_BASE}/manga?q=${encodeURIComponent(query)}&site_id[]=1`;
  const res = await fetchWithTimeout(url, { headers: MANGALIB_HEADERS });

  if (!res.ok) {
    throw new SourceError(`MangaLib вернул ошибку (${res.status}). Попробуйте другой источник.`);
  }

  const json = (await res.json()) as {
    data?: Array<{
      slug_url?: string;
      slug?: string;
      rus_name?: string;
      name?: string;
      eng_name?: string;
      cover?: { default?: string; md?: string; thumbnail?: string };
      type?: { label?: string } | null;
      status?: { label?: string } | null;
      rating?: { average?: string | number; votes?: number } | null;
      ageRestriction?: { label?: string } | null;
      content_marking?: Array<string | { label?: string }>;
      is_licensed?: boolean;
    }>;
  };

  const items = Array.isArray(json.data) ? json.data : [];
  return items
    .filter((item) => Boolean(item.slug_url || item.slug))
    .map((item) => ({
      id: String(item.slug_url || item.slug),
      source: 'mangalib' as const,
      title: item.rus_name || item.name || item.eng_name || 'Без названия',
      coverUrl: makeProxyImageUrl(
        item.cover?.default || item.cover?.md || item.cover?.thumbnail,
        'mangalib'
      ),
      type: item.type?.label ?? null,
      status: item.status?.label ?? null,
      rating: item.rating?.average != null ? Number(item.rating.average) : null,
      ratingVotes: item.rating?.votes ?? null,
      ageRating: item.ageRestriction?.label ?? null,
      contentMarking: (item.content_marking ?? [])
        .map((mark) => typeof mark === 'string' ? mark : mark.label || '')
        .filter(Boolean),
      isLicensed: item.is_licensed ?? null,
    }));
}

export async function getMangaLibChapters(mangaSlug: string): Promise<ChapterItem[]> {
  const url = `${API_BASE}/manga/${encodeURIComponent(mangaSlug)}/chapters`;
  const res = await fetchWithTimeout(url, { headers: MANGALIB_HEADERS });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить список глав с MangaLib (${res.status}).`);
  }

  const json = (await res.json()) as {
    data?: Array<{
      volume?: string | number;
      number?: string | number;
      item_number?: number;
      name?: string;
      branches?: Array<{ branch_id?: number | null }>;
    }>;
  };

  const list = Array.isArray(json.data) ? json.data : [];
  return list.map((ch) => {
    const volume = String(ch.volume ?? '1');
    const number = String(ch.number ?? ch.item_number ?? '0');
    const branchId = ch.branches?.[0]?.branch_id;
    const id = branchId ? `${volume}::${number}::${branchId}` : `${volume}::${number}`;
    return {
      id,
      volume,
      number,
      title: ch.name?.trim() || '',
    };
  });
}

export async function getMangaLibPages(mangaSlug: string, chapterId: string): Promise<string[]> {
  const [volume = '1', number = '1', branchId] = chapterId.split('::');
  const params = new URLSearchParams({ number, volume });
  if (branchId) params.set('branch_id', branchId);

  const url = `${API_BASE}/manga/${encodeURIComponent(mangaSlug)}/chapter?${params.toString()}`;
  const res = await fetchWithTimeout(url, { headers: MANGALIB_HEADERS });

  if (!res.ok) {
    throw new SourceError(`Не удалось загрузить страницы главы с MangaLib (${res.status}).`);
  }

  const json = (await res.json()) as {
    data?: {
      pages?: Array<{ url?: string }>;
    };
  };

  const serverUrl = await getImageServerUrl();
  const pages = Array.isArray(json.data?.pages) ? json.data.pages : [];

  return pages
    .map((p) => {
      if (!p.url) return null;
      const fullUrl = p.url.startsWith('http://') || p.url.startsWith('https://')
        ? p.url
        : `${serverUrl}/${p.url.replace(/^\/+/, '')}`;
      return makeProxyImageUrl(fullUrl, 'mangalib');
    })
    .filter((u): u is string => Boolean(u));
}
