/**
 * 用量统计端到端测试：390×844、Asia/Shanghai、假模型。
 *
 * 做法：假模型自己记一本账（每个请求用的哪个模型、回了多少 token、有没有
 * 回用量、是不是被掐断、是不是报错）。应用里分别在主聊天、小手机、小说
 * 触发几类请求，然后拿应用记下的用量和这本账逐条对：
 *   - 每个请求落且只落一条，来源 / 小类 / 模型 / 归属都对，互不串；
 *   - 接口没回用量的标「估算」，中途停下的标「中断」，报错没回任何东西的不记；
 *   - 记录里没有对话内容和密钥，发给模型的请求体里没有统计用的标记；
 *   - 统计页：总数 = 各来源之和；按模型表和账对得上；日历热力图今天那格
 *     = 今天的合计，点开有明细；时段热力图当前小时那格对得上；
 *     来源筛选、模型筛选、时间范围、只看这本书 / 这个聊天、导出 CSV、清空；
 *   - 刷新后数字还在；旧版本留下的老记录按原来的类型映射过来，一条不丢；
 *     书删了统计还在，显示「已删除」。
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const PORT = 59981;
const SHOTS = process.env.RPNOW_E2E_SHOTS || '';
const SEP = '---剧情摘要---';
const SECRET = 'sk-e2e-secret-key-9431';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failures = 0;
function check(name, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(` ok - ${name}`);
  } else {
    failures++;
    console.log(` FAIL - ${name} ${extra}`);
  }
}

/* ------------------------------------------------------------ 假模型 */
/** 每个模型固定回多少 token，方便对账。 */
const USAGE = {
  'mock-chat': [1000, 100],
  'mock-phone': [300, 30],
  'mock-writer': [5000, 800],
  'mock-review': [2000, 200],
};
/** 账本：{ model, input, output, kind: full | nousage | aborted | error } */
const ledger = [];
let mode = 'ok'; // ok | nousage | slow | http500

function sse(res, text, entry, { chunk = 16, delay = 2 } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  (async () => {
    for (let i = 0; i < text.length; i += chunk) {
      if (res.destroyed || res.writableEnded) {
        entry.kind = 'aborted';
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(i, i + chunk) } }] })}\n\n`);
      if (delay) await sleep(delay);
    }
    if (res.destroyed) {
      entry.kind = 'aborted';
      return;
    }
    const tail = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
    if (entry.kind === 'full') tail.usage = { prompt_tokens: entry.input, completion_tokens: entry.output };
    res.write(`data: ${JSON.stringify(tail)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  })();
  res.on('close', () => {
    if (!res.writableEnded) entry.kind = 'aborted';
  });
}

const mock = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  if (req.method === 'OPTIONS') return void res.writeHead(204).end();
  if (req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return void res.end(JSON.stringify({ data: Object.keys(USAGE).map((id) => ({ id })) }));
  }
  if (req.url?.endsWith('/chat/completions')) {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch { /* ignore */ }
      const model = String(body.model ?? '');
      const [input, output] = USAGE[model] ?? [77, 7];
      const users = (body.messages ?? []).filter((m) => m.role === 'user');
      const last = String(users[users.length - 1]?.content ?? '');
      const all = (body.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
      const entry = { model, input, output, kind: mode === 'nousage' ? 'nousage' : 'full', all };
      if (mode === 'http500') {
        entry.kind = 'error';
        ledger.push(entry);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return void res.end(JSON.stringify({ error: { message: 'mock boom' } }));
      }
      ledger.push(entry);
      const slow = mode === 'slow' ? { chunk: 4, delay: 80 } : undefined;
      // 小说
      if (all.includes('只输出大纲正文')) return sse(res, '第一卷进城：林晚冒雨进城。\n第二卷归途：她回到小镇。\n第三卷收尾：留下。'.repeat(mode === 'slow' ? 8 : 1), entry, slow);
      if (last.includes('【要检查的这一章：第')) return sse(res, '```json\n[]\n```', entry);
      if (last.includes('个明显不同的走向')) return sse(res, JSON.stringify(['走向一：留在码头', '走向二：连夜出城', '走向三：去找掌柜']), entry);
      if (model === 'mock-writer') return sse(res, `新章标题\n这是模型写的正文。雨一直下。\n第二段内容。\n${SEP}\n模型摘要`, entry);
      // 小手机
      if (all.includes('第一人称写一篇日记')) return sse(res, '今天军训集合累得够呛，回来吃了凉皮才活过来。', entry);
      if (all.includes('占星师')) return sse(res, '标题：心意会传到的日子\n解读：今天适合把心里的话说出口。\n幸运色：粉色\n幸运数字：2\n口头禅：真诚一点点就好。', entry);
      if (all.includes('你要扮演')) return sse(res, '收到啦，晚点一起吃凉皮。', entry);
      // 主聊天
      return sse(res, '收到，今天军训辛苦了。', entry);
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => mock.listen(PORT, '127.0.0.1', r));

/* ------------------------------------------------------------ 浏览器 */
const { browser, page } = await launch({ timezoneId: 'Asia/Shanghai' });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
const bodies = [];
await page.route('**/chat/completions', async (route) => {
  bodies.push(route.request().postData() ?? '');
  await route.continue();
});
const foreign = [];
page.on('request', (r) => {
  const u = r.url();
  if (/^(data|blob|about):/.test(u)) return;
  const host = new URL(u).host;
  if (host !== new URL(BASE).host && host !== `127.0.0.1:${PORT}` && host !== '127.0.0.1:8799') foreign.push(u);
});
const phone = page.locator('.fixed.inset-0.z-\\[80\\]');
const ready = async () => {
  await page.waitForFunction(() => window.__rpnowStore?.getState().ready && window.__rpnowUsage, null, { timeout: 30000 });
  await page.waitForTimeout(500);
};
const go = async (hash) => {
  await page.evaluate((h) => {
    location.hash = h;
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, hash);
  await page.waitForTimeout(700);
};
async function waitFor(fn, timeout = 25000, step = 150) {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}
const snapshot = () =>
  page.evaluate(async () => {
    await window.__rpnowUsage.flushUsageWrites();
    const s = await window.__rpnowUsage.loadUsageSnapshot();
    return { records: s.records, buckets: s.buckets, owners: s.owners };
  });
/** 等应用记下的条数追上账本（不算报错的）。 */
const expectedCount = () => ledger.filter((e) => e.kind !== 'error').length;
const settle = async (n = expectedCount()) => {
  await waitFor(async () => (await snapshot()).records.length >= n, 8000);
  await page.waitForTimeout(300);
  return snapshot();
};
const idbGet = (key) =>
  page.evaluate(
    (k) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('keyval-store');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const r = open.result.transaction('keyval').objectStore('keyval').get(k);
          r.onsuccess = () => {
            open.result.close();
            resolve(r.result ?? null);
          };
          r.onerror = () => reject(r.error);
        };
      }),
    key,
  );
