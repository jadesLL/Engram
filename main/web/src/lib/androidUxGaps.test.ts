import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 上一轮安卓体验修复遗留的四处边界的护栏（2026-09-28）：
 *   ① 侧栏「页面行」⋯ 菜单缺「下载」→ 触屏上页面根本没法下载
 *   ② 对话抽屉拖宽手柄 8px 命中区在手指上太窄，放大又没有拖动阈值（一碰就改宽）
 *   ③ FilePreview 的 html 类型预览不包表格滚动容器 → 宽表把整个预览区撑宽
 *   ④ 沉浸阅读的两个浮层面板（目录 / 阅读设置）Teleport 到 body 后没有焦点管理：
 *      打开后焦点留在顶栏、Tab 跑回正文、关闭后焦点掉到 body
 * 版式/交互没法用单测跑，沿用 settingsLayout.test.ts 的写法：按源码锁关键声明。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, '..', rel), 'utf8');

test('① 侧栏页面行菜单有「下载」，与资料行同一套动作', () => {
  const sidebar = read('components/Sidebar.vue');
  const menu = sidebar.match(/function onPageContextMenu[\s\S]*?\n\}/);
  assert.ok(menu, '找不到 onPageContextMenu');
  assert.match(
    menu[0],
    /label:\s*'下载'/,
    '页面行菜单没有「下载」：触屏/桌面都只能从资料行下载，Wiki 页面下不下来',
  );
  assert.match(
    menu[0],
    /action:\s*\(\)\s*=>\s*downloadOne\(page\.path\)/,
    '「下载」没接到 downloadOne(page.path)：点了不会有任何反应',
  );
  // 资料行那边早就有下载；两边都留一份「含 N 张图」提示，用户才知道 zip 里有图
  const fileMenu = sidebar.match(/function onFileContextMenu[\s\S]*?\n\}/);
  assert.ok(fileMenu, '找不到 onFileContextMenu');
  assert.match(fileMenu[0], /downloadOne\(file\.path\)/, '资料行的下载被改坏了');
  assert.match(menu[0], /含 \$\{count\} 张图/, '页面行下载少了「含 N 张图」提示：与资料行口径不一致');
});

