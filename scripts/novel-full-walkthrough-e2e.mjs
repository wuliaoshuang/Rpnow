/**
 * 小说模块完整走一遍（第 4 批收尾）：390×844，假模型，全部走真实界面，一路截图。
 *
 * 新建一本书 → 大纲 / 铁律 / 角色 → 章节细纲 → 先看 3 个走向 → 连写（每章停一下、
 * 写到一半停下改方向）→ 本章开关 → 局部改写 → 手动改中间一章 → 「后面可能对不上」
 * 提示 → 跑偏检查 → 伏笔本 → 采纳评论 → 再写一条路并挑一条 → 历史版本 / 对比 / 回退
 * → 阅读页换纸 → 导出再导入 → 刷新后都还在。
 *
 * 每一步都数模型请求：没点就不调用，点一次只发该发的那几次。
 *
 * 假模型：本机 127.0.0.1:59995 的假服务，同时用 page.route 拦 chat/completions 抓请求体。
 * 绝不调用真实接口。浏览器按 Asia/Shanghai 时区跑。用法：先起 dev server
 * （http://127.0.0.1:5173），再 `node scripts/novel-full-walkthrough-e2e.mjs`。
 * 截图：RPNOW_E2E_SHOTS=<目录>（文件名以 w 开头）。
 */
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const PORT = 59995;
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
let writeMode = 'fast'; // fast | slow
let replyNo = 0;
let altNo = 0;
const DIRECTIONS = ['走向一：林晚决定留在码头等雨停。', '走向二：林晚追上去，认出了那个人。', '走向三：林晚转身离开，雨夜里有人敲门。'];
const PLANS = Array.from({ length: 8 }, (_, i) => `拆出来的细纲${i + 1}：第${i + 1}步，林晚往城里走了一步。`);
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
      if (last.includes('个明显不同的走向')) return reply(JSON.stringify(DIRECTIONS));
      if (last.includes('往后排 8 章')) return reply(JSON.stringify(PLANS));
      if (last.includes('已写部分')) return reply(`接上去的后半句，故事讲完了。\n${SEP}\n接着写的摘要`, 6, 8);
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
      if (writeMode === 'slow') return sse(res, `慢章标题\n${Array.from({ length: 80 }, (_, i) => `慢慢写的第${i + 1}句。`).join('')}\n${SEP}\n慢章摘要`, 8, 50);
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
    return s.books.find((b) => b.id === s.activeBookId) ?? s.books[0] ?? null;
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
const history = async () => (await idbGet(`rpnow:novel:history:${(await book())?.id}`)) ?? { snapshots: [] };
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

const wshot = (name) => shot(`w${name}`);
const step = async (name, expected, fn) => {
  const n = await calls(fn);
  check(`${name}：模型调用 ${expected} 次`, n === expected, String(n));
};
const backTo = async (sel) => {
  await page.locator(`${sel} button[aria-label="返回目录"]`).click();
  await gone(sel);
};

/* ------------------------------------------------------------ 1. 新建一本书 */
console.log('# 新建一本书、设定、角色');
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
await go('#novel');
await page.locator('main button:has-text("新建书籍")').first().waitFor({ timeout: 15000 });
await wshot('01-shelf-empty');
await page.locator('main button:has-text("新建书籍")').first().click();
await page.locator('#nv-title').waitFor({ timeout: 10000 });
await page.locator('#nv-title').fill('雨夜长街');
await page.locator('#nv-world').fill('一座终年下雨的南方小城，捕快和江湖人混居。');
await page.locator('#nv-outline').fill('大纲标记：第一卷，林晚追查码头命案，最后才进城。');
await page.locator('#nv-rule-add').fill('林晚不会游泳。');
await page.locator('[data-add-line="nv-rule-add"]').click();
await page.waitForTimeout(300);
await page.locator('#nv-rule-add').fill('这座城没有冬天。');
await page.locator('[data-add-line="nv-rule-add"]').click();
await page.waitForTimeout(400);
check('新建了一本书，标题 / 世界观 / 大纲 / 2 条铁律都存上了', (await book())?.title === '雨夜长街' && (await book()).outline.includes('大纲标记') && (await book()).rules?.length === 2);
await page.locator('[data-novel-rules]').scrollIntoViewIfNeeded();
await wshot('02-settings');
await go('#novel-characters');
await page.locator('button[aria-label="新建小说角色"]').click();
await page.waitForTimeout(400);
{
  const id = (await book()).characters[0].id;
  await page.locator(`#nv-char-name-${id}`).fill('林晚');
  await page.locator(`#nv-char-role-${id}`).fill('主角');
  await page.locator(`#nv-char-desc-${id}`).fill('年轻的捕快，怕水。');
  await page.waitForTimeout(400);
}
check('加了角色「林晚」', (await book()).characters[0]?.name === '林晚' && (await book()).characters[0]?.desc.includes('怕水'));
await wshot('03-characters');
check('到这里一次模型都没调用', bodies.length === 0, String(bodies.length));

