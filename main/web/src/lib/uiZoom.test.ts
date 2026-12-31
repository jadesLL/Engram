/**
 * 缩放能力护栏：全局界面缩放（仅设置页，无快捷键）+ 编辑页/阅读页 Ctrl + 滚轮等比内容缩放。
 *
 * 锁住四条核心约束：
 *   ① 全局界面缩放只在桌面端「设置 → 界面外观 → 外观」调整，不绑定任何 wheel/keydown
 *      或 Electron 菜单缩放快捷键（resetZoom/zoomIn/zoomOut），并禁用 Chromium 捏合整页缩放；
 *   ② 全局缩放系数仍由主进程持久化到 config.json、窗口创建时用 webPreferences.zoomFactor 预置，
 *      桌面标题栏继续按 --ui-zoom-inverse 反缩放；
 *   ③ Ctrl/⌘ + 滚轮专门用于缩放编辑页面与阅读页面的整体内容（标题、正文、图片、公式、表格同步等比缩放，
 *      通过 CSS `zoom: var(--content-zoom, 1)` 实现，独立于阅读字号 `A−/A+`），
 *      非编辑/阅读页或弹窗内不拦截；编辑器图片拖拽改宽自动按缩放系数换算逻辑宽度；
 *   ④ 缩放后右上角显示「页面缩放 XXX%」与「重置」按钮，1.5 秒自动收起，重置回到 100%。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEPS,
  clampUiZoom,
  stepUiZoom,
  zoomPercent,
} from './uiZoom.ts';
import {
  CONTENT_ZOOM_DEFAULT,
  CONTENT_ZOOM_HINT_MS,
  CONTENT_ZOOM_MAX,
  CONTENT_ZOOM_MIN,
  CONTENT_ZOOM_STEPS,
  CONTENT_ZOOM_WHEEL_STEP,
  clampContentZoom,
  contentZoomPercent,
  contentZoomState,
  createContentZoomController,
  hideContentZoomHint,
  resetContentZoom,
  setContentZoom,
  stepContentZoom,
} from './contentZoom.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const repoMain = path.resolve(srcRoot, '..', '..'); // main/
const read = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');
const readMain = (rel: string) => fs.readFileSync(path.join(repoMain, rel), 'utf8');

test('全局界面缩放档位阶梯与夹取：端点不越界，非档位落相邻档', () => {
  assert.deepEqual([...UI_ZOOM_STEPS], [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
  assert.equal(stepUiZoom(1, 1), 1.1);
  assert.equal(stepUiZoom(1, -1), 0.9);
  assert.equal(stepUiZoom(1.1, 1), 1.25);
  assert.equal(stepUiZoom(1.25, -1), 1.1);
  assert.equal(stepUiZoom(UI_ZOOM_MAX, 1), UI_ZOOM_MAX, '200% 再往上仍是 200%');
  assert.equal(stepUiZoom(UI_ZOOM_MIN, -1), UI_ZOOM_MIN, '50% 再往下仍是 50%');
  assert.equal(stepUiZoom(1.13, 1), 1.25);
  assert.equal(stepUiZoom(1.13, -1), 1.1);

  assert.equal(clampUiZoom(0.1), 0.5);
  assert.equal(clampUiZoom(9), 2);
  assert.equal(clampUiZoom(Number.NaN), 1);
  assert.equal(clampUiZoom(1.254), 1.25);
  assert.equal(zoomPercent(1.25), 125);
  assert.equal(zoomPercent(0.67), 67);
  assert.equal(zoomPercent(1), 100);
});

test('全局界面缩放无任何快捷键：不监听 wheel/keydown，桌面菜单移除 zoom 角色并禁止捏合整页缩放', () => {
  const source = read('lib/uiZoom.ts');
  assert.match(source, /const bridge = zoomBridge\(\);\s*\n\s*if \(!bridge\) return \(\) => \{\};/, '没有桌面桥时 installUiZoom 必须是空实现');
  assert.doesNotMatch(source, /addEventListener\(\s*['"]wheel['"]/, '全局界面缩放不得监听 wheel（Ctrl+滚轮属于编辑/阅读页）');
  assert.doesNotMatch(source, /addEventListener\(\s*['"]keydown['"]/, '全局界面缩放不得监听 keydown 快捷键');
  assert.match(source, /export function setUiZoom\(/, '必须暴露 setUiZoom 给设置页调用');
  assert.match(source, /export function resetUiZoom\(\) \{\s*setUiZoom\(1\);/, '重置必须回到 100%');

  const main = readMain('desktop/main.js');
  assert.doesNotMatch(main, /role:\s*['"]resetZoom['"]/, '桌面菜单不得保留 resetZoom（会绑定 Ctrl+0 全局缩放快捷键）');
  assert.doesNotMatch(main, /role:\s*['"]zoomIn['"]/, '桌面菜单不得保留 zoomIn（会绑定 Ctrl+= 全局缩放快捷键）');
  assert.doesNotMatch(main, /role:\s*['"]zoomOut['"]/, '桌面菜单不得保留 zoomOut（会绑定 Ctrl+- 全局缩放快捷键）');
  assert.match(main, /setVisualZoomLevelLimits\(1,\s*1\)/, '桌面窗需禁止 Chromium 捏合整页缩放');
});

test('全局界面缩放入口位于设置页外观分组并登记搜索索引', () => {
  const appearance = read('components/settings/AppearanceSection.vue');
  assert.match(appearance, /v-if="uiZoomState\.supported"/, '界面缩放行必须按桌面桥能力显隐，浏览器/手机不露死入口');
  assert.match(appearance, /<strong>界面缩放<\/strong>/, '外观设置缺少「界面缩放」标题');
  assert.match(appearance, /setUiZoom\(/, '外观设置未调用 setUiZoom');
  assert.match(appearance, /resetUiZoom/, '外观设置缺少重置按钮');

  const searchEntries = read('lib/settingsSearchEntries.ts');
  assert.match(searchEntries, /title:\s*'界面缩放'[\s\S]{0,120}group:\s*'account-appearance'/, '设置搜索索引缺少界面缩放条目');
});

test('桌面标题栏反缩放与桌面桥持久化仍保持完整', () => {
  const source = read('lib/uiZoom.ts');
  assert.match(source, /--ui-zoom-inverse/, '没有写入标题栏反缩放变量');
  assert.match(source, /classList\.add\('ui-zoomed'\)/, '没有给 desktop-frame 加 ui-zoomed');
  assert.match(source, /classList\.remove\('ui-zoomed'\)/, '回到 100% 没有移除 ui-zoomed');

  const css = read('styles/main.css');
  assert.match(css, /html\.desktop-frame\.ui-zoomed\s*\{[^}]*--win-titlebar-h:\s*calc\(46px \* var\(--ui-zoom-inverse/, '内容留白没有跟着反缩放');
  assert.match(css, /html\.desktop-frame\.ui-zoomed \.win-titlebar\s*\{[^}]*zoom:\s*var\(--ui-zoom-inverse/, '融合标题栏没有反缩放，会和原生按钮错位');

  const preload = readMain('desktop/preload.js');
  assert.match(preload, /getUiZoom: \(\) => ipcRenderer\.invoke\('get-ui-zoom'\)/, 'preload 没有暴露 getUiZoom');
  assert.match(preload, /setUiZoom: \(factor\) => ipcRenderer\.invoke\('set-ui-zoom', factor\)/, 'preload 没有暴露 setUiZoom');

  const main = readMain('desktop/main.js');
  assert.match(main, /ipcMain\.handle\('get-ui-zoom'/, '主进程没有 get-ui-zoom');
  assert.match(main, /ipcMain\.handle\('set-ui-zoom'/, '主进程没有 set-ui-zoom');
  assert.match(main, /cfg\.uiZoom = next|uiZoom: next/, '缩放系数没有写进 config.json');
  assert.match(main, /win\.webContents\.setZoomFactor\(factor\)/, '主进程没有应用整页缩放');
  assert.match(main, /zoomFactor: getUiZoom\(\)/, '窗口创建时没有按记忆值预置缩放（重开先闪 100%）');
  assert.match(main, /delete cfg\.uiZoom/, '回到 100% 没清理记忆键');

  const app = read('App.vue');
  assert.match(app, /installUiZoom/, 'App 没有初始化全局缩放读回');
  assert.match(app, /stopUiZoom\?\.\(\)/, 'App 卸载时没有清理');
});

test('编辑/阅读内容等比缩放档位、夹取与百分比计算', () => {
  assert.deepEqual([...CONTENT_ZOOM_STEPS], [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
  assert.equal(CONTENT_ZOOM_DEFAULT, 1);
  assert.equal(CONTENT_ZOOM_HINT_MS, 1500);
  assert.equal(CONTENT_ZOOM_WHEEL_STEP, 100);

  assert.equal(clampContentZoom(0.1), CONTENT_ZOOM_MIN);
  assert.equal(clampContentZoom(9), CONTENT_ZOOM_MAX);
  assert.equal(clampContentZoom(Number.NaN), 1);
  assert.equal(clampContentZoom(1.254), 1.25);
  assert.equal(contentZoomPercent(1), 100);
  assert.equal(contentZoomPercent(1.25), 125);
  assert.equal(contentZoomPercent(0.5), 50);

  assert.equal(stepContentZoom(1, 1), 1.1);
  assert.equal(stepContentZoom(1, -1), 0.9);
  assert.equal(stepContentZoom(1.13, 1), 1.25);
  assert.equal(stepContentZoom(1.13, -1), 1.1);
  assert.equal(stepContentZoom(CONTENT_ZOOM_MAX, 1), CONTENT_ZOOM_MAX);
  assert.equal(stepContentZoom(CONTENT_ZOOM_MIN, -1), CONTENT_ZOOM_MIN);
});

test('编辑/阅读内容缩放控制器：仅在激活态响应 Ctrl+滚轮，忽略弹窗/Alt/普通滚轮并支持重置', () => {
  let active = true;
  setContentZoom(1, { showHint: false });
  const ctrl = createContentZoomController({
    isActive: () => active,
  });

  const makeWheel = (overrides: Record<string, unknown> = {}) => {
    let prevented = false;
    let stopped = false;
    const ev = {
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      deltaY: -100,
      deltaMode: 0,
      target: { closest: () => null },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      ...overrides,
    };
    return { ev: ev as unknown as WheelEvent, isPrevented: () => prevented, isStopped: () => stopped };
  };

  try {
    // 1. 普通滚轮（无 Ctrl/⌘）不拦截
    const plain = makeWheel({ ctrlKey: false });
    ctrl.onWheel(plain.ev);
    assert.equal(contentZoomState.factor, 1);
    assert.equal(plain.isPrevented(), false);

    // 2. Ctrl+Alt+滚轮不拦截
    const withAlt = makeWheel({ altKey: true });
    ctrl.onWheel(withAlt.ev);
    assert.equal(contentZoomState.factor, 1);
    assert.equal(withAlt.isPrevented(), false);

    // 3. 弹窗内不拦截
    const inDialog = makeWheel({ target: { closest: (sel: string) => (sel.includes('dialog') ? {} : null) } });
    ctrl.onWheel(inDialog.ev);
    assert.equal(contentZoomState.factor, 1);
    assert.equal(inDialog.isPrevented(), false);

    // 4. 非编辑/阅读态（例如首页/文件预览）不拦截
    active = false;
    const inactive = makeWheel();
    ctrl.onWheel(inactive.ev);
    assert.equal(contentZoomState.factor, 1);
    assert.equal(inactive.isPrevented(), false);

    // 5. 激活态 Ctrl + 向上滚轮 = 放大，显示提示；向下滚轮 = 缩小
    active = true;
    const zoomIn = makeWheel({ deltaY: -100 });
    ctrl.onWheel(zoomIn.ev);
    assert.equal(contentZoomState.factor, 1.1);
    assert.equal(zoomIn.isPrevented(), true);
    assert.equal(zoomIn.isStopped(), true);
    assert.equal(contentZoomState.visible, true);

    // 单次超大 delta 最多步进 3 档：1.1 -> 1.25 -> 1.5 -> 1.75
    const bigBurst = makeWheel({ deltaY: -900 });
    ctrl.onWheel(bigBurst.ev);
    assert.equal(contentZoomState.factor, 1.75);

    // 向下滚轮缩小：1.75 -> 1.5
    const zoomOut = makeWheel({ deltaY: 100 });
    ctrl.onWheel(zoomOut.ev);
    assert.equal(contentZoomState.factor, 1.5);

    // 6. 重置回到 1（100%）
    resetContentZoom();
    assert.equal(contentZoomState.factor, 1);
  } finally {
    ctrl.dispose();
    setContentZoom(1, { showHint: false });
    hideContentZoomHint();
  }
});

test('编辑页、阅读页、图片调整器与 ToastHost 接线：使用 CSS zoom 等比缩放整页内容（含图片）', () => {
  const editor = read('views/EditorView.vue');
  assert.match(editor, /createContentZoomController/, 'EditorView 没有接入 contentZoom 控制器');
  assert.match(editor, /viewEl\.value\.addEventListener\('wheel', contentZoom\.onWheel, \{ passive: false, capture: true \}\)/, 'EditorView 未在自身容器挂载非 passive wheel 监听');
  assert.match(editor, /viewEl\.value\?\.removeEventListener\('wheel', contentZoom\.onWheel, true\)/, 'EditorView 卸载未移除 wheel 监听');
  assert.match(editor, /style\['--content-zoom'\] = String\(z\)/, 'EditorView 未输出 --content-zoom 变量');
  assert.match(editor, /const column = contentColumnWidth\(ratio, availableWidth\.value\);/, 'EditorView 正文列宽不应随内容缩放改变（需严格保持文字占比）');
  assert.match(editor, /\.page-head\s*\{[^}]*padding:\s*28px calc\(var\(--doc-pad\) \/ var\(--content-zoom,\s*1\)\) 0;[^}]*zoom:\s*var\(--content-zoom,\s*1\)/, 'EditorView 页头未在应用 CSS zoom 的同时保持左右边距对齐');
  assert.match(editor, /\.editor-area :deep\(\.vditor-content\)\s*\{[^}]*zoom:\s*var\(--content-zoom,\s*1\)/, 'EditorView 编辑器画布未应用 CSS zoom（图片不会随正文缩放）');
  assert.match(editor, /padding-left:\s*calc\(var\(--doc-pad\) \/ var\(--content-zoom,\s*1\)\) !important;/, 'EditorView 正文左右留白未随 zoom 反算对齐');
  assert.match(editor, /max-width:\s*min\(100%,\s*calc\(var\(--doc-col\) - var\(--doc-pad\) \* 2\)\)/, 'EditorView 图片未以基准列宽封顶（全宽大图缩小时不会跟着变小）');

  const mdEditor = read('components/MarkdownEditor.vue');
  assert.match(mdEditor, /contentZoomState\.factor/, 'MarkdownEditor 图片拖拽调整器未按内容缩放比例换算逻辑宽度');

  const reading = read('components/ReadingPreview.vue');
  assert.match(reading, /'--content-zoom':\s*String\(z\)/, 'ReadingPreview 未输出 --content-zoom 变量');
  assert.match(reading, /\.reading-article\s*\{[^}]*width:\s*min\(100%,\s*calc\(var\(--reading-width\) \/ var\(--content-zoom,\s*1\)\)\);[^}]*zoom:\s*var\(--content-zoom,\s*1\)/, 'ReadingPreview 阅读内容区未在保持文字占比宽度恒定的前提下应用 CSS zoom');
  assert.match(reading, /\.reading-content :deep\(img\)\s*\{[^}]*max-width:\s*min\(100%,\s*var\(--reading-width\)\)/, 'ReadingPreview 图片未以基准列宽封顶（全宽大图缩小时不会跟着变小）');

  const toast = read('components/ui/ToastHost.vue');
  assert.match(toast, /contentZoomState\.visible/, '缩放提示未接到 contentZoomState');
  assert.match(toast, /contentZoomPercent\(contentZoomState\.factor\)/, '缩放提示未显示页面缩放百分比');
  assert.match(toast, /@click\.stop="resetContentZoom"[\s\S]{0,20}重置/, '缩放提示缺少重置按钮');
});
