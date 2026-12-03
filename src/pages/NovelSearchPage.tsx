/**
 * Novel search / 查找 (route `novel-search`).
 *
 * One job: find and replace across the whole book. Regex search with
 * context snippets; tapping a match opens that chapter in the reader.
 *
 * Reader look (batch 2): one thing per row — 查找 field, 替换 field, the
 * primary 查找全部 button; 替换当前 / 全部替换 only appear once there are
 * matches, with 上一处 / 下一处 next to the "第 x / y 处" counter.
 *
 * Every replacement snapshots the chapter first (查找替换前), like every
 * other change to a chapter, so it can be undone from 历史版本.
 */

import * as React from 'react';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';
import { useNovelBook, NovelTabBar, NovelBookIdentity, NoBook } from './novel/shared.js';
import { NovelRoot } from './novel/paper.js';
import { NovelReader } from './novel/Reader.js';
import { ChapterEditor } from './novel/ChapterEditor.js';
import { NovelHistoryOverlay } from './novel/NovelHistory.js';
import { guardedChapterChange, liveBook } from './novel/history-actions.js';
import { compileQuery, findMatches, replaceAllIn, replaceOne, type NovelMatch } from '@/core/novel/search.js';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { toast } from '@/components/ui/toast.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { cn } from '@/lib/utils.js';
import type { Route } from '@/components/layout/AppShell.js';

