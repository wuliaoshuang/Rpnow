/**
 * Novel version history: the version list and the git-style diff view.
 *
 * Constraint brief (refactoring-ui, decided before markup):
 *   - Primary content: the diff text itself. Secondary: which two versions
 *     are compared + the "+X −Y" summary. Tertiary: line numbers, caps note.
 *   - One primary action per screen: 回退到这个版本 (footer, full width).
 *   - One job per row at 390px: old-version picker / new-version picker /
 *     summary each get their own row; prose wraps, no horizontal scroll.
 *   - Colour is never the only signal: removed/added rows carry a "-" / "+"
 *     gutter; red/green come from the app's --rp-danger / --rp-ok tokens.
 *   - Fullscreen overlay, portaled to document.body, safe-area padded.
 *   - Batch 2: sits on the novel paper tokens; red/green come from the paper's
 *     own --nv-diff-* colours (see novel.css), tuned per paper.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ChevronRight, History, RotateCcw, X } from 'lucide-react';
import { useApp } from '@/state/store.js';
import { diffLines, foldUnchanged, type DiffPart, type DiffRow } from '@/core/novel/diff.js';
import {
  HISTORY_LIMITS,
  bookDiffText,
  type BookHistory,
  type ChapterVersion,
  type NovelSnapshot,
} from '@/core/novel/history.js';
import { totalWords, type NovelBook } from '@/core/novel/types.js';
import { Button } from '@/components/ui/button';
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/input';
import { Badge } from '@/components/ui/misc.js';
import { toast } from '@/components/ui/toast.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { cn } from '@/lib/utils.js';
import { getHistoryVersion, guardedRestore, novelHistory, subscribeHistory } from './history-actions.js';
import { formatSnapshotTime } from '@/core/novel/reader.js';
import { paperProps, useNovelPaper } from './paper.js';

/** Re-render when any history write happened. */
export function useHistoryVersion(): number {
  return React.useSyncExternalStore(subscribeHistory, getHistoryVersion, getHistoryVersion);
}

// Time display lives in core/novel/reader.ts (pure, unit-tested); re-exported for the callers here.
export { formatSnapshotTime };

function chapterText(v: ChapterVersion | undefined): string {
  if (!v) return '';
  const parts = [v.title, '', v.content];
  if (v.summary.trim()) parts.push('', `摘要：${v.summary.trim()}`);
  return parts.join('\n');
}

function snapshotText(s: NovelSnapshot): string {
  return s.kind === 'book' ? (s.book ? bookDiffText(s.book) : '') : chapterText(s.chapter);
}

function snapshotMeta(s: NovelSnapshot): string {
  if (s.kind === 'book') {
    return s.book ? `${s.book.chapters.length} 章 · ${totalWords(s.book).toLocaleString()} 字` : '';
  }
  return `${(s.chapter?.wordCount ?? 0).toLocaleString()} 字${s.chapter?.partial ? ' · 未写完' : ''}`;
}

const CURRENT = '__current__';

export interface NovelHistoryProps {
  book: NovelBook;
  /** Chapter mode: the chapter's stable id (undefined = it has no history yet). Omit `chapter` for book mode. */
  chapter?: { id: string | undefined; index: number; title: string };
  onClose: () => void;
}

