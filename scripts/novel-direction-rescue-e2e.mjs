/**
 * 小说升级第 3 批（写前定方向 + 写后能救）端到端：390×844，假模型，全部走真实界面。
 *
 * 覆盖（item 2 / 3 / 4 / 6 / 9 / 12）：
 *   2  先出 3 个走向：挑一个写；换一批再调一次模型；走向进续写请求；解析兜底
 *      （只有 2 条、JSON 坏了、模型没返回内容 → 报错、可重试、仍能照常写）
 *   3  章节细纲：加 / 改 / 删 / 上移 / 设为下一章；按大纲拆细纲（一次模型调用，
 *      先给勾选、不直接加）；续写按顺序一章用一条，用过的记下写成了哪一章
 *   4  本章开关：视角 / 出场角色 / 节奏 / 结尾进请求；主按钮旁边一行写明会带上什么；
 *      用过一次就清空（连写多章只管第一章）
 *   6  生成中暂停改方向：暂停留住已写的字，说一句再接着写；多章连写里也能暂停，
 *      停完一章的面板照常出现
 *   9  局部改写：点一段改写，先看对比再采用；放弃什么都不变；采用后其余文字
 *      一个字不动、留了历史版本；从这里往后重写保留前面一个字不动
 *   12 设定铁律：加 / 改 / 删 / 排序 / 开关；打开的每一条每次请求都带上，
 *      关掉的不发；请求里有条数提示
 * 另外：没有点就不调用模型（全程数请求数）；旧格式的书照常打开；刷新后细纲 /
 * 铁律 / 开关都在；新界面没有横向溢出、主按钮够 44px。
 *
 * 假模型：本机 127.0.0.1:59998 的假服务（能慢慢吐字，才测得了「写到一半点暂停」），
 * 同时用 page.route 拦 chat/completions 抓请求体来核对。绝不调用真实接口。
 * 浏览器按 Asia/Shanghai 时区跑。用法：先起 dev server（http://127.0.0.1:5173），
 * 再 `node scripts/novel-direction-rescue-e2e.mjs`。截图：RPNOW_E2E_SHOTS=<目录>。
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
let mode = 'fast'; // fast | slow | few | broken | empty
let replyNo = 0;
const SEP = '---剧情摘要---';
const CONTINUATION = `接上去的后半句，故事讲完了。\n${SEP}\n接着写的摘要`;
const SLOW_REDO = `接上去的后半句，故事讲完了。${Array.from({ length: 40 }, (_, i) => `后半章慢慢写的第${i + 1}句。`).join('')}\n${SEP}\n重写后半章摘要`;
const SLOW_BODY = Array.from({ length: 80 }, (_, i) => `慢慢写的第${i + 1}句。`).join('');
const DIRECTIONS = ['走向一：林晚决定留在码头等雨停。', '走向二：林晚追上去，认出了那个人。', '走向三：林晚转身离开，雨夜里有人敲门。'];
const PLANS = Array.from({ length: 8 }, (_, i) => `拆出来的细纲${i + 1}：第${i + 1}步，林晚往城里走了一步。`);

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
      try {
        const users = (JSON.parse(raw).messages ?? []).filter((m) => m.role === 'user');
        last = String(users[users.length - 1]?.content ?? '');
      } catch { /* ignore */ }
      if (last.includes('个明显不同的走向')) {
        if (mode === 'few') return sse(res, JSON.stringify(DIRECTIONS.slice(0, 2)), 12, 5);
        if (mode === 'broken') return sse(res, '["走向一：林晚留在码头", "走向二', 12, 5);
        if (mode === 'empty') return sse(res, '', 12, 0);
        return sse(res, JSON.stringify(DIRECTIONS), 12, 5);
      }
      if (last.includes('往后排 8 章')) return sse(res, JSON.stringify(PLANS), 12, 5);
      if (last.includes('<<<改写开始>>>')) return sse(res, '雨停了，他收起剑，转身走进巷子。', 12, 5);
      if (last.includes('保留的前半章')) return mode === 'slow' ? sse(res, SLOW_REDO, 6, 40) : sse(res, CONTINUATION, 6, 10);
      if (last.includes('已写部分')) return sse(res, CONTINUATION, 6, 10);
      replyNo++;
      if (mode === 'slow') return sse(res, `慢章标题\n${SLOW_BODY}\n${SEP}\n慢章摘要`, 8, 50);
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
const RULES_HEAD = '\u3010设定铁律\u3011';

