export type SourceId =
  | 'remanga'
  | 'mangalib'
  | 'readmanga'
  | 'mangapoisk'
  | 'desu'
  | 'mangahub'
  | 'mangadex';

export interface SourceOption {
  id: SourceId;
  label: string;
}

export const SOURCES: SourceOption[] = [
  { id: 'remanga', label: 'ReManga' },
  { id: 'mangalib', label: 'MangaLib' },
  { id: 'readmanga', label: 'ReadManga' },
  { id: 'mangapoisk', label: 'MangaPoisk' },
  { id: 'desu', label: 'Desu.uno' },
  { id: 'mangahub', label: 'MangaHub' },
  { id: 'mangadex', label: 'MangaDex (RU)' },
];

export interface SearchItem {
  id: string;
  source: SourceId;
  title: string;
  coverUrl: string | null;
  /** Normalized metadata when the upstream source exposes it. */
  type?: string | null;
  status?: string | null;
  rating?: number | null;
  ratingVotes?: number | null;
  ageRating?: string | null;
  contentMarking?: string[];
  isLicensed?: boolean | null;
}

export interface ChapterItem {
  id: string;
  volume: string;
  number: string;
  title: string;
}

export interface ChapterPagesResponse {
  chapterId: string;
  pages: string[];
}
