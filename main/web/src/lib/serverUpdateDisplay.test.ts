import test from 'node:test';
import assert from 'node:assert/strict';
import {
  serverCheckDetail,
  serverCheckLabel,
  serverCheckSummary,
  serverCheckTone,
  serverLatestRow,
  serverUpdateSubtitle,
  serverUpdateTitle,
  shortSourceCommit,
  sourceBehind,
  type ServerUpdateCheckLike,
} from './serverUpdateDisplay.ts';

const mainCheck = (over: Partial<ServerUpdateCheckLike> = {}): ServerUpdateCheckLike => ({
  currentVersion: '1.5.26',
  latestVersion: '1.5.26',
  imageTag: 'main',
  hasUpdate: false,
  digestMatch: true,
  commit: 'def5678',
  latestCommit: 'abc1234',
  ...over,
});

const versionCheck = (over: Partial<ServerUpdateCheckLike> = {}): ServerUpdateCheckLike => ({
  currentVersion: '1.5.26',
  latestVersion: '1.6.0',
  imageTag: 'latest',
  hasUpdate: true,
  digestMatch: false,
  commit: 'def5678',
  ...over,
});

test('版本通道显示具体的新版本号', () => {
  assert.equal(serverCheckLabel(versionCheck()), '有新版本 v1.6.0');
  assert.equal(serverCheckLabel(versionCheck({ hasUpdate: false })), '已是最新（v1.6.0）');
  assert.deepEqual(serverLatestRow(versionCheck()), { label: '最新版本', value: 'v1.6.0' });
  assert.equal(serverCheckSummary(versionCheck()), 'v1.6.0 可更新');
});

test('main 通道有更新时显示当前构建 → 远端源码提交号', () => {
  const check = mainCheck({ hasUpdate: true, digestMatch: false });
  assert.equal(serverCheckLabel(check), `有新源码：def5678 → abc1234`);
  assert.equal(serverCheckTone(check), 'tone-warn');
  assert.deepEqual(serverLatestRow(check), { label: '最新源码', value: 'main · abc1234' });
  assert.equal(serverCheckSummary(check), 'abc1234 可更新');
  assert.match(serverCheckDetail(check), /def5678 → abc1234/);
  assert.equal(serverUpdateTitle(check), '主分支有新源码');
  assert.match(serverUpdateSubtitle(check), /def5678 → abc1234/);
});

test('main 通道已是最新时也显示源码提交号', () => {
  const check = mainCheck({ commit: 'abc1234', latestCommit: 'abc1234' });
  assert.equal(serverCheckLabel(check), '已是最新（main · abc1234）');
  assert.equal(serverCheckTone(check), 'tone-ok');
  assert.equal(serverCheckSummary(check), '已是最新');
  assert.match(serverCheckDetail(check), /main 最新源码 abc1234/);
});

test('main 分支已前进但镜像 digest 相同：如实显示两者，不谎报已是最新', () => {
  const check = mainCheck({ hasUpdate: false, digestMatch: true });
  assert.equal(sourceBehind(check), true);
  assert.match(serverCheckLabel(check), /当前 def5678/);
  assert.match(serverCheckLabel(check), /main 最新源码 abc1234/);
  assert.equal(serverCheckTone(check), 'tone-warn');
  assert.equal(serverCheckSummary(check), '有新源码');
});

test('main 通道 digest 未知时不谎报「已是最新」', () => {
  const check = mainCheck({ digestMatch: null, latestCommit: 'abc1234' });
  assert.equal(serverCheckLabel(check), '无法确认是否最新（main · abc1234）');
  assert.equal(serverCheckTone(check), 'tone-muted');
  assert.equal(serverCheckSummary(check), '待确认');
});

test('main 通道兼容旧中枢（没有 commit / latestCommit 字段）', () => {
  assert.equal(serverCheckLabel({ imageTag: 'main', hasUpdate: true, digestMatch: false }), '主分支镜像有更新');
  assert.equal(serverCheckLabel({ imageTag: 'main', hasUpdate: false, digestMatch: true }), '已是最新');
  assert.equal(serverLatestRow({ imageTag: 'main', hasUpdate: false }), null);
  assert.equal(serverUpdateSubtitle({ imageTag: 'main' }), 'main 通道发现新镜像构建');
});

test('提交号统一截取前 7 位', () => {
  assert.equal(shortSourceCommit(' abcdef0123456789 '), 'abcdef0');
  assert.equal(shortSourceCommit(''), '');
  assert.equal(shortSourceCommit(undefined), '');
});