/** 页面里的小工具：溢出、点击区域（和 novel-reader-ui-e2e.mjs 同一套）。 */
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
/** 直接读 IndexedDB（idb-keyval 默认库） */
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

async function waitFor(fn, timeout = 25000, step = 150) {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}
const writeBtn = () => page.locator('main button:has-text("提笔续写")').first();
const waitIdle = () => waitFor(async () => (await page.locator('main button:has-text("提笔续写")').count()) > 0, 40000);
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

/* ------------------------------------------------------------ 0. 旧格式数据 */
console.log('# 旧格式数据');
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
/** 老版本写进去的样子：没有 id / partial / plans / rules / chapterOptions 这些新字段 */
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
      chapters: [1, 2].map((n) => ({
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
check('旧格式数据：2 章都在', loaded.books[0]?.chapters.length === 2);
check('还没点过任何东西：一次模型调用都没有', bodies.length === 0);

await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });

/* ------------------------------------------------------------ 12. 设定铁律 */
console.log('# 设定铁律');
await go('#novel-settings');
await page.locator('[data-novel-rules]').waitFor({ timeout: 15000 });
check('设定页里有「设定铁律」入口', (await page.locator('[data-novel-rules]').count()) === 1);
await page.locator('#nv-rule-add').fill('林晚不会游泳。');
await page.locator('[data-add-line="nv-rule-add"]').click();
await page.waitForTimeout(400);
await page.locator('#nv-rule-add').fill('这座城没有冬天。');
await page.locator('[data-add-line="nv-rule-add"]').click();
await page.waitForTimeout(400);
check('加了 2 条铁律', (await page.locator('[data-rule-row]').count()) === 2);
await shot('02-settings-rules');
// 关掉第 2 条：只留第 1 条发给模型
await page.locator('[data-rule-row]').nth(1).locator('button[role="switch"]').click();
await page.waitForTimeout(400);
{
  const rows = await page.locator('[data-rule-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-rule-on')));
  const stats = await page.locator('[data-rules-stats]').innerText();
  check('第 2 条铁律关掉了，第 1 条还开着', rows[0] === 'true' && rows[1] === 'false', JSON.stringify(rows));
  check('条数 / 字数提示写在明处', stats.includes('已打开 1 / 共 2 条') && stats.includes('最多 30 条'), stats);
  check('加铁律不调用模型', bodies.length === 0);
}

