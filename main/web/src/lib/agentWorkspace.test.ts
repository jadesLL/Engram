import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * AI 首页 Agent 工作台护栏（2026-11-30）。
 *
 * 用户口径：
 *   - 首页提问直接开新对话，不接上次会话；
 *   - 首页只负责「问」：右侧不放「今天」，也不放修改预览（预览属于 Agent 工作台）；
 *   - 打开 Agent 后是左中右三栏：左栏知识库/历史对话、中栏对话、右栏修改预览（可收起）。
 *
 * 三栏是跨四个组件拼出来的，这里锁接线，避免以后单改一处把工作台拆散：
 *   Home.vue（几何/让位）→ Sidebar.vue（页签 + 历史插槽）→ ChatSessionPanel.vue（列表）
 *   Home.vue → ChatDrawer.vue（中间对话）→ AgentChangePreview.vue（右栏预览）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

const home = readSrc('views/Home.vue');
const sidebar = readSrc('components/Sidebar.vue');
const drawer = readSrc('components/ChatDrawer.vue');
const homeAi = readSrc('components/HomeAi.vue');
const homeBoard = readSrc('components/HomeBoard.vue');
const editor = readSrc('views/EditorView.vue');
const preview = readSrc('components/AgentChangePreview.vue');
const panel = readSrc('components/ChatSessionPanel.vue');

test('首页提问打开工作台时左栏直接停在历史对话', () => {
  // 首页提问 = 每次开一条新会话：进工作台先看到它，不用再点「会话列表」
  assert.match(homeAi, /emit\('open-agent', \{ tab: 'history' \}\)/, '首页提问没有请求左栏停在历史对话');
  assert.match(homeAi, /\(e: 'open-agent', detail\?: AgentOpenDetail\)/, 'HomeAi 的 open-agent 没有透传要求');
  assert.match(homeBoard, /emit\('open-agent', detail\)/, 'HomeBoard 没有把要求转给宿主');
  assert.match(editor, /detail\?\.tab === 'history'[\s\S]{0,80}?requestAgentHistoryTab/, '宿主没有把历史对话要求交给工作台');
  assert.match(home, /const workspaceEntryTab = ref<'kb' \| 'history'>\('kb'\)/, '工作台没有记住进入时的页签');
  assert.match(home, /sidebarTab\.value = entryTab/, '进工作台没有按首页提问落到历史对话');
  assert.match(home, /entryTab === 'history' \|\| workspaceSidebarRoom/, '首页提问进来侧栏让位时没有把它放回来');
});

test('Home 把工作台三栏接起来：左栏页签 + 中栏对话 + 右栏预览', () => {
  assert.match(home, /'agent-workspace': agentWorkspace/, 'Home 没有挂工作台布局类');
  assert.match(home, /--agent-preview-w/, 'Home 没有给预览栏留宽度变量');
  assert.match(home, /<AgentChangePreview[\s\S]{0,120}?v-if="agentWorkspace"/, 'Home 没有渲染右侧修改预览');
  assert.match(home, /v-show="workspacePreviewOn"/, '预览收起时没有保留组件状态（应 v-show，不是直接卸载）');
  assert.match(home, /@collapse="collapseWorkspacePreview"/, '预览栏自己的收起按钮没有接到 Layout');
  assert.match(home, /<ChatSessionPanel variant="sidebar"/, '左栏历史对话没有接会话列表组件');
  assert.match(home, /<template #history>/, 'Sidebar 没有收到历史对话插槽');
  assert.match(home, /:tabs="sidebarTabs"/, 'Sidebar 没有收到知识库/历史对话页签');
  assert.match(home, /:active-tab="sidebarTab"/, 'Sidebar 没有收到当前页签');
  assert.match(home, /:workspace="agentWorkspace"/, 'ChatDrawer 不知道自己在工作台里');
  assert.match(home, /@toggle-history="toggleWorkspaceHistory"/, '对话头部的会话按钮没有接到左栏页签');
});

test('满窗 Agent 一律是工作台（不限入口路由），窄窗口自动让位', () => {
  // 2026-11-30 用户口径：从侧边栏 AI 打开最大化，和从 AI 首页打开是同一个页面——
  // 文章 / 设置等页面把停靠卡片点「全屏」也进三栏工作台，不再只认 AI 首页路由
  const workspaceBlock = home.match(/const agentWorkspace = computed\(\(\) =>[\s\S]*?\n\);/)?.[0] || '';
  assert.ok(workspaceBlock, 'Home 里找不到 agentWorkspace 定义');
  assert.doesNotMatch(workspaceBlock, /route\./, '工作台仍被当前路由限定（全屏入口会得到另一套页面）');
  assert.match(workspaceBlock, /app\.chatDrawerMode === 'full'/, '工作台没有限定满窗形态');
  assert.match(workspaceBlock, /sizeClass\.value === 'expanded'/, '工作台没有限定 expanded 档');
  assert.match(workspaceBlock, /!app\.sidebarFull/, '知识库满窗时工作台应让位');
  assert.match(home, /MIN_CHAT_WITH_PREVIEW/, '工作台没有给对话保留最小可读宽度');
  assert.match(home, /workspaceSqueezesSidebar/, '工作台没有侧栏让位判断');
  assert.match(home, /previewSuppressed/, '工作台没有窄窗口收起预览的退化路径');
  assert.match(home, /previewCollapsed/, '工作台没有「用户主动收起预览」的状态');
  assert.match(home, /@toggle-preview="toggleWorkspacePreview"/, '对话头部的预览开关没有接到 Layout');
  // 工作台自动展开的侧栏在退出时恢复原状（设置页等入口不会留下一条多出来的知识库栏）
  assert.match(home, /workspaceAutoOpenedSidebar\.value && !app\.sidebarFull\) app\.sidebarOpen = false/, '退出工作台没有收回自动展开的侧栏');
});

