/**
 * 小说升级第 1 批（剧情把控 + 版本历史）端到端：390×844，假模型，全部走真实界面。
 *
 * 覆盖：
 *   0a 大纲进请求 / 0b 角色身份进请求 / 0c 旧章发摘要、最近 3 章发全文、改摘要会改下一次请求
 *   1  本章指示（续写、重写）
 *   5  连写多章每章停一下（代码强制）、改方向后继续、到此为止、开关关掉就不停
 *   7  停止保留半章、接着写接在后面、流中途出错也保留
 *   8/15a 重写 / 手动改 / 删章 / 删角色 / 删书 / 云端恢复 / 导入备份文件 之前自动存版本，都能找回（角色页打字不存版本）
 *   15b git 式对比：红绿行、行号、行内高亮、折叠未变行、+X −Y、一键回退
 *   旧格式数据原样可读；历史存在单独的键里，rpnow:novel 里没有
 *
 * 假模型：本机 127.0.0.1:59999 的假服务（能慢慢吐字，才测得了「写到一半点停止」），
 * 同时用 page.route 拦 chat/completions 抓请求体来核对。绝不调用真实接口。
 *
 * 第 2 批（阅读器调性）之后：字数 / 章数 / 每章停一下 收进了「写作设置」，编辑 / 重写 / 历史版本 收进了每章的「更多」菜单，
 * 编辑是独立的全屏页，生成中是全屏实时阅读视图。下面只改了「去哪儿点」，每一条行为断言都还在。
 * 浏览器按 Asia/Shanghai 时区跑（界面上的时间是设备本地时间）。
 *
 * 用法：先起 dev server（http://127.0.0.1:5173），再 `node scripts/novel-control-history-e2e.mjs`。
 * 截图：RPNOW_E2E_SHOTS=<目录>。
 */
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdirSync } from 'node:fs';
import { BASE, launch } from './e2e-helpers.mjs';

const PORT = 59999;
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

/* ------------------------------------------------------------ 假模型 + 假备份服务 */
let mode = 'fast'; // fast | slow | break
let replyNo = 0;
const SEP = '---剧情摘要---';
const CONTINUATION = `接上去的后半句，故事讲完了。\n${SEP}\n接着写的摘要`;
const SLOW_BODY = Array.from({ length: 80 }, (_, i) => `慢慢写的第${i + 1}句。`).join('');
let cloudNovel = null;

