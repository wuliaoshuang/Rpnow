/**
 * 小说第二轮迭代端到端：AI 写大纲 + 模型选择。390×844，假模型，全部走真实界面。
 *
 * 覆盖：
 *   模型选择：三个模型框从当前连接的模型列表里选；可搜索；可手动输入；可选「用默认模型」
 *     （留空）；已填的值不在列表里也照常显示、不被清掉；取列表失败有明确提示、仍可手动
 *     输入；弹层挂在 body 上、带安全区；只向当前连接要列表（不出现别的地址）。
 *   AI 写大纲：点了才调模型、按钮写明；用正文模型；先给对比预览，采用才写进去、采用前存
 *     一版历史；放弃 / 停止 / 空回复 / 出错都不动原来的大纲；没有大纲时按书的资料新写；
 *     按章节更新；按一句话改。
 *   硬性要求：采用新大纲后【不刷新页面】，立刻触发 10 类请求（先看走向、拆细纲、找伏笔、
 *     跑偏检查、顺一遍、局部改写、接着写、续写、重写、另写一条路），每一类的请求体里都有
 *     新大纲的独特字符串、没有旧大纲的独特字符串。手动改大纲再走同样一遍。
 *
 * 假模型：本机 127.0.0.1:59994，同时用 page.route 拦 chat/completions 抓请求体。
 * 绝不调用真实接口。用法：先起 dev server，再 `node scripts/novel-outline-models-e2e.mjs`。
 * 截图：RPNOW_E2E_SHOTS=<目录>。
 */
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const PORT = 59994;
const SHOTS = process.env.RPNOW_E2E_SHOTS ?? '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------ 假模型 */
const SEP = '---剧情摘要---';
const OLD_MARK = '旧大纲独特串-青铜罗盘指向北境';
const AI_MARK = 'AI大纲独特串-白银沙漏倒流三日';
const AI2_MARK = 'AI二稿独特串-黑曜石门后的回声';
const MANUAL_MARK = '手改大纲独特串-琥珀里封着的雨';
const OLD_OUTLINE = `第一卷进城，第二卷背叛。\n${OLD_MARK}`;
const MODELS = ['mock-model', 'claude-sonnet-4-5', 'deepseek-chat', 'deepseek-reasoner', 'gemini-2.5-pro', 'glm-4.6'];
let modelsMode = 'ok'; // ok | http500 | empty
let outlineMode = 'ok'; // ok | empty | http500 | slow | fenced
let outlineMark = AI_MARK;
let modelsCalls = 0;
let replyNo = 0;

