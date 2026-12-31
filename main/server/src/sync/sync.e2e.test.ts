import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { CUSTOMER_RESEARCH_SECTIONS } from '../content/customerResearch.js';

/**
 * 多端同步端到端集成测试：同机起 1 个 hub + 2 个节点（真实 HTTP/SSE 实例），
 * 覆盖 双向实时传播、三方非重叠合并、同位置冲突最新者胜裁决、文件同步、删除传播、
 * 停用-重连对账补推、提炼账本（「已提炼」标记）跨端补齐与 oplog 缺口判定、
 * 客户洞察（客户调研）记录（含主体核验结论 verdict、记录清除墓碑）与流程模板跨端同步。
 * 实例以 worker_threads 运行完整 server（每线程独立模块注册表与 DATA_DIR，
 * 与多进程部署等价）；均为测试期间的一次性临时实例，密码每次运行随机生成。
 * 节点按顺序启动：worker 内的 env 写入在其 import 完成后不再影响其他线程
 * （config.ts 求值时一次性捕获），规避 Windows 平台 env 共享的竞态。
 */

// tsx loader 绝对路径：worker 的 --import 必须用绝对路径——worker 对裸包名的解析
// 跟随其 cwd（本仓库 worktree 布局下无 node_modules），相对解析会失败
const nodeRequire = createRequire(import.meta.url);
const TSX_LOADER = pathToFileURL(nodeRequire.resolve('tsx')).href;
// 一次性随机口令：仅用于本进程内创建的临时实例，运行结束即销毁
const PASSWORD = `sync-test-${crypto.randomUUID()}`;

interface Instance {
  name: string;
  port: number;
  token: string;
  worker: Worker;
  dataDir: string;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      // 必须等 close 完成再归还端口：探针服务器不关会一直占用，worker 绑定同端口必 EADDRINUSE
      if (typeof addr === 'object' && addr) srv.close(() => resolve(addr.port));
      else srv.close(() => reject(new Error('no port')));
    });
    srv.on('error', (e) => { try { srv.close(); } catch { /* not open */ } reject(e); });
  });
}

async function startServer(name: string, dataDir: string, port: number): Promise<Worker> {
  const workerUrl = new URL('./e2e-worker.ts', import.meta.url);
  const worker = new Worker(workerUrl, {
    workerData: { dataDir, port },
    // 与测试主进程一致的 tsx 加载器（绝对路径 file URL），保证 .ts 入口可解析
    execArgv: ['--import', TSX_LOADER],
    stderr: true,
    stdout: true,
  });
  // 无条件转发 worker 输出（测试进程自身的诊断面，避免环境差异时无从定位）。
  // 必须经 PassThrough 缓冲做背压：POSIX 上到管道的 process.stderr.write 是同步写，
  // 下游（act 写 Gitea 日志 / 终端捕获）变慢充满管道时会冻结主线程，
  // 三个实例全部停摆直到外层 300s 超时（CI 连续复现的挂起根因）。
  const forward = (src: NodeJS.ReadableStream | null, name: string) => {
    if (!src) return;
    const buffered = new PassThrough();
    buffered.pipe(process.stderr, { end: false });
    const prefix = Buffer.from(`[${name}] `);
    src.on('data', (chunk: Buffer) => {
      buffered.write(Buffer.concat([prefix, chunk]));
    });
  };
  forward(worker.stderr, name);
  forward(worker.stdout, name);
  const base = `http://127.0.0.1:${port}`;
  // 等 /health 就绪
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`${name} 启动超时`);
    await new Promise((r) => setTimeout(r, 300));
  }
  return worker;
}

function api(inst: Instance, method: string, pathname: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${inst.port}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${inst.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// 默认等待窗口 60s：跨节点传播类断言在构建机高负载时会明显拉长（SSE 重连退避最长 30s、
// 文件补拉兜底一轮 60s，见 client.ts 的 PULL_RETRY_MS）。断言本身不放松，只给足等待。
async function waitFor(label: string, fn: () => Promise<boolean>, timeoutMs = 60_000, debug?: () => Promise<string>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await fn()) return;
    } catch { /* retry */ }
    if (Date.now() > deadline) {
      let dump = '';
      if (debug) {
        try { dump = await debug(); } catch { /* 诊断失败不掩盖原错误 */ }
      }
      throw new Error(`等待超时: ${label}${dump ? `\n---- 诊断 ----\n${dump}` : ''}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

interface SseFrame {
  event: string;
  data: Record<string, any>;
}

/**
 * 订阅实例的浏览器 SSE（`/api/events`），把事件攒进数组。
 *
 * 数据落盘只是同步的一半：前端靠服务端推的 file-changed / page-changed 才知道重读列表。
 * 同步链路此前只在页面写盘时发事件，文件（收集箱、原始资料附件、图片资产）一条都不发，
 * 表现就是「文件已经同步到磁盘了，界面一直不出现」——这里用真实 SSE 连接锁住这条链路：
 * 中枢侧（成员推文件落盘）与成员侧（拉取/删除落盘）都必须推 file-changed。
 */
function watchSse(inst: Instance): {
  frames: SseFrame[];
  waitFor: (event: string, pred: (data: SseFrame['data']) => boolean, label: string, timeoutMs?: number) => Promise<void>;
  close: () => void;
} {
  const frames: SseFrame[] = [];
  const ctrl = new AbortController();
  const stream = (async () => {
    const res = await fetch(`http://127.0.0.1:${inst.port}/api/events`, {
      headers: { authorization: `Bearer ${inst.token}` },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE 打开失败: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
        }
        if (!dataLines.length) continue;
        try {
          frames.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, any> });
        } catch { /* 只处理 JSON 帧 */ }
      }
    }
  })();
  // close() 主动 abort 属测试收尾的正常路径：不能变成未处理的 Promise 拒绝
  void stream.catch(() => { /* 连接已关闭 */ });
  return {
    frames,
    async waitFor(event, pred, label, timeoutMs = 60_000) {
      await waitFor(label, async () => frames.some((item) => item.event === event && pred(item.data)), timeoutMs,
        async () => `SSE 最近帧：${JSON.stringify(frames.slice(-8))}`);
    },
    close() {
      ctrl.abort();
    },
  };
}

async function createPage(inst: Instance, title: string, content: string): Promise<string> {
  const res = await api(inst, 'POST', '/api/pages', { title, type: 'note' });
  assert.ok(res.ok, `建页失败: ${title}`);
  const { meta } = (await res.json()) as { meta: { id: string } };
  const put = await api(inst, 'PUT', `/api/pages/${meta.id}`, { content });
  assert.ok(put.ok, `写页失败: ${title}`);
  return meta.id;
}

async function pageContent(inst: Instance, id: string): Promise<string | null> {
  const res = await api(inst, 'GET', `/api/pages/${id}`);
  if (!res.ok) return null;
  return ((await res.json()) as { content: string }).content;
}

async function setSync(inst: Instance, enabled: boolean, hubPort?: number, hubToken?: string): Promise<void> {
  const res = await api(inst, 'POST', '/api/sync/config', {
    enabled,
    hub_url: hubPort ? `http://127.0.0.1:${hubPort}` : undefined,
    hub_token: hubToken,
  });
  assert.ok(res.ok, `同步配置失败: ${await res.text()}`);
}

/** 中枢为成员设备签发绑定令牌（群组流程：先在中枢建成员，再把令牌配到成员设备） */
async function createPeer(hub: Instance, name: string): Promise<string> {
  const res = await api(hub, 'POST', '/api/sync/peers', { name });
  assert.ok(res.ok, `建成员失败: ${name}`);
  return ((await res.json()) as { peer: { token: string } }).peer.token;
}

/**
 * 直接打开某个实例的索引库。oplog 裁剪只发生在服务端内部（保留窗口很小、测试里跑不出
 * 5000 条 op），要在端到端下复现「载体 op 已被裁剪」只能直接改这份状态；WAL 下与
 * worker 的写连接可共存，实例本身是测试期一次性临时实例。
 */
function withDb<T>(dataDir: string, fn: (conn: any) => T): T {
  const Database = nodeRequire('better-sqlite3') as any;
  const conn = new Database(path.join(dataDir, 'wiki.db'));
  try {
    return fn(conn);
  } finally {
    conn.close();
  }
}

/** 丢弃某游标之后的中枢 op（保留更早的行，避免同时触发缺口对账）：模拟载体 op 从未到达该成员 */
function dropHubOpsAfter(inst: Instance, seq: number): number {
  return withDb(inst.dataDir, (conn) => conn.prepare('DELETE FROM sync_oplog WHERE seq > ?').run(seq).changes);
}

/** 只保留最后一条 op：游标之后出现缺口，但保留区仍有新 op（旧判据「本轮取回 0 条」漏判的场景） */
function trimHubOplogToLast(inst: Instance): number {
  return withDb(inst.dataDir, (conn) =>
    conn.prepare('DELETE FROM sync_oplog WHERE seq < (SELECT MAX(seq) FROM sync_oplog)').run().changes
  );
}

/** 某实例资料清单里一条原始资料的「已提炼」标记 */
async function distilledOf(inst: Instance, relPath: string): Promise<boolean | undefined> {
  const res = await api(inst, 'GET', '/api/files/list');
  const files = (await res.json()) as { files: { path: string; distilled: boolean }[] };
  return files.files.find((f) => f.path === relPath)?.distilled;
}

/** 同步事件日志里某个事件的条数（用于断言「本轮确实走了缺口对账」而不是复用历史事件） */
async function countSyncEvents(inst: Instance, event: string): Promise<number> {
  const st = (await (await api(inst, 'GET', '/api/sync/status')).json()) as {
    log: { event: string; detail?: string }[];
  };
  return st.log.filter((l) => l.event === event).length;
}