/* ------------------------------------------------------------ 3. 章节细纲 */
console.log('# 章节细纲');
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
await page.locator('[data-plans-open]').click();
await page.locator('[data-novel-plans]').waitFor({ timeout: 8000 });
check('细纲入口在目录页', (await page.locator('[data-novel-plans]').count()) === 1);
await page.locator('#nv-plan-add').fill('细纲甲：林晚在码头认出那个人');
await page.locator('[data-add-line="nv-plan-add"]').click();
await page.waitForTimeout(400);
await page.locator('#nv-plan-add').fill('细纲乙：雨夜里有人敲门');
await page.locator('[data-add-line="nv-plan-add"]').click();
await page.waitForTimeout(400);
check('加了 2 条细纲', (await page.locator('[data-plans-pending] [data-plan-row]').count()) === 2);
{
  const first = await page.locator('[data-plans-pending] [data-plan-row]').first().getAttribute('data-plan-next');
  check('默认下一章用第一条', first === 'true');
}
// 把第 2 条上移：它变成下一章
await page.locator('button[aria-label="第 2 条细纲的更多操作"]').click();
await page.locator('[role="menuitem"]', { hasText: '上移' }).first().click();
await page.waitForTimeout(400);
{
  const rows = await page.locator('[data-plans-pending] [data-plan-row]').evaluateAll((els) =>
    els.map((e) => ({ next: e.getAttribute('data-plan-next'), text: e.innerText.slice(0, 12) })),
  );
  check('上移后「细纲乙」排到前面、成了下一章', rows[0]?.next === 'true' && rows[0]?.text.includes('细纲乙'), JSON.stringify(rows));
}
await shot('03-plans');
// 按大纲拆细纲：一次模型调用，拆出来的先给勾选
{
  const before = bodies.length;
  await page.locator('[data-plan-draft]').click();
  await page.waitForFunction(() => document.querySelector('[data-plan-draft-panel]')?.dataset.planDraftState === 'ready', null, { timeout: 15000 });
  check('按大纲拆细纲只调用一次模型', bodies.length === before + 1, `${before} -> ${bodies.length}`);
  const draft = bodies[bodies.length - 1];
  check('拆细纲的请求里有大纲（系统块里）、没让它写正文', sysOf(draft).includes('大纲标记') && userOf(draft).includes('不要写正文'));
  check('拆出来 8 条', (await page.locator('[data-plan-draft-item]').count()) === 8);
  check('拆出来的还没加进细纲（待写还是 2 条）', (await page.locator('[data-plans-pending] [data-plan-row]').count()) === 2);
  await shot('04-plans-draft');
  // 取消勾选第 1 条，只加 7 条
  await page.locator('[data-plan-draft-item="0"] input[type="checkbox"]').click();
  await page.waitForTimeout(200);
  await page.locator('[data-plan-draft-accept]').click();
  await page.waitForTimeout(400);
  check('勾选了 7 条就只加 7 条（待写 9 条）', (await page.locator('[data-plans-pending] [data-plan-row]').count()) === 9);
  check('拆细纲不调用第二次模型', bodies.length === before + 1);
}
// 关掉细纲页回目录
await page.locator('[data-novel-plans] button[aria-label="返回目录"]').click();
await page.waitForTimeout(400);
check('关掉细纲页回到目录', (await page.locator('[data-novel-plans]').count()) === 0);

/* ------------------------------------------------------------ 4. 本章开关 */
console.log('# 本章开关');
await page.locator('[data-options-open]').click();
await page.locator('[data-options-sheet]').waitFor({ timeout: 8000 });
await page.locator('[data-opt="pov-2"]').click();
await page.locator('[data-opt="cast-1"]').click();
await page.locator('[data-opt="pace-climax"]').click();
await page.locator('[data-opt="ending-cliff"]').click();
await page.waitForTimeout(300);
await shot('05-options');
await page.locator('[data-options-done]').click();
await page.waitForTimeout(400);
{
  const summary = await page.locator('[data-apply-summary]').innerText();
  check('主按钮旁边一行写明这一章会带上什么', summary.includes('细纲乙') && summary.includes('视角 阿尔') && summary.includes('出场 林晚') && summary.includes('高潮') && summary.includes('悬念结尾'), summary);
  check('设开关不调用模型', bodies.length === 1, String(bodies.length));
}
await shot('01-chapters-summary');

