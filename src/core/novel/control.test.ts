/**
 * Batch 1 (剧情把控): what actually goes to the model.
 * 0a outline, 0b character role, 0c summaries for old chapters,
 * 1 本章指示, 7 接着写 request + append.
 */
import { describe, expect, it } from 'vitest';
import {
  NOVEL_CONTEXT_BUDGET,
  buildNovelContext,
  charactersPrompt,
  joinContinuation,
  newBook,
  newChapterId,
  parseContinuation,
  parseInterruptedChapter,
  pauseEachChapterOn,
  persistentChapter,
  planPriorChapters,
  SUMMARY_SEPARATOR,
  type NovelBook,
  type NovelChapter,
} from './types.js';

function ch(n: number, over: Partial<NovelChapter> = {}): NovelChapter {
  const content = over.content ?? `第${n}章正文内容-${'字'.repeat(20)}`;
  return { title: `标题${n}`, content, summary: `摘要${n}`, wordCount: [...content].length, comments: [], ...over };
}

function book(chapters: NovelChapter[], over: Partial<NovelBook> = {}): NovelBook {
  return newBook({ title: '雨镇', worldView: '常年下雨。', chapters, ...over });
}

describe('0a 故事大纲', () => {
  it('is sent in the system prompt when filled in', () => {
    const { system } = buildNovelContext(book([], { outline: '第一卷：进城。第二卷：背叛。' }));
    expect(system).toContain('故事大纲');
    expect(system).toContain('第一卷：进城。第二卷：背叛。');
  });

  it('is left out when empty or blank', () => {
    expect(buildNovelContext(book([], { outline: '' })).system).not.toContain('故事大纲');
    expect(buildNovelContext(book([], { outline: '  \n ' })).system).not.toContain('故事大纲');
    const old = book([]);
    delete (old as Partial<NovelBook>).outline; // a book saved before the field existed
    expect(buildNovelContext(old).system).not.toContain('故事大纲');
  });
});

describe('0b 角色身份', () => {
  it('is sent with the character', () => {
    const text = charactersPrompt([{ id: '1', name: '阿尔', role: '主角的师父', desc: '银发剑士' }]);
    expect(text).toContain('姓名：阿尔');
    expect(text).toContain('身份：主角的师父');
    expect(text).toContain('描述：银发剑士');
    const { system } = buildNovelContext(book([], { characters: [{ id: '1', name: '阿尔', role: '反派', desc: 'x' }] }));
    expect(system).toContain('身份：反派');
  });

  it('adds no 身份 line when the role is missing or blank', () => {
    expect(charactersPrompt([{ id: '1', name: '阿尔', desc: '剑士' }])).not.toContain('身份');
    expect(charactersPrompt([{ id: '1', name: '阿尔', role: '  ', desc: '剑士' }])).not.toContain('身份');
  });
});

