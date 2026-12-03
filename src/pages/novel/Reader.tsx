/**
 * Immersive chapter reader (batch 2, U4).
 *
 * Constraint brief (refactoring-ui, decided before markup):
 *   - Primary content: the chapter prose, and nothing else while reading.
 *     Secondary: chapter number + title. Tertiary: word count, summary.
 *   - Tools are tucked away: tap the middle of the page to show / hide the
 *     top and bottom bars. Top bar: back, chapter title, edit. Bottom bar:
 *     previous chapter, 目录, 外观 (font size + paper), next chapter.
 *   - One job per row in the 外观 panel: font size on one row, paper on the next.
 *   - Fullscreen overlay portaled to <body>, safe-area padded, on the paper tokens.
 *
 * 局部改写 (batch 3): the top bar's 改写 turns on 选段模式, where every
 * paragraph is a tap target (tap → 改写这一段 / 从这里往后重写). Selecting text
 * the native way also works and shows a 改写选中的文字 pill, but nothing
 * depends on it: mobile webviews are unreliable about selection.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, ListOrdered, Minus, PenLine, Pencil, Plus, Type } from 'lucide-react';
import { NOVEL_PAPERS, READER_FONT, toParagraphs, type NovelPaperPref } from '@/core/novel/reader.js';
import { countWords, type NovelBook } from '@/core/novel/types.js';
import { selectionPassage, type PassageSpan } from '@/core/novel/rescue.js';
import { PassageSheet, type PassageTarget } from './PassageRewrite.js';
import { cn } from '@/lib/utils.js';
import { paperProps, useNovelPaper } from './paper.js';
import { NovelSheet } from './NovelHistory.js';

const SWATCH: Record<NovelPaperPref, string> = {
  auto: 'linear-gradient(135deg, #f6f1e7 0 50%, #171615 50% 100%)',
  light: '#f6f1e7',
  dark: '#171615',
  eye: '#cfe5cc',
};

/** The paragraph with the quoted sentence wrapped in <mark>; unchanged when the quote is not in it. */
function markQuote(paragraph: string, quote: string): React.ReactNode {
  const at = quote ? paragraph.indexOf(quote) : -1;
  if (at < 0) return paragraph;
  return (
    <>
      {paragraph.slice(0, at)}
      <mark data-drift-mark className="rounded-[3px]">
        {quote}
      </mark>
      {paragraph.slice(at + quote.length)}
    </>
  );
}

function BarButton({
  label,
  onClick,
  disabled,
  active,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        'nv-tap nv-pressable flex flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 py-1.5 text-[12px] outline-none focus-visible:outline-2 focus-visible:outline-[var(--nv-accent)] disabled:cursor-default disabled:opacity-35',
        active ? 'text-[var(--nv-accent)]' : 'text-[var(--nv-ink-muted)]',
      )}
    >
      {children}
      {label}
    </button>
  );
}

export interface ReaderFocus {
  /** Chapter the focus belongs to; ignored on any other chapter. */
  index: number;
  para: number;
  quote: string;
  rewrite?: string;
  /** Changes on every jump so the same passage can be focused again. */
  key: number;
}

