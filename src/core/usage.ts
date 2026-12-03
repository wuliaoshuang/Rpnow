/**
 * Usage history (用量历史) — RP-Hub L01 / L04 / L05 / A08, extended into the
 * app-wide token statistics.
 *
 * Every LLM request the app makes is recorded here, whichever feature sent
 * it. Recording happens in ONE place: the LLM service is wrapped by
 * `instrumentLlmForUsage` when the kernel builds it, so a new feature that
 * calls `llm.stream` / `llm.complete` is counted without doing anything.
 * Features only say where a request comes from, through `req.usageTag`
 * (or `tagLlm`, which stamps a default tag on every call of a service):
 *
 *   source  — 角色扮演 / 小手机 / 小说 / 记忆与向量 / 生图辅助 / 其他
 *   sub     — e.g. `novel.continue`, `phone.wechat`
 *   owner   — the chat or the book; kept (with its name) after it is deleted
 *
 * Two stores, both IndexedDB:
 *
 *   `rpnow:usage-history`  the per-request log (明细), newest 3000 kept.
 *   `rpnow:usage-agg`      aggregates: one bucket per local day × hour ×
 *                          source × sub × model × owner, kept 400 days.
 *
 * A request is folded into the aggregate the moment it is recorded, so the
 * totals, heatmaps, charts and tables (all computed from the aggregate in
 * `usageStats.ts`) stay exact after old log rows are dropped.
 *
 * A record never holds prompt or reply text, nor any credential: only
 * counts, the model name, ids and display names.
 *
 * Token counts come from the provider's own `usage` payload. When a provider
 * reports none (or a request is stopped before it does), the counts are
 * estimated with `estimateTokens` and the record is marked `estimated`.
 * Embeddings never report usage, so they are always estimated.
 */

import * as React from 'react';
import { idbStorage } from './storage/index.js';
import { estimateTokens } from '../lib/utils.js';
import type { LLMRequest, LLMResult, LLMService, LLMStreamEvent, LLMUsageTag } from './llm/types.js';
import {
  addDays,
  addSample,
  bucketKey,
  defaultSub,
  isUsageSource,
  legacySource,
  localDay,
  sanitizeBucket,
  type UsageBucket,
  type UsageSource,
} from './usageStats.js';

/** Legacy grouping (pre-statistics records). New records use `source`. */
export type UsageKind = 'chat' | 'memory' | 'embedding';

export const USAGE_KIND_LABELS: Record<UsageKind, string> = {
  chat: '主对话',
  memory: '记忆系统',
  embedding: '向量',
};

export interface UsageRecord {
  id: string;
  /** Epoch ms, for time-range filtering. */
  at: number;
  /** Legacy grouping; old rows only have this. */
  kind?: UsageKind;
  /** Where the request came from. Filled for every row after load. */
  source?: UsageSource;
  /** Sub-kind inside the source, e.g. `novel.continue`. */
  sub?: string;
  /** Model that served the request, when known. */
  model?: string;
  /** Chat the request belongs to (legacy field; mirrors `ownerId` for chats). */
  chatId?: string;
  /** The chat or book the request belongs to. */
  ownerId?: string;
  ownerKind?: 'chat' | 'book';
  /** Human label shown in the log, e.g. the character name or the book title. */
  label?: string;
  inputTokens?: number;
  /** Prompt tokens served from the provider's cache. */
  cachedTokens?: number;
  outputTokens?: number;
  /** Reasoning tokens, when the provider reports them. */
  reasoningTokens?: number;
  /** Wall-clock time of the request. */
  durationMs?: number;
  /** True when a token count is estimated rather than provider-reported. */
  estimated?: boolean;
  /** `partial` = stopped or failed midway; counts cover what was produced. */
  status?: 'ok' | 'partial';
}

const KEY = 'rpnow:usage-history';
const AGG_KEY = 'rpnow:usage-agg';
/** Keep the newest N log rows; older ones live on only in the aggregate. */
export const USAGE_MAX_RECORDS = 3000;
/** Aggregate buckets older than this many days are dropped. */
export const USAGE_AGG_KEEP_DAYS = 400;

export interface UsageOwner {
  kind: 'chat' | 'book';
  label: string;
}

interface StoredAggregate {
  v: 1;
  buckets: UsageBucket[];
  owners: Record<string, UsageOwner>;
}

