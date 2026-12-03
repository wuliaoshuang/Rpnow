/**
 * 最近删除的书: the recovery entry on the bookshelf.
 *
 * Deleting a book never deletes its text right away: the whole book is
 * snapshotted into its history record and kept for
 * HISTORY_LIMITS.deletedBookDays days. This row + sheet lists those books and
 * restores them. Expired ones are pruned when the bookshelf opens.
 */

import * as React from 'react';
import { ChevronRight, RotateCcw, Trash2 } from 'lucide-react';
import { HISTORY_LIMITS, type DeletedBookEntry } from '@/core/novel/history.js';
import { totalWords } from '@/core/novel/types.js';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { novelHistory, purgeDeletedBook, restoreDeletedBook } from './history-actions.js';
import { NovelSheet, formatSnapshotTime, useHistoryVersion } from './NovelHistory.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function useDeletedBooks(): DeletedBookEntry[] {
  const version = useHistoryVersion();
  const [list, setList] = React.useState<DeletedBookEntry[]>([]);
  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        await novelHistory.pruneExpired();
        const next = await novelHistory.listDeleted();
        if (alive) setList(next);
      } catch (err) {
        console.warn('[novel] 读取最近删除的书失败', err);
      }
    })();
    return () => {
      alive = false;
    };
  }, [version]);
  return list;
}

export function DeletedBooksEntry({ className }: { className?: string }) {
  const deleted = useDeletedBooks();
  const [open, setOpen] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (deleted.length === 0) setOpen(false);
  }, [deleted.length]);

  if (deleted.length === 0) return null;

  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="nv-tap flex w-full cursor-pointer items-center gap-3 border-y border-[var(--nv-rule)] py-3 text-left"
      >
        <Trash2 className="size-4 shrink-0 text-[var(--rp-fg-muted)]" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium">最近删除的书 · {deleted.length} 本</span>
          <span className="nv-meta block">
            保留 {HISTORY_LIMITS.deletedBookDays} 天，可以恢复
          </span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-[var(--rp-fg-subtle)]" aria-hidden="true" />
      </button>
      {open && (
        <NovelSheet label="最近删除的书" title="最近删除的书" onClose={() => setOpen(false)}>
          <div className="space-y-3 pb-1">
            <p className="text-[13px] leading-relaxed text-[var(--rp-fg-muted)]">
              删掉的书在这里保留 {HISTORY_LIMITS.deletedBookDays} 天，到期后连同它的历史版本一起清除。
            </p>
            <ul aria-label="最近删除的书列表">
              {deleted.map((d) => {
                const daysLeft = Math.max(1, Math.ceil((d.expiresAt - Date.now()) / DAY_MS));
                return (
                  <li
                    key={d.bookId}
                    data-deleted-book={d.bookId}
                    className="nv-row py-3"
                  >
                    <p className="nv-serif truncate text-[16px] font-semibold">{d.title || '无题'}</p>
                    <p className="nv-meta mt-0.5 tabular-nums">
                      {d.book.chapters.length} 章 · {totalWords(d.book).toLocaleString()} 字
                    </p>
                    <p className="nv-meta tabular-nums">
                      {formatSnapshotTime(d.deletedAt)} 删除 · 还能留 {daysLeft} 天
                    </p>
                    <div className="mt-2.5 flex gap-2">
                      <Button
                        size="touch"
                        className="rounded-full"
                        disabled={busyId !== null}
                        onClick={async () => {
                          setBusyId(d.bookId);
                          try {
                            if (await restoreDeletedBook(d)) toast.success('已恢复到书架', d.title || '无题');
                          } finally {
                            setBusyId(null);
                          }
                        }}
                      >
                        <RotateCcw className="size-3.5" aria-hidden="true" /> 恢复
                      </Button>
                      <Button
                        size="touch"
                        variant="ghost"
                        className="rounded-full text-[var(--rp-danger)]"
                        disabled={busyId !== null}
                        onClick={async () => {
                          if (
                            await confirmAction({
                              title: '彻底删除这本书？',
                              description: `《${d.title || '无题'}》和它的全部历史版本会马上清除，无法再恢复。`,
                              confirmText: '彻底删除',
                              destructive: true,
                            })
                          ) {
                            await purgeDeletedBook(d.bookId);
                            toast.success('已彻底删除');
                          }
                        }}
                      >
                        彻底删除
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </NovelSheet>
      )}
    </div>
  );
}
