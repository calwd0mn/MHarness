import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const playwright = process.argv[2];
if (!playwright) throw new Error('请传入已安装的 playwright-core 包目录');
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const fromRepo = (path) => import(pathToFileURL(resolve(repo, path)));
const { chromium } = await import(pathToFileURL(resolve(playwright, 'index.mjs')));
const { createServer } = await fromRepo('apps/web/node_modules/vite/dist/node/index.js');
const { createEventSessionApp } = await fromRepo('apps/server/src/app.ts');
const { createModelTurnDriver } = await fromRepo('apps/server/src/agent/model-turn.ts');
const { LlmRuntime } = await fromRepo('apps/server/src/model/runtime.ts');
const { SqliteSessionPersistence } = await fromRepo('packages/session-sqlite/src/index.ts');

const directory = '/api/session-directory/events';
const sessions = '/api/sessions';
const key = 'mharness.sessions.current';
const follow = (id) => sessions + '/' + id + '/follow';
const draft = '最后一批草稿';
const answer = draft + '已正式结算';
const dir = await mkdtemp(join(tmpdir(), 'mharness-directory-browser-'));
let holdNextModel = false;
let holdNextCreation = false;
const modelGate = Promise.withResolvers();
const originalCreate = SqliteSessionPersistence.prototype.create;
const frames = [];
const requests = [];
const streams = new Set();
const blocks = new Map();
let app, web, browser, base;
const failures = [];
let frameError;

function log(label, value) {
  console.log(label + ' ' + JSON.stringify(value));
}

async function wait(label, read, timeout = 10000) {
  const signal = AbortSignal.timeout(timeout);
  const deadline = new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
  while (!signal.aborted) {
    if (frameError) throw frameError;
    let value;
    try { value = await Promise.race([read(signal), deadline]); }
    catch (error) {
      if (signal.aborted && error === signal.reason) break;
      throw error;
    }
    if (value) return value;
    await delay(30);
  }
  throw new Error('等待超时：' + label);
}

function assertEqual(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
}

// 挂住下一次请求可保留自动重连预算，并让另外三个 SSE 连接继续工作。
function block(window, path, otherStreams) {
  const name = window + ' ' + path;
  assert.equal(blocks.has(name), false);
  const gate = Promise.withResolvers();
  const current = [...streams].filter((entry) => entry.name === name);
  assert.equal(current.length, 1, '应关闭一条现有真实 SSE ' + name);
  const peers = otherStreams.map(([peer, route]) => {
    const existing = [...streams].filter((entry) => entry.name === peer + ' ' + route);
    assert.equal(existing.length, 1, '预期另一条 SSE 已打开 ' + peer + ' ' + route);
    return { peer, route, entry: existing[0] };
  });
  const firstClosedRequest = requests.length;
  const state = {
    blockedAttempts: 0,
    release: () => { blocks.delete(name); gate.resolve(); },
    wait: gate.promise,
    assertPeersConnected(omitPath) {
      for (const { peer, route, entry } of peers) {
        if (route === omitPath) continue;
        assert.ok(streams.has(entry), '其他 SSE 意外关闭 ' + entry.name);
        assert.equal(requests.slice(firstClosedRequest).some(({ window, path }) => window === peer && path === route),
          false, '其他 SSE 意外重连 ' + entry.name);
      }
    },
  };
  blocks.set(name, state);
  for (const entry of current) {
    entry.proxyResponse.destroy();
    entry.response.destroy();
  }
  return state;
}

