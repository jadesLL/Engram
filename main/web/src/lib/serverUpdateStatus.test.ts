import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isActiveServerUpdatePhase,
  terminalResultOf,
  resultDismissKey,
  isFreshResult,
  shortUpdateCommit,
  versionIdentityText,
  formatUpdateTime,
  jobPercent,
  jobStepText,
  jobTargetText,
  visibleVersionItems,
  UPDATE_RESULT_SHOW_WINDOW_MS,
  type ServerUpdateStatusPayload,
} from './serverUpdateStatus.ts';

const activeJob = (over: Record<string, unknown> = {}) => ({
  jobId: 'job-1',
  phase: 'pulling' as const,
  percent: 42,
  step: '正在拉取镜像 42%',
  logs: ['开始拉取镜像…'],
  fromVersion: '1.5.28',
  fromCommit: 'aaa1111',
  targetTag: '1.5.29',
  targetVersion: '1.5.29',
  startedAt: 1000,
  updatedAt: 2000,
  ...over,
});

test('进行中阶段判断覆盖全部活动阶段，终态不算进行中', () => {
  for (const p of ['preparing', 'pulling', 'creating', 'switching', 'verifying']) {
    assert.equal(isActiveServerUpdatePhase(p), true, p);
  }
  for (const p of ['idle', 'success', 'failed', '', null, undefined]) {
    assert.equal(isActiveServerUpdatePhase(p), false, String(p));
  }
});

test('terminalResultOf：当前任务失败/成功与 lastResult 对齐，缺字段时从当前任务补齐', () => {
  const payload: ServerUpdateStatusPayload = {
    current: activeJob({ phase: 'failed', finishedAt: 5000, error: '健康检查失败', rolledBack: true, percent: 80 }),
    lastResult: {
      ok: false,
      at: 5000,
      jobId: 'job-1',
      fromVersion: '1.5.28',
      fromCommit: 'aaa1111',
      toVersion: '1.5.28',
      toCommit: 'aaa1111',
      targetTag: '1.5.29',
      targetVersion: '1.5.29',
      error: '健康检查失败',
      rolledBack: true,
    },
    lastSuccess: null,
  };
  const r = terminalResultOf(payload);
  assert.equal(r?.ok, false);
  assert.equal(r?.jobId, 'job-1');
  assert.equal(r?.rolledBack, true);
  assert.equal(r?.error, '健康检查失败');
  assert.equal(r?.at, 5000);
  assert.equal(r?.fromVersion, '1.5.28');

  // current 仍是旧 job 的失败态、lastResult 已是新任务成功：以 current 为准（lastResult jobId 不匹配）
  const newer: ServerUpdateStatusPayload = {
    current: activeJob({ jobId: 'job-2', phase: 'success', finishedAt: 6000 }),
    lastResult: {
      ok: true,
      at: 6000,
      jobId: 'job-2',
      fromVersion: '1.5.28',
      fromCommit: 'aaa1111',
      toVersion: '1.5.29',
      toCommit: 'bbb2222',
      targetTag: '1.5.29',
    },
  };
  const r2 = terminalResultOf(newer);
  assert.equal(r2?.ok, true);
  assert.equal(r2?.toVersion, '1.5.29');
  assert.equal(r2?.toCommit, 'bbb2222');
});

test('terminalResultOf：进行中任务不返回结果，空闲但留有 lastResult 时返回历史结果', () => {
  assert.equal(terminalResultOf({ current: activeJob() }), null);
  assert.equal(terminalResultOf(null), null);
  const lastHistory: ServerUpdateStatusPayload = {
    current: activeJob({ phase: 'success', finishedAt: 9000 }),
    lastResult: {
      ok: true,
      at: 9000,
      jobId: 'job-old',
      fromVersion: '1.5.27',
      fromCommit: 'ccc',
      toVersion: '1.5.28',
      toCommit: 'ddd',
      targetTag: '1.5.28',
    },
  };
  const r = terminalResultOf(lastHistory);
  assert.equal(r?.ok, true);
});

test('结果忽略键：同一次任务从成功改判失败时键不同（回滚仍会提示）', () => {
  assert.equal(resultDismissKey({ jobId: 'j1', ok: true }), 'j1:ok');
  assert.equal(resultDismissKey({ jobId: 'j1', ok: false }), 'j1:fail');
  assert.notEqual(resultDismissKey({ jobId: 'j1', ok: true }), resultDismissKey({ jobId: 'j1', ok: false }));
});

