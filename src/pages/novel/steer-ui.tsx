/**
 * Batch 3 steering UI: 先看走向 (DirectionSheet), 本章开关 (OptionsSheet),
 * 章节细纲 (PlansOverlay) and 设定铁律 (RulesEditor).
 *
 * Constraint brief (refactoring-ui, decided before markup):
 *   - Each surface has ONE primary action (按这个走向写 / 好了 / 添加 / 添加);
 *     everything else is outline or ghost.
 *   - One job per row: label above, control below; row actions (上移 / 下移 /
 *     设为下一章 / 删除) live in the row's ··· menu, not in a second button row.
 *   - Paper tokens only (--nv-*), 44px targets, plain Chinese.
 *   - Anything that calls the model says so on the control, and is only ever
 *     triggered by that tap.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowLeft, ArrowUp, Check, Flag, Loader2, MoreHorizontal, Pencil, RotateCcw, Sparkles, Trash2, Undo2 } from 'lucide-react';
import { useApp } from '@/state/store.js';
import { useLLM } from '@/hooks/useKernel.js';
import type { NovelBook } from '@/core/novel/types.js';
import {
  ENDING_LABEL,
  PACE_LABEL,
  STEER_LIMITS,
  addPlans,
  addRule,
  bookOptions,
  bookPlans,
  bookRules,
  cleanLine,
  editPlan,
  editRule,
  hasOptions,
  moveItem,
  movePlan,
  nextPlan,
  removePlan,
  removeRule,
  reopenPlan,
  rulesStats,
  toggleRule,
  type ChapterEnding,
  type ChapterOptions,
  type ChapterPace,
} from '@/core/novel/steer.js';
import { buildDirectionsContext, buildPlanDraftContext, parseDirections, parsePlanDraft } from '@/core/novel/rescue.js';
import { Button } from '@/components/ui/button';
import { Input, Label, Switch } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/misc.js';
import { cn } from '@/lib/utils.js';
import { liveBook } from './history-actions.js';
import { NovelSheet } from './NovelHistory.js';
import { AutoTextarea, paperProps, useNovelPaper } from './paper.js';

/* ------------------------------------------------------------------ one-shot model call */

/** Which novel feature a one-shot request belongs to, and for which book (用量统计). */
export interface NovelAskUsage {
  sub: string;
  book: { id: string; title: string };
}

export type AskResult = { ok: true; text: string } | { ok: false; error: string; aborted?: boolean };

/**
 * One model request, collected to a string. Only ever called from a tap
 * handler. `cancel()` aborts the request in flight.
 */
