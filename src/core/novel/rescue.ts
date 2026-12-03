/**
 * Batch 3 request builders and reply handling that are not "write a whole
 * chapter": 先出 3 个走向, 按大纲拆细纲, 局部改写, 从这里往后重写.
 *
 * All pure. Model replies are parsed defensively: bad output yields fewer (or
 * zero) items, never an exception. Partial rewrite is spliced by offsets and
 * re-verified at apply time, so text outside the passage is byte-identical.
 */

import { bookRules, cleanLine, rulesReminder, STEER_LIMITS } from './steer.js';
import { buildNovelSystem, priorChaptersBlock, SUMMARY_SEPARATOR, type NovelBook } from './types.js';

/* ------------------------------------------------------------------ 列表回复 */

const ITEM_KEYS = ['text', 'direction', 'plan', 'content', 'summary', 'desc', 'description', '走向', '细纲', '内容'];

function itemText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const k of ITEM_KEYS) if (typeof o[k] === 'string' && (o[k] as string).trim()) return o[k] as string;
    // { title, ... } style: join the string values.
    const strings = Object.values(o).filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    return strings.join('：');
  }
  return '';
}

function fromJson(text: string): string[] | null {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  candidates.push(text);
  const a = text.indexOf('[');
  const b = text.lastIndexOf(']');
  if (a >= 0 && b > a) candidates.push(text.slice(a, b + 1));
  const c = text.indexOf('{');
  const d = text.lastIndexOf('}');
  if (c >= 0 && d > c) candidates.push(text.slice(c, d + 1));
  for (const cand of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cand.trim());
    } catch {
      continue;
    }
    let arr: unknown[] | null = null;
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && typeof parsed === 'object') {
      arr = (Object.values(parsed as Record<string, unknown>).find((v) => Array.isArray(v)) as unknown[] | undefined) ?? null;
    }
    if (arr) return arr.map(itemText);
  }
  return null;
}

const LIST_MARK = /^\s*(?:[-*•·]+|(?:走向|方向|方案|细纲|第)?\s*[（(]?\s*(?:\d{1,3}|[一二三四五六七八九十]{1,3})\s*[）)]?\s*(?:章)?\s*[.．、:：)）-]+)\s*/;

