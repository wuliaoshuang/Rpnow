/**
 * 伏笔本 (batch 4, item 14): what was planted, where, and whether it was paid off.
 *
 * Lives on the book as the OPTIONAL `foreshadows` field (old books have none).
 * Chapters are referenced by their stable id, so reordering chapters keeps the
 * links. Open items are sent with every chapter-writing request in one short
 * labelled block (capped). Nothing here calls the model; the optional
 * 「从这一章找伏笔」 request is built here and only sent on the user's tap.
 *
 * All pure; stored data is read defensively.
 */

import { parseListReply } from './rescue.js';
import { bookPlans, cleanLine } from './steer.js';
import { buildNovelSystem, totalWords, type NovelBook } from './types.js';

export interface Foreshadow {
  id: string;
  text: string;
  /** Chapter it was planted in (stable chapter id). */
  plantedIn?: string;
  /** Paid off. */
  resolved?: boolean;
  /** Chapter it was paid off in. */
  resolvedIn?: string;
}

/** Caps (only changed here; stated in the UI). */
export const FORESHADOW_LIMITS = {
  max: 60,
  chars: 120,
  /** How many open items go into a writing request. */
  sendMax: 12,
  /** How many proposals 「从这一章找伏笔」 shows. */
  proposeMax: 6,
  /** Share of the word goal from which the reminder shows. */
  nearEndRatio: 0.8,
} as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

