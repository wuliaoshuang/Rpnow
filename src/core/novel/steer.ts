/**
 * Plot steering data for a book (batch 3): chapter plans (细纲), must-not-violate
 * rules (设定铁律) and per-chapter writing options (本章开关).
 *
 * Everything here is pure. All three live on the book as OPTIONAL fields, so a
 * book saved before batch 3 has none of them and behaves exactly as before.
 * The readers (`bookPlans` / `bookRules` / `bookOptions`) are defensive: stored
 * data that is missing or malformed reads as "nothing set", never as a crash.
 *
 * How the pieces combine in a writing request (see `buildNovelContext`):
 *   设定铁律   → system block, always, for every kind of request;
 *   本章细纲   → what happens in this chapter;
 *   本章走向   → the direction the user picked before writing;
 *   本章开关   → viewpoint / cast / pace / ending;
 *   本章指示   → the user's own sentence, sent LAST and wins on conflict.
 */

import type { NovelBook, NovelCharacter } from './types.js';

export interface NovelPlan {
  id: string;
  /** One sentence: what this chapter is about. */
  text: string;
  /** Already used for a chapter. */
  done?: boolean;
  /** The chapter that was written from this plan. */
  chapterId?: string;
}

export interface NovelRule {
  id: string;
  text: string;
  /** Switched off: kept in the list but not sent. */
  off?: boolean;
}

export type ChapterPace = 'setup' | 'climax' | 'transition';
export type ChapterEnding = 'cliff' | 'calm';

export interface ChapterOptions {
  /** Viewpoint character id. */
  pov?: string;
  /** Character ids that appear in this chapter. */
  cast?: string[];
  pace?: ChapterPace;
  ending?: ChapterEnding;
}

/** Caps (only changed here). */
export const STEER_LIMITS = {
  maxRules: 30,
  ruleChars: 200,
  maxPlans: 100,
  planChars: 200,
  directionChars: 300,
  steerChars: 300,
} as const;

export const PACE_LABEL: Record<ChapterPace, string> = { setup: '铺垫', climax: '高潮', transition: '过渡' };
export const ENDING_LABEL: Record<ChapterEnding, string> = { cliff: '悬念', calm: '平收' };

const PACE_TEXT: Record<ChapterPace, string> = {
  setup: '铺垫——放慢，交代人物处境、埋下后面要用的线索，不急着出大事',
  climax: '高潮——冲突在这一章爆发，节奏要快，情绪要顶上去',
  transition: '过渡——承上启下，篇幅克制，把人物和场景带到下一段剧情',
};
const ENDING_TEXT: Record<ChapterEnding, string> = {
  cliff: '悬念——结尾停在最让人想看下一章的地方，不要把事情交代完',
  calm: '平收——这一章的事在结尾有个着落，平稳收住，不留钩子',
};

