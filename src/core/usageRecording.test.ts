/**
 * 用量记录：每个模型请求落一条、来源/小类/归属正确、估算与中断有标记、
 * 旧数据兼容、明细封顶后汇总不丢、写入失败不影响请求。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mem = new Map<string, unknown>();
let failWrites = false;
vi.mock('./storage/index.js', () => ({
  idbStorage: {
    get: async (key: string) => (mem.has(key) ? structuredClone(mem.get(key)) : undefined),
    set: async (key: string, value: unknown) => {
      if (failWrites) throw new Error('disk full');
      mem.set(key, structuredClone(value));
    },
    remove: async (key: string) => {
      mem.delete(key);
    },
  },
}));

import type { LLMRequest, LLMResult, LLMService, LLMStreamEvent } from './llm/types.js';
import {
  USAGE_MAX_RECORDS,
  clearUsageHistory,
  estimateRequestTokens,
  flushUsageWrites,
  hydrateUsage,
  instrumentLlmForUsage,
  loadUsageSnapshot,
  recordUsage,
  resetUsageForTests,
  setUsageScope,
  tagLlm,
  takeUsageScope,
  wrapLlmForUsage,
  type UsageRecord,
} from './usage.js';
import { bySource, filterBuckets, groupBuckets, localDay, sumBuckets } from './usageStats.js';

const KEY = 'rpnow:usage-history';
const AGG_KEY = 'rpnow:usage-agg';

interface FakeOptions {
  events?: LLMStreamEvent[];
  result?: LLMResult;
  throwAfter?: number;
  rejectComplete?: boolean;
}

/** A stand-in provider. `seen` keeps every request it was handed. */
function fakeLlm(opts: FakeOptions = {}): LLMService & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  const svc = {
    seen,
    stream(_id: string, req: LLMRequest) {
      seen.push(req);
      return (async function* () {
        let n = 0;
        for (const ev of opts.events ?? []) {
          if (opts.throwAfter !== undefined && n >= opts.throwAfter) throw new Error('network down');
          n += 1;
          yield ev;
        }
      })();
    },
    async complete(_id: string, req: LLMRequest) {
      seen.push(req);
      if (opts.rejectComplete) throw new Error('401');
      return opts.result ?? { text: '好的', usage: { inputTokens: 50, outputTokens: 5 } };
    },
    async completeFrom(_conn: unknown, req: LLMRequest) {
      seen.push(req);
      return opts.result ?? { text: 'OK', usage: { inputTokens: 9, outputTokens: 1 } };
    },
    async embedFrom() {
      return [[0.1, 0.2]];
    },
    async listModels() {
      return [];
    },
  };
  return svc as unknown as LLMService & { seen: LLMRequest[] };
}

const REQ: LLMRequest = { model: 'gpt-x', messages: [{ role: 'user', content: '你好，今天过得怎么样？' }] };

async function drain(gen: AsyncGenerator<LLMStreamEvent>): Promise<void> {
  for await (const _ of gen) {
    /* consume */
  }
}

async function rows(): Promise<UsageRecord[]> {
  await Promise.resolve();
  await flushUsageWrites();
  return (await loadUsageSnapshot()).records;
}

beforeEach(() => {
  mem.clear();
  failWrites = false;
  resetUsageForTests();
  takeUsageScope();
});