describe('0c 前文：旧章发摘要，最近几章发全文', () => {
  const N = NOVEL_CONTEXT_BUDGET.recentFullChapters;

  it('the budget is the documented one', () => {
    expect(N).toBe(3);
    expect(NOVEL_CONTEXT_BUDGET.recentFullMaxChars).toBe(20000);
  });

  it('sends the most recent N chapters in full and older ones as summaries', () => {
    const chapters = [1, 2, 3, 4, 5, 6].map((n) => ch(n));
    expect(planPriorChapters(chapters)).toEqual(['summary', 'summary', 'summary', 'full', 'full', 'full']);
    const { user } = buildNovelContext(book(chapters));
    for (const n of [1, 2, 3]) {
      expect(user).toContain(`摘要${n}`);
      expect(user).not.toContain(`第${n}章正文内容`);
      expect(user).toContain(`第 ${n} 章 标题${n}（剧情摘要）`);
    }
    for (const n of [4, 5, 6]) {
      expect(user).toContain(`第${n}章正文内容`);
      expect(user).not.toContain(`摘要${n}`);
    }
    // order is preserved
    expect(user.indexOf('摘要1')).toBeLessThan(user.indexOf('摘要3'));
    expect(user.indexOf('摘要3')).toBeLessThan(user.indexOf('第4章正文内容'));
  });

  it('with N or fewer chapters everything is full text', () => {
    const chapters = [1, 2, 3].map((n) => ch(n));
    expect(planPriorChapters(chapters)).toEqual(['full', 'full', 'full']);
    expect(buildNovelContext(book(chapters)).user).not.toContain('剧情摘要）');
  });

  it('an old chapter with an empty summary falls back to its full text', () => {
    const chapters = [ch(1, { summary: '' }), ch(2, { summary: '   ' }), ch(3), ch(4), ch(5), ch(6)];
    expect(planPriorChapters(chapters)).toEqual(['full', 'full', 'summary', 'full', 'full', 'full']);
    const { user } = buildNovelContext(book(chapters));
    expect(user).toContain('第1章正文内容');
    expect(user).toContain('第2章正文内容');
    expect(user).toContain('摘要3');
    expect(user).not.toContain('第3章正文内容');
  });

  it('editing a summary changes the next request', () => {
    const chapters = [1, 2, 3, 4, 5].map((n) => ch(n));
    const before = buildNovelContext(book(chapters)).user;
    const edited = chapters.map((c, i) => (i === 0 ? { ...c, summary: '改过的摘要：他其实没死' } : c));
    const after = buildNovelContext(book(edited)).user;
    expect(after).not.toBe(before);
    expect(before).toContain('摘要1');
    expect(after).toContain('改过的摘要：他其实没死');
    expect(after).not.toContain('摘要1\n');
  });

  it('editing the summary of a recent (full-text) chapter does not change the request', () => {
    const chapters = [1, 2, 3, 4, 5].map((n) => ch(n));
    const before = buildNovelContext(book(chapters)).user;
    const edited = chapters.map((c, i) => (i === 4 ? { ...c, summary: '别的' } : c));
    expect(buildNovelContext(book(edited)).user).toBe(before);
  });

  it('the previous chapter is always full; other recent ones drop to summaries past the size budget', () => {
    const big = '长'.repeat(NOVEL_CONTEXT_BUDGET.recentFullMaxChars - 10);
    const chapters = [ch(1), ch(2, { content: 'B'.repeat(50) }), ch(3, { content: big }), ch(4, { content: big })];
    // 4 = previous chapter (always full, even alone over nothing); 3 would exceed the budget → summary;
    // 2 is small but older than a demoted chapter → summary as well (no gaps in the full-text tail).
    expect(planPriorChapters(chapters)).toEqual(['summary', 'summary', 'summary', 'full']);
    const huge = [ch(1), ch(2, { content: '巨'.repeat(NOVEL_CONTEXT_BUDGET.recentFullMaxChars * 2) })];
    expect(planPriorChapters(huge)).toEqual(['full', 'full'].map((m, i) => (i === 0 ? 'summary' : m)));
  });

  it('an unfinished prior chapter is labelled', () => {
    const { user } = buildNovelContext(book([ch(1, { partial: true, summary: '' })]));
    expect(user).toContain('第 1 章 标题1（未写完）');
  });
});

describe('1 本章指示', () => {
  it('is added to the 续写 request', () => {
    const { user } = buildNovelContext(book([ch(1)]), { instruction: '让两人第一次见面', wordCount: 2500 });
    expect(user).toContain('本章指示');
    expect(user).toContain('让两人第一次见面');
    expect(user).toContain('继续写下一章');
    expect(user).toContain('本章要求字数约 2500 字');
  });

  it('is absent when empty or blank', () => {
    expect(buildNovelContext(book([ch(1)])).user).not.toContain('本章指示');
    expect(buildNovelContext(book([ch(1)]), { instruction: '   ' }).user).not.toContain('本章指示');
  });

  it('works for the first chapter too', () => {
    const { user } = buildNovelContext(book([]), { instruction: '从一场葬礼写起' });
    expect(user).toContain('请写第一章。');
    expect(user).toContain('从一场葬礼写起');
  });

  it('重写 with an instruction also sends the old draft; without one it does not', () => {
    const prior = book([ch(1)]);
    const draft = { title: '旧标题', content: '旧稿正文ABC' };
    const withIns = buildNovelContext(prior, { instruction: '节奏太慢', rewriteDraft: draft }).user;
    expect(withIns).toContain('节奏太慢');
    expect(withIns).toContain('旧稿正文ABC');
    expect(withIns).toContain('第 2 章旧稿');
    const without = buildNovelContext(prior, { rewriteDraft: draft }).user;
    expect(without).not.toContain('旧稿正文ABC');
    expect(without).not.toContain('本章指示');
  });
});