test('结果新鲜窗口：旧结果不自动弹，未来时间容错，边界内有效', () => {
  const now = 1_000_000_000;
  assert.equal(isFreshResult({ at: now - 1000 }, now), true);
  assert.equal(isFreshResult({ at: now - UPDATE_RESULT_SHOW_WINDOW_MS + 1 }, now), true);
  assert.equal(isFreshResult({ at: now - UPDATE_RESULT_SHOW_WINDOW_MS - 1 }, now), false);
  assert.equal(isFreshResult({ at: 0 }, now), false);
  assert.equal(isFreshResult(null, now), false);
  // 客户端时钟略慢于服务端：60 秒内视为新鲜
  assert.equal(isFreshResult({ at: now + 30_000 }, now), true);
});

test('版本/提交号展示文案统一：v 前缀、短提交号、缺省 —', () => {
  assert.equal(shortUpdateCommit('abcdef0123456789'), 'abcdef0');
  assert.equal(shortUpdateCommit(''), '');
  assert.equal(versionIdentityText('1.5.28', 'abcdef0123'), 'v1.5.28 · abcdef0');
  assert.equal(versionIdentityText('v1.5.28', ''), 'v1.5.28');
  assert.equal(versionIdentityText('', 'abcdef0123'), 'abcdef0');
  assert.equal(versionIdentityText('', ''), '—');
});

test('时间格式与进度辅助：本地时间非空、百分比钳制、步骤/目标回退文案', () => {
  assert.equal(formatUpdateTime(0), '—');
  assert.equal(formatUpdateTime(null), '—');
  assert.notEqual(formatUpdateTime(1_700_000_000_000), '—');
  assert.equal(jobPercent({ percent: 42.6 }), 43);
  assert.equal(jobPercent({ percent: -5 }), 0);
  assert.equal(jobPercent({ percent: 999 }), 100);
  assert.equal(jobPercent({ percent: null }), null);
  assert.equal(jobPercent(null), null);

  assert.equal(jobStepText({ phase: 'pulling', step: '正在拉取镜像 42%' }), '正在拉取镜像 42%');
  assert.equal(jobStepText({ phase: 'verifying' }), '新版本已启动，正在确认服务就绪…');
  assert.equal(jobStepText(null), '');

  assert.equal(jobTargetText({ targetVersion: '1.5.29' }), 'v1.5.29');
  assert.equal(jobTargetText({ targetTag: 'latest' }), '最新正式版（latest）');
  assert.equal(jobTargetText({ targetTag: 'main' }), '主分支滚动版（main）');
  assert.equal(jobTargetText({ targetTag: '1.5.27' }), '1.5.27');
  assert.equal(jobTargetText(null), '');
});

test('版本展示只保留最新版本与当前运行版本，历史版本不再显示', () => {
  const all = [
    { tag: 'v1.5.30', version: '1.5.30', imageTag: '1.5.30', isLatest: true, isCurrent: false },
    { tag: 'v1.5.29', version: '1.5.29', imageTag: '1.5.29', isLatest: false, isCurrent: false },
    { tag: 'v1.5.28', version: '1.5.28', imageTag: '1.5.28', isLatest: false, isCurrent: true },
    { tag: 'v1.5.27', version: '1.5.27', imageTag: '1.5.27', isLatest: false, isCurrent: false },
  ];
  const visible = visibleVersionItems(all);
  assert.deepEqual(visible.map((v) => v.version), ['1.5.30', '1.5.28']);
  // 当前已是最新：只保留一行
  const same = all.filter((v) => v.version === '1.5.30').map((v) => ({ ...v, isCurrent: true }));
  assert.deepEqual(visibleVersionItems(same).map((v) => v.version), ['1.5.30']);
  // 没有任何标记时退回第一项，避免空列表
  assert.deepEqual(visibleVersionItems([{ tag: 'v1.2.0', version: '1.2.0', imageTag: '1.2.0' }]).map((v) => v.version), ['1.2.0']);
  assert.deepEqual(visibleVersionItems([]), []);
});
