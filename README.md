# Парсер манги (без токенов и авторизации)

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

## HTTP-маршруты

- GET /api/search?source=remanga&q=название
- GET /api/chapters?source=remanga&mangaId=slug
- GET /api/pages?source=remanga&mangaId=slug&chapterId=id
- GET /api/image?source=remanga&url=https://...
- GET /api/health


## Скачивание и хранение глав

Хранилище по умолчанию: `./data/downloads`. Для постоянного хранения на сервере задайте `DOWNLOADS_DIR` и подключите к этой папке persistent volume. Каждая глава сохраняется ZIP-архивом с папкой `pages/` и файлом `chapter.json`; метаданные хранятся отдельно для списка загрузок.

- `POST /api/downloads` — скачать главу. JSON: `{ "source": "mangalib", "mangaId": "...", "chapterId": "...", "mangaTitle": "...", "chapterTitle": "..." }`.
- `GET /api/downloads` — список сохранённых глав.
- `GET /api/downloads/:id/file` — скачать ZIP-файл главы.
- `DELETE /api/downloads/:id` — удалить главу из хранилища.

Ограничения: до 250 страниц на главу, до 20 МБ на страницу и до 500 МБ на архив. Скачивание выполняется последовательно, чтобы не перегружать источники.

## Единый формат ошибок

Все JSON-ошибки API возвращаются в форме `{ "error": { "code": "...", "message": "...", "requestId": "...", "details": {} } }`. `details` необязателен. Основные коды: `VALIDATION_ERROR`, `SOURCE_UNAVAILABLE`, `UPSTREAM_ERROR`, `NOT_FOUND`, `RATE_LIMITED`, `DOWNLOAD_FAILED`, `STORAGE_ERROR`, `PAYLOAD_TOO_LARGE`, `INTERNAL_ERROR`. Идентификатор запроса также передаётся в заголовке `X-Request-Id`.
