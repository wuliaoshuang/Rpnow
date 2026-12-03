/**
 * Batch 4 UI, part 2: 跑偏检查 (item 13), 伏笔本 (item 14) and 评论区「采纳这条」 (item 16).
 *
 * Constraint brief (refactoring-ui, decided before markup):
 *   - ONE primary action per surface (检查 / 添加 / 放进本章指示); row actions
 *     live in the row's ··· menu or are outline / ghost.
 *   - One job per row: label above, control below.
 *   - Paper tokens only, 44px targets, plain Chinese.
 *   - A control that calls the model says so; nothing here calls it without
 *     that tap. A drift quote that is not in the chapter is shown as the
 *     model's claim, never as the chapter's text.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, Loader2, MoreHorizontal, Pencil, RotateCcw, Search, Sparkles, Trash2, Undo2 } from 'lucide-react';
import { useApp } from '@/state/store.js';
import { formatSnapshotTime } from '@/core/novel/reader.js';
import { activeRules, bookRules, cleanLine, STEER_LIMITS } from '@/core/novel/steer.js';
import type { NovelBook, NovelComment } from '@/core/novel/types.js';
import {
  DRIFT_KIND_LABEL,
  buildDriftContext,
  chapterDrift,
  contentHash,
  driftResult,
  findingInstruction,
  locateQuote,
  type DriftFinding,
} from '@/core/novel/drift.js';
import {
  FORESHADOW_LIMITS,
  addForeshadows,
  bookForeshadows,
  buildForeshadowFindContext,
  editForeshadow,
  foreshadowStats,
  parseForeshadowProposals,
  plantForeshadow,
  removeForeshadow,
  reopenForeshadow,
  resolveForeshadow,
  type Foreshadow,
} from '@/core/novel/foreshadow.js';
import { INSTRUCTION_MAX, commentAsInstruction, mergeInstruction } from '@/core/novel/adopt.js';
import { ensureChapterIds } from '@/core/novel/mismatch.js';
import { Button } from '@/components/ui/button';
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/misc.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { cn } from '@/lib/utils.js';
import { liveBook, mutateBook } from './history-actions.js';
import { NovelSheet } from './NovelHistory.js';
import { AutoTextarea, paperProps, useNovelPaper } from './paper.js';
import { AddLine, LineEditor, useNovelAsk } from './steer-ui.js';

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

/* ------------------------------------------------------------------ 跑偏检查 */

export interface PassageJump {
  /** Displayed paragraph index. */
  para: number;
  /** Text to highlight inside that paragraph. */
  quote: string;
  /** When set, 局部改写 opens on that paragraph with this instruction prefilled. */
  rewrite?: string;
}

/**
 * Fullscreen results of the drift check for one chapter. The model is called
 * by the footer button only — or once on open when `autoRun` is set, which is
 * the case exactly when the user tapped a control labelled as a model call.
 */