function sse(res, text, chunk = 16, delay = 3) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  (async () => {
    for (let i = 0; i < text.length; i += chunk) {
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(i, i + chunk) } }] })}\n\n`);
      if (delay) await sleep(delay);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  })();
}

const mock = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  if (req.method === 'OPTIONS') return void res.writeHead(204).end();
  if (req.url?.endsWith('/models')) {
    modelsCalls++;
    if (modelsMode === 'http500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ error: { message: 'mock models boom' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return void res.end(JSON.stringify({ data: (modelsMode === 'empty' ? [] : MODELS).map((id) => ({ id })) }));
  }
  if (req.url?.endsWith('/chat/completions')) {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let last = '';
      let system = '';
      try {
        const body = JSON.parse(raw);
        const users = (body.messages ?? []).filter((m) => m.role === 'user');
        last = String(users[users.length - 1]?.content ?? '');
        system = String((body.messages ?? []).find((m) => m.role === 'system')?.content ?? '');
      } catch { /* ignore */ }
      // AI 写大纲
      if (system.includes('只输出大纲正文')) {
        if (outlineMode === 'http500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return void res.end(JSON.stringify({ error: { message: 'mock outline boom' } }));
        }
        if (outlineMode === 'empty') return sse(res, '', 16, 0);
        const text = `第一卷进城：林晚冒雨进城。\n第二卷归途：${outlineMark}\n第三卷收尾：林晚留在小镇。`;
        if (outlineMode === 'slow') return sse(res, text.repeat(6), 4, 60);
        if (outlineMode === 'fenced') return sse(res, `\`\`\`\n大纲：\n${text}\n\`\`\``);
        return sse(res, text);
      }
      if (last.includes('【要检查的这一章：第')) return sse(res, '```json\n[]\n```');
      if (last.includes('找出这一章里新埋下的伏笔')) return sse(res, JSON.stringify(['新找到的伏笔一']));
      if (last.includes('（要顺一遍的这一章）】')) {
        const m = /（要顺一遍的这一章）】\n([\s\S]*?)\n\n第 \d+ 章的内容改过了/.exec(last);
        const lines = (m?.[1] ?? '').split('\n');
        lines[1] = '他松开剑柄（顺过的一句）。';
        return sse(res, lines.join('\n'));
      }
      if (last.includes('<<<改写开始>>>')) return sse(res, '雨停了，他收起剑，转身走进巷子。');
      if (last.includes('个明显不同的走向')) return sse(res, JSON.stringify(['走向一：留在码头', '走向二：连夜出城', '走向三：去找掌柜']));
      if (last.includes('往后排 8 章')) return sse(res, JSON.stringify(Array.from({ length: 8 }, (_, i) => `拆出来的细纲${i + 1}`)));
      if (last.includes('已写部分')) return sse(res, `接上去的后半句，故事讲完了。\n${SEP}\n接着写的摘要`);
      if (last.includes('已经写过的版本')) return sse(res, `另一条路标题\n这是另一条路的正文。她没有上船。\n另一条路的第二段。\n${SEP}\n另一条路摘要`);
      replyNo++;
      sse(res, `新章标题${replyNo}\n这是模型写的第${replyNo}次正文。雨一直下。\n第二段内容${replyNo}。\n${SEP}\n模型摘要${replyNo}`);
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
  try {
    bodies.push(route.request().postDataJSON());
  } catch {
    bodies.push(null);
  }
  await route.continue();
});
/** 页面发出的、不是发给 dev server 也不是发给假模型的请求（应该一条都没有）。 */
const foreign = [];
page.on('request', (r) => {
  const u = r.url();
  if (/^(data|blob|about):/.test(u)) return;
  const host = new URL(u).host;
  // 127.0.0.1:8799 是应用原有的本机商店地址（开发环境默认值，和小说无关，改版前就会请求）
  if (host !== new URL(BASE).host && host !== `127.0.0.1:${PORT}` && host !== '127.0.0.1:8799') foreign.push(u);
});
const allOf = (b) => (b?.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
const sysOf = (b) => String(b?.messages?.find((m) => m.role === 'system')?.content ?? '');
const userOf = (b) => String(b?.messages?.filter((m) => m.role === 'user').pop()?.content ?? '');
const lastBody = () => bodies[bodies.length - 1];
async function calls(fn) {
  const before = bodies.length;
  await fn();
  await page.waitForTimeout(350);
  return bodies.length - before;
}
let shotNo = 0;
const shot = async (name) => {
  if (!SHOTS) return;
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${String(++shotNo).padStart(2, '0')}-${name}.png` });
};
const ready = async () => {
  await page.waitForFunction(() => window.__rpnowStore?.getState().ready, null, { timeout: 30000 });
  await page.waitForTimeout(500);
};
const go = async (hash) => {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await page.waitForTimeout(700);
};
const book = () => page.evaluate(() => window.__rpnowStore.getState().novel.books.find((b) => b.id === 'book_om') ?? null);
const idb = (fn, arg) =>
  page.evaluate(
    ({ fnSrc, arg }) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('keyval-store');
        open.onupgradeneeded = () => open.result.createObjectStore('keyval');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          // eslint-disable-next-line no-new-func
          const run = new Function('db', 'arg', 'resolve', 'reject', fnSrc);
          run(db, arg, resolve, reject);
        };
      }),
    { fnSrc: fn, arg },
  );
const idbGet = (key) => idb(`const r = db.transaction('keyval').objectStore('keyval').get(arg); r.onsuccess = () => { db.close(); resolve(r.result ?? null); }; r.onerror = () => reject(r.error);`, key);
const idbPut = (key, value) =>
  idb(`const tx = db.transaction('keyval', 'readwrite'); tx.objectStore('keyval').put(arg.value, arg.key); tx.oncomplete = () => { db.close(); resolve(true); }; tx.onerror = () => reject(tx.error);`, { key, value });
const bookSnaps = async () => ((await idbGet('rpnow:novel:history:book_om'))?.snapshots ?? []).filter((s) => s.kind === 'book');
async function waitFor(fn, timeout = 25000, step = 150) {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}
const gone = (sel) => waitFor(async () => (await page.locator(sel).count()) === 0, 10000);
const writeBtn = () => page.locator('main [data-novel-generate]');
const waitIdle = () => waitFor(async () => (await writeBtn().count()) > 0, 40000);
const chapterLi = (i) => page.locator(`#novel-chapter-${i}`);
const reader = () => page.locator('[data-novel-reader]');
async function chapterMenu(i, item) {
  await chapterLi(i).scrollIntoViewIfNeeded();
  await chapterLi(i).locator(`button[aria-label="第 ${i + 1} 章的更多操作"]`).click();
  await page.locator('[role="menuitem"]', { hasText: item }).first().click();
  await page.waitForTimeout(400);
}
async function toChapters() {
  await go('#novel-chapters');
  await writeBtn().or(page.locator('main [data-novel-running]')).first().waitFor({ timeout: 15000 });
}
async function toSettings() {
  await go('#novel-settings');
  await page.locator('main #nv-outline').waitFor({ timeout: 15000 });
}
const outlineSheet = () => page.locator('[data-outline-sheet]');
const stepIs = (s) => waitFor(async () => (await outlineSheet().count()) > 0 && (await outlineSheet().getAttribute('data-outline-step')) === s, 20000);
const modelSheet = (id) => page.locator(`[data-model-sheet="${id}"]`);
async function openModels() {
  if ((await page.locator('main #nv-model').count()) === 0) await page.locator('main [data-models-toggle]').click();
  await page.locator('main #nv-model').waitFor({ timeout: 5000 });
}

/* ------------------------------------------------------------ 数据 */
const para = (n, k) => `第${k}段：他把手按在剑柄上，听见巷子深处传来一声很轻的咳嗽，像是有人在等他（${n}-${k}）。`;
const content = (n) => Array.from({ length: 6 }, (_, k) => para(n, k + 1)).join('\n');
const makeState = (outline) => ({
  books: [
    {
      id: 'book_om',
      title: '雨夜长街',
      worldView: '常年下雨的边陲小镇。',
      outline,
      negativePrompt: '',
      isAdultMode: false,
      characters: [{ id: '1', name: '林晚', role: '主角', desc: '年轻的捕快' }],
      rules: [{ id: 'r1', text: '林晚不会游泳。' }],
      chapters: [1, 2, 3, 4, 5].map((n) => ({
        id: `ch_${n}`,
        title: `旧章${n}`,
        content: n === 5 ? content(n).slice(0, 120) : content(n),
        summary: n === 5 ? '' : `旧摘要${n}号`,
        wordCount: 300,
        comments: [],
        ...(n === 5 ? { partial: true } : {}),
      })),
      mismatch: { chapterId: 'ch_2', at: 1796280000000, pending: ['ch_3'] },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    },
  ],
  activeBookId: 'book_om',
});
async function seedBook(outline) {
  await idbPut('rpnow:novel', makeState(outline));
  await idb(`const tx = db.transaction('keyval', 'readwrite'); tx.objectStore('keyval').delete(arg); tx.oncomplete = () => { db.close(); resolve(true); }; tx.onerror = () => reject(tx.error);`, 'rpnow:novel:history:book_om');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
}

console.log('# 准备');
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready();
await page.evaluate(async (port) => {
  const s = window.__rpnowStore.getState();
  await s.saveLLMConnection({ id: 'conn_mock', name: 'Mock', provider: 'custom', baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'mock-key', defaultModel: 'mock-model' });
  s.setSettings({ defaultConnectionId: 'conn_mock', onboardingCompleted: true });
  s.setSettings({ novelReader: { ...(s.settings.novelReader ?? {}), paper: 'light' } });
}, PORT);
await seedBook(OLD_OUTLINE);
await toSettings();
check('打开设定页：没有调用模型，也没有去要模型列表', bodies.length === 0 && modelsCalls === 0, `${bodies.length}/${modelsCalls}`);

/* ------------------------------------------------------------ 1. 模型选择 */
console.log('# 模型选择');
await openModels();
{
  const info = await page.evaluate(() =>
    ['nv-model', 'nv-review-model', 'nv-comment-model'].map((id) => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, text: el.innerText.trim(), h: r.height, w: r.width, label: !!document.querySelector(`label[for="${id}"]`) };
    }),
  );
  check('三个模型框都是可点的选择框（不是只能手打的输入框），留空时写着「用默认模型」', info.every((x) => x.tag === 'BUTTON' && x.text === '用默认模型' && x.label), JSON.stringify(info));
  check('三个模型框都够 44px 高', info.every((x) => x.h >= 44 && x.w >= 300), JSON.stringify(info));
  check('只是点开「模型」这一行：还没去要模型列表', modelsCalls === 0);
}
await page.locator('main #nv-model').click();
await modelSheet('nv-model').waitFor({ timeout: 5000 });
await waitFor(async () => (await modelSheet('nv-model').getAttribute('data-model-list-state')) === 'live');
await page.waitForTimeout(500); // 等弹出动画放完再量尺寸
{
  const info = await page.evaluate(() => {
    const sheet = document.querySelector('[data-novel-sheet]');
    const panel = sheet.querySelector('.rp-anim-pop');
    return {
      onBody: sheet.parentElement === document.body,
      safe: /safe-area-inset-bottom/.test(panel.className) && /safe-area-inset-left/.test(panel.className) && /safe-area-inset-right/.test(panel.className),
      options: [...sheet.querySelectorAll('[data-model-option]')].map((b) => b.dataset.modelOption),
      hasDefault: !!sheet.querySelector('[data-model-default]'),
      defaultOn: sheet.querySelector('[data-model-default]').getAttribute('aria-pressed'),
      hasCustom: !!sheet.querySelector('[data-model-custom]'),
      hasSearch: !!sheet.querySelector('[data-model-search]'),
      small: [...sheet.querySelectorAll('[data-model-option], [data-model-default], [data-model-custom], [data-model-search], [data-model-custom-use]')].filter((e) => e.getBoundingClientRect().height < 43.5).map((e) => `${e.tagName}:${e.getBoundingClientRect().height}`).join(),
      inScreen: panel.getBoundingClientRect().bottom <= 844 && panel.getBoundingClientRect().right <= 390,
      overflowX: document.documentElement.scrollWidth > 391,
    };
  });
  check('点模型框：去当前连接要了一次模型列表', modelsCalls === 1, String(modelsCalls));
  check('弹层挂在 body 上，带底部和左右安全区', info.onBody && info.safe);
  check('列表里是当前连接返回的模型', MODELS.every((m) => info.options.includes(m)), JSON.stringify(info.options));
  check('有「用默认模型」（现在选中的就是它）、搜索框、手动输入框', info.hasDefault && info.defaultOn === 'true' && info.hasCustom && info.hasSearch);
  check('弹层里的选项和输入框都够 44px，没有超出屏幕', info.small === '' && info.inScreen && !info.overflowX, JSON.stringify(info));
  await shot('model-picker');
}
await page.locator('[data-model-search]').fill('deepseek');
await page.waitForTimeout(200);
{
  const opts = await page.locator('[data-model-option]').evaluateAll((els) => els.map((e) => e.dataset.modelOption));
  check('搜索「deepseek」：只剩两个 deepseek 模型', opts.length === 2 && opts.every((o) => o.includes('deepseek')), JSON.stringify(opts));
}
await page.locator('[data-model-search]').fill('没有这个模型');
await page.waitForTimeout(200);
check('搜不到：写明没找到、可以手动输入；「用默认模型」还在', (await page.locator('[data-model-empty]').innerText()).includes('手动输入') && (await page.locator('[data-model-default]').count()) === 1);
await page.locator('[data-model-search]').fill('reasoner');
await page.locator('[data-model-option="deepseek-reasoner"]').click();
await gone('[data-model-sheet]');
check('点一个模型：写进这本书的正文模型，框里显示它', (await book()).model === 'deepseek-reasoner' && (await page.locator('main #nv-model').innerText()).trim() === 'deepseek-reasoner');
check('「模型」那一行的摘要跟着变', (await page.locator('main [data-models-toggle]').innerText()).includes('单独指定了 1 个'));

