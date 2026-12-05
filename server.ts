import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import JSZip from 'jszip';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRateLimiter } from './src/server/rateLimit.ts';
import { createMangaRouter } from './src/server/router.ts';
import { logApiError, requestIdMiddleware, requestLoggingMiddleware } from './src/server/errors.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

const BACKEND_FILES = [
  'server.ts',
  'src/types/manga.ts',
  'src/server/index.ts',
  'src/server/router.ts',
  'src/server/errors.ts',
  'src/server/downloads.ts',
  'src/server/cache.ts',
  'src/server/circuitBreaker.ts',
  'src/server/compress.ts',
  'src/server/rateLimit.ts',
  'src/server/parsers/index.ts',
  'src/server/parsers/utils.ts',
  'src/server/parsers/remanga.ts',
  'src/server/parsers/mangalib.ts',
  'src/server/parsers/readmanga.ts',
  'src/server/parsers/mangapoisk.ts',
  'src/server/parsers/desu.ts',
  'src/server/parsers/mangahub.ts',
  'src/server/parsers/mangadex.ts',
  'tests/core.test.ts',
];

let cachedBackendZip: { buffer: Buffer; etag: string } | null = null;

async function getBackendZipBundle(): Promise<{ buffer: Buffer; etag: string }> {
  if (cachedBackendZip) return cachedBackendZip;

  const zip = new JSZip();
  const rootDir = path.resolve(__dirname);

  for (const relPath of BACKEND_FILES) {
    const resolved = path.resolve(rootDir, relPath);
    if (!resolved.startsWith(rootDir + path.sep) || !fs.existsSync(resolved)) {
      continue;
    }
    const content = fs.readFileSync(resolved, 'utf8');
    zip.file(relPath, content);
  }

  const standalonePkg = {
    name: 'manga-parser-backend',
    version: '1.2.0',
    private: true,
    type: 'module',
    scripts: {
      dev: 'tsx watch server.ts',
      start: 'tsx server.ts',
      typecheck: 'tsc --noEmit',
      test: 'node --import tsx --test tests/*.test.ts',
    },
    dependencies: {
      cheerio: '^1.0.0',
      express: '^4.21.2',
      jszip: '^3.10.1',
      tsx: '^4.21.0',
    },
    devDependencies: {
      '@types/express': '^4.17.21',
      '@types/node': '^22.14.0',
      typescript: '^5.8.0',
    },
  };

  const standaloneTsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
    },
  };

  const readme = `# Парсер манги (без токенов и авторизации)

Полностью автономный бэкенд для работы с 7 русскоязычными источниками:
- ReManga (remanga)
- MangaLib (mangalib)
- ReadManga / MintManga / SeiManga (readmanga)
- MangaPoisk (mangapoisk)
- Desu.uno (desu)
- MangaHub (mangahub)
- MangaDex RU (mangadex)

Не требует API-ключей, auth-токенов, базы данных или .env файлов.

## Вариант 1: Отдельный запуск

1. npm install
2. npm start

Сервер запустится на http://localhost:3000 (порт задаётся через PORT, CORS через CORS_ORIGIN=*).

## Вариант 2: Внедрение в ваш Express-проект

Скопируйте папку src/server и src/types к себе в проект (требуются пакеты express и cheerio) и подключите роутер:

  import express from 'express';
  import { createMangaRouter } from './src/server/index.ts';

  const app = express();
  app.use('/api', createMangaRouter({ corsOrigin: '*' }));
  app.listen(3000);

## Вариант 3: Прямой вызов функций парсера без HTTP

  import { searchBySource, chaptersBySource, pagesBySource } from './src/server/index.ts';

  const titles = await searchBySource('remanga', 'Берсерк');
  const chapters = await chaptersBySource('remanga', titles[0].id);
  const pages = await pagesBySource('remanga', titles[0].id, chapters[0].id);

## Логи

Каждый HTTP-запрос записывается в stdout в формате JSON: requestId, метод, путь, query-параметры, поля JSON-тела, HTTP-статус и длительность. Ошибки содержат контекст маршрута, тип, сообщение и stack trace. Пароли, токены, cookies, API-ключи и значения URL-параметров скрываются.

На Render записи доступны в разделе Logs сервиса.

## HTTP-маршруты

- GET /api/search?source=remanga&q=название
- GET /api/chapters?source=remanga&mangaId=slug
- GET /api/pages?source=remanga&mangaId=slug&chapterId=id
- GET /api/image?source=remanga&url=https://...
- GET /api/health
`;

  zip.file('package.json', JSON.stringify(standalonePkg, null, 2));
  zip.file('tsconfig.json', JSON.stringify(standaloneTsconfig, null, 2));
  zip.file('README.md', readme);

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const etag = `"${crypto.createHash('sha1').update(buffer).digest('hex')}"`;
  cachedBackendZip = { buffer, etag };
  return cachedBackendZip;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(requestIdMiddleware, requestLoggingMiddleware);

  const downloadLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 30,
    message: 'Слишком много запросов на скачивание. Подождите немного.',
  });

  app.get('/api/download-backend', downloadLimiter, async (req, res) => {
    try {
      const { buffer, etag } = await getBackendZipBundle();
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="manga-parser-backend.zip"');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buffer);
    } catch (error) {
      logApiError(req, error, 'GET /api/download-backend');
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Не удалось сформировать архив бэкенда', requestId: res.locals.requestId } });
    }
  });

  app.use('/api', createMangaRouter());

  const distDir = path.resolve(__dirname, 'dist');

  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build not found');
      }
    });
  } else {
    app.get('/', (_req, res) => {
      res.json({
        status: 'ok',
        message: 'Сервер парсера манги запущен (без токенов и авторизации)',
        endpoints: [
          '/api/search',
          '/api/chapters',
          '/api/pages',
          '/api/downloads',
          '/api/image',
          '/api/health',
          '/api/download-backend',
        ],
      });
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });

  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer();
