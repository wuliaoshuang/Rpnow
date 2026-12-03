/**
 * 小说升级第 2 批（界面改成阅读器调性，U1–U6）端到端：390×844，假模型，全部走真实界面。
 *
 * 覆盖：
 *   U1 设计变量只在小说页面里生效、不漏到应用其它地方；浅色 / 深色 / 护眼三种纸能切换，刷新后还在；
 *      正文对比度够；字号记得住；旧数据（没有任何新字段）照常打开
 *   U2 书架：三列封面、搜索 / 排序 / 新建 / 导入入口都在
 *   U3 目录：主按钮 + 本章指示；写作设置收着；安静的章节行；生成中的全屏实时阅读视图
 *      （跟着最新一行走、往上翻就不跟并出现「回到最新」、停止保留半章、能收起再打开）；
 *      第 1 批的「每章停一下」面板和改方向照常能用
 *   U4 阅读页：衬线正文、行距、首行缩进、限宽居中、点中间收起 / 呼出工具栏、目录跳转、上一章 / 下一章、
 *      安全区；编辑页：正文框就是纸面、标题是安静的大字、细工具条里有 取消 / 历史版本 / 保存
 *   U5 设定 / 角色 / 查找：标签在上、一行一件事、长文本像纸页并随内容长高；查找替换先存历史、只换当前这一处
 *   U6 历史 / 对比界面也在纸面上，红绿在三种纸上都分得清；每个小说页面都没有横向溢出；主要按钮够 44px
 *   时间：浏览器按 Asia/Shanghai 跑，界面上的时间等于时间戳对应的上海时间
 *
 * 假模型：本机 127.0.0.1:59998 的假服务（能慢慢吐字），同时用 page.route 抓请求体。绝不调用真实接口。
 *
 * 用法：先起 dev server（http://127.0.0.1:5173），再 `node scripts/novel-reader-ui-e2e.mjs`。
 * 截图：RPNOW_E2E_SHOTS=<目录>（浅色全套；阅读 / 目录 / 实时 / 对比 另有深色和护眼）。
 */
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const PORT = 59998;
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
let mode = 'fast'; // fast | slow
let replyNo = 0;
const SEP = '---剧情摘要---';
/** 够长，能把实时视图撑出滚动条：80 段，每段 5 句。 */
const SLOW_BODY = Array.from({ length: 80 }, (_, p) => Array.from({ length: 5 }, (_, k) => `慢慢写的第${p * 5 + k + 1}句。`).join('')).join('\n');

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
    req.on('data', () => {});
    req.on('end', () => {
      replyNo++;
      if (mode === 'slow') return sse(res, `慢章标题\n${SLOW_BODY}\n${SEP}\n慢章摘要`, 14, 30);
      sse(res, `新章标题${replyNo}\n这是模型写的第${replyNo}次正文。雨一直下。\n第二段内容${replyNo}。\n${SEP}\n模型摘要${replyNo}`, 12, 8);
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
const userOf = (b) => String(b?.messages?.filter((m) => m.role === 'user').pop()?.content ?? '');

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

async function confirmDialog(text) {
  const btn = page.locator('[role="dialog"][data-state="open"] button', { hasText: new RegExp(`^${text}$`) }).first();
  await btn.waitFor({ state: 'visible', timeout: 5000 });
  await btn.click();
  await page.waitForTimeout(500);
}
async function waitFor(fn, timeout = 20000, step = 120) {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}
const writeBtn = () => page.locator('main button:has-text("提笔续写")').first();
const waitIdle = () => waitFor(async () => (await page.locator('main button:has-text("提笔续写")').count()) > 0, 40000);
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
const chapterLi = (i) => page.locator(`#novel-chapter-${i}`);
async function chapterMenu(i, item) {
  await chapterLi(i).scrollIntoViewIfNeeded();
  await chapterLi(i).locator(`button[aria-label="第 ${i + 1} 章的更多操作"]`).click();
  await page.locator('[role="menuitem"]', { hasText: item }).first().click();
  await page.waitForTimeout(400);
}
async function openSetup() {
  const toggle = page.locator('main button[data-write-setup]');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
    await page.waitForTimeout(250);
  }
}
async function pickCount(label) {
  await openSetup();
  await page.locator('#nv-count').click();
  await page.locator('[role="option"]', { hasText: label }).first().click();
  await page.waitForTimeout(300);
}

/** 页面里的小工具：颜色、对比度、溢出、点击区域。 */
await page.addInitScript(() => {
  window.__nv = {
    rgb(s) {
      const v = (String(s).match(/[\d.]+/g) ?? []).map(Number);
      return String(s).startsWith('color(') ? v.slice(0, 3).map((x) => x * 255) : v.slice(0, 3);
    },
    lum(c) {
      const [r, g, b] = c.map((x) => {
        const s = x / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    },
    contrast(a, b) {
      const la = this.lum(this.rgb(a));
      const lb = this.lum(this.rgb(b));
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    },
    /** 这个元素实际看到的底色（往上找第一个不透明的背景）。 */
    bgOf(el) {
      for (let e = el; e; e = e.parentElement) {
        const bg = getComputedStyle(e).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
      }
      return 'rgb(255, 255, 255)';
    },
    /** 横向溢出的滚动容器（应该一个都没有）。 */
    overflowing(rootSel) {
      const root = document.querySelector(rootSel);
      if (!root) return ['<没有这个元素>'];
      const out = [];
      if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push('html');
      for (const el of [root, ...root.querySelectorAll('*')]) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.display === 'inline') continue;
        // 横向本来就不让滚的容器，只要内容没超出就不算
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
    /** 小于 44px 的控件（按选择器）。 */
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
const shanghai = (at) => {
  const parts = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const part = (t) => parts.find((x) => x.type === t)?.value ?? '';
  return `${Number(part('month'))}月${Number(part('day'))}日 ${part('hour')}:${part('minute')}`;
};
const utc = (at) => {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

/* ------------------------------------------------------------ 0. 旧格式数据 */
console.log('# 旧格式数据 + 设计变量（U1）');
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await ready();
await page.evaluate(async (port) => {
  const s = window.__rpnowStore.getState();
  await s.saveLLMConnection({ id: 'conn_mock', name: 'Mock', provider: 'custom', baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'mock-key', defaultModel: 'mock-model' });
  s.setSettings({ defaultConnectionId: 'conn_mock' });
  s.setSettings({ onboardingCompleted: true });
}, PORT);

const para = (n, k) => `第${k}段：他把手按在剑柄上，听见巷子深处传来一声很轻的咳嗽，像是有人在等他（${n}-${k}）。`;
const oldContent = (n) => Array.from({ length: 14 }, (_, k) => para(n, k + 1)).join('\n');
/** 老版本写进去的样子：没有 id / partial / pauseEachChapter 这些字段 */
const oldBook = (id, title, n) => ({
  id,
  title,
  worldView: '常年下雨的边陲小镇。',
  outline: '第一卷进城，第二卷背叛。',
  wordGoal: 0,
  negativePrompt: '',
  isAdultMode: false,
  characters: [{ id: '1', name: '阿尔', role: '主角的师父', desc: '银发剑士' }],
  chapters: Array.from({ length: n }, (_, i) => ({
    title: `旧章${i + 1}`,
    content: oldContent(i + 1),
    summary: i % 2 === 0 ? `旧摘要${i + 1}号：他进了城，第一次见到那个人。` : '',
    wordCount: [...oldContent(i + 1)].length,
    comments: [],
  })),
  createdAt: 1700000000000,
  updatedAt: 1700000000000 + n,
});
const OLD_STATE = {
  books: [oldBook('book_old_1', '旧格式的书', 5), oldBook('book_old_2', '雨夜长街', 2), oldBook('book_old_3', '一本名字特别特别长的测试用小说', 1), oldBook('book_old_4', '第四本', 1)],
  activeBookId: 'book_old_1',
};
await idbPut('rpnow:novel', OLD_STATE);
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
{
  const loaded = await page.evaluate(() => window.__rpnowStore.getState().novel);
  check('旧格式数据原样读出来（一字不差）', JSON.stringify(loaded) === JSON.stringify(OLD_STATE));
  check('没存过阅读偏好：设置里没有 novelReader', (await page.evaluate(() => window.__rpnowStore.getState().settings.novelReader)) === undefined);
}

// 应用别处的底色，后面对照「没有漏出去」
await go('#/settings');
const appOutside = await page.evaluate(() => ({
  header: getComputedStyle(document.querySelector('header')).backgroundColor,
  body: getComputedStyle(document.body).backgroundColor,
  rpBg: getComputedStyle(document.documentElement).getPropertyValue('--rp-bg').trim(),
  appDark: document.documentElement.classList.contains('dark'),
}));

await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
{
  const info = await page.evaluate(() => {
    const root = document.querySelector('main [data-nv-root]');
    const cs = getComputedStyle(root);
    const v = (n) => cs.getPropertyValue(n).trim();
    return {
      isRoot: root.classList.contains('nv-root'),
      paper: root.dataset.nvPaper,
      vars: ['--nv-paper', '--nv-paper-raised', '--nv-ink', '--nv-ink-muted', '--nv-rule', '--nv-accent', '--nv-font-body', '--nv-font-ui', '--nv-leading', '--nv-para-gap', '--nv-measure'].map(v),
      bg: cs.backgroundColor,
      outsideVar: getComputedStyle(document.body).getPropertyValue('--nv-paper').trim(),
      headerVar: getComputedStyle(document.querySelector('header')).getPropertyValue('--nv-paper').trim(),
      htmlVar: getComputedStyle(document.documentElement).getPropertyValue('--nv-ink').trim(),
      header: getComputedStyle(document.querySelector('header')).backgroundColor,
      body: getComputedStyle(document.body).backgroundColor,
      rpBg: getComputedStyle(document.documentElement).getPropertyValue('--rp-bg').trim(),
      rootRpBg: v('--rp-bg'),
      fontUi: cs.fontFamily,
    };
  });
  check('小说页面外层带着 nv-root，设计变量都在', info.isRoot && info.vars.every((x) => x !== ''), JSON.stringify(info.vars));
  check('正文字体是系统衬线 / 宋体栈，行距 1.85', info.vars[6].includes('Songti SC') && /serif$/.test(info.vars[6]) && info.vars[8] === '1.85');
  check('没选过纸张：跟着应用的浅色 / 深色走', info.paper === (appOutside.appDark ? 'dark' : 'light'), `${info.paper} / appDark=${appOutside.appDark}`);
  // 卡片式改版：小说页的顶栏跟着纸色走（顶栏上有纸的变量）；body / html 仍然没有
  check('变量没有漏到 body / html 上；小说页的顶栏跟着纸走（顶栏上有纸的变量）', info.outsideVar === '' && info.htmlVar === '' && info.headerVar === info.vars[0]);
  check('应用自己的颜色没被改：body 底色、--rp-bg 和在设置页时一样；只有小说页的顶栏换成纸色', info.header !== appOutside.header && info.body === appOutside.body && info.rpBg === appOutside.rpBg, JSON.stringify([info.header, appOutside.header]));
  {
    // 离开小说页，顶栏马上变回应用自己的颜色
    await go('#/settings');
    const h = await page.evaluate(() => ({ bg: getComputedStyle(document.querySelector('header')).backgroundColor, v: getComputedStyle(document.querySelector('header')).getPropertyValue('--nv-paper').trim() }));
    check('离开小说页：顶栏变回应用自己的颜色，纸的变量也没了', h.bg === appOutside.header && h.v === '', JSON.stringify(h));
    await go('#novel-chapters');
    await writeBtn().waitFor({ timeout: 15000 });
  }
  check('小说页面里的 --rp-bg 换成了纸色（只在里面）', info.rootRpBg !== info.rpBg && info.rootRpBg === info.vars[0]);
  check('界面字体是系统无衬线栈', /sans-serif$/.test(info.fontUi.trim()), info.fontUi);
}

/* ------------------------------------------------------------ 1. 三种纸 */
console.log('# 三种纸切换（阅读页收起来的「外观」里）');
await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
await reader().waitFor({ state: 'visible', timeout: 5000 });
check('阅读页是全屏浮层，挂在 body 上', await page.evaluate(() => document.querySelector('[data-novel-reader]')?.parentElement === document.body));
check('旧格式的章节（没有任何新字段）在阅读页正常显示', (await reader().innerText()).includes('旧章1') && (await reader().innerText()).includes('（1-14）'));
check('外观面板平时收着', (await reader().locator('[data-reader-look]').count()) === 0);
await reader().locator('button:has-text("外观")').click();
await reader().locator('[data-reader-look]').waitFor({ state: 'visible' });
check('外观面板里有 4 个纸张选项和字号加减', (await reader().locator('[data-paper-option]').count()) === 4 && (await reader().locator('button[aria-label="增大字号"]').count()) === 1);
const PAPER_BG = { light: [246, 241, 231], dark: [23, 22, 21], eye: [207, 229, 204] };
for (const paper of ['light', 'dark', 'eye']) {
  await reader().locator(`[data-paper-option="${paper}"]`).click();
  await page.waitForTimeout(250);
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-novel-reader]');
    const p = root.querySelector('[data-reader-body] > p');
    const meta = root.querySelector('[data-reader-body] .nv-meta');
    const cs = getComputedStyle(p);
    const bg = window.__nv.bgOf(p);
    return {
      paper: root.dataset.nvPaper,
      bg: window.__nv.rgb(bg).map(Math.round),
      ink: window.__nv.rgb(cs.color).map(Math.round),
      contrast: window.__nv.contrast(cs.color, bg),
      metaContrast: window.__nv.contrast(getComputedStyle(meta).color, bg),
      pagePaper: document.querySelector('main [data-nv-root]')?.dataset.nvPaper,
      checked: root.querySelector('[data-paper-option][aria-checked="true"]')?.dataset.paperOption,
      outside: getComputedStyle(document.body).getPropertyValue('--nv-paper').trim(),
    };
  });
  check(`${paper}：纸色换了`, info.paper === paper && info.bg.join() === PAPER_BG[paper].join(), JSON.stringify(info.bg));
  check(`${paper}：正文对比度 ≥ 4.5（实际 ${info.contrast.toFixed(1)}），小字也 ≥ 4.5（${info.metaContrast.toFixed(1)}）`, info.contrast >= 4.5 && info.metaContrast >= 4.5);
  check(`${paper}：底下的目录页也跟着换，选中的是这一项，变量还是没漏出去`, info.pagePaper === paper && info.checked === paper && info.outside === '');
  if (paper === 'dark') check('深色纸：字不是纯白，纸不是纯黑', info.ink.some((c) => c < 235) && info.bg.some((c) => c > 0));
  await shot(`reader-look-${paper}`);
}
check('纸张选择存进了设置', (await page.evaluate(() => window.__rpnowStore.getState().settings.novelReader?.paper)) === 'eye');

/* ------------------------------------------------------------ 2. 阅读页排版 */
console.log('# 阅读页排版 / 工具栏 / 字号（U4）');
{
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-novel-reader]');
    const body = root.querySelector('[data-reader-body]');
    const p = body.querySelector(':scope > p');
    const cs = getComputedStyle(p);
    const scroll = root.querySelector('[data-reader-scroll]');
    const scs = getComputedStyle(scroll);
    return {
      font: cs.fontFamily,
      size: parseFloat(cs.fontSize),
      leading: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize),
      indent: parseFloat(cs.textIndent),
      gap: parseFloat(cs.marginBottom),
      maxWidth: getComputedStyle(body).maxWidth,
      bodyWidth: body.getBoundingClientRect().width,
      padTop: parseFloat(scs.paddingTop),
      padBottom: parseFloat(scs.paddingBottom),
      padLeft: parseFloat(scs.paddingLeft),
      safeClass: ['env(safe-area-inset-top', 'env(safe-area-inset-bottom', 'env(safe-area-inset-left', 'env(safe-area-inset-right'].every((k) => scroll.className.includes(k)),
      barSafe: root.querySelector('[data-reader-bar="top"]').className.includes('env(safe-area-inset-top') && root.querySelector('[data-reader-bar="bottom"]').className.includes('env(safe-area-inset-bottom'),
      overflow: scroll.scrollWidth > scroll.clientWidth + 1,
      paragraphs: body.querySelectorAll(':scope > p').length,
    };
  });
  check('正文是衬线 / 宋体栈', info.font.includes('Songti SC') && /serif$/.test(info.font.trim()), info.font);
  check('正文默认 17px，行距 1.85', info.size === 17 && Math.abs(info.leading - 1.85) < 0.02, `${info.size} / ${info.leading}`);
  check('段首缩进 2 个字，段和段之间有间距', Math.abs(info.indent - 34) < 0.5 && info.gap > 8, `${info.indent} / ${info.gap}`);
  check('正文按段落排（14 段）', info.paragraphs === 14, String(info.paragraphs));
  check('正文限宽 34rem（544px），手机上两边留白', info.maxWidth === '544px' && info.bodyWidth <= 390 - 40 && info.padLeft >= 20, `${info.maxWidth} / ${info.bodyWidth}`);
  check('安全区：正文和上下工具栏都留了 env(safe-area-inset-*)，另外还有基础留白', info.safeClass && info.barSafe && info.padTop >= 40 && info.padBottom >= 40);
  check('阅读页没有横向滚动', !info.overflow);
}
// 宽屏下：限宽并居中
await page.setViewportSize({ width: 1000, height: 844 });
await page.waitForTimeout(300);
{
  const r = await page.evaluate(() => {
    const b = document.querySelector('[data-reader-body]').getBoundingClientRect();
    return { w: b.width, left: b.left, right: window.innerWidth - b.right };
  });
  check('宽屏下正文还是 544px 宽，并且居中', Math.abs(r.w - 544) < 1 && Math.abs(r.left - r.right) < 12, JSON.stringify(r));
}
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(300);

