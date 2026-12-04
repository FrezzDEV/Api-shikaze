import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import type { ChapterItem, SourceId } from '../types/manga.ts';
import { ApiError } from './errors.ts';
import { pagesBySource } from './parsers/index.ts';
import { BROWSER_UA, fetchWithTimeout, validateExternalUrl } from './parsers/utils.ts';

const ROOT = path.resolve(process.env.DOWNLOADS_DIR || './data/downloads');
const MAX_PAGES = 250;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;

function resolvePageUrl(raw: string): URL {
  // Parsers often return same-origin /api/image proxy URLs; unwrap them before
  // fetching so the archive stores original page bytes rather than proxy output.
  if (raw.startsWith('/api/image?')) {
    const proxy = new URL(raw, 'http://localhost');
    const target = proxy.searchParams.get('url');
    if (!target) throw new Error('Missing proxied image URL');
    return validateExternalUrl(target);
  }
  return validateExternalUrl(raw);
}

export interface StoredChapter {
  id: string; source: SourceId; mangaId: string; mangaTitle: string;
  chapter: ChapterItem; pageCount: number; sizeBytes: number; createdAt: string; fileName: string;
}

function safeName(value: string): string {
  return value.normalize('NFKC').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 80) || 'chapter';
}
async function ensureRoot(): Promise<void> { await mkdir(ROOT, { recursive: true }); }
async function readMetadata(id: string): Promise<StoredChapter> {
  try { return JSON.parse(await readFile(path.join(ROOT, `${id}.json`), 'utf8')) as StoredChapter; }
  catch { throw new ApiError('Скачанная глава не найдена', 404, 'NOT_FOUND'); }
}

export async function listStoredChapters(): Promise<StoredChapter[]> {
  await ensureRoot();
  const files = (await readdir(ROOT)).filter((name) => name.endsWith('.json'));
  const entries = await Promise.all(files.map(async (name) => {
    try { return JSON.parse(await readFile(path.join(ROOT, name), 'utf8')) as StoredChapter; } catch { return null; }
  }));
  return entries.filter((item): item is StoredChapter => item !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getStoredChapterFile(id: string): Promise<{ metadata: StoredChapter; path: string }> {
  if (!/^[\w-]{1,80}$/.test(id)) throw new ApiError('Некорректный идентификатор загрузки', 400, 'VALIDATION_ERROR');
  const metadata = await readMetadata(id);
  const filePath = path.join(ROOT, metadata.fileName);
  try { await stat(filePath); } catch { throw new ApiError('Файл главы отсутствует в хранилище', 404, 'NOT_FOUND'); }
  return { metadata, path: filePath };
}

export async function deleteStoredChapter(id: string): Promise<void> {
  if (!/^[\w-]{1,80}$/.test(id)) throw new ApiError('Некорректный идентификатор загрузки', 400, 'VALIDATION_ERROR');
  const metadata = await readMetadata(id);
  await Promise.all([rm(path.join(ROOT, metadata.fileName), { force: true }), rm(path.join(ROOT, `${id}.json`), { force: true })]);
}

export async function downloadChapter(input: { source: SourceId; mangaId: string; mangaTitle?: string; chapterId: string; chapterTitle?: string }): Promise<StoredChapter> {
  const pages = await pagesBySource(input.source, input.mangaId, input.chapterId);
  if (!pages.length) throw new ApiError('Источник не вернул страницы главы', 502, 'UPSTREAM_ERROR');
  if (pages.length > MAX_PAGES) throw new ApiError('В главе слишком много страниц для скачивания', 413, 'PAYLOAD_TOO_LARGE', { maxPages: MAX_PAGES });

  const zip = new JSZip(); let totalBytes = 0;
  for (let index = 0; index < pages.length; index++) {
    let url: URL;
    try { url = resolvePageUrl(pages[index]); }
    catch { throw new ApiError('Источник вернул недопустимую ссылку страницы', 502, 'UPSTREAM_ERROR', { page: index + 1 }); }
    const response = await fetchWithTimeout(url.toString(), { headers: { 'User-Agent': BROWSER_UA, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8', Referer: url.origin } }, 25000, 2);
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok || !contentType.startsWith('image/')) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError(`Не удалось скачать страницу ${index + 1}`, 502, 'UPSTREAM_ERROR', { page: index + 1, upstreamStatus: response.status });
    }
    if (Number(response.headers.get('content-length') || 0) > MAX_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError(`Страница ${index + 1} превышает допустимый размер`, 413, 'PAYLOAD_TOO_LARGE');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new ApiError(`Пустой ответ для страницы ${index + 1}`, 502, 'UPSTREAM_ERROR');
    const chunks: Uint8Array[] = []; let pageBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pageBytes += value.byteLength;
        if (pageBytes > MAX_IMAGE_BYTES || totalBytes + pageBytes > MAX_ARCHIVE_BYTES) {
          await reader.cancel();
          throw new ApiError(`Страница ${index + 1} превышает допустимый размер`, 413, 'PAYLOAD_TOO_LARGE');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), pageBytes);
    totalBytes += bytes.length;
    if (totalBytes > MAX_ARCHIVE_BYTES) throw new ApiError('Глава превышает лимит размера архива', 413, 'PAYLOAD_TOO_LARGE');
    const ext = contentType.includes('webp') ? 'webp' : contentType.includes('png') ? 'png' : contentType.includes('avif') ? 'avif' : 'jpg';
    zip.file(`pages/${String(index + 1).padStart(3, '0')}.${ext}`, bytes);
  }

  const id = randomUUID(); const createdAt = new Date().toISOString();
  const chapter: ChapterItem = { id: input.chapterId, volume: '', number: '', title: input.chapterTitle || '' };
  const metadata: StoredChapter = {
    id, source: input.source, mangaId: input.mangaId, mangaTitle: input.mangaTitle || input.mangaId,
    chapter, pageCount: pages.length, sizeBytes: totalBytes, createdAt,
    fileName: `${safeName(input.mangaTitle || input.mangaId)}_${safeName(input.chapterTitle || input.chapterId)}_${id.slice(0, 8)}.zip`,
  };
  zip.file('chapter.json', JSON.stringify(metadata, null, 2));
  const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 5 } });
  if (archive.length > MAX_ARCHIVE_BYTES) throw new ApiError('Сжатый архив превышает допустимый размер', 413, 'PAYLOAD_TOO_LARGE');
  await ensureRoot();
  const tempPath = path.join(ROOT, `.${id}.tmp`); const finalPath = path.join(ROOT, metadata.fileName);
  try {
    await writeFile(tempPath, archive, { flag: 'wx' });
    await rename(tempPath, finalPath);
    await writeFile(path.join(ROOT, `${id}.json`), JSON.stringify(metadata, null, 2), { flag: 'wx' });
  } catch {
    await rm(tempPath, { force: true }); await rm(finalPath, { force: true });
    throw new ApiError('Не удалось сохранить главу на диск', 500, 'STORAGE_ERROR');
  }
  return metadata;
}