export function NovelSearchPage({ route, onNavigate }: { route: Route; onNavigate: (r: Route) => void }) {
  const { book } = useNovelBook();
  const [searchQuery, setSearchQuery] = React.useState('');
  const [replaceQuery, setReplaceQuery] = React.useState('');
  const [matches, setMatches] = React.useState<NovelMatch[]>([]);
  /** The query the listed matches were found with (null = nothing searched yet). */
  const [searched, setSearched] = React.useState<string | null>(null);
  const [currentMatch, setCurrentMatch] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const [readingIndex, setReadingIndex] = React.useState<number | null>(null);
  const [editingIndex, setEditingIndex] = React.useState<number | null>(null);
  const [historyIndex, setHistoryIndex] = React.useState<number | null>(null);

  if (!book) {
    return (
      <NovelRoot className="h-full">
        <NoBook onNavigate={onNavigate} />
      </NovelRoot>
    );
  }

  /** Search the LATEST book (after a replacement the closure's copy is stale). */
  const performSearch = (keep = 0, query: string = searchQuery) => {
    if (!query.trim()) {
      setMatches([]);
      setSearched(null);
      return;
    }
    try {
      compileQuery(query);
    } catch (e) {
      toast.error('查找内容写得不对', e instanceof Error ? e.message : String(e));
      return;
    }
    const found = findMatches(liveBook(book.id)?.chapters ?? [], query);
    setMatches(found);
    setSearched(query);
    setCurrentMatch(Math.min(keep, Math.max(0, found.length - 1)));
  };

  const replace = async (all: boolean) => {
    if (!matches.length || busy || searched === null) return;
    const query = searched;
    const target = matches[currentMatch];
    if (!all && !target) return;
    if (
      !(await confirmAction({
        title: all ? `替换全部 ${matches.length} 处？` : '替换当前这一处？',
        description: '改之前的内容会先存进各章的「历史版本」，可以回退。',
        confirmText: '替换',
      }))
    ) {
      return;
    }
    setBusy(true);
    try {
      const chapterIndexes = all ? [...new Set(matches.map((m) => m.chapter))] : [target!.chapter];
      let done = 0;
      for (const ci of chapterIndexes) {
        const ok = await guardedChapterChange(book.id, ci, '查找替换前', (b) => ({
          ...b,
          chapters: b.chapters.map((c, i) => {
            if (i !== ci) return c;
            return all ? replaceAllIn(c, query, replaceQuery) : replaceOne(c, target!, query, replaceQuery);
          }),
        }));
        if (!ok) break;
        done++;
      }
      if (done > 0) toast.success(all ? '已全部替换' : '已替换这一处', '改之前的内容在各章的「历史版本」里');
    } finally {
      setBusy(false);
      performSearch(currentMatch, query);
    }
  };

  const step = (dir: -1 | 1) => setCurrentMatch((i) => (i + dir + matches.length) % matches.length);

  return (
    <NovelRoot className="flex h-full min-h-0 flex-col">
      <div className="rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-10 pt-4">
        <div className="mx-auto max-w-2xl">
          <NovelBookIdentity book={book} />
          <div className="mt-5 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="nv-find">查找</Label>
              <Input
                id="nv-find"
                className="h-11"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') performSearch();
                }}
                placeholder="要找的字词"
                aria-label="查找内容"
                enterKeyHint="search"
              />
              <p className="nv-meta">不分大小写；支持正则写法，所以 . * ( ) 这类符号有特殊含义。</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="nv-replace">替换为</Label>
              <Input
                id="nv-replace"
                className="h-11"
                value={replaceQuery}
                onChange={(e) => setReplaceQuery(e.target.value)}
                placeholder="留空就是删掉找到的字词"
                aria-label="替换为"
              />
            </div>
            <Button className="h-12 w-full rounded-full text-[15px]" onClick={() => performSearch()}>
              <Search className="size-4" aria-hidden="true" /> 查找全部
            </Button>
          </div>

          {searched !== null && matches.length === 0 && (
            <p className="mt-6 border-t border-[var(--nv-rule)] py-10 text-center text-[14px] text-[var(--nv-ink-muted)]">没有找到「{searched}」。</p>
          )}

          {matches.length > 0 && (
            <section className="mt-6" aria-label="查找结果">
              <div className="flex items-center gap-1">
                <p className="nv-label min-w-0 flex-1 tabular-nums" data-match-counter>
                  第 {currentMatch + 1} / {matches.length} 处
                </p>
                <Button size="icon-touch" variant="ghost" className="shrink-0 rounded-full" aria-label="上一处" onClick={() => step(-1)}>
                  <ChevronUp className="size-5" aria-hidden="true" />
                </Button>
                <Button size="icon-touch" variant="ghost" className="shrink-0 rounded-full" aria-label="下一处" onClick={() => step(1)}>
                  <ChevronDown className="size-5" aria-hidden="true" />
                </Button>
              </div>
              <div className="flex gap-2 pb-3">
                <Button size="touch" variant="outline" className="flex-1 rounded-full" disabled={busy} onClick={() => void replace(false)}>
                  替换当前
                </Button>
                <Button size="touch" variant="outline" className="flex-1 rounded-full" disabled={busy} onClick={() => void replace(true)}>
                  全部替换
                </Button>
              </div>
              <ul className="border-t border-[var(--nv-rule)]" aria-label="匹配列表">
                {matches.map((m, i) => (
                  <li key={i} className="nv-row">
                    <button
                      type="button"
                      data-match={i}
                      aria-current={i === currentMatch ? 'true' : undefined}
                      onClick={() => {
                        setCurrentMatch(i);
                        setReadingIndex(m.chapter);
                      }}
                      className={cn(
                        'nv-tap flex w-full cursor-pointer items-baseline gap-3 py-2.5 text-left',
                        i === currentMatch && 'shadow-[inset_3px_0_0_var(--nv-accent)]',
                      )}
                    >
                      <span className={cn('nv-meta w-16 shrink-0 pl-2 tabular-nums', i === currentMatch && 'font-medium text-[var(--nv-accent)]')}>
                        第 {m.chapter + 1} 章{m.where === 'title' ? '标题' : ''}
                      </span>
                      <span className="nv-serif min-w-0 flex-1 text-[15px] leading-relaxed [overflow-wrap:anywhere]">
                        {m.parts[0]}
                        <mark data-match-hit className="bg-transparent font-semibold text-[var(--nv-accent)]">
                          {m.parts[1]}
                        </mark>
                        {m.parts[2]}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
      <NovelTabBar route={route} onNavigate={onNavigate} />

      {readingIndex !== null && book.chapters[readingIndex] && (
        <NovelReader
          book={book}
          index={readingIndex}
          onIndex={setReadingIndex}
          onClose={() => setReadingIndex(null)}
          onEdit={(i) => {
            setReadingIndex(null);
            setEditingIndex(i);
          }}
        />
      )}
      {editingIndex !== null && book.chapters[editingIndex] && (
        <ChapterEditor
          key={book.chapters[editingIndex]?.id ?? editingIndex}
          book={book}
          index={editingIndex}
          onClose={() => {
            setEditingIndex(null);
            if (searched !== null) performSearch(currentMatch, searched);
          }}
          onHistory={setHistoryIndex}
        />
      )}
      {historyIndex !== null && book.chapters[historyIndex] && (
        <NovelHistoryOverlay
          book={book}
          chapter={{ id: book.chapters[historyIndex]?.id, index: historyIndex, title: book.chapters[historyIndex]?.title ?? '' }}
          onClose={() => setHistoryIndex(null)}
        />
      )}
    </NovelRoot>
  );
}
