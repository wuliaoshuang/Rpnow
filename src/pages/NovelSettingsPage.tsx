/**
 * Novel book settings / 设定 (route `novel-settings`).
 *
 * One job: the book's setup. Title / worldview / outline / word goal /
 * content controls / models. Title and worldview are required — they carry a
 * red asterisk and an inline hint when empty.
 *
 * Reader look (batch 2): no cards. Each field is its own row with the label
 * above it; the long fields (世界观, 大纲) are page-like ruled sheets in the
 * body serif that grow with the text; the three model fields are tucked into
 * a collapsed 模型 row.
 *
 * 设定铁律 (batch 3) sits right after 大纲: a list of must-not-violate facts,
 * each with its own switch.
 */

import * as React from 'react';
import { ChevronDown } from 'lucide-react';
import { useNovelBook, GoalBar, NovelTabBar, NovelBookIdentity, NoBook } from './novel/shared.js';
import { AutoTextarea, NovelRoot } from './novel/paper.js';
import { RulesEditor } from './novel/steer-ui.js';
import { Input, Label, Switch } from '@/components/ui/input';
import { cn } from '@/lib/utils.js';
import type { Route } from '@/components/layout/AppShell.js';

function RequiredHint({ show, children }: { show: boolean; children: React.ReactNode }) {
  if (!show) return null;
  return <p className="mt-1.5 text-[12px] text-[var(--nv-danger)]">{children}</p>;
}

function Field({ children }: { children: React.ReactNode }) {
  return <div className="space-y-1.5 py-4">{children}</div>;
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
        <div className="mx-auto max-w-2xl">
          <NovelBookIdentity book={book} />

          <div className="mt-3 divide-y divide-[var(--nv-rule)]">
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

            <Field>
              <Label htmlFor="nv-outline">大纲</Label>
              <AutoTextarea
                id="nv-outline"
                minRows={4}
                value={book.outline ?? ''}
                onChange={(e) => updateBook((b) => ({ ...b, outline: e.target.value }))}
                placeholder="主线是什么？分几卷？关键转折和结局走向……"
                className="nv-sheet-field"
              />
              <p className="nv-meta">大纲会一起发给 AI，续写时不容易跑偏；导出 TXT / Markdown 时也会带上。</p>
            </Field>

            <RulesEditor book={book} onUpdate={updateBook} />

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

            <div className="flex min-h-11 items-center gap-3 py-4">
              <div className="min-w-0 flex-1">
                <Label htmlFor="nv-adult">成人模式（R18）</Label>
                <p className="nv-meta mt-0.5">打开后解除内容审查，允许生成成人内容。</p>
              </div>
              <Switch id="nv-adult" checked={book.isAdultMode} onCheckedChange={(v) => updateBook((b) => ({ ...b, isAdultMode: v }))} />
            </div>

            <div>
              <button
                type="button"
                data-models-toggle
                aria-expanded={modelsOpen}
                aria-controls="nv-models"
                onClick={() => setModelsOpen((v) => !v)}
                className="nv-tap flex w-full cursor-pointer items-center gap-2 py-3 text-left"
              >
                <span className="shrink-0 text-[14px] font-medium">模型</span>
                <span className="nv-meta min-w-0 flex-1 truncate text-right">{modelCount ? `单独指定了 ${modelCount} 个` : '都用默认模型'}</span>
                <ChevronDown
                  className={cn('size-4 shrink-0 text-[var(--nv-ink-muted)] transition-transform motion-reduce:transition-none', modelsOpen && 'rotate-180')}
                  aria-hidden="true"
                />
              </button>
              {modelsOpen && (
                <div id="nv-models" className="space-y-4 pb-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="nv-model">正文模型</Label>
                    <Input id="nv-model" className="h-11" value={book.model ?? ''} onChange={(e) => updateBook((b) => ({ ...b, model: e.target.value }))} placeholder="留空用默认模型" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="nv-review-model">书评模型</Label>
                    <Input id="nv-review-model" className="h-11" value={book.reviewModel ?? ''} onChange={(e) => updateBook((b) => ({ ...b, reviewModel: e.target.value }))} placeholder="留空用默认模型" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="nv-comment-model">评论区模型</Label>
                    <Input id="nv-comment-model" className="h-11" value={book.commentModel ?? ''} onChange={(e) => updateBook((b) => ({ ...b, commentModel: e.target.value }))} placeholder="留空用正文模型" />
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      <NovelTabBar route={route} onNavigate={onNavigate} />
    </NovelRoot>
  );
}
