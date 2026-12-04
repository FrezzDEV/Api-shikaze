import type { SourceId } from '../../types/manga.ts';
import {
  canAttemptHost,
  recordHostFailure,
  recordHostSuccess,
} from '../circuitBreaker.ts';

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_HOST_SUFFIXES = [
  'remanga.org',
  'reimg.org',
  'reimg2.org',
  'reimg3.org',
  'reimg4.org',
  'cdnlibs.org',
  'imglib.info',
  'cdnrulib.link',
  'mangalib.me',
  'mangalib.org',
  'lib.social',
  'one-way.work',
  'usagi.one',
  'zazaza.me',
  'seimanga.me',
  'readmanga.live',
  'readmanga.io',
  'mintmanga.live',
  'selflib.me',
  'grouple.co',
  'mangapoisk.me',
  'desu.uno',
  'desu.me',
  'desu.win',
  'mangahub.ru',
  'hubnt.net',
  'hubst.org',
  '1hubst.org',
  '2hubst.org',
  '3hubst.org',
  '4hubst.org',
  '5hubst.org',
  '6hubst.org',
  'mangadex.org',
  'mangadex.network',
];

export const READMANGA_ALLOWED_HOSTS = [
  'zazaza.me',
  'seimanga.me',
  'usagi.one',
  'readmanga.live',
  'readmanga.io',
  'mintmanga.live',
  'selflib.me',
];

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '[::1]' ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  const match172 = h.match(/^172\.(\d+)\./);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function isAllowedDomain(hostname: string, suffixes: string[] = ALLOWED_HOST_SUFFIXES): boolean {
  const lower = hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(lower)) return false;
  return suffixes.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

export function validateExternalUrl(rawUrl: string, suffixes: string[] = ALLOWED_HOST_SUFFIXES): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Некорректный URL ресурса');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Неподдерживаемый протокол URL');
  }
  if (!isAllowedDomain(parsed.hostname, suffixes)) {
    throw new Error('Домен не входит в список разрешённых источников');
  }
  return parsed;
}

export function makeProxyImageUrl(rawUrl: string | null | undefined, source: SourceId): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  if (!normalized.startsWith('http://') && !normalized.startsWith('https://')) {
    return null;
  }
  return `/api/image?source=${encodeURIComponent(source)}&url=${encodeURIComponent(normalized)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 4000);
  }
  return null;
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15000,
  retries = 1
): Promise<Response> {
  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    // Ignore parse error; fetch will throw naturally
  }

  if (hostname && !canAttemptHost(hostname)) {
    throw new SourceError('Источник временно недоступен, повторите через несколько секунд.', 503);
  }

  const externalSignal = init.signal;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (externalSignal?.aborted) {
      throw new Error('Запрос отменён');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await fetch(url, {
        ...init,
        signal: controller.signal,
      });
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);

      if (!isRetryableStatus(res.status)) {
        if (hostname) recordHostSuccess(hostname);
        return res;
      }

      if (attempt === retries) {
        if (hostname && res.status >= 500) recordHostFailure(hostname);
        return res;
      }

      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get('retry-after')) : null;
      await res.body?.cancel().catch(() => undefined);
      const jitter = Math.floor(Math.random() * 150);
      await sleep(retryAfterMs ?? 250 * Math.pow(2, attempt) + jitter);
    } catch (err) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      lastError = err;

      if (externalSignal?.aborted) {
        throw err;
      }

      if (attempt === retries) {
        if (hostname) recordHostFailure(hostname);
        throw err;
      }

      const jitter = Math.floor(Math.random() * 150);
      await sleep(250 * Math.pow(2, attempt) + jitter);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Ошибка сетевого запроса');
}

export class SourceError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = 'SourceError';
    this.status = status;
  }
}
