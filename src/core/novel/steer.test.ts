/**
 * Batch 3 steering data: plans, rules, per-chapter options, how they go into
 * the writing request, and backward compatibility of books without them.
 */
import { describe, expect, it } from 'vitest';
import {
  STEER_LIMITS,
  activeRules,
  addPlans,
  addRule,
  bookOptions,
  bookPlans,
  bookRules,
  cleanLine,
  consumePlan,
  editPlan,
  editRule,
  hasOptions,
  missingCast,
  moveItem,
  movePlan,
  nextPlan,
  optionsLines,
  optionsSummary,
  planForChapter,
  removePlan,
  removeRule,
  reopenPlan,
  resolveOptions,
  rulesBlock,
  rulesStats,
  toggleRule,
  type NovelPlan,
  type NovelRule,
} from './steer.js';
import { buildNovelContext, exportBookMd, exportBookTxt, newBook, parseBookTxt, type NovelBook, type NovelChapter } from './types.js';
import { persistentBook } from './history.js';

const ch = (title: string, content: string, extra: Partial<NovelChapter> = {}): NovelChapter => ({
  title,
  content,
  summary: '',
  wordCount: [...content].length,
  comments: [],
  ...extra,
});
let seq = 0;
const id = () => `id${++seq}`;
const people = [
  { id: 'c1', name: '林晚', role: '主角', desc: '话少' },
  { id: 'c2', name: '周沉', desc: '船工' },
  { id: 'c3', name: '', desc: '没名字的不算' },
];
const oldBook = (): NovelBook => ({
  // A book exactly as batch 1/2 (and earlier) stored it: none of the new fields.
  id: 'b1',
  title: '雨季',
  worldView: '南方小城',
  negativePrompt: '',
  isAdultMode: false,
  characters: people.slice(0, 2),
  chapters: [ch('第一章', '雨一直下。')],
  createdAt: 1,
  updatedAt: 1,
});

describe('cleanLine', () => {
  it('collapses line breaks, trims and caps by character', () => {
    expect(cleanLine('  a\n\n b\t c  ', 50)).toBe('a b c');
    expect([...cleanLine('😀'.repeat(10), 4)].length).toBe(4);
    expect(cleanLine(undefined, 5)).toBe('');
    expect(cleanLine(42, 5)).toBe('');
  });
});