// 工具栏：点中间收起 / 呼出
await reader().locator('button:has-text("外观")').click(); // 收起外观面板
const barState = () =>
  page.evaluate(() => {
    const root = document.querySelector('[data-novel-reader]');
    const top = root.querySelector('[data-reader-bar="top"]');
    const bottom = root.querySelector('[data-reader-bar="bottom"]');
    return { bars: root.dataset.bars, topOpacity: getComputedStyle(top).opacity, bottomOpacity: getComputedStyle(bottom).opacity, pe: getComputedStyle(top).pointerEvents };
  });
check('刚打开时工具栏是显示的（入口看得见）', (await barState()).bars === 'shown');
check('工具栏里有 返回 / 标题 / 编辑 / 上一章 / 目录 / 外观 / 下一章', await page.evaluate(() => {
  const t = document.querySelector('[data-novel-reader]').innerText;
  return !!document.querySelector('[data-novel-reader] button[aria-label="关闭阅读"]') && ['第 1 章 旧章1', '编辑', '上一章', '目录', '外观', '下一章'].every((k) => t.includes(k));
}));
check('工具栏按钮都够 44px', (await small(['[data-reader-bar="top"] button', '[data-reader-bar="bottom"] button'])).length === 0, JSON.stringify(await small(['[data-reader-bar="top"] button', '[data-reader-bar="bottom"] button'])));
await shot('reader-eye');
await page.touchscreen.tap(195, 430);
await page.waitForTimeout(450);
{
  const s = await barState();
  check('点屏幕中间：上下工具栏收起，也点不到', s.bars === 'hidden' && s.topOpacity === '0' && s.bottomOpacity === '0' && s.pe === 'none', JSON.stringify(s));
}
await shot('reader-eye-bars-hidden');
await page.touchscreen.tap(195, 60);
await page.waitForTimeout(350);
check('点屏幕上边缘不会呼出工具栏（只认中间）', (await barState()).bars === 'hidden');
await page.touchscreen.tap(195, 430);
await page.waitForTimeout(450);
check('再点中间：工具栏回来', (await barState()).bars === 'shown' && (await barState()).topOpacity === '1');