let uidCounter = 0;
function uid(): string {
  uidCounter += 1;
  return `u_${Date.now().toString(36)}_${uidCounter}_${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------- the store

interface UsageState {
  records: UsageRecord[];
  buckets: Map<string, UsageBucket>;
  owners: Record<string, UsageOwner>;
}

/** In-memory copy, so reads never await IndexedDB after the first load. */
let state: UsageState | null = null;
let loadPromise: Promise<UsageState> | null = null;
/** Bumped on every change; the hook's snapshot key. */
let version = 0;
const listeners = new Set<() => void>();

function notify(): void {
  version += 1;
  for (const fn of [...listeners]) fn();
}

export function subscribeUsage(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Fill `source` / `sub` / owner on a row that predates them. */
export function normalizeRecord(raw: UsageRecord): UsageRecord {
  const legacy = legacySource(raw.kind);
  const source = isUsageSource(raw.source) ? raw.source : legacy.source;
  const sub = raw.sub || (isUsageSource(raw.source) ? defaultSub(source) : legacy.sub);
  const ownerId = raw.ownerId ?? raw.chatId;
  return {
    ...raw,
    source,
    sub,
    ownerId,
    ownerKind: raw.ownerKind ?? (ownerId ? 'chat' : undefined),
  };
}

function sampleOf(r: UsageRecord) {
  return {
    at: r.at,
    source: r.source ?? 'other',
    sub: r.sub ?? 'other.misc',
    model: r.model,
    ownerId: r.ownerId,
    inputTokens: r.inputTokens,
    cachedTokens: r.cachedTokens,
    outputTokens: r.outputTokens,
    reasoningTokens: r.reasoningTokens,
    durationMs: r.durationMs,
    estimated: r.estimated,
  };
}

function pruneBuckets(map: Map<string, UsageBucket>, today: string): void {
  const cutoff = addDays(today, -USAGE_AGG_KEEP_DAYS);
  for (const [key, b] of map) if (b.d < cutoff) map.delete(key);
}

/**
 * Build the in-memory state from what is stored. When there is no aggregate
 * yet (an install that predates the statistics), it is rebuilt from the log
 * so old usage is not lost.
 */
export function hydrateUsage(rawRecords: unknown, rawAgg: unknown, now = Date.now()): UsageState & { migrated: boolean } {
  const records = (Array.isArray(rawRecords) ? rawRecords : [])
    .filter((r): r is UsageRecord => Boolean(r) && typeof r === 'object' && typeof (r as UsageRecord).at === 'number')
    .map(normalizeRecord);
  const buckets = new Map<string, UsageBucket>();
  const owners: Record<string, UsageOwner> = {};
  const agg = rawAgg as Partial<StoredAggregate> | undefined;
  const hasAgg = Boolean(agg) && typeof agg === 'object' && Array.isArray(agg!.buckets);
  if (hasAgg) {
    for (const raw of agg!.buckets!) {
      const b = sanitizeBucket(raw);
      if (!b) continue;
      const key = bucketKey(b);
      const prev = buckets.get(key);
      if (prev) {
        prev.n += b.n;
        prev.i += b.i;
        prev.c += b.c;
        prev.out += b.out;
        prev.r += b.r;
        prev.e += b.e;
        prev.ms += b.ms;
      } else buckets.set(key, b);
    }
    if (agg!.owners && typeof agg!.owners === 'object') {
      for (const [id, o] of Object.entries(agg!.owners)) {
        if (o && typeof o.label === 'string') owners[id] = { kind: o.kind === 'book' ? 'book' : 'chat', label: o.label };
      }
    }
  } else {
    for (const r of records) addSample(buckets, sampleOf(r));
  }
  // Owner names known only from the log (legacy rows, or an aggregate written
  // before the name was known).
  for (const r of records) {
    if (r.ownerId && r.label && !owners[r.ownerId]) owners[r.ownerId] = { kind: r.ownerKind ?? 'chat', label: r.label };
  }
  pruneBuckets(buckets, localDay(now));
  return { records, buckets, owners, migrated: !hasAgg && records.length > 0 };
}

async function loadState(): Promise<UsageState> {
  if (state) return state;
  if (!loadPromise) {
    loadPromise = Promise.all([idbStorage.get<UsageRecord[]>(KEY), idbStorage.get<StoredAggregate>(AGG_KEY)])
      .then(([rows, agg]) => {
        const hydrated = hydrateUsage(rows, agg);
        state = { records: hydrated.records, buckets: hydrated.buckets, owners: hydrated.owners };
        if (hydrated.migrated) schedulePersist();
        return state;
      })
      .catch((err) => {
        console.warn('[usage] 读取用量历史失败', err);
        state = { records: [], buckets: new Map(), owners: {} };
        return state;
      });
  }
  return loadPromise;
}

export async function loadUsageHistory(): Promise<UsageRecord[]> {
  return (await loadState()).records;
}

// Writes are coalesced: a burst of requests (a group chat round, a review by
// several readers) becomes one IndexedDB write instead of one per request.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistChain: Promise<void> = Promise.resolve();
/** Pending `recordUsage` calls, applied strictly in call order. */
let recordChain: Promise<void> = Promise.resolve();
const PERSIST_DELAY_MS = 400;

async function persistNow(): Promise<void> {
  if (!state) return;
  const snapshot = state;
  try {
    await idbStorage.set(KEY, snapshot.records);
    const agg: StoredAggregate = { v: 1, buckets: [...snapshot.buckets.values()], owners: snapshot.owners };
    await idbStorage.set(AGG_KEY, agg);
  } catch (err) {
    // A usage write must never break the feature that produced it.
    console.warn('[usage] 写入用量历史失败', err);
  }
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistChain = persistChain.then(persistNow);
  }, PERSIST_DELAY_MS);
}

/** Write anything pending right now (tests, page hide, before a clear). */
export async function flushUsageWrites(): Promise<void> {
  await recordChain;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
    persistChain = persistChain.then(persistNow);
  }
  await persistChain;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => {
    void flushUsageWrites();
  });
}

export type UsageEntry = Omit<UsageRecord, 'id' | 'at'> & { at?: number };

/**
 * Append one record. Fire-and-forget safe: callers `void` it and never await.
 * A failed write only logs — a usage record must never break the turn that
 * produced it.
 */
export async function recordUsage(entry: UsageEntry): Promise<UsageRecord> {
  const record = normalizeRecord({ ...entry, id: uid(), at: entry.at ?? Date.now() });
  // Serialised: records land in the order they were reported, even when the
  // first ones arrive while the store is still loading.
  recordChain = recordChain.then(async () => {
    try {
      const s = await loadState();
      const rows = [...s.records, record];
      s.records = rows.length > USAGE_MAX_RECORDS ? rows.slice(rows.length - USAGE_MAX_RECORDS) : rows;
      addSample(s.buckets, sampleOf(record));
      if (record.ownerId && record.label) {
        s.owners = { ...s.owners, [record.ownerId]: { kind: record.ownerKind ?? 'chat', label: record.label } };
      }
      pruneBuckets(s.buckets, localDay(record.at));
      notify();
      schedulePersist();
    } catch (err) {
      console.warn('[usage] 记录用量失败', err);
    }
  });
  await recordChain;
  return record;
}

/** Drop everything: the log and the aggregate (usage page → 清空, with a confirm). */
export async function clearUsageHistory(): Promise<void> {
  await loadState();
  state = { records: [], buckets: new Map(), owners: {} };
  notify();
  schedulePersist();
  await flushUsageWrites();
}

/** Replace the whole store (demo data for screenshots, tests). */
export async function replaceUsageData(records: UsageRecord[], buckets: UsageBucket[], owners: Record<string, UsageOwner>): Promise<void> {
  await loadState();
  const map = new Map<string, UsageBucket>();
  for (const raw of buckets) {
    const b = sanitizeBucket(raw);
    if (b) map.set(bucketKey(b), b);
  }
  state = { records: records.map(normalizeRecord), buckets: map, owners: { ...owners } };
  notify();
  schedulePersist();
  await flushUsageWrites();
}

/** Test hook: forget the in-memory copy so the next read loads from storage. */
export function resetUsageForTests(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  persistChain = Promise.resolve();
  recordChain = Promise.resolve();
  state = null;
  loadPromise = null;
}

export interface UsageSnapshot {
  records: UsageRecord[];
  buckets: UsageBucket[];
  owners: Record<string, UsageOwner>;
}

const EMPTY_SNAPSHOT: UsageSnapshot = { records: [], buckets: [], owners: {} };

function snapshot(): UsageSnapshot {
  if (!state) return EMPTY_SNAPSHOT;
  return { records: state.records, buckets: [...state.buckets.values()], owners: state.owners };
}

export async function loadUsageSnapshot(): Promise<UsageSnapshot> {
  await loadState();
  return snapshot();
}

/** React hook: log + aggregate + owner names, live-updated on every record. */
export function useUsageData(): UsageSnapshot & { loaded: boolean } {
  const [seen, setSeen] = React.useState(() => ({ v: state ? version : -1 }));
  React.useEffect(() => {
    let alive = true;
    void loadState().then(() => {
      if (alive) setSeen({ v: version });
    });
    const off = subscribeUsage(() => {
      if (alive) setSeen({ v: version });
    });
    return () => {
      alive = false;
      off();
    };
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const snap = React.useMemo(() => snapshot(), [seen]);
  return { ...snap, loaded: seen.v >= 0 && state !== null };
}

/** React hook: the log only (kept for existing callers). */
export function useUsageHistory(): UsageRecord[] {
  return useUsageData().records;
}

// ------------------------------------------------------------ presentation

/**
 * RP-Hub formats token counts in 万 (10k). Below 10k the raw number is
 * clearer than `0.12万`, so only large counts switch units.
 */
export function formatTokens(n: number | undefined): string {
  if (n === undefined || Number.isNaN(n)) return '—';
  if (n >= 10000) return `${(n / 10000).toFixed(2).replace(/\.?0+$/, '')}万`;
  return String(n);
}

/** `850ms` / `1.2s` / `1m05s`. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m${String(s).padStart(2, '0')}s`;
}

