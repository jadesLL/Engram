import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 鸿蒙折叠屏左侧边栏顶部不完整修复护栏（2026-12-30）。
 *
 * 真机/模拟器实测根因（Mate X8，HarmonyOS 7 / API 26）：
 *  1. 鸿蒙壳把窗口设为全屏，但 ArkWeb 里 `env(safe-area-inset-*)` 恒为 0（即使 viewport-fit=cover），
 *     且没有注入 `EngramSystemBars` 桥，导致 `--safe-top/left` 全为 0：
 *     左轨 Logo 和侧栏标题栏从 y=0 起画，压进 39px 状态栏避让区与前摄挖孔；
 *     底部手势条（TYPE_NAVIGATION_INDICATOR，42px）也没有让开。
 *  2. ArkWeb 不命中 `(hover: none) and (pointer: coarse)`，旧版存下的 232px 侧栏宽度不被恢复，
 *     且 `.dir-tabs` 用隐藏滚动条的横向滚动（overflow-x: auto + flex: 1 0 auto），
 *     在 232–320px 侧栏里把「原始资料」裁成「原始资」、「归档」整块切掉。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const mainRoot = path.resolve(srcRoot, '..', '..');

const readSrc = (rel: string) => fs.readFileSync(path.resolve(srcRoot, rel), 'utf8');
const readHarmony = (rel: string) => fs.readFileSync(path.resolve(mainRoot, 'harmony/entry/src/main/ets', rel), 'utf8');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

function ruleBody(source: string, selector: string): string {
  const marker = selector + ' {';
  const at = source.indexOf(marker);
  assert.ok(at >= 0, `找不到规则 ${marker}`);
  const open = source.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return '';
}