test('ChatDrawer 在工作台里不重复显示会话列表，头部按钮切左栏', () => {
  assert.match(drawer, /v-if="chat\.sessionPanelOpen && !workspace"/, '工作台里聊天抽屉仍会弹出第二份会话列表');
  assert.match(drawer, /workspace \? emit\('toggle-history'\) : chat\.toggleSessionPanel\(\)/, '头部会话按钮没有在工作台里切左栏');
  assert.match(drawer, /\(e: 'toggle-history'\): void/, 'ChatDrawer 没有声明 toggle-history');
  assert.match(drawer, /\(e: 'toggle-preview'\): void/, 'ChatDrawer 没有声明 toggle-preview');
  assert.match(drawer, /workspace[\s\S]{0,80}?preview-toggle/, '工作台里没有渲染预览开关按钮');
});

test('Sidebar 提供知识库/历史对话页签与历史插槽，且只在工作台出现', () => {
  assert.match(sidebar, /props\.tabs\.length/, 'Sidebar 没有按传入页签渲染切换');
  assert.match(sidebar, /<slot v-if="historyMode" name="history" \/>/, 'Sidebar 没有历史对话插槽');
  assert.match(sidebar, /emit\('select-tab', tab\.key\)/, 'Sidebar 页签没有发出切换事件');
  assert.match(sidebar, /const historyMode = computed\(\(\) => props\.tabs\.length > 0 && props\.activeTab === 'history'\)/, 'Sidebar 历史模式判定不对');
});

test('会话列表抽成独立组件：抽屉与左栏共用，不再各写一套', () => {
  assert.match(drawer, /import ChatSessionPanel from '\.\/ChatSessionPanel\.vue'/, 'ChatDrawer 没有复用 ChatSessionPanel');
  assert.match(panel, /variant\?: 'drawer' \| 'sidebar'/, 'ChatSessionPanel 没有左右两种形态');
  assert.match(panel, /emit\('new-session'\)/, '左栏历史对话没有新建对话入口');
  assert.doesNotMatch(drawer, /class="session-panel"/, 'ChatDrawer 还留着一份内联会话列表');
});

test('AI 首页只负责问：没有「今天」，也没有修改预览', () => {
  assert.doesNotMatch(homeAi, /class="ai-today"|aria-label="今天"/, 'AI 首页还留着「今天」右栏');
  assert.doesNotMatch(homeAi, /AgentChangePreview|class="ai-preview"/, 'AI 首页又放回了修改预览：预览只属于 Agent 工作台');
  assert.match(homeAi, /grid-template-columns: minmax\(0, 920px\)/, '首页没有回到单列问答布局');
  // 宽屏右半边不能空出一大片：整块问答区收在 920px 并居中（2026-11-30 用户口径）
  assert.match(homeAi, /\.home-ai \{[^}]*max-width: 920px[^}]*margin-inline: auto/, '首页问答区没有在宽屏居中');
});

test('修改预览：接页面变更事件、按差分标记改动段落', () => {
  assert.match(preview, /openPageStream\(/, '预览没有订阅页面变更事件');
  assert.match(preview, /ev\.type !== 'page-changed'/, '预览没有过滤 page-changed');
  assert.match(preview, /diffAddedLines\(/, '预览没有按写入前后做差分');
  assert.match(preview, /classList\.add\('cp-changed'\)/, '预览没有标记改动段落');
  assert.match(preview, /scroller\.scrollTo\(/, '预览没有滚到改动位置');
  assert.match(preview, /\/api\/pages\/\$\{encodeURIComponent\(id\)\}/, '预览没有读取页面正文');
});
