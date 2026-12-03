/**
 * Chapter writing engine for the novel chapters page: 续写 (one or many
 * chapters), 重写, 接着写, 从这里往后重写, and 暂停并改向 inside any of them.
 *
 * Hard guarantees, enforced here in code (never by prompt wording):
 *   - multi-chapter runs PAUSE after each chapter until the user decides
 *     (unless the book's 每章写完停一下 switch is off);
 *   - text that already arrived is never thrown away: a stopped, paused or
 *     failed stream leaves a chapter marked `partial`;
 *   - nothing is overwritten without a snapshot (guardedChapterChange);
 *   - a 细纲 is consumed (marked used, linked to its chapter) the moment its
 *     chapter exists, so the next chapter takes the next plan;
 *   - 本章开关 are cleared from the book the moment they have been used;
 *   - 从这里往后重写 keeps the head byte-for-byte and refuses to apply when
 *     the chapter changed while the model was writing.
 *
 * No hidden model calls: exactly one request per chapter the user asked for,
 * plus one per 接着写 the user taps after a pause.
 * Every step reads the latest book from the store, so a long run never
 * works on a stale copy.
 */

import * as React from 'react';
import type { LLMService } from '@/core/llm/types.js';
import {
  buildNovelContext,
  countWords,
  joinContinuation,
  newChapterId,
  parseContinuation,
  parseGeneratedChapter,
  parseInterruptedChapter,
  pauseEachChapterOn,
  type NovelBook,
  type NovelChapter,
} from '@/core/novel/types.js';
import {
  bookOptions,
  bookPlans,
  consumePlan,
  hasOptions,
  missingCast,
  nextPlan,
  planForChapter,
  type ChapterOptions,
} from '@/core/novel/steer.js';
import { joinRedo } from '@/core/novel/rescue.js';
import { addAlt, avoidVersions, canAddAlt, newAltId, undecidedCount } from '@/core/novel/alts.js';
import { ensureChapterIds } from '@/core/novel/mismatch.js';
import { toast } from '@/components/ui/toast.js';
import { guardedChapterChange, liveBook, mutateBook } from './history-actions.js';

export type WriterMode = 'new' | 'rewrite' | 'continue' | 'alt';

export interface WriterRun {
  mode: WriterMode;
  /** 0-based index of the chapter being written. */
  chapterIndex: number;
  /** Chapters finished so far in this run / chapters asked for. */
  done: number;
  total: number;
  /** For 接着写-style segments: the text that is already there (shown above the live text). */
  base?: { title: string; content: string };
}

export interface WriterPause {
  /** The chapter that was just finished (0-based). */
  chapterIndex: number;
  done: number;
  total: number;
  /** The instruction the following chapters will use unless changed. */
  instruction: string;
}

export type PauseDecision = { action: 'continue'; instruction?: string } | { action: 'stop' };

/** Paused in the middle of a chapter, waiting for 「接下来往这边写」. */
export interface WriterSteer {
  chapterIndex: number;
  /** What is kept so far. */
  title: string;
  content: string;
}

export type SteerDecision = { action: 'resume'; steer: string } | { action: 'leave' };

/** What this chapter was asked to be; kept in memory for the run so a pause-and-continue still follows it. */
interface ChapterBrief {
  plan?: string;
  direction?: string;
  instruction?: string;
  options?: ChapterOptions;
}

interface StreamOutcome {
  text: string;
  status: 'done' | 'stopped' | 'paused' | 'error';
  error?: string;
}

export interface WriterConnection {
  id: string;
  defaultModel?: string;
}

type Ready = { llm: LLMService; connection: WriterConnection; book: NovelBook };

/**
 * For a request that writes chapter `index` of `book` while later chapters
 * exist: the ids of those later chapters (伏笔 planted there are not sent) and
 * chapter numbers taken from the whole book.
 */
function laterOf(book: NovelBook, index: number) {
  const ids = book.chapters.slice(index + 1).map((c) => c.id).filter((id): id is string => !!id);
  return {
    laterChapterIds: ids,
    chapterNumberOf: (id: string) => book.chapters.findIndex((c) => c.id === id) + 1,
  };
}
type LoopResult = 'finished' | 'partial' | 'nothing';