/** Output tokens per second, for the log's speed column. */
export function formatSpeed(record: UsageRecord): string {
  const out = record.outputTokens;
  const ms = record.durationMs;
  if (out === undefined || !ms || ms <= 0) return '—';
  return `${(out / (ms / 1000)).toFixed(1)} tok/s`;
}

/** Total tokens for one record (input + cached + output). */
export function recordTotalTokens(record: UsageRecord): number {
  return (record.inputTokens ?? 0) + (record.cachedTokens ?? 0) + (record.outputTokens ?? 0);
}

// ------------------------------------------------------------- filtering

export type UsageTimeRange = 'all' | '24h' | '7d' | '30d';

export const USAGE_TIME_RANGES: Array<{ id: UsageTimeRange; label: string }> = [
  { id: 'all', label: '全部时间' },
  { id: '24h', label: '最近 24 小时' },
  { id: '7d', label: '最近 7 天' },
  { id: '30d', label: '最近 30 天' },
];

const TIME_RANGE_MS: Record<Exclude<UsageTimeRange, 'all'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

export function filterUsage(
  rows: UsageRecord[],
  opts: { kind?: UsageKind | 'all'; range?: UsageTimeRange; now?: number },
): UsageRecord[] {
  const kind = opts.kind ?? 'all';
  const range = opts.range ?? 'all';
  const now = opts.now ?? Date.now();
  const since = range === 'all' ? 0 : now - TIME_RANGE_MS[range];
  return rows.filter((r) => (kind === 'all' || r.kind === kind) && r.at >= since);
}

