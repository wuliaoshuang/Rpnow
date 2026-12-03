/**
 * Batch 4, item 10 (续写分支): candidates of the last chapter, keeping one,
 * and what the writing request is told about the versions that exist.
 */
import { describe, expect, it } from 'vitest';
import {
  ALT_LIMITS,
  CURRENT_CANDIDATE,
  addAlt,
  avoidVersions,
  canAddAlt,
  candidatesOf,
  chapterAlts,
  keepCandidate,
  liveAlts,
  undecidedCount,
} from './alts.js';
import { buildNovelContext, type NovelBook, type NovelChapter } from './types.js';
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
const book = (chapters: NovelChapter[]): NovelBook => ({
  id: 'b1',
  title: '雨季',
  worldView: '',
  negativePrompt: '',
  isAdultMode: false,
  characters: [],
  chapters,
  createdAt: 1,
  updatedAt: 1,
});
const alt = (id: string, content: string, extra: Record<string, unknown> = {}) => ({ id, title: `路${id}`, content, summary: '', at: 5, ...extra });

describe('chapterAlts (defensive read)', () => {
  it('is empty for old chapters and malformed data', () => {
    expect(chapterAlts(ch('a', 't', 'x'))).toEqual([]);
    expect(chapterAlts(undefined)).toEqual([]);
    expect(chapterAlts({ alts: 'nope' as never })).toEqual([]);
    expect(chapterAlts({ alts: [null, 3, { id: '' }, { id: 'x' }, { id: 'y', content: '   ' }] as never })).toEqual([]);
  });
  it('drops duplicates, the reserved id, and anything over the cap', () => {
    const raw = [alt('a', '甲'), alt('a', '重复'), alt(CURRENT_CANDIDATE, '占位'), alt('b', '乙'), alt('c', '丙')];
    const got = chapterAlts({ alts: raw as never });
    expect(got.map((a) => a.id)).toEqual(['a', 'b']);
    expect(got.length).toBe(ALT_LIMITS.max - 1);
    expect(got[0]?.wordCount).toBe(1);
  });
});

describe('addAlt', () => {
  it('adds to the last chapter only and never touches the chapter itself', () => {
    const b = book([ch('c1', '一', '第一章正文'), ch('c2', '二', '第二章正文')]);
    const next = addAlt(b, 'c2', alt('a1', '另一条路'));
    expect(next.chapters[1]?.content).toBe('第二章正文');
    expect(next.chapters[1]?.alts?.map((a) => a.id)).toEqual(['a1']);
    expect(undecidedCount(next)).toBe(2);
    expect(liveAlts(next)?.index).toBe(1);
    // not the last chapter → unchanged
    expect(addAlt(b, 'c1', alt('a1', '另一条路'))).toBe(b);
    // empty content → unchanged
    expect(addAlt(b, 'c2', alt('a1', '  '))).toBe(b);
  });
  it('respects the cap (chapter itself counts)', () => {
    let b = book([ch('c1', '一', '正文')]);
    b = addAlt(b, 'c1', alt('a1', '路一'));
    b = addAlt(b, 'c1', alt('a2', '路二'));
    expect(undecidedCount(b)).toBe(ALT_LIMITS.max);
    expect(canAddAlt(b)).toBe(false);
    expect(addAlt(b, 'c1', alt('a3', '路三'))).toBe(b);
  });
  it('needs a chapter with text and an id', () => {
    expect(canAddAlt(book([]))).toBe(false);
    expect(canAddAlt(book([ch('c1', '一', '')]))).toBe(false);
    const noId = book([ch(undefined, '一', '正文')]);
    expect(addAlt(noId, 'c1', alt('a1', '路'))).toBe(noId);
  });
  it('only the last chapter has live alternatives', () => {
    const withAlt = addAlt(book([ch('c1', '一', '正文')]), 'c1', alt('a1', '路'));
    const grown = { ...withAlt, chapters: [...withAlt.chapters, ch('c2', '二', '后来')] };
    expect(liveAlts(grown)).toBeNull();
    expect(undecidedCount(grown)).toBe(0);
  });
});