const idbPut = (key, value) =>
  page.evaluate(
    ({ k, v }) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('keyval-store');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('keyval', 'readwrite');
          if (v === null) tx.objectStore('keyval').delete(k);
          else tx.objectStore('keyval').put(v, k);
          tx.oncomplete = () => {
            open.result.close();
            resolve(true);
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    { k: key, v: value },
  );
let shotNo = 0;
const shot = async (name) => {
  if (!SHOTS) return;
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${String(++shotNo).padStart(2, '0')}-${name}.png` });
};
const num = async (testId) => Number(await page.getByTestId(testId).getAttribute('data-value'));
const sumOf = (rows, f = () => true) => rows.filter(f).reduce((s, r) => s + (r.inputTokens ?? 0) + (r.cachedTokens ?? 0) + (r.outputTokens ?? 0), 0);

/* ------------------------------------------------------------ 准备 */
console.log('# 准备');
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready();
await page.evaluate(
  async ({ port, secret }) => {
    const data = await import('/src/core/defaults/sampleData.ts');
    const presets = await import('/src/core/defaults/presets.ts');
    const s = window.__rpnowStore.getState();
    if (s.cards.length === 0) {
      for (const c of data.SAMPLE_CARDS) await s.addCard(structuredClone(c));
      await s.savePersona(structuredClone(data.SAMPLE_PERSONA));
      for (const p of presets.BUILTIN_PRESETS) await s.savePreset(structuredClone(p));
    }
    await s.saveLLMConnection({ id: 'conn_mock', name: 'Mock', provider: 'custom', baseURL: `http://127.0.0.1:${port}/v1`, apiKey: secret, defaultModel: 'mock-chat' });
    s.setSettings({ defaultConnectionId: 'conn_mock', onboardingCompleted: true, defaultPresetId: 'preset:roleplay-default' });
    const cur = window.__rpnowStore.getState().settings;
    s.setSettings({ phone: { ...cur.phone, chatModel: 'mock-phone' }, novelReader: { ...(cur.novelReader ?? {}), paper: 'light' } });
  },
  { port: PORT, secret: SECRET },
);
const para = (n, k) => `第${k}段：他把手按在剑柄上，听见巷子深处传来一声很轻的咳嗽（${n}-${k}）。`;
const chapter = (n) => ({ id: `ch_${n}`, title: `旧章${n}`, content: Array.from({ length: 5 }, (_, k) => para(n, k + 1)).join('\n'), summary: `旧摘要${n}号`, wordCount: 250, comments: [] });
const bookOf = (id, title) => ({
  id,
  title,
  worldView: '常年下雨的边陲小镇。',
  outline: '第一卷进城，第二卷背叛。',
  negativePrompt: '',
  isAdultMode: false,
  model: 'mock-writer',
  reviewModel: 'mock-review',
  characters: [{ id: '1', name: '林晚', role: '主角', desc: '年轻的捕快' }],
  chapters: [chapter(1), chapter(2)],
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
});
await idbPut('rpnow:novel', { books: [bookOf('book_us', '雨夜长街'), bookOf('book_other', '另一本书')], activeBookId: 'book_us' });
await idbPut('rpnow:usage-history', null);
await idbPut('rpnow:usage-agg', null);
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
check('开始时用量是空的', (await snapshot()).records.length === 0);

/* ------------------------------------------------------------ 1. 主聊天 */
console.log('# 主聊天');
await page.locator('button:has-text("阿尔德里克")').first().click();
await page.waitForSelector('textarea[aria-label="消息输入框"]', { timeout: 20000 });
await page.waitForTimeout(600);
const { chatId, cardName } = await page.evaluate(() => {
  const s = window.__rpnowStore.getState();
  const chat = s.chats.find((c) => c.id === s.activeChatId) ?? s.chats[s.chats.length - 1];
  return { chatId: chat?.id ?? '', cardName: s.cards.find((c) => c.id === chat?.cardId)?.data.name ?? '' };
});
check('拿到聊天 id', Boolean(chatId), chatId);
await idbPut(`rpnow:phone:contacts:${chatId}`, [
  { id: 'c_xiaoyu', name: '小雨', relation: '室友', relationToMain: '闺蜜', openingMessage: '在吗在吗', profile: '活泼开朗，黑长直，爱吃凉皮', gender: 'female', affection: 0, v: 2 },
]);
await page.locator('textarea[aria-label="消息输入框"]').fill('今天军训集合，这句是用户的悄悄话-琥珀雨');
await page.getByRole('button', { name: '发送' }).first().click();
await waitFor(async () => (await page.locator('text=收到，今天军训辛苦了。').count()) >= 1, 15000);
// 回完以后应用会自动再发一次「回复建议」请求。
await waitFor(async () => ledger.length >= 2, 10000);
let snap = await settle();
{
  const mine = snap.records.filter((r) => r.source === 'roleplay');
  check('主聊天发一句：记了「聊天回复」和它后面自动发的「回复建议」各一条', mine.length === 2 && mine[0].sub === 'roleplay.reply' && mine[1].sub === 'roleplay.suggest', JSON.stringify(snap.records.map((r) => [r.source, r.sub])));
  check('回复建议也记在这个聊天名下', mine[1]?.ownerId === chatId && mine[1]?.model === 'mock-chat' && mine[1]?.inputTokens === 1000);
  check('模型、归属、数字都对（接口回的 1000 / 100）', mine[0]?.model === 'mock-chat' && mine[0]?.ownerId === chatId && mine[0]?.ownerKind === 'chat' && mine[0]?.inputTokens === 1000 && mine[0]?.outputTokens === 100 && !mine[0]?.estimated && mine[0]?.status === 'ok', JSON.stringify(mine[0]));
  check('这一步没有记到别的来源去', snap.records.every((r) => r.source === 'roleplay'), JSON.stringify(snap.records.map((r) => r.source)));
  check('条数和假模型的账一致', snap.records.length === expectedCount(), `${snap.records.length}/${expectedCount()}`);
}