describe('每个请求记一条', () => {
  it('流式：用接口返回的用量，带来源、小类、归属、模型', async () => {
    const llm = instrumentLlmForUsage(
      fakeLlm({
        events: [
          { type: 'text', delta: '今天' },
          { type: 'text', delta: '不错。' },
          { type: 'usage', inputTokens: 1200, outputTokens: 80, cachedTokens: 300, reasoningTokens: 12 },
          { type: 'finish', reason: 'stop' },
        ] as LLMStreamEvent[],
      }),
    );
    await drain(
      llm.stream('c', { ...REQ, usageTag: { source: 'novel', sub: 'novel.continue', ownerId: 'book1', ownerKind: 'book', ownerLabel: '雪山' } }),
    );
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      source: 'novel',
      sub: 'novel.continue',
      ownerId: 'book1',
      ownerKind: 'book',
      label: '雪山',
      model: 'gpt-x',
      inputTokens: 1200,
      outputTokens: 80,
      cachedTokens: 300,
      reasoningTokens: 12,
      status: 'ok',
    });
    expect(all[0].estimated).toBeUndefined();
    // 书不是聊天：旧字段 chatId 不能被填成书的 id。
    expect(all[0].chatId).toBeUndefined();
  });

  it('接口没返回用量：按字数估算并标记「估算」', async () => {
    const llm = instrumentLlmForUsage(fakeLlm({ events: [{ type: 'text', delta: '一二三四五六七八九十' }, { type: 'finish', reason: 'stop' }] as LLMStreamEvent[] }));
    await drain(llm.stream('c', { ...REQ, usageTag: { source: 'phone', sub: 'phone.moments', ownerId: 'chat1' } }));
    const [r] = await rows();
    expect(r.estimated).toBe(true);
    expect(r.inputTokens).toBe(estimateRequestTokens(REQ));
    expect(r.inputTokens).toBeGreaterThan(0);
    expect(r.outputTokens).toBe(10);
    expect(r.status).toBe('ok');
  });

  it('中途停止（调用方不读了）：已写出的部分照记，标「中断」', async () => {
    const llm = instrumentLlmForUsage(
      fakeLlm({ events: [{ type: 'text', delta: '第一段' }, { type: 'text', delta: '第二段' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }] as LLMStreamEvent[] }),
    );
    for await (const ev of llm.stream('c', { ...REQ, usageTag: { source: 'novel', sub: 'novel.rewrite', ownerId: 'b' , ownerKind: 'book' } })) {
      if (ev.type === 'text') break;
    }
    const [r] = await rows();
    expect(r.status).toBe('partial');
    expect(r.estimated).toBe(true);
    expect(r.outputTokens).toBe(3);
  });

  it('中途出错：抛错照样往外抛，已写出的部分照记', async () => {
    const llm = instrumentLlmForUsage(fakeLlm({ events: [{ type: 'text', delta: '写到一半' }, { type: 'text', delta: '后面没了' }] as LLMStreamEvent[], throwAfter: 1 }));
    await expect(drain(llm.stream('c', REQ))).rejects.toThrow('network down');
    const [r] = await rows();
    expect(r.status).toBe('partial');
    expect(r.outputTokens).toBe(4);
  });

  it('流里报 error 事件也算中断', async () => {
    const llm = instrumentLlmForUsage(fakeLlm({ events: [{ type: 'text', delta: '半句' }, { type: 'error', message: 'boom' }] as LLMStreamEvent[] }));
    await drain(llm.stream('c', REQ));
    expect((await rows())[0].status).toBe('partial');
  });

  it('什么都没回来（连不上、被拒）：不记，免得凭空多出用量', async () => {
    const llm = instrumentLlmForUsage(fakeLlm({ events: [], rejectComplete: true }));
    await drain(llm.stream('c', REQ));
    await expect(llm.complete('c', REQ)).rejects.toThrow('401');
    expect(await rows()).toHaveLength(0);
  });

  it('complete / completeFrom 也记；没带标记的归「其他」', async () => {
    const inner = fakeLlm();
    const llm = instrumentLlmForUsage(inner);
    await llm.complete('c', REQ);
    await llm.completeFrom!({} as never, { ...REQ, usageTag: { source: 'other', sub: 'other.probe' } });
    const all = await rows();
    expect(all.map((r) => [r.source, r.sub, r.inputTokens, r.outputTokens])).toEqual([
      ['other', 'other.misc', 50, 5],
      ['other', 'other.probe', 9, 1],
    ]);
  });

  it('记录里没有对话内容，也没有密钥', async () => {
    const llm = instrumentLlmForUsage(fakeLlm({ result: { text: '绝密回复内容', toolCalls: [], usage: { inputTokens: 5, outputTokens: 5 } } }));
    await llm.complete('c', { model: 'm', messages: [{ role: 'system', content: '绝密设定：sk-secret-123' }, { role: 'user', content: '用户的悄悄话' }] });
    await rows();
    const stored = JSON.stringify([mem.get(KEY), mem.get(AGG_KEY)]);
    expect(stored).not.toContain('绝密');
    expect(stored).not.toContain('悄悄话');
    expect(stored).not.toContain('sk-secret');
    const allowed = new Set(['id', 'at', 'kind', 'source', 'sub', 'model', 'chatId', 'ownerId', 'ownerKind', 'label', 'inputTokens', 'cachedTokens', 'outputTokens', 'reasoningTokens', 'durationMs', 'estimated', 'status']);
    for (const r of mem.get(KEY) as Array<Record<string, unknown>>) for (const k of Object.keys(r)) expect(allowed.has(k)).toBe(true);
  });
});