describe('7 停止时保留半章 / 接着写', () => {
  it('keeps text that arrived before the stop as an unfinished chapter', () => {
    const kept = parseInterruptedChapter('雨夜归人\n雨顺着屋檐往下淌，他把手按在', 0);
    expect(kept).toEqual({ title: '雨夜归人', content: '雨顺着屋檐往下淌，他把手按在', summary: '', partial: true });
  });

  it('nothing arrived → nothing to keep', () => {
    expect(parseInterruptedChapter('', 0)).toBeNull();
    expect(parseInterruptedChapter('  \n ', 0)).toBeNull();
  });

  it('stopped after the summary separator → the chapter is complete', () => {
    const kept = parseInterruptedChapter(`标题\n正文写完了。\n${SUMMARY_SEPARATOR}\n概`, 0);
    expect(kept?.partial).toBe(false);
    expect(kept?.content).toBe('正文写完了。');
    expect(kept?.summary).toBe('概');
  });

  it('the 接着写 request carries the half chapter and asks to continue from its end', () => {
    const prior = book([ch(1), ch(2)]);
    const { user, system } = buildNovelContext(prior, {
      wordCount: 2500,
      continuePartial: { title: '半章', content: '他把手按在剑柄上，然后' },
    });
    expect(user).toContain('第 3 章 半章（已写部分）');
    expect(user).toContain('他把手按在剑柄上，然后');
    expect(user).toContain('继续往下写');
    expect(user).toContain('不要重复已写的内容');
    expect(user).not.toContain('继续写下一章');
    expect(user).toContain('第1章正文内容'); // prior chapters still there
    expect(user).toContain('本章要求总字数约 2500 字，已写约 11 字');
    expect(system).toContain(SUMMARY_SEPARATOR);
  });

  it('the continuation is appended, not replacing what was written', () => {
    const more = parseContinuation(`拔了出来。\n\n雨停了。\n${SUMMARY_SEPARATOR}\n他拔剑。`);
    expect(more).toEqual({ content: '拔了出来。\n\n雨停了。', summary: '他拔剑。', complete: true });
    expect(joinContinuation('他把手按在剑柄上，然后', more.content)).toBe('他把手按在剑柄上，然后拔了出来。\n\n雨停了。');
  });

  it('joins with a paragraph break only when the model started a new paragraph', () => {
    expect(joinContinuation('第一段。', '\n\n第二段。')).toBe('第一段。\n\n第二段。');
    expect(joinContinuation('第一段。\n', '\n第二段。')).toBe('第一段。\n\n第二段。');
    expect(joinContinuation('半句', '后半句')).toBe('半句后半句');
    expect(joinContinuation('', '\n开头')).toBe('开头');
    expect(joinContinuation('原文', '   ')).toBe('原文');
  });

  it('a continuation without the separator is not complete', () => {
    expect(parseContinuation('后面又写了一点')).toEqual({ content: '后面又写了一点', summary: '', complete: false });
  });
});

describe('new optional fields stay backward compatible', () => {
  it('每章写完停一下 defaults to on for books saved before the field existed', () => {
    expect(pauseEachChapterOn({})).toBe(true);
    expect(pauseEachChapterOn({ pauseEachChapter: true })).toBe(true);
    expect(pauseEachChapterOn({ pauseEachChapter: false })).toBe(false);
    expect('pauseEachChapter' in newBook()).toBe(false);
  });

  it('persistentChapter drops transient UI state and keeps id / partial only when set', () => {
    const c: NovelChapter = {
      title: 't',
      content: 'c',
      summary: 's',
      wordCount: 1,
      comments: [],
      isExpanded: true,
      tempContent: 'x',
      tempTitle: 'y',
      showSummary: true,
    };
    expect(persistentChapter(c)).toEqual({ title: 't', content: 'c', summary: 's', wordCount: 1, comments: [] });
    expect(persistentChapter({ ...c, id: 'ch_1', partial: true })).toEqual({
      id: 'ch_1',
      title: 't',
      content: 'c',
      summary: 's',
      wordCount: 1,
      comments: [],
      partial: true,
    });
  });

  it('chapter ids are unique', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newChapterId()));
    expect(ids.size).toBe(200);
  });
});
