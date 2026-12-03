/**
 * 用量统计页的截图脚本（不是测试）：390×844，Asia/Shanghai。
 * 往本地存储里灌一份假的用量记录（约 60 天、5 个模型、各来源都有），不发任何模型请求。
 * 用法：先起 dev server，再 `node scripts/usage-shots.mjs <输出目录>`。
 */
// 假数据的日期、钟点按上海时间算（和浏览器里一致）。
process.env.TZ = 'Asia/Shanghai';
import { mkdirSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const OUT = process.argv[2];
if (!OUT) throw new Error('需要输出目录');
mkdirSync(OUT, { recursive: true });

const { browser, page } = await launch({ timezoneId: 'Asia/Shanghai' });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

const ready = async () => {
  await page.waitForFunction(() => window.__rpnowStore?.getState().ready && window.__rpnowUsage, null, { timeout: 30000 });
  await page.waitForTimeout(500);
};
const idbPut = (key, value) =>
  page.evaluate(
    ({ key, value }) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('keyval-store');
        open.onupgradeneeded = () => open.result.createObjectStore('keyval');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('keyval', 'readwrite');
          tx.objectStore('keyval').put(value, key);
          tx.oncomplete = () => {
            db.close();
            resolve(true);
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    { key, value },
  );
const go = async (hash) => {
  await page.evaluate((h) => {
    location.hash = h;
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, hash);
  await page.waitForTimeout(700);
};

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready();
await page.evaluate(async () => {
  const data = await import('/src/core/defaults/sampleData.ts');
  const presets = await import('/src/core/defaults/presets.ts');
  const s = window.__rpnowStore.getState();
  if (s.cards.length === 0) {
    for (const c of data.SAMPLE_CARDS) await s.addCard(structuredClone(c));
    await s.savePersona(structuredClone(data.SAMPLE_PERSONA));
    for (const p of presets.BUILTIN_PRESETS) await s.savePreset(structuredClone(p));
  }
  s.setSettings({ onboardingCompleted: true, themeId: 'rpnow.theme.paper-ink' });
});
const book = (id, title) => ({
  id,
  title,
  worldView: '常年下雨的边陲小镇。',
  outline: '第一卷进城，第二卷背叛。',
  negativePrompt: '',
  isAdultMode: false,
  characters: [{ id: '1', name: '林晚', role: '主角', desc: '年轻的捕快' }],
  chapters: [{ id: 'ch_1', title: '雨夜入城', content: '他把手按在剑柄上。', summary: '', wordCount: 9, comments: [] }],
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
});
await idbPut('rpnow:novel', { books: [book('book_a', '雨夜长街'), book('book_b', '雪山来信')], activeBookId: 'book_a' });
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
await page.locator('button:has-text("阿尔德里克")').first().click();
await page.waitForSelector('textarea[aria-label="消息输入框"]', { timeout: 20000 });
const { chatId, cardName } = await page.evaluate(() => {
  const s = window.__rpnowStore.getState();
  const chat = s.chats.find((c) => c.id === s.activeChatId) ?? s.chats[s.chats.length - 1];
  return { chatId: chat.id, cardName: s.cards.find((c) => c.id === chat.cardId)?.data.name ?? '' };
});

/* ------------------------------------------------------------ 假数据 */
let seed = 20261203;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const weighted = (pairs) => {
  const sum = pairs.reduce((a, p) => a + p[1], 0);
  let x = rnd() * sum;
  for (const [v, w] of pairs) {
    x -= w;
    if (x <= 0) return v;
  }
  return pairs[0][0];
};
const CHAT = { ownerId: chatId, ownerKind: 'chat', label: cardName, chatId };
const OLD_CHAT = { ownerId: 'chat_gone', ownerKind: 'chat', label: '旧聊天', chatId: 'chat_gone' };
const BOOK_A = { ownerId: 'book_a', ownerKind: 'book', label: '雨夜长街' };
const BOOK_B = { ownerId: 'book_b', ownerKind: 'book', label: '雪山来信' };
/** [来源, 小类, 模型, 输入范围, 输出范围, 归属] */
const KINDS = {
  roleplay: [
    [['roleplay', 'roleplay.reply', 'deepseek-chat', [3500, 9000], [200, 700]], 10],
    [['roleplay', 'roleplay.reply', 'claude-sonnet-4-5', [4000, 11000], [250, 900]], 4],
    [['roleplay', 'roleplay.suggest', 'gemini-2.5-flash', [700, 1800], [40, 90]], 9],
    [['memory', 'memory.summary', 'gemini-2.5-flash', [1500, 3000], [150, 400]], 2],
    [['memory', 'memory.embedding', 'text-embedding-3-small', [200, 900], [0, 0]], 3],
  ],
  phone: [
    [['phone', 'phone.wechat', 'gemini-2.5-flash', [1500, 3500], [60, 200]], 10],
    [['phone', 'phone.group', 'gemini-2.5-flash', [1800, 4000], [100, 300]], 3],
    [['phone', 'phone.moments', 'gemini-2.5-flash', [1200, 2500], [150, 400]], 2],
    [['phone', 'phone.diary', 'deepseek-chat', [2000, 4000], [300, 600]], 1],
    [['phone', 'phone.fortune', 'gemini-2.5-flash', [800, 1500], [150, 300]], 1],
    [['image', 'image.tag', 'gemini-2.5-flash', [600, 1200], [60, 150]], 1],
  ],
  novel: [
    [['novel', 'novel.continue', 'claude-sonnet-4-5', [8000, 20000], [2500, 4200]], 8],
    [['novel', 'novel.rewrite', 'claude-sonnet-4-5', [8000, 18000], [2500, 4000]], 2],
    [['novel', 'novel.passage', 'deepseek-chat', [2500, 5000], [300, 900]], 3],
    [['novel', 'novel.directions', 'deepseek-chat', [5000, 9000], [300, 600]], 3],
    [['novel', 'novel.drift', 'gpt-4o-mini', [6000, 12000], [200, 500]], 3],
    [['novel', 'novel.review', 'gpt-4o-mini', [5000, 10000], [300, 700]], 2],
    [['novel', 'novel.outline', 'claude-sonnet-4-5', [3000, 6000], [600, 1500]], 1],
    [['novel', 'novel.foreshadow', 'gpt-4o-mini', [6000, 11000], [150, 400]], 1],
  ],
};
/** 每小时的活跃度：午休一小段、晚上到半夜是高峰。 */
const HOUR_W = [3, 1.2, 0.3, 0, 0, 0, 0, 0.3, 0.8, 1, 1, 1.5, 4, 3.5, 1.2, 1, 1, 1.5, 2.5, 4, 6, 8, 9, 6];
const range = ([a, b]) => Math.round(a + rnd() * (b - a));
const now = new Date();
const records = [];
let n = 0;
for (let back = 61; back >= 0; back--) {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
  const wd = day.getDay();
  const weekend = wd === 0 || wd === 6;
  // 有几天完全没用；周末多；越近越多一点。
  if (back > 0 && rnd() < (weekend ? 0.04 : 0.14)) continue;
  const base = (weekend ? 34 : 17) * (0.45 + rnd() * 1.1) * (back < 21 ? 1.25 : 1);
  const count = back === 0 ? 14 : Math.max(2, Math.round(base));
  // 这天主要在干什么：聊天 / 玩小手机 / 写小说
  const mood = weighted([['roleplay', 5], ['novel', back < 30 ? 4 : 1.5], ['phone', 3]]);
  for (let k = 0; k < count; k++) {
    const group = rnd() < 0.62 ? mood : pick(['roleplay', 'phone', 'novel']);
    const [source, sub, model, inR, outR] = weighted(KINDS[group]);
    let hour = weighted(HOUR_W.map((w, h) => [h, w]));
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, Math.floor(rnd() * 60), Math.floor(rnd() * 60)).getTime();
    if (at > now.getTime()) continue;
    const owner = source === 'novel' ? (rnd() < 0.72 ? BOOK_A : BOOK_B) : back > 40 && rnd() < 0.5 ? OLD_CHAT : CHAT;
    const input = range(inR);
    const cached = model.startsWith('claude') || model.startsWith('deepseek') ? (rnd() < 0.6 ? Math.round(input * (0.3 + rnd() * 0.4)) : 0) : 0;
    const partial = rnd() < 0.03;
    records.push({
      id: `seed_${++n}`,
      at,
      source,
      sub,
      model,
      ...owner,
      inputTokens: input - cached,
      cachedTokens: cached || undefined,
      outputTokens: partial ? Math.round(range(outR) * 0.4) : range(outR),
      durationMs: 800 + Math.round(rnd() * 9000),
      estimated: partial || rnd() < 0.04 || undefined,
      status: partial ? 'partial' : 'ok',
    });
  }
}
records.sort((a, b) => a.at - b.at);
console.log(`灌入 ${records.length} 条假记录`);
await idbPut('rpnow:usage-history', records);
await idbPut('rpnow:usage-agg', null);
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();

/* ------------------------------------------------------------ 截图 */
const shot = async (name) => {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log(` 截图 ${name}.png`);
};
/** 把某块滚到屏幕上方（留出顶栏），testid 为空则回到最顶。 */
const scrollTo = async (testid, offset = 64) => {
  await page.evaluate(
    ({ testid, offset }) => {
      const root = document.querySelector('[data-testid="usage-page"]');
      let sc = root;
      const probe = testid ? document.querySelector(`[data-testid="${testid}"]`) : root.firstElementChild;
      for (let el = probe; el; el = el.parentElement) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 4) {
          sc = el;
          break;
        }
      }
      if (!testid) sc.scrollTop = 0;
      else sc.scrollTop += probe.getBoundingClientRect().top - offset;
    },
    { testid, offset },
  );
  await page.waitForTimeout(300);
};
const setTheme = async (id) => {
  await page.evaluate((t) => window.__rpnowStore.getState().setSettings({ themeId: t }), id);
  await page.waitForTimeout(500);
};
const openScoped = async (scope) => {
  await go('#novel-chapters');
  await page.evaluate((s) => window.__rpnowUsage.setUsageScope(s), scope);
  await go('#usage');
  await page.getByTestId('usage-scope').waitFor({ timeout: 10000 });
};

