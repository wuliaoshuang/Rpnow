import { afterEach, describe, expect, it } from 'vitest';
import {
  addDays,
  addSample,
  bucketsFromSamples,
  byModel,
  bySource,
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
  legacySource,
  localDay,
  localHour,
  rangeStart,
  sortGroups,
  sumBuckets,
  weekdayIndex,
  type UsageBucket,
  type UsageSample,
} from './usageStats.js';

const ORIGINAL_TZ = process.env.TZ;
afterEach(() => {
  process.env.TZ = ORIGINAL_TZ;
});

function sample(p: Partial<UsageSample> & { at: number }): UsageSample {
  return { source: 'roleplay', sub: 'roleplay.reply', model: 'm1', inputTokens: 100, outputTokens: 10, ...p };
}

describe('本地日切分（按设备时区，不按 UTC）', () => {
  // 2026-12-02T16:30:00Z：上海已经是 12 月 3 日 00:30，洛杉矶还是 12 月 2 日 08:30。
  const at = Date.UTC(2026, 11, 2, 16, 30, 0);
  it('Asia/Shanghai：过了北京时间零点算第二天', () => {
    process.env.TZ = 'Asia/Shanghai';
    expect(localDay(at)).toBe('2026-12-03');
    expect(localHour(at)).toBe(0);
    expect(localDay(at - 31 * 60 * 1000)).toBe('2026-12-02');
    expect(localHour(at - 31 * 60 * 1000)).toBe(23);
  });
  it('America/Los_Angeles：同一时刻还在前一天', () => {
    process.env.TZ = 'America/Los_Angeles';
    expect(localDay(at)).toBe('2026-12-02');
    expect(localHour(at)).toBe(8);
  });
  it('同一时刻在不同时区落进不同的日桶', () => {
    process.env.TZ = 'Asia/Shanghai';
    const sh = bucketsFromSamples([sample({ at })]);
    process.env.TZ = 'America/Los_Angeles';
    const la = bucketsFromSamples([sample({ at })]);
    expect(sh[0].d).toBe('2026-12-03');
    expect(la[0].d).toBe('2026-12-02');
  });
  it('addDays 跨月、跨年、跨夏令时都按日历走', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    process.env.TZ = 'America/Los_Angeles';
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02');
    expect(daysBetween('2026-03-07', '2026-03-10')).toEqual(['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
  });
  it('weekdayIndex：周一是 0，周日是 6', () => {
    expect(weekdayIndex('2026-11-30')).toBe(0);
    expect(weekdayIndex('2026-12-03')).toBe(3);
    expect(weekdayIndex('2026-12-06')).toBe(6);
  });
  it('rangeStart：今日 / 近 7 天 / 近 30 天都含今天', () => {
    expect(rangeStart('today', '2026-12-03')).toBe('2026-12-03');
    expect(rangeStart('7d', '2026-12-03')).toBe('2026-11-27');
    expect(rangeStart('30d', '2026-12-03')).toBe('2026-11-04');
    expect(rangeStart('all', '2026-12-03')).toBeUndefined();
  });
});

describe('聚合', () => {
  const day = (d: number, h: number) => new Date(2026, 11, d, h, 15).getTime();
  const samples: UsageSample[] = [
    sample({ at: day(1, 9), source: 'roleplay', sub: 'roleplay.reply', model: 'a', ownerId: 'c1', inputTokens: 1000, outputTokens: 100 }),
    sample({ at: day(1, 9), source: 'roleplay', sub: 'roleplay.reply', model: 'a', ownerId: 'c1', inputTokens: 500, cachedTokens: 200, outputTokens: 50, reasoningTokens: 7 }),
    sample({ at: day(1, 21), source: 'novel', sub: 'novel.continue', model: 'b', ownerId: 'b1', inputTokens: 3000, outputTokens: 900, estimated: true }),
    sample({ at: day(2, 21), source: 'phone', sub: 'phone.wechat', model: 'a', ownerId: 'c1', inputTokens: 400, outputTokens: 40 }),
    sample({ at: day(3, 3), source: 'novel', sub: 'novel.drift', model: 'c', ownerId: 'b2', inputTokens: 2000, outputTokens: 300 }),
  ];
  const buckets = bucketsFromSamples(samples);

  it('同一天同一小时同来源同模型同归属并成一格', () => {
    expect(buckets).toHaveLength(4);
    const first = buckets.find((b) => b.d === '2026-12-01' && b.h === 9)!;
    expect(first).toMatchObject({ n: 2, i: 1500, c: 200, out: 150, r: 7, s: 'roleplay', o: 'c1' });
  });
  it('合计 = 输入 + 缓存 + 输出；总数 = 各来源之和', () => {
    const all = sumBuckets(buckets);
    expect(all.requests).toBe(5);
    expect(all.totalTokens).toBe(1000 + 100 + 500 + 200 + 50 + 3000 + 900 + 400 + 40 + 2000 + 300);
    expect(all.estimatedRequests).toBe(1);
    const perSource = groupBuckets(buckets, bySource);
    expect(perSource.reduce((s, g) => s + g.totalTokens, 0)).toBe(all.totalTokens);
    expect(perSource.reduce((s, g) => s + g.requests, 0)).toBe(all.requests);
  });
  it('来源之间互不串：按来源筛出来的只有那个来源', () => {
    for (const source of ['roleplay', 'phone', 'novel'] as const) {
      const only = filterBuckets(buckets, { source });
      expect(only.length).toBeGreaterThan(0);
      expect(only.every((b) => b.s === source)).toBe(true);
    }
    expect(sumBuckets(filterBuckets(buckets, { source: 'phone' })).totalTokens).toBe(440);
    expect(filterBuckets(buckets, { source: 'memory' })).toHaveLength(0);
  });
  it('归属之间互不串：同一个聊天的主聊天和小手机算它的，别的书不混进来', () => {
    expect(sumBuckets(filterBuckets(buckets, { ownerId: 'c1' })).requests).toBe(3);
    expect(sumBuckets(filterBuckets(buckets, { ownerId: 'b1' })).totalTokens).toBe(3900);
    expect(sumBuckets(filterBuckets(buckets, { ownerId: 'b2' })).totalTokens).toBe(2300);
    expect(sumBuckets(filterBuckets(buckets, { ownerId: 'c1', source: 'novel' })).requests).toBe(0);
  });
  it('模型筛选、日期筛选', () => {
    expect(sumBuckets(filterBuckets(buckets, { model: 'a' })).requests).toBe(3);
    expect(sumBuckets(filterBuckets(buckets, { fromDay: '2026-12-02' })).requests).toBe(2);
    expect(sumBuckets(filterBuckets(buckets, { fromDay: '2026-12-01', toDay: '2026-12-01' })).requests).toBe(3);
  });
  it('按模型分组从多到少，可按列排序', () => {
    const g = groupBuckets(buckets, byModel);
    expect(g.map((x) => x.key)).toEqual(['b', 'c', 'a']);
    expect(sortGroups(g, 'requests', 'desc')[0].key).toBe('a');
    expect(sortGroups(g, 'key', 'asc').map((x) => x.key)).toEqual(['a', 'b', 'c']);
    expect(sortGroups(g, 'outputTokens', 'asc')[0].key).toBe('a');
  });
  it('增量加一条和整批聚合结果一致', () => {
    const map = new Map<string, UsageBucket>();
    for (const s of samples) addSample(map, s);
    expect(sumBuckets([...map.values()])).toEqual(sumBuckets(buckets));
  });

  it('日历热力图：每格是当天合计，今天之后的格子不算', () => {
    const grid = calendarGrid(buckets, '2026-12-03', 4);
    expect(grid.weeks).toHaveLength(4);
    const cells = grid.weeks.flat();
    expect(cells[cells.length - 7].day).toBe('2026-11-30');
    expect(cells.find((c) => c.day === '2026-12-01')!.total).toBe(5750);
    expect(cells.find((c) => c.day === '2026-12-01')!.requests).toBe(3);
    expect(cells.find((c) => c.day === '2026-12-02')!.total).toBe(440);
    expect(cells.find((c) => c.day === '2026-12-04')!.inRange).toBe(false);
    expect(grid.max).toBe(5750);
    expect(cells.reduce((s, c) => s + c.total, 0)).toBe(sumBuckets(buckets).totalTokens);
  });
  it('时段热力图：星期 × 小时', () => {
    const grid = hourGrid(buckets);
    expect(grid.cells[1][9]).toBe(1850);
    expect(grid.cells[1][21]).toBe(3900);
    expect(grid.cells[2][21]).toBe(440);
    expect(grid.cells[3][3]).toBe(2300);
    expect(grid.cells.flat().reduce((s, v) => s + v, 0)).toBe(sumBuckets(buckets).totalTokens);
    expect(hourlyTotals(buckets)[21].requests).toBe(2);
  });
  it('热力分档与图例刻度', () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(1, 100)).toBe(1);
    expect(heatLevel(25, 100)).toBe(1);
    expect(heatLevel(26, 100)).toBe(2);
    expect(heatLevel(75, 100)).toBe(3);
    expect(heatLevel(100, 100)).toBe(4);
    expect(heatLevel(5, 0)).toBe(0);
    expect(heatThresholds(1000)).toEqual([250, 500, 750, 1000]);
  });
  it('按天堆叠：各系列之和 = 当天合计；模型太多折成「其余」', () => {
    const days = daysBetween('2026-12-01', '2026-12-03');
    const bySrc = dailySeries(buckets, days, 'source');
    expect(bySrc.totals).toEqual([5750, 440, 2300]);
    expect(bySrc.series.map((s) => s.key)).toEqual(['roleplay', 'phone', 'novel']);
    const io = dailySeries(buckets, days, 'io');
    expect(io.series.map((s) => s.key)).toEqual(['input', 'cached', 'output']);
    expect(io.totals).toEqual(bySrc.totals);
    const folded = dailySeries(buckets, days, 'model', 2);
    expect(folded.series).toHaveLength(2);
    expect(folded.series[1].key).toBe('\u0000rest');
    expect(folded.totals).toEqual(bySrc.totals);
  });
});