test('鸿蒙 ArkWeb 注册 EngramSystemBars 桥并同步读取/主动推送/卸载清理', () => {
  const view = readHarmony('views/WebAppView.ets');
  assert.match(view, /new SystemBarsBridge\(\)/, 'WebAppView 没有创建 SystemBarsBridge');
  assert.match(view, /this\.systemBarsBridge\.attach\(this\.controller, WindowChrome\.getWindow\(\)\)/, 'SystemBarsBridge 没有绑定窗口与控制器');
  assert.match(
    view,
    /registerJavaScriptProxy\(this\.systemBarsBridge, 'EngramSystemBars', \['insets', 'setDark'\]\)/,
    'WebAppView 没有注册 EngramSystemBars（insets / setDark）',
  );
  assert.match(view, /this\.systemBarsBridge\?\.push\(\)/, 'onPageEnd 后没有补推一次安全区');
  assert.match(view, /this\.systemBarsBridge\.detach\(\)/, '组件销毁时没有 detach 注销窗口监听');

  const bridge = readHarmony('data/SystemBarsBridge.ets');
  assert.match(bridge, /AvoidAreaType\.TYPE_SYSTEM/, '没有读取系统状态栏避让区 TYPE_SYSTEM');
  assert.match(bridge, /AvoidAreaType\.TYPE_CUTOUT/, '没有读取挖孔避让区 TYPE_CUTOUT');
  assert.match(bridge, /AvoidAreaType\.TYPE_NAVIGATION_INDICATOR/, '没有读取底部手势导航条避让区');
  assert.match(bridge, /getCutoutInfo\(\)/, '没有读取 display.getCutoutInfo 挖孔矩形兜底');
  assert.match(bridge, /win\.on\('avoidAreaChange', this\.onAvoidAreaChange\)/, '没有监听 avoidAreaChange（折叠/旋转时安全区不会刷新）');
  assert.match(bridge, /win\.off\('avoidAreaChange', this\.onAvoidAreaChange\)/, 'off 的回调引用与 on 不一致会注销失败');
  assert.match(bridge, /win\.on\('windowSizeChange', this\.onWindowSizeChange\)/, '没有监听窗口尺寸变化（分屏/自由窗口）');
  assert.match(bridge, /window\.__engramSystemBars\(/, '原生没有把安全区推给网页 window.__engramSystemBars');
  assert.match(bridge, /imeBottom:\s*0/, '鸿蒙不能把键盘高度混进 imeBottom/bottom（viewport 已开 interactive-widget=resizes-content）');
  // 状态栏 + 挖孔取并集的最大值：左轨/侧栏顶边要落在孔底与状态栏底之下，不被挖孔咬掉一角
  assert.match(bridge, /Math\.max\(topPx, sys\.topRect\.top \+ sys\.topRect\.height\)/, 'top 没有取系统栏底边');
  assert.match(bridge, /Math\.max\(topPx, cut\.topRect\.top \+ cut\.topRect\.height\)/, 'top 没有与挖孔 topRect 取并集');

  const chrome = readHarmony('theme/WindowChrome.ets');
  assert.match(chrome, /static getWindow\(\): window\.Window \| null/, 'WindowChrome 没有暴露 getWindow() 给桥读取窗口避让区');
  assert.doesNotMatch(chrome, /cutoutLeft|cutoutRight/, '旧的 cutoutLeft/cutoutRight 死代码应清理，统一由 EngramSystemBars 桥下发');
});

test('网页 systemInsets 识别原生移动壳桥并同步读取 CSS px 安全区', () => {
  const insets = readSrc('lib/systemInsets.ts');
  const merge = readSrc('lib/systemInsetsMerge.ts');
  assert.match(insets, /export function hasNativeSystemBars\(\): boolean/, '缺少显式的原生系统栏桥能力判断');
  assert.match(insets, /readBridgeInsets\(bridge, current\)/, '读原生安全区没有走统一的失败保留上次值逻辑');
  // 两端桥都必须严格 0 参调用：Android WebView 桥多传实参会抛 Method not found
  assert.match(merge, /bridge\.insets\(\)/, '原生 insets() 必须 0 参数调用');
  assert.doesNotMatch(merge, /\.insets\?\.\([^)]/, '禁止给 insets() 传参数');
  assert.match(insets, /applySystemInsets\(mergeSystemInsets\(systemInsets\.value, payload\)\)/, '原生推送载荷必须按字段合并到上次安全区，缺字段不能清零');
  assert.match(insets, /classList\.toggle\('native-system-bars', hasNativeSystemBars\(\)\)/, '没有把桥能力写成 html.native-system-bars 类');
  assert.match(insets, /window\.__engramSystemBars/, '保留原生推送入口');
  const harmony = readHarmony('data/SystemBarsBridge.ets');
  assert.match(harmony, /insets\(\): string/, '鸿蒙 SystemBarsBridge.insets 必须是 0 参数');
  assert.doesNotMatch(harmony, /lastCssWidth/, '鸿蒙桥不再接收视口宽度实参');
});

test('侧栏顶部分类条单行五等分：容器查询按侧栏宽度分档，不折行也不裁字', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  const inner = ruleBody(sidebar, '.sidebar-inner');
  assert.match(inner, /container-type:\s*inline-size/, '.sidebar-inner 必须声明容器查询（分类轨按侧栏自身宽度分档）');
  assert.match(inner, /container-name:\s*sidebar-nav/, '.sidebar-inner 缺少 sidebar-nav 容器名');

  const tabs = ruleBody(sidebar, '.dir-tabs');
  assert.match(tabs, /display:\s*grid/, '.dir-tabs 改为单行网格，不再整颗折行');
  assert.match(tabs, /grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/, '.dir-tabs 必须五等分单行');
  assert.doesNotMatch(tabs, /flex-wrap:\s*wrap/, '.dir-tabs 不允许折行（宽不足时靠容器查询收计数/简称，不再折出 4+1 孤儿行）');
  assert.doesNotMatch(tabs, /overflow-x:\s*(auto|scroll)/, '.dir-tabs 不得开横向滚动（隐藏滚动条且 ArkWeb 下不好滑）');

  const tab = ruleBody(sidebar, '.dir-tab');
  assert.match(tab, /justify-content:\s*center/, '.dir-tab 内容居中');
  assert.match(tab, /white-space:\s*nowrap/, '单个胶囊内文字不断行');
  assert.doesNotMatch(tab, /flex:\s*1 1 auto/, '.dir-tab 基础态不再靠 flex 基数换行');

  assert.match(sidebar, /@container sidebar-nav \(min-width: 318px\)/, '缺少 ≥318px 完整标签档（默认窄栏保留「原始资料」）');
  assert.match(sidebar, /@container sidebar-nav \(min-width: 358px\)/, '缺少 ≥358px 完整标签 + 计数档');
  assert.match(sidebar, /@container sidebar-nav \(min-width: 358px\)[\s\S]{0,260}flex:\s*1 1 auto/, '宽档缺少按内容宽度分配的 flex 布局');
  assert.match(sidebar, /@container sidebar-nav \(min-width: 358px\)[\s\S]{0,260}\.dir-tab-count\s*\{\s*display:\s*inline/, '宽档未显式放出计数');
  assert.match(sidebar, /class="dir-tab-label-full">\{\{ tab\.label \}\}/, '缺少完整标签节点');
  assert.match(sidebar, /class="dir-tab-label-short">\{\{ tab\.shortLabel \}\}/, '缺少极窄简称节点');
  assert.match(sidebar, /shortLabel:\s*'资料'/, '「原始资料」极窄简称应为「资料」');
  assert.match(sidebar, /:aria-label="`\$\{tab\.label\}，\$\{tab\.count\} 项`"/, '每个页签要保留原名 + 计数的读屏标签');

  assert.match(ruleBody(sidebar, '.sidebar-titlebar'), /flex-wrap:\s*wrap/, '标题栏在窄侧栏/大按钮下应允许换行，不能挤压或截断');
  // 不能用部分 :global 前缀：Vue scoped 可能吞掉后代选择器把样式套到 html 上压塌整页
  assert.doesNotMatch(stripComments(sidebar), /:global\(html\.native-system-bars\)/, '原生壳样式禁止用部分 :global 前缀');
  assert.match(sidebar, /html\.native-system-bars \.sidebar-multi/, '缺少原生壳桥下的顶栏触屏按钮热区兜底');
  assert.match(sidebar, /html\.native-system-bars \.dir-tab/, '缺少原生壳桥下的分类胶囊触屏高度兜底');
});

test('折叠屏左轨与侧栏继续消费 --safe-top/--safe-left，原生壳恢复旧 232 宽度', () => {
  const home = readSrc('views/Home.vue');
  assert.match(ruleBody(home, '.rail'), /top:\s*var\(--safe-top\)/, '左轨 top 必须让开 --safe-top');
  assert.match(ruleBody(home, '.rail'), /left:\s*var\(--safe-left\)/, '左轨 left 必须让开 --safe-left（横屏左侧挖孔/导航栏）');
  assert.match(ruleBody(home, '.sidebar'), /top:\s*var\(--safe-top\)/, '侧栏 top 必须让开 --safe-top');
  assert.match(home, /\(isTouchPointer\(\) \|\| hasNativeSystemBars\(\)\) && sidebarWidth\.value < DEFAULT_SIDEBAR/, '鸿蒙 ArkWeb 下也要把旧 232 侧栏宽度恢复为默认宽度');
  assert.doesNotMatch(stripComments(home), /:global\(html\.native-system-bars\)/, 'Home 同样禁止部分 :global 前缀');
  assert.match(home, /html\.native-system-bars \.layout\.size-medium \.rail-btn/, '原生壳桥不命中 coarse 时左轨按钮也要有触屏尺寸');
});
