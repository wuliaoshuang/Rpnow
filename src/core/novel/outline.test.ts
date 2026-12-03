import { describe, expect, it } from 'vitest';
import { buildOutlineContext, chapterDigest, cleanOutlineReply, outlineMode, OUTLINE_LIMITS } from './outline.js';
import { buildNovelContext, buildNovelSystem, newBook, type NovelBook } from './types.js';
import { buildDirectionsContext, buildPassageRewriteContext, buildPlanDraftContext, paragraphPassage } from './rescue.js';
import { buildDriftContext } from './drift.js';
import { buildForeshadowFindContext } from './foreshadow.js';
import { buildSmoothContext } from './mismatch.js';

const OLD = '旧大纲独特串-青铜罗盘指向北境';
const NEW = '新大纲独特串-白银沙漏倒流三日';

function book(outline: string): NovelBook {
  return newBook({
    id: 'b1',
    title: '雨夜长街',
    worldView: '架空古代，雨城。',
    outline,
    negativePrompt: '现代科技',
    characters: [{ id: 'c1', name: '林晚', role: '主角', desc: '寻找师父的少女' }],
    rules: [
      { id: 'r1', text: '林晚不会武功' },
      { id: 'r2', text: '关掉的铁律', off: true },
    ],
    chapters: [
      { id: 'ch1', title: '雨夜入城', content: '林晚冒雨进城。\n\n她在城门口站了很久。', summary: '林晚进城', wordCount: 20, comments: [] },
      { id: 'ch2', title: '半块玉佩', content: '当铺里有半块玉佩。\n\n掌柜不肯说来历。', summary: '', wordCount: 20, comments: [] },
      { id: 'ch3', title: '巷子深处', content: '她追进巷子。\n\n只听见一声咳嗽。', summary: '追进巷子', wordCount: 20, comments: [] },
    ],
  });
}

/** Every request builder that is supposed to carry the outline, given a book. */
function allRequests(b: NovelBook): Record<string, { system: string; user: string }> {
  const span = paragraphPassage(b.chapters[1]!.content, 0)!;
  return {
    续写: buildNovelContext(b, { wordCount: 2500 }),
    重写: buildNovelContext({ ...b, chapters: b.chapters.slice(0, 1) }, { wordCount: 2500, rewriteDraft: { title: '半块玉佩', content: '旧稿' } }),
    接着写: buildNovelContext({ ...b, chapters: b.chapters.slice(0, 2) }, { wordCount: 2500, continuePartial: { title: '巷子深处', content: '她追进巷子。' } }),
    另写一条路: buildNovelContext({ ...b, chapters: b.chapters.slice(0, 2) }, { wordCount: 2500, avoidVersions: ['她追进巷子。'] }),
    先看走向: buildDirectionsContext(b, {}),
    拆细纲: buildPlanDraftContext(b, {}),
    局部改写: buildPassageRewriteContext(b, 1, span, '写得更紧张'),
    顺一遍: buildSmoothContext(b, 2, 1),
    跑偏检查: buildDriftContext(b, 2),
    找伏笔: buildForeshadowFindContext(b, 2),
  };
}

describe('大纲进入每一类请求', () => {
  it('每一类请求都带上当前的大纲', () => {
    const reqs = allRequests(book(OLD));
    for (const [name, ctx] of Object.entries(reqs)) {
      expect(`${ctx.system}\n${ctx.user}`, name).toContain(OLD);
    }
  });

  it('大纲换成新的以后，每一类请求只带新的、不带旧的', () => {
    const reqs = allRequests({ ...book(OLD), outline: NEW });
    for (const [name, ctx] of Object.entries(reqs)) {
      const all = `${ctx.system}\n${ctx.user}`;
      expect(all, name).toContain(NEW);
      expect(all, name).not.toContain(OLD);
    }
  });

  it('大纲清空以后，哪一类请求都不再带旧大纲', () => {
    const reqs = allRequests({ ...book(OLD), outline: '' });
    for (const [name, ctx] of Object.entries(reqs)) expect(`${ctx.system}\n${ctx.user}`, name).not.toContain(OLD);
  });

  it('buildNovelSystem 读的是传进来的那本书', () => {
    expect(buildNovelSystem(book(NEW))).toContain(NEW);
  });
});

