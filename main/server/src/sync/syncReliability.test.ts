import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-sync-reliability-'));
process.env.DATA_DIR = temp;

let db: any;
let brainDir = '';

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  const config = await import('../config.js');
  config.ensureDirs();
  brainDir = config.BRAIN_DIR;
});

after(() => {
  try { db?.close(); } catch { /* ignore */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

function abs(rel: string): string {
  return path.join(brainDir, rel);
}

test('isTransientBrainPath / syncAllowed 拦截 .sync.tmp 与隐藏路径，不拦截正常文件', async () => {
  const { isTransientBrainPath, atomicTempPath } = await import('../lib/brainPaths.js');
  const { syncAllowed } = await import('./categories.js');

  const junk = '收集箱/S 型加减速算法解析-2.html.1798268439281-4bb2731b-17fb-44bb-806a-cea3ff9627d2.sync.tmp';
  assert.equal(isTransientBrainPath(junk), true);
  assert.equal(isTransientBrainPath('收集箱/.foo.html.123.sync.tmp'), true);
  assert.equal(isTransientBrainPath('Wiki/概念/笔记.md.tmp'), true);
  assert.equal(isTransientBrainPath('收集箱/下载中.pdf.crdownload'), true);
  assert.equal(isTransientBrainPath('收集箱/.对话附件/pic.png'), true);
  assert.equal(isTransientBrainPath('收集箱/S 型加减速算法解析-2.html'), false);
  assert.equal(isTransientBrainPath('Wiki/概念/正常页面.md'), false);

  assert.equal(syncAllowed('file', junk), false);
  assert.equal(syncAllowed('page', 'Wiki/概念/.tmp.md'), false);
  assert.equal(syncAllowed('move', '收集箱/正常.html', junk), false);
  assert.equal(syncAllowed('file', '收集箱/正常.html'), true);

  const tmpPath = atomicTempPath(path.join(brainDir, '收集箱', '测试.html'), '123.sync.tmp');
  assert.ok(path.basename(tmpPath).startsWith('.'), '原子临时文件必须以点开头');
});

test('listInboxItems 过滤 .sync.tmp 残留，且 sweepOrphanSyncTempFiles 启动清扫孤儿文件', async () => {
  const { listInboxItems } = await import('../lib/inboxItems.js');
  const { sweepOrphanSyncTempFiles } = await import('../lib/vault.js');

  fs.mkdirSync(abs('收集箱'), { recursive: true });
  const realRel = '收集箱/正常原件.html';
  const legacyTmpRel = '收集箱/正常原件.html.1798268439281-uuid.sync.tmp';
  const dotTmpRel = '收集箱/.正常原件.html.1798268439281-uuid.sync.tmp';
  fs.writeFileSync(abs(realRel), '<html>ok</html>');
  fs.writeFileSync(abs(legacyTmpRel), 'half-written');
  fs.writeFileSync(abs(dotTmpRel), 'half-written-dot');

  const listing = listInboxItems();
  const paths = listing.items.map((item) => item.path);
  assert.ok(paths.includes(realRel), '正式收集箱文件必须可见');
  assert.ok(!paths.includes(legacyTmpRel), '残留 .sync.tmp 不得显示为收集箱未提炼条目');
  assert.ok(!paths.includes(dotTmpRel), '点前缀 .sync.tmp 不得显示为收集箱条目');

  const removed = sweepOrphanSyncTempFiles(brainDir);
  assert.equal(removed, 2, '启动清扫应删除全部遗留的 *.sync.tmp');
  assert.equal(fs.existsSync(abs(realRel)), true, '正式文件不得被误删');
  assert.equal(fs.existsSync(abs(legacyTmpRel)), false);
  assert.equal(fs.existsSync(abs(dotTmpRel)), false);
});

test('receiveFileStream：同内容上传去重跳过、旧 mtime 拒绝覆盖中枢新文件、新 mtime 正常更新', async () => {
  const { receiveFileStream } = await import('./hub.js');

  const rel = '收集箱/同步去重测试.bin';
  const contentV1 = Buffer.from('version-1-payload');
  const t1 = Date.now() - 10_000;
  const first = await receiveFileStream(rel, Readable.from([contentV1]), { clientMtime: t1 });
  assert.equal(first.status, 'saved');
  const mtimeAfterFirst = fs.statSync(abs(rel)).mtimeMs;

  // 逐字节相同重推：应判为 unchanged，且不改磁盘 mtime
  const dup = await receiveFileStream(rel, Readable.from([contentV1]), { clientMtime: Date.now() });
  assert.equal(dup.status, 'unchanged');
  assert.equal(fs.statSync(abs(rel)).mtimeMs, mtimeAfterFirst);

  // 客户端推送更旧的改动（mtime < hub mtime）：应判为 stale，保留中枢内容
  const contentOld = Buffer.from('older-stale-payload');
  const stale = await receiveFileStream(rel, Readable.from([contentOld]), { clientMtime: t1 - 5_000 });
  assert.equal(stale.status, 'stale');
  assert.deepEqual(fs.readFileSync(abs(rel)), contentV1);

  // 客户端推送更新的改动（mtime > hub mtime）：应正常落盘
  const contentV2 = Buffer.from('newer-v2-payload');
  const t2 = Date.now() - 1_000;
  const saved = await receiveFileStream(rel, Readable.from([contentV2]), { clientMtime: t2 });
  assert.equal(saved.status, 'saved');
  assert.deepEqual(fs.readFileSync(abs(rel)), contentV2);
});

test('applyPush 相同页面正文重推直接去重（seq=0、不广播），且 markPageDeleted 刷新删除时刻防复活', async () => {
  const { applyPush, addNodeSubscriber } = await import('./hub.js');
  const { markPageDeleted } = await import('../lib/vault.js');

  const received: any[] = [];
  const unsub = addNodeSubscriber({
    peerId: 'observer-peer',
    send: (_ev, data) => received.push(data),
  });
  try {
    const rel = 'Wiki/概念/去重与防复活.md';
    const raw = '---\nid: test-dedup-page\n标题: 去重与防复活\n创建日期: 2026-12-28T00:00:00.000Z\n---\n\n正文内容\n';
    const r1 = applyPush({ node_id: 'p1', kind: 'page', target: rel, base_revision: 0, content: raw }, 'p1');
    assert.ok(r1.seq > 0);
    assert.equal(received.length, 1);

    // 用规范化后的最终正文与最新 revision 再推一次：必须去重（seq=0，不广播）
    const r2 = applyPush(
      { node_id: 'p1', kind: 'page', target: rel, base_revision: r1.revision, content: r1.content },
      'p1',
    );
    assert.equal(r2.seq, 0);
    assert.equal(r2.revision, r1.revision);
    assert.equal(received.length, 1, '逐字节相同的重推不应广播风暴');

    // 把 pages.updated_at 拨回过去，再 markPageDeleted：deletedAt 必须刷新为当前时刻，挡住离线旧稿复活
    const oldTime = '2026-01-01T00:00:00.000Z';
    db.prepare(`UPDATE pages SET updated_at = ? WHERE path = ?`).run(oldTime, rel);
    markPageDeleted(rel);
    fs.rmSync(abs(rel), { force: true });

    const offlineEditMtime = Date.now() - 60_000; // 晚于 oldTime，但早于刚才的 markPageDeleted
    const r3 = applyPush(
      { node_id: 'p2', kind: 'page', target: rel, base_revision: r1.revision, content: `${r1.content}\n离线旧改`, mtime: offlineEditMtime },
      'p2',
    );
    assert.equal(r3.deleted, true, '早于真实删除时刻的离线旧稿不得复活已删页面');
  } finally {
    unsub();
  }
});