await go('#usage');
await page.getByTestId('usage-page').waitFor({ timeout: 15000 });
await scrollTo('');
await shot('01-总览-浅色');
await scrollTo('usage-calendar');
await shot('02-日历热力图-浅色');
// 点一个用量大的日子看当天明细
const busiest = await page.evaluate(() => {
  const cells = [...document.querySelectorAll('[data-testid="usage-cal-cell"]')].filter((c) => c.dataset.out !== 'true');
  const recent = cells.slice(-21, -1);
  recent.sort((a, b) => Number(b.dataset.total) - Number(a.dataset.total));
  return recent[0]?.dataset.day;
});
await page.locator(`[data-testid="usage-cal-cell"][data-day="${busiest}"]`).click();
await page.getByTestId('usage-day-detail').waitFor({ timeout: 5000 });
await scrollTo('usage-day-detail', 120);
await shot('08-某天明细-浅色');
await scrollTo('usage-hours');
await page.locator('[data-testid="usage-hour-cell"][data-w="6"][data-h="22"]').click().catch(() => {});
await shot('03-时段热力图-浅色');
await scrollTo('usage-trend');
await page.locator('[data-testid="usage-trend-bar"]').nth(-3).click().catch(() => {});
await shot('04-走势图-按来源-浅色');
await page.getByTestId('usage-stack').locator('button', { hasText: '模型' }).click();
await shot('04b-走势图-按模型-浅色');
await page.getByTestId('usage-stack').locator('button', { hasText: '来源' }).click();
await scrollTo('usage-models');
await shot('05-模型占比与输入输出-浅色');
await scrollTo('usage-table-card');
await shot('06-按模型表格-浅色');
await page.getByTestId('usage-table-tab').locator('button[data-value="source"]').click();
await shot('07-按来源表格-浅色');
await page.getByTestId('usage-table-tab').locator('button[data-value="day"]').click();
await shot('07b-按天表格-浅色');
await page.getByTestId('usage-table-tab').locator('button[data-value="model"]').click();
await scrollTo('usage-owners');
await shot('11-聊天和书-最近请求-浅色');
await scrollTo('usage-retention', 500);
await shot('12-保留规则与清空-浅色');

await openScoped({ ownerId: 'book_a', ownerKind: 'book', label: '雨夜长街' });
await scrollTo('');
await shot('09-只看这本书-浅色');
await openScoped({ ownerId: chatId, ownerKind: 'chat', label: cardName });
await scrollTo('');
await shot('10-只看这个聊天-浅色');
await page.getByTestId('usage-scope-clear').click();

await setTheme('rpnow.theme.midnight-rose');
await scrollTo('');
await shot('13-总览-深色');
await scrollTo('usage-calendar');
await shot('14-日历热力图-深色');
await scrollTo('usage-hours');
await shot('15-时段热力图-深色');
await scrollTo('usage-trend');
await shot('16-走势图-深色');
await scrollTo('usage-table-card');
await shot('17-按模型表格-深色');

if (errors.length) console.log('页面报错：', errors);
await browser.close();
