/**
 * Batch 4, item 11: the "后面可能对不上" marker (pure code) and the 顺一遍
 * request / reply handling.
 */
import { describe, expect, it } from 'vitest';
import {
  SMOOTH_SHORT_RATIO,
  bookMismatch,
  buildSmoothContext,
  cleanSmoothReply,
  dismissMismatch,
  ensureChapterIds,
  noteChapterChange,
  resolvePending,
  smoothVerdict,
} from './mismatch.js';
import { SUMMARY_SEPARATOR, type NovelBook, type NovelChapter } from './types.js';
import { persistentBook } from './history.js';

const ch = (id: string | undefined, title: string, content: string, extra: Partial<NovelChapter> = {}): NovelChapter => ({
  ...(id ? { id } : {}),
  title,
  content,
  summary: '',
  wordCount: [...content].length,
  comments: [],
  ...extra,
});
const book = (chapters: NovelChapter[], extra: Partial<NovelBook> = {}): NovelBook => ({
  id: 'b1',
  title: '雨季',
  worldView: '',
  negativePrompt: '',
  isAdultMode: false,
  characters: [],
  chapters,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});
const four = () => book([ch('c1', '一', '甲'), ch('c2', '二', '乙'), ch('c3', '三', '丙'), ch('c4', '四', '丁')]);
const edit = (b: NovelBook, id: string, content: string): NovelBook => ({ ...b, chapters: b.chapters.map((c) => (c.id === id ? { ...c, content } : c)) });

describe('noteChapterChange', () => {
  it('marks the later chapters when a middle chapter reads differently', () => {
    const before = four();
    const after = noteChapterChange(before, edit(before, 'c2', '乙改'), 'c2', 100);
    const info = bookMismatch(after)!;
    expect(info.index).toBe(1);
    expect(info.pending).toEqual([2, 3]);
    expect(info.mark).toEqual({ chapterId: 'c2', at: 100, pending: ['c3', 'c4'] });
  });
  it('does nothing for the last chapter, an unchanged text, or a title-only change', () => {
    const before = four();
    const last = edit(before, 'c4', '丁改');
    expect(noteChapterChange(before, last, 'c4', 1)).toBe(last);
    expect(noteChapterChange(before, before, 'c2', 1)).toBe(before);
    const titled = { ...before, chapters: before.chapters.map((c) => (c.id === 'c2' ? { ...c, title: '新题' } : c)) };
    expect(noteChapterChange(before, titled, 'c2', 1)).toBe(titled);
    expect(bookMismatch(titled)).toBeNull();
  });
  it('keeps the earliest changed chapter and widens the pending set', () => {
    const b0 = four();
    const b1 = noteChapterChange(b0, edit(b0, 'c3', '丙改'), 'c3', 10);
    expect(bookMismatch(b1)?.pending).toEqual([3]);
    // an earlier chapter changes afterwards → it becomes the named one
    const b2 = noteChapterChange(b1, edit(b1, 'c1', '甲改'), 'c1', 20);
    expect(bookMismatch(b2)?.index).toBe(0);
    expect(bookMismatch(b2)?.mark.at).toBe(20);
    expect(bookMismatch(b2)?.pending).toEqual([1, 2, 3]);
    // a later (pending) chapter changes afterwards → the earlier one stays named, and the edited chapter stays pending
    const b3 = noteChapterChange(b2, edit(b2, 'c2', '乙改'), 'c2', 30);
    expect(bookMismatch(b3)?.index).toBe(0);
    expect(bookMismatch(b3)?.mark.at).toBe(20);
    expect(bookMismatch(b3)?.pending).toEqual([1, 2, 3]);
  });
  it('gives old chapters without ids one, so the marker can point at them', () => {
    let n = 0;
    const before = book([ch('c1', '一', '甲'), ch(undefined, '二', '乙'), ch(undefined, '三', '丙')]);
    const after = noteChapterChange(before, edit(before, 'c1', '甲改'), 'c1', 5, () => `gen${++n}`);
    expect(after.chapters.map((c) => c.id)).toEqual(['c1', 'gen1', 'gen2']);
    expect(bookMismatch(after)?.pending).toEqual([1, 2]);
  });
});