// 字号
await reader().locator('button:has-text("外观")').click();
await reader().locator('button[aria-label="增大字号"]').click();
await reader().locator('button[aria-label="增大字号"]').click();
await page.waitForTimeout(250);
{
  const info = await page.evaluate(() => {
    const p = document.querySelector('[data-reader-body] > p');
    const cs = getComputedStyle(p);
    return { size: parseFloat(cs.fontSize), leading: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize), indent: parseFloat(cs.textIndent), shown: document.querySelector('[data-reader-font-size]').textContent.trim(), stored: window.__rpnowStore.getState().settings.novelReader };
  });
  check('字号加两次变成 19px，行距和缩进跟着走', info.size === 19 && Math.abs(info.leading - 1.85) < 0.02 && Math.abs(info.indent - 38) < 0.5 && info.shown === '19', JSON.stringify(info));
  check('字号和纸张一起存进了设置', info.stored?.fontSize === 19 && info.stored?.paper === 'eye', JSON.stringify(info.stored));
}
await reader().locator('button:has-text("外观")').click();

// 目录跳转 / 上一章下一章
check('第 1 章时「上一章」点不了', await reader().locator('[data-reader-bar="bottom"] button:has-text("上一章")').isDisabled());
await reader().locator('[data-reader-bar="bottom"] button:has-text("目录")').click();
const toc = page.locator('[role="dialog"][aria-label="目录"]');
await toc.waitFor({ state: 'visible' });
await page.waitForTimeout(400); // 等面板的出场动画放完再量尺寸
check('目录面板列出全部 5 章，当前这章有标记', (await toc.locator('[data-toc-item]').count()) === 5 && (await toc.locator('[data-toc-item][aria-current="true"]').count()) === 1);
check('目录面板没有横向溢出、每行够 44px', (await overflowing('[data-novel-sheet]')).length === 0 && (await small(['[data-toc-item]'])).length === 0, JSON.stringify([await overflowing('[data-novel-sheet]'), await small(['[data-toc-item]'])]));
await shot('reader-toc');
await page.evaluate(() => (document.querySelector('[data-reader-scroll]').scrollTop = 600));
await toc.locator('[data-toc-item="2"]').click();
await page.waitForTimeout(400);
check('目录跳到第 3 章，并回到这一章开头', (await reader().innerText()).includes('第 3 章') && (await reader().innerText()).includes('（3-1）') && (await page.evaluate(() => document.querySelector('[data-reader-scroll]').scrollTop)) === 0);
await reader().locator('[data-reader-bar="bottom"] button:has-text("下一章")').click();
await page.waitForTimeout(300);
check('下一章：到第 4 章', (await reader().innerText()).includes('（4-1）'));
await reader().locator('[data-reader-bar="bottom"] button:has-text("上一章")').click();
await page.waitForTimeout(300);
check('上一章：回到第 3 章', (await reader().innerText()).includes('（3-1）'));
await reader().locator('button[aria-label="关闭阅读"]').click();
await page.waitForTimeout(300);
check('返回：阅读页关掉，回到目录', (await reader().count()) === 0 && (await writeBtn().count()) === 1);

/* ------------------------------------------------------------ 3. 刷新后还在 */
console.log('# 刷新后纸张和字号还在');
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
check('刷新后目录页还是护眼纸', (await page.evaluate(() => document.querySelector('main [data-nv-root]')?.dataset.nvPaper)) === 'eye');
await chapterLi(1).locator('button[aria-label^="阅读第 2 章"]').click();
await reader().waitFor({ state: 'visible' });
{
  const info = await page.evaluate(() => ({
    paper: document.querySelector('[data-novel-reader]').dataset.nvPaper,
    size: parseFloat(getComputedStyle(document.querySelector('[data-reader-body] > p')).fontSize),
  }));
  check('刷新后阅读页还是护眼纸、19px', info.paper === 'eye' && info.size === 19, JSON.stringify(info));
}
{
  const raw = JSON.stringify(await idbGet('rpnow:novel'));
  check('阅读偏好没有写进书里（书的数据一个字段都没多）', !raw.includes('novelReader') && !raw.includes('fontSize') && JSON.stringify((await idbGet('rpnow:novel')).books[1]) === JSON.stringify(OLD_STATE.books[1]));
}
await page.emulateMedia({ reducedMotion: 'reduce' });
await page.waitForTimeout(200);
{
  const d = await page.evaluate(() => getComputedStyle(document.querySelector('[data-reader-bar="top"]')).transitionDuration);
  check('系统开了「减少动效」：工具栏不做过渡动画', d.split(',').every((x) => parseFloat(x) < 0.001), d);
}
await page.emulateMedia({ reducedMotion: 'no-preference' });

// 三种纸的阅读页截图
for (const paper of ['dark', 'light']) {
  await setPaper(paper);
  await shot(`reader-${paper}`);
}

/* ------------------------------------------------------------ 4. 编辑页 */
console.log('# 编辑页（U4）');
await reader().locator('button[aria-label="编辑本章"]').click();
await editor().waitFor({ state: 'visible', timeout: 5000 });
check('从阅读页点编辑：进编辑页，阅读页关掉', (await reader().count()) === 0 && (await page.evaluate(() => document.querySelector('[data-novel-editor]')?.parentElement === document.body)));
{
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-novel-editor]');
    const ta = root.querySelector('textarea[aria-label="章节正文"]');
    const title = root.querySelector('input[aria-label="章节标题"]');
    const cs = getComputedStyle(ta);
    const ts = getComputedStyle(title);
    return {
      paper: root.dataset.nvPaper,
      border: [cs.borderTopWidth, cs.borderBottomWidth, cs.borderLeftWidth, cs.borderRightWidth].join(),
      bg: cs.backgroundColor,
      radius: cs.borderRadius,
      font: cs.fontFamily,
      size: parseFloat(cs.fontSize),
      leading: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize),
      innerScroll: ta.scrollHeight > ta.clientHeight + 2,
      titleBorder: ts.borderTopWidth + ts.borderBottomWidth,
      titleSize: parseFloat(ts.fontSize),
      titleFont: ts.fontFamily,
      value: ta.value.length,
      bar: root.querySelector('[data-editor-bar]').innerText,
      safe: root.innerHTML.includes('env(safe-area-inset-top') && root.innerHTML.includes('env(safe-area-inset-bottom'),
      width: ta.getBoundingClientRect().width,
    };
  });
  check('编辑页和阅读页同一张纸', info.paper === 'light');
  check('正文框就是纸面：没有边框、没有底色、没有圆角', info.border === '0px,0px,0px,0px' && (info.bg === 'rgba(0, 0, 0, 0)' || info.bg === 'transparent') && info.radius === '0px', JSON.stringify([info.border, info.bg, info.radius]));
  check('正文框字体 / 字号 / 行距和阅读页一样', info.font.includes('Songti SC') && info.size === 19 && Math.abs(info.leading - 1.85) < 0.02);
  check('正文框随内容长高，自己不出滚动条（整页滚）', !info.innerScroll && info.value > 500);
  check('标题是安静的大字输入框（没边框，比正文大，衬线）', info.titleBorder === '0px0px' && info.titleSize > info.size && info.titleFont.includes('Songti SC'), JSON.stringify([info.titleBorder, info.titleSize]));
  check('细工具条里有 取消 / 历史版本 / 保存', ['取消', '历史版本', '保存'].every((k) => info.bar.includes(k)));
  check('编辑页留了安全区', info.safe);
}
check('编辑页按钮都够 44px', (await small(['[data-editor-bar] button'])).length === 0, JSON.stringify(await small(['[data-editor-bar] button'])));
check('编辑页没有横向溢出', (await overflowing('[data-novel-editor]')).length === 0, JSON.stringify(await overflowing('[data-novel-editor]')));
await shot('editor-light');
// 键盘弹起（布局视口变矮）时，写字的区域不被盖住
await page.setViewportSize({ width: 390, height: 520 });
await page.waitForTimeout(400);
{
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-novel-editor]');
    const sc = root.querySelector('[data-editor-scroll]').getBoundingClientRect();
    const bar = root.querySelector('[data-editor-bar]').getBoundingClientRect();
    return { bottom: sc.bottom, vh: window.innerHeight, barTop: bar.top, barBottom: bar.bottom };
  });
  check('视口变矮（键盘弹起）时：工具条还在顶上，写字区在可见范围内', info.bottom <= info.vh + 1 && info.barTop >= 0 && info.barBottom < info.vh / 2, JSON.stringify(info));
}
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(300);

