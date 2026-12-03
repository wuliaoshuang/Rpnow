/**
 * 改了中间章节后的提示 (batch 4, item 11).
 *
 * When a chapter that is not the last one gets different text, the chapters
 * after it were written against the OLD text and may no longer fit. That is
 * recorded on the book — pure code, no model call:
 *
 *   book.mismatch = { chapterId, at, pending }
 *     chapterId  the EARLIEST chapter that was changed (shown as 第 N 章改过);
 *     at         when (ms);
 *     pending    ids of the later chapters that may not fit. Chapters written
 *                afterwards are not added: they were written against the new text.
 *
 * It clears itself when: the user dismisses it; every pending chapter was
 * adopted or skipped in 顺一遍 (or deleted); or the changed chapter is gone.
 *
 * 按新内容顺一遍 asks the model for a minimally adjusted version of one later
 * chapter at a time; the request builder and the reply cleaning live here.
 */

import { bookRules, rulesReminder } from './steer.js';
import {
  buildNovelSystem,
  countWords,
  newChapterId,
  planPriorChapters,
  SUMMARY_SEPARATOR,
  type NovelBook,
  type NovelChapter,
} from './types.js';

export interface MismatchMark {
  chapterId: string;
  at: number;
  pending: string[];
}

export interface MismatchInfo {
  mark: MismatchMark;
  /** 0-based index of the changed chapter. */
  index: number;
  /** 0-based indexes of the chapters that may not fit, in book order. */
  pending: number[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The live marker, or null. Stored data is read defensively; a marker that no longer applies reads as null. */
export function bookMismatch(book: Pick<NovelBook, 'chapters' | 'mismatch'>): MismatchInfo | null {
  const raw: unknown = book.mismatch;
  if (!isRecord(raw) || typeof raw.chapterId !== 'string' || !raw.chapterId || !Array.isArray(raw.pending)) return null;
  const index = book.chapters.findIndex((c) => c.id === raw.chapterId);
  if (index < 0) return null;
  const want = new Set((raw.pending as unknown[]).filter((x): x is string => typeof x === 'string' && !!x));
  const pending: number[] = [];
  book.chapters.forEach((c, i) => {
    if (i !== index && c.id && want.has(c.id)) pending.push(i);
  });
  if (!pending.length) return null;
  return {
    mark: {
      chapterId: raw.chapterId,
      at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0,
      pending: pending.map((i) => book.chapters[i]!.id!),
    },
    index,
    pending,
  };
}

/** Every chapter gets a stable id (old books have none). Returns the same book when nothing was missing. */
export function ensureChapterIds(book: NovelBook, makeId: () => string = newChapterId): NovelBook {
  if (book.chapters.every((c) => !!c.id)) return book;
  return { ...book, chapters: book.chapters.map((c) => (c.id ? c : { ...c, id: makeId() })) };
}

/**
 * Call after chapter `chapterId` may have changed (`before` → `after`).
 * When its text really is different and chapters follow it, the marker is
 * set / widened. Otherwise `after` is returned untouched.
 */
export function noteChapterChange(
  before: NovelBook,
  after: NovelBook,
  chapterId: string,
  now: number,
  makeId: () => string = newChapterId,
): NovelBook {
  const old = before.chapters.find((c) => c.id === chapterId);
  const at = after.chapters.findIndex((c) => c.id === chapterId);
  const cur = at >= 0 ? after.chapters[at] : undefined;
  if (!old || !cur || old.content === cur.content) return after;
  if (at >= after.chapters.length - 1) return after;
  const book = ensureChapterIds(after, makeId);
  const later = book.chapters.slice(at + 1).map((c) => c.id!);
  const existing = bookMismatch(book);
  // The notice names the earliest changed chapter.
  const keepExisting = !!existing && existing.index < at;
  // A pending chapter that is edited itself stays pending: it was still written against the old earlier text
  // (a find/replace does not make it fit). It is cleared by 顺一遍 / 跳过 / 不用管, never silently.
  const pending = new Set<string>([...(existing?.mark.pending ?? []), ...later]);
  if (!keepExisting) pending.delete(chapterId);
  const mark: MismatchMark = {
    chapterId: keepExisting ? existing!.mark.chapterId : chapterId,
    at: keepExisting ? existing!.mark.at : now,
    pending: book.chapters.map((c) => c.id!).filter((id) => pending.has(id)),
  };
  return { ...book, mismatch: mark };
}

/** One later chapter was dealt with (adopted or skipped). The marker goes away with the last one. */
export function resolvePending(book: NovelBook, chapterId: string): NovelBook {
  const info = bookMismatch(book);
  if (!info) return dismissMismatch(book);
  const pending = info.mark.pending.filter((id) => id !== chapterId);
  if (!pending.length) return dismissMismatch(book);
  return { ...book, mismatch: { ...info.mark, pending } };
}

/** 不用管: drop the marker. */
export function dismissMismatch(book: NovelBook): NovelBook {
  if (book.mismatch === undefined) return book;
  const { mismatch: _m, ...rest } = book;
  void _m;
  return rest;
}

/* ------------------------------------------------------------------ 顺一遍 */

/**
 * One request → a minimally adjusted version of chapter `index`, consistent
 * with everything before it. Earlier chapters go as summaries / full text by
 * the usual budget, except that the changed chapter (`changedIndex`) is always
 * sent in full: its summary was written for the old text.
 */
export function buildSmoothContext(book: NovelBook, index: number, changedIndex: number): { system: string; user: string } {
  const chapter = book.chapters[index];
  const prior = book.chapters.slice(0, index);
  const modes = planPriorChapters(prior);
  const block = prior
    .map((c, i) => {
      if (modes[i] === 'summary' && i !== changedIndex) return `【第 ${i + 1} 章 ${c.title}（剧情摘要）】\n${c.summary.trim()}`;
      return `【第 ${i + 1} 章 ${c.title}${i === changedIndex ? '（刚改过，以它为准）' : ''}】\n${c.content}`;
    })
    .join('\n\n');
  const parts: string[] = [];
  if (block) parts.push(`【前文剧情】\n${block}`);
  parts.push(`【第 ${index + 1} 章 ${chapter?.title ?? ''}（要顺一遍的这一章）】\n${chapter?.content ?? ''}`);
  parts.push(
    `第 ${changedIndex + 1} 章的内容改过了，第 ${index + 1} 章是按改之前的内容写的，可能有对不上的地方。` +
      `请只做最小的改动，让第 ${index + 1} 章和现在的前文对得上：只改确实对不上的句子，其余的文字一个字都不要动，不要润色，不要增删情节。` +
      '如果这一章本来就对得上，就把正文原样输出。' +
      '只输出这一章的完整正文：不要输出标题、摘要、解释。',
  );
  const reminder = rulesReminder(bookRules(book));
  if (reminder) parts.push(reminder);
  return { system: buildNovelSystem(book, { chapterFormat: false }), user: parts.join('\n\n') };
}

/** Clean a 顺一遍 reply: drop fences, a summary the model added anyway, and a repeated title line. Returns '' when nothing usable is left. */
export function cleanSmoothReply(text: unknown, chapter: Pick<NovelChapter, 'title'>): string {
  if (typeof text !== 'string') return '';
  let t = (text.split(SUMMARY_SEPARATOR)[0] ?? '').replace(/```[a-z]*\s*/gi, '').trim();
  const lines = t.split(/\r?\n/);
  const first = (lines[0] ?? '')
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/^[【[]|[】\]]$/g, '')
    .replace(/^第\s*[一二三四五六七八九十百千\d]+\s*章\s*/, '')
    .trim();
  const title = chapter.title.trim();
  if (lines.length > 1 && title && first === title) t = lines.slice(1).join('\n').trim();
  return t;
}

export type SmoothVerdict =
  /** Nothing usable came back. */
  | 'empty'
  /** The model says the chapter already fits (same text). */
  | 'same'
  /** Much shorter than the chapter: probably cut off or summarised — the user is warned. */
  | 'short'
  | 'changed';

/** Share of the original length below which a reply counts as suspiciously short. */
export const SMOOTH_SHORT_RATIO = 0.6;

const flat = (s: string) => s.replace(/\s+/g, '');

export function smoothVerdict(original: string, reply: string): SmoothVerdict {
  if (!reply.trim()) return 'empty';
  if (flat(original) === flat(reply)) return 'same';
  if (countWords(flat(reply)) < countWords(flat(original)) * SMOOTH_SHORT_RATIO) return 'short';
  return 'changed';
}
