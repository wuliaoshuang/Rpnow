/**
 * Batch 4, item 13 (跑偏检查): the request, defensive parsing, and — the part
 * that must hold in code — a quote is only shown as the chapter's text when it
 * really is in the chapter.
 */
import { describe, expect, it } from 'vitest';
import {
  DRIFT_ASK,
  DRIFT_LIMITS,
  buildDriftContext,
  chapterDrift,
  contentHash,
  driftResult,
  driftStale,
  findingInstruction,
  locateQuote,
  parseDriftReply,
  verifyFindings,
} from './drift.js';
import type { NovelBook, NovelChapter } from './types.js';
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
const CONTENT = '林晚推开门，雨还在下。\n\n她说：“我不会再回来了。”\n\n周沉没有抬头，只是把缆绳又绕了一圈。';
const book = (extra: Partial<NovelBook> = {}): NovelBook => ({
  id: 'b1',
  title: '雨季',
  worldView: '南方小城',
  outline: '林晚最后留在了小城。',
  negativePrompt: '',
  isAdultMode: false,
  characters: [{ id: 'p1', name: '林晚', role: '主角', desc: '话少' }],
  rules: [
    { id: 'r1', text: '林晚不会游泳' },
    { id: 'r2', text: '关掉的铁律', off: true },
  ],
  plans: [
    { id: 'pl1', text: '两人在码头告别', done: true, chapterId: 'c2' },
    { id: 'pl2', text: '周沉追上去', done: false },
  ],
  chapters: [ch('c1', '初见', '很久以前的事。', { summary: '两人初见' }), ch('c2', '告别', CONTENT)],
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

describe('buildDriftContext', () => {
  const ctx = buildDriftContext(book(), 1);
  it('sends outline, enabled rules only, plans, characters, earlier summaries and the chapter', () => {
    expect(ctx.user).toContain('【故事大纲】\n林晚最后留在了小城。');
    expect(ctx.user).toContain('1. 林晚不会游泳');
    expect(ctx.user).not.toContain('关掉的铁律');
    expect(ctx.user).toContain('这一章的细纲：两人在码头告别');
    expect(ctx.user).toContain('后面还没写的：周沉追上去');
    expect(ctx.user).toContain('林晚');
    expect(ctx.user).toContain('第 1 章 初见：两人初见');
    expect(ctx.user).not.toContain('很久以前的事。');
    expect(ctx.user).toContain(`【要检查的这一章：第 2 章 告别】\n${CONTENT}`);
    expect(ctx.user).toContain(DRIFT_ASK);
    expect(ctx.system).toContain('审稿编辑');
  });
  it('says so when there is nothing to check against (old books)', () => {
    const old = book({ rules: undefined, plans: undefined, outline: undefined });
    const c = buildDriftContext(old, 1);
    expect(c.user).toContain('【设定铁律】\n（没有）');
    expect(c.user).toContain('【故事大纲】\n（没有）');
    expect(c.user).toContain('【章节细纲】\n（没有）');
  });
  it('an earlier chapter without a summary goes as a capped head', () => {
    const long = '字'.repeat(DRIFT_LIMITS.priorSummaryChars + 40);
    const c = buildDriftContext(book({ chapters: [ch('c1', '初见', long), ch('c2', '告别', CONTENT)] }), 1);
    expect(c.user).toContain(`${'字'.repeat(DRIFT_LIMITS.priorSummaryChars)}……`);
    expect(c.user).not.toContain('字'.repeat(DRIFT_LIMITS.priorSummaryChars + 1));
  });
});

describe('parseDriftReply', () => {
  it('reads the agreed format', () => {
    const res = parseDriftReply('[{"kind":"rule","ref":"林晚不会游泳","quote":"雨还在下","why":"她游过去了"}]');
    expect(res).toEqual({ ok: true, items: [{ kind: 'rule', ref: '林晚不会游泳', quote: '雨还在下', why: '她游过去了' }] });
  });
  it('reads fenced JSON, prose around the array, wrapped objects, and other key names', () => {
    const fenced = parseDriftReply('好的，结果如下：\n```json\n[{"type":"大纲","依据":"留在小城","原文":"我不会再回来了","原因":"她走了"}]\n```\n以上。');
    expect(fenced).toEqual({ ok: true, items: [{ kind: 'outline', ref: '留在小城', quote: '我不会再回来了', why: '她走了' }] });
    const wrapped = parseDriftReply('{"conflicts":[{"kind":"character","quote":"周沉没有抬头","why":"不像他"}]}');
    expect(wrapped.ok && wrapped.items[0]?.kind).toBe('character');
    const single = parseDriftReply('{"quote":"雨还在下","why":"不对"}');
    expect(single.ok && single.items.length).toBe(1);
    const strings = parseDriftReply('["只有一句说明"]');
    expect(strings).toEqual({ ok: true, items: [{ kind: 'other', ref: '', quote: '', why: '只有一句说明' }] });
  });
  it('an empty array or a short "no conflict" sentence means no conflict', () => {
    expect(parseDriftReply('[]')).toEqual({ ok: true, items: [] });
    expect(parseDriftReply('```json\n[]\n```')).toEqual({ ok: true, items: [] });
    expect(parseDriftReply('没有发现冲突。')).toEqual({ ok: true, items: [] });
  });
  it('anything it cannot understand is NOT "no conflict"', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}, '这一章写得很好，我很喜欢。', '[{"kind":', '<html>']) {
      expect(parseDriftReply(bad)).toEqual({ ok: false });
    }
  });
  it('drops empty items, de-duplicates, guesses the kind, caps the list', () => {
    const res = parseDriftReply(
      JSON.stringify([
        { kind: 'rule', quote: '', why: '' },
        null,
        7,
        { kind: 'weird', quote: '雨还在下', why: '甲' },
        { kind: 'weird', quote: '雨还在下', why: '甲' },
        { ref: '铁律：不会游泳', quote: '“她说”', why: '乙' },
      ]),
    );
    expect(res.ok && res.items).toEqual([
      { kind: 'other', ref: '', quote: '雨还在下', why: '甲' },
      { kind: 'rule', ref: '铁律：不会游泳', quote: '她说', why: '乙' },
    ]);
    const many = parseDriftReply(JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ kind: 'rule', quote: `引用${i}`, why: `原因${i}` }))));
    expect(many.ok && many.items.length).toBe(DRIFT_LIMITS.maxFindings);
  });
});