/* ------------------------------------------------------------ 2. 先出 3 个走向 */
console.log('# 先出 3 个走向');
{
  const before = bodies.length;
  await page.locator('[data-direction-open]').click();
  await page.locator('[data-direction-item="2"]').waitFor({ timeout: 15000 });
  check('点一下出 3 个走向（一次模型调用）', bodies.length === before + 1 && (await page.locator('[data-direction-item]').count()) === 3);
  check('走向页写着这一章的细纲', (await page.locator('[data-direction-sheet]').innerText()).includes('细纲乙'));
  await shot('06-directions');
  // 换一批：再调用一次模型
  await page.locator('[data-direction-again]').click();
  await page.locator('[data-direction-item="2"]').waitFor({ timeout: 15000 });
  check('换一批又调用一次模型', bodies.length === before + 2);
  // 挑第 2 个，按这个走向写
  await page.locator('[data-direction-item="1"]').click();
  await page.waitForTimeout(200);
  check('点了走向，文字填进输入框', (await page.locator('#nv-direction-text').inputValue()).includes('走向二：林晚追上去'));
  await page.locator('[data-direction-write]').click();
  await waitFor(async () => (await chapters()).length === 3);
  await waitIdle();
  check('按走向写出 1 章', (await chapters()).length === 3);
  check('写这一章只发了 1 次请求', bodies.length === before + 3, String(bodies.length));
  const b = bodies[bodies.length - 1];
  check('请求里带上铁律（开着的那条），关掉的那条没发', sysOf(b).includes(RULES_HEAD) && sysOf(b).includes('林晚不会游泳') && !sysOf(b).includes('这座城没有冬天'));
  check('请求里带上细纲', userOf(b).includes('细纲乙：雨夜里有人敲门'));
  check('请求里带上挑好的走向', userOf(b).includes('走向二：林晚追上去'));
  check('请求里带上本章开关（视角 / 出场 / 节奏 / 结尾）', userOf(b).includes('视角') && userOf(b).includes('阿尔') && userOf(b).includes('出场角色') && userOf(b).includes('林晚') && userOf(b).includes('高潮') && userOf(b).includes('悬念'));
  check('请求里没带不是下一章的细纲', !userOf(b).includes('细纲甲'));
  check('新章标题 / 正文 / 摘要都拆对了', (await chapters())[2]?.title === '新章标题1' && (await chapters())[2]?.summary === '模型摘要1');
  // 细纲乙用掉了，本章开关清空了
  await page.locator('[data-plans-open]').click();
  await page.locator('[data-novel-plans]').waitFor({ timeout: 8000 });
  check('用过的细纲记下写成了第 3 章', (await page.locator('[data-plans-used]').innerText()).includes('细纲乙') && (await page.locator('[data-plans-used]').innerText()).includes('第 3 章'));
  check('待写细纲剩 8 条', (await page.locator('[data-plans-pending] [data-plan-row]').count()) === 8);
  await page.locator('[data-novel-plans] button[aria-label="返回目录"]').click();
  await page.waitForTimeout(400);
  {
    const summary = await page.locator('[data-apply-summary]').innerText();
    check('写完一章，本章开关自动清空（只剩下一条细纲）', summary.includes('细纲甲') && !summary.includes('高潮') && !summary.includes('视角'), summary);
  }
}

/* ------------------------------------------------------------ 2. 走向解析兜底 */
console.log('# 走向解析兜底');
{
  const before = bodies.length;
  mode = 'few';
  await page.locator('[data-direction-open]').click();
  await page.waitForFunction(() => document.querySelector('[data-direction-sheet]')?.dataset.directionState === 'ready', null, { timeout: 15000 });
  check('只拿到 2 条：显示有的 2 条，并写明只有 2 个', (await page.locator('[data-direction-item]').count()) === 2 && (await page.locator('[data-direction-sheet]').innerText()).includes('只拿到 2 个走向'));
  mode = 'empty';
  await page.locator('[data-direction-again]').click();
  await page.waitForFunction(() => document.querySelector('[data-direction-sheet]')?.dataset.directionState === 'error', null, { timeout: 15000 });
  check('模型没返回内容：报错、不崩，还能再试', (await page.locator('[data-direction-error]').count()) === 1);
  mode = 'broken';
  await page.locator('[data-direction-again]').click();
  await page.waitForFunction(() => document.querySelector('[data-direction-sheet]')?.dataset.directionState === 'ready', null, { timeout: 15000 });
  check('JSON 坏了：按行兜底，至少拿出 1 条', (await page.locator('[data-direction-item]').count()) === 1);
  mode = 'fast';
  await page.locator('[data-direction-again]').click();
  await page.locator('[data-direction-item="2"]').waitFor({ timeout: 15000 });
  check('再试一次又拿到 3 条', (await page.locator('[data-direction-item]').count()) === 3);
  check('兜底这一轮一共 4 次调用，都是点了才调的', bodies.length === before + 4, String(bodies.length));
  await page.locator('[data-direction-sheet] button:has-text("关闭")').first().click();
  await page.waitForTimeout(400);
  check('关掉走向页：没写出新章', (await chapters()).length === 3);
  check('关掉不调用模型', bodies.length === before + 4);
}