/* ------------------------------------------------------------ 2. 小手机 */
console.log('# 小手机');
await page.getByRole('button', { name: '打开操作面板' }).click();
await page.getByRole('button', { name: '小手机' }).click();
await page.waitForTimeout(600);
// 微信回复
await phone.getByRole('button', { name: '微信' }).first().click();
await phone.locator('button:has-text("小雨")').first().waitFor({ timeout: 15000 });
await phone.locator('button:has-text("小雨")').first().click();
await page.waitForTimeout(500);
{
  const before = expectedCount();
  await phone.getByPlaceholder('发消息…').fill('今天好累');
  await phone.getByRole('button', { name: '发送' }).click();
  await waitFor(async () => expectedCount() > before, 15000);
  await waitFor(async () => (await phone.locator('text=收到啦，晚点一起吃凉皮。').count()) >= 1, 15000);
}
await phone.getByRole('button', { name: '返回联系人' }).click();
await phone.getByRole('button', { name: '返回主屏幕' }).click();
// 日记
await phone.getByRole('button', { name: '日记' }).first().click();
await page.waitForTimeout(600);
{
  const before = expectedCount();
  await phone.getByRole('button', { name: '让角色写日记' }).click();
  await page.waitForTimeout(400);
  await phone.locator('button:has-text("小雨")').last().click();
  await waitFor(async () => expectedCount() > before, 15000);
  await waitFor(async () => (await phone.locator('text=小雨的日记').count()) >= 1, 15000);
}
await phone.getByRole('button', { name: '返回主屏幕' }).click();
// 运势
await phone.getByRole('button', { name: '运势' }).first().click();
await page.waitForTimeout(600);
{
  const before = expectedCount();
  await phone.locator('button', { hasText: /^占卜今天的/ }).first().click();
  await waitFor(async () => expectedCount() > before, 15000);
  await waitFor(async () => (await phone.locator('text=心意会传到的日子').count()) >= 1, 15000);
}
await phone.getByRole('button', { name: '返回主屏幕' }).click();
await phone.getByRole('button', { name: '关闭小手机' }).click();
snap = await settle();
{
  const mine = snap.records.filter((r) => r.source === 'phone');
  const subs = mine.map((r) => r.sub).sort();
  check('小手机三类各记一条：微信回复、日记、运势', JSON.stringify(subs) === JSON.stringify(['phone.diary', 'phone.fortune', 'phone.wechat']), JSON.stringify(subs));
  check('小手机的请求都用小手机的模型，数字是接口回的 300 / 30', mine.length > 0 && mine.every((r) => r.model === 'mock-phone' && r.inputTokens === 300 && r.outputTokens === 30 && !r.estimated), JSON.stringify(mine.map((r) => [r.model, r.inputTokens, r.outputTokens])));
  check('小手机的请求归属是这个聊天', mine.every((r) => r.ownerId === chatId && r.ownerKind === 'chat'));
  check('主聊天那两条没被小手机改动', snap.records.filter((r) => r.source === 'roleplay').length === 2);
  check('条数和假模型的账一致', snap.records.length === expectedCount(), `${snap.records.length}/${expectedCount()}`);
}

/* ------------------------------------------------------------ 3. 小说 */
console.log('# 小说');
const writeBtn = () => page.locator('main [data-novel-generate]');
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
// 续写
{
  const before = expectedCount();
  await writeBtn().click();
  await waitFor(async () => expectedCount() > before, 15000);
  await waitFor(async () => (await page.evaluate(() => window.__rpnowStore.getState().novel.books.find((b) => b.id === 'book_us').chapters.length)) === 3, 20000);
  await waitFor(async () => (await writeBtn().count()) > 0, 20000);
}
// 跑偏检查（审稿模型）
{
  const before = expectedCount();
  await page.locator('#novel-chapter-0').scrollIntoViewIfNeeded();
  await page.locator('#novel-chapter-0 button[aria-label="第 1 章的更多操作"]').click();
  await page.locator('[role="menuitem"]', { hasText: '跑偏检查' }).first().click();
  await page.locator('[data-drift-run]').click();
  await page.locator('[data-drift-clean]').waitFor({ timeout: 20000 });
  await waitFor(async () => expectedCount() > before, 5000);
  await page.locator('[data-novel-drift] button[aria-label="返回目录"]').click();
  await page.waitForTimeout(500);
}
// 先看走向：这次假模型不回用量 → 应该标「估算」
{
  mode = 'nousage';
  const before = expectedCount();
  await page.locator('main [data-direction-open]').click();
  await page.waitForFunction(() => document.querySelector('[data-direction-sheet]')?.dataset.directionState === 'ready', null, { timeout: 20000 });
  await waitFor(async () => expectedCount() > before, 5000);
  await page.locator('[data-novel-sheet] > button[aria-label="关闭"]').click({ position: { x: 20, y: 20 }, force: true });
  await page.waitForTimeout(500);
  mode = 'ok';
}
// AI 写大纲：写到一半点停 → 应该标「中断」
await go('#novel-settings');
await page.locator('main #nv-outline').waitFor({ timeout: 15000 });
{
  mode = 'slow';
  const before = ledger.length;
  await page.locator('main [data-outline-ai="update"]').click();
  await waitFor(async () => ledger.length > before, 10000);
  await page.waitForTimeout(700);
  await page.locator('[data-outline-stop]').click();
  await page.waitForTimeout(900);
  mode = 'ok';
  const close = page.locator('[data-outline-sheet] button', { hasText: /^关闭$/ });
  if (await close.count()) await close.first().click();
  else if (await page.locator('[data-outline-discard]').count()) await page.locator('[data-outline-discard]').click();
  await page.waitForTimeout(500);
}
// 报错：接口 500，什么都没回来 → 不记
{
  mode = 'http500';
  const before = ledger.length;
  await page.locator('main [data-outline-ai="update"]').click();
  await waitFor(async () => ledger.length > before, 10000);
  await page.waitForTimeout(1200);
  mode = 'ok';
  const close = page.locator('[data-outline-sheet] button', { hasText: /^关闭$/ });
  if (await close.count()) await close.first().click();
  await page.waitForTimeout(400);
}
snap = await settle();
{
  const mine = snap.records.filter((r) => r.source === 'novel');
  const bySub = Object.fromEntries(mine.map((r) => [r.sub, r]));
  check('小说四类各记一条：续写、跑偏检查、先看走向、AI 写大纲', JSON.stringify(mine.map((r) => r.sub).sort()) === JSON.stringify(['novel.continue', 'novel.directions', 'novel.drift', 'novel.outline']), JSON.stringify(mine.map((r) => r.sub)));
  check('续写用正文模型，数字是接口回的 5000 / 800', bySub['novel.continue']?.model === 'mock-writer' && bySub['novel.continue']?.inputTokens === 5000 && bySub['novel.continue']?.outputTokens === 800 && bySub['novel.continue']?.status === 'ok');
  check('跑偏检查用审稿模型，数字是接口回的 2000 / 200', bySub['novel.drift']?.model === 'mock-review' && bySub['novel.drift']?.inputTokens === 2000 && bySub['novel.drift']?.outputTokens === 200);
  check('接口没回用量的那次（先看走向）：标了「估算」，输入输出都有数', bySub['novel.directions']?.estimated === true && bySub['novel.directions']?.inputTokens > 0 && bySub['novel.directions']?.outputTokens > 0 && bySub['novel.directions']?.status === 'ok', JSON.stringify(bySub['novel.directions']));
  check('中途点停的那次（AI 写大纲）：标了「中断」，已写出的部分记下了', bySub['novel.outline']?.status === 'partial' && bySub['novel.outline']?.outputTokens > 0 && bySub['novel.outline']?.inputTokens > 0, JSON.stringify(bySub['novel.outline']));
  check('接口报错、什么都没回来的那次：没有记', mine.length === 4 && ledger.filter((e) => e.kind === 'error').length === 1, `${mine.length}/${ledger.filter((e) => e.kind === 'error').length}`);
  check('小说的请求归属是这本书（不是聊天），另一本书没有被记到', mine.every((r) => r.ownerId === 'book_us' && r.ownerKind === 'book' && r.chatId === undefined) && snap.records.every((r) => r.ownerId !== 'book_other'));
  check('主聊天、小手机的条数没被小说改动', snap.records.filter((r) => r.source === 'roleplay').length === 2 && snap.records.filter((r) => r.source === 'phone').length === 3);
  check('全部条数和假模型的账一致（报错的不算）', snap.records.length === expectedCount() && snap.records.length === 9, `${snap.records.length}/${expectedCount()}`);
  check('归属名字记下了：聊天是角色名，书是书名', snap.owners[chatId]?.label === cardName && snap.owners[chatId]?.kind === 'chat' && snap.owners.book_us?.label === '雨夜长街' && snap.owners.book_us?.kind === 'book', JSON.stringify(snap.owners));
}