describe('locateQuote', () => {
  it('finds an exact quote and the paragraph it is in', () => {
    const hit = locateQuote(CONTENT, '周沉没有抬头')!;
    expect(CONTENT.slice(hit.start, hit.end)).toBe('周沉没有抬头');
    expect(hit.text).toBe('周沉没有抬头');
    expect(hit.para).toBe(2);
  });
  it('ignores quotation marks, whitespace and a trailing ellipsis the model added', () => {
    const hit = locateQuote(CONTENT, '「她说： "我不会再回来了。"」……')!;
    expect(hit.text).toBe('她说：“我不会再回来了。');
    expect(hit.para).toBe(1);
  });
  it('returns null for an invented quote, a too-short one, or nothing', () => {
    expect(locateQuote(CONTENT, '林晚跳进河里游到了对岸')).toBeNull();
    expect(locateQuote(CONTENT, '雨')).toBeNull();
    expect(locateQuote(CONTENT, '')).toBeNull();
    expect(locateQuote('', '雨还在下')).toBeNull();
  });
});

describe('verifyFindings / driftResult', () => {
  const raw = [
    { kind: 'rule' as const, ref: '林晚不会游泳', quote: '林晚跳进河里游到了对岸', why: '编的' },
    { kind: 'outline' as const, ref: '留在小城', quote: '我不会再回来了', why: '她要走' },
    { kind: 'other' as const, ref: '', quote: '', why: '整体节奏太快' },
  ];
  it('flags quotes that are not in the chapter and puts verified ones first', () => {
    const out = verifyFindings(CONTENT, raw);
    expect(out.map((f) => f.verified)).toEqual([true, false, false]);
    expect(out[0]?.quote).toBe('我不会再回来了');
    expect(out[1]?.quote).toBe('林晚跳进河里游到了对岸');
  });
  it('a verified quote is replaced by the exact chapter text', () => {
    const out = verifyFindings(CONTENT, [{ kind: 'rule', ref: '', quote: '她说： 我不会再回来了', why: 'x' }]);
    expect(out[0]).toMatchObject({ verified: true, quote: '她说：“我不会再回来了' });
    expect(CONTENT.includes(out[0]!.quote)).toBe(true);
  });
  it('driftResult stores time + hash; an unreadable reply gives null', () => {
    const res = driftResult(JSON.stringify(raw), CONTENT, 1234)!;
    expect(res.at).toBe(1234);
    expect(res.hash).toBe(contentHash(CONTENT));
    expect(res.findings.length).toBe(3);
    expect(driftResult('看不懂的话，很长很长', CONTENT, 1)).toBeNull();
    expect(driftResult('[]', CONTENT, 1)?.findings).toEqual([]);
  });
});

