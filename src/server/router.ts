import express, { type Router } from 'express';
import { Readable, Transform } from 'stream';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import type { ChapterItem, SearchItem } from '../types/manga.ts';
import { chaptersCache, pagesCache, searchCache } from './cache.ts';
import { getCircuitSnapshot } from './circuitBreaker.ts';
import { jsonGzipMiddleware } from './compress.ts';
import { assertSourceId, chaptersBySource, pagesBySource, searchBySource } from './parsers/index.ts';
import { MANGADEX_UA } from './parsers/mangadex.ts';
import { BROWSER_UA, fetchWithTimeout, SourceError, validateExternalUrl } from './parsers/utils.ts';
import { createRateLimiter } from './rateLimit.ts';
import { ApiError, apiErrorHandler, logApiError, requestIdMiddleware, sendApiError } from './errors.ts';
import { deleteStoredChapter, downloadChapter, getStoredChapterFile, listStoredChapters } from './downloads.ts';

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

async function withSearchDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new SourceError('Источник не ответил вовремя. Попробуйте другой источник.', 504)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface MangaRouterOptions {
  corsOrigin?: string;
  apiRateLimitMax?: number;
  imageRateLimitMax?: number;
  enableHealthRoute?: boolean;
}

function getRefererForUrl(hostname: string, sourceHint?: string): string | undefined {
  const h = hostname.toLowerCase();
  if (
    sourceHint === 'mangalib' ||
    h.includes('cdnlibs') ||
    h.includes('cdnrulib') ||
    h.includes('imglib') ||
    h.includes('mangalib')
  ) {
    return 'https://mangalib.me/';
  }
  if (sourceHint === 'remanga' || h.includes('reimg') || h.includes('remanga')) {
    return 'https://remanga.org/';
  }
  if (
    sourceHint === 'readmanga' ||
    h.includes('one-way.work') ||
    h.includes('zazaza') ||
    h.includes('seimanga') ||
    h.includes('readmanga')
  ) {
    return 'https://b.zazaza.me/';
  }
  if (sourceHint === 'mangapoisk' || h.includes('mangapoisk')) {
    return 'https://mangapoisk.me/';
  }
  if (sourceHint === 'desu' || h.includes('desu.')) {
    return 'https://desu.uno/';
  }
  if (sourceHint === 'mangahub' || h.includes('hubnt.net') || h.includes('hubst.org') || h.includes('mangahub')) {
    return 'https://mangahub.ru/';
  }
  return undefined;
}

function buildImageFallbackUrls(parsedUrl: URL): string[] {
  const candidates = [parsedUrl.toString()];
  const host = parsedUrl.hostname.toLowerCase();

  if (host.includes('one-way.work') && parsedUrl.search) {
    candidates.push(`${parsedUrl.origin}${parsedUrl.pathname}`);
  }

  if (host === 'img3.cdnlibs.org') {
    candidates.push(`https://img3.cdnrulib.link${parsedUrl.pathname}${parsedUrl.search}`);
  } else if (host === 'img3.cdnrulib.link') {
    candidates.push(`https://img3.cdnlibs.org${parsedUrl.pathname}${parsedUrl.search}`);
  } else if (host === 'img2.imglib.info') {
    candidates.push(`https://img3.cdnlibs.org${parsedUrl.pathname}${parsedUrl.search}`);
    candidates.push(`https://img3.cdnrulib.link${parsedUrl.pathname}${parsedUrl.search}`);
  }

  if (host === 'img3.reimg.org') {
    candidates.push(`https://img3.reimg2.org${parsedUrl.pathname}${parsedUrl.search}`);
  } else if (host === 'img3.reimg2.org') {
    candidates.push(`https://img3.reimg.org${parsedUrl.pathname}${parsedUrl.search}`);
  }

  return [...new Set(candidates)];
}

async function fetchImageStream(
  targetUrl: string,
  referer: string | undefined,
  userAgent: string,
  signal: AbortSignal
): Promise<Response> {
  return fetchWithTimeout(
    targetUrl,
    {
      headers: {
        'User-Agent': userAgent,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        ...(referer ? { Referer: referer } : {}),
      },
      signal,
    },
    20000,
    2
  );
}