/** Log rows matching the statistics page's filters (source / model / owner / days). */
export function filterRecords(
  rows: UsageRecord[],
  f: { source?: UsageSource | 'all'; model?: string; ownerId?: string; fromDay?: string; toDay?: string },
): UsageRecord[] {
  const source = f.source ?? 'all';
  const model = f.model === undefined || f.model === 'all' ? null : f.model;
  return rows.filter((r) => {
    if (source !== 'all' && r.source !== source) return false;
    if (model !== null && (r.model ?? '') !== model) return false;
    if (f.ownerId !== undefined && (r.ownerId ?? '') !== f.ownerId) return false;
    if (f.fromDay === undefined && f.toDay === undefined) return true;
    const d = localDay(r.at);
    return (f.fromDay === undefined || d >= f.fromDay) && (f.toDay === undefined || d <= f.toDay);
  });
}

export interface UsageSummary {
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs: number;
}

export function summarizeUsage(rows: UsageRecord[]): UsageSummary {
  const out: UsageSummary = {
    requests: rows.length,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    durationMs: 0,
  };
  for (const r of rows) {
    out.inputTokens += r.inputTokens ?? 0;
    out.cachedTokens += r.cachedTokens ?? 0;
    out.outputTokens += r.outputTokens ?? 0;
    out.reasoningTokens += r.reasoningTokens ?? 0;
    out.totalTokens += recordTotalTokens(r);
    out.durationMs += r.durationMs ?? 0;
  }
  return out;
}

