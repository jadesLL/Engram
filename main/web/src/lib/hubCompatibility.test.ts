import test from 'node:test';
import assert from 'node:assert/strict';
import { hubCompatibilityView } from './hubCompatibility.ts';

const base = {
  role: 'member',
  enabled: true,
  protocol: 2,
  supportedKinds: ['page', 'file', 'delete', 'move', 'session', 'board', 'preference', 'research'],
  localVersion: '1.5.28',
  localCommit: 'fffaaaa',
  hub: {
    version: '1.5.28',
    commit: 'fffaaaa',
    protocol: 2,
    supportedKinds: ['page', 'file', 'delete', 'move', 'session', 'board', 'preference', 'research'],
    legacy: false,
  },
};

test('两端版本与协议一致时给出 ok，不触发提醒', () => {
  const view = hubCompatibilityView(base)!;
  assert.equal(view.active, true);
  assert.equal(view.attention, false);
  assert.equal(view.needsHubUpdate, false);
  assert.equal(view.needsAppUpdate, false);
  assert.equal(view.tone, 'ok');
  assert.match(view.detail, /1\.5\.28/);
});

test('中枢版本落后：needsHubUpdate=true，提示更新中枢', () => {
  const view = hubCompatibilityView({
    ...base,
    hub: { ...base.hub, version: '1.5.27', commit: 'abc1234' },
  })!;
  assert.equal(view.needsHubUpdate, true);
  assert.equal(view.attention, true);
  assert.equal(view.title, '同步中枢版本落后');
  assert.match(view.detail, /1\.5\.27.*1\.5\.28/);
});

test('本机版本落后：needsAppUpdate=true，不误导去更新中枢', () => {
  const view = hubCompatibilityView({
    ...base,
    hub: { ...base.hub, version: '1.5.29', commit: 'bbb2222' },
  })!;
  assert.equal(view.needsAppUpdate, true);
  assert.equal(view.needsHubUpdate, false);
  assert.equal(view.title, '本机版本落后于中枢');
  assert.match(view.detail, /更新本机应用/);
});

test('同版本但提交号不同（main/源码通道）：报警并建议两端对齐同一构建', () => {
  const view = hubCompatibilityView({
    ...base,
    hub: { ...base.hub, commit: '3edf97c' },
  })!;
  assert.equal(view.needsHubUpdate, true);
  assert.equal(view.title, '本机与中枢版本不一致');
  assert.match(view.detail, /3edf97c.*fffaaaa|fffaaaa.*3edf97c/);
});

test('旧中枢没有协议协商：标记 legacyHub 并提示版本较旧', () => {
  const view = hubCompatibilityView({
    ...base,
    hub: { version: '1.5.28', commit: 'fffaaaa', protocol: 1, legacy: true, supportedKinds: base.supportedKinds },
  })!;
  assert.equal(view.legacyHub, true);
  assert.equal(view.protocolMismatch, true);
  assert.equal(view.needsHubUpdate, true);
  assert.match(view.detail, /旧版本/);
});

test('中枢支持的类型少于本端：列出不可用类型与暂存待补推类型', () => {
  const view = hubCompatibilityView({
    ...base,
    hub: {
      version: '1.5.28',
      commit: 'fffaaaa',
      protocol: 2,
      legacy: false,
      supportedKinds: ['page', 'file', 'delete', 'move', 'preference'],
      heldKinds: ['session', 'board'],
    },
  })!;
  assert.deepEqual(view.unsupportedKinds.sort(), ['board', 'research', 'session']);
  assert.match(view.unsupportedKindsText, /内置 Agent 会话/);
  assert.match(view.unsupportedKindsText, /任务看板/);
  assert.match(view.heldKindsText, /已暂存待补推/);
  assert.equal(view.attention, true);
});

test('非成员端 / 未启用 / 没有中枢身份时返回 null', () => {
  assert.equal(hubCompatibilityView(null), null);
  assert.equal(hubCompatibilityView({ ...base, role: 'hub' }), null);
  assert.equal(hubCompatibilityView({ ...base, enabled: false }), null);
  assert.equal(hubCompatibilityView({ ...base, hub: null }), null);
});

test('旧状态缺 protocol 字段时不误报协议不兼容', () => {
  const view = hubCompatibilityView({
    ...base,
    protocol: undefined,
    hub: { version: '1.5.28', commit: 'fffaaaa' },
  })!;
  assert.equal(view.protocolMismatch, false);
  assert.equal(view.attention, false);
});