/* ------------------------------------------------------------ 2. 细纲、走向 */
console.log('# 章节细纲、先看走向');
await toChapters();
await wshot('04-chapters-empty');
await page.locator('[data-plans-open]').click();
await page.locator('[data-novel-plans]').waitFor({ timeout: 8000 });
await page.locator('#nv-plan-add').fill('细纲甲：林晚在码头认出那个人');
await page.locator('[data-add-line="nv-plan-add"]').click();
await page.waitForTimeout(300);
await step('按大纲拆细纲', 1, async () => {
  await page.locator('[data-plan-draft]').click();
  await page.waitForFunction(() => document.querySelector('[data-plan-draft-panel]')?.dataset.planDraftState === 'ready', null, { timeout: 15000 });
});
await page.locator('[data-plan-draft-accept]').click();
await page.waitForTimeout(400);
check('细纲：手写 1 条 + 拆出来 8 条', (await page.locator('[data-plans-pending] [data-plan-row]').count()) === 9);
await wshot('05-plans');
await page.locator('[data-novel-plans] button[aria-label="返回目录"]').click();
await page.waitForTimeout(400);
await step('先看 3 个走向', 1, async () => {
  await page.locator('[data-direction-open]').click();
  await page.locator('[data-direction-item="2"]').waitFor({ timeout: 15000 });
});
await wshot('06-directions');
await page.locator('[data-direction-item="1"]').click();
await step('按挑好的走向写第 1 章', 1, async () => {
  await page.locator('[data-direction-write]').click();
  await waitFor(async () => (await chapters()).length === 1);
  await waitIdle();
});
{
  const b = lastBody();
  check('第 1 章的请求里有铁律、细纲、走向、角色', sysOf(b).includes('林晚不会游泳') && userOf(b).includes('细纲甲') && userOf(b).includes('走向二') && (sysOf(b) + userOf(b)).includes('怕水'));
}

