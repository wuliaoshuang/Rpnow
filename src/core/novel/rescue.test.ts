/**
 * Batch 3: list-reply parsing (走向 / 细纲), the extra request builders, and
 * the offset-safe splice behind 局部改写 / 从这里往后重写.
 */
import { describe, expect, it } from 'vitest';
import {
  DIRECTION_COUNT,
  PASSAGE_CLOSE,
  PASSAGE_OPEN,
  PLAN_DRAFT_COUNT,
  applyPassageReplace,
  buildDirectionsContext,
  buildPassageRewriteContext,
  buildPlanDraftContext,
  cleanPassageReply,
  headBefore,
  joinRedo,
  paragraphPassage,
  paragraphSpans,
  parseDirections,
  parseListReply,
  parsePlanDraft,
  selectionPassage,
} from './rescue.js';
import { toParagraphs } from './reader.js';
import { SUMMARY_SEPARATOR, type NovelBook } from './types.js';

const book = (over: Partial<NovelBook> = {}): NovelBook => ({
  id: 'b1',
  title: '雨季',
  worldView: '南方小城',
  outline: '三卷：相遇、分开、重逢',
  negativePrompt: '',
  isAdultMode: false,
  characters: [{ id: 'c1', name: '林晚', desc: '话少' }],
  chapters: [
    { title: '码头', content: '雨一直下。\n　　林晚站在码头。\n\n船没有来。', summary: '', wordCount: 18, comments: [] },
  ],
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

describe('parseListReply / parseDirections', () => {
  it('JSON array of strings', () => {
    expect(parseDirections('["她留下","她离开","有人敲门"]')).toEqual(['她留下', '她离开', '有人敲门']);
  });
  it('fenced JSON with chatter around it', () => {
    expect(parseDirections('好的，下面是三个走向：\n```json\n["甲","乙","丙"]\n```\n希望有帮助')).toEqual(['甲', '乙', '丙']);
  });
  it('JSON array with text before and after, no fence', () => {
    expect(parseDirections('当然！["甲","乙","丙"] 以上。')).toEqual(['甲', '乙', '丙']);
  });
  it('array of objects and object wrapping an array', () => {
    expect(parseDirections('[{"direction":"甲"},{"text":"乙"},{"title":"丙","note":"细节"}]')).toEqual(['甲', '乙', '丙：细节']);
    expect(parseDirections('{"directions":["甲","乙","丙"]}')).toEqual(['甲', '乙', '丙']);
  });
  it('numbered-list fallback in several styles', () => {
    expect(parseDirections('1. 她留下\n2、她离开\n3) 有人敲门')).toEqual(['她留下', '她离开', '有人敲门']);
    expect(parseDirections('走向一：她留下\n走向二：她离开\n走向三：有人敲门')).toEqual(['她留下', '她离开', '有人敲门']);
    expect(parseDirections('下面是走向：\n- 她留下\n- 她离开\n* 有人敲门')).toEqual(['她留下', '她离开', '有人敲门']);
    expect(parseDirections('**1. 她留下**\n（一）她离开')).toContain('她离开');
  });
  it('plain lines when nothing is numbered', () => {
    expect(parseDirections('她留下\n\n她离开')).toEqual(['她留下', '她离开']);
  });
  it('fewer than three usable items: returns what there is', () => {
    expect(parseDirections('["只有一个","",null,"  "]')).toEqual(['只有一个']);
    expect(parseDirections('1. 甲\n2. 甲')).toEqual(['甲']); // duplicates dropped
  });
  it('more than three: capped', () => {
    expect(parseDirections('["1a","2b","3c","4d","5e"]')).toHaveLength(DIRECTION_COUNT);
  });
  it('malformed or empty replies never throw', () => {
    for (const bad of ['', '   ', '[', '{"a":', '```json\n[oops\n```', null, undefined, 42, {}, '[[[]]]', '{"x":{"y":1}}']) {
      expect(() => parseDirections(bad)).not.toThrow();
    }
    expect(parseDirections('')).toEqual([]);
    expect(parseDirections(null)).toEqual([]);
    expect(parseDirections('[1,2,3]')).toEqual([]);
  });
  it('broken JSON falls back to lines', () => {
    expect(parseDirections('["她留下",\n"她离开"')).toEqual(['她留下', '她离开']);
    expect(parseDirections('1. 她说「走」\n2. “整句都在引号里”')).toEqual(['她说「走」', '整句都在引号里']);
  });
  it('items are single-line and capped in length', () => {
    const out = parseListReply(JSON.stringify(['第一行\n第二行', '字'.repeat(500)]), { max: 5, maxChars: 20 });
    expect(out[0]).toBe('第一行 第二行');
    expect([...out[1]!].length).toBe(20);
  });
  it('plan drafts: chapter-numbered lines, capped', () => {
    expect(parsePlanDraft('第 2 章：出海\n第3章：遇险\n第四章、获救')).toEqual(['出海', '遇险', '获救']);
    expect(parsePlanDraft(JSON.stringify(Array.from({ length: 20 }, (_, i) => `计划${i}`)))).toHaveLength(PLAN_DRAFT_COUNT);
  });
});

describe('directions / plan-draft requests', () => {
  it('asks for three directions for the next chapter, as JSON, without the chapter format rules', () => {
    const { system, user } = buildDirectionsContext(book());
    expect(system).toContain('世界观');
    expect(system).toContain('三卷');
    expect(system).not.toContain(SUMMARY_SEPARATOR);
    expect(user).toContain('【前文剧情】');
    expect(user).toContain('第 2 章');
    expect(user).toContain('JSON 数组');
    expect(user).toContain('先不要写正文');
    expect(user).not.toContain('本章细纲');
    expect(user).not.toContain('本章指示');
    expect(user).not.toContain('不要再给');
  });
  it('carries the plan, the instruction, earlier candidates and the rules', () => {
    const { system, user } = buildDirectionsContext(book({ rules: [{ id: 'r', text: '林晚不会游泳' }] }), { plan: '出海', instruction: '要有雾', avoid: ['旧走向'] });
    expect(user).toContain('【本章细纲】\n出海');
    expect(user).toContain('【本章指示】\n要有雾');
    expect(user).toContain('- 旧走向');
    expect(system).toContain('1. 林晚不会游泳');
    expect(user).toContain('【设定铁律】');
  });
  it('plan draft starts after written chapters and pending plans', () => {
    const { system, user } = buildPlanDraftContext(book({ rules: [{ id: 'r', text: '林晚不会游泳' }] }), { pending: ['出海', '遇险'] });
    expect(user).toContain('从第 4 章开始');
    expect(user).toContain('第 2 章：出海');
    expect(user).toContain('第 3 章：遇险');
    expect(system).toContain('林晚不会游泳');
    expect(system).not.toContain(SUMMARY_SEPARATOR);
    expect(buildPlanDraftContext(book()).user).toContain('从第 2 章开始');
  });
});

describe('paragraph spans', () => {
  const samples = ['雨一直下。\n　　林晚站在码头。\n\n船没有来。', '', '\n\n', '  开头有空格  \r\n第二行\r\n', '只有一段', '😀表情开头\n\t制表符 结尾 \n'];
  it('match toParagraphs exactly and slice back to the same text', () => {
    for (const s of samples) {
      const spans = paragraphSpans(s);
      expect(spans.map((x) => x.text)).toEqual(toParagraphs(s));
      for (const x of spans) expect(s.slice(x.start, x.end)).toBe(x.text);
    }
  });
  it('paragraphPassage / out of range', () => {
    const s = samples[0]!;
    expect(paragraphPassage(s, 1)).toEqual({ start: 8, end: 15, original: '林晚站在码头。' });
    expect(paragraphPassage(s, 9)).toBeNull();
  });
  it('selection inside one paragraph and across paragraphs, in either direction', () => {
    const s = samples[0]!;
    expect(selectionPassage(s, { para: 1, offset: 2 }, { para: 1, offset: 4 })?.original).toBe('站在');
    const across = selectionPassage(s, { para: 2, offset: 2 }, { para: 0, offset: 1 });
    expect(across?.original).toBe('一直下。\n　　林晚站在码头。\n\n船没');
    expect(s.slice(across!.start, across!.end)).toBe(across!.original);
    expect(selectionPassage(s, { para: 1, offset: 3 }, { para: 1, offset: 3 })).toBeNull();
    expect(selectionPassage(s, { para: 7, offset: 0 }, { para: 1, offset: 3 })).toBeNull();
    expect(selectionPassage(s, { para: 0, offset: -5 }, { para: 0, offset: 999 })?.original).toBe('雨一直下。');
  });
  it('never cuts a surrogate pair', () => {
    const s = 'a😀b';
    const p = selectionPassage(s, { para: 0, offset: 2 }, { para: 0, offset: 3 });
    expect(p && s.slice(p.start, p.end)).toBe('😀');
  });
});

describe('partial rewrite', () => {
  const content = '雨一直下。\n　　林晚站在码头。\n\n船没有来。';
  const span = paragraphPassage(content, 1)!;

  it('replaces only the passage: before and after are byte-identical', () => {
    const res = applyPassageReplace(content, span, '她在码头站了很久。');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe('雨一直下。\n　　她在码头站了很久。\n\n船没有来。');
    expect(res.content.slice(0, span.start)).toBe(content.slice(0, span.start));
    expect(res.content.slice(res.content.length - (content.length - span.end))).toBe(content.slice(span.end));
  });
  it('holds for every paragraph of a longer text and any replacement', () => {
    const long = Array.from({ length: 30 }, (_, i) => `　　第${i}段，${'字'.repeat(i)}😀。`).join('\n\n');
    paragraphSpans(long).forEach((s, i) => {
      const r = applyPassageReplace(long, { start: s.start, end: s.end, original: s.text }, `新${i}\n多一行`);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.content.startsWith(long.slice(0, s.start))).toBe(true);
      expect(r.content.endsWith(long.slice(s.end))).toBe(true);
      expect(r.content.length).toBe(long.length - s.text.length + `新${i}\n多一行`.length);
    });
  });
  it('refuses when the chapter changed meanwhile', () => {
    expect(applyPassageReplace(`前面加了字${content}`, span, '新的')).toEqual({ ok: false, reason: 'changed' });
    expect(applyPassageReplace(content.replace('码头', '车站'), span, '新的')).toEqual({ ok: false, reason: 'changed' });
    expect(applyPassageReplace('短', span, '新的')).toEqual({ ok: false, reason: 'changed' });
    expect(applyPassageReplace(content, { ...span, end: span.start }, '新的')).toEqual({ ok: false, reason: 'changed' });
  });
  it('refuses an empty replacement', () => {
    expect(applyPassageReplace(content, span, '  \n ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('request marks the passage inside the chapter and sends rules, without chapter-format rules', () => {
    const b = book({ rules: [{ id: 'r', text: '林晚不会游泳' }] });
    const { system, user } = buildPassageRewriteContext(b, 0, span, '更克制');
    expect(user).toContain(`雨一直下。\n　　${PASSAGE_OPEN}林晚站在码头。${PASSAGE_CLOSE}\n\n船没有来。`);
    expect(user).toContain('【怎么改】\n更克制');
    expect(user).toContain('只输出改写后的这一段正文');
    expect(system).toContain('1. 林晚不会游泳');
    expect(system).not.toContain(SUMMARY_SEPARATOR);
    const plain = buildPassageRewriteContext(book(), 0, span, '  ');
    expect(plain.user).not.toContain('怎么改');
    expect(plain.system).not.toContain('设定铁律');
    expect(plain.user).not.toContain('设定铁律');
  });
  it('earlier chapters are sent as context, later ones are not', () => {
    const b = book({ chapters: [book().chapters[0]!, { title: '二', content: content, summary: '', wordCount: 1, comments: [] }, { title: '后面的章', content: '不该出现', summary: '', wordCount: 1, comments: [] }] });
    const { user } = buildPassageRewriteContext(b, 1, span, '');
    expect(user).toContain('【前文剧情】');
    expect(user).toContain('【第 2 章 二');
    expect(user).not.toContain('不该出现');
  });

  it('cleans the reply', () => {
    expect(cleanPassageReply('  她站了很久。 \n')).toBe('她站了很久。');
    expect(cleanPassageReply(`前面抄的${PASSAGE_OPEN}她站了很久。${PASSAGE_CLOSE}后面抄的`)).toBe('她站了很久。');
    expect(cleanPassageReply(`${PASSAGE_OPEN}她站了很久。`)).toBe('她站了很久。');
    expect(cleanPassageReply('改写后：她站了很久。')).toBe('她站了很久。');
    expect(cleanPassageReply('```\n她站了很久。\n```')).toBe('她站了很久。');
    expect(cleanPassageReply(`她站了很久。\n${SUMMARY_SEPARATOR}\n多余的摘要`)).toBe('她站了很久。');
    expect(cleanPassageReply('')).toBe('');
    expect(cleanPassageReply(null)).toBe('');
    expect(cleanPassageReply(`${PASSAGE_OPEN}${PASSAGE_CLOSE}`)).toBe('');
  });
});

describe('rewrite from here', () => {
  const content = '雨一直下。\n　　林晚站在码头。\n\n船没有来。';
  it('head is the exact prefix before the paragraph line', () => {
    expect(headBefore(content, 0)).toBe('');
    expect(headBefore(content, 1)).toBe('雨一直下。\n');
    expect(headBefore(content, 2)).toBe('雨一直下。\n　　林晚站在码头。\n\n');
    expect(headBefore(content, 5)).toBeNull();
    for (let i = 0; i < 3; i++) expect(content.startsWith(headBefore(content, i)!)).toBe(true);
  });
  it('joining never alters the head', () => {
    const head = headBefore(content, 2)!;
    for (const more of ['新的结尾。', '\n\n新的结尾。\n', '   新的结尾。']) {
      const out = joinRedo(head, more);
      expect(out.startsWith(head)).toBe(true);
      expect(out).toBe(`${head}新的结尾。`);
    }
    expect(joinRedo('', '\n全新。')).toBe('全新。');
  });
});