/* ------------------------------------------------------------ 6. 生成中暂停改方向 */
console.log('# 生成中暂停改方向');
await pickCount('3 章');
mode = 'slow';
{
  const before = bodies.length;
  await writeBtn().click();
  await live().waitFor({ state: 'visible', timeout: 15000 });
  const gotText = await waitFor(async () => {
    const w = Number((await live().locator('[data-live-words]').innerText()).replace(/[^0-9]/g, '') || 0);
    return w > 30;
  });
  check('慢速生成中，实时视图里已经有字了', gotText);
  await page.locator('[data-live-pause]').click();
  await page.locator('[data-live-steer]').waitFor({ timeout: 10000 });
  check('点了暂停：停在原地，等你说往哪写', (await page.locator('[data-live-steer]').count()) === 1);
  await shot('07-live-paused');
  const keptWords = Number((await live().locator('[data-live-words]').innerText()).replace(/[^0-9]/g, '') || 0);
  check('暂停时已写的字还在', keptWords > 30, String(keptWords));
  await page.locator('#nv-live-steer').fill('改向：别让他们和好');
  await page.locator('[data-live-resume]').click();
  // 第 4 章写完：每章停一下的面板出现，写着下一章的细纲
  await page.locator('[data-pause-chapter]').waitFor({ timeout: 30000 });
  check('暂停后接着写：这一章写完了，停在章间面板', (await chapters()).length === 4);
  {
    const c4 = (await chapters())[3];
    check('暂停前写的字留下来了，后面接上了', c4?.content.includes('慢慢写的第') && c4?.content.includes('接上去的后半句'), (c4?.content ?? '').slice(0, 60));
    check('章间面板写着下一章的细纲', (await page.locator('[data-pause-plan]').innerText()).includes('拆出来的细纲2'));
  }
  const steerBody = bodies.find((b) => userOf(b).includes('改向：别让他们和好'));
  check('接着写的请求里有那句改向、带着已写部分', !!steerBody && userOf(steerBody).includes('已写部分'));
  check('暂停、接着写一共 2 次调用', bodies.length === before + 2, String(bodies.length));
  // 继续写第 5 章，再停一次，继续写第 6 章
  await page.locator('[data-novel-sheet] button:has-text("继续写下一章")').first().click();
  await page.locator('[data-pause-chapter]').waitFor({ timeout: 30000 });
  check('第 5 章按顺序用了下一条细纲', userOf(bodies[bodies.length - 1]).includes('拆出来的细纲2'));
  await page.locator('[data-novel-sheet] button:has-text("继续写下一章")').first().click();
  await waitFor(async () => (await chapters()).length === 6);
  await waitIdle();
  check('3 章连写完了', (await chapters()).length === 6);
  check('第 6 章按顺序用了再下一条细纲', userOf(bodies[bodies.length - 1]).includes('拆出来的细纲3'));
  check('这一轮一共 4 次调用（3 章 + 1 次接着写）', bodies.length === before + 4, String(bodies.length));
}
mode = 'fast';