/* ------------------------------------------------------------ 3. 连写、停一下、改方向、本章开关 */
console.log('# 连写、写到一半改方向、本章开关');
{
  const toggle = page.locator('main button[data-write-setup]');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await page.waitForTimeout(250);
  await page.locator('#nv-count').click();
  await page.locator('[role="option"]', { hasText: '3 章' }).first().click();
  await page.waitForTimeout(300);
}
await page.locator('[data-options-open]').click();
await page.locator('[data-options-sheet]').waitFor({ timeout: 8000 });
await page.locator('[data-opt="pace-climax"]').click();
await page.locator('[data-opt="ending-cliff"]').click();
await wshot('07-options');
await page.locator('[data-options-done]').click();
await page.waitForTimeout(400);
check('本章开关写在主按钮下面', (await page.locator('[data-apply-summary]').innerText()).includes('高潮') && (await page.locator('[data-apply-summary]').innerText()).includes('悬念结尾'));
writeMode = 'slow';
await step('连写 3 章：写到一半停下改方向，再接着写完第 2 章', 2, async () => {
  await writeBtn().click();
  await live().waitFor({ state: 'visible', timeout: 15000 });
  await waitFor(async () => Number((await live().locator('[data-live-words]').innerText()).replace(/[^0-9]/g, '') || 0) > 30);
  await page.locator('[data-live-pause]').click();
  await page.locator('[data-live-steer]').waitFor({ timeout: 10000 });
  await wshot('08-live-paused');
  await page.locator('#nv-live-steer').fill('改向：别让他们和好');
  await page.locator('[data-live-resume]').click();
  await page.locator('[data-pause-chapter]').waitFor({ timeout: 40000 });
});
writeMode = 'fast';
check('改方向那句进了接着写的请求；本章开关进了这一章的请求', bodies.some((b) => userOf(b).includes('改向：别让他们和好') && userOf(b).includes('已写部分')) && bodies.some((b) => userOf(b).includes('高潮') && userOf(b).includes('悬念')));
await wshot('09-pause-between-chapters');
await step('每章停一下 → 继续写第 3 章', 1, async () => {
  await page.locator('[data-novel-sheet] button:has-text("继续写下一章")').first().click();
  await page.locator('[data-pause-chapter]').waitFor({ timeout: 30000 });
});
await step('继续写第 4 章', 1, async () => {
  await page.locator('[data-novel-sheet] button:has-text("继续写下一章")').first().click();
  await waitFor(async () => (await chapters()).length === 4);
  await waitIdle();
});
check('现在有 4 章', (await chapters()).length === 4);
{
  const toggle = page.locator('main button[data-write-setup]');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await page.locator('#nv-count').click();
  await page.locator('[role="option"]', { hasText: '1 章' }).first().click();
  await page.waitForTimeout(300);
}
await wshot('10-chapters-four');

