/**
 * Find / replace across a book (pure, unit-tested).
 *
 * The query is a case-insensitive regular expression. A match knows whether
 * it sits in the chapter title or in the body and at which offset, so
 * 「替换当前」 changes exactly that one occurrence (it used to replace every
 * occurrence in the chapter).
 */

import { countWords, type NovelChapter } from './types.js';

export interface NovelMatch {
  /** 0-based chapter index. */
  chapter: number;
  where: 'title' | 'content';
  /** Offset inside the title or the body. */
  at: number;
  length: number;
  /** The matched text with a little text around it. */
  context: string;
  /** The same context split around the matched text, for highlighting: [before, hit, after]. */
  parts: [string, string, string];
}

/** Compile the query; throws the RegExp error for an invalid pattern. */
export function compileQuery(query: string): RegExp {
  return new RegExp(query, 'gi');
}

function partsOf(text: string, at: number, length: number): [string, string, string] {
  const from = Math.max(0, at - 10);
  const to = Math.min(text.length, at + length + 10);
  const flat = (t: string) => t.replace(/\s+/g, ' ');
  return [
    `${from > 0 ? '…' : ''}${flat(text.slice(from, at))}`,
    flat(text.slice(at, at + length)),
    `${flat(text.slice(at + length, to))}${to < text.length ? '…' : ''}`,
  ];
}

/** Every non-empty match, in reading order (title first, then body, chapter by chapter). */
export function findMatches(chapters: ReadonlyArray<Pick<NovelChapter, 'title' | 'content'>>, query: string): NovelMatch[] {
  if (!query.trim()) return [];
  const re = compileQuery(query);
  const found: NovelMatch[] = [];
  chapters.forEach((c, ci) => {
    for (const where of ['title', 'content'] as const) {
      const text = c[where] ?? '';
      for (const m of text.matchAll(re)) {
        const length = m[0]?.length ?? 0;
        if (length === 0) continue;
        const at = m.index ?? 0;
        const parts = partsOf(text, at, length);
        found.push({ chapter: ci, where, at, length, context: parts.join(''), parts });
      }
    }
  });
  return found;
}

/** Replace exactly the one occurrence a match points at. Returns the same chapter when the text moved. */
export function replaceOne<T extends NovelChapter>(chapter: T, match: NovelMatch, query: string, replacement: string): T {
  const text = chapter[match.where] ?? '';
  const hit = text.slice(match.at, match.at + match.length);
  const single = new RegExp(query, 'i');
  if (!hit || !single.test(hit)) return chapter;
  const next = text.slice(0, match.at) + hit.replace(single, replacement) + text.slice(match.at + match.length);
  return withText(chapter, match.where, next);
}

/** Replace every occurrence in the title and the body of one chapter. */
export function replaceAllIn<T extends NovelChapter>(chapter: T, query: string, replacement: string): T {
  const title = (chapter.title ?? '').replace(compileQuery(query), replacement);
  const content = (chapter.content ?? '').replace(compileQuery(query), replacement);
  if (title === chapter.title && content === chapter.content) return chapter;
  return { ...chapter, title, content, wordCount: countWords(content) };
}

function withText<T extends NovelChapter>(chapter: T, where: 'title' | 'content', next: string): T {
  if (where === 'title') return { ...chapter, title: next };
  return { ...chapter, content: next, wordCount: countWords(next) };
}
