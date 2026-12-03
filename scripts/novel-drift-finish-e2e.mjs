/**
 * 小说升级第 4 批（防长期跑偏 + 收尾）端到端：390×844，假模型，全部走真实界面。
 *
 * 覆盖（item 10 / 11 / 13 / 14 / 16）：
 *   13 跑偏检查：点了才调用一次模型；请求里有大纲 / 打开的铁律 / 细纲 / 角色 / 这一章，
 *      用「书评模型」；模型给的原话要在这一章里真的找得到才当原文显示，找不到的单列
 *      并写明「这一章里没有这句」；去看这一段（阅读页高亮）；改写这一段（局部改写预填
 *      说明，放弃不变、采用留历史版本）；没发现冲突；回的内容看不懂 ≠ 没冲突；
 *      结果带本地时间、章节改过后标「已过时」
 *   11 改了中间章节后的提示：手动改 / 重写 / 局部改写 / 查找替换 / 回退版本 都会标；
 *      只改标题、改最后一章不标；不用管；按新内容顺一遍（一章一次调用，先看对比，
 *      采用留历史版本、跳过不变、不用改的自动过、太短有警告、没内容能跳过、随时能停）
 *   14 伏笔本：加 / 改 / 标已收（选章节）/ 放回未收 / 删；从这一章找伏笔（点了才调用，
 *      先勾选再加，不自动加）；没收的进续写请求、已收的不进；快收尾时的提醒
 *   16 评论区「采纳这条」：放进本章指示、可改、可撤销、已有指示时问接在后面还是换掉、
 *      不调用模型、刷新后还在
 *   10 续写分支：再写一条路（一次调用，原来的一字不动）、并排看、两条对比、留这条
 *      （没留的进历史版本）、没定之前不能往下续写、最多 3 条、写到一半停下也留着
 * 另外：没有点就不调用模型（全程数请求数）；旧格式的书照常打开；刷新后都在；
 * 导出再导入伏笔还在；新界面没有横向溢出、主按钮够 44px。
 *
 * 假模型：本机 127.0.0.1:59996 的假服务，同时用 page.route 拦 chat/completions 抓请求体。
 * 绝不调用真实接口。浏览器按 Asia/Shanghai 时区跑。用法：先起 dev server
 * （http://127.0.0.1:5173），再 `node scripts/novel-drift-finish-e2e.mjs`。
 * 截图：RPNOW_E2E_SHOTS=<目录>。
 */
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const PORT = 59996;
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
let driftMode = 'findings'; // findings | clean | garbage | http500
let fsMode = 'list'; // list | garbage
let smoothMode = 'change'; // change | same | short | empty
/** 整个脚本一共该发出的模型请求数：每一次都对应上面某一次点击。 */
const EXPECTED_CALLS = 24;
let writeMode = 'fast'; // fast | slow
let replyNo = 0;
let altNo = 0;
const FS_FOUND = ['巷子深处那声咳嗽是谁', '师父留下的半块玉佩', '城门口没说完的那句话'];
const COMMENTS = [
  { username: '雨夜书友', content: '希望下一章让林晚追上去，把那个人的脸看清楚', location: '江苏', likes: 12, time: '刚刚' },
  { username: '老书虫', content: '师父到底去哪了？下一章给点线索吧', location: '四川', likes: 8, time: '1分钟前' },
  { username: '路过的', content: '写得好', location: '北京', likes: 1, time: '2分钟前' },
];
const SMOOTH_NEW = '他松开剑柄，把手收进袖子里（顺过的一句）。';

