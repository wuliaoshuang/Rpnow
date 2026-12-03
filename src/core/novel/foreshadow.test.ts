/**
 * Batch 4, item 14 (伏笔本): the list, what a writing request carries, the
 * reminder rule, proposals from the model, and export / import.
 */
import { describe, expect, it } from 'vitest';
import {
  FORESHADOW_FIND_ASK,
  FORESHADOW_HEADING,
  FORESHADOW_LIMITS,
  addForeshadows,
  bookForeshadows,
  buildForeshadowFindContext,
  editForeshadow,
  exportForeshadowLines,
  foreshadowBlock,
  foreshadowReminder,
  foreshadowStats,
  foreshadowsToSend,
  openForeshadows,
  parseForeshadowLines,
  parseForeshadowProposals,
  plantForeshadow,
  removeForeshadow,
  reopenForeshadow,
  resolveForeshadow,
  type Foreshadow,
} from './foreshadow.js';
import { buildNovelContext, exportBookMd, exportBookTxt, parseBookTxt, type NovelBook, type NovelChapter } from './types.js';
import { persistentBook } from './history.js';

const ch = (id: string, title: string, content: string, extra: Partial<NovelChapter> = {}): NovelChapter => ({
  id,
  title,
  content,
  summary: '',
  wordCount: [...content].length,
  comments: [],
  ...extra,
});
const book = (extra: Partial<NovelBook> = {}): NovelBook => ({
  id: 'b1',
  title: '雨季',
  worldView: '南方小城',
  negativePrompt: '',
  isAdultMode: false,
  characters: [],
  chapters: [ch('c1', '初见', '第一章正文。'), ch('c2', '告别', '第二章正文。'), ch('c3', '归来', '第三章正文。')],
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});
let seq = 0;
const id = () => `f${++seq}`;

describe('the list', () => {
  it('add: cleans, caps length, skips empties and duplicates, records the chapter', () => {
    const list = addForeshadows([], ['  那封没拆的信\n在口袋里 ', '', '那封没拆的信 在口袋里', '长'.repeat(500)], 'c1', id);
    expect(list.map((f) => f.text)).toEqual(['那封没拆的信 在口袋里', '长'.repeat(FORESHADOW_LIMITS.chars)]);
    expect(list.every((f) => f.plantedIn === 'c1' && !f.resolved)).toBe(true);
    expect(addForeshadows(list, ['没标章节'], undefined, id).at(-1)).not.toHaveProperty('plantedIn');
  });
  it('add stops at the cap', () => {
    const many = addForeshadows([], Array.from({ length: FORESHADOW_LIMITS.max + 10 }, (_, i) => `伏笔${i}`), undefined, id);
    expect(many.length).toBe(FORESHADOW_LIMITS.max);
  });
  it('edit / remove / plant / resolve / reopen', () => {
    let list: Foreshadow[] = [{ id: 'a', text: '信' }, { id: 'b', text: '钥匙', plantedIn: 'c1' }];
    list = editForeshadow(list, 'a', '  那封信 ');
    expect(list[0]?.text).toBe('那封信');
    expect(editForeshadow(list, 'a', '   ')[0]?.text).toBe('那封信');
    list = plantForeshadow(list, 'a', 'c2');
    expect(list[0]?.plantedIn).toBe('c2');
    expect(plantForeshadow(list, 'a', undefined)[0]).not.toHaveProperty('plantedIn');
    list = resolveForeshadow(list, 'b', 'c3');
    expect(list[1]).toEqual({ id: 'b', text: '钥匙', plantedIn: 'c1', resolved: true, resolvedIn: 'c3' });
    expect(resolveForeshadow(list, 'b')[1]).toEqual({ id: 'b', text: '钥匙', plantedIn: 'c1', resolved: true });
    expect(openForeshadows(list).map((f) => f.id)).toEqual(['a']);
    list = reopenForeshadow(list, 'b');
    expect(list[1]).toEqual({ id: 'b', text: '钥匙', plantedIn: 'c1' });
    expect(removeForeshadow(list, 'a').map((f) => f.id)).toEqual(['b']);
  });
  it('is read defensively; old books have none', () => {
    expect(bookForeshadows(book())).toEqual([]);
    expect(bookForeshadows({ foreshadows: 'x' as never })).toEqual([]);
    const got = bookForeshadows({
      foreshadows: [null, 1, { id: '', text: 'x' }, { id: 'a', text: '  ' }, { id: 'a', text: '信', resolvedIn: 'c2' }, { id: 'a', text: '重复' }, { id: 'b', text: '钥匙', resolved: true, resolvedIn: 'c3', plantedIn: 5 }] as never,
    });
    expect(got).toEqual([
      { id: 'a', text: '信' },
      { id: 'b', text: '钥匙', resolved: true, resolvedIn: 'c3' },
    ]);
  });
  it('stats', () => {
    const list = addForeshadows([], Array.from({ length: 15 }, (_, i) => `伏笔${i}`), undefined, id);
    const some = resolveForeshadow(list, list[0]!.id);
    expect(foreshadowStats(some)).toEqual({ open: 14, resolved: 1, sent: FORESHADOW_LIMITS.sendMax });
    expect(foreshadowStats([])).toEqual({ open: 0, resolved: 0, sent: 0 });
  });
});