function observe(proxy) {
  proxy.on('proxyRes', (proxyResponse, request, response) => {
    const window = request.headers['x-mharness-acceptance-window'];
    const path = request.url;
    if (!window || !String(proxyResponse.headers['content-type']).includes('text/event-stream')) return;
    const entry = { name: window + ' ' + path, proxyResponse, response };
    streams.add(entry);
    const remove = () => streams.delete(entry);
    response.once('close', remove);
    proxyResponse.once('close', remove);
    proxyResponse.setEncoding('utf8');
    let pending = '';
    proxyResponse.on('data', (chunk) => {
      pending += chunk;
      for (let end = pending.indexOf('\n\n'); end >= 0; end = pending.indexOf('\n\n')) {
        const data = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data.startsWith('data: ')) {
          try {
            frames.push({ window, path, frame: JSON.parse(data.slice(6)) });
          } catch (error) {
            // 流回调中的异常必须交给主流程，才能在报告失败前关闭连接和数据库。
            frameError ??= new Error('无法读取 SSE 帧 ' + window + ' ' + path, { cause: error });
          }
        }
      }
    });
  });
}

async function json(path, method = 'GET', body, expected = 200, signal = AbortSignal.timeout(10000)) {
  const response = await fetch(base + path, {
    method,
    signal,
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  return data;
}

async function history(id, turns) {
  return wait('已提交历史 ' + id, async (signal) => {
    const { records } = await json(sessions + '/' + id, 'GET', undefined, 200, signal);
    const events = records.map(({ event }) => event);
    return events.filter((event) => event.type === 'turn/end' && event.data.reason.kind === 'completed').length === turns && events;
  });
}

async function seed(text) {
  const { sessionId } = await json(sessions, 'POST', {}, 201);
  await json(sessions + '/' + sessionId + '/messages', 'POST', { requestId: randomUUID(), content: [{ type: 'text', text }] }, 202);
  await history(sessionId, 1);
  return sessionId;
}

const row = (page, id) => page.locator('nav button[data-session-id="' + id + '"]');
const firstRowId = (page) => page.locator('nav button').first().getAttribute('data-session-id');
const allRowIds = (page) => page.locator('nav button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-session-id')));
const selection = (page) => page.locator('nav [aria-current="page"]').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-session-id')));
async function evaluate(page, fn, arg) {
  const { value } = await wait('浏览器脚本执行', async () => ({ value: await page.evaluate(fn, arg) }));
  return value;
}
const storage = (page) => evaluate(page, (name) => localStorage.getItem(name), key);
const writes = (page) => evaluate(page, () => window.selectionWrites);
const selected = (page, id) => wait('选中 ' + id, async () => {
  const selectedIds = await selection(page);
  return id ? selectedIds.length === 1 && selectedIds[0] === id : selectedIds.length === 0;
});
const assertSelection = async (page, id, label) => assertEqual(await selection(page), id ? [id] : [], label);
const hint = (id) => JSON.stringify(id ? { sessionId: id } : {});
const shortTitle = (id) => '会话 · ' + id.slice(0, 6);

async function choose(page, id) {
  await row(page, id).click();
  await selected(page, id);
  await wait('共享键更新为 ' + id, async () => await storage(page) === hint(id));
}

async function lazyCreateAndSend(page, text) {
  const beforePosts = requests.filter(({ method, path }) => method === 'POST' && path === sessions).length;
  await page.getByRole('button', { name: '新建会话' }).click();
  await wait('切回欢迎态', async () => (await selection(page)).length === 0);
  assert.equal(requests.filter(({ method, path }) => method === 'POST' && path === sessions).length, beforePosts, '点击新建会话不得发 POST /api/sessions');
  await page.getByLabel('消息', { exact: true }).fill(text);
  const createPromise = page.waitForResponse((item) => new URL(item.url()).pathname === sessions && item.request().method() === 'POST');
  const messagePromise = page.waitForResponse((item) => new URL(item.url()).pathname.endsWith('/messages') && item.request().method() === 'POST');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const created = await createPromise;
  assert.equal(created.status(), 201);
  const { sessionId } = await created.json();
  const sent = await messagePromise;
  assert.equal(new URL(sent.url()).pathname, sessions + '/' + sessionId + '/messages');
  assert.equal(sent.status(), 202);
  await wait('共享键保存惰性新会话', async () => await storage(page) === hint(sessionId));
  return sessionId;
}

