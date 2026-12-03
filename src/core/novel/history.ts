/**
 * Novel version history ("never overwrite without a snapshot").
 *
 * Storage: one IndexedDB record per book under `rpnow:novel:history:<bookId>`,
 * deliberately OUTSIDE `rpnow:novel`, so the bookshelf record stays small and
 * a backup of the bookshelf never drags the history along. History is local
 * only: it is not part of the cloud backup nor of the exported backup file.
 *
 * The one rule: every destructive novel operation goes through
 * {@link snapshotThen}. It writes the snapshot(s), reads them back to make
 * sure they really landed, and only then runs the operation. If the snapshot
 * cannot be written the operation does not run.
 */

import {
  countWords,
  newChapterId,
  persistentChapter,
  type NovelBook,
  type NovelChapter,
  type NovelCharacter,
  type NovelState,
} from './types.js';

export const HISTORY_PREFIX = 'rpnow:novel:history:';

/** Caps (stated in the UI). Oldest snapshots are pruned first. */
export const HISTORY_LIMITS = {
  /** Versions kept per chapter. */
  perChapter: 30,
  /** Chapter versions kept per book in total. */
  chapterTotal: 300,
  /** Whole-book snapshots kept per book. */
  bookSnapshots: 5,
  /** Days a deleted book (and its history) stays recoverable. */
  deletedBookDays: 30,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The storage surface the history needs (matches `idbStorage`). */
export interface HistoryStorage {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export interface ChapterVersion {
  title: string;
  content: string;
  summary: string;
  wordCount: number;
  partial?: boolean;
}

export interface NovelSnapshot {
  id: string;
  /** When the snapshot was taken (ms). */
  at: number;
  /** Why, in plain Chinese (e.g. 重写前). */
  reason: string;
  kind: 'chapter' | 'book';
  /** chapter snapshots */
  chapterId?: string;
  /** Position of the chapter when the snapshot was taken (0-based). */
  chapterIndex?: number;
  chapter?: ChapterVersion;
  /** True when the operation removed the chapter from the book. */
  chapterDeleted?: boolean;
  /** book snapshots: the whole book, transient UI state dropped. */
  book?: NovelBook;
}

export interface BookHistory {
  v: 1;
  bookId: string;
  /** Book title at the last snapshot (shown for deleted books). */
  title: string;
  snapshots: NovelSnapshot[];
  /** Set while the book is deleted and still recoverable. */
  deletedAt?: number;
}

export type SnapshotInput =
  | { kind: 'chapter'; reason: string; chapterId: string; chapterIndex: number; chapter: NovelChapter; chapterDeleted?: boolean }
  | { kind: 'book'; reason: string; book: NovelBook };

export class SnapshotError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SnapshotError';
  }
}

export function historyKey(bookId: string): string {
  return `${HISTORY_PREFIX}${bookId}`;
}

export function chapterVersion(c: NovelChapter): ChapterVersion {
  return {
    title: c.title,
    content: c.content,
    summary: c.summary,
    wordCount: c.wordCount,
    ...(c.partial ? { partial: true } : {}),
  };
}

/** A book with every chapter reduced to its persistent fields. */
export function persistentBook(book: NovelBook): NovelBook {
  return { ...book, chapters: book.chapters.map(persistentChapter) };
}

function sameVersion(a: ChapterVersion | undefined, b: ChapterVersion): boolean {
  return !!a && a.title === b.title && a.content === b.content && a.summary === b.summary && !!a.partial === !!b.partial;
}

/** Apply the caps. Snapshots are kept oldest → newest. */
export function pruneSnapshots(snapshots: NovelSnapshot[]): NovelSnapshot[] {
  const drop = new Set<string>();
  const perChapter = new Map<string, NovelSnapshot[]>();
  const chapterSnaps: NovelSnapshot[] = [];
  const bookSnaps: NovelSnapshot[] = [];
  for (const s of snapshots) {
    if (s.kind === 'book') bookSnaps.push(s);
    else {
      chapterSnaps.push(s);
      const key = s.chapterId ?? '';
      const list = perChapter.get(key) ?? [];
      list.push(s);
      perChapter.set(key, list);
    }
  }
  for (const list of perChapter.values()) {
    for (const s of list.slice(0, Math.max(0, list.length - HISTORY_LIMITS.perChapter))) drop.add(s.id);
  }
  const keptChapters = chapterSnaps.filter((s) => !drop.has(s.id));
  for (const s of keptChapters.slice(0, Math.max(0, keptChapters.length - HISTORY_LIMITS.chapterTotal))) drop.add(s.id);
  for (const s of bookSnaps.slice(0, Math.max(0, bookSnaps.length - HISTORY_LIMITS.bookSnapshots))) drop.add(s.id);
  return snapshots.filter((s) => !drop.has(s.id));
}

