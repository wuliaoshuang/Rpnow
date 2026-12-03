/**
 * 设定页的两块新界面：
 *
 *   - `OutlineAi`：AI 写大纲。点了才调模型（按钮上写明），结果先给 git 式
 *     对比预览，点「采用」才写进 book.outline；采用前先存一版本书历史，存不
 *     进去就取消。空回复 / 出错 / 停止都不会动原来的大纲。
 *   - `ModelField`：模型名可以从当前连接的模型列表里选（复用聊天里
 *     ModelPicker 的取数方式：先用内置清单垫底，再用连接自己的 listModels
 *     换成线上清单；失败时说明并保留垫底清单），也可以手动输入，或留空用
 *     默认模型。已填的值不在清单里照样显示、不会被清掉。
 *
 * 两个弹层都走 NovelSheet（挂到 document.body，带安全区）。
 */

import * as React from 'react';
import { Check, ChevronRight, Loader2, RotateCcw, Search, Sparkles, Square, X } from 'lucide-react';
import { useApp } from '@/state/store.js';
import { useLLM } from '@/hooks/useKernel.js';
import type { NovelBook } from '@/core/novel/types.js';
import { buildOutlineContext, cleanOutlineReply, OUTLINE_LIMITS, type OutlineMode } from '@/core/novel/outline.js';
import { diffLines } from '@/core/novel/diff.js';
import { filterModels, seedModels } from '@/core/llm/modelSlots.js';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { toast } from '@/components/ui/toast.js';
import { DiffView, NovelSheet } from './NovelHistory.js';
import { guardedOutlineChange, liveBook } from './history-actions.js';
import { useNovelAsk } from './steer-ui.js';

/* ------------------------------------------------------------------ AI 写大纲 */

type OutlineStep = 'working' | 'review' | 'error';

