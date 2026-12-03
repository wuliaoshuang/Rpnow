/**
 * Novel bookshelf (route `novel`).
 *
 * A real bookshelf: portrait book covers in a 3-column grid, like a library
 * shelf. Tap a cover to open the book. Long-press a cover to enter selection
 * mode (mobile pattern — no per-card delete button cluttering the grid);
 * in selection mode, tap covers to toggle, and the bottom bar deletes the
 * selected books (with confirmation) or cancels.
 *
 * Design constraints (refactoring-ui): the covers carry the hierarchy, so
 * nothing else on a card competes with them (Law 1/2); delete is a
 * destructive action, not the page's primary action, so it lives only in the
 * selection bar (Law 8).
 *
 * Batch 2: on the novel paper. One job per row — search / sort + 新建 / the
 * shelf. 导入 TXT sits in the row's 更多 menu.
 */

import * as React from 'react';
import { Check, MoreHorizontal, Plus, Search, Trash2, Upload, X } from 'lucide-react';
import { useNovelBook, BookCover, importBookFromTxt } from './novel/shared.js';
import { NovelRoot } from './novel/paper.js';
import { totalWords } from '@/core/novel/types.js';
import { HISTORY_LIMITS } from '@/core/novel/history.js';
import { DeletedBooksEntry } from './novel/DeletedBooks.js';
import { toast } from '@/components/ui/toast.js';
import { Button } from '@/components/ui/button';
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/misc.js';
import { confirmAction } from '@/components/ui/confirm.js';
import type { Route } from '@/components/layout/AppShell.js';

/** Long-press threshold for entering selection mode. */
const LONG_PRESS_MS = 500;