describe('stored result', () => {
  it('goes stale exactly when the chapter text changes', () => {
    const c = ch('c2', '告别', CONTENT, { drift: driftResult('[]', CONTENT, 1)! });
    expect(driftStale(c)).toBe(false);
    expect(driftStale({ ...c, content: `${CONTENT}。` })).toBe(true);
    expect(driftStale({ ...c, title: '新题' } as NovelChapter)).toBe(false);
    expect(driftStale(ch('c9', 't', 'x'))).toBe(false);
  });
  it('contentHash is stable and sensitive', () => {
    expect(contentHash('abc')).toBe(contentHash('abc'));
    expect(contentHash('abc')).not.toBe(contentHash('abd'));
    expect(contentHash('')).not.toBe(contentHash(' '));
  });
  it('is read defensively', () => {
    expect(chapterDrift(undefined)).toBeNull();
    expect(chapterDrift(ch('c', 't', 'x'))).toBeNull();
    for (const bad of [null, 'x', [], {}, { hash: 1, findings: [] }, { hash: 'h' }]) {
      expect(chapterDrift({ drift: bad as never })).toBeNull();
    }
    const got = chapterDrift({
      drift: { at: 'x', hash: 'h', findings: [null, { quote: '', why: '' }, { kind: 'nope', quote: 'q', why: 'w', verified: 'yes' }, { kind: 'rule', quote: 'q2', why: '', verified: true }] } as never,
    })!;
    expect(got.at).toBe(0);
    expect(got.findings).toEqual([
      { kind: 'other', ref: '', quote: 'q', why: 'w', verified: false },
      { kind: 'rule', ref: '', quote: 'q2', why: '', verified: true },
    ]);
  });
  it('travels with the persistent chapter shape', () => {
    const b = book();
    b.chapters[1] = { ...b.chapters[1]!, drift: driftResult('[]', CONTENT, 9)! };
    const p = JSON.parse(JSON.stringify(persistentBook(b))) as NovelBook;
    expect(chapterDrift(p.chapters[1])?.at).toBe(9);
  });
});

describe('findingInstruction', () => {
  it('names the kind, the rule and the reason, capped', () => {
    expect(findingInstruction({ kind: 'rule', ref: '林晚不会游泳', why: '她游过去了' }, 300)).toBe(
      '这一段违背了铁律「林晚不会游泳」：她游过去了。请改掉冲突的地方，别的尽量不动。',
    );
    expect(findingInstruction({ kind: 'other', ref: '', why: '' }, 300)).toBe('这一段有冲突。请改掉冲突的地方，别的尽量不动。');
    expect([...findingInstruction({ kind: 'plan', ref: '长'.repeat(500), why: '' }, 50)].length).toBe(50);
  });
});
