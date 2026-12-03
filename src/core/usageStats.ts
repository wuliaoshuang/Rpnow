/**
 * Usage statistics (用量统计) — pure aggregation over usage buckets.
 *
 * `core/usage.ts` keeps two things: a capped per-request log (明细) and an
 * aggregate — one bucket per local day × hour × source × sub-kind × model ×
 * owner. Everything the usage page draws (totals, heatmaps, charts, tables)
 * is computed here from the buckets, so the numbers never depend on how many
 * detail rows are still kept.
 *
 * No React, no storage, no network: unit-testable as-is.
 */

// ------------------------------------------------------------------ sources

/** Top-level bucket a request is filed under. Sources never mix. */
export type UsageSource = 'roleplay' | 'phone' | 'novel' | 'memory' | 'image' | 'other';

export const USAGE_SOURCES: Array<{ id: UsageSource; label: string }> = [
  { id: 'roleplay', label: '角色扮演' },
  { id: 'phone', label: '小手机' },
  { id: 'novel', label: '小说' },
  { id: 'memory', label: '记忆与向量' },
  { id: 'image', label: '生图辅助' },
  { id: 'other', label: '其他' },
];

export const USAGE_SOURCE_LABEL: Record<UsageSource, string> = {
  roleplay: '角色扮演',
  phone: '小手机',
  novel: '小说',
  memory: '记忆与向量',
  image: '生图辅助',
  other: '其他',
};

/** Sub-kind labels. An unknown sub falls back to its raw id. */
export const USAGE_SUB_LABEL: Record<string, string> = {
  'roleplay.reply': '聊天回复',
  'roleplay.suggest': '回复建议',
  'roleplay.template': '界面模板分析',
  'phone.wechat': '微信回复',
  'phone.group': '群聊回复',
  'phone.moments': '朋友圈',
  'phone.diary': '日记',
  'phone.fortune': '运势与塔罗',
  'novel.continue': '续写',
  'novel.resume': '接着写',
  'novel.rewrite': '重写',
  'novel.branch': '再写一条路',
  'novel.passage': '局部改写',
  'novel.directions': '先看走向',
  'novel.plans': '拆细纲',
  'novel.smooth': '顺一遍',
  'novel.drift': '跑偏检查',
  'novel.foreshadow': '找伏笔',
  'novel.outline': 'AI 写大纲',
  'novel.review': '书评团',
  'novel.comments': '评论区',
  'memory.summary': '记忆总结',
  'memory.embedding': '向量',
  'image.tag': 'Tag 转写',
  'image.prompt': '生图提示词',
  'other.cardgen': 'AI 生成角色卡',
  'other.cardedit': 'AI 改角色卡',
  'other.probe': '连接测试',
  'other.misc': '未分类',
};

export function isUsageSource(v: unknown): v is UsageSource {
  return v === 'roleplay' || v === 'phone' || v === 'novel' || v === 'memory' || v === 'image' || v === 'other';
}

export function subLabel(sub: string): string {
  return USAGE_SUB_LABEL[sub] ?? sub;
}

/** Default sub-kind when a request carries a source but no sub. */
export function defaultSub(source: UsageSource): string {
  switch (source) {
    case 'roleplay':
      return 'roleplay.reply';
    case 'memory':
      return 'memory.summary';
    case 'image':
      return 'image.tag';
    default:
      return `${source}.misc`;
  }
}

/** Old records only have `kind` (chat / memory / embedding). Map, never drop. */
export function legacySource(kind: string | undefined): { source: UsageSource; sub: string } {
  if (kind === 'memory') return { source: 'memory', sub: 'memory.summary' };
  if (kind === 'embedding') return { source: 'memory', sub: 'memory.embedding' };
  if (kind === 'chat') return { source: 'roleplay', sub: 'roleplay.reply' };
  return { source: 'other', sub: 'other.misc' };
}