describe('when the marker clears', () => {
  const marked = () => {
    const b = four();
    return noteChapterChange(b, edit(b, 'c1', '甲改'), 'c1', 1);
  };
  it('不用管 drops it', () => {
    const b = dismissMismatch(marked());
    expect(b.mismatch).toBeUndefined();
    expect('mismatch' in b).toBe(false);
    const clean = four();
    expect(dismissMismatch(clean)).toBe(clean);
  });
  it('one chapter at a time; gone with the last one', () => {
    let b = resolvePending(marked(), 'c2');
    expect(bookMismatch(b)?.pending).toEqual([2, 3]);
    b = resolvePending(b, 'c3');
    b = resolvePending(b, 'c4');
    expect(b.mismatch).toBeUndefined();
  });
  it('reads as none when the changed chapter or every pending chapter is gone', () => {
    const b = marked();
    expect(bookMismatch({ ...b, chapters: b.chapters.filter((c) => c.id !== 'c1') })).toBeNull();
    expect(bookMismatch({ ...b, chapters: b.chapters.slice(0, 1) })).toBeNull();
    // a deleted pending chapter just leaves the count
    expect(bookMismatch({ ...b, chapters: b.chapters.filter((c) => c.id !== 'c3') })?.pending).toEqual([1, 2]);
  });
  it('chapters written after the change are not pending', () => {
    const b = marked();
    const grown = { ...b, chapters: [...b.chapters, ch('c5', '五', '戊')] };
    expect(bookMismatch(grown)?.pending).toEqual([1, 2, 3]);
  });
  it('malformed stored markers read as none; old books have none', () => {
    expect(bookMismatch(four())).toBeNull();
    for (const bad of [null, 'x', 3, [], {}, { chapterId: 'c1' }, { chapterId: '', pending: ['c2'] }, { chapterId: 'c1', pending: [1, null] }]) {
      expect(bookMismatch({ ...four(), mismatch: bad as never })).toBeNull();
    }
  });
  it('travels with the persistent book shape', () => {
    const p = JSON.parse(JSON.stringify(persistentBook(marked()))) as NovelBook;
    expect(bookMismatch(p)?.pending).toEqual([1, 2, 3]);
  });
});

describe('ensureChapterIds', () => {
  it('returns the same book when nothing is missing', () => {
    const b = four();
    expect(ensureChapterIds(b)).toBe(b);
  });
});

describe('顺一遍 request', () => {
  it('sends the changed chapter in full (flagged), the chapter to adjust, and asks for minimal changes without a title', () => {
    const b = book([
      ch('c1', '一', '第一章全文', { summary: '第一章摘要' }),
      ch('c2', '二', '第二章新全文', { summary: '第二章旧摘要' }),
      ch('c3', '三', '第三章全文', { summary: '第三章摘要' }),
      ch('c4', '四', '第四章全文', { summary: '第四章摘要' }),
      ch('c5', '五', '第五章全文', { summary: '第五章摘要' }),
      ch('c6', '六', '第六章全文'),
    ]);
    const ctx = buildSmoothContext(b, 5, 1);
    expect(ctx.user).toContain('第二章新全文');
    expect(ctx.user).toContain('（刚改过，以它为准）');
    expect(ctx.user).not.toContain('第二章旧摘要');
    // an early chapter that did not change goes as its summary
    expect(ctx.user).toContain('第一章摘要');
    expect(ctx.user).not.toContain('第一章全文');
    expect(ctx.user).toContain('（要顺一遍的这一章）】\n第六章全文');
    expect(ctx.user).toContain('只做最小的改动');
    expect(ctx.user).toContain('不要输出标题');
    expect(ctx.user).toContain('第 2 章的内容改过了，第 6 章');
  });
});

describe('顺一遍 reply', () => {
  it('cleans fences, an added summary and a repeated title', () => {
    expect(cleanSmoothReply('```\n正文一\n正文二\n```', { title: '三' })).toBe('正文一\n正文二');
    expect(cleanSmoothReply(`正文${SUMMARY_SEPARATOR}摘要`, { title: '三' })).toBe('正文');
    expect(cleanSmoothReply('第 3 章 夜雨\n正文', { title: '夜雨' })).toBe('正文');
    expect(cleanSmoothReply('# 夜雨\n正文', { title: '夜雨' })).toBe('正文');
    expect(cleanSmoothReply('夜雨', { title: '夜雨' })).toBe('夜雨');
    expect(cleanSmoothReply(null, { title: 'x' })).toBe('');
    expect(cleanSmoothReply(42, { title: 'x' })).toBe('');
  });
  it('verdicts: empty / same / short / changed', () => {
    const original = '她推开门。\n\n雨还在下。'.repeat(10);
    expect(smoothVerdict(original, '   ')).toBe('empty');
    expect(smoothVerdict(original, original.replace(/\n\n/g, '\n'))).toBe('same');
    expect(smoothVerdict(original, original.slice(0, Math.floor(original.length * (SMOOTH_SHORT_RATIO - 0.2))))).toBe('short');
    expect(smoothVerdict(original, original.replace('雨还在下', '雨已经停了'))).toBe('changed');
  });
});