/** 客户洞察页的数据源：调研记录列表（markdown 即报告正文）+ 流程模板 */
interface ResearchState {
  tasks: { id: string; customer: string; markdown: string; path: string }[];
  rules: { version: number; workflow: string; sections: { id: string; title: string }[] };
}

async function researchState(inst: Instance): Promise<ResearchState> {
  const res = await api(inst, 'GET', '/api/customer-research');
  return (await res.json()) as ResearchState;
}

async function researchTasks(inst: Instance): Promise<ResearchState['tasks']> {
  return (await researchState(inst)).tasks;
}

/** 合法的客户调研流程快照 JSON（章节用服务端默认模板，避免与 content/customerResearch.ts 漂移） */
function researchRulesJson(version: number, workflow: string): string {
  return JSON.stringify({
    version,
    workflow,
    sections: CUSTOMER_RESEARCH_SECTIONS.map((section) => ({ id: section.id, title: section.title })),
  });
}

interface LoggedEntry {
  event: string;
  detail?: string;
  data?: Record<string, unknown>;
}

/** 同步详情分页接口：断言记录里真的写下了「这个文件改了什么内容」（data.changes） */
async function syncLogEntries(inst: Instance, event: string): Promise<LoggedEntry[]> {
  const res = await api(inst, 'GET', `/api/sync/log?event=${encodeURIComponent(event)}&limit=50`);
  const body = (await res.json()) as { entries?: LoggedEntry[] };
  return body.entries || [];
}

/** 记录里有没有带上这行改动正文（`+ 新增行` / `- 删除行`） */
function loggedChangeContains(entries: LoggedEntry[], needle: string): boolean {
  return entries.some((entry) => {
    const changes = entry.data?.changes;
    return Array.isArray(changes) && changes.some((line) => String(line).includes(needle));
  });
}