// 手动输入一个不在列表里的
await page.locator('main #nv-review-model').click();
await modelSheet('nv-review-model').waitFor({ timeout: 5000 });
check('没填的时候「用这个」是灰的', await page.locator('[data-model-custom-use]').isDisabled());
await page.locator('[data-model-custom]').fill('  my-private-model-x  ');
await page.locator('[data-model-custom-use]').click();
await gone('[data-model-sheet]');
check('手动输入不在列表里的模型名：照样能用（前后空格去掉）', (await book()).reviewModel === 'my-private-model-x' && (await page.locator('main #nv-review-model').innerText()).trim() === 'my-private-model-x');
await page.locator('main #nv-review-model').click();
await waitFor(async () => (await modelSheet('nv-review-model').getAttribute('data-model-list-state')) === 'live');
{
  const pressed = await page.locator('[data-model-option="my-private-model-x"]').getAttribute('aria-pressed');
  check('再打开：不在列表里的那个值也列在里面、是选中状态，没被清掉', pressed === 'true' && (await book()).reviewModel === 'my-private-model-x');
}
// 点遮罩关掉：值不变
await page.locator('[data-novel-sheet] > button[aria-label="关闭"]').click({ position: { x: 20, y: 20 }, force: true });
await gone('[data-model-sheet]');
check('不选、直接关掉弹层：值不变', (await book()).reviewModel === 'my-private-model-x');