describe('plans', () => {
  it('add / edit / remove', () => {
    let plans = addPlans([], ['  第一条\n换行 ', '', '第二条'], id);
    expect(plans.map((p) => p.text)).toEqual(['第一条 换行', '第二条']);
    plans = editPlan(plans, plans[0]!.id, '改过的');
    expect(plans[0]!.text).toBe('改过的');
    expect(editPlan(plans, plans[0]!.id, '   ')).toEqual(plans); // empty edit changes nothing
    expect(removePlan(plans, plans[0]!.id).map((p) => p.text)).toEqual(['第二条']);
  });

  it('caps the number of plans and the length of one', () => {
    const many = addPlans([], Array.from({ length: STEER_LIMITS.maxPlans + 20 }, (_, i) => `p${i}`), id);
    expect(many.length).toBe(STEER_LIMITS.maxPlans);
    const long = addPlans([], ['字'.repeat(STEER_LIMITS.planChars + 50)], id);
    expect([...long[0]!.text].length).toBe(STEER_LIMITS.planChars);
  });

  it('reorders with up / down and ignores out-of-range moves', () => {
    const plans: NovelPlan[] = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }];
    expect(moveItem(plans, 'b', -1).map((p) => p.id)).toEqual(['b', 'a', 'c']);
    expect(moveItem(plans, 'b', 1).map((p) => p.id)).toEqual(['a', 'c', 'b']);
    expect(moveItem(plans, 'a', -1).map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(moveItem(plans, 'zz', 1).map((p) => p.id)).toEqual(['a', 'b', 'c']);
  });

  it('movePlan steps over used plans', () => {
    const plans: NovelPlan[] = [{ id: 'a', text: 'A' }, { id: 'u', text: 'U', done: true }, { id: 'b', text: 'B' }];
    expect(movePlan(plans, 'b', -1).map((p) => p.id)).toEqual(['b', 'u', 'a']);
    expect(movePlan(plans, 'a', -1).map((p) => p.id)).toEqual(['a', 'u', 'b']);
    expect(movePlan(plans, 'b', 1).map((p) => p.id)).toEqual(['a', 'u', 'b']);
  });

  it('next plan: the marked one, else the first unused', () => {
    const plans: NovelPlan[] = [{ id: 'a', text: 'A', done: true }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }];
    expect(nextPlan(plans)?.id).toBe('b');
    expect(nextPlan(plans, 'c')?.id).toBe('c');
    expect(nextPlan(plans, 'a')?.id).toBe('b'); // a used plan cannot be next
    expect(nextPlan(plans, 'gone')?.id).toBe('b');
    expect(nextPlan([])).toBeUndefined();
    expect(nextPlan([{ id: 'a', text: 'A', done: true }])).toBeUndefined();
  });

  it('consuming marks the plan used, links the chapter and moves on in order', () => {
    const plans: NovelPlan[] = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }];
    const one = consumePlan(plans, 'b', 'ch_1');
    expect(one.plans[1]).toEqual({ id: 'b', text: 'B', done: true, chapterId: 'ch_1' });
    expect(one.nextPlanId).toBe('c');
    const two = consumePlan(one.plans, 'c', 'ch_2');
    expect(two.nextPlanId).toBe('a'); // wraps to the first unused
    const three = consumePlan(two.plans, 'a', 'ch_3');
    expect(three.nextPlanId).toBeUndefined();
    expect(planForChapter(three.plans, 'ch_2')?.id).toBe('c');
    expect(planForChapter(three.plans, undefined)).toBeUndefined();
    expect(consumePlan(plans, 'nope', 'x').plans).toEqual(plans);
  });

  it('a multi-chapter run takes the plans in order', () => {
    let plans: NovelPlan[] = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }];
    let next: string | undefined;
    const taken: string[] = [];
    for (let n = 0; n < 4; n++) {
      const p = nextPlan(plans, next);
      if (!p) break;
      taken.push(p.text);
      ({ plans, nextPlanId: next } = consumePlan(plans, p.id, `ch_${n}`));
    }
    expect(taken).toEqual(['A', 'B', 'C']);
  });

  it('reopen puts a used plan back', () => {
    const plans: NovelPlan[] = [{ id: 'a', text: 'A', done: true, chapterId: 'x' }];
    expect(reopenPlan(plans, 'a')).toEqual([{ id: 'a', text: 'A' }]);
  });

  it('reads stored plans defensively', () => {
    expect(bookPlans({})).toEqual([]);
    expect(bookPlans({ plans: 'oops' as never })).toEqual([]);
    const messy = [null, 3, { id: 'a' }, { id: '', text: 'x' }, { id: 'a', text: ' ok ' }, { id: 'a', text: 'dup' }, { id: 'b', text: 'B', done: 'yes', chapterId: 9 }];
    expect(bookPlans({ plans: messy as never })).toEqual([{ id: 'a', text: 'ok' }, { id: 'b', text: 'B' }]);
  });
});

