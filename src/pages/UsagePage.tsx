/**
 * 用量统计（Usage page）.
 *
 * Every model request in the app is recorded by `core/usage.ts` with a
 * source (角色扮演 / 小手机 / 小说 / 记忆与向量 / 生图辅助 / 其他), a sub-kind
 * and an owner (which chat / which book). This page reads the daily aggregate
 * and shows, card by card: totals, a calendar heatmap, a weekday × hour
 * heatmap, a per-day stacked trend, model share, input vs output, sortable
 * tables with CSV export, the owners list and the recent request log.
 *
 * Charts are hand-written SVG / CSS (no chart library). Numbers are always
 * printed next to colour — nothing on this page is readable by colour alone.
 */

import * as React from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Download, Trash2, X } from 'lucide-react';
import {
  USAGE_AGG_KEEP_DAYS,
  USAGE_MAX_RECORDS,
  clearUsageHistory,
  filterRecords,
  formatDuration,
  takeUsageScope,
  useUsageData,
  type UsageRecord,
  type UsageScope,
} from '@/core/usage.js';
import {
  USAGE_RANGES,
  USAGE_SOURCES,
  USAGE_SOURCE_LABEL,
  WEEKDAY_LABELS,
  addDays,
  byDay,
  byModel,
  byOwner,
  bySource,
  bySub,
  calendarGrid,
  dailySeries,
  daysBetween,
  filterBuckets,
  formatCompact,
  formatInt,
  formatShare,
  groupBuckets,
  groupsToCsv,
  heatLevel,
  heatThresholds,
  hourGrid,
  hourlyTotals,
  localDay,
  modelLabel,
  rangeStart,
  sortGroups,
  subLabel,
  sumBuckets,
  weekdayIndex,
  type SortKey,
  type StackBy,
  type UsageGroup,
  type UsageRange,
  type UsageSource,
} from '@/core/usageStats.js';
import { useApp } from '@/state/store.js';
import { EmptyState } from '@/components/ui/misc.js';
import { confirmAction } from '@/components/ui/confirm.js';
import { toast } from '@/components/ui/toast.js';
import { saveBlobToDevice } from '@/lib/utils.js';
import './usage.css';

const PAGE_SIZE = 8;
const CALENDAR_WEEKS = 18;
const PALETTE = ['var(--us-c1)', 'var(--us-c2)', 'var(--us-c3)', 'var(--us-c4)', 'var(--us-c5)', 'var(--us-c6)'];
const SOURCE_COLOR: Record<UsageSource, string> = {
  roleplay: PALETTE[0],
  phone: PALETTE[1],
  novel: PALETTE[2],
  memory: PALETTE[3],
  image: PALETTE[4],
  other: PALETTE[5],
};
const IO_LABEL: Record<string, string> = { input: '输入', cached: '缓存命中', output: '输出' };
const IO_COLOR: Record<string, string> = { input: PALETTE[1], cached: PALETTE[3], output: PALETTE[0] };
const REST_KEY = '\u0000rest';

type TableTab = 'model' | 'source' | 'sub' | 'day' | 'hour';
const TABLE_TABS: Array<{ id: TableTab; label: string; first: string }> = [
  { id: 'model', label: '按模型', first: '模型' },
  { id: 'source', label: '按来源', first: '来源' },
  { id: 'sub', label: '按功能', first: '功能' },
  { id: 'day', label: '按天', first: '日期' },
  { id: 'hour', label: '按小时', first: '时段' },
];