describe('隔离', () => {
  it('tagLlm 只给没带标记的请求盖章；请求自带的标记优先', async () => {
    const inner = fakeLlm();
    const base = instrumentLlmForUsage(inner);
    const phone = tagLlm(base, { source: 'phone', sub: 'phone.wechat', ownerId: 'chat1', ownerKind: 'chat', ownerLabel: '小雪' });
    await phone.complete('c', REQ);
    await phone.complete('c', { ...REQ, usageTag: { source: 'phone', sub: 'phone.group', ownerId: 'chat1' } });
    const all = await rows();
    expect(all.map((r) => r.sub)).toEqual(['phone.wechat', 'phone.group']);
    expect(all.every((r) => r.source === 'phone' && r.ownerId === 'chat1')).toBe(true);
    // 调用方传进来的请求对象不被改动。
    expect(REQ.usageTag).toBeUndefined();
  });

  it('三个来源各记各的，互不串；总数 = 各来源之和', async () => {
    const base = instrumentLlmForUsage(fakeLlm({ result: { text: 'x', toolCalls: [], usage: { inputTokens: 100, outputTokens: 10 } } }));
    const chat = tagLlm(base, { source: 'roleplay', sub: 'roleplay.reply', ownerId: 'chat1', ownerKind: 'chat', ownerLabel: '小雪' });
    const phone = tagLlm(base, { source: 'phone', sub: 'phone.wechat', ownerId: 'chat1', ownerKind: 'chat', ownerLabel: '小雪' });
    const novel = tagLlm(base, { source: 'novel', sub: 'novel.continue', ownerId: 'book1', ownerKind: 'book', ownerLabel: '雪山' });
    await chat.complete('c', REQ);
    await chat.complete('c', REQ);
    await phone.complete('c', REQ);
    await novel.complete('c', { ...REQ, model: 'writer' });
    await rows();
    const snap = await loadUsageSnapshot();
    const per = Object.fromEntries(groupBuckets(snap.buckets, bySource).map((g) => [g.key, [g.requests, g.totalTokens]]));
    expect(per).toEqual({ roleplay: [2, 220], phone: [1, 110], novel: [1, 110] });
    expect(sumBuckets(snap.buckets).totalTokens).toBe(440);
    expect(sumBuckets(filterBuckets(snap.buckets, { ownerId: 'book1' })).requests).toBe(1);
    expect(sumBuckets(filterBuckets(snap.buckets, { ownerId: 'chat1' })).requests).toBe(3);
    expect(sumBuckets(filterBuckets(snap.buckets, { model: 'writer' })).requests).toBe(1);
    expect(snap.owners).toEqual({ chat1: { kind: 'chat', label: '小雪' }, book1: { kind: 'book', label: '雪山' } });
  });

  it('记忆服务：总结记「记忆总结」，向量记「向量」并标估算', async () => {
    const llm = wrapLlmForUsage(instrumentLlmForUsage(fakeLlm()), { chatId: 'chat1', label: '小雪' });
    await llm.complete('c', REQ);
    await llm.embedFrom!({} as never, '要向量化的一句话', 'embed-1');
    const all = await rows();
    expect(all.map((r) => [r.source, r.sub, r.kind, r.model])).toEqual([
      ['memory', 'memory.summary', 'memory', 'gpt-x'],
      ['memory', 'memory.embedding', 'embedding', 'embed-1'],
    ]);
    expect(all[1].estimated).toBe(true);
    expect(all[1].inputTokens).toBeGreaterThan(0);
  });

  it('标记不会发给模型接口以外的地方：内层服务拿到的请求里标记原样、消息不变', async () => {
    const inner = fakeLlm();
    await tagLlm(instrumentLlmForUsage(inner), { source: 'novel', sub: 'novel.drift' }).complete('c', REQ);
    expect(inner.seen[0].messages).toEqual(REQ.messages);
    expect(inner.seen[0].usageTag).toEqual({ source: 'novel', sub: 'novel.drift' });
  });

  it('只看这本书 / 这个聊天：范围只被取走一次', () => {
    setUsageScope({ ownerId: 'book1', ownerKind: 'book', label: '雪山' });
    expect(takeUsageScope()).toEqual({ ownerId: 'book1', ownerKind: 'book', label: '雪山' });
    expect(takeUsageScope()).toBeNull();
  });
});