// ------------------------------------------------------- LLM instrumentation

function tagEntry(tag: LLMUsageTag | undefined): Pick<UsageRecord, 'source' | 'sub' | 'ownerId' | 'ownerKind' | 'label' | 'chatId' | 'kind'> {
  const source: UsageSource = tag && isUsageSource(tag.source) ? tag.source : 'other';
  const sub = tag?.sub || defaultSub(source);
  return {
    source,
    sub,
    ownerId: tag?.ownerId,
    ownerKind: tag?.ownerId ? tag.ownerKind ?? 'chat' : undefined,
    label: tag?.ownerLabel,
    // Legacy fields, so an older build reading this log still groups it.
    chatId: tag?.ownerId && (tag.ownerKind ?? 'chat') === 'chat' ? tag.ownerId : undefined,
    kind: source === 'memory' ? (sub === 'memory.embedding' ? 'embedding' : 'memory') : 'chat',
  };
}

/** Rough prompt size when the provider reports none: every message's text. */
export function estimateRequestTokens(req: Pick<LLMRequest, 'messages' | 'tools'>): number {
  let n = 0;
  for (const m of req.messages ?? []) {
    n += estimateTokens(m.content ?? '');
    for (const c of m.toolCalls ?? []) n += estimateTokens(c.arguments ?? '');
  }
  for (const t of req.tools ?? []) n += estimateTokens(`${t.name}\n${t.description}\n${JSON.stringify(t.parameters ?? {})}`);
  return n;
}

interface Meter {
  outText: number;
  usage?: LLMResult['usage'];
  sawAnything: boolean;
  failed: boolean;
}

function settle(req: LLMRequest, meter: Meter, started: number, completed: boolean): void {
  // Nothing came back at all (bad connection, rejected before any output):
  // there is no evidence the provider consumed anything, so no row.
  if (!meter.usage && !meter.sawAnything) return;
  const u = meter.usage;
  const reported = u && (u.inputTokens !== undefined || u.outputTokens !== undefined);
  void recordUsage({
    ...tagEntry(req.usageTag),
    model: req.model || undefined,
    inputTokens: u?.inputTokens ?? estimateRequestTokens(req),
    cachedTokens: u?.cachedTokens,
    outputTokens: u?.outputTokens ?? meter.outText,
    reasoningTokens: u?.reasoningTokens,
    durationMs: Date.now() - started,
    estimated: reported ? undefined : true,
    status: completed && !meter.failed ? 'ok' : 'partial',
  });
}

function meterStream(req: LLMRequest, inner: AsyncGenerator<LLMStreamEvent>): AsyncGenerator<LLMStreamEvent> {
  return (async function* () {
    const started = Date.now();
    const meter: Meter = { outText: 0, sawAnything: false, failed: false };
    let completed = false;
    try {
      for await (const ev of inner) {
        if (ev.type === 'text' || ev.type === 'reasoning') {
          meter.outText += estimateTokens(ev.delta);
          meter.sawAnything = true;
        } else if (ev.type === 'tool_call') {
          meter.outText += estimateTokens(`${ev.call.name}${ev.call.arguments}`);
          meter.sawAnything = true;
        } else if (ev.type === 'usage') {
          meter.usage = {
            inputTokens: ev.inputTokens ?? meter.usage?.inputTokens,
            outputTokens: ev.outputTokens ?? meter.usage?.outputTokens,
            cachedTokens: ev.cachedTokens ?? meter.usage?.cachedTokens,
            reasoningTokens: ev.reasoningTokens ?? meter.usage?.reasoningTokens,
          };
        } else if (ev.type === 'finish') {
          meter.sawAnything = true;
        } else if (ev.type === 'error') {
          meter.failed = true;
        }
        yield ev;
      }
      completed = true;
    } finally {
      // Runs on normal end, on a thrown error, and when the consumer stops
      // reading (abort / break): whatever was produced so far is counted.
      settle(req, meter, started, completed);
    }
  })();
}