/* ------------------------------------------------------------ 4. 隐私与请求体 */
console.log('# 隐私');
{
  const stored = JSON.stringify([await idbGet('rpnow:usage-history'), await idbGet('rpnow:usage-agg')]);
  check('存下来的用量里没有对话内容', !stored.includes('悄悄话') && !stored.includes('琥珀雨') && !stored.includes('军训') && !stored.includes('凉皮') && !stored.includes('剑柄'));
  check('存下来的用量里没有密钥', !stored.includes(SECRET) && !stored.includes('sk-'));
  check('发给模型的请求体里没有统计用的标记', bodies.length >= 9 && bodies.every((b) => !b.includes('usageTag') && !b.includes('ownerId') && !b.includes('ownerLabel')), String(bodies.length));
  check('没有向别的地址发请求', foreign.length === 0, foreign.slice(0, 3).join(' '));
  const agg = await idbGet('rpnow:usage-agg');
  check('每天的汇总写进了存储', agg?.v === 1 && Array.isArray(agg.buckets) && agg.buckets.length > 0);
}

/* ------------------------------------------------------------ 5. 统计页 */
console.log('# 统计页');
const records = snap.records;
const TOTAL = sumOf(records);
const SRC = { roleplay: sumOf(records, (r) => r.source === 'roleplay'), phone: sumOf(records, (r) => r.source === 'phone'), novel: sumOf(records, (r) => r.source === 'novel') };
await go('#usage');
await page.getByTestId('usage-overview').waitFor({ timeout: 15000 });
await page.getByTestId('usage-calendar').waitFor({ timeout: 15000 });
await shot('总览');
check('统计页打开了，默认看近 30 天', (await page.locator('[data-testid="usage-range"] button[aria-pressed="true"]').getAttribute('data-value')) === '30d');
check('总数 = 每条记录相加', (await num('usage-total')) === TOTAL, `${await num('usage-total')}/${TOTAL}`);
check('总数 = 各来源之和', SRC.roleplay + SRC.phone + SRC.novel === TOTAL && SRC.roleplay === 2200 && SRC.phone === 990);
check('请求数 9 次', (await num('usage-requests')) === 9);
check('输入 + 输出 = 总数', (await num('usage-input')) + (await num('usage-output')) === TOTAL);
check('总览里写明有几次是估算的', (await page.getByTestId('usage-overview-note').innerText()).includes('2 次请求接口没返回用量'), await page.getByTestId('usage-overview-note').innerText().catch(() => ''));
{
  const chips = await page.locator('[data-testid="usage-sources"] button').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.value, Number(e.dataset.total ?? 0)])));
  check('来源筛选上各来源的数字和记录对得上', chips.roleplay === SRC.roleplay && chips.phone === SRC.phone && chips.novel === SRC.novel && chips.memory === 0 && chips.image === 0, JSON.stringify(chips));
}
// 按模型表
const tableRows = () =>
  page.locator('[data-testid="usage-table"] tbody tr').evaluateAll((trs) =>
    trs.map((tr) => ({ key: tr.dataset.key, cells: Object.fromEntries([...tr.querySelectorAll('td[data-col]')].map((td) => [td.dataset.col, td.textContent.trim()])) })),
  );