export function useNovelAsk() {
  const connections = useApp((s) => s.llmConnections);
  const settings = useApp((s) => s.settings);
  const llm = useLLM();
  const connection = connections.find((c) => c.id === settings.defaultConnectionId) ?? connections[0];
  const abortRef = React.useRef<AbortController | null>(null);

  // NOTE: no abort-on-unmount here on purpose. The three callers (走向 /
  // 拆细纲 / 局部改写) all call cancel() on close, and the sheet that calls
  // on mount (走向) would be killed by it: in dev StrictMode the mount
  // effect runs setup → cleanup → setup, and the cleanup aborts the request
  // the first setup just started (the signal is already aborted by the time
  // the fetch is issued, so the sheet stays on "正在想……" forever with no
  // error). An unmount without close just lets the request finish; setState
  // on the unmounted sheet is a harmless no-op.

  const ask = React.useCallback(
    async (ctx: { system: string; user: string }, model: string | undefined, usage: NovelAskUsage): Promise<AskResult> => {
      if (!llm || !connection) return { ok: false, error: '还没有配置模型连接，先去「设置 → 在线」选一个。' };
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      let text = '';
      try {
        const stream = llm.stream(connection.id, {
          model: model || connection.defaultModel || '',
          messages: [
            { role: 'system', content: ctx.system },
            { role: 'user', content: ctx.user },
          ],
          stream: true,
          temperature: 1.0,
          signal: controller.signal,
          // 用量统计：记在「小说」名下，归属这本书。
          usageTag: { source: 'novel', sub: usage.sub, ownerId: usage.book.id, ownerKind: 'book', ownerLabel: usage.book.title || '未命名的书' },
        });
        for await (const ev of stream) {
          if (ev.type === 'text') text += ev.delta;
          else if (ev.type === 'error') {
            if (controller.signal.aborted) return { ok: false, error: '已取消', aborted: true };
            return { ok: false, error: ev.message || '模型出错了' };
          }
          if (controller.signal.aborted) return { ok: false, error: '已取消', aborted: true };
        }
      } catch (err) {
        if (controller.signal.aborted) return { ok: false, error: '已取消', aborted: true };
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (controller.signal.aborted) return { ok: false, error: '已取消', aborted: true };
      if (!text.trim()) return { ok: false, error: '模型没有返回内容' };
      return { ok: true, text };
    },
    [llm, connection],
  );

  const cancel = React.useCallback(() => abortRef.current?.abort(), []);
  return { canAsk: !!llm && !!connection, ask, cancel };
}

/* ------------------------------------------------------------------ 先看走向 */

/**
 * Opened by the 先看 3 个走向 tap (that tap is the one model call). Shows the
 * candidates; the user picks one, edits it or writes their own, then writes.
 */
export function DirectionSheet({
  book,
  instruction,
  onWrite,
  onClose,
}: {
  book: NovelBook;
  instruction: string;
  /** Start writing the next chapter with this direction. */
  onWrite: (direction: string) => void;
  onClose: () => void;
}) {
  const { ask, cancel } = useNovelAsk();
  const [state, setState] = React.useState<'loading' | 'ready' | 'error'>('loading');
  const [items, setItems] = React.useState<string[]>([]);
  const [error, setError] = React.useState('');
  const [picked, setPicked] = React.useState<number | null>(null);
  const [text, setText] = React.useState('');
  const seenRef = React.useRef<string[]>([]);
  const plan = nextPlan(bookPlans(book), book.nextPlanId);

  const load = React.useCallback(async () => {
    setState('loading');
    setError('');
    const now = liveBook(book.id) ?? book; // the book as it is now, not the copy this sheet was opened with
    const res = await ask(buildDirectionsContext(now, { plan: plan?.text, instruction, avoid: seenRef.current }), now.model, { sub: 'novel.directions', book: now });
    if (!res.ok) {
      if (res.aborted) return;
      setItems([]);
      setError(res.error);
      setState('error');
      return;
    }
    const list = parseDirections(res.text);
    seenRef.current = [...seenRef.current, ...list].slice(-9);
    setItems(list);
    setPicked(null);
    if (list.length === 0) {
      setError('模型回的内容里没找到走向。');
      setState('error');
    } else {
      setState('ready');
    }
    // The request is built from the book as it was when the sheet opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask]);

  // The sheet only exists because the user tapped 先看 3 个走向: that tap is this one call.
  const started = React.useRef(false);
  React.useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load();
  }, [load]);

  const close = () => {
    cancel();
    onClose();
  };
  const direction = cleanLine(text, STEER_LIMITS.directionChars);

  return (
    <NovelSheet label="先看走向" title={`第 ${book.chapters.length + 1} 章往哪走`} onClose={close}>
      <div className="space-y-3 pb-1" data-direction-sheet data-direction-state={state}>
        {plan && <p className="nv-meta">这一章的细纲：{plan.text}</p>}
        {state === 'loading' && (
          <div className="flex min-h-24 items-center justify-center gap-2 text-[14px] text-[var(--nv-ink-muted)]" data-direction-loading>
            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> 正在想 3 个走向……
          </div>
        )}
        {state === 'error' && (
          <div className="nv-card nv-notice nv-notice-warn" data-direction-error>
            <p className="text-[14px] font-medium">这次没拿到走向</p>
            <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">{error} 可以再试一次，也可以在下面自己写一句；关掉这里照常「提笔续写」也行。</p>
          </div>
        )}
        {state === 'ready' && (
          <>
            <ul role="radiogroup" aria-label="走向">
              {items.map((it, i) => (
                <li key={i} className="nv-row">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={picked === i}
                    data-direction-item={i}
                    onClick={() => {
                      setPicked(i);
                      setText(it);
                    }}
                    className="nv-tap flex w-full cursor-pointer items-start gap-3 py-3 text-left"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border',
                        picked === i ? 'border-[var(--nv-accent)] bg-[var(--nv-accent)] text-[var(--nv-accent-fg)]' : 'border-[var(--nv-rule-strong)]',
                      )}
                    >
                      {picked === i && <Check className="size-3.5" />}
                    </span>
                    <span className="nv-serif min-w-0 flex-1 text-[15px] leading-relaxed [overflow-wrap:anywhere]">{it}</span>
                  </button>
                </li>
              ))}
            </ul>
            {items.length < 3 && <p className="nv-meta">这次只拿到 {items.length} 个走向，可以先用，也可以换一批。</p>}
          </>
        )}
        {state !== 'loading' && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="nv-direction-text">这一章的走向（点上面的会填进来，可以改，也可以自己写）</Label>
              <AutoTextarea
                id="nv-direction-text"
                minRows={2}
                value={text}
                maxLength={STEER_LIMITS.directionChars}
                placeholder="用一两句话说这一章主要发生什么"
                className="nv-sheet-field"
                onChange={(e) => {
                  setText(e.target.value);
                  if (picked !== null && e.target.value !== items[picked]) setPicked(null);
                }}
              />
            </div>
            <Button className="h-12 w-full rounded-full text-[15px]" disabled={!direction} data-direction-write onClick={() => onWrite(direction)}>
              <Sparkles className="size-4" aria-hidden="true" /> 按这个走向写
            </Button>
            <Button size="touch" variant="outline" className="w-full rounded-full" data-direction-again onClick={() => void load()}>
              <RotateCcw className="size-4" aria-hidden="true" /> {state === 'error' ? '再试一次' : '换一批'}（再调用一次模型）
            </Button>
          </>
        )}
        <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={close}>
          {state === 'loading' ? '取消' : '关闭'}
        </Button>
      </div>
    </NovelSheet>
  );
}