// 回车也能用
await page.locator('main #nv-comment-model').click();
await page.locator('[data-model-custom]').fill('comment-model-y');
await page.locator('[data-model-custom]').press('Enter');
await gone('[data-model-sheet]');
check('手动输入后按回车也行', (await book()).commentModel === 'comment-model-y');

// 取列表失败
modelsMode = 'http500';
await page.locator('main #nv-comment-model').click();
await waitFor(async () => (await modelSheet('nv-comment-model').getAttribute('data-model-list-state')) === 'failed');
{
  const text = await page.locator('[data-model-failed]').innerText();
  check('取模型列表失败：明确写着没拿到、可以手动输入，有「再试一次」', text.includes('没拿到模型列表') && text.includes('手动输入') && (await page.locator('[data-model-retry]').count()) === 1, text);
  check('失败时已填的值还在列表里、没被清掉', (await page.locator('[data-model-option="comment-model-y"]').getAttribute('aria-pressed')) === 'true' && (await book()).commentModel === 'comment-model-y');
  await shot('model-picker-failed');
  await page.locator('[data-model-custom]').fill('typed-after-failure');
  await page.locator('[data-model-custom-use]').click();
  await gone('[data-model-sheet]');
  check('失败时照样能手动输入', (await book()).commentModel === 'typed-after-failure');
}
await page.locator('main #nv-comment-model').click();
await waitFor(async () => (await modelSheet('nv-comment-model').getAttribute('data-model-list-state')) === 'failed');
modelsMode = 'ok';
await page.locator('[data-model-retry]').click();
check('「再试一次」：这回拿到了列表', await waitFor(async () => (await modelSheet('nv-comment-model').getAttribute('data-model-list-state')) === 'live'));
await page.locator('[data-model-default]').click();
await gone('[data-model-sheet]');
check('选「用默认模型」：这一项清空（留空）', (await book()).commentModel === '' && (await page.locator('main #nv-comment-model').innerText()).trim() === '用默认模型');
// 连接返回空列表
modelsMode = 'empty';
await page.locator('main #nv-comment-model').click();
check('连接返回空列表：也当作没拿到，有提示', await waitFor(async () => (await modelSheet('nv-comment-model').getAttribute('data-model-list-state')) === 'failed'));
await page.locator('[data-novel-sheet] > button[aria-label="关闭"]').click({ position: { x: 20, y: 20 }, force: true });
await gone('[data-model-sheet]');
modelsMode = 'ok';
check('选模型全程没有调用模型写东西', bodies.length === 0, String(bodies.length));
// 刷新后还在
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
await toSettings();
{
  const b = await book();
  check('刷新后三个模型的值都还在', b.model === 'deepseek-reasoner' && b.reviewModel === 'my-private-model-x' && b.commentModel === '');
}