/* ------------------------------------------------------------ 4. 局部改写、手动改中间一章、提示 */
console.log('# 局部改写、改中间章节、提示、顺一遍');
{
  const snaps = await snapCount();
  await step('局部改写第 4 章（最后一章）的一段并采用', 1, async () => {
    await chapterLi(3).locator('button[aria-label^="阅读第 4 章"]').click();
    await reader().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-pick-enter]').click();
    await page.locator('[data-reader-body] p[data-para="1"]').click();
    await page.locator('[data-passage-sheet]').waitFor({ timeout: 8000 });
    await page.locator('[data-passage-choose="rewrite"]').click();
    await page.locator('#nv-passage-instruction').fill('写得更紧张一点');
    await page.locator('[data-passage-run]').click();
    await waitFor(async () => (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'review', 20000);
    await wshot('11-passage-review');
    await page.locator('[data-passage-accept]').click();
    await gone('[data-passage-sheet]');
    await page.locator('[data-pick-exit]').click().catch(() => {});
    await reader().locator('button[aria-label="关闭阅读"]').click();
    await page.waitForTimeout(400);
  });
  check('局部改写留了历史版本；改的是最后一章，不出提示', (await snapCount()) === snaps + 1 && (await notice().count()) === 0 && (await chapters())[3].content.includes('雨停了，他收起剑'));
}
await step('手动改第 2 章并保存', 0, async () => {
  await editChapter(1, (c) => `${c}\n手动加的一句：他其实早就认出了那个人。`);
});
check('出现「第 2 章改过，后面 2 章可能对不上」，目录里第 3、4 章有标记', (await page.locator('[data-mismatch-title]').innerText()).trim() === '第 2 章改过，后面 2 章可能对不上' && (await page.locator('[data-chapter-offbeat]').count()) === 2);
await notice().scrollIntoViewIfNeeded();
await wshot('12-mismatch-notice');
{
  const before = await chapters();
  const snaps = await snapCount();
  await step('打开「按新内容顺一遍」（还没开始）', 0, async () => {
    await page.locator('[data-mismatch-smooth]').click();
    await smooth().waitFor({ state: 'visible', timeout: 8000 });
  });
  await wshot('13-smooth-intro');
  await step('顺第 3 章', 1, async () => {
    await page.locator('[data-smooth-start]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'review', 20000);
  });
  await wshot('14-smooth-review');
  smoothMode = 'same';
  await step('采用第 3 章 → 接着看第 4 章（模型说不用改）', 1, async () => {
    await page.locator('[data-smooth-adopt]').click();
    await waitFor(async () => (await smooth().getAttribute('data-smooth-step')) === 'same', 20000);
  });
  smoothMode = 'change';
  await page.locator('[data-smooth-next]').click();
  await page.locator('[data-smooth-done]').waitFor({ timeout: 8000 });
  await wshot('15-smooth-done');
  await page.locator('[data-smooth-finish]').click();
  await gone('[data-novel-smooth]');
  const now = await chapters();
  check('顺完：第 3 章换成顺过的、留了历史版本，第 4 章没动，提示没了', now[2].content.includes(SMOOTH_NEW) && now[2].content !== before[2].content && now[3].content === before[3].content && (await snapCount()) === snaps + 1 && (await notice().count()) === 0);
}

/* ------------------------------------------------------------ 5. 跑偏检查 */
console.log('# 跑偏检查');
await step('没点之前', 0, async () => {});
await step('检查第 4 章有没有跑偏', 1, async () => {
  await page.locator('[data-drift-open]').click();
  await drift().waitFor({ state: 'visible', timeout: 8000 });
  await waitFor(async () => (await page.locator('[data-drift-result]').count()) > 0, 20000);
});
{
  const u = userOf(lastBody());
  check('检查的请求里有大纲、开着的铁律、细纲、角色、这一章', u.includes('大纲标记') && u.includes('林晚不会游泳。') && u.includes('怕水') && u.includes('【要检查的这一章：第 4 章') && u.includes('细纲'));
  // 这本书的正文是假模型写的，假模型给的「原话」在这一章里找不到：都应当单列、不高亮
  const content = (await chapters())[3].content;
  const quotes = await page.locator('[data-drift-finding] [data-drift-quote]').allInnerTexts();
  check('高亮出来的原话都真的在这一章里（编出来的一条都不高亮）', quotes.every((q) => content.includes(q.trim())), JSON.stringify(quotes));
  check('对不上原文的单列在「没对上原文」里', (await page.locator('[data-drift-unverified-item]').count()) === 4 - quotes.length && (await page.locator('[data-drift-unverified-item]').count()) >= 1);
  check('检查不改正文', (await chapters())[3].content === content);
}
await wshot('16-drift');
await backTo('[data-novel-drift]');
check('目录里第 4 章下面有检查结果一行', (await chapterLi(3).locator('[data-drift-badge]').count()) === 1);

/* ------------------------------------------------------------ 6. 伏笔本 */
console.log('# 伏笔本');
await step('伏笔本：手动加 2 条、收掉 1 条', 0, async () => {
  await page.locator('[data-foreshadow-open]').click();
  await fsBook().waitFor({ state: 'visible', timeout: 8000 });
  for (const t of ['林晚口袋里那封没拆的信', '师父的剑为什么断了']) {
    await page.locator('#nv-foreshadow-add').fill(t);
    await page.locator('[data-add-line="nv-foreshadow-add"]').click();
    await page.waitForTimeout(300);
  }
  await fsBook().locator('button[aria-label="未收的第 2 条伏笔的更多操作"]').click();
  await page.locator('[role="menuitem"]', { hasText: '标为已收' }).first().click();
  await page.locator('[data-foreshadow-pick="resolved"] [data-pick-chapter="2"]').click();
  await page.waitForTimeout(300);
});
await step('从第 4 章找伏笔', 1, async () => {
  await page.locator('[data-foreshadow-find]').click();
  await waitFor(async () => (await page.locator('[data-foreshadow-find-panel]').getAttribute('data-foreshadow-find-state')) === 'ready', 20000);
});
await page.locator('[data-foreshadow-proposal="1"] input[type="checkbox"]').check();
await page.locator('[data-foreshadow-find-panel]').scrollIntoViewIfNeeded();
await wshot('17-foreshadow-proposals');
await page.locator('[data-foreshadow-accept]').click();
await page.waitForTimeout(400);
check('伏笔本：未收 2 条、已收 1 条（找出来的只加了勾的那 1 条）', (await book()).foreshadows.length === 3 && (await book()).foreshadows.filter((f) => f.resolved).length === 1 && (await page.locator('[data-foreshadow-count]').innerText()).includes('未收 2 条 · 已收 1 条'));
await fsBook().evaluate((el) => el.querySelector('[data-foreshadow-count]')?.scrollIntoView());
await wshot('18-foreshadow-list');
await backTo('[data-novel-foreshadow]');

/* ------------------------------------------------------------ 7. 采纳评论 → 续写 */
console.log('# 采纳评论');
await chapterMenu(3, '本章书评');
await chapterLi(3).locator('[data-chapter-comments]').waitFor({ timeout: 8000 });
await step('生成书评', 1, async () => {
  await chapterLi(3).locator('[data-chapter-comments] button:has-text("生成书评")').click();
  await waitFor(async () => (await page.locator('[data-comment-adopt]').count()) === 3, 20000);
});
await step('采纳第 1 条评论', 0, async () => {
  await page.locator('[data-comment-adopt="0"]').scrollIntoViewIfNeeded();
  await page.locator('[data-comment-adopt="0"]').click();
  await page.locator('[data-adopt-sheet]').waitFor({ timeout: 8000 });
  await wshot('19-adopt-sheet');
  await page.locator('[data-adopt-append]').click();
  await gone('[data-adopt-sheet]');
});
check('评论进了本章指示', (await page.locator('#nv-instruction').inputValue()) === COMMENTS[0].content);
await wshot('20-adopt-confirmed');
await step('提笔续写第 5 章', 1, async () => {
  await writeBtn().click();
  await page.waitForTimeout(600);
  await waitIdle();
});
{
  const u = userOf(lastBody());
  check('第 5 章的请求里：采纳的评论、没收的 2 条伏笔都在，已收的不在', u.includes(COMMENTS[0].content) && u.includes('【还没收的伏笔】（共 2 条') && u.includes('林晚口袋里那封没拆的信') && !u.includes('师父的剑为什么断了') && (await chapters()).length === 5);
}

/* ------------------------------------------------------------ 8. 再写一条路 */
console.log('# 再写一条路、挑一条');
{
  const original = (await chapters())[4];
  await step('第 5 章再写一条路', 1, async () => {
    await page.locator('[data-alt-open]').click();
    await page.locator('[data-alt-start]').waitFor({ timeout: 8000 });
    await page.locator('#nv-alt-instruction').fill('这次让她留在岸上');
    await page.locator('[data-alt-run]').click();
    await alts().waitFor({ state: 'visible', timeout: 40000 });
  });
  await wshot('21-alts-read');
  const altId = (await chapters())[4].alts[0].id;
  await step('并排看、对比、留下第 2 条', 0, async () => {
    await page.locator(`[data-alt-tab="${altId}"]`).click();
    await page.locator('[data-alt-compare]').click();
    await page.waitForTimeout(400);
    await wshot('22-alts-compare');
    await page.locator('[data-alt-compare-back]').click();
    await page.locator('[data-alt-keep]').click();
    await confirmDialog('留这条');
    await gone('[data-novel-alts]');
  });
  const kept = (await chapters())[4];
  const h = await history();
  check('留下的是另写的那条；原来的那版在历史版本里', kept.content.includes('另一条路1的正文') && kept.alts === undefined && h.snapshots.some((s) => s.reason === '没留的另一条路' && s.chapter.content === original.content));
}

/* ------------------------------------------------------------ 9. 历史版本 / 对比 / 回退 */
console.log('# 历史版本、对比、回退');
{
  const now = (await chapters())[4];
  await step('看第 5 章的历史版本、对比、回退到原来那版', 0, async () => {
    await chapterMenu(4, '历史版本');
    await historyOverlay().waitFor({ state: 'visible', timeout: 8000 });
    await historyOverlay().locator('[data-snapshot-id]').first().click();
    await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible', timeout: 5000 });
    await wshot('23-history-diff');
    await historyOverlay().locator('button:has-text("回退到这个版本")').click();
    await confirmDialog('回退');
    await page.waitForTimeout(600);
    await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
    await page.waitForTimeout(400);
  });
  const back = (await chapters())[4];
  const h = await history();
  check('回退成功：第 5 章回到原来那版，回退前的内容又存了一版', back.content !== now.content && back.content.includes('这是模型写的第') && h.snapshots.some((s) => s.reason === '回退版本前' && s.chapter.content === now.content));
}

/* ------------------------------------------------------------ 10. 阅读页换纸 */
console.log('# 阅读页换纸');
await step('阅读页：换三种纸', 0, async () => {
  await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
  await reader().waitFor({ state: 'visible', timeout: 8000 });
  await wshot('24-reader-light');
  for (const p of ['dark', 'eye']) {
    await setPaper(p);
    check(`阅读页换成 ${p}`, (await reader().getAttribute('data-nv-paper')) === p);
    await wshot(`25-reader-${p}`);
  }
  await reader().locator('button[aria-label="关闭阅读"]').click();
  await page.waitForTimeout(400);
  await wshot('26-chapters-eye');
  await setPaper('dark');
  await wshot('27-chapters-dark');
  await setPaper('light');
});

/* ------------------------------------------------------------ 11. 导出再导入、刷新 */
console.log('# 导出再导入、刷新后都在');
{
  const src = await book();
  const txt = await page.evaluate(async (id) => {
    const m = await import('/src/core/novel/types.ts');
    const s = window.__rpnowStore.getState().novel;
    return m.exportBookTxt({ ...s.books.find((b) => b.id === id), title: '导回来的雨夜长街' });
  }, src.id);
  await go('#novel');
  await page.locator('main input[data-shelf-import]').waitFor({ state: 'attached', timeout: 8000 });
  await page.locator('main input[data-shelf-import]').setInputFiles({ name: '导回来的雨夜长街.txt', mimeType: 'text/plain', buffer: Buffer.from(txt) });
  await confirmDialog('导入');
  await waitFor(async () => (await page.evaluate(() => window.__rpnowStore.getState().novel.books.length)) === 2);
  const imp = await page.evaluate(() => window.__rpnowStore.getState().novel.books.find((b) => b.title === '导回来的雨夜长街'));
  check('导出再导入：5 章正文一样，伏笔 3 条（未收 2、已收 1）跟着回来', imp?.chapters.length === 5 && imp.chapters.every((c, i) => c.content.trim() === src.chapters[i].content.trim()) && imp.foreshadows?.length === 3 && imp.foreshadows.filter((f) => f.resolved).length === 1);
  await wshot('28-shelf-two-books');
  await page.locator('main button[aria-label="打开《雨夜长街》"]').click();
  await writeBtn().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  const mem = JSON.stringify(await book());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready();
  await toChapters();
  check('刷新后整本书一字不差（细纲、铁律、伏笔、检查结果、历史都在）', JSON.stringify(await book()) === mem && (await book()).foreshadows.length === 3 && (await book()).chapters.some((c) => c.drift) && (await history()).snapshots.length >= 4);
  await wshot('29-after-reload');
  check('新界面在这本书上没有横向溢出', (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
}

/* ------------------------------------------------------------ 收尾 */
console.log('# 收尾');
check('全程没有页面报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
console.log(`   全程模型请求 ${bodies.length} 次`);
// 拆细纲 1 + 走向 1 + 写章 1 + 连写 4（3 章 + 1 次接着写）+ 局部改写 1 + 顺一遍 2 + 跑偏检查 1 + 找伏笔 1 + 书评 1 + 续写 1 + 再写一条路 1
check('全程请求数对得上：15 次，每一次都是点出来的', bodies.length === 15, String(bodies.length));

await browser.close();
mock.close();
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