const ch2Before = (await chapters())[1];
const edited = ch2Before.content.replace('第6段：他把手按在剑柄上', '第6段：他把手按在刀柄上');
await editor().locator('textarea[aria-label="章节正文"]').fill(edited);
await editor().locator('input[aria-label="章节标题"]').fill('');
await editor().locator('button', { hasText: /^保存$/ }).click();
await page.waitForTimeout(400);
check('标题清空了不让保存，并且有提示', (await editor().count()) === 1 && (await editor().innerText()).includes('章节标题是必填的') && (await chapters())[1].content === ch2Before.content);
await editor().locator('input[aria-label="章节标题"]').fill('旧章2');
await editor().locator('button', { hasText: /^保存$/ }).click();
await waitFor(async () => (await chapters())[1].content === edited);
check('保存：内容改了，编辑页关掉', (await chapters())[1].content === edited && (await editor().count()) === 0);
{
  const cs = await chapters();
  check('保存前的旧稿存进了历史', (await history()).snapshots.some((s) => s.chapterId === cs[1].id && s.reason === '手动修改前' && s.chapter.content === ch2Before.content));
}
// 取消要先问
await chapterMenu(1, '编辑');
await editor().waitFor({ state: 'visible' });
await editor().locator('textarea[aria-label="章节正文"]').fill('乱改的内容');
await editor().locator('button', { hasText: /^取消$/ }).click();
check('改了没保存就点取消：先问一句', (await page.locator('[role="dialog"][data-state="open"]').innerText()).includes('放弃修改'));
await confirmDialog('放弃');
check('放弃后内容没变', (await editor().count()) === 0 && (await chapters())[1].content === edited);

/* ------------------------------------------------------------ 5. 历史 / 对比 + 时间 */
console.log('# 历史 / 对比在纸面上，时间是上海时间（U6 + 时间）');
await chapterMenu(1, '编辑');
await editor().waitFor({ state: 'visible' });
await editor().locator('button:has-text("历史版本")').click();
await historyOverlay().waitFor({ state: 'visible', timeout: 5000 });
check('从编辑页打开历史版本：盖在编辑页上面', await page.evaluate(() => !!document.elementFromPoint(195, 400)?.closest('[data-novel-history]')));
{
  const snap = (await history()).snapshots.filter((x) => x.reason === '手动修改前').pop();
  const text = await historyOverlay().innerText();
  const want = shanghai(snap.at);
  check(`版本时间是上海时间 ${want}`, text.includes(want), text.slice(0, 160));
  check('上海时间和 UTC 差 8 小时，界面上显示的不是 UTC 那个', want !== utc(snap.at) && !text.includes(utc(snap.at)), `${want} / ${utc(snap.at)}`);
  check('浏览器确实在 Asia/Shanghai', (await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)) === 'Asia/Shanghai');
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-novel-history]');
    return { isRoot: root.classList.contains('nv-root'), paper: root.dataset.nvPaper, bg: window.__nv.rgb(getComputedStyle(root).backgroundColor).map(Math.round).join() };
  });
  check('历史界面也在纸面上（和当前纸张一致）', info.isRoot && info.paper === 'light' && info.bg === '246,241,231', JSON.stringify(info));
}
check('版本列表每行够 44px，没有横向溢出', (await small(['[data-snapshot-id]', '[data-novel-history] button[aria-label="关闭历史版本"]'])).length === 0 && (await overflowing('[data-novel-history]')).length === 0);
await shot('history-list-light');
await historyOverlay().locator('[data-snapshot-id]').first().click();
await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible', timeout: 5000 });
{
  const snap = (await history()).snapshots.filter((x) => x.reason === '手动修改前').pop();
  check('对比界面底部的说明里，时间也是上海时间', (await historyOverlay().innerText()).includes(shanghai(snap.at)));
}
for (const paper of ['light', 'dark', 'eye']) {
  await setPaper(paper);
  const info = await page.evaluate(() => {
    const view = document.querySelector('[data-diff-view]');
    const del = view.querySelector('[data-diff-row="del"]');
    const add = view.querySelector('[data-diff-row="add"]');
    const same = view.querySelector('[data-diff-row="same"]');
    const paperBg = window.__nv.rgb(getComputedStyle(document.querySelector('[data-novel-history]')).backgroundColor);
    // 半透明的行底色叠在纸上之后，实际看到的颜色
    const over = (el) => {
      const s = getComputedStyle(el).backgroundColor;
      const v = (s.match(/[\d.]+/g) ?? []).map(Number);
      const rgb = s.startsWith('color(') ? v.slice(0, 3).map((x) => x * 255) : v.slice(0, 3);
      const a = v.length > 3 ? v[3] : 1;
      return rgb.map((c, i) => c * a + paperBg[i] * (1 - a));
    };
    const d = over(del);
    const a = over(add);
    const dist = (x, y) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
    const text = (el) => getComputedStyle(el.querySelector('span:last-child')).color;
    const toCss = (c) => `rgb(${c.map(Math.round).join(', ')})`;
    return {
      delRed: d[0] - d[1],
      addGreen: a[1] - a[0],
      delVsPaper: dist(d, paperBg),
      addVsPaper: dist(a, paperBg),
      delVsAdd: dist(d, a),
      delText: window.__nv.contrast(text(del), toCss(d)),
      addText: window.__nv.contrast(text(add), toCss(a)),
      sameBg: getComputedStyle(same).backgroundColor,
      signs: [del.querySelector('[data-diff-sign]').textContent, add.querySelector('[data-diff-sign]').textContent].join(''),
      edge: [getComputedStyle(del).boxShadow !== 'none', getComputedStyle(add).boxShadow !== 'none'].join(),
      marks: [...view.querySelectorAll('mark')].map((m) => m.textContent).join('|'),
      overflow: view.parentElement.scrollWidth > view.parentElement.clientWidth + 1,
    };
  });
  check(`${paper}：删除行偏红、新增行偏绿`, info.delRed > 8 && info.addGreen > 4, JSON.stringify([info.delRed, info.addGreen]));
  check(`${paper}：红绿两种行和纸色、和彼此都分得开`, info.delVsPaper > 14 && info.addVsPaper > 10 && info.delVsAdd > 25, JSON.stringify([info.delVsPaper, info.addVsPaper, info.delVsAdd].map(Math.round)));
  check(`${paper}：红绿行上的字照样清楚（对比度 ≥ 4.5）`, info.delText >= 4.5 && info.addText >= 4.5, `${info.delText.toFixed(1)} / ${info.addText.toFixed(1)}`);
  check(`${paper}：不只靠颜色——行首有 - / + 记号和色条，行内只高亮改掉的字`, info.signs === '-+' && info.edge === 'true,true' && info.marks === '剑|刀' && (info.sameBg === 'rgba(0, 0, 0, 0)' || info.sameBg === 'transparent'));
  check(`${paper}：对比界面没有横向滚动`, !info.overflow);
  await shot(`diff-${paper}`);
}
await setPaper('light');
check('对比界面：回退按钮够高、在屏幕里', await page.evaluate(() => {
  const b = [...document.querySelectorAll('[data-novel-history] button')].find((x) => x.textContent.includes('回退到这个版本')).getBoundingClientRect();
  return b.height >= 44 && b.bottom <= 844 && b.left >= 0 && b.right <= 390;
}));
// 回退之后，底下的编辑页显示的是回退后的内容（不会拿旧草稿盖掉）
await historyOverlay().locator('button:has-text("回退到这个版本")').click();
await confirmDialog('回退');
await waitFor(async () => (await chapters())[1].content === ch2Before.content);
await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
await page.waitForTimeout(300);
check('回退后，还开着的编辑页里是回退后的内容', (await editor().locator('textarea[aria-label="章节正文"]').inputValue()) === ch2Before.content);
await editor().locator('button', { hasText: /^取消$/ }).click();
await page.waitForTimeout(300);
check('没改动时点取消直接关掉，不多问', (await editor().count()) === 0);

