import test from 'node:test';
import assert from 'node:assert/strict';
import {
  capabilitiesSupportKind,
  hubInfoPayload,
  HUB_UNSUPPORTED_KIND_CODE,
  normalizeCapabilities,
  parseSyncKinds,
  parseSyncProtocol,
  peerCapabilities,
  PROTOCOL_1_KINDS,
  SYNC_KINDS,
  SYNC_PROTOCOL_VERSION,
  UnsupportedSyncKindError,
} from './protocol.js';

test('协议常量：当前版本为 2，全部类型包含既有 8 类', () => {
  assert.equal(SYNC_PROTOCOL_VERSION, 2);
  assert.deepEqual([...SYNC_KINDS], ['page', 'file', 'delete', 'move', 'session', 'board', 'preference', 'research']);
  assert.deepEqual([...PROTOCOL_1_KINDS], [...SYNC_KINDS]);
});

test('parseSyncProtocol / parseSyncKinds：合法解析、非法忽略、稳定去重', () => {
  assert.equal(parseSyncProtocol('2'), 2);
  assert.equal(parseSyncProtocol(2), 2);
  assert.equal(parseSyncProtocol('0'), null);
  assert.equal(parseSyncProtocol('abc'), null);
  assert.equal(parseSyncProtocol(undefined), null);
  assert.deepEqual(parseSyncKinds('page, session ,unknown,page'), ['page', 'session']);
  assert.deepEqual(parseSyncKinds(['research', 'file', 'file']), ['file', 'research']);
  assert.deepEqual(parseSyncKinds(''), []);
});

test('normalizeCapabilities：旧端按协议 1 基线；协议 2 按声明过滤；缺 kinds 保守回退', () => {
  const legacy = normalizeCapabilities(undefined, undefined);
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.protocol, 1);
  assert.deepEqual(legacy.supportedKinds, [...PROTOCOL_1_KINDS]);

  const oldExplicit = normalizeCapabilities(1, 'page,file');
  assert.equal(oldExplicit.legacy, true);
  assert.deepEqual(oldExplicit.supportedKinds, [...PROTOCOL_1_KINDS]);

  const modern = normalizeCapabilities(2, 'file,page,nope');
  assert.equal(modern.legacy, false);
  assert.deepEqual(modern.supportedKinds, ['page', 'file']);

  const noKinds = normalizeCapabilities(2, '');
  assert.equal(noKinds.legacy, false);
  assert.deepEqual(noKinds.supportedKinds, [...PROTOCOL_1_KINDS]);
});

test('peerCapabilities：成员表未记录/旧协议按 legacy；记录过协议 2 按存储类型过滤', () => {
  assert.equal(peerCapabilities(null).legacy, true);
  assert.equal(peerCapabilities({ protocol: 0, supported_kinds: '' }).legacy, true);
  const stored = peerCapabilities({ protocol: 2, supported_kinds: 'page,file,delete,move' });
  assert.equal(stored.legacy, false);
  assert.deepEqual(stored.supportedKinds, ['page', 'file', 'delete', 'move']);
});

test('capabilitiesSupportKind：未知类型一律不支持，缺失能力时乐观允许', () => {
  const caps = normalizeCapabilities(2, 'page,file');
  assert.equal(capabilitiesSupportKind(caps, 'page'), true);
  assert.equal(capabilitiesSupportKind(caps, 'session'), false);
  assert.equal(capabilitiesSupportKind(caps, 'futureKind'), false);
  assert.equal(capabilitiesSupportKind(null, 'session'), true);
});

test('UnsupportedSyncKindError 带结构化 code/kind，消息保持旧文案前缀', () => {
  const err = new UnsupportedSyncKindError('futureKind');
  assert.equal(err.code, HUB_UNSUPPORTED_KIND_CODE);
  assert.equal(err.kind, 'futureKind');
  assert.match(err.message, /未知同步类型: futureKind/);
});

test('hubInfoPayload 带版本号、构建提交、协议版本与支持类型', () => {
  const info = hubInfoPayload();
  assert.equal(info.protocol, SYNC_PROTOCOL_VERSION);
  assert.deepEqual(info.supportedKinds, [...SYNC_KINDS]);
  assert.equal(typeof info.version, 'string');
  assert.equal(typeof info.commit, 'string');
});