describe('rules', () => {
  it('add / edit / remove / toggle', () => {
    let rules = addRule([], ' 林晚不会游泳 ', id);
    rules = addRule(rules, '周沉是左撇子', id);
    expect(rules.map((r) => r.text)).toEqual(['林晚不会游泳', '周沉是左撇子']);
    expect(addRule(rules, '   ', id)).toEqual(rules);
    rules = editRule(rules, rules[0]!.id, '林晚怕水');
    expect(rules[0]!.text).toBe('林晚怕水');
    rules = toggleRule(rules, rules[1]!.id, false);
    expect(rules[1]!.off).toBe(true);
    expect(activeRules(rules).map((r) => r.text)).toEqual(['林晚怕水']);
    rules = toggleRule(rules, rules[1]!.id, true);
    expect(rules[1]).toEqual({ id: rules[1]!.id, text: '周沉是左撇子' });
    expect(removeRule(rules, rules[0]!.id).length).toBe(1);
  });

  it('caps count and length, and reports what is sent', () => {
    let rules: NovelRule[] = [];
    for (let i = 0; i < STEER_LIMITS.maxRules + 5; i++) rules = addRule(rules, `事实${i}`, id);
    expect(rules.length).toBe(STEER_LIMITS.maxRules);
    const long = addRule([], '字'.repeat(STEER_LIMITS.ruleChars + 10), id);
    expect([...long[0]!.text].length).toBe(STEER_LIMITS.ruleChars);
    const stats = rulesStats([{ id: 'a', text: '四个字啊' }, { id: 'b', text: '关掉的', off: true }]);
    expect(stats).toEqual({ total: 2, enabled: 1, chars: 4 });
  });

  it('block lists only the enabled rules, numbered, under a clear heading', () => {
    const block = rulesBlock([{ id: 'a', text: '甲' }, { id: 'b', text: '乙', off: true }, { id: 'c', text: '丙' }]);
    expect(block).toContain('【设定铁律】');
    expect(block).toContain('不能违背');
    expect(block).toContain('1. 甲');
    expect(block).toContain('2. 丙');
    expect(block).not.toContain('乙');
    expect(rulesBlock([])).toBe('');
    expect(rulesBlock([{ id: 'b', text: '乙', off: true }])).toBe('');
  });

  it('reads stored rules defensively', () => {
    expect(bookRules({})).toEqual([]);
    expect(bookRules({ rules: [{ id: 'a', text: 'x', off: 1 }, 'bad', { id: 'b', text: '' }] as never })).toEqual([{ id: 'a', text: 'x' }]);
  });
});

describe('chapter options', () => {
  it('drops unknown characters and invalid values', () => {
    expect(resolveOptions({ pov: 'gone', cast: ['c1', 'gone', 'c1', 'c3'], pace: 'fast', ending: 'cliff' }, people)).toEqual({ cast: ['c1'], ending: 'cliff' });
    expect(resolveOptions(null, people)).toEqual({});
    expect(resolveOptions('x', people)).toEqual({});
    expect(hasOptions({})).toBe(false);
    expect(hasOptions({ cast: [] })).toBe(false);
    expect(hasOptions({ pace: 'setup' })).toBe(true);
  });

  it('turns each option into a prompt line', () => {
    const lines = optionsLines({ pov: 'c1', cast: ['c2', 'c1'], pace: 'climax', ending: 'cliff' }, people);
    expect(lines.length).toBe(4);
    expect(lines[0]).toContain('视角');
    expect(lines[0]).toContain('林晚');
    expect(lines[1]).toContain('出场角色：林晚、周沉'); // book order
    expect(lines[2]).toContain('高潮');
    expect(lines[3]).toContain('悬念');
    expect(optionsLines({ pace: 'setup' }, people)).toHaveLength(1);
    expect(optionsLines({ pace: 'transition', ending: 'calm' }, people).join('')).toMatch(/过渡[\s\S]*平收/);
    expect(optionsLines(undefined, people)).toEqual([]);
    expect(optionsLines({}, people)).toEqual([]);
  });

  it('summary for the UI', () => {
    expect(optionsSummary({ pov: 'c1', cast: ['c1', 'c2'], pace: 'climax', ending: 'cliff' }, people)).toBe('视角 林晚 · 出场 林晚、周沉 · 高潮 · 悬念结尾');
    expect(optionsSummary({}, people)).toBe('');
  });

  it('missingCast: which chosen characters never appear', () => {
    expect(missingCast('林晚站在码头。', { cast: ['c1', 'c2'] }, people)).toEqual(['周沉']);
    expect(missingCast('林晚和周沉。', { cast: ['c1', 'c2'] }, people)).toEqual([]);
    expect(missingCast('随便', undefined, people)).toEqual([]);
  });

  it('bookOptions reads the stored field against current characters', () => {
    expect(bookOptions({ chapterOptions: { pov: 'c2' }, characters: people })).toEqual({ pov: 'c2' });
    expect(bookOptions({ characters: people })).toEqual({});
  });
});