function dayLabel(day: string): string {
  return `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日 ${WEEKDAY_LABELS[weekdayIndex(day)]}`;
}
function shortDay(day: string): string {
  return `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
}
function hourLabel(h: number): string {
  return `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59`;
}
function timeLabel(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function sourceOfSub(sub: string): UsageSource {
  const head = sub.split('.')[0] as UsageSource;
  return head in SOURCE_COLOR ? head : 'other';
}

function Seg<T extends string>({
  value,
  options,
  onChange,
  testId,
  label,
}: {
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (v: T) => void;
  testId: string;
  label: string;
}) {
  return (
    <div className="us-seg" role="group" aria-label={label} data-testid={testId}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} data-value={o.id} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Card({ title, hint, testId, action, children }: { title: string; hint?: React.ReactNode; testId: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="us-card" data-testid={testId} aria-label={title}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="us-card-title">{title}</h2>
          {hint ? <p className="us-card-hint">{hint}</p> : null}
        </div>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** Heat legend with the real thresholds printed (not colour-only). */
function HeatLegend({ max }: { max: number }) {
  const t = heatThresholds(max);
  const items = [
    { level: 0, text: '0' },
    { level: 1, text: `≤${formatCompact(t[0])}` },
    { level: 2, text: `≤${formatCompact(t[1])}` },
    { level: 3, text: `≤${formatCompact(t[2])}` },
    { level: 4, text: `≤${formatCompact(t[3])}` },
  ];
  return (
    <div className="us-legend us-num mt-2" data-testid="usage-heat-legend">
      {items.map((it) => (
        <span key={it.level} className="us-legend-item">
          <span className="us-swatch" style={{ backgroundColor: `var(--us-h${it.level})` }} aria-hidden="true" />
          {it.text}
        </span>
      ))}
    </div>
  );
}

function BarRows({
  rows,
  whole,
  testId,
}: {
  rows: Array<{ key: string; label: string; value: number; color: string; note?: string }>;
  whole: number;
  testId?: string;
}) {
  const max = rows.reduce((m, r) => (r.value > m ? r.value : m), 0);
  return (
    <div data-testid={testId}>
      {rows.map((r) => (
        <div key={r.key} className="us-bar-row" data-key={r.key} data-value={r.value}>
          <div className="us-bar-head">
            <span className="us-swatch self-center" style={{ backgroundColor: r.color }} aria-hidden="true" />
            <span className="us-bar-name">{r.label}</span>
            <span className="us-bar-val us-num">
              {formatInt(r.value)} · {formatShare(r.value, whole)}
              {r.note ? ` · ${r.note}` : ''}
            </span>
          </div>
          <div className="us-bar-track" aria-hidden="true">
            <div className="us-bar-fill" style={{ width: `${max ? (r.value / max) * 100 : 0}%`, backgroundColor: r.color }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Per-day stacked bars. Tap a bar to read that day's numbers below the chart. */
function TrendChart({
  days,
  series,
  totals,
  max,
  colorOf,
  labelOf,
  picked,
  onPick,
}: {
  days: string[];
  series: Array<{ key: string; values: number[]; total: number }>;
  totals: number[];
  max: number;
  colorOf: (key: string, i: number) => string;
  labelOf: (key: string) => string;
  picked: number | null;
  onPick: (i: number | null) => void;
}) {
  const W = 326;
  const H = 150;
  const padL = 34;
  const padB = 18;
  const padT = 6;
  const plotW = W - padL;
  const plotH = H - padB - padT;
  const step = plotW / Math.max(1, days.length);
  const barW = Math.max(2, Math.min(22, step * 0.72));
  const top = max > 0 ? max : 1;
  const ticks = [0, 0.5, 1];
  const labelEvery = Math.max(1, Math.ceil(days.length / 6));
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="按天用量趋势" data-testid="usage-trend-svg" style={{ display: 'block' }}>
        {ticks.map((t) => {
          const y = padT + plotH - plotH * t;
          return (
            <g key={t}>
              <line x1={padL} x2={W} y1={y} y2={y} stroke="var(--rp-border)" strokeWidth={1} strokeDasharray={t === 0 ? undefined : '2 3'} />
              <text x={padL - 5} y={y + 3.5} textAnchor="end" fontSize={10} fill="var(--rp-fg-muted)" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {formatCompact(Math.round(top * t))}
              </text>
            </g>
          );
        })}
        {days.map((d, i) => {
          const x = padL + step * i + (step - barW) / 2;
          let acc = 0;
          return (
            <g key={d} data-day={d} data-total={totals[i]} opacity={picked === null || picked === i ? 1 : 0.4}>
              {series.map((s, si) => {
                const v = s.values[i];
                if (!v) return null;
                const h = (v / top) * plotH;
                const y = padT + plotH - acc - h;
                acc += h;
                return <rect key={s.key} x={x} y={y} width={barW} height={Math.max(h - 0.6, 0.6)} rx={1.5} fill={colorOf(s.key, si)} />;
              })}
              {i % labelEvery === 0 ? (
                <text x={x + barW / 2} y={H - 4} textAnchor="middle" fontSize={10} fill="var(--rp-fg-muted)" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {shortDay(d)}
                </text>
              ) : null}
              {/* Full-height tap strip: the whole column is the target. */}
              <rect
                x={padL + step * i}
                y={0}
                width={step}
                height={H}
                fill="transparent"
                style={{ cursor: 'pointer' }}
                data-testid="usage-trend-bar"
                onClick={() => onPick(picked === i ? null : i)}
              />
            </g>
          );
        })}
      </svg>
      <div className="us-legend us-num mt-2">
        {series.map((s, si) => (
          <span key={s.key} className="us-legend-item">
            <span className="us-swatch" style={{ backgroundColor: colorOf(s.key, si) }} aria-hidden="true" />
            {labelOf(s.key)} {formatCompact(s.total)}
          </span>
        ))}
      </div>
      <p className="us-readout us-num mt-3" data-testid="usage-trend-readout">
        {picked !== null && days[picked] ? (
          <>
            <b>{dayLabel(days[picked])}</b>：合计 {formatInt(totals[picked])}
            {series
              .filter((s) => s.values[picked] > 0)
              .map((s) => ` · ${labelOf(s.key)} ${formatInt(s.values[picked])}`)
              .join('')}
          </>
        ) : (
          <span className="text-[var(--rp-fg-muted)]">点一根柱子，看那一天的具体数字。</span>
        )}
      </p>
    </div>
  );
}

function LogRow({ record, ownerText }: { record: UsageRecord; ownerText: string }) {
  const total = (record.inputTokens ?? 0) + (record.cachedTokens ?? 0) + (record.outputTokens ?? 0);
  return (
    <li className="us-list-row" data-testid="usage-log-row" data-source={record.source} data-sub={record.sub} data-model={record.model ?? ''}>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-[13px] font-medium">
          <span className="truncate">{subLabel(record.sub ?? '')}</span>
          {record.estimated ? <span className="us-badge">估算</span> : null}
          {record.status === 'partial' ? <span className="us-badge us-badge-warn">中断</span> : null}
        </p>
        <p className="mt-0.5 truncate text-[12px] text-[var(--rp-fg-muted)]">
          {ownerText ? `${ownerText} · ` : ''}
          {modelLabel(record.model ?? '')}
        </p>
        <p className="us-num mt-0.5 text-[12px] text-[var(--rp-fg-muted)]">
          {timeLabel(record.at)} · 输入 {formatInt(record.inputTokens ?? 0)} · 输出 {formatInt(record.outputTokens ?? 0)}
          {record.cachedTokens ? ` · 缓存 ${formatInt(record.cachedTokens)}` : ''}
          {record.reasoningTokens ? ` · 推理 ${formatInt(record.reasoningTokens)}` : ''}
          {record.durationMs ? ` · ${formatDuration(record.durationMs)}` : ''}
        </p>
      </div>
      <span className="us-num shrink-0 text-[14px] font-semibold">{formatInt(total)}</span>
    </li>
  );
}

export function UsagePage() {
  const data = useUsageData();
  const chats = useApp((s) => s.chats);
  const books = useApp((s) => s.novel?.books);
  const [range, setRange] = React.useState<UsageRange>('30d');
  const [source, setSource] = React.useState<UsageSource | 'all'>('all');
  const [model, setModel] = React.useState<string>('all');
  const [scope, setScope] = React.useState<UsageScope | null>(() => takeUsageScope());
  const [day, setDay] = React.useState<string | null>(null);
  const [hourPick, setHourPick] = React.useState<{ w: number; h: number } | null>(null);
  const [stackBy, setStackBy] = React.useState<StackBy>('source');
  const [trendPick, setTrendPick] = React.useState<number | null>(null);
  const [tab, setTab] = React.useState<TableTab>('model');
  const [sort, setSort] = React.useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'totalTokens', dir: 'desc' });
  const [page, setPage] = React.useState(0);

  const today = localDay(Date.now());

  /** Owner id → what to call it, and whether the chat / book still exists. */
  const ownerInfo = React.useCallback(
    (id: string, hint?: { kind: 'chat' | 'book'; label: string }): { label: string; kind: 'chat' | 'book'; deleted: boolean } => {
      // `hint`: a chat / book opened from its own page may have no usage yet,
      // so nothing is on file for it — the caller knows what it is.
      const o = data.owners[id] ?? hint;
      const kind = o?.kind ?? 'chat';
      const alive = kind === 'book' ? (books ?? []).some((b) => b.id === id) : chats.some((c) => c.id === id);
      const liveTitle = kind === 'book' ? (books ?? []).find((b) => b.id === id)?.title : undefined;
      return { label: liveTitle || o?.label || (kind === 'book' ? '未命名的书' : '未命名的聊天'), kind, deleted: !alive };
    },
    [data.owners, books, chats],
  );
  const ownerText = (id: string | undefined, hint?: { kind: 'chat' | 'book'; label: string }): string => {
    if (!id) return '';
    const o = ownerInfo(id, hint);
    return `${o.kind === 'book' ? `《${o.label}》` : o.label}${o.deleted ? '（已删除）' : ''}`;
  };

  // Scope first, then source + model: `base` ignores the time range (the
  // calendar always shows its own fixed span); `ranged` adds the range.
  const scoped = React.useMemo(() => filterBuckets(data.buckets, { ownerId: scope?.ownerId }), [data.buckets, scope]);
  const models = React.useMemo(() => groupBuckets(scoped, byModel).map((g) => g.key), [scoped]);
  const safeModel = model !== 'all' && !models.includes(model) ? 'all' : model;
  const base = React.useMemo(() => filterBuckets(scoped, { source, model: safeModel }), [scoped, source, safeModel]);
  const fromDay = rangeStart(range, today);
  const ranged = React.useMemo(() => filterBuckets(base, { fromDay }), [base, fromDay]);

  const totals = React.useMemo(() => sumBuckets(ranged), [ranged]);
  const sourceTotals = React.useMemo(() => groupBuckets(filterBuckets(scoped, { model: safeModel, fromDay }), bySource), [scoped, safeModel, fromDay]);

  const calendar = React.useMemo(() => calendarGrid(base, today, CALENDAR_WEEKS), [base, today]);
  const hours = React.useMemo(() => hourGrid(ranged), [ranged]);

  const trendDays = React.useMemo(() => {
    if (range === '7d' || range === 'today') return daysBetween(addDays(today, -6), today);
    if (range === '30d') return daysBetween(addDays(today, -29), today);
    const first = base.reduce((m, b) => (b.d < m ? b.d : m), today);
    const from = first < addDays(today, -59) ? addDays(today, -59) : first > addDays(today, -6) ? addDays(today, -6) : first;
    return daysBetween(from, today);
  }, [range, today, base]);
  const trend = React.useMemo(() => dailySeries(base, trendDays, stackBy), [base, trendDays, stackBy]);

  const modelGroups = React.useMemo(() => groupBuckets(ranged, byModel), [ranged]);
  const modelColor = React.useCallback(
    (key: string): string => {
      if (key === REST_KEY) return PALETTE[5];
      const i = models.indexOf(key);
      return PALETTE[i < 0 ? 5 : Math.min(i, 5)];
    },
    [models],
  );

  const tableGroups = React.useMemo((): UsageGroup[] => {
    if (tab === 'hour') return hourlyTotals(ranged);
    const keyOf = tab === 'model' ? byModel : tab === 'source' ? bySource : tab === 'sub' ? bySub : byDay;
    return groupBuckets(ranged, keyOf);
  }, [ranged, tab]);
  const tableLabel = React.useCallback(
    (key: string): string => {
      if (tab === 'model') return modelLabel(key);
      if (tab === 'source') return USAGE_SOURCE_LABEL[key as UsageSource] ?? key;
      if (tab === 'sub') return subLabel(key);
      if (tab === 'hour') return hourLabel(Number(key));
      return key;
    },
    [tab],
  );
  const sortedGroups = React.useMemo(() => {
    if (sort.key !== 'key') return sortGroups(tableGroups, sort.key, sort.dir);
    if (tab === 'hour') return [...tableGroups].sort((a, b) => (sort.dir === 'asc' ? 1 : -1) * (Number(a.key) - Number(b.key)));
    return sortGroups(tableGroups, 'key', sort.dir);
  }, [tableGroups, sort, tab]);

  const ownerGroups = React.useMemo(
    () => groupBuckets(filterBuckets(data.buckets, { source, model: safeModel, fromDay }), byOwner).filter((g) => g.key),
    [data.buckets, source, safeModel, fromDay],
  );

  const logRows = React.useMemo(
    () => filterRecords(data.records, { source, model: safeModel, ownerId: scope?.ownerId, fromDay }).sort((a, b) => b.at - a.at),
    [data.records, source, safeModel, scope, fromDay],
  );
  const pageCount = Math.max(1, Math.ceil(logRows.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = logRows.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  const dayBuckets = React.useMemo(() => (day ? filterBuckets(base, { fromDay: day, toDay: day }) : []), [base, day]);
  const dayTotals = React.useMemo(() => sumBuckets(dayBuckets), [dayBuckets]);

  const calRef = React.useRef<HTMLDivElement | null>(null);
  const hasAny = data.buckets.length > 0;
  React.useEffect(() => {
    // The newest weeks are on the right: start scrolled to them.
    const el = calRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [data.loaded, hasAny]);

  const onSort = (key: SortKey) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: key === 'key' ? 'asc' : 'desc' }));
  };
  const switchTab = (t: TableTab) => {
    setTab(t);
    setSort(t === 'day' ? { key: 'key', dir: 'desc' } : t === 'hour' ? { key: 'key', dir: 'asc' } : { key: 'totalTokens', dir: 'desc' });
  };

  const onExport = async () => {
    const meta = TABLE_TABS.find((t) => t.id === tab)!;
    const csv = groupsToCsv(meta.first, sortedGroups, tableLabel);
    // ASCII-only file name: some browsers drop a non-ASCII download name.
    const name = `rpnow-usage-by-${meta.id === 'sub' ? 'feature' : meta.id}-${today}.csv`;
    try {
      const res = await saveBlobToDevice(new Blob([csv], { type: 'text/csv;charset=utf-8' }), name);
      if (res !== 'cancelled') toast.success('已导出 CSV', name);
    } catch (err) {
      toast.error('导出失败', err instanceof Error ? err.message : String(err));
    }
  };

  const onClear = async () => {
    if (
      !(await confirmAction({
        title: '清空用量统计',
        description: '会删除全部用量统计（每天的汇总和每次请求的明细），不能恢复。聊天和小说内容不受影响。',
        confirmText: '清空',
        destructive: true,
      }))
    ) {
      return;
    }
    await clearUsageHistory();
    setDay(null);
    setPage(0);
    toast.success('用量统计已清空');
  };

  const sortArrow = (key: SortKey) =>
    sort.key === key ? sort.dir === 'desc' ? <ArrowDown className="size-3" aria-hidden="true" /> : <ArrowUp className="size-3" aria-hidden="true" /> : null;
  const ariaSort = (key: SortKey): 'ascending' | 'descending' | 'none' => (sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  const rangeLabel = USAGE_RANGES.find((r) => r.id === range)?.label ?? '';
  const tableWhole = tableGroups.reduce((s, g) => s + g.totalTokens, 0);
  const ioWhole = totals.inputTokens + totals.cachedTokens + totals.outputTokens;

  return (
    <div className="rp-scroll h-full overflow-y-auto" data-testid="usage-page">
      <div className="us-root mx-auto w-full max-w-xl px-3 pt-3 pb-[calc(env(safe-area-inset-bottom)+28px)] sm:px-5">
        {scope ? (
          <div className="us-scope" data-testid="usage-scope">
            <p className="min-w-0 flex-1 text-[13px] leading-snug">
              <span className="text-[var(--rp-fg-muted)]">只看{scope.ownerKind === 'book' ? '这本书' : '这个聊天'}：</span>
              <b className="break-words">{ownerText(scope.ownerId, { kind: scope.ownerKind, label: scope.label })}</b>
            </p>
            <button type="button" className="us-btn shrink-0" onClick={() => setScope(null)} data-testid="usage-scope-clear">
              <X className="size-4" aria-hidden="true" /> 看全部
            </button>
          </div>
        ) : null}

        {/* ------------------------------------------------------------ 总览 */}
        <section className="us-card" data-testid="usage-overview" aria-label="总览">
          <Seg
            value={range}
            options={USAGE_RANGES}
            onChange={(v) => {
              setRange(v);
              setTrendPick(null);
              setPage(0);
            }}
            testId="usage-range"
            label="时间范围"
          />
          <p className="mt-4 text-[12px] text-[var(--rp-fg-muted)]">{rangeLabel} · 合计 token</p>
          <p className="us-total us-num mt-1" data-testid="usage-total" data-value={totals.totalTokens}>
            {formatInt(totals.totalTokens)}
          </p>
          <div className="us-trio mt-4">
            <div>
              <p className="us-k">输入</p>
              <p className="us-v us-num" data-testid="usage-input" data-value={totals.inputTokens + totals.cachedTokens}>
                {formatCompact(totals.inputTokens + totals.cachedTokens)}
              </p>
            </div>
            <div>
              <p className="us-k">输出</p>
              <p className="us-v us-num" data-testid="usage-output" data-value={totals.outputTokens}>
                {formatCompact(totals.outputTokens)}
              </p>
            </div>
            <div>
              <p className="us-k">请求</p>
              <p className="us-v us-num" data-testid="usage-requests" data-value={totals.requests}>
                {formatInt(totals.requests)} 次
              </p>
            </div>
          </div>
          {totals.cachedTokens || totals.reasoningTokens || totals.estimatedRequests ? (
            <p className="us-num mt-3 text-[12px] leading-relaxed text-[var(--rp-fg-muted)]" data-testid="usage-overview-note">
              {[
                totals.cachedTokens ? `输入里有 ${formatInt(totals.cachedTokens)} 是缓存命中` : '',
                totals.reasoningTokens ? `输出里有 ${formatInt(totals.reasoningTokens)} 是推理` : '',
                totals.estimatedRequests ? `${formatInt(totals.estimatedRequests)} 次请求接口没返回用量，是按字数估算的` : '',
              ]
                .filter(Boolean)
                .join('；')}
              。
            </p>
          ) : null}
        </section>

        {/* ------------------------------------------------------------ 筛选 */}
        <Card title="筛选" hint="下面所有图表和表格都跟着这里变。" testId="usage-filters">
          <div className="us-chips" role="group" aria-label="来源" data-testid="usage-sources">
            <button
              type="button"
              className="us-chip"
              aria-pressed={source === 'all'}
              data-value="all"
              onClick={() => {
                setSource('all');
                setPage(0);
              }}
            >
              全部
            </button>
            {USAGE_SOURCES.map((s) => {
              const g = sourceTotals.find((x) => x.key === s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  className="us-chip"
                  aria-pressed={source === s.id}
                  data-value={s.id}
                  data-total={g?.totalTokens ?? 0}
                  onClick={() => {
                    setSource(s.id);
                    setPage(0);
                  }}
                >
                  <span className="us-swatch" style={{ backgroundColor: SOURCE_COLOR[s.id] }} aria-hidden="true" />
                  {s.label}
                  <span className="us-num font-normal text-[var(--rp-fg-muted)]">{formatCompact(g?.totalTokens ?? 0)}</span>
                </button>
              );
            })}
          </div>
          <label className="mt-3 block">
            <span className="mb-1.5 block text-[12px] text-[var(--rp-fg-muted)]">模型</span>
            <select
              className="us-select"
              value={safeModel}
              onChange={(e) => {
                setModel(e.target.value);
                setPage(0);
              }}
              data-testid="usage-model-filter"
              aria-label="模型"
            >
              <option value="all">全部模型</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {modelLabel(m)}
                </option>
              ))}
            </select>
          </label>
        </Card>

        {!data.loaded ? null : !hasAny ? (
          <div className="us-card" data-testid="usage-empty">
            <EmptyState title="还没有用量" description="聊天、小手机、写小说时每发一次模型请求，这里都会记一笔。" />
          </div>
        ) : (
          <>
            {/* ------------------------------------------------------ 日历热力图 */}
            <Card title="每天用了多少" hint={`最近 ${CALENDAR_WEEKS} 周，一格一天，颜色越深用得越多。点一格看那天的明细。`} testId="usage-calendar">
              <div className="us-heat-scroll" ref={calRef}>
                <div className="us-cal us-num">
                  <span className="us-cal-wd" />
                  {WEEKDAY_LABELS.map((w, i) => (
                    <span key={w} className="us-cal-wd">
                      {i % 2 === 0 ? w : ''}
                    </span>
                  ))}
                  {calendar.weeks.map((week, wi) => (
                    <React.Fragment key={week[0].day}>
                      <span className="us-cal-month">{calendar.monthLabels[wi]}</span>
                      {week.map((c) => (
                        <button
                          key={c.day}
                          type="button"
                          className="us-cell"
                          data-testid="usage-cal-cell"
                          data-day={c.day}
                          data-total={c.total}
                          data-level={heatLevel(c.total, calendar.max)}
                          data-out={c.inRange ? undefined : 'true'}
                          aria-pressed={day === c.day}
                          aria-label={`${dayLabel(c.day)}：${formatInt(c.total)} token，${c.requests} 次请求`}
                          tabIndex={c.inRange ? 0 : -1}
                          onClick={() => setDay(day === c.day ? null : c.day)}
                        />
                      ))}
                    </React.Fragment>
                  ))}
                </div>
              </div>
              <HeatLegend max={calendar.max} />
              {day ? (
                <div className="us-day mt-3" data-testid="usage-day-detail" data-day={day}>
                  <div className="flex items-center gap-1">
                    <button type="button" className="us-icon-btn" aria-label="前一天" onClick={() => setDay(addDays(day, -1))}>
                      <ChevronLeft className="size-5" aria-hidden="true" />
                    </button>
                    <div className="min-w-0 flex-1 text-center">
                      <p className="text-[14px] font-semibold">{dayLabel(day)}</p>
                      <p className="us-num text-[12px] text-[var(--rp-fg-muted)]" data-testid="usage-day-total" data-value={dayTotals.totalTokens}>
                        {formatInt(dayTotals.totalTokens)} token · {formatInt(dayTotals.requests)} 次请求
                      </p>
                    </div>
                    <button type="button" className="us-icon-btn" aria-label="后一天" disabled={day >= today} onClick={() => setDay(addDays(day, 1))}>
                      <ChevronRight className="size-5" aria-hidden="true" />
                    </button>
                  </div>
                  {dayTotals.requests === 0 ? (
                    <p className="mt-2 text-center text-[13px] text-[var(--rp-fg-muted)]">这一天没有用量。</p>
                  ) : (
                    <>
                      <p className="mt-3 mb-2 text-[12px] font-medium text-[var(--rp-fg-muted)]">用在哪</p>
                      <BarRows
                        testId="usage-day-subs"
                        whole={dayTotals.totalTokens}
                        rows={groupBuckets(dayBuckets, bySub).map((g) => ({
                          key: g.key,
                          label: subLabel(g.key),
                          value: g.totalTokens,
                          color: SOURCE_COLOR[sourceOfSub(g.key)],
                          note: `${g.requests} 次`,
                        }))}
                      />
                      <p className="mt-4 mb-2 text-[12px] font-medium text-[var(--rp-fg-muted)]">用的模型</p>
                      <BarRows
                        testId="usage-day-models"
                        whole={dayTotals.totalTokens}
                        rows={groupBuckets(dayBuckets, byModel).map((g) => ({ key: g.key, label: modelLabel(g.key), value: g.totalTokens, color: modelColor(g.key), note: `${g.requests} 次` }))}
                      />
                    </>
                  )}
                </div>
              ) : null}
            </Card>

            {/* ------------------------------------------------------ 时段热力图 */}
            <Card title="一天里什么时候用得多" hint={`${rangeLabel}，横着是星期，竖着是 0–23 点。点一格看数字。`} testId="usage-hours">
              {/* 手机上竖着排：一行一个钟点、一列一个星期，24 小时一屏看完，不用横向滑。 */}
              <div className="us-hour us-num">
                <span />
                {WEEKDAY_LABELS.map((w) => (
                  <span key={w} className="us-hour-axis">
                    {w}
                  </span>
                ))}
                {Array.from({ length: 24 }, (_, h) => (
                  <React.Fragment key={h}>
                    <span className="us-hour-label">{h % 3 === 0 ? `${h} 点` : ''}</span>
                    {hours.cells.map((row, w) => (
                      <button
                        key={w}
                        type="button"
                        className="us-cell"
                        data-testid="usage-hour-cell"
                        data-w={w}
                        data-h={h}
                        data-total={row[h]}
                        data-level={heatLevel(row[h], hours.max)}
                        aria-pressed={hourPick?.w === w && hourPick?.h === h}
                        aria-label={`${WEEKDAY_LABELS[w]} ${hourLabel(h)}：${formatInt(row[h])} token`}
                        onClick={() => setHourPick(hourPick?.w === w && hourPick?.h === h ? null : { w, h })}
                      />
                    ))}
                  </React.Fragment>
                ))}
              </div>
              <HeatLegend max={hours.max} />
              <p className="us-readout us-num mt-3" data-testid="usage-hour-readout">
                {hourPick ? (
                  <>
                    <b>
                      {WEEKDAY_LABELS[hourPick.w]} {hourLabel(hourPick.h)}
                    </b>
                    ：{formatInt(hours.cells[hourPick.w][hourPick.h])} token · {formatInt(hours.requests[hourPick.w][hourPick.h])} 次请求
                  </>
                ) : (
                  <span className="text-[var(--rp-fg-muted)]">点一格，看那个时段的具体数字。</span>
                )}
              </p>
            </Card>

            {/* ---------------------------------------------------------- 趋势 */}
            <Card
              title="每天的走势"
              hint={range === 'today' ? '只选了今日时，这里显示近 7 天方便对比。' : range === 'all' ? '最多显示最近 60 天。' : rangeLabel}
              testId="usage-trend"
            >
              <Seg
                value={stackBy}
                options={[
                  { id: 'source', label: '按来源' },
                  { id: 'model', label: '按模型' },
                  { id: 'io', label: '输入/输出' },
                ]}
                onChange={(v) => setStackBy(v)}
                testId="usage-stack"
                label="堆叠方式"
              />
              <div className="mt-3">
                <TrendChart
                  days={trend.days}
                  series={trend.series}
                  totals={trend.totals}
                  max={trend.max}
                  picked={trendPick !== null && trendPick < trend.days.length ? trendPick : null}
                  onPick={setTrendPick}
                  colorOf={(key, i) =>
                    stackBy === 'source' ? SOURCE_COLOR[key as UsageSource] ?? PALETTE[5] : stackBy === 'io' ? IO_COLOR[key] : key === REST_KEY ? PALETTE[5] : PALETTE[Math.min(i, 5)]
                  }
                  labelOf={(key) =>
                    stackBy === 'source' ? USAGE_SOURCE_LABEL[key as UsageSource] ?? key : stackBy === 'io' ? IO_LABEL[key] : key === REST_KEY ? '其余模型' : modelLabel(key)
                  }
                />
              </div>
            </Card>

            {/* -------------------------------------------------------- 模型占比 */}
            <Card title="各模型占比" hint={`${rangeLabel}，按合计 token 从多到少。`} testId="usage-models">
              <BarRows
                testId="usage-model-bars"
                whole={totals.totalTokens}
                rows={modelGroups.map((g) => ({ key: g.key, label: modelLabel(g.key), value: g.totalTokens, color: modelColor(g.key), note: `${formatInt(g.requests)} 次` }))}
              />
            </Card>

            {/* ------------------------------------------------------ 输入 vs 输出 */}
            <Card title="输入和输出" hint={`${rangeLabel}。输入是发给模型的内容，输出是模型写回来的。`} testId="usage-io">
              <div className="us-bar-track" style={{ height: 14 }} aria-hidden="true">
                {(['input', 'cached', 'output'] as const).map((k) => {
                  const v = k === 'input' ? totals.inputTokens : k === 'cached' ? totals.cachedTokens : totals.outputTokens;
                  return v ? <div key={k} className="us-bar-fill" style={{ width: `${(v / (ioWhole || 1)) * 100}%`, backgroundColor: IO_COLOR[k], borderRadius: 0 }} /> : null;
                })}
              </div>
              <div className="mt-3 space-y-2">
                {(['input', 'cached', 'output'] as const).map((k) => {
                  const v = k === 'input' ? totals.inputTokens : k === 'cached' ? totals.cachedTokens : totals.outputTokens;
                  if (k === 'cached' && !v) return null;
                  return (
                    <div key={k} className="us-bar-head" data-io={k} data-value={v}>
                      <span className="us-swatch self-center" style={{ backgroundColor: IO_COLOR[k] }} aria-hidden="true" />
                      <span className="us-bar-name">{k === 'input' ? '输入（没命中缓存）' : IO_LABEL[k]}</span>
                      <span className="us-bar-val us-num">
                        {formatInt(v)} · {formatShare(v, ioWhole)}
                      </span>
                    </div>
                  );
                })}
              </div>
              {totals.requests ? (
                <p className="us-num mt-3 text-[12px] text-[var(--rp-fg-muted)]">
                  平均每次请求：输入 {formatInt(Math.round((totals.inputTokens + totals.cachedTokens) / totals.requests))}，输出 {formatInt(Math.round(totals.outputTokens / totals.requests))}。
                </p>
              ) : null}
            </Card>

            {/* ---------------------------------------------------------- 表格 */}
            <Card
              title="明细表"
              hint={`${rangeLabel}。点表头排序，表格可以左右滑。`}
              testId="usage-table-card"
              action={
                <button type="button" className="us-btn shrink-0" onClick={() => void onExport()} data-testid="usage-export">
                  <Download className="size-4" aria-hidden="true" /> 导出 CSV
                </button>
              }
            >
              <Seg value={tab} options={TABLE_TABS} onChange={switchTab} testId="usage-table-tab" label="表格维度" />
              <div className="us-table-scroll mt-2">
                <table className="us-table us-num" data-testid="usage-table" data-tab={tab}>
                  <thead>
                    <tr>
                      {(
                        [
                          ['key', TABLE_TABS.find((t) => t.id === tab)!.first],
                          ['requests', '请求数'],
                          ['inputTokens', '输入'],
                          ['outputTokens', '输出'],
                          ['totalTokens', '合计'],
                        ] as Array<[SortKey, string]>
                      ).map(([k, text]) => (
                        <th key={k} aria-sort={ariaSort(k)} scope="col">
                          <button type="button" onClick={() => onSort(k)} data-sort={k}>
                            {text}
                            {sortArrow(k)}
                          </button>
                        </th>
                      ))}
                      <th scope="col">
                        <span>占比</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedGroups.map((g) => (
                      <tr key={g.key} data-key={g.key}>
                        <td title={tableLabel(g.key)}>{tableLabel(g.key)}</td>
                        <td data-col="requests">{formatInt(g.requests)}</td>
                        <td data-col="input">{formatInt(g.inputTokens + g.cachedTokens)}</td>
                        <td data-col="output">{formatInt(g.outputTokens)}</td>
                        <td data-col="total">{formatInt(g.totalTokens)}</td>
                        <td data-col="share">{formatShare(g.totalTokens, tableWhole)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr data-testid="usage-table-total">
                      <td>合计</td>
                      <td data-col="requests">{formatInt(totals.requests)}</td>
                      <td data-col="input">{formatInt(totals.inputTokens + totals.cachedTokens)}</td>
                      <td data-col="output">{formatInt(totals.outputTokens)}</td>
                      <td data-col="total">{formatInt(totals.totalTokens)}</td>
                      <td data-col="share">{totals.totalTokens ? '100.0%' : '—'}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </Card>

            {/* ---------------------------------------------------------- 归属 */}
            {!scope && ownerGroups.length > 0 ? (
              <Card title="哪个聊天、哪本书用得多" hint={`${rangeLabel}。点一行只看它。删掉的聊天和书，统计还留着。`} testId="usage-owners">
                <div>
                  {ownerGroups.slice(0, 8).map((g) => {
                    const o = ownerInfo(g.key);
                    return (
                      <button
                        key={g.key}
                        type="button"
                        className="us-list-row"
                        data-testid="usage-owner-row"
                        data-owner={g.key}
                        data-kind={o.kind}
                        data-deleted={o.deleted ? 'true' : 'false'}
                        onClick={() => {
                          setScope({ ownerId: g.key, ownerKind: o.kind, label: o.label });
                          setDay(null);
                          setPage(0);
                          document.querySelector('[data-testid="usage-page"]')?.scrollTo({ top: 0 });
                        }}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-[14px]">
                            <span className="truncate">{o.kind === 'book' ? `《${o.label}》` : o.label}</span>
                            {o.deleted ? <span className="us-badge">已删除</span> : null}
                          </span>
                          <span className="us-num mt-0.5 block text-[12px] text-[var(--rp-fg-muted)]">
                            {o.kind === 'book' ? '小说' : '聊天'} · {formatInt(g.requests)} 次请求
                          </span>
                        </span>
                        <span className="us-num shrink-0 text-[14px] font-semibold">{formatInt(g.totalTokens)}</span>
                        <ChevronRight className="size-4 shrink-0 text-[var(--rp-fg-subtle)]" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
                {ownerGroups.length > 8 ? <p className="mt-2 text-[12px] text-[var(--rp-fg-muted)]">只列了用得最多的 8 个。</p> : null}
              </Card>
            ) : null}

            {/* ------------------------------------------------------ 最近的请求 */}
            <Card title="最近的请求" hint={`共 ${formatInt(logRows.length)} 条。带「估算」的是接口没返回用量、按字数估的；带「中断」的是中途停下或出错的。`} testId="usage-log">
              {logRows.length === 0 ? (
                <p className="py-4 text-center text-[13px] text-[var(--rp-fg-muted)]">这个筛选条件下没有单次明细（更早的只保留了每天的汇总）。</p>
              ) : (
                <>
                  <ul>
                    {pageRows.map((r) => (
                      <LogRow key={r.id} record={r} ownerText={ownerText(r.ownerId)} />
                    ))}
                  </ul>
                  {pageCount > 1 ? (
                    <div className="mt-2 flex items-center justify-between">
                      <button type="button" className="us-icon-btn" aria-label="上一页" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>
                        <ChevronLeft className="size-5" aria-hidden="true" />
                      </button>
                      <span className="us-num text-[12px] text-[var(--rp-fg-muted)]">
                        第 {safePage + 1} / {pageCount} 页
                      </span>
                      <button type="button" className="us-icon-btn" aria-label="下一页" disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)}>
                        <ChevronRight className="size-5" aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </Card>
          </>
        )}

        {/* ------------------------------------------------------------ 保留规则 */}
        <Card title="数据怎么存的" testId="usage-retention">
          <p className="text-[13px] leading-relaxed text-[var(--rp-fg-muted)]">
            统计只存在这台设备上，只记数字（token 数、模型、时间、属于哪个聊天或哪本书），不记聊天和小说的内容，也不记密钥。每天的汇总保留 {USAGE_AGG_KEEP_DAYS} 天；单次请求的明细只留最近 {formatInt(USAGE_MAX_RECORDS)} 条，再早的已经并进每天的汇总里，总数不会少。这里只统计 token，不算钱。
          </p>
          <button type="button" className="us-btn us-btn-danger mt-3 w-full" onClick={() => void onClear()} disabled={!hasAny && data.records.length === 0} data-testid="usage-clear">
            <Trash2 className="size-4" aria-hidden="true" /> 清空用量统计
          </button>
        </Card>
      </div>
    </div>
  );
}
