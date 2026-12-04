import type { ChapterItem, SearchItem, SourceId } from '../../types/manga.ts';
import { getDesuChapters, getDesuPages, searchDesu } from './desu.ts';
import { getMangaDexChapters, getMangaDexPages, searchMangaDex } from './mangadex.ts';
import { getMangaHubChapters, getMangaHubPages, searchMangaHub } from './mangahub.ts';
import { getMangaLibChapters, getMangaLibPages, searchMangaLib } from './mangalib.ts';
import { getMangaPoiskChapters, getMangaPoiskPages, searchMangaPoisk } from './mangapoisk.ts';
import { getReadMangaChapters, getReadMangaPages, searchReadManga } from './readmanga.ts';
import { getReMangaChapters, getReMangaPages, searchReManga } from './remanga.ts';
import { SourceError } from './utils.ts';

export function assertSourceId(value: string | undefined): SourceId {
  if (
    value === 'remanga' ||
    value === 'mangalib' ||
    value === 'readmanga' ||
    value === 'mangapoisk' ||
    value === 'desu' ||
    value === 'mangahub' ||
    value === 'mangadex'
  ) {
    return value;
  }
  throw new SourceError('Указан неизвестный источник манги', 400);
}

export async function searchBySource(source: SourceId, query: string): Promise<SearchItem[]> {
  switch (source) {
    case 'remanga':
      return searchReManga(query);
    case 'mangalib':
      return searchMangaLib(query);
    case 'readmanga':
      return searchReadManga(query);
    case 'mangapoisk':
      return searchMangaPoisk(query);
    case 'desu':
      return searchDesu(query);
    case 'mangahub':
      return searchMangaHub(query);
    case 'mangadex':
      return searchMangaDex(query);
  }
}

export async function chaptersBySource(source: SourceId, mangaId: string): Promise<ChapterItem[]> {
  switch (source) {
    case 'remanga':
      return getReMangaChapters(mangaId);
    case 'mangalib':
      return getMangaLibChapters(mangaId);
    case 'readmanga':
      return getReadMangaChapters(mangaId);
    case 'mangapoisk':
      return getMangaPoiskChapters(mangaId);
    case 'desu':
      return getDesuChapters(mangaId);
    case 'mangahub':
      return getMangaHubChapters(mangaId);
    case 'mangadex':
      return getMangaDexChapters(mangaId);
  }
}

export async function pagesBySource(
  source: SourceId,
  mangaId: string,
  chapterId: string
): Promise<string[]> {
  switch (source) {
    case 'remanga':
      return getReMangaPages(chapterId);
    case 'mangalib':
      return getMangaLibPages(mangaId, chapterId);
    case 'readmanga':
      return getReadMangaPages(chapterId);
    case 'mangapoisk':
      return getMangaPoiskPages(chapterId);
    case 'desu':
      return getDesuPages(mangaId, chapterId);
    case 'mangahub':
      return getMangaHubPages(chapterId);
    case 'mangadex':
      return getMangaDexPages(chapterId);
  }
}