/* ------------------------------------------------------------ 2. AI 写大纲 */
console.log('# AI 写大纲');
{
  const info = await page.evaluate(() => ({
    update: document.querySelector('main [data-outline-ai="update"]')?.innerText ?? '',
    revise: document.querySelector('main [data-outline-ai="revise-open"]')?.innerText ?? '',
    fresh: document.querySelectorAll('main [data-outline-ai="new"]').length,
    note: document.querySelector('main [data-outline-model-note]').innerText,
    primary: [...document.querySelectorAll('main [data-outline-ai]')].filter((b) => /bg-\[var\(--rp-accent\)\]/.test(b.className)).length,
    small: [...document.querySelectorAll('main [data-outline-ai]')].filter((b) => b.getBoundingClientRect().height < 44).length,
  }));
  check('已有大纲：有「按已写的章节更新大纲（会调用一次模型）」和「按我说的改」，没有「让 AI 写大纲」', info.update.includes('按已写的章节更新大纲') && info.update.includes('会调用一次模型') && info.revise.includes('按我说的改') && info.fresh === 0, JSON.stringify(info));
  check('界面上写明用的是正文模型（现在是 deepseek-reasoner），采用才会换', info.note.includes('用正文模型：deepseek-reasoner') && info.note.includes('采用'), info.note);
  check('AI 写大纲的按钮都够 44px，都不是主按钮', info.small === 0 && info.primary === 0, JSON.stringify(info));
}
// 按章节更新 → 预览 → 放弃
{
  const n = await calls(async () => {
    await page.locator('main [data-outline-ai="update"]').click();
    await stepIs('review');
  });
  const b = lastBody();
  check('点「按已写的章节更新大纲」：只调用一次模型', n === 1, String(n));
  check('用的是正文模型', b?.model === 'deepseek-reasoner', String(b?.model));
  check('请求里有：书名、世界观、角色、打开的铁律、每章摘要、现在的大纲', ['雨夜长街', '常年下雨的边陲小镇。', '林晚', '林晚不会游泳。', '旧摘要1号', '旧摘要4号', OLD_MARK, '按已经写出来的章节更新'].every((x) => userOf(b).includes(x)));
  check('没摘要的那一章用正文开头顶上，并标了没写完', userOf(b).includes('第 5 章《旧章5》（没写完）：第1段：他把手按在剑柄上'));
  const info = await page.evaluate(() => {
    const sheet = document.querySelector('[data-novel-sheet]');
    const diff = sheet.querySelector('[data-outline-diff]');
    return {
      onBody: sheet.parentElement === document.body,
      text: diff.innerText,
      rows: diff.querySelectorAll('[data-diff-view]').length,
      primary: [...sheet.querySelectorAll('button')].filter((b) => /bg-\[var\(--rp-accent\)\]/.test(b.className)).map((x) => x.innerText.trim()),
      small: [...sheet.querySelectorAll('[data-outline-accept], [data-outline-again], [data-outline-discard]')].filter((e) => e.getBoundingClientRect().height < 44).length,
      again: sheet.querySelector('[data-outline-again]').innerText,
      inScreen: sheet.querySelector('[data-outline-discard]').getBoundingClientRect().bottom <= 844,
    };
  });
  check('结果先给对比预览（git 式）：旧的和新的都在里面', info.rows === 1 && info.text.includes(OLD_MARK) && info.text.includes(AI_MARK), info.text.slice(0, 80));
  check('预览弹层挂在 body 上；只有「采用」是主按钮；「再写一次」写明会再调用模型', info.onBody && info.primary.length === 1 && info.primary[0] === '采用' && info.again.includes('再调用一次模型'), JSON.stringify(info.primary));
  check('预览里的三个按钮都够 44px、都在屏幕里', info.small === 0 && info.inScreen);
  check('还没点采用：大纲没变，也没多存历史', (await book()).outline === OLD_OUTLINE && (await bookSnaps()).length === 0);
  await shot('outline-preview');
  // 点遮罩关不掉（必须明确选）
  await page.locator('[data-novel-sheet] > button[aria-label="关闭"]').click({ position: { x: 20, y: 20 }, force: true });
  await page.waitForTimeout(300);
  check('点预览外面不会把它关掉（要明确点采用或放弃）', (await outlineSheet().count()) === 1);
  await page.locator('[data-outline-discard]').click();
  await gone('[data-outline-sheet]');
  check('点「放弃」：大纲一个字没变，输入框里也还是旧的', (await book()).outline === OLD_OUTLINE && (await page.locator('main #nv-outline').inputValue()) === OLD_OUTLINE);
}
// 空回复
{
  outlineMode = 'empty';
  const n = await calls(async () => {
    await page.locator('main [data-outline-ai="update"]').click();
    await stepIs('error');
  });
  const text = await page.locator('[data-outline-error]').innerText();
  check('模型空回复：明确提示、写明原来的大纲没动（一次调用）', n === 1 && text.includes('模型没有返回内容') && text.includes('原来的大纲没有动'), text);
  check('空回复后大纲没被清空', (await book()).outline === OLD_OUTLINE);
  await shot('outline-error');
  // 再试一次：出错
  outlineMode = 'http500';
  const n2 = await calls(async () => {
    await page.locator('[data-outline-retry]').click();
    await page.waitForTimeout(1500);
    await stepIs('error');
  });
  const text2 = await page.locator('[data-outline-error]').innerText();
  check('接口出错：有提示、大纲没动', n2 >= 1 && text2.includes('原来的大纲没有动') && !text2.includes('模型没有返回内容') && (await book()).outline === OLD_OUTLINE, text2);
  await outlineSheet().locator('button', { hasText: /^关闭$/ }).click();
  await gone('[data-outline-sheet]');
}
// 停止
{
  outlineMode = 'slow';
  const n = await calls(async () => {
    await page.locator('main [data-outline-ai="update"]').click();
    await stepIs('working');
    await page.waitForTimeout(500);
    await shot('outline-working');
    await page.locator('[data-outline-stop]').click();
    await gone('[data-outline-sheet]');
    await page.waitForTimeout(1200);
  });
  check('写到一半点「停止」：弹层关掉、不出预览、大纲没动（一次调用）', n === 1 && (await outlineSheet().count()) === 0 && (await book()).outline === OLD_OUTLINE);
  outlineMode = 'ok';
}
// 按我说的改 → 采用
{
  await page.locator('main [data-outline-ai="revise-open"]').click();
  await page.locator('main #nv-outline-instruction').waitFor({ timeout: 5000 });
  check('「按我说的改」：没写要求时按钮是灰的', await page.locator('main [data-outline-ai="revise"]').isDisabled());
  await page.locator('main #nv-outline-instruction').fill('结局改成两人分开');
  outlineMode = 'fenced';
  const n = await calls(async () => {
    await page.locator('main [data-outline-ai="revise"]').click();
    await stepIs('review');
  });
  check('按一句话改：一次调用，请求里有那句话和现在的大纲', n === 1 && userOf(lastBody()).includes('修改要求：结局改成两人分开') && userOf(lastBody()).includes(OLD_MARK));
  const diffText = await page.locator('[data-outline-diff]').innerText();
  check('模型把大纲包在代码块里、前面带「大纲：」：预览里已经去掉了', diffText.includes(AI_MARK) && !diffText.includes('```') && !/^\s*\+?\s*大纲：/m.test(diffText), diffText.slice(0, 120));
  await page.locator('[data-outline-accept]').click();
  await gone('[data-outline-sheet]');
  const b = await book();
  const snaps = await bookSnaps();
  check('点「采用」：新大纲写进这本书，输入框里也换了', b.outline.includes(AI_MARK) && !b.outline.includes(OLD_MARK) && !b.outline.includes('```') && (await page.locator('main #nv-outline').inputValue()) === b.outline, b.outline);
  check('采用前存了一版本书历史，里面是旧大纲', snaps.length === 1 && snaps[0].book?.outline === OLD_OUTLINE && String(snaps[0].reason ?? '').includes('采用 AI 大纲前'), JSON.stringify(snaps.map((s) => s.reason)));
  check('采用后「按我说的改」收起来了', (await page.locator('main #nv-outline-instruction').count()) === 0);
  outlineMode = 'ok';
}