let seq = 0;
export function newForeshadowId(): string {
  seq = (seq + 1) % 1_000_000;
  return `fs_${Date.now().toString(36)}_${seq.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** The book's list, read defensively (anything malformed is dropped). */
export function bookForeshadows(book: Pick<NovelBook, 'foreshadows'>): Foreshadow[] {
  const raw: unknown = book.foreshadows;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Foreshadow[] = [];
  for (const f of raw as unknown[]) {
    if (!isRecord(f) || typeof f.id !== 'string' || !f.id || seen.has(f.id)) continue;
    const text = cleanLine(f.text, FORESHADOW_LIMITS.chars);
    if (!text) continue;
    seen.add(f.id);
    const resolved = f.resolved === true;
    out.push({
      id: f.id,
      text,
      ...(typeof f.plantedIn === 'string' && f.plantedIn ? { plantedIn: f.plantedIn } : {}),
      ...(resolved ? { resolved: true } : {}),
      ...(resolved && typeof f.resolvedIn === 'string' && f.resolvedIn ? { resolvedIn: f.resolvedIn } : {}),
    });
    if (out.length >= FORESHADOW_LIMITS.max) break;
  }
  return out;
}

export function addForeshadows(
  list: readonly Foreshadow[],
  texts: readonly string[],
  plantedIn?: string,
  makeId: () => string = newForeshadowId,
): Foreshadow[] {
  const out = [...list];
  const have = new Set(out.map((f) => f.text));
  for (const t of texts) {
    if (out.length >= FORESHADOW_LIMITS.max) break;
    const text = cleanLine(t, FORESHADOW_LIMITS.chars);
    if (!text || have.has(text)) continue;
    have.add(text);
    out.push({ id: makeId(), text, ...(plantedIn ? { plantedIn } : {}) });
  }
  return out;
}

/** Edit the text. An empty text leaves the item unchanged (delete is explicit). */
export function editForeshadow(list: readonly Foreshadow[], id: string, text: string): Foreshadow[] {
  const clean = cleanLine(text, FORESHADOW_LIMITS.chars);
  if (!clean) return [...list];
  return list.map((f) => (f.id === id ? { ...f, text: clean } : f));
}

export function removeForeshadow(list: readonly Foreshadow[], id: string): Foreshadow[] {
  return list.filter((f) => f.id !== id);
}

/** Set / clear the chapter an item was planted in. */
export function plantForeshadow(list: readonly Foreshadow[], id: string, chapterId: string | undefined): Foreshadow[] {
  return list.map((f) => {
    if (f.id !== id) return f;
    const { plantedIn: _p, ...rest } = f;
    void _p;
    return chapterId ? { ...rest, plantedIn: chapterId } : rest;
  });
}

/** Mark as 已收 (optionally: in which chapter). */
export function resolveForeshadow(list: readonly Foreshadow[], id: string, chapterId?: string): Foreshadow[] {
  return list.map((f) => {
    if (f.id !== id) return f;
    const { resolvedIn: _r, ...rest } = f;
    void _r;
    return { ...rest, resolved: true, ...(chapterId ? { resolvedIn: chapterId } : {}) };
  });
}

/** Back to 埋下未收. */
export function reopenForeshadow(list: readonly Foreshadow[], id: string): Foreshadow[] {
  return list.map((f) => {
    if (f.id !== id) return f;
    const { resolved: _a, resolvedIn: _b, ...rest } = f;
    void _a;
    void _b;
    return rest;
  });
}

export function openForeshadows(list: readonly Foreshadow[]): Foreshadow[] {
  return list.filter((f) => !f.resolved);
}

/**
 * The open items a writing request carries: in list order, capped, without
 * the ones planted in a chapter that comes AFTER the one being written
 * (`laterChapterIds`; relevant when an earlier chapter is rewritten).
 */
export function foreshadowsToSend(list: readonly Foreshadow[], laterChapterIds: readonly string[] = []): Foreshadow[] {
  const later = new Set(laterChapterIds);
  return openForeshadows(list)
    .filter((f) => !f.plantedIn || !later.has(f.plantedIn))
    .slice(0, FORESHADOW_LIMITS.sendMax);
}

export function foreshadowStats(list: readonly Foreshadow[]): { open: number; resolved: number; sent: number } {
  const open = openForeshadows(list).length;
  return { open, resolved: list.length - open, sent: Math.min(open, FORESHADOW_LIMITS.sendMax) };
}

export const FORESHADOW_HEADING = '【还没收的伏笔】';

/** The labelled block for a writing request. Empty string when there is nothing to send. */
export function foreshadowBlock(
  book: Pick<NovelBook, 'foreshadows'>,
  chapterNumberOf: (chapterId: string) => number,
  laterChapterIds: readonly string[] = [],
): string {
  const items = foreshadowsToSend(bookForeshadows(book), laterChapterIds);
  if (!items.length) return '';
  return [
    `${FORESHADOW_HEADING}（共 ${items.length} 条。前面埋下、到现在还没交代的事。写的时候记着它们：不要写出和它们矛盾的内容，时机合适可以推进或收掉，不合适就先放着，不要硬收）`,
    ...items.map((f, i) => {
      const n = f.plantedIn ? chapterNumberOf(f.plantedIn) : 0;
      return `${i + 1}. ${f.text}${n > 0 ? `（第 ${n} 章埋下）` : ''}`;
    }),
  ].join('\n');
}

/**
 * The quiet "快完结了" reminder. Rule (kept simple so it can be explained):
 * there are open items AND either the word goal is ≥ 80% reached, or the book
 * has chapter plans and every one of them has been used.
 */
export function foreshadowReminder(book: NovelBook): { open: number; why: 'goal' | 'plans'; percent?: number } | null {
  const open = openForeshadows(bookForeshadows(book)).length;
  if (!open) return null;
  const goal = book.wordGoal ?? 0;
  if (goal > 0) {
    const ratio = totalWords(book) / goal;
    if (ratio >= FORESHADOW_LIMITS.nearEndRatio) return { open, why: 'goal', percent: Math.min(100, Math.round(ratio * 100)) };
  }
  const plans = bookPlans(book);
  if (plans.length > 0 && plans.every((p) => p.done)) return { open, why: 'plans' };
  return null;
}

/* ------------------------------------------------------------------ 从这一章找伏笔 */

export const FORESHADOW_FIND_ASK = '找出这一章里新埋下的伏笔';

/** One request → foreshadowing planted in chapter `index` that is not in the list yet. */
export function buildForeshadowFindContext(book: NovelBook, index: number): { system: string; user: string } {
  const chapter = book.chapters[index];
  const existing = bookForeshadows(book);
  const parts: string[] = [];
  parts.push(`【第 ${index + 1} 章 ${chapter?.title ?? ''}】\n${chapter?.content ?? ''}`);
  if (existing.length) parts.push(`【伏笔本里已经记了的（不要重复）】\n${existing.map((f) => `- ${f.text}`).join('\n')}`);
  parts.push(
    `现在不要写正文。请${FORESHADOW_FIND_ASK}：这一章里提到了、但还没有交代清楚、后面需要回收的事（悬念、没解释的细节、没兑现的承诺、藏起来的东西）。` +
      `最多 ${FORESHADOW_LIMITS.proposeMax} 条，每条一句话。只输出一个 JSON 数组，里面是字符串；没有就输出 []。不要输出别的任何文字。`,
  );
  return { system: buildNovelSystem(book, { chapterFormat: false }), user: parts.join('\n\n') };
}

/** Reply → proposals (clean, capped, without the ones already in the list). Never throws. */
export function parseForeshadowProposals(text: unknown, existing: readonly Foreshadow[] = []): string[] {
  const have = new Set(existing.map((f) => f.text));
  return parseListReply(text, { max: FORESHADOW_LIMITS.proposeMax + existing.length, maxChars: FORESHADOW_LIMITS.chars })
    // A line of nothing but brackets / punctuation (e.g. a stray "{}") is not a foreshadowing item.
    .filter((t) => !have.has(t) && /[\p{L}\p{N}]/u.test(t))
    .slice(0, FORESHADOW_LIMITS.proposeMax);
}

/* ------------------------------------------------------------------ 导出 / 导入 */

export const FORESHADOW_OPEN_MARK = '[未收]';
export const FORESHADOW_DONE_MARK = '[已收]';

/** One line per item for the TXT export: `- [未收] 文字（埋于第 3 章；收于第 7 章）`. */
export function exportForeshadowLines(book: Pick<NovelBook, 'foreshadows' | 'chapters'>): string[] {
  const no = (id: string | undefined) => (id ? book.chapters.findIndex((c) => c.id === id) + 1 : 0);
  return bookForeshadows(book).map((f) => {
    const planted = no(f.plantedIn);
    const paid = f.resolved ? no(f.resolvedIn) : 0;
    const where = [planted > 0 ? `埋于第 ${planted} 章` : '', paid > 0 ? `收于第 ${paid} 章` : ''].filter(Boolean).join('；');
    return `- ${f.resolved ? FORESHADOW_DONE_MARK : FORESHADOW_OPEN_MARK} ${f.text}${where ? `（${where}）` : ''}`;
  });
}

const LINE = /^\s*-\s*\[(未收|已收)\]\s*(.*?)\s*$/;
const WHERE = /（(?:埋于第\s*(\d+)\s*章)?；?(?:收于第\s*(\d+)\s*章)?）$/;

/**
 * Parse exported lines back. `chapterIdAt(n)` returns the stable id of chapter
 * number `n` (1-based) or undefined when there is no such chapter.
 */
export function parseForeshadowLines(lines: readonly string[], chapterIdAt: (n: number) => string | undefined, idPrefix: string): Foreshadow[] {
  const out: Foreshadow[] = [];
  for (const line of lines) {
    const m = LINE.exec(line);
    if (!m) continue;
    let text = m[2] ?? '';
    let plantedIn: string | undefined;
    let resolvedIn: string | undefined;
    const w = WHERE.exec(text);
    if (w && (w[1] || w[2])) {
      text = text.slice(0, w.index);
      if (w[1]) plantedIn = chapterIdAt(Number(w[1]));
      if (w[2]) resolvedIn = chapterIdAt(Number(w[2]));
    }
    const clean = cleanLine(text, FORESHADOW_LIMITS.chars);
    if (!clean) continue;
    const resolved = m[1] === '已收';
    out.push({
      id: `fs_${idPrefix}_${out.length}`,
      text: clean,
      ...(plantedIn ? { plantedIn } : {}),
      ...(resolved ? { resolved: true } : {}),
      ...(resolved && resolvedIn ? { resolvedIn } : {}),
    });
    if (out.length >= FORESHADOW_LIMITS.max) break;
  }
  return out;
}