// --------------------------------------------------------------------- time

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local calendar day of an instant: `YYYY-MM-DD` in the device's timezone. */
export function localDay(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local hour 0–23 of an instant. */
export function localHour(at: number): number {
  return new Date(at).getHours();
}

/** Parse `YYYY-MM-DD` as a local-midnight Date. */
export function dayToDate(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

/** Shift a day string by whole days (DST-safe: works on calendar fields). */
export function addDays(day: string, delta: number): string {
  const d = dayToDate(day);
  d.setDate(d.getDate() + delta);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Monday-first weekday index 0–6 (周一 = 0 … 周日 = 6). */
export function weekdayIndex(day: string): number {
  return (dayToDate(day).getDay() + 6) % 7;
}

export const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** Inclusive list of days from `from` to `to`. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let cur = from;
  // Hard stop so a bad range can never loop forever.
  for (let i = 0; i < 4000 && cur <= to; i++) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

export type UsageRange = 'today' | '7d' | '30d' | 'all';

export const USAGE_RANGES: Array<{ id: UsageRange; label: string }> = [
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'all', label: '全部' },
];

/** First day (inclusive) of a range that ends today; `undefined` = no lower bound. */
export function rangeStart(range: UsageRange, today: string): string | undefined {
  if (range === 'today') return today;
  if (range === '7d') return addDays(today, -6);
  if (range === '30d') return addDays(today, -29);
  return undefined;
}

// ------------------------------------------------------------------ buckets

/** One aggregate cell. Short keys: thousands of these are stored. */
export interface UsageBucket {
  /** Local day `YYYY-MM-DD`. */
  d: string;
  /** Local hour 0–23. */
  h: number;
  /** Source. */
  s: UsageSource;
  /** Sub-kind. */
  sub: string;
  /** Model ('' = unknown). */
  m: string;
  /** Owner id ('' = none). */
  o: string;
  /** Requests. */
  n: number;
  /** Input tokens. */
  i: number;
  /** Cached input tokens. */
  c: number;
  /** Output tokens. */
  out: number;
  /** Reasoning tokens. */
  r: number;
  /** Requests whose counts are estimated. */
  e: number;
  /** Wall-clock ms. */
  ms: number;
}

/** The fields of one request that aggregation needs. */
export interface UsageSample {
  at: number;
  source: UsageSource;
  sub: string;
  model?: string;
  ownerId?: string;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  durationMs?: number;
  estimated?: boolean;
}

export function bucketKey(b: Pick<UsageBucket, 'd' | 'h' | 's' | 'sub' | 'm' | 'o'>): string {
  return `${b.d}|${b.h}|${b.s}|${b.sub}|${b.m}|${b.o}`;
}

function num(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Fold one request into the bucket map (mutates `map`). */
export function addSample(map: Map<string, UsageBucket>, s: UsageSample): UsageBucket {
  const head = { d: localDay(s.at), h: localHour(s.at), s: s.source, sub: s.sub, m: s.model ?? '', o: s.ownerId ?? '' };
  const key = bucketKey(head);
  let b = map.get(key);
  if (!b) {
    b = { ...head, n: 0, i: 0, c: 0, out: 0, r: 0, e: 0, ms: 0 };
    map.set(key, b);
  }
  b.n += 1;
  b.i += num(s.inputTokens);
  b.c += num(s.cachedTokens);
  b.out += num(s.outputTokens);
  b.r += num(s.reasoningTokens);
  b.e += s.estimated ? 1 : 0;
  b.ms += num(s.durationMs);
  return b;
}

export function bucketsFromSamples(samples: UsageSample[]): UsageBucket[] {
  const map = new Map<string, UsageBucket>();
  for (const s of samples) addSample(map, s);
  return [...map.values()];
}

/** Validate a stored bucket; anything malformed is dropped rather than trusted. */
export function sanitizeBucket(raw: unknown): UsageBucket | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.d)) return null;
  const h = Number(b.h);
  if (!Number.isInteger(h) || h < 0 || h > 23) return null;
  const s = isUsageSource(b.s) ? b.s : 'other';
  return {
    d: b.d,
    h,
    s,
    sub: typeof b.sub === 'string' && b.sub ? b.sub : defaultSub(s),
    m: typeof b.m === 'string' ? b.m : '',
    o: typeof b.o === 'string' ? b.o : '',
    n: num(b.n as number),
    i: num(b.i as number),
    c: num(b.c as number),
    out: num(b.out as number),
    r: num(b.r as number),
    e: num(b.e as number),
    ms: num(b.ms as number),
  };
}

// ---------------------------------------------------------------- filtering

export interface UsageFilter {
  source?: UsageSource | 'all';
  /** Exact model; `undefined` / 'all' = every model. */
  model?: string;
  /** Only this chat / book. */
  ownerId?: string;
  /** Inclusive lower / upper local day. */
  fromDay?: string;
  toDay?: string;
}

export function filterBuckets(buckets: UsageBucket[], f: UsageFilter): UsageBucket[] {
  const source = f.source ?? 'all';
  const model = f.model === undefined || f.model === 'all' ? null : f.model;
  return buckets.filter(
    (b) =>
      (source === 'all' || b.s === source) &&
      (model === null || b.m === model) &&
      (f.ownerId === undefined || b.o === f.ownerId) &&
      (f.fromDay === undefined || b.d >= f.fromDay) &&
      (f.toDay === undefined || b.d <= f.toDay),
  );
}

// ------------------------------------------------------------------- totals

export interface UsageTotals {
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** input + cached + output (same definition as the per-request log). */
  totalTokens: number;
  estimatedRequests: number;
  durationMs: number;
}