/* ------------------------------------------------------------------ 本章开关 */

function Chip({ on, onClick, children, ...rest }: { on: boolean; onClick: () => void; children: React.ReactNode } & Record<`data-${string}`, string>) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      {...rest}
      className={cn(
        'nv-tap nv-pressable max-w-full cursor-pointer truncate rounded-full border px-4 text-[14px]',
        on ? 'border-[var(--nv-accent)] bg-[var(--nv-accent-soft)] font-medium text-[var(--nv-accent)]' : 'border-[var(--nv-rule-strong)] text-[var(--nv-ink)]',
      )}
    >
      {children}
    </button>
  );
}

function ChipGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2 py-3" role="group" aria-label={label}>
      <p className="text-[14px] font-medium">{label}</p>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}

const PACES: ChapterPace[] = ['setup', 'climax', 'transition'];
const ENDINGS: ChapterEnding[] = ['cliff', 'calm'];

export function OptionsSheet({
  book,
  onChange,
  onClose,
}: {
  book: NovelBook;
  onChange: (next: ChapterOptions | undefined) => void;
  onClose: () => void;
}) {
  const o = bookOptions(book);
  const people = book.characters.filter((c) => c.name.trim());
  const set = (patch: Partial<ChapterOptions>) => {
    const next: ChapterOptions = { ...o, ...patch };
    (Object.keys(next) as Array<keyof ChapterOptions>).forEach((k) => {
      const v = next[k];
      if (v === undefined || (Array.isArray(v) && v.length === 0)) delete next[k];
    });
    onChange(hasOptions(next) ? next : undefined);
  };
  const cast = new Set(o.cast ?? []);

  return (
    <NovelSheet label="本章开关" title="本章开关" onClose={onClose}>
      <div className="pb-1" data-options-sheet>
        <p className="nv-meta">只管接下来新写的这一章，写出来就自动清空；一次连写多章时只管第一章。</p>
        <div className="nv-card mt-1 divide-y divide-[var(--nv-rule)] px-4">
          <ChipGroup label="视角">
            <Chip on={!o.pov} onClick={() => set({ pov: undefined })} data-opt="pov-none">
              不指定
            </Chip>
            {people.map((c) => (
              <Chip key={c.id} on={o.pov === c.id} onClick={() => set({ pov: c.id })} data-opt={`pov-${c.id}`}>
                {c.name}
              </Chip>
            ))}
          </ChipGroup>
          <ChipGroup label="出场角色（可多选）">
            {people.map((c) => (
              <Chip
                key={c.id}
                on={cast.has(c.id)}
                data-opt={`cast-${c.id}`}
                onClick={() => {
                  const next = new Set(cast);
                  if (next.has(c.id)) next.delete(c.id);
                  else next.add(c.id);
                  set({ cast: people.filter((p) => next.has(p.id)).map((p) => p.id) });
                }}
              >
                {c.name}
              </Chip>
            ))}
            {people.length === 0 && <p className="nv-meta">这本书还没有角色。去底部「角色」页加了以后，这里才能选视角和出场角色。</p>}
          </ChipGroup>
          <ChipGroup label="节奏">
            <Chip on={!o.pace} onClick={() => set({ pace: undefined })} data-opt="pace-none">
              不指定
            </Chip>
            {PACES.map((p) => (
              <Chip key={p} on={o.pace === p} onClick={() => set({ pace: p })} data-opt={`pace-${p}`}>
                {PACE_LABEL[p]}
              </Chip>
            ))}
          </ChipGroup>
          <ChipGroup label="结尾方式">
            <Chip on={!o.ending} onClick={() => set({ ending: undefined })} data-opt="ending-none">
              不指定
            </Chip>
            {ENDINGS.map((e) => (
              <Chip key={e} on={o.ending === e} onClick={() => set({ ending: e })} data-opt={`ending-${e}`}>
                {ENDING_LABEL[e]}
              </Chip>
            ))}
          </ChipGroup>
        </div>
        <div className="space-y-2 pt-2">
          <Button className="h-12 w-full rounded-full text-[15px]" data-options-done onClick={onClose}>
            好了
          </Button>
          <Button size="touch" variant="ghost" className="w-full rounded-full" disabled={!hasOptions(o)} data-options-reset onClick={() => onChange(undefined)}>
            全部清空
          </Button>
        </div>
      </div>
    </NovelSheet>
  );
}