/* ------------------------------------------------------------ 3. 新大纲进每一类请求（不刷新） */
/**
 * 依次触发 10 类请求，每一类抓它发出的请求体。返回 { 名字: 请求体文本[] }。
 * 调用前后都不刷新页面。
 */
async function fireAll() {
  const got = {};
  const grab = async (name, fn) => {
    const before = bodies.length;
    try {
      await fn();
    } catch (err) {
      console.log(`   （${name} 这一步界面操作出错：${String(err).split('\n')[0]}）`);
    }
    await page.waitForTimeout(400);
    got[name] = bodies.slice(before).map(allOf);
  };
  await toChapters();
  await grab('先看走向', async () => {
    await page.locator('main [data-direction-open]').click();
    await page.waitForFunction(() => document.querySelector('[data-direction-sheet]')?.dataset.directionState === 'ready', null, { timeout: 20000 });
    await page.locator('[data-novel-sheet] > button[aria-label="关闭"]').click({ position: { x: 20, y: 20 }, force: true });
    await gone('[data-direction-sheet]');
  });
  await grab('拆细纲', async () => {
    await page.locator('main [data-plans-open]').click();
    await page.locator('[data-plan-draft]').click();
    await page.waitForFunction(() => document.querySelector('[data-plan-draft-panel]')?.dataset.planDraftState === 'ready', null, { timeout: 20000 });
    await page.locator('[data-plan-draft-discard]').click();
    await page.locator('[data-novel-plans] button[aria-label="返回目录"]').click();
    await gone('[data-novel-plans]');
  });
  await grab('找伏笔', async () => {
    await page.locator('main [data-foreshadow-open]').click();
    await page.locator('[data-foreshadow-find]').click();
    await page.waitForFunction(() => ['ready', 'none', 'error'].includes(document.querySelector('[data-foreshadow-find-panel]')?.dataset.foreshadowFindState), null, { timeout: 20000 });
    await page.locator('[data-novel-foreshadow] button[aria-label="返回目录"]').click();
    await gone('[data-novel-foreshadow]');
  });
  await grab('跑偏检查', async () => {
    await chapterMenu(0, '跑偏检查');
    await page.locator('[data-drift-run]').click();
    await page.locator('[data-drift-clean]').waitFor({ timeout: 20000 });
    await page.locator('[data-novel-drift] button[aria-label="返回目录"]').click();
    await gone('[data-novel-drift]');
  });
  await grab('顺一遍', async () => {
    await page.locator('[data-mismatch-smooth]').click();
    await page.locator('[data-smooth-start]').click();
    await waitFor(async () => ['review', 'done', 'same', 'error'].includes((await page.locator('[data-novel-smooth]').getAttribute('data-smooth-step')) ?? ''), 20000);
    await page.locator('[data-novel-smooth] button[aria-label="返回目录"]').click();
    await gone('[data-novel-smooth]');
  });
  await grab('局部改写', async () => {
    await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
    await reader().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-pick-enter]').click();
    await page.locator('[data-reader-body] p[data-para="1"]').click();
    await page.locator('[data-passage-sheet]').waitFor({ timeout: 8000 });
    await page.locator('[data-passage-choose="rewrite"]').click();
    await page.locator('[data-passage-run]').click();
    await waitFor(async () => (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'review', 20000);
    await page.locator('[data-passage-discard]').click();
    await gone('[data-passage-sheet]');
    await reader().locator('button[aria-label="关闭阅读"]').click({ force: true });
    await gone('[data-novel-reader]');
  });
  await grab('接着写', async () => {
    await chapterLi(4).scrollIntoViewIfNeeded();
    await chapterLi(4).locator('[data-partial-callout] button', { hasText: '接着写' }).click();
    await waitFor(async () => !(await book()).chapters[4].partial, 30000);
    await waitIdle();
  });
  await grab('续写', async () => {
    await page.locator('main [data-nv-root] .rp-scroll').first().evaluate((el) => (el.scrollTop = 0));
    await writeBtn().click();
    await waitFor(async () => (await book()).chapters.length === 6, 30000);
    await waitIdle();
    // 实时视图 / 章间面板如果还开着，关掉
    for (const sel of ['[data-novel-live] button[aria-label^="返回"]', '[data-novel-live] button[aria-label^="收起"]']) {
      if ((await page.locator(sel).count()) > 0) await page.locator(sel).first().click();
    }
    await page.waitForTimeout(400);
  });
  await grab('重写', async () => {
    await chapterMenu(1, '重写');
    await page.locator('button:has-text("开始重写")').click();
    await waitFor(async () => (await book()).chapters[1].title.startsWith('新章标题'), 30000);
    await waitIdle();
    for (const sel of ['[data-novel-live] button[aria-label^="返回"]', '[data-novel-live] button[aria-label^="收起"]']) {
      if ((await page.locator(sel).count()) > 0) await page.locator(sel).first().click();
    }
    await page.waitForTimeout(400);
  });
  await grab('另写一条路', async () => {
    await chapterLi(5).scrollIntoViewIfNeeded();
    await page.locator('main [data-last-tools] [data-alt-open]').click();
    await page.locator('[data-alt-run]').click();
    await page.locator('[data-novel-alts]').waitFor({ state: 'visible', timeout: 40000 });
    await page.locator('[data-novel-alts] button[aria-label="返回目录"]').click();
    await gone('[data-novel-alts]');
  });
  return got;
}
const KINDS = ['先看走向', '拆细纲', '找伏笔', '跑偏检查', '顺一遍', '局部改写', '接着写', '续写', '重写', '另写一条路'];
function checkAll(label, got, mustHave, mustNot) {
  for (const k of KINDS) {
    const list = got[k] ?? [];
    check(`${label}｜${k}：发出了请求（${list.length} 次）`, list.length >= 1, String(list.length));
    check(`${label}｜${k}：请求里是新大纲`, list.length >= 1 && list.every((t) => t.includes(mustHave)));
    check(`${label}｜${k}：请求里没有旧大纲`, list.length >= 1 && list.every((t) => mustNot.every((m) => !t.includes(m))));
  }
}