export function DriftOverlay({
  bookId,
  chapterId,
  autoRun,
  busy,
  onJump,
  onClose,
}: {
  bookId: string;
  chapterId: string;
  autoRun: boolean;
  /** The chapter writer is running. */
  busy: boolean;
  onJump: (chapterIndex: number, jump: PassageJump) => void;
  onClose: () => void;
}) {
  const paper = useNovelPaper();
  const book = useApp((s) => s.novel.books.find((b) => b.id === bookId));
  const connections = useApp((s) => s.llmConnections);
  const settings = useApp((s) => s.settings);
  const { canAsk, ask, cancel } = useNovelAsk();
  const [state, setState] = React.useState<'idle' | 'working' | 'error'>('idle');
  const [error, setError] = React.useState('');
  const started = React.useRef(false);

  const index = book?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
  const chapter = index >= 0 ? book?.chapters[index] : undefined;

  const run = React.useCallback(async () => {
    const now = liveBook(bookId);
    const at = now?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
    const target = at >= 0 ? now?.chapters[at] : undefined;
    if (!now || !target) return;
    setState('working');
    setError('');
    const sent = target.content;
    const res = await ask(buildDriftContext(now, at), now.reviewModel);
    if (!res.ok) {
      if (res.aborted) return;
      setError(res.error);
      setState('error');
      return;
    }
    // Checked against the text that was SENT; if the chapter changed meanwhile the stored hash makes the result read as stale.
    const result = driftResult(res.text, sent, Date.now());
    if (!result) {
      setError('模型回的内容看不懂（不是约定的格式），所以不能当成「没发现冲突」。');
      setState('error');
      return;
    }
    await mutateBook(bookId, (b) => ({ ...b, chapters: b.chapters.map((c) => (c.id === chapterId ? { ...c, drift: result } : c)) }));
    setState('idle');
  }, [ask, bookId, chapterId]);

  // The tap that opened this overlay was the labelled model call. Guarded by a ref: StrictMode runs effects twice in dev.
  React.useEffect(() => {
    if (!autoRun || started.current) return;
    started.current = true;
    void run();
  }, [autoRun, run]);

  if (!book || !chapter) return null;
  const result = chapterDrift(chapter);
  const stale = !!result && result.hash !== contentHash(chapter.content);
  const verified = result?.findings.filter((f) => f.verified) ?? [];
  const unverified = result?.findings.filter((f) => !f.verified) ?? [];
  const rulesOn = activeRules(bookRules(book)).length;
  const connection = connections.find((c) => c.id === settings.defaultConnectionId) ?? connections[0];
  const modelName = (book.reviewModel ?? '').trim() || connection?.defaultModel || '默认模型';
  const blocked = busy ? '正在写别的内容，等它写完或先点停止。' : !canAsk ? '还没有配置模型连接，先去「设置 → 在线」选一个。' : '';
  const close = () => {
    cancel();
    onClose();
  };

  const jump = (f: DriftFinding, rewrite: boolean) => {
    const hit = locateQuote(chapter.content, f.quote);
    if (!hit || hit.para < 0) return;
    onJump(index, { para: hit.para, quote: hit.text, ...(rewrite ? { rewrite: findingInstruction(f, STEER_LIMITS.steerChars) } : {}) });
  };

  return createPortal(
    <div role="dialog" aria-label="跑偏检查" data-novel-drift data-drift-state={state} data-drift-stale={stale ? 'true' : 'false'} {...paperProps(paper, OVERLAY)}>
      <div className={TOP_BAR}>
        <div className="flex items-center gap-1 px-1.5 py-1">
          <BackButton label="返回目录" onClick={close} />
          <p className="nv-serif min-w-0 flex-1 truncate text-[16px] font-semibold">
            跑偏检查 · 第 {index + 1} 章
          </p>
        </div>
      </div>

      <div className={BODY}>
        <div className="mx-auto max-w-2xl">
          <p className="nv-serif truncate text-[17px] font-semibold">{chapter.title || '未命名章节'}</p>
          <p className="nv-meta mt-1 tabular-nums" data-drift-about>
            对照故事大纲、打开的 {rulesOn} 条设定铁律、章节细纲和角色设定，找这一章里和它们冲突的地方。用「书评模型」：{modelName}。
          </p>

          {state === 'working' && (
            <div className="flex min-h-32 flex-col items-center justify-center gap-2 text-[14px] text-[var(--nv-ink-muted)]" data-drift-working>
              <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              正在对照检查……
            </div>
          )}

          {state === 'error' && (
            <div className="mt-4 border-l-2 border-[var(--nv-warn)] pl-3" data-drift-error>
              <p className="text-[14px] font-medium">这次没查成</p>
              <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">
                {error}
                {result ? ' 下面是上一次的结果。' : ''}
              </p>
            </div>
          )}

          {state !== 'working' && !result && state !== 'error' && (
            <p className="mt-4 border-t border-[var(--nv-rule)] py-8 text-center text-[14px] leading-relaxed text-[var(--nv-ink-muted)]" data-drift-never>
              这一章还没检查过。
              <br />
              点下面的按钮才会调用模型。
            </p>
          )}

          {state !== 'working' && result && (
            <section className="mt-4" aria-label="检查结果" data-drift-result>
              <p className="nv-label tabular-nums" data-drift-time>
                上次检查 · {formatSnapshotTime(result.at)}
              </p>
              {stale && (
                <p className="mt-2 border-l-2 border-[var(--nv-warn)] pl-3 text-[13px] leading-relaxed text-[var(--nv-warn)]" data-drift-stale-note>
                  这一章在检查之后改过，下面的结果可能已经过时。想要新的结果请重新检查。
                </p>
              )}
              {result.findings.length === 0 ? (
                <p className="mt-2 border-y border-[var(--nv-rule)] py-8 text-center" data-drift-clean>
                  <span className="nv-serif block text-[17px] font-semibold">没发现冲突</span>
                  <span className="nv-meta mt-1 block">模型没有找到和大纲、铁律、细纲、角色设定对不上的地方。它也可能看漏，重要的地方自己再看一眼。</span>
                </p>
              ) : (
                <>
                  {verified.length > 0 && (
                    <ul className="mt-1 border-t border-[var(--nv-rule)]" aria-label="冲突列表" data-drift-findings>
                      {verified.map((f, i) => {
                        const hit = locateQuote(chapter.content, f.quote);
                        const canJump = !!hit && hit.para >= 0;
                        return (
                          <li key={i} className="nv-row py-3" data-drift-finding={i} data-drift-kind={f.kind}>
                            <p className="text-[13px] font-semibold text-[var(--nv-warn)]">{DRIFT_KIND_LABEL[f.kind]}</p>
                            {f.ref && <p className="mt-0.5 text-[14px] leading-relaxed [overflow-wrap:anywhere]">{f.ref}</p>}
                            <blockquote
                              className="nv-serif mt-2 border-l-2 border-[var(--nv-rule-strong)] pl-3 text-[15px] leading-relaxed [overflow-wrap:anywhere]"
                              data-drift-quote
                            >
                              <mark data-drift-mark className="rounded-[3px]">
                                {f.quote}
                              </mark>
                            </blockquote>
                            {f.why && <p className="mt-2 text-[14px] leading-relaxed text-[var(--nv-ink-muted)] [overflow-wrap:anywhere]">{f.why}</p>}
                            {canJump ? (
                              <div className="mt-2 flex gap-2">
                                <Button size="touch" variant="outline" className="rounded-full" data-drift-jump onClick={() => jump(f, false)}>
                                  去看这一段
                                </Button>
                                <Button size="touch" variant="ghost" className="rounded-full" disabled={!!blocked} data-drift-fix onClick={() => jump(f, true)}>
                                  <Pencil className="size-4" aria-hidden="true" /> 改写这一段
                                </Button>
                              </div>
                            ) : (
                              <p className="nv-meta mt-2">这句话现在已经不在这一章里了（检查之后改过）。</p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {unverified.length > 0 && (
                    <div className="mt-5" data-drift-unverified>
                      <p className="nv-label tabular-nums">没对上原文的 {unverified.length} 条</p>
                      <p className="nv-meta mt-1">模型给的「原话」在这一章里找不到，可能是它记错了或者编的。只当参考，不要当成这一章真的写了这句。</p>
                      <ul className="mt-1 border-t border-[var(--nv-rule)]">
                        {unverified.map((f, i) => (
                          <li key={i} className="nv-row py-3" data-drift-unverified-item={i}>
                            <p className="text-[13px] font-semibold text-[var(--nv-ink-muted)]">{DRIFT_KIND_LABEL[f.kind]}</p>
                            {f.ref && <p className="mt-0.5 text-[14px] leading-relaxed [overflow-wrap:anywhere]">{f.ref}</p>}
                            {f.why && <p className="mt-1 text-[14px] leading-relaxed text-[var(--nv-ink-muted)] [overflow-wrap:anywhere]">{f.why}</p>}
                            {f.quote && (
                              <p className="nv-meta mt-1 [overflow-wrap:anywhere]">
                                模型声称的原话（这一章里没有这句）：{f.quote}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </div>
      </div>

      <div className={cn(FOOT_BAR, 'space-y-2')}>
        {state === 'working' ? (
          <Button
            size="touch"
            variant="outline"
            className="w-full rounded-full"
            data-drift-cancel
            onClick={() => {
              cancel();
              setState('idle');
            }}
          >
            取消
          </Button>
        ) : (
          <>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={!!blocked || !chapter.content.trim()} data-drift-run onClick={() => void run()}>
              {result || state === 'error' ? <RotateCcw className="size-4" aria-hidden="true" /> : <Search className="size-4" aria-hidden="true" />}
              {result ? '重新检查（会多调用一次模型）' : state === 'error' ? '再试一次（会多调用一次模型）' : '检查有没有跑偏（会多调用一次模型）'}
            </Button>
            {blocked && <p className="nv-meta text-center">{blocked}</p>}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------------ 伏笔本 */

const NO_CHAPTER = '__none__';

function ChapterSelect({
  id,
  label,
  book,
  value,
  noneLabel,
  onChange,
}: {
  id: string;
  label: string;
  book: NovelBook;
  value: string;
  noneLabel: string;
  onChange: (chapterId: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value || NO_CHAPTER} onValueChange={(v) => onChange(v === NO_CHAPTER ? '' : v)}>
        <SelectTrigger id={id} aria-label={label} className="h-11">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_CHAPTER}>{noneLabel}</SelectItem>
          {book.chapters.map((c, i) =>
            c.id ? (
              <SelectItem key={c.id} value={c.id}>
                第 {i + 1} 章 {c.title || '未命名章节'}
              </SelectItem>
            ) : null,
          )}
        </SelectContent>
      </Select>
    </div>
  );
}

type FindState = { state: 'loading' | 'ready' | 'error' | 'none'; chapterId: string; items: Array<{ text: string; on: boolean }>; error: string };

/**
 * Fullscreen 伏笔本. `findChapterId` + `autoFind`: opened from a chapter's
 * 「从这一章找伏笔（会多调用一次模型）」 — that tap is the one model call.
 */
export function ForeshadowOverlay({
  bookId,
  findChapterId,
  autoFind,
  busy,
  onClose,
}: {
  bookId: string;
  findChapterId?: string;
  autoFind?: boolean;
  busy: boolean;
  onClose: () => void;
}) {
  const paper = useNovelPaper();
  const book = useApp((s) => s.novel.books.find((b) => b.id === bookId));
  const { canAsk, ask, cancel } = useNovelAsk();
  const [editing, setEditing] = React.useState<string | null>(null);
  /** Which item's chapter is being picked, and for what. */
  const [picking, setPicking] = React.useState<{ id: string; what: 'planted' | 'resolved' } | null>(null);
  const [find, setFind] = React.useState<FindState | null>(null);
  const lastId = book?.chapters[book.chapters.length - 1]?.id ?? '';
  const [plantIn, setPlantIn] = React.useState<string>(lastId);
  const [findIn, setFindIn] = React.useState<string>(findChapterId ?? lastId);
  const started = React.useRef(false);

  // Links are by stable chapter id; give old chapters one (changes nothing else).
  React.useEffect(() => {
    void mutateBook(bookId, (b) => ensureChapterIds(b));
  }, [bookId]);
  React.useEffect(() => {
    if (!plantIn && lastId) setPlantIn(lastId);
    if (!findIn && lastId) setFindIn(lastId);
  }, [lastId, plantIn, findIn]);

  const runFind = React.useCallback(
    async (chapterId: string) => {
      await mutateBook(bookId, (b) => ensureChapterIds(b));
      const now = liveBook(bookId);
      const at = now?.chapters.findIndex((c) => c.id === chapterId) ?? -1;
      if (!now || at < 0) return;
      setFind({ state: 'loading', chapterId, items: [], error: '' });
      const res = await ask(buildForeshadowFindContext(now, at), now.model);
      if (!res.ok) {
        if (res.aborted) return;
        setFind({ state: 'error', chapterId, items: [], error: res.error });
        return;
      }
      const list = parseForeshadowProposals(res.text, bookForeshadows(liveBook(bookId) ?? now));
      setFind(list.length ? { state: 'ready', chapterId, items: list.map((text) => ({ text, on: false })), error: '' } : { state: 'none', chapterId, items: [], error: '' });
    },
    [ask, bookId],
  );

  React.useEffect(() => {
    if (!autoFind || !findChapterId || started.current) return;
    started.current = true;
    void runFind(findChapterId);
  }, [autoFind, findChapterId, runFind]);

  if (!book) return null;
  const list = bookForeshadows(book);
  const open = list.filter((f) => !f.resolved);
  const done = list.filter((f) => f.resolved);
  const stats = foreshadowStats(list);
  const full = list.length >= FORESHADOW_LIMITS.max;
  const setList = (fn: (l: Foreshadow[]) => Foreshadow[]) => void mutateBook(bookId, (b) => ({ ...b, foreshadows: fn(bookForeshadows(b)) }));
  const chapterNo = (id: string | undefined) => (id ? book.chapters.findIndex((c) => c.id === id) + 1 : 0);
  const where = (f: Foreshadow) => {
    const p = chapterNo(f.plantedIn);
    const r = f.resolved ? chapterNo(f.resolvedIn) : 0;
    return [p > 0 ? `第 ${p} 章埋下` : '没标是哪一章埋的', f.resolved ? (r > 0 ? `第 ${r} 章收了` : '已收') : ''].filter(Boolean).join(' · ');
  };
  const close = () => {
    cancel();
    onClose();
  };
  const remove = async (f: Foreshadow) => {
    if (await confirmAction({ title: '删掉这条伏笔？', description: `「${f.text}」会从伏笔本里拿掉，正文不受影响。`, confirmText: '删除', destructive: true })) {
      setList((l) => removeForeshadow(l, f.id));
    }
  };
  const chosen = find?.items.filter((d) => d.on && cleanLine(d.text, FORESHADOW_LIMITS.chars)) ?? [];
  const findNo = chapterNo(find?.chapterId ?? findIn);
  const blocked = busy ? '正在写别的内容，等它写完再找。' : !canAsk ? '还没有配置模型连接。' : book.chapters.length === 0 ? '还没有章节。' : '';
  const pickTarget = picking ? list.find((f) => f.id === picking.id) : undefined;

  const row = (f: Foreshadow, i: number, group: 'open' | 'done') => (
    <li key={f.id} className="nv-row" data-foreshadow-row={f.id} data-foreshadow-state={group}>
      {editing === f.id ? (
        <LineEditor
          value={f.text}
          label="伏笔内容"
          maxLength={FORESHADOW_LIMITS.chars}
          onCancel={() => setEditing(null)}
          onSave={(t) => {
            setList((l) => editForeshadow(l, f.id, t));
            setEditing(null);
          }}
        />
      ) : (
        <div className="flex items-start gap-1">
          <button type="button" className="nv-tap min-w-0 flex-1 cursor-pointer py-3 text-left" onClick={() => setEditing(f.id)} aria-label={`修改伏笔：${f.text}`}>
            <span className={cn('nv-serif block text-[15px] leading-relaxed [overflow-wrap:anywhere]', group === 'done' && 'text-[var(--nv-ink-muted)]')}>{f.text}</span>
            <span className="nv-meta mt-0.5 block tabular-nums" data-foreshadow-where>
              {where(f)}
            </span>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-touch" variant="ghost" className="mt-1 shrink-0 rounded-full" aria-label={`${group === 'open' ? '未收' : '已收'}的第 ${i + 1} 条伏笔的更多操作`}>
                <MoreHorizontal className="size-5" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {group === 'open' ? (
                <DropdownMenuItem onClick={() => setPicking({ id: f.id, what: 'resolved' })}>
                  <Check className="size-4" aria-hidden="true" /> 标为已收
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onClick={() => setList((l) => reopenForeshadow(l, f.id))}>
                  <Undo2 className="size-4" aria-hidden="true" /> 放回未收
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setEditing(f.id)}>
                <Pencil className="size-4" aria-hidden="true" /> 修改文字
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setPicking({ id: f.id, what: 'planted' })}>改埋下的章节</DropdownMenuItem>
              {group === 'done' && <DropdownMenuItem onClick={() => setPicking({ id: f.id, what: 'resolved' })}>改收的章节</DropdownMenuItem>}
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive onClick={() => void remove(f)}>
                <Trash2 className="size-4" aria-hidden="true" /> 删除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </li>
  );

  return createPortal(
    <div role="dialog" aria-label="伏笔本" data-novel-foreshadow {...paperProps(paper, OVERLAY)}>
      <div className={TOP_BAR}>
        <div className="flex items-center gap-1 px-1.5 py-1">
          <BackButton label="返回目录" onClick={close} />
          <p className="nv-serif min-w-0 flex-1 truncate text-[16px] font-semibold">伏笔本</p>
          <p className="nv-meta shrink-0 pr-3 tabular-nums" data-foreshadow-count>
            未收 {stats.open} 条 · 已收 {stats.resolved} 条
          </p>
        </div>
      </div>

      <div className={BODY}>
        <div className="mx-auto max-w-2xl">
          <p className="nv-meta tabular-nums" data-foreshadow-about>
            记下埋了什么、收没收。每次让 AI 写章节（续写、重写、接着写、再写一条路），会把还没收的带上，提醒它别忘、别写矛盾：现在会带 {stats.sent} 条（最多 {FORESHADOW_LIMITS.sendMax} 条，按列表顺序）。
          </p>

          <section className="mt-4" aria-label="埋下未收的伏笔">
            <p className="nv-label">埋下未收</p>
            {open.length === 0 ? (
              <p className="border-t border-[var(--nv-rule)] py-8 text-center text-[14px] leading-relaxed text-[var(--nv-ink-muted)]" data-foreshadow-empty>
                {done.length ? '埋下的都收了。' : '还没有记伏笔。'}
                <br />
                在下面加一条，或者让 AI 从某一章里找。
              </p>
            ) : (
              <ul className="mt-1 border-t border-[var(--nv-rule)]" data-foreshadow-open>
                {open.map((f, i) => row(f, i, 'open'))}
              </ul>
            )}
          </section>

          <section className="mt-5 space-y-3 border-t border-[var(--nv-rule)] pt-4" aria-label="添加伏笔">
            <AddLine
              id="nv-foreshadow-add"
              label="加一条伏笔"
              placeholder="比如：林晚口袋里那封没拆的信"
              maxLength={FORESHADOW_LIMITS.chars}
              disabled={full}
              onAdd={(t) => setList((l) => addForeshadows(l, [t], plantIn || undefined))}
            />
            <ChapterSelect id="nv-foreshadow-plant" label="埋在哪一章" book={book} value={plantIn} noneLabel="不标章节" onChange={setPlantIn} />
            {full && <p className="nv-meta">伏笔本最多 {FORESHADOW_LIMITS.max} 条，先删掉用不上的。</p>}
          </section>

          <section className="mt-5 space-y-3 border-t border-[var(--nv-rule)] pt-4" aria-label="让 AI 找伏笔">
            {!find && (
              <>
                <ChapterSelect id="nv-foreshadow-find-in" label="让 AI 从哪一章找" book={book} value={findIn} noneLabel="选一章" onChange={setFindIn} />
                <Button
                  size="touch"
                  variant="outline"
                  className="w-full rounded-full"
                  disabled={!!blocked || !findIn || full}
                  data-foreshadow-find
                  onClick={() => void runFind(findIn)}
                >
                  <Sparkles className="size-4" aria-hidden="true" /> 从这一章找伏笔（会多调用一次模型）
                </Button>
                <p className="nv-meta">{blocked || '找出来的先给你看，勾选了才会加进伏笔本，不会自动加。'}</p>
              </>
            )}
            {find && (
              <div className="border-l-2 border-[var(--nv-rule-strong)] pl-3" data-foreshadow-find-panel data-foreshadow-find-state={find.state}>
                {find.state === 'loading' && (
                  <div className="flex min-h-16 items-center gap-2 text-[14px] tabular-nums text-[var(--nv-ink-muted)]">
                    <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> 正在从第 {findNo} 章找伏笔……
                  </div>
                )}
                {find.state === 'error' && (
                  <>
                    <p className="text-[14px] font-medium">这次没找成</p>
                    <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">{find.error} 伏笔本没有变。</p>
                  </>
                )}
                {find.state === 'none' && (
                  <>
                    <p className="text-[14px] font-medium tabular-nums">第 {findNo} 章没找到新的伏笔</p>
                    <p className="nv-meta mt-0.5">模型没有给出伏笔本里还没有的内容。伏笔本没有变。</p>
                  </>
                )}
                {find.state === 'ready' && (
                  <>
                    <p className="text-[14px] font-medium tabular-nums">AI 从第 {findNo} 章找到的（还没加进来）</p>
                    <p className="nv-meta mt-0.5">要的打勾，文字可以直接改。</p>
                    <ul className="mt-1">
                      {find.items.map((d, i) => (
                        <li key={i} className="nv-row flex items-start gap-2 py-2" data-foreshadow-proposal={i}>
                          <label className="nv-tap flex shrink-0 cursor-pointer items-center justify-center">
                            <input
                              type="checkbox"
                              checked={d.on}
                              aria-label={`要第 ${i + 1} 条`}
                              onChange={(e) => setFind({ ...find, items: find.items.map((x, xi) => (xi === i ? { ...x, on: e.target.checked } : x)) })}
                              className="size-5 accent-[var(--nv-accent)]"
                            />
                          </label>
                          <AutoTextarea
                            aria-label={`找到的第 ${i + 1} 条伏笔`}
                            minRows={1}
                            value={d.text}
                            maxLength={FORESHADOW_LIMITS.chars}
                            className="nv-sheet-field min-w-0 flex-1"
                            onChange={(e) => setFind({ ...find, items: find.items.map((x, xi) => (xi === i ? { ...x, text: e.target.value } : x)) })}
                          />
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <div className="mt-2 space-y-2">
                  {find.state === 'ready' && (
                    <Button
                      size="touch"
                      className="w-full rounded-full"
                      disabled={chosen.length === 0}
                      data-foreshadow-accept
                      onClick={() => {
                        setList((l) => addForeshadows(l, chosen.map((c) => c.text), find.chapterId));
                        setFind(null);
                      }}
                    >
                      加进伏笔本（{chosen.length} 条）
                    </Button>
                  )}
                  <Button
                    size="touch"
                    variant="ghost"
                    className="w-full rounded-full"
                    data-foreshadow-discard
                    onClick={() => {
                      cancel();
                      setFind(null);
                    }}
                  >
                    {find.state === 'loading' ? '取消' : find.state === 'ready' ? '都不要' : '知道了'}
                  </Button>
                </div>
              </div>
            )}
          </section>

          {done.length > 0 && (
            <section className="mt-6" aria-label="已收的伏笔">
              <p className="nv-label">已收</p>
              <ul className="mt-1 border-t border-[var(--nv-rule)]" data-foreshadow-done>
                {done.map((f, i) => row(f, i, 'done'))}
              </ul>
            </section>
          )}
        </div>
      </div>

      {picking && pickTarget && (
        <NovelSheet label="选章节" title={picking.what === 'resolved' ? '在哪一章收的？' : '埋在哪一章？'} onClose={() => setPicking(null)}>
          <ul className="pb-1" aria-label="章节" data-foreshadow-pick={picking.what}>
            <li className="nv-row">
              <button
                type="button"
                data-pick-chapter="none"
                className="nv-tap flex w-full cursor-pointer items-center py-2.5 text-left text-[15px] text-[var(--nv-ink-muted)]"
                onClick={() => {
                  setList((l) => (picking.what === 'resolved' ? resolveForeshadow(l, picking.id) : plantForeshadow(l, picking.id, undefined)));
                  setPicking(null);
                }}
              >
                {picking.what === 'resolved' ? '收了，不标是哪一章' : '不标章节'}
              </button>
            </li>
            {book.chapters.map((c, i) =>
              c.id ? (
                <li key={c.id} className="nv-row">
                  <button
                    type="button"
                    data-pick-chapter={i}
                    className="nv-tap flex w-full cursor-pointer items-center gap-3 py-2.5 text-left"
                    onClick={() => {
                      setList((l) => (picking.what === 'resolved' ? resolveForeshadow(l, picking.id, c.id) : plantForeshadow(l, picking.id, c.id)));
                      setPicking(null);
                    }}
                  >
                    <span className="w-7 shrink-0 text-right text-[13px] tabular-nums text-[var(--nv-ink-muted)]">{i + 1}</span>
                    <span className="nv-serif min-w-0 flex-1 truncate text-[15px]">{c.title || '未命名章节'}</span>
                  </button>
                </li>
              ) : null,
            )}
          </ul>
        </NovelSheet>
      )}
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------------ 评论区「采纳这条」 */

/**
 * A reader comment → the next chapter's 本章指示. No model call. When an
 * instruction is already there the user chooses: 接在后面 or 换成这条.
 */
export function AdoptSheet({
  comment,
  existing,
  onAdopt,
  onClose,
}: {
  comment: Pick<NovelComment, 'username' | 'content'>;
  /** The 本章指示 that is there now. */
  existing: string;
  onAdopt: (next: string, truncated: boolean) => void;
  onClose: () => void;
}) {
  const [text, setText] = React.useState(() => commentAsInstruction(comment.content));
  const clean = cleanLine(text, INSTRUCTION_MAX);
  const has = existing.trim() !== '';
  const go = (mode: 'append' | 'replace') => {
    const merged = mergeInstruction(existing, clean, mode);
    onAdopt(merged.text, merged.truncated);
  };
  return (
    <NovelSheet label="采纳这条评论" title="采纳这条评论" onClose={onClose}>
      <div className="space-y-3 pb-1" data-adopt-sheet>
        <p className="nv-meta">读者「{comment.username}」的评论会变成下一章的「本章指示」。可以先改成你想要的说法。不会调用模型。</p>
        <div className="space-y-1.5">
          <Label htmlFor="nv-adopt-text">放进本章指示的话</Label>
          <AutoTextarea
            id="nv-adopt-text"
            minRows={2}
            value={text}
            maxLength={INSTRUCTION_MAX}
            className="nv-sheet-field"
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        {has && (
          <div className="border-l-2 border-[var(--nv-rule-strong)] pl-3" data-adopt-existing>
            <p className="nv-meta">现在已经填了本章指示：</p>
            <p className="mt-0.5 text-[14px] leading-relaxed [overflow-wrap:anywhere]">{existing}</p>
          </div>
        )}
        {has ? (
          <>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={!clean} data-adopt-append onClick={() => go('append')}>
              接在现有指示后面
            </Button>
            <Button size="touch" variant="outline" className="w-full rounded-full" disabled={!clean} data-adopt-replace onClick={() => go('replace')}>
              换成这条
            </Button>
          </>
        ) : (
          <Button className="h-12 w-full rounded-full text-[15px]" disabled={!clean} data-adopt-append onClick={() => go('append')}>
            放进下一章的本章指示
          </Button>
        )}
        <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={onClose}>
          取消
        </Button>
      </div>
    </NovelSheet>
  );
}
