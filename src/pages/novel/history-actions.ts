/**
 * Novel mutations that must never lose text.
 *
 * Every destructive path in the novel UI calls one of the `guarded*`
 * functions here. They all funnel through `snapshotThen` (core/novel/history):
 * the snapshot is written and verified first; when that fails the operation
 * is cancelled and the user is told.
 *
 * All of them read the LATEST store state (not a React closure), so they are
 * safe to call from long-running loops such as multi-chapter generation.
 */

import { useApp } from '@/state/store.js';
import { idbStorage } from '@/core/storage/index.js';
import {
  NovelHistoryStore,
  applyBookSnapshot,
  applyChapterSnapshot,
  chapterSnapshotInput,
  deleteCharacterRequests,
  removeCharacter,
  replaceShelfRequests,
  snapshotThen,
  type DeletedBookEntry,
  type NovelSnapshot,
  type SnapshotRequest,
} from '@/core/novel/history.js';
import type { NovelBook, NovelState } from '@/core/novel/types.js';
import { keepCandidate } from '@/core/novel/alts.js';
import { noteChapterChange } from '@/core/novel/mismatch.js';
import { toast } from '@/components/ui/toast.js';

export const novelHistory = new NovelHistoryStore(idbStorage);

/** Bumped after every history write so open history views reload. */
let historyVersion = 0;
const listeners = new Set<() => void>();
export function subscribeHistory(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function getHistoryVersion(): number {
  return historyVersion;
}
function bumpHistory(): void {
  historyVersion++;
  for (const fn of [...listeners]) fn();
}

export function liveNovel(): NovelState {
  return useApp.getState().novel;
}

export function liveBook(bookId: string): NovelBook | undefined {
  return liveNovel().books.find((b) => b.id === bookId);
}

/** Non-destructive update of one book, based on the latest store state. */
export async function mutateBook(bookId: string, fn: (b: NovelBook) => NovelBook): Promise<void> {
  const novel = liveNovel();
  const book = novel.books.find((b) => b.id === bookId);
  if (!book) return;
  const next = { ...fn(book), updatedAt: Date.now() };
  await useApp.getState().saveNovel({ ...novel, books: novel.books.map((b) => (b.id === bookId ? next : b)) });
}

function reportBlocked(err: unknown): void {
  console.warn('[novel] 历史版本写入失败，操作已取消', err);
  toast.error('没有执行', '旧内容存不进历史版本。为了不丢稿，这次操作已取消。');
}

async function guarded<T>(requests: SnapshotRequest[], apply: () => T | Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    const value = await snapshotThen(novelHistory, requests, apply);
    bumpHistory();
    return { ok: true, value };
  } catch (err) {
    reportBlocked(err);
    return { ok: false };
  }
}

/**
 * Change (or delete) one chapter, snapshotting its current content first.
 * `apply` receives the latest book and the chapter's stable id and returns
 * the new book. Returns false when the snapshot could not be written (the
 * change was NOT applied) or the chapter no longer exists.
 *
 * Batch 4: this is also the ONE place that notices "a chapter that is not the
 * last one now reads differently" and records it on the book (`mismatch`), so
 * every path that changes a chapter — manual edit, rewrite, 接着写, partial
 * rewrite, find/replace, restoring a version — is covered without each of
 * them having to remember. `noMark` is for 顺一遍, which is the cure, not a
 * new change.
 */
export async function guardedChapterChange(
  bookId: string,
  index: number,
  reason: string,
  apply: (book: NovelBook, chapterId: string) => NovelBook,
  opts: { deleted?: boolean; noMark?: boolean } = {},
): Promise<boolean> {
  const book = liveBook(bookId);
  if (!book || !book.chapters[index]) return false;
  const { chapterId, inputs } = chapterSnapshotInput(book, index, reason, { deleted: opts.deleted });
  const res = await guarded([{ bookId, title: book.title, inputs }], () =>
    mutateBook(bookId, (b) => {
      // Attach the stable id (so the history stays with this chapter), then apply.
      const withId: NovelBook = {
        ...b,
        chapters: b.chapters.map((c, i) => (i === index && !c.id ? { ...c, id: chapterId } : c)),
      };
      const next = apply(withId, chapterId);
      return opts.deleted || opts.noMark ? next : noteChapterChange(withId, next, chapterId, Date.now());
    }),
  );
  return res.ok;
}

/**
 * 留这条 (续写分支): candidate `keepId` becomes the chapter. Every candidate
 * that is not kept is written to the chapter's history FIRST (as its own
 * version, so each one can be brought back); when that fails nothing changes.
 */
export async function guardedKeepCandidate(bookId: string, chapterId: string, keepId: string): Promise<boolean> {
  const book = liveBook(bookId);
  if (!book) return false;
  const plan = keepCandidate(book, chapterId, keepId);
  if (!plan) return false;
  const chapterIndex = book.chapters.findIndex((c) => c.id === chapterId);
  const res = await guarded(
    [
      {
        bookId,
        title: book.title,
        inputs: plan.discarded.map((chapter) => ({ kind: 'chapter' as const, reason: '没留的另一条路', chapterId, chapterIndex, chapter })),
      },
    ],
    () =>
      mutateBook(bookId, (b) => {
        // Re-planned on the latest book: the candidates must still be exactly the ones that were saved.
        const now = keepCandidate(b, chapterId, keepId);
        if (!now || JSON.stringify(now.discarded) !== JSON.stringify(plan.discarded)) return b;
        return now.book;
      }),
  );
  if (!res.ok) return false;
  const after = liveBook(bookId)?.chapters.find((c) => c.id === chapterId);
  return !!after && !(Array.isArray(after.alts) && after.alts.length);
}

