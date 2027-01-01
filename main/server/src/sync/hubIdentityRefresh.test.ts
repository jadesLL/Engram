import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/**
 * 中枢升级换容器导致 SSE 断流重连时：本端缓存的 hub 身份必须在重连前刷新，不能被 15 秒节流跳过。
 *
 * 旧实现 bug：runLoop 里 `refreshHubInfo()` 有 15 秒节流；SSE 刚断开（比如升级后几秒就重连）时
 * `refreshHubInfo()` 因为「15 秒内刚拉过」直接 return，随后 `consumeStream` 连上新中枢后长时间不再执行，
 * 导致 `sync/status.hub` 一直停在旧提交号（界面显示旧「中枢落后/版本不一致」）。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-hub-identity-refresh-'));
process.env.DATA_DIR = temp;

const TOKEN = `lsync_${'t'.repeat(24)}`;

let server: http.Server;
let db: any;
let clientMod: typeof import('./client.js');
const sim = {
  hubCommit: 'aaaaaaa',
  sseCount: 0,
  commitSeenOnSseOpen: [] as string[],
};
const sseSockets = new Set<import('node:net').Socket>();

let readLocalHubCommit = (): string => '';

async function waitUntil(cond: () => boolean, timeoutMs = 8000, label = ''): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('timeout: ' + label);
}

before(async () => {
  const dbMod = await import('../lib/db.js');
  db = dbMod.db;
  dbMod.migrate();
  dbMod.setSetting('sync_role', 'member');
  dbMod.setSetting('sync_enabled', '1');
  dbMod.setSetting('sync_hub_token', TOKEN);

  server = http.createServer((req, res) => {
    const pathname = (req.url || '').split('?')[0];
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (pathname === '/api/sync/announce') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, lan: [] }));
      return;
    }
    if (pathname === '/api/sync/hub-info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '1.5.28',
        commit: sim.hubCommit,
        protocol: 2,
        supportedKinds: ['page', 'file', 'delete', 'move', 'session', 'board', 'preference', 'research'],
      }));
      return;
    }
    if (pathname === '/api/sync/changes') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ops: [], cursor: 0, hasMore: false }));
      return;
    }
    if (pathname === '/api/sync/events') {
      sim.sseCount += 1;
      sim.commitSeenOnSseOpen.push(readLocalHubCommit());
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseSockets.add(req.socket);
      req.socket.on('close', () => sseSockets.delete(req.socket));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, results: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr !== 'object') throw new Error('fake hub listen failed');
  dbMod.setSetting('sync_hub_url', `http://127.0.0.1:${addr.port}`);

  clientMod = await import('./client.js');
  readLocalHubCommit = () => clientMod.clientStatus().hub?.commit || '';
});

after(async () => {
  try { await clientMod?.stopClientAndWait(); } catch { /* ignore */ }
  for (const s of [...sseSockets]) { try { s.destroy(); } catch { /* ignore */ } }
  (server as any).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

test('refreshHubInfoNow 忽略 15 秒节流；SSE 断流重连前必定刷新到中枢新提交号', async () => {
  clientMod.startClient();
  await waitUntil(() => sim.sseCount >= 1 && readLocalHubCommit() === 'aaaaaaa', 10000, 'initial hub identity & SSE');
  assert.equal(readLocalHubCommit(), 'aaaaaaa');

  // 1) 刚拉完 hub-info 不到 15 秒：立即强制重探仍应生效
  sim.hubCommit = 'bbbbbbb';
  await clientMod.refreshHubInfoNow();
  assert.equal(readLocalHubCommit(), 'bbbbbbb', 'refreshHubInfoNow 必须忽略 15 秒节流立即拉取最新身份');

  // 2) 15 秒节流窗口内中枢再升级（新提交 ccccccc），SSE 被断开触发立即重连：
  //    第二条 SSE 到达中枢的那一刻，本端已经重探过 hub-info，不能再把旧 bbbbbbb 留在新连接上
  sim.hubCommit = 'ccccccc';
  for (const s of [...sseSockets]) s.destroy();
  await waitUntil(() => sim.sseCount >= 2, 10000, 'SSE reconnect');
  assert.equal(
    sim.commitSeenOnSseOpen[1],
    'ccccccc',
    '断流重连前必须重探 hub-info（旧代码被 15 秒节流跳过会把旧提交号留 5 分钟）',
  );
  assert.equal(readLocalHubCommit(), 'ccccccc');
  assert.match(
    fs.readFileSync(new URL('./client.ts', import.meta.url), 'utf8'),
    /const HUB_INFO_REFRESH_MS = 60_000;/,
    '定时兜底重探周期应保持 60 秒',
  );
});
