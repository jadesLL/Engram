import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-update-state-'));
process.env.DATA_DIR = temp;

const state = await import('./updateState.js');
const recovery = await import('./updateRecovery.js');

after(() => {
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
});

function reset(): void {
  fs.rmSync(state.UPDATE_STATE_FILE, { force: true });
  fs.rmSync(state.UPDATE_RESULT_FILE, { force: true });
  state.reloadUpdateState();
}

function readDisk() {
  return state.readUpdateStateFile(state.UPDATE_STATE_FILE);
}

test('begin/patch/finish：状态落盘、日志截断、上次成功时间持久化', async () => {
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  reset();
  const job = state.beginUpdateJob({
    fromVersion: '1.5.27',
    fromCommit: 'aaa1111',
    targetTag: '1.5.28',
    targetRef: 'registry/engram:1.5.28',
    targetVersion: '1.5.28',
  });
  assert.ok(job.jobId);
  assert.equal(state.isUpdateInProgress(), true);

  state.patchUpdateJob({ phase: 'pulling', percent: 33, step: '正在拉取镜像 33%', log: '开始拉取镜像…' });
  state.patchUpdateJob({ percent: 55, step: '正在拉取镜像 55%', log: '镜像拉取完成' });
  // 非阶段变化走节流落盘（~150ms），等一拍再读磁盘
  await delay(220);
  let disk = readDisk();
  assert.equal(disk.current?.phase, 'pulling');
  assert.equal(disk.current?.percent, 55);
  assert.deepEqual(disk.current?.logs, ['开始拉取镜像…', '镜像拉取完成']);
  assert.equal(disk.current?.targetVersion, '1.5.28');

  // 日志最多保留 40 条
  for (let i = 0; i < 60; i++) state.patchUpdateJob({ log: `line ${i}` });
  await delay(220);
  disk = readDisk();
  assert.equal(disk.current?.logs?.length, 40);
  assert.equal(disk.current?.logs?.[39], 'line 59');

  const done = state.finishUpdateJob({
    ok: true,
    toVersion: '1.5.28',
    toCommit: 'bbb2222',
  });
  assert.equal(done?.phase, 'success');
  assert.equal(state.isUpdateInProgress(), false);
  disk = readDisk();
  assert.equal(disk.current?.phase, 'success');
  assert.equal(disk.lastResult?.ok, true);
  assert.equal(disk.lastResult?.fromVersion, '1.5.27');
  assert.equal(disk.lastResult?.toVersion, '1.5.28');
  assert.equal(disk.lastSuccess?.toVersion, '1.5.28');
  assert.equal(disk.lastSuccess?.toCommit, 'bbb2222');
  assert.equal(typeof disk.lastSuccess?.at, 'number');
  assert.ok((disk.lastSuccess?.at || 0) > 0);
});

test('失败保留上次成功时间，只更新上次结果并标记回滚', () => {
  reset();
  const first = state.beginUpdateJob({ fromVersion: '1.5.27', fromCommit: 'aaa', targetTag: '1.5.28' });
  state.finishUpdateJob({ ok: true, toVersion: '1.5.28', toCommit: 'bbb' });
  const savedSuccess = readDisk().lastSuccess?.at;

  const second = state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'bbb', targetTag: '1.5.29' });
  assert.notEqual(first.jobId, second.jobId);
  state.finishUpdateJob({
    ok: false,
    error: '新版本未通过健康检查，已自动回滚到原版本',
    rolledBack: true,
    toVersion: '1.5.28',
    toCommit: 'bbb',
  });
  const disk = readDisk();
  assert.equal(disk.current?.phase, 'failed');
  assert.equal(disk.current?.rolledBack, true);
  assert.equal(disk.lastResult?.ok, false);
  assert.match(String(disk.lastResult?.error), /健康检查/);
  assert.equal(disk.lastResult?.rolledBack, true);
  assert.equal(disk.lastSuccess?.at, savedSuccess, '失败不得覆盖上次成功时间');
});

test('公开状态快照：busy 反映进行中，进行中时返回内存最新进度', () => {
  reset();
  state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa', targetTag: 'main' });
  state.patchUpdateJob({ phase: 'pulling', percent: 42, step: '正在拉取镜像 42%' });
  const snapshot = state.getPublicUpdateStatus();
  assert.equal(snapshot.busy, true);
  assert.equal(snapshot.current?.percent, 42);
  assert.equal(snapshot.current?.step, '正在拉取镜像 42%');
});