/** Fullscreen history overlay: version list → diff. */
export function NovelHistoryOverlay({ book, chapter, onClose }: NovelHistoryProps) {
  const version = useHistoryVersion();
  const liveBook = useApp((s) => s.novel.books.find((b) => b.id === book.id)) ?? book;
  const [history, setHistory] = React.useState<BookHistory | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [newSide, setNewSide] = React.useState<string>(CURRENT);
  const [busy, setBusy] = React.useState(false);
  const paper = useNovelPaper();
  const bookMode = !chapter;

  React.useEffect(() => {
    let alive = true;
    void novelHistory
      .load(book.id)
      .then((h) => alive && setHistory(h))
      .catch(() => alive && setHistory({ v: 1, bookId: book.id, title: book.title, snapshots: [] }));
    return () => {
      alive = false;
    };
  }, [book.id, book.title, version]);

  const liveIds = React.useMemo(() => new Set(liveBook.chapters.map((c) => c.id).filter(Boolean)), [liveBook.chapters]);

  /** Versions in this view, newest first. */
  const versions = React.useMemo(() => {
    const all = history?.snapshots ?? [];
    const list = bookMode
      ? all.filter((s) => s.kind === 'book' || (s.chapterDeleted && !liveIds.has(s.chapterId)))
      : all.filter((s) => s.kind === 'chapter' && !!chapter?.id && s.chapterId === chapter.id);
    return [...list].reverse();
  }, [history, bookMode, chapter?.id, liveIds]);

  const selected = versions.find((s) => s.id === selectedId) ?? null;
  /** Versions that can be compared with the selected one (same kind, same chapter). */
  const comparable = React.useMemo(
    () => (selected ? versions.filter((s) => s.kind === selected.kind && s.chapterId === selected.chapterId) : []),
    [versions, selected],
  );
  const isDeletedChapter = !!selected && selected.kind === 'chapter' && !liveIds.has(selected.chapterId);

  const currentText = React.useMemo(() => {
    if (!selected) return '';
    if (selected.kind === 'book') return bookDiffText(liveBook);
    const live = liveBook.chapters.find((c) => c.id && c.id === selected.chapterId);
    return live ? chapterText(live) : '';
  }, [selected, liveBook]);

  const newSnap = newSide === CURRENT ? null : (comparable.find((s) => s.id === newSide) ?? null);
  const diff = React.useMemo(() => {
    if (!selected) return null;
    return diffLines(snapshotText(selected), newSnap ? snapshotText(newSnap) : currentText);
  }, [selected, newSnap, currentText]);

  const open = (id: string) => {
    setSelectedId(id);
    setNewSide(CURRENT);
  };

  const restore = async () => {
    if (!selected || busy) return;
    const ok = await confirmAction(
      isDeletedChapter
        ? { title: '恢复这一章？', description: '会把它放回原来的位置，其他章节不受影响。', confirmText: '恢复' }
        : {
            title: '回退到这个版本？',
            description: '现在的内容会先存进历史版本，想换回来随时可以。',
            confirmText: '回退',
          },
    );
    if (!ok) return;
    setBusy(true);
    try {
      if (await guardedRestore(book.id, selected)) {
        toast.success(isDeletedChapter ? '已恢复这一章' : '已回退到这个版本');
        setSelectedId(null);
      }
    } finally {
      setBusy(false);
    }
  };

  const title = bookMode ? `《${book.title || '无题'}》的历史` : `第 ${chapter.index + 1} 章的历史版本`;

  return createPortal(
    <div
      role="dialog"
      aria-label={selected ? '版本对比' : '历史版本'}
      data-novel-history
      {...paperProps(
        paper,
        'fixed inset-0 z-50 flex flex-col pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[env(safe-area-inset-top,0px)]',
      )}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--rp-border)] bg-[var(--nv-paper-raised)] px-1.5 py-1">
        {selected ? (
          <Button size="icon-touch" variant="ghost" className="rounded-full" aria-label="返回版本列表" onClick={() => setSelectedId(null)}>
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        ) : (
          <Button size="icon-touch" variant="ghost" className="rounded-full" aria-label="关闭历史版本" onClick={onClose}>
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <p className="nv-serif truncate text-[16px] font-semibold leading-tight">{selected ? '版本对比' : title}</p>
          {!selected && !bookMode && (
            <p className="nv-meta truncate">{chapter.title || '未命名章节'}</p>
          )}
        </div>
      </div>

      {!selected ? (
        <div className="rp-scroll min-h-0 flex-1 overflow-y-auto px-4 py-2">
          {history === null ? (
            <p className="py-10 text-center text-[13px] text-[var(--rp-fg-muted)]">正在读取…</p>
          ) : versions.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-14 text-center">
              <History className="size-9 text-[var(--rp-fg-subtle)]" aria-hidden="true" />
              <p className="nv-serif text-[16px] font-medium">还没有历史版本</p>
              <p className="text-[13px] leading-relaxed text-[var(--rp-fg-muted)]">
                {bookMode
                  ? '删掉的章节、删角色前和从备份恢复前的整本书，会自动存到这里。'
                  : '重写、手动改稿、接着写、删除之前，旧内容会自动存到这里。'}
              </p>
            </div>
          ) : (
            <ul aria-label="版本列表">
              {versions.map((s) => {
                const gone = s.kind === 'chapter' && !liveIds.has(s.chapterId);
                return (
                  <li key={s.id} className="nv-row">
                    <button
                      type="button"
                      data-snapshot-id={s.id}
                      onClick={() => open(s.id)}
                      className="nv-tap flex w-full cursor-pointer items-center gap-2 py-3 text-left"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-[15px] font-medium">{s.reason}</span>
                          {s.kind === 'book' && <Badge variant="accent">整本书</Badge>}
                          {gone && <Badge variant="warn">已删章节</Badge>}
                        </span>
                        <span className="nv-meta mt-0.5 block truncate tabular-nums">
                          {formatSnapshotTime(s.at)} · {snapshotMeta(s)}
                          {s.kind === 'chapter' && bookMode ? ` · ${s.chapter?.title || '未命名章节'}` : ''}
                        </span>
                      </span>
                      <ChevronRight className="size-4 shrink-0 text-[var(--rp-fg-subtle)]" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="nv-meta mt-4 border-t border-[var(--nv-rule)] pt-3">
            每章最多留 {HISTORY_LIMITS.perChapter} 个版本（全书共 {HISTORY_LIMITS.chapterTotal} 个），整本书的快照最多留{' '}
            {HISTORY_LIMITS.bookSnapshots} 个，满了自动删最旧的。历史版本只存在这台设备上，不进云备份。
          </p>
        </div>
      ) : (
        <>
          <div className="shrink-0 space-y-2.5 border-b border-[var(--rp-border)] px-4 py-3">
            <div className="space-y-1">
              <Label htmlFor="nv-diff-old">旧的一边</Label>
              <Select
                value={selected.id}
                onValueChange={(v) => {
                  setSelectedId(v);
                  if (v === newSide) setNewSide(CURRENT);
                }}
              >
                <SelectTrigger id="nv-diff-old" aria-label="旧的一边" className="h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {comparable.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {formatSnapshotTime(s.at)} · {s.reason}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="nv-diff-new">新的一边</Label>
              <Select value={newSnap ? newSnap.id : CURRENT} onValueChange={(v) => setNewSide(v)}>
                <SelectTrigger id="nv-diff-new" aria-label="新的一边" className="h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={CURRENT}>{isDeletedChapter ? '现在（这一章已删除）' : '现在的内容'}</SelectItem>
                  {comparable
                    .filter((s) => s.id !== selected.id)
                    .map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {formatSnapshotTime(s.at)} · {s.reason}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            {diff && (
              <p className="flex items-center gap-2 text-[13px] tabular-nums" data-diff-summary>
                <span className="font-semibold text-[var(--rp-ok)]">+{diff.added}</span>
                <span className="font-semibold text-[var(--rp-danger)]">−{diff.removed}</span>
                <span className="text-[var(--rp-fg-muted)]">
                  {diff.added === 0 && diff.removed === 0 ? '两边一样' : '行有改动'}
                  {!diff.exact ? ' · 改动太大，只做了粗略对比' : ''}
                </span>
              </p>
            )}
          </div>
          <div className="rp-scroll min-h-0 flex-1 overflow-y-auto">
            {diff && <DiffView key={`${selected.id}:${newSide}`} rows={diff.rows} />}
          </div>
          <div className="shrink-0 border-t border-[var(--rp-border)] bg-[var(--nv-paper-raised)] px-4 py-3">
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={busy} onClick={() => void restore()}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              {isDeletedChapter ? '恢复这一章' : '回退到这个版本'}
            </Button>
            <p className="nv-meta mt-2 text-center">
              {isDeletedChapter ? '放回原来的位置' : `回退的是「旧的一边」：${formatSnapshotTime(selected.at)} · ${selected.reason}`}
            </p>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

// Row / mark colours come from novel.css ([data-diff-row], mark[data-diff-mark]) so each paper has its own red and green.

function Parts({ parts, type }: { parts: DiffPart[]; type: 'del' | 'add' }) {
  return (
    <>
      {parts.map((p, i) =>
        p.changed ? (
          <mark key={i} data-diff-mark={type} className="rounded-[3px]">
            {p.text}
          </mark>
        ) : (
          <React.Fragment key={i}>{p.text}</React.Fragment>
        ),
      )}
    </>
  );
}

function DiffLine({ row }: { row: DiffRow }) {
  const sign = row.type === 'del' ? '-' : row.type === 'add' ? '+' : '';
  return (
    <div data-diff-row={row.type} className="nv-serif flex items-stretch text-[15px] leading-[1.75]">
      <span
        aria-hidden="true"
        style={{ fontFamily: 'var(--nv-font-ui)' }}
        className="w-7 shrink-0 select-none py-0.5 pr-1 text-right text-[11px] leading-[1.65rem] tabular-nums text-[var(--rp-fg-subtle)]"
      >
        {row.oldNo ?? ''}
      </span>
      <span
        aria-hidden="true"
        style={{ fontFamily: 'var(--nv-font-ui)' }}
        className="w-7 shrink-0 select-none py-0.5 pr-1 text-right text-[11px] leading-[1.65rem] tabular-nums text-[var(--rp-fg-subtle)]"
      >
        {row.newNo ?? ''}
      </span>
      <span
        data-diff-sign
        className={cn(
          'w-4 shrink-0 select-none py-0.5 text-center font-mono font-semibold',
          row.type === 'del' && 'text-[var(--rp-danger)]',
          row.type === 'add' && 'text-[var(--rp-ok)]',
        )}
      >
        {sign}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words py-0.5 pr-3 [overflow-wrap:anywhere]">
        {row.parts && row.type !== 'same' ? <Parts parts={row.parts} type={row.type} /> : row.text || '\u00a0'}
      </span>
    </div>
  );
}

/** Unified diff: folded unchanged runs, "-" / "+" gutter, old/new line numbers. */
export function DiffView({ rows }: { rows: DiffRow[] }) {
  const items = React.useMemo(() => foldUnchanged(rows), [rows]);
  const [openGaps, setOpenGaps] = React.useState<ReadonlySet<number>>(new Set());
  if (rows.length === 0) {
    return <p className="py-10 text-center text-[13px] text-[var(--rp-fg-muted)]">两边都是空的。</p>;
  }
  return (
    <div data-diff-view className="py-1">
      {items.map((item, i) => {
        if (item.kind === 'row') return <DiffLine key={i} row={item.row} />;
        if (openGaps.has(item.id)) return item.rows.map((r, ri) => <DiffLine key={`${i}-${ri}`} row={r} />);
        return (
          <button
            key={i}
            type="button"
            data-diff-gap
            onClick={() => setOpenGaps((prev) => new Set(prev).add(item.id))}
            className="nv-tap my-0.5 block w-full cursor-pointer bg-[var(--rp-bg-sunken)] px-3 py-1.5 text-center text-[13px] text-[var(--rp-fg-muted)] hover:text-[var(--rp-fg)]"
          >
            … {item.rows.length} 行未变，点开看 …
          </button>
        );
      })}
    </div>
  );
}

/** Bottom sheet, portaled to body with safe-area padding. One job per row inside. */
export function NovelSheet({
  label,
  title,
  onClose,
  children,
  dismissable = true,
}: {
  label: string;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  /** False = tapping the backdrop does nothing (the sheet needs an explicit choice). */
  dismissable?: boolean;
}) {
  const paper = useNovelPaper();
  // Background transparent: the sheet root only carries the paper tokens; the scrim and the panel paint.
  const root = paperProps(paper, 'fixed inset-0 z-50');
  return createPortal(
    <div {...root} style={{ ...root.style, backgroundColor: 'transparent' }} role="dialog" aria-label={label} data-novel-sheet>
      <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        onClick={() => dismissable && onClose()}
        className="absolute inset-0 cursor-default bg-[var(--nv-scrim)]"
      />
      <div className="rp-anim-pop absolute inset-x-0 bottom-0 flex max-h-[86dvh] flex-col rounded-t-2xl border-t border-[var(--rp-border)] bg-[var(--rp-bg-elevated)] pb-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] text-[var(--rp-fg)] shadow-rp">
        <div className="mx-auto mb-1 mt-2.5 h-1 w-10 shrink-0 rounded-full bg-[var(--rp-border-strong)]" />
        <p className="nv-serif shrink-0 px-4 pb-2 pt-1 text-center text-[17px] font-semibold">{title}</p>
        <div className="rp-scroll min-h-0 flex-1 overflow-y-auto px-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