// 整测上限 8 分钟：单个等待窗口放宽到 60s（个别步骤 90/120s）后，多个步骤在高负载下累积等待
// 需要对应的预算，否则会从「某步超时并打印诊断」退化成「整测超时、看不到卡在哪一步」。
test('三端同步端到端：实时传播、三方合并、冲突最新者胜裁决、文件与删除同步、提炼账本补齐', { timeout: 480_000 }, async () => {
  const instances: Instance[] = [];
  const cleanup = async () => {
    for (const inst of instances) {
      try {
        // worker 卡死时不拖垮整个测试进程：3 秒退避
        await Promise.race([inst.worker.terminate(), new Promise((r) => setTimeout(r, 3000))]);
      } catch { /* already dead */ }
    }
    await new Promise((r) => setTimeout(r, 300));
    for (const inst of instances) {
      try { fs.rmSync(inst.dataDir, { recursive: true, force: true }); } catch { /* keep going */ }
    }
  };
  process.on('unhandledRejection', () => { /* 后台循环的网络错误不挂测试进程 */ });

  let hub: Instance;
  let nodeB: Instance;
  let nodeC: Instance;
  let failed = false;
  try {
    // ---------- 启动三端：NAS(hub) + B 电脑 + C 电脑（顺序启动，见文件头说明） ----------
    const mkInstance = async (name: string): Promise<Instance> => {
      const port = await freePort();
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `engram-sync-${name}-`));
      const worker = await startServer(name, dataDir, port);
      const base = `http://127.0.0.1:${port}`;
      // 首次设密（返回登录 cookie）→ 用 cookie 建 Agent 令牌供 REST/SSE 鉴权
      const setup = await fetch(`${base}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      assert.ok(setup.ok, `${name} 初始化失败`);
      const cookies = (setup.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
      const tokenRes = await fetch(`${base}/api/settings/agent-tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookies },
        body: JSON.stringify({ name: 'sync-test' }),
      });
      assert.ok(tokenRes.ok, `${name} 建token失败`);
      const token = ((await tokenRes.json()) as { token: string }).token;
      return { name, port, token, worker, dataDir };
    };
    hub = await mkInstance('hub');
    instances.push(hub);
    nodeB = await mkInstance('node-b');
    instances.push(nodeB);
    nodeC = await mkInstance('node-c');
    instances.push(nodeC);
    for (const inst of instances) {
      const status = await (await api(inst, 'GET', '/api/sync/status')).json() as any;
      assert.deepEqual(status.categories, { knowledge: true, materials: true, assets: true, aiWorkspace: true, sessions: true, board: true, customerResearch: true, homeCards: false, settings: false });
    }
    // 中枢切换为 hub 角色 + 为两台成员设备各签发绑定令牌
    assert.ok((await api(hub, 'POST', '/api/sync/config', { role: 'hub' })).ok);
    const tokenB = await createPeer(hub, 'B 电脑');
    const tokenC = await createPeer(hub, 'C 电脑');
    await setSync(nodeB, true, hub.port, tokenB);
    await setSync(nodeC, true, hub.port, tokenC);
    // 等成员接入（hub 视角看到 2 个在线成员）
    await waitFor('成员接入 hub', async () => {
      const res = await api(hub, 'GET', '/api/sync/status');
      const status = (await res.json()) as { peers: { online: boolean }[] };
      return status.peers.filter((p) => p.online).length >= 2;
    });

    // ---------- 场景 1：hub 写 → 两节点实时出现 ----------
    const pageA = await createPage(hub, '同步验证甲', '# 同步验证甲\n\nhub 初始内容');
    await waitFor('B 收到 hub 新页', async () => (await pageContent(nodeB, pageA))?.includes('hub 初始内容') === true);
    await waitFor('C 收到 hub 新页', async () => (await pageContent(nodeC, pageA))?.includes('hub 初始内容') === true);

    // ---------- 场景 2：节点写 → hub 与另一节点实时出现 ----------
    const pageB = await createPage(nodeB, '同步验证乙', '# 同步验证乙\n\nB 电脑写入');
    await waitFor('hub 收到 B 新页', async () => (await pageContent(hub, pageB))?.includes('B 电脑写入') === true);
    await waitFor('C 收到 B 新页', async () => (await pageContent(nodeC, pageB))?.includes('B 电脑写入') === true);

    // 三条链路都要能看出「这一页写了什么」：中枢收到推送、B 推送成功、C 应用中枢变更
    await waitFor('中枢的收到推送记录带上改动正文', async () =>
      loggedChangeContains(await syncLogEntries(hub, 'push-received'), 'B 电脑写入'), 30_000,
    async () => `push-received=${JSON.stringify(await syncLogEntries(hub, 'push-received'))}`);
    await waitFor('B 的推送记录带上改动正文', async () =>
      loggedChangeContains(await syncLogEntries(nodeB, 'push-ok'), 'B 电脑写入'), 30_000,
    async () => `push-ok=${JSON.stringify(await syncLogEntries(nodeB, 'push-ok'))}`);
    await waitFor('C 的应用中枢变更记录带上改动正文', async () =>
      loggedChangeContains(await syncLogEntries(nodeC, 'pull-applied'), 'B 电脑写入'), 30_000,
    async () => `pull-applied=${JSON.stringify(await syncLogEntries(nodeC, 'pull-applied'))}`);

    // ---------- 场景 3：非页面文件同步（上传 → 其他端）+ 删除传播 ----------
    const form = new FormData();
    form.append('dir', '原始资料');
    form.append('file', new Blob([Buffer.from('原始资料内容-同步验证')], { type: 'text/plain' }), '同步资料.txt');
    const up = await fetch(`http://127.0.0.1:${nodeC.port}/api/files/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeC.token}` },
      body: form,
    });
    assert.ok(up.ok, `上传失败: ${await up.text()}`);
    await waitFor('hub 收到文件', async () => {
      const res = await api(hub, 'GET', '/api/files/list');
      const files = (await res.json()) as { files: { path: string }[] };
      return files.files.some((f) => f.path === '原始资料/同步资料.txt');
    });
    await waitFor('B 收到文件', async () => {
      const res = await api(nodeB, 'GET', '/api/files/list');
      const files = (await res.json()) as { files: { path: string }[] };
      return files.files.some((f) => f.path === '原始资料/同步资料.txt');
    });

    // ---------- 场景 3b：收集箱文件同样跨端同步，但哪一端都不许变成知识库页面 ----------
    // 收集箱是「待纳入资产」的暂存区：同步层必须把箱内文件（包括 .md）当普通文件传字节，
    // 一旦某端把它登记成 pages 行，检索/引用会立刻绕过用户确认，需求里的隔离就破了。
    // 另外盯住「落盘后有没有推刷新事件」：文件到了磁盘但界面不重读，用户看到的就是「没同步」。
    const hubSse = watchSse(hub);
    const bSse = watchSse(nodeB);
    // SSE 的订阅在响应头之后才注册：给握手一拍时间，避免「上传快于订阅」的假阴性
    await new Promise((resolve) => setTimeout(resolve, 300));
    const inboxForm = new FormData();
    inboxForm.append('files', new Blob([Buffer.from('# 收集箱里的随手记\n不该出现在知识库')], { type: 'text/markdown' }), '随手记.md');
    inboxForm.append('files', new Blob([Buffer.from('原始附件内容')], { type: 'application/octet-stream' }), '附件.bin');
    const inboxUp = await fetch(`http://127.0.0.1:${nodeC.port}/api/inbox/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeC.token}` },
      body: inboxForm,
    });
    assert.ok(inboxUp.ok, `收集箱上传失败: ${await inboxUp.text()}`);

    for (const [label, inst] of [['hub', hub], ['B', nodeB]] as const) {
      await waitFor(`${label} 收到收集箱文件`, async () => {
        const res = await api(inst, 'GET', '/api/inbox/items');
        const body = (await res.json()) as { items: { path: string }[] };
        return body.items.some((item) => item.path === '收集箱/随手记.md');
      });
      const pages = await (await api(inst, 'GET', '/api/pages/list')).text();
      assert.equal(pages.includes('收集箱'), false, `${label} 不应把收集箱内容登记成页面或列进目录树`);
    }
    assert.equal(
      fs.existsSync(path.join(hub.dataDir, 'brain', '收集箱', '附件.bin')),
      true,
      '非文本文件也要真的传过去（走字节通道，不是只传指纹）'
    );

    // 文件落地事件：中枢侧来自 /api/sync/file（成员推文件落盘），B 侧来自拉取落盘（client.pullFile）。
    // 没有这条事件，开着的收集箱列表 / 角标不会重读——数据同步了、界面还是旧的。
    await hubSse.waitFor('file-changed', (data) => data.path === '收集箱/随手记.md', '中枢推文件落地事件');
    await bSse.waitFor('file-changed', (data) => data.path === '收集箱/随手记.md', 'B 推文件落地事件');

    // 成员删掉收集箱条目 → 中枢与另一台成员都要收到删除刷新事件（同一路径第 2 条 file-changed，
    // 第 1 条是落地），界面才会把条目移走；页面删除走 page-deleted，不重复推文件事件。
    const inboxDel = await api(nodeC, 'DELETE', '/api/inbox/items', { path: '收集箱/随手记.md' });
    assert.ok(inboxDel.ok, `收集箱删除失败: ${await inboxDel.text()}`);
    const fileEventCount = (watcher: ReturnType<typeof watchSse>, relPath: string) =>
      watcher.frames.filter((frame) => frame.event === 'file-changed' && String(frame.data.path || '') === relPath).length;
    await waitFor('中枢推文件删除事件', async () => fileEventCount(hubSse, '收集箱/随手记.md') >= 2);
    await waitFor('B 推文件删除事件', async () => fileEventCount(bSse, '收集箱/随手记.md') >= 2);
    await waitFor('B 收集箱条目已删', async () => {
      const res = await api(nodeB, 'GET', '/api/inbox/items');
      const body = (await res.json()) as { items: { path: string }[] };
      return !body.items.some((item) => item.path === '收集箱/随手记.md');
    });
    hubSse.close();
    bSse.close();

    // hub 删除页面 → 两节点消失（入回收站）
    const pageDel = await createPage(hub, '同步验证删除', '待删除');
    await waitFor('B 收到待删页', async () => (await pageContent(nodeB, pageDel)) !== null);
    const del = await api(hub, 'DELETE', `/api/pages/${pageDel}`);
    assert.ok(del.ok);
    await waitFor('B 页面已删', async () => (await pageContent(nodeB, pageDel)) === null);
    await waitFor('C 页面已删', async () => (await pageContent(nodeC, pageDel)) === null);

    // ---------- 场景 4：并发编辑推送合并（字符级融合） ----------
    // B 的推送若以旧基准到达，hub 以 page_revisions 祖先做三方合并：两侧改动都保留。
    // （离线窗口的三方合并语义由 merge3 单测覆盖；此处验证在线并发推送的合并链路。）
    const baseContent = '第一行：共同基线\n第二行：共同基线\n第三行：共同基线';
    const pageM = await createPage(hub, '同步验证合并', baseContent);
    await waitFor('B 同步基线页', async () => (await pageContent(nodeB, pageM))?.includes('共同基线') === true);
    // hub 改第一行
    const hubEdit1 = baseContent.replace('第一行：共同基线', '第一行：hub 修订');
    assert.ok((await api(hub, 'PUT', `/api/pages/${pageM}`, { content: hubEdit1 })).ok);
    // 等 B 应用 line1 广播：整页写协议下，广播应用与本地写的毫秒级竞态窗口不在本测试覆盖范围
    await waitFor('B 应用 line1 广播', async () => (await pageContent(nodeB, pageM))?.includes('第一行：hub 修订') === true);
    // B 改第三行 → 推送 hub（base 未落后 → 直接应用，无合并）
    const bContent1 = hubEdit1.replace('第三行：共同基线', '第三行：B 修订');
    assert.ok((await api(nodeB, 'PUT', `/api/pages/${pageM}`, { content: bContent1 })).ok);
    await waitFor('hub 融合两侧改动', async () => {
      const c = await pageContent(hub, pageM);
      return c?.includes('第一行：hub 修订') === true && c?.includes('第三行：B 修订') === true;
    }, 90_000, async () => {
      const dumpHub = await pageContent(hub, pageM);
      const stB = await (await api(nodeB, 'GET', '/api/sync/status')).json();
      const stC = await (await api(nodeC, 'GET', '/api/sync/status')).json();
      return `hub 内容 = ${JSON.stringify(dumpHub)}\nB.status = ${JSON.stringify(stB)}\nC.status = ${JSON.stringify(stC)}`;
    });
    // 合并结果广播 → C 实时收到
    await waitFor('C 收到融合结果', async () => {
      const c = await pageContent(nodeC, pageM);
      return c?.includes('第一行：hub 修订') === true && c?.includes('第三行：B 修订') === true;
    }, 90_000);
    // 合并无冲突 → 不产生任何重命名副本
    const listRes0 = await api(hub, 'GET', '/api/pages/list');
    const pages0 = (await listRes0.json()) as { pages: { path: string }[] };
    assert.equal(
      pages0.pages.filter((p) => /^同步验证合并-\d{14}\.md$/.test(p.path)).length,
      0,
      '非重叠合并不应产生重命名副本'
    );

    // ---------- 场景 5：同一位置冲突 → 修改时间最新者胜，败者原名+时间重命名保留 ----------
    const pageK = await createPage(hub, '同步验证冲突', '结论：待定');
    await waitFor('B 同步冲突基线', async () => (await pageContent(nodeB, pageK))?.includes('待定') === true);
    const errBeforeDisable = ((await (await api(nodeB, 'GET', '/api/sync/status')).json()) as { lastError: string | null }).lastError;
    await setSync(nodeB, false);
    // 停用会主动 abort 在途 SSE 读：那是我们自己发起的中断，不得记成「最近错误」误报
    const errAfterDisable = ((await (await api(nodeB, 'GET', '/api/sync/status')).json()) as { lastError: string | null }).lastError;
    assert.equal(errAfterDisable, errBeforeDisable, `停用不应产生错误记录，实得: ${errAfterDisable}`);
    // hub（先改，mtime 较早）与 B（后改，mtime 较晚）改同一行
    assert.ok((await api(hub, 'PUT', `/api/pages/${pageK}`, { content: '结论：采纳方案 A' })).ok);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok((await api(nodeB, 'PUT', `/api/pages/${pageK}`, { content: '结论：采纳方案 B' })).ok);
    await setSync(nodeB, true, hub.port, tokenB);
    // 修改时间较新的 B 版本成为正本
    await waitFor('冲突裁决完成', async () => {
      const c = await pageContent(hub, pageK);
      return c?.includes('方案 B') === true;
    }, 90_000, async () => {
      const diagnostics = [];
      for (const inst of [hub, nodeB, nodeC]) {
        const state = await (await api(inst, 'GET', '/api/sync/status')).json() as any;
        diagnostics.push({
          name: inst.name,
          content: await pageContent(inst, pageK),
          status: { cursor: state.cursor, pending: state.pending, connected: state.connected, lastError: state.lastError },
          log: await (await api(inst, 'GET', '/api/sync/log')).json(),
          pageMtimes: withDb(inst.dataDir, (conn) => conn.prepare('SELECT path FROM pages WHERE id = ?').all(pageK))
            .map((row: { path: string }) => ({ path: row.path, mtime: fs.statSync(path.join(inst.dataDir, 'brain', row.path)).mtimeMs })),
        });
      }
      return JSON.stringify(diagnostics);
    });
    const hubContent = await pageContent(hub, pageK);
    assert.ok(!hubContent?.includes('方案 A'), '正本不应保留较旧的 hub 版本内容');
    await waitFor('冲突胜者在 B/C 收敛且不被历史补拉回退', async () => {
      const contents = await Promise.all([pageContent(nodeB, pageK), pageContent(nodeC, pageK)]);
      return contents.every(content => content?.includes('方案 B') && !content.includes('方案 A'));
    });
    // 被取代的 hub 旧版本以「原名-时间戳」重命名保留在同一目录
    const listRes = await api(hub, 'GET', '/api/pages/list');
    const allPages = (await listRes.json()) as { pages: { id: string; path: string; title: string }[] };
    const kPath = allPages.pages.find((p) => p.id === pageK)!.path;
    const kDir = kPath.slice(0, kPath.lastIndexOf('/') + 1);
    const renamedCopies = allPages.pages.filter(
      (p) => p.path.startsWith(kDir) && /^同步验证冲突-\d{8}T\d{6}\.md$/.test(p.path.slice(kDir.length))
    );
    assert.ok(renamedCopies.length > 0, `被取代的旧版本应重命名保留在原目录: ${JSON.stringify(allPages.pages.map((p) => p.path))}`);
    for (const copy of renamedCopies) {
      const detail = await api(hub, 'GET', `/api/pages/${copy.id}`);
      const body = ((await detail.json()) as { content: string }).content;
      assert.ok(body.includes('方案 A'), `重命名副本应保存被取代的旧内容: ${copy.path}`);
      assert.ok(!body.includes('方案 B'), `副本不应混入胜者内容: ${copy.path}`);
    }
    // 无备份目录、无 AIWorks 冲突记录页（旧机制已废弃）
    assert.ok(
      !allPages.pages.some((p) => p.path.startsWith('同步冲突/')),
      '不应再向 同步冲突/ 目录写入新备份页'
    );
    assert.ok(
      !allPages.pages.some((p) => p.path === 'AIWorks/log/conflict.md'),
      '冲突记录页已废弃，不应存在'
    );
    // 重命名副本同步到节点 B
    // 等待窗口按「构建机高负载时的传播时延」给足：B 刚重连，SSE 可能还在建立/重连退避（最长 30s），
    // 文件补拉兜底是 60s 一轮（client.ts 的 PULL_RETRY_MS）；45s 曾三次（v1.3.1 run 731、v1.3.2 run 745、
    // v1.3.3 run 753）在 CI 主机有负载时踩线超时，这里放宽到 120s——断言本身不变，只放宽等待。
    await waitFor('重命名副本同步到 B', async () => {
      const res = await api(nodeB, 'GET', '/api/pages/list');
      const list = (await res.json()) as { pages: { path: string }[] };
      return list.pages.some((p) => /^同步验证冲突-\d{8}T\d{6}\.md$/.test(p.path.slice(kDir.length)) && p.path.startsWith(kDir));
    }, 120_000, async () => {
      // 超时时把两侧现状打出来，下次失败能直接看出是「没到 B」还是「压根没生成副本」
      const bList = (await (await api(nodeB, 'GET', '/api/pages/list')).json()) as { pages: { path: string }[] };
      const bStatus = (await (await api(nodeB, 'GET', '/api/sync/status')).json()) as {
        connected: boolean;
        cursor: number;
        log: { event: string }[];
      };
      return [
        `B 上 ${kDir} 下的页面: ${JSON.stringify(bList.pages.filter((p) => p.path.startsWith(kDir)).map((p) => p.path))}`,
        `中枢上的页面: ${JSON.stringify(allPages.pages.map((p) => p.path))}`,
        `B 状态: connected=${bStatus.connected} cursor=${bStatus.cursor} 最近事件=${JSON.stringify(bStatus.log.slice(-6).map((l) => l.event))}`,
      ].join('\n');
    });

    // ---------- 场景 6：状态端点 ----------
    // 场景 5 刚重连：内容可经补拉到达，SSE 长连接可能还在建立中，等它就绪再断言
    await waitFor('B 重连后恢复在线', async () => {
      const s = (await (await api(nodeB, 'GET', '/api/sync/status')).json()) as { connected: boolean };
      return s.connected;
    }, 60_000);
    const statusB = await api(nodeB, 'GET', '/api/sync/status');
    const stB = (await statusB.json()) as {
      role: string;
      connected: boolean;
      cursor: number;
      hubToken: string;
      log: { ts: string; level: string; event: string }[];
    };
    assert.equal(stB.role, 'member');
    assert.equal(stB.connected, true);
    assert.ok(stB.cursor > 0);
    // 成员端状态应带回已存绑定令牌与同步事件日志（前端掩码显示/排查面板数据源）
    assert.ok(stB.hubToken.startsWith('lsync_'), `status 应返回已存绑定令牌: ${stB.hubToken}`);
    assert.ok(Array.isArray(stB.log) && stB.log.length > 0, 'status 应包含同步事件日志');
    assert.ok(
      stB.log.some((l) => l.event === 'connected'),
      `日志应含中枢连接事件: ${JSON.stringify(stB.log.slice(0, 6))}`
    );
    const statusHub = await api(hub, 'GET', '/api/sync/status');
    const stHub = (await statusHub.json()) as { role: string };
    assert.equal(stHub.role, 'hub');

    // ---------- 场景 7：提炼账本（「已提炼」标记）跨端补齐 ----------
    // 「已提炼」只由 source_versions + active page_contributions 推导，页面正文里没有这份信息：
    // 内容一致 ≠ 标记一致，页面 hash 比对永远发现不了这个差异。这里让 B 停用期间中枢完成提炼，
    // 并丢弃这些载体 op（等价于「早已被 oplog 裁剪，B 从未收到账本快照」）→ B 重新接入时
    // 内容能拉到，标记只能靠全量对账按来源路径补。
    const distillRawName = '提炼账本同步验证.md';
    const distillRawRel = `原始资料/${distillRawName}`;
    const cursorBefore = ((await (await api(nodeB, 'GET', '/api/sync/status')).json()) as { cursor: number }).cursor;
    await setSync(nodeB, false);
    const rawForm = new FormData();
    rawForm.append('dir', '原始资料');
    rawForm.append(
      'file',
      new Blob(
        [Buffer.from('# 提炼账本同步验证\n\n戊公司与己公司2026年签署五年期战略合作协议，覆盖三个城市。', 'utf8')],
        { type: 'text/markdown' }
      ),
      distillRawName
    );
    const rawUp = await fetch(`http://127.0.0.1:${hub.port}/api/files/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}` },
      body: rawForm,
    });
    assert.ok(rawUp.ok, `上传原始资料失败: ${await rawUp.text()}`);
    const agentWrite = await api(hub, 'POST', '/api/agent/page', {
      path: 'Wiki/实体/戊公司.md',
      title: '戊公司',
      type: 'org',
      content: '# 戊公司\n\n## 当前理解\n\n战略合作伙伴。\n',
      evidence: [
        { path: distillRawRel, quote: '戊公司与己公司2026年签署五年期战略合作协议' },
        { path: distillRawRel, quote: '覆盖三个城市' },
      ],
    });
    assert.ok(agentWrite.ok, `带证据写页失败: ${await agentWrite.text()}`);
    await waitFor('中枢把该资料标记为已提炼', async () => (await distilledOf(hub, distillRawRel)) === true);
    assert.ok(dropHubOpsAfter(hub, cursorBefore) > 0, '应丢弃至少一条载体 op（资料/页面写入）');
    await setSync(nodeB, true, hub.port, tokenB);
    await waitFor('B 补齐内容与「已提炼」标记', async () => (await distilledOf(nodeB, distillRawRel)) === true, 60_000, async () => {
      const st = (await (await api(nodeB, 'GET', '/api/sync/status')).json()) as {
        log: { event: string; detail?: string }[];
      };
      return `B 该资料 distilled=${await distilledOf(nodeB, distillRawRel)}`
        + `\nB 同步日志 = ${JSON.stringify(st.log.slice(-8))}`;
    });

    // ---------- 场景 7b：产物页面在中枢被删除后，成员仍必须恢复「已提炼」标记 ----------
    // 标记寄存在 source_versions + page_contributions 上；产物页被删后全量清单不再包含该页，
    // 成员永远收不到它 → 贡献挂不上页。此时唯一能跨端落地的权威记录是 active 版本行
    // （applyEvidenceSnapshot 无条件 upsert 版本），判定口径必须认它，否则成员端永远显示未提炼。
    const orphanRawName = '孤儿提炼验证.md';
    const orphanRawRel = `原始资料/${orphanRawName}`;
    await setSync(nodeB, false);
    const cursorBefore2 = ((await (await api(nodeB, 'GET', '/api/sync/status')).json()) as { cursor: number }).cursor;
    const orphanForm = new FormData();
    orphanForm.append('dir', '原始资料');
    orphanForm.append(
      'file',
      new Blob([Buffer.from('# 孤儿提炼验证\n\n壬公司2026年发布新一代控制器并量产，首批交付三家客户。', 'utf8')], { type: 'text/markdown' }),
      orphanRawName
    );
    const orphanUp = await fetch(`http://127.0.0.1:${hub.port}/api/files/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}` },
      body: orphanForm,
    });
    assert.ok(orphanUp.ok, `上传孤儿资料失败: ${await orphanUp.text()}`);
    const orphanWrite = await api(hub, 'POST', '/api/agent/page', {
      path: 'Wiki/实体/壬公司.md',
      title: '壬公司',
      type: 'org',
      content: '# 壬公司\n\n## 当前理解\n\n新一代控制器量产。\n',
      evidence: [
        { path: orphanRawRel, quote: '壬公司2026年发布新一代控制器并量产' },
        { path: orphanRawRel, quote: '首批交付三家客户' },
      ],
    });
    assert.ok(orphanWrite.ok, `孤儿场景写页失败: ${await orphanWrite.text()}`);
    const orphanPageId = ((await (await api(hub, 'GET', '/api/pages/list')).json()) as { pages: { id: string; path: string }[] })
      .pages.find((p) => p.path === 'Wiki/实体/壬公司.md')?.id;
    assert.ok(orphanPageId, '产物页应存在于中枢');
    const orphanDel = await api(hub, 'DELETE', `/api/pages/${orphanPageId}`);
    assert.ok(orphanDel.ok, '删除产物页失败');
    await waitFor('中枢删除产物页后资料仍显示已提炼', async () => (await distilledOf(hub, orphanRawRel)) === true);
    assert.ok(dropHubOpsAfter(hub, cursorBefore2) > 0, '应丢弃孤儿场景的载体 op');
    await setSync(nodeB, true, hub.port, tokenB);
    await waitFor('B 恢复孤儿来源的「已提炼」标记', async () => (await distilledOf(nodeB, orphanRawRel)) === true, 60_000, async () => {
      const st = (await (await api(nodeB, 'GET', '/api/sync/status')).json()) as {
        log: { event: string; detail?: string }[];
      };
      return `B 孤儿资料 distilled=${await distilledOf(nodeB, orphanRawRel)}`
        + `\nB 同步日志 = ${JSON.stringify(st.log.slice(-8))}`;
    });

    // ---------- 场景 8：oplog 缺口判定（缺口后面仍有新 op 时也必须走全量对账） ----------
    // 旧判据是「本轮取回 0 条」，缺口后面还跟着新 op 时会漏判：成员只重放保留区、
    // 静默跳过缺口，缺口里的删除/移动 op 与账本快照再也取不回来。
    const trimmedBefore = await countSyncEvents(nodeB, 'oplog-trimmed');
    await setSync(nodeB, false);
    const gapPageA = await createPage(hub, '同步验证缺口甲', '缺口甲内容');
    await createPage(hub, '同步验证缺口乙', '缺口乙内容');
    assert.ok(trimHubOplogToLast(hub) > 0, '应裁掉缺口里的 op、只留最后一条');
    await setSync(nodeB, true, hub.port, tokenB);
    await waitFor('B 判定为落后并补一次全量对账', async () => (await countSyncEvents(nodeB, 'oplog-trimmed')) > trimmedBefore, 60_000, async () => {
      const st = (await (await api(nodeB, 'GET', '/api/sync/status')).json()) as {
        log: { event: string; detail?: string }[];
      };
      return `B 同步日志 = ${JSON.stringify(st.log.slice(-10))}`;
    });
    // 缺口期的页面内容同样要补到位（内容与账本都靠这次全量对账收敛）
    await waitFor('B 补到缺口期的页面', async () => (await pageContent(nodeB, gapPageA))?.includes('缺口甲内容') === true);
    // ---------- 场景 9：内置 Agent 会话与任务看板随同步走（会话只同步完成态） ----------
    // 真实路径下会话由「一轮回复收尾」触发推送；这里跑不了模型，于是在成员库里直接造
    // 「已完成一轮 + 正在跑一轮」的会话，再用成员端的对账入口把它推上去——走的正是
    // 「对账发现本端独有会话 → 补推」这条链路。正在跑的那一轮与其消息一条都不该出去。
    withDb(nodeB.dataDir, (conn) => {
      const stamp = new Date().toISOString();
      conn.prepare(
        `INSERT INTO assistant_sessions(id, title, summary, archived, title_source, created_at, updated_at)
         VALUES('e2e-session', '端到端会话', '', 0, 'user', ?, ?)`
      ).run(stamp, stamp);
      const insMsg = conn.prepare(
        `INSERT INTO assistant_messages(id, session_id, run_id, role, content, metadata, created_at) VALUES(?,?,?,?,?,?,?)`
      );
      insMsg.run('e2e-m1', 'e2e-session', 'e2e-run', 'user', 'E2E 问一句', '{}', stamp);
      insMsg.run('e2e-m2', 'e2e-session', 'e2e-run', 'assistant', 'E2E 答一句', '{}', stamp);
      insMsg.run('e2e-live-u', 'e2e-session', 'e2e-live', 'user', '还在对话中', '{}', stamp);
      insMsg.run('e2e-live-a', 'e2e-session', 'e2e-live', 'assistant', '半截回答', '{}', stamp);
      const insRun = conn.prepare(
        `INSERT INTO assistant_runs(id, session_id, user_message_id, assistant_message_id, status, context, step_count, created_at, updated_at, completed_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`
      );
      insRun.run('e2e-run', 'e2e-session', 'e2e-m1', 'e2e-m2', 'completed', '{}', 1, stamp, stamp, stamp);
      insRun.run('e2e-live', 'e2e-session', 'e2e-live-u', 'e2e-live-a', 'running', '{}', 1, stamp, stamp, null);
    });
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('中枢收到成员端的会话', async () => withDb(hub.dataDir, (conn) =>
      Boolean(conn.prepare(`SELECT 1 FROM assistant_sessions WHERE id = 'e2e-session'`).get())
    ), 60_000);
    const hubSession = withDb(hub.dataDir, (conn) => conn.prepare(
      `SELECT (SELECT COUNT(*) FROM assistant_messages WHERE session_id = 'e2e-session') AS messages,
              (SELECT COUNT(*) FROM assistant_runs WHERE session_id = 'e2e-session') AS runs,
              origin_node_label AS label
       FROM assistant_sessions WHERE id = 'e2e-session'`
    ).get());
    assert.equal(hubSession.messages, 2, '只同步已完成那一轮的两条消息');
    assert.equal(hubSession.runs, 1, '正在跑的那一轮不进中枢（只同步完成态）');
    assert.equal(hubSession.label, 'B 电脑', '中枢按配置里的成员名记来源，不记设备主机名');
    const hubSessionList = (await (await api(hub, 'GET', '/api/assistant/sessions')).json()) as {
      sessions: { id: string; title: string }[];
    };
    assert.ok(hubSessionList.sessions.some((s) => s.id === 'e2e-session'), '中枢的会话列表里能看到成员端的会话');

    // 第三端（C 电脑）：同一条会话由中枢广播下来，来源设备名必须一路带到——丢在中途的后果
    // 就是会话列表里只剩光秃秃的「来自」。这一例是照着那个 bug 立的桩：C 端要同时记住
    // 来源节点（≠ 本机，界面才标徽标）和来源设备名（界面才写得出「来自 <设备>」）。
    await waitFor('C 电脑收到这条会话并记住来源设备', async () => withDb(nodeC.dataDir, (conn) =>
      Boolean(conn.prepare(
        `SELECT 1 FROM assistant_sessions WHERE id = 'e2e-session'
           AND COALESCE(origin_node_id, '') <> '' AND COALESCE(origin_node_label, '') <> ''`
      ).get())
    ), 60_000);
    const cOrigin = withDb(nodeC.dataDir, (conn) => conn.prepare(
      `SELECT origin_node_id AS originId, origin_node_label AS originLabel,
              (SELECT value FROM settings WHERE key = 'sync_node_id') AS localNode
       FROM assistant_sessions WHERE id = 'e2e-session'`
    ).get());
    assert.equal(cOrigin.originLabel, 'B 电脑', 'C 电脑记住的是中枢配置里那台设备的成员名，不是它的主机名');
    assert.notEqual(cOrigin.originId, cOrigin.localNode, '来源端不能记成本机，否则界面不标「来自」');

    // 成员端学回「在中枢配置里我叫什么」：界面上的本机名称与别的端看到的来源名同一个口径
    const cDeviceName = withDb(nodeC.dataDir, (conn) =>
      conn.prepare(`SELECT value FROM settings WHERE key = 'sync_device_label'`).get()
    ) as { value: string } | undefined;
    assert.equal(cDeviceName?.value, 'C 电脑', '成员端要对齐中枢配置里的成员名');

    // 已有会话的改名/后补字段也要能补推：B 端本地更新时间比中枢新时，对账不能只看
    // 「中枢有没有这个 id」就直接跳过（旧实现下改永远到不了别端）。
    const renamedAt = new Date(Date.now() + 60_000).toISOString();
    withDb(nodeB.dataDir, (conn) => {
      conn.prepare(`UPDATE assistant_sessions SET title = '端到端会话（改名）', updated_at = ? WHERE id = 'e2e-session'`).run(renamedAt);
    });
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('B 端改名补推到中枢', async () => withDb(hub.dataDir, (conn) =>
      conn.prepare(`SELECT title FROM assistant_sessions WHERE id = 'e2e-session'`).get()?.title === '端到端会话（改名）'
    ), 60_000);
    await waitFor('C 端收到改名后的会话', async () => withDb(nodeC.dataDir, (conn) =>
      conn.prepare(`SELECT title FROM assistant_sessions WHERE id = 'e2e-session'`).get()?.title === '端到端会话（改名）'
    ), 60_000);

    // 看板：成员端这份先推上去（全端唯一一份，键恒为 default）
    withDb(nodeB.dataDir, (conn) => {
      const stamp = new Date().toISOString();
      conn.prepare(
        `INSERT INTO settings(key, value) VALUES('task_board_session_id', 'e2e-board')
         ON CONFLICT(key) DO UPDATE SET value = 'e2e-board'`
      ).run();
      conn.prepare(
        `INSERT INTO assistant_sessions(id, title, summary, archived, title_source, system_key, created_at, updated_at)
         VALUES('e2e-board', '任务看板', '', 0, 'user', 'task_board', ?, ?)`
      ).run(stamp, stamp);
      const insMsg = conn.prepare(
        `INSERT INTO assistant_messages(id, session_id, run_id, role, content, metadata, created_at) VALUES(?,?,?,?,?,?,?)`
      );
      insMsg.run('e2e-board-u', 'e2e-board', 'e2e-board-run', 'user', '生成下周的活', '{}', stamp);
      insMsg.run('e2e-board-a', 'e2e-board', 'e2e-board-run', 'assistant', '成员端看板内容', '{}', stamp);
      conn.prepare(
        `INSERT INTO assistant_runs(id, session_id, user_message_id, assistant_message_id, status, context, step_count, created_at, updated_at, completed_at)
         VALUES('e2e-board-run', 'e2e-board', 'e2e-board-u', 'e2e-board-a', 'completed', '{}', 1, ?, ?, ?)`
      ).run(stamp, stamp, stamp);
    });
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('中枢收到成员端的看板', async () => withDb(hub.dataDir, (conn) =>
      String(conn.prepare(`SELECT payload FROM task_board_sync WHERE id = 'default'`).get()?.payload || '')
        .includes('成员端看板内容')
    ), 60_000);
    // 看板会话带系统标记，不参与会话同步：中枢不该多出一条「任务看板」会话
    assert.equal(
      withDb(hub.dataDir, (conn) =>
        conn.prepare(`SELECT COUNT(*) AS n FROM assistant_sessions WHERE id = 'e2e-board'`).get().n
      ),
      0,
      '系统会话（任务看板）不跨端复制'
    );

    // 反向：中枢那份更新（时间更晚）→ 成员端对账后换成中枢那版，
    // 且接口口径带「上次更新时间」与来源设备（页面顶部就是显示这两样）
    const hubBoardAt = new Date(Date.now() + 60_000).toISOString();
    withDb(hub.dataDir, (conn) => {
      conn.prepare(
        `UPDATE task_board_sync SET payload = ?, generated_at = ?, node_id = 'hub-node', node_label = '中枢' WHERE id = 'default'`
      ).run(
        JSON.stringify({
          id: 'default',
          answer: '中枢端看板内容',
          generatedAt: hubBoardAt,
          windowStart: '2026-01-05',
          windowEnd: '2026-01-11',
          nodeId: 'hub-node',
          nodeLabel: '中枢',
          updatedAt: hubBoardAt,
        }),
        hubBoardAt
      );
    });
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('成员端换成中枢那版看板', async () => {
      const body = (await (await api(nodeB, 'GET', '/api/tasks/board')).json()) as {
        answer: string;
        local: boolean;
        updatedAt: string;
        sourceNodeLabel: string;
      };
      return body.answer === '中枢端看板内容'
        && body.local === false
        && body.updatedAt === hubBoardAt
        && body.sourceNodeLabel === '中枢';
    }, 60_000);
    // ---------- 场景 10：客户洞察（客户调研）记录与流程模板跨端同步 ----------
    // 客户洞察是 wiki.db 里的任务行：**只同步完成态**（report 非空）。真实路径下由
    // submit_customer_research 收口触发推送；这里跑不了外部 Agent，于是在成员库里直接造一条
    // 完成态记录，再用成员端的对账入口补推——走的正是「首次接入/对账补推」这条链路。
    const flags = async (inst: Instance, categories: Record<string, boolean>) => {
      assert.ok((await api(inst, 'POST', '/api/sync/config', { categories })).ok);
    };
    const researchNeedle = `客户洞察同步验证-${crypto.randomUUID().slice(0, 8)}`;
    const researchTaskId = 'e2e-research';
    withDb(nodeB.dataDir, (conn) => {
      const stamp = new Date().toISOString();
      conn.prepare(
        `INSERT INTO customer_research_tasks(id, customer, scope, client, rules, save_requested, session_id, run_id,
                                             report, path, created_at, updated_at, report_date, time_zone)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        researchTaskId,
        `客户洞察${researchNeedle}`,
        'knowledge-web',
        'Codex',
        researchRulesJson(3, 'e2e 工作流'),
        1,
        '',
        '',
        `# 客户洞察\n\n## 调研范围与执行摘要\n\n${researchNeedle}\n`,
        '',
        stamp,
        stamp,
        '2026-10-21',
        'Asia/Hong_Kong',
      );
    });
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('中枢收到成员端的客户调研记录', async () =>
      (await researchTasks(hub)).some((task) => task.id === researchTaskId && task.markdown.includes(researchNeedle)),
    60_000, async () => `hub tasks=${JSON.stringify(await researchTasks(hub))}`);
    // 中枢 → 另一成员：广播只带 hash，C 按需拉快照（与会话同一条链路）
    await waitFor('另一成员收到客户调研记录', async () =>
      (await researchTasks(nodeC)).some((task) => task.id === researchTaskId && task.markdown.includes(researchNeedle)),
    60_000, async () => `C tasks=${JSON.stringify(await researchTasks(nodeC))}`);

    // v2：主体核验结论（verdict，JSON 字符串）随任务行一起跨端。成员造一条带核验结论的完成态记录，
    // 对账补推到中枢；中枢落库后按同一份快照广播给另一成员（hash 投影含 verdict，对不上就会拉这一条）。
    // 断言止于数据库列：verdict 的解析与页面契约属于 research/customerResearch.ts，这里只看同步落库。
    const verdictTaskId = 'e2e-research-verdict';
    const verdictNeedle = `主体核验同步验证-${crypto.randomUUID().slice(0, 8)}`;
    const verdictJson = JSON.stringify({
      mode: 'full',
      status: 'verified',
      method: 'registry',
      fullName: '客户洞察主体核验有限公司',
      webSources: 2,
      kbSources: 1,
      reason: '',
      attempts: ['企查查命中工商全称', '官网核对一致'],
    });
    withDb(nodeB.dataDir, (conn) => {
      const stamp = new Date().toISOString();
      conn.prepare(
        `INSERT INTO customer_research_tasks(id, customer, scope, client, rules, save_requested, session_id, run_id,
                                             report, path, verdict, created_at, updated_at, report_date, time_zone)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        verdictTaskId,
        `客户洞察${verdictNeedle}`,
        'knowledge-web',
        'Codex',
        researchRulesJson(3, 'e2e 工作流'),
        1,
        '',
        '',
        `# 客户洞察\n\n## 调研范围与执行摘要\n\n${verdictNeedle}\n`,
        '',
        verdictJson,
        stamp,
        stamp,
        '2026-10-21',
        'Asia/Hong_Kong',
      );
    });
    const verdictOf = (inst: Instance) =>
      withDb(inst.dataDir, (conn) =>
        (conn.prepare('SELECT verdict FROM customer_research_tasks WHERE id = ?').get(verdictTaskId) as
          | { verdict?: string }
          | undefined)?.verdict
      );
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('中枢收到带主体核验结论的客户调研记录', async () => verdictOf(hub) === verdictJson, 60_000,
      async () => `hub verdict=${JSON.stringify(verdictOf(hub))}`);
    await waitFor('另一成员收到带主体核验结论的客户调研记录', async () => verdictOf(nodeC) === verdictJson, 60_000,
      async () => `C verdict=${JSON.stringify(verdictOf(nodeC))}`);
    // 旧版本任务没有核验结论：列默认空串，跨端后仍是空串（不能被写成字符串 "undefined"）
    assert.equal(
      withDb(hub.dataDir, (conn) =>
        (conn.prepare('SELECT verdict FROM customer_research_tasks WHERE id = ?').get(researchTaskId) as
          | { verdict?: string }
          | undefined)?.verdict
      ),
      '',
      '没有主体核验结论的旧任务跨端后 verdict 为空串',
    );

    // v3：记录删除（墓碑）。删除只把任务行打成墓碑（deleted=1、报告字段清空），知识库里已保存的
    // 报告文档不受影响；墓碑必须跨端传播，且旧的非删除快照不能把它复活（只删记录、不复活记录）。
    const researchRowOf = (inst: Instance, id: string) =>
      withDb(inst.dataDir, (conn) =>
        conn.prepare('SELECT deleted, report, path, verdict, updated_at FROM customer_research_tasks WHERE id = ?')
          .get(id) as
          | { deleted?: number; report?: string; path?: string; verdict?: string; updated_at?: string }
          | undefined
      );
    const verdictUpdatedAt = String(researchRowOf(nodeB, verdictTaskId)?.updated_at || '');
    assert.ok(verdictUpdatedAt, '删除前先记下这条记录的更新时间（用于构造旧快照）');
    // 真实用户路径：成员 B 在客户洞察页点「清除记录」（只删记录；知识库里的报告文档不动）
    const deleteRes = await api(nodeB, 'POST', '/api/customer-research/delete', { taskIds: [verdictTaskId] });
    assert.ok(deleteRes.ok, '成员端清除调研记录');
    assert.equal(((await deleteRes.json()) as { deleted?: number }).deleted, 1);
    assert.equal(researchRowOf(nodeB, verdictTaskId)?.deleted, 1, '删除端立即变成墓碑');
    assert.equal(researchRowOf(nodeB, verdictTaskId)?.report, '', '删除端清空报告正文');
    await waitFor('中枢收到客户调研墓碑', async () => {
      const row = researchRowOf(hub, verdictTaskId);
      return Boolean(row && row.deleted === 1 && row.report === '' && row.verdict === '');
    }, 60_000, async () => `hub row=${JSON.stringify(researchRowOf(hub, verdictTaskId))}`);
    await waitFor('另一成员也收到客户调研墓碑', async () => {
      const row = researchRowOf(nodeC, verdictTaskId);
      return Boolean(row && row.deleted === 1 && row.report === '');
    }, 60_000, async () => `C row=${JSON.stringify(researchRowOf(nodeC, verdictTaskId))}`);
    // 同步层接口对墓碑也要给快照：成员按 op.hash 拉取时就靠它把本端记录删掉
    const tombstoneDetail = (await (await api(hub, 'GET', `/api/sync/research?id=${encodeURIComponent(verdictTaskId)}`)).json()) as {
      snapshot?: { deleted?: number; report?: string };
    };
    assert.equal(tombstoneDetail.snapshot?.deleted, 1, '中枢的 /api/sync/research 对墓碑返回快照');
    assert.equal(tombstoneDetail.snapshot?.report, '');

    // 离线期间删除：成员 C 本端已打成墓碑但推送没发出去（模拟断网），靠对账补推把删除传出去；
    // 少了这一步，中枢与 B 会一直显示这条已删记录（「删除不跨端」比「复活」更常见）。
    const researchDeletedAt = new Date(Date.now() + 120_000).toISOString();
    withDb(nodeC.dataDir, (conn) => {
      conn.prepare("UPDATE customer_research_tasks SET deleted=1, report='', path='', verdict='', updated_at=? WHERE id=?")
        .run(researchDeletedAt, researchTaskId);
    });
    await api(nodeC, 'POST', '/api/sync/reconcile');
    await waitFor('中枢收到离线期间删除的墓碑', async () => researchRowOf(hub, researchTaskId)?.deleted === 1, 60_000,
      async () => `hub row=${JSON.stringify(researchRowOf(hub, researchTaskId))}`);
    await waitFor('成员 B 也收到离线期间删除的墓碑', async () => researchRowOf(nodeB, researchTaskId)?.deleted === 1, 60_000,
      async () => `B row=${JSON.stringify(researchRowOf(nodeB, researchTaskId))}`);

    // 旧的非删除快照（更新时间比墓碑旧）再推给中枢：不能复活墓碑（只删记录、不复活）
    const stalePush = await api(hub, 'POST', '/api/sync/push', {
      node_id: 'node-b-stale',
      kind: 'research',
      target: verdictTaskId,
      research: {
        id: verdictTaskId,
        customer: `客户洞察${verdictNeedle}`,
        scope: 'knowledge-web',
        client: 'Codex',
        rules: researchRulesJson(3, 'e2e 工作流'),
        saveRequested: 1,
        report: `# 客户洞察\n\n## 调研范围与执行摘要\n\n${verdictNeedle}\n`,
        path: '',
        verdict: verdictJson,
        deleted: 0,
        createdAt: verdictUpdatedAt,
        updatedAt: verdictUpdatedAt,
        reportDate: '2026-10-21',
        timeZone: 'Asia/Hong_Kong',
      },
    });
    assert.ok(stalePush.ok, '旧快照推送不应报错（按无变化处理）');
    assert.equal(((await stalePush.json()) as { seq?: number }).seq, 0, '旧快照不产生新 op（没有复活）');
    await waitFor('旧快照没有复活墓碑', async () => researchRowOf(hub, verdictTaskId)?.deleted === 1, 60_000,
      async () => `hub row=${JSON.stringify(researchRowOf(hub, verdictTaskId))}`);
    // 客户洞察页列表只显示未删除记录：删除后各端都看不到这两条记录
    for (const inst of [hub, nodeB, nodeC]) {
      const tasks = await researchTasks(inst);
      assert.ok(!tasks.some((task) => task.id === verdictTaskId), `${inst.name} 客户洞察列表不再显示已删记录（真实删除）`);
      assert.ok(!tasks.some((task) => task.id === researchTaskId), `${inst.name} 客户洞察列表不再显示已删记录（离线删除）`);
    }

    // 反向：中枢保存流程模板（走 preference 管道）→ 两台成员都收到并递增版本
    const rulesNeedle = `模板同步验证-${crypto.randomUUID().slice(0, 8)}`;
    const rulesBeforeB = (await researchState(nodeB)).rules;
    const rulesBeforeC = (await researchState(nodeC)).rules;
    assert.ok((await api(hub, 'PUT', '/api/customer-research/rules', {
      workflow: `${rulesNeedle} 工作流`,
      titles: CUSTOMER_RESEARCH_SECTIONS.map((section) => section.title),
    })).ok);
    for (const [label, inst, before] of [['B', nodeB, rulesBeforeB], ['C', nodeC, rulesBeforeC]] as const) {
      await waitFor(`${label} 收到中枢的客户调研流程模板`, async () => {
        const rules = (await researchState(inst)).rules;
        return rules.workflow.includes(rulesNeedle) && rules.version > before.version;
      }, 60_000);
    }

    // 分类开关：关闭客户洞察后，调研记录与流程模板都不再接收（独立分类，不影响其他内容）
    await flags(nodeC, { customerResearch: false });
    const offNeedle = `关闭客户洞察后的新模板-${crypto.randomUUID().slice(0, 8)}`;
    assert.ok((await api(hub, 'PUT', '/api/customer-research/rules', {
      workflow: `${offNeedle} 工作流`,
      titles: CUSTOMER_RESEARCH_SECTIONS.map((section) => section.title),
    })).ok);
    // 同一份中枢模板，B 照常收到（证明只是 C 关了这个开关）
    await waitFor('B 仍收到新模板', async () => (await researchState(nodeB)).rules.workflow.includes(offNeedle), 60_000);
    await api(nodeC, 'POST', '/api/sync/reconcile');
    await waitFor('C 关闭客户洞察分类后对账结束', async () =>
      !(await (await api(nodeC, 'GET', '/api/sync/status')).json() as any).reconciling, 60_000);
    assert.equal(
      (await researchState(nodeC)).rules.workflow.includes(offNeedle),
      false,
      '关闭客户洞察分类后，中枢的流程模板不应再覆盖本机',
    );
    assert.ok(
      (await researchState(nodeC)).rules.workflow.includes(rulesNeedle),
      '关闭前收到的模板保留在本机（关闭分类只停止同步，不删除本机内容）',
    );
    // 恢复开关，避免影响后续场景
    await flags(nodeC, { customerResearch: true });

    // 独立开关：默认不传布局/设置；开启后双向同步；关掉会跳过实时变更和全量对账。
    const settingsOf = async (inst: Instance) => (await (await api(inst, 'GET', '/api/settings')).json() as any).settings;
    const originalB = await settingsOf(nodeB);
    await api(hub, 'PUT', '/api/settings', { home_layout: '{"version":4,"modules":[]}', name_fixes: '甲=乙', theme: 'dark' });
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('默认关闭的分类仍不接收', async () => !(await (await api(nodeB, 'GET', '/api/sync/status')).json() as any).reconciling);
    assert.equal((await settingsOf(nodeB)).home_layout, originalB.home_layout);
    assert.equal((await settingsOf(nodeB)).name_fixes, originalB.name_fixes);
    await flags(hub, { homeCards: true, settings: true });
    await flags(nodeB, { homeCards: true, settings: true });
    await waitFor('开启后布局与设置补齐', async () => (await settingsOf(nodeB)).name_fixes === '甲=乙' && (await settingsOf(nodeB)).home_layout === '{"version":4,"modules":[]}');
    await api(nodeB, 'PUT', '/api/settings', { name_fixes: '丙=丁', theme: 'light' });
    await waitFor('成员设置推回中枢', async () => (await settingsOf(hub)).name_fixes === '丙=丁' && (await settingsOf(hub)).theme === 'light');
    await flags(nodeB, { settings: false, knowledge: false });
    await api(hub, 'PUT', '/api/settings', { name_fixes: '不接收=远端', home_layout: '{"version":4,"modules":[],"columns":12}' });
    const isolatedPage = await createPage(hub, '分类关闭验证', '这份页面暂不同步');
    await waitFor('主页卡片独立于设置仍接收', async () => (await settingsOf(nodeB)).home_layout.includes('columns'));
    await api(nodeB, 'POST', '/api/sync/reconcile');
    await waitFor('关闭分类对账结束', async () => !(await (await api(nodeB, 'GET', '/api/sync/status')).json() as any).reconciling);
    assert.equal((await settingsOf(nodeB)).name_fixes, '丙=丁');
    assert.equal(await pageContent(nodeB, isolatedPage), null);
    await api(nodeB, 'PUT', '/api/settings', { name_fixes: '本机独立=保留' });
    assert.equal((await settingsOf(hub)).name_fixes, '不接收=远端');
    await flags(nodeB, { settings: true, knowledge: true });
    await waitFor('重新开启补齐知识库并保留较新的本机设置', async () => (await pageContent(nodeB, isolatedPage)) === '这份页面暂不同步' && (await settingsOf(hub)).name_fixes === '本机独立=保留');

    // 专用语音识别（ASR）配置走同一条偏好管道（「设置」分类）：接口地址 / 模型 / **API Key**
    // 都要跨端，状态接口只给 hasKey、任何响应都不出现 Key 明文。这里直接读各自库里的
    // speech_asr_config 验证 Key 原文真的传过去了，而不是只看「已配置」。
    const asrOf = async (inst: Instance) =>
      (await (await api(inst, 'GET', '/api/speech/asr-config')).json()) as any;
    const storedAsr = (inst: Instance): any =>
      withDb(inst.dataDir, (conn) => {
        const row = conn.prepare(`SELECT value FROM settings WHERE key = 'speech_asr_config'`).get() as
          | { value?: string }
          | undefined;
        try { return row?.value ? JSON.parse(row.value) : null; } catch { return null; }
      });
    const hubAsrKey = `sk-e2e-asr-hub-${crypto.randomUUID().slice(0, 8)}`;
    const memberAsrKey = `sk-e2e-asr-member-${crypto.randomUUID().slice(0, 8)}`;
    const asrPut = await api(hub, 'PUT', '/api/speech/asr-config', {
      protocol: 'dashscope-audio',
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen-audio-3.1-asr-flash',
      name: 'E2E 百炼 ASR',
      apiKey: hubAsrKey,
    });
    assert.ok(asrPut.ok, '中枢保存专用 ASR 配置成功');
    const hubAsr = await asrOf(hub);
    assert.equal(hubAsr.config.configured, true);
    assert.equal(hubAsr.config.hasKey, true);
    assert.equal(JSON.stringify(hubAsr).includes(hubAsrKey), false, 'ASR 配置接口不回显 Key');
    await waitFor('成员端收到中枢同步的 ASR 配置（含 Key）', async () => {
      const member = await asrOf(nodeB);
      return member.config.configured === true
        && member.config.model === 'qwen-audio-3.1-asr-flash'
        && member.config.hasKey === true
        && storedAsr(nodeB)?.apiKey === hubAsrKey;
    });
    // 反向：成员换 Key → 中枢收到（接口不回显，直接校验落库原文）
    assert.ok((await api(nodeB, 'PUT', '/api/speech/asr-config', { apiKey: memberAsrKey })).ok);
    await waitFor('中枢收到成员端更新的 ASR Key', async () => {
      const stored = storedAsr(hub);
      return stored?.apiKey === memberAsrKey
        && stored?.model === 'qwen-audio-3.1-asr-flash'
        && stored?.name === 'E2E 百炼 ASR';
    });

    // 内置 Agent 模型配置（preference agent_model_config）跨端互推：
    // 中枢经原生模型接口保存配置 → 触发同步 → 成员端合并入 SQLite；再反向推一次。
    const modelNeedle = `e2e 模型提供商-${crypto.randomUUID().slice(0, 8)}`;
    const hubPut = await api(hub, 'PUT', '/api/agent-console/models/providers/dashscope', {
      displayName: modelNeedle,
      api: 'openai-completions',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-e2e-synced-dashscope',
      models: [{ id: 'qwen3.8-omni-flash', name: 'qwen3.8-omni-flash' }],
    });
    assert.ok(hubPut.ok, '中枢保存 dashscope 模型配置成功');
    const mirrorResponse = await api(hub, 'GET', '/api/settings/video-config');
    assert.ok(mirrorResponse.ok, '中枢读取视频模型状态成功');
    const mirrorBody = (await mirrorResponse.json()) as any;
    assert.equal(mirrorBody.status.provider, 'dashscope');
    assert.equal(mirrorBody.status.configured, true);
    assert.equal(mirrorBody.status.keySource, 'local', '中枢本机已配置 Key');
    assert.equal(JSON.stringify(mirrorBody).includes('sk-e2e-synced-dashscope'), false, '状态接口不得回显 Key');
    await waitFor('成员端收到中枢同步的模型配置与 Key', async () => {
      const res = await api(nodeB, 'GET', '/api/agent-console/models');
      if (!res.ok) return false;
      const body = (await res.json()) as any;
      const ds = (body.customProviders || []).find((p: any) => p.id === 'dashscope');
      return ds?.displayName === modelNeedle && ds?.apiKeyConfigured === true;
    });
    const memberVideo = (await (await api(nodeB, 'GET', '/api/settings/video-config')).json()) as any;
    assert.equal(memberVideo.status.provider, 'dashscope');
    assert.equal(memberVideo.status.configured, true);
    assert.equal(memberVideo.status.hasKey, true);
    assert.equal(memberVideo.status.keySource, 'local', '成员端拿到 Key 并落库后即为本机配置');
    assert.equal(memberVideo.status.keyFromNode, undefined, '本机已有 Key 时不显示来源设备');
    assert.equal(JSON.stringify(memberVideo).includes('sk-e2e-synced-dashscope'), false, '成员端状态接口同样不回显 Key');

    // 反向：成员端新增提供商 → 镜像成偏好 → 中枢收到并合并（保留中枢原有 dashscope）
    const memberMarker = `e2e 成员模型-${crypto.randomUUID().slice(0, 8)}`;
    const memberPut = await api(nodeB, 'PUT', '/api/agent-console/models/providers/member-only', {
      displayName: memberMarker,
      api: 'openai-completions',
      baseURL: 'https://member.example/v1',
      apiKey: 'sk-e2e-member-only',
      models: [{ id: 'member-model', name: 'member-model' }],
    });
    assert.ok(memberPut.ok, '成员端新增模型提供商成功');
    await waitFor('中枢收到成员端镜像的模型配置（并保留自己独有的 provider）', async () => {
      const res = await api(hub, 'GET', '/api/agent-console/models');
      if (!res.ok) return false;
      const body = (await res.json()) as any;
      const list = body.customProviders || [];
      return list.some((p: any) => p.id === 'member-only' && p.displayName === memberMarker)
        && list.some((p: any) => p.id === 'dashscope' && p.displayName === modelNeedle);
    });

    // 提供商级同步开关：A（中枢）取消某模型提供商的同步 → 成员端整个提供商（含模型与 Key）消失，
    // 但保留成员本机 sync:false 的提供商与两端的默认模型；A 重新勾选同步后提供商整体恢复同步。
    const toggleNeedle = `e2e 同步开关-${crypto.randomUUID().slice(0, 8)}`;
    const hubDefaultBefore = ((await (await api(hub, 'GET', '/api/agent-console/models')).json()) as any).default;
    const hubToggleBody = {
      displayName: toggleNeedle,
      api: 'openai-completions',
      baseURL: 'https://toggle.example/v1',
      models: [
        { id: 'toggle-a', name: 'Toggle A' },
        { id: 'toggle-b', name: 'Toggle B' },
      ],
    };
    const hubToggleAdd = await api(hub, 'PUT', '/api/agent-console/models/providers/e2e-toggle', {
      ...hubToggleBody,
      apiKey: 'sk-e2e-toggle',
    });
    assert.ok(hubToggleAdd.ok, '中枢保存同步提供商成功');
    await waitFor('成员端收到中枢 Providers 的整个同步提供商（含两个模型）', async () => {
      const res = await api(nodeB, 'GET', '/api/agent-console/models');
      if (!res.ok) return false;
      const provider = ((await res.json()) as any).customProviders?.find((p: any) => p.id === 'e2e-toggle');
      return provider?.displayName === toggleNeedle && provider?.sync === true
        && provider.models.some((m: any) => m.id === 'toggle-a')
        && provider.models.some((m: any) => m.id === 'toggle-b');
    });

    // 成员端新建一个自己的「不同步」提供商：留在成员本机，不上传中枢。
    const memberLocalMarker = `e2e 成员本机提供商-${crypto.randomUUID().slice(0, 8)}`;
    const memberLocal = await api(nodeB, 'PUT', '/api/agent-console/models/providers/e2e-local', {
      displayName: memberLocalMarker,
      api: 'openai-completions',
      baseURL: 'https://member-local.example/v1',
      apiKey: 'sk-e2e-member-local',
      models: [{ id: 'member-local-model', name: 'Member Local Model' }],
      sync: false,
    });
    assert.ok(memberLocal.ok, '成员端保存本机不同步提供商成功');
    const memberDefaultSaved = await api(nodeB, 'PUT', '/api/agent-console/models/default', {
      provider: 'e2e-toggle',
      model: 'toggle-a',
    });
    assert.ok(memberDefaultSaved.ok, '成员端设置本机默认模型成功');

    const hubToggleOff = await api(hub, 'PUT', '/api/agent-console/models/providers/e2e-toggle', {
      ...hubToggleBody,
      sync: false,
    });
    assert.ok(hubToggleOff.ok, '中枢取消 e2e-toggle 整个提供商的同步成功');
    await waitFor('成员端删除已取消同步的整个提供商，保留自己的本机提供商且默认模型不变', async () => {
      const res = await api(nodeB, 'GET', '/api/agent-console/models');
      if (!res.ok) return false;
      const body = (await res.json()) as any;
      const list = body.customProviders || [];
      const removed = list.find((p: any) => p.id === 'e2e-toggle');
      const local = list.find((p: any) => p.id === 'e2e-local');
      return removed === undefined && local?.sync === false && local?.displayName === memberLocalMarker
        && body.default.provider === 'e2e-toggle' && body.default.model === 'toggle-a';
    });
    const hubAfterOff = ((await (await api(hub, 'GET', '/api/agent-console/models')).json()) as any);
    const hubToggleAfterOff = hubAfterOff.customProviders?.find((p: any) => p.id === 'e2e-toggle');
    assert.equal(hubToggleAfterOff?.sync, false, '中枢本机保留已取消同步的整个提供商');
    assert.deepEqual(hubToggleAfterOff?.models.map((m: any) => m.id), ['toggle-a', 'toggle-b']);
    assert.equal(hubAfterOff.customProviders?.some((p: any) => p.id === 'e2e-local'), false, '成员本机不同步提供商不回流到中枢');
    assert.equal(hubAfterOff.default.provider, hubDefaultBefore.provider, '成员端设置默认模型/取消提供商同步都不改变中枢默认模型提供商');
    assert.equal(hubAfterOff.default.model, hubDefaultBefore.model, '成员端设置默认模型/取消提供商同步都不改变中枢默认模型');

    const hubToggleOn = await api(hub, 'PUT', '/api/agent-console/models/providers/e2e-toggle', {
      ...hubToggleBody,
      sync: true,
    });
    assert.ok(hubToggleOn.ok, '中枢重新勾选 e2e-toggle 提供商同步成功');
    await waitFor('成员端重新收到整个提供商与模型，并继续保留自己的本机不同步提供商与默认模型', async () => {
      const res = await api(nodeB, 'GET', '/api/agent-console/models');
      if (!res.ok) return false;
      const body = (await res.json()) as any;
      const list = body.customProviders || [];
      const restored = list.find((p: any) => p.id === 'e2e-toggle');
      const local = list.find((p: any) => p.id === 'e2e-local');
      return restored?.sync === true
        && restored.models?.some((m: any) => m.id === 'toggle-a')
        && restored.models?.some((m: any) => m.id === 'toggle-b')
        && local?.sync === false
        && body.default.provider === 'e2e-toggle' && body.default.model === 'toggle-a';
    });
    const hubAfterOn = ((await (await api(hub, 'GET', '/api/agent-console/models')).json()) as any);
    assert.equal(hubAfterOn.customProviders?.some((p: any) => p.id === 'e2e-local'), false, '成员本机不同步提供商始终不回流到中枢');
    const finalStatus = await (await api(nodeB, 'GET', '/api/sync/status')).json() as any;
    assert.equal(finalStatus.enabled, true, '只改分类不能误停同步绑定');
  } catch (error) {
    failed = true;
    await cleanup();
    throw error;
  }
  await cleanup();
  // 测试进程内可能有未关干净的 keep-alive socket/worker 句柄导致 runner 挂起：
  // 断言结果已由 ok/not ok 行输出，这里保底退出
  setImmediate(() => process.exit(failed ? 1 : 0));
});
