import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTENT_RAIL_INSET,
  CONTENT_SIDEBAR_INSET,
  DRAWER_GAP,
  DRAWER_INSET,
  FULL_SNAP_RATIO,
  MIN_CONTENT_WITH_DOCK,
  MIN_DRAWER_WIDTH,
  clampDrawerWidth,
  chatDismissOnOutside,
  chatDrawerModeForContext,
  chatModeOnNavigation,
  defaultDrawerWidth,
  dockContentInset,
  dockContentRoom,
  dockMaxWidth,
  dockShouldYieldSidebar,
  preferredDrawerWidth,
  resolveDockWidth,
} from './chatDrawer.ts';

const RAIL = CONTENT_RAIL_INSET;

test('悬浮宽度上限 = min(窗口 70%, 给正文保底后的余量)', () => {
  assert.equal(FULL_SNAP_RATIO, 0.7);
  // 1440 的 70% 是 1008，但扣掉 52px 无缝图标栏与 420 正文后只剩 948
  assert.equal(dockMaxWidth(1440, RAIL), 948);
  // 窄窗口里正文保底优先：860 时卡片最多 368，正文 420
  assert.equal(dockMaxWidth(860, RAIL), 368);
  assert.equal(dockContentRoom(860, RAIL, 368), MIN_CONTENT_WITH_DOCK);
  // 上限永远不低于最小宽度
  assert.equal(dockMaxWidth(400, RAIL), MIN_DRAWER_WIDTH);
  assert.equal(dockMaxWidth(Number.NaN, RAIL), MIN_DRAWER_WIDTH);
});

test('dockMaxWidth 把知识库栏占位也算进去：三栏并排时卡片不能再吃掉正文', () => {
  // 1440 窗口 + 280 侧栏 + 52px 无缝左轨：上限 668，正文仍有 420
  const withSidebar = 280 + CONTENT_SIDEBAR_INSET;
  assert.equal(dockMaxWidth(1440, withSidebar), 668);
  assert.equal(dockContentRoom(1440, withSidebar, 668), MIN_CONTENT_WITH_DOCK);
});

test('clampDrawerWidth 收敛到 [320, 上限] 并取整', () => {
  assert.equal(clampDrawerWidth(461.4, 1440, RAIL), 461);
  assert.equal(clampDrawerWidth(100, 1440, RAIL), MIN_DRAWER_WIDTH);
  assert.equal(clampDrawerWidth(2000, 1440, RAIL), 948);
  assert.equal(clampDrawerWidth(Number.NaN, 1440, RAIL), MIN_DRAWER_WIDTH);
});

test('默认宽度跟随窗口，且落在 360–520 与上限之内', () => {
  assert.equal(defaultDrawerWidth(1440, RAIL), 461);
  assert.equal(defaultDrawerWidth(2560, RAIL), 520);
  // 860（桌面最小窗口）：扣掉 52px 无缝左轨后上限 368，默认 360 放得下，正文保住 ≥420
  assert.equal(defaultDrawerWidth(860, RAIL), 360);
  assert.equal(defaultDrawerWidth(800, RAIL), MIN_DRAWER_WIDTH);
  // 窗口很窄时上限（70% / 正文保底）优先，不会越过满窗线
  assert.equal(defaultDrawerWidth(420, RAIL), MIN_DRAWER_WIDTH);
});

test('preferredDrawerWidth 只受 70% 约束，用来判断三栏放不放得下', () => {
  assert.equal(preferredDrawerWidth(1440, null), 461);
  assert.equal(preferredDrawerWidth(1440, 2000), 1008);
  assert.equal(preferredDrawerWidth(860, null), 360);
  assert.equal(preferredDrawerWidth(860, 600), 600);
  // 70% 比最小宽度还小时仍取最小宽度
  assert.equal(preferredDrawerWidth(420, null), MIN_DRAWER_WIDTH);
});

test('resolveDockWidth：有偏好用偏好，没有就跟随窗口', () => {
  assert.equal(resolveDockWidth(1440, 600, RAIL), 600);
  assert.equal(resolveDockWidth(1440, 2000, RAIL), 948);
  assert.equal(resolveDockWidth(1440, null, RAIL), defaultDrawerWidth(1440, RAIL));
  assert.equal(resolveDockWidth(1440, undefined, RAIL), defaultDrawerWidth(1440, RAIL));
  assert.equal(resolveDockWidth(1440, Number.NaN, RAIL), defaultDrawerWidth(1440, RAIL));
});

test('dockContentInset：卡片宽 + 贴边 + 呼吸，非法值不炸', () => {
  assert.equal(dockContentInset(461), 461 + DRAWER_INSET + DRAWER_GAP);
  assert.equal(dockContentInset(0), DRAWER_INSET + DRAWER_GAP);
  assert.equal(dockContentInset(Number.NaN), DRAWER_INSET + DRAWER_GAP);
});

test('dockShouldYieldSidebar：三栏放不下时侧栏让位，放得下就保留', () => {
  // 用户报障现场：860 窗口 + 343 侧栏 + 360 卡片 → 正文只剩 65
  assert.equal(dockShouldYieldSidebar(860, 343, 360), true);
  // 1120 也不够（388）
  assert.equal(dockShouldYieldSidebar(1120, 280, 360), true);
  // 1200 刚够（444），不要无谓地收起目录
  assert.equal(dockShouldYieldSidebar(1200, 280, 384), false);
  // 常见桌面宽度更不该动
  assert.equal(dockShouldYieldSidebar(1440, 280, 461), false);
});

