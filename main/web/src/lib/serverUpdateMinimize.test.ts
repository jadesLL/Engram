import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 更新遮罩期间允许最小化窗口（2027-01-01 用户口径）：
 * 遮罩只挡页面内容，不挡桌面窗口的最小化/还原/关闭与拖动。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const readWeb = (rel: string) => fs.readFileSync(path.join(webRoot, rel), 'utf8');

test('服务器更新遮罩让出桌面标题栏：保留窗口按钮与拖拽，卡片提供最小化窗口按钮', () => {
  const overlay = readWeb('components/ServerUpdateOverlay.vue');
  // 必须是非 scoped 的完整全局选择器：scoped 里的 `:global(html.desktop-frame) .server-update-screen`
  // 会被 Vue 编译成只作用在 html 上的 `html.desktop-frame{top:...}`，遮罩本身拿不到 top。
  assert.match(
    overlay,
    /<style>[\s\S]*html\.desktop-frame \.server-update-screen\s*\{[\s\S]{0,80}top:\s*var\(--win-titlebar-h, 46px\)/,
    '桌面形态遮罩必须从标题栏下沿开始，不能盖住窗口控制与拖拽区',
  );
  assert.doesNotMatch(overlay, /:global\(html\.desktop-frame\)/, 'scoped 的 :global(...) 会丢掉后面的 .server-update-screen，不能使用');
  assert.match(overlay, /const canMinimizeWindow = Boolean\(desktopBridge\?\.windowMinimize\)/, '遮罩没有识别桌面最小化桥');
  assert.match(overlay, /最小化窗口/, '进度卡片缺少最小化窗口按钮');
  assert.match(overlay, /desktopBridge\?\.windowMinimize\?\.\(\)/, '最小化按钮没有调用桌面壳窗口最小化');
  assert.match(overlay, /computed\(\(\) => store\.blocking\)/, '遮罩阻断判断应与标题栏共用 store.blocking');
  assert.match(overlay, /可以最小化窗口去处理别的事/, '提示文案应明确可以最小化窗口');
  assert.doesNotMatch(overlay, /请不要关闭本页/, '进度遮罩不应再让用户误以为不能最小化/离开');
});

test('桌面标题栏在更新遮罩期间只保留窗口控制与拖拽，正文动作锁定', () => {
  const app = readWeb('App.vue');
  assert.match(app, /useServerUpdateStatusStore/, 'App 没有接入服务器更新状态来锁定标题栏');
  assert.match(app, /'is-update-locked': serverUpdateBlocking/, '标题栏缺少更新锁定态');
  assert.match(app, /void serverUpdateStatus\.start\(\)/, 'App 挂载时没有启动共享更新状态');
  const css = readWeb('styles/main.css');
  for (const sel of ['.win-titlebar-actions', '.win-titlebar-sync', '.win-titlebar-slot']) {
    assert.ok(css.includes(`.win-titlebar.is-update-locked ${sel}`), `更新锁定态没有隐藏 ${sel}`);
  }
  assert.ok(!css.includes('.win-titlebar.is-update-locked .win-titlebar-controls'), '更新锁定态不能隐藏窗口控制按钮');
});

test('更新状态 store：暴露 blocking 并在窗口重新聚焦时立即刷新进度', () => {
  const store = readWeb('stores/serverUpdateStatus.ts');
  assert.match(store, /const blocking = computed\(\(\) => active\.value \|\| Boolean\(shownResult\.value\)\)/);
  assert.match(store, /window\.addEventListener\('focus', onVisibilityChange\)/);
  assert.match(store, /window\.removeEventListener\('focus', onVisibilityChange\)/);
});