/* ------------------------------------------------------------------ shared: one editable line + add row */

export function LineEditor({
  value,
  maxLength,
  label,
  onSave,
  onCancel,
}: {
  value: string;
  maxLength: number;
  label: string;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = React.useState(value);
  const clean = cleanLine(draft, maxLength);
  return (
    <div className="space-y-2 py-2" data-line-editor>
      <AutoTextarea
        aria-label={label}
        minRows={2}
        autoFocus
        value={draft}
        maxLength={maxLength}
        className="nv-sheet-field"
        onChange={(e) => setDraft(e.target.value)}
      />
      <div className="flex gap-2">
        <Button size="touch" className="flex-1 rounded-full" disabled={!clean} onClick={() => onSave(clean)}>
          保存
        </Button>
        <Button size="touch" variant="ghost" className="flex-1 rounded-full" onClick={onCancel}>
          取消
        </Button>
      </div>
    </div>
  );
}

export function AddLine({
  id,
  label,
  placeholder,
  maxLength,
  disabled,
  onAdd,
}: {
  id: string;
  label: string;
  placeholder: string;
  maxLength: number;
  disabled?: boolean;
  onAdd: (text: string) => void;
}) {
  const [draft, setDraft] = React.useState('');
  const clean = cleanLine(draft, maxLength);
  const add = () => {
    if (!clean || disabled) return;
    onAdd(clean);
    setDraft('');
  };
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          value={draft}
          maxLength={maxLength}
          disabled={disabled}
          placeholder={placeholder}
          className="h-11 min-w-0 flex-1"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) add();
          }}
        />
        <Button size="touch" className="shrink-0 rounded-full px-5" disabled={!clean || disabled} data-add-line={id} onClick={add}>
          添加
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 章节细纲 */