describe('what a writing request carries', () => {
  const list: Foreshadow[] = [
    { id: 'a', text: '那封没拆的信', plantedIn: 'c1' },
    { id: 'b', text: '已经收掉的钥匙', plantedIn: 'c1', resolved: true, resolvedIn: 'c2' },
    { id: 'c', text: '第三章才埋的伤疤', plantedIn: 'c3' },
    { id: 'd', text: '没标章节的传言' },
  ];
  it('open ones only, in order, capped', () => {
    expect(foreshadowsToSend(list).map((f) => f.id)).toEqual(['a', 'c', 'd']);
    const many = addForeshadows([], Array.from({ length: 30 }, (_, i) => `伏笔${i}`), undefined, id);
    expect(foreshadowsToSend(many).length).toBe(FORESHADOW_LIMITS.sendMax);
  });
  it('not the ones planted in a chapter after the one being (re)written', () => {
    expect(foreshadowsToSend(list, ['c3']).map((f) => f.id)).toEqual(['a', 'd']);
  });
  it('the block is labelled, numbered, counted, and empty when nothing is open', () => {
    const block = foreshadowBlock({ foreshadows: list }, (cid) => ({ c1: 1, c2: 2, c3: 3 })[cid] ?? 0);
    expect(block.startsWith(`${FORESHADOW_HEADING}（共 3 条`)).toBe(true);
    expect(block).toContain('1. 那封没拆的信（第 1 章埋下）');
    expect(block).toContain('3. 没标章节的传言');
    expect(block).not.toContain('已经收掉的钥匙');
    expect(foreshadowBlock({ foreshadows: [list[1]!] }, () => 0)).toBe('');
    expect(foreshadowBlock({}, () => 0)).toBe('');
  });
  it('buildNovelContext sends open items and never resolved ones; old books send no block', () => {
    const withList = buildNovelContext(book({ foreshadows: list }), { wordCount: 1000 });
    expect(withList.user).toContain(FORESHADOW_HEADING);
    expect(withList.user).toContain('那封没拆的信（第 1 章埋下）');
    expect(withList.user).not.toContain('已经收掉的钥匙');
    expect(buildNovelContext(book(), { wordCount: 1000 }).user).not.toContain(FORESHADOW_HEADING);
    expect(buildNovelContext(book({ foreshadows: [list[1]!] }), { wordCount: 1000 }).user).not.toContain(FORESHADOW_HEADING);
  });
  it('rewriting an earlier chapter leaves out what was planted later', () => {
    const b = book({ foreshadows: list });
    const ctx = buildNovelContext({ ...b, chapters: b.chapters.slice(0, 1) }, { wordCount: 1000, laterChapterIds: ['c3'], chapterNumberOf: (cid) => b.chapters.findIndex((c) => c.id === cid) + 1 });
    expect(ctx.user).toContain('那封没拆的信');
    expect(ctx.user).not.toContain('第三章才埋的伤疤');
  });
});

describe('reminder rule', () => {
  const open: Foreshadow[] = [{ id: 'a', text: '信' }];
  it('nothing open → no reminder, whatever the progress', () => {
    expect(foreshadowReminder(book({ wordGoal: 1 }))).toBeNull();
    expect(foreshadowReminder(book({ wordGoal: 1, foreshadows: [{ id: 'a', text: '信', resolved: true }] }))).toBeNull();
  });
  it('word goal reached to 80%', () => {
    const total = 18; // 3 chapters × 6 chars
    expect(foreshadowReminder(book({ foreshadows: open, wordGoal: Math.round(total / 0.5) }))).toBeNull();
    const near = foreshadowReminder(book({ foreshadows: open, wordGoal: Math.floor(total / 0.8) }));
    expect(near).toMatchObject({ open: 1, why: 'goal' });
    expect(foreshadowReminder(book({ foreshadows: open, wordGoal: 10 }))?.percent).toBe(100);
  });
  it('chapter plans all used', () => {
    expect(foreshadowReminder(book({ foreshadows: open }))).toBeNull();
    expect(foreshadowReminder(book({ foreshadows: open, plans: [{ id: 'p', text: 'x', done: false }] }))).toBeNull();
    expect(foreshadowReminder(book({ foreshadows: open, plans: [{ id: 'p', text: 'x', done: true }] }))).toEqual({ open: 1, why: 'plans' });
  });
});