test('rail ✨ 的展开形态按页面上下文走：文档 / 文章侧边栏，首页 / 设置满窗', () => {
  // 页面（阅读或编辑）与文件预览：右侧侧边栏，不遮正文
  assert.equal(chatDrawerModeForContext({ pageId: 'page-1' }), 'dock');
  assert.equal(chatDrawerModeForContext({ filePath: '原始资料/合同.pdf' }), 'dock');
  assert.equal(chatDrawerModeForContext({ pageId: 'page-1', filePath: '' }), 'dock');
  // 首页、设置、收集箱等非文档页面：满窗
  assert.equal(chatDrawerModeForContext({}), 'full');
  assert.equal(chatDrawerModeForContext({ pageId: '', filePath: '' }), 'full');
  assert.equal(chatDrawerModeForContext({ pageId: undefined, filePath: undefined }), 'full');
});

test('导航到文档/文章页时满窗转并排，其它导航仍按原规则最小化', () => {
  // 编辑页（/page/:id）与文件预览（/page?file=…）都算「去写这一篇」
  assert.equal(chatModeOnNavigation({ path: '/page/abc' }), 'dock');
  assert.equal(chatModeOnNavigation({ path: '/page', query: { file: '原始资料/文档/年报.pdf' } }), 'dock');
  // 首页看板（/page 无 file）、设置、搜索、图谱、收集箱：不保留，按原规则收进胶囊
  assert.equal(chatModeOnNavigation({ path: '/page' }), null);
  assert.equal(chatModeOnNavigation({ path: '/page', query: {} }), null);
  assert.equal(chatModeOnNavigation({ path: '/settings/agent-console' }), null);
  assert.equal(chatModeOnNavigation({ path: '/search', query: { q: 'x' } }), null);
  assert.equal(chatModeOnNavigation({ path: '/graph' }), null);
  assert.equal(chatModeOnNavigation({ path: '/inbox' }), null);
  // /page 前缀不能误伤 /pages 之类的其它路径
  assert.equal(chatModeOnNavigation({ path: '/pages' }), null);
});

test('编辑页的编辑态点正文不收 Agent，阅读模式与其它页面照旧', () => {
  // 编辑态：点正文只是放光标，旁边并排的 Agent 不能消失
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/page/abc' }), false);
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/page/abc', filePath: '' }), false);
  // 阅读模式保留「点正文收起卡片」
  assert.equal(chatDismissOnOutside({ readingMode: true, path: '/page/abc' }), true);
  // 文件预览（/page?file=… 或 /page/:id?file=…）不是编辑态，照旧点外关闭
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/page', filePath: '原始资料/文档/年报.pdf' }), true);
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/page/abc', filePath: '原始资料/文档/年报.pdf' }), true);
  // 非文档页照旧
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/settings/agent-console' }), true);
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/search' }), true);
  assert.equal(chatDismissOnOutside({ readingMode: false, path: '/page' }), true);
  // 手机 / 窄档的叠层抽屉：盖在正文上的临时面板，点外关闭不受编辑态影响
  assert.equal(chatDismissOnOutside({ readingMode: false, overlay: true, path: '/page/abc' }), true);
});

test('ChatDrawer：输入区模型与思考强度下拉使用全局持久记忆，不再只写单会话', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const drawer = fs.readFileSync(path.resolve(here, '..', 'components', 'ChatDrawer.vue'), 'utf8');
  const store = fs.readFileSync(path.resolve(here, '..', 'stores', 'chat.ts'), 'utf8');
  assert.match(drawer, /aria-label="本对话模型"/, '缺少模型下拉');
  assert.match(drawer, /aria-label="本对话思考强度"/, '缺少思考强度下拉');
  assert.match(drawer, /v-if="effortPickerVisible"/, '强度下拉没有按可用模型档位显隐');
  assert.match(drawer, /:model-value="sessionEffortValue"/);
  assert.match(drawer, /:options="sessionEffortOptions"/);
  assert.match(drawer, /@change="onSessionEffortChange"/);
  assert.match(drawer, /chatModelSelectedRoute\(chatModels\.value\)/, '模型当前值没有读取全局记住的选择');
  assert.match(drawer, /chatEffortSelectValue\(chatModels\.value, sessionModel\.value\)/, '强度当前值没有读取全局记住的档位');
  assert.match(drawer, /chatEffortSelectOptions\(chatModels\.value, sessionModel\.value\)/, '强度选项没有按当前模型支持集生成');
  assert.match(drawer, /async function onSessionModelChange\(value: string\)/);
  assert.match(drawer, /chat\.chooseChatModel\(\{ provider: next\.provider, model: next\.model \}\)/, '选模型没有写全局持久偏好');
  assert.match(drawer, /chat\.chooseChatEffort\(nextEffort\)/, '选强度没有写全局持久偏好');
  assert.match(store, /api\.put\('\/api\/assistant\/chat-preference'/, 'chat store 必须把模型/强度选择持久保存到服务端');
  assert.doesNotMatch(drawer, /sessionModel = computed\(\(\) => chat\.snapshot/, '下拉当前值不应来自单会话 session.model（换会话就会变）');
  assert.match(drawer, /watch\([\s\S]{0,80}modelPickerVisible[\s\S]{0,120}loadChatModels\(\)/, '显示选择器前没有自动加载模型目录');
  assert.match(drawer, /engram:agent-models-changed/, '设置页改默认模型/强度后抽屉没有收到刷新通知');
});
