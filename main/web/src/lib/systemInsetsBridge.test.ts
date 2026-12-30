import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ZERO_INSETS_PAYLOAD,
  mergeSystemInsets,
  parseNativeInsetsJson,
  readBridgeInsets,
  type InsetsBridgeLike,
  type SystemInsetsLike,
} from './systemInsetsMerge.ts';

/**
 * 安卓平板目录显示不全回归护栏（2026-12-30）：
 * 上一轮把系统栏安全区读取改成 `insets(window.innerWidth)`，但 Android WebView 的 JS 桥
 * 对参数个数敏感——多传实参直接抛 `Method not found`，`readNativeInsets()` 吞错回退全 0，
 * 一旦 resize / 旋转 / 重载就把已生效的顶部状态栏、底部任务栏让位清零，
 * 侧栏和满窗目录钻进系统栏、末尾目录被任务栏挡住。
 *
 * 这组测试直接运行纯函数：模拟 Android 桥的严格 0 参数行为、局部推送与损坏载荷，
 * 锁死「读取失败/缺字段时保留上次安全区，绝不误清零」的契约。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const mainRoot = path.resolve(srcRoot, '..', '..');
const readSrc = (rel: string) => fs.readFileSync(path.resolve(srcRoot, rel), 'utf8');

const ANDROID_INSETS = { top: 24, right: 0, bottom: 56, left: 0, imeBottom: 0 };
const base: SystemInsetsLike = { ...ANDROID_INSETS };

test('Android 桥严格 0 参数：读取时不传任何实参，正常拿到状态栏 24 与任务栏 56', () => {
  let argCount = -1;
  const androidLikeBridge: InsetsBridgeLike = {
    insets: function insets(this: unknown): string {
      // 模拟 Android WebView 桥：多传实参直接报错
      if (arguments.length !== 0) throw new Error('Method not found');
      argCount = arguments.length;
      return JSON.stringify({ ...ANDROID_INSETS, dark: false });
    },
  };
  const result = readBridgeInsets(androidLikeBridge, ZERO_INSETS_PAYLOAD);
  assert.equal(argCount, 0, 'insets() 必须 0 参数调用（Android 桥多传实参抛 Method not found）');
  assert.deepEqual(
    { top: result.top, right: result.right, bottom: result.bottom, left: result.left },
    { top: 24, right: 0, bottom: 56, left: 0 },
  );
});

test('有桥但读取抛错/坏 JSON/空对象：保留上次安全区，绝不把 top/bottom 清零', () => {
  const throwing: InsetsBridgeLike = {
    insets: () => {
      throw new Error('Method not found');
    },
  };
  assert.deepEqual(readBridgeInsets(throwing, base), base, '读取异常时把安全区清零会让侧栏钻进状态栏/任务栏');

  assert.deepEqual(readBridgeInsets({ insets: () => '' }, base), base);
  assert.deepEqual(readBridgeInsets({ insets: () => 'not-json' }, base), base);
  assert.deepEqual(readBridgeInsets({ insets: () => '{}' }, base), base, '空对象不是有效安全区载荷');
  assert.deepEqual(readBridgeInsets({ insets: () => '{"dark":true}' }, base), base, '只有主题字段也不能把安全区归零');
});

test('没有原生桥（桌面/Docker）：明确返回全 0，保持桌面零留白', () => {
  assert.deepEqual(readBridgeInsets(null, base), ZERO_INSETS_PAYLOAD);
  assert.deepEqual(parseNativeInsetsJson('{"top":0,"right":0,"bottom":0,"left":0,"imeBottom":0}'), {
    ...ZERO_INSETS_PAYLOAD,
  });
});

test('局部推送按字段合并：只覆盖明确给出的字段，缺字段保留上次值，显式 0 照常生效', () => {
  const merged = mergeSystemInsets(base, { imeBottom: 320 });
  assert.equal(merged.top, 24, '只推 imeBottom 时顶部状态栏让位必须保持');
  assert.equal(merged.bottom, 56, '只推 imeBottom 时底部任务栏让位必须保持');
  assert.equal(merged.imeBottom, 320);

  const empty = mergeSystemInsets(base, {});
  assert.deepEqual({ ...empty }, { ...base }, '空载荷不能让上下安全区归零');

  const hiddenBar = mergeSystemInsets(base, { top: 0, bottom: 0, left: 0, right: 0, imeBottom: 0 });
  assert.equal(hiddenBar.top, 0, '明确给出 0 时（系统栏确实隐藏）应生效');
  assert.equal(hiddenBar.bottom, 0);
});

test('推送字符串载荷也能解析；损坏字符串保留原值', () => {
  const fromString = mergeSystemInsets(base, JSON.stringify({ top: 30, imeBottom: 0 }));
  assert.equal(fromString.top, 30);
  assert.equal(fromString.bottom, 56);
  assert.deepEqual(mergeSystemInsets(base, '{bad json'), base);
  assert.deepEqual(mergeSystemInsets(base, '{}'), base);
});

test('桥签名源码护栏：Android / 鸿蒙 insets() 都是 0 参，Web 端不得传 innerWidth', () => {
  const android = fs.readFileSync(
    path.join(mainRoot, 'mobile/android/app/src/main/java/com/engram/app/SystemBars.java'),
    'utf8',
  );
  assert.match(android, /public String insets\(\)/, 'Android SystemBars.InsetsBridge.insets 必须是 0 参数');
  const harmony = fs.readFileSync(
    path.join(mainRoot, 'harmony/entry/src/main/ets/data/SystemBarsBridge.ets'),
    'utf8',
  );
  assert.match(harmony, /insets\(\): string/, '鸿蒙 SystemBarsBridge.insets 必须是 0 参数');
  const insets = readSrc('lib/systemInsets.ts');
  const merge = readSrc('lib/systemInsetsMerge.ts');
  assert.doesNotMatch(insets, /\.insets\?\.\([^)]/, 'systemInsets 不得给 insets() 传参数');
  assert.doesNotMatch(merge, /\.insets\?\.\([^)]/, 'merge 模块不得给 insets() 传参数');
  assert.match(merge, /bridge\.insets\(\)/, '必须通过 0 参 bridge.insets() 读取');
});