/* ------------------------------------------------------------ 6. 目录页 */
console.log('# 目录页（U3）');
{
  const info = await page.evaluate(() => {
    const main = document.querySelector('main');
    const primary = [...main.querySelectorAll('button')].filter((b) => /bg-\[var\(--rp-accent\)\]/.test(b.className) && b.getClientRects().length > 0);
    const rows = [...main.querySelectorAll('[data-chapter-row]')];
    const first = rows[0];
    const cs = getComputedStyle(first);
    const instr = main.querySelector('#nv-instruction').getBoundingClientRect();
    const write = [...main.querySelectorAll('button')].find((b) => b.textContent.includes('提笔续写')).getBoundingClientRect();
    return {
      primary: primary.map((b) => b.textContent.trim()),
      setupOpen: main.querySelector('[data-write-setup]').getAttribute('aria-expanded'),
      setupSummary: main.querySelector('[data-write-setup]').innerText.replace(/\s+/g, ' '),
      hidden: ['#nv-wordcount', '#nv-count', '#nv-pause-each'].map((s) => main.querySelectorAll(s).length).join(),
      rows: rows.length,
      rowText: first.innerText.replace(/\s+/g, ' '),
      rowCard: [cs.borderTopWidth, cs.borderLeftWidth, cs.borderRadius, cs.backgroundColor].join('|'),
      rowButtons: first.querySelectorAll('button').length,
      titleFont: getComputedStyle(first.querySelector('.nv-serif')).fontFamily,
      order: instr.bottom <= write.top,
      writeW: write.width,
      chips: main.querySelectorAll('button[aria-label^="跳到第"]').length,
    };
  });
  // 卡片式改版：按钮在「写下一章」卡里，占满卡的内宽（390 宽屏上 326px）
  check('整页只有一个主按钮：提笔续写（占满卡片内宽），本章指示就在它上面', info.primary.length === 1 && info.primary[0] === '提笔续写' && info.order && info.writeW >= 320, JSON.stringify(info.primary));
  check('字数 / 章数 / 每章停一下 收在「写作设置」里，平时只显示一行摘要', info.setupOpen === 'false' && info.hidden === '0,0,0' && info.setupSummary.includes('每章约 2500 字') && info.setupSummary.includes('一次 1 章'), info.setupSummary);
  check('每章一张卡，第一行是：序号、标题、字数、摘要', info.rows === 5 && /^1 旧章1 611 字 旧摘要1号/.test(info.rowText), info.rowText);
  // 卡片式改版：每章一张卡（四周细边、16px 圆角、比纸稍亮的底）
  check('每章是一张卡片（四周细边、圆角、卡片底色），标题用衬线', info.rowCard === '1px|1px|16px|rgb(255, 253, 248)' && info.titleFont.includes('Songti SC'), info.rowCard);
  check('每行只有两个按钮：点行阅读 + 「更多」菜单', info.rowButtons === 2);
}
{
  const text = await chapterLi(1).innerText();
  check('没写摘要的章节，用正文第一句当那一行说明', text.includes('第1段：他把手按在剑柄上'));
}
await closeToasts();
await chapterLi(0).locator('button[aria-label="第 1 章的更多操作"]').click();
{
  const items = await page.locator('[role="menuitem"]').allInnerTexts();
  // 第 4 批加了「跑偏检查」「找伏笔」两项（最后一章还多一项「再写一条路」，这里看的是第 1 章）
  const want = ['阅读', '编辑', '重写', '跑偏检查', '找伏笔（会多调用一次模型）', '历史版本', '看 / 改摘要', '本章书评', '复制本章', '上移一章', '下移一章', '删除本章'];
  check('每章的操作都在「更多」菜单里（12 项，一个不少）', want.every((w) => items.some((t) => t.trim() === w)) && items.length === want.length, JSON.stringify(items));
}
await shot('chapters-menu-light');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
check('目录页主要控件都够 44px', (await small(['main #nv-instruction', 'main [data-write-setup]', 'main [data-chapter-row] button', 'main nav[aria-label="小说分区"] button'])).length === 0 && (await page.evaluate(() => [...document.querySelectorAll('main button')].filter((b) => /提笔续写|新建空白章/.test(b.textContent)).every((b) => b.getBoundingClientRect().height >= 44))), JSON.stringify(await small(['main #nv-instruction', 'main [data-write-setup]', 'main [data-chapter-row] button', 'main nav[aria-label="小说分区"] button'])));
check('目录页没有横向溢出', (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
await shot('chapters-light');
await openSetup();
check('点开「写作设置」：一行一件事（单章字数在上，一次写几章在下）', await page.evaluate(() => {
  const a = document.querySelector('#nv-wordcount').getBoundingClientRect();
  const b = document.querySelector('#nv-count').getBoundingClientRect();
  const la = document.querySelector('label[for="nv-wordcount"]').getBoundingClientRect();
  return la.bottom <= a.top && a.bottom < b.top && Math.abs(a.left - b.left) < 1 && a.width > 300 && a.height >= 44;
}));
await shot('chapters-setup-light');
// 摘要 / 书评 收在菜单里，点了才展开
await chapterMenu(0, '摘要');
check('菜单里点「看 / 改摘要」：这一章下面出现摘要框，写明发摘要还是发全文', (await chapterLi(0).locator('textarea[aria-label="章节摘要"]').count()) === 1 && (await chapterLi(0).innerText()).includes('最近 3 章发全文'));
await chapterMenu(0, '本章书评');
check('菜单里点「本章书评」：出现书评区，写明点了才调用模型', (await chapterLi(0).innerText()).includes('生成书评') && (await chapterLi(0).innerText()).includes('会调用一次模型'));
check('没点「生成书评」就没有发任何请求', bodies.length === 0);
check('展开摘要和书评后也没有横向溢出', (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
await chapterMenu(0, '收起摘要');
await chapterMenu(0, '收起书评');

/* ------------------------------------------------------------ 7. 实时阅读视图 */
console.log('# 生成中的全屏实时阅读视图（U3）');
await pickCount('1 章');
mode = 'slow';
await page.locator('main [data-nv-root] .rp-scroll').first().evaluate((el) => (el.scrollTop = 0));
await page.locator('#nv-instruction').fill('实时视图测试');
const beforeLive = (await chapters()).length;
await writeBtn().click();
await live().waitFor({ state: 'visible', timeout: 10000 });
check('点续写后出现全屏实时阅读视图（挂在 body 上、铺满屏幕）', await page.evaluate(() => {
  const el = document.querySelector('[data-novel-live]');
  const r = el.getBoundingClientRect();
  return el.parentElement === document.body && r.width === 390 && r.height === 844 && el.classList.contains('nv-root');
}));
await waitFor(async () => (await live().locator('[data-novel-stream]').innerText()).includes('慢慢写的第3句'), 15000, 80);
{
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-novel-live]');
    const p = root.querySelector('[data-novel-stream] article > p');
    const cs = getComputedStyle(p);
    return {
      label: root.querySelector('[data-live-label]').textContent,
      words: root.querySelector('[data-live-words]').textContent,
      title: root.querySelector('[data-novel-stream] h2')?.textContent,
      font: cs.fontFamily,
      size: parseFloat(cs.fontSize),
      leading: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize),
      indent: parseFloat(cs.textIndent),
      stop: [...root.querySelectorAll('button')].filter((b) => b.textContent.includes('停止')).length,
      hint: root.innerText.includes('未写完'),
      safe: root.innerHTML.includes('env(safe-area-inset-top') && root.innerHTML.includes('env(safe-area-inset-bottom'),
      streamH: root.querySelector('[data-novel-stream]').getBoundingClientRect().height,
    };
  });
  check('顶上写着在写第几章，旁边是不断往上走的字数', info.label.includes(`正在写第 ${beforeLive + 1} 章`) && /^\d[\d,]* 字$/.test(info.words.trim()), JSON.stringify([info.label, info.words]));
  check('标题单独成一行大字，正文用阅读页的排版（衬线、19px、行距 1.85、首行缩进）', info.title === '慢章标题' && info.font.includes('Songti SC') && info.size === 19 && Math.abs(info.leading - 1.85) < 0.02 && Math.abs(info.indent - 38) < 0.5, JSON.stringify(info));
  check('阅读区占了大半屏（不再是小灰框）', info.streamH > 560, String(info.streamH));
  check('有「停止」按钮，并写明停下会留成未写完的一章；留了安全区', info.stop === 1 && info.hint && info.safe);
}
const w1 = Number((await live().locator('[data-live-words]').innerText()).replace(/[^\d]/g, ''));
// 等内容超过一屏
await waitFor(() => page.evaluate(() => {
  const el = document.querySelector('[data-novel-stream]');
  return el.scrollHeight > el.clientHeight + 400;
}), 20000, 100);
{
  const s = await page.evaluate(() => {
    const el = document.querySelector('[data-novel-stream]');
    return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, top: el.scrollTop, following: document.querySelector('[data-novel-live]').dataset.following, pill: document.querySelectorAll('[data-live-latest]').length };
  });
  check('内容超过一屏后，自动跟着最新一行走', s.gap <= 60 && s.top > 300 && s.following === 'true' && s.pill === 0, JSON.stringify(s));
}
const w2 = Number((await live().locator('[data-live-words]').innerText()).replace(/[^\d]/g, ''));
check('字数在涨', w2 > w1, `${w1} → ${w2}`);
check('实时视图没有横向溢出，摘要分隔线不会当正文显示', (await overflowing('[data-novel-live]')).length === 0 && !(await live().innerText()).includes('---'));
await shot('live-light');
await setPaper('dark');
await shot('live-dark');
await setPaper('eye');
await shot('live-eye');
await setPaper('light');
// 往上翻
await page.evaluate(() => {
  const el = document.querySelector('[data-novel-stream]');
  el.scrollTop = 40;
});
await page.locator('[data-live-latest]').waitFor({ state: 'visible', timeout: 3000 });
const hBefore = await page.evaluate(() => document.querySelector('[data-novel-stream]').scrollHeight);
await sleep(900);
{
  const s = await page.evaluate(() => {
    const el = document.querySelector('[data-novel-stream]');
    return { top: el.scrollTop, h: el.scrollHeight, following: document.querySelector('[data-novel-live]').dataset.following };
  });
  check('往上翻以后不再被拽回底部（字还在继续写），并出现「回到最新」', s.top <= 60 && s.h > hBefore && s.following === 'false', JSON.stringify({ ...s, hBefore }));
}
check('「回到最新」够 44px', (await small(['[data-live-latest]'])).length === 0);
await shot('live-latest-pill-light');
await page.locator('[data-live-latest]').click();
await page.waitForTimeout(300);
{
  const s = await page.evaluate(() => {
    const el = document.querySelector('[data-novel-stream]');
    return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, following: document.querySelector('[data-novel-live]').dataset.following, pill: document.querySelectorAll('[data-live-latest]').length };
  });
  check('点「回到最新」：回到底部并重新跟随，按钮消失', s.gap <= 60 && s.following === 'true' && s.pill === 0, JSON.stringify(s));
}
// 自己滚回底部也恢复跟随
await page.evaluate(() => (document.querySelector('[data-novel-stream]').scrollTop = 40));
await page.locator('[data-live-latest]').waitFor({ state: 'visible', timeout: 3000 });
await page.evaluate(() => {
  const el = document.querySelector('[data-novel-stream]');
  el.scrollTop = el.scrollHeight;
});
await page.waitForTimeout(300);
check('自己翻回底部也会恢复跟随', (await page.evaluate(() => document.querySelector('[data-novel-live]').dataset.following)) === 'true');
// 收起 / 再打开
await live().locator('button[aria-label^="收起"]').click();
await page.waitForTimeout(300);
{
  const running = page.locator('main [data-novel-running]');
  check('收起：回到目录页，写作没停，目录页上有一行「正在写…」带 看实时 / 停止', (await live().count()) === 0 && (await running.count()) === 1 && (await running.innerText()).includes('正在写') && (await running.locator('button').count()) === 2);
  check('收起后那一行的按钮够 44px', (await small(['main [data-novel-running] button'])).length === 0);
  await shot('chapters-running-light');
  await running.locator('button:has-text("看实时")').click();
  await live().waitFor({ state: 'visible', timeout: 3000 });
  check('点「看实时」：实时视图回来，字还在', (await live().locator('[data-novel-stream]').innerText()).includes('慢慢写的第1句'));
}
await live().locator('button:has-text("停止")').click();
await waitIdle();
mode = 'fast';
{
  const cs = await chapters();
  const half = cs[beforeLive];
  check('停止：实时视图关掉，多了一章，标成未写完', (await live().count()) === 0 && cs.length === beforeLive + 1 && half?.partial === true);
  check('半章保留了已经写出来的字和标题', !!half && half.title === '慢章标题' && half.content.startsWith('慢慢写的第1句。') && half.content.length > 100 && half.content.length < SLOW_BODY.length);
  check('半章存进了 IndexedDB（刷新不丢）', (await idbGet('rpnow:novel')).books[0].chapters[beforeLive]?.partial === true);
  check('只发了 1 次请求，带着本章指示', bodies.length === 1 && userOf(bodies[0]).includes('实时视图测试'));
  await chapterLi(beforeLive).scrollIntoViewIfNeeded();
  const text = await chapterLi(beforeLive).innerText();
  check('目录里这一章标着「未写完」，下面有「接着写」和「当作已写完」', text.includes('未写完') && text.includes('接着写') && text.includes('当作已写完'));
  check('「接着写」「当作已写完」够 44px', (await small(['main [data-partial-callout] button'])).length === 0);
  await shot('chapters-partial-light');
  await chapterLi(beforeLive).locator('button:has-text("当作已写完")').click();
  await page.waitForTimeout(400);
  check('「当作已写完」去掉标记', !(await chapters())[beforeLive].partial);
}

