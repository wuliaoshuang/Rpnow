/**
 * Batch 4 UI, part 1: 续写分支 (item 10) and 改了中间章节后的提示 (item 11).
 *
 * Constraint brief (refactoring-ui, decided before markup):
 *   - Every surface has ONE primary action (开始写 / 留这条 / 开始 / 采用这一章的改动);
 *     the rest is outline or ghost.
 *   - One job per row; nothing wraps into a second control row at 390px.
 *   - The chapters page keeps its single primary action: what is added there
 *     are quiet callouts with outline / ghost buttons.
 *   - Paper tokens only, 44px targets, plain Chinese. A control that calls
 *     the model says so, and nothing here calls it without that tap.
 *   - Nothing is written over existing text before the old text is in the
 *     history, and never before an explicit 采用 / 留这条.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, GitCompareArrows, GitFork, Loader2, RotateCcw, Sparkles } from 'lucide-react';
import { useApp } from '@/state/store.js';
import { diffLines } from '@/core/novel/diff.js';
import { toParagraphs } from '@/core/novel/reader.js';
import { STEER_LIMITS } from '@/core/novel/steer.js';
import { countWords, type NovelBook, type NovelChapter } from '@/core/novel/types.js';
import { ALT_LIMITS, CURRENT_CANDIDATE, canAddAlt, candidatesOf, liveAlts, type Candidate } from '@/core/novel/alts.js';
import {
  bookMismatch,
  buildSmoothContext,
  cleanSmoothReply,
  dismissMismatch,
  resolvePending,
  smoothVerdict,
  type SmoothVerdict,
} from '@/core/novel/mismatch.js';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { toast } from '@/components/ui/toast.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { cn } from '@/lib/utils.js';
import { guardedChapterChange, guardedKeepCandidate, liveBook, mutateBook } from './history-actions.js';
import { DiffView, NovelSheet } from './NovelHistory.js';
import { paperProps, useNovelPaper } from './paper.js';
import { useNovelAsk } from './steer-ui.js';

const OVERLAY = 'fixed inset-0 z-50 flex flex-col';
const TOP_BAR =
  'shrink-0 border-b border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[env(safe-area-inset-top,0px)]';
const FOOT_BAR =
  'shrink-0 border-t border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pb-[calc(env(safe-area-inset-bottom,0px)+12px)] pl-[calc(env(safe-area-inset-left,0px)+16px)] pr-[calc(env(safe-area-inset-right,0px)+16px)] pt-3';
const BODY =
  'rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-8 pl-[calc(env(safe-area-inset-left,0px)+16px)] pr-[calc(env(safe-area-inset-right,0px)+16px)] pt-4';

function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="nv-tap nv-pressable flex cursor-pointer items-center justify-center rounded-full text-[var(--nv-ink)]"
    >
      <ArrowLeft className="size-5" aria-hidden="true" />
    </button>
  );
}

/* ------------------------------------------------------------------ 再写一条路：开始 */

/** The sheet in front of the one request. The model is only called by its primary button. */
export function AltStartSheet({
  chapterNo,
  count,
  onStart,
  onClose,
}: {
  chapterNo: number;
  /** How many candidates there are now (the chapter itself included). */
  count: number;
  onStart: (instruction: string) => void;
  onClose: () => void;
}) {
  const [instruction, setInstruction] = React.useState('');
  return (
    <NovelSheet label="再写一条路" title={`第 ${chapterNo} 章再写一条路`} onClose={onClose}>
      <div className="space-y-3 pb-1" data-alt-start>
        <p className="text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
          给这一章另写一个版本。现在的{count > 1 ? ` ${count} 条` : '这一版'}原样留着，写完并排放，你挑一条留下；没留的会存进这一章的「历史版本」。
        </p>
        <div className="space-y-1.5">
          <Label htmlFor="nv-alt-instruction">这条路想怎么走（可不填）</Label>
          <Input
            id="nv-alt-instruction"
            value={instruction}
            maxLength={STEER_LIMITS.steerChars}
            placeholder="比如：这次让她没有上船"
            className="h-11"
            onChange={(e) => setInstruction(e.target.value)}
          />
          <p className="nv-meta">只有最后一章能同时留几条路，最多 {ALT_LIMITS.max} 条。没定下来之前不能往下续写。</p>
        </div>
        <Button className="h-12 w-full rounded-full text-[15px]" data-alt-run onClick={() => onStart(instruction)}>
          <Sparkles className="size-4" aria-hidden="true" /> 开始写（会调用一次模型）
        </Button>
        <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={onClose}>
          取消
        </Button>
      </div>
    </NovelSheet>
  );
}

