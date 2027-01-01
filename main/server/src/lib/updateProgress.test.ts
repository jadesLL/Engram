import test from 'node:test';
import assert from 'node:assert/strict';
import { createPullProgressTracker } from './updateProgress.js';

test('拉取进度：按层字节加权推进，起止在 10–60 区间', () => {
  const tracker = createPullProgressTracker({ start: 10, end: 60 });
  const first = tracker.onEvent({ id: 'layer1', status: 'Pulling fs layer' });
  assert.ok(first);
  assert.match(String(first?.log), /开始拉取镜像/);
  assert.equal(first?.percent, 10);

  const mid = tracker.onEvent({ id: 'layer1', status: 'Downloading', progressDetail: { current: 50, total: 100 } });
  assert.ok((mid?.percent || 0) > 10 && (mid?.percent || 0) < 60);
  assert.match(String(mid?.step), /正在.*镜像/);

  const half = tracker.snapshot().percent;
  const later = tracker.onEvent({ id: 'layer1', status: 'Downloading', progressDetail: { current: 100, total: 100 } });
  assert.ok(later && later.percent >= half);

  const done1 = tracker.onEvent({ id: 'layer1', status: 'Pull complete' });
  assert.equal(done1?.percent, 60);
  assert.match(String(done1?.log), /镜像拉取完成/);
});

test('拉取进度：多层按完成比例推进，重复事件也不会倒退', () => {
  const tracker = createPullProgressTracker({ start: 10, end: 60 });
  tracker.onEvent({ id: 'a', status: 'Downloading', progressDetail: { current: 10, total: 20 } });
  tracker.onEvent({ id: 'b', status: 'Downloading', progressDetail: { current: 0, total: 20 } });
  const p1 = tracker.snapshot().percent;
  tracker.onEvent({ id: 'a', status: 'Pull complete' });
  const p2 = tracker.snapshot().percent;
  assert.ok(p2 >= p1);
  // 没有明细的重复事件不回退
  tracker.onEvent({ id: 'b', status: 'Downloading' });
  assert.ok(tracker.snapshot().percent >= p2);
  tracker.onEvent({ id: 'b', status: 'Pull complete' });
  assert.equal(tracker.snapshot().percent, 60);
});

test('拉取进度：没有结构化明细时从文本 progress 解析字节数', () => {
  const tracker = createPullProgressTracker({ start: 10, end: 60 });
  const snap = tracker.onEvent({
    id: 'x',
    status: 'Downloading',
    progress: '[==>   ]  5MB/10MB',
  });
  assert.ok(snap);
  assert.ok((snap?.percent || 0) > 10);
});

test('拉取进度：无 id 的全局状态进入日志（如 Image is up to date）', () => {
  const tracker = createPullProgressTracker();
  tracker.onEvent({ id: 'l1', status: 'Pulling fs layer' });
  const global = tracker.onEvent({ status: 'Status: Image is up to date for registry/app:latest' });
  assert.match(String(global?.log), /Image is up to date/);
});