/* ------------------------------------------------------------ 8. 每章停一下（第 1 批）在新界面里 */
console.log('# 第 1 批的「每章停一下」在新界面里照常能用');
await pickCount('3 章');
check('选了多章：「写作设置」里出现「每章写完停一下」，默认开；摘要那一行也写着', (await page.locator('#nv-pause-each').getAttribute('data-state')) === 'checked' && (await page.locator('main [data-write-setup]').innerText()).includes('每章停一下'));
await page.locator('main [data-nv-root] .rp-scroll').first().evaluate((el) => (el.scrollTop = 0));
await page.locator('#nv-instruction').fill('多章指示乙');
const before3 = bodies.length;
const n3 = (await chapters()).length;
let sawLive = false;
await writeBtn().click();
const pauseSheet = page.locator('[role="dialog"][aria-label="写完一章，先停一下"]');
await waitFor(async () => {
  if (await live().count()) sawLive = true;
  return (await pauseSheet.count()) > 0;
}, 20000, 40);
await pauseSheet.waitFor({ state: 'visible', timeout: 20000 });
await page.waitForTimeout(400);
check('写的时候是实时视图，写完一章换成暂停面板（实时视图让开）', sawLive && (await live().count()) === 0);
check('写完第 1 章停下来了：只发了 1 次请求', (await chapters()).length === n3 + 1 && bodies.length === before3 + 1);
await sleep(1500);
check('不点就一直停着', bodies.length === before3 + 1);
{
  const text = await pauseSheet.innerText();
  check('暂停面板里能看到刚写完的那一章、进度和三个选择', text.includes(`新章标题${replyNo}`) && text.includes('1 / 3') && ['继续写下一章', '改方向后继续', '到此为止'].every((k) => text.includes(k)));
  const info = await page.evaluate(() => {
    const sheet = document.querySelector('[data-novel-sheet]');
    const p = sheet.querySelector('[data-pause-chapter] p:not(.nv-serif)');
    return { isRoot: sheet.classList.contains('nv-root'), paper: sheet.dataset.nvPaper, font: getComputedStyle(sheet.querySelector('[data-pause-chapter] .nv-prose p')).fontFamily, btn: [...sheet.querySelectorAll('button')].filter((b) => b.textContent.trim() && b.getBoundingClientRect().height < 44).length, has: !!p };
  });
  check('暂停面板也在纸面上，章节预览用衬线，按钮都够 44px', info.isRoot && info.paper === 'light' && info.font.includes('Songti SC') && info.btn === 0, JSON.stringify(info));
}
check('暂停面板没有横向溢出', (await overflowing('[data-novel-sheet]')).length === 0, JSON.stringify(await overflowing('[data-novel-sheet]')));
await shot('pause-light');
check('暂停时目录页那一行写着「停下了，等你决定」', (await page.locator('main [data-novel-running]').innerText()).includes('停下了'));
await pauseSheet.locator('button', { hasText: '改方向后继续' }).click();
await page.locator('#nv-redirect').fill('新方向丙：转到反派视角');
await shot('pause-redirect-light');
await pauseSheet.locator('button', { hasText: '按新方向继续' }).click();
await waitFor(async () => bodies.length === before3 + 2);
await pauseSheet.waitFor({ state: 'visible', timeout: 20000 });
check('改方向后：下一章的请求用新指示，不带旧指示', userOf(bodies[before3 + 1]).includes('新方向丙：转到反派视角') && !userOf(bodies[before3 + 1]).includes('多章指示乙'));
check('第 2 章写完又停下来了', (await chapters()).length === n3 + 2 && bodies.length === before3 + 2);
await pauseSheet.locator('button', { hasText: '到此为止' }).click();
await waitIdle();
await sleep(1200);
check('到此为止：不再写第 3 章，回到目录', bodies.length === before3 + 2 && (await chapters()).length === n3 + 2 && (await pauseSheet.count()) === 0 && (await live().count()) === 0);
await pickCount('1 章');

/* ------------------------------------------------------------ 9. 新建空白章 */
console.log('# 新建空白章直接进编辑页');
{
  const n = (await chapters()).length;
  await page.locator('main button:has-text("新建空白章")').click();
  await editor().waitFor({ state: 'visible', timeout: 5000 });
  check('点「新建空白章」：多一章，并直接进编辑页', (await chapters()).length === n + 1 && (await editor().locator('input[aria-label="章节标题"]').inputValue()) === `第 ${n + 1} 章`);
  await editor().locator('textarea[aria-label="章节正文"]').fill('自己写的第一段。\n自己写的第二段。');
  await editor().locator('button', { hasText: /^保存$/ }).click();
  await waitFor(async () => (await chapters())[n]?.content === '自己写的第一段。\n自己写的第二段。');
  const c = (await chapters())[n];
  check('自己写的内容保存成功，字数也对', c.content === '自己写的第一段。\n自己写的第二段。' && c.wordCount > 0 && (await editor().count()) === 0);
  // 空章节的阅读页
  await chapterMenu(n, '删除本章');
  await confirmDialog('删除');
  await waitFor(async () => (await chapters()).length === n);
  check('菜单里的删除照常能用（并且进了历史）', (await chapters()).length === n && (await history()).snapshots.some((s) => s.reason === '删除本章前' && s.chapterDeleted));
}