let steerSeq = 0;
/** A new id for a plan or a rule. */
export function newSteerId(prefix: 'plan' | 'rule'): string {
  steerSeq = (steerSeq + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}_${steerSeq.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** One line of user text: line breaks and runs of spaces collapsed, trimmed, capped (by character, not UTF-16 unit). */
export function cleanLine(text: unknown, maxChars: number): string {
  if (typeof text !== 'string') return '';
  const one = text.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() : one;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/* ------------------------------------------------------------------ 细纲 */

/** The book's plans, read defensively (anything malformed is dropped). */
export function bookPlans(book: Pick<NovelBook, 'plans'>): NovelPlan[] {
  const raw: unknown = book.plans;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: NovelPlan[] = [];
  for (const p of raw as unknown[]) {
    if (!isRecord(p) || typeof p.id !== 'string' || !p.id || seen.has(p.id)) continue;
    const text = cleanLine(p.text, STEER_LIMITS.planChars);
    if (!text) continue;
    seen.add(p.id);
    out.push({
      id: p.id,
      text,
      ...(p.done === true ? { done: true } : {}),
      ...(typeof p.chapterId === 'string' && p.chapterId ? { chapterId: p.chapterId } : {}),
    });
    if (out.length >= STEER_LIMITS.maxPlans) break;
  }
  return out;
}

export function addPlans(plans: readonly NovelPlan[], texts: readonly string[], makeId: () => string = () => newSteerId('plan')): NovelPlan[] {
  const out = [...plans];
  for (const t of texts) {
    if (out.length >= STEER_LIMITS.maxPlans) break;
    const text = cleanLine(t, STEER_LIMITS.planChars);
    if (text) out.push({ id: makeId(), text });
  }
  return out;
}

/** Edit a plan's text. An empty text leaves the plan unchanged (delete is explicit). */
export function editPlan(plans: readonly NovelPlan[], id: string, text: string): NovelPlan[] {
  const clean = cleanLine(text, STEER_LIMITS.planChars);
  if (!clean) return [...plans];
  return plans.map((p) => (p.id === id ? { ...p, text: clean } : p));
}

export function removePlan(plans: readonly NovelPlan[], id: string): NovelPlan[] {
  return plans.filter((p) => p.id !== id);
}

/** Move an item one step up (-1) or down (+1). Out-of-range moves change nothing. */
export function moveItem<T extends { id: string }>(items: readonly T[], id: string, dir: -1 | 1): T[] {
  const at = items.findIndex((p) => p.id === id);
  const to = at + dir;
  if (at < 0 || to < 0 || to >= items.length) return [...items];
  const out = [...items];
  const [it] = out.splice(at, 1);
  out.splice(to, 0, it!);
  return out;
}

/**
 * The plan the next new chapter will use: the one the user marked as next
 * (when it still exists and is unused), otherwise the first unused plan.
 */
export function nextPlan(plans: readonly NovelPlan[], nextPlanId?: string): NovelPlan | undefined {
  const marked = nextPlanId ? plans.find((p) => p.id === nextPlanId && !p.done) : undefined;
  return marked ?? plans.find((p) => !p.done);
}

/**
 * Mark `planId` as used for `chapterId`. The "next" marker moves on to the
 * first unused plan after it (wrapping to the first unused one), so a
 * multi-chapter run takes the plans in order.
 */
export function consumePlan(
  plans: readonly NovelPlan[],
  planId: string,
  chapterId: string,
): { plans: NovelPlan[]; nextPlanId: string | undefined } {
  const at = plans.findIndex((p) => p.id === planId);
  if (at < 0) return { plans: [...plans], nextPlanId: nextPlan(plans)?.id };
  const out = plans.map((p, i) => (i === at ? { ...p, done: true, chapterId } : p));
  const after = out.slice(at + 1).find((p) => !p.done) ?? out.find((p) => !p.done);
  return { plans: out, nextPlanId: after?.id };
}

/** Put a used plan back in the queue (its chapter link is dropped). */
export function reopenPlan(plans: readonly NovelPlan[], id: string): NovelPlan[] {
  return plans.map((p) => (p.id === id ? { id: p.id, text: p.text } : p));
}

/** The plan a chapter was written from, if any. */
export function planForChapter(plans: readonly NovelPlan[], chapterId: string | undefined): NovelPlan | undefined {
  return chapterId ? plans.find((p) => p.chapterId === chapterId) : undefined;
}

/* ------------------------------------------------------------------ 铁律 */

export function bookRules(book: Pick<NovelBook, 'rules'>): NovelRule[] {
  const raw: unknown = book.rules;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: NovelRule[] = [];
  for (const r of raw as unknown[]) {
    if (!isRecord(r) || typeof r.id !== 'string' || !r.id || seen.has(r.id)) continue;
    const text = cleanLine(r.text, STEER_LIMITS.ruleChars);
    if (!text) continue;
    seen.add(r.id);
    out.push({ id: r.id, text, ...(r.off === true ? { off: true } : {}) });
    if (out.length >= STEER_LIMITS.maxRules) break;
  }
  return out;
}

export function addRule(rules: readonly NovelRule[], text: string, makeId: () => string = () => newSteerId('rule')): NovelRule[] {
  const clean = cleanLine(text, STEER_LIMITS.ruleChars);
  if (!clean || rules.length >= STEER_LIMITS.maxRules) return [...rules];
  return [...rules, { id: makeId(), text: clean }];
}

export function editRule(rules: readonly NovelRule[], id: string, text: string): NovelRule[] {
  const clean = cleanLine(text, STEER_LIMITS.ruleChars);
  if (!clean) return [...rules];
  return rules.map((r) => (r.id === id ? { ...r, text: clean } : r));
}

export function removeRule(rules: readonly NovelRule[], id: string): NovelRule[] {
  return rules.filter((r) => r.id !== id);
}

export function toggleRule(rules: readonly NovelRule[], id: string, on: boolean): NovelRule[] {
  return rules.map((r) => {
    if (r.id !== id) return r;
    return on ? { id: r.id, text: r.text } : { ...r, off: true };
  });
}

/** The rules that are actually sent: switched on, in order. */
export function activeRules(rules: readonly NovelRule[]): NovelRule[] {
  return rules.filter((r) => !r.off && r.text.trim()).slice(0, STEER_LIMITS.maxRules);
}

export function rulesStats(rules: readonly NovelRule[]): { total: number; enabled: number; chars: number } {
  const on = activeRules(rules);
  return { total: rules.length, enabled: on.length, chars: on.reduce((s, r) => s + [...r.text].length, 0) };
}

export const RULES_HEADING = '【设定铁律】';

/** The labelled block sent with every request. Empty string when no rule is on. */
export function rulesBlock(rules: readonly NovelRule[]): string {
  const on = activeRules(rules);
  if (!on.length) return '';
  return [
    `${RULES_HEADING}（下面每一条都是这本书里已经定死的事实。任何情况下都不能违背、不能改写、不能当作没有；和别的要求冲突时，以铁律为准）`,
    ...on.map((r, i) => `${i + 1}. ${r.text}`),
  ].join('\n');
}

/** One-line reminder placed at the end of the user message (models weigh the end most). */
export function rulesReminder(rules: readonly NovelRule[]): string {
  return activeRules(rules).length ? `动笔前先逐条对照${RULES_HEADING}，写出来的内容一条都不能违背。` : '';
}

/* ------------------------------------------------------------------ 本章开关 */

const PACES: readonly ChapterPace[] = ['setup', 'climax', 'transition'];
const ENDINGS: readonly ChapterEnding[] = ['cliff', 'calm'];

/**
 * Read options defensively and against the book's CURRENT characters:
 * a viewpoint or cast member that no longer exists is dropped.
 */
export function resolveOptions(raw: unknown, characters: readonly NovelCharacter[]): ChapterOptions {
  if (!isRecord(raw)) return {};
  const ids = new Set(characters.filter((c) => c.name.trim()).map((c) => c.id));
  const out: ChapterOptions = {};
  if (typeof raw.pov === 'string' && ids.has(raw.pov)) out.pov = raw.pov;
  if (Array.isArray(raw.cast)) {
    const cast = [...new Set((raw.cast as unknown[]).filter((x): x is string => typeof x === 'string' && ids.has(x)))];
    if (cast.length) out.cast = cast;
  }
  if (PACES.includes(raw.pace as ChapterPace)) out.pace = raw.pace as ChapterPace;
  if (ENDINGS.includes(raw.ending as ChapterEnding)) out.ending = raw.ending as ChapterEnding;
  return out;
}

export function bookOptions(book: Pick<NovelBook, 'chapterOptions' | 'characters'>): ChapterOptions {
  return resolveOptions(book.chapterOptions, book.characters);
}

export function hasOptions(o: ChapterOptions | undefined): boolean {
  return !!o && (!!o.pov || !!o.cast?.length || !!o.pace || !!o.ending);
}

function nameOf(characters: readonly NovelCharacter[], id: string): string {
  return (characters.find((c) => c.id === id)?.name ?? '').trim();
}

/** Names of the cast, in the book's character order. */
export function castNames(o: ChapterOptions, characters: readonly NovelCharacter[]): string[] {
  const set = new Set(o.cast ?? []);
  return characters.filter((c) => set.has(c.id)).map((c) => c.name.trim()).filter(Boolean);
}

/** The lines sent to the model. Empty array when nothing is set. */
export function optionsLines(raw: ChapterOptions | undefined, characters: readonly NovelCharacter[]): string[] {
  const o = resolveOptions(raw, characters);
  const lines: string[] = [];
  if (o.pov) lines.push(`视角：全章跟着「${nameOf(characters, o.pov)}」的视角写，只写这个人看得到、想得到的东西`);
  const cast = castNames(o, characters);
  if (cast.length) lines.push(`出场角色：${cast.join('、')}（这一章主要写这几个人，他们都要出场；没列出来的角色尽量不出场）`);
  if (o.pace) lines.push(`节奏：${PACE_TEXT[o.pace]}`);
  if (o.ending) lines.push(`结尾：${ENDING_TEXT[o.ending]}`);
  return lines;
}

/** Short summary for the UI, e.g. 「视角 林晚 · 出场 2 人 · 高潮 · 悬念结尾」. Empty string when nothing is set. */
export function optionsSummary(raw: ChapterOptions | undefined, characters: readonly NovelCharacter[]): string {
  const o = resolveOptions(raw, characters);
  const parts: string[] = [];
  if (o.pov) parts.push(`视角 ${nameOf(characters, o.pov)}`);
  const cast = castNames(o, characters);
  if (cast.length) parts.push(cast.length <= 2 ? `出场 ${cast.join('、')}` : `出场 ${cast.length} 人`);
  if (o.pace) parts.push(PACE_LABEL[o.pace]);
  if (o.ending) parts.push(`${ENDING_LABEL[o.ending]}结尾`);
  return parts.join(' · ');
}

/**
 * Code-side check after a chapter is written: which of the chosen cast never
 * appear in the text. (The model does not always follow the cast line.)
 */
export function missingCast(content: string, raw: ChapterOptions | undefined, characters: readonly NovelCharacter[]): string[] {
  const o = resolveOptions(raw, characters);
  return castNames(o, characters).filter((n) => !content.includes(n));
}

/**
 * Move a plan one step among the plans of the same kind (unused ones are
 * shown as their own list, so "up" means "before the previous unused plan").
 */
export function movePlan(plans: readonly NovelPlan[], id: string, dir: -1 | 1): NovelPlan[] {
  const at = plans.findIndex((p) => p.id === id);
  if (at < 0) return [...plans];
  const kind = !!plans[at]!.done;
  let to = at + dir;
  while (to >= 0 && to < plans.length && !!plans[to]!.done !== kind) to += dir;
  if (to < 0 || to >= plans.length) return [...plans];
  const out = [...plans];
  [out[at], out[to]] = [out[to]!, out[at]!];
  return out;
}