console.log('# 采用 AI 大纲后，不刷新，10 类请求都带新大纲');
{
  const navBefore = await page.evaluate(() => performance.getEntriesByType('navigation').length + ':' + performance.timeOrigin);
  const got = await fireAll();
  const navAfter = await page.evaluate(() => performance.getEntriesByType('navigation').length + ':' + performance.timeOrigin);
  check('这一轮从采用到发完 10 类请求，页面没有刷新过', navBefore === navAfter);
  checkAll('AI 大纲', got, AI_MARK, [OLD_MARK]);
}

console.log('# 手动改大纲后，不刷新，10 类请求都带新大纲');
await seedBook(`第一卷进城。\n${AI_MARK}`);
await toSettings();
{
  const manual = `手动写的大纲：第一卷进城，第二卷出城。\n${MANUAL_MARK}`;
  await page.locator('main #nv-outline').fill(manual);
  await page.waitForTimeout(300);
  check('手动改大纲：存进这本书', (await book()).outline === manual);
  const navBefore = await page.evaluate(() => String(performance.timeOrigin));
  const got = await fireAll();
  check('这一轮从手动改完到发完 10 类请求，页面没有刷新过', navBefore === (await page.evaluate(() => String(performance.timeOrigin))));
  checkAll('手动改', got, MANUAL_MARK, [AI_MARK, OLD_MARK]);
}