function sse(res, text, chunk, delay, breakAfter = Infinity) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  (async () => {
    let sent = 0;
    for (let i = 0; i < text.length; i += chunk) {
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(i, i + chunk) } }] })}\n\n`);
      sent++;
      if (sent >= breakAfter) {
        await sleep(120);
        res.destroy(); // 流中途断掉
        return;
      }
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
  // 假备份服务：一份只带小说的备份
  if (req.method === 'GET' && /\/v1\/backup\/blobs\/novelhash$/.test(req.url ?? '')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return void res.end(gzipSync(Buffer.from(JSON.stringify(cloudNovel))));
  }
  if (req.method === 'GET' && /\/v1\/backup\/[A-Z0-9]{16}$/.test(req.url ?? '')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return void res.end(
      JSON.stringify({ type: 'rpnow-backup', version: 1, createdAt: new Date().toISOString(), characters: [], scopes: [{ key: 'novel', hash: 'novelhash' }] }),
    );
  }
  if (req.url?.endsWith('/chat/completions')) {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let last = '';
      try {
        const users = (JSON.parse(raw).messages ?? []).filter((m) => m.role === 'user');
        last = String(users[users.length - 1]?.content ?? '');
      } catch {
        /* ignore */
      }
      if (last.includes('已写部分')) return sse(res, CONTINUATION, 6, 10);
      replyNo++;
      if (mode === 'slow') return sse(res, `慢章标题\n${SLOW_BODY}\n${SEP}\n慢章摘要`, 8, 60);
      if (mode === 'break') return sse(res, `断章标题\n写到这里网络就断了，后面没有了。${SLOW_BODY}`, 6, 30, 4);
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

/** 截图前先把轻提示关掉（测试点得比人快，提示会叠在面板上挡住要看的东西）。 */
const shot = async (name) => {
  if (!SHOTS) return;
  for (let i = 0; i < 6; i++) {
    const close = page.locator('button[aria-label="关闭提示"]').first();
    if (!(await close.count())) break;
    await close.click({ force: true }).catch(() => {});
    await page.waitForTimeout(250);
  }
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
const idbKeys = () =>
  idb(`const r = db.transaction('keyval').objectStore('keyval').getAllKeys(); r.onsuccess = () => { db.close(); resolve(r.result); }; r.onerror = () => reject(r.error);`);
const idbPut = (key, value) =>
  idb(`const tx = db.transaction('keyval', 'readwrite'); tx.objectStore('keyval').put(arg.value, arg.key); tx.oncomplete = () => { db.close(); resolve(true); }; tx.onerror = () => reject(tx.error);`, { key, value });
const history = async () => (await idbGet('rpnow:novel:history:book_old_1')) ?? { snapshots: [] };

/** 组件确认框（Radix）：只点确认框里文字完全相同的按钮，不会误点底下的面板。 */
async function confirmDialog(text) {
  const btn = page.locator('[role="dialog"][data-state="open"] button', { hasText: new RegExp(`^${text}$`) }).first();
  await btn.waitFor({ state: 'visible', timeout: 5000 });
  await btn.click();
  await page.waitForTimeout(500);
}
async function waitFor(fn, timeout = 20000, step = 150) {
  const t = Date.now();
  while (Date.now() - t < timeout) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}
const waitIdle = () => waitFor(async () => (await page.locator('main button:has-text("提笔续写")').count()) > 0, 30000);
const writeBtn = () => page.locator('main button:has-text("提笔续写")').first();
/** 「写作设置」默认收着，先点开。 */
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
const chapterLi = (i) => page.locator(`#novel-chapter-${i}`);
async function expand(i) {
  const li = chapterLi(i);
  await li.scrollIntoViewIfNeeded();
  if (await li.locator('button[aria-label="展开本章"]').count()) {
    await li.locator('button[aria-label="展开本章"]').click();
    await page.waitForTimeout(300);
  }
}
async function chapterMenu(i, item) {
  await expand(i);
  await chapterLi(i).locator(`button[aria-label="第 ${i + 1} 章的更多操作"]`).click();
  await page.locator('[role="menuitem"]', { hasText: item }).first().click();
  await page.waitForTimeout(400);
}
const historyOverlay = () => page.locator('[data-novel-history]');
const noOverflow = (sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s);
    return el ? el.scrollWidth <= el.clientWidth + 1 : false;
  }, sel);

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
/** 老版本写进去的样子：没有 id / partial / pauseEachChapter 这些新字段 */
const OLD_STATE = {
  books: [
    {
      id: 'book_old_1',
      title: '旧格式的书',
      worldView: '常年下雨的边陲小镇。',
      outline: '大纲标记：第一卷进城，第二卷背叛。',
      wordGoal: 0,
      negativePrompt: '',
      isAdultMode: false,
      characters: [{ id: '1', name: '阿尔', role: '主角的师父', desc: '银发剑士' }],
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
check('旧格式数据：5 章都在', loaded.books[0]?.chapters.length === 5);

await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
check('目录页能打开，有「本章指示」输入框', (await page.locator('#nv-instruction').count()) === 1);
check('「写作设置」默认收着，点开才看到字数和章数', (await page.locator('#nv-count').count()) === 0);
await openSetup();
check('点开后有 单章字数 / 一次写几章', (await page.locator('#nv-wordcount').count()) === 1 && (await page.locator('#nv-count').count()) === 1);
check('只写 1 章时不显示「每章写完停一下」开关', (await page.locator('#nv-pause-each').count()) === 0);

/* ------------------------------------------------------------ 1. 续写：请求里有什么 */
console.log('# 续写请求（0a / 0b / 0c / 1）');
await page.locator('#nv-instruction').fill('指示甲：让两人第一次见面');
await shot('01-chapters-instruction');
await writeBtn().click();
await waitFor(async () => (await chapters()).length === 6);
await waitIdle();
check('续写 1 章：只发了 1 次请求', bodies.length === 1, String(bodies.length));
{
  const sys = sysOf(bodies[0]);
  const user = userOf(bodies[0]);
  check('0a 大纲在请求里', sys.includes('大纲标记：第一卷进城，第二卷背叛。'));
  check('0b 角色身份在请求里', sys.includes('身份：主角的师父') && sys.includes('姓名：阿尔'));
  check('0c 较早的章节发的是摘要', user.includes('旧摘要1号') && user.includes('旧摘要2号'));
  check('0c 较早的章节没有发全文', !user.includes('（1-1）') && !user.includes('（2-14）'));
  check('0c 最近 3 章发全文', user.includes('（3-1）') && user.includes('（4-7）') && user.includes('（5-14）'));
  check('0c 最近 3 章没有重复发摘要', !user.includes('旧摘要3号') && !user.includes('旧摘要5号'));
  check('1 本章指示在续写请求里', user.includes('本章指示') && user.includes('指示甲：让两人第一次见面'));
  check('请求带字数要求', user.includes('本章要求字数约 2500 字'));
}
{
  const cs = await chapters();
  check('新章写进目录，标题/正文/摘要都拆对了', cs[5]?.title === '新章标题1' && cs[5]?.content.includes('第1次正文') && cs[5]?.summary === '模型摘要1');
  check('新章不是半章', !cs[5]?.partial);
  check('写完后本章指示清空', (await page.locator('#nv-instruction').inputValue()) === '');
}

console.log('# 改摘要 → 下一次请求跟着变');
await chapterMenu(0, '摘要');
await chapterLi(0).locator('textarea[aria-label="章节摘要"]').fill('改过的摘要：他其实没死');
await page.waitForTimeout(400);
check('摘要旁边写明了发摘要还是发全文的规则', (await chapterLi(0).innerText()).includes('最近 3 章发全文'));
await writeBtn().scrollIntoViewIfNeeded();
await writeBtn().click();
await waitFor(async () => (await chapters()).length === 7);
await waitIdle();
{
  const user = userOf(bodies[1]);
  check('改过的摘要出现在下一次请求里', user.includes('改过的摘要：他其实没死'));
  check('旧摘要不再发', !user.includes('旧摘要1号'));
  check('两次请求的前文不一样', userOf(bodies[0]) !== user);
  check('没填指示时请求里没有本章指示', !user.includes('本章指示'));
  check('窗口往后挪：第 3 章现在发摘要，第 4–6 章发全文', user.includes('旧摘要3号') && !user.includes('（3-1）') && user.includes('（4-1）') && user.includes('第1次正文'));
}

/* ------------------------------------------------------------ 2. 连写多章：每章停一下 */
console.log('# 连写多章每章停一下');
await pickCount('3 章');
check('选了多章后出现「每章写完停一下」开关，默认开', (await page.locator('#nv-pause-each').getAttribute('data-state')) === 'checked');
await page.locator('#nv-instruction').fill('多章指示乙');
await shot('02-chapters-multi-toggle');
const before3 = bodies.length;
await writeBtn().click();
const pauseSheet = page.locator('[role="dialog"][aria-label="写完一章，先停一下"]');
await pauseSheet.waitFor({ state: 'visible', timeout: 20000 });
check('写完第 1 章后停下来了', (await chapters()).length === 8 && bodies.length === before3 + 1);
await sleep(2500);
check('不点就一直停着：没有再发请求', bodies.length === before3 + 1 && (await chapters()).length === 8);
{
  const text = await pauseSheet.innerText();
  check('停下时能看到刚写完的那一章', text.includes('新章标题3') && text.includes('第3次正文'));
  check('停下时有 继续 / 改方向后继续 / 到此为止', text.includes('继续写下一章') && text.includes('改方向后继续') && text.includes('到此为止'));
  check('停下时写明进度', text.includes('1 / 3'));
}
await shot('03-pause-panel');
check('暂停面板没有横向溢出', await noOverflow('[data-novel-sheet] > div'));
check('第一章的请求带着原指示', userOf(bodies[before3]).includes('多章指示乙'));
await pauseSheet.locator('button', { hasText: '改方向后继续' }).click();
await page.locator('#nv-redirect').fill('新方向丙：转到反派视角');
await shot('04-pause-redirect');
await pauseSheet.locator('button', { hasText: '按新方向继续' }).click();
await waitFor(async () => bodies.length === before3 + 2);
await pauseSheet.waitFor({ state: 'visible', timeout: 20000 });
check('改方向后：下一章请求用新指示，不再带旧指示', userOf(bodies[before3 + 1]).includes('新方向丙：转到反派视角') && !userOf(bodies[before3 + 1]).includes('多章指示乙'));
check('第 2 章写完又停下来了', (await chapters()).length === 9 && bodies.length === before3 + 2);
await pauseSheet.locator('button', { hasText: '继续写下一章' }).click();
await waitFor(async () => (await chapters()).length === 10);
await waitIdle();
check('点继续才写第 3 章，写完最后一章不再停', bodies.length === before3 + 3 && (await pauseSheet.count()) === 0);
check('第 3 章沿用新指示', userOf(bodies[before3 + 2]).includes('新方向丙：转到反派视角'));

console.log('# 到此为止');
const beforeStop = bodies.length;
await writeBtn().click();
await pauseSheet.waitFor({ state: 'visible', timeout: 20000 });
await pauseSheet.locator('button', { hasText: '到此为止' }).click();
await waitIdle();
await sleep(1500);
check('到此为止：只写了 1 章就停，没有再发请求', bodies.length === beforeStop + 1 && (await chapters()).length === 11);

console.log('# 关掉开关就不停');
await page.locator('#nv-pause-each').click();
await page.waitForTimeout(400);
check('开关关掉后存在这本书上', (await book()).pauseEachChapter === false);
const beforeOff = bodies.length;
await writeBtn().click();
let pausedWhileOff = false;
await waitFor(async () => {
  if (await pauseSheet.count()) pausedWhileOff = true;
  return (await chapters()).length === 14;
}, 40000, 100);
await waitIdle();
check('开关关着：3 章一口气写完，中间没有停', !pausedWhileOff && bodies.length === beforeOff + 3 && (await chapters()).length === 14);
check('开关状态写进了 IndexedDB', (await idbGet('rpnow:novel')).books[0].pauseEachChapter === false);
await page.locator('#nv-pause-each').click();
await page.waitForTimeout(300);
await pickCount('1 章');

/* ------------------------------------------------------------ 3. 停止保留半章 + 接着写 */
console.log('# 停止保留半章 / 接着写');
mode = 'slow';
const beforeSlow = bodies.length;
await writeBtn().click();
const stream = page.locator('[data-novel-stream]');
await waitFor(async () => (await stream.count()) > 0 && (await stream.innerText()).includes('慢慢写的第3句'), 15000, 80);
check('生成时预览里能看到正在写的字', (await stream.innerText()).includes('慢慢写的第1句'));
await shot('05-streaming');
check('生成时是全屏实时阅读视图（挂在 body 上）', await page.evaluate(() => document.querySelector('[data-novel-live]')?.parentElement === document.body));
await page.locator('[data-novel-live] button:has-text("停止")').first().click();
await waitIdle();
mode = 'fast';
let cs = await chapters();
const half = cs[14];
check('停止后多了一章，标成未写完', cs.length === 15 && half?.partial === true);
check('半章保留了已经写出来的字', !!half && half.content.startsWith('慢慢写的第1句。') && half.content.length > 10 && half.content.length < SLOW_BODY.length);
check('半章标题也保留了', half?.title === '慢章标题');
check('目录里有「未写完」标记和「接着写」', (await chapterLi(14).innerText()).includes('未写完') && (await chapterLi(14).locator('button:has-text("接着写")').count()) === 1);
await chapterLi(14).scrollIntoViewIfNeeded();
await shot('06-partial-chapter');
check('半章存进了 IndexedDB（刷新不丢）', (await idbGet('rpnow:novel')).books[0].chapters[14]?.partial === true);
check('停止没有多发请求', bodies.length === beforeSlow + 1);

await chapterLi(14).locator('button:has-text("接着写")').click();
await waitFor(async () => !(await chapters())[14]?.partial, 20000);
await waitIdle();
cs = await chapters();
{
  const user = userOf(bodies[bodies.length - 1]);
  check('接着写的请求带着半章内容', user.includes('已写部分') && user.includes(half.content.slice(0, 40)) && user.includes(half.content.slice(-12)));
  check('接着写的请求要求从断处继续、不重复', user.includes('继续往下写') && user.includes('不要重复已写的内容'));
  check('接着写只发了 1 次请求', bodies.length === beforeSlow + 2);
  check('接着写的结果接在后面，原来的字一个没少', cs[14].content === `${half.content}接上去的后半句，故事讲完了。`);
  check('接着写完成后不再是半章，摘要也填上了', !cs[14].partial && cs[14].summary === '接着写的摘要');
  const snaps = (await history()).snapshots.filter((s) => s.chapterId === cs[14].id);
  check('接着写之前的半章存进了历史', snaps.some((s) => s.reason === '接着写前' && s.chapter.content === half.content && s.chapter.partial === true));
}

console.log('# 流中途出错也保留');
mode = 'break';
await writeBtn().scrollIntoViewIfNeeded();
await writeBtn().click();
await waitFor(async () => (await chapters()).length === 16, 20000);
await waitIdle();
mode = 'fast';
cs = await chapters();
check('中途断流：写出来的部分留成了未写完的一章', cs.length === 16 && cs[15]?.partial === true && cs[15].content.includes('写到这里网络就断了'));
await chapterLi(15).locator('button:has-text("当作已写完")').click();
await page.waitForTimeout(400);
check('「当作已写完」能去掉未写完标记', !(await chapters())[15].partial);

/* ------------------------------------------------------------ 4. 重写：先存版本 */
console.log('# 重写（带指示，先存版本）');
const ch1Before = (await chapters())[0];
await chapterMenu(0, '重写');
const rewriteSheet = page.locator('[role="dialog"][aria-label="重写本章"]');
await rewriteSheet.waitFor({ state: 'visible', timeout: 5000 });
check('重写先弹出小面板，里面有指示输入框', (await rewriteSheet.locator('#nv-rewrite-instruction').count()) === 1);
check('面板写明旧内容会先存进历史', (await rewriteSheet.innerText()).includes('历史'));
await rewriteSheet.locator('#nv-rewrite-instruction').fill('重写指示丁：节奏太慢');
await shot('07-rewrite-sheet');
const beforeRw = bodies.length;
check('没点开始之前不发请求', bodies.length === beforeRw);
await rewriteSheet.locator('button:has-text("开始重写")').click();
await waitFor(async () => (await chapters())[0]?.content !== ch1Before.content, 20000);
await waitIdle();
cs = await chapters();
{
  const user = userOf(bodies[beforeRw]);
  check('重写只发了 1 次请求', bodies.length === beforeRw + 1);
  check('1 重写指示在请求里', user.includes('本章指示') && user.includes('重写指示丁：节奏太慢'));
  check('填了指示时旧稿一起发给模型', user.includes('旧稿') && user.includes('（1-1）'));
  check('重写第 1 章时不带后面的章节', !user.includes('（2-1）') && !user.includes('前文剧情'));
  check('重写后内容换成新的', cs[0].content.includes('次正文') && cs.length === 16);
  const snaps = (await history()).snapshots.filter((s) => s.chapterId === cs[0].id);
  check('重写前的旧稿存进了历史', snaps.length === 1 && snaps[0].reason === '重写前' && snaps[0].chapter.content === ch1Before.content);
  check('快照带时间和原因', typeof snaps[0].at === 'number' && typeof snaps[0].id === 'string');
}

/* ------------------------------------------------------------ 5. 手动改 → 对比界面 */
console.log('# 手动改稿 → git 式对比');
const ch2Before = (await chapters())[1];
await chapterMenu(1, '编辑');
const editor = page.locator('[data-novel-editor]');
await editor.waitFor({ state: 'visible', timeout: 5000 });
const edited = ch2Before.content.replace('第6段：他把手按在剑柄上', '第6段：他把手按在刀柄上');
await editor.locator('textarea[aria-label="章节正文"]').fill(edited);
await editor.locator('button', { hasText: /^保存$/ }).click();
await waitFor(async () => (await chapters())[1].content === edited);
cs = await chapters();
check('手动保存生效', cs[1].content === edited && cs[1].title === '旧章2');
check('手动改之前的内容存进了历史', (await history()).snapshots.some((s) => s.chapterId === cs[1].id && s.reason === '手动修改前' && s.chapter.content === ch2Before.content));

check('保存后编辑页关掉了', (await editor.count()) === 0);
await chapterMenu(1, '历史版本');
await historyOverlay().waitFor({ state: 'visible', timeout: 5000 });
check('历史界面挂在 body 上（全屏浮层）', await page.evaluate(() => document.querySelector('[data-novel-history]')?.parentElement === document.body));
{
  const text = await historyOverlay().innerText();
  check('版本列表有时间和原因', text.includes('手动修改前') && /\d+月\d+日 \d{2}:\d{2}/.test(text));
  // 时间是设备本地时间：浏览器在 Asia/Shanghai，显示的必须是这条快照时间戳对应的上海时间。
  const snap = (await history()).snapshots.filter((x) => x.reason === '手动修改前').pop();
  const sh = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(snap.at));
  const part = (t) => sh.find((x) => x.type === t)?.value ?? '';
  const expected = `${Number(part('month'))}月${Number(part('day'))}日 ${part('hour')}:${part('minute')}`;
  check('版本时间是上海时间（不是 UTC）', text.includes(expected), `${expected} 不在：${text.slice(0, 120)}`);
  check('界面上写明了保留上限', text.includes('最多留 30 个版本') && text.includes('整本书的快照最多留') && text.includes('不进云备份'));
}
await shot('08-history-list');
await historyOverlay().locator('[data-snapshot-id]').first().click();
await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible', timeout: 5000 });
{
  const info = await page.evaluate(() => {
    const view = document.querySelector('[data-diff-view]');
    const rows = [...view.querySelectorAll('[data-diff-row]')];
    const del = rows.filter((r) => r.dataset.diffRow === 'del');
    const add = rows.filter((r) => r.dataset.diffRow === 'add');
    const bg = (el) => getComputedStyle(el).backgroundColor;
    const nums = (el) => [...el.querySelectorAll('span[aria-hidden="true"]')].map((s) => s.textContent.trim());
    return {
      del: del.length,
      add: add.length,
      same: rows.filter((r) => r.dataset.diffRow === 'same').length,
      delBg: del[0] ? bg(del[0]) : '',
      addBg: add[0] ? bg(add[0]) : '',
      sameBg: bg(rows.find((r) => r.dataset.diffRow === 'same')),
      delSign: del[0]?.querySelector('[data-diff-sign]')?.textContent,
      addSign: add[0]?.querySelector('[data-diff-sign]')?.textContent,
      delNums: del[0] ? nums(del[0]) : [],
      addNums: add[0] ? nums(add[0]) : [],
      delMarks: [...view.querySelectorAll('mark[data-diff-mark="del"]')].map((m) => m.textContent),
      addMarks: [...view.querySelectorAll('mark[data-diff-mark="add"]')].map((m) => m.textContent),
      markBg: view.querySelector('mark[data-diff-mark="add"]') ? bg(view.querySelector('mark[data-diff-mark="add"]')) : '',
      gaps: [...view.querySelectorAll('[data-diff-gap]')].map((g) => g.textContent),
      summary: document.querySelector('[data-diff-summary]')?.textContent ?? '',
      overflow: view.parentElement.scrollWidth > view.parentElement.clientWidth + 1,
      delText: del[0]?.textContent ?? '',
    };
  });
  const rgb = (s) => (s.match(/[\d.]+/g) ?? []).map(Number);
  const channels = (s) => {
    // color-mix 的结果可能是 rgb()/rgba() 也可能是 color(srgb …)
    const v = rgb(s);
    return s.startsWith('color(') ? v.slice(0, 3).map((x) => x * 255) : v.slice(0, 3);
  };
  const [dr, dg] = channels(info.delBg);
  const [ar, ag] = channels(info.addBg);
  check('对比：1 行删、1 行增', info.del === 1 && info.add === 1, JSON.stringify([info.del, info.add]));
  check('对比：删除行偏红、新增行偏绿', dr > dg && ag > ar, `${info.delBg} | ${info.addBg}`);
  check('对比：没改的行没有底色', info.sameBg === 'rgba(0, 0, 0, 0)' || info.sameBg === 'transparent', info.sameBg);
  check('对比：行首有 - / + 记号', info.delSign === '-' && info.addSign === '+');
  check('对比：有旧行号 / 新行号', info.delNums[0] === '8' && info.delNums[1] === '' && info.addNums[0] === '' && info.addNums[1] === '8', JSON.stringify([info.delNums, info.addNums]));
  check('对比：长段落里只高亮改掉的那个字', info.delMarks.join('|') === '剑' && info.addMarks.join('|') === '刀', JSON.stringify([info.delMarks, info.addMarks]));
  check('对比：行内高亮比整行底色更深', info.markBg !== info.addBg && info.markBg !== '');
  check('对比：没变的长段折叠成「N 行未变」', info.gaps.length === 2 && info.gaps.every((g) => /\d+ 行未变/.test(g)), JSON.stringify(info.gaps));
  check('对比：有 +1 −1 汇总', info.summary.includes('+1') && info.summary.includes('−1'));
  check('对比：390 宽下正文自动换行，没有横向滚动', !info.overflow);
  check('对比：整段文字都在（没被截掉）', info.delText.includes('像是有人在等他（2-6）。'));
  await shot('09-diff-view');
  const rowsBefore = info.del + info.add + info.same;
  await historyOverlay().locator('[data-diff-gap]').first().click();
  await page.waitForTimeout(300);
  const rowsAfter = await historyOverlay().locator('[data-diff-row]').count();
  check('对比：点开折叠能看到没变的行', rowsAfter > rowsBefore && (await historyOverlay().locator('[data-diff-gap]').count()) === 1);
}
check('对比：有「旧的一边 / 新的一边」两个选择', (await historyOverlay().locator('#nv-diff-old').count()) === 1 && (await historyOverlay().locator('#nv-diff-new').count()) === 1);
{
  const box = await historyOverlay().locator('button:has-text("回退到这个版本")').boundingBox();
  check('回退按钮完整在屏幕里', !!box && box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844);
}
await historyOverlay().locator('button:has-text("回退到这个版本")').click();
await confirmDialog('回退');
await waitFor(async () => (await chapters())[1].content === ch2Before.content);
cs = await chapters();
check('一键回退：内容回到手动改之前', cs[1].content === ch2Before.content);
check('回退前的内容也先存了一版（还能换回来）', (await history()).snapshots.some((s) => s.chapterId === cs[1].id && s.reason === '回退版本前' && s.chapter.content === edited));
await page.waitForTimeout(400);
check('回退后回到版本列表，现在有 2 个版本', (await historyOverlay().locator('[data-snapshot-id]').count()) === 2);
// 任选两个版本对比：最新的「回退版本前」(改后) 对 更早的「手动修改前」(改前)
await historyOverlay().locator('[data-snapshot-id]').first().click();
await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible' });
check('回退后：最新版本对比现在的内容，又是 1 删 1 增', (await historyOverlay().locator('[data-diff-row="del"]').count()) === 1 && (await historyOverlay().locator('mark[data-diff-mark="del"]').first().innerText()) === '刀');
await historyOverlay().locator('#nv-diff-new').click();
await page.locator('[role="option"]', { hasText: '手动修改前' }).first().click();
await page.waitForTimeout(400);
check('可以任选两个历史版本对比', (await historyOverlay().locator('[data-diff-row="del"]').count()) === 1 && (await historyOverlay().locator('mark[data-diff-mark="add"]').first().innerText()) === '剑');
await historyOverlay().locator('button[aria-label="返回版本列表"]').click();
await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
await page.waitForTimeout(300);

console.log('# 重写的旧稿能找回');
await chapterMenu(0, '历史版本');
await historyOverlay().locator('[data-snapshot-id]').first().click();
await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible' });
check('重写前后差别很大时也是红绿行', (await historyOverlay().locator('[data-diff-row="del"]').count()) >= 14 && (await historyOverlay().locator('[data-diff-row="add"]').count()) >= 2);
await historyOverlay().locator('button:has-text("回退到这个版本")').click();
await confirmDialog('回退');
await waitFor(async () => (await chapters())[0].content === ch1Before.content);
check('重写前的旧稿一键回退成功', (await chapters())[0].content === ch1Before.content && (await chapters())[0].title === ch1Before.title);
await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
await page.waitForTimeout(300);

/* ------------------------------------------------------------ 6. 删章可找回 */
console.log('# 删除章节可找回');
const ch3 = (await chapters())[2];
await chapterMenu(2, '删除本章');
check('删除确认里写明能找回', (await page.locator('[role="dialog"][data-state="open"]').innerText()).includes('本书历史'));
await confirmDialog('删除');
await waitFor(async () => (await chapters()).length === 15);
check('章节删掉了', (await chapters()).length === 15 && (await chapters())[2].title === '旧章4');
check('删掉的章节存进了历史', (await history()).snapshots.some((s) => s.reason === '删除本章前' && s.chapterDeleted && s.chapter.content === ch3.content));
await page.locator('header button[aria-label="更多操作"]').click();
await page.locator('[role="menuitem"]', { hasText: '本书历史' }).click();
await historyOverlay().waitFor({ state: 'visible', timeout: 5000 });
check('本书历史里列着已删章节', (await historyOverlay().innerText()).includes('已删章节') && (await historyOverlay().innerText()).includes('旧章3'));
await shot('10-book-history');
await historyOverlay().locator('[data-snapshot-id]').first().click();
await historyOverlay().locator('button:has-text("恢复这一章")').click();
await confirmDialog('恢复');
await waitFor(async () => (await chapters()).length === 16);
cs = await chapters();
check('删掉的章节恢复到原来的位置，内容一样', cs.length === 16 && cs[2].title === '旧章3' && cs[2].content === ch3.content && cs[3].title === '旧章4');
await page.waitForTimeout(300);
check('恢复后它不再列在已删章节里', !(await historyOverlay().innerText()).includes('已删章节'));
await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();

/* ------------------------------------------------------------ 6b. 删角色可找回 */
console.log('# 删除角色可找回（打字不存版本，删除才存一版）');
{
  const chaptersBefore = JSON.stringify(await chapters());
  await page.locator('main nav[aria-label="小说分区"] button:has-text("角色")').click();
  const row = page.locator('main [data-character-row]').first();
  await row.waitFor({ timeout: 5000 });
  const snapsBefore = (await history()).snapshots.length;
  // 打字：真的一个字一个字敲进去
  await row.locator('input').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('老师', { delay: 30 });
  await row.locator('textarea').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('，左手使剑', { delay: 30 });
  await waitFor(async () => (await book()).characters[0]?.desc === '银发剑士，左手使剑');
  await page.waitForTimeout(600);
  const typed = (await book()).characters[0];
  check('角色页打字改了名字和描述', typed.name === '阿尔老师' && typed.desc === '银发剑士，左手使剑', JSON.stringify(typed));
  check('打字不会存历史版本', (await history()).snapshots.length === snapsBefore, String((await history()).snapshots.length - snapsBefore));

  // 历史写不进去（把这一把钥匙的写入弄坏）：删除必须取消
  await page.evaluate(() => {
    const orig = IDBObjectStore.prototype.put;
    window.__origIdbPut = orig;
    IDBObjectStore.prototype.put = function (value, key) {
      if (typeof key === 'string' && key.startsWith('rpnow:novel:history:')) throw new DOMException('quota', 'QuotaExceededError');
      return orig.call(this, value, key);
    };
  });
  await row.locator('button[aria-label="删除角色"]').click();
  await confirmDialog('删除');
  await page.waitForTimeout(800);
  check('历史版本存不进去时，角色不删', (await book()).characters.length === 1 && (await book()).characters[0].name === '阿尔老师');
  check('并且明说「没有执行」', (await page.locator('body').innerText()).includes('没有执行'));
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = window.__origIdbPut;
    delete window.__origIdbPut;
  });
  check('取消的那次没留下版本', (await history()).snapshots.length === snapsBefore);

  // 正常删除
  await row.locator('button[aria-label="删除角色"]').click();
  {
    const text = await page.locator('[role="dialog"][data-state="open"]').innerText();
    check('删角色确认里写明能在本书历史里找回，不再说「无法恢复」', text.includes('本书历史里找回来') && !text.includes('无法恢复'), text);
  }
  await confirmDialog('删除');
  await waitFor(async () => (await book()).characters.length === 0);
  check('角色删掉了', (await book()).characters.length === 0);
  {
    const h = await history();
    const added = h.snapshots.slice(snapsBefore);
    check(
      '删角色前只存了一版整本书，里面有这个角色（含刚打的字）',
      h.snapshots.length === snapsBefore + 1 && added[0]?.kind === 'book' && added[0]?.reason === '删除角色前' && added[0]?.book.characters.length === 1 && added[0]?.book.characters[0].desc === '银发剑士，左手使剑',
      JSON.stringify(added.map((x) => [x.kind, x.reason])),
    );
  }
  check('角色页显示「还没有角色」', (await page.locator('main').innerText()).includes('还没有角色'));

  // 从本书历史找回
  await page.locator('header button[aria-label="更多操作"]').click();
  await page.locator('[role="menuitem"]', { hasText: '本书历史' }).click();
  await historyOverlay().locator('[data-snapshot-id]').first().waitFor({ timeout: 5000 });
  {
    const first = await historyOverlay().locator('[data-snapshot-id]').first().innerText();
    check('本书历史最上面是「删除角色前」的整本书版本', first.includes('删除角色前') && first.includes('整本书'), first);
  }
  await historyOverlay().locator('[data-snapshot-id]', { hasText: '删除角色前' }).first().click();
  await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible' });
  {
    const del = await historyOverlay().locator('[data-diff-row="del"]').allInnerTexts();
    check('对比里看得到被删的角色', del.some((t) => t.includes('阿尔老师') && t.includes('左手使剑')), del.join(' | ').slice(0, 200));
    check('对比里只有角色这一处不同（空行、「角色：」、角色那一行）', del.length === 3 && (await historyOverlay().locator('[data-diff-row="add"]').count()) === 0, String(del.length));
  }
  await shot('10b-character-restore-diff');
  await historyOverlay().locator('button:has-text("回退到这个版本")').click();
  await confirmDialog('回退');
  await waitFor(async () => (await book()).characters.length === 1);
  check('回退后角色回来了，名字、身份、描述一字不差', JSON.stringify((await book()).characters) === JSON.stringify([typed]), JSON.stringify((await book()).characters));
  {
    const after = await chapters();
    const before = JSON.parse(chaptersBefore);
    const keys = ['id', 'title', 'content', 'summary', 'wordCount', 'partial', 'comments'];
    const pick = (c) => JSON.stringify(keys.map((k) => c[k]));
    const diffKeys = [...new Set(after.flatMap((c, i) => Object.keys({ ...c, ...before[i] }).filter((k) => JSON.stringify(c[k]) !== JSON.stringify(before[i]?.[k]))))];
    check('回退没有动章节（标题、正文、摘要、评论都一样）', after.length === before.length && after.every((c, i) => pick(c) === pick(before[i])), diffKeys.join(','));
    console.log(`   (回退前后章节里不同的字段: ${diffKeys.join(',') || '无'})`);
  }
  await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();
  await page.waitForTimeout(300);
  check('角色页上又看得到这个角色', (await page.locator('main [data-character-row] input').first().inputValue()) === '阿尔老师');
  await shot('10c-character-restored');
  await go('#novel-chapters');
  await writeBtn().waitFor({ timeout: 15000 });
}