describe('展示', () => {
  it('千分位、缩写、占比', () => {
    expect(formatInt(1234567)).toBe('1,234,567');
    expect(formatInt(0)).toBe('0');
    expect(formatCompact(999)).toBe('999');
    expect(formatCompact(1234)).toBe('1.2k');
    expect(formatCompact(12345)).toBe('12k');
    expect(formatCompact(2_500_000)).toBe('2.5M');
    expect(formatShare(1, 4)).toBe('25.0%');
    expect(formatShare(0, 0)).toBe('—');
  });
  it('CSV：带 BOM、转义逗号和引号、占比按合计算', () => {
    const csv = groupsToCsv(
      '模型',
      groupBuckets(
        bucketsFromSamples([
          sample({ at: 0, model: 'a,b', inputTokens: 300, outputTokens: 0 }),
          sample({ at: 0, model: 'say "hi"', inputTokens: 100, outputTokens: 0 }),
        ]),
        byModel,
      ),
      (k) => k,
    );
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('模型,请求数,输入,缓存,输出,推理,合计,占比,其中估算的请求');
    expect(lines[1]).toBe('"a,b",1,300,0,0,0,300,75.0%,0');
    expect(lines[2]).toBe('"say ""hi""",1,100,0,0,0,100,25.0%,0');
  });
  it('旧 kind 映射到新来源', () => {
    expect(legacySource('chat')).toEqual({ source: 'roleplay', sub: 'roleplay.reply' });
    expect(legacySource('memory')).toEqual({ source: 'memory', sub: 'memory.summary' });
    expect(legacySource('embedding')).toEqual({ source: 'memory', sub: 'memory.embedding' });
    expect(legacySource(undefined)).toEqual({ source: 'other', sub: 'other.misc' });
  });
});
