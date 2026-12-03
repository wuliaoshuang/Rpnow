import { describe, expect, it } from 'vitest';
import { compileQuery, findMatches, replaceAllIn, replaceOne } from './search.js';
import type { NovelChapter } from './types.js';

const ch = (title: string, content: string): NovelChapter => ({ title, content, summary: '', wordCount: [...content].length, comments: [] });

describe('findMatches', () => {
  const chapters = [ch('剑与雨', '他握着剑。剑很冷。'), ch('第二章', '没有那个字。'), ch('归来', '剑又回来了。')];

  it('finds every occurrence, title first, in reading order', () => {
    const m = findMatches(chapters, '剑');
    expect(m.map((x) => [x.chapter, x.where, x.at])).toEqual([
      [0, 'title', 0],
      [0, 'content', 3],
      [0, 'content', 5],
      [2, 'content', 0],
    ]);
  });

  it('is case-insensitive and understands regular expressions', () => {
    expect(findMatches([ch('t', 'Abc abc ABC')], 'abc')).toHaveLength(3);
    expect(findMatches([ch('t', '第1段 第22段')], '第\\d+段').map((x) => x.length)).toEqual([3, 4]);
  });

  it('gives context around the match', () => {
    const [m] = findMatches([ch('t', '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯')], '乙');
    expect(m!.context).toBe('…二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑…');
  });

  it('an empty query or empty matches give nothing (no endless list)', () => {
    expect(findMatches(chapters, '  ')).toEqual([]);
    expect(findMatches(chapters, 'x*')).toEqual([]);
  });

  it('an invalid pattern throws so the page can explain it', () => {
    expect(() => compileQuery('(')).toThrow();
  });
});

describe('replaceOne', () => {
  it('replaces only the occurrence the match points at', () => {
    const c = ch('剑', '他握着剑。剑很冷。');
    const matches = findMatches([c], '剑');
    const second = matches[2]!;
    const next = replaceOne(c, second, '剑', '刀');
    expect(next.content).toBe('他握着剑。刀很冷。');
    expect(next.title).toBe('剑');
    expect(next.wordCount).toBe(c.wordCount);
  });

  it('can replace inside the title', () => {
    const c = ch('剑与雨', '正文');
    const next = replaceOne(c, findMatches([c], '剑')[0]!, '剑', '刀');
    expect(next.title).toBe('刀与雨');
    expect(next.content).toBe('正文');
  });

  it('supports group references and updates the word count', () => {
    const c = ch('t', '第3段');
    const next = replaceOne(c, findMatches([c], '第(\\d)段')[0]!, '第(\\d)段', '第$1大段');
    expect(next.content).toBe('第3大段');
    expect(next.wordCount).toBe(4);
  });

  it('does nothing when the text under the match has changed', () => {
    const c = ch('t', '他握着剑。');
    const stale = { ...findMatches([c], '剑')[0]!, at: 0 };
    expect(replaceOne(c, stale, '剑', '刀')).toBe(c);
  });
});

describe('replaceAllIn', () => {
  it('replaces in the title and the body', () => {
    const next = replaceAllIn(ch('剑与雨', '他握着剑。剑很冷。'), '剑', '刀');
    expect(next.title).toBe('刀与雨');
    expect(next.content).toBe('他握着刀。刀很冷。');
  });

  it('returns the same object when nothing matches', () => {
    const c = ch('a', 'b');
    expect(replaceAllIn(c, '剑', '刀')).toBe(c);
  });

  it('an empty replacement deletes the text and the word count follows', () => {
    const next = replaceAllIn(ch('t', '他握着剑。'), '剑', '');
    expect(next.content).toBe('他握着。');
    expect(next.wordCount).toBe(4);
  });

  it('splits the context around the hit so the page can highlight it', () => {
    const [m] = findMatches([{ title: '雨', content: '一二三四五六七八九十甲乙丙丁\n剑柄\n子丑寅卯辰巳午未申酉戌亥' }], '剑柄');
    expect(m?.parts).toEqual(['…六七八九十甲乙丙丁 ', '剑柄', ' 子丑寅卯辰巳午未申…']);
    expect(m?.context).toBe(m?.parts.join(''));
  });
});