/** Replace the whole bookshelf (cloud restore / clear-all), snapshotting every book that changes. */
export async function guardedShelfReplace(incoming: NovelState, reason: string): Promise<boolean> {
  const res = await guarded(replaceShelfRequests(liveNovel(), incoming, reason), () =>
    useApp.getState().saveNovel(incoming),
  );
  return res.ok;
}

/** Snapshots only (the caller overwrites storage itself, e.g. backup-file import). Throws when blocked. */
export async function snapshotShelfBeforeReplace(incoming: NovelState, reason: string): Promise<void> {
  await snapshotThen(novelHistory, replaceShelfRequests(liveNovel(), incoming, reason), () => undefined);
  bumpHistory();
}

/** Delete books: each one gets a whole-book snapshot and moves to 最近删除. */
export async function guardedDeleteBooks(ids: ReadonlySet<string>): Promise<boolean> {
  const novel = liveNovel();
  const requests: SnapshotRequest[] = novel.books
    .filter((b) => ids.has(b.id))
    .map((book) => ({
      bookId: book.id,
      title: book.title,
      inputs: [{ kind: 'book' as const, reason: '删除整本书前', book }],
      markDeleted: true,
    }));
  const res = await guarded(requests, () => {
    const now = liveNovel();
    const books = now.books.filter((b) => !ids.has(b.id));
    const activeBookId = books.some((b) => b.id === now.activeBookId) ? now.activeBookId : books[0]?.id;
    return useApp.getState().saveNovel({ books, activeBookId });
  });
  return res.ok;
}

/**
 * Delete one character. The whole book is saved as ONE history version first
 * (characters live on the book; restoring that version from 本书历史 brings the
 * character back). Returns false when the version could not be saved — the
 * character is NOT deleted then. A blank character has nothing to lose and is
 * removed without a version.
 */
export async function guardedDeleteCharacter(bookId: string, characterId: string, index?: number): Promise<boolean> {
  const book = liveBook(bookId);
  if (!book || !book.characters.some((c) => c.id === characterId)) return false;
  let requests: SnapshotRequest[];
  try {
    requests = deleteCharacterRequests(book, characterId, (await novelHistory.load(bookId)).snapshots, index);
  } catch (err) {
    reportBlocked(err);
    return false;
  }
  const res = await guarded(requests, () => mutateBook(bookId, (b) => removeCharacter(b, characterId, index)));
  return res.ok;
}

/**
 * Replace the book's outline (AI 写大纲 → 采用). The whole book is saved as
 * ONE history version first; if that cannot be written the outline is NOT
 * changed. An empty new outline is refused — this path never clears one.
 * The store is updated synchronously inside `mutateBook`, so the very next
 * model request (which reads `liveBook`) already carries the new outline.
 */
export async function guardedOutlineChange(bookId: string, outline: string): Promise<boolean> {
  const book = liveBook(bookId);
  const next = outline.trim();
  if (!book || !next) return false;
  if ((book.outline ?? '') === next) return true;
  const res = await guarded([{ bookId, title: book.title, inputs: [{ kind: 'book', reason: '采用 AI 大纲前', book }] }], () =>
    mutateBook(bookId, (b) => ({ ...b, outline: next })),
  );
  return res.ok;
}

/** Go back to a version. The current content is snapshotted first. */
export async function guardedRestore(bookId: string, snap: NovelSnapshot): Promise<boolean> {
  const book = liveBook(bookId);
  if (!book) return false;
  if (snap.kind === 'book') {
    const res = await guarded(
      [{ bookId, title: book.title, inputs: [{ kind: 'book', reason: '回退整本书前', book }] }],
      () => useApp.getState().saveNovel(applyBookSnapshot(liveNovel(), snap)),
    );
    return res.ok;
  }
  const index = book.chapters.findIndex((c) => c.id && c.id === snap.chapterId);
  if (index < 0) {
    // The chapter is gone (deleted): put it back. Nothing is overwritten.
    await mutateBook(bookId, (b) => applyChapterSnapshot(b, snap));
    bumpHistory();
    return true;
  }
  return guardedChapterChange(bookId, index, '回退版本前', (b) => applyChapterSnapshot(b, snap));
}

/** Put a deleted book back on the shelf. */
export async function restoreDeletedBook(entry: DeletedBookEntry): Promise<boolean> {
  try {
    const novel = liveNovel();
    if (novel.books.some((b) => b.id === entry.bookId)) {
      await novelHistory.markRestored(entry.bookId);
      bumpHistory();
      return true;
    }
    const book: NovelBook = { ...entry.book, updatedAt: Date.now() };
    await useApp.getState().saveNovel({ books: [...novel.books, book], activeBookId: novel.activeBookId ?? book.id });
    await novelHistory.markRestored(entry.bookId);
    bumpHistory();
    return true;
  } catch (err) {
    toast.error('恢复失败', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function purgeDeletedBook(bookId: string): Promise<void> {
  await novelHistory.purge(bookId);
  bumpHistory();
}
