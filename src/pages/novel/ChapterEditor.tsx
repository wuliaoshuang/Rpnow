/**
 * Chapter edit page (batch 2, U4).
 *
 * Same paper and type as the reader: the textarea IS the page (no boxed form
 * look), the title is a quiet heading input, and a slim bar holds 取消 /
 * 历史版本 / 保存. One primary action: 保存.
 *
 * The draft lives in this component until 保存; saving goes through
 * `guardedChapterChange`, so the old text is snapshotted first (batch 1).
 * The software keyboard never covers the writing area: the page gives up the
 * keyboard's height (shared `useKeyboardInset` hook).
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { History } from 'lucide-react';
import { countWords, type NovelBook } from '@/core/novel/types.js';
import { useKeyboardInset } from '@/hooks/useKeyboardInset.js';
import { toast } from '@/components/ui/toast.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { guardedChapterChange } from './history-actions.js';
import { AutoTextarea, paperProps, useNovelPaper } from './paper.js';

export function ChapterEditor({
  book,
  index,
  onClose,
  onHistory,
}: {
  book: NovelBook;
  index: number;
  onClose: () => void;
  onHistory: (index: number) => void;
}) {
  const paper = useNovelPaper();
  const chapter = book.chapters[index];
  const storedTitle = chapter?.title ?? '';
  const storedContent = chapter?.content ?? '';
  const [title, setTitle] = React.useState(storedTitle);
  const [content, setContent] = React.useState(storedContent);
  const [saving, setSaving] = React.useState(false);
  const { keyboardInset, layoutResized } = useKeyboardInset();

  // The stored chapter changed underneath (a version was restored from 历史版本):
  // show what is stored now instead of silently overwriting it on the next save.
  const base = React.useRef({ title: storedTitle, content: storedContent });
  React.useEffect(() => {
    if (base.current.title === storedTitle && base.current.content === storedContent) return;
    base.current = { title: storedTitle, content: storedContent };
    setTitle(storedTitle);
    setContent(storedContent);
  }, [storedTitle, storedContent]);

  if (!chapter) return null;

  const dirty = title !== storedTitle || content !== storedContent;
  const titleMissing = title.trim() === '';

  const cancel = async () => {
    if (
      dirty &&
      !(await confirmAction({
        title: '放弃修改？',
        description: '这次改的内容还没保存，放弃后找不回来。',
        confirmText: '放弃',
        destructive: true,
      }))
    ) {
      return;
    }
    onClose();
  };

  const save = async () => {
    if (saving) return;
    const nextTitle = title.trim();
    if (!nextTitle) {
      toast.error('章节标题是必填的', '先给这一章起个标题');
      return;
    }
    const nextContent = content.trim();
    if (nextTitle === storedTitle && nextContent === storedContent) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      const ok = await guardedChapterChange(book.id, index, '手动修改前', (b) => ({
        ...b,
        chapters: b.chapters.map((c, ci) =>
          ci === index
            ? { ...c, title: nextTitle, content: nextContent, wordCount: countWords(nextContent), tempTitle: undefined, tempContent: undefined }
            : c,
        ),
      }));
      if (ok) {
        toast.success('已保存', storedContent.trim() ? '改之前的内容在「历史版本」里' : undefined);
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  const openHistory = async () => {
    if (dirty) {
      const ok = await confirmAction({
        title: '先放弃没保存的修改？',
        description: '历史版本里对比的是已经保存的内容。想留住这次的修改，请先点保存。',
        confirmText: '放弃并查看',
        destructive: true,
      });
      if (!ok) return;
      setTitle(storedTitle);
      setContent(storedContent);
    }
    onHistory(index);
  };

  return createPortal(
    <div
      role="dialog"
      aria-label={`编辑第 ${index + 1} 章`}
      data-novel-editor
      {...paperProps(paper, 'fixed inset-0 z-50 flex flex-col')}
      style={{ ...paperProps(paper).style, paddingBottom: layoutResized ? 0 : keyboardInset }}
    >
      <div className="shrink-0 border-b border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[env(safe-area-inset-top,0px)]">
        <div className="flex items-center gap-1 px-2 py-1" data-editor-bar>
          <button
            type="button"
            onClick={() => void cancel()}
            className="nv-tap nv-pressable cursor-pointer rounded-full px-3 text-[14px] text-[var(--nv-ink-muted)]"
          >
            取消
          </button>
          <span className="min-w-0 flex-1" />
          <button
            type="button"
            onClick={() => void openHistory()}
            className="nv-tap nv-pressable flex cursor-pointer items-center gap-1 rounded-full px-3 text-[14px] text-[var(--nv-ink)]"
          >
            <History className="size-4" aria-hidden="true" /> 历史版本
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void save()}
            className="nv-tap nv-pressable cursor-pointer rounded-full bg-[var(--nv-accent)] px-5 text-[14px] font-medium text-[var(--nv-accent-fg)] disabled:opacity-50"
          >
            保存
          </button>
        </div>
      </div>
      <div
        data-editor-scroll
        className="rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-[calc(env(safe-area-inset-bottom,0px)+40vh)] pl-[calc(env(safe-area-inset-left,0px)+24px)] pr-[calc(env(safe-area-inset-right,0px)+24px)] pt-6 [scroll-padding-bottom:96px]"
      >
        <div className="mx-auto" style={{ maxWidth: 'var(--nv-measure)' }}>
          <p className="nv-meta tabular-nums">
            第 {index + 1} 章 · {countWords(content).toLocaleString()} 字{chapter.partial ? ' · 未写完' : ''}
          </p>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            aria-label="章节标题"
            placeholder="章节标题"
            className="nv-page-field mt-2 font-semibold"
            style={{ fontSize: 'calc(var(--nv-font-size) * 1.45)', lineHeight: 1.4 }}
          />
          {titleMissing && <p className="mt-1 text-[12px] text-[var(--nv-danger)]">章节标题是必填的。</p>}
          <div className="my-5 h-px bg-[var(--nv-rule)]" />
          <AutoTextarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            aria-label="章节正文"
            placeholder="从这里开始写……"
            minRows={12}
            className="nv-page-field"
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}