describe('writing request', () => {
  it('an old book builds exactly the request it built before (no new blocks)', () => {
    const { system, user } = buildNovelContext(oldBook(), { instruction: '写见面', wordCount: 2500 });
    for (const word of ['设定铁律', '本章细纲', '本章走向', '本章开关', '接下来的方向', '以本章指示为准']) {
      expect(system).not.toContain(word);
      expect(user).not.toContain(word);
    }
    expect(user).toBe('【前文剧情】\n【第 1 章 第一章】\n雨一直下。\n\n请根据以上前文内容，继续写下一章。\n\n【本章指示】\n写见面\n请严格按本章指示来写。\n\n本章要求字数约 2500 字。');
  });

  it('plan, direction, options and instruction are all sent, labelled, instruction last', () => {
    const { user } = buildNovelContext(oldBook(), {
      plan: '林晚认出那个人',
      direction: '她没有上前',
      options: { pov: 'c1', pace: 'setup' },
      instruction: '多写雨声',
      wordCount: 1500,
    });
    const at = (s: string) => user.indexOf(s);
    expect(at('【本章细纲】\n林晚认出那个人')).toBeGreaterThan(-1);
    expect(at('【本章走向】\n她没有上前')).toBeGreaterThan(at('【本章细纲】'));
    expect(at('【本章开关】')).toBeGreaterThan(at('【本章走向】'));
    expect(at('【本章指示】\n多写雨声')).toBeGreaterThan(at('【本章开关】'));
    expect(user).toContain('以本章指示为准');
    expect(user).toContain('- 视角：');
    expect(user).toContain('- 节奏：铺垫');
    expect(user).not.toContain('结尾：');
  });

  it('enabled rules go into the system block of every request kind, plus a reminder at the end', () => {
    const book = { ...oldBook(), rules: [{ id: 'a', text: '林晚不会游泳' }, { id: 'b', text: '关掉的铁律', off: true }] };
    const kinds = [
      buildNovelContext(book),
      buildNovelContext({ ...book, chapters: [] }, { rewriteDraft: { title: 't', content: 'c' }, instruction: '改' }),
      buildNovelContext({ ...book, chapters: [] }, { continuePartial: { title: 't', content: '半章' } }),
      buildNovelContext({ ...book, chapters: [] }, { continuePartial: { title: 't', content: '半章' }, redoTail: true }),
    ];
    for (const { system, user } of kinds) {
      expect(system).toContain('【设定铁律】');
      expect(system).toContain('1. 林晚不会游泳');
      expect(system).not.toContain('关掉的铁律');
      expect(user.trimEnd().endsWith('一条都不能违背。')).toBe(true);
    }
  });

  it('pause-and-steer: continues from the kept text with the steer', () => {
    const { user } = buildNovelContext({ ...oldBook(), chapters: [] }, { continuePartial: { title: '码头', content: '她走到一半' }, steer: '让她转身就走', plan: '码头重逢', wordCount: 2000 });
    expect(user).toContain('【第 1 章 码头（已写部分）】\n她走到一半');
    expect(user).toContain('不要重复已写的内容');
    expect(user).toContain('【接下来的方向】\n让她转身就走');
    expect(user).toContain('【本章细纲】\n码头重逢');
    expect(user).toContain('已写约 5 字');
    const plain = buildNovelContext({ ...oldBook(), chapters: [] }, { continuePartial: { title: '码头', content: '她走到一半' } });
    expect(plain.user).not.toContain('接下来的方向');
  });

  it('rewrite-from-here: the kept head is sent and must not be repeated or changed', () => {
    const { user } = buildNovelContext({ ...oldBook(), chapters: [] }, { continuePartial: { title: '码头', content: '保留的头\n' }, redoTail: true, instruction: '换个结局' });
    expect(user).toContain('（保留的前半章）】\n保留的头\n');
    expect(user).toContain('不要改动保留的内容');
    expect(user).toContain('【本章指示】\n换个结局');
    expect(user).not.toContain('已写部分');
  });
});