export interface DeletedBookEntry {
  bookId: string;
  title: string;
  deletedAt: number;
  /** When the book and its history will be removed for good. */
  expiresAt: number;
  /** The newest whole-book snapshot (what a restore brings back). */
  book: NovelBook;
  snapshotId: string;
}

let snapSeq = 0;

export class NovelHistoryStore {
  /** Serialises read-modify-write cycles so two snapshots never clobber each other. */
  private queue: Promise<unknown> = Promise.resolve();

  private readonly storage: HistoryStorage;
  private readonly now: () => number;

  constructor(storage: HistoryStorage, now: () => number = () => Date.now()) {
    this.storage = storage;
    this.now = now;
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async load(bookId: string): Promise<BookHistory> {
    const rec = await this.storage.get<BookHistory>(historyKey(bookId));
    if (rec && Array.isArray(rec.snapshots)) return rec;
    return { v: 1, bookId, title: '', snapshots: [] };
  }

  /**
   * Write snapshots for one book and verify they landed.
   * Throws {@link SnapshotError} when they did not; nothing else may proceed then.
   * `markDeleted`: the book is about to leave the bookshelf (keeps it listed in 最近删除).
   */
  add(bookId: string, title: string, inputs: SnapshotInput[], opts: { markDeleted?: boolean } = {}): Promise<NovelSnapshot[]> {
    return this.run(async () => {
      const key = historyKey(bookId);
      let rec: BookHistory;
      try {
        rec = await this.load(bookId);
      } catch (err) {
        throw new SnapshotError('读取历史版本失败', { cause: err });
      }
      const at = this.now();
      const result: NovelSnapshot[] = [];
      const snapshots = [...rec.snapshots];
      for (const input of inputs) {
        if (input.kind === 'chapter') {
          const version = chapterVersion(input.chapter);
          // Same content as the newest version of this chapter: already safe, do not duplicate.
          let latest: NovelSnapshot | undefined;
          for (let i = snapshots.length - 1; i >= 0; i--) {
            const s = snapshots[i]!;
            if (s.kind === 'chapter' && s.chapterId === input.chapterId) {
              latest = s;
              break;
            }
          }
          if (latest && sameVersion(latest.chapter, version) && !input.chapterDeleted && !latest.chapterDeleted) {
            result.push(latest);
            continue;
          }
          const snap: NovelSnapshot = {
            id: newSnapshotId(at),
            at,
            reason: input.reason,
            kind: 'chapter',
            chapterId: input.chapterId,
            chapterIndex: input.chapterIndex,
            chapter: version,
            ...(input.chapterDeleted ? { chapterDeleted: true } : {}),
          };
          snapshots.push(snap);
          result.push(snap);
        } else {
          const snap: NovelSnapshot = {
            id: newSnapshotId(at),
            at,
            reason: input.reason,
            kind: 'book',
            book: persistentBook(input.book),
          };
          snapshots.push(snap);
          result.push(snap);
        }
      }
      const next: BookHistory = {
        v: 1,
        bookId,
        title: title || rec.title,
        snapshots: pruneSnapshots(snapshots),
        ...(opts.markDeleted ? { deletedAt: at } : rec.deletedAt ? { deletedAt: rec.deletedAt } : {}),
      };
      try {
        await this.storage.set(key, next);
      } catch (err) {
        throw new SnapshotError('历史版本写入失败', { cause: err });
      }
      // Read back: a storage layer that silently drops writes must not count as success.
      let check: BookHistory | undefined;
      try {
        check = await this.storage.get<BookHistory>(key);
      } catch (err) {
        throw new SnapshotError('历史版本写入后无法确认', { cause: err });
      }
      const ids = new Set((check?.snapshots ?? []).map((s) => s.id));
      for (const s of result) {
        if (!ids.has(s.id)) throw new SnapshotError('历史版本没有写进去');
      }
      if (opts.markDeleted && !check?.deletedAt) throw new SnapshotError('历史版本没有写进去');
      return result;
    });
  }

  /** Books that were deleted and can still be restored, newest deletion first. */
  async listDeleted(): Promise<DeletedBookEntry[]> {
    const keys = await this.storage.keys(HISTORY_PREFIX);
    const out: DeletedBookEntry[] = [];
    for (const key of keys) {
      const rec = await this.storage.get<BookHistory>(key);
      if (!rec?.deletedAt) continue;
      let snap: NovelSnapshot | undefined;
      for (let i = rec.snapshots.length - 1; i >= 0; i--) {
        if (rec.snapshots[i]!.kind === 'book' && rec.snapshots[i]!.book) {
          snap = rec.snapshots[i]!;
          break;
        }
      }
      if (!snap?.book) continue;
      out.push({
        bookId: rec.bookId,
        title: rec.title || snap.book.title,
        deletedAt: rec.deletedAt,
        expiresAt: rec.deletedAt + HISTORY_LIMITS.deletedBookDays * DAY_MS,
        book: snap.book,
        snapshotId: snap.id,
      });
    }
    return out.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  /** Remove deleted books whose retention period is over. Returns how many were removed. */
  async pruneExpired(): Promise<number> {
    const keys = await this.storage.keys(HISTORY_PREFIX);
    const now = this.now();
    let removed = 0;
    for (const key of keys) {
      const rec = await this.storage.get<BookHistory>(key);
      if (rec?.deletedAt && now - rec.deletedAt > HISTORY_LIMITS.deletedBookDays * DAY_MS) {
        await this.storage.remove(key);
        removed++;
      }
    }
    return removed;
  }

  /** The book is back on the shelf: it is no longer "deleted". */
  markRestored(bookId: string): Promise<void> {
    return this.run(async () => {
      const rec = await this.load(bookId);
      if (!rec.deletedAt) return;
      const { deletedAt: _gone, ...rest } = rec;
      void _gone;
      await this.storage.set(historyKey(bookId), rest);
    });
  }

  /** Remove a deleted book and its history for good (explicit user action). */
  purge(bookId: string): Promise<void> {
    return this.run(() => this.storage.remove(historyKey(bookId)));
  }
}

function newSnapshotId(at: number): string {
  snapSeq = (snapSeq + 1) % 1_000_000;
  return `snap_${at.toString(36)}_${snapSeq.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface SnapshotRequest {
  bookId: string;
  title: string;
  inputs: SnapshotInput[];
  markDeleted?: boolean;
}

/**
 * THE guard. Every destructive novel operation goes through here:
 * snapshots first (written and verified), then `apply`. If any snapshot
 * fails, `apply` is never called and the {@link SnapshotError} propagates.
 */
export async function snapshotThen<T>(
  store: NovelHistoryStore,
  requests: SnapshotRequest[],
  apply: () => T | Promise<T>,
): Promise<T> {
  for (const r of requests) {
    if (!r.inputs.length && !r.markDeleted) continue;
    await store.add(r.bookId, r.title, r.inputs, { markDeleted: r.markDeleted });
  }
  return apply();
}

// ------------------------------------------------------------ pure helpers

/** A chapter worth protecting: it has text (or a summary) that would be lost. */
export function chapterHasContent(c: Pick<NovelChapter, 'content' | 'summary'>): boolean {
  return c.content.trim() !== '' || c.summary.trim() !== '';
}

/**
 * The snapshot input for "chapter `index` of `book` is about to change".
 * Returns the (possibly new) stable chapter id; the caller must store that id
 * on the chapter so the history stays attached to it. No input is produced
 * for an empty chapter — there is nothing to lose.
 */
export function chapterSnapshotInput(
  book: NovelBook,
  index: number,
  reason: string,
  opts: { deleted?: boolean } = {},
): { chapterId: string; inputs: SnapshotInput[] } {
  const chapter = book.chapters[index];
  if (!chapter) return { chapterId: newChapterId(), inputs: [] };
  const chapterId = chapter.id ?? newChapterId();
  if (!chapterHasContent(chapter)) return { chapterId, inputs: [] };
  return {
    chapterId,
    inputs: [
      {
        kind: 'chapter',
        reason,
        chapterId,
        chapterIndex: index,
        chapter,
        ...(opts.deleted ? { chapterDeleted: true } : {}),
      },
    ],
  };
}

/** Put a chapter version back: replace the live chapter, or re-insert a deleted one. */
export function applyChapterSnapshot(book: NovelBook, snap: NovelSnapshot): NovelBook {
  if (snap.kind !== 'chapter' || !snap.chapter) return book;
  const v = snap.chapter;
  const restored = (base: NovelChapter | undefined): NovelChapter => {
    const { partial: _p, ...rest } = base ?? ({ comments: [] } as unknown as NovelChapter);
    void _p;
    return {
      ...rest,
      id: snap.chapterId,
      title: v.title,
      content: v.content,
      summary: v.summary,
      wordCount: countWords(v.content),
      comments: base?.comments ?? [],
      ...(v.partial ? { partial: true } : {}),
      tempTitle: undefined,
      tempContent: undefined,
    };
  };
  const at = book.chapters.findIndex((c) => c.id && c.id === snap.chapterId);
  if (at >= 0) {
    return { ...book, chapters: book.chapters.map((c, i) => (i === at ? restored(c) : c)) };
  }
  const chapters = [...book.chapters];
  const pos = Math.max(0, Math.min(snap.chapterIndex ?? chapters.length, chapters.length));
  chapters.splice(pos, 0, restored(undefined));
  return { ...book, chapters };
}

/** Put a whole-book snapshot back on the shelf (replace the live book or re-add it). */
export function applyBookSnapshot(novel: NovelState, snap: NovelSnapshot, now: number = Date.now()): NovelState {
  if (snap.kind !== 'book' || !snap.book) return novel;
  const book: NovelBook = { ...snap.book, updatedAt: now };
  const exists = novel.books.some((b) => b.id === book.id);
  const books = exists ? novel.books.map((b) => (b.id === book.id ? book : b)) : [...novel.books, book];
  return { ...novel, books, activeBookId: novel.activeBookId ?? book.id };
}

/** A character worth protecting: something was typed into it. */
export function characterHasContent(c: Pick<NovelCharacter, 'name' | 'role' | 'desc'>): boolean {
  return c.name.trim() !== '' || (c.role ?? '').trim() !== '' || c.desc.trim() !== '';
}

function bookWithoutCharacters(book: NovelBook): string {
  return JSON.stringify({ ...persistentBook(book), characters: [], updatedAt: 0 });
}

/**
 * The book without one character. Exactly one is removed: the one at `index`
 * when it has this id, otherwise the first with this id (ids are timestamps and
 * old data may repeat them). Other characters keep their order.
 */
export function removeCharacter(book: NovelBook, characterId: string, index?: number): NovelBook {
  const at =
    index !== undefined && book.characters[index]?.id === characterId
      ? index
      : book.characters.findIndex((c) => c.id === characterId);
  if (at < 0) return book;
  return { ...book, characters: book.characters.filter((_, i) => i !== at) };
}

/**
 * Snapshot requests for "character `characterId` of `book` is about to be
 * deleted": ONE whole-book snapshot (characters live on the book, and a
 * whole-book restore brings them back). Nothing is produced when the
 * character does not exist or is still blank — there is nothing to lose.
 */
export function deleteCharacterRequests(
  book: NovelBook,
  characterId: string,
  existing: NovelSnapshot[] = [],
  index?: number,
): SnapshotRequest[] {
  const target =
    index !== undefined && book.characters[index]?.id === characterId
      ? book.characters[index]
      : book.characters.find((c) => c.id === characterId);
  if (!target || !characterHasContent(target)) return [];
  // Already safe: the newest whole-book version has this exact character and the
  // rest of the book has not changed since (e.g. deleting several characters in
  // a row). Do not duplicate — whole-book versions are capped and a duplicate
  // would push out an older one.
  let latest: NovelSnapshot | undefined;
  for (let i = existing.length - 1; i >= 0; i--) {
    if (existing[i]!.kind === 'book' && existing[i]!.book) {
      latest = existing[i]!;
      break;
    }
  }
  if (
    latest?.book &&
    bookWithoutCharacters(latest.book) === bookWithoutCharacters(book) &&
    latest.book.characters.some((c) => JSON.stringify(c) === JSON.stringify(target))
  ) {
    return [];
  }
  return [{ bookId: book.id, title: book.title, inputs: [{ kind: 'book', reason: '删除角色前', book }] }];
}

/** Plain-text form of a whole book, for the book-level diff. */
export function bookDiffText(book: NovelBook): string {
  const parts: string[] = [`书名：${book.title || '无题'}`];
  if (book.worldView.trim()) parts.push('', '世界观：', book.worldView.trim());
  if ((book.outline ?? '').trim()) parts.push('', '大纲：', (book.outline ?? '').trim());
  if (book.characters.length) {
    parts.push('', '角色：');
    book.characters.forEach((c, i) => {
      const role = (c.role ?? '').trim();
      const desc = c.desc.trim();
      parts.push(`${c.name.trim() || `角色 ${i + 1}`}${role ? `（${role}）` : ''}${desc ? `：${desc}` : ''}`);
    });
  }
  book.chapters.forEach((c, i) => {
    parts.push('', `第 ${i + 1} 章 ${c.title}`, c.content);
  });
  return parts.join('\n');
}

/**
 * Snapshot requests for "the whole bookshelf is about to be replaced by
 * `incoming`" (cloud restore, backup-file import, clear-all).
 * Every local book that would change gets a whole-book snapshot; books that
 * would disappear are also marked deleted so they show up in 最近删除.
 */
export function replaceShelfRequests(local: NovelState, incoming: NovelState, reason: string): SnapshotRequest[] {
  const next = new Map(incoming.books.map((b) => [b.id, b] as const));
  const out: SnapshotRequest[] = [];
  for (const book of local.books) {
    const other = next.get(book.id);
    if (other && JSON.stringify(persistentBook(other)) === JSON.stringify(persistentBook(book))) continue;
    out.push({
      bookId: book.id,
      title: book.title,
      inputs: [{ kind: 'book', reason, book }],
      ...(other ? {} : { markDeleted: true }),
    });
  }
  return out;
}
