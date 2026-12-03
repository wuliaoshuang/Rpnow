/**
 * 续写分支 (batch 4, item 10): the newest chapter can have a few candidate
 * versions ("几条路") side by side until the user keeps one.
 *
 * Model, kept deliberately simple:
 *   - the chapter's own title / content / summary is candidate 1 and is never
 *     touched by writing another candidate (so nothing is overwritten);
 *   - the other candidates live on the chapter as the OPTIONAL `alts` field;
 *   - only the LAST chapter of a book can have live candidates. `liveAlts`
 *     ignores `alts` anywhere else, and the UI blocks the operations that
 *     would move the chapter away from the end while candidates are undecided;
 *   - 留这条 makes one candidate the chapter; the others are handed back as
 *     chapter versions so the caller can store them in the history first.
 *
 * Everything here is pure and reads stored data defensively.
 */

import type { NovelBook, NovelChapter } from './types.js';

export interface ChapterAlt {
  id: string;
  title: string;
  content: string;
  summary: string;
  wordCount: number;
  /** When it was written (ms). */
  at: number;
  /** Stopped or failed half-way. */
  partial?: boolean;
}

/** Caps (stated in the UI). `max` counts every candidate, the chapter itself included. */
export const ALT_LIMITS = { max: 3, avoidChars: 200 } as const;

/** Id of the candidate that is the chapter itself. */
export const CURRENT_CANDIDATE = 'current';

export interface Candidate {
  /** `CURRENT_CANDIDATE` or the alt's id. */
  id: string;
  title: string;
  content: string;
  summary: string;
  wordCount: number;
  partial: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function chars(text: string): number {
  return [...text].length;
}

let altSeq = 0;
export function newAltId(): string {
  altSeq = (altSeq + 1) % 1_000_000;
  return `alt_${Date.now().toString(36)}_${altSeq.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** The stored alternatives of a chapter, read defensively (malformed entries are dropped). */
export function chapterAlts(chapter: Pick<NovelChapter, 'alts'> | undefined): ChapterAlt[] {
  const raw: unknown = chapter?.alts;
  if (!Array.isArray(raw)) return [];
  const out: ChapterAlt[] = [];
  const seen = new Set<string>();
  for (const a of raw as unknown[]) {
    if (!isRecord(a) || typeof a.id !== 'string' || !a.id || a.id === CURRENT_CANDIDATE || seen.has(a.id)) continue;
    if (typeof a.content !== 'string' || !a.content.trim()) continue;
    seen.add(a.id);
    out.push({
      id: a.id,
      title: typeof a.title === 'string' ? a.title : '',
      content: a.content,
      summary: typeof a.summary === 'string' ? a.summary : '',
      wordCount: chars(a.content),
      at: typeof a.at === 'number' && Number.isFinite(a.at) ? a.at : 0,
      ...(a.partial === true ? { partial: true } : {}),
    });
    if (out.length >= ALT_LIMITS.max - 1) break;
  }
  return out;
}

/** The live alternatives of a book: only the last chapter can have them. */
export function liveAlts(book: Pick<NovelBook, 'chapters'>): { index: number; chapter: NovelChapter; alts: ChapterAlt[] } | null {
  const index = book.chapters.length - 1;
  const chapter = book.chapters[index];
  if (!chapter) return null;
  const alts = chapterAlts(chapter);
  return alts.length ? { index, chapter, alts } : null;
}

/** How many candidates the last chapter has when it is undecided (0 = nothing to decide). */
export function undecidedCount(book: Pick<NovelBook, 'chapters'>): number {
  const live = liveAlts(book);
  return live ? live.alts.length + 1 : 0;
}

/** Another candidate may be written for the last chapter. */
export function canAddAlt(book: Pick<NovelBook, 'chapters'>): boolean {
  const last = book.chapters[book.chapters.length - 1];
  if (!last || !last.content.trim()) return false;
  return chapterAlts(last).length + 1 < ALT_LIMITS.max;
}

/** Every candidate of a chapter, the chapter itself first. */
export function candidatesOf(chapter: NovelChapter): Candidate[] {
  return [
    {
      id: CURRENT_CANDIDATE,
      title: chapter.title,
      content: chapter.content,
      summary: chapter.summary,
      wordCount: chapter.wordCount,
      partial: !!chapter.partial,
    },
    ...chapterAlts(chapter).map((a) => ({ id: a.id, title: a.title, content: a.content, summary: a.summary, wordCount: a.wordCount, partial: !!a.partial })),
  ];
}

/**
 * Add a candidate to chapter `chapterId`. Nothing changes (same book returned)
 * when that chapter is not the last one, is empty, or the cap is reached.
 */
export function addAlt(book: NovelBook, chapterId: string, alt: Omit<ChapterAlt, 'wordCount'>): NovelBook {
  const index = book.chapters.length - 1;
  const last = book.chapters[index];
  if (!last || !last.id || last.id !== chapterId || !canAddAlt(book) || !alt.content.trim()) return book;
  const next: ChapterAlt = {
    id: alt.id,
    title: alt.title,
    content: alt.content,
    summary: alt.summary,
    wordCount: chars(alt.content),
    at: alt.at,
    ...(alt.partial ? { partial: true } : {}),
  };
  return { ...book, chapters: book.chapters.map((c, i) => (i === index ? { ...c, alts: [...chapterAlts(c), next] } : c)) };
}

export interface KeepResult {
  book: NovelBook;
  /** The candidates that were not kept, as chapter-shaped versions (for the history). */
  discarded: NovelChapter[];
}

/**
 * 留这条: candidate `keepId` becomes the chapter, `alts` is cleared.
 * Returns null when the chapter is not the last one, has no alternatives, or
 * the candidate does not exist — nothing may be changed then.
 */
export function keepCandidate(book: NovelBook, chapterId: string, keepId: string): KeepResult | null {
  const live = liveAlts(book);
  if (!live || !live.chapter.id || live.chapter.id !== chapterId) return null;
  const all = candidatesOf(live.chapter);
  const keep = all.find((c) => c.id === keepId);
  if (!keep) return null;
  const discarded: NovelChapter[] = all
    .filter((c) => c.id !== keepId)
    .map((c) => ({
      id: chapterId,
      title: c.title,
      content: c.content,
      summary: c.summary,
      wordCount: chars(c.content),
      comments: [],
      ...(c.partial ? { partial: true } : {}),
    }));
  const { alts: _alts, partial: _partial, ...rest } = live.chapter;
  void _alts;
  void _partial;
  const kept: NovelChapter =
    keepId === CURRENT_CANDIDATE
      ? { ...rest, ...(live.chapter.partial ? { partial: true } : {}) }
      : {
          ...rest,
          title: keep.title,
          content: keep.content,
          summary: keep.summary,
          wordCount: chars(keep.content),
          tempTitle: undefined,
          tempContent: undefined,
          ...(keep.partial ? { partial: true } : {}),
        };
  // A drift check belongs to the text it was run on; the hash makes it read as stale by itself.
  return { book: { ...book, chapters: book.chapters.map((c, i) => (i === live.index ? kept : c)) }, discarded };
}

/** What is sent about the versions that already exist, so the new one goes somewhere else. */
export function avoidVersions(chapter: NovelChapter): string[] {
  return candidatesOf(chapter)
    .map((c) => {
      const summary = c.summary.trim();
      if (summary) return summary;
      const flat = c.content.replace(/\s+/g, ' ').trim();
      const cut = [...flat];
      return cut.length > ALT_LIMITS.avoidChars ? `${cut.slice(0, ALT_LIMITS.avoidChars).join('')}……` : flat;
    })
    .filter(Boolean);
}