describe('old and new books', () => {
  it('newBook adds none of the new fields unless given', () => {
    const b = newBook({ title: 'x' });
    expect('plans' in b || 'rules' in b || 'chapterOptions' in b || 'nextPlanId' in b).toBe(false);
  });

  it('new fields survive the JSON round trip used by storage and backup, and whole-book snapshots', () => {
    const book: NovelBook = {
      ...oldBook(),
      plans: [{ id: 'p1', text: '计划', done: true, chapterId: 'ch_1' }, { id: 'p2', text: '下一条' }],
      nextPlanId: 'p2',
      rules: [{ id: 'r1', text: '铁律' }, { id: 'r2', text: '停用的', off: true }],
      chapterOptions: { pov: 'c1', cast: ['c2'], pace: 'climax', ending: 'calm' },
    };
    const back = JSON.parse(JSON.stringify({ books: [book], activeBookId: 'b1' })).books[0] as NovelBook;
    expect(bookPlans(back)).toEqual(book.plans);
    expect(back.nextPlanId).toBe('p2');
    expect(bookRules(back)).toEqual(book.rules);
    expect(bookOptions(back)).toEqual(book.chapterOptions);
    const snap = persistentBook(book);
    expect(snap.plans).toEqual(book.plans);
    expect(snap.rules).toEqual(book.rules);
    expect(snap.chapterOptions).toEqual(book.chapterOptions);
  });

  it('TXT export carries the rules and import brings them back (switched-off ones stay off)', () => {
    const book: NovelBook = { ...oldBook(), outline: '三卷', negativePrompt: '恐怖', rules: [{ id: 'r1', text: '林晚不会游泳' }, { id: 'r2', text: '周沉是左撇子', off: true }] };
    const txt = exportBookTxt(book);
    expect(txt).toContain('设定铁律：\n- 林晚不会游泳\n- [停用] 周沉是左撇子');
    const back = parseBookTxt(txt, 'new1');
    expect(back.worldView).toBe('南方小城');
    expect(back.outline).toBe('三卷');
    expect(back.negativePrompt).toBe('恐怖');
    expect(bookRules(back).map((r) => [r.text, !!r.off])).toEqual([['林晚不会游泳', false], ['周沉是左撇子', true]]);
    expect(back.chapters[0]!.content).toBe('雨一直下。');
  });

  it('rules alone (no outline, no negative prompt) round-trip too', () => {
    const back = parseBookTxt(exportBookTxt({ ...oldBook(), rules: [{ id: 'r1', text: '只有这条' }] }), 'n2');
    expect(back.worldView).toBe('南方小城');
    expect(bookRules(back).map((r) => r.text)).toEqual(['只有这条']);
  });

  it('a TXT exported before batch 3 imports with no rules', () => {
    const txt = exportBookTxt(oldBook());
    expect(txt).not.toContain('设定铁律');
    const back = parseBookTxt(txt, 'n3');
    expect(bookRules(back)).toEqual([]);
    expect(back.worldView).toBe('南方小城');
  });

  it('Markdown export lists the rules', () => {
    const md = exportBookMd({ ...oldBook(), rules: [{ id: 'r1', text: '甲' }, { id: 'r2', text: '乙', off: true }] });
    expect(md).toContain('## 设定铁律\n\n1. 甲\n2. （已停用）乙');
    expect(exportBookMd(oldBook())).not.toContain('设定铁律');
  });
});
