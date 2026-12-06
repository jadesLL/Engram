import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  NODE_RUNTIME_BYTES,
  NODE_RUNTIME_SHA256,
  NODE_RUNTIME_VERSION,
  ensureNodeRuntime,
  managedNodeBinary,
  nodeRuntimeStatus,
  nodeRuntimeSupported,
  nodeRuntimeUrls,
  parseReportedNodeVersion,
  resetNodeRuntimeState,
} from './nodeRuntime.js';

function tempRoot(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `engram-node-runtime-${tag}-`));
}

/** 造一个带 PE 头的假 node.exe（只需通过头部 + 体积校验；版本探测在测试里注入） */
function fakeExe(size = 4096): Buffer {
  const buffer = Buffer.alloc(size, 0);
  buffer.write('MZ', 0, 'ascii');
  buffer.writeUInt32LE(0x40, 0x3c);
  return buffer;
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function responseFor(buffer: Buffer): Response {
  return new Response(new Uint8Array(buffer), {
    status: 200,
    headers: { 'content-length': String(buffer.length) },
  });
}

test('平台支持：只有 Windows x64 托管下载（Docker/其它平台已有 Node 24）', () => {
  assert.equal(nodeRuntimeSupported({ platform: 'win32', arch: 'x64' }), true);
  assert.equal(nodeRuntimeSupported({ platform: 'win32', arch: 'arm64' }), false);
  assert.equal(nodeRuntimeSupported({ platform: 'linux', arch: 'x64' }), false);
});

test('下载地址：npmmirror 优先、官方兜底；ENGRAM_NODE_RUNTIME_URL 可覆盖', () => {
  const urls = nodeRuntimeUrls({ platform: 'win32', arch: 'x64', env: {} });
  assert.equal(urls[0], `https://registry.npmmirror.com/-/binary/node/v${NODE_RUNTIME_VERSION}/win-x64/node.exe`);
  assert.ok(urls.some((url) => url === `https://nodejs.org/dist/v${NODE_RUNTIME_VERSION}/win-x64/node.exe`));
  assert.ok(urls.every((url) => url.startsWith('https://')));
  assert.deepEqual(
    nodeRuntimeUrls({ platform: 'win32', arch: 'x64', env: { ENGRAM_NODE_RUNTIME_URL: 'https://mirror.local/node.exe' } }),
    ['https://mirror.local/node.exe'],
  );
  assert.equal(managedNodeBinary({ root: tempRoot('path'), platform: 'win32' }).endsWith('node.exe'), true);
  const root = tempRoot('path');
  assert.equal(
    managedNodeBinary({ root, platform: 'win32' }),
    path.join(nodeRuntimeStatus({ root, platform: 'win32' }).root, 'node.exe'),
  );
});

test('parseReportedNodeVersion：只认版本号，输出脏也安全', () => {
  assert.equal(parseReportedNodeVersion('24.23.0\n'), '24.23.0');
  assert.equal(parseReportedNodeVersion('v24.23.0'), '24.23.0');
  assert.equal(parseReportedNodeVersion('not a version'), null);
  assert.equal(parseReportedNodeVersion(undefined), null);
});

test('下载安装：字节数与 SHA-256 校验通过后落位 node.exe 并写清单', async () => {
  resetNodeRuntimeState();
  const root = tempRoot('install');
  const exe = fakeExe(8192);
  let installed = 0;
  const status = await ensureNodeRuntime({
    root,
    platform: 'win32',
    arch: 'x64',
    expectedBytes: exe.length,
    expectedSha256: sha256(exe),
    minBytes: 64,
    probe: () => NODE_RUNTIME_VERSION,
    fetchImpl: async () => responseFor(exe),
    onInstalled: () => {
      installed += 1;
    },
  });
  assert.equal(status.ready, true);
  assert.equal(status.phase, 'ready');
  assert.equal(status.binary, managedNodeBinary({ root, platform: 'win32' }));
  assert.equal(fs.readFileSync(status.binary!).length, exe.length);
  const manifest = JSON.parse(fs.readFileSync(path.join(status.root, 'runtime.json'), 'utf8'));
  assert.equal(manifest.version, NODE_RUNTIME_VERSION);
  assert.equal(manifest.bytes, exe.length);
  assert.equal(installed, 1);
  assert.equal(nodeRuntimeStatus({ root, platform: 'win32', minBytes: 64 }).ready, true);
  resetNodeRuntimeState();
});

test('下载安装：镜像哈希不符时换下一个地址；全部失败报错且不落位', async () => {
  resetNodeRuntimeState();
  const root = tempRoot('fallback');
  const good = fakeExe(4096);
  const wrong = fakeExe(4096);
  wrong[200] = 7;
  let calls = 0;
  const status = await ensureNodeRuntime({
    root,
    platform: 'win32',
    arch: 'x64',
    expectedBytes: good.length,
    expectedSha256: sha256(good),
    minBytes: 64,
    probe: () => NODE_RUNTIME_VERSION,
    fetchImpl: async () => {
      calls += 1;
      return responseFor(calls === 1 ? wrong : good);
    },
  });
  assert.equal(status.ready, true);
  assert.equal(calls, 2);

  resetNodeRuntimeState();
  const badRoot = tempRoot('bad');
  await assert.rejects(
    ensureNodeRuntime({
      root: badRoot,
      platform: 'win32',
      arch: 'x64',
      expectedBytes: good.length,
      expectedSha256: sha256(good),
      minBytes: 64,
      probe: () => NODE_RUNTIME_VERSION,
      fetchImpl: async () => responseFor(wrong),
    }),
    /SHA-256|下载失败/,
  );
  assert.equal(fs.existsSync(managedNodeBinary({ root: badRoot, platform: 'win32' })), false);
  assert.equal(nodeRuntimeStatus({ root: badRoot, platform: 'win32', minBytes: 64 }).phase, 'error');
  resetNodeRuntimeState();
});

test('下载安装：node.exe 启动版本不符时拒绝落位', async () => {
  resetNodeRuntimeState();
  const root = tempRoot('version');
  const exe = fakeExe(4096);
  await assert.rejects(
    ensureNodeRuntime({
      root,
      platform: 'win32',
      arch: 'x64',
      expectedBytes: exe.length,
      expectedSha256: sha256(exe),
      minBytes: 64,
      probe: () => '22.20.0',
      fetchImpl: async () => responseFor(exe),
    }),
    /版本不符|下载失败/,
  );
  assert.equal(fs.existsSync(managedNodeBinary({ root, platform: 'win32' })), false);
  resetNodeRuntimeState();
});

test('固定版本与桌面随包/安装器 pin 一致（防止三处漂移）', () => {
  const mainRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const desktop = fs.readFileSync(path.join(mainRoot, 'desktop', 'scripts', 'lib', 'node-runtime.js'), 'utf8');
  const installer = fs.readFileSync(path.join(mainRoot, 'scripts', 'install-engram.ps1'), 'utf8');
  const escaped = NODE_RUNTIME_VERSION.replace(/\./g, '\\.');
  assert.match(desktop, new RegExp(`NODE_VERSION = '${escaped}'`));
  assert.ok(installer.includes(`$nodeVer = '${NODE_RUNTIME_VERSION}'`), 'install-engram.ps1 的 $nodeVer 必须同步');
  assert.ok(NODE_RUNTIME_BYTES > 40 * 1024 * 1024, '体积常量必须覆盖真实 node.exe');
  assert.match(NODE_RUNTIME_SHA256, /^[0-9a-f]{64}$/);
});