export function emptyTotals(): UsageTotals {
  return { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, estimatedRequests: 0, durationMs: 0 };
}

export function bucketTotal(b: UsageBucket): number {
  return b.i + b.c + b.out;
}

function fold(t: UsageTotals, b: UsageBucket): void {
  t.requests += b.n;
  t.inputTokens += b.i;
  t.cachedTokens += b.c;
  t.outputTokens += b.out;
  t.reasoningTokens += b.r;
  t.totalTokens += bucketTotal(b);
  t.estimatedRequests += b.e;
  t.durationMs += b.ms;
}

export function sumBuckets(buckets: UsageBucket[]): UsageTotals {
  const t = emptyTotals();
  for (const b of buckets) fold(t, b);
  return t;
}

export interface UsageGroup extends UsageTotals {
  key: string;
}

/** Group by any key, biggest total first (ties: key order, so output is stable). */
export function groupBuckets(buckets: UsageBucket[], keyOf: (b: UsageBucket) => string): UsageGroup[] {
  const map = new Map<string, UsageGroup>();
  for (const b of buckets) {
    const key = keyOf(b);
    let g = map.get(key);
    if (!g) {
      g = { key, ...emptyTotals() };
      map.set(key, g);
    }
    fold(g, b);
  }
  return [...map.values()].sort((a, b) => b.totalTokens - a.totalTokens || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export const byModel = (b: UsageBucket): string => b.m;
export const bySource = (b: UsageBucket): string => b.s;
export const bySub = (b: UsageBucket): string => b.sub;
export const byDay = (b: UsageBucket): string => b.d;
export const byOwner = (b: UsageBucket): string => b.o;

export function modelLabel(m: string): string {
  return m || '未知模型';
}

/** Share of a part in a whole as `12.3%`; `—` when the whole is 0. */
export function formatShare(part: number, whole: number): string {
  if (!whole) return '—';
  const p = (part / whole) * 100;
  if (p > 0 && p < 0.1) return '<0.1%';
  return `${p.toFixed(1)}%`;
}

/** `1234567` → `1,234,567`. */
export function formatInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** Compact number for tight chart labels: `980`, `1.2k`, `35k`, `1.2M`. */
export function formatCompact(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

// ----------------------------------------------------------------- heatmaps

/**
 * Colour step 0–4 for a value against the largest one (0 = no usage). Steps
 * are quarters of the maximum, so the legend can print real thresholds.
 */
export function heatLevel(value: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || max <= 0) return 0;
  const q = value / max;
  if (q <= 0.25) return 1;
  if (q <= 0.5) return 2;
  if (q <= 0.75) return 3;
  return 4;
}

/** Upper bound of each colour step, for the legend: [L1, L2, L3, L4]. */
export function heatThresholds(max: number): [number, number, number, number] {
  return [Math.ceil(max * 0.25), Math.ceil(max * 0.5), Math.ceil(max * 0.75), Math.ceil(max)];
}

export interface CalendarCell {
  day: string;
  total: number;
  requests: number;
  /** False for the padding cells after today in the last week. */
  inRange: boolean;
}

export interface CalendarGrid {
  /** One array per week, 7 cells each, Monday first. Oldest week first. */
  weeks: CalendarCell[][];
  max: number;
  /** Month label for each week column ('' when the month did not change). */
  monthLabels: string[];
}

/** GitHub-style calendar: the last `weekCount` weeks ending with today's week. */
export function calendarGrid(buckets: UsageBucket[], today: string, weekCount: number): CalendarGrid {
  const perDay = new Map<string, { total: number; requests: number }>();
  for (const b of buckets) {
    const cur = perDay.get(b.d) ?? { total: 0, requests: 0 };
    cur.total += bucketTotal(b);
    cur.requests += b.n;
    perDay.set(b.d, cur);
  }
  const lastMonday = addDays(today, -weekdayIndex(today));
  const first = addDays(lastMonday, -7 * (weekCount - 1));
  const weeks: CalendarCell[][] = [];
  const monthLabels: string[] = [];
  let max = 0;
  let prevMonth = '';
  for (let w = 0; w < weekCount; w++) {
    const week: CalendarCell[] = [];
    const monday = addDays(first, w * 7);
    for (let i = 0; i < 7; i++) {
      const day = addDays(monday, i);
      const hit = perDay.get(day);
      const inRange = day <= today;
      const total = inRange ? hit?.total ?? 0 : 0;
      if (total > max) max = total;
      week.push({ day, total, requests: inRange ? hit?.requests ?? 0 : 0, inRange });
    }
    weeks.push(week);
    const month = monday.slice(0, 7);
    monthLabels.push(month !== prevMonth ? `${Number(monday.slice(5, 7))}月` : '');
    prevMonth = month;
  }
  return { weeks, max, monthLabels };
}

export interface HourGrid {
  /** [weekday 0–6 Monday first][hour 0–23] → total tokens. */
  cells: number[][];
  requests: number[][];
  max: number;
}

/** Weekday × hour-of-day matrix (时段热力图). */
export function hourGrid(buckets: UsageBucket[]): HourGrid {
  const cells = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const requests = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  let max = 0;
  for (const b of buckets) {
    const w = weekdayIndex(b.d);
    cells[w][b.h] += bucketTotal(b);
    requests[w][b.h] += b.n;
  }
  for (const row of cells) for (const v of row) if (v > max) max = v;
  return { cells, requests, max };
}

// ------------------------------------------------------------------- series

export interface StackSeries {
  key: string;
  values: number[];
  total: number;
}

export interface DailySeries {
  days: string[];
  series: StackSeries[];
  /** Per-day sum over every series. */
  totals: number[];
  max: number;
}

export type StackBy = 'source' | 'model' | 'io';

/**
 * Per-day stacked series. `source` / `model` stack total tokens by that
 * dimension (at most `maxSeries`, the rest folded into 「其余」); `io` stacks
 * 输入 / 缓存 / 输出.
 */
export function dailySeries(buckets: UsageBucket[], days: string[], stackBy: StackBy, maxSeries = 5): DailySeries {
  const index = new Map(days.map((d, i) => [d, i]));
  const map = new Map<string, StackSeries>();
  const bump = (key: string, i: number, v: number) => {
    if (!v) return;
    let s = map.get(key);
    if (!s) {
      s = { key, values: new Array<number>(days.length).fill(0), total: 0 };
      map.set(key, s);
    }
    s.values[i] += v;
    s.total += v;
  };
  for (const b of buckets) {
    const i = index.get(b.d);
    if (i === undefined) continue;
    if (stackBy === 'io') {
      bump('input', i, b.i);
      bump('cached', i, b.c);
      bump('output', i, b.out);
    } else {
      bump(stackBy === 'source' ? b.s : b.m, i, bucketTotal(b));
    }
  }
  let series = [...map.values()];
  if (stackBy === 'io') {
    const order = ['input', 'cached', 'output'];
    series.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  } else if (stackBy === 'source') {
    const order = USAGE_SOURCES.map((s) => s.id as string);
    series.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  } else {
    series.sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : 1));
    if (series.length > maxSeries) {
      const head = series.slice(0, maxSeries - 1);
      const rest: StackSeries = { key: '\u0000rest', values: new Array<number>(days.length).fill(0), total: 0 };
      for (const s of series.slice(maxSeries - 1)) {
        s.values.forEach((v, i) => (rest.values[i] += v));
        rest.total += s.total;
      }
      series = [...head, rest];
    }
  }
  const totals = days.map((_, i) => series.reduce((sum, s) => sum + s.values[i], 0));
  return { days, series, totals, max: totals.reduce((m, v) => (v > m ? v : m), 0) };
}