function settleResult(req: LLMRequest, res: LLMResult, started: number): void {
  const meter: Meter = {
    outText: estimateTokens(`${res.text ?? ''}${res.reasoning ?? ''}${(res.toolCalls ?? []).map((c) => `${c.name}${c.arguments}`).join('')}`),
    usage: res.usage,
    sawAnything: true,
    failed: false,
  };
  settle(req, meter, started, true);
}

/**
 * Wrap the LLM service so EVERY request made through it is recorded. Called
 * once, where the kernel builds the service. `complete` / `completeFrom` go
 * through the provider stream too, but they are metered at the result so a
 * thrown error (nothing came back) records nothing.
 */
export function instrumentLlmForUsage(llm: LLMService): LLMService {
  const out: LLMService = {
    ...llm,
    stream(connectionId, req) {
      return meterStream(req, llm.stream(connectionId, req));
    },
    async complete(connectionId, req) {
      const started = Date.now();
      const res = await llm.complete(connectionId, req);
      settleResult(req, res, started);
      return res;
    },
  };
  if (llm.completeFrom) {
    const completeFrom = llm.completeFrom.bind(llm);
    out.completeFrom = async (conn, req) => {
      const started = Date.now();
      const res = await completeFrom(conn, req);
      settleResult(req, res, started);
      return res;
    };
  }
  return out;
}

/**
 * A view of the service whose requests carry `tag` unless they bring their
 * own. This is how a feature says "these calls are mine" without touching
 * every request it builds. Embedding calls (which have no request object and
 * report no usage) are recorded here, estimated.
 */
export function tagLlm(llm: LLMService, tag: LLMUsageTag): LLMService {
  const withTag = (req: LLMRequest): LLMRequest => (req.usageTag ? req : { ...req, usageTag: tag });
  const out: LLMService = {
    ...llm,
    stream: (connectionId, req) => llm.stream(connectionId, withTag(req)),
    complete: (connectionId, req) => llm.complete(connectionId, withTag(req)),
  };
  if (llm.completeFrom) {
    const completeFrom = llm.completeFrom.bind(llm);
    out.completeFrom = (conn, req) => completeFrom(conn, withTag(req));
  }
  if (llm.embedFrom) {
    const embedFrom = llm.embedFrom.bind(llm);
    out.embedFrom = async (conn, input, model) => {
      const started = Date.now();
      const vectors = await embedFrom(conn, input, model);
      const text = Array.isArray(input) ? input.join('\n') : input;
      void recordUsage({
        ...tagEntry({ ...tag, source: 'memory', sub: 'memory.embedding' }),
        model,
        // The embeddings endpoint reports no usage; estimate from the text.
        inputTokens: estimateTokens(text),
        durationMs: Date.now() - started,
        estimated: true,
        status: 'ok',
      });
      return vectors;
    };
  }
  return out;
}

/**
 * The memory service's view of the LLM: summaries and compression are filed
 * under 记忆与向量 for the chat they belong to.
 */
export function wrapLlmForUsage(llm: LLMService, meta: { chatId?: string; label?: string }): LLMService {
  return tagLlm(llm, { source: 'memory', sub: 'memory.summary', ownerId: meta.chatId, ownerKind: 'chat', ownerLabel: meta.label });
}

// --------------------------------------------------------------- page scope

/**
 * "Only this book / this chat" hand-off: the caller sets the scope, then
 * navigates to the usage page, which reads it once on mount.
 */
export interface UsageScope {
  ownerId: string;
  ownerKind: 'chat' | 'book';
  label: string;
}

let pendingScope: UsageScope | null = null;

export function setUsageScope(scope: UsageScope | null): void {
  pendingScope = scope;
}

export function takeUsageScope(): UsageScope | null {
  const s = pendingScope;
  pendingScope = null;
  return s;
}

/**
 * Dev-only handle (same idea as `__rpnowStore`): e2e scripts and the demo-data
 * seeder read and replace the usage store through the live module instance.
 */
if (import.meta.env?.DEV && typeof window !== 'undefined') {
  (window as unknown as { __rpnowUsage?: unknown }).__rpnowUsage = { loadUsageSnapshot, replaceUsageData, flushUsageWrites, clearUsageHistory, recordUsage, setUsageScope };
}