/* ------------------------------------------------------------ 7. 云端恢复前先存版本 */
console.log('# 云端恢复前先存整本书');
const fullBook = await book();
cloudNovel = {
  books: [{ ...OLD_STATE.books[0], chapters: [{ title: '云端章', content: '云端的内容。', summary: '', wordCount: 6, comments: [] }] }],
  activeBookId: 'book_old_1',
};
await page.evaluate((port) => {
  const s = window.__rpnowStore.getState();
  s.setSettings({ backup: { ...s.settings.backup, serverURL: `http://127.0.0.1:${port}` } });
}, PORT);
await go('#/settings/backup');
await page.locator('input[aria-label="备份密钥"]').fill('ABCD2345EFGH6789');
await page.locator('main button', { hasText: /^恢复$/ }).click();
await confirmDialog('确定');
await waitFor(async () => (await chapters()).length === 1, 20000);
check('云端恢复生效：书被云端版本换掉了', (await chapters())[0]?.title === '云端章');
{
  const h = await history();
  const snap = h.snapshots.find((s) => s.kind === 'book' && s.reason === '云端恢复前');
  check('云端恢复前，本地整本书存进了历史', !!snap && snap.book.chapters.length === 16 && snap.book.chapters[14].content === fullBook.chapters[14].content);
  check('整本书快照里不带界面临时状态', !!snap && snap.book.chapters.every((c) => !('isExpanded' in c) && !('tempContent' in c)));
  check('云端恢复没有把章节历史冲掉', h.snapshots.some((s) => s.reason === '重写前'));
}
await go('#novel-chapters');
await writeBtn().waitFor({ timeout: 15000 });
await page.locator('header button[aria-label="更多操作"]').click();
await page.locator('[role="menuitem"]', { hasText: '本书历史' }).click();
await historyOverlay().locator('[data-snapshot-id]').first().waitFor({ timeout: 5000 });
check('本书历史里有「整本书」快照', (await historyOverlay().innerText()).includes('整本书') && (await historyOverlay().innerText()).includes('云端恢复前'));
await historyOverlay().locator('[data-snapshot-id]', { hasText: '云端恢复前' }).first().click();
await historyOverlay().locator('[data-diff-view]').waitFor({ state: 'visible' });
check('整本书也能对比', (await historyOverlay().locator('[data-diff-row="del"]').count()) > 20 && (await historyOverlay().locator('[data-diff-row="add"]').count()) >= 1);
check('整本书对比没有横向滚动', await page.evaluate(() => { const v = document.querySelector('[data-diff-view]').parentElement; return v.scrollWidth <= v.clientWidth + 1; }));
await historyOverlay().locator('button:has-text("回退到这个版本")').click();
await confirmDialog('回退');
await waitFor(async () => (await chapters()).length === 16);
cs = await chapters();
check('整本书一键回退：16 章都回来了', cs.length === 16 && cs[14].content === fullBook.chapters[14].content && cs[0].content === ch1Before.content);
check('回退整本书前，云端那版也存了一份', (await history()).snapshots.some((s) => s.kind === 'book' && s.reason === '回退整本书前' && s.book.chapters[0].title === '云端章'));
await historyOverlay().locator('button[aria-label="关闭历史版本"]').click();