/** Per-hour totals 0–23 over the given buckets (按小时表). */
export function hourlyTotals(buckets: UsageBucket[]): UsageGroup[] {
  const rows = Array.from({ length: 24 }, (_, h) => ({ key: String(h), ...emptyTotals() }));
  for (const b of buckets) fold(rows[b.h], b);
  return rows;
}

// ---------------------------------------------------------------------- csv

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180-ish CSV with a BOM so Excel opens the Chinese headers correctly. */
export function toCsv(header: string[], rows: Array<Array<string | number>>): string {
  return `\ufeff${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export function groupsToCsv(firstColumn: string, groups: UsageGroup[], labelOf: (key: string) => string): string {
  const whole = groups.reduce((s, g) => s + g.totalTokens, 0);
  return toCsv(
    [firstColumn, '请求数', '输入', '缓存', '输出', '推理', '合计', '占比', '其中估算的请求'],
    groups.map((g) => [
      labelOf(g.key),
      g.requests,
      g.inputTokens,
      g.cachedTokens,
      g.outputTokens,
      g.reasoningTokens,
      g.totalTokens,
      formatShare(g.totalTokens, whole),
      g.estimatedRequests,
    ]),
  );
}

// ------------------------------------------------------------------ sorting

export type SortKey = 'key' | 'requests' | 'inputTokens' | 'outputTokens' | 'totalTokens';

export function sortGroups(groups: UsageGroup[], key: SortKey, dir: 'asc' | 'desc'): UsageGroup[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...groups].sort((a, b) => {
    if (key === 'key') return sign * (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return sign * (a[key] - b[key]) || (a.key < b.key ? -1 : 1);
  });
}