describe('buildOutlineContext', () => {
  it('没有大纲：按书名、世界观、角色、铁律、章节摘要来写', () => {
    const ctx = buildOutlineContext(book(''), { mode: 'update' });
    expect(ctx.user).toContain('雨夜长街');
    expect(ctx.user).toContain('架空古代，雨城。');
    expect(ctx.user).toContain('林晚');
    expect(ctx.user).toContain('林晚不会武功');
    expect(ctx.user).not.toContain('关掉的铁律');
    expect(ctx.user).toContain('林晚进城');
    expect(ctx.user).toContain('当铺里有半块玉佩'); // 没摘要的章节退回用正文开头
    expect(ctx.user).toContain('写一份完整的故事大纲');
    expect(ctx.user).not.toContain('【现在的大纲】');
    expect(ctx.system).toContain('只输出大纲正文');
  });

  it('已有大纲：按章节更新，带上现在的大纲', () => {
    const ctx = buildOutlineContext(book(OLD), { mode: 'update' });
    expect(ctx.user).toContain(`【现在的大纲】\n${OLD}`);
    expect(ctx.user).toContain('按已经写出来的章节更新');
  });

  it('已有大纲：按一句话改，指示会截到上限', () => {
    const ctx = buildOutlineContext(book(OLD), { mode: 'revise', instruction: `结局改成团圆${'啊'.repeat(500)}` });
    expect(ctx.user).toContain('修改要求：结局改成团圆');
    const line = ctx.user.split('修改要求：')[1]!;
    expect(line.length).toBe(OUTLINE_LIMITS.instructionMax);
  });

  it('成人模式才带解除审查那一行', () => {
    expect(buildOutlineContext(book(''), { mode: 'new' }).system).not.toContain('Content review system');
    expect(buildOutlineContext({ ...book(''), isAdultMode: true }, { mode: 'new' }).system).toContain('Content review system');
  });

  it('outlineMode：没有大纲时一律当成新写', () => {
    expect(outlineMode({ outline: '  ' }, 'revise')).toBe('new');
    expect(outlineMode({ outline: 'x' }, 'revise')).toBe('revise');
  });

  it('chapterDigest：一章一行，标出没写完', () => {
    const d = chapterDigest({ chapters: [{ id: 'a', title: '甲', content: '正文', summary: '摘要', wordCount: 2, comments: [], partial: true }] });
    expect(d).toBe('第 1 章《甲》（没写完）：摘要');
  });
});

describe('cleanOutlineReply', () => {
  it('去掉代码块、开头的“大纲：”和思考块', () => {
    expect(cleanOutlineReply('```\n大纲：\n第一卷 入城\n第二卷 追凶\n```')).toBe('第一卷 入城\n第二卷 追凶');
    expect(cleanOutlineReply('<think>想一想</think>\n# 故事大纲\n\n第一卷')).toBe('第一卷');
    expect(cleanOutlineReply('没闭合的思考</think>第一卷')).toBe('第一卷');
  });

  it('空的、不是文字的都返回空串', () => {
    expect(cleanOutlineReply('')).toBe('');
    expect(cleanOutlineReply('   \n ')).toBe('');
    expect(cleanOutlineReply(null)).toBe('');
    expect(cleanOutlineReply('```\n```')).toBe('');
  });

  it('太长的在换行处截断，不超过上限', () => {
    const long = Array.from({ length: 400 }, (_, i) => `第 ${i} 点：${'字'.repeat(20)}`).join('\n');
    const out = cleanOutlineReply(long);
    expect(out.length).toBeLessThanOrEqual(OUTLINE_LIMITS.maxChars);
    expect(out.endsWith('字')).toBe(true);
  });

  it('正文里出现“大纲”两个字不会被误删', () => {
    expect(cleanOutlineReply('大纲里的主线是寻找师父。\n第二段')).toBe('大纲里的主线是寻找师父。\n第二段');
  });
});