const n = (s) => Number(String(s).replace(/,/g, ''));
{
  const rows = await tableRows();
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r.cells]));
  check('按模型表：四个模型都在', JSON.stringify(Object.keys(byKey).sort()) === JSON.stringify(['mock-chat', 'mock-phone', 'mock-review', 'mock-writer']), JSON.stringify(Object.keys(byKey)));
  check('mock-chat：2 次，输入 2,000，输出 200，合计 2,200', n(byKey['mock-chat']?.requests) === 2 && byKey['mock-chat']?.input === '2,000' && byKey['mock-chat']?.output === '200' && byKey['mock-chat']?.total === '2,200', JSON.stringify(byKey['mock-chat']));
  check('mock-phone：3 次，输入 900，输出 90，合计 990', n(byKey['mock-phone']?.requests) === 3 && byKey['mock-phone']?.input === '900' && byKey['mock-phone']?.output === '90' && byKey['mock-phone']?.total === '990', JSON.stringify(byKey['mock-phone']));
  check('mock-review：1 次，输入 2,000，输出 200，合计 2,200', n(byKey['mock-review']?.requests) === 1 && byKey['mock-review']?.input === '2,000' && byKey['mock-review']?.total === '2,200', JSON.stringify(byKey['mock-review']));
  const writerRecs = records.filter((r) => r.model === 'mock-writer');
  check('mock-writer：3 次（续写 + 估算的 + 中断的），合计和记录一致', n(byKey['mock-writer']?.requests) === 3 && n(byKey['mock-writer']?.total) === sumOf(writerRecs), `${JSON.stringify(byKey['mock-writer'])}/${sumOf(writerRecs)}`);
  check('表里各行合计相加 = 总数；合计行也是总数', rows.reduce((s, r) => s + n(r.cells.total), 0) === TOTAL && n(await page.locator('[data-testid="usage-table-total"] td[data-col="total"]').innerText()) === TOTAL);
  check('默认按合计从多到少排', rows.map((r) => n(r.cells.total)).every((v, i, a) => i === 0 || a[i - 1] >= v));
  await page.locator('[data-testid="usage-table"] th button[data-sort="requests"]').click();
  const sorted = await tableRows();
  check('点「请求数」表头：按请求数从多到少', sorted.map((r) => n(r.cells.requests)).every((v, i, a) => i === 0 || a[i - 1] >= v) && (await page.locator('[data-testid="usage-table"] th[aria-sort="descending"]').count()) === 1);
  await page.locator('[data-testid="usage-table"] th button[data-sort="requests"]').click();
  const asc = await tableRows();
  check('再点一次：反过来排', asc.map((r) => n(r.cells.requests)).every((v, i, a) => i === 0 || a[i - 1] <= v));
  const style = await page.locator('[data-testid="usage-table"] td[data-col="total"]').first().evaluate((el) => getComputedStyle(el).fontVariantNumeric);
  check('表格数字是等宽数字（tabular-nums）', style.includes('tabular-nums'), style);
}
await shot('按模型表');
// 按来源 / 按功能 / 按天 / 按小时
{
  await page.locator('[data-testid="usage-table-tab"] button[data-value="source"]').click();
  let rows = await tableRows();
  const byKey = Object.fromEntries(rows.map((r) => [r.key, n(r.cells.total)]));
  check('按来源表：三个来源，数字和记录对得上', byKey.roleplay === SRC.roleplay && byKey.phone === SRC.phone && byKey.novel === SRC.novel && rows.length === 3, JSON.stringify(byKey));
  await page.locator('[data-testid="usage-table-tab"] button[data-value="sub"]').click();
  rows = await tableRows();
  check('按功能表：9 类功能各一行', rows.length === 9, String(rows.length));
  await page.locator('[data-testid="usage-table-tab"] button[data-value="day"]').click();
  rows = await tableRows();
  check('按天表：只有今天一行，合计 = 总数', rows.length === 1 && n(rows[0].cells.total) === TOTAL, JSON.stringify(rows));
  await page.locator('[data-testid="usage-table-tab"] button[data-value="hour"]').click();
  rows = await tableRows();
  check('按小时表：24 行，相加 = 总数', rows.length === 24 && rows.reduce((s, r) => s + n(r.cells.total), 0) === TOTAL);
}
// 导出 CSV
{
  await page.locator('[data-testid="usage-table-tab"] button[data-value="model"]').click();
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }).catch(() => null), page.getByTestId('usage-export').click()]);
  if (download) {
    const path = await download.path();
    const csv = readFileSync(path, 'utf8');
    const lines = csv.replace(/^\ufeff/, '').trim().split('\r\n');
    check('导出 CSV：文件名带维度和日期', /^rpnow-usage-by-model-\d{4}-\d{2}-\d{2}\.csv$/.test(download.suggestedFilename()), download.suggestedFilename());
    check('CSV 表头正确，四个模型四行', lines[0] === '模型,请求数,输入,缓存,输出,推理,合计,占比,其中估算的请求' && lines.length === 5, lines[0]);
    const chat = lines.find((l) => l.startsWith('mock-chat,'));
    check('CSV 里 mock-chat 那行和表格一致', chat === 'mock-chat,2,2000,0,200,0,2200,' + chat?.split(',')[7] + ',0', chat);
    check('CSV 各行合计相加 = 总数', lines.slice(1).reduce((s, l) => s + Number(l.split(',')[6]), 0) === TOTAL);
    check('CSV 里记了有 2 次是估算', lines.slice(1).reduce((s, l) => s + Number(l.split(',')[8]), 0) === 2);
  } else {
    check('导出 CSV：浏览器收到了下载', false, '没有 download 事件');
  }
}
// 日历热力图
const todayStr = await page.evaluate(() => {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
});
{
  const cells = await page.locator('[data-testid="usage-cal-cell"]').evaluateAll((els) => els.map((e) => ({ day: e.dataset.day, total: Number(e.dataset.total), level: e.dataset.level, out: e.dataset.out === 'true' })));
  const today = cells.find((c) => c.day === todayStr);
  check('日历热力图：18 周 × 7 天', cells.length === 126, String(cells.length));
  check('今天那格 = 今天的合计，颜色是最深一档', today?.total === TOTAL && today?.level === '4', JSON.stringify(today));
  check('别的日子都是 0', cells.filter((c) => c.day !== todayStr).every((c) => c.total === 0 && c.level === '0'));
  check('今天之后的格子不显示', cells.filter((c) => c.day > todayStr).every((c) => c.out));
  const legend = await page.locator('[data-testid="usage-calendar"] [data-testid="usage-heat-legend"]').innerText();
  check('图例上有刻度数字，不只靠颜色', /0/.test(legend) && (legend.match(/≤/g) ?? []).length === 4, legend);
  await page.locator(`[data-testid="usage-cal-cell"][data-day="${todayStr}"]`).click();
  await page.getByTestId('usage-day-detail').waitFor({ timeout: 5000 });
  check('点今天那格：出来当天明细，数字 = 那格的数字', (await num('usage-day-total')) === TOTAL && (await page.getByTestId('usage-day-detail').getAttribute('data-day')) === todayStr);
  const subs = await page.locator('[data-testid="usage-day-subs"] [data-key]').evaluateAll((els) => els.map((e) => [e.dataset.key, Number(e.dataset.value)]));
  check('当天明细按功能列了 9 行，相加 = 当天合计', subs.length === 9 && subs.reduce((s, x) => s + x[1], 0) === TOTAL, JSON.stringify(subs));
  const models = await page.locator('[data-testid="usage-day-models"] [data-key]').evaluateAll((els) => els.map((e) => [e.dataset.key, Number(e.dataset.value)]));
  check('当天明细按模型列了 4 行，相加 = 当天合计', models.length === 4 && models.reduce((s, x) => s + x[1], 0) === TOTAL);
  await shot('当天明细');
  await page.locator('[data-testid="usage-day-detail"] button[aria-label="前一天"]').click();
  check('点「前一天」：昨天没有用量', (await num('usage-day-total')) === 0 && (await page.getByTestId('usage-day-detail').innerText()).includes('这一天没有用量'));
  await page.locator('[data-testid="usage-day-detail"] button[aria-label="后一天"]').click();
  check('点「后一天」回到今天；今天之后不能再点', (await num('usage-day-total')) === TOTAL && (await page.locator('[data-testid="usage-day-detail"] button[aria-label="后一天"]').isDisabled()));
}
// 时段热力图
{
  const cells = await page.locator('[data-testid="usage-hour-cell"]').evaluateAll((els) => els.map((e) => ({ w: Number(e.dataset.w), h: Number(e.dataset.h), total: Number(e.dataset.total) })));
  check('时段热力图：7 × 24 格，相加 = 总数', cells.length === 168 && cells.reduce((s, c) => s + c.total, 0) === TOTAL);
  const expected = {};
  for (const r of records) {
    const key = await page.evaluate((at) => {
      const d = new Date(at);
      return `${(d.getDay() + 6) % 7}-${d.getHours()}`;
    }, r.at);
    expected[key] = (expected[key] ?? 0) + (r.inputTokens ?? 0) + (r.cachedTokens ?? 0) + (r.outputTokens ?? 0);
  }
  check('每个有用量的时段格子 = 那个星期那个小时的记录之和（按上海时间）', Object.entries(expected).every(([k, v]) => cells.find((c) => `${c.w}-${c.h}` === k)?.total === v), JSON.stringify(expected));
  const hot = cells.find((c) => c.total > 0);
  await page.locator(`[data-testid="usage-hour-cell"][data-w="${hot.w}"][data-h="${hot.h}"]`).click();
  const text = await page.getByTestId('usage-hour-readout').innerText();
  check('点一格：下面写出那个时段的数字', text.includes(hot.total.toLocaleString('en-US')) && text.includes('次请求'), text);
}
// 趋势图
{
  const bars = await page.locator('[data-testid="usage-trend-svg"] g[data-day]').evaluateAll((els) => els.map((e) => ({ day: e.dataset.day, total: Number(e.dataset.total) })));
  check('走势图：近 30 天 30 根柱子，今天那根 = 总数', bars.length === 30 && bars[bars.length - 1].day === todayStr && bars[bars.length - 1].total === TOTAL, JSON.stringify(bars.slice(-2)));
  await page.locator('[data-testid="usage-trend-bar"]').last().click({ force: true });
  const text = await page.getByTestId('usage-trend-readout').innerText();
  check('点今天那根柱子：写出合计和各来源的数字', text.includes(TOTAL.toLocaleString('en-US')) && text.includes('角色扮演 2,200') && text.includes('小手机 990'), text);
  await page.locator('[data-testid="usage-stack"] button[data-value="model"]').click();
  check('切到「按模型」堆叠：写出各模型的数字', (await page.getByTestId('usage-trend-readout').innerText()).includes('mock-phone 990'));
  await page.locator('[data-testid="usage-stack"] button[data-value="io"]').click();
  check('切到「输入/输出」堆叠：写出输入和输出', /输入 [\d,]+/.test(await page.getByTestId('usage-trend-readout').innerText()) && /输出 [\d,]+/.test(await page.getByTestId('usage-trend-readout').innerText()));
  await page.locator('[data-testid="usage-stack"] button[data-value="source"]').click();
}
// 模型占比 + 输入输出
{
  const bars = await page.locator('[data-testid="usage-model-bars"] [data-key]').evaluateAll((els) => els.map((e) => [e.dataset.key, Number(e.dataset.value)]));
  check('各模型占比：4 行横条，相加 = 总数，从多到少', bars.length === 4 && bars.reduce((s, x) => s + x[1], 0) === TOTAL && bars.every((x, i, a) => i === 0 || a[i - 1][1] >= x[1]));
  check('没有饼图（页面上没有圆形图表）', (await page.locator('[data-testid="usage-page"] svg circle, [data-testid="usage-page"] svg path[d*="A"]').count()) === 0);
  const io = await page.locator('[data-testid="usage-io"] [data-io]').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.io, Number(e.dataset.value)])));
  check('输入和输出：两个数相加 = 总数', (io.input ?? 0) + (io.cached ?? 0) + (io.output ?? 0) === TOTAL, JSON.stringify(io));
}
// 最近的请求
{
  const rows = await page.locator('[data-testid="usage-log-row"]').evaluateAll((els) => els.map((e) => ({ source: e.dataset.source, sub: e.dataset.sub, text: e.innerText })));
  check('最近的请求：9 条分两页，第一页 8 条', rows.length === 8 && (await page.getByTestId('usage-log').innerText()).includes('第 1 / 2 页'), String(rows.length));
  check('估算的那条带「估算」，中断的那条带「估算」和「中断」', rows.find((r) => r.sub === 'novel.directions')?.text.includes('估算') && rows.find((r) => r.sub === 'novel.outline')?.text.includes('中断') && !rows.find((r) => r.sub === 'novel.continue')?.text.includes('估算'));
  check('明细里写着归属：书名带书名号，聊天写角色名', rows.find((r) => r.sub === 'novel.continue')?.text.includes('《雨夜长街》') && rows.find((r) => r.sub === 'phone.diary')?.text.includes(cardName));
}