test('启动恢复：无结果文件且进行中 → 接管为 verifying 并保持拦截', () => {
  reset();
  const job = state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa', targetTag: '1.5.29', targetVersion: '1.5.29' });
  state.patchUpdateJob({ phase: 'switching', percent: 80, step: '正在切换容器，服务即将重启…' });

  recovery.initUpdateRecovery();
  const snap = state.getPublicUpdateStatus();
  assert.equal(snap.busy, true);
  assert.equal(snap.current?.jobId, job.jobId);
  assert.equal(snap.current?.phase, 'verifying');
  assert.ok((snap.current?.percent || 0) >= 92);
  assert.match(String(snap.current?.step), /确认|就绪/);
  assert.equal(readDisk().current?.phase, 'verifying');
});

test('启动恢复：switcher 结果文件 success → 结算成功并写入上次成功时间', () => {
  reset();
  const prevVersion = process.env.ENGRAM_APP_VERSION;
  const prevSha = process.env.ENGRAM_GIT_SHA;
  process.env.ENGRAM_APP_VERSION = '1.5.29';
  process.env.ENGRAM_GIT_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  try {
    const job = state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa1111', targetTag: '1.5.29', targetVersion: '1.5.29' });
    state.patchUpdateJob({ phase: 'switching', percent: 80 });
    fs.writeFileSync(state.UPDATE_RESULT_FILE, JSON.stringify({ jobId: job.jobId, ok: true, at: Date.now() }), 'utf8');

    recovery.initUpdateRecovery();
    const snap = state.getPublicUpdateStatus();
    assert.equal(snap.busy, false);
    assert.equal(snap.current?.phase, 'success');
    assert.equal(snap.lastSuccess?.toVersion, '1.5.29');
    assert.equal(snap.lastSuccess?.toCommit, 'abcdef0');
    assert.equal(snap.lastSuccess?.fromVersion, '1.5.28');
    assert.equal(snap.current?.percent, 100);
  } finally {
    if (prevVersion === undefined) delete process.env.ENGRAM_APP_VERSION;
    else process.env.ENGRAM_APP_VERSION = prevVersion;
    if (prevSha === undefined) delete process.env.ENGRAM_GIT_SHA;
    else process.env.ENGRAM_GIT_SHA = prevSha;
  }
});

test('启动恢复：switcher 结果文件 failure → 结算失败并标记回滚（即使先前已自行确认成功）', () => {
  reset();
  const job = state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa1111', targetTag: '1.5.29', targetVersion: '1.5.29' });
  // 模拟新容器先自行确认成功（lastSuccess 已写入），随后健康检查失败被回滚
  state.finishUpdateJob({ ok: true, toVersion: '1.5.29', toCommit: 'bbb2222' });
  fs.writeFileSync(
    state.UPDATE_RESULT_FILE,
    JSON.stringify({ jobId: job.jobId, ok: false, error: '新版本未通过健康检查，已自动回滚到原版本', at: Date.now() }),
    'utf8',
  );

  recovery.initUpdateRecovery();
  const snap = state.getPublicUpdateStatus();
  assert.equal(snap.busy, false);
  assert.equal(snap.current?.phase, 'failed');
  assert.equal(snap.current?.rolledBack, true);
  assert.equal(snap.lastResult?.ok, false);
  assert.match(String(snap.lastResult?.error), /健康检查/);
});

test('结果文件 jobId 不匹配时忽略（旧任务残留不影响新任务）', () => {
  reset();
  const job = state.beginUpdateJob({ fromVersion: '1.5.28', fromCommit: 'aaa', targetTag: '1.5.29' });
  fs.writeFileSync(state.UPDATE_RESULT_FILE, JSON.stringify({ jobId: 'other-job', ok: true }), 'utf8');
  recovery.initUpdateRecovery();
  const snap = state.getPublicUpdateStatus();
  assert.equal(snap.busy, true);
  assert.equal(snap.current?.jobId, job.jobId);
  assert.equal(snap.current?.phase, 'verifying');
});