export function OutlineAi({ book }: { book: NovelBook }) {
  const { canAsk, ask, cancel } = useNovelAsk();
  const hasOutline = (book.outline ?? '').trim() !== '';
  const [reviseOpen, setReviseOpen] = React.useState(false);
  const [instruction, setInstruction] = React.useState('');
  const [step, setStep] = React.useState<OutlineStep | null>(null);
  const [mode, setMode] = React.useState<OutlineMode>('new');
  const [draft, setDraft] = React.useState('');
  /** The outline the draft was made against (what the diff's red side shows). */
  const [base, setBase] = React.useState('');
  const [error, setError] = React.useState('');
  const [applying, setApplying] = React.useState(false);
  const runRef = React.useRef(0);

  const run = async (wanted: OutlineMode) => {
    const now = liveBook(book.id);
    if (!now) return;
    const run = ++runRef.current;
    setMode(wanted);
    setStep('working');
    setError('');
    setBase((now.outline ?? '').trim());
    const res = await ask(buildOutlineContext(now, { mode: wanted, instruction }), now.model, { sub: 'novel.outline', book: now });
    if (run !== runRef.current) return; // closed or restarted meanwhile
    if (!res.ok) {
      if (res.aborted) {
        setStep(null);
        return;
      }
      setError(res.error === '模型没有返回内容' ? '模型没有返回内容。原来的大纲没有动。' : `${res.error}\n原来的大纲没有动。`);
      setStep('error');
      return;
    }
    const clean = cleanOutlineReply(res.text);
    if (!clean) {
      setError('模型返回的内容里没有能用的大纲。原来的大纲没有动。');
      setStep('error');
      return;
    }
    setDraft(clean);
    setStep('review');
  };

  const close = () => {
    runRef.current++;
    cancel();
    setStep(null);
  };

  const accept = async () => {
    if (applying) return;
    setApplying(true);
    try {
      // History version first; if it cannot be saved nothing changes (guarded reports it).
      if (await guardedOutlineChange(book.id, draft)) {
        toast.success('大纲已更新', '之后每次让 AI 写东西都会带上新大纲；旧大纲在右上角菜单「本书历史」里。');
        setInstruction('');
        setReviseOpen(false);
        setStep(null);
      }
    } finally {
      setApplying(false);
    }
  };

  const rows = React.useMemo(() => (step === 'review' ? diffLines(base, draft).rows : []), [step, base, draft]);
  const liveOutline = (book.outline ?? '').trim();
  const moved = step === 'review' && liveOutline !== base;
  const modelName = (book.model ?? '').trim();
  const title = mode === 'new' ? 'AI 写的大纲' : mode === 'update' ? '按章节更新的大纲' : '按你说的改的大纲';

  return (
    <div className="space-y-2" data-outline-ai-block>
      {!hasOutline ? (
        <Button size="touch" variant="outline" className="w-full rounded-full text-[14px]" disabled={!canAsk} data-outline-ai="new" onClick={() => void run('new')}>
          <Sparkles className="size-4" aria-hidden="true" /> 让 AI 写大纲（会调用一次模型）
        </Button>
      ) : (
        <>
          <Button size="touch" variant="outline" className="w-full rounded-full text-[14px]" disabled={!canAsk} data-outline-ai="update" onClick={() => void run('update')}>
            <Sparkles className="size-4" aria-hidden="true" /> 按已写的章节更新大纲（会调用一次模型）
          </Button>
          {!reviseOpen ? (
            <Button size="touch" variant="ghost" className="w-full rounded-full text-[14px]" data-outline-ai="revise-open" onClick={() => setReviseOpen(true)}>
              按我说的改
            </Button>
          ) : (
            <div className="space-y-2 rounded-[12px] bg-[var(--nv-paper-sunken)] p-3" data-outline-revise>
              <Label htmlFor="nv-outline-instruction">想怎么改（一句话）</Label>
              <Input
                id="nv-outline-instruction"
                className="h-11"
                value={instruction}
                maxLength={OUTLINE_LIMITS.instructionMax}
                placeholder="比如：结局改成两人分开"
                onChange={(e) => setInstruction(e.target.value)}
              />
              <Button
                size="touch"
                variant="outline"
                className="w-full rounded-full text-[14px]"
                disabled={!canAsk || !instruction.trim()}
                data-outline-ai="revise"
                onClick={() => void run('revise')}
              >
                <Sparkles className="size-4" aria-hidden="true" /> 按这句改（会调用一次模型）
              </Button>
              <Button size="touch" variant="ghost" className="w-full rounded-full text-[14px]" onClick={() => setReviseOpen(false)}>
                不改了
              </Button>
            </div>
          )}
        </>
      )}
      <p className="nv-meta [overflow-wrap:anywhere]" data-outline-model-note>
        {canAsk
          ? `用正文模型：${modelName || '默认模型'}。写出来先给你看对比，点「采用」才会换掉现在的大纲。`
          : '还没有配置模型连接，先去「设置 → 在线」选一个。'}
      </p>

      {step && (
        <NovelSheet label="AI 写大纲" title={step === 'review' ? title : 'AI 写大纲'} onClose={close} dismissable={false}>
          <div className="space-y-3 pb-1" data-outline-sheet data-outline-step={step}>
            {step === 'working' && (
              <>
                <p className="flex items-center justify-center gap-2 py-8 text-[14px] text-[var(--nv-ink-muted)]" role="status">
                  <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> 正在写大纲……
                </p>
                <p className="nv-meta text-center">写完会先给你看，不会直接改动现在的大纲。</p>
                <Button size="touch" variant="outline" className="w-full rounded-full" data-outline-stop onClick={close}>
                  <Square className="size-3.5" aria-hidden="true" /> 停止
                </Button>
              </>
            )}

            {step === 'error' && (
              <>
                <div className="nv-card nv-notice nv-notice-warn" data-outline-error role="alert">
                  <p className="text-[14px] font-medium">没写成</p>
                  <p className="nv-meta mt-0.5 whitespace-pre-line [overflow-wrap:anywhere]">{error}</p>
                </div>
                <Button size="touch" variant="outline" className="w-full rounded-full" disabled={!canAsk} data-outline-retry onClick={() => void run(mode)}>
                  <RotateCcw className="size-4" aria-hidden="true" /> 再试一次（再调用一次模型）
                </Button>
                <Button size="touch" variant="ghost" className="w-full rounded-full" onClick={close}>
                  关闭
                </Button>
              </>
            )}

            {step === 'review' && (
              <>
                <p className="nv-meta">{base ? '红色是现在的大纲，绿色是新写的。现在还没有换。' : '绿色是新写的大纲。现在还没有写进去。'}</p>
                {moved && (
                  <p className="nv-card nv-notice nv-notice-warn text-[13px] leading-relaxed" data-outline-moved>
                    你刚才又改过大纲。点「采用」会用下面绿色的内容整个换掉它（换之前会存一版历史）。
                  </p>
                )}
                <div className="nv-card max-h-[42dvh] overflow-y-auto" data-outline-diff>
                  <DiffView rows={rows} />
                </div>
                <Button className="h-12 w-full rounded-full text-[15px]" disabled={applying} data-outline-accept onClick={() => void accept()}>
                  <Check className="size-4" aria-hidden="true" /> 采用
                </Button>
                <Button size="touch" variant="outline" className="w-full rounded-full" disabled={applying || !canAsk} data-outline-again onClick={() => void run(mode)}>
                  <RotateCcw className="size-4" aria-hidden="true" /> 再写一次（再调用一次模型）
                </Button>
                <Button size="touch" variant="ghost" className="w-full rounded-full" disabled={applying} data-outline-discard onClick={close}>
                  放弃
                </Button>
              </>
            )}
          </div>
        </NovelSheet>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 模型选择 */

type ListState = 'loading' | 'live' | 'failed' | 'offline';

export function ModelField({
  id,
  label,
  value,
  emptyLabel,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  /** What an empty value means, e.g. 用默认模型 / 用正文模型. */
  emptyLabel: string;
  onChange: (next: string) => void;
}) {
  const connections = useApp((s) => s.llmConnections);
  const settings = useApp((s) => s.settings);
  const llm = useLLM();
  const connection = connections.find((c) => c.id === settings.defaultConnectionId) ?? connections[0];
  const current = value.trim();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [custom, setCustom] = React.useState('');
  const [models, setModels] = React.useState<string[]>([]);
  const [state, setState] = React.useState<ListState>('loading');
  const [reason, setReason] = React.useState('');
  const loadRef = React.useRef(0);

  const load = React.useCallback(() => {
    const run = ++loadRef.current;
    const seeds = seedModels(connection, [current, connection?.defaultModel ?? '']);
    setModels(seeds);
    setReason('');
    if (!llm || !connection) {
      setState('offline');
      return;
    }
    setState('loading');
    void llm
      .listModels(connection.id)
      .then((live) => {
        if (run !== loadRef.current) return;
        if (!live.length) {
          setReason('连接没有返回任何模型');
          setState('failed');
          return;
        }
        const merged = [...live];
        for (const s of seeds) if (!merged.includes(s)) merged.push(s);
        setModels(merged);
        setState('live');
      })
      .catch((err: unknown) => {
        if (run !== loadRef.current) return;
        setReason(err instanceof Error ? err.message : String(err));
        setState('failed');
      });
  }, [llm, connection, current]);

  const show = () => {
    setQuery('');
    setCustom('');
    setOpen(true);
    load();
  };
  const close = () => {
    loadRef.current++;
    setOpen(false);
  };
  const choose = (next: string) => {
    onChange(next.trim());
    close();
  };

  const filtered = filterModels(models, query, 'all');

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <button
        type="button"
        id={id}
        data-model-field={id}
        data-model-value={current}
        onClick={show}
        className="nv-tap flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-[12px] border border-[var(--nv-rule-strong)] bg-[var(--nv-paper)] px-3 text-left"
      >
        <span className={`min-w-0 flex-1 truncate text-[15px] ${current ? '' : 'text-[var(--nv-ink-muted)]'}`}>{current || emptyLabel}</span>
        <ChevronRight className="size-4 shrink-0 text-[var(--nv-ink-muted)]" aria-hidden="true" />
      </button>

      {open && (
        <NovelSheet label={`选择${label}`} title={label} onClose={close}>
          <div className="space-y-3 pb-1" data-model-sheet={id} data-model-list-state={state}>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-[var(--nv-ink-subtle)]" aria-hidden="true" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="搜索模型"
                autoComplete="off"
                spellCheck={false}
                placeholder="搜索模型名称"
                className="h-11 rounded-full pl-10 pr-11"
                data-model-search
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setQuery('')}
                  className="absolute right-0 top-0 flex size-11 cursor-pointer items-center justify-center text-[var(--nv-ink-muted)]"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              )}
            </div>

            {state === 'loading' && (
              <p className="nv-meta flex items-center gap-2" role="status" data-model-loading>
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> 正在向当前连接要模型列表……
              </p>
            )}
            {state === 'failed' && (
              <div className="nv-card nv-notice nv-notice-warn" role="alert" data-model-failed>
                <p className="text-[14px] font-medium">没拿到模型列表</p>
                <p className="nv-meta mt-0.5 [overflow-wrap:anywhere]">
                  {reason ? `${reason.slice(0, 160)}。` : ''}下面是内置的常见模型；也可以在最下面手动输入模型名。
                </p>
                <Button size="touch" variant="outline" className="mt-2 rounded-full" data-model-retry onClick={load}>
                  <RotateCcw className="size-4" aria-hidden="true" /> 再试一次
                </Button>
              </div>
            )}
            {state === 'offline' && (
              <p className="nv-card nv-notice nv-notice-warn text-[13px] leading-relaxed" role="alert" data-model-offline>
                还没有配置模型连接，拿不到模型列表。可以先在最下面手动输入模型名。
              </p>
            )}

            <ul className="nv-card max-h-[38dvh] overflow-y-auto px-3" aria-label="可选模型" data-model-list>
              <li className="nv-row">
                <button type="button" className="nv-tap flex min-h-14 w-full cursor-pointer items-center gap-2 py-1.5 text-left" aria-pressed={!current} data-model-default onClick={() => choose('')}>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-medium">{emptyLabel}</span>
                    <span className="nv-meta block">不单独指定（留空）</span>
                  </span>
                  {!current && <Check className="size-4 shrink-0 text-[var(--nv-accent)]" aria-hidden="true" />}
                </button>
              </li>
              {filtered.map((m) => (
                <li key={m} className="nv-row">
                  <button type="button" className="nv-tap flex min-h-12 w-full cursor-pointer items-center gap-2 text-left" aria-pressed={current === m} data-model-option={m} onClick={() => choose(m)}>
                    <span className="min-w-0 flex-1 text-[15px] [overflow-wrap:anywhere]">{m}</span>
                    {current === m && <Check className="size-4 shrink-0 text-[var(--nv-accent)]" aria-hidden="true" />}
                  </button>
                </li>
              ))}
              {filtered.length === 0 && (
                <li className="nv-row py-4 text-center text-[14px] text-[var(--nv-ink-muted)]" data-model-empty>
                  {query ? `没有找到「${query}」。可以在下面手动输入。` : '列表是空的。可以在下面手动输入。'}
                </li>
              )}
            </ul>

            <div className="space-y-1.5">
              <Label htmlFor={`${id}-custom`}>不在列表里？手动输入模型名</Label>
              <div className="flex items-center gap-2">
                <Input
                  id={`${id}-custom`}
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && custom.trim()) {
                      e.preventDefault();
                      choose(custom);
                    }
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={current || '模型名'}
                  className="h-11 min-w-0 flex-1"
                  data-model-custom
                />
                <Button size="touch" variant="outline" className="shrink-0 rounded-full" disabled={!custom.trim()} data-model-custom-use onClick={() => choose(custom)}>
                  用这个
                </Button>
              </div>
            </div>
          </div>
        </NovelSheet>
      )}
    </div>
  );
}