describe('从这一章找伏笔', () => {
  it('request: the chapter, what is already listed, and the ask', () => {
    const ctx = buildForeshadowFindContext(book({ foreshadows: [{ id: 'a', text: '那封没拆的信' }] }), 1);
    expect(ctx.user).toContain('【第 2 章 告别】\n第二章正文。');
    expect(ctx.user).toContain('- 那封没拆的信');
    expect(ctx.user).toContain(FORESHADOW_FIND_ASK);
    expect(ctx.user).toContain('现在不要写正文');
  });
  it('reply: list in any reasonable shape, without what is already there, capped', () => {
    const existing: Foreshadow[] = [{ id: 'a', text: '那封没拆的信' }];
    expect(parseForeshadowProposals('["那封没拆的信","周沉手上的旧伤"]', existing)).toEqual(['周沉手上的旧伤']);
    expect(parseForeshadowProposals('```json\n["甲","乙"]\n```')).toEqual(['甲', '乙']);
    expect(parseForeshadowProposals('1. 甲\n2. 乙')).toEqual(['甲', '乙']);
    expect(parseForeshadowProposals(JSON.stringify(Array.from({ length: 20 }, (_, i) => `伏笔${i}`))).length).toBe(FORESHADOW_LIMITS.proposeMax);
  });
  it('bad replies give nothing and never throw', () => {
    for (const bad of [null, undefined, 3, '', '[]', '{}']) expect(parseForeshadowProposals(bad)).toEqual([]);
  });
});

describe('export / import', () => {
  const list: Foreshadow[] = [
    { id: 'a', text: '那封没拆的信', plantedIn: 'c1' },
    { id: 'b', text: '钥匙（铜的）', plantedIn: 'c1', resolved: true, resolvedIn: 'c3' },
    { id: 'c', text: '没标章节的传言' },
    { id: 'd', text: '收了但没标章节', resolved: true },
  ];
  it('lines', () => {
    expect(exportForeshadowLines(book({ foreshadows: list }))).toEqual([
      '- [未收] 那封没拆的信（埋于第 1 章）',
      '- [已收] 钥匙（铜的）（埋于第 1 章；收于第 3 章）',
      '- [未收] 没标章节的传言',
      '- [已收] 收了但没标章节',
    ]);
  });
  it('lines parse back, with chapter links by number', () => {
    const lines = exportForeshadowLines(book({ foreshadows: list }));
    const back = parseForeshadowLines([...lines, '乱七八糟的一行', '- [未收]   '], (n) => `ch_${n}`, 'x');
    expect(back).toEqual([
      { id: 'fs_x_0', text: '那封没拆的信', plantedIn: 'ch_1' },
      { id: 'fs_x_1', text: '钥匙（铜的）', plantedIn: 'ch_1', resolved: true, resolvedIn: 'ch_3' },
      { id: 'fs_x_2', text: '没标章节的传言' },
      { id: 'fs_x_3', text: '收了但没标章节', resolved: true },
    ]);
  });
  it('TXT round trip keeps text, status and chapter links', () => {
    const b = book({ foreshadows: list });
    const txt = exportBookTxt(b);
    expect(txt).toContain('伏笔本');
    const back = parseBookTxt(txt, 'imp');
    expect(back.chapters.map((c) => c.content)).toEqual(b.chapters.map((c) => c.content));
    const got = bookForeshadows(back);
    expect(got.map((f) => [f.text, !!f.resolved])).toEqual(list.map((f) => [f.text, !!f.resolved]));
    const no = (cid: string | undefined) => (cid ? back.chapters.findIndex((c) => c.id === cid) + 1 : 0);
    expect(got.map((f) => [no(f.plantedIn), no(f.resolvedIn)])).toEqual([
      [1, 0],
      [1, 3],
      [0, 0],
      [0, 0],
    ]);
  });
  it('a book without foreshadowing exports exactly as before and imports with none', () => {
    const b = book();
    const txt = exportBookTxt(b);
    expect(txt).not.toContain('伏笔本');
    expect(exportBookMd(b)).not.toContain('伏笔本');
    const back = parseBookTxt(txt, 'imp');
    expect(back.foreshadows).toBeUndefined();
    expect(back.chapters.every((c) => c.id === undefined)).toBe(true);
  });
  it('MD export lists them', () => {
    const md = exportBookMd(book({ foreshadows: list }));
    expect(md).toContain('## 伏笔本');
    expect(md).toContain('[未收] 那封没拆的信');
  });
  it('a chapter whose text looks like the section heading does not get cut', () => {
    const b = book({ chapters: [ch('c1', '初见', '他在本子上写下：伏笔本。然后合上。')] });
    const back = parseBookTxt(exportBookTxt(b), 'imp');
    expect(back.chapters[0]?.content).toBe('他在本子上写下：伏笔本。然后合上。');
  });
  it('travels with the persistent book shape', () => {
    const p = JSON.parse(JSON.stringify(persistentBook(book({ foreshadows: list })))) as NovelBook;
    expect(bookForeshadows(p).length).toBe(4);
  });
});
