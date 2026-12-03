/**
 * 小说卡片式界面的截图脚本（不是测试）：390×844，Asia/Shanghai。
 * 模型请求全部打到本脚本自带的本地假服务器（127.0.0.1:59990），不联网。
 * 用法：先起 dev server，再 `node scripts/novel-cards-shots.mjs <输出目录> [文件名前缀] [only-basic]`。
 * 第三个参数给 only-basic 时只截目录页和设定页（用来给改前的版本截对比图）。
 */
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { BASE, launch } from './e2e-helpers.mjs';

const OUT = process.argv[2];
const PREFIX = process.argv[3] ?? '';
if (!OUT) throw new Error('需要输出目录');
mkdirSync(OUT, { recursive: true });

const { browser, page } = await launch({ timezoneId: 'Asia/Shanghai' });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

const para = (n, k) => `第${k}段：他把手按在剑柄上，听见巷子深处传来一声很轻的咳嗽，像是有人在等他（${n}-${k}）。`;
const content = (n) => Array.from({ length: 6 }, (_, k) => para(n, k + 1)).join('\n');
const TITLES = ['雨夜入城', '半块玉佩', '巷子深处', '城门口的人', '没说完的话'];
const SUMMARIES = [
  '林晚冒雨进城，在城门口被一个戴斗笠的人拦下。',
  '师父留下的半块玉佩出现在当铺里，掌柜不肯说是谁当的。',
  '林晚追进巷子，只听见一声咳嗽，人已经不见了。',
  '斗笠人再次出现，递给他一张写着地址的纸条。',
  '',
];
const chapters = [1, 2, 3, 4, 5].map((n) => ({
  id: `ch_${n}`,
  title: TITLES[n - 1],
  content: n === 5 ? content(n).slice(0, 120) : content(n),
  summary: SUMMARIES[n - 1],
  wordCount: [...(n === 5 ? content(n).slice(0, 120) : content(n))].length,
  comments: [],
}));
const base = {
  id: 'book_cards',
  title: '雨夜长街',
  worldView: '常年下雨的边陲小镇。',
  outline: '第一卷进城，第二卷背叛，林晚要找到失踪的师父。',
  wordGoal: 3000,
  negativePrompt: '',
  isAdultMode: false,
  characters: [{ id: '1', name: '林晚', role: '主角', desc: '年轻的捕快' }],
  plans: [
    { id: 'p1', text: '林晚按纸条上的地址找到一间空屋', done: false },
    { id: 'p2', text: '空屋里留着师父的剑', done: false },
  ],
  foreshadows: [
    { id: 'f1', text: '巷子深处那声咳嗽是谁', plantedIn: 'ch_3' },
    { id: 'f2', text: '师父留下的半块玉佩', plantedIn: 'ch_2' },
    { id: 'f3', text: '城门口没说完的那句话', plantedIn: 'ch_1', resolved: true },
  ],
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};
const NORMAL = { books: [{ ...base, chapters: chapters.slice(0, 4) }], activeBookId: 'book_cards' };
const NOTICE = {
  books: [
    {
      ...base,
      chapters: chapters.map((c, i) => (i === 4 ? { ...c, partial: true } : c)),
      mismatch: { chapterId: 'ch_2', at: 1796280000000, pending: ['ch_3', 'ch_4'] },
    },
  ],
  activeBookId: 'book_cards',
};