/* ------------------------------------------------------------ 8. 删书可找回 */
console.log('# 删除整本书可找回');
await go('#novel');
const cover = page.locator('main button[aria-label="打开《旧格式的书》"]');
await cover.waitFor({ timeout: 10000 });
check('书还在时不显示「最近删除的书」', (await page.locator('main button:has-text("最近删除的书")').count()) === 0);
await cover.dispatchEvent('pointerdown');
await sleep(750);
await page.locator('main button[aria-label="选择《旧格式的书》"]').dispatchEvent('pointerup');
await page.locator('main button', { hasText: /^\s*删除$/ }).click();
check('删书确认里写明 30 天内可恢复', (await page.locator('[role="dialog"][data-state="open"]').innerText()).includes('30 天内可以恢复'));
await confirmDialog('删除');
await waitFor(async () => (await book()) === null);
check('书从书架删掉了', (await book()) === null && (await idbGet('rpnow:novel')).books.length === 0);
check('删书没有删它的历史', (await history()).snapshots.length > 0 && typeof (await history()).deletedAt === 'number');
const deletedEntry = page.locator('main button:has-text("最近删除的书")');
await deletedEntry.waitFor({ timeout: 5000 });
check('空书架上有「最近删除的书 · 1 本」入口', (await deletedEntry.innerText()).includes('1 本'));
await deletedEntry.click();
const deletedSheet = page.locator('[role="dialog"][aria-label="最近删除的书"]');
await deletedSheet.waitFor({ state: 'visible' });
{
  const text = await deletedSheet.innerText();
  check('最近删除：写明保留 30 天、到期连历史一起清', text.includes('保留 30 天') && text.includes('历史版本一起清除'));
  check('最近删除：列着书名、章数和还能留几天', text.includes('旧格式的书') && text.includes('16 章') && text.includes('还能留 30 天'));
}
await shot('11-deleted-books');
check('最近删除面板没有横向溢出', await noOverflow('[data-novel-sheet] > div'));
await deletedSheet.locator('button', { hasText: /^\s*恢复$/ }).click();
await waitFor(async () => (await book()) !== null);
cs = await chapters();
check('删掉的书恢复回书架，16 章内容都在', cs.length === 16 && cs[14].content === fullBook.chapters[14].content && cs[1].content === ch2Before.content);
await page.waitForTimeout(500);
check('恢复后「最近删除的书」入口消失', (await page.locator('main button:has-text("最近删除的书")').count()) === 0 && !(await history()).deletedAt);
check('恢复后章节历史还在', (await history()).snapshots.some((s) => s.reason === '重写前'));

