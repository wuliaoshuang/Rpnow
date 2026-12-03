/**
 * Novel chapters / 目录 (route `novel-chapters`).
 *
 * One job: the manuscript. Continue with AI, write blank chapters by hand,
 * read, edit, rewrite, reorder, delete.
 *
 * Control + safety (batch 1), all enforced in code:
 *   - 本章指示 for 续写 and 重写;
 *   - multi-chapter runs pause after each chapter (see useChapterWriter);
 *   - a stopped / failed stream keeps the half chapter (`partial`), 接着写 appends;
 *   - 重写 / 删除 / 保存 / 接着写 snapshot the old text first (history-actions);
 *   - 历史版本 opens the git-style version view.
 *
 * Reader look (batch 2). Constraint brief, decided before markup:
 *   - ONE primary action: 提笔续写, with the 本章指示 line right above it.
 *   - Secondary controls (单章字数 / 一次写几章 / 每章写完停一下) are tucked
 *     into the collapsed 写作设置 row.
 *   - The chapter list is quiet rows (number, title, summary line, word
 *     count). Tap a row to read; every other chapter action is in its menu.
 *   - While a chapter is being written a full-height live reading view opens
 *     (LiveWriting); reading and editing are their own full-screen pages.
 *   - One job per row; nothing wraps into a second control row at 390px.
 *
 * Direction + rescue (batch 3):
 *   - still ONE primary action (提笔续写). 先看 3 个走向 is an outline button
 *     under it and says it costs one more model call;
 *   - 本章开关 and 章节细纲 are quiet rows next to 写作设置, each opening its
 *     own sheet / page; what will apply to the next chapter is summed up in
 *     one line right under the primary button;
 *   - 暂停改方向 lives in the live view; 局部改写 lives in the reader.
 *
 * Drift + finish (batch 4), still ONE primary action:
 *   - 本章指示 is stored on the book (so an adopted comment survives a reload);
 *   - 伏笔本 is one more quiet row; the "还有 N 条伏笔没收" reminder and the
 *     "第 N 章改过，后面 M 章可能对不上" notice are quiet left-rule notes
 *     above the list, never buttons that compete with 提笔续写;
 *   - the last chapter carries 再写一条路 and 检查有没有跑偏 as ghost rows; while
 *     its candidates are undecided, continuing is blocked and says why;
 *   - anything that calls the model says so on the control that does it.
 */

import * as React from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpenText,
  Bookmark,
  ChevronDown,
  Check,
  ChevronRight,
  Compass,
  Copy,
  FileText,
  GitFork,
  History,
  ListOrdered,
  Loader2,
  MessageSquareText,
  MoreHorizontal,
  Pencil,
  Play,
  ScanSearch,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Square,
  ThumbsUp,
  ToggleRight,
  Trash2,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import { useApp } from '@/state/store.js';
import { useLLM } from '@/hooks/useKernel.js';
import { useNovelBook, NovelTabBar, NovelBookIdentity, NoBook } from './novel/shared.js';
import { NovelRoot } from './novel/paper.js';
import { NOVEL_CONTEXT_BUDGET, newChapterId, pauseEachChapterOn, type NovelChapter, type NovelComment } from '@/core/novel/types.js';
import { toParagraphs } from '@/core/novel/reader.js';
import { bookOptions, bookPlans, nextPlan, optionsSummary } from '@/core/novel/steer.js';
import { DirectionSheet, OptionsSheet, PlansOverlay } from './novel/steer-ui.js';
import { canAddAlt, undecidedCount } from '@/core/novel/alts.js';
import { bookMismatch, ensureChapterIds } from '@/core/novel/mismatch.js';
import { bookForeshadows, foreshadowReminder, foreshadowStats } from '@/core/novel/foreshadow.js';
import { INSTRUCTION_MAX, bookInstruction } from '@/core/novel/adopt.js';
import { chapterDrift, contentHash } from '@/core/novel/drift.js';
import { AltCallout, AltOverlay, AltStartSheet, MismatchNotice, SmoothOverlay } from './novel/branch-ui.js';
import { AdoptSheet, DriftOverlay, ForeshadowOverlay } from './novel/drift-ui.js';
import { useChapterWriter } from './novel/useChapterWriter.js';
import { guardedChapterChange, liveBook, mutateBook } from './novel/history-actions.js';
import { NovelHistoryOverlay, NovelSheet } from './novel/NovelHistory.js';
import { NovelReader, type ReaderFocus } from './novel/Reader.js';
import { ChapterEditor } from './novel/ChapterEditor.js';
import { LiveWriting } from './novel/LiveWriting.js';
import { Button } from '@/components/ui/button';
import { Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch, Textarea } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/misc.js';
import { toast } from '@/components/ui/toast.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { cn } from '@/lib/utils.js';
import type { Route } from '@/components/layout/AppShell.js';

const WORD_OPTIONS = [
  { value: 1500, label: '少 1500' },
  { value: 2500, label: '中 2500' },
  { value: 4000, label: '多 4000' },
];
const COUNT_OPTIONS = [
  { value: 1, label: '1 章' },
  { value: 3, label: '3 章' },
  { value: 5, label: '5 章' },
  { value: 10, label: '10 章' },
];