function sse(res, text, chunk, delay) {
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
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return void res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
  }
  if (req.url?.endsWith('/chat/completions')) {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let last = '';
      let system = '';
      let stream = true;
      try {
        const body = JSON.parse(raw);
        const users = (body.messages ?? []).filter((m) => m.role === 'user');
        last = String(users[users.length - 1]?.content ?? '');
        system = String((body.messages ?? []).find((m) => m.role === 'system')?.content ?? '');
        stream = body.stream !== false;
      } catch { /* ignore */ }
      const reply = (text, chunk = 16, delay = 4) => {
        if (stream) return sse(res, text, chunk, delay);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      };
      // 书评
      if (system.includes('评论区策划')) return reply(JSON.stringify(COMMENTS));
      // 跑偏检查
      if (last.includes('【要检查的这一章：第')) {
        if (driftMode === 'http500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return void res.end(JSON.stringify({ error: { message: 'mock boom' } }));
        }
        if (driftMode === 'clean') return reply('```json\n[]\n```');
        if (driftMode === 'garbage') return reply('这一章整体读下来很顺，人物也立得住，我个人很喜欢中间那一段的气氛，建议保持这个节奏继续往下写，注意控制篇幅就可以了。');
        const n = /【要检查的这一章：第 (\d+) 章/.exec(last)?.[1] ?? '0';
        return reply(
          `好的，检查结果如下：\n${JSON.stringify([
            { kind: 'rule', ref: '林晚不会游泳。', quote: '第3段：他把手按在剑柄上', why: '这里写得像他要下水' },
            { kind: 'outline', ref: '第一卷进城', quote: `“ 像是有人在等他（${n}-5）”……`, why: '这时候还没进城' },
            { kind: 'character', ref: '林晚是年轻的捕快', quote: '林晚纵身跳进河里游到了对岸', why: '这句是模型编的' },
            { why: '整体节奏太快' },
          ])}`,
        );
      }
      // 找伏笔
      if (last.includes('找出这一章里新埋下的伏笔')) return reply(fsMode === 'garbage' ? '{}' : JSON.stringify(FS_FOUND));
      // 顺一遍
      if (last.includes('（要顺一遍的这一章）】')) {
        const m = /（要顺一遍的这一章）】\n([\s\S]*?)\n\n第 \d+ 章的内容改过了/.exec(last);
        const content = m?.[1] ?? '';
        if (smoothMode === 'empty') return reply('');
        if (smoothMode === 'same') return reply(content);
        if (smoothMode === 'short') return reply(content.split('\n').slice(0, 1).join('\n'));
        const lines = content.split('\n');
        lines[1] = SMOOTH_NEW;
        return reply(lines.join('\n'));
      }
      // 局部改写
      if (last.includes('<<<改写开始>>>')) return reply('雨停了，他收起剑，转身走进巷子。');
      // 再写一条路
      if (last.includes('已经写过的版本')) {
        altNo++;
        const body = Array.from({ length: 30 }, (_, i) => `另一条路${altNo}的第${i + 1}句。`).join('');
        if (writeMode === 'slow') return sse(res, `另一条路标题${altNo}\n${body}\n${SEP}\n另一条路摘要${altNo}`, 6, 50);
        return reply(`另一条路标题${altNo}\n这是另一条路${altNo}的正文。她没有上船。\n另一条路${altNo}的第二段。\n${SEP}\n另一条路摘要${altNo}`, 12, 6);
      }
      replyNo++;
      reply(`新章标题${replyNo}\n这是模型写的第${replyNo}次正文。雨一直下。\n第二段内容${replyNo}。\n第三段内容${replyNo}。\n${SEP}\n模型摘要${replyNo}`, 12, 6);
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
/** 抓到的 chat/completions 请求体（route 拦截） */
const bodies = [];
await page.route('**/chat/completions', async (route) => {
  try {
    bodies.push(route.request().postDataJSON());
  } catch {
    bodies.push(null);
  }
  await route.continue();
});
const sysOf = (b) => String(b?.messages?.find((m) => m.role === 'system')?.content ?? '');
const userOf = (b) => String(b?.messages?.filter((m) => m.role === 'user').pop()?.content ?? '');
const lastBody = () => bodies[bodies.length - 1];
/** 做一件事，返回这件事发出了几次模型请求。 */
async function calls(fn) {
  const before = bodies.length;
  await fn();
  await page.waitForTimeout(350);
  return bodies.length - before;
}

await page.addInitScript(() => {
  window.__nv = {
    overflowing(rootSel) {
      const root = document.querySelector(rootSel);
      if (!root) return ['<没有这个元素>'];
      const out = [];
      if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push('html');
      for (const el of [root, ...root.querySelectorAll('*')]) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.display === 'inline') continue;
        if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'hidden' && cs.overflowX !== 'clip' && cs.textOverflow !== 'ellipsis') {
          out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} ${el.scrollWidth}>${el.clientWidth}`);
        }
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.right > window.innerWidth + 1 && cs.position !== 'fixed' && !el.closest('[data-hidden="true"]')) {
          out.push(`${el.tagName.toLowerCase()} 超出右边 ${Math.round(r.right)}`);
        }
      }
      return out.slice(0, 5);
    },
    small(selectors) {
      const out = [];
      for (const sel of selectors) {
        const els = [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length > 0);
        if (els.length === 0) out.push(`${sel} 没找到`);
        for (const el of els) {
          const r = el.getBoundingClientRect();
          if (r.height < 43.5 || r.width < 43.5) out.push(`${sel} ${Math.round(r.width)}×${Math.round(r.height)}`);
        }
      }
      return out;
    },
  };
});
const overflowing = (sel) => page.evaluate((s) => window.__nv.overflowing(s), sel);
const small = (sels) => page.evaluate((s) => window.__nv.small(s), sels);
/** 一个新界面：没有横向溢出、列出的按钮都够 44px。 */
async function fits(name, rootSel, sels) {
  const o = await overflowing(rootSel);
  const s = await small(sels);
  check(`${name}：没有横向溢出、按钮够 44px`, o.length === 0 && s.length === 0, JSON.stringify([o, s]));
}

const closeToasts = async () => {
  for (let i = 0; i < 6; i++) {
    const close = page.locator('button[aria-label="关闭提示"]').first();
    if (!(await close.count())) break;
    await close.click({ force: true }).catch(() => {});
    await page.waitForTimeout(200);
  }
};
const shot = async (name) => {
  if (!SHOTS) return;
  await closeToasts();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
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
const book = () =>
  page.evaluate(() => {
    const s = window.__rpnowStore.getState().novel;
    return s.books.find((b) => b.id === 'book_old_1') ?? null;
  });
const chapters = async () => (await book())?.chapters ?? [];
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
const idbGet = (key) =>
  idb(`const r = db.transaction('keyval').objectStore('keyval').get(arg); r.onsuccess = () => { db.close(); resolve(r.result ?? null); }; r.onerror = () => reject(r.error);`, key);
const idbPut = (key, value) =>
  idb(`const tx = db.transaction('keyval', 'readwrite'); tx.objectStore('keyval').put(arg.value, arg.key); tx.oncomplete = () => { db.close(); resolve(true); }; tx.onerror = () => reject(tx.error);`, { key, value });
const history = async () => (await idbGet('rpnow:novel:history:book_old_1')) ?? { snapshots: [] };
const snapCount = async () => (await history()).snapshots.length;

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
const setPaper = async (paper) => {
  await page.evaluate((p) => {
    const s = window.__rpnowStore.getState();
    s.setSettings({ novelReader: { ...(s.settings.novelReader ?? {}), paper: p } });
  }, paper);
  await page.waitForTimeout(250);
};
const reader = () => page.locator('[data-novel-reader]');
const live = () => page.locator('[data-novel-live]');
const editor = () => page.locator('[data-novel-editor]');
const historyOverlay = () => page.locator('[data-novel-history]');
const drift = () => page.locator('[data-novel-drift]');
const fsBook = () => page.locator('[data-novel-foreshadow]');
const smooth = () => page.locator('[data-novel-smooth]');
const alts = () => page.locator('[data-novel-alts]');
const notice = () => page.locator('[data-mismatch-notice]');
async function confirmDialog(text) {
  const btn = page.locator('[role="dialog"][data-state="open"] button', { hasText: new RegExp(`^${text}$`) }).first();
  await btn.waitFor({ state: 'visible', timeout: 5000 });
  await btn.click();
  await page.waitForTimeout(400);
}
async function chapterMenu(i, item) {
  await chapterLi(i).scrollIntoViewIfNeeded();
  await chapterLi(i).locator(`button[aria-label="第 ${i + 1} 章的更多操作"]`).click();
  await page.locator('[role="menuitem"]', { hasText: item }).first().click();
  await page.waitForTimeout(400);
}
async function toChapters() {
  await go('#novel-chapters');
  await writeBtn().waitFor({ timeout: 15000 });
}
/** 手动改第 i 章的正文（走编辑页 → 保存）。 */
async function editChapter(i, fn, title) {
  await chapterMenu(i, '编辑');
  await editor().waitFor({ state: 'visible', timeout: 8000 });
  const area = editor().locator('textarea[aria-label="章节正文"]');
  if (fn) await area.fill(fn(await area.inputValue()));
  if (title) await editor().locator('[aria-label="章节标题"]').fill(title);
  await editor().locator('button', { hasText: /^保存$/ }).click();
  await waitFor(async () => (await editor().count()) === 0, 8000);
  await page.waitForTimeout(300);
}
const dismissNotice = async () => {
  await page.locator('[data-mismatch-dismiss]').click();
  await gone('[data-mismatch-notice]');
};

/* ------------------------------------------------------------ 0. 旧格式数据 */
console.log('# 旧格式数据');
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready();
await page.evaluate(async (port) => {
  const s = window.__rpnowStore.getState();
  await s.saveLLMConnection({ id: 'conn_mock', name: 'Mock', provider: 'custom', baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'mock-key', defaultModel: 'mock-model' });
  s.setSettings({ defaultConnectionId: 'conn_mock' });
  s.setSettings({ onboardingCompleted: true });
  // 应用默认是深色，小说默认跟随应用；这里先定成浅色纸，深色和护眼在后面单独看
  s.setSettings({ novelReader: { ...(s.settings.novelReader ?? {}), paper: 'light' } });
}, PORT);

const para = (n, k) => `第${k}段：他把手按在剑柄上，听见巷子深处传来一声很轻的咳嗽，像是有人在等他（${n}-${k}）。`;
const oldContent = (n) => Array.from({ length: 6 }, (_, k) => para(n, k + 1)).join('\n');
/** 老版本写进去的样子：没有 id / alts / drift / mismatch / foreshadows / draftInstruction 这些新字段 */
const OLD_STATE = {
  books: [
    {
      id: 'book_old_1',
      title: '旧格式的书',
      worldView: '常年下雨的边陲小镇。',
      outline: '大纲标记：第一卷进城，第二卷背叛，林晚要找到失踪的师父。',
      wordGoal: 0,
      negativePrompt: '',
      isAdultMode: false,
      characters: [
        { id: '1', name: '林晚', role: '主角', desc: '年轻的捕快' },
        { id: '2', name: '阿尔', role: '主角的师父', desc: '银发剑士' },
      ],
      chapters: [1, 2, 3, 4, 5].map((n) => ({
        title: `旧章${n}`,
        content: oldContent(n),
        summary: `旧摘要${n}号`,
        wordCount: [...oldContent(n)].length,
        comments: [],
      })),
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    },
  ],
  activeBookId: 'book_old_1',
};
await idbPut('rpnow:novel', OLD_STATE);
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
const loaded = await page.evaluate(() => window.__rpnowStore.getState().novel);
check('旧格式数据原样读出来（一字不差）', JSON.stringify(loaded) === JSON.stringify(OLD_STATE));
await toChapters();
check('旧格式的书：目录页照常打开，5 章都在', (await page.locator('[data-chapter-row]').count()) === 5);
check('旧格式的书：没有「可能对不上」提示、没有伏笔提醒、没有分支提示', (await notice().count()) === 0 && (await page.locator('[data-foreshadow-reminder]').count()) === 0 && (await page.locator('[data-alt-callout]').count()) === 0);
check('目录页有「伏笔本」入口，写着还没有', (await page.locator('[data-foreshadow-open]').innerText()).includes('还没有'));
check('最后一章下面有「再写一条路」和「检查有没有跑偏（会多调用一次模型）」', (await page.locator('[data-last-tools] [data-alt-open]').count()) === 1 && (await page.locator('[data-last-tools] [data-drift-open]').innerText()).includes('会多调用一次模型'));
check('只有最后一章有这两个入口', (await page.locator('[data-last-tools]').count()) === 1 && (await chapterLi(4).locator('[data-last-tools]').count()) === 1);
check('打开目录页、还没点任何东西：一次模型调用都没有，书也没被改', bodies.length === 0 && JSON.stringify(await page.evaluate(() => window.__rpnowStore.getState().novel)) === JSON.stringify(OLD_STATE));
await shot('01-chapters-old-book');

// 铁律 + 书评模型（跑偏检查要用）
await go('#novel-settings');
await page.locator('[data-novel-rules]').waitFor({ timeout: 15000 });
await page.locator('#nv-rule-add').fill('林晚不会游泳。');
await page.locator('[data-add-line="nv-rule-add"]').click();
await page.waitForTimeout(300);
await page.locator('#nv-rule-add').fill('这座城没有冬天。');
await page.locator('[data-add-line="nv-rule-add"]').click();
await page.waitForTimeout(300);
await page.locator('[data-rule-row]').nth(1).locator('button[role="switch"]').click();
await page.locator('[data-models-toggle]').click();
// 模型框改成了选择弹层（可选、可手动输入）：这里走手动输入
await page.locator('#nv-review-model').click();
await page.locator('[data-model-sheet="nv-review-model"] [data-model-custom]').fill('review-model');
await page.locator('[data-model-sheet="nv-review-model"] [data-model-custom-use]').click();
await page.locator('[data-model-sheet]').waitFor({ state: 'detached', timeout: 5000 });
await page.waitForTimeout(400);
await toChapters();

/* ------------------------------------------------------------ 13. 跑偏检查 */
console.log('# 跑偏检查');
const hhmm = (ms) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms));
{
  const ch5Before = (await chapters())[4].content;
  const n = await calls(async () => {
    await page.locator('[data-drift-open]').click();
    await drift().waitFor({ state: 'visible', timeout: 8000 });
    await waitFor(async () => (await page.locator('[data-drift-result]').count()) > 0, 20000);
  });
  check('点「检查有没有跑偏」：只调用一次模型', n === 1, String(n));
  const b = lastBody();
  const u = userOf(b);
  check('跑偏检查用的是「书评模型」', b?.model === 'review-model', String(b?.model));
  check('请求里有大纲、打开的铁律（关掉的不发）、角色设定', u.includes('【故事大纲】\n大纲标记') && u.includes('1. 林晚不会游泳。') && !u.includes('这座城没有冬天') && u.includes('【角色设定】') && u.includes('年轻的捕快'));
  check('请求里有要检查的这一章全文，前面的章节只发梗概', u.includes('【要检查的这一章：第 5 章 旧章5】') && u.includes(para(5, 6)) && u.includes('第 1 章 旧章1：旧摘要1号') && !u.includes(para(1, 1)));
  check('请求里要求只输出 JSON、原话要一字不差', u.includes('只输出一个 JSON 数组') && u.includes('一字不差') && sysOf(b).includes('审稿编辑'));

  const quotes = await page.locator('[data-drift-finding] [data-drift-quote]').allInnerTexts();
  check('对得上原文的 2 条列出来，原话高亮', quotes.length === 2 && quotes[0].trim() === '第3段：他把手按在剑柄上' && quotes[1].trim() === '像是有人在等他（5-5）', JSON.stringify(quotes));
  check('高亮的原话都真的在这一章里', quotes.every((q) => ch5Before.includes(q.trim())));
  const un = await page.locator('[data-drift-unverified]').innerText();
  check('模型编的原话不当原文显示：单列在「没对上原文」里并写明', (await page.locator('[data-drift-unverified-item]').count()) === 2 && un.includes('这一章里没有这句') && un.includes('林晚纵身跳进河里游到了对岸') && !quotes.join('').includes('跳进河里'), un);
  check('没对上原文的那几条没有「去看这一段」「改写这一段」', (await page.locator('[data-drift-unverified] [data-drift-jump], [data-drift-unverified] [data-drift-fix]').count()) === 0);
  check('每条写明是哪一类、和哪一条冲突、为什么', (await page.locator('[data-drift-finding]').first().innerText()).includes('违背铁律') && (await page.locator('[data-drift-finding]').first().innerText()).includes('林晚不会游泳。') && (await page.locator('[data-drift-finding]').first().innerText()).includes('这里写得像他要下水'));
  const stored = (await chapters())[4];
  check('结果存在这一章上（4 条，2 条对上原文），正文一个字没动', stored.drift?.findings.length === 4 && stored.drift.findings.filter((f) => f.verified).length === 2 && stored.content === ch5Before);
  check('结果带检查时间（按本地时间显示）', (await page.locator('[data-drift-time]').innerText()).includes(hhmm(stored.drift.at)), `${await page.locator('[data-drift-time]').innerText()} vs ${hhmm(stored.drift?.at)}`);
  await fits('跑偏检查页', '[data-novel-drift]', ['[data-drift-run]', '[data-drift-jump]', '[data-drift-fix]', '[data-novel-drift] button[aria-label="返回目录"]']);
  check('重新检查的按钮写明会调用模型', (await page.locator('[data-drift-run]').innerText()).includes('会多调用一次模型'));
  await shot('02-drift-findings');
  await drift().locator('[data-drift-unverified]').scrollIntoViewIfNeeded();
  await shot('03-drift-unverified');

  // 去看这一段
  const jumpCalls = await calls(async () => {
    await page.locator('[data-drift-finding="0"] [data-drift-jump]').click();
    await reader().waitFor({ state: 'visible', timeout: 8000 });
  });
  const marked = await page.locator('[data-reader-body] p[data-para="2"] mark[data-drift-mark]').allInnerTexts();
  check('去看这一段：打开阅读页，那句话在第 3 段里高亮', marked.length === 1 && marked[0] === '第3段：他把手按在剑柄上', JSON.stringify(marked));
  check('高亮的那一段滚到了屏幕里', await page.locator('[data-reader-body] p[data-para="2"]').evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.top < window.innerHeight; }));
  check('去看这一段不调用模型', jumpCalls === 0);
  await shot('04-drift-reader-highlight');
  await reader().locator('button[aria-label="关闭阅读"]').click();
  await page.waitForTimeout(400);
  check('关掉阅读页回到检查结果，不会重新检查', (await drift().count()) === 1 && (await page.locator('[data-drift-finding]').count()) === 2 && bodies.length === 1);

  // 改写这一段：放弃
  const snaps = await snapCount();
  const openFix = async () => {
    await page.locator('[data-drift-finding="1"] [data-drift-fix]').click();
    await page.locator('[data-passage-sheet]').waitFor({ timeout: 8000 });
  };
  const fixOpenCalls = await calls(openFix);
  check('改写这一段：直接打开局部改写，说明已经填好', (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'ask' && (await page.locator('#nv-passage-instruction').inputValue()) === '这一段偏离了大纲「第一卷进城」：这时候还没进城。请改掉冲突的地方，别的尽量不动。', await page.locator('#nv-passage-instruction').inputValue());
  check('改写的是那句话所在的第 5 段', (await page.locator('[data-passage-quote]').innerText()).includes('（5-5）'));
  check('打开改写还没调用模型', fixOpenCalls === 0);
  await shot('05-drift-fix-prefilled');
  const runCalls = await calls(async () => {
    await page.locator('[data-passage-run]').click();
    await waitFor(async () => (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'review', 20000);
  });
  check('点改写才调用一次模型，说明进了请求', runCalls === 1 && userOf(lastBody()).includes('这一段偏离了大纲'));
  await page.locator('[data-passage-discard]').click();
  await gone('[data-passage-sheet]');
  check('放弃：这一章一个字没变，也没留历史版本', (await chapters())[4].content === ch5Before && (await snapCount()) === snaps);
  await reader().locator('button[aria-label="关闭阅读"]').click();
  await page.waitForTimeout(400);

  // 改写这一段：采用
  await openFix();
  const acceptCalls = await calls(async () => {
    await page.locator('[data-passage-run]').click();
    await waitFor(async () => (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'review', 20000);
    await page.locator('[data-passage-accept]').click();
    await gone('[data-passage-sheet]');
  });
  const after = (await chapters())[4].content.split('\n');
  const before = ch5Before.split('\n');
  check('采用：只换了第 5 段，别的一个字没动，调用一次模型', acceptCalls === 1 && after.length === before.length && after[4] === '雨停了，他收起剑，转身走进巷子。' && after.every((l, i) => i === 4 || l === before[i]));
  check('采用前留了历史版本', (await snapCount()) === snaps + 1);
  await reader().locator('button[aria-label="关闭阅读"]').click();
  await page.waitForTimeout(400);
  check('这一章改过后，检查结果标成「可能已经过时」', (await drift().getAttribute('data-drift-stale')) === 'true' && (await page.locator('[data-drift-stale-note]').count()) === 1);
  check('已经不在正文里的那句，不再给「去看这一段」', (await page.locator('[data-drift-finding="1"] [data-drift-jump]').count()) === 0 && (await page.locator('[data-drift-finding="1"]').innerText()).includes('已经不在这一章里了'));
  await shot('06-drift-stale');
  await drift().locator('button[aria-label="返回目录"]').click();
  await gone('[data-novel-drift]');
  check('目录里这一章写着检查结果已过时', (await chapterLi(4).locator('[data-drift-badge]').innerText()).includes('已过时'));
  check('改的是最后一章：不出「后面可能对不上」的提示', (await notice().count()) === 0);
}
{
  // 第 1 章：从菜单进，不自动检查
  const n0 = await calls(async () => {
    await chapterMenu(0, '跑偏检查');
    await drift().waitFor({ state: 'visible', timeout: 8000 });
  });
  check('从章节菜单进「跑偏检查」：不自动调用模型，写着还没检查过', n0 === 0 && (await page.locator('[data-drift-never]').count()) === 1 && (await page.locator('[data-drift-run]').innerText()) .includes('检查有没有跑偏（会多调用一次模型）'));
  await shot('07-drift-never');
  driftMode = 'clean';
  const n1 = await calls(async () => {
    await page.locator('[data-drift-run]').click();
    await page.locator('[data-drift-clean]').waitFor({ timeout: 20000 });
  });
  check('没有冲突：写着「没发现冲突」，调用一次模型', n1 === 1 && (await page.locator('[data-drift-clean]').innerText()).includes('没发现冲突'));
  await shot('08-drift-clean');
  const cleanAt = (await chapters())[0].drift?.at;
  driftMode = 'garbage';
  const n2 = await calls(async () => {
    await page.locator('[data-drift-run]').click();
    await page.locator('[data-drift-error]').waitFor({ timeout: 20000 });
  });
  check('模型回的不是约定格式：报「没查成」，不当成没冲突', n2 === 1 && (await page.locator('[data-drift-error]').innerText()).includes('看不懂') && (await page.locator('[data-drift-error]').innerText()).includes('上一次的结果'));
  check('没查成时上一次的结果原样留着', (await chapters())[0].drift?.at === cleanAt && (await chapters())[0].drift?.findings.length === 0);
  await shot('09-drift-unreadable');
  driftMode = 'http500';
  const n3 = await calls(async () => {
    await page.locator('[data-drift-run]').click();
    await waitFor(async () => (await drift().getAttribute('data-drift-state')) === 'error' && !(await page.locator('[data-drift-error]').innerText()).includes('看不懂'), 30000);
  });
  check('接口出错：报错、不改结果、不崩', n3 >= 1 && (await chapters())[0].drift?.at === cleanAt && (await page.locator('[data-drift-run]').count()) === 1, String(n3));
  driftMode = 'findings';
  await drift().locator('button[aria-label="返回目录"]').click();
  await gone('[data-novel-drift]');
  check('目录里第 1 章写着没发现冲突', (await chapterLi(0).locator('[data-drift-badge]').innerText()).includes('没发现冲突'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await toChapters();
  check('刷新后：两章的检查结果都还在', (await chapters())[0].drift?.findings.length === 0 && (await chapters())[4].drift?.findings.length === 4 && (await page.locator('[data-drift-badge]').count()) === 2);
}

/* ------------------------------------------------------------ 11. 改了中间章节后的提示 */
console.log('# 改了中间章节后的提示');
const titleOf = async () => ((await notice().count()) ? (await page.locator('[data-mismatch-title]').innerText()).trim() : '');
{
  const base = bodies.length;
  await editChapter(1, null, '新标题2');
  check('只改标题：不提示', (await notice().count()) === 0 && (await chapters())[1].title === '新标题2');
  await editChapter(4, (c) => `${c}\n最后一章加的一句。`);
  check('改最后一章：不提示', (await notice().count()) === 0);

  await editChapter(1, (c) => c.replace('（2-1）', '（2-1 手动改过）'));
  check('手动改第 2 章并保存：出现「第 2 章改过，后面 3 章可能对不上」', (await titleOf()) === '第 2 章改过，后面 3 章可能对不上', await titleOf());
  const marks = await Promise.all([0, 1, 2, 3, 4].map((i) => chapterLi(i).locator('[data-chapter-offbeat]').count()));
  check('后面 3 章在目录里标了「可能对不上」，前面的不标', JSON.stringify(marks) === '[0,0,1,1,1]', JSON.stringify(marks));
  const bk = await book();
  check('标记存在书上：记着是哪一章、什么时候改的、哪几章待看', bk.mismatch?.chapterId === bk.chapters[1].id && typeof bk.mismatch.at === 'number' && bk.mismatch.pending.length === 3);
  check('出提示是纯代码判断：没有调用模型', bodies.length === base);
  await fits('提示', 'main [data-nv-root]', ['[data-mismatch-smooth]', '[data-mismatch-dismiss]']);
  await notice().scrollIntoViewIfNeeded();
  await shot('10-mismatch-notice');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await toChapters();
  check('刷新后提示还在', (await titleOf()) === '第 2 章改过，后面 3 章可能对不上');
  const beforeDismiss = JSON.stringify((await chapters()).map((c) => c.content));
  await dismissNotice();
  check('点「不用管」：提示没了，章节一个字没动，不调用模型', (await book()).mismatch === undefined && JSON.stringify((await chapters()).map((c) => c.content)) === beforeDismiss && bodies.length === base && (await page.locator('[data-chapter-offbeat]').count()) === 0);

  // 重写中间一章
  const nRewrite = await calls(async () => {
    await chapterMenu(2, '重写');
    await page.locator('#nv-rewrite-instruction').waitFor({ timeout: 8000 });
    await page.locator('button:has-text("开始重写")').click();
    await page.waitForTimeout(600);
    await waitIdle();
  });
  check('重写第 3 章（一次调用）：出现「第 3 章改过，后面 2 章可能对不上」', nRewrite === 1 && (await titleOf()) === '第 3 章改过，后面 2 章可能对不上', `${nRewrite} ${await titleOf()}`);

  // 查找替换（改的是已经待看的第 4 章）
  await go('#novel-search');
  await page.locator('#nv-find').waitFor({ timeout: 8000 });
  await page.locator('#nv-find').fill('（4-2）');
  await page.locator('button:has-text("查找全部")').click();
  await page.waitForTimeout(400);
  await page.locator('#nv-replace').fill('（4-2 换过）');
  await page.locator('button:has-text("替换当前")').click();
  await confirmDialog('替换');
  await page.waitForTimeout(500);
  await toChapters();
  check('查找替换改了第 4 章：提示还是从第 3 章算起，第 4 章仍然待看', (await chapters())[3].content.includes('（4-2 换过）') && (await titleOf()) === '第 3 章改过，后面 2 章可能对不上', await titleOf());
  await dismissNotice();
  await go('#novel-search');
  await page.locator('#nv-find').waitFor({ timeout: 8000 });
  await page.locator('#nv-find').fill('（4-3）');
  await page.locator('button:has-text("查找全部")').click();
  await page.waitForTimeout(400);
  await page.locator('#nv-replace').fill('（4-3 换过）');
  await page.locator('button:has-text("替换当前")').click();
  await confirmDialog('替换');
  await page.waitForTimeout(500);
  await toChapters();
  check('单独查找替换第 4 章：出现「第 4 章改过，后面 1 章可能对不上」', (await titleOf()) === '第 4 章改过，后面 1 章可能对不上', await titleOf());

  // 局部改写第 1 章
  const nPassage = await calls(async () => {
    await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
    await reader().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-pick-enter]').click();
    await page.locator('[data-reader-body] p[data-para="1"]').click();
    await page.locator('[data-passage-sheet]').waitFor({ timeout: 8000 });
    await page.locator('[data-passage-choose="rewrite"]').click();
    await page.locator('[data-passage-run]').click();
    await waitFor(async () => (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'review', 20000);
    await page.locator('[data-passage-accept]').click();
    await gone('[data-passage-sheet]');
    await page.locator('[data-pick-exit]').click().catch(() => {});
    await reader().locator('button[aria-label="关闭阅读"]').click();
    await page.waitForTimeout(400);
  });
  check('局部改写第 1 章并采用（一次调用）：提示改成从第 1 章算起，后面 4 章', nPassage === 1 && (await titleOf()) === '第 1 章改过，后面 4 章可能对不上', `${nPassage} ${await titleOf()}`);
  check('第 1 章改过后，它的跑偏检查结果也标成过时', (await chapterLi(0).locator('[data-drift-badge]').innerText()).includes('已过时'));
  await dismissNotice();

  // 回退历史版本（第 2 章回到手动改之前）
  await chapterMenu(1, '历史版本');
  await historyOverlay().waitFor({ state: 'visible', timeout: 8000 });
  await historyOverlay().locator('[data-snapshot-id]').first().click();
  await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible', timeout: 5000 });
  await historyOverlay().locator('button:has-text("回退到这个版本")').click();
  await confirmDialog('回退');
  await page.waitForTimeout(600);
  await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
  await page.waitForTimeout(400);
  check('第 2 章回退到历史版本：出现「第 2 章改过，后面 3 章可能对不上」', (await titleOf()) === '第 2 章改过，后面 3 章可能对不上' && !(await chapters())[1].content.includes('手动改过'), await titleOf());
}

console.log('# 按新内容顺一遍');
{
  const before = await chapters();
  const snaps = await snapCount();
  const nOpen = await calls(async () => {
    await page.locator('[data-mismatch-smooth]').click();
    await smooth().waitFor({ state: 'visible', timeout: 8000 });
  });
  check('点「按新内容顺一遍」：先说明要调用几次，这时还没调用', nOpen === 0 && (await smooth().getAttribute('data-smooth-step')) === 'intro' && (await page.locator('[data-smooth-cost]').innerText()).includes('最多 3 次') && (await page.locator('[data-smooth-start]').innerText()).includes('调用一次模型'), await page.locator('[data-smooth-cost]').innerText());
  await fits('顺一遍说明页', '[data-novel-smooth]', ['[data-smooth-start]', '[data-novel-smooth] button[aria-label]']);
  await shot('11-smooth-intro');
  smoothMode = 'change';
  const n1 = await calls(async () => {
    await page.locator('[data-smooth-start]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'review', 20000);
  });
  const u = userOf(lastBody());
  check('开始：只为第 3 章调用一次模型', n1 === 1 && u.includes('第 2 章的内容改过了，第 3 章') && u.includes('（要顺一遍的这一章）】\n' + before[2].content));
  check('请求里把改过的第 2 章全文带上并标明以它为准，要求最小改动', u.includes('（刚改过，以它为准）】\n' + before[1].content) && u.includes('只做最小的改动') && !u.includes('旧摘要2号'));
  check('先给看对比：删的红、加的绿', (await page.locator('[data-smooth-diff] [data-diff-row="add"]').count()) >= 1 && (await page.locator('[data-smooth-diff]').innerText()).includes('顺过的一句') && (await page.locator('[data-smooth-diff] [data-diff-row="del"]').count()) >= 1);
  check('看对比时还没写进去', (await chapters())[2].content === before[2].content && (await snapCount()) === snaps);
  check('写明跳过 / 采用后会接着看下一章并再调用一次模型', (await page.locator('[data-smooth-next-hint]').innerText()).includes('再调用一次模型'));
  await fits('顺一遍对比页', '[data-novel-smooth]', ['[data-smooth-adopt]', '[data-smooth-skip]', '[data-smooth-stop]']);
  await shot('12-smooth-review');

  // 跳过第 3 章 → 自动看第 4 章
  const n2 = await calls(async () => {
    await page.locator('[data-smooth-skip]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'review' && (await smooth().innerText()).includes('第 4 章'), 20000);
  });
  check('跳过第 3 章：这一章一个字没变、没留历史版本，接着为第 4 章调用一次', n2 === 1 && (await chapters())[2].content === before[2].content && (await snapCount()) === snaps && (await book()).mismatch.pending.length === 2, String(n2));

  // 采用第 4 章 → 第 5 章不用改
  smoothMode = 'same';
  const n3 = await calls(async () => {
    await page.locator('[data-smooth-adopt]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'same', 20000);
  });
  const now = await chapters();
  const l4 = now[3].content.split('\n');
  const o4 = before[3].content.split('\n');
  check('采用第 4 章：只有顺过的那句变了，接着为第 5 章调用一次', n3 === 1 && l4.length === o4.length && l4[1] === SMOOTH_NEW && l4.every((l, i) => i === 1 || l === o4[i]));
  {
    const h = await history();
    const last = h.snapshots[h.snapshots.length - 1];
    check('采用前把第 4 章原样存进了历史版本（顺一遍前）', h.snapshots.length === snaps + 1 && last.reason === '顺一遍前' && last.chapter?.content === before[3].content, JSON.stringify([h.snapshots.length, snaps, last?.reason]));
  }
  check('模型原样返回第 5 章：算不用改，不写、不留版本', (await page.locator('[data-smooth-same]').count()) === 1 && now[4].content === before[4].content && (await snapCount()) === snaps + 1);
  await shot('13-smooth-same');
  const n4 = await calls(async () => {
    await page.locator('[data-smooth-next]').click();
    await page.locator('[data-smooth-done]').waitFor({ timeout: 8000 });
  });
  check('最后一章看完：不再调用模型，小结写明各几章、一共 3 次', n4 === 0 && (await page.locator('[data-smooth-done]').innerText()).includes('采用了 1 章，跳过 1 章，不用改的 1 章。一共调用了 3 次模型'), await page.locator('[data-smooth-done]').innerText());
  await shot('14-smooth-done');
  await page.locator('[data-smooth-finish]').click();
  await gone('[data-novel-smooth]');
  check('顺完：提示没了；采用顺出来的改动不会再触发新的提示', (await notice().count()) === 0 && (await book()).mismatch === undefined);
}
{
  // 太短的回复有警告；没内容能重试；随时能停
  await editChapter(1, (c) => c.replace('（2-2）', '（2-2 又改了）'));
  check('再改第 2 章：提示又出现', (await titleOf()) === '第 2 章改过，后面 3 章可能对不上');
  const before = await chapters();
  const snaps = await snapCount();
  await page.locator('[data-mismatch-smooth]').click();
  await smooth().waitFor({ state: 'visible', timeout: 8000 });
  smoothMode = 'short';
  const n1 = await calls(async () => {
    await page.locator('[data-smooth-start]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'review', 20000);
  });
  check('模型回得太短：对比照给，但有醒目的警告', n1 === 1 && (await page.locator('[data-smooth-short]').count()) === 1);
  await shot('15-smooth-short-warning');
  const nStop = await calls(async () => {
    await smooth().locator('[data-smooth-stop]').click();
    await gone('[data-novel-smooth]');
  });
  check('点「停下」：不再调用模型，什么都没改，剩下 3 章的提示还在', nStop === 0 && JSON.stringify((await chapters()).map((c) => c.content)) === JSON.stringify(before.map((c) => c.content)) && (await snapCount()) === snaps && (await titleOf()) === '第 2 章改过，后面 3 章可能对不上');
  await page.locator('[data-mismatch-smooth]').click();
  await smooth().waitFor({ state: 'visible', timeout: 8000 });
  smoothMode = 'empty';
  const n2 = await calls(async () => {
    await page.locator('[data-smooth-start]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'error', 20000);
  });
  check('模型没给内容：报错、什么都不改，可以再试或跳过', n2 === 1 && (await page.locator('[data-smooth-error]').count()) === 1 && (await page.locator('[data-smooth-retry]').innerText()).includes('再调用一次模型') && (await chapters())[2].content === before[2].content);
  await shot('16-smooth-error');
  smoothMode = 'change';
  const n3 = await calls(async () => {
    await page.locator('[data-smooth-retry]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'review', 20000);
  });
  check('再试一次：调用一次，拿到对比', n3 === 1);
  await smooth().locator('[data-smooth-stop]').click();
  await gone('[data-novel-smooth]');
  await dismissNotice();
}

/* ------------------------------------------------------------ 14. 伏笔本 */
console.log('# 伏笔本');
const fsList = async () => (await book()).foreshadows ?? [];
const fsMenu = async (group, n, item) => {
  await fsBook().locator(`button[aria-label="${group}的第 ${n} 条伏笔的更多操作"]`).click();
  await page.locator('[role="menuitem"]', { hasText: item }).first().click();
  await page.waitForTimeout(350);
};
const addForeshadow = async (text) => {
  await page.locator('#nv-foreshadow-add').fill(text);
  await page.locator('[data-add-line="nv-foreshadow-add"]').click();
  await page.waitForTimeout(350);
};
{
  const base = bodies.length;
  await page.locator('[data-foreshadow-open]').click();
  await fsBook().waitFor({ state: 'visible', timeout: 8000 });
  check('伏笔本打开是空的，写明每次写章节会带上没收的、最多 12 条', (await page.locator('[data-foreshadow-empty]').count()) === 1 && (await page.locator('[data-foreshadow-about]').innerText()).includes('最多 12 条') && (await page.locator('[data-foreshadow-about]').innerText()).includes('现在会带 0 条'));
  await shot('17-foreshadow-empty');
  await addForeshadow('林晚口袋里那封没拆的信');
  await addForeshadow('师父的剑为什么断了');
  await addForeshadow('城门上的旧告示');
  let list = await fsList();
  const cs = await chapters();
  check('手动加 3 条：默认记在最后一章（第 5 章）埋下', list.length === 3 && list.every((f) => f.plantedIn === cs[4].id && !f.resolved) && (await page.locator('[data-foreshadow-row]').first().locator('[data-foreshadow-where]').innerText()).includes('第 5 章埋下'));
  // 改文字
  await fsBook().locator('button[aria-label="修改伏笔：城门上的旧告示"]').click();
  await fsBook().locator('[data-line-editor] textarea, [data-line-editor] input').first().fill('城门上那张被撕掉一半的旧告示');
  await fsBook().locator('[data-line-editor] button', { hasText: /^保存$/ }).click();
  await page.waitForTimeout(350);
  check('能改文字', (await fsList())[2].text === '城门上那张被撕掉一半的旧告示');
  // 改埋下的章节
  await fsMenu('未收', 3, '改埋下的章节');
  await page.locator('[data-foreshadow-pick="planted"] [data-pick-chapter="1"]').click();
  await page.waitForTimeout(350);
  check('能改埋在哪一章', (await fsList())[2].plantedIn === cs[1].id);
  // 标为已收（选章节）
  await fsMenu('未收', 2, '标为已收');
  await page.locator('[data-foreshadow-pick="resolved"]').waitFor({ timeout: 5000 });
  await shot('18-foreshadow-pick-chapter');
  await page.locator('[data-foreshadow-pick="resolved"] [data-pick-chapter="3"]').click();
  await page.waitForTimeout(350);
  list = await fsList();
  check('标为已收并记下是第 4 章收的', list[1].resolved === true && list[1].resolvedIn === cs[3].id && (await page.locator('[data-foreshadow-done] [data-foreshadow-where]').innerText()).includes('第 4 章收了') && (await page.locator('[data-foreshadow-count]').innerText()).includes('未收 2 条 · 已收 1 条'));
  // 放回未收，再收一次（不标章节）
  await fsMenu('已收', 1, '放回未收');
  check('能放回未收', (await fsList()).every((f) => !f.resolved) && (await page.locator('[data-foreshadow-done]').count()) === 0);
  await fsMenu('未收', 2, '标为已收');
  await page.locator('[data-foreshadow-pick="resolved"] [data-pick-chapter="none"]').click();
  await page.waitForTimeout(350);
  list = await fsList();
  check('也可以只标已收、不标章节', list[1].resolved === true && list[1].resolvedIn === undefined);
  // 删
  await addForeshadow('要删掉的一条');
  await fsMenu('未收', 3, '删除');
  await confirmDialog('删除');
  check('删除要确认，删掉后列表少一条', (await fsList()).length === 3 && !(await fsList()).some((f) => f.text === '要删掉的一条'));
  check('以上手动操作全都不调用模型', bodies.length === base);
  await fits('伏笔本', '[data-novel-foreshadow]', ['[data-foreshadow-find]', '[data-add-line="nv-foreshadow-add"]', '[data-novel-foreshadow] button[aria-label="返回目录"]', '[data-foreshadow-row] button[aria-label$="更多操作"]']);
  await shot('19-foreshadow-list');

  // 从这一章找伏笔
  check('找伏笔的按钮写明会调用模型、不会自动加', (await page.locator('[data-foreshadow-find]').innerText()).includes('会多调用一次模型') && (await fsBook().innerText()).includes('不会自动加'));
  const n1 = await calls(async () => {
    await page.locator('[data-foreshadow-find]').click();
    await waitFor(async () => (await page.locator('[data-foreshadow-find-panel]').getAttribute('data-foreshadow-find-state')) === 'ready', 20000);
  });
  const u = userOf(lastBody());
  check('点了才调用一次模型；请求里是第 5 章和已经记了的伏笔', n1 === 1 && u.includes('【第 5 章 旧章5】') && u.includes('- 林晚口袋里那封没拆的信') && u.includes('找出这一章里新埋下的伏笔'));
  check('找到 3 条先列出来、都没勾，伏笔本没变', (await page.locator('[data-foreshadow-proposal]').count()) === 3 && (await page.locator('[data-foreshadow-proposal] input:checked').count()) === 0 && (await fsList()).length === 3 && (await page.locator('[data-foreshadow-accept]').isDisabled()));
  await page.locator('[data-foreshadow-proposal="0"] input[type="checkbox"]').check();
  await page.locator('[data-foreshadow-proposal="2"] input[type="checkbox"]').check();
  check('勾了 2 条，按钮写着加 2 条', (await page.locator('[data-foreshadow-accept]').innerText()).includes('加进伏笔本（2 条）'));
  await page.locator('[data-foreshadow-find-panel]').scrollIntoViewIfNeeded();
  await shot('20-foreshadow-proposals');
  await page.locator('[data-foreshadow-accept]').click();
  await page.waitForTimeout(400);
  list = await fsList();
  check('只加了勾选的 2 条，记在第 5 章埋下', list.length === 5 && list[3].text === FS_FOUND[0] && list[4].text === FS_FOUND[2] && list[3].plantedIn === cs[4].id && !list.some((f) => f.text === FS_FOUND[1]));
  fsMode = 'garbage';
  const n2 = await calls(async () => {
    await page.locator('[data-foreshadow-find]').click();
    await waitFor(async () => (await page.locator('[data-foreshadow-find-panel]').getAttribute('data-foreshadow-find-state')) === 'none', 20000);
  });
  check('模型回了乱七八糟的东西：说没找到，伏笔本不变，不崩', n2 === 1 && (await fsList()).length === 5);
  await page.locator('[data-foreshadow-discard]').click();
  fsMode = 'list';
  await fsBook().locator('button[aria-label="返回目录"]').click();
  await gone('[data-novel-foreshadow]');
  check('目录页「伏笔本」一行写着条数', (await page.locator('[data-foreshadow-open]').innerText()).includes('未收 4 条 · 已收 1 条'));
  check('主按钮下面写明这一章会带上没收的伏笔', (await page.locator('[data-apply-summary]').innerText()).includes('没收的伏笔 4 条'));

  // 从章节菜单找
  const n3 = await calls(async () => {
    await chapterMenu(1, '找伏笔');
    await fsBook().waitFor({ state: 'visible', timeout: 8000 });
    await waitFor(async () => (await page.locator('[data-foreshadow-find-panel]').getAttribute('data-foreshadow-find-state')) === 'ready', 20000);
  });
  check('章节菜单「找伏笔（会多调用一次模型）」：调用一次，找的是第 2 章，已经有的不重复列', n3 === 1 && userOf(lastBody()).includes('【第 2 章 新标题2】') && (await page.locator('[data-foreshadow-proposal]').count()) === 1 && (await page.locator('[data-foreshadow-find-panel]').innerText()).includes('第 2 章'));
  await page.locator('[data-foreshadow-discard]').click();
  await page.waitForTimeout(300);
  check('点「都不要」：伏笔本不变', (await fsList()).length === 5);
  await fsBook().locator('button[aria-label="返回目录"]').click();
  await gone('[data-novel-foreshadow]');

  // 快收尾的提醒
  const base2 = bodies.length;
  check('没设目标字数、没有细纲：不提醒', (await page.locator('[data-foreshadow-reminder]').count()) === 0);
  const total = (await chapters()).reduce((n, c) => n + c.wordCount, 0);
  await go('#novel-settings');
  await page.locator('#nv-goal').waitFor({ timeout: 8000 });
  await page.locator('#nv-goal').fill(String(Math.round(total / 0.9)));
  await page.waitForTimeout(400);
  await toChapters();
  check('字数到了目标的 80% 以上：出现「还有 4 条伏笔没收」', (await page.locator('[data-foreshadow-reminder]').innerText()).includes('还有 4 条伏笔没收') && (await page.locator('[data-foreshadow-reminder]').innerText()).includes('90%'), (await page.locator('[data-foreshadow-reminder]').count()) ? await page.locator('[data-foreshadow-reminder]').innerText() : '没有提醒');
  await page.locator('[data-foreshadow-reminder]').scrollIntoViewIfNeeded();
  await shot('21-foreshadow-reminder');
  await fits('伏笔提醒', 'main [data-nv-root]', ['[data-foreshadow-reminder] button', '[data-foreshadow-open]']);
  await page.locator('[data-foreshadow-reminder] button').click();
  await fsBook().waitFor({ state: 'visible', timeout: 8000 });
  check('提醒能点进伏笔本', (await page.locator('[data-foreshadow-open] , [data-foreshadow-row]').count()) > 0);
  await fsBook().locator('button[aria-label="返回目录"]').click();
  await gone('[data-novel-foreshadow]');
  await go('#novel-settings');
  await page.locator('#nv-goal').fill(String(total * 10));
  await page.waitForTimeout(400);
  await toChapters();
  check('离目标还远：不提醒；提醒也不调用模型', (await page.locator('[data-foreshadow-reminder]').count()) === 0 && bodies.length === base2);
}

/* ------------------------------------------------------------ 16. 评论区「采纳这条」 */
console.log('# 评论区「采纳这条」');
const instr = () => page.locator('#nv-instruction');
{
  await chapterMenu(4, '本章书评');
  const comments = chapterLi(4).locator('[data-chapter-comments]');
  await comments.waitFor({ timeout: 8000 });
  const nGen = await calls(async () => {
    await comments.locator('button:has-text("生成书评")').click();
    await waitFor(async () => (await comments.locator('[data-comment-adopt]').count()) === 3, 20000);
  });
  check('生成书评调用一次模型（原来就有的功能），每条评论有「采纳这条」', nGen === 1 && (await comments.locator('[data-comment-adopt]').count()) === 3);
  const base = bodies.length;
  const adopt = async (i) => {
    await comments.locator(`[data-comment-adopt="${i}"]`).scrollIntoViewIfNeeded();
    await comments.locator(`[data-comment-adopt="${i}"]`).click();
    await page.locator('[data-adopt-sheet]').waitFor({ timeout: 8000 });
  };
  await comments.locator('[data-comment-adopt="0"]').scrollIntoViewIfNeeded();
  await shot('22-comments-adopt-button');
  check('「采纳这条」够 44px', (await small(['[data-comment-adopt]'])).length === 0, JSON.stringify(await small(['[data-comment-adopt]'])));
  await adopt(0);
  check('点「采纳这条」：先给看要放进去的话，可以改，写明不调用模型', (await page.locator('#nv-adopt-text').inputValue()) === COMMENTS[0].content && (await page.locator('[data-adopt-sheet]').innerText()).includes('不会调用模型') && (await page.locator('[data-adopt-existing]').count()) === 0);
  await fits('采纳评论', '[data-novel-sheet]', ['[data-adopt-append]']);
  await shot('23-adopt-sheet');
  await page.locator('#nv-adopt-text').fill(`${COMMENTS[0].content}（改过）`);
  await page.locator('[data-adopt-append]').click();
  await gone('[data-adopt-sheet]');
  const c0 = `${COMMENTS[0].content}（改过）`;
  check('放进了本章指示（用的是改过的话），书上也存了', (await instr().inputValue()) === c0 && (await book()).draftInstruction === c0);
  check('有看得见的确认和「撤销」，输入框滚到了屏幕里', (await page.locator('[data-adopt-note]').count()) === 1 && (await page.locator('[data-adopt-undo]').count()) === 1 && (await instr().evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; })));
  await shot('24-adopt-confirmed');
  check('「撤销」够 44px', (await small(['[data-adopt-undo]'])).length === 0);
  await page.locator('[data-adopt-undo]').click();
  await page.waitForTimeout(300);
  check('撤销：本章指示回到空的', (await instr().inputValue()) === '' && (await book()).draftInstruction === undefined && (await page.locator('[data-adopt-note]').count()) === 0);

  // 已经有指示：问接在后面还是换掉
  await instr().fill('让两人第一次见面');
  await page.waitForTimeout(300);
  await adopt(1);
  check('已经填了指示：把现有的列出来，给「接在后面」和「换成这条」两个选择', (await page.locator('[data-adopt-existing]').innerText()).includes('让两人第一次见面') && (await page.locator('[data-adopt-append]').innerText()).includes('接在现有指示后面') && (await page.locator('[data-adopt-replace]').innerText()).includes('换成这条'));
  await shot('25-adopt-existing');
  await page.locator('[data-adopt-sheet] button:has-text("取消")').click();
  await gone('[data-adopt-sheet]');
  check('取消：原来的指示没被动', (await instr().inputValue()) === '让两人第一次见面');
  await adopt(1);
  await page.locator('[data-adopt-append]').click();
  await gone('[data-adopt-sheet]');
  check('接在后面：两句都在，用分号隔开', (await instr().inputValue()) === `让两人第一次见面；${COMMENTS[1].content}`, await instr().inputValue());
  await page.locator('[data-adopt-undo]').click();
  await page.waitForTimeout(300);
  check('撤销：回到采纳之前的那句', (await instr().inputValue()) === '让两人第一次见面');
  await adopt(1);
  await page.locator('[data-adopt-replace]').click();
  await gone('[data-adopt-sheet]');
  check('换成这条：只剩评论那句', (await instr().inputValue()) === COMMENTS[1].content);
  check('采纳 / 撤销全程不调用模型', bodies.length === base);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await toChapters();
  check('刷新后本章指示还在', (await instr().inputValue()) === COMMENTS[1].content);

  // 续写：指示和没收的伏笔进请求
  const nWrite = await calls(async () => {
    await writeBtn().click();
    await page.waitForTimeout(600);
    await waitIdle();
  });
  const u = userOf(lastBody());
  check('提笔续写：调用一次，采纳的评论作为本章指示进了请求', nWrite === 1 && u.includes(COMMENTS[1].content) && (await chapters()).length === 6, String(nWrite));
  check('没收的伏笔进了请求（带标题和条数），已收的不进', u.includes('【还没收的伏笔】（共 4 条') && u.includes('林晚口袋里那封没拆的信（第 5 章埋下）') && u.includes('城门上那张被撕掉一半的旧告示（第 2 章埋下）') && !u.includes('师父的剑为什么断了'));
  check('写完后本章指示清空', (await instr().inputValue()) === '' && (await book()).draftInstruction === undefined);
}

/* ------------------------------------------------------------ 10. 再写一条路 */
console.log('# 再写一条路');
{
  const before = await chapters();
  const last = before.length - 1; // 第 6 章
  const original = before[last];
  const snaps = await snapCount();
  check('最后一章（刚写的第 6 章）下面有「这一章再写一条路」', (await chapterLi(last).locator('[data-alt-open]').count()) === 1 && (await page.locator('[data-alt-open]').count()) === 1);
  const nOpen = await calls(async () => {
    await page.locator('[data-alt-open]').click();
    await page.locator('[data-alt-start]').waitFor({ timeout: 8000 });
  });
  check('点开先是说明：现在的原样留着；按钮写明会调用一次模型；这时还没调用', nOpen === 0 && (await page.locator('[data-alt-start]').innerText()).includes('原样留着') && (await page.locator('[data-alt-run]').innerText()).includes('会调用一次模型'));
  await fits('再写一条路说明', '[data-novel-sheet]', ['[data-alt-run]']);
  await shot('26-alt-start');
  await page.locator('#nv-alt-instruction').fill('这次让她留在岸上');
  const n1 = await calls(async () => {
    await page.locator('[data-alt-run]').click();
    await page.waitForTimeout(600);
    await waitFor(async () => (await page.locator('[data-alt-callout]').count()) === 1, 40000);
  });
  const closeAlts = async () => {
    await alts().waitFor({ state: 'visible', timeout: 8000 });
    await alts().locator('button[aria-label="返回目录"]').click();
    await gone('[data-novel-alts]');
  };
  check('写完自动打开「挑一条路」，几条并排给看', (await alts().count()) === 1 && (await page.locator('[data-alt-tab]').count()) === 2);
  await closeAlts();
  check('不挑直接返回目录也可以：什么都没丢', (await chapters())[last].alts?.length === 1);
  const u = userOf(lastBody());
  check('写一条路：只调用一次模型', n1 === 1, String(n1));
  check('请求里带着已经写过的那一版、要求走不同的路，也带着这次的指示', u.includes('【这一章已经写过的版本（这次要另走一条明显不同的路，不要重复它们的情节）】') && u.includes('版本 1：') && u.includes('这次让她留在岸上'));
  check('请求里的前文到第 5 章为止：不把正在另写的第 6 章当成前文', !u.includes(`第 ${last + 1} 章 ${original.title}\n`) && u.includes('（5-6）'));
  let cs = await chapters();
  check('原来的第 6 章一个字没动，新写的放在它旁边；章节数没变', cs.length === before.length && cs[last].content === original.content && cs[last].title === original.title && cs[last].alts?.length === 1 && cs[last].alts[0].content.includes('另一条路1的正文'));
  check('写另一条路不留历史版本（没有东西被覆盖）', (await snapCount()) === snaps);
  check('目录里出现「有 2 条路还没定」，主按钮禁用并说明原因', (await page.locator('[data-alt-callout]').innerText()).includes('2 条') && (await writeBtn().isDisabled()) && (await page.locator('[data-alt-block]').innerText()).includes('先在目录里点「挑一条」'));
  await fits('分支提示', 'main [data-nv-root]', ['[data-alt-pick]', '[data-alt-more]']);
  await page.locator('[data-alt-callout]').scrollIntoViewIfNeeded();
  await shot('27-alt-callout');
  await writeBtn().scrollIntoViewIfNeeded();
  await shot('28-alt-blocked-write');
  {
    const base = bodies.length;
    check('没定之前：「新建空白章」也点不了', await page.locator('main button:has-text("新建空白章"), main button:has-text("空白章")').first().isDisabled());
    await writeBtn().click({ force: true }).catch(() => {});
    await page.waitForTimeout(400);
    check('没定之前硬点续写：不调用模型、不多出章节', bodies.length === base && (await chapters()).length === before.length);
  }

  // 再写第 3 条（慢一点，看写的过程）
  writeMode = 'slow';
  await page.locator('[data-alt-more]').click();
  await page.locator('[data-alt-start]').waitFor({ timeout: 8000 });
  const n2 = await calls(async () => {
    await page.locator('[data-alt-run]').click();
    await live().waitFor({ state: 'visible', timeout: 8000 });
    check('写的时候标明是「第 6 章的另一条路」，没有「停一下」', (await page.locator('[data-live-label]').innerText()).includes(`第 ${last + 1} 章的另一条路`) && (await page.locator('[data-live-pause]').count()) === 0, await page.locator('[data-live-label]').innerText());
    await shot('29-alt-writing');
    await waitFor(async () => (await page.locator('[data-alt-callout]').count()) === 1 && (await live().count()) === 0, 60000);
  });
  writeMode = 'fast';
  await closeAlts();
  cs = await chapters();
  check('第 3 条：又只调用一次；请求里带着前两版', n2 === 1 && userOf(lastBody()).includes('版本 2：') && cs[last].alts?.length === 2 && cs[last].content === original.content);
  check('到 3 条就不能再写了（按钮没了，写明最多 3 条）', (await page.locator('[data-alt-more]').count()) === 0 && (await page.locator('[data-alt-callout]').innerText()).includes('3 条'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await toChapters();
  cs = await chapters();
  check('刷新后 3 条路都还在，续写仍然被拦着', cs[last].alts?.length === 2 && (await page.locator('[data-alt-callout]').count()) === 1 && (await writeBtn().isDisabled()));

  // 挑一条
  const base = bodies.length;
  await page.locator('[data-alt-pick]').click();
  await alts().waitFor({ state: 'visible', timeout: 8000 });
  check('挑一条：三条并排成三个标签，先看到原来的', (await page.locator('[data-alt-tab]').count()) === 3 && (await page.locator('[data-alt-body]').innerText()).includes(original.content.split('\n')[0]) && (await page.locator('[data-alt-tab]').first().innerText()).includes('原来的'));
  await fits('挑一条路', '[data-novel-alts]', ['[data-alt-keep]', '[data-alt-tab]', '[data-alt-compare]', '[data-novel-alts] button[aria-label="返回目录"]']);
  await shot('30-alt-read');
  const altIds = cs[last].alts.map((a) => a.id);
  await page.locator(`[data-alt-tab="${altIds[0]}"]`).click();
  await page.waitForTimeout(300);
  check('点第 2 条：整章换成那一条的内容', (await page.locator('[data-alt-body]').innerText()).includes('另一条路1的正文') && (await page.locator('[data-alt-body]').innerText()).includes('另一条路摘要1'));
  await shot('31-alt-read-second');
  await page.locator('[data-alt-compare]').click();
  await page.waitForTimeout(400);
  check('对比：用的是已有的对比视图，红删绿增', (await alts().getAttribute('data-alt-view')) === 'compare' && (await page.locator('[data-alt-diff] [data-diff-row="add"]').count()) >= 1 && (await page.locator('[data-alt-diff] [data-diff-row="del"]').count()) >= 1);
  check('对比时可以换对比的另一边（剩下 2 条）', (await page.locator('[data-alt-tab]').count()) === 2);
  await fits('两条路对比', '[data-novel-alts]', ['[data-alt-compare-back]', '[data-alt-tab]']);
  await shot('32-alt-compare');
  await page.locator('[data-alt-compare-back]').click();
  await page.waitForTimeout(300);
  check('看和对比都不调用模型、不改任何东西', bodies.length === base && JSON.stringify((await chapters())[last]) === JSON.stringify(cs[last]));

  // 留这条：先取消，再确认
  await page.locator('[data-alt-keep]').click();
  await page.locator('[role="alertdialog"], [role="dialog"]').filter({ hasText: '留下第 2 条' }).first().waitFor({ timeout: 5000 });
  await shot('33-alt-keep-confirm');
  await page.locator('[role="alertdialog"] button:has-text("取消"), [role="dialog"] button:has-text("取消")').last().click();
  await page.waitForTimeout(400);
  check('留这条要确认；取消就什么都不变', JSON.stringify((await chapters())[last]) === JSON.stringify(cs[last]) && (await snapCount()) === snaps);
  await page.locator('[data-alt-keep]').click();
  await confirmDialog('留这条');
  await gone('[data-novel-alts]');
  const kept = (await chapters())[last];
  check('留下第 2 条：它成了第 6 章，分支清掉了，章节数没变', kept.content.includes('另一条路1的正文') && kept.title === '另一条路标题1' && kept.summary === '另一条路摘要1' && kept.alts === undefined && kept.id === original.id && (await chapters()).length === before.length);
  {
    const h = await history();
    const mine = h.snapshots.filter((s) => s.reason === '没留的另一条路');
    check('没留的 2 条（原来的那版和第 3 条）都先存进了这一章的历史版本', mine.length === 2 && mine.every((s) => s.chapterId === original.id) && mine.some((s) => s.chapter.content === original.content) && mine.some((s) => s.chapter.content.includes('另一条路2')), JSON.stringify(mine.map((s) => s.chapter?.title)));
  }
  check('定下来后：续写按钮恢复、分支提示没了、不出「后面可能对不上」', !(await writeBtn().isDisabled()) && (await page.locator('[data-alt-callout], [data-alt-block]').count()) === 0 && (await notice().count()) === 0);
  check('挑和留全程不调用模型', bodies.length === base);
  // 从历史版本里能看到没留的那条
  await chapterMenu(last, '历史版本');
  await historyOverlay().waitFor({ state: 'visible', timeout: 8000 });
  check('这一章的历史版本里看得到「没留的另一条路」', (await historyOverlay().innerText()).includes('没留的另一条路') && (await historyOverlay().locator('[data-snapshot-id]').count()) === 2);
  await shot('34-alt-in-history');
  await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
  await page.waitForTimeout(400);
  // 定下来后接着写
  const n3 = await calls(async () => {
    await writeBtn().click();
    await page.waitForTimeout(600);
    await waitIdle();
  });
  check('定下来后提笔续写：一次调用，前文用的是留下的那一条', n3 === 1 && (await chapters()).length === before.length + 1 && userOf(lastBody()).includes('另一条路1的正文') && !userOf(lastBody()).includes('已经写过的版本'));
  check('不是最后一章了：第 6 章不再有「再写一条路」，入口挪到新的最后一章', (await chapterLi(last).locator('[data-alt-open]').count()) === 0 && (await chapterLi(last + 1).locator('[data-alt-open]').count()) === 1);
}

/* ------------------------------------------------------------ 备份 / 导出导入 / 整本历史 */
console.log('# 备份、导出导入、整本历史');
{
  const base = bodies.length;
  // 留一条分支、一个提示，确认它们跟着备份走
  await page.locator('[data-alt-open]').click();
  await page.locator('[data-alt-start]').waitFor({ timeout: 8000 });
  await page.locator('[data-alt-run]').click();
  await waitFor(async () => (await page.locator('[data-alt-callout]').count()) === 1, 40000);
  await alts().waitFor({ state: 'visible', timeout: 8000 });
  await alts().locator('button[aria-label="返回目录"]').click();
  await gone('[data-novel-alts]');
  await editChapter(2, (c) => `${c}\n为了备份测试加的一句。`);
  const b = await book();
  check('准备：书上现在同时有分支、提示、伏笔、检查结果', !!b.mismatch && b.foreshadows.length === 5 && b.chapters.some((c) => c.drift) && b.chapters[b.chapters.length - 1].alts?.length === 1 && bodies.length === base + 1);

  const round = await page.evaluate(async () => {
    const types = await import('/src/core/novel/types.ts');
    const hist = await import('/src/core/novel/history.ts');
    const bk = window.__rpnowStore.getState().novel.books.find((x) => x.id === 'book_old_1');
    const p = JSON.parse(JSON.stringify(hist.persistentBook(bk)));
    return {
      snapKeeps: JSON.stringify(p.mismatch) === JSON.stringify(bk.mismatch) && JSON.stringify(p.foreshadows) === JSON.stringify(bk.foreshadows) && p.chapters.every((c, i) => JSON.stringify(c.alts) === JSON.stringify(bk.chapters[i].alts) && JSON.stringify(c.drift) === JSON.stringify(bk.chapters[i].drift)),
      txt: types.exportBookTxt(bk),
      md: types.exportBookMd(bk),
      txtRenamed: types.exportBookTxt({ ...bk, title: '导回来的书' }),
    };
  });
  check('整本书的历史快照里带着分支、提示、伏笔、检查结果', round.snapKeeps === true);
  {
    // 应用的备份就是把存下来的这份状态整个带走：存进去的和内存里的一字不差
    await page.waitForTimeout(800);
    const mem = JSON.stringify(await book());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ready();
    await toChapters();
    check('存到手机里的那份（备份带走的就是它）和内存里的一字不差', JSON.stringify(await book()) === mem);
  }
  check('导出 TXT 末尾带「伏笔本」，未收 / 已收分开', /伏笔本/.test(round.txt ?? '') && round.txt.includes('林晚口袋里那封没拆的信') && round.txt.includes('师父的剑为什么断了'));
  check('导出 Markdown 也带「伏笔本」', (round.md ?? '').includes('## 伏笔本') && round.md.includes('林晚口袋里那封没拆的信'));
  check('导出的正文里不混进没定的另一条路', !round.txt.includes('另一条路3的正文') && !round.txt.includes('可能对不上'));
  // 真的从书架导入
  await go('#novel');
  await page.locator('main input[data-shelf-import]').waitFor({ state: 'attached', timeout: 8000 });
  const booksBefore = await page.evaluate(() => window.__rpnowStore.getState().novel.books.length);
  await page.locator('main input[data-shelf-import]').setInputFiles({ name: '导回来的书.txt', mimeType: 'text/plain', buffer: Buffer.from(round.txtRenamed) });
  await confirmDialog('导入');
  await waitFor(async () => (await page.evaluate(() => window.__rpnowStore.getState().novel.books.length)) === booksBefore + 1);
  const imp = await page.evaluate(() => {
    const s = window.__rpnowStore.getState().novel;
    return s.books.find((x) => x.title === '导回来的书') ?? null;
  });
  const srcNow = await book();
  check('从书架导入这份 TXT：章节数一样、正文一样', imp.chapters.length === srcNow.chapters.length && imp.chapters.every((c, i) => c.content.trim() === srcNow.chapters[i].content.trim()), `${imp.chapters.length} vs ${srcNow.chapters.length}`);
  check('伏笔跟着导回来了：5 条，未收 4、已收 1，埋下的章节对得上', imp.foreshadows?.length === 5 && imp.foreshadows.filter((f) => f.resolved).length === 1 && imp.chapters.findIndex((c) => c.id === imp.foreshadows.find((f) => f.text.includes('旧告示')).plantedIn) === 1, JSON.stringify(imp.foreshadows));
  check('伏笔本没有被当成一章导进来', !imp.chapters.some((c) => c.title.includes('伏笔本') || c.content.includes('林晚口袋里那封没拆的信')));
  check('导入的书是干净的：没有提示、没有分支', imp.mismatch === undefined && imp.chapters.every((c) => !c.alts));

  // 整本历史：删掉整本书再从「最近删除的书」恢复，这些也一起回来
  {
    // 字段顺序不算差异
    const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
    // 只比存下来的内容：评论区是否展开这类界面状态不算
    const strip = async (x) => JSON.stringify(canon(await page.evaluate(async (bk) => (await import('/src/core/novel/history.ts')).persistentBook({ ...bk, updatedAt: 0 }), x)));
    const beforeDel = await strip(srcNow);
    await page.locator(`main button[aria-label="打开《${srcNow.title}》"]`).first().dispatchEvent('pointerdown');
    await sleep(750);
    await page.locator(`main button[aria-label="选择《${srcNow.title}》"]`).first().dispatchEvent('pointerup');
    await page.locator('main button', { hasText: /^\s*删除$/ }).click();
    await confirmDialog('删除');
    await waitFor(async () => (await book()) === null);
    check('删掉整本书（会先存一份整本历史）', (await book()) === null);
    await page.locator('main button:has-text("最近删除的书")').click();
    const sheet = page.locator('[role="dialog"][aria-label="最近删除的书"]');
    await sheet.waitFor({ state: 'visible' });
    await sheet.locator('button', { hasText: /^\s*恢复$/ }).first().click();
    await waitFor(async () => (await book()) !== null);
    check('从「最近删除的书」恢复：分支、提示、伏笔、检查结果、本章指示原样回来', (await strip(await book())) === beforeDel, await (async () => { const a = JSON.parse(beforeDel); const b = JSON.parse(await strip(await book())); return Object.keys({ ...a, ...b }).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => `${k}: ${JSON.stringify(a[k])?.slice(0, 200)} → ${JSON.stringify(b[k])?.slice(0, 200)}`).join(' | '); })());
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(400);
    if (await sheet.count()) await sheet.locator('button[aria-label*="关闭"]').first().click().catch(() => {});
    await page.locator(`main button[aria-label="打开《${srcNow.title}》"]`).first().click();
    await writeBtn().waitFor({ timeout: 15000 });
  }
  await page.locator('[data-alt-pick]').click();
  await alts().waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('[data-alt-keep]').click();
  await confirmDialog('留这条');
  await gone('[data-novel-alts]');
  await dismissNotice();
  const fsBefore = JSON.stringify((await book()).foreshadows);
  check('挑一条、不用管之后伏笔本没受影响', JSON.stringify((await book()).foreshadows) === fsBefore);
  check('这一段只为「再写一条路」调用了一次模型', bodies.length === base + 1, String(bodies.length - base));
}

/* ------------------------------------------------------------ 深色 / 护眼 */
console.log('# 深色与护眼');
{
  const back = async (sel) => {
    await page.locator(`${sel} button[aria-label="返回目录"]`).click();
    await gone(sel);
  };
  const base = bodies.length;
  await editChapter(1, (c) => `${c}\n为了看深色加的一句。`);
  for (const paper of ['dark', 'eye']) {
    await setPaper(paper);
    await notice().scrollIntoViewIfNeeded();
    await shot(`40-chapters-notice-${paper}`);
    await chapterLi(4).scrollIntoViewIfNeeded();
    await shot(`41-chapters-badges-${paper}`);
    await page.locator('[data-mismatch-smooth]').click();
    await smooth().waitFor({ state: 'visible', timeout: 8000 });
    check(`${paper}：顺一遍说明页跟着纸色走`, (await smooth().getAttribute('data-nv-paper')) === paper);
    await shot(`42-smooth-intro-${paper}`);
    await back('[data-novel-smooth]');
    await chapterMenu(4, '跑偏检查');
    await drift().waitFor({ state: 'visible', timeout: 8000 });
    check(`${paper}：跑偏检查页跟着纸色走`, (await drift().getAttribute('data-nv-paper')) === paper);
    await shot(`43-drift-${paper}`);
    await back('[data-novel-drift]');
    await page.locator('[data-foreshadow-open]').click();
    await fsBook().waitFor({ state: 'visible', timeout: 8000 });
    check(`${paper}：伏笔本跟着纸色走`, (await fsBook().getAttribute('data-nv-paper')) === paper);
    await shot(`44-foreshadow-${paper}`);
    await back('[data-novel-foreshadow]');
  }
  check('换纸色、开关这些页面都不调用模型', bodies.length === base);
  await setPaper('dark');
  const n = await calls(async () => {
    await page.locator('[data-alt-open]').click();
    await page.locator('[data-alt-start]').waitFor({ timeout: 8000 });
    await shot('45-alt-start-dark');
    await page.locator('[data-alt-run]').click();
    await alts().waitFor({ state: 'visible', timeout: 40000 });
  });
  check('深色下再写一条路：一次调用，挑一条路页跟着纸色走', n === 1 && (await alts().getAttribute('data-nv-paper')) === 'dark');
  await shot('46-alts-dark');
  await page.locator('[data-alt-compare]').click();
  await page.waitForTimeout(400);
  await shot('47-alts-compare-dark');
  await page.locator('[data-alt-compare-back]').click();
  await setPaper('eye');
  await shot('48-alts-eye');
  await back('[data-novel-alts]');
  await page.locator('[data-alt-callout]').scrollIntoViewIfNeeded();
  await shot('49-alt-callout-eye');
  await setPaper('light');
}

/* ------------------------------------------------------------ 收尾 */
console.log('# 收尾');
check('全程没有页面报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
console.log(`   全程模型请求 ${bodies.length} 次`);
check('全程请求数对得上（每次点击只发该发的那几次）', bodies.length === EXPECTED_CALLS, String(bodies.length));

await browser.close();
mock.close();
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