describe('旧数据兼容', () => {
  const at = new Date(2026, 10, 20, 21, 5).getTime();
  const legacy = [
    { id: 'a', at, kind: 'chat', model: 'old-model', chatId: 'chat9', label: '旧角色', inputTokens: 1000, cachedTokens: 100, outputTokens: 200 },
    { id: 'b', at: at + 1000, kind: 'memory', model: 'old-model', chatId: 'chat9', inputTokens: 300, outputTokens: 30 },
    { id: 'c', at: at + 2000, kind: 'embedding', model: 'embed', inputTokens: 40, estimated: true },
    { id: 'd', at: at + 3000, inputTokens: 5, outputTokens: 5 },
    null,
    { id: 'bad' },
  ];

  it('老记录按原 kind 映射到新来源，一条不丢', () => {
    const h = hydrateUsage(legacy, undefined, at + 5000);
    expect(h.migrated).toBe(true);
    expect(h.records.map((r) => [r.id, r.source, r.sub, r.ownerId ?? null])).toEqual([
      ['a', 'roleplay', 'roleplay.reply', 'chat9'],
      ['b', 'memory', 'memory.summary', 'chat9'],
      ['c', 'memory', 'memory.embedding', null],
      ['d', 'other', 'other.misc', null],
    ]);
    const buckets = [...h.buckets.values()];
    expect(sumBuckets(buckets).requests).toBe(4);
    expect(sumBuckets(buckets).totalTokens).toBe(1300 + 330 + 40 + 10);
    expect(sumBuckets(filterBuckets(buckets, { source: 'roleplay' })).totalTokens).toBe(1300);
    expect(buckets.every((b) => b.d === localDay(at) && b.h === 21)).toBe(true);
    expect(h.owners).toEqual({ chat9: { kind: 'chat', label: '旧角色' } });
  });

  it('从存储加载老数据后，汇总被补建并写回', async () => {
    mem.set(KEY, legacy.slice(0, 3));
    const snap = await loadUsageSnapshot();
    expect(sumBuckets(snap.buckets).requests).toBe(3);
    await flushUsageWrites();
    await new Promise((r) => setTimeout(r, 450));
    await flushUsageWrites();
    expect((mem.get(AGG_KEY) as { v: number; buckets: unknown[] }).v).toBe(1);
    expect((mem.get(AGG_KEY) as { buckets: unknown[] }).buckets.length).toBeGreaterThan(0);
  });

  it('已有汇总时以汇总为准，不拿明细重算（明细只是最近一段）', () => {
    const agg = {
      v: 1,
      buckets: [{ d: localDay(at), h: 9, s: 'novel', sub: 'novel.continue', m: 'w', o: 'book1', n: 500, i: 900000, c: 0, out: 100000, r: 0, e: 0, ms: 1 }, { d: 'broken' }],
      owners: { book1: { kind: 'book', label: '雪山' } },
    };
    const h = hydrateUsage(legacy.slice(0, 1), agg, at + 5000);
    expect(h.migrated).toBe(false);
    expect(sumBuckets([...h.buckets.values()])).toMatchObject({ requests: 500, totalTokens: 1000000 });
    expect(h.owners.book1).toEqual({ kind: 'book', label: '雪山' });
    // 明细里才有的归属名字补进来。
    expect(h.owners.chat9).toEqual({ kind: 'chat', label: '旧角色' });
  });

  it('超过保留天数的汇总被清掉', () => {
    const agg = { v: 1, buckets: [{ d: '2020-01-01', h: 1, s: 'novel', sub: 'novel.continue', m: 'w', o: '', n: 1, i: 1, c: 0, out: 1, r: 0, e: 0, ms: 0 }], owners: {} };
    expect(hydrateUsage([], agg, at).buckets.size).toBe(0);
  });
});

describe('存储', () => {
  it('明细封顶，旧明细滚出去后汇总里的总数不少', async () => {
    const n = USAGE_MAX_RECORDS + 25;
    const at = new Date(2026, 11, 1, 10, 0).getTime();
    for (let i = 0; i < n; i++) await recordUsage({ at: at + i, source: 'roleplay', sub: 'roleplay.reply', model: 'm', inputTokens: 10, outputTokens: 1 });
    const snap = await loadUsageSnapshot();
    expect(snap.records).toHaveLength(USAGE_MAX_RECORDS);
    expect(sumBuckets(snap.buckets)).toMatchObject({ requests: n, totalTokens: n * 11 });
  });

  it('写进存储后重新加载，数字一致', async () => {
    await recordUsage({ source: 'novel', sub: 'novel.drift', model: 'm', ownerId: 'b1', ownerKind: 'book', label: '雪山', inputTokens: 700, outputTokens: 70 });
    await flushUsageWrites();
    resetUsageForTests();
    const snap = await loadUsageSnapshot();
    expect(snap.records).toHaveLength(1);
    expect(sumBuckets(snap.buckets).totalTokens).toBe(770);
    expect(snap.owners.b1).toEqual({ kind: 'book', label: '雪山' });
  });

  it('写入失败不影响请求本身', async () => {
    failWrites = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const llm = instrumentLlmForUsage(fakeLlm());
    const res = await llm.complete('c', REQ);
    expect(res.text).toBe('好的');
    await expect(flushUsageWrites()).resolves.toBeUndefined();
    expect((await loadUsageSnapshot()).records).toHaveLength(1);
    warn.mockRestore();
  });

  it('清空：明细和汇总都没了', async () => {
    await recordUsage({ source: 'phone', sub: 'phone.diary', inputTokens: 1, outputTokens: 1 });
    await clearUsageHistory();
    const snap = await loadUsageSnapshot();
    expect(snap.records).toHaveLength(0);
    expect(snap.buckets).toHaveLength(0);
    expect(mem.get(KEY)).toEqual([]);
    expect((mem.get(AGG_KEY) as { buckets: unknown[] }).buckets).toEqual([]);
  });
});