console.log('# 没有大纲时让 AI 新写；采用后在同一页再让它更新');
await seedBook('');
await toSettings();
{
  const info = await page.evaluate(() => ({
    fresh: document.querySelector('main [data-outline-ai="new"]')?.innerText ?? '',
    others: document.querySelectorAll('main [data-outline-ai="update"], main [data-outline-ai="revise-open"]').length,
    note: document.querySelector('main [data-outline-model-note]').innerText,
  }));
  check('没有大纲：只有一个按钮「让 AI 写大纲（会调用一次模型）」；没单独指定正文模型时写着用默认模型', info.fresh.includes('让 AI 写大纲') && info.fresh.includes('会调用一次模型') && info.others === 0 && info.note.includes('默认模型'), JSON.stringify(info));
  outlineMark = AI_MARK;
  const n = await calls(async () => {
    await page.locator('main [data-outline-ai="new"]').click();
    await stepIs('review');
  });
  const b = lastBody();
  check('新写：一次调用，用默认模型，请求里没有「现在的大纲」', n === 1 && b?.model === 'mock-model' && !userOf(b).includes('【现在的大纲】') && userOf(b).includes('写一份完整的故事大纲'), String(b?.model));
  check('预览写着绿色是新写的、还没写进去', (await outlineSheet().innerText()).includes('现在还没有写进去'));
  await page.locator('[data-outline-accept]').click();
  await gone('[data-outline-sheet]');
  check('采用后大纲有了，按钮换成「按已写的章节更新」和「按我说的改」', (await book()).outline.includes(AI_MARK) && (await page.locator('main [data-outline-ai="update"]').count()) === 1 && (await page.locator('main [data-outline-ai="new"]').count()) === 0);
  // 同一页再更新一次：请求里带的是刚采用的那版
  outlineMark = AI2_MARK;
  const n2 = await calls(async () => {
    await page.locator('main [data-outline-ai="update"]').click();
    await stepIs('review');
  });
  check('不刷新再点更新：请求里「现在的大纲」是刚采用的那一版', n2 === 1 && userOf(lastBody()).includes(AI_MARK));
  // 预览开着的时候……用「再写一次」
  const n3 = await calls(async () => {
    await page.locator('[data-outline-again]').click();
    await page.waitForTimeout(800);
    await stepIs('review');
  });
  check('「再写一次」：又调用一次，大纲还没换', n3 === 1 && (await book()).outline.includes(AI_MARK) && !(await book()).outline.includes(AI2_MARK));
  await page.locator('[data-outline-accept]').click();
  await gone('[data-outline-sheet]');
  const snaps = await bookSnaps();
  check('第二次采用：换成第二版，又存了一版历史（共 2 版，都能找回）', (await book()).outline.includes(AI2_MARK) && snaps.length === 2, String(snaps.length));
  // 刷新后还在
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  check('刷新后大纲还是第二版', (await book()).outline.includes(AI2_MARK));
}

console.log('# 历史存不进去时不采用');
await toSettings();
{
  const before = (await book()).outline;
  outlineMark = '不该写进去的大纲';
  await page.locator('main [data-outline-ai="update"]').click();
  await stepIs('review');
  // 让历史库写不进去：把 put 换成抛错
  await page.evaluate(() => {
    window.__origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (typeof key === 'string' && key.startsWith('rpnow:novel:history:')) throw new DOMException('mock quota', 'QuotaExceededError');
      return window.__origPut.call(this, value, key);
    };
  });
  await page.locator('[data-outline-accept]').click();
  await page.waitForTimeout(1200);
  const after = (await book()).outline;
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = window.__origPut;
  });
  check('历史版本存不进去：大纲不换，预览还开着', after === before && (await outlineSheet().count()) === 1, after.slice(0, 40));
  await page.locator('[data-outline-discard]').click();
  await gone('[data-outline-sheet]');
}

/* ------------------------------------------------------------ 收尾 */
console.log('# 收尾');
check('设定页没有横向溢出', await page.evaluate(() => document.documentElement.scrollWidth <= 391 && [...document.querySelectorAll('main [data-nv-root] *')].every((el) => el.getBoundingClientRect().right <= 391 || getComputedStyle(el).position === 'fixed')));
check('全程没有向别的地址发请求（只有 dev server、本机假模型、应用原有的本机商店地址）', foreign.length === 0, foreign.slice(0, 3).join(' | '));
check('全程没有页面报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
console.log(`   全程模型请求 ${bodies.length} 次，模型列表请求 ${modelsCalls} 次`);

await browser.close();
mock.close();
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
