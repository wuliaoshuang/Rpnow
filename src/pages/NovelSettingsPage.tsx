/**
 * Novel book settings / 设定 (route `novel-settings`).
 *
 * One job: the book's setup. Title / worldview / outline / word goal /
 * content controls / models. Title and worldview are required — they carry a
 * red asterisk and an inline hint when empty.
 *
 * Card look: related fields sit in one card each (基本信息 / 大纲 / 设定铁律 /
 * 目标与内容 / 模型), with space between cards instead of full-width rules.
 * 大纲 has "AI 写大纲" (one model call per tap, previewed as a diff before it
 * replaces anything). The three model fields pick from the current
 * connection's model list, with manual input and "use default" kept.
 *
 * 设定铁律 (batch 3) sits right after 大纲: a list of must-not-violate facts,
 * each with its own switch.
 */

import * as React from 'react';
import { ChevronDown, Cpu } from 'lucide-react';
import { useNovelBook, GoalBar, NovelTabBar, NovelBookIdentity, NoBook } from './novel/shared.js';
import { AutoTextarea, NovelRoot } from './novel/paper.js';
import { RulesEditor } from './novel/steer-ui.js';
import { ModelField, OutlineAi } from './novel/settings-ui.js';
import { Input, Label, Switch } from '@/components/ui/input';
import { cn } from '@/lib/utils.js';
import type { Route } from '@/components/layout/AppShell.js';

function RequiredHint({ show, children }: { show: boolean; children: React.ReactNode }) {
  if (!show) return null;
  return <p className="mt-1.5 text-[12px] text-[var(--nv-danger)]">{children}</p>;
}

function Field({ children }: { children: React.ReactNode }) {
  return <div className="space-y-1.5">{children}</div>;
}