/* ------------------------------------------------------------ 9. 导入备份文件前先存版本 */
console.log('# 导入备份文件前先存版本');
await go('#/settings/data');
const exported = await page.evaluate(async () => {
  const m = await import('/src/core/storage/index.ts');
  return JSON.parse(await (await m.exportAll()).text());
});
check('导出的备份文件里有小说、没有历史版本', 'rpnow:novel' in exported.data && !Object.keys(exported.data).some((k) => k.startsWith('rpnow:novel:history:')));
const importDoc = { ...exported, data: { ...exported.data, 'rpnow:novel': { books: [] }, 'rpnow:novel:history:book_old_1': { v: 1, bookId: 'book_old_1', title: 'x', snapshots: [] } } };
await page.locator('input[type="file"][accept=".json"]').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(importDoc)) });
await page.waitForLoadState('domcontentloaded');
await sleep(1500);
await ready();
check('导入后书架按备份文件变空', (await book()) === null);
{
  const h = await history();
  check('导入前本地的书存进了历史，并进了最近删除', h.snapshots.some((s) => s.kind === 'book' && s.reason === '导入备份文件前' && s.book.chapters.length === 16) && typeof h.deletedAt === 'number');
  check('备份文件里的历史键不会覆盖本地历史', h.snapshots.some((s) => s.reason === '重写前'));
}
await go('#novel');
await page.locator('main button:has-text("最近删除的书")').click();
await page.locator('[role="dialog"][aria-label="最近删除的书"] button', { hasText: /^\s*恢复$/ }).click();
await waitFor(async () => (await book()) !== null);
check('导入冲掉的书也能从最近删除恢复', (await chapters()).length === 16);

/* ------------------------------------------------------------ 10. 存储位置 */
console.log('# 存储位置');
{
  const keys = await idbKeys();
  const raw = JSON.stringify(await idbGet('rpnow:novel'));
  check('历史存在单独的键 rpnow:novel:history:<书id>', keys.includes('rpnow:novel:history:book_old_1'));
  check('rpnow:novel 里没有历史（没有 snapshots，也没有任何旧版本的字）', !raw.includes('snapshots') && !raw.includes('"reason"') && !raw.includes('刀柄'));
  check('历史记录里确实有旧版本的字', JSON.stringify(await history()).includes('刀柄'));
  const b = await book();
  check('新字段都是可选的：没动过的旧章节仍然没有 partial', b.chapters.filter((c) => c.title.startsWith('旧章')).every((c) => !('partial' in c) || c.partial === undefined));
}
check('全程没有页面报错', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
check('全程请求数对得上（每次点击只发该发的那几次）', bodies.length === 13, String(bodies.length));

await browser.close();
mock.close();
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