export function NovelChaptersPage({ route, onNavigate }: { route: Route; onNavigate: (r: Route) => void }) {
  const { book, updateBook } = useNovelBook();
  const connections = useApp((s) => s.llmConnections);
  const settings = useApp((s) => s.settings);
  const llm = useLLM();
  const connection = connections.find((c) => c.id === settings.defaultConnectionId) ?? connections[0];

  const [wordCount, setWordCount] = React.useState(2500);
  const [chapterCount, setChapterCount] = React.useState(1);
  /** 写作设置 row: collapsed by default. */
  const [setupOpen, setSetupOpen] = React.useState(false);
  const [readingIndex, setReadingIndex] = React.useState<number | null>(null);
  const [editingIndex, setEditingIndex] = React.useState<number | null>(null);
  /** 评论区「采纳这条」: the comment being adopted, and what the instruction was before (for 撤销). */
  const [adoptTarget, setAdoptTarget] = React.useState<Pick<NovelComment, 'username' | 'content'> | null>(null);
  const [adoptNote, setAdoptNote] = React.useState<{ before: string; after: string; truncated: boolean } | null>(null);
  /** 续写分支. */
  const [altStart, setAltStart] = React.useState(false);
  const [altsOpen, setAltsOpen] = React.useState(false);
  const [smoothOpen, setSmoothOpen] = React.useState(false);
  const [driftTarget, setDriftTarget] = React.useState<{ chapterId: string; autoRun: boolean } | null>(null);
  const [foreshadowOpen, setForeshadowOpen] = React.useState<{ findChapterId?: string } | null>(null);
  const [readerFocus, setReaderFocus] = React.useState<ReaderFocus | null>(null);
  /** 重写 sheet: which chapter + its instruction. */
  const [rewriteTarget, setRewriteTarget] = React.useState<{ index: number; instruction: string } | null>(null);
  /** History overlay target (chapter). */
  const [historyTarget, setHistoryTarget] = React.useState<{ id: string | undefined; index: number; title: string } | null>(null);
  /** Pause sheet: editing the direction for the following chapters. */
  const [redirect, setRedirect] = React.useState<string | null>(null);
  /** The live reading view was put away by the reader (the writing goes on). */
  const [liveCollapsed, setLiveCollapsed] = React.useState(false);
  const [directionOpen, setDirectionOpen] = React.useState(false);
  const [optionsOpen, setOptionsOpen] = React.useState(false);
  const [plansOpen, setPlansOpen] = React.useState(false);
  const writer = useChapterWriter(book?.id, llm, connection);
  const { generating, streamText, pause } = writer;

  React.useEffect(() => {
    if (!pause) setRedirect(null);
  }, [pause]);

  // Every new run opens the live view again.
  React.useEffect(() => {
    if (generating) setLiveCollapsed(false);
  }, [generating]);

  if (!book) {
    return (
      <NovelRoot className="h-full">
        <NoBook onNavigate={onNavigate} />
      </NovelRoot>
    );
  }

  const pauseOn = pauseEachChapterOn(book);

  /** 本章指示 for 续写 (one line, optional). Stored on the book since batch 4. */
  const instruction = bookInstruction(book);
  const setInstruction = (text: string) =>
    updateBook((b) => {
      const out = { ...b };
      if (text) out.draftInstruction = text;
      else delete out.draftInstruction;
      return out;
    });
  const undecided = undecidedCount(book);
  const lastIndex = book.chapters.length - 1;
  const mismatch = bookMismatch(book);
  const foreshadow = foreshadowStats(bookForeshadows(book));
  const reminder = foreshadowReminder(book);

  /** The chapter's stable id (old books get one here; nothing else changes). */
  const chapterIdAt = async (i: number): Promise<string | undefined> => {
    await mutateBook(book.id, (b) => ensureChapterIds(b));
    return liveBook(book.id)?.chapters[i]?.id;
  };
  const openDrift = async (i: number, autoRun: boolean) => {
    const id = await chapterIdAt(i);
    if (id) setDriftTarget({ chapterId: id, autoRun });
  };
  const openForeshadowFind = async (i: number) => {
    const id = await chapterIdAt(i);
    if (id) setForeshadowOpen({ findChapterId: id });
  };

  const upcomingPlan = nextPlan(bookPlans(book), book.nextPlanId);
  const pendingPlans = bookPlans(book).filter((p) => !p.done).length;
  const optionsLine = optionsSummary(bookOptions(book), book.characters);

  const generate = async (direction?: string) => {
    const written = await writer.generate({ count: chapterCount, wordCount, instruction, direction });
    // The instruction was for this run; a finished run clears it.
    if (written >= chapterCount) {
      setInstruction('');
      setAdoptNote(null);
    }
  };

  const startRewrite = async () => {
    if (!rewriteTarget) return;
    const target = rewriteTarget;
    setRewriteTarget(null);
    await writer.rewrite(target.index, { wordCount, instruction: target.instruction });
  };

  const runLabel = writer.run
    ? writer.run.mode === 'rewrite'
      ? `正在重写第 ${writer.run.chapterIndex + 1} 章`
      : writer.run.mode === 'alt'
        ? `正在写第 ${writer.run.chapterIndex + 1} 章的另一条路`
        : writer.run.mode === 'continue'
        ? `正在接着写第 ${writer.run.chapterIndex + 1} 章`
        : writer.run.total > 1
          ? `正在写第 ${writer.run.chapterIndex + 1} 章（本次第 ${writer.run.done + 1} / ${writer.run.total} 章）`
          : `正在写第 ${writer.run.chapterIndex + 1} 章`
    : '';
  const pausedChapter = pause ? book.chapters[pause.chapterIndex] : undefined;

  const patchChapter = (index: number, fn: (c: NovelChapter) => NovelChapter) =>
    updateBook((b) => ({ ...b, chapters: b.chapters.map((c, ci) => (ci === index ? fn(c) : c)) }));

  const addBlankChapter = () => {
    const at = book.chapters.length;
    const chapter: NovelChapter = {
      id: newChapterId(),
      title: `第 ${at + 1} 章`,
      content: '',
      summary: '',
      wordCount: 0,
      comments: [],
    };
    updateBook((b) => ({ ...b, chapters: [...b.chapters, chapter] }));
    // Straight into the edit page: the new chapter is there to be written.
    setEditingIndex(at);
  };

  const moveChapter = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= book.chapters.length) return;
    if (undecided && (index === lastIndex || target === lastIndex)) {
      toast.error('最后一章还有几条路没定', '先挑一条留下，再调整最后一章的位置。');
      return;
    }
    updateBook((b) => {
      const chapters = [...b.chapters];
      const [c] = chapters.splice(index, 1);
      if (!c) return b;
      chapters.splice(target, 0, c);
      return { ...b, chapters };
    });
  };

  const generateComments = async (chapterIndex: number) => {
    if (!llm || !connection) {
      toast.error('请先配置模型连接', '在「设置 → 在线」里选择服务商和模型');
      return;
    }
    patchChapter(chapterIndex, (c) => ({ ...c, isGeneratingComments: true }));
    const chapter = book.chapters[chapterIndex];
    if (!chapter) return;
    const fullText = book.chapters.map((c, i) => `\u3010第 ${i + 1} 章 ${c.title}\u3011\n${c.content}`).join('\n\n');
    try {
      const res = await llm.complete(connection.id, {
        model: book.commentModel || connection.defaultModel || '',
        messages: [
          {
            role: 'system',
            content: '你是网文读者评论区策划。根据全书和当前章节，写 8–12 条读者评论，输出 JSON 数组，每项含 username、content、location、likes、time。只输出 JSON。',
          },
          { role: 'user', content: `全书：\n${fullText}\n\n当前章节（第 ${chapterIndex + 1} 章 ${chapter.title}）：\n${chapter.content}` },
        ],
        temperature: 0.8,
        usageTag: { source: 'novel', sub: 'novel.comments', ownerId: book.id, ownerKind: 'book', ownerLabel: book.title || '未命名的书' },
      });
      const raw = (res.text ?? '').replace(/^```(?:json)?\s*|```$/g, '').trim();
      const parsed = JSON.parse(raw) as Array<Partial<NovelComment>>;
      const comments: NovelComment[] = parsed.slice(0, 12).map((c) => ({
        username: String(c.username ?? '热心书友'),
        content: String(c.content ?? ''),
        location: String(c.location ?? '未知'),
        likes: Number(c.likes ?? Math.floor(Math.random() * 200)),
        time: String(c.time ?? '刚刚'),
        level: 1 + Math.floor(Math.random() * 8),
        replies: [],
      }));
      patchChapter(chapterIndex, (c) => ({ ...c, comments, isGeneratingComments: false, showComments: true }));
    } catch {
      const fallback: NovelComment[] = (chapter.content || '暂无评论')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 12)
        .map((line) => ({
          username: '热心书友',
          content: line,
          location: '未知',
          likes: Math.floor(Math.random() * 50),
          time: '刚刚',
          level: 2,
          replies: [],
        }));
      patchChapter(chapterIndex, (c) => ({ ...c, comments: fallback, isGeneratingComments: false, showComments: true }));
    }
  };

  const deleteChapter = async (i: number) => {
    if (
      await confirmAction({
        title: '删除这一章？',
        description: '删掉的章节会存进「本书历史」，可以在右上角菜单里恢复。',
        confirmText: '删除',
        destructive: true,
      })
    ) {
      const ok = await guardedChapterChange(book.id, i, '删除本章前', (b) => ({ ...b, chapters: b.chapters.filter((_, ci) => ci !== i) }), {
        deleted: true,
      });
      if (ok) toast.success('已删除', '可以在右上角菜单「本书历史」里恢复');
    }
  };

  const wordLabel = WORD_OPTIONS.find((o) => o.value === wordCount)?.value ?? wordCount;
  const canWrite = !!llm && !!connection;
  // Paused mid-chapter: the live view is where the user answers, so it cannot stay collapsed.
  const liveOpen = generating && !pause && (!liveCollapsed || !!writer.steer);

  return (
    <NovelRoot className="flex h-full min-h-0 flex-col">
      <div className="rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-8 pt-4">
        <div className="mx-auto max-w-2xl">
          <NovelBookIdentity book={book} />

          {/* ------------------------------------------------ 卡片：写下一章（指示 + 唯一的主按钮 + 先看走向） */}
          <section className="nv-card mt-3 space-y-3 p-4" aria-label="续写" data-card="write">
            <h2 className="nv-card-title">写下一章</h2>
            <div className="space-y-1.5">
              <Label htmlFor="nv-instruction">本章指示（可不填）</Label>
              <Input
                id="nv-instruction"
                value={instruction}
                maxLength={INSTRUCTION_MAX}
                disabled={generating}
                placeholder="这章写什么，比如：让两人第一次见面"
                className="h-11"
                onChange={(e) => {
                  setInstruction(e.target.value);
                  setAdoptNote(null);
                }}
              />
              {adoptNote && adoptNote.after === instruction && (
                <div className="flex items-center gap-2 rounded-[10px] bg-[var(--nv-paper-sunken)] py-1 pl-3 pr-1" data-adopt-note role="status">
                  <Check className="size-4 shrink-0 text-[var(--nv-ok)]" aria-hidden="true" />
                  <p className="nv-meta min-w-0 flex-1 py-1.5">
                    已把评论放进本章指示{adoptNote.truncated ? '（太长，后面截掉了一些）' : ''}，下一章会照着写。可以直接改。
                  </p>
                  <Button
                    size="touch"
                    variant="ghost"
                    className="shrink-0 rounded-full px-3"
                    data-adopt-undo
                    onClick={() => {
                      setInstruction(adoptNote.before);
                      setAdoptNote(null);
                    }}
                  >
                    <Undo2 className="size-4" aria-hidden="true" /> 撤销
                  </Button>
                </div>
              )}
              {chapterCount > 1 && <p className="nv-meta">连写时每一章都按这句来写，停下来的时候可以改。</p>}
            </div>

            {generating ? (
              <div className="flex items-center gap-2 rounded-full border border-[var(--nv-rule-strong)] py-1 pl-4 pr-1" data-novel-running>
                <Loader2 className="size-4 shrink-0 animate-spin text-[var(--nv-ink-muted)] motion-reduce:animate-none" aria-hidden="true" />
                <p className="min-w-0 flex-1 truncate text-[14px]">{pause ? '停下了，等你决定' : `${runLabel}…`}</p>
                {!pause && liveCollapsed && (
                  <Button size="touch" variant="ghost" className="shrink-0 rounded-full px-3" onClick={() => setLiveCollapsed(false)}>
                    看实时
                  </Button>
                )}
                {!pause && (
                  <Button size="touch" variant="outline" className="shrink-0 rounded-full px-4" onClick={writer.stop}>
                    <Square className="size-3.5" aria-hidden="true" /> 停止
                  </Button>
                )}
              </div>
            ) : (
              <Button className="h-12 w-full rounded-full text-[16px]" onClick={() => void generate()} disabled={!canWrite || undecided > 0} data-novel-generate>
                <Sparkles className="size-4" aria-hidden="true" /> 提笔续写
              </Button>
            )}
            {!canWrite && !generating && <p className="nv-meta text-center">还没有配置模型连接，先去「设置 → 在线」选一个。</p>}
            {!generating && undecided > 0 && (
              <p className="nv-meta text-center tabular-nums text-[var(--nv-warn)]" data-alt-block>
                第 {lastIndex + 1} 章有 {undecided} 条路还没定。先在目录里点「挑一条」留下一条，才能往下续写。
              </p>
            )}
            {!generating && !undecided && (upcomingPlan || optionsLine || foreshadow.sent > 0) && (
              <p className="nv-meta line-clamp-2 rounded-[10px] bg-[var(--nv-paper-sunken)] px-3 py-2 tabular-nums [overflow-wrap:anywhere]" data-apply-summary>
                这一章会带上：
                {[upcomingPlan ? `细纲「${upcomingPlan.text}」` : '', optionsLine, foreshadow.sent > 0 ? `没收的伏笔 ${foreshadow.sent} 条` : '']
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
            {!generating && (
              <Button
                size="touch"
                variant="outline"
                className="w-full rounded-full text-[14px]"
                disabled={!canWrite || undecided > 0}
                data-direction-open
                onClick={() => setDirectionOpen(true)}
              >
                <Compass className="size-4" aria-hidden="true" /> 先看 3 个走向（会多调用一次模型）
              </Button>
            )}
          </section>

          {/* ------------------------------------------------ 卡片：写作设置（平时收起） */}
          <section className="nv-card mt-3" aria-label="写作设置" data-card="setup">
            <button
              type="button"
              data-write-setup
              aria-expanded={setupOpen}
              aria-controls="nv-write-setup"
              onClick={() => setSetupOpen((v) => !v)}
              className="nv-card-row cursor-pointer"
            >
              <span className="nv-card-icon" aria-hidden="true">
                <SlidersHorizontal className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">写作设置</span>
                <span className="nv-meta block truncate tabular-nums">
                  每章约 {wordLabel} 字 · 一次 {chapterCount} 章{chapterCount > 1 ? (pauseOn ? ' · 每章停一下' : ' · 不停') : ''}
                </span>
              </span>
              <ChevronDown
                className={cn('size-4 shrink-0 text-[var(--nv-ink-muted)] transition-transform motion-reduce:transition-none', setupOpen && 'rotate-180')}
                aria-hidden="true"
              />
            </button>
            {setupOpen && (
              <div id="nv-write-setup" className="nv-card-section space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="nv-wordcount">单章字数</Label>
                  <Select value={String(wordCount)} onValueChange={(v) => setWordCount(Number(v))}>
                    <SelectTrigger id="nv-wordcount" className="h-11">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {WORD_OPTIONS.map((o) => (
                        <SelectItem key={o.value} value={String(o.value)}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="nv-count">一次写几章</Label>
                  <Select value={String(chapterCount)} onValueChange={(v) => setChapterCount(Number(v))}>
                    <SelectTrigger id="nv-count" className="h-11">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {COUNT_OPTIONS.map((o) => (
                        <SelectItem key={o.value} value={String(o.value)}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {chapterCount > 1 && (
                  <div className="flex min-h-11 items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <Label htmlFor="nv-pause-each">每章写完停一下</Label>
                      <p className="nv-meta mt-0.5">{pauseOn ? '写完一章先给你看，点继续才写下一章。' : '已关闭：会一口气写完，中途只能点停止。'}</p>
                    </div>
                    <Switch
                      id="nv-pause-each"
                      checked={pauseOn}
                      disabled={generating}
                      onCheckedChange={(v) => updateBook((b) => ({ ...b, pauseEachChapter: v }))}
                    />
                  </div>
                )}
              </div>
            )}
          </section>

          {/* ------------------------------------------------ 卡片：写前准备（本章开关 / 章节细纲 / 伏笔本） */}
          <section className="nv-card mt-3" aria-label="写前准备" data-card="prepare">
            <h2 className="nv-card-title px-4 pb-1 pt-4">写前准备</h2>
            <button type="button" data-options-open disabled={generating} onClick={() => setOptionsOpen(true)} className="nv-card-row cursor-pointer disabled:opacity-50">
              <span className="nv-card-icon" aria-hidden="true">
                <ToggleRight className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">本章开关</span>
                <span className="nv-meta block truncate">{optionsLine || '视角、出场角色、节奏、结尾 · 都没指定'}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-[var(--nv-ink-muted)]" aria-hidden="true" />
            </button>
            <button type="button" data-plans-open onClick={() => setPlansOpen(true)} className="nv-card-row cursor-pointer">
              <span className="nv-card-icon" aria-hidden="true">
                <ListOrdered className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">章节细纲</span>
                <span className="nv-meta block truncate tabular-nums">
                  {upcomingPlan ? `待写 ${pendingPlans} 条 · 下一章：${upcomingPlan.text}` : '还没有 · 每章一句计划'}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-[var(--nv-ink-muted)]" aria-hidden="true" />
            </button>
            <button type="button" data-foreshadow-open onClick={() => setForeshadowOpen({})} className="nv-card-row cursor-pointer">
              <span className="nv-card-icon" aria-hidden="true">
                <Bookmark className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">伏笔本</span>
                <span className="nv-meta block truncate tabular-nums">
                  {foreshadow.open + foreshadow.resolved > 0 ? `未收 ${foreshadow.open} 条 · 已收 ${foreshadow.resolved} 条` : '还没有 · 记下埋了什么、收没收'}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-[var(--nv-ink-muted)]" aria-hidden="true" />
            </button>
          </section>

          {/* ------------------------------------------------ 提示卡：后面可能对不上 / 伏笔没收 */}
          <MismatchNotice book={book} disabled={generating} canWrite={canWrite} onSmooth={() => setSmoothOpen(true)} />
          {reminder && (
            <div className="nv-card nv-notice mt-3 flex items-center gap-2" data-foreshadow-reminder role="status">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium tabular-nums">还有 {reminder.open} 条伏笔没收</p>
                <p className="nv-meta mt-0.5 tabular-nums">
                  {reminder.why === 'goal' ? `字数已经到目标的 ${reminder.percent}%，快收尾了。` : '章节细纲都写完了，快收尾了。'}
                </p>
              </div>
              <Button size="touch" variant="outline" className="shrink-0 rounded-full" onClick={() => setForeshadowOpen({})}>
                去看看
              </Button>
            </div>
          )}

          {/* ------------------------------------------------ 目录：每章一张卡 */}
          <section className="mt-6" aria-label="目录">
            <div className="mb-1 flex items-center gap-2 pl-1">
              <h2 className="nv-card-title min-w-0 flex-1 tabular-nums">目录 · {book.chapters.length} 章</h2>
              <Button size="touch" variant="ghost" className="shrink-0 rounded-full px-3 text-[14px]" disabled={generating || undecided > 0} onClick={addBlankChapter}>
                <Plus className="size-4" aria-hidden="true" /> 新建空白章
              </Button>
            </div>

            {book.chapters.length === 0 ? (
              <p className="nv-card px-4 py-10 text-center text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
                还没有章节。点上面「提笔续写」让 AI 写，
                <br />
                或者「新建空白章」自己写。
              </p>
            ) : (
              <ul className="space-y-3" aria-label="章节列表">
                {book.chapters.map((chapter, i) => {
                  const summaryLine = chapter.summary.trim() || toParagraphs(chapter.content)[0] || '';
                  const isLast = i === lastIndex;
                  const offBeat = !!mismatch && mismatch.pending.includes(i);
                  const drift = chapterDrift(chapter);
                  const driftFresh = !!drift && drift.hash === contentHash(chapter.content);
                  const lockedByAlts = undecided > 0 && isLast;
                  return (
                    <li key={chapter.id ?? i} id={`novel-chapter-${i}`} className="nv-card" data-chapter-row>
                      <div className="flex items-center gap-1 pl-4 pr-1">
                        <button
                          type="button"
                          className="nv-tap flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-3 text-left"
                          onClick={() => setReadingIndex(i)}
                          aria-label={`阅读第 ${i + 1} 章 ${chapter.title || '未命名章节'}`}
                        >
                          <span className="nv-num">{i + 1}</span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-2">
                              <span className="nv-serif min-w-0 flex-1 truncate text-[16px] font-medium">{chapter.title || '未命名章节'}</span>
                              <span className="nv-meta shrink-0 tabular-nums">{chapter.wordCount.toLocaleString()} 字</span>
                            </span>
                            {(summaryLine || chapter.partial || offBeat) && (
                              <span className="nv-meta mt-0.5 block truncate">
                                {chapter.partial && <span className="nv-tag mr-1.5 text-[var(--nv-warn)]">未写完</span>}
                                {offBeat && (
                                  <span className="nv-tag mr-1.5 text-[var(--nv-warn)]" data-chapter-offbeat>
                                    可能对不上
                                  </span>
                                )}
                                {summaryLine}
                              </span>
                            )}
                          </span>
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="icon-touch" variant="ghost" className="shrink-0 rounded-full" aria-label={`第 ${i + 1} 章的更多操作`}>
                              <MoreHorizontal className="size-5" aria-hidden="true" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => setReadingIndex(i)}>
                              <BookOpenText className="size-4" aria-hidden="true" /> 阅读
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={generating} onClick={() => setEditingIndex(i)}>
                              <Pencil className="size-4" aria-hidden="true" /> 编辑
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={generating || !canWrite || lockedByAlts} onClick={() => setRewriteTarget({ index: i, instruction: '' })}>
                              <Sparkles className="size-4" aria-hidden="true" /> 重写
                            </DropdownMenuItem>
                            {isLast && (
                              <DropdownMenuItem
                                disabled={generating || !canWrite || !chapter.content.trim() || !!chapter.partial || (undecided > 0 && !canAddAlt(book))}
                                onClick={() => setAltStart(true)}
                              >
                                <GitFork className="size-4" aria-hidden="true" /> 再写一条路
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem disabled={!chapter.content.trim()} onClick={() => void openDrift(i, false)}>
                              <ScanSearch className="size-4" aria-hidden="true" /> 跑偏检查
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={generating || !canWrite || !chapter.content.trim()} onClick={() => void openForeshadowFind(i)}>
                              <Bookmark className="size-4" aria-hidden="true" /> 找伏笔（会多调用一次模型）
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setHistoryTarget({ id: chapter.id, index: i, title: chapter.title })}>
                              <History className="size-4" aria-hidden="true" /> 历史版本
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => patchChapter(i, (c) => ({ ...c, showSummary: !c.showSummary }))}>
                              <FileText className="size-4" aria-hidden="true" />
                              {chapter.showSummary ? '收起摘要' : '看 / 改摘要'}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => patchChapter(i, (c) => ({ ...c, showComments: !c.showComments }))}>
                              <MessageSquareText className="size-4" aria-hidden="true" />
                              {chapter.showComments ? '收起书评' : '本章书评'}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => {
                                void navigator.clipboard.writeText(`${chapter.title}\n\n${chapter.content}`);
                                toast.success('已复制本章');
                              }}
                            >
                              <Copy className="size-4" aria-hidden="true" /> 复制本章
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={i === 0 || generating} onClick={() => moveChapter(i, -1)}>
                              <ArrowUp className="size-4" aria-hidden="true" /> 上移一章
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={i === book.chapters.length - 1 || generating} onClick={() => moveChapter(i, 1)}>
                              <ArrowDown className="size-4" aria-hidden="true" /> 下移一章
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem destructive disabled={generating || lockedByAlts} onClick={() => void deleteChapter(i)}>
                              <Trash2 className="size-4" aria-hidden="true" /> 删除本章
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>

                      {chapter.partial && (
                        <div className="nv-card-section" data-partial-callout>
                          <p className="flex items-center gap-1.5 text-[14px] font-medium">
                            <TriangleAlert className="size-4 shrink-0 text-[var(--nv-warn)]" aria-hidden="true" />
                            这一章没写完
                          </p>
                          <p className="nv-meta mt-0.5">生成在半路停了，已写的部分都在。可以让 AI 从断的地方接着写，也可以自己改。</p>
                          <div className="mt-2 flex gap-2">
                            <Button
                              size="touch"
                              className="rounded-full"
                              disabled={generating || !canWrite || lockedByAlts}
                              onClick={() => void writer.continuePartial(i, { wordCount })}
                            >
                              <Play className="size-4" aria-hidden="true" /> 接着写
                            </Button>
                            <Button
                              size="touch"
                              variant="ghost"
                              className="rounded-full"
                              disabled={generating}
                              onClick={() => patchChapter(i, (c) => ({ ...c, partial: undefined }))}
                            >
                              当作已写完
                            </Button>
                          </div>
                        </div>
                      )}

                      {isLast && undecided > 0 && (
                        <AltCallout book={book} disabled={generating} canWrite={canWrite} onPick={() => setAltsOpen(true)} onMore={() => setAltStart(true)} />
                      )}
                      {isLast && !undecided && !chapter.partial && chapter.content.trim() !== '' && !generating && (
                        <div className="nv-card-section flex flex-col items-start !py-1" data-last-tools>
                          <Button
                            size="touch"
                            variant="ghost"
                            className="-ml-3 rounded-full px-3 text-[14px] text-[var(--nv-ink-muted)]"
                            disabled={!canWrite}
                            data-alt-open
                            onClick={() => setAltStart(true)}
                          >
                            <GitFork className="size-4" aria-hidden="true" /> 这一章再写一条路
                          </Button>
                          <Button
                            size="touch"
                            variant="ghost"
                            className="-ml-3 rounded-full px-3 text-[14px] text-[var(--nv-ink-muted)]"
                            disabled={!canWrite}
                            data-drift-open
                            onClick={() => void openDrift(i, true)}
                          >
                            <ScanSearch className="size-4" aria-hidden="true" /> 检查有没有跑偏（会多调用一次模型）
                          </Button>
                        </div>
                      )}
                      {drift && (
                        <button
                          type="button"
                          data-drift-badge
                          onClick={() => void openDrift(i, false)}
                          className="nv-card-section nv-tap flex w-full cursor-pointer items-center !py-0 text-left text-[13px] tabular-nums text-[var(--nv-ink-muted)]"
                        >
                          {driftFresh
                            ? drift.findings.length
                              ? `跑偏检查：${drift.findings.length} 处可能有冲突 ›`
                              : '跑偏检查：没发现冲突 ›'
                            : '跑偏检查：这一章改过，结果已过时 ›'}
                        </button>
                      )}

                      {chapter.showSummary && (
                        <div className="nv-card-section space-y-1.5" data-chapter-summary>
                          <Label htmlFor={`nv-summary-${i}`}>本章摘要</Label>
                          <Textarea
                            id={`nv-summary-${i}`}
                            rows={3}
                            value={chapter.summary}
                            placeholder="这一章讲了什么……"
                            aria-label="章节摘要"
                            onChange={(e) => patchChapter(i, (c) => ({ ...c, summary: e.target.value }))}
                          />
                          <p className="nv-meta">
                            续写时，最近 {NOVEL_CONTEXT_BUDGET.recentFullChapters} 章发全文，更早的章节只发这里的摘要；摘要空着就发全文。
                          </p>
                        </div>
                      )}

                      {chapter.showComments && (
                        <div className="nv-card-section" data-chapter-comments>
                          <div className="flex items-center gap-2">
                            <p className="nv-label min-w-0 flex-1">本章书评</p>
                            <Button
                              size="touch"
                              variant="ghost"
                              className="shrink-0 rounded-full px-3"
                              disabled={chapter.isGeneratingComments}
                              onClick={() => void generateComments(i)}
                            >
                              {chapter.isGeneratingComments ? (
                                <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                              ) : (
                                <Sparkles className="size-4" aria-hidden="true" />
                              )}
                              {chapter.comments.length ? '重新生成' : '生成书评'}
                            </Button>
                          </div>
                          {chapter.comments.length === 0 && !chapter.isGeneratingComments && (
                            <p className="nv-meta pb-1">还没有书评。点「生成书评」会调用一次模型。</p>
                          )}
                          <ul>
                            {chapter.comments.map((comment, ci) => (
                              <li key={ci} className="nv-row py-2.5">
                                <p className="nv-meta">
                                  <span className="font-medium text-[var(--nv-ink)]">{comment.username}</span>
                                  <span className="ml-1.5">Lv.{comment.level}</span>
                                  {ci === 0 && <span className="ml-1.5 font-medium text-[var(--nv-accent)]">热评</span>}
                                  {comment.authorLiked && <span className="ml-1.5">作者赞过</span>}
                                  <span className="ml-1.5">
                                    {ci + 1}楼 · {comment.time} · {comment.location}
                                  </span>
                                </p>
                                <p className="mt-1 text-[14px] leading-relaxed [overflow-wrap:anywhere]">{comment.content}</p>
                                <button
                                  type="button"
                                  aria-label={comment.liked ? '取消赞' : '赞'}
                                  aria-pressed={!!comment.liked}
                                  onClick={() =>
                                    patchChapter(i, (c) => ({
                                      ...c,
                                      comments: c.comments.map((cm, cmi) =>
                                        cmi === ci ? { ...cm, likes: cm.likes + (cm.liked ? -1 : 1), liked: !cm.liked } : cm,
                                      ),
                                    }))
                                  }
                                  className={cn(
                                    'nv-tap -ml-2 inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2 text-[13px] tabular-nums',
                                    comment.liked ? 'text-[var(--nv-accent)]' : 'text-[var(--nv-ink-muted)]',
                                  )}
                                >
                                  <ThumbsUp className="size-4" aria-hidden="true" /> {comment.likes}
                                </button>
                                {comment.content.trim() !== '' && (
                                  <button
                                    type="button"
                                    data-comment-adopt={ci}
                                    disabled={generating}
                                    onClick={() => setAdoptTarget({ username: comment.username, content: comment.content })}
                                    className="nv-tap ml-2 inline-flex cursor-pointer items-center rounded-full px-2 text-[13px] text-[var(--nv-accent)] disabled:opacity-40"
                                  >
                                    采纳这条
                                  </button>
                                )}
                                {comment.replies.length > 0 && (
                                  <ul className="ml-1 mt-1 space-y-1.5 border-l border-[var(--nv-rule)] pl-3">
                                    {comment.replies.map((reply, ri) => (
                                      <li key={ri}>
                                        <p className="nv-meta">
                                          <span className="font-medium text-[var(--nv-ink)]">{reply.username}</span>
                                          {reply.targetUser && <span className="ml-1.5 text-[var(--nv-accent)]">回复 @{reply.targetUser}</span>}
                                          <span className="ml-1.5">
                                            {reply.time} · {reply.location}
                                          </span>
                                        </p>
                                        <p className="text-[14px] leading-relaxed [overflow-wrap:anywhere]">{reply.content}</p>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </div>
      <NovelTabBar route={route} onNavigate={onNavigate} />

      {/* -------------------------------------------------------- 生成中的大屏实时阅读 */}
      {liveOpen && writer.run && (
        <LiveWriting
          label={runLabel}
          text={streamText}
          hasTitle={writer.run.mode !== 'continue'}
          canPause={writer.run.mode !== 'alt'}
          base={writer.steer ? { title: writer.steer.title, content: writer.steer.content } : writer.run.base}
          paused={!!writer.steer}
          onStop={writer.stop}
          onPause={writer.pauseWriting}
          onResume={(steer) => writer.resolveSteer({ action: 'resume', steer })}
          onLeave={() => writer.resolveSteer({ action: 'leave' })}
          onCollapse={() => setLiveCollapsed(true)}
        />
      )}

      {/* -------------------------------------------------------- 先看走向 / 本章开关 / 章节细纲 */}
      {directionOpen && !generating && (
        <DirectionSheet
          book={book}
          instruction={instruction}
          onClose={() => setDirectionOpen(false)}
          onWrite={(direction) => {
            setDirectionOpen(false);
            void generate(direction);
          }}
        />
      )}
      {optionsOpen && (
        <OptionsSheet
          book={book}
          onClose={() => setOptionsOpen(false)}
          onChange={(next) =>
            updateBook((b) => {
              const out = { ...b };
              if (next) out.chapterOptions = next;
              else delete out.chapterOptions;
              return out;
            })
          }
        />
      )}
      {/* -------------------------------------------------------- 批次 4：分支 / 顺一遍 / 跑偏检查 / 伏笔本 / 采纳评论 */}
      {altStart && !generating && book.chapters[lastIndex] && (
        <AltStartSheet
          chapterNo={lastIndex + 1}
          count={Math.max(1, undecided)}
          onClose={() => setAltStart(false)}
          onStart={(text) => {
            setAltStart(false);
            setAltsOpen(false);
            void writer.writeAlternative({ wordCount, instruction: text }).then((ok) => {
              if (ok) setAltsOpen(true);
            });
          }}
        />
      )}
      {altsOpen && !generating && undecided > 0 && <AltOverlay book={book} onClose={() => setAltsOpen(false)} />}
      {smoothOpen && !generating && <SmoothOverlay bookId={book.id} onClose={() => setSmoothOpen(false)} />}
      {driftTarget && readingIndex === null && (
        <DriftOverlay
          key={driftTarget.chapterId}
          bookId={book.id}
          chapterId={driftTarget.chapterId}
          autoRun={driftTarget.autoRun}
          busy={generating}
          onClose={() => setDriftTarget(null)}
          onJump={(index, jump) => {
            // The result page comes back when the reader is closed — showing the stored result, without a new request.
            setDriftTarget((t) => (t ? { ...t, autoRun: false } : t));
            setReaderFocus({ index, ...jump, key: Date.now() });
            setReadingIndex(index);
          }}
        />
      )}
      {foreshadowOpen && (
        <ForeshadowOverlay
          bookId={book.id}
          findChapterId={foreshadowOpen.findChapterId}
          autoFind={!!foreshadowOpen.findChapterId}
          busy={generating}
          onClose={() => setForeshadowOpen(null)}
        />
      )}
      {adoptTarget && (
        <AdoptSheet
          comment={adoptTarget}
          existing={instruction}
          onClose={() => setAdoptTarget(null)}
          onAdopt={(next, truncated) => {
            setAdoptNote({ before: instruction, after: next, truncated });
            setInstruction(next);
            setAdoptTarget(null);
            toast.success('已放进本章指示', '在这一页最上面，下一章会照着写；不想要可以点「撤销」。');
            requestAnimationFrame(() => document.getElementById('nv-instruction')?.scrollIntoView({ block: 'center' }));
          }}
        />
      )}
      {plansOpen && <PlansOverlay book={book} generating={generating} onUpdate={updateBook} onClose={() => setPlansOpen(false)} />}

      {/* -------------------------------------------------------- 重写 sheet */}
      {rewriteTarget && book.chapters[rewriteTarget.index] && (
        <NovelSheet label="重写本章" title={`重写第 ${rewriteTarget.index + 1} 章`} onClose={() => setRewriteTarget(null)}>
          <div className="space-y-3 pb-1">
            <p className="text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">现在的内容会先存进「历史版本」，重写完可以对比，也可以一键回退。</p>
            <div className="space-y-1.5">
              <Label htmlFor="nv-rewrite-instruction">哪里不对 / 想怎么改（可不填）</Label>
              <Input
                id="nv-rewrite-instruction"
                value={rewriteTarget.instruction}
                maxLength={300}
                placeholder="比如：节奏太慢，结尾改成她没有回头"
                className="h-11"
                onChange={(e) => setRewriteTarget({ ...rewriteTarget, instruction: e.target.value })}
              />
              <p className="nv-meta">填了的话，会把旧稿一起发给模型对照着改；不填就按前文重新写一遍。</p>
            </div>
            <Button className="h-12 w-full rounded-full text-[15px]" onClick={() => void startRewrite()}>
              <Sparkles className="size-4" aria-hidden="true" /> 开始重写
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={() => setRewriteTarget(null)}>
              取消
            </Button>
          </div>
        </NovelSheet>
      )}

      {/* -------------------------------------------------------- 每章停一下 */}
      {pause && (
        <NovelSheet label="写完一章，先停一下" title={`第 ${pause.chapterIndex + 1} 章写完了`} dismissable={false} onClose={() => undefined}>
          <div className="space-y-3 pb-1">
            <p className="nv-meta text-center tabular-nums">
              本次已写 {pause.done} / {pause.total} 章 · 还剩 {pause.total - pause.done} 章
            </p>
            <div className="rounded-[12px] bg-[var(--nv-paper-sunken)] p-3" data-pause-chapter>
              <p className="nv-serif text-[17px] font-semibold">{pausedChapter?.title || '未命名章节'}</p>
              <div className="rp-scroll nv-prose mt-2 max-h-[34dvh] overflow-y-auto" style={{ fontSize: 15, maxWidth: 'none' }}>
                {toParagraphs(pausedChapter?.content ?? '').map((p, pi) => (
                  <p key={pi}>{p}</p>
                ))}
              </div>
            </div>
            {upcomingPlan && (
              <p className="nv-meta [overflow-wrap:anywhere]" data-pause-plan>
                下一章的细纲：{upcomingPlan.text}
              </p>
            )}
            {redirect === null ? (
              <>
                <Button className="h-12 w-full rounded-full text-[15px]" onClick={() => writer.resolvePause({ action: 'continue' })}>
                  <Play className="size-4" aria-hidden="true" /> 继续写下一章
                </Button>
                <Button size="touch" variant="outline" className="w-full rounded-full" onClick={() => setRedirect(pause.instruction)}>
                  改方向后继续
                </Button>
                <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={() => writer.resolvePause({ action: 'stop' })}>
                  到此为止
                </Button>
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="nv-redirect">后面几章怎么写</Label>
                  <Input
                    id="nv-redirect"
                    value={redirect}
                    maxLength={300}
                    autoFocus
                    placeholder="比如：下一章开始转到反派视角"
                    className="h-11"
                    onChange={(e) => setRedirect(e.target.value)}
                  />
                  <p className="nv-meta">剩下的章节都按这句来写；清空就是不加指示。</p>
                </div>
                <Button className="h-12 w-full rounded-full text-[15px]" onClick={() => writer.resolvePause({ action: 'continue', instruction: redirect })}>
                  <Play className="size-4" aria-hidden="true" /> 按新方向继续
                </Button>
                <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={() => setRedirect(null)}>
                  返回
                </Button>
              </>
            )}
          </div>
        </NovelSheet>
      )}

      {/* -------------------------------------------------------- 阅读页 */}
      {readingIndex !== null && book.chapters[readingIndex] && (
        <NovelReader
          book={book}
          index={readingIndex}
          focus={readerFocus}
          onIndex={setReadingIndex}
          onClose={() => {
            setReadingIndex(null);
            setReaderFocus(null);
          }}
          onEdit={(i) => {
            if (generating) {
              toast.error('正在写，先等它写完或点停止');
              return;
            }
            setReadingIndex(null);
            setReaderFocus(null);
            setDriftTarget(null);
            setEditingIndex(i);
          }}
          busy={generating}
          onRewriteFrom={(i, head, text) => {
            setReadingIndex(null);
            setReaderFocus(null);
            setDriftTarget(null);
            void writer.rewriteFrom(i, head, { wordCount, instruction: text });
          }}
        />
      )}

      {/* -------------------------------------------------------- 编辑页 */}
      {editingIndex !== null && book.chapters[editingIndex] && (
        <ChapterEditor
          key={book.chapters[editingIndex]?.id ?? editingIndex}
          book={book}
          index={editingIndex}
          onClose={() => setEditingIndex(null)}
          onHistory={(i) => {
            const c = book.chapters[i];
            if (c) setHistoryTarget({ id: c.id, index: i, title: c.title });
          }}
        />
      )}

      {/* -------------------------------------------------------- 历史版本 */}
      {historyTarget && book.chapters[historyTarget.index] && (
        <NovelHistoryOverlay
          book={book}
          chapter={{ ...historyTarget, id: book.chapters[historyTarget.index]?.id, title: book.chapters[historyTarget.index]?.title ?? '' }}
          onClose={() => setHistoryTarget(null)}
        />
      )}
    </NovelRoot>
  );
}