export function NovelReader({
  book,
  index,
  onIndex,
  onClose,
  onEdit,
  busy = false,
  onRewriteFrom,
  focus,
}: {
  book: NovelBook;
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onEdit: (i: number) => void;
  /** The chapter writer is running (no rewrite may start). */
  busy?: boolean;
  /** 从这里往后重写: keep `head`, regenerate the rest. Without it the 改写 entrance is hidden. */
  onRewriteFrom?: (index: number, head: string, instruction: string) => void;
  /**
   * Opened from 跑偏检查: scroll to this paragraph and highlight the quoted
   * sentence. With `rewrite`, 局部改写 opens on that paragraph with the
   * instruction prefilled (nothing is sent before the user taps).
   */
  focus?: ReaderFocus | null;
}) {
  const paper = useNovelPaper();
  const [bars, setBars] = React.useState(true);
  const [look, setLook] = React.useState(false);
  const [toc, setToc] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const bodyRef = React.useRef<HTMLElement | null>(null);
  /** 选段模式: paragraphs are tap targets. */
  const [pick, setPick] = React.useState(false);
  const [target, setTarget] = React.useState<PassageTarget | null>(null);
  /** A native text selection inside the chapter body, as offsets into the stored content. */
  const [selected, setSelected] = React.useState<PassageSpan | null>(null);
  const chapter = book.chapters[index];
  const content = chapter?.content ?? '';

  // A new chapter starts at its top.
  React.useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setPick(false);
    setTarget(null);
    setSelected(null);
  }, [index]);

  // Jump from 跑偏检查. Declared after the reset above so it wins on mount.
  const [prefill, setPrefill] = React.useState('');
  React.useEffect(() => {
    if (!focus || focus.index !== index) return;
    const el = bodyRef.current?.querySelector(`p[data-para="${focus.para}"]`);
    el?.scrollIntoView({ block: 'center' });
    if (focus.rewrite && onRewriteFrom) {
      setPrefill(focus.rewrite);
      setTarget({ kind: 'para', para: focus.para });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the jump, not on every re-render
  }, [focus?.key, index]);

  // Native selection → passage. Purely additive: 选段模式 never needs it.
  React.useEffect(() => {
    if (!onRewriteFrom) return;
    const read = () => {
      const body = bodyRef.current;
      const sel = window.getSelection();
      if (!body || !sel || sel.isCollapsed || sel.rangeCount === 0) return setSelected(null);
      const point = (node: Node | null, offset: number): { para: number; offset: number } | null => {
        const el = node instanceof Element ? node : (node?.parentElement ?? null);
        const p = el?.closest('p[data-para]');
        if (!p || !node || !body.contains(p)) return null;
        try {
          const r = document.createRange();
          r.selectNodeContents(p);
          r.setEnd(node, offset);
          return { para: Number(p.getAttribute('data-para')), offset: r.toString().length };
        } catch {
          return null;
        }
      };
      const a = point(sel.anchorNode, sel.anchorOffset);
      const b = point(sel.focusNode, sel.focusOffset);
      setSelected(a && b ? selectionPassage(content, a, b) : null);
    };
    document.addEventListener('selectionchange', read);
    return () => document.removeEventListener('selectionchange', read);
  }, [content, onRewriteFrom]);

  React.useEffect(() => {
    if (!bars) setLook(false);
  }, [bars]);

  if (!chapter) return null;
  const paragraphs = toParagraphs(chapter.content);
  const title = chapter.title || '未命名章节';
  const last = index >= book.chapters.length - 1;
  const focusHere = focus && focus.index === index ? focus : null;

  /** Tap the middle band of the page (not a control, not a text selection) to toggle the bars. */
  const onPageTap = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input, textarea, [role="button"]')) return;
    if ((window.getSelection()?.toString() ?? '').length > 0) return;
    if (pick) return;
    const box = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - box.top) / Math.max(1, box.height);
    if (y < 0.2 || y > 0.8) return;
    setBars((b) => !b);
  };

  return createPortal(
    <div
      role="dialog"
      aria-label={`阅读第 ${index + 1} 章`}
      data-novel-reader
      data-bars={bars ? 'shown' : 'hidden'}
      {...paperProps(paper, 'fixed inset-0 z-50 overflow-hidden')}
    >
      <div
        ref={scrollRef}
        data-reader-scroll
        onClick={onPageTap}
        className="rp-scroll h-full overflow-y-auto overflow-x-hidden pb-[calc(env(safe-area-inset-bottom,0px)+88px)] pl-[calc(env(safe-area-inset-left,0px)+24px)] pr-[calc(env(safe-area-inset-right,0px)+24px)] pt-[calc(env(safe-area-inset-top,0px)+72px)]"
      >
        <article className="nv-prose" data-reader-body data-pick={pick ? 'true' : 'false'} ref={bodyRef}>
          <header className="mb-8">
            <p className="nv-meta tabular-nums" style={{ fontFamily: 'var(--nv-font-ui)' }}>
              第 {index + 1} 章 · {chapter.wordCount.toLocaleString()} 字{chapter.partial ? ' · 未写完' : ''}
            </p>
            <h2 className="mt-2 text-[1.45em] font-semibold leading-snug">{title}</h2>
          </header>
          {paragraphs.length > 0 ? (
            paragraphs.map((p, i) => (
              <p
                key={i}
                data-para={i}
                data-picked={target?.kind === 'para' && target.para === i ? 'true' : undefined}
                {...(pick
                  ? {
                      role: 'button',
                      tabIndex: 0,
                      'aria-label': `第 ${i + 1} 段，点一下选怎么改`,
                      onClick: () => setTarget({ kind: 'para', para: i }),
                      onKeyDown: (e: React.KeyboardEvent) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setTarget({ kind: 'para', para: i });
                        }
                      },
                    }
                  : {})}
              >
                {focusHere && focusHere.para === i ? markQuote(p, focusHere.quote) : p}
              </p>
            ))
          ) : (
            <p style={{ textIndent: 0 }} className="text-[var(--nv-ink-muted)]">
              本章还是空的。点右上角的笔开始写。
            </p>
          )}
          {chapter.summary.trim() && (
            <aside className="mt-10 border-t border-[var(--nv-rule)] pt-4" style={{ fontFamily: 'var(--nv-font-ui)' }}>
              <p className="nv-label">本章摘要</p>
              <p style={{ textIndent: 0 }} className="mt-1.5 text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
                {chapter.summary}
              </p>
            </aside>
          )}
          <footer className="mt-10 flex flex-col items-center gap-3" style={{ fontFamily: 'var(--nv-font-ui)' }}>
            {!last && (
              <button
                type="button"
                onClick={() => onIndex(index + 1)}
                className="nv-tap nv-pressable cursor-pointer rounded-full border border-[var(--nv-rule-strong)] px-6 text-[14px] text-[var(--nv-ink)]"
              >
                下一章
              </button>
            )}
            <p className="nv-meta text-center">{last ? '已经是最后一章 · ' : ''}点屏幕中间，收起或呼出工具栏</p>
          </footer>
        </article>
      </div>

      {/* ------------------------------------------------------------ top bar */}
      <div
        data-reader-bar="top"
        data-hidden={!bars}
        className="nv-bar nv-bar-top absolute inset-x-0 top-0 border-b border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[env(safe-area-inset-top,0px)]"
      >
        <div className="flex items-center gap-1 px-1.5 py-1">
          <button
            type="button"
            aria-label="关闭阅读"
            onClick={onClose}
            className="nv-tap nv-pressable flex cursor-pointer items-center justify-center rounded-full text-[var(--nv-ink)]"
          >
            <ArrowLeft className="size-5" aria-hidden="true" />
          </button>
          {pick ? (
            <>
              <p className="min-w-0 flex-1 truncate text-[14px] font-medium" data-pick-hint>
                点一段文字，选怎么改
              </p>
              <button
                type="button"
                data-pick-exit
                onClick={() => setPick(false)}
                className="nv-tap nv-pressable flex cursor-pointer items-center justify-center rounded-full bg-[var(--nv-accent)] px-4 text-[13px] font-medium text-[var(--nv-accent-fg)]"
              >
                完成
              </button>
            </>
          ) : (
            <>
              <p className="nv-serif min-w-0 flex-1 truncate text-[15px] font-semibold">
                第 {index + 1} 章 {title}
              </p>
              {onRewriteFrom && paragraphs.length > 0 && (
                <button
                  type="button"
                  aria-label="改写一段，或从某一段往后重写"
                  data-pick-enter
                  onClick={() => {
                    window.getSelection()?.removeAllRanges();
                    setPick(true);
                    setBars(true);
                  }}
                  className="nv-tap nv-pressable flex cursor-pointer items-center justify-center gap-1 rounded-full px-3 text-[13px] text-[var(--nv-ink)]"
                >
                  <PenLine className="size-4" aria-hidden="true" /> 改写
                </button>
              )}
              <button
                type="button"
                aria-label="编辑本章"
                onClick={() => onEdit(index)}
                className="nv-tap nv-pressable flex cursor-pointer items-center justify-center gap-1 rounded-full px-3 text-[13px] text-[var(--nv-ink)]"
              >
                <Pencil className="size-4" aria-hidden="true" /> 编辑
              </button>
            </>
          )}
        </div>
      </div>

      {/* --------------------------------------------------------- bottom bar */}
      <div
        data-reader-bar="bottom"
        data-hidden={!bars}
        className="nv-bar nv-bar-bottom absolute inset-x-0 bottom-0 border-t border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)]"
      >
        {look && (
          <div className="space-y-3 border-b border-[var(--nv-rule)] px-4 py-3" data-reader-look>
            <div className="flex items-center gap-3">
              <p className="nv-label w-10 shrink-0">字号</p>
              <button
                type="button"
                aria-label="减小字号"
                disabled={paper.fontSize <= READER_FONT.min}
                onClick={() => paper.setFontSize(paper.fontSize - 1)}
                className="nv-tap nv-pressable flex flex-1 cursor-pointer items-center justify-center rounded-full border border-[var(--nv-rule-strong)] text-[var(--nv-ink)] disabled:opacity-35"
              >
                <Minus className="size-4" aria-hidden="true" />
              </button>
              <span className="w-9 text-center text-[14px] tabular-nums" data-reader-font-size>
                {paper.fontSize}
              </span>
              <button
                type="button"
                aria-label="增大字号"
                disabled={paper.fontSize >= READER_FONT.max}
                onClick={() => paper.setFontSize(paper.fontSize + 1)}
                className="nv-tap nv-pressable flex flex-1 cursor-pointer items-center justify-center rounded-full border border-[var(--nv-rule-strong)] text-[var(--nv-ink)] disabled:opacity-35"
              >
                <Plus className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex items-center gap-3">
              <p className="nv-label w-10 shrink-0">纸张</p>
              <div className="grid min-w-0 flex-1 grid-cols-4 gap-2" role="radiogroup" aria-label="纸张">
                {NOVEL_PAPERS.map((p) => {
                  const on = paper.pref === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      data-paper-option={p.id}
                      onClick={() => paper.setPaper(p.id)}
                      className={cn(
                        'nv-tap nv-pressable flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border px-1 py-1.5 text-[12px]',
                        on
                          ? 'border-[var(--nv-accent)] text-[var(--nv-accent)]'
                          : 'border-[var(--nv-rule)] text-[var(--nv-ink-muted)]',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className="size-5 rounded-full border border-[var(--nv-rule-strong)]"
                        style={{ background: SWATCH[p.id] }}
                      />
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        <div className="flex items-stretch px-1">
          <BarButton label="上一章" disabled={index === 0} onClick={() => onIndex(index - 1)}>
            <ChevronLeft className="size-5" aria-hidden="true" />
          </BarButton>
          <BarButton label="目录" onClick={() => setToc(true)}>
            <ListOrdered className="size-5" aria-hidden="true" />
          </BarButton>
          <BarButton label="外观" active={look} onClick={() => setLook((v) => !v)}>
            <Type className="size-5" aria-hidden="true" />
          </BarButton>
          <BarButton label="下一章" disabled={last} onClick={() => onIndex(index + 1)}>
            <ChevronRight className="size-5" aria-hidden="true" />
          </BarButton>
        </div>
      </div>

      {/* ------------------------------------------ 原生选中文字后的入口 */}
      {onRewriteFrom && selected && !target && (
        <button
          type="button"
          data-selection-rewrite
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            setTarget({ kind: 'selection', span: selected });
            window.getSelection()?.removeAllRanges();
          }}
          className="nv-tap nv-pressable absolute bottom-[calc(env(safe-area-inset-bottom,0px)+76px)] left-1/2 flex -translate-x-1/2 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--nv-rule-strong)] bg-[var(--nv-paper-raised)] px-4 text-[14px] text-[var(--nv-ink)] shadow-[var(--nv-shadow)]"
        >
          <PenLine className="size-4" aria-hidden="true" /> 改写选中的 {countWords(selected.original)} 字
        </button>
      )}

      {target && onRewriteFrom && (
        <PassageSheet
          key={target.kind === 'para' ? `p${target.para}` : `s${target.span.start}-${target.span.end}`}
          initialInstruction={target.kind === 'para' && prefill ? prefill : undefined}
          book={book}
          index={index}
          target={target}
          busy={busy}
          onClose={() => {
            setTarget(null);
            setPrefill('');
          }}
          onRewriteFrom={(i, head, instruction) => {
            setTarget(null);
            setPick(false);
            onRewriteFrom(i, head, instruction);
          }}
        />
      )}

      {toc && (
        <NovelSheet label="目录" title={`目录 · ${book.chapters.length} 章`} onClose={() => setToc(false)}>
          <ul aria-label="章节目录" className="pb-1">
            {book.chapters.map((c, i) => (
              <li key={c.id ?? i} className="nv-row">
                <button
                  type="button"
                  data-toc-item={i}
                  aria-current={i === index ? 'true' : undefined}
                  onClick={() => {
                    setToc(false);
                    onIndex(i);
                  }}
                  className={cn(
                    'nv-tap flex w-full cursor-pointer items-center gap-3 py-2.5 text-left',
                    i === index ? 'text-[var(--nv-accent)]' : 'text-[var(--nv-ink)]',
                  )}
                >
                  <span className="w-7 shrink-0 text-right text-[13px] tabular-nums text-[var(--nv-ink-muted)]">{i + 1}</span>
                  <span className="nv-serif min-w-0 flex-1 truncate text-[15px]">{c.title || '未命名章节'}</span>
                  <span className="nv-meta shrink-0 tabular-nums">{c.wordCount.toLocaleString()} 字</span>
                </button>
              </li>
            ))}
          </ul>
        </NovelSheet>
      )}
    </div>,
    document.body,
  );
}
