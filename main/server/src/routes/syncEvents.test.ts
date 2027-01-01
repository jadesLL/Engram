import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-sync-events-'));
process.env.DATA_DIR = temp;
let app: ReturnType<typeof Fastify>, base: string;
let hub: typeof import('../sync/hub.js');
const memberToken = `lsync_${'b'.repeat(48)}`;
before(async () => {
  const mod = await import('../lib/db.js'); mod.migrate();
  (await import('../config.js')).ensureDirs();
  hub = await import('../sync/hub.js');
  (await import('../sync/store.js')).createPeer('重连验收成员', memberToken);
  app = Fastify();
  await app.register(jwt, { secret: 'sync-events-route-fixture' });
  await app.register((await import('./sync.js')).syncRoutes);
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});
after(async () => {
  await app.close();
  (await import('../lib/db.js')).db.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

test('订阅接续补拉游标：空档内的页面和随后的实时页面均按顺序到达', async () => {
  const headers = { authorization: `Bearer ${memberToken}` };
  const changes = await (await fetch(`${base}/api/sync/changes?since=0`, { headers })).json() as { ops: Array<{seq:number}> };
  const since = changes.ops.at(-1)?.seq || 0;
  // 明确让这条提交发生在补拉已经结束、订阅尚未建立的空档中。
  const first = await hub.applyPush({ node_id: 'hub', kind: 'page', target: 'Wiki/概念/交接空档.md', content: '订阅建立前的内容', base_revision: 0 }, 'hub');
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 3000);
  const response = await fetch(`${base}/api/sync/events?node_id=fixture&since=${since}`, { headers, signal: abort.signal });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffer = '';
  async function nextOp() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
      } else {
        const part = await reader.read();
        assert.equal(part.done, false, '事件流不应提前结束');
        buffer += decoder.decode(part.value, { stream: true });
      }
    }
  }
  try {
    const replay = await nextOp();
    assert.equal(replay.seq, first.seq);
    assert.match(replay.content, /订阅建立前的内容$/m);
    const second = await hub.applyPush({ node_id: 'hub', kind: 'page', target: 'Wiki/概念/交接空档.md', content: '订阅建立后的内容', base_revision: first.revision }, 'hub');
    const live = await nextOp();
    assert.equal(live.seq, second.seq);
    assert.match(live.content, /订阅建立后的内容$/m);
  } finally {
    clearTimeout(timeout); abort.abort(); await reader.cancel().catch(() => {});
  }
});

test('无效游标在建立 SSE 前拒绝', async () => {
  const res = await fetch(`${base}/api/sync/events?since=-1`, { headers: { authorization: `Bearer ${memberToken}` } });
  try { assert.equal(res.status, 400); }
  finally { await res.body?.cancel(); }
});

test('协议协商：hub-info 暴露协议/能力，未知同步类型返回结构化 400 code', async () => {
  const headers = { authorization: `Bearer ${memberToken}` };
  const infoRes = await fetch(`${base}/api/sync/hub-info`, { headers });
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json() as { protocol: number; supportedKinds: string[]; version: string; commit: string };
  assert.equal(info.protocol, 2);
  assert.ok(info.supportedKinds.includes('session'));
  assert.equal(typeof info.version, 'string');
  assert.equal(typeof info.commit, 'string');

  const badRes = await fetch(`${base}/api/sync/push`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'fixture', kind: 'future-kind', target: 'x' }),
  });
  assert.equal(badRes.status, 400);
  const bad = await badRes.json() as { code?: string; kind?: string; error?: string };
  assert.equal(bad.code, 'hub-unsupported-kind');
  assert.equal(bad.kind, 'future-kind');
  assert.match(String(bad.error), /未知同步类型/);
});

test('协议协商：按对端声明的 kinds 过滤补拉/实时广播，并记录成员协议能力', async () => {
  const store = await import('../sync/store.js');
  const categories = await import('../sync/categories.js');
  const headers = { authorization: `Bearer ${memberToken}` };
  categories.saveSyncCategories({ settings: true });
  const snap = await (await fetch(`${base}/api/sync/snapshot`, { headers })).json() as { cursor: number };
  const baseCursor = Number(snap.cursor || 0);

  // 一个 preference（不在 kinds=page 声明内）、一个 page
  const pref = hub.commitLocalChange('preference', 'theme');
  const prefSeq = Number(pref.seq);
  const page = await hub.applyPush({
    node_id: 'hub', kind: 'page', target: 'Wiki/概念/协议过滤测试.md', content: '协议过滤测试内容', base_revision: 0,
  }, 'hub');
  const pageSeq = Number(page.seq);

  // 旧成员（不带 protocol/kinds）：按协议 1 基线仍收到既有全部类型（含 preference）。
  // 必须在显式协议请求之前测——成员表一旦记录协议 2/kinds=page，后续不带参数的请求会按记录过滤。
  const legacyRes = await (await fetch(`${base}/api/sync/changes?since=${baseCursor}`, { headers })).json() as {
    ops: Array<{ kind: string; seq: number }>;
  };
  const legacyKinds = legacyRes.ops.map((op) => op.kind);
  assert.ok(legacyKinds.includes('preference'));
  assert.ok(legacyKinds.includes('page'));

  // 新成员声明 kinds=page：changes 只回 page，游标仍越过被过滤的 preference，hasMore 语义可判断
  const filtered = await (await fetch(`${base}/api/sync/changes?since=${baseCursor}&protocol=2&kinds=page`, { headers })).json() as {
    ops: Array<{ kind: string; seq: number }>; cursor: number; hasMore: boolean; protocol: number;
  };
  assert.deepEqual(filtered.ops.map((op) => op.kind), ['page']);
  assert.equal(filtered.protocol, 2);
  assert.ok(filtered.cursor >= prefSeq, '游标必须越过被能力过滤的 op，否则会反复重放');
  assert.equal(filtered.hasMore, false);

  // SSE 握手：上报 protocol=2&kinds=page；成员表记录对端协议/类型
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 4000);
  const response = await fetch(`${base}/api/sync/events?node_id=fixture-filter&since=${Math.max(prefSeq, pageSeq)}&protocol=2&kinds=page`, { headers, signal: abort.signal });
  assert.equal(response.status, 200);
  const peer = store.listPeers().find((item) => item.token === memberToken);
  assert.equal(Number(peer?.protocol), 2);
  assert.equal(String(peer?.supported_kinds), 'page');

  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffer = '';
  async function nextData() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6)) as { kind?: string; seq?: number; cursor?: number };
      } else {
        const part = await reader.read();
        assert.equal(part.done, false, '事件流不应提前结束');
        buffer += decoder.decode(part.value, { stream: true });
      }
    }
  }
  try {
    // 实时广播：preference 不该发给 kinds=page 的成员；随后 page 必须到达，证明连接仍在正常工作
    const pref2 = hub.commitLocalChange('preference', 'theme');
    const page2 = await hub.applyPush({
      node_id: 'hub', kind: 'page', target: 'Wiki/概念/协议过滤测试.md', content: '协议过滤测试内容 2', base_revision: Number(page.revision || 0),
    }, 'hub');
    const received: Array<{ kind?: string; seq?: number }> = [];
    for (;;) {
      const frame = await nextData();
      if (frame.kind === 'page' && Number(frame.seq) === Number(page2.seq)) break;
      received.push(frame);
    }
    assert.equal(received.some((frame) => Number(frame.seq) === Number(pref2.seq) || frame.kind === 'preference'), false, '不支持的类型不应广播给旧/窄能力成员');
  } finally {
    clearTimeout(timeout); abort.abort(); await reader.cancel().catch(() => {});
  }
});