export function NovelSettingsPage({ route, onNavigate }: { route: Route; onNavigate: (r: Route) => void }) {
  const { book, updateBook } = useNovelBook();
  const [modelsOpen, setModelsOpen] = React.useState(false);

  if (!book) {
    return (
      <NovelRoot className="h-full">
        <NoBook onNavigate={onNavigate} />
      </NovelRoot>
    );
  }

  const titleMissing = !book.title.trim() || book.title.trim() === '无题';
  const worldMissing = !book.worldView.trim();
  const modelCount = [book.model, book.reviewModel, book.commentModel].filter((m) => (m ?? '').trim()).length;

  return (
    <NovelRoot className="flex h-full min-h-0 flex-col">
      <div className="rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-10 pt-4">
        <div className="mx-auto max-w-2xl space-y-3">
          <NovelBookIdentity book={book} />

          <section className="nv-card space-y-4 p-4" aria-label="基本信息" data-card="basics">
            <h2 className="nv-card-title">基本信息</h2>
            <Field>
              <Label htmlFor="nv-title" required>
                书名
              </Label>
              <Input
                id="nv-title"
                value={book.title}
                onChange={(e) => updateBook((b) => ({ ...b, title: e.target.value }))}
                placeholder="给这本小说起个名字"
                className="nv-serif h-12 text-[17px]"
              />
              <RequiredHint show={titleMissing}>书名是必填的，现在还是“无题”。</RequiredHint>
            </Field>

            <Field>
              <Label htmlFor="nv-world" required>
                世界观
              </Label>
              <AutoTextarea
                id="nv-world"
                minRows={5}
                value={book.worldView}
                onChange={(e) => updateBook((b) => ({ ...b, worldView: e.target.value }))}
                placeholder="这个世界是什么样的？时代、规则、氛围……"
                className="nv-sheet-field"
              />
              <RequiredHint show={worldMissing}>世界观是必填的，AI 续写全靠它，不然写出来的东西会跑偏。</RequiredHint>
              <p className="nv-meta">写得越具体，AI 写出来的故事越贴合。</p>
            </Field>
          </section>

          <section className="nv-card space-y-3 p-4" aria-label="大纲" data-card="outline">
            <h2 className="nv-card-title">
              <label htmlFor="nv-outline">大纲</label>
            </h2>
            <AutoTextarea
              id="nv-outline"
              minRows={4}
              value={book.outline ?? ''}
              onChange={(e) => updateBook((b) => ({ ...b, outline: e.target.value }))}
              placeholder="主线是什么？分几卷？关键转折和结局走向……"
              className="nv-sheet-field"
            />
            <p className="nv-meta">大纲会一起发给 AI，续写时不容易跑偏；导出 TXT / Markdown 时也会带上。改了马上生效。</p>
            <OutlineAi book={book} />
          </section>

          <section className="nv-card p-4" aria-label="设定铁律" data-card="rules">
            <RulesEditor book={book} onUpdate={updateBook} />
          </section>

          <section className="nv-card space-y-4 p-4" aria-label="目标与内容" data-card="goal">
            <h2 className="nv-card-title">目标与内容</h2>
            <Field>
              <Label htmlFor="nv-goal">全书目标字数</Label>
              <Input
                id="nv-goal"
                inputMode="numeric"
                value={(book.wordGoal ?? 0) > 0 ? String(book.wordGoal) : ''}
                onChange={(e) => {
                  const v = parseInt(e.target.value.replace(/[^\d]/g, ''), 10);
                  updateBook((b) => ({ ...b, wordGoal: Number.isNaN(v) ? 0 : Math.max(0, v) }));
                }}
                placeholder="例如 100000"
                aria-label="全书目标字数"
                className="h-11 tabular-nums"
              />
              <GoalBar book={book} className="pt-1" />
              {(book.wordGoal ?? 0) <= 0 && <p className="nv-meta">填了以后，这里和书页顶部会显示写作进度。</p>}
            </Field>

            <Field>
              <Label htmlFor="nv-negative">不想出现的内容</Label>
              <AutoTextarea
                id="nv-negative"
                minRows={2}
                value={book.negativePrompt}
                onChange={(e) => updateBook((b) => ({ ...b, negativePrompt: e.target.value }))}
                placeholder="例如：恐怖、惊悚、现代科技……"
                className="nv-sheet-field"
              />
            </Field>

            <div className="flex min-h-11 items-center gap-3">
              <div className="min-w-0 flex-1">
                <Label htmlFor="nv-adult">成人模式（R18）</Label>
                <p className="nv-meta mt-0.5">打开后解除内容审查，允许生成成人内容。</p>
              </div>
              <Switch id="nv-adult" checked={book.isAdultMode} onCheckedChange={(v) => updateBook((b) => ({ ...b, isAdultMode: v }))} />
            </div>
          </section>

          <section className="nv-card" aria-label="模型" data-card="models">
            <button
              type="button"
              data-models-toggle
              aria-expanded={modelsOpen}
              aria-controls="nv-models"
              onClick={() => setModelsOpen((v) => !v)}
              className="nv-card-row cursor-pointer"
            >
              <span className="nv-card-icon" aria-hidden="true">
                <Cpu className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">模型</span>
                <span className="nv-meta block truncate">{modelCount ? `单独指定了 ${modelCount} 个` : '都用默认模型'}</span>
              </span>
              <ChevronDown
                className={cn('size-4 shrink-0 text-[var(--nv-ink-muted)] transition-transform motion-reduce:transition-none', modelsOpen && 'rotate-180')}
                aria-hidden="true"
              />
            </button>
            {modelsOpen && (
              <div id="nv-models" className="nv-card-section space-y-4">
                <p className="nv-meta">点一下从当前连接的模型里选，也可以手动输入；不选就用默认模型。</p>
                <ModelField id="nv-model" label="正文模型" emptyLabel="用默认模型" value={book.model ?? ''} onChange={(v) => updateBook((b) => ({ ...b, model: v }))} />
                <ModelField
                  id="nv-review-model"
                  label="书评模型"
                  emptyLabel="用默认模型"
                  value={book.reviewModel ?? ''}
                  onChange={(v) => updateBook((b) => ({ ...b, reviewModel: v }))}
                />
                <ModelField
                  id="nv-comment-model"
                  label="评论区模型"
                  emptyLabel="用默认模型"
                  value={book.commentModel ?? ''}
                  onChange={(v) => updateBook((b) => ({ ...b, commentModel: v }))}
                />
              </div>
            )}
          </section>
        </div>
      </div>
      <NovelTabBar route={route} onNavigate={onNavigate} />
    </NovelRoot>
  );
}