const ready = async () => {
  await page.waitForFunction(() => window.__rpnowStore?.getState().ready, null, { timeout: 30000 });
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
const setPaper = async (paper) => {
  await page.evaluate((p) => {
    const s = window.__rpnowStore.getState();
    s.setSettings({ novelReader: { ...(s.settings.novelReader ?? {}), paper: p } });
  }, paper);
  await page.waitForTimeout(300);
};
const load = async (state) => {
  await idbPut('rpnow:novel', state);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await page.evaluate(() => {
    location.hash = '#novel-chapters';
  });
  await page.locator('main [data-novel-generate]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
};
const scroller = () => page.locator('main [data-nv-root] .rp-scroll').first();
const scrollTo = async (sel) => {
  await page.evaluate((s) => {
    const sc = document.querySelector('main [data-nv-root] .rp-scroll');
    const el = s ? document.querySelector(s) : null;
    if (!el) sc.scrollTop = 0;
    else sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 12;
  }, sel);
  await page.waitForTimeout(300);
};
const shot = async (name) => page.screenshot({ path: `${OUT}/${PREFIX}${name}.png` });

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready();
await page.evaluate(async () => {
  const s = window.__rpnowStore.getState();
  await s.saveLLMConnection({ id: 'conn_mock', name: 'Mock', provider: 'custom', baseURL: 'http://127.0.0.1:59990/v1', apiKey: 'mock-key', defaultModel: 'mock-model' });
  s.setSettings({ defaultConnectionId: 'conn_mock', onboardingCompleted: true });
  s.setSettings({ novelReader: { ...(s.settings.novelReader ?? {}), paper: 'light' } });
});

await load(NORMAL);
await scroller().waitFor();
await shot('01-top-light');
await page.locator('main [data-write-setup]').click();
await page.waitForTimeout(300);
await shot('02-setup-open-light');
await page.locator('main [data-write-setup]').click();
await scrollTo('section[aria-label="目录"]');
await shot('03-list-light');
await scrollTo(null);
for (const paper of ['dark', 'eye']) {
  await setPaper(paper);
  await shot(`01-top-${paper}`);
  await scrollTo('section[aria-label="目录"]');
  await shot(`03-list-${paper}`);
  await scrollTo(null);
}
await setPaper('light');
await load(NOTICE);
await scrollTo('[data-mismatch-notice]');
await shot('04-notice-light');
await scrollTo('#novel-chapter-2');
await shot('05-notice-list-light');
await page.screenshot({ path: `${OUT}/${PREFIX}06-notice-full-light.png`, fullPage: false });


/* ------------------------------------------------------------ 设定页 */
const go = async (hash, waitSel) => {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  if (waitSel) await page.locator(waitSel).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
};
await load(NORMAL);
await go('#novel-settings', 'main #nv-title');
await shot('10-settings-top-light');
await scrollTo('main #nv-outline');
await shot('11-settings-outline-light');

if (process.argv[4] !== 'only-basic') {
  /* 假模型服务器：模型列表 + 大纲 */
  const mock = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ data: ['mock-model', 'claude-sonnet-4-5', 'deepseek-chat', 'gemini-2.5-pro', 'glm-4.6', 'moonshot-v1-128k'].map((id) => ({ id })) }));
    }
    if (req.url?.endsWith('/chat/completions')) {
      req.resume();
      req.on('end', () => {
        const text = '第一卷进城：林晚冒雨进城，查到半块玉佩的来历。\n第二卷背叛：斗笠人原来是师父的旧友，把他引向空屋。\n第三卷归途：林晚找到师父留下的剑，决定留在小镇。';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mock.listen(59990, '127.0.0.1', r));

  await page.locator('main [data-outline-ai="update"]').click();
  await page.locator('[data-outline-accept]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  await shot('12-outline-preview-light');
  await page.locator('[data-outline-discard]').click();
  await scrollTo('main [data-card="goal"]');
  await shot('13-settings-goal-light');
  await scrollTo('main [data-models-toggle]');
  await page.locator('main [data-models-toggle]').click();
  await scrollTo('main [data-models-toggle]');
  await shot('14-settings-models-light');
  await page.locator('main #nv-model').click();
  await page.locator('[data-model-option="deepseek-chat"]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  await shot('15-model-picker-light');
  await page.keyboard.press('Escape');
  await page.locator('[data-novel-sheet] button[aria-label="关闭"]').first().click({ position: { x: 20, y: 20 }, force: true });
  await scrollTo(null);
  for (const paper of ['dark', 'eye']) {
    await setPaper(paper);
    await shot(`10-settings-top-${paper}`);
    await scrollTo('main #nv-outline');
    await shot(`11-settings-outline-${paper}`);
    await scrollTo(null);
  }
  await setPaper('light');

  /* ---------------------------------------------------------- 角色 / 查找 */
  await go('#novel-characters', 'main [data-character-row]');
  await shot('20-characters-light');
  await go('#novel-search', 'main input');
  await page.locator('main input').first().fill('咳嗽');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  await shot('21-search-light');

  /* ---------------------------------------------------------- 目录页的弹层 */
  await go('#novel-chapters', 'main [data-novel-generate]');
  const sheetShot = async (openSel, name, waitSel) => {
    await scrollTo('main [data-card="prepare"]');
    await page.locator(openSel).first().click();
    if (waitSel) await page.locator(waitSel).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await shot(name);
  };
  await sheetShot('main [data-options-open]', '30-options-sheet-light', '[data-options-sheet]');
  await page.locator('[data-novel-sheet] button[aria-label="关闭"]').first().click({ position: { x: 20, y: 20 }, force: true });
  await page.waitForTimeout(300);
  await sheetShot('main [data-plans-open]', '31-plans-light');
  await page.locator('button[aria-label^="返回"], button[aria-label^="关闭"]').last().click();
  await page.waitForTimeout(300);
  await sheetShot('main [data-foreshadow-open]', '32-foreshadow-light');
  await page.locator('button[aria-label^="返回"], button[aria-label^="关闭"]').last().click();
  await page.waitForTimeout(300);
  // 跑偏检查（不点检查，只看页面）
  await scrollTo('main [data-last-tools]');
  await page.locator('main [data-drift-open]').click();
  await page.waitForTimeout(500);
  await shot('33-drift-light');
  await page.locator('button[aria-label^="返回"], button[aria-label^="关闭"]').last().click();
  await page.waitForTimeout(300);
  // 先看走向
  await scrollTo(null);
  await page.locator('main [data-direction-open]').click();
  await page.waitForTimeout(1200);
  await shot('34-direction-light');
  await page.locator('[data-novel-sheet] button[aria-label="关闭"]').first().click({ position: { x: 20, y: 20 }, force: true });
  await page.waitForTimeout(300);

  /* ---------------------------------------------------------- 顺一遍 / 挑一条路 */
  await load(NOTICE);
  await scrollTo('[data-mismatch-notice]');
  await page.locator('[data-mismatch-smooth]').click();
  await page.waitForTimeout(600);
  await shot('35-smooth-light');
  await page.locator('button[aria-label^="返回"], button[aria-label^="关闭"]').last().click();
  await page.waitForTimeout(300);

  /* ---------------------------------------------------------- 历史 / 阅读页 */
  await load(NORMAL);
  await page.locator('header button[aria-label="更多操作"]').click();
  await page.getByRole('menuitem', { name: /本书历史/ }).click();
  await page.waitForTimeout(600);
  await shot('36-history-light');
  await page.locator('button[aria-label^="返回"], button[aria-label^="关闭"]').last().click();
  await page.waitForTimeout(300);
  await scrollTo('section[aria-label="目录"]');
  await page.locator('#novel-chapter-0 button').first().click();
  await page.waitForTimeout(800);
  await shot('37-reader-light');
  await page.mouse.click(195, 420);
  await page.waitForTimeout(500);
  await shot('38-reader-bars-light');

  /* ---------------------------------------------------------- 书架 */
  const SHELF = {
    books: [
      NORMAL.books[0],
      { ...base, id: 'book_b', title: '山海旧事', chapters: chapters.slice(0, 2), wordGoal: 0 },
      { ...base, id: 'book_c', title: '夏夜晚风', chapters: chapters.slice(0, 1), wordGoal: 0 },
      { ...base, id: 'book_d', title: '无人知晓的岛', chapters: [], wordGoal: 0 },
    ],
    activeBookId: 'book_cards',
  };
  await idbPut('rpnow:novel', SHELF);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await go('#novel', 'main [data-book-card]');
  for (const paper of ['light', 'dark', 'eye']) {
    await setPaper(paper);
    await shot(`40-shelf-${paper}`);
  }
  await setPaper('light');
  mock.close();
}

console.log(errors.length ? `页面报错：${errors.join(' | ')}` : '没有页面报错');
await browser.close();