/* ------------------------------------------------------------ 10. 书架 */
console.log('# 书架（U2）');
await go('#novel');
await page.locator('main button[aria-label="打开《旧格式的书》"]').waitFor({ timeout: 10000 });
{
  const info = await page.evaluate(() => {
    const main = document.querySelector('main');
    const covers = [...main.querySelectorAll('ul.grid > li')].map((li) => li.getBoundingClientRect());
    const first = main.querySelector('ul.grid > li');
    const cover = first.querySelector('[aria-hidden="true"]').getBoundingClientRect();
    const search = main.querySelector('input[aria-label="搜索书籍"]').getBoundingClientRect();
    const sort = main.querySelector('[aria-label="排序方式"]').getBoundingClientRect();
    return {
      root: !!main.querySelector('[data-nv-root].nv-root'),
      n: covers.length,
      row1: covers.slice(0, 3).map((c) => Math.round(c.top)).join(),
      row2Top: Math.round(covers[3].top),
      lefts: covers.slice(0, 3).map((c) => Math.round(c.left)),
      ratio: cover.height / cover.width,
      titleFont: getComputedStyle(first.querySelector('.nv-serif')).fontFamily,
      searchRow: search.bottom <= sort.top,
      text: main.innerText,
    };
  });
  check('书架在纸面上', info.root);
  check('三列竖版封面：前三本在同一行，第四本换行', info.n === 4 && new Set(info.row1.split(',')).size === 1 && info.row2Top > Number(info.row1.split(',')[0]) && info.lefts[0] < info.lefts[1] && info.lefts[1] < info.lefts[2], JSON.stringify(info.row1));
  check('封面是 2:3 的竖版', Math.abs(info.ratio - 1.5) < 0.05, String(info.ratio));
  check('搜索单独一行，排序和新建在下一行', info.searchRow && info.text.includes('新建书籍') && info.text.includes('共 4 本'));
  check('书名用衬线', info.titleFont.includes('Songti SC'));
}
check('书架上的 搜索 / 排序 / 更多 / 新建 都够 44px', (await small(['main input[aria-label="搜索书籍"]', 'main [aria-label="排序方式"]', 'main button[aria-label="书架的更多操作"]'])).length === 0 && (await page.evaluate(() => [...document.querySelectorAll('main button')].find((b) => b.textContent.includes('新建书籍')).getBoundingClientRect().height >= 44)), JSON.stringify(await small(['main input[aria-label="搜索书籍"]', 'main [aria-label="排序方式"]', 'main button[aria-label="书架的更多操作"]'])));
check('书架没有横向溢出（长书名被截断）', (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
await shot('bookshelf-light');
await page.locator('main button[aria-label="书架的更多操作"]').click();
check('书架「更多」里有「导入 TXT」入口', (await page.locator('[role="menuitem"]', { hasText: '导入 TXT' }).count()) === 1);
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
// 排序
await page.locator('main [aria-label="排序方式"]').click();
await page.locator('[role="option"]', { hasText: '章节最多' }).click();
await page.waitForTimeout(300);
check('排序照常能用（章节最多的排第一）', (await page.locator('main ul.grid > li').first().innerText()).includes('旧格式的书'));
// 搜索
await page.locator('main input[aria-label="搜索书籍"]').fill('雨夜');
await page.waitForTimeout(300);
check('搜索照常能用', (await page.locator('main ul.grid > li').count()) === 1 && (await page.locator('main ul.grid > li').first().innerText()).includes('雨夜长街'));
await page.locator('main input[aria-label="搜索书籍"]').fill('');
// 导入 TXT（真的走一遍）
{
  const txt = await page.evaluate(async () => {
    const m = await import('/src/core/novel/types.ts');
    const s = window.__rpnowStore.getState().novel;
    return m.exportBookTxt({ ...s.books.find((b) => b.id === 'book_old_2'), title: '导入进来的书' });
  });
  await page.locator('main input[data-shelf-import]').setInputFiles({ name: '导入进来的书.txt', mimeType: 'text/plain', buffer: Buffer.from(txt) });
  await confirmDialog('导入');
  await waitFor(async () => (await page.evaluate(() => window.__rpnowStore.getState().novel.books.length)) === 5);
  const s = await page.evaluate(() => window.__rpnowStore.getState().novel);
  check('从书架导入 TXT：多了一本书，原来的书都在', s.books.length === 5 && s.books.some((b) => b.title === '导入进来的书' && b.chapters.length === 2) && s.books.filter((b) => b.id.startsWith('book_old_')).length === 4);
}
// 长按多选删除（不能退步）+ 最近删除
await page.locator('main button[aria-label="打开《第四本》"]').dispatchEvent('pointerdown');
await sleep(750);
await page.locator('main button[aria-label="选择《第四本》"]').dispatchEvent('pointerup');
check('长按进入多选，底部出现 取消 / 已选 1 本 / 删除', (await page.locator('main').innerText()).includes('已选 1 本'));
await shot('bookshelf-select-light');
await page.locator('main button', { hasText: /^\s*删除$/ }).click();
await confirmDialog('删除');
await waitFor(async () => (await page.evaluate(() => window.__rpnowStore.getState().novel.books.length)) === 4);
const deletedEntry = page.locator('main button:has-text("最近删除的书")');
await deletedEntry.waitFor({ timeout: 5000 });
check('删掉的书进了「最近删除的书」，入口够 44px', (await deletedEntry.innerText()).includes('1 本') && (await deletedEntry.boundingBox()).height >= 44);
await deletedEntry.click();
const deletedSheet = page.locator('[role="dialog"][aria-label="最近删除的书"]');
await deletedSheet.waitFor({ state: 'visible' });
await page.waitForTimeout(400);
{
  const text = await deletedSheet.innerText();
  const at = (await idbGet('rpnow:novel:history:book_old_4')).deletedAt;
  check(`最近删除：删除时间是上海时间 ${shanghai(at)}`, text.includes(`${shanghai(at)} 删除`) && text.includes('还能留 30 天'), text.slice(0, 200));
  check('最近删除面板在纸面上、没有横向溢出、按钮够 44px', (await page.evaluate(() => document.querySelector('[data-novel-sheet]').classList.contains('nv-root'))) && (await overflowing('[data-novel-sheet]')).length === 0 && (await small(['[data-deleted-book] button'])).length === 0, JSON.stringify([await overflowing('[data-novel-sheet]'), await small(['[data-deleted-book] button'])]));
}
await shot('deleted-books-light');
await deletedSheet.locator('button', { hasText: /^\s*恢复$/ }).click();
await waitFor(async () => (await page.evaluate(() => window.__rpnowStore.getState().novel.books.length)) === 5);
check('恢复后书回到书架', (await page.evaluate(() => window.__rpnowStore.getState().novel.books.some((b) => b.id === 'book_old_4'))));

/* ------------------------------------------------------------ 11. 设定 / 角色 / 查找 */
console.log('# 设定 / 角色 / 查找（U5）');
await page.locator('main button[aria-label="打开《旧格式的书》"]').click();
await writeBtn().waitFor({ timeout: 10000 });
await page.locator('main nav[aria-label="小说分区"] button:has-text("设定")').click();
await page.locator('#nv-world').waitFor({ timeout: 5000 });
{
  const info = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const box = (s) => q(s).getBoundingClientRect();
    const labelAbove = (id) => {
      const l = q(`label[for="${id}"]`);
      return !!l && l.getBoundingClientRect().bottom <= box(`#${id}`).top + 1;
    };
    const w = getComputedStyle(q('#nv-world'));
    const ids = ['nv-title', 'nv-world', 'nv-outline', 'nv-goal', 'nv-negative'];
    const tops = ids.map((id) => box(`#${id}`).top);
    return {
      labels: ids.map(labelAbove).join(),
      stacked: tops.every((t, i) => i === 0 || t > tops[i - 1]),
      sameLeft: new Set(ids.map((id) => Math.round(box(`#${id}`).left))).size === 1,
      fullWidth: ids.every((id) => box(`#${id}`).width >= 320),
      worldFont: w.fontFamily,
      worldLeading: parseFloat(w.lineHeight) / parseFloat(w.fontSize),
      worldSides: [w.borderLeftWidth, w.borderRightWidth, w.borderRadius, w.backgroundColor].join('|'),
      cards: document.querySelectorAll('main [data-nv-root] .rp-scroll section.nv-card').length,
      nested: document.querySelectorAll('main [data-nv-root] .nv-card .nv-card').length,
      models: ['#nv-model', '#nv-review-model', '#nv-comment-model'].map((s) => document.querySelectorAll(s).length).join(),
      modelsRow: q('[data-models-toggle]').innerText.replace(/\s+/g, ' '),
    };
  });
  check('设定页：标签都在输入框上面', info.labels === 'true,true,true,true,true', info.labels);
  check('设定页：一行一件事（每个输入框各占一行、左边对齐、占满卡片内宽）', info.stacked && info.sameLeft && info.fullWidth);
  // 卡片式改版：长文本框是卡片里一块纸色的写字区（细边、12px 圆角、纸色底）
  check('世界观 / 大纲是卡片里的纸色写字区：衬线、行距宽、细边圆角、纸色底', info.worldFont.includes('Songti SC') && info.worldLeading >= 1.75 && info.worldSides === '1px|1px|12px|rgb(246, 241, 231)', info.worldSides);
  // 卡片式改版：设定页分成 5 张卡（基本信息 / 大纲 / 设定铁律 / 目标与内容 / 模型），卡片不套卡片
  check('设定页分成 5 张卡，卡片不套卡片', info.cards === 5 && info.nested === 0, `${info.cards}/${info.nested}`);
  check('三个模型选择框收在「模型」一行里，平时不摊开', info.models === '0,0,0' && info.modelsRow.includes('都用默认模型'));
}
{
  const h1 = await page.evaluate(() => document.querySelector('#nv-world').getBoundingClientRect().height);
  const long = Array.from({ length: 12 }, (_, i) => `世界观第${i + 1}条：这里常年下雨，城墙外是望不到头的沼泽。`).join('\n');
  await page.locator('#nv-world').fill(long);
  await page.waitForTimeout(300);
  const info = await page.evaluate(() => {
    const el = document.querySelector('#nv-world');
    return { h: el.getBoundingClientRect().height, inner: el.scrollHeight > el.clientHeight + 2 };
  });
  check('世界观写长了，输入框自己长高，不出内部滚动条', info.h > h1 + 100 && !info.inner, `${h1} → ${info.h}`);
  check('改动存进了这本书', (await book()).worldView === long);
}
await page.locator('main [data-models-toggle]').click();
await page.waitForTimeout(250);
check('点开「模型」：三个模型选择框各占一行，标签在上', await page.evaluate(() => {
  const ids = ['nv-model', 'nv-review-model', 'nv-comment-model'];
  const b = ids.map((id) => document.querySelector(`#${id}`).getBoundingClientRect());
  return b.every((x, i) => (i === 0 || x.top > b[i - 1].bottom) && x.width >= 320 && x.height >= 44) && ids.every((id) => document.querySelector(`label[for="${id}"]`).getBoundingClientRect().bottom <= document.querySelector(`#${id}`).getBoundingClientRect().top + 1);
}));
check('设定页输入框和开关行都够 44px，没有横向溢出', (await small(['main #nv-title', 'main #nv-goal', 'main [data-models-toggle]'])).length === 0 && (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
await page.locator('main [data-nv-root] .rp-scroll').first().evaluate((el) => (el.scrollTop = 0));
await shot('settings-light');
await page.locator('main [data-nv-root] .rp-scroll').first().evaluate((el) => (el.scrollTop = el.scrollHeight));
await shot('settings-bottom-light');

await page.locator('main nav[aria-label="小说分区"] button:has-text("角色")').click();
await page.locator('main button[aria-label="新建小说角色"]').waitFor({ timeout: 5000 });
await page.locator('main button[aria-label="新建小说角色"]').click();
await page.waitForTimeout(300);
{
  const info = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('main [data-character-row]')];
    const r = rows[0];
    const inputs = [...r.querySelectorAll('input, textarea')].map((e) => e.getBoundingClientRect());
    const labels = [...r.querySelectorAll('label')].map((l) => {
      const f = document.getElementById(l.getAttribute('for'));
      return l.getBoundingClientRect().bottom <= f.getBoundingClientRect().top + 1;
    });
    const cs = getComputedStyle(r);
    return {
      n: rows.length,
      stacked: inputs.every((b, i) => i === 0 || b.top >= inputs[i - 1].bottom) && inputs.every((b) => b.width >= 320),
      labels: labels.length === 3 && labels.every(Boolean),
      card: [cs.borderLeftWidth, cs.borderRadius, cs.backgroundColor].join('|'),
      hint: rows[1].innerText.includes('角色名是必填的'),
      head: r.querySelector('.nv-serif').textContent,
    };
  });
  check('角色页：名字 / 身份 / 描述各占一行，标签在上', info.n === 2 && info.stacked && info.labels);
  // 卡片式改版：每个角色一张卡
  check('每个角色一张卡；没填名字的角色有红字提示', info.card === '1px|14px|rgb(255, 253, 248)' && info.hint && info.head === '阿尔', info.card);
}
check('角色页按钮够 44px，没有横向溢出', (await small(['main button[aria-label="新建小说角色"]', 'main button[aria-label="删除角色"]', 'main [data-character-row] input'])).length === 0 && (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await small(['main button[aria-label="新建小说角色"]', 'main button[aria-label="删除角色"]', 'main [data-character-row] input'])));
await shot('characters-light');
await page.locator('main [data-character-row]').nth(1).locator('button[aria-label="删除角色"]').click();
await confirmDialog('删除');
check('删除角色照常能用（先确认）', (await book()).characters.length === 1);