/* ------------------------------------------------------------ 9. 局部改写 */
console.log('# 局部改写');
const ch1Before = (await chapters())[0]?.content ?? '';
const snapsBefore = (await history()).snapshots.length;
await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
await reader().waitFor({ state: 'visible', timeout: 8000 });
await reader().locator('[data-pick-enter]').click();
await page.locator('[data-pick-hint]').waitFor({ timeout: 5000 });
check('阅读页顶栏有「改写」，点了进入选段模式', (await page.locator('[data-pick-hint]').count()) === 1);
await shot('08-reader-pick');
async function pickPara(i) {
  await page.locator(`[data-reader-body] p[data-para="${i}"]`).click();
  await page.locator('[data-passage-sheet]').waitFor({ timeout: 8000 });
}
async function runPassageRewrite() {
  await page.locator('[data-passage-choose="rewrite"]').click();
  await page.locator('#nv-passage-instruction').fill('写得更克制一点');
  await page.locator('[data-passage-run]').click();
  await waitFor(async () => (await page.locator('[data-passage-sheet]').getAttribute('data-passage-step')) === 'review', 20000);
}
{
  const before = bodies.length;
  await pickPara(1);
  await runPassageRewrite();
  check('改写只调用一次模型', bodies.length === before + 1, String(bodies.length));
  {
    const diff = await page.locator('[data-passage-diff]').innerText();
    check('先给看前后对比（旧段落红、新段落绿）', diff.includes('（1-2）') && diff.includes('雨停了，他收起剑'));
  }
  await shot('09-passage-review');
  await page.locator('[data-passage-discard]').click();
  await waitFor(async () => (await page.locator('[data-passage-sheet]').count()) === 0);
  check('点了放弃：这一章一个字没变', (await chapters())[0]?.content === ch1Before);
  check('放弃不留历史版本', (await history()).snapshots.length === snapsBefore);
}
{
  const before = bodies.length;
  await pickPara(1);
  await runPassageRewrite();
  await page.locator('[data-passage-accept]').click();
  await waitFor(async () => (await page.locator('[data-passage-sheet]').count()) === 0);
  check('采用也只调用一次模型（就是刚才那次）', bodies.length === before + 1, String(bodies.length));
  const after = (await chapters())[0]?.content ?? '';
  const beforeLines = ch1Before.split('\n');
  const afterLines = after.split('\n');
  check(
    '采用后：只换了那一段，前后一个字不动',
    afterLines.length === beforeLines.length &&
      afterLines[1] === '雨停了，他收起剑，转身走进巷子。' &&
      afterLines.every((l, i) => i === 1 || l === beforeLines[i]),
    `行数 ${beforeLines.length} -> ${afterLines.length}`,
  );
  check('采用前留了历史版本', (await history()).snapshots.length > snapsBefore);
}

/* ------------------------------------------------------------ 9. 从这里往后重写 */
console.log('# 从这里往后重写');
{
  const before = bodies.length;
  const current = (await chapters())[0]?.content ?? '';
  const head = current.split('\n').slice(0, 2).join('\n') + '\n';
  const snaps = (await history()).snapshots.length;
  await pickPara(2);
  await page.locator('[data-passage-choose="redo"]').click();
  await page.locator('#nv-redo-instruction').fill('后面别让他追上去');
  mode = 'slow'; // 让重写慢慢吐字，截图才能抓到实时视图
  await page.locator('[data-passage-redo]').click();
  await live().waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(700);
  await shot('10-passage-redo-live');
  await waitIdle();
  mode = 'fast';
  check('从这里往后重写只调用一次模型', bodies.length === before + 1, String(bodies.length));
  const after = (await chapters())[0]?.content ?? '';
  check('前两段一个字没动', after.startsWith(head), after.slice(0, 40));
  check('后面的内容重新写了（旧的第 3 段起没了）', after.includes('接上去的后半句') && !after.includes('（1-3）'));
  check('重写前也留了历史版本', (await history()).snapshots.length > snaps);
  check('阅读页关掉了，回到目录', (await reader().count()) === 0);
}