async function send(page, id, text) {
  await page.getByLabel('消息', { exact: true }).fill(text);
  const [response] = await Promise.all([
    page.waitForResponse((item) => new URL(item.url()).pathname === sessions + '/' + id + '/messages' && item.request().method() === 'POST'),
    page.getByRole('button', { name: '发送', exact: true }).click(),
  ]);
  assert.equal(response.status(), 202);
}

async function directoryLoad(page, action) {
  const [response] = await Promise.all([
    page.waitForResponse((item) => new URL(item.url()).pathname === sessions && item.request().method() === 'GET'),
    action(),
  ]);
  assert.equal(response.status(), 200);
}

async function setupWindow(page, name) {
  await page.setExtraHTTPHeaders({ 'x-mharness-acceptance-window': name });
  page.setDefaultTimeout(10000);
}

async function installInstrumentation(context) {
  await context.addInitScript((name) => {
    window.selectionWrites = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === name) window.selectionWrites.push(value);
      return setItem.call(this, key, value);
    };
  }, key);
}

try {
  // 注入首次空会话头提交失败，验证确定性 500 响应且不污染目录与 SSE。
  SqliteSessionPersistence.prototype.create = async function (...args) {
    const handle = await originalCreate.apply(this, args);
    if (holdNextCreation) {
      holdNextCreation = false;
      handle.flush = async () => { throw new Error('验收注入的首次 SQLite 提交失败'); };
    }
    return handle;
  };

  const runtime = new LlmRuntime({ mock: {
    async *generate() {
      const held = holdNextModel;
      holdNextModel = false;
      yield { type: 'block-start', index: 0, blockType: 'text' };
      if (held) {
        yield { type: 'text-delta', index: 0, text: draft };
        await modelGate.promise;
        yield { type: 'text-delta', index: 0, text: '已正式结算' };
      } else {
        yield { type: 'text-delta', index: 0, text: '普通模拟回答' };
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: held ? answer : '普通模拟回答' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  } });
  const driver = createModelTurnDriver({ runtime, config: () => ({ provider: 'mock', model: 'test-model' }), systemPrompt: () => '' });
  app = await createEventSessionApp(join(dir, 'events.sqlite'), false, driver);
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  web = await createServer({
    root: resolve(repo, 'apps/web'),
    configFile: resolve(repo, 'apps/web/vite.config.ts'),
    cacheDir: join(dir, 'vite-cache'),
    logLevel: 'warn',
    plugins: [{
      name: 'mharness-final-browser-wire',
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          const window = request.headers['x-mharness-acceptance-window'];
          if (!window || !request.url.startsWith('/api/')) return next();
          requests.push({ window, method: request.method, path: request.url });
          const active = blocks.get(window + ' ' + request.url);
          if (!active) return next();
          active.blockedAttempts++;
          void active.wait.then(() => { if (!response.destroyed) next(); });
        });
      },
    }],
    server: { strictPort: false, proxy: { '/api': { target: base, configure: observe } } },
  });
  await web.listen();
  const address = web.httpServer.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'https://127.0.0.1:' + address.port;

  const x = await seed('会话 X 初始消息');
  const z = await seed('会话 Z 初始消息');
  browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await installInstrumentation(context);
  const a = await context.newPage();
  await setupWindow(a, 'A');
  await directoryLoad(a, () => a.goto(origin));
  await row(a, x).waitFor();
  const [b] = await Promise.all([
    a.waitForEvent('popup'),
    evaluate(a, () => { window.open('about:blank', 'mharness-b', 'popup,width=900,height=700'); }),
  ]);
  await setupWindow(b, 'B');
  await directoryLoad(b, () => b.goto(origin));
  await row(b, z).waitFor();

  const windowId = async (page) => {
    const session = await context.newCDPSession(page);
    try { return (await session.send('Browser.getWindowForTarget')).windowId; }
    finally { await session.detach(); }
  };
  const windowIds = await Promise.all([windowId(a), windowId(b)]);
  assert.notEqual(windowIds[0], windowIds[1]);
  const protocol = await evaluate(a, () => performance.getEntriesByType('navigation')[0].nextHopProtocol);
  assert.equal(protocol, 'h2');
  log('两个独立 Chromium 窗口', { windowIds, protocol });

  await choose(a, x);
  await choose(b, z);
  await assertSelection(a, x, 'B 改选不应改写 A 本页选择');
  const baselineWrites = await Promise.all([writes(a), writes(b)]);
  const busyStart = frames.length;
  await send(a, x, '另一窗口提示保持');
  await history(x, 2);
  await wait('两窗收到运行、活动和空闲通知', () => ['A', 'B'].every((window) => {
    const updates = frames.slice(busyStart).filter((entry) => entry.window === window && entry.path === directory && entry.frame.sessionId === x);
    return updates.some(({ frame }) => frame.type === 'api-session/status' && frame.running)
      && updates.some(({ frame }) => frame.type === 'api-session/activity')
      && updates.some(({ frame }) => frame.type === 'api-session/status' && !frame.running);
  }));
  await a.getByText('另一窗口提示保持', { exact: true }).waitFor();
  await wait('A 侧栏已按 X 的最新活动重排', async () =>
    await firstRowId(a) === x);
  const afterIdle = await seed('确认两个窗口已应用前一轮目录更新');
  await wait('两个窗口已处理空闲之后的可见目录项', async () => {
    const firstRows = await Promise.all([a, b].map((page) => firstRowId(page)));
    return firstRows.every((id) => id === afterIdle);
  });
  await evaluate(a, (name) => navigator.locks.request(name, () => {}), key);
  await assertSelection(a, x, '普通更新保留 A 选择');
  await assertSelection(b, z, '普通更新保留 B 选择');
  assertEqual(await storage(a), hint(z), '共享键保留 B 选择');
  assertEqual(await Promise.all([writes(a), writes(b)]), baselineWrites, '普通更新不得写共享键');
  log('独立选择和普通更新不回写', { selectionA: x, selectionB: z, writes: baselineWrites.map((items) => items.length) });

  const yMarker = frames.length;
  const { sessionId: y } = await json(sessions, 'POST', {}, 201);
  await wait('A 收到 Y 的空会话实时新增', () => frames.slice(yMarker).some(({ window, path, frame }) =>
    window === 'A' && path === directory && frame.type === 'api-session/added' && frame.summary.sessionId === y && frame.summary.blank));
  await evaluate(b, ([name, value]) => localStorage.setItem(name, value), [key, hint(y)]);
  await directoryLoad(b, () => b.reload());
  await b.locator('.conversation-header').getByText(shortTitle(y), { exact: true }).waitFor();
  await b.locator('.conversation-header').getByText('已连接', { exact: true }).waitFor();
  assert.equal(await row(b, y).count(), 0);
  await json(sessions + '/' + z + '/messages', 'POST', {
    requestId: randomUUID(), content: [{ type: 'text', text: '验证 Y 新增后的目录消费顺序' }],
  }, 202);
  await history(z, 2);
  await wait('A 侧栏已消费 Y 新增之后的 Z 活动重排', async () =>
    await firstRowId(a) === z);
  assert.equal(await row(a, y).count(), 0);
  await assertSelection(a, x, 'Y 空会话新增保持 A 原选中');
  const emptyFollowStart = frames.length;
  await directoryLoad(a, () => a.reload());
  await a.locator('.conversation-header').getByText(shortTitle(y), { exact: true }).waitFor();
  assert.equal(await row(a, y).count(), 0);
  await wait('A 收到恢复空会话的 follow 快照', () => frames.slice(emptyFollowStart).some(({ window, path, frame }) =>
    window === 'A' && path === follow(y) && frame.type === 'snapshot' && frame.records.length === 0));
  await a.locator('.conversation-header').getByText('已连接', { exact: true }).waitFor();
  assertEqual(await writes(a), [], '恢复同一提示不得回写');

  await choose(a, x);
  await directoryLoad(a, () => a.reload());
  await selected(a, x);
  assert.equal(await row(a, y).count(), 0);
  await b.locator('.conversation-header').getByText(shortTitle(y), { exact: true }).waitFor();
  const postsBeforeNew = requests.filter(({ method, path }) => method === 'POST' && path === sessions).length;
  await a.getByRole('button', { name: '新建会话' }).click();
  await wait('点击新建会话切回欢迎态并清除共享选择', async () => await storage(a) === hint());
  assert.equal(requests.filter(({ method, path }) => method === 'POST' && path === sessions).length, postsBeforeNew, '从非空会话点击新建会话不得发 POST /api/sessions');
  await directoryLoad(a, () => a.reload());
  await row(a, x).waitFor();
  await assertSelection(a, null, '清空提示后刷新');
  assert.equal(await row(a, y).count(), 0);
  await b.locator('.conversation-header').getByText(shortTitle(y), { exact: true }).waitFor();
  assertEqual(await writes(a), [], '空提示刷新不得回写');

  await choose(a, x);
  const incognito = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const privatePage = await incognito.newPage();
    await setupWindow(privatePage, 'private');
    await directoryLoad(privatePage, () => privatePage.goto(origin));
    await row(privatePage, x).waitFor();
    await assertSelection(privatePage, null, '无痕启动无选中');
    assert.equal(await row(privatePage, y).count(), 0);
    assert.equal(await storage(privatePage), null);
    assert.equal(requests.some(({ window, path }) => window === 'private' && path.endsWith('/follow')), false);
    assertEqual(await storage(a), hint(x), '无痕不改变常规上下文');
  } finally { await incognito.close(); }

  const firstTurn = frames.length;
  await send(b, y, 'Y 的首次消息');
  await wait('A 收到 Y 首次 Turn 帧', () => frames.slice(firstTurn).some(({ window, path, frame }) =>
    window === 'A' && path === directory && frame.type === 'api-session/updated' && frame.sessionId === y && frame.blank === false && frame.seq === 0));
  const firstTurnFrames = frames.slice(firstTurn).filter(({ window, path, frame }) =>
    window === 'A' && path === directory && frame.sessionId === y).map(({ frame }) => frame);
  const started = firstTurnFrames.findIndex((frame) => frame.type === 'api-session/status' && frame.running);
  const revealed = firstTurnFrames.findIndex((frame) => frame.type === 'api-session/updated');
  assert.ok(started >= 0 && started < revealed, '运行通知必须早于首次 Turn 更新');
  await row(a, y).waitFor();
  await row(b, y).waitFor();
  assert.equal(await row(a, y).count(), 1);
  await assertSelection(a, x, '首次 Turn 不改变 A 选择');
  await history(y, 1);
  log('空会话过滤、三种刷新、无痕和首次 Turn', { y, firstTurnSeq: 0 });

  const postsBeforeWelcome = requests.filter(({ method, path }) => method === 'POST' && path === sessions).length;
  await b.getByRole('button', { name: '新建会话' }).click();
  await wait('B 切回欢迎态写空共享提示', async () => await storage(b) === hint());
  assert.equal(requests.filter(({ method, path }) => method === 'POST' && path === sessions).length, postsBeforeWelcome, 'B 点击新建会话不得发 POST /api/sessions');
  holdNextCreation = true;
  const createMarker = frames.length;
  const beforeSessions = (await json(sessions)).sessions.map((entry) => entry.sessionId);
  await b.getByLabel('消息', { exact: true }).fill('触发创建失败的首句');
  const errorResponse = b.waitForResponse((item) => new URL(item.url()).pathname === sessions && item.request().method() === 'POST');
  void errorResponse.catch(() => {});
  await b.getByRole('button', { name: '发送', exact: true }).click();
  const failed = await errorResponse;
  assert.equal(failed.status(), 500);
  assertEqual(await failed.json(), { code: 'session_creation_failed' });
  await b.getByText('创建会话失败，请重试。', { exact: true }).waitFor();
  assert.equal(await b.getByLabel('消息', { exact: true }).inputValue(), '触发创建失败的首句', '创建失败必须保留欢迎草稿');
  assert.equal(frames.slice(createMarker).some(({ path, frame }) =>
    path === directory && (frame.type === 'api-session/added' || frame.type === 'api-session/removed')), false, '头提交失败不应广播目录新增或撤回');
  assertEqual((await json(sessions)).sessions.map((entry) => entry.sessionId), beforeSessions, '头提交失败不应污染目录快照');
  await assertSelection(a, x, '创建失败保留 A 选择');
  await assertSelection(b, null, '创建失败保持 B 欢迎态');
  assertEqual(await storage(a), hint(), '创建失败保留欢迎态共享提示');
  // 故障解除后直接用保留的欢迎草稿重试，完成串行 POST /sessions (201) + POST /messages (202)
  const retryCreate = b.waitForResponse((item) => new URL(item.url()).pathname === sessions && item.request().method() === 'POST');
  const retryMessage = b.waitForResponse((item) => new URL(item.url()).pathname.endsWith('/messages') && item.request().method() === 'POST');
  await b.getByRole('button', { name: '发送', exact: true }).click();
  const retriedSession = await retryCreate;
  assert.equal(retriedSession.status(), 201);
  const { sessionId: lazyRecovered } = await retriedSession.json();
  const retriedMsg = await retryMessage;
  assert.equal(new URL(retriedMsg.url()).pathname, sessions + '/' + lazyRecovered + '/messages');
  assert.equal(retriedMsg.status(), 202);
  await history(lazyRecovered, 1);
  await row(a, lazyRecovered).waitFor();
  await row(b, lazyRecovered).waitFor();
  log('首次头提交失败确定性 500、草稿保留与惰性重试成功', { status: failed.status(), lazyRecovered });

  const previousRows = await allRowIds(a);
  const directoryBlock = block('A', directory, [['A', follow(x)], ['B', directory], ['B', follow(lazyRecovered)]]);
  await wait('A 目录请求已断开并尝试重连', () => directoryBlock.blockedAttempts === 1);
  directoryBlock.assertPeersConnected();
  const missedMarker = frames.length;
  const missed = await lazyCreateAndSend(b, '断线期间的新会话');
  await history(missed, 1);
  directoryBlock.assertPeersConnected(follow(lazyRecovered));
  assertEqual(await allRowIds(a), previousRows, '断线期间保留既有侧栏');
  await assertSelection(a, x, '断线期间保留 A 选择');
  assert.equal(await row(a, missed).count(), 0);
  assert.equal(frames.slice(missedMarker).some(({ window, path, frame }) => window === 'A' && path === directory &&
    (frame.sessionId === missed || frame.summary?.sessionId === missed)), false);
  const beforeDirectoryGet = requests.filter(({ window, method, path }) => window === 'A' && method === 'GET' && path === sessions).length;
  await directoryLoad(a, async () => directoryBlock.release());
  await row(a, missed).waitFor();
  assert.equal(await row(a, missed).count(), 1);
  await assertSelection(a, x, '重连快照保留 A 选择');
  assertEqual(await storage(a), hint(missed), '重连快照保留 B 写入的提示');
  assert.equal(requests.filter(({ window, method, path }) => window === 'A' && method === 'GET' && path === sessions).length, beforeDirectoryGet + 1);
  log('目录断线快照补齐', { missed, snapshots: 1, blockedAttempts: directoryBlock.blockedAttempts });

  const { sessionId: streaming } = await json(sessions, 'POST', {}, 201);
  await evaluate(b, ([name, value]) => localStorage.setItem(name, value), [key, hint(streaming)]);
  await directoryLoad(b, () => b.reload());
  await directoryLoad(a, () => a.reload());
  await wait('两个窗口已收到初始 follow 快照', () => ['A', 'B'].every((peer) =>
    frames.some(({ window, path, frame }) => window === peer && path === follow(streaming) && frame.type === 'snapshot')));
  holdNextModel = true;
  const marker = frames.length;
  await send(b, streaming, '刷新及断线恢复草稿');
  for (const page of [a, b]) {
    await page.locator('article.assistant').getByText(draft, { exact: true }).waitFor();
    await page.getByText('正在生成', { exact: true }).waitFor();
  }
  const start = await wait('A 收到草稿 Attempt', () => frames.slice(marker).find(({ window, path, frame }) =>
    window === 'A' && path === follow(streaming) && frame.type === 'assistant-stream' && frame.frame.type === 'start'));
  const refreshStart = frames.length;
  await directoryLoad(a, () => a.reload());
  await selected(a, streaming);
  await a.locator('article.assistant').getByText(draft, { exact: true }).waitFor();
  await a.getByText('正在生成', { exact: true }).waitFor();
  const snapshot = await wait('刷新 follow 快照', () => frames.slice(refreshStart).find(({ window, path, frame }) =>
    window === 'A' && path === follow(streaming) && frame.type === 'snapshot'));
  const active = snapshot.frame.assistantStream.activeAttempt;
  assert.equal(active.attemptId, start.frame.frame.attemptId);
  assert.equal(active.nextIndex, 2);
  assert.deepEqual(active.stream.map(record => record.type), ['chunk', 'text-chunks']);
  assert.deepEqual(active.stream[1].texts, [draft]);
  const delta = await wait('A 收到正文分片', () => frames.slice(marker).find(({ window, path, frame }) =>
    window === 'A' && path === follow(streaming) && frame.type === 'assistant-stream' && frame.frame.type === 'chunk' && frame.frame.chunk.type === 'text-delta' && frame.frame.chunk.text === draft));
  assert.equal(delta.frame.frame.time, active.stream[1].time0);

  const followBlock = block('A', follow(streaming), [['A', directory], ['B', directory], ['B', follow(streaming)]]);
  await wait('A follow 已断开且开始下一次连接', () => followBlock.blockedAttempts === 1);
  followBlock.assertPeersConnected();
  modelGate.resolve();
  await b.locator('article.assistant').getByText(answer, { exact: true }).waitFor();
  const records = await history(streaming, 1);
  assert.equal(records.filter(({ type }) => type === 'assistant/message').length, 1);
  assert.equal(records.filter(({ type }) => type === 'turn/end').length, 1);
  assert.equal(await a.getByText(answer, { exact: true }).count(), 0);
  followBlock.assertPeersConnected();
  followBlock.release();

  async function formalOnce(page) {
    await page.locator('article.assistant').getByText(answer, { exact: true }).waitFor();
    await page.locator('.conversation-header').getByText('已完成', { exact: true }).waitFor();
    assert.equal(await page.locator('article.assistant').count(), 1);
    assert.equal(await page.getByText('正在生成', { exact: true }).count(), 0);
  }

  await formalOnce(a);
  await formalOnce(b);
  await directoryLoad(a, () => a.reload());
  await formalOnce(a);
  log('生成中刷新、follow 断线后完成与正式回答去重', {
    streaming, attemptId: start.frame.frame.attemptId,
    assistantMessages: 1, completed: 1, followReconnects: followBlock.blockedAttempts,
  });
  log('Chromium', { version: browser.version() });
} catch (error) {
  failures.push(error);
} finally {
  modelGate.resolve();
  for (const state of blocks.values()) state.release();
  for (const { proxyResponse, response } of streams) { proxyResponse.destroy(); response.destroy(); }
  const closed = await Promise.allSettled([browser?.close(), web?.close(), app?.close()]);
  SqliteSessionPersistence.prototype.create = originalCreate;
  const removed = await Promise.allSettled([rm(dir, { recursive: true, force: true })]);
  for (const result of [...closed, ...removed]) {
    if (result.status === 'rejected') failures.push(result.reason);
  }
  if (frameError && !failures.includes(frameError)) failures.push(frameError);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, '浏览器验收或资源清理失败');
}
log('PASS', {});