export function NovelBookshelfPage({ onNavigate }: { onNavigate: (r: Route) => void }) {
  const { novel, createBook, deleteBooks, openBook } = useNovelBook();
  const [bookQuery, setBookQuery] = React.useState('');
  const [bookSort, setBookSort] = React.useState<'updated' | 'words' | 'chapters'>('updated');
  const [selectedIds, setSelectedIds] = React.useState<ReadonlySet<string>>(new Set());
  const selecting = selectedIds.size > 0;
  const longPressTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = React.useRef(false);
  const fileRef = React.useRef<HTMLInputElement | null>(null);

  const clearLongPress = React.useCallback(() => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);

  React.useEffect(() => clearLongPress, [clearLongPress]);

  const toggleSelect = React.useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleDeleteSelected = React.useCallback(async () => {
    const count = selectedIds.size;
    if (count === 0) return;
    const label = count === 1 ? `《${novel.books.find((b) => selectedIds.has(b.id))?.title ?? ''}》` : `${count} 本书`;
    if (
      await confirmAction({
        title: `删除${label}？`,
        description: `删掉的书会放进书架底部的「最近删除的书」，${HISTORY_LIMITS.deletedBookDays} 天内可以恢复。`,
        confirmText: '删除',
        destructive: true,
      })
    ) {
      // Snapshot first; when it cannot be written nothing is deleted (the user is told).
      if (await deleteBooks(selectedIds)) {
        setSelectedIds(new Set());
        toast.success('已删除', '在「最近删除的书」里可以恢复');
      }
    }
  }, [selectedIds, novel.books, deleteBooks]);

  const visibleBooks = React.useMemo(() => {
    const q = bookQuery.trim();
    const list = novel.books.filter((b) => !q || b.title.includes(q) || (b.worldView || '').includes(q));
    const sorted = [...list];
    if (bookSort === 'words') sorted.sort((a, b) => totalWords(b) - totalWords(a));
    else if (bookSort === 'chapters') sorted.sort((a, b) => b.chapters.length - a.chapters.length);
    else sorted.sort((a, b) => b.updatedAt - a.updatedAt);
    return sorted;
  }, [novel.books, bookQuery, bookSort]);

  const newBookAndOpen = () => {
    createBook();
    onNavigate('novel-settings');
  };

  const fileInput = (
    <input
      ref={fileRef}
      type="file"
      accept=".txt"
      className="hidden"
      data-shelf-import
      onChange={(e) => {
        const f = e.target.files?.[0];
        if (f) void importBookFromTxt(f);
        e.target.value = '';
      }}
    />
  );

  if (novel.books.length === 0) {
    return (
      <NovelRoot className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center">
        <p className="nv-serif text-[20px] font-semibold">书架还是空的</p>
        <p className="nv-meta">新建一本开始写，或者导入之前导出的 TXT。</p>
        <Button size="touch" className="h-12 w-full max-w-xs rounded-full text-[15px]" onClick={newBookAndOpen}>
          <Plus className="size-4" aria-hidden="true" /> 新建书籍
        </Button>
        <Button size="touch" variant="ghost" className="w-full max-w-xs rounded-full" onClick={() => fileRef.current?.click()}>
          <Upload className="size-4" aria-hidden="true" /> 导入 TXT
        </Button>
        {fileInput}
        <DeletedBooksEntry className="mt-4 w-full max-w-xs text-left" />
      </NovelRoot>
    );
  }

  return (
    <NovelRoot className="relative h-full min-h-0">
      <div className="rp-scroll h-full min-h-0 overflow-y-auto overflow-x-hidden px-4 pb-24 pt-4">
        <div className="mx-auto max-w-2xl space-y-3">
          <div className="nv-card space-y-3 p-4" data-card="shelf-tools">
          <div className="relative">
            <Search className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-[var(--nv-ink-subtle)]" aria-hidden="true" />
            <Input
              value={bookQuery}
              onChange={(e) => setBookQuery(e.target.value)}
              placeholder="搜索书名 / 世界观"
              aria-label="搜索书籍"
              className="h-11 rounded-full pl-10"
            />
          </div>
          <div className="flex items-center gap-2">
            <Select value={bookSort} onValueChange={(v) => setBookSort(v as typeof bookSort)}>
              <SelectTrigger className="h-11 w-[124px] shrink-0 rounded-full" aria-label="排序方式">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="updated">最近更新</SelectItem>
                <SelectItem value="words">字数最多</SelectItem>
                <SelectItem value="chapters">章节最多</SelectItem>
              </SelectContent>
            </Select>
            <span className="min-w-0 flex-1" />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-touch" variant="ghost" className="shrink-0 rounded-full" aria-label="书架的更多操作">
                  <MoreHorizontal className="size-5" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem className="min-h-11" onClick={() => fileRef.current?.click()}>
                  <Upload className="size-4" aria-hidden="true" /> 导入 TXT
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="touch" className="shrink-0 rounded-full" onClick={newBookAndOpen}>
              <Plus className="size-4" aria-hidden="true" /> 新建书籍
            </Button>
          </div>
          </div>
          {fileInput}
          <p className="nv-card-title pl-1 pt-2 tabular-nums">共 {novel.books.length} 本</p>
          {selecting && <p className="nv-meta">已进入多选：继续点选要删的书，再点下方的删除。</p>}
          {visibleBooks.length === 0 ? (
            <p className="nv-card px-4 py-10 text-center text-[14px] text-[var(--nv-ink-muted)]">没有找到匹配的书。</p>
          ) : (
            <ul className="grid grid-cols-3 gap-3">
              {visibleBooks.map((b) => {
                const bw = totalWords(b);
                const isActive = b.id === novel.activeBookId;
                const isSelected = selectedIds.has(b.id);
                return (
                  <li key={b.id} className={`nv-card min-w-0 p-2 ${isSelected ? '!border-[var(--nv-accent)]' : ''}`} data-book-card>
                    <button
                      type="button"
                      className="block w-full cursor-pointer select-none text-left [-webkit-touch-callout:none]"
                      aria-label={selecting ? `选择《${b.title || '无题'}》` : `打开《${b.title || '无题'}》`}
                      aria-pressed={selecting ? isSelected : undefined}
                      onContextMenu={(e) => e.preventDefault()}
                      onPointerDown={() => {
                        longPressed.current = false;
                        clearLongPress();
                        longPressTimer.current = setTimeout(() => {
                          longPressed.current = true;
                          toggleSelect(b.id);
                        }, LONG_PRESS_MS);
                      }}
                      onPointerUp={clearLongPress}
                      onPointerLeave={clearLongPress}
                      onPointerCancel={clearLongPress}
                      onClick={() => {
                        if (longPressed.current) {
                          longPressed.current = false;
                          return;
                        }
                        if (selecting) toggleSelect(b.id);
                        else {
                          openBook(b.id);
                          onNavigate('novel-chapters');
                        }
                      }}
                    >
                      <span className="relative block">
                        <BookCover
                          title={b.title}
                          words={bw}
                          className={`relative aspect-[2/3] w-full overflow-hidden rounded-[8px]`}
                        />
                        {isSelected && (
                          <span className="absolute right-1.5 top-1.5 z-10 flex size-5 items-center justify-center rounded-full bg-[var(--nv-accent)] text-[var(--nv-accent-fg)] shadow">
                            <Check className="size-3" aria-hidden="true" />
                          </span>
                        )}
                        {isActive && !isSelected && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-[var(--nv-paper-raised)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--nv-ink)] shadow">
                            在读
                          </span>
                        )}
                        {isSelected && <span className="absolute inset-0 rounded-[8px] bg-black/25" aria-hidden="true" />}
                      </span>
                      <span className="nv-serif mt-2 block truncate px-0.5 text-[14px] font-medium leading-tight">{b.title || '无题'}</span>
                      <span className="nv-meta mt-0.5 block truncate px-0.5 tabular-nums">
                        {b.chapters.length} 章 · {bw.toLocaleString()} 字
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {!selecting && <DeletedBooksEntry />}
        </div>
      </div>
      {selecting && (
        <div className="absolute inset-x-0 bottom-0 border-t border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] px-4 pb-[calc(env(safe-area-inset-bottom,0px)+10px)] pt-2.5 shadow-[var(--nv-shadow)]">
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="touch" className="rounded-full" onClick={() => setSelectedIds(new Set())}>
              <X className="size-4" aria-hidden="true" /> 取消
            </Button>
            <span className="min-w-0 flex-1 text-center text-[14px] text-[var(--nv-ink-muted)]">已选 {selectedIds.size} 本</span>
            <Button variant="destructive" size="touch" className="nv-danger-btn rounded-full" onClick={handleDeleteSelected}>
              <Trash2 className="size-4" aria-hidden="true" /> 删除
            </Button>
          </div>
        </div>
      )}
    </NovelRoot>
  );
}