test('② 拖宽手柄：先过阈值才算拖动，触屏热区放大到 44px', () => {
  const chat = read('components/ChatDrawer.vue');
  assert.match(chat, /const RESIZE_START_THRESHOLD = \d+/, '没有拖动阈值常量');
  const threshold = Number(chat.match(/const RESIZE_START_THRESHOLD = (\d+)/)?.[1] ?? 0);
  assert.ok(threshold >= 4, `阈值太小（${threshold}px）：手指抖动就会改宽，等于没有阈值`);
  assert.match(
    chat,
    /if \(Math\.abs\(dx\) < RESIZE_START_THRESHOLD\) return;/,
    'onResizeMove 不检查阈值：pointerdown 一动就改宽',
  );
  // pointerdown 阶段不能立刻置拖动态，否则「点一下手柄」也会给正文关掉过渡
  const start = chat.match(/function startResize[\s\S]*?\n\}/)?.[0] ?? '';
  assert.doesNotMatch(start, /app\.chatDragging = true/, 'startResize 立刻进了拖动态：点一下手柄宽度就变');
  assert.match(start, /resizePending = true/, 'startResize 没有进入「待定」态');
  assert.match(
    chat,
    /@media \(hover: none\) and \(pointer: coarse\) \{[\s\S]*?\.drawer-resizer \{[\s\S]*?width: 44px/,
    '触屏档没有把拖宽手柄热区放大到 44px',
  );
});

/**
 * ③ 的原始护栏是「FilePreview 的 html 预览也要把宽表包进横滚容器」。2026-10-12 审计把那个分支
 * 整段删了：服务端 /api/files/preview 只产 markdown / image / text / pdf / office / unsupported，
 * `kind === 'html'` 分支永远走不到，而它用 v-html 渲染服务端字符串——一旦服务端将来补上 html
 * 分支，就是同源 XSS 落点。护栏因此改向：**不许它回来**，同时确认真正在用的 markdown 分支
 * 仍在包表格滚动容器（宽表不把预览区撑宽）。
 */
test('③ FilePreview 不再有 html 预览分支，在用的分支仍包表格横滚容器', () => {
  const preview = read('components/FilePreview.vue');
  assert.doesNotMatch(
    preview,
    /v-html/,
    'FilePreview 又出现 v-html：服务端不产 html，该分支是死代码且是同源 XSS 落点（要恢复必须先做消毒）',
  );
  assert.doesNotMatch(preview, /kind === 'html'|kind === "html"/, 'FilePreview 又出现 html 预览分支');
  assert.match(
    preview,
    /wrapTables\(mdEl\.value, 'fp-table-scroll'\)/,
    'md 分支没有包表格滚动容器（宽表会把预览区撑宽，手机上只能整页横拖）',
  );
  // 包出来的容器要有横滚样式
  assert.match(
    preview,
    /\.fp-body\.docx :deep\(\.fp-table-scroll\) \{[\s\S]*?overflow-x: auto/,
    '滚动容器没有 overflow-x: auto，包了也滚不动',
  );
});

test('④ 阅读浮层面板：打开聚焦、Tab 循环、关闭回焦', () => {
  const reading = read('components/ReadingPreview.vue');
  for (const [name, ref] of [['目录', 'outlineSheetRef'], ['阅读设置', 'settingsSheetRef']]) {
    assert.match(reading, new RegExp(`ref="${ref}"`), `${name}面板没有容器引用`);
    assert.match(
      reading,
      new RegExp(`@keydown="onSheetKeydown\\(\\$event, ${ref}\\)"`),
      `${name}面板没有接 Tab 循环：焦点会跑回正文`,
    );
    assert.match(reading, new RegExp(`ref="${ref}"[\\s\\S]{0,320}?tabindex="[^"]*-1`), `${name}面板不能程序化聚焦`);
    assert.match(reading, new RegExp(`ref="${ref}"[\\s\\S]{0,320}?aria-modal`), `${name}面板没标 aria-modal`);
  }
  assert.match(reading, /async function focusSheet\(/, '没有 focusSheet：打开面板不会把焦点送进去');
  assert.match(reading, /function restoreSheetFocus\(/, '没有 restoreSheetFocus：关闭面板后焦点掉到 body');
  assert.match(reading, /moreOpen\.value = true;[\s\S]{0,120}?focusSheet\(settingsSheetRef\.value, moreToolRef\.value\)/, '打开阅读设置没有聚焦面板');
  assert.match(reading, /void focusSheet\(outlineSheetRef\.value, outlineToolRef\.value\)/, '打开目录面板没有聚焦面板');
  assert.match(reading, /function closeOutlinePanel\(\) \{[\s\S]{0,160}?restoreSheetFocus\(\)/, '关闭目录面板没有回焦');
  assert.match(reading, /function closeMore\(\) \{[\s\S]{0,320}?restoreSheetFocus\(\)/, '关闭阅读设置没有回焦');
  // Tab 循环实现本身
  const trap = reading.match(/function onSheetKeydown[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(trap, /event\.key !== 'Tab'/, 'onSheetKeydown 不认 Tab');
  assert.match(trap, /event\.shiftKey/, 'Tab 循环没处理 Shift+Tab（反向出不去/进不来）');
  assert.match(trap, /first\.focus\(\)/, 'Tab 到末尾没有绕回第一个');
  assert.match(trap, /last\.focus\(\)/, 'Shift+Tab 到开头没有绕到最后一个');
});

/**
 * ⑤ 原始资料预览在窄屏（折叠屏外屏 362vp）被撑出屏幕。
 * `.fp-body.docx` 的 `margin: 0 auto` 在列向 flex 容器里不会参与 stretch，auto 宽度按
 * max-content 计算：Markdown 里一条长代码行（如整段 frontmatter）就能把正文列撑到 450px，
 * 右侧文字整块裁掉；顶部文件名同理，列向 flex 的 flex-start 不拉伸，344px 的文件名会伸到
 * 「下载」按钮底下，省略号不生效。两处都必须给确定宽度。
 */
test('⑤ FilePreview 正文列与文件名在窄屏有确定宽度，不被长内容撑出屏幕', () => {
  const preview = read('components/FilePreview.vue');
  const rule = preview.match(/\.fp-body\.docx \{[^}]*\}/)?.[0] ?? '';
  assert.ok(rule, '找不到 .fp-body.docx 规则');
  assert.match(
    rule,
    /width:\s*100%/,
    '.fp-body.docx 没有 width:100%：margin:0 auto 取消 flex stretch，长代码行会把正文列撑出屏幕',
  );
  assert.match(rule, /min-width:\s*0/, '.fp-body.docx 没有 min-width:0：flex 子项仍可能被内容最小宽度顶开');
  const mobile = preview.match(/@media \(max-width: 768px\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(mobile, /\.fp-title \{[^}]*flex:\s*1/, '窄屏 .fp-title 没有 flex:1：文件名会把标题列撑宽');
  assert.match(mobile, /\.fp-name \{[^}]*max-width:\s*100%/, '窄屏 .fp-name 没有 max-width:100%：省略号不生效，会被「下载」按钮压住');
});

/**
 * ⑥ 内置 Agent 控制台窄屏（362vp 手机）：四个分区按钮总宽 380px，容器只有 323px；
 *    原来靠 overflow-x:auto 横滚，首屏「高级」只露出半截，点一下才滚进视野。
 *    窄屏改成换行后四个入口都完整可见。
 */
test('⑥ 内置 Agent 控制台窄屏分区按钮换行，不把「高级」挤出屏幕', () => {
  const view = read('views/AgentConsoleView.vue');
  const mobile = view.match(/@media \(max-width: 768px\) \{[\s\S]*?\.console-nav \{([\s\S]*?)\n  \}/);
  assert.ok(mobile, '找不到窄屏 .console-nav 规则');
  const rule = mobile[1];
  assert.match(rule, /flex-wrap:\s*wrap/, '窄屏分区按钮没有换行：第四个「高级」会超出屏幕');
  assert.match(rule, /overflow:\s*visible/, '窄屏分区按钮仍依赖横滚，首屏会只露出半截');
  assert.doesNotMatch(rule, /overflow-x:\s*auto/, '窄屏分区按钮又切回横向滚动，点一下才滚进视野');
});

/**
 * ⑦ 选择模型等下拉的选项常是异步加载的：展开后选项从 1 个变成多个，宽度/高度变化
 *    但首次 place() 已经算完，菜单会停在屏外；重新落位才能保证始终在视口内。
 */
test('⑦ 下拉选项异步更新后重新落位，首次打开不会停在视口外', () => {
  const select = read('components/ui/AppSelect.vue');
  const optionsWatch = select.match(/watch\(\s*\(\) => props\.options,[\s\S]*?\n\);/)?.[0] ?? '';
  assert.ok(optionsWatch, 'AppSelect 没有监听 options 变化');
  assert.match(optionsWatch, /place\(\)/, '选项变化后没有重新 place()：首次展开可能停在屏幕外');
});