/**
 * Создаёт готовый Express-роутер парсеров манги без авторизации и токенов.
 * Подключается к любому Express-приложению: app.use('/api', createMangaRouter())
 */
export function createMangaRouter(options: MangaRouterOptions = {}): Router {
  const router = express.Router();
  const corsOrigin = options.corsOrigin ?? process.env.CORS_ORIGIN?.trim();

  router.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex');
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  router.use(requestIdMiddleware);
  router.use(express.json({ limit: '32kb' }));
  router.use(jsonGzipMiddleware);

  const apiLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: options.apiRateLimitMax ?? 90,
    message: 'Слишком много запросов. Подождите немного и повторите попытку.',
  });

  const imageLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: options.imageRateLimitMax ?? 600,
    message: 'Превышен лимит загрузки изображений. Подождите минуту.',
  });

  if (options.enableHealthRoute !== false) {
    router.get('/health', (_req, res) => {
      const mem = process.memoryUsage();
      res.json({
        status: 'ok',
        uptimeSec: Math.round(process.uptime()),
        memoryMb: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
        },
        caches: {
          search: searchCache.stats(),
          chapters: chaptersCache.stats(),
          pages: pagesCache.stats(),
        },
        circuits: getCircuitSnapshot(),
      });
    });
  }

  router.get('/search', apiLimiter, async (req, res) => {
    try {
      const source = assertSourceId(typeof req.query.source === 'string' ? req.query.source : undefined);
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!query) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Введите название манги для поиска');
        return;
      }
      if (query.length > 120) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Слишком длинный поисковый запрос');
        return;
      }

      const cacheKey = `search:${source}:${query.toLowerCase()}`;
      const { value, cacheHit } = await withSearchDeadline(
        searchCache.getOrLoad(
          cacheKey,
          () => searchBySource(source, query),
          (items) => Array.isArray(items) && items.length > 0
        ),
        20000
      );
      res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
      res.json({ items: value as SearchItem[] });
    } catch (err) {
      logApiError(req, err, 'GET /search');
      if (err instanceof SourceError) {
        sendApiError(res, err.status, err.status === 400 ? 'VALIDATION_ERROR' : err.status === 503 ? 'SOURCE_UNAVAILABLE' : 'UPSTREAM_ERROR', err.message);
        return;
      }
      sendApiError(res, 502, 'UPSTREAM_ERROR', 'Не удалось выполнить поиск. Попробуйте позже.');
    }
  });

  router.get('/chapters', apiLimiter, async (req, res) => {
    try {
      const source = assertSourceId(typeof req.query.source === 'string' ? req.query.source : undefined);
      const mangaId = typeof req.query.mangaId === 'string' ? req.query.mangaId.trim() : '';
      if (!mangaId) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Не указан идентификатор манги');
        return;
      }

      const cacheKey = `chapters:${source}:${mangaId}`;
      const { value, cacheHit } = await chaptersCache.getOrLoad(
        cacheKey,
        () => chaptersBySource(source, mangaId),
        (list) => Array.isArray(list) && list.length > 0
      );
      res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
      res.json({ chapters: value as ChapterItem[] });
    } catch (err) {
      logApiError(req, err, 'GET /chapters');
      if (err instanceof SourceError) {
        sendApiError(res, err.status, err.status === 400 ? 'VALIDATION_ERROR' : err.status === 503 ? 'SOURCE_UNAVAILABLE' : 'UPSTREAM_ERROR', err.message);
        return;
      }
      sendApiError(res, 502, 'UPSTREAM_ERROR', 'Не удалось загрузить список глав.');
    }
  });

  router.get('/pages', apiLimiter, async (req, res) => {
    try {
      const source = assertSourceId(typeof req.query.source === 'string' ? req.query.source : undefined);
      const mangaId = typeof req.query.mangaId === 'string' ? req.query.mangaId.trim() : '';
      const chapterId = typeof req.query.chapterId === 'string' ? req.query.chapterId.trim() : '';
      if (!mangaId || !chapterId) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Не указаны данные главы');
        return;
      }

      const cacheKey = `pages:${source}:${mangaId}:${chapterId}`;
      const { value, cacheHit } = await pagesCache.getOrLoad(
        cacheKey,
        () => pagesBySource(source, mangaId, chapterId),
        (list) => Array.isArray(list) && list.length > 0
      );
      res.setHeader('X-Cache', cacheHit ? 'HIT' : 'MISS');
      res.json({ chapterId, pages: value as string[] });
    } catch (err) {
      logApiError(req, err, 'GET /pages');
      if (err instanceof SourceError) {
        sendApiError(res, err.status, err.status === 400 ? 'VALIDATION_ERROR' : err.status === 503 ? 'SOURCE_UNAVAILABLE' : 'UPSTREAM_ERROR', err.message);
        return;
      }
      sendApiError(res, 502, 'UPSTREAM_ERROR', 'Не удалось загрузить страницы главы.');
    }
  });

  router.post('/downloads', apiLimiter, async (req, res) => {
    try {
      const source = assertSourceId(typeof req.body?.source === 'string' ? req.body.source : undefined);
      const mangaId = typeof req.body?.mangaId === 'string' ? req.body.mangaId.trim() : '';
      const chapterId = typeof req.body?.chapterId === 'string' ? req.body.chapterId.trim() : '';
      const mangaTitle = typeof req.body?.mangaTitle === 'string' ? req.body.mangaTitle.trim().slice(0, 200) : undefined;
      const chapterTitle = typeof req.body?.chapterTitle === 'string' ? req.body.chapterTitle.trim().slice(0, 200) : undefined;
      if (!mangaId || !chapterId || mangaId.length > 300 || chapterId.length > 300) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Нужны корректные mangaId и chapterId');
        return;
      }
      const saved = await downloadChapter({ source, mangaId, chapterId, mangaTitle, chapterTitle });
      res.status(201).json({ item: saved });
    } catch (err) {
      logApiError(req, err, 'POST /downloads');
      if (err instanceof ApiError) sendApiError(res, err.status, err.code, err.message, err.details);
      else if (err instanceof SourceError) sendApiError(res, err.status, err.status === 400 ? 'VALIDATION_ERROR' : err.status === 503 ? 'SOURCE_UNAVAILABLE' : 'UPSTREAM_ERROR', err.message);
      else sendApiError(res, 502, 'DOWNLOAD_FAILED', 'Не удалось скачать главу');
    }
  });

  router.get('/downloads', apiLimiter, async (req, res) => {
    try {
      res.json({ items: await listStoredChapters() });
    } catch (error) {
      logApiError(req, error, 'GET /downloads');
      sendApiError(res, 500, 'STORAGE_ERROR', 'Не удалось прочитать список скачанных глав');
    }
  });

  router.get('/downloads/:id/file', apiLimiter, async (req, res) => {
    try {
      const stored = await getStoredChapterFile(req.params.id);
      res.download(stored.path, stored.metadata.fileName, (error) => {
        if (error) {
          logApiError(req, error, 'GET /downloads/:id/file response');
          if (!res.headersSent) sendApiError(res, 500, 'STORAGE_ERROR', 'Не удалось передать файл главы');
        }
      });
    } catch (err) {
      logApiError(req, err, 'GET /downloads/:id/file');
      if (err instanceof ApiError) sendApiError(res, err.status, err.code, err.message);
      else sendApiError(res, 500, 'STORAGE_ERROR', 'Не удалось открыть файл главы');
    }
  });

  router.delete('/downloads/:id', apiLimiter, async (req, res) => {
    try { await deleteStoredChapter(req.params.id); res.status(204).end(); }
    catch (err) {
      logApiError(req, err, 'DELETE /downloads/:id');
      if (err instanceof ApiError) sendApiError(res, err.status, err.code, err.message);
      else sendApiError(res, 500, 'STORAGE_ERROR', 'Не удалось удалить главу');
    }
  });

  router.get('/image', imageLimiter, async (req, res) => {
    const upstreamAbort = new AbortController();
    let clientClosed = false;
    // IncomingMessage 'close' also fires after a normal GET request body has
    // been consumed. Listen to the response instead, so a healthy image fetch
    // is not cancelled before the upstream server responds.
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        upstreamAbort.abort();
      }
    });

    try {
      const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
      const sourceHint = typeof req.query.source === 'string' ? req.query.source : undefined;
      if (!rawUrl) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Отсутствует параметр url');
        return;
      }

      const parsedUrl = validateExternalUrl(rawUrl);
      const referer = getRefererForUrl(parsedUrl.hostname, sourceHint);
      const ua =
        sourceHint === 'mangadex' || parsedUrl.hostname.toLowerCase().includes('mangadex')
          ? MANGADEX_UA
          : BROWSER_UA;

      const candidates = buildImageFallbackUrls(parsedUrl);
      let upstream: Response | null = null;
      let lastCandidateError: unknown;

      for (const candidateUrl of candidates) {
        if (clientClosed) return;
        try {
          const validatedCandidate = validateExternalUrl(candidateUrl);
          const attemptRes = await fetchImageStream(
            validatedCandidate.toString(),
            referer,
            ua,
            upstreamAbort.signal
          );
          const ct = attemptRes.headers.get('content-type') || '';

          if (attemptRes.ok && ct.startsWith('image/') && attemptRes.body) {
            upstream = attemptRes;
            break;
          }
          lastCandidateError = new Error(
            `Image source returned HTTP ${attemptRes.status} (${ct || 'no content-type'})`
          );
          await attemptRes.body?.cancel().catch(() => undefined);
        } catch (error) {
          lastCandidateError = error;
          if (clientClosed) return;
        }
      }

      if (clientClosed) return;
      if (!upstream || !upstream.body) {
        if (lastCandidateError) logApiError(req, lastCandidateError, 'GET /image upstream');
        sendApiError(res, 502, 'UPSTREAM_ERROR', 'Не удалось загрузить изображение');
        return;
      }

      const contentLengthHeader = upstream.headers.get('content-length');
      const declaredBytes = contentLengthHeader ? Number(contentLengthHeader) : 0;
      if (declaredBytes > MAX_IMAGE_BYTES) {
        await upstream.body.cancel().catch(() => undefined);
        sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', 'Файл изображения слишком большой');
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'image/jpeg';
      res.setHeader('Content-Type', contentType);
      if (contentLengthHeader) {
        res.setHeader('Content-Length', contentLengthHeader);
      }
      res.setHeader('Cache-Control', 'public, max-age=86400');

      const nodeStream = Readable.fromWeb(upstream.body as unknown as WebReadableStream);
      let streamedBytes = 0;
      const sizeGuard = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          streamedBytes += chunk.length;
          if (streamedBytes > MAX_IMAGE_BYTES) {
            callback(new Error('Image exceeds max size'));
            return;
          }
          callback(null, chunk);
        },
      });

      const cleanup = () => {
        upstreamAbort.abort();
        if (!nodeStream.destroyed) nodeStream.destroy();
        if (!sizeGuard.destroyed) sizeGuard.destroy();
      };

      res.on('close', cleanup);
      nodeStream.on('error', (error) => {
        logApiError(req, error, 'GET /image stream');
        cleanup();
        if (!res.headersSent) sendApiError(res, 502, 'UPSTREAM_ERROR', 'Ошибка потока изображения');
        else if (!res.writableEnded) res.end();
      });
      sizeGuard.on('error', (error) => {
        logApiError(req, error, 'GET /image size guard');
        cleanup();
        if (!res.headersSent) sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', 'Файл изображения слишком большой');
        else if (!res.writableEnded) res.end();
      });

      nodeStream.pipe(sizeGuard).pipe(res);
    } catch (error) {
      logApiError(req, error, 'GET /image');
      if (!clientClosed && !res.headersSent) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Не удалось проксировать изображение');
      }
    }
  });

  router.use(apiErrorHandler);
  return router;
}