/* ------------------------------------------------------------------ 目录页：最后一章的几条路 */

/** The quiet callout under the last chapter while its candidates are undecided. */
export function AltCallout({
  book,
  disabled,
  canWrite,
  onPick,
  onMore,
}: {
  book: NovelBook;
  disabled: boolean;
  canWrite: boolean;
  onPick: () => void;
  onMore: () => void;
}) {
  const live = liveAlts(book);
  if (!live) return null;
  const count = live.alts.length + 1;
  return (
    <div className="nv-card-section" data-alt-callout>
      <p className="flex items-center gap-1.5 text-[14px] font-medium tabular-nums">
        <GitFork className="size-4 shrink-0 text-[var(--nv-accent)]" aria-hidden="true" />
        这一章有 {count} 条路，还没定
      </p>
      <p className="nv-meta mt-0.5">挑一条留下才能往下续写。没留的会存进「历史版本」，以后还能找回来。</p>
      <div className="mt-2 flex gap-2">
        <Button size="touch" variant="outline" className="rounded-full" disabled={disabled} data-alt-pick onClick={onPick}>
          挑一条
        </Button>
        {canAddAlt(book) && (
          <Button size="touch" variant="ghost" className="rounded-full" disabled={disabled || !canWrite} data-alt-more onClick={onMore}>
            再写一条
          </Button>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 挑一条路 */

function candidateText(c: Candidate): string {
  return [c.title, '', c.content].join('\n');
}

/**
 * Fullscreen: read each candidate, compare two with the diff view, 留这条.
 * 留这条 stores the candidates that are not kept in the chapter's history
 * first; if that fails nothing changes.
 */
export function AltOverlay({ book, onClose }: { book: NovelBook; onClose: () => void }) {
  const paper = useNovelPaper();
  const live = liveAlts(book);
  const [selected, setSelected] = React.useState<string>(CURRENT_CANDIDATE);
  const [compareWith, setCompareWith] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);

  const all = React.useMemo(() => (live ? candidatesOf(live.chapter) : []), [live]);
  const current = all.find((c) => c.id === selected) ?? all[0];
  const other = compareWith ? all.find((c) => c.id === compareWith && c.id !== current?.id) : undefined;
  const rows = React.useMemo(() => (current && other ? diffLines(candidateText(current), candidateText(other)).rows : []), [current, other]);

  React.useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [selected, compareWith]);

  // Decided (or the chapter moved away from the end): nothing left to pick.
  React.useEffect(() => {
    if (!live) onClose();
  }, [live, onClose]);

  if (!live || !current) return null;
  const chapterNo = live.index + 1;
  const nameOf = (c: Candidate) => `第 ${all.findIndex((x) => x.id === c.id) + 1} 条`;
  const others = all.filter((c) => c.id !== current.id);

  const keep = async () => {
    if (busy || !live.chapter.id) return;
    const rest = all.length - 1;
    if (
      !(await confirmAction({
        title: `留下${nameOf(current)}？`,
        description: `另外 ${rest} 条会存进这一章的「历史版本」，以后还能对比、找回来。`,
        confirmText: '留这条',
      }))
    ) {
      return;
    }
    setBusy(true);
    try {
      if (await guardedKeepCandidate(book.id, live.chapter.id, current.id)) {
        toast.success('定下来了', `第 ${chapterNo} 章留的是${nameOf(current)}，另外 ${rest} 条在「历史版本」里。`);
        onClose();
      }
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div role="dialog" aria-label="挑一条路" data-novel-alts data-alt-view={other ? 'compare' : 'read'} {...paperProps(paper, OVERLAY)}>
      <div className={TOP_BAR}>
        <div className="flex items-center gap-1 px-1.5 py-1">
          <BackButton label={other ? '返回阅读' : '返回目录'} onClick={() => (other ? setCompareWith(null) : onClose())} />
          <p className="nv-serif min-w-0 flex-1 truncate text-[16px] font-semibold">{other ? `${nameOf(current)} 和 ${nameOf(other)} 对比` : `第 ${chapterNo} 章 · 挑一条路`}</p>
          {!other && (
            <button
              type="button"
              data-alt-compare
              onClick={() => setCompareWith(others[0]?.id ?? null)}
              className="nv-tap nv-pressable mr-1.5 flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full border border-[var(--nv-rule-strong)] px-3 text-[13px] text-[var(--nv-ink)]"
            >
              <GitCompareArrows className="size-4" aria-hidden="true" /> 对比
            </button>
          )}
        </div>
        {/* comparing against the only other candidate: nothing to choose, the title already names both */}
        {!(other && others.length === 1) && (
          <div className="flex gap-2 px-4 pb-2" role="tablist" aria-label={other ? '和哪一条对比' : '几条路'}>
            {(other ? others : all).map((c) => {
              const on = other ? c.id === other.id : c.id === current.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  data-alt-tab={c.id}
                  onClick={() => (other ? setCompareWith(c.id) : setSelected(c.id))}
                  className={cn(
                    'nv-tap nv-pressable min-w-0 flex-1 cursor-pointer truncate rounded-full border px-2 text-[14px] tabular-nums',
                    on ? 'border-[var(--nv-accent)] bg-[var(--nv-accent-soft)] font-medium text-[var(--nv-accent)]' : 'border-[var(--nv-rule-strong)] text-[var(--nv-ink-muted)]',
                  )}
                >
                  {c.id === CURRENT_CANDIDATE ? '原来的' : nameOf(c)}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div ref={scrollRef} className={cn(BODY, other ? 'px-0' : 'px-6')} data-alt-scroll>
        {other ? (
          <>
            <p className="nv-meta px-4 pb-2">
              红色是{nameOf(current)}里有、{nameOf(other)}里没有的；绿色反过来。这里只是对比，什么都不会改。
            </p>
            <div className="nv-card" data-alt-diff>
              <DiffView key={`${current.id}:${other.id}`} rows={rows} />
            </div>
          </>
        ) : (
          <article className="nv-prose" data-alt-body>
            <header className="mb-6">
              <p className="nv-meta tabular-nums" style={{ fontFamily: 'var(--nv-font-ui)' }}>
                {nameOf(current)}
                {current.id === CURRENT_CANDIDATE ? ' · 原来的这一版' : ' · 另写的'} · {current.wordCount.toLocaleString()} 字{current.partial ? ' · 未写完' : ''}
              </p>
              <h2 className="mt-2 text-[1.3em] font-semibold leading-snug">{current.title || '未命名章节'}</h2>
            </header>
            {toParagraphs(current.content).map((p, i) => (
              <p key={i}>{p}</p>
            ))}
            {current.summary.trim() && (
              <aside className="mt-8 border-t border-[var(--nv-rule)] pt-4" style={{ fontFamily: 'var(--nv-font-ui)' }}>
                <p className="nv-label">这一条的摘要</p>
                <p style={{ textIndent: 0 }} className="mt-1.5 text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
                  {current.summary}
                </p>
              </aside>
            )}
          </article>
        )}
      </div>

      <div className={FOOT_BAR}>
        {other ? (
          <Button size="touch" variant="outline" className="w-full rounded-full" data-alt-compare-back onClick={() => setCompareWith(null)}>
            返回，接着看{nameOf(current)}
          </Button>
        ) : (
          <>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={busy} data-alt-keep onClick={() => void keep()}>
              留这条
            </Button>
            <p className="nv-meta mt-2 text-center">留下后这一条就是第 {chapterNo} 章；另外 {all.length - 1} 条存进「历史版本」，不会丢。</p>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------------ 改了中间章节后的提示 */

/** The notice on the chapters page. Pure display of the marker; no model call. */
export function MismatchNotice({ book, disabled, canWrite, onSmooth }: { book: NovelBook; disabled: boolean; canWrite: boolean; onSmooth: () => void }) {
  const info = bookMismatch(book);
  if (!info) return null;
  return (
    <div className="nv-card nv-notice nv-notice-warn mt-3" data-mismatch-notice role="status">
      <p className="text-[14px] font-medium tabular-nums" data-mismatch-title>
        第 {info.index + 1} 章改过，后面 {info.pending.length} 章可能对不上
      </p>
      <p className="nv-meta mt-0.5 tabular-nums">
        {info.pending.length <= 6 ? `第 ${info.pending.map((i) => i + 1).join('、')} 章` : `第 ${info.pending[0]! + 1} 章起的 ${info.pending.length} 章`}
        是照改之前的内容写的。可以让 AI 一章一章顺一遍，也可以不管。
      </p>
      <div className="mt-2 flex gap-2">
        <Button size="touch" variant="outline" className="rounded-full" disabled={disabled || !canWrite} data-mismatch-smooth onClick={onSmooth}>
          按新内容顺一遍
        </Button>
        <Button
          size="touch"
          variant="ghost"
          className="rounded-full"
          disabled={disabled}
          data-mismatch-dismiss
          onClick={() => void mutateBook(book.id, dismissMismatch)}
        >
          不用管
        </Button>
      </div>
    </div>
  );
}

type SmoothStep =
  | { kind: 'intro' }
  | { kind: 'working'; chapterId: string }
  | { kind: 'review'; chapterId: string; original: string; reply: string; verdict: Extract<SmoothVerdict, 'changed' | 'short'> }
  | { kind: 'same'; chapterId: string }
  | { kind: 'error'; chapterId: string; message: string }
  | { kind: 'done' };

/**
 * 按新内容顺一遍: one later chapter at a time. Each chapter is ONE request,
 * sent only after a tap (开始 / 采用 / 跳过 / 再试一次 — the buttons say so).
 * Nothing is written before 采用; 采用 saves the old chapter to the history
 * first and refuses when the chapter changed since the request was built.
 */
export function SmoothOverlay({ bookId, onClose }: { bookId: string; onClose: () => void }) {
  const paper = useNovelPaper();
  const book = useApp((s) => s.novel.books.find((b) => b.id === bookId));
  const { canAsk, ask, cancel } = useNovelAsk();
  const [step, setStep] = React.useState<SmoothStep>({ kind: 'intro' });
  const [tally, setTally] = React.useState({ adopted: 0, skipped: 0, same: 0 });
  const [calls, setCalls] = React.useState(0);
  const [applying, setApplying] = React.useState(false);
  /** How many chapters were pending when this run started (for 第 i / M 章). */
  const [total] = React.useState(() => (book ? (bookMismatch(book)?.pending.length ?? 0) : 0));

  const info = book ? bookMismatch(book) : null;
  const indexOf = (chapterId: string) => book?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
  const handled = tally.adopted + tally.skipped + tally.same;
  const rows = React.useMemo(() => (step.kind === 'review' ? diffLines(step.original, step.reply).rows : []), [step]);

  const close = () => {
    cancel();
    onClose();
  };

  /** Ask for the first chapter that is still pending. Called from tap handlers only. */
  const runNext = async () => {
    const now = liveBook(bookId);
    const mark = now ? bookMismatch(now) : null;
    if (!now || !mark) {
      setStep({ kind: 'done' });
      return;
    }
    const at = mark.pending[0]!;
    const chapter = now.chapters[at]!;
    const chapterId = chapter.id!;
    setStep({ kind: 'working', chapterId });
    setCalls((n) => n + 1);
    const res = await ask(buildSmoothContext(now, at, mark.index), now.model, { sub: 'novel.smooth', book: now });
    if (!res.ok) {
      if (res.aborted) return;
      setStep({ kind: 'error', chapterId, message: res.error });
      return;
    }
    const reply = cleanSmoothReply(res.text, chapter);
    const verdict = smoothVerdict(chapter.content, reply);
    if (verdict === 'empty') {
      setStep({ kind: 'error', chapterId, message: '模型没有给出可用的正文。' });
    } else if (verdict === 'same') {
      // Nothing to change and nothing to lose: this chapter is dealt with.
      await mutateBook(bookId, (b) => resolvePending(b, chapterId));
      setTally((t) => ({ ...t, same: t.same + 1 }));
      setStep({ kind: 'same', chapterId });
    } else {
      setStep({ kind: 'review', chapterId, original: chapter.content, reply, verdict });
    }
  };

  const skip = async (chapterId: string) => {
    await mutateBook(bookId, (b) => resolvePending(b, chapterId));
    setTally((t) => ({ ...t, skipped: t.skipped + 1 }));
    await runNext();
  };

  const adopt = async () => {
    if (step.kind !== 'review' || applying) return;
    setApplying(true);
    try {
      const { chapterId, original, reply } = step;
      const now = liveBook(bookId);
      const at = now?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
      if (!now || at < 0 || now.chapters[at]!.content !== original) {
        setStep({ kind: 'error', chapterId, message: '这一章在顺的时候被改过了，为了不盖掉你的修改，这次的结果没有写进去。' });
        return;
      }
      let applied = false;
      const ok = await guardedChapterChange(
        bookId,
        at,
        '顺一遍前',
        (b) => {
          const c = b.chapters[at];
          if (!c || c.id !== chapterId || c.content !== original) return b;
          applied = true;
          const next: NovelBook = {
            ...b,
            chapters: b.chapters.map((x, i): NovelChapter => (i === at ? { ...x, content: reply, wordCount: countWords(reply), tempTitle: undefined, tempContent: undefined } : x)),
          };
          return resolvePending(next, chapterId);
        },
        { noMark: true },
      );
      if (!ok) return; // the history could not be written: nothing changed, the user was told
      if (!applied) {
        setStep({ kind: 'error', chapterId, message: '这一章在顺的时候被改过了，这次的结果没有写进去。' });
        return;
      }
      setTally((t) => ({ ...t, adopted: t.adopted + 1 }));
      await runNext();
    } finally {
      setApplying(false);
    }
  };

  if (!book) return null;
  const remaining = info?.pending.length ?? 0;
  const stepChapter = 'chapterId' in step ? indexOf(step.chapterId) : -1;
  const position = Math.min(total, handled + 1);
  const nextHint =
    remaining > (step.kind === 'same' ? 0 : 1)
      ? `点了以后会接着看下一章（再调用一次模型，还剩 ${step.kind === 'same' ? remaining : remaining - 1} 章）。`
      : '这是最后一章，点了以后就顺完了，不会再调用模型。';

  return createPortal(
    <div role="dialog" aria-label="按新内容顺一遍" data-novel-smooth data-smooth-step={step.kind} data-smooth-calls={calls} {...paperProps(paper, OVERLAY)}>
      <div className={TOP_BAR}>
        <div className="flex items-center gap-1 px-1.5 py-1">
          <BackButton label="返回目录" onClick={close} />
          <p className="nv-serif min-w-0 flex-1 truncate text-[16px] font-semibold">按新内容顺一遍</p>
          {step.kind !== 'intro' && step.kind !== 'done' && total > 0 && (
            <p className="nv-meta shrink-0 pr-3 tabular-nums" data-smooth-progress>
              第 {position} / {total} 章
            </p>
          )}
        </div>
      </div>

      <div className={cn(BODY, step.kind === 'review' && 'px-0')}>
        {step.kind === 'intro' && info && (
          <div className="mx-auto max-w-2xl space-y-3" data-smooth-intro>
            <p className="nv-serif text-[17px] font-semibold tabular-nums">
              第 {info.index + 1} 章改过，后面 {remaining} 章可能对不上
            </p>
            <p className="text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
              会从第 {info.pending[0]! + 1} 章开始，一章一章让 AI 对着新的前文看：只改确实对不上的句子，别的不动。每一章改出来先给你看对比，点「采用」才写进去；采用之前会先把旧的存进「历史版本」。
            </p>
            <p className="nv-card nv-notice text-[14px] leading-relaxed tabular-nums" data-smooth-cost>
              每看一章调用一次模型，全部顺完最多 {remaining} 次。随时可以停，停了以后没看的章节还会留着提示。
            </p>
            {!canAsk && <p className="nv-meta">还没有配置模型连接，先去「设置 → 在线」选一个。</p>}
          </div>
        )}
        {step.kind === 'intro' && !info && (
          <p className="py-10 text-center text-[14px] text-[var(--nv-ink-muted)]">现在没有需要顺的章节。</p>
        )}

        {step.kind === 'working' && (
          <div className="flex min-h-40 flex-col items-center justify-center gap-2 text-[14px] text-[var(--nv-ink-muted)]" data-smooth-working>
            <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <p className="tabular-nums">正在看第 {stepChapter + 1} 章……</p>
          </div>
        )}

        {step.kind === 'review' && (
          <>
            <div className="space-y-1.5 px-4 pb-2">
              <p className="nv-serif text-[17px] font-semibold tabular-nums">
                第 {stepChapter + 1} 章 {book.chapters[stepChapter]?.title ?? ''}
              </p>
              <p className="nv-meta">红色是原来的，绿色是顺过之后的。现在还没有写进去。</p>
              {step.verdict === 'short' && (
                <p className="nv-card nv-notice nv-notice-warn text-[13px] leading-relaxed text-[var(--nv-warn)]" data-smooth-short>
                  注意：模型回的内容比原来短了很多（{countWords(step.reply).toLocaleString()} 字，原来 {countWords(step.original).toLocaleString()} 字），可能没写完或者删了情节。看清楚再决定，拿不准就跳过。
                </p>
              )}
            </div>
            <div className="nv-card" data-smooth-diff>
              <DiffView key={step.chapterId} rows={rows} />
            </div>
          </>
        )}

        {step.kind === 'same' && (
          <div className="mx-auto max-w-2xl py-8 text-center" data-smooth-same>
            <p className="nv-serif text-[17px] font-semibold tabular-nums">第 {stepChapter + 1} 章不用改</p>
            <p className="nv-meta mt-1.5">AI 看过了，这一章和新的前文对得上，一个字没动。</p>
          </div>
        )}

        {step.kind === 'error' && (
          <div className="mx-auto max-w-2xl nv-card nv-notice nv-notice-warn" data-smooth-error>
            <p className="text-[14px] font-medium tabular-nums">第 {stepChapter + 1} 章没顺成</p>
            <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">{step.message.replace(/[。.!！\s]+$/, '')}。这一章没有任何变化。</p>
          </div>
        )}

        {step.kind === 'done' && (
          <div className="mx-auto max-w-2xl py-8 text-center" data-smooth-done>
            <p className="nv-serif text-[17px] font-semibold">顺完了</p>
            <p className="nv-meta mt-1.5 tabular-nums">
              采用了 {tally.adopted} 章，跳过 {tally.skipped} 章，不用改的 {tally.same} 章。一共调用了 {calls} 次模型。
            </p>
            {tally.adopted > 0 && <p className="nv-meta mt-1">改之前的内容都在各章的「历史版本」里。</p>}
          </div>
        )}
      </div>

      <div className={cn(FOOT_BAR, 'space-y-2')}>
        {step.kind === 'intro' && info && (
          <>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={!canAsk} data-smooth-start onClick={() => void runNext()}>
              <Sparkles className="size-4" aria-hidden="true" /> 开始，先看第 {info.pending[0]! + 1} 章（调用一次模型）
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={close}>
              先不顺
            </Button>
          </>
        )}
        {step.kind === 'intro' && !info && (
          <Button size="touch" variant="outline" className="w-full rounded-full" onClick={close}>
            返回
          </Button>
        )}
        {step.kind === 'working' && (
          <Button size="touch" variant="outline" className="w-full rounded-full" data-smooth-stop onClick={close}>
            停下
          </Button>
        )}
        {step.kind === 'review' && (
          <>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={applying} data-smooth-adopt onClick={() => void adopt()}>
              采用这一章的改动
            </Button>
            <Button size="touch" variant="outline" className="w-full rounded-full" disabled={applying} data-smooth-skip onClick={() => void skip(step.chapterId)}>
              跳过这一章（不改）
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" disabled={applying} data-smooth-stop onClick={close}>
              停下，剩下的以后再说
            </Button>
            <p className="nv-meta text-center tabular-nums" data-smooth-next-hint>
              {nextHint}
            </p>
          </>
        )}
        {step.kind === 'same' && (
          <>
            {remaining > 0 ? (
              <Button className="h-12 w-full rounded-full text-[15px]" data-smooth-next onClick={() => void runNext()}>
                看下一章（再调用一次模型）
              </Button>
            ) : (
              <Button className="h-12 w-full rounded-full text-[15px]" data-smooth-next onClick={() => setStep({ kind: 'done' })}>
                完成
              </Button>
            )}
            {remaining > 0 && (
              <Button size="touch" variant="ghost" className="w-full rounded-full" data-smooth-stop onClick={close}>
                停下，剩下的以后再说
              </Button>
            )}
          </>
        )}
        {step.kind === 'error' && (
          <>
            <Button size="touch" variant="outline" className="w-full rounded-full" disabled={!canAsk} data-smooth-retry onClick={() => void runNext()}>
              <RotateCcw className="size-4" aria-hidden="true" /> 再试一次（再调用一次模型）
            </Button>
            <Button size="touch" variant="outline" className="w-full rounded-full" data-smooth-skip onClick={() => void skip(step.chapterId)}>
              跳过这一章（不改）
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" data-smooth-stop onClick={close}>
              停下，剩下的以后再说
            </Button>
            <p className="nv-meta text-center tabular-nums">{remaining > 1 ? `跳过后会接着看下一章（再调用一次模型，还剩 ${remaining - 1} 章）。` : '这是最后一章，跳过就结束了。'}</p>
          </>
        )}
        {step.kind === 'done' && (
          <Button className="h-12 w-full rounded-full text-[15px]" data-smooth-finish onClick={close}>
            好了
          </Button>
        )}
      </div>
    </div>,
    document.body,
  );
}
