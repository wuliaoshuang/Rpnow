/**
 * 局部改写 (batch 3, item 9): the sheet that opens from the reader for a
 * tapped paragraph or a text selection.
 *
 *   改写这一段        one request → the new passage is shown next to the old one
 *                     (same diff view as 历史版本) → 采用 / 再改一次 / 放弃.
 *                     Nothing is written before 采用.
 *   从这里往后重写     hands over to the chapter writer (live view), which keeps
 *                     everything before the paragraph byte-for-byte.
 *
 * Code-level guarantees for 采用: the passage is replaced by offsets, the
 * text before and after is taken from the stored chapter untouched, the
 * stored passage must still read exactly as it did when it was picked
 * (otherwise nothing is changed), and the old chapter is saved to 历史版本
 * first — if that fails, nothing is changed.
 *
 * One primary action per step.
 */

import * as React from 'react';
import { Loader2, PenLine, RotateCcw, Sparkles } from 'lucide-react';
import { diffLines } from '@/core/novel/diff.js';
import { countWords, type NovelBook } from '@/core/novel/types.js';
import { STEER_LIMITS } from '@/core/novel/steer.js';
import {
  applyPassageReplace,
  buildPassageRewriteContext,
  cleanPassageReply,
  headBefore,
  paragraphPassage,
  type PassageSpan,
} from '@/core/novel/rescue.js';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { toast } from '@/components/ui/toast.js';
import { guardedChapterChange, liveBook } from './history-actions.js';
import { DiffView, NovelSheet } from './NovelHistory.js';
import { useNovelAsk } from './steer-ui.js';

export type PassageTarget = { kind: 'para'; para: number } | { kind: 'selection'; span: PassageSpan };

type Step = 'menu' | 'ask' | 'working' | 'review' | 'error' | 'redo';