/* ------------------------------------------------------------ 6. 筛选 */
console.log('# 筛选');
const pickSource = async (v) => {
  await page.locator(`[data-testid="usage-sources"] button[data-value="${v}"]`).click();
  await page.waitForTimeout(250);
};
for (const [id, label] of [['roleplay', '角色扮演'], ['phone', '小手机'], ['novel', '小说']]) {
  await pickSource(id);
  const total = await num('usage-total');
  const logSources = await page.locator('[data-testid="usage-log-row"]').evaluateAll((els) => [...new Set(els.map((e) => e.dataset.source))]);
  const cal = Number(await page.locator(`[data-testid="usage-cal-cell"][data-day="${todayStr}"]`).getAttribute('data-total'));
  check(`只看「${label}」：总数、日历今天那格、明细都只有它`, total === SRC[id] && cal === SRC[id] && logSources.length === 1 && logSources[0] === id, `${total}/${SRC[id]}/${cal}/${logSources}`);
}
await pickSource('novel');
await shot('只看小说');
{
  const rows = await tableRows();
  check('只看小说时，按模型表里只有小说用过的两个模型', JSON.stringify(rows.map((r) => r.key).sort()) === JSON.stringify(['mock-review', 'mock-writer']), JSON.stringify(rows.map((r) => r.key)));
}
await pickSource('memory');
check('只看「记忆与向量」：这次没用到，是 0', (await num('usage-total')) === 0 && (await num('usage-requests')) === 0);
await pickSource('all');
check('回到「全部」：总数回来了', (await num('usage-total')) === TOTAL);
// 模型筛选
await page.getByTestId('usage-model-filter').selectOption('mock-phone');
await page.waitForTimeout(250);
check('模型筛选选 mock-phone：990，3 次', (await num('usage-total')) === 990 && (await num('usage-requests')) === 3);
await pickSource('novel');
check('模型 mock-phone + 来源小说：没有交集，是 0（互不串）', (await num('usage-total')) === 0);
await pickSource('all');
await page.getByTestId('usage-model-filter').selectOption('all');
// 时间范围
for (const r of ['today', '7d', 'all']) {
  await page.locator(`[data-testid="usage-range"] button[data-value="${r}"]`).click();
  await page.waitForTimeout(200);
  check(`时间范围切到 ${r}：今天的用量都在`, (await num('usage-total')) === TOTAL);
}
await page.locator('[data-testid="usage-range"] button[data-value="30d"]').click();