await page.locator('main nav[aria-label="小说分区"] button:has-text("查找")').click();
await page.locator('#nv-find').waitFor({ timeout: 5000 });
{
  const info = await page.evaluate(() => {
    const f = document.querySelector('#nv-find').getBoundingClientRect();
    const r = document.querySelector('#nv-replace').getBoundingClientRect();
    const b = [...document.querySelectorAll('main button')].find((x) => x.textContent.includes('查找全部')).getBoundingClientRect();
    return { hs: [f.height, r.height, b.height, f.width, r.width, b.width], stacked: f.bottom < r.top && r.bottom < b.top, wide: f.width > 330 && r.width > 330 && b.width > 330, tall: f.height >= 44 && r.height >= 44 && b.height >= 44, replaceBtns: [...document.querySelectorAll('main button')].filter((x) => /替换当前|全部替换/.test(x.textContent)).length };
  });
  check('查找页：查找、替换为、查找全部 各占一行，都够 44px', info.stacked && info.wide && info.tall, JSON.stringify(info));
  check('还没查找时不摆出替换按钮（没有东西可换）', info.replaceBtns === 0);
}
await shot('search-empty-light');
const countOf = async (word) => (await chapters()).reduce((n, c) => n + c.content.split(word).length - 1, 0);
const swords = await countOf('剑柄');
await page.locator('#nv-find').fill('剑柄');
await page.locator('#nv-replace').fill('刀柄');
await page.locator('main button:has-text("查找全部")').click();
await page.waitForTimeout(400);
check(`查找：列出全部 ${swords} 处，写着「第 1 / ${swords} 处」`, (await page.locator('main [data-match]').count()) === swords && (await page.locator('main [data-match-counter]').innerText()).includes(`第 1 / ${swords} 处`));
check('每条结果里，找到的字词单独标出来', (await page.locator('main [data-match] mark[data-match-hit]').allInnerTexts()).every((t) => t === '剑柄'));
check('查找结果没有横向溢出，每行够 44px', (await overflowing('main [data-nv-root]')).length === 0 && (await small(['main [data-match]', 'main button[aria-label="上一处"]', 'main button[aria-label="下一处"]'])).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
await page.locator('main [data-nv-root] .rp-scroll').first().evaluate((el) => (el.scrollTop = 260));
await shot('search-results-light');
const histBefore = (await history()).snapshots.length;
await page.locator('main button:has-text("替换当前")').click();
check('替换前先问，并写明旧内容会进历史', (await page.locator('[role="dialog"][data-state="open"]').innerText()).includes('历史版本'));
await confirmDialog('替换');
await waitFor(async () => (await countOf('刀柄')) === 1);
{
  const cs = await chapters();
  check('「替换当前」只换了这一处（以前会把整章的都换掉）', (await countOf('刀柄')) === 1 && (await countOf('剑柄')) === swords - 1 && cs[0].content.startsWith('第1段：他把手按在刀柄上'));
  const h = await history();
  check('替换之前的内容存进了历史（查找替换前）', h.snapshots.length === histBefore + 1 && h.snapshots.some((s) => s.reason === '查找替换前' && s.chapter.content.startsWith('第1段：他把手按在剑柄上')));
  check('替换后结果列表跟着更新', (await page.locator('main [data-match]').count()) === swords - 1);
}
await page.locator('main [data-match]').nth(2).click();
await reader().waitFor({ state: 'visible', timeout: 5000 });
check('点一条结果：直接在阅读页打开那一章', (await reader().innerText()).includes('第 1 章'));
await reader().locator('button[aria-label="关闭阅读"]').click();
await page.waitForTimeout(300);
await page.locator('#nv-find').fill('(');
await page.locator('main button:has-text("查找全部")').click();
await page.waitForTimeout(400);
check('查找内容写错了（不是合法的正则）有提示，不报错', (await page.locator('body').innerText()).includes('查找内容写得不对'));

/* ------------------------------------------------------------ 12. 书评团 + 本书历史 */
async function headerMenu(item) {
  const target = page.locator('[role="menuitem"]', { hasText: item }).first();
  for (let i = 0; i < 4; i++) {
    await closeToasts();
    if (!(await page.locator('[role="menu"]').count())) await page.locator('header button[aria-label="更多操作"]').click();
    if (await target.waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false)) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
  await target.click();
  await page.waitForTimeout(300);
}
console.log('# 右上角菜单：书评团 / 本书历史');
await closeToasts();
check('右上角「更多」按钮够 44px', (await small(['header button[aria-label="更多操作"]'])).length === 0);
await headerMenu('书评团');
const review = page.locator('[data-novel-review]');
await review.waitFor({ state: 'visible', timeout: 5000 });
{
  const before = bodies.length;
  const info = await page.evaluate(() => {
    const el = document.querySelector('[data-novel-review]');
    return { body: el.parentElement === document.body, root: el.classList.contains('nv-root'), text: el.innerText, cards: el.querySelectorAll('.rounded-2xl.border').length };
  });
  check('书评团是全屏纸面（挂在 body 上），三位读者各一段，不是卡片套卡片', info.body && info.root && ['吃瓜群众', '十年老书虫', '金牌主编'].every((k) => info.text.includes(k)) && info.cards === 0);
  check('写明点「开始评审」才调用模型；打开面板本身不发请求', info.text.includes('才会调用模型') && bodies.length === before);
  check('书评团按钮够 44px，没有横向溢出', (await small(['[data-novel-review] button'])).length === 0 && (await overflowing('[data-novel-review]')).length === 0);
}
await shot('review-light');
await review.locator('button:has-text("关闭")').click();
await review.waitFor({ state: 'detached', timeout: 5000 });
await headerMenu('本书历史');
await historyOverlay().waitFor({ state: 'visible', timeout: 5000 });
check('本书历史里列着删掉的那一章', (await historyOverlay().innerText()).includes('已删章节'));
await shot('book-history-light');
await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();

/* ------------------------------------------------------------ 13. 深色 / 护眼 截图 + 空状态 */
console.log('# 深色 / 护眼 的目录页，空书架');
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 10000 });
for (const paper of ['dark', 'eye']) {
  await setPaper(paper);
  const info = await page.evaluate(() => {
    const root = document.querySelector('main [data-nv-root]');
    const title = root.querySelector('[data-chapter-row] .nv-serif');
    const meta = root.querySelector('[data-chapter-row] .nv-meta');
    const btn = [...root.querySelectorAll('button')].find((b) => b.textContent.includes('提笔续写'));
    return {
      title: window.__nv.contrast(getComputedStyle(title).color, window.__nv.bgOf(title)),
      meta: window.__nv.contrast(getComputedStyle(meta).color, window.__nv.bgOf(meta)),
      btn: window.__nv.contrast(getComputedStyle(btn).color, getComputedStyle(btn).backgroundColor),
      header: getComputedStyle(document.querySelector('header')).backgroundColor,
      headerPaper: document.querySelector('header').dataset.nvPaper,
    };
  });
  check(`${paper}：目录页标题、小字、主按钮上的字对比度都 ≥ 4.5`, info.title >= 4.5 && info.meta >= 4.5 && info.btn >= 4.5, JSON.stringify(Object.values(info).slice(0, 3).map((x) => x.toFixed(1))));
  // 卡片式改版：小说页的顶栏跟着纸色走
  check(`${paper}：小说页的顶栏跟着纸色走`, info.header !== appOutside.header && info.headerPaper === paper, info.header);
  await shot(`chapters-${paper}`);
}
await setPaper('auto');
check('选回「跟随应用」：又按应用的浅色 / 深色来', (await page.evaluate(() => document.querySelector('main [data-nv-root]').dataset.nvPaper)) === (appOutside.appDark ? 'dark' : 'light'));
await setPaper('light');
// 空书架
await page.evaluate(async () => {
  const s = window.__rpnowStore.getState();
  await s.saveNovel({ books: [], activeBookId: undefined });
});
await go('#novel');
await page.waitForTimeout(500);
{
  const text = await page.locator('main').innerText();
  check('空书架：有「新建书籍」和「导入 TXT」两个入口', text.includes('书架还是空的') && text.includes('新建书籍') && text.includes('导入 TXT'));
  check('空书架按钮够 44px，没有横向溢出', (await page.evaluate(() => [...document.querySelectorAll('main [data-nv-root] button')].every((b) => b.getBoundingClientRect().height >= 44))) && (await overflowing('main [data-nv-root]')).length === 0);
}
await shot('bookshelf-empty-light');
await go('#novel-chapters');
await page.waitForTimeout(500);
check('没有打开的书时，目录页给出去书架的入口', (await page.locator('main').innerText()).includes('去书架'));

check('全程没有页面报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
check('全程请求数对得上：实时视图 1 次 + 连写停下 2 次，别的都没调用模型', bodies.length === 3, String(bodies.length));

await browser.close();
mock.close();
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