export function PlansOverlay({
  book,
  generating,
  onUpdate,
  onClose,
}: {
  book: NovelBook;
  generating: boolean;
  onUpdate: (fn: (b: NovelBook) => NovelBook) => void;
  onClose: () => void;
}) {
  const paper = useNovelPaper();
  const { canAsk, ask, cancel } = useNovelAsk();
  const plans = bookPlans(book);
  const pending = plans.filter((p) => !p.done);
  const used = plans.filter((p) => p.done);
  const next = nextPlan(plans, book.nextPlanId);
  const [editing, setEditing] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<{ state: 'loading' | 'ready' | 'error'; items: Array<{ text: string; on: boolean }>; error: string } | null>(null);
  const hasOutline = (book.outline ?? '').trim() !== '';
  const full = plans.length >= STEER_LIMITS.maxPlans;

  const setPlans = (fn: (list: ReturnType<typeof bookPlans>) => ReturnType<typeof bookPlans>, nextId?: string | null) =>
    onUpdate((b) => {
      const list = fn(bookPlans(b));
      const out: NovelBook = { ...b, plans: list };
      const keep = nextId === undefined ? b.nextPlanId : (nextId ?? undefined);
      if (keep && list.some((p) => p.id === keep && !p.done)) out.nextPlanId = keep;
      else delete out.nextPlanId;
      return out;
    });

  const runDraft = async () => {
    setDraft({ state: 'loading', items: [], error: '' });
    const now = liveBook(book.id) ?? book;
    const res = await ask(buildPlanDraftContext(now, { pending: pending.map((p) => p.text) }), now.model, { sub: 'novel.plans', book: now });
    if (!res.ok) {
      if (res.aborted) return;
      setDraft({ state: 'error', items: [], error: res.error });
      return;
    }
    const list = parsePlanDraft(res.text);
    if (!list.length) setDraft({ state: 'error', items: [], error: '模型回的内容里没找到细纲。' });
    else setDraft({ state: 'ready', items: list.map((text) => ({ text, on: true })), error: '' });
  };

  const chosen = draft?.items.filter((d) => d.on && cleanLine(d.text, STEER_LIMITS.planChars)) ?? [];
  const chapterOf = (chapterId: string | undefined) => {
    const i = chapterId ? book.chapters.findIndex((c) => c.id === chapterId) : -1;
    return i >= 0 ? `第 ${i + 1} 章 ${book.chapters[i]!.title}` : '那一章已经不在了';
  };

  return createPortal(
    <div role="dialog" aria-label="章节细纲" data-novel-plans {...paperProps(paper, 'fixed inset-0 z-50 flex flex-col')}>
      <div className="shrink-0 border-b border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[env(safe-area-inset-top,0px)]">
        <div className="flex items-center gap-1 px-1.5 py-1">
          <button
            type="button"
            aria-label="返回目录"
            onClick={() => {
              cancel();
              onClose();
            }}
            className="nv-tap nv-pressable flex cursor-pointer items-center justify-center rounded-full text-[var(--nv-ink)]"
          >
            <ArrowLeft className="size-5" aria-hidden="true" />
          </button>
          <p className="nv-serif min-w-0 flex-1 truncate text-[16px] font-semibold">章节细纲</p>
          <p className="nv-meta shrink-0 pr-3 tabular-nums">
            待写 {pending.length} 条
          </p>
        </div>
      </div>

      <div className="rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-[calc(env(safe-area-inset-bottom,0px)+32px)] pt-4">
        <div className="mx-auto max-w-2xl">
          <p className="nv-meta">每章一句话，说这一章发生什么。续写时按顺序一章用一条；用过的会记下写成了哪一章。没有细纲就和以前一样直接写。</p>

          <section className="mt-4" aria-label="待写的细纲">
            <p className="nv-label">待写</p>
            {pending.length === 0 ? (
              <p className="nv-card px-4 py-8 text-center text-[14px] leading-relaxed text-[var(--nv-ink-muted)]" data-plans-empty>
                还没有待写的细纲。
                <br />
                在下面加一条，或者让 AI 按大纲拆几条。
              </p>
            ) : (
              <ul className="mt-1" data-plans-pending>
                {pending.map((p, i) => (
                  <li key={p.id} className="nv-row" data-plan-row={p.id} data-plan-next={next?.id === p.id ? 'true' : 'false'}>
                    {editing === p.id ? (
                      <LineEditor
                        value={p.text}
                        label="细纲内容"
                        maxLength={STEER_LIMITS.planChars}
                        onCancel={() => setEditing(null)}
                        onSave={(t) => {
                          setPlans((l) => editPlan(l, p.id, t));
                          setEditing(null);
                        }}
                      />
                    ) : (
                      <div className="flex items-start gap-1">
                        <button type="button" className="nv-tap min-w-0 flex-1 cursor-pointer py-3 text-left" onClick={() => setEditing(p.id)} aria-label={`修改细纲：${p.text}`}>
                          {next?.id === p.id && <span className="mb-0.5 block text-[12px] font-semibold text-[var(--nv-accent)]">下一章用这条</span>}
                          <span className="nv-serif block text-[15px] leading-relaxed [overflow-wrap:anywhere]">{p.text}</span>
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="icon-touch" variant="ghost" className="mt-1 shrink-0 rounded-full" aria-label={`第 ${i + 1} 条细纲的更多操作`}>
                              <MoreHorizontal className="size-5" aria-hidden="true" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem disabled={next?.id === p.id} onClick={() => setPlans((l) => l, p.id)}>
                              <Flag className="size-4" aria-hidden="true" /> 设为下一章
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setEditing(p.id)}>
                              <Pencil className="size-4" aria-hidden="true" /> 修改
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={i === 0} onClick={() => setPlans((l) => movePlan(l, p.id, -1))}>
                              <ArrowUp className="size-4" aria-hidden="true" /> 上移
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={i === pending.length - 1} onClick={() => setPlans((l) => movePlan(l, p.id, 1))}>
                              <ArrowDown className="size-4" aria-hidden="true" /> 下移
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem destructive onClick={() => setPlans((l) => removePlan(l, p.id))}>
                              <Trash2 className="size-4" aria-hidden="true" /> 删除
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="nv-card mt-3 space-y-3 p-4" aria-label="添加细纲">
            <AddLine
              id="nv-plan-add"
              label="加一条细纲"
              placeholder="比如：林晚在码头认出了那个人"
              maxLength={STEER_LIMITS.planChars}
              disabled={full || generating}
              onAdd={(t) => setPlans((l) => addPlans(l, [t]))}
            />
            {full && <p className="nv-meta">细纲最多 {STEER_LIMITS.maxPlans} 条，先删掉用不上的。</p>}
            {generating && <p className="nv-meta">正在写，写完再改细纲。</p>}

            {!draft && (
              <>
                <Button
                  size="touch"
                  variant="outline"
                  className="w-full rounded-full"
                  disabled={!hasOutline || !canAsk || full || generating}
                  data-plan-draft
                  onClick={() => void runDraft()}
                >
                  <Sparkles className="size-4" aria-hidden="true" /> 按大纲拆细纲（会调用一次模型）
                </Button>
                <p className="nv-meta">
                  {!hasOutline
                    ? '「设定」页的大纲还是空的，填了才能让 AI 拆。'
                    : !canAsk
                      ? '还没有配置模型连接。'
                      : '拆出来的先给你看，勾选、修改后才会加进来。'}
                </p>
              </>
            )}
            {draft && (
              <div className="nv-card nv-notice" data-plan-draft-panel data-plan-draft-state={draft.state}>
                {draft.state === 'loading' && (
                  <div className="flex min-h-16 items-center gap-2 text-[14px] text-[var(--nv-ink-muted)]">
                    <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> 正在按大纲拆细纲……
                  </div>
                )}
                {draft.state === 'error' && (
                  <>
                    <p className="text-[14px] font-medium">这次没拆出来</p>
                    <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">{draft.error} 细纲没有变。</p>
                  </>
                )}
                {draft.state === 'ready' && (
                  <>
                    <p className="text-[14px] font-medium">AI 拆的细纲（还没加进来）</p>
                    <p className="nv-meta mt-0.5">不要的取消勾选，文字可以直接改。</p>
                    <ul className="mt-1">
                      {draft.items.map((d, i) => (
                        <li key={i} className="nv-row flex items-start gap-2 py-2" data-plan-draft-item={i}>
                          <label className="nv-tap flex shrink-0 cursor-pointer items-center justify-center">
                            <input
                              type="checkbox"
                              checked={d.on}
                              aria-label={`采用第 ${i + 1} 条`}
                              onChange={(e) => setDraft({ ...draft, items: draft.items.map((x, xi) => (xi === i ? { ...x, on: e.target.checked } : x)) })}
                              className="size-5 accent-[var(--nv-accent)]"
                            />
                          </label>
                          <AutoTextarea
                            aria-label={`第 ${i + 1} 条细纲`}
                            minRows={1}
                            value={d.text}
                            maxLength={STEER_LIMITS.planChars}
                            className="nv-sheet-field min-w-0 flex-1"
                            onChange={(e) => setDraft({ ...draft, items: draft.items.map((x, xi) => (xi === i ? { ...x, text: e.target.value } : x)) })}
                          />
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <div className="mt-2 space-y-2">
                  {draft.state === 'ready' && (
                    <Button
                      size="touch"
                      className="w-full rounded-full"
                      disabled={chosen.length === 0}
                      data-plan-draft-accept
                      onClick={() => {
                        setPlans((l) => addPlans(l, chosen.map((c) => c.text)));
                        setDraft(null);
                      }}
                    >
                      加进细纲（{chosen.length} 条）
                    </Button>
                  )}
                  <Button
                    size="touch"
                    variant="ghost"
                    className="w-full rounded-full"
                    data-plan-draft-discard
                    onClick={() => {
                      cancel();
                      setDraft(null);
                    }}
                  >
                    {draft.state === 'loading' ? '取消' : draft.state === 'ready' ? '都不要' : '知道了'}
                  </Button>
                </div>
              </div>
            )}
          </section>

          {used.length > 0 && (
            <section className="mt-6" aria-label="用过的细纲">
              <p className="nv-label">用过的</p>
              <ul className="mt-1" data-plans-used>
                {used.map((p) => (
                  <li key={p.id} className="nv-row flex items-start gap-1" data-plan-row={p.id}>
                    <div className="min-w-0 flex-1 py-3">
                      <p className="text-[14px] leading-relaxed text-[var(--nv-ink-muted)] [overflow-wrap:anywhere]">{p.text}</p>
                      <p className="nv-meta mt-0.5 truncate">写成了：{chapterOf(p.chapterId)}</p>
                    </div>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="icon-touch" variant="ghost" className="mt-1 shrink-0 rounded-full" aria-label={`用过的细纲「${p.text.slice(0, 12)}」的更多操作`}>
                          <MoreHorizontal className="size-5" aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => setPlans((l) => reopenPlan(l, p.id))}>
                          <Undo2 className="size-4" aria-hidden="true" /> 放回待写
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem destructive onClick={() => setPlans((l) => removePlan(l, p.id))}>
                          <Trash2 className="size-4" aria-hidden="true" /> 删除
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------------ 设定铁律 */

export function RulesEditor({ book, onUpdate }: { book: NovelBook; onUpdate: (fn: (b: NovelBook) => NovelBook) => void }) {
  const rules = bookRules(book);
  const stats = rulesStats(rules);
  const [editing, setEditing] = React.useState<string | null>(null);
  const full = rules.length >= STEER_LIMITS.maxRules;
  const setRules = (fn: (list: ReturnType<typeof bookRules>) => ReturnType<typeof bookRules>) => onUpdate((b) => ({ ...b, rules: fn(bookRules(b)) }));

  return (
    <div className="space-y-1.5" data-novel-rules>
      <h2 className="nv-card-title">设定铁律</h2>
      <p className="nv-meta">这本书里不能违背的事实，比如「林晚不会游泳」。打开的每一条，每次让 AI 写东西（续写、重写、接着写、局部改写、出走向、拆细纲）都会带上。</p>
      {rules.length > 0 && (
        <ul aria-label="铁律列表">
          {rules.map((r, i) => (
            <li key={r.id} className="nv-row" data-rule-row={r.id} data-rule-on={r.off ? 'false' : 'true'}>
              {editing === r.id ? (
                <LineEditor
                  value={r.text}
                  label="铁律内容"
                  maxLength={STEER_LIMITS.ruleChars}
                  onCancel={() => setEditing(null)}
                  onSave={(t) => {
                    setRules((l) => editRule(l, r.id, t));
                    setEditing(null);
                  }}
                />
              ) : (
                <div className="flex items-center gap-2">
                  <Switch checked={!r.off} aria-label={`第 ${i + 1} 条铁律：${r.off ? '已停用' : '已打开'}`} onCheckedChange={(v) => setRules((l) => toggleRule(l, r.id, v))} />
                  <button type="button" className="nv-tap min-w-0 flex-1 cursor-pointer py-2.5 text-left" onClick={() => setEditing(r.id)} aria-label={`修改铁律：${r.text}`}>
                    <span className={cn('nv-serif block text-[15px] leading-relaxed [overflow-wrap:anywhere]', r.off && 'text-[var(--nv-ink-muted)] line-through')}>{r.text}</span>
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-touch" variant="ghost" className="shrink-0 rounded-full" aria-label={`第 ${i + 1} 条铁律的更多操作`}>
                        <MoreHorizontal className="size-5" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => setEditing(r.id)}>
                        <Pencil className="size-4" aria-hidden="true" /> 修改
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={i === 0} onClick={() => setRules((l) => moveItem(l, r.id, -1))}>
                        <ArrowUp className="size-4" aria-hidden="true" /> 上移
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={i === rules.length - 1} onClick={() => setRules((l) => moveItem(l, r.id, 1))}>
                        <ArrowDown className="size-4" aria-hidden="true" /> 下移
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem destructive onClick={() => setRules((l) => removeRule(l, r.id))}>
                        <Trash2 className="size-4" aria-hidden="true" /> 删除
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="pt-1">
        <AddLine
          id="nv-rule-add"
          label="加一条铁律"
          placeholder="一句话写一个事实"
          maxLength={STEER_LIMITS.ruleChars}
          disabled={full}
          onAdd={(t) => setRules((l) => addRule(l, t))}
        />
      </div>
      <p className="nv-meta tabular-nums" data-rules-stats>
        已打开 {stats.enabled} / 共 {stats.total} 条 · 每次多发约 {stats.chars} 字 · 最多 {STEER_LIMITS.maxRules} 条，每条 {STEER_LIMITS.ruleChars} 字以内
      </p>
    </div>
  );
}
