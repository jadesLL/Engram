/**
 * 缩放能力护栏：全局界面缩放（仅设置页，无快捷键）+ 编辑页/阅读页 Ctrl + 滚轮缩放。
 *
 * 锁住四条核心约束：
 *   ① 全局界面缩放只在桌面端「设置 → 界面与检索 → 外观」调整，不绑定任何 wheel/keydown
 *      或 Electron 菜单缩放快捷键（resetZoom/zoomIn/zoomOut），并禁用 Chromium 捏合整页缩放；
 *   ② 全局缩放系数仍由主进程持久化到 config.json、窗口创建时用 webPreferences.zoomFactor 预置，
 *      桌面标题栏继续按 --ui-zoom-inverse 反缩放；
 *   ③ Ctrl/⌘ + 滚轮专门用于缩放编辑页面与阅读页面（通过共享的 readingPreferences.fontSize），
 *      编辑页标题/正文与阅读页标题/正文同步缩放，非编辑/阅读页或弹窗内不拦截；
 *   ④ 缩放正文后右上角显示「正文缩放 XXX%」与「重置」按钮，1.5 秒自动收起，重置回到 100%（16px）。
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
  CONTENT_ZOOM_DEFAULT_FONT_SIZE,
  CONTENT_ZOOM_FONT_STEPS,
  CONTENT_ZOOM_HINT_MS,
  CONTENT_ZOOM_MAX,
  CONTENT_ZOOM_MIN,
  CONTENT_ZOOM_WHEEL_STEP,
  clampContentFontSize,
  contentZoomPercent,
  contentZoomScale,
  contentZoomState,
  createContentZoomController,
  hideContentZoomHint,
  resetContentZoom,
  stepContentFontSize,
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

test('编辑/阅读内容缩放档位、比例与边界与 readingPreview 口径一致', () => {
  const readingPreview = read('lib/readingPreview.ts');
  assert.match(readingPreview, new RegExp(`READING_FONT_SIZE_MIN = ${CONTENT_ZOOM_MIN};`));
  assert.match(readingPreview, new RegExp(`READING_FONT_SIZE_MAX = ${CONTENT_ZOOM_MAX};`));
  assert.match(readingPreview, new RegExp(`fontSize: ${CONTENT_ZOOM_DEFAULT_FONT_SIZE},`));

  assert.equal(CONTENT_ZOOM_HINT_MS, 1500);
  assert.equal(CONTENT_ZOOM_WHEEL_STEP, 100);
  assert.ok(CONTENT_ZOOM_FONT_STEPS.includes(16));
  assert.equal(clampContentFontSize(2), 8);
  assert.equal(clampContentFontSize(99), 48);
  assert.equal(clampContentFontSize(Number.NaN), 16);
  assert.equal(contentZoomScale(16), 1);
  assert.equal(contentZoomScale(24), 1.5);
  assert.equal(contentZoomPercent(16), 100);
  assert.equal(contentZoomPercent(20), 125);
  assert.equal(contentZoomPercent(8), 50);

  assert.equal(stepContentFontSize(16, 1), 18);
  assert.equal(stepContentFontSize(16, -1), 15);
  assert.equal(stepContentFontSize(17, 1), 18);
  assert.equal(stepContentFontSize(17, -1), 16);
  assert.equal(stepContentFontSize(CONTENT_ZOOM_MAX, 1), CONTENT_ZOOM_MAX);
  assert.equal(stepContentFontSize(CONTENT_ZOOM_MIN, -1), CONTENT_ZOOM_MIN);
});

test('编辑/阅读内容缩放控制器：仅在激活态响应 Ctrl+滚轮，忽略弹窗/Alt/普通滚轮并支持重置', () => {
  let active = true;
  let fontSize = 16;
  const ctrl = createContentZoomController({
    isActive: () => active,
    getFontSize: () => fontSize,
    setFontSize: (next) => {
      fontSize = next;
    },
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
    assert.equal(fontSize, 16);
    assert.equal(plain.isPrevented(), false);

    // 2. Ctrl+Alt+滚轮不拦截
    const withAlt = makeWheel({ altKey: true });
    ctrl.onWheel(withAlt.ev);
    assert.equal(fontSize, 16);
    assert.equal(withAlt.isPrevented(), false);

    // 3. 弹窗内不拦截
    const inDialog = makeWheel({ target: { closest: (sel: string) => (sel.includes('dialog') ? {} : null) } });
    ctrl.onWheel(inDialog.ev);
    assert.equal(fontSize, 16);
    assert.equal(inDialog.isPrevented(), false);

    // 4. 非编辑/阅读态（例如首页/文件预览）不拦截
    active = false;
    const inactive = makeWheel();
    ctrl.onWheel(inactive.ev);
    assert.equal(fontSize, 16);
    assert.equal(inactive.isPrevented(), false);

    // 5. 激活态 Ctrl + 向上滚轮 = 放大，显示提示；向下滚轮 = 缩小
    active = true;
    const zoomIn = makeWheel({ deltaY: -100 });
    ctrl.onWheel(zoomIn.ev);
    assert.equal(fontSize, 18);
    assert.equal(zoomIn.isPrevented(), true);
    assert.equal(zoomIn.isStopped(), true);
    assert.equal(contentZoomState.visible, true);
    assert.equal(contentZoomState.fontSize, 18);

    // 单次超大 delta 最多步进 3 档：18 -> 20 -> 22 -> 24
    const bigBurst = makeWheel({ deltaY: -900 });
    ctrl.onWheel(bigBurst.ev);
    assert.equal(fontSize, 24);

    // 向下滚轮缩小：24 -> 22
    const zoomOut = makeWheel({ deltaY: 100 });
    ctrl.onWheel(zoomOut.ev);
    assert.equal(fontSize, 22);

    // 6. 重置回到 16px（100%）
    resetContentZoom();
    assert.equal(fontSize, 16);
    assert.equal(contentZoomState.fontSize, 16);
  } finally {
    ctrl.dispose();
    hideContentZoomHint();
  }
});

test('编辑页、阅读页与 ToastHost 接线：Ctrl+滚轮联动正文与标题缩放并可重置', () => {
  const editor = read('views/EditorView.vue');
  assert.match(editor, /createContentZoomController/, 'EditorView 没有接入 contentZoom 控制器');
  assert.match(editor, /viewEl\.value\.addEventListener\('wheel', contentZoom\.onWheel, \{ passive: false, capture: true \}\)/, 'EditorView 未在自身容器挂载非 passive wheel 监听');
  assert.match(editor, /viewEl\.value\?\.removeEventListener\('wheel', contentZoom\.onWheel, true\)/, 'EditorView 卸载未移除 wheel 监听');
  assert.match(editor, /style\['--editor-font-size'\] = `\$\{app\.readingPreferences\.fontSize\}px`/, 'EditorView 桌面端未输出 --editor-font-size');
  assert.match(editor, /style\['--editor-content-scale'\]/, 'EditorView 未输出 --editor-content-scale 缩放标题');
  assert.match(editor, /font-size:\s*var\(--editor-font-size,\s*16px\)/, 'EditorView 编辑器正文未消费 --editor-font-size');
  assert.match(editor, /calc\(30px \* var\(--editor-content-scale,\s*1\)\)/, 'EditorView 标题未随内容缩放比例放大');

  const docTitle = read('components/DocumentTitle.vue');
  assert.match(docTitle, /calc\(30px \* var\(--editor-content-scale,\s*1\)\)/, '原始资料标题未随内容缩放比例放大');

  const reading = read('components/ReadingPreview.vue');
  assert.match(reading, /contentZoomScale\(preferences\.value\.fontSize\)/, 'ReadingPreview 标题未随内容缩放比例放大');
  assert.match(reading, /'--reading-font-size': `\$\{preferences\.value\.fontSize\}px`/, 'ReadingPreview 正文未绑定 --reading-font-size');

  const toast = read('components/ui/ToastHost.vue');
  assert.match(toast, /contentZoomState\.visible/, '缩放提示未接到 contentZoomState');
  assert.match(toast, /contentZoomPercent\(contentZoomState\.fontSize\)/, '缩放提示未显示正文缩放百分比');
  assert.match(toast, /@click\.stop="resetContentZoom"[\s\S]{0,20}重置/, '缩放提示缺少重置按钮');
});