/* ------------------------------------------------------------ 7. 只看这本书 / 这个聊天 */
console.log('# 只看这本书 / 这个聊天');
{
  const owners = await page.locator('[data-testid="usage-owner-row"]').evaluateAll((els) => els.map((e) => ({ id: e.dataset.owner, kind: e.dataset.kind, deleted: e.dataset.deleted, text: e.innerText })));
  check('归属列表：一本书、一个聊天，都没删', owners.length === 2 && owners.every((o) => o.deleted === 'false') && owners.some((o) => o.kind === 'book' && o.text.includes('《雨夜长街》')) && owners.some((o) => o.kind === 'chat' && o.text.includes(cardName)), JSON.stringify(owners));
}
// 从小说目录页 ⋯ 菜单进
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
await page.locator('button[aria-label="更多操作"]').first().click();
await page.getByTestId('novel-menu-usage').click();
await page.getByTestId('usage-scope').waitFor({ timeout: 10000 });
{
  const text = await page.getByTestId('usage-scope').innerText();
  check('小说 ⋯ 菜单 →「这本书的用量」：进到只看这本书', text.includes('只看这本书') && text.includes('《雨夜长街》'), text);
  check('只看这本书：总数只有小说的 4 次', (await num('usage-total')) === SRC.novel && (await num('usage-requests')) === 4);
  const logSources = await page.locator('[data-testid="usage-log-row"]').evaluateAll((els) => [...new Set(els.map((e) => e.dataset.source))]);
  check('只看这本书：明细里只有小说', logSources.length === 1 && logSources[0] === 'novel');
  check('只看这本书时不再列别的归属', (await page.getByTestId('usage-owners').count()) === 0);
  await shot('只看这本书');
  await page.getByTestId('usage-scope-clear').click();
  check('点「看全部」：回到全部', (await page.getByTestId('usage-scope').count()) === 0 && (await num('usage-total')) === TOTAL);
}
// 另一本书没用量
await page.evaluate(async () => {
  const s = window.__rpnowStore.getState();
  await s.saveNovel({ ...s.novel, activeBookId: 'book_other' });
});
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
await page.locator('button[aria-label="更多操作"]').first().click();
await page.getByTestId('novel-menu-usage').click();
await page.getByTestId('usage-scope').waitFor({ timeout: 10000 });
check('换到另一本书看它的用量：是 0，没有被串进来', (await num('usage-total')) === 0 && (await page.getByTestId('usage-scope').innerText()).includes('《另一本书》') && !(await page.getByTestId('usage-scope').innerText()).includes('已删除'), `${await num('usage-total')} ${await page.getByTestId('usage-scope').innerText()}`);
// 从聊天里进
const ledgerBeforeReturn = ledger.length;
await go('#chat');
await page.waitForSelector('textarea[aria-label="消息输入框"]', { timeout: 20000 });
await page.waitForTimeout(1500);
check('回到聊天页：不会为同一条回复再发一次「回复建议」请求', ledger.length === ledgerBeforeReturn, `${ledger.length}/${ledgerBeforeReturn}`);
check('回到聊天页：上次的回复建议还在', (await page.locator('text=收到，今天军训辛苦了。').count()) >= 1);
await page.locator('button[aria-label="查看用量统计"]').last().click();
await page.getByTestId('usage-scope').waitFor({ timeout: 10000 });
{
  const text = await page.getByTestId('usage-scope').innerText();
  const want = SRC.roleplay + SRC.phone;
  check('聊天里点消息下的用量 → 进到只看这个聊天', text.includes('只看这个聊天') && text.includes(cardName), text);
  check('只看这个聊天：主聊天 + 这个聊天的小手机，共 5 次，没有小说', (await num('usage-total')) === want && (await num('usage-requests')) === 5, `${await num('usage-total')}/${want}`);
  await pickSource('novel');
  check('只看这个聊天 + 来源小说：是 0', (await num('usage-total')) === 0);
  await pickSource('all');
  await shot('只看这个聊天');
}