export function PassageSheet({
  book,
  index,
  target,
  busy,
  initialInstruction,
  onClose,
  onRewriteFrom,
}: {
  book: NovelBook;
  index: number;
  target: PassageTarget;
  /** The chapter writer is running: no new request may start. */
  busy: boolean;
  /** Prefilled 怎么改 (from 跑偏检查); the sheet then opens on that step. Still nothing is sent before the user taps. */
  initialInstruction?: string;
  onClose: () => void;
  /** 从这里往后重写: `head` is the part that is kept. */
  onRewriteFrom: (index: number, head: string, instruction: string) => void;
}) {
  const { canAsk, ask, cancel } = useNovelAsk();
  const chapter = book.chapters[index];
  // The passage is fixed when the sheet opens; later edits to the chapter are caught at apply time.
  const [span] = React.useState<PassageSpan | null>(() =>
    target.kind === 'selection' ? target.span : chapter ? paragraphPassage(chapter.content, target.para) : null,
  );
  const [chapterId] = React.useState(chapter?.id);
  const [step, setStep] = React.useState<Step>(target.kind === 'para' && !initialInstruction ? 'menu' : 'ask');
  const [instruction, setInstruction] = React.useState(initialInstruction ?? '');
  const [replacement, setReplacement] = React.useState('');
  const [error, setError] = React.useState('');
  const [applying, setApplying] = React.useState(false);
  const rows = React.useMemo(() => (step === 'review' && span ? diffLines(span.original, replacement).rows : []), [step, span, replacement]);

  if (!chapter || !span) return null;
  const head = target.kind === 'para' ? headBefore(chapter.content, target.para) : null;
  const close = () => {
    cancel();
    onClose();
  };
  const blocked = busy ? '正在写别的内容，等它写完或先点停止。' : !canAsk ? '还没有配置模型连接，先去「设置 → 在线」选一个。' : '';

  const run = async () => {
    setStep('working');
    setError('');
    const now = liveBook(book.id);
    const res = await ask(buildPassageRewriteContext(now ?? book, index, span, instruction), book.model);
    if (!res.ok) {
      if (res.aborted) return;
      setError(res.error);
      setStep('error');
      return;
    }
    const clean = cleanPassageReply(res.text);
    if (!clean) {
      setError('模型没有给出可用的改写。');
      setStep('error');
      return;
    }
    setReplacement(clean);
    setStep('review');
  };

  const accept = async () => {
    if (applying) return;
    setApplying(true);
    try {
      const now = liveBook(book.id);
      const at = now ? (chapterId ? now.chapters.findIndex((c) => c.id === chapterId) : index) : -1;
      const stored = at >= 0 ? now?.chapters[at] : undefined;
      if (!now || !stored || !applyPassageReplace(stored.content, span, replacement).ok) {
        toast.error('没有改动', '这一章刚才被改过，选的那一段对不上了。为了不改错地方，这次没有写进去；请重新选一段。');
        onClose();
        return;
      }
      let applied = false;
      const ok = await guardedChapterChange(book.id, at, '局部改写前', (b) => ({
        ...b,
        chapters: b.chapters.map((c, i) => {
          if (i !== at) return c;
          // Checked again against exactly what is being replaced.
          const res = applyPassageReplace(c.content, span, replacement);
          if (!res.ok) return c;
          applied = true;
          return { ...c, content: res.content, wordCount: countWords(res.content), tempTitle: undefined, tempContent: undefined };
        }),
      }));
      if (ok && applied) {
        toast.success('这一段改好了', '别的地方一个字没动；改之前的整章在「历史版本」里。');
        onClose();
      } else if (ok) {
        toast.error('没有改动', '这一章刚才被改过，选的那一段对不上了。');
        onClose();
      }
    } finally {
      setApplying(false);
    }
  };

  const quote = (
    <blockquote
      className="nv-serif max-h-[22dvh] overflow-y-auto border-l-2 border-[var(--nv-rule-strong)] pl-3 text-[14px] leading-relaxed text-[var(--nv-ink-muted)] [overflow-wrap:anywhere]"
      data-passage-quote
    >
      {span.original}
    </blockquote>
  );
  const title =
    step === 'review' ? '改写前后对比' : step === 'redo' ? '从这里往后重写' : target.kind === 'para' ? `第 ${target.para + 1} 段` : `选中的 ${countWords(span.original)} 字`;

  return (
    <NovelSheet label="局部改写" title={title} onClose={close} dismissable={step !== 'working' && step !== 'review'}>
      <div className="space-y-3 pb-1" data-passage-sheet data-passage-step={step}>
        {step === 'menu' && (
          <>
            {quote}
            {blocked && <p className="nv-meta">{blocked}</p>}
            <ul className="border-y border-[var(--nv-rule)]">
              <li className="nv-row">
                <button type="button" disabled={!!blocked} data-passage-choose="rewrite" onClick={() => setStep('ask')} className="nv-tap flex w-full cursor-pointer items-center gap-3 py-3 text-left disabled:opacity-40">
                  <PenLine className="size-5 shrink-0 text-[var(--nv-ink-muted)]" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-medium">改写这一段</span>
                    <span className="nv-meta block">只动这一段，先给你看前后对比</span>
                  </span>
                </button>
              </li>
              <li className="nv-row">
                <button type="button" disabled={!!blocked} data-passage-choose="redo" onClick={() => setStep('redo')} className="nv-tap flex w-full cursor-pointer items-center gap-3 py-3 text-left disabled:opacity-40">
                  <RotateCcw className="size-5 shrink-0 text-[var(--nv-ink-muted)]" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-medium">从这里往后重写</span>
                    <span className="nv-meta block">这一段之前的原样保留，后面重新写</span>
                  </span>
                </button>
              </li>
            </ul>
            <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={close}>
              取消
            </Button>
          </>
        )}

        {step === 'ask' && (
          <>
            {quote}
            <div className="space-y-1.5">
              <Label htmlFor="nv-passage-instruction">想怎么改（可不填）</Label>
              <Input
                id="nv-passage-instruction"
                value={instruction}
                maxLength={STEER_LIMITS.steerChars}
                placeholder="比如：写得更克制一点，不要直接说她哭了"
                className="h-11"
                onChange={(e) => setInstruction(e.target.value)}
              />
              <p className="nv-meta">会调用一次模型。改出来先给你看对比，点「采用」才会写进这一章。</p>
            </div>
            {blocked && <p className="nv-meta">{blocked}</p>}
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={!!blocked} data-passage-run onClick={() => void run()}>
              <Sparkles className="size-4" aria-hidden="true" /> 改写这一段
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={target.kind === 'para' ? () => setStep('menu') : close}>
              {target.kind === 'para' ? '返回' : '取消'}
            </Button>
          </>
        )}

        {step === 'working' && (
          <>
            <div className="flex min-h-24 items-center justify-center gap-2 text-[14px] text-[var(--nv-ink-muted)]">
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> 正在改写这一段……
            </div>
            <Button
              size="touch"
              variant="ghost"
              className="w-full rounded-full"
              onClick={() => {
                cancel();
                setStep('ask');
              }}
            >
              取消
            </Button>
          </>
        )}

        {step === 'error' && (
          <>
            <div className="border-l-2 border-[var(--nv-warn)] pl-3">
              <p className="text-[14px] font-medium">这次没改成</p>
              <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">{error} 这一章没有任何变化。</p>
            </div>
            <Button size="touch" variant="outline" className="w-full rounded-full" disabled={!!blocked} onClick={() => void run()}>
              <RotateCcw className="size-4" aria-hidden="true" /> 再试一次（再调用一次模型）
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={close}>
              关闭
            </Button>
          </>
        )}

        {step === 'review' && (
          <>
            <p className="nv-meta">红色是原来的，绿色是改写后的。现在还没有写进去。</p>
            <div className="max-h-[38dvh] overflow-y-auto border-y border-[var(--nv-rule)]" data-passage-diff>
              <DiffView rows={rows} />
            </div>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={applying} data-passage-accept onClick={() => void accept()}>
              采用
            </Button>
            <Button size="touch" variant="outline" className="w-full rounded-full" disabled={applying || !!blocked} data-passage-again onClick={() => void run()}>
              <RotateCcw className="size-4" aria-hidden="true" /> 再改一次（再调用一次模型）
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" disabled={applying} data-passage-discard onClick={close}>
              放弃
            </Button>
          </>
        )}

        {step === 'redo' && head !== null && (
          <>
            <p className="text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
              {head.trim()
                ? `这一段之前的 ${countWords(head.trim()).toLocaleString()} 字原样保留，从这一段开始往后全部重新写。`
                : '这是第一段，等于把整章正文重新写一遍（标题不变）。'}
              现在的整章会先存进「历史版本」，可以对比，也可以一键回退。
            </p>
            {quote}
            <div className="space-y-1.5">
              <Label htmlFor="nv-redo-instruction">后面想怎么写（可不填）</Label>
              <Input
                id="nv-redo-instruction"
                value={instruction}
                maxLength={STEER_LIMITS.steerChars}
                placeholder="比如：别让他追上去，让她一个人走到天亮"
                className="h-11"
                onChange={(e) => setInstruction(e.target.value)}
              />
            </div>
            {blocked && <p className="nv-meta">{blocked}</p>}
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={!!blocked} data-passage-redo onClick={() => onRewriteFrom(index, head, instruction)}>
              <Sparkles className="size-4" aria-hidden="true" /> 从这里往后重写
            </Button>
            <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={() => setStep('menu')}>
              返回
            </Button>
          </>
        )}
      </div>
    </NovelSheet>
  );
}
