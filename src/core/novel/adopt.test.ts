/** Batch 4, item 16 (评论区「采纳这条」): comment → 本章指示, pure text handling. */
import { describe, expect, it } from 'vitest';
import { ADOPT_COMMENT_MAX, INSTRUCTION_MAX, bookInstruction, commentAsInstruction, mergeInstruction } from './adopt.js';

describe('bookInstruction', () => {
  it("is '' for old books and malformed values", () => {
    expect(bookInstruction({})).toBe('');
    for (const bad of [null, 3, {}, []]) expect(bookInstruction({ draftInstruction: bad as never })).toBe('');
  });
  it('is one line, capped, and otherwise exactly what was typed (spaces kept while typing)', () => {
    expect(bookInstruction({ draftInstruction: '让两人见面 ' })).toBe('让两人见面 ');
    expect(bookInstruction({ draftInstruction: '甲\n乙' })).toBe('甲 乙');
    expect([...bookInstruction({ draftInstruction: '长'.repeat(INSTRUCTION_MAX + 50) })].length).toBe(INSTRUCTION_MAX);
  });
});

describe('commentAsInstruction', () => {
  it('collapses whitespace, trims, caps', () => {
    expect(commentAsInstruction('  希望下一章\n\n让周沉追上去  ')).toBe('希望下一章 让周沉追上去');
    expect([...commentAsInstruction('评'.repeat(999))].length).toBe(ADOPT_COMMENT_MAX);
    expect(commentAsInstruction(null)).toBe('');
  });
});

describe('mergeInstruction', () => {
  it('goes straight in when nothing is there', () => {
    expect(mergeInstruction('', '让周沉追上去', 'append')).toEqual({ text: '让周沉追上去', truncated: false });
    expect(mergeInstruction('   ', '让周沉追上去', 'append')).toEqual({ text: '让周沉追上去', truncated: false });
  });
  it('append keeps what is there and joins with a semicolon', () => {
    expect(mergeInstruction('让两人见面。', '让周沉追上去', 'append')).toEqual({ text: '让两人见面；让周沉追上去', truncated: false });
    expect(mergeInstruction('让两人见面', '让周沉追上去', 'append').text).toBe('让两人见面；让周沉追上去');
  });
  it('replace swaps', () => {
    expect(mergeInstruction('让两人见面', '让周沉追上去', 'replace')).toEqual({ text: '让周沉追上去', truncated: false });
  });
  it('an empty addition changes nothing', () => {
    expect(mergeInstruction('让两人见面', '   ', 'replace')).toEqual({ text: '让两人见面', truncated: false });
    expect(mergeInstruction('让两人见面', '', 'append')).toEqual({ text: '让两人见面', truncated: false });
  });
  it('says so when the result had to be cut', () => {
    const res = mergeInstruction('旧'.repeat(250), '新'.repeat(100), 'append');
    expect([...res.text].length).toBe(INSTRUCTION_MAX);
    expect(res.truncated).toBe(true);
    expect(res.text.startsWith('旧'.repeat(250))).toBe(true);
  });
});