export function useChapterWriter(bookId: string | undefined, llm: LLMService | undefined, connection: WriterConnection | undefined) {
  const [run, setRun] = React.useState<WriterRun | null>(null);
  const [streamText, setStreamText] = React.useState('');
  const [pause, setPause] = React.useState<WriterPause | null>(null);
  const [steer, setSteer] = React.useState<WriterSteer | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const pauseResolveRef = React.useRef<((d: PauseDecision) => void) | null>(null);
  const steerResolveRef = React.useRef<((d: SteerDecision) => void) | null>(null);
  const pauseRequestedRef = React.useRef(false);
  const stoppedRef = React.useRef(false);
  const busyRef = React.useRef(false);

  /** Leaving the page: stop the stream (the partial text is kept) and end any pause. */
  React.useEffect(
    () => () => {
      stoppedRef.current = true;
      abortRef.current?.abort();
      pauseResolveRef.current?.({ action: 'stop' });
      pauseResolveRef.current = null;
      steerResolveRef.current?.({ action: 'leave' });
      steerResolveRef.current = null;
    },
    [],
  );

  const ready = (): Ready | null => {
    if (!llm || !connection) {
      toast.error('请先配置模型连接', '在「设置 → 在线」里选择服务商和模型');
      return null;
    }
    const book = bookId ? liveBook(bookId) : undefined;
    if (!book) return null;
    return { llm, connection, book };
  };

  /** One request. Every segment gets its own AbortController (a paused stream is aborted, the next one is fresh). */
  const streamOnce = async (r: Ready, model: string | undefined, ctx: { system: string; user: string }, sub: string): Promise<StreamOutcome> => {
    const controller = new AbortController();
    abortRef.current = controller;
    pauseRequestedRef.current = false;
    let text = '';
    setStreamText('');
    const halted = (): 'stopped' | 'paused' => (pauseRequestedRef.current && !stoppedRef.current ? 'paused' : 'stopped');
    try {
      const stream = r.llm.stream(r.connection.id, {
        model: model || r.connection.defaultModel || '',
        messages: [
          { role: 'system', content: ctx.system },
          { role: 'user', content: ctx.user },
        ],
        stream: true,
        temperature: 1.0,
        signal: controller.signal,
        // 用量统计：记在「小说」名下，归属这本书。
        usageTag: { source: 'novel', sub, ownerId: r.book.id, ownerKind: 'book', ownerLabel: r.book.title || '未命名的书' },
      });
      for await (const ev of stream) {
        if (ev.type === 'text') {
          text += ev.delta;
          setStreamText(text);
        } else if (ev.type === 'error') {
          return controller.signal.aborted ? { text, status: halted() } : { text, status: 'error', error: ev.message };
        }
        if (controller.signal.aborted) return { text, status: halted() };
      }
    } catch (err) {
      if (controller.signal.aborted || (err as Error)?.name === 'AbortError') return { text, status: halted() };
      return { text, status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
    if (controller.signal.aborted) return { text, status: halted() };
    return { text, status: 'done' };
  };

  const begin = (): boolean => {
    if (busyRef.current) return false;
    busyRef.current = true;
    stoppedRef.current = false;
    pauseRequestedRef.current = false;
    return true;
  };

  const end = () => {
    busyRef.current = false;
    abortRef.current = null;
    setRun(null);
    setStreamText('');
    setPause(null);
    setSteer(null);
  };

  const waitPause = (info: WriterPause): Promise<PauseDecision> =>
    new Promise<PauseDecision>((resolve) => {
      pauseResolveRef.current = (d) => {
        pauseResolveRef.current = null;
        setPause(null);
        resolve(d);
      };
      setPause(info);
    });

  const waitSteer = (info: WriterSteer): Promise<SteerDecision> =>
    new Promise<SteerDecision>((resolve) => {
      if (stoppedRef.current) return resolve({ action: 'leave' });
      steerResolveRef.current = (d) => {
        steerResolveRef.current = null;
        setSteer(null);
        resolve(d);
      };
      setSteer(info);
    });

  /** Code-side check of the 出场角色 switch once a chapter is complete. */
  const reportMissingCast = (content: string, brief: ChapterBrief, characters: NovelBook['characters']) => {
    const missing = missingCast(content, brief.options, characters);
    if (missing.length) toast.info('有角色没出场', `选了要出场、但这一章里没写到：${missing.join('、')}。可以重写，或用「改写」补一段。`);
  };

  /**
   * Keep writing chapter `chapterId` from where it stands until it is
   * finished, the user stops, or the user pauses and leaves.
   *
   *   startPaused  the stream was just paused: ask for a steer before the first request;
   *   redo         从这里往后重写: the first request continues from `head`
   *                instead of the stored content, and the result replaces
   *                everything after `head` (only if the chapter still reads `original`).
   */
  const continueLoop = async (
    r: Ready,
    chapterId: string,
    o: {
      mode: WriterMode;
      wordCount: number;
      brief: ChapterBrief;
      reason: string;
      startPaused?: boolean;
      redo?: { head: string; original: string };
      done?: number;
      total?: number;
    },
  ): Promise<LoopResult> => {
    if (!bookId) return 'nothing';
    let steerText = '';
    let waitFirst = !!o.startPaused;
    let redo = o.redo;
    let wroteAny = !!o.startPaused;
    for (;;) {
      const book = liveBook(bookId);
      const at = book?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
      const chapter = at >= 0 ? book?.chapters[at] : undefined;
      if (!book || !chapter) return wroteAny ? 'partial' : 'nothing';

      if (waitFirst) {
        const kept = redo ? redo.head : chapter.content;
        const decision = await waitSteer({ chapterIndex: at, title: chapter.title, content: kept });
        if (decision.action === 'leave') return wroteAny ? 'partial' : 'nothing';
        steerText = decision.steer.trim();
        waitFirst = false;
        continue; // re-read the book: it may have changed while paused
      }

      const written = redo ? redo.head : chapter.content;
      setRun({ mode: o.mode, chapterIndex: at, done: o.done ?? 0, total: o.total ?? 1, base: { title: chapter.title, content: written } });
      const ctx = buildNovelContext(
        { ...book, chapters: book.chapters.slice(0, at) },
        {
          wordCount: o.wordCount,
          continuePartial: { title: chapter.title, content: written },
          ...(redo ? { redoTail: true } : {}),
          plan: o.brief.plan,
          direction: o.brief.direction,
          options: o.brief.options,
          instruction: o.brief.instruction,
          steer: steerText,
          ...laterOf(book, at),
        },
      );
      const out = await streamOnce(r, book.model, ctx, o.redo ? 'novel.passage' : o.mode === 'rewrite' ? 'novel.rewrite' : 'novel.resume');

      if (!out.text.trim()) {
        if (out.status === 'paused') {
          waitFirst = true;
          continue;
        }
        if (out.status === 'error') toast.error(`${o.reason.replace(/前$/, '')}失败`, `${out.error ?? ''}\n已写的内容没有动。`);
        else if (out.status === 'done') toast.error(`${o.reason.replace(/前$/, '')}失败`, '模型没有返回内容，已写的内容没有动。');
        return wroteAny ? 'partial' : 'nothing';
      }

      const more = parseContinuation(out.text);
      const finished = out.status === 'done' || more.complete;
      const now = liveBook(bookId);
      const at2 = now?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
      if (at2 < 0) return 'nothing';
      if (redo && now!.chapters[at2]!.content !== redo.original) {
        toast.error('没有改动', '这一章在重写期间被改过了。为了不盖掉你的修改，这次重写的结果没有写进去。');
        return 'nothing';
      }
      const firstRedo = redo;
      let finalContent = '';
      const ok = await guardedChapterChange(bookId, at2, o.reason, (b) => ({
        ...b,
        chapters: b.chapters.map((c, i) => {
          if (i !== at2) return c;
          const { partial: _p, ...rest } = c;
          void _p;
          const content = firstRedo ? joinRedo(firstRedo.head, more.content) : joinContinuation(c.content, more.content);
          finalContent = content;
          return {
            ...rest,
            content,
            summary: more.summary || (firstRedo ? '' : c.summary),
            wordCount: countWords(content),
            tempTitle: undefined,
            tempContent: undefined,
            ...(finished ? {} : { partial: true }),
          };
        }),
      }));
      if (!ok) return wroteAny ? 'partial' : 'nothing';
      redo = undefined;
      wroteAny = true;
      steerText = '';

      if (finished) {
        reportMissingCast(finalContent, o.brief, now!.characters);
        return 'finished';
      }
      if (out.status === 'paused') {
        waitFirst = true;
        continue;
      }
      if (out.status === 'error') toast.error('又中断了', `${out.error ?? ''}\n新写出来的部分已接在后面。`);
      else toast.info('已停止', '新写出来的部分已接在后面，还可以再接着写。');
      return 'partial';
    }
  };

  /** The plan / options the next new chapter takes, read from the latest book. */
  const takeBrief = (book: NovelBook, base: { instruction: string; direction?: string }, first: boolean) => {
    const plan = nextPlan(bookPlans(book), book.nextPlanId);
    const options = bookOptions(book);
    const brief: ChapterBrief = {
      ...(plan ? { plan: plan.text } : {}),
      ...(first && base.direction?.trim() ? { direction: base.direction.trim() } : {}),
      ...(base.instruction ? { instruction: base.instruction } : {}),
      ...(hasOptions(options) ? { options } : {}),
    };
    return { brief, planId: plan?.id };
  };

  /** A new chapter now exists: its plan is used up, the one-shot options are cleared. */
  const appendChapter = async (chapter: NovelChapter, planId: string | undefined) => {
    if (!bookId) return;
    await mutateBook(bookId, (b) => {
      const next: NovelBook = { ...b, chapters: [...b.chapters, chapter] };
      if (planId && chapter.id) {
        const used = consumePlan(bookPlans(b), planId, chapter.id);
        next.plans = used.plans;
        if (used.nextPlanId) next.nextPlanId = used.nextPlanId;
        else delete next.nextPlanId;
      }
      delete next.chapterOptions;
      return next;
    });
  };

  /**
   * 续写: write `count` new chapters. Returns how many complete chapters were written.
   * `direction` (picked in 先看走向) applies to the first chapter only.
   */
  const generate = async (opts: { count: number; wordCount: number; instruction: string; direction?: string }): Promise<number> => {
    const r = ready();
    if (!r || !bookId) return 0;
    // 续写分支: the next chapter would be written against "whichever candidate" — refuse until one is kept.
    if (undecidedCount(r.book) > 0) {
      toast.error('最后一章还有几条路没定', '先在目录里点「挑一条」留下一条，再往下续写。');
      return 0;
    }
    if (!begin()) return 0;
    let instruction = opts.instruction.trim();
    let written = 0;
    /** A pause that arrived before any text: the steer is used for the retry of the same chapter. */
    let pendingSteer = '';
    try {
      for (let n = 0; n < opts.count; n++) {
        const book = liveBook(bookId);
        if (!book) break;
        const index = book.chapters.length;
        setRun({ mode: 'new', chapterIndex: index, done: n, total: opts.count });
        const { brief, planId } = takeBrief(book, { instruction, direction: opts.direction }, n === 0);
        const ctx = buildNovelContext(book, { ...brief, steer: pendingSteer, wordCount: opts.wordCount });
        pendingSteer = '';
        const out = await streamOnce(r, book.model, ctx, 'novel.continue');

        let chapterDone = false;
        if (out.status !== 'done') {
          // Stopped, paused or failed: keep whatever arrived as an unfinished chapter.
          const kept = parseInterruptedChapter(out.text, index);
          const chapterId = newChapterId();
          if (kept) {
            const chapter: NovelChapter = {
              id: chapterId,
              title: kept.title,
              content: kept.content,
              summary: kept.summary,
              wordCount: countWords(kept.content),
              comments: [],
              isExpanded: true,
              ...(kept.partial ? { partial: true } : {}),
            };
            await appendChapter(chapter, planId);
          }
          if (out.status === 'paused') {
            if (!kept) {
              // Nothing arrived yet: ask where to go, then start this chapter again with that steer.
              const decision = await waitSteer({ chapterIndex: index, title: '', content: '' });
              if (decision.action === 'leave') return written;
              pendingSteer = decision.steer.trim();
              n--;
              continue;
            }
            if (kept.partial) {
              const res = await continueLoop(r, chapterId, {
                mode: 'new',
                wordCount: opts.wordCount,
                brief,
                reason: '接着写前',
                startPaused: true,
                done: n,
                total: opts.count,
              });
              if (res !== 'finished') {
                if (!stoppedRef.current) toast.info('先留着了', '这一章留成了未写完的一章，可以在目录里接着写。');
                return written;
              }
            }
            chapterDone = true;
          } else {
            if (out.status === 'error') {
              toast.error('生成失败', kept ? `${out.error ?? ''}\n已写出的部分保留为未写完的一章。` : out.error);
            } else if (kept) {
              toast.info('已停止', '写出来的部分留成了未写完的一章，可以接着写。');
            }
            return written;
          }
        }

        if (!chapterDone) {
          if (!out.text.trim()) {
            toast.error('生成失败', '模型没有返回内容');
            return written;
          }
          const parsed = parseGeneratedChapter(out.text, index);
          const chapter: NovelChapter = {
            id: newChapterId(),
            title: parsed.title,
            content: parsed.content,
            summary: parsed.summary,
            wordCount: countWords(parsed.content),
            comments: [],
            isExpanded: true,
          };
          await appendChapter(chapter, planId);
          reportMissingCast(parsed.content, brief, book.characters);
        }
        written++;
        setStreamText('');

        if (n < opts.count - 1) {
          const now = liveBook(bookId);
          if (now && pauseEachChapterOn(now)) {
            // The pause is a real await: the loop cannot go on until the user taps.
            const decision = await waitPause({ chapterIndex: index, done: n + 1, total: opts.count, instruction });
            if (decision.action === 'stop') {
              toast.success('到此为止', `写了 ${written} 章`);
              return written;
            }
            if (decision.instruction !== undefined) instruction = decision.instruction.trim();
          } else {
            await new Promise((res) => setTimeout(res, 1000));
          }
          if (stoppedRef.current) return written;
        }
      }
      toast.success('生成完成', `${written} 章已写入目录`);
      return written;
    } finally {
      end();
    }
  };

  /** 重写: the old text is snapshotted BEFORE the model is called. */
  const rewrite = async (index: number, opts: { wordCount: number; instruction: string }): Promise<void> => {
    const r = ready();
    if (!r || !bookId) return;
    const old = r.book.chapters[index];
    if (!old) return;
    if (!begin()) return;
    try {
      let chapterId = old.id ?? '';
      // Snapshot first (and pin the stable id). If it fails, no request is sent.
      const pinned = await guardedChapterChange(bookId, index, '重写前', (b, id) => {
        chapterId = id;
        return b;
      });
      if (!pinned) return;
      // Re-read after the snapshot: the request must carry the book as it is NOW (outline, rules, …).
      r.book = liveBook(bookId) ?? r.book;
      setRun({ mode: 'rewrite', chapterIndex: index, done: 0, total: 1 });
      const plan = planForChapter(bookPlans(r.book), chapterId);
      const brief: ChapterBrief = { ...(plan ? { plan: plan.text } : {}), ...(opts.instruction.trim() ? { instruction: opts.instruction.trim() } : {}) };
      const ctx = buildNovelContext(
        { ...r.book, chapters: r.book.chapters.slice(0, index) },
        {
          ...brief,
          wordCount: opts.wordCount,
          rewriteDraft: { title: old.title, content: old.content },
          ...laterOf(r.book, index),
        },
      );
      const out = await streamOnce(r, r.book.model, ctx, 'novel.rewrite');
      const complete = out.status === 'done';
      const kept = complete ? (out.text.trim() ? { ...parseGeneratedChapter(out.text, index), partial: false } : null) : parseInterruptedChapter(out.text, index);
      if (!kept) {
        if (out.status === 'error') toast.error('重写失败', `${out.error ?? ''}\n原来的内容没有动。`);
        else if (complete) toast.error('重写失败', '模型没有返回内容，原来的内容没有动。');
        else if (out.status === 'paused') toast.info('已停下', '还没写出字，原来的内容没有动。');
        return;
      }
      const at = liveBook(bookId)?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
      if (at < 0) return;
      const ok = await guardedChapterChange(bookId, at, '重写前', (b) => ({
        ...b,
        chapters: b.chapters.map((c, i) => {
          if (i !== at) return c;
          const { partial: _p, ...rest } = c;
          void _p;
          return {
            ...rest,
            title: kept.title,
            content: kept.content,
            summary: kept.summary,
            wordCount: countWords(kept.content),
            tempTitle: undefined,
            tempContent: undefined,
            ...(kept.partial ? { partial: true } : {}),
          };
        }),
      }));
      if (!ok) return;
      if (out.status === 'paused' && kept.partial) {
        const res = await continueLoop(r, chapterId, { mode: 'rewrite', wordCount: opts.wordCount, brief, reason: '接着写前', startPaused: true });
        if (res === 'finished') toast.success('已重写本章', '旧稿在「历史」里，可以对比或回退。');
        else if (!stoppedRef.current) toast.info('先留着了', '写出来的部分已保留，旧稿在「历史」里。');
        return;
      }
      if (complete || !kept.partial) toast.success('已重写本章', '旧稿在「历史」里，可以对比或回退。');
      else if (out.status === 'error') toast.error('重写中断', `${out.error ?? ''}\n写出来的部分已保留，旧稿在「历史」里。`);
      else toast.info('已停止', '写出来的部分已保留，旧稿在「历史」里。');
    } finally {
      end();
    }
  };

  /** Pin the chapter's stable id (and snapshot it) before a continue-style run. */
  const pinChapter = async (index: number, reason: string): Promise<string | null> => {
    if (!bookId) return null;
    let chapterId = '';
    const pinned = await guardedChapterChange(bookId, index, reason, (b, id) => {
      chapterId = id;
      return b;
    });
    return pinned && chapterId ? chapterId : null;
  };

  /** 接着写: continue a half-written chapter from where it stopped; the result is appended. */
  const continuePartial = async (index: number, opts: { wordCount: number; steer?: string }): Promise<void> => {
    const r = ready();
    if (!r || !bookId) return;
    if (!r.book.chapters[index]) return;
    if (!begin()) return;
    try {
      const chapterId = await pinChapter(index, '接着写前');
      if (!chapterId) return;
      setRun({ mode: 'continue', chapterIndex: index, done: 0, total: 1 });
      const plan = planForChapter(bookPlans(r.book), chapterId);
      const brief: ChapterBrief = { ...(plan ? { plan: plan.text } : {}), ...(opts.steer?.trim() ? { instruction: opts.steer.trim() } : {}) };
      const res = await continueLoop(r, chapterId, { mode: 'continue', wordCount: opts.wordCount, brief, reason: '接着写前' });
      if (res === 'finished') toast.success('这一章写完了');
    } finally {
      end();
    }
  };

  /**
   * 从这里往后重写: everything before `head.length` is kept byte-for-byte,
   * the rest is regenerated. The old chapter is snapshotted before the model
   * is called; nothing is written until new text has arrived.
   */
  const rewriteFrom = async (index: number, head: string, opts: { wordCount: number; instruction: string }): Promise<boolean> => {
    const r = ready();
    if (!r || !bookId) return false;
    const old = r.book.chapters[index];
    if (!old) return false;
    if (!old.content.startsWith(head)) {
      toast.error('没有执行', '这一章刚被改过，选的位置对不上了。请重新选一段。');
      return false;
    }
    if (!begin()) return false;
    try {
      const chapterId = await pinChapter(index, '从这里往后重写前');
      if (!chapterId) return false;
      setRun({ mode: 'rewrite', chapterIndex: index, done: 0, total: 1, base: { title: old.title, content: head } });
      const plan = planForChapter(bookPlans(r.book), chapterId);
      const brief: ChapterBrief = { ...(plan ? { plan: plan.text } : {}), ...(opts.instruction.trim() ? { instruction: opts.instruction.trim() } : {}) };
      const res = await continueLoop(r, chapterId, {
        mode: 'rewrite',
        wordCount: opts.wordCount,
        brief,
        reason: '从这里往后重写前',
        redo: { head, original: old.content },
      });
      if (res === 'finished') toast.success('后半章重写好了', '前面的内容一个字没动；改之前的整章在「历史版本」里。');
      else if (res === 'partial' && !stoppedRef.current) toast.info('先留着了', '新写出来的部分已接在保留的内容后面；改之前的整章在「历史版本」里。');
      return res !== 'nothing';
    } finally {
      end();
    }
  };

  /**
   * 再写一条路: ONE request that writes another version of the last chapter.
   * The chapter itself is not touched; the new version is stored next to it
   * as a candidate. Text that arrived before a stop / failure is kept as an
   * unfinished candidate. Returns true when a candidate was stored.
   */
  const writeAlternative = async (opts: { wordCount: number; instruction: string }): Promise<boolean> => {
    const r = ready();
    if (!r || !bookId) return false;
    const index = r.book.chapters.length - 1;
    if (index < 0 || !canAddAlt(r.book)) return false;
    if (!begin()) return false;
    try {
      // The candidate hangs on the chapter's stable id (old books have none yet). Nothing is overwritten.
      await mutateBook(bookId, (b) => ensureChapterIds(b));
      const book = liveBook(bookId);
      const chapter = book?.chapters[index];
      if (!book || !chapter?.id || index !== book.chapters.length - 1) return false;
      const chapterId = chapter.id;
      setRun({ mode: 'alt', chapterIndex: index, done: 0, total: 1 });
      const plan = planForChapter(bookPlans(book), chapterId);
      const ctx = buildNovelContext(
        { ...book, chapters: book.chapters.slice(0, index) },
        {
          ...(plan ? { plan: plan.text } : {}),
          ...(opts.instruction.trim() ? { instruction: opts.instruction.trim() } : {}),
          wordCount: opts.wordCount,
          avoidVersions: avoidVersions(chapter),
        },
      );
      const out = await streamOnce(r, book.model, ctx, 'novel.branch');
      const complete = out.status === 'done';
      const kept = complete ? (out.text.trim() ? { ...parseGeneratedChapter(out.text, index), partial: false } : null) : parseInterruptedChapter(out.text, index);
      if (!kept || !kept.content.trim()) {
        if (out.status === 'error') toast.error('这条路没写成', `${out.error ?? ''}\n原来的这一章没有动。`);
        else if (complete) toast.error('这条路没写成', '模型没有返回内容，原来的这一章没有动。');
        else toast.info('已停下', '还没写出字，原来的这一章没有动。');
        return false;
      }
      const altId = newAltId();
      await mutateBook(bookId, (b) =>
        addAlt(b, chapterId, {
          id: altId,
          title: kept.title,
          content: kept.content,
          summary: kept.summary,
          at: Date.now(),
          ...(kept.partial ? { partial: true } : {}),
        }),
      );
      const stored = liveBook(bookId)?.chapters.find((c) => c.id === chapterId)?.alts?.some((a) => a.id === altId) ?? false;
      if (!stored) {
        toast.error('这条路没留住', '这一章在写的时候变了位置或被删了，新写的这条没有存进去。');
        return false;
      }
      if (complete || !kept.partial) toast.success('另一条路写好了', '两条都留着，挑一条留下。');
      else if (out.status === 'error') toast.error('写到一半断了', `${out.error ?? ''}\n写出来的部分留成了一条没写完的路。`);
      else toast.info('已停下', '写出来的部分留成了一条没写完的路。');
      return true;
    } finally {
      end();
    }
  };

  const stop = () => {
    stoppedRef.current = true;
    abortRef.current?.abort();
    pauseResolveRef.current?.({ action: 'stop' });
    steerResolveRef.current?.({ action: 'leave' });
  };

  /** 暂停: stop the stream but stay in the run; the text so far is kept and the user is asked where to go. */
  const pauseWriting = () => {
    if (!abortRef.current || steerResolveRef.current || pauseResolveRef.current) return;
    pauseRequestedRef.current = true;
    abortRef.current.abort();
  };

  const resolvePause = (d: PauseDecision) => pauseResolveRef.current?.(d);
  const resolveSteer = (d: SteerDecision) => steerResolveRef.current?.(d);

  return {
    run,
    generating: run !== null,
    streamText,
    pause,
    steer,
    generate,
    rewrite,
    continuePartial,
    rewriteFrom,
    writeAlternative,
    stop,
    pauseWriting,
    resolvePause,
    resolveSteer,
  };
}
