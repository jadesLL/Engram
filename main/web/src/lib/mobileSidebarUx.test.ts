import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 安卓端知识库左侧目录整改（2026-11）。
 *
 * 用户报障原话：「左侧目录基本不可用，和 Windows 版都没对齐；宽屏（折叠屏展开）之后字都没有了；
 * 所有逻辑都要适配手机端交互。」这条护栏锁住整改后的关键声明：
 *  - 折叠屏 medium 常驻栏不再被压成 200px 出头（标题/类目名不再消失）；
 *  - 触屏分区操作收进 ⋯ 动作面板（不再 4 个 44px 图标挤掉类目名）；
 *  - 多选由长按进入、勾选框不再常显；触屏不派发右键菜单；
 *  - 手机启动时不再把桌面侧栏宽度压成 232px 带到大屏；
 *  - 满窗 / 返回键 / 底栏首页都能真正关掉目录（清 sidebarFull，正文恢复可点）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const readSrc = (rel: string) => fs.readFileSync(path.resolve(srcRoot, rel), 'utf8');

/** 取媒体查询块（同文件其它测试的简易写法：本文件里都只有一层花括号） */
function mediaBody(source: string, query: string): string {
  const at = source.indexOf('@media ' + query);
  assert.ok(at >= 0, `找不到 @media ${query}`);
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

test('手机启动不再把侧栏宽度压成 232：桌面宽度偏好原样保留，展开到常驻栏时足够宽', () => {
  const home = readSrc('views/Home.vue');
  // 旧实现 sidebarWidth = clampSidebarWidth(DEFAULT_SIDEBAR)，390px 窗口下 0.4 倍 = 156 → 夹到 232，
  // 这个 232 会一路带到折叠屏展开和桌面侧栏（原始资料类目名直接被 44px 触控按钮挤没）。
  assert.doesNotMatch(
    home,
    /const sidebarWidth = ref\(\s*clampSidebarWidth\(/,
    '侧栏宽度在启动时又按窄视口 clamp 了：手机会把 280 压成 232 并带到大屏',
  );
  assert.match(
    home,
    /const sidebarWidth = ref\([\s\S]{0,260}?Math\.min\(MAX_SIDEBAR, Math\.max\(MIN_SIDEBAR, storedSidebarWidth\)\)/,
    '侧栏宽度没有按「存储值夹到 232–420」初始化',
  );
  // 旧版本已把 232 写进 localStorage：触屏端没有拖宽手柄，升级后直接回到默认宽度
  // （鸿蒙 ArkWeb 不命中 pointer: coarse，凭原生系统栏桥 hasNativeSystemBars() 一并识别触屏壳）
  assert.match(home, /if \(\(isTouchPointer\(\) \|\| hasNativeSystemBars\(\)\) && sidebarWidth\.value < DEFAULT_SIDEBAR\) \{/, '触屏端没有把旧的 232 宽度偏好升级回默认宽度');
});

test('方案 B 目录顶栏与分类标签：去掉多余关闭叉号，标题不断行，触屏热区充足', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  const touch = mediaBody(sidebar, '(hover: none) and (pointer: coarse)');
  assert.match(sidebar, /class="dir-tabs"/, '缺少方案 B 顶部分类标签');
  assert.match(sidebar, /class="dir-subpills"/, '缺少二级筛选胶囊');
  assert.match(sidebar, /class="sidebar-multi"/, '缺少顶栏按需多选按钮');
  assert.match(sidebar, /name="list-checks"/, '顶栏多选按钮不是细线 list-checks 图标');
  // 2026-12 方案 B：去掉多余右上角 ✕（直板机走微信式底栏切页，折叠屏/桌面走无缝左轨 ☰ 与遮罩/返回键）
  assert.doesNotMatch(sidebar, /class="sidebar-close"/, '不应再保留多余的右上角关闭叉号');
  assert.match(sidebar, /\.sidebar-titlebar h2 \{[\s\S]{0,220}?white-space:\s*nowrap;/, '侧栏标题仍允许折行');
  assert.match(touch, /\.sidebar-multi,[\s\S]{0,120}?width:\s*40px;\s*height:\s*40px;/, '触屏顶栏图标热区不足');
});

test('原始资料二级筛选与小号快捷按钮排在同一行：按钮图标化收紧且不挤压胶囊', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  const subpills = sidebar.match(/\.dir-subpills\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(subpills, /flex-wrap:\s*wrap/, '二级筛选容器允许放不下时整组换行（不能截字）');
  assert.match(subpills, /gap:\s*4px/, '二级胶囊行间距收紧以同排容纳快捷按钮');
  assert.doesNotMatch(subpills, /border-bottom/, '二级分类菜单下方不加细分割线，改用留白衔接列表');
  const header = sidebar.match(/\.sidebar-header\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(header, /border-bottom:\s*0/, '二级分类菜单上方（一级凹槽条下方）也不留细分割线，需覆盖 claude-code.css 的 .sidebar-header 底线');
  const subpill = sidebar.match(/\.dir-subpill\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(subpill, /padding:\s*2px 6px/, '二级胶囊内边距收紧，保证 320px 侧栏下一行放得下');
  const quickWrap = sidebar.match(/\.dir-raw-quick\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(quickWrap, /margin-left:\s*auto/, '快捷按钮组靠行右端对齐');
  assert.match(quickWrap, /flex-shrink:\s*0/, '快捷按钮组不可被压缩变形');
  const quickBtn = sidebar.match(/\.dir-quick-btn\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(quickBtn, /width:\s*24px/, '新建/导入按钮宽度收紧为 24px');
  assert.match(quickBtn, /min-height:\s*24px/, '新建/导入按钮高度收紧为 24px');
  assert.match(quickBtn, /padding:\s*0/, '图标按钮内边距为 0（文字交给 tooltip / aria-label）');
  assert.match(sidebar, /\.dir-quick-label\s*\{\s*display:\s*none;\s*\}/, '按钮内文字标签默认视觉隐藏');
  assert.match(sidebar, /v-tooltip="'新建 Markdown 文件（落「文档」）'"/, '新建按钮保留 tooltip 提示');
  assert.match(sidebar, /aria-label="新建 Markdown 文件"/, '新建按钮保留无障碍名称');
  // 触屏规则不能把宽 padding 加回图标按钮导致图标溢出
  const touch = mediaBody(sidebar, '(hover: none) and (pointer: coarse)');
  assert.match(touch, /\.dir-quick-btn\s*\{[\s\S]{0,120}?padding:\s*0;/, '触屏下图标快捷按钮 padding 必须为 0');
});

test('顶栏更多操作面板复用新建 / 上传 / 导出动作', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  assert.match(sidebar, /function openHeaderMoreMenu\(event: MouseEvent\)/, '缺顶栏更多操作面板');
  assert.match(sidebar, /action: \(\) => createFile\(\)/, '更多菜单没有「新建 Markdown 文件」');
  assert.match(sidebar, /action: \(\) => openUpload\(\)/, '更多菜单没有「上传原始资料」');
  assert.match(sidebar, /exportAllFiles\(\)/, '更多菜单没有「导出全部资料」');
  assert.match(sidebar, /openContextMenu\(\{\s*\.\.\.anchor,/, '动作面板没有走统一的 openContextMenu');
});

test('三端统一按需多选：默认不显示不占位勾选圈，进入多选后出现在行右侧', () => {
  const rowFiles = ['components/PageRow.vue', 'components/FileRow.vue'];
  for (const file of rowFiles) {
    const row = readSrc(file);
    assert.match(row, /createLongPress\(\{/, `${file} 没有接长按手势`);
    assert.match(row, /longPress\.start\(e\)/, `${file} 的 pointerdown 没有启动长按判定`);
    assert.match(row, /longPress\.consumeClick\(\)/, `${file} 没有吞掉长按后的松手 click`);
    assert.match(row, /emit\('long-press'/, `${file} 没有向侧栏发 long-press`);
    assert.match(row, /\.check \{\s*display:\s*none;/, `${file} 默认态仍在占位显示勾选框`);
    assert.match(row, /\.check\.visible \{\s*display:\s*inline-flex;/, `${file} 进入多选态后勾选圈没有出现`);
    assert.match(row, /border-radius:\s*999px;/, `${file} 右侧勾选圈不是现代圆形`);
    assert.match(row, /if \(isTouchPointer\(\)\) return;/, `${file} 在触屏上仍会弹右键菜单`);
  }
  const sidebar = readSrc('components/Sidebar.vue');
  assert.match(sidebar, /function longPressPage\(page: any\)/, '侧栏没有长按页面行的处理');
  assert.match(sidebar, /function longPressFile\(file: any\)/, '侧栏没有长按资料行的处理');
  assert.match(sidebar, /@long-press="longPressPage\(entry\.item\)"/, '页面行没有接 long-press');
  assert.match(sidebar, /@long-press="longPressFile\(entry\.item\)"/, '资料行没有接 long-press');
  assert.match(sidebar, /label: '多选',\s*icon: 'list-checks'/, '右键/⋯ 菜单没有细线 list-checks「多选」入口');
});

test('关闭侧栏的唯一收口：返回键 / 首页 / 遮罩 / 左滑都清 sidebarFull', () => {
  const home = readSrc('views/Home.vue');
  assert.match(home, /function closeSidebar\(\) \{[\s\S]{0,180}?app\.setSidebarFull\(false\);[\s\S]{0,120}?app\.sidebarOpen = false;/, 'closeSidebar 没有同时清两个状态');
  for (const snippet of [
    /if \(app\.sidebarFull\) \{\s*closeSidebar\(\);/,                 // 返回键
    /class="mask" @click="closeSidebar\(\)"/,                            // 遮罩
    /if \(shouldClose\) closeSidebar\(\);/,                             // 抽屉左滑
    /@close="closeSidebar\(\)"/,                                         // 侧栏自己的关闭键
  ]) {
    assert.match(home, snippet, '关闭入口没有走 closeSidebar：满窗状态会残留，正文停在 pointer-events:none');
  }
  // 触屏的拖宽手柄是死控件：Home 里还有一处嵌在 ≤768 媒体查询里的触屏块，直接扫全文
  assert.match(
    home,
    /@media \(hover: none\) and \(pointer: coarse\) \{\s*\/\*[\s\S]{0,200}?\.resizer \{\s*display:\s*none;\s*\}/,
    '触屏仍显示拖宽手柄',
  );
});

test('排序弹层与多选态接返回键：先收弹层或退出多选，不连抽屉一起关掉', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  assert.match(sidebar, /import \{ registerBackHandler \} from '\.\.\/lib\/androidBack'/, 'Sidebar 没有接返回键层');
  assert.match(sidebar, /stopSortBack = registerBackHandler\(\(\) => \{[\s\S]{0,260}?if \(sortMenu\.value\.open\)/, '排序弹层没有注册返回键处理器');
  assert.match(sidebar, /if \(selectionMode\.value\) \{\s*clearSelection\(\);\s*return true;/, '多选态没有注册返回键退出');
  assert.match(sidebar, /stopSortBack\?\.\(\);/, 'Sidebar 卸载时没有注销返回键处理器');
});

test('安卓触屏字号/热区：搜索框与满窗行不再是小控件', () => {
  const sidebar = readSrc('components/Sidebar.vue');
  const touch = mediaBody(sidebar, '(hover: none) and (pointer: coarse)');
  assert.match(touch, /\.search-field \{[\s\S]{0,60}?height:\s*44px;/, '触屏搜索框没有 44px 高');
  assert.match(touch, /\.kb-row \{[\s\S]{0,80}?min-height:\s*48px;/, '满窗目录行没有 48dp 热区');
  assert.match(touch, /\.kb-head > \.kb-hint \{\s*display:\s*none;\s*\}/, '触屏满窗头部还写着「Esc 收回」');
});

test('原始资料行不再把日期前缀当标题：md 与非 md 走同一份 documentTitleParts', () => {
  const fileRow = readSrc('components/FileRow.vue');
  assert.match(fileRow, /const documentName = computed\(\(\) => documentFileTitle\(props\.file\.name\)\)/, 'FileRow 没有统一拆日期/扩展名：.txt/.pdf 仍显示原文件名');
  const sidebar = readSrc('components/Sidebar.vue');
  assert.match(sidebar, /function fullItemTitle\(col: any, item: any\) \{[\s\S]{0,260}?return documentFileTitle\(item\.name\)\.name;/, '满窗原始资料列仍按扩展名分支：非 md 会显示原文件名');
});

test('长按行不触发 WebView 原生文本选择：行设置 user-select:none', () => {
  for (const file of ['components/PageRow.vue', 'components/FileRow.vue']) {
    const row = readSrc(file);
    assert.match(row, /user-select: none;/, `${file} 没关掉原生文本选择：长按会同时弹出系统选择手柄`);
    assert.match(row, /-webkit-user-select: none;/, `${file} 缺 -webkit-user-select：旧 WebView 仍会选中文字`);
  }
  assert.match(readSrc('components/Sidebar.vue'), /user-select: none;\s*\n\s*-webkit-user-select: none;/, '满窗目录行没关掉原生文本选择');
});