/* ------------------------------------------------------------ 8. 刷新、删除、旧数据、清空 */
console.log('# 刷新 / 删除 / 旧数据 / 清空');
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
await go('#usage');
await page.getByTestId('usage-calendar').waitFor({ timeout: 15000 });
check('刷新后总数还在', (await num('usage-total')) === TOTAL && (await num('usage-requests')) === 9, `${await num('usage-total')}/${TOTAL}`);
// 删书：统计留着，显示已删除
await page.evaluate(async () => {
  const s = window.__rpnowStore.getState();
  await s.saveNovel({ ...s.novel, books: s.novel.books.filter((b) => b.id !== 'book_us') });
});
await page.waitForTimeout(400);
{
  const row = page.locator('[data-testid="usage-owner-row"][data-owner="book_us"]');
  check('书删掉以后：统计还在，这本书那行标着「已删除」', (await num('usage-total')) === TOTAL && (await row.getAttribute('data-deleted')) === 'true' && (await row.innerText()).includes('已删除') && (await row.innerText()).includes('《雨夜长街》'));
  const log = await page.locator('[data-testid="usage-log-row"][data-source="novel"]').first().innerText();
  check('明细里这本书也写着（已删除）', log.includes('《雨夜长街》（已删除）'), log);
}
// 旧版本的老记录（只有 kind，没有汇总）
{
  const at = Date.now() - 3 * 24 * 3600 * 1000;
  await idbPut('rpnow:usage-history', [
    { id: 'old1', at, kind: 'chat', model: 'old-model', chatId: 'chat_gone', label: '旧角色', inputTokens: 4000, cachedTokens: 500, outputTokens: 400 },
    { id: 'old2', at: at + 1000, kind: 'memory', model: 'old-model', chatId: 'chat_gone', inputTokens: 600, outputTokens: 60 },
    { id: 'old3', at: at + 2000, kind: 'embedding', model: 'old-embed', inputTokens: 40, estimated: true },
  ]);
  await idbPut('rpnow:usage-agg', null);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await go('#usage');
  await page.getByTestId('usage-calendar').waitFor({ timeout: 15000 });
  const chips = await page.locator('[data-testid="usage-sources"] button').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.value, Number(e.dataset.total ?? 0)])));
  check('旧版本的老记录：一条不丢，总数 5,600', (await num('usage-total')) === 5600 && (await num('usage-requests')) === 3, String(await num('usage-total')));
  check('老的「主对话」算到角色扮演，「记忆」「向量」算到记忆与向量', chips.roleplay === 4900 && chips.memory === 700, JSON.stringify(chips));
  const row = page.locator('[data-testid="usage-owner-row"][data-owner="chat_gone"]');
  check('老记录的聊天已经不在了：显示旧名字 + 已删除', (await row.count()) === 1 && (await row.innerText()).includes('旧角色') && (await row.innerText()).includes('已删除'));
  const snap2 = await snapshot();
  check('老记录补建了每天的汇总并存下来', snap2.buckets.length === 3 && (await idbGet('rpnow:usage-agg'))?.buckets?.length === 3);
  const oldDay = await page.evaluate((t) => {
    const d = new Date(t);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }, at);
  check('老记录落在三天前那一格', Number(await page.locator(`[data-testid="usage-cal-cell"][data-day="${oldDay}"]`).getAttribute('data-total')) === 5600);
}
// 清空（带确认）
{
  await page.getByTestId('usage-clear').scrollIntoViewIfNeeded();
  check('页面上写明了保留规则', /每天的汇总保留 400 天/.test(await page.getByTestId('usage-retention').innerText()) && /只留最近 3,000 条/.test(await page.getByTestId('usage-retention').innerText()) && /不算钱/.test(await page.getByTestId('usage-retention').innerText()));
  await page.getByTestId('usage-clear').click();
  const dialog = page.getByRole('dialog', { name: '清空用量统计' });
  await dialog.waitFor({ timeout: 5000 });
  check('点清空先弹确认', (await dialog.innerText()).includes('清空用量统计'));
  await dialog.locator('button', { hasText: '取消' }).first().click();
  await page.waitForTimeout(400);
  check('点取消：什么都没删', (await num('usage-total')) === 5600);
  await page.getByTestId('usage-clear').click();
  await dialog.waitFor({ timeout: 5000 });
  await dialog.locator('button', { hasText: /^清空$/ }).first().click();
  await page.waitForTimeout(800);
  check('点确认：统计清空，出现空状态', (await num('usage-total')) === 0 && (await page.getByTestId('usage-empty').count()) === 1);
  check('存储里也清空了', ((await idbGet('rpnow:usage-history')) ?? []).length === 0 && ((await idbGet('rpnow:usage-agg'))?.buckets ?? []).length === 0);
  const s = await page.evaluate(() => {
    const st = window.__rpnowStore.getState();
    return { chats: st.chats.length, books: st.novel.books.length };
  });
  check('清空统计没有动聊天和小说', s.chats >= 1 && s.books === 1, JSON.stringify(s));
}

/* ------------------------------------------------------------ 9. 手机尺寸 */
console.log('# 手机尺寸');
await page.evaluate(async () => {
  const day = (n) => {
    const d = new Date(Date.now() - n * 86400000);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const buckets = [];
  for (let i = 0; i < 40; i++) buckets.push({ d: day(i), h: (i * 7) % 24, s: ['roleplay', 'phone', 'novel'][i % 3], sub: ['roleplay.reply', 'phone.wechat', 'novel.continue'][i % 3], m: ['model-a', 'a-very-long-model-name-for-layout-check-20261203', 'model-c'][i % 3], o: '', n: 3, i: 123456 + i * 1000, c: 0, out: 23456, r: 0, e: 0, ms: 1000 });
  await window.__rpnowUsage.replaceUsageData([], buckets, {});
});
await page.waitForTimeout(500);
{
  const m = await page.evaluate(() => {
    const root = document.querySelector('[data-testid="usage-page"]');
    const small = [...root.querySelectorAll('button, select')].filter((el) => {
      if (el.matches('.us-cell')) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0) return false;
      const after = getComputedStyle(el, '::after');
      const extra = after.content !== 'none' && after.position === 'absolute' ? 8 : 0;
      return r.height + extra < 44;
    });
    const cards = [...root.querySelectorAll('.us-card')].map((c) => c.getBoundingClientRect());
    return {
      pageOverflow: root.scrollWidth > root.clientWidth + 1,
      small: small.map((el) => `${el.tagName}:${el.innerText.slice(0, 8)}:${Math.round(el.getBoundingClientRect().height)}`),
      cardsInside: cards.every((r) => r.left >= 0 && r.right <= window.innerWidth + 0.5),
      cards: cards.length,
      tableScrolls: (() => {
        const el = root.querySelector('.us-table-scroll');
        return el.scrollWidth > el.clientWidth;
      })(),
      calScrolls: (() => {
        const el = root.querySelector('[data-testid="usage-calendar"] .us-heat-scroll');
        return { can: el.scrollWidth > el.clientWidth, atEnd: Math.abs(el.scrollLeft + el.clientWidth - el.scrollWidth) < 2 };
      })(),
    };
  });
  check('390 宽：整页不横向溢出，卡片都在屏幕里', !m.pageOverflow && m.cardsInside && m.cards >= 9, JSON.stringify(m));
  check('按钮和下拉的点击区都够 44px（热力图小格子除外，另有前一天/后一天和按小时表）', m.small.length === 0, m.small.join(' | '));
  check('表格太宽时在卡片里左右滑', m.tableScrolls);
  check('日历热力图可以左右滑，默认停在最新的一周', m.calScrolls.can && m.calScrolls.atEnd, JSON.stringify(m.calScrolls));
}
await page.evaluate(() => window.__rpnowUsage.clearUsageHistory());

check('整个过程页面没有报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
check('整个过程没有向别的地址发请求', foreign.length === 0, foreign.slice(0, 3).join(' '));

await browser.close();
mock.close();
console.log(`\n# 通过 ${passed} 项，失败 ${failures} 项`);
process.exit(failures ? 1 : 0);