function fromLines(text: string): string[] {
  const lines = text
    .replace(/```[a-z]*\s*/gi, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const marked = lines.filter((l) => LIST_MARK.test(l));
  // Numbered / bulleted lines when there are any; otherwise every non-empty line is an item.
  const use = marked.length > 0 ? marked : lines;
  return use.map((l) => l.replace(LIST_MARK, '').replace(/^\*\*(.*?)\*\*[:：]?\s*/, '$1：').trim());
}

/**
 * A model reply that should be a short list → clean one-line items.
 * JSON first (array, object holding an array, fenced or with chatter around
 * it), then numbered / bulleted lines. Empty, duplicate and over-long items
 * are cleaned; at most `max` are returned. Never throws.
 */
export function parseListReply(text: unknown, opts: { max: number; maxChars: number }): string[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  let items: string[];
  try {
    items = fromJson(text) ?? fromLines(text);
  } catch {
    items = [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    // Left-overs of cut-off JSON (`["…",`) and one pair of wrapping quotes; quotes inside the sentence stay.
    const clean = cleanLine(raw, opts.maxChars)
      .replace(/^[[\s]*["']+|["']+[\s,\]]*$/g, '')
      .replace(/^“([^“”]*)”$/, '$1')
      .replace(/^「([^「」]*)」$/, '$1')
      .trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= opts.max) break;
  }
  return out;
}

/* ------------------------------------------------------------------ 走向 */

export const DIRECTION_COUNT = 3;

export function parseDirections(text: unknown): string[] {
  return parseListReply(text, { max: DIRECTION_COUNT, maxChars: STEER_LIMITS.directionChars });
}

/** One request → 3 candidate directions for the next chapter (`book.chapters` = everything written so far). */
export function buildDirectionsContext(
  book: NovelBook,
  opts: { plan?: string; instruction?: string; avoid?: readonly string[] } = {},
): { system: string; user: string } {
  const prior = priorChaptersBlock(book.chapters);
  const chapterNo = book.chapters.length + 1;
  const parts: string[] = [];
  if (prior) parts.push(`【前文剧情】\n${prior}`);
  const plan = (opts.plan ?? '').trim();
  const instruction = (opts.instruction ?? '').trim();
  if (plan) parts.push(`【本章细纲】\n${plan}\n三个走向都要在这条细纲的范围里。`);
  if (instruction) parts.push(`【本章指示】\n${instruction}\n三个走向都要符合这句指示。`);
  const avoid = (opts.avoid ?? []).map((a) => a.trim()).filter(Boolean);
  if (avoid.length) parts.push(`【已经看过、不要再给的走向】\n${avoid.map((a) => `- ${a}`).join('\n')}`);
  parts.push(
    `现在先不要写正文。请为第 ${chapterNo} 章想 ${DIRECTION_COUNT} 个明显不同的走向，每个走向用一两句话说清这一章主要发生什么、落在哪里。` +
      `只输出一个 JSON 数组，里面是 ${DIRECTION_COUNT} 个字符串，例如 ["走向一","走向二","走向三"]，不要输出别的任何文字。`,
  );
  const reminder = rulesReminder(bookRules(book));
  if (reminder) parts.push(reminder);
  return { system: buildNovelSystem(book, { chapterFormat: false }), user: parts.join('\n\n') };
}

/* ------------------------------------------------------------------ 按大纲拆细纲 */

export const PLAN_DRAFT_COUNT = 8;

export function parsePlanDraft(text: unknown): string[] {
  return parseListReply(text, { max: PLAN_DRAFT_COUNT, maxChars: STEER_LIMITS.planChars });
}

/** One request → draft plans for the chapters after the ones already written or planned. */
export function buildPlanDraftContext(book: NovelBook, opts: { pending?: readonly string[] } = {}): { system: string; user: string } {
  const prior = priorChaptersBlock(book.chapters);
  const pending = (opts.pending ?? []).map((p) => p.trim()).filter(Boolean);
  const from = book.chapters.length + pending.length + 1;
  const parts: string[] = [];
  if (prior) parts.push(`【前文剧情】\n${prior}`);
  if (pending.length) parts.push(`【已经定好的细纲（接在它们后面往下排，不要重复）】\n${pending.map((p, i) => `第 ${book.chapters.length + i + 1} 章：${p}`).join('\n')}`);
  parts.push(
    `现在先不要写正文。请按故事大纲，从第 ${from} 章开始，往后排 ${PLAN_DRAFT_COUNT} 章的细纲：每章一句话，说清这一章发生什么；一章只推进一步，不要一章写完一大段剧情。` +
      `只输出一个 JSON 数组，里面是 ${PLAN_DRAFT_COUNT} 个字符串，按章节顺序排，不要输出别的任何文字。`,
  );
  const reminder = rulesReminder(bookRules(book));
  if (reminder) parts.push(reminder);
  return { system: buildNovelSystem(book, { chapterFormat: false }), user: parts.join('\n\n') };
}

/* ------------------------------------------------------------------ 段落定位 */

export interface ParagraphSpan {
  /** Offsets into the raw chapter content (UTF-16 units, like String.slice). */
  start: number;
  end: number;
  text: string;
}

/**
 * Where each displayed paragraph sits in the raw content. Matches
 * `toParagraphs` exactly: one span per non-blank line, without its leading
 * indent and trailing spaces, so `content.slice(start, end) === text`.
 */
export function paragraphSpans(content: string): ParagraphSpan[] {
  const out: ParagraphSpan[] = [];
  const re = /[^\n]*/g;
  let m: RegExpExecArray | null;
  let pos = 0;
  const src = content ?? '';
  while (pos <= src.length) {
    re.lastIndex = pos;
    m = re.exec(src);
    const line = m?.[0] ?? '';
    const lineStart = pos;
    pos = lineStart + line.length + 1;
    const lead = /^[\s\u3000]+/.exec(line)?.[0].length ?? 0;
    const body = line.slice(lead).replace(/\s+$/, '');
    if (body.length > 0) out.push({ start: lineStart + lead, end: lineStart + lead + body.length, text: body });
  }
  return out;
}

export interface PassageSpan {
  start: number;
  end: number;
  /** The text at [start, end) when the span was taken; checked again when applying. */
  original: string;
}

/** A whole paragraph as a passage. */
export function paragraphPassage(content: string, index: number): PassageSpan | null {
  const s = paragraphSpans(content)[index];
  return s ? { start: s.start, end: s.end, original: s.text } : null;
}

/**
 * A text selection (paragraph index + offset inside that paragraph, at both
 * ends, in any order) → a passage. Offsets are clamped; an empty selection
 * gives null.
 */
export function selectionPassage(
  content: string,
  a: { para: number; offset: number },
  b: { para: number; offset: number },
): PassageSpan | null {
  const spans = paragraphSpans(content);
  const at = (p: { para: number; offset: number }): number | null => {
    const s = spans[p.para];
    if (!s) return null;
    return s.start + Math.max(0, Math.min(s.text.length, Math.floor(p.offset)));
  };
  const x = at(a);
  const y = at(b);
  if (x === null || y === null) return null;
  let start = Math.min(x, y);
  let end = Math.max(x, y);
  // Do not cut a surrogate pair in half.
  const isLow = (i: number) => i > 0 && i < content.length && /[\uDC00-\uDFFF]/.test(content[i]!) && /[\uD800-\uDBFF]/.test(content[i - 1]!);
  if (isLow(start)) start -= 1;
  if (isLow(end)) end += 1;
  const original = content.slice(start, end);
  if (!original.trim()) return null;
  return { start, end, original };
}

/* ------------------------------------------------------------------ 局部改写 */

export const PASSAGE_OPEN = '<<<改写开始>>>';
export const PASSAGE_CLOSE = '<<<改写结束>>>';

/** One request → a replacement for the marked passage of chapter `chapterIndex`. */
export function buildPassageRewriteContext(
  book: NovelBook,
  chapterIndex: number,
  span: PassageSpan,
  instruction: string,
): { system: string; user: string } {
  const chapter = book.chapters[chapterIndex];
  const content = chapter?.content ?? '';
  const prior = priorChaptersBlock(book.chapters.slice(0, chapterIndex));
  const parts: string[] = [];
  if (prior) parts.push(`【前文剧情】\n${prior}`);
  parts.push(
    `【第 ${chapterIndex + 1} 章 ${chapter?.title ?? ''}（要改写的那一段夹在 ${PASSAGE_OPEN} 和 ${PASSAGE_CLOSE} 之间）】\n` +
      `${content.slice(0, span.start)}${PASSAGE_OPEN}${span.original}${PASSAGE_CLOSE}${content.slice(span.end)}`,
  );
  const ask = instruction.trim();
  if (ask) parts.push(`【怎么改】\n${ask}`);
  parts.push(
    '只改写夹在标记中间的那一段，前后的文字一个字都不会动，所以改完要和前后接得上。' +
      '只输出改写后的这一段正文：不要输出标记，不要输出标题、摘要、解释，也不要把前后的文字抄进来。',
  );
  const reminder = rulesReminder(bookRules(book));
  if (reminder) parts.push(reminder);
  return { system: buildNovelSystem(book, { chapterFormat: false }), user: parts.join('\n\n') };
}

/**
 * Clean a passage-rewrite reply: drop the markers, code fences, a summary the
 * model added anyway, and a leading label such as 「改写后：」.
 * Returns '' when nothing usable is left.
 */
export function cleanPassageReply(text: unknown): string {
  if (typeof text !== 'string') return '';
  let t = text;
  // When the model echoed the markers, what sits between them is the answer.
  const a = t.indexOf(PASSAGE_OPEN);
  const b = t.lastIndexOf(PASSAGE_CLOSE);
  if (a >= 0 && b > a) t = t.slice(a + PASSAGE_OPEN.length, b);
  t = t.split(PASSAGE_OPEN).join('').split(PASSAGE_CLOSE).join('');
  t = (t.split(SUMMARY_SEPARATOR)[0] ?? '').replace(/```[a-z]*\s*/gi, '');
  t = t.trim().replace(/^(?:改写后(?:的(?:段落|内容|正文|这一段))?|改写如下|以下是改写后的(?:段落|内容|正文))\s*[:：]\s*/, '');
  return t.trim();
}

export type PassageApply = { ok: true; content: string } | { ok: false; reason: 'changed' | 'empty' };

/**
 * Replace exactly [start, end). Everything before and after is taken from
 * `content` untouched. Refuses when the passage no longer reads as it did
 * when the span was taken (the chapter was edited meanwhile).
 */
export function applyPassageReplace(content: string, span: PassageSpan, replacement: string): PassageApply {
  if (!replacement.trim()) return { ok: false, reason: 'empty' };
  if (span.start < 0 || span.end > content.length || span.start >= span.end) return { ok: false, reason: 'changed' };
  if (content.slice(span.start, span.end) !== span.original) return { ok: false, reason: 'changed' };
  return { ok: true, content: content.slice(0, span.start) + replacement + content.slice(span.end) };
}

/* ------------------------------------------------------------------ 从这里往后重写 */

/** The part of the chapter that is kept when rewriting from paragraph `index` on (byte-for-byte prefix). */
export function headBefore(content: string, paragraphIndex: number): string | null {
  const s = paragraphSpans(content)[paragraphIndex];
  if (!s) return null;
  // Cut at the start of the paragraph's line, so its indent is regenerated too.
  const lineStart = content.lastIndexOf('\n', s.start - 1) + 1;
  return content.slice(0, lineStart);
}

/** head + regenerated tail. The head is never altered; leading blank space of the new text is dropped. */
export function joinRedo(head: string, more: string): string {
  return head + more.replace(/^\s+/, '').replace(/\s+$/, '');
}