/* ------------------------------------------------------------ 刷新后还在 */
console.log('# 刷新后还在');
await page.locator('[data-options-open]').click();
await page.locator('[data-options-sheet]').waitFor({ timeout: 8000 });
await page.locator('[data-opt="pace-setup"]').click();
await page.locator('[data-options-done]').click();
await page.waitForTimeout(400);
await page.reload({ waitUntil: 'domcontentloaded' });
await ready();
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
check('刷新后：6 章都在', (await chapters()).length === 6);
check('刷新后：本章开关还在（铺垫）', (await page.locator('[data-apply-summary]').innerText()).includes('铺垫'));
await page.locator('[data-plans-open]').click();
await page.locator('[data-novel-plans]').waitFor({ timeout: 8000 });
check('刷新后：细纲还在（待写 5 条）', (await page.locator('[data-plans-pending] [data-plan-row]').count()) === 5);
await page.locator('[data-novel-plans] button[aria-label="返回目录"]').click();
await page.waitForTimeout(400);
await go('#novel-settings');
await page.locator('[data-novel-rules]').waitFor({ timeout: 15000 });
check('刷新后：铁律还在（2 条，1 条开着）', (await page.locator('[data-rule-row]').count()) === 2 && (await page.locator('[data-rules-stats]').innerText()).includes('已打开 1 / 共 2 条'));
// 收尾：把开关清掉
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
await page.locator('[data-options-open]').click();
await page.locator('[data-options-sheet]').waitFor({ timeout: 8000 });
await page.locator('[data-options-reset]').click();
await page.locator('[data-options-done]').click();
await page.waitForTimeout(400);
check('开关能一键清空', (await page.locator('[data-apply-summary]').count()) === 0 || !(await page.locator('[data-apply-summary]').innerText()).includes('铺垫'));

/* ------------------------------------------------------------ 10. 溢出 / 44px / 深色与护眼 */
console.log('# 溢出 / 44px / 深色与护眼');
check('目录页没有横向溢出', (await overflowing('main [data-nv-root]')).length === 0, JSON.stringify(await overflowing('main [data-nv-root]')));
{
  const box = await writeBtn().boundingBox();
  // 卡片式改版：按钮在卡片里，占满卡片内宽（390 宽屏上 324px 左右）
  check('目录页主按钮够 44px', !!box && box.height >= 44 && box.width >= 320 && (await small(['main [data-direction-open]'])).length === 0, JSON.stringify([box, await small(['main [data-direction-open]'])]));
}
await page.locator('[data-direction-open]').click();
await page.locator('[data-direction-item="2"]').waitFor({ timeout: 15000 });
check('走向页没有横向溢出、主按钮够 44px', (await overflowing('[data-novel-sheet]')).length === 0 && (await small(['[data-direction-write]'])).length === 0, JSON.stringify([await overflowing('[data-novel-sheet]'), await small(['[data-direction-write]'])]));
await page.locator('[data-direction-sheet] button:has-text("关闭")').first().click();
await page.waitForTimeout(400);
await page.locator('[data-plans-open]').click();
await page.locator('[data-novel-plans]').waitFor({ timeout: 8000 });
check('细纲页没有横向溢出', (await overflowing('[data-novel-plans]')).length === 0, JSON.stringify(await overflowing('[data-novel-plans]')));
await page.locator('[data-novel-plans] button[aria-label="返回目录"]').click();
await page.waitForTimeout(400);
await page.locator('[data-options-open]').click();
await page.locator('[data-options-sheet]').waitFor({ timeout: 8000 });
check('开关页没有横向溢出、主按钮够 44px', (await overflowing('[data-novel-sheet]')).length === 0 && (await small(['[data-options-done]'])).length === 0, JSON.stringify([await overflowing('[data-novel-sheet]'), await small(['[data-options-done]'])]));
await page.locator('[data-options-done]').click();
await page.waitForTimeout(400);
// 深色与护眼：阅读页 + 目录页
await setPaper('dark');
await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
await reader().waitFor({ state: 'visible', timeout: 8000 });
await shot('11-reader-dark');
await reader().locator('button[aria-label="关闭阅读"]').click();
await page.waitForTimeout(400);
await shot('12-chapters-dark');
await setPaper('eye');
await chapterLi(0).locator('button[aria-label^="阅读第 1 章"]').click();
await reader().waitFor({ state: 'visible', timeout: 8000 });
await shot('13-reader-eye');
await reader().locator('button[aria-label="关闭阅读"]').click();
await page.waitForTimeout(400);
await shot('14-chapters-eye');
await setPaper('light');

/* ------------------------------------------------------------ 收尾 */
console.log('# 收尾');
check('全程没有页面报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
check('全程请求数对得上（每次点击只发该发的那几次）', bodies.length === 16, String(bodies.length));

await browser.close();
mock.close();
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