describe('keepCandidate', () => {
  const base = () => {
    let b = book([ch('c1', '一', '第一章'), ch('c2', '原题', '原来的正文', { summary: '原摘要', comments: [{ username: 'u', content: 'c', location: '', likes: 0, time: '', level: 1, replies: [] }] })]);
    b = addAlt(b, 'c2', alt('a1', '第二条路', { summary: '摘要二' }));
    b = addAlt(b, 'c2', alt('a2', '第三条路', { partial: true }));
    return b;
  };
  it('keeping the chapter itself only clears the alternatives and returns the others', () => {
    const res = keepCandidate(base(), 'c2', CURRENT_CANDIDATE)!;
    expect(res.book.chapters[1]?.content).toBe('原来的正文');
    expect(res.book.chapters[1]?.alts).toBeUndefined();
    expect(res.discarded.map((d) => d.content)).toEqual(['第二条路', '第三条路']);
    expect(res.discarded[1]?.partial).toBe(true);
    expect(res.discarded.every((d) => d.id === 'c2')).toBe(true);
  });
  it('keeping another candidate swaps title, text and summary, keeps the id and comments', () => {
    const res = keepCandidate(base(), 'c2', 'a1')!;
    const kept = res.book.chapters[1]!;
    expect(kept.id).toBe('c2');
    expect(kept.title).toBe('路a1');
    expect(kept.content).toBe('第二条路');
    expect(kept.summary).toBe('摘要二');
    expect(kept.wordCount).toBe(4);
    expect(kept.alts).toBeUndefined();
    expect(kept.comments.length).toBe(1);
    expect(res.discarded.map((d) => d.content)).toEqual(['原来的正文', '第三条路']);
    expect(res.discarded[0]?.title).toBe('原题');
    expect(res.book.chapters[0]?.content).toBe('第一章');
  });
  it('an unfinished candidate stays marked unfinished when kept', () => {
    expect(keepCandidate(base(), 'c2', 'a2')!.book.chapters[1]?.partial).toBe(true);
    expect(keepCandidate(base(), 'c2', 'a1')!.book.chapters[1]?.partial).toBeUndefined();
  });
  it('returns null (change nothing) for an unknown candidate, another chapter, or nothing to decide', () => {
    expect(keepCandidate(base(), 'c2', 'zzz')).toBeNull();
    expect(keepCandidate(base(), 'c1', CURRENT_CANDIDATE)).toBeNull();
    expect(keepCandidate(book([ch('c1', '一', '正文')]), 'c1', CURRENT_CANDIDATE)).toBeNull();
  });
});

describe('what the request and the stores see', () => {
  it('candidatesOf lists the chapter first', () => {
    const b = addAlt(book([ch('c1', '一', '正文')]), 'c1', alt('a1', '路'));
    expect(candidatesOf(b.chapters[0]!).map((c) => c.id)).toEqual([CURRENT_CANDIDATE, 'a1']);
  });
  it('avoidVersions prefers the summary and caps long text', () => {
    const long = '长'.repeat(ALT_LIMITS.avoidChars + 50);
    const b = addAlt(book([ch('c1', '一', long, { summary: '她上了船' })]), 'c1', alt('a1', long));
    const got = avoidVersions(b.chapters[0]!);
    expect(got[0]).toBe('她上了船');
    expect([...got[1]!].length).toBe(ALT_LIMITS.avoidChars + 2);
    expect(got[1]!.endsWith('……')).toBe(true);
  });
  it('the versions go into the writing request under their own heading, and only when given', () => {
    const b = book([ch('c1', '一', '第一章')]);
    const plain = buildNovelContext(b, { wordCount: 1000 });
    expect(plain.user).not.toContain('已经写过的版本');
    const withAvoid = buildNovelContext(b, { wordCount: 1000, avoidVersions: ['她上了船', '  ', '她没上船'] });
    expect(withAvoid.user).toContain('【这一章已经写过的版本');
    expect(withAvoid.user).toContain('版本 1：她上了船');
    expect(withAvoid.user).toContain('版本 2：她没上船');
  });
  it('alternatives survive the persistent (history / backup) shape', () => {
    const b = addAlt(book([ch('c1', '一', '正文', { showComments: true })]), 'c1', alt('a1', '路'));
    const p = persistentBook(b);
    expect(p.chapters[0]?.alts?.[0]?.content).toBe('路');
    expect(JSON.parse(JSON.stringify(p)).chapters[0].alts[0].id).toBe('a1');
  });
});
