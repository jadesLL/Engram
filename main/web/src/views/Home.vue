<template>
  <div
    class="layout"
    :class="{
      'sidebar-open': app.sidebarOpen,
      'sidebar-full': app.sidebarFull,
      'sidebar-resizing': sidebarResizing,
      'chat-dock-open': chatDockOpen,
      /* 满窗 Agent 的工作台：左栏知识库/历史对话 + 中栏对话 + 右侧修改预览（不限进入页面） */
      'agent-workspace': agentWorkspace,
      'agent-preview-on': workspacePreviewOn,
      'chat-dragging': app.chatDragging,
      'update-notice-visible': updateNoticeVisible && !desktopShell,
      'settings-open': isActive('/settings'),
      /* 设备矩阵（2026-11）：windowSizeClass 三档由 JS 判定，类名承载布局切换 */
      'size-compact': sizeClass === 'compact',
      'size-medium': sizeClass === 'medium',
      'size-expanded': sizeClass === 'expanded',
      /* 折叠屏（2026-11）：medium 目录打开时两栏并排；桌面姿态（半开横折）上下分区 */
      'two-pane': mediumTwoPane,
      'tabletop': tabletop,
      'tabletop-editor': tabletopEditorOpen,
    }"
    :style="{ '--sidebar-width': sidebarWidth + 'px', '--fold-sidebar-w': foldSidebarWidth + 'px', '--chat-w': app.chatDockWidth + 'px', '--agent-preview-w': workspacePreviewOn ? AGENT_PREVIEW_W + 'px' : '0px' }"
  >
    <!-- 窄图标导航栏：提示一律贴按钮右侧（图标栏只有一列按钮，上/下都会压住相邻图标） -->
    <nav class="rail" aria-label="主导航">
      <!-- 2026-11-17：整条栏拆成上下两枚玻璃胶囊（原来是一个拉满高度的条 + flex spacer，
           中段空得像是断了一截）。上面是导航，下面是全局动作与设置，空白变成有意的分组间隔。 -->
      <div class="rail-cluster rail-cluster-nav">
        <button class="rail-logo" type="button" v-tooltip.right="'回到首页'" aria-label="回到首页" @click="go('/page')">
          <BrandMark :size="30" />
        </button>

        <!-- 侧栏开关 -->
        <button
          class="rail-btn action"
          type="button"
          :class="{ open: app.sidebarOpen }"
          v-tooltip.right="app.sidebarOpen ? '收起侧栏' : '展开侧栏'"
          :aria-label="app.sidebarOpen ? '收起侧栏' : '展开侧栏'"
          :aria-pressed="app.sidebarOpen"
          @click="toggleSidebar"
        >
          <Icon name="pages" :size="19" />
        </button>

        <div class="rail-divider" />

        <!-- 导航组 -->
        <button
          v-for="item in navItems"
          :key="item.key"
          class="rail-btn"
          type="button"
          :class="{ active: item.active }"
          v-tooltip.right="item.title"
          :aria-label="item.title"
          :aria-current="item.active ? 'page' : undefined"
          @click="item.action"
        >
          <Icon :name="item.icon" :size="19" />
          <span v-if="item.dot" class="dot" />
        </button>
      </div>

      <div class="rail-cluster rail-cluster-tools">
        <!-- 内置 Agent（聊天抽屉）：有轮次在跑时按钮上就带状态，抽屉关着也知道它还在干活 -->
        <!-- Agent 的提问（含公司全名核验）弹在对话最下侧，不再单独占一页 -->
        <button
          class="rail-btn"
          type="button"
          :class="{ active: app.chatDrawerOpen || isActive('/agent'), 'is-running': chat.hasRunning }"
          v-tooltip.right="chat.hasRunning ? `${agentName} 正在回复（${chat.runningCount} 个会话）` : agentName"
          :aria-label="chat.hasRunning ? `${agentName}（正在回复）` : agentName"
          @click="openAgent()"
        >
          <Icon name="ai" :size="19" />
          <span v-if="chat.hasRunning" class="rail-running" aria-hidden="true" />
          <span v-if="app.chatUnread" class="dot" />
        </button>

        <!-- 动作/面板组 -->
        <button class="rail-btn action" type="button" v-tooltip.right="'记一条灵感 (Ctrl+N)'" aria-label="记一条灵感" @click="quickNote">
          <Icon name="lightbulb" :size="19" />
        </button>
        <div class="rail-divider" />

        <!-- 设置（导航） -->
        <button
          class="rail-btn"
          type="button"
          :class="{ active: isActive('/settings') }"
          v-tooltip.right="'设置'"
          aria-label="设置"
          :aria-current="isActive('/settings') ? 'page' : undefined"
          @click="go('/settings')"
        >
          <Icon name="settings" :size="19" />
          <span v-if="updateStore.hasNewVersion || sourceHasUpdate || appUpdateStore.hasUpdate" class="dot" />
        </button>
      </div>
    </nav>

    <!-- 文件树侧栏：满窗时同一颗元素变「目录页」（几何在样式里，见 .layout.sidebar-full） -->
    <transition name="sidebar-slide">
      <aside
        ref="sidebarEl"
        v-show="app.sidebarOpen"
        class="sidebar"
        :class="{ 'is-full': app.sidebarFull }"
        :style="{ width: sidebarWidth + 'px' }"
        aria-label="知识库侧边栏"
      >
        <Sidebar
          ref="sidebarRef"
          :inline="mediumTwoPane"
          :compact="sizeClass === 'compact'"
          :tabs="sidebarTabs"
          :active-tab="sidebarTab"
          @select-tab="selectSidebarTab"
          @close="closeSidebar()"
          @new-page="quickNew"
        >
          <template #history>
            <ChatSessionPanel variant="sidebar" @new-session="newWorkspaceSession" />
          </template>
        </Sidebar>
        <!-- 折叠屏 / 平板（medium）无接缝侧盖的右缘拖宽手柄：手指顺手一拉即可展宽至全屏 -->
        <div
          v-if="sizeClass === 'medium' && !app.sidebarFull"
          class="fold-resizer"
          role="separator"
          aria-label="拖动调整目录宽度"
          aria-orientation="vertical"
          @pointerdown="startFoldResize"
        />
      </aside>
    </transition>
    <!-- 拖动分隔条：桌面端 232–640px，且不超过窗口宽度的 60%（满窗时目录已铺满，分隔条让位） -->
    <div
      v-if="app.sidebarOpen && !sidebarOverlay && !app.sidebarFull"
      class="resizer"
      v-tooltip="'拖动调整宽度，双击还原'"
      role="separator"
      aria-label="调整侧边栏宽度"
      aria-orientation="vertical"
      :aria-valuemin="MIN_SIDEBAR"
      :aria-valuemax="sidebarMaxWidth"
      :aria-valuenow="sidebarWidth"
      tabindex="0"
      @mousedown="startResize"
      @dblclick="resetSidebarWidth"
      @keydown.left.prevent="nudgeSidebar(-16)"
      @keydown.right.prevent="nudgeSidebar(16)"
      @keydown.home.prevent="setSidebarWidth(MIN_SIDEBAR)"
      @keydown.end.prevent="setSidebarWidth(sidebarMaxWidth)"
    />
    <transition name="fade">
      <div v-if="app.sidebarOpen && sidebarOverlay && !app.sidebarFull" class="mask" @click="closeSidebar()" />
    </transition>

    <!-- 主内容区：下拉刷新指示器挂在滚动容器里，只有 ≤839 触屏的顶层页会出现 -->
    <main ref="contentEl" class="content">
      <div
        v-if="pullAvailable"
        class="pull-refresh"
        :class="[pullIndicatorClass, { pulling: pullOffset > 0, refreshing }]"
        :style="{ transform: 'translate(-50%, ' + (pullOffset - 46) + 'px)' }"
        aria-hidden="true"
      >
        <span class="pull-ring">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
            <circle class="pull-track" cx="12" cy="12" r="9" />
            <circle
              class="pull-arc"
              cx="12"
              cy="12"
              r="9"
              :style="{ strokeDashoffset: 56.55 * (1 - pullProgress) + 'px' }"
            />
          </svg>
        </span>
        <span class="pull-label">{{ refreshing ? '刷新中…' : pullProgress >= 1 ? '松开刷新' : '下拉刷新' }}</span>
      </div>
      <router-view />
    </main>

    <!-- 折叠屏桌面姿态（半开横折）：上半屏正文、下半屏操作台。
         只由 Viewport Segments 媒体特性启用；不支持该特性的设备不渲染这一块，布局与原来完全一致。 -->
    <section v-if="tabletop" class="tabletop-console" aria-label="操作台">
      <header class="tabletop-head">
        <span class="tabletop-state" aria-hidden="true" />
        <strong class="tabletop-title">{{ tabletopTitle }}</strong>
        <span class="tabletop-hint">下半屏是操作台，上半屏保持正文可见</span>
      </header>
      <div class="tabletop-actions">
        <button
          v-for="action in tabletopActions"
          :key="action.key"
          type="button"
          class="tabletop-action"
          @click="action.action"
        >
          <Icon :name="action.icon" :size="20" />
          <span>{{ action.label }}</span>
        </button>
      </div>
    </section>

    <UpdateNotice @change="onUpdateNoticeChange" />

    <!-- 内置 Agent 聊天抽屉：桌面端是右侧悬浮卡片（正文让出它的宽度，不遮内容），<840px 覆盖正文；
         开合动画 drawer-slide 与左侧栏同一套节奏，具体样式在 ChatDrawer 里 -->
    <transition name="drawer-slide">
      <ChatDrawer
        v-if="app.chatDrawerOpen"
        :overlay="sidebarOverlay"
        :dock-reserved-left="dockReservedLeft"
        :workspace="agentWorkspace"
        :history-open="sidebarTab === 'history'"
        :preview-open="workspacePreviewOn"
        :preview-disabled="previewSuppressed"
        @toggle-history="toggleWorkspaceHistory"
        @toggle-preview="toggleWorkspacePreview"
      />
    </transition>

    <!-- Agent 工作台右栏：Agent 写入知识库时实时预览被改的页面与段落。
         满窗 Agent（任一进入页面）且左右两栏放得下时出现；放不下时侧栏让位或预览暂时收起。 -->
    <AgentChangePreview
      v-if="agentWorkspace"
      v-show="workspacePreviewOn"
      class="agent-preview"
      @collapse="collapseWorkspacePreview"
    />

    <!-- 内置 Agent 最小化后的常驻状态：有轮次在跑时任何视图都看得到，点它回到对话 -->
    <AgentStatusPill />

    <CommandPalette
      v-if="commandPaletteOpen"
      :agent-name="agentName"
      @close="commandPaletteOpen = false"
      @quick-note="quickNote"
      @new-page="quickNew"
      @open-agent="openAgent"
    />

    <AppContextMenu />

    <!-- 移动端底部导航（2026-11 安卓改版：五项）：
         首页 / 知识库 / 收集箱 / Agent / 我的。聊天抽屉打开时整条让位，避免盖住输入区。 -->
    <nav class="bottom-nav" :class="{ 'chat-open': app.chatDrawerOpen }" aria-label="主导航">
      <!-- 当前所在的分区要看得出来（手机 App 的底部标签栏惯例）：选中项图标与文字用强调色 -->
      <button
        v-for="item in bottomItems"
        :key="item.key"
        type="button"
        :class="{ active: item.active }"
        :aria-current="item.active ? 'page' : undefined"
        :aria-label="item.title || item.label"
        @click="item.action"
      >
        <span class="bn-icon">
          <Icon :name="item.icon" :size="20" />
          <span v-if="item.running" class="bn-running" aria-hidden="true" />
          <span v-else-if="item.dot" class="bn-dot" aria-hidden="true" />
        </span>
        <span>{{ item.label }}</span>
      </button>
    </nav>

    <!-- 手机新建 FAB（≤839、首页、知识库抽屉收起时）：底栏在时抬到栏上方 88px，medium 贴右下 24px -->
    <transition name="fab-pop">
      <button v-if="newFabVisible" class="new-fab" type="button" aria-label="新建" @click="openNewSheet">
        <Icon name="plus" :size="20" />
        <span>新建</span>
      </button>
    </transition>

    <!-- 「新建」选择面板（2026-11 安卓改版）：一个入口一件事——新建页面 / 记灵感 / 收进收集箱 / 扫码绑定 -->
    <Teleport to="body">
      <transition name="fade">
        <div v-if="newSheetOpen" class="new-mask" @click="newSheetOpen = false" />
      </transition>
      <transition name="more-sheet">
        <div
          v-if="newSheetOpen"
          class="new-sheet"
          :class="{ 'no-nav': sizeClass !== 'compact' }"
          role="dialog"
          aria-modal="true"
          aria-label="新建"
        >
          <div class="new-sheet-bar" />
          <div class="new-sheet-head">
            <h2 class="new-sheet-title">新建</h2>
            <button class="new-sheet-close" type="button" aria-label="关闭新建面板" @click="newSheetOpen = false">
              <Icon name="x" :size="20" />
            </button>
          </div>
          <div class="new-sheet-actions">
            <button
              v-for="action in newActions"
              :key="action.key"
              type="button"
              class="new-action"
              @click="runNewAction(action.action)"
            >
              <span class="new-action-icon"><Icon :name="action.icon" :size="20" /></span>
              <span class="new-action-main">
                <span class="new-action-title">{{ action.label }}</span>
                <span v-if="action.sub" class="new-action-sub">{{ action.sub }}</span>
              </span>
              <Icon name="chevron-right" :size="18" class="new-action-chevron" />
            </button>
          </div>
        </div>
      </transition>
    </Teleport>

    <!-- 移动端「我的」面板（2026-11 安卓改版）：替代原来的「更多」九宫格。
         账户行只读展示；快捷动作是「新建页面 / 记一条灵感」；其余入口逐行列出，行高 ≥52px。 -->
    <Teleport to="body">
      <transition name="fade">
        <div v-if="moreOpen" class="more-mask" @click="moreOpen = false" />
      </transition>
      <transition name="more-sheet">
        <div v-if="moreOpen" class="more-sheet" role="dialog" aria-modal="true" aria-label="我的">
          <div class="more-sheet-bar" />
          <div class="more-sheet-head">
            <h2 class="more-sheet-title">我的</h2>
            <button class="more-sheet-close" type="button" aria-label="关闭我的面板" @click="moreOpen = false">
              <Icon name="x" :size="20" />
            </button>
          </div>

          <div class="more-account">
            <span class="more-avatar" aria-hidden="true">{{ accountInitial }}</span>
            <span class="more-account-main">
              <span class="more-account-name">{{ accountName }}</span>
              <span class="more-account-sub">{{ accountSyncLine }}</span>
            </span>
          </div>

          <div class="more-quick">
            <button type="button" @click="runQuick(quickNew)">
              <span class="more-quick-icon"><Icon name="plus" :size="18" /></span>
              <span>新建页面</span>
            </button>
            <button type="button" @click="runQuick(quickNote)">
              <span class="more-quick-icon"><Icon name="lightbulb" :size="18" /></span>
              <span>记一条灵感</span>
            </button>
          </div>

          <div class="more-list">
            <button
              v-for="item in moreItems"
              :key="item.key"
              type="button"
              class="more-row"
              @click="item.action"
            >
              <span class="more-row-icon">
                <Icon :name="item.icon" :size="19" />
                <span v-if="item.dot" class="more-dot" aria-hidden="true" />
              </span>
              <span class="more-row-main">
                <span class="more-row-title">{{ item.label }}</span>
                <span v-if="item.sub" class="more-row-sub">{{ item.sub }}</span>
              </span>
              <Icon name="chevron-right" :size="18" class="more-row-chevron" />
            </button>

            <!-- 外观：三选直接生效（跟随系统 / 浅色 / 深色），复用 app.setTheme 的既有主题逻辑 -->
            <div class="more-appearance">
              <div class="more-row more-row-static">
                <span class="more-row-icon"><Icon name="sun" :size="19" /></span>
                <span class="more-row-main">
                  <span class="more-row-title">外观</span>
                  <span class="more-row-sub">{{ themeLabel }}</span>
                </span>
              </div>
              <div class="more-theme" role="radiogroup" aria-label="外观">
                <button
                  v-for="opt in themeOptions"
                  :key="opt.value"
                  type="button"
                  role="radio"
                  :aria-checked="app.theme === opt.value"
                  :class="{ active: app.theme === opt.value }"
                  @click="app.setTheme(opt.value)"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, defineAsyncComponent, onMounted, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '../stores/app';
import { useChatStore } from '../stores/chat';
import { useInboxStore } from '../stores/inbox';
import { useUpdateStore } from '../stores/update';
import { useAppUpdateStore } from '../stores/appUpdate';
import { useHomeBoardStore, flushHomeBoardWrite } from '../stores/homeBoard';
import { useTasksStore } from '../stores/tasks';
import { useSyncStore } from '../stores/sync';
import { useServerUpdateStore } from '../stores/serverUpdate';
import {
  UPDATE_CHECK_POKE_DEBOUNCE_MS,
  UPDATE_CHECK_STARTUP_MS,
  backoffDelay,
  nextBackoffIndex,
} from '../lib/updateCadence';
import { api } from '../api';
import { openPageStream } from '../lib/events';
import { createFreshnessProbe } from '../lib/freshness';
import { notify } from '../lib/notify';
import { promptDialog } from '../lib/confirm';
import { createIdeaNote } from '../lib/quickNote';
import { isLocalShellRuntime, loadRuntimeCapabilities, useRuntimeCapabilities } from '../lib/capabilities';
import { haptic } from '../lib/haptics';
import { isTouchPointer, useTouchPointer } from '../lib/pointer';
import { hasNativeSystemBars } from '../lib/systemInsets';
import { syncStatusView } from '../lib/syncStatus';
import { syncChannelView } from '../lib/syncChannel';
import { windowSizeClassFor } from '../lib/windowSizeClass';
import { openAgentChat } from '../lib/agentOpen';
import { registerBackHandler } from '../lib/androidBack';
import {
  CONTENT_RAIL_INSET,
  CONTENT_SIDEBAR_INSET,
  MIN_CONTENT_WITH_DOCK,
  dockContentRoom,
  preferredDrawerWidth,
} from '../lib/chatDrawer';
import Sidebar from '../components/Sidebar.vue';
import ChatSessionPanel from '../components/ChatSessionPanel.vue';
const ChatDrawer = defineAsyncComponent(() => import('../components/ChatDrawer.vue'));
const AgentChangePreview = defineAsyncComponent(() => import('../components/AgentChangePreview.vue'));
const CommandPalette = defineAsyncComponent(() => import('../components/CommandPalette.vue'));
import AgentStatusPill from '../components/AgentStatusPill.vue';
import AppContextMenu from '../components/AppContextMenu.vue';
import UpdateNotice from '../components/UpdateNotice.vue';
import Icon from '../components/Icon.vue';
import BrandMark from '../components/BrandMark.vue';

const route = useRoute();
const router = useRouter();
const app = useAppStore();
const updateStore = useUpdateStore();
const appUpdateStore = useAppUpdateStore();
const updateNoticeVisible = ref(false);
const sourceHasUpdate = ref(false);
const commandPaletteOpen = ref(false);
/* 桌面端（有 wikiDesktop 桥）：更新入口渲染进融合标题栏，不再浮在正文上方，正文也就无需为它让出顶部间距 */
const desktopShell = Boolean((window as any).wikiDesktop);
const chat = useChatStore();
const inbox = useInboxStore();
const homeBoard = useHomeBoardStore();
const homeTasks = useTasksStore();
const sync = useSyncStore();
const serverUpdate = useServerUpdateStore();

/** 退到后台 / 关页面前把去抖中的布局写补上（同步 store 的 flush，见 stores/homeBoard.ts） */
function flushHomeBoardOnHide() {
  if (document.visibilityState === 'hidden') void flushHomeBoardWrite();
}
const { capabilities } = useRuntimeCapabilities();
const agentName = computed(() => capabilities.value.agentMode === 'hub' ? '服务器 Agent' : capabilities.value.agentMode === 'unavailable' ? 'Agent' : '内置 Agent');
const sidebarRef = ref<InstanceType<typeof Sidebar>>();
const sidebarEl = ref<HTMLElement>();

/**
 * 抽屉「往左一推就收」的手势（2026-09-29）：手机 App 里从左侧拉出来的抽屉，习惯是横滑推回去。
 * 只认浮层档（桌面栏不参与），并且**纵向优先**——手指明显在上下走就交回列表滚动，
 * 否则整列页面会滑不动。判定通过后由我们接管这次触摸（preventDefault），松手过阈值才真的收起。
 */
let detachSidebarSwipe: (() => void) | null = null;

function installSidebarSwipe(el: HTMLElement) {
  let startX = 0;
  let startY = 0;
  let dx = 0;
  let intent: 'none' | 'swipe' | 'scroll' = 'none';

  const reset = () => {
    intent = 'none';
    dx = 0;
    el.style.transition = '';
    el.style.transform = '';
  };

  const onStart = (event: TouchEvent) => {
    if (!sidebarOverlay.value || !app.sidebarOpen || event.touches.length !== 1) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
    intent = 'none';
    dx = 0;
  };

  const onMove = (event: TouchEvent) => {
    if (intent === 'scroll' || event.touches.length !== 1) return;
    if (!sidebarOverlay.value || !app.sidebarOpen) return;
    const moveX = event.touches[0].clientX - startX;
    const moveY = event.touches[0].clientY - startY;
    if (intent === 'none') {
      if (Math.abs(moveX) < 10 && Math.abs(moveY) < 10) return;
      // 横向位移明显大于纵向才算「横滑」，否则让列表自己滚
      intent = Math.abs(moveX) > Math.abs(moveY) * 1.4 ? 'swipe' : 'scroll';
      if (intent === 'scroll') return;
    }
    dx = Math.min(0, moveX);
    if (dx < 0) event.preventDefault();
    el.style.transition = 'none';
    el.style.transform = `translateX(${dx}px)`;
    // 滑到一半就已经看不清了：顺带把抽屉压淡，收起的意图更明确
    el.style.opacity = String(Math.max(0.55, 1 + dx / 320));
  };

  const onEnd = () => {
    if (intent !== 'swipe') {
      reset();
      return;
    }
    const shouldClose = dx < -72;
    el.style.transition = 'transform 180ms cubic-bezier(0.2, 0, 0, 1), opacity var(--motion-base) var(--ease-standard)';
    el.style.transform = '';
    el.style.opacity = '';
    if (shouldClose) closeSidebar();
    window.setTimeout(() => {
      el.style.transition = '';
    }, 220);
    intent = 'none';
    dx = 0;
  };

  el.addEventListener('touchstart', onStart, { passive: true });
  el.addEventListener('touchmove', onMove, { passive: false });
  el.addEventListener('touchend', onEnd);
  el.addEventListener('touchcancel', onEnd);
  return () => {
    el.removeEventListener('touchstart', onStart);
    el.removeEventListener('touchmove', onMove);
    el.removeEventListener('touchend', onEnd);
    el.removeEventListener('touchcancel', onEnd);
  };
}
/** 安卓返回键接管层的注销函数（组件卸载时注销，避免路由重进后残留旧闭包） */
let stopBackHandler: (() => void) | null = null;

/* ===== 文件提取进度：只在对应文件旁显示，系统后台处理不提供通用队列界面 ===== */
let homeDisposed = false;
let jobPollStopped = true;
let jobTimer: ReturnType<typeof setTimeout> | undefined;
let initialCaptureTimer: number | undefined;
let routeCaptureTimer: number | undefined;
async function pollJobs() {
  if (homeDisposed || jobPollStopped) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  await app.refreshJobs();
  const extracting = app.jobs.active.some((job: any) => job.kind === 'extract_file');
  if (!jobPollStopped && !homeDisposed) jobTimer = setTimeout(pollJobs, extracting ? 1500 : 6000);
}

/* ===== 侧栏宽度拖拽 ===== */
const MIN_SIDEBAR = 232;
const MAX_SIDEBAR = 640;
const DEFAULT_SIDEBAR = 320;
const MIN_FOLD_SIDEBAR = 320;
const viewportWidth = ref(window.innerWidth);
/*
 * 设备矩阵（2026-11 安卓改版）：按 lib/windowSizeClass 的 600 / 840 三档给壳层换骨架，
 * 不再用「768 / 1024 两个宽度布尔」各写一套（用户报障：折叠屏展开瞬间界面会跳一套语言）。
 *   compact  <600   手机竖屏 / 折叠屏合上：五项底栏 + 抽屉侧栏（CSS 见 ≤768 兜底块）
 *   medium   600–839 折叠屏展开 / 手机横屏 / 小平板：rail + 无底栏；侧栏仍是浮层抽屉
 *   expanded ≥840   平板横屏 / 桌面网页：rail + 常驻侧栏（桌面三栏，行为不变）
 * CSS 侧用 .layout.size-* 类承接（见样式里的「设备矩阵」段）；窗口变化由 onWindowResize 同步。
 */
const sizeClass = computed(() => windowSizeClassFor(viewportWidth.value));
/** 侧栏浮层：<840（compact + medium 都是抽屉）；≥840 走常驻侧栏，正文按侧栏宽度让位 */
const sidebarOverlay = computed(() => sizeClass.value !== 'expanded');

/* ===== 折叠屏（2026-11）：Viewport Segments + medium 双栏 =====
 * 三件事都只在设备真的报告了对应能力时启用，普通手机 / 桌面 / 网页端完全不受影响：
 *  - medium 目录打开 → 两栏并排（不再全屏遮罩）；
 *  - 竖折（左右两段）→ 两栏分界对齐铰链，两侧各留 6px、合计 12px 安全缝；
 *  - 半开横折（上下两段）→ 桌面姿态：上半屏正文、下半屏操作台。
 */
const segmentQuery = window.matchMedia('(horizontal-viewport-segments: 2)');
const tabletopPosture = ref(segmentQuery.matches);
function onSegmentChange(event: MediaQueryListEvent) {
  tabletopPosture.value = event.matches;
}
/** 桌面姿态（半开横折）：只在 medium/expanded 启用；compact 仍走底栏，避免出现两套底部操作 */
const tabletop = computed(() => tabletopPosture.value && sizeClass.value !== 'compact');
/** 桌面姿态下正在编辑文章：格式工具条由 CSS 挪到下半屏（见 styles/main.css），操作台给它让位 */
const tabletopEditorOpen = computed(() =>
  tabletop.value && route.path.startsWith('/page/') && !app.readingMode
);
/**
 * 折叠屏展开 / 平板（medium 600–839）：改用紧贴左轨的 0px 无缝大宽侧盖（默认 420–520px，
 * 右缘可拖宽至满屏，正文不重排也不被压扁），不再启用旧的 280–340px 窄双栏挤压。
 */
const mediumTwoPane = computed(() => false);

const foldSidebarMax = computed(() =>
  Math.max(MIN_FOLD_SIDEBAR, viewportWidth.value - 52)
);
const foldSidebarDefault = computed(() =>
  Math.min(foldSidebarMax.value, Math.max(420, Math.min(520, Math.floor(viewportWidth.value * 0.68))))
);
const customFoldWidth = ref<number | null>(null);
const foldSidebarWidth = computed(() => {
  const base = customFoldWidth.value ?? foldSidebarDefault.value;
  return Math.min(foldSidebarMax.value, Math.max(MIN_FOLD_SIDEBAR, base));
});

/** 尺寸等级 / 桌面姿态变了：收掉浮层面板与未完成的下拉手势，避免跨形态留下无入口的浮层 */
watch(tabletop, (on) => {
  if (!on) return;
  moreOpen.value = false;
  newSheetOpen.value = false;
  abortPull();
});
/** 悬浮档展开中：正文要按卡片宽度让出右侧空间（满窗与紧凑档浮层都不让位——它们本来就盖在正文上） */
const chatDockOpen = computed(() =>
  app.chatDrawerOpen && app.chatDrawerMode === 'dock' && !sidebarOverlay.value
);
const sidebarMaxWidth = computed(() =>
  Math.max(MIN_SIDEBAR, Math.min(MAX_SIDEBAR, Math.floor(viewportWidth.value * 0.6)))
);

function clampSidebarWidth(width: number) {
  return Math.min(sidebarMaxWidth.value, Math.max(MIN_SIDEBAR, width));
}

const storedSidebarWidth = Number(localStorage.getItem('sidebarWidth'));
/*
 * 启动时不要按视口宽度 clamp：手机/折叠屏合上时窗口只有 390px，0.4 倍宽会把 280 压成 232，
 * 这个值会一路带到大屏和折叠屏展开后的常驻栏，侧栏就变成「比桌面版窄一截、类目名被挤没」。
 * 视口只约束可拖范围：抽屉档由 CSS 自己决定宽度，展开到常驻栏时 onWindowResize 再 clamp。
 */
const sidebarWidth = ref(
  Number.isFinite(storedSidebarWidth) && storedSidebarWidth > 0
    ? Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, storedSidebarWidth))
    : DEFAULT_SIDEBAR
);
/*
 * 触屏端没有拖宽手柄（手指按不准 8px 竖条，见样式里的 .resizer 隐藏），保留的宽度偏好只可能是
 * 旧版本在手机窄窗里被夹出来的 232。升级后第一次启动直接回到默认宽度，避免「升级了还是窄」。
 */
if ((isTouchPointer() || hasNativeSystemBars()) && sidebarWidth.value < DEFAULT_SIDEBAR) {
  sidebarWidth.value = DEFAULT_SIDEBAR;
}

/* ===== 内置 Agent 工作台（2026-11-30） =====
 * expanded 档的满窗 Agent 一律按三栏排：左栏「知识库 / 历史对话」、中栏对话、右栏修改预览。
 * 入口不限——AI 首页提问、左侧 ✨、在文章 / 设置里把停靠卡片点「全屏」，落到的都是这一页
 * （2026-11-30 用户口径：从侧边栏 AI 打开最大化，和从 AI 首页打开是同一个页面）。
 * 首页提问（每次都开新会话）进工作台时左栏直接停在历史对话，其它入口默认知识库。
 * 历史对话复用 ChatSessionPanel（与抽屉里的会话列表同一份组件，不另写一套）；
 * 预览给对话留出的最小宽度是 MIN_CHAT_WITH_PREVIEW：三栏放不下先让侧栏临时让位，
 * 再不够（窄桌面窗口）就在用户主动打开侧栏时暂时收起预览，对话始终是可读的。
 */
const AGENT_PREVIEW_W = 380;
const MIN_CHAT_WITH_PREVIEW = 420;
const sidebarTab = ref<'kb' | 'history'>('kb');
/**
 * 工作台打开时左栏落在哪个页签（2026-11-30 用户口径）：
 * 首页提问 = history（刚开的新会话就在历史第一行），其它入口默认知识库。
 * 一次性：进工作台时读走并复位，从 rail ✨ 再打开不会被上一次提问带偏。
 */
const workspaceEntryTab = ref<'kb' | 'history'>('kb');
/** 工作台里为了给左栏腾地方暂时收起右栏预览（用户关掉侧栏或窗口变宽后自动恢复） */
const previewSuppressed = ref(false);
/** 用户主动收起预览（右侧预览栏的折叠按钮 / 对话头部按钮）：记住偏好，下次打开工作台仍按它 */
const previewCollapsed = ref(localStorage.getItem('workspacePreviewOpen') === '0');
/** 侧栏是工作台自动展开的：退出工作台时收回去，不改变用户原来的侧栏习惯 */
const workspaceAutoOpenedSidebar = ref(false);
/** 侧栏被工作台挤出去过：空间回来后自动放回（与 dock 的让位逻辑同一套口径） */
const sidebarYieldedToWorkspace = ref(false);

const agentWorkspace = computed(() =>
  app.chatDrawerOpen
  && app.chatDrawerMode === 'full'
  && sizeClass.value === 'expanded'
  && !app.sidebarFull
);
const sidebarTabs = computed(() =>
  agentWorkspace.value
    ? [{ key: 'kb', label: '知识库' }, { key: 'history', label: '历史对话' }]
    : []
);
const workspacePreviewOn = computed(() =>
  agentWorkspace.value && !previewSuppressed.value && !previewCollapsed.value
);
/** 侧栏 + 对话 + 预览三栏都放得下时，正文（对话）还剩多宽 */
const workspaceRoomWithPreview = computed(() =>
  viewportWidth.value - (sidebarWidth.value + CONTENT_SIDEBAR_INSET) - AGENT_PREVIEW_W
);
/** 这一帧侧栏实际还剩多少宽度（预览已经隐藏时不扣预览宽度） */
const workspaceSidebarRoom = computed(() =>
  workspaceRoomWithPreview.value + (workspacePreviewOn.value ? 0 : AGENT_PREVIEW_W)
);
const workspaceSqueezesSidebar = computed(() =>
  agentWorkspace.value
  && app.sidebarOpen
  && !app.sidebarFull
  && workspaceSidebarRoom.value < MIN_CHAT_WITH_PREVIEW
);

function selectSidebarTab(key: string) {
  sidebarTab.value = key === 'history' ? 'history' : 'kb';
}

/**
 * 首页提问（EditorView → app.requestAgentHistoryTab）要求进工作台直接停在历史对话。
 * 用 sync 监听：请求先于抽屉打开到达，进工作台的 post 监听随后读走 workspaceEntryTab。
 * 只有 expanded 档首页才有工作台左栏；手机/窄档（进 /agent 独立页）的请求直接作废，
 * 否则之后从 rail ✨ 正常打开 Agent 会被上一次提问带偏。
 */
watch(
  () => app.agentHistoryRequests,
  () => {
    if (route.path !== '/page' || sizeClass.value !== 'expanded') return;
    if (agentWorkspace.value) {
      // 工作台已经开着（首页提问后立刻再发一次）：直接切过去，不走「进入」那段
      sidebarTab.value = 'history';
      workspaceEntryTab.value = 'kb';
      return;
    }
    workspaceEntryTab.value = 'history';
  },
  { flush: 'sync' }
);

function newWorkspaceSession() {
  void chat.createSession();
}

/** 对话头部的预览开关：收起后对话占满右侧，再点展开 */
function toggleWorkspacePreview() {
  if (!agentWorkspace.value || previewSuppressed.value) return;
  const opening = previewCollapsed.value;
  previewCollapsed.value = !previewCollapsed.value;
  localStorage.setItem('workspacePreviewOpen', previewCollapsed.value ? '0' : '1');
  // 后打开的一方优先：用户主动展开预览时，如果左栏还占着位置，先收起左栏
  if (opening && app.sidebarOpen && workspaceRoomWithPreview.value < MIN_CHAT_WITH_PREVIEW) {
    sidebarYieldedToWorkspace.value = true;
    if (app.sidebarFull) app.setSidebarFull(false);
    app.sidebarOpen = false;
  }
}

/** 预览栏自己的「收起」按钮 */
function collapseWorkspacePreview() {
  if (!agentWorkspace.value || previewCollapsed.value) return;
  previewCollapsed.value = true;
  localStorage.setItem('workspacePreviewOpen', '0');
}

/**
 * 点对话头部的会话按钮时把左栏放回来并停在历史对话。
 * 侧栏可能为了让位收起了：先放回来；如果三栏放不下，宁可暂时收起右侧预览，
 * 也不把对话挤成一条缝（用户关掉侧栏后预览自动回来）。
 */
function openWorkspaceHistory() {
  if (!app.sidebarOpen) {
    if (workspacePreviewOn.value && workspaceRoomWithPreview.value < MIN_CHAT_WITH_PREVIEW) {
      previewSuppressed.value = true;
    }
    workspaceAutoOpenedSidebar.value = false;
    sidebarYieldedToWorkspace.value = false;
    app.sidebarOpen = true;
  }
  sidebarTab.value = 'history';
}

/** 对话头部「会话列表」按钮：工作台里切左栏的「历史对话」页签 */
function toggleWorkspaceHistory() {
  if (!app.sidebarOpen) {
    openWorkspaceHistory();
    return;
  }
  sidebarTab.value = sidebarTab.value === 'history' ? 'kb' : 'history';
}

/** 进入 / 退出工作台：默认展开知识库页签（首页提问进来则落在历史对话）；退出时把自动展开的侧栏收回去 */
watch(
  agentWorkspace,
  (on) => {
    if (!on) {
      sidebarTab.value = 'kb';
      workspaceEntryTab.value = 'kb';
      previewSuppressed.value = false;
      // 侧栏是工作台自己展开的：退出时收回去（用户原本就开着 / 自己又开过的不动）；
      // 满窗目录（sidebarFull）是用户主动接管的形态，不能在这里关掉
      if (workspaceAutoOpenedSidebar.value && !app.sidebarFull) app.sidebarOpen = false;
      workspaceAutoOpenedSidebar.value = false;
      sidebarYieldedToWorkspace.value = false;
      return;
    }
    // 抽屉里的会话面板在工作台由左栏承载，别同时弹一份
    chat.toggleSessionPanel(false);
    const entryTab = workspaceEntryTab.value;
    workspaceEntryTab.value = 'kb';
    sidebarTab.value = entryTab;
    if (!app.sidebarOpen) {
      // 首页提问进来：左栏必须放回来，不然看不到刚开的会话；三栏放不下就先收起右侧预览
      if (entryTab === 'history' && workspacePreviewOn.value && workspaceRoomWithPreview.value < MIN_CHAT_WITH_PREVIEW) {
        previewSuppressed.value = true;
      }
      if (entryTab === 'history' || workspaceSidebarRoom.value >= MIN_CHAT_WITH_PREVIEW) {
        workspaceAutoOpenedSidebar.value = true;
        app.sidebarOpen = true;
      }
    }
  },
  { flush: 'post' }
);

/** 窗口变窄 / 变宽：侧栏与预览互相让位，别把对话压成一条缝 */
watch(
  [workspaceSqueezesSidebar, agentWorkspace, workspaceRoomWithPreview],
  () => {
    if (!agentWorkspace.value) return;
    if (workspaceSqueezesSidebar.value) {
      sidebarYieldedToWorkspace.value = true;
      app.sidebarOpen = false;
      return;
    }
    // 用户主动打开侧栏时收起过预览：窗口变宽、三栏又放得下，就把预览放回来
    if (previewSuppressed.value && app.sidebarOpen && workspaceRoomWithPreview.value >= MIN_CHAT_WITH_PREVIEW) {
      previewSuppressed.value = false;
      return;
    }
    if (!sidebarYieldedToWorkspace.value) return;
    sidebarYieldedToWorkspace.value = false;
    if (app.sidebarOpen === false && workspaceRoomWithPreview.value >= MIN_CHAT_WITH_PREVIEW) {
      app.sidebarOpen = true;
    }
  },
  { flush: 'post' }
);

/*
 * 窄窗口三栏让位（2026-11-22）：图标栏 + 知识库栏 + 正文 + Agent 卡片放不下时，
 * 正文保底 MIN_CONTENT_WITH_DOCK，由知识库栏临时收起；关掉 / 最小化 Agent（或窗口变宽）
 * 后再自动放回。用户主动重开知识库栏时反过来收起 Agent——后打开的一方优先。
 *
 * 判据用「用户习惯的卡片宽度」（preferredDrawerWidth，不含正文保护上限）：否则卡片先
 * 被上限压窄，会算出「三栏放得下」的假结论，侧栏永远不让位。
 */
const sidebarYieldedToDock = ref(false);
const sidebarYieldedToSettings = ref(false);
const settingsRouteActive = computed(() => route.path.startsWith('/settings'));
const dockPreferredWidth = computed(() =>
  preferredDrawerWidth(viewportWidth.value, app.chatDrawerWidth));
/** 侧栏留着时正文还剩多宽 */
const dockSidebarRoom = computed(() =>
  dockContentRoom(
    viewportWidth.value,
    sidebarWidth.value + CONTENT_SIDEBAR_INSET,
    dockPreferredWidth.value,
  ));
const sidebarFitsWithDock = computed(() => dockSidebarRoom.value >= MIN_CONTENT_WITH_DOCK);
/**
 * 这一帧侧栏是否必须让位。先用计算值给卡片算宽度（dockReservedLeft），状态在 post 阶段
 * 落下——收起与正文让位落在同一帧，不会先闪一帧「正文被压扁」。
 */
const dockSqueezesSidebar = computed(() =>
  chatDockOpen.value
  && app.sidebarOpen
  && !app.sidebarFull
  && !sidebarFitsWithDock.value);
/** 卡片宽度上限要扣掉的左侧占位：侧栏让位后只剩图标栏 */
const dockReservedLeft = computed(() =>
  app.sidebarOpen && !app.sidebarFull && !sidebarOverlay.value && !dockSqueezesSidebar.value
    ? sidebarWidth.value + CONTENT_SIDEBAR_INSET
    : CONTENT_RAIL_INSET);

watch(
  [dockSqueezesSidebar, chatDockOpen, () => app.sidebarOpen],
  () => {
    if (dockSqueezesSidebar.value) {
      sidebarYieldedToDock.value = true;
      app.sidebarOpen = false;
      return;
    }
    if (!sidebarYieldedToDock.value || sidebarOverlay.value) return;
    // 空间回来了（窗口变宽 / 卡片拖窄），或 Agent 已收起 / 转满窗：把原本开着的侧栏放回去
    if (sidebarFitsWithDock.value || !app.chatDrawerOpen || app.chatDrawerMode === 'full') {
      sidebarYieldedToDock.value = false;
      app.sidebarOpen = true;
    }
  },
  { flush: 'post' },
);

/*
 * 设置页自身已经有「左侧目录 + 右侧内容」双栏：桌面端进入 /settings 时把知识库侧栏
 * 临时收起，释放 280px 给设置页（避免出现「图标栏 + 知识库栏 + 设置目录 + 内容」四栏挤压）；
 * 离开设置页后自动放回。用户手动点开/收起侧栏则取消本次自动让位标记。
 */
watch(
  settingsRouteActive,
  (inSettings) => {
    if (sidebarOverlay.value) return;
    if (inSettings) {
      if (app.sidebarOpen && !app.sidebarFull) {
        sidebarYieldedToSettings.value = true;
        app.sidebarOpen = false;
      }
      return;
    }
    if (sidebarYieldedToSettings.value && !dockSqueezesSidebar.value) {
      sidebarYieldedToSettings.value = false;
      app.sidebarOpen = true;
    }
  },
  { immediate: true, flush: 'post' },
);

/** 是否正在拖侧栏宽度：拖动中不做几何过渡，见 startResize */
const sidebarResizing = ref(false);

function startResize(e: MouseEvent) {
  e.preventDefault();
  const startX = e.clientX;
  const startW = sidebarWidth.value;
  // 拖动期间关掉侧栏的几何过渡：否则宽度每帧都在追 180ms 前的值，手感是「拖不动」
  // （与内置 Agent 拖卡片宽度同一处理：.layout.chat-dragging）
  sidebarResizing.value = true;
  const move = (ev: MouseEvent) => {
    sidebarWidth.value = clampSidebarWidth(startW + (ev.clientX - startX));
  };
  const up = () => {
    sidebarResizing.value = false;
    localStorage.setItem('sidebarWidth', String(sidebarWidth.value));
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'col-resize';
}

function startFoldResize(e: PointerEvent) {
  if (sizeClass.value !== 'medium' || app.sidebarFull) return;
  e.preventDefault();
  const target = e.currentTarget as HTMLElement | null;
  target?.setPointerCapture?.(e.pointerId);
  const startX = e.clientX;
  const startW = foldSidebarWidth.value;
  sidebarResizing.value = true;
  const onMove = (ev: PointerEvent) => {
    const next = Math.round(startW + (ev.clientX - startX));
    customFoldWidth.value = Math.min(foldSidebarMax.value, Math.max(MIN_FOLD_SIDEBAR, next));
  };
  const onUp = () => {
    sidebarResizing.value = false;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

function resetSidebarWidth() {
  setSidebarWidth(DEFAULT_SIDEBAR);
}

function setSidebarWidth(width: number) {
  sidebarWidth.value = clampSidebarWidth(width);
  localStorage.setItem('sidebarWidth', String(sidebarWidth.value));
}

function nudgeSidebar(delta: number) {
  setSidebarWidth(sidebarWidth.value + delta);
}

function onWindowResize() {
  const prevOverlay = sidebarOverlay.value;
  const prevSize = sizeClass.value;
  viewportWidth.value = window.innerWidth;
  // 跨入浮层档位时走统一 closeSidebar 收起侧栏（同时清 sidebarFull，避免正文停在 pointer-events:none）
  if (!prevOverlay && sidebarOverlay.value) closeSidebar();
  /*
   * 尺寸等级变了：浮层面板与下拉手势的可用性跟着变（FAB 只在 ≤839、底栏只在 <600 出现），
   * 开着就收掉，免得跨档后留下一个没有入口的浮层。
   */
  if (prevSize !== sizeClass.value) {
    moreOpen.value = false;
    newSheetOpen.value = false;
    abortPull();
  }
  if (sizeClass.value !== 'compact') {
    const clamped = clampSidebarWidth(sidebarWidth.value);
    if (clamped !== sidebarWidth.value) setSidebarWidth(clamped);
  }
}

const isActive = (p: string) => route.path.startsWith(p);

/**
 * 收起侧栏（唯一的关闭入口）：`sidebarOpen` 与 `sidebarFull` 必须一起清。
 * 旧写法在返回键 / 底栏「首页」/ 左滑 / 遮罩里只清 `sidebarOpen`，满窗状态还留着，
 * 而 `.layout.sidebar-full .content { pointer-events: none }` 会让正文整块点不动。
 */
function closeSidebar() {
  // 用户主动收起：之后关掉 Agent 不要再把侧栏弹回来
  sidebarYieldedToDock.value = false;
  if (app.sidebarFull) app.setSidebarFull(false);
  app.sidebarOpen = false;
  sidebarYieldedToSettings.value = false;
  workspaceAutoOpenedSidebar.value = false;
  sidebarYieldedToWorkspace.value = false;
  // 两个状态一起清（满窗残留会让正文停在 pointer-events:none）；关侧栏也把让位的预览收回来
  previewSuppressed.value = false;
}

/** rail 的侧栏开关：开着就关（连同满窗），关着就开 */
function toggleSidebar() {
  if (app.sidebarOpen) {
    closeSidebar();
    return;
  }
  sidebarYieldedToSettings.value = false;
  /*
   * 窄窗口里 Agent 卡片正开着、三栏放不下：后打开的一方优先——目录要回来，
   * 先收起 Agent（会话与形态都保留，右下角胶囊可继续），否则又是一条被压扁的正文。
   */
  if (chatDockOpen.value && !sidebarFitsWithDock.value) {
    app.minimizeChat();
    sidebarYieldedToDock.value = false;
  }
  // 工作台窄窗口：打开左栏时先收起右栏预览，别把对话挤成一条缝
  if (agentWorkspace.value && workspacePreviewOn.value && workspaceRoomWithPreview.value < MIN_CHAT_WITH_PREVIEW) {
    previewSuppressed.value = true;
  }
  workspaceAutoOpenedSidebar.value = false;
  app.sidebarOpen = true;
}

/**
 * 导航到别的内容：先把内置 Agent 最小化（满窗时它正盖着正文）并退出满窗目录，再跳转。
 * 路由 afterEach 兜的是「任何导航」（侧栏页面、搜索结果、双链、返回轨迹都不经过这里），
 * 这里显式再来一次，是为了「已经在这一页时再点一次图标」也能把满窗 Agent / 满窗目录收下去——
 * 同名路由的重复导航不会触发 afterEach。
 */
function go(path: string) {
  app.minimizeChatForNavigation();
  app.exitSidebarFullForNavigation();
  void router.push(path);
}

/**
 * 打开 Agent（2026-11 安卓改版阶段三）：手机与 medium 档（<840）进入 /agent 独立页，
 * expanded（平板/桌面）按当前页面选形态（2026-11-29 用户口径）：
 *  - 文档 / 文章页 → 右侧侧边栏，正文仍是主角；
 *  - 首页、设置等页面 → 满窗，一点 rail ✨ 就是整屏对话。
 * 具体分支在 lib/agentOpen 里，与 AI 首页提问、命令面板共用同一入口。
 */
function openAgent() {
  openAgentChat(router, app, { pageId: route.params.id, filePath: route.query.file });
}

const navItems = computed(() => [
  { key: 'search', icon: 'search', title: '搜索 (Ctrl+K)', active: isActive('/search'), dot: false, action: () => go('/search') },
  { key: 'graph', icon: 'graph', title: '知识图谱', active: isActive('/graph'), dot: false, action: () => go('/graph') },
  {
    key: 'inbox',
    icon: 'inbox',
    // 角标只算还没入库的（待整理 + 已转换）：已入库的内容已经进了知识库，不该再催
    title: inbox.activeCount
      ? `收集箱（${inbox.activeCount} 份还没入库）`
      : '收集箱',
    active: isActive('/inbox'),
    dot: inbox.activeCount > 0,
    action: () => go('/inbox'),
  },
  // 任务看板：点一下就去那一页，进页自动让内置 Agent 从知识库提炼（不在页面上弹 Agent 抽屉）
  { key: 'tasks', icon: 'board', title: '任务看板', active: isActive('/tasks'), dot: false, action: () => go('/tasks') },
  { key: 'customer-research', icon: 'report', title: '客户调研', active: isActive('/customer-research'), dot: false, action: () => go('/customer-research') },
]);

/* ===== 手机底部导航（compact，<600）：五个顶层入口 =====
 * 桌面端看不到这一条；600–839（medium）起由 .layout.size-medium 隐藏、换成左侧 rail，
 * 标签项仍在这里统一定义（数据与桌面 rail 共用一份）。
 * 首页与知识库都落在 /page：目录抽屉收起时算首页，抽屉拉开时算知识库——两个标签
 * 各有一件事，不再像旧的「页面」那样一格两件事。
 */
const moreOpen = ref(false);

/** 知识库抽屉在手机上是浮层：切到别的标签时顺手收起，免得盖住刚切过去的页面 */
function closeLibraryDrawer() {
  if (app.sidebarOpen) closeSidebar();
}

interface BottomNavItem {
  key: string;
  label: string;
  /** 无障碍名称：带角标数量时比标签更具体（可省，省则用 label） */
  title?: string;
  icon: string;
  active: boolean;
  dot: boolean;
  running: boolean;
  action: () => void;
}

const bottomItems = computed<BottomNavItem[]>(() => [
  {
    key: 'home',
    label: '首页',
    title: '首页',
    icon: 'compass',
    active: isActive('/page') && !app.sidebarOpen,
    dot: false,
    running: false,
    action: () => {
      haptic('tap');
      closeLibraryDrawer();
      go('/page');
    },
  },
  {
    key: 'library',
    label: '知识库',
    title: '知识库',
    icon: 'pages',
    // 选中态靠抽屉判断：两个标签都去 /page，「抽屉开着」就是正在看知识库
    active: app.sidebarOpen,
    dot: false,
    running: false,
    action: () => {
      haptic('tap');
      app.sidebarOpen = true;
      go('/page');
    },
  },
  {
    key: 'inbox',
    label: '收集箱',
    icon: 'inbox',
    // 角标只算还没入库的（待整理 + 已转换）：已入库的内容已经进了知识库，不该再催
    title: inbox.activeCount ? `收集箱（${inbox.activeCount} 份还没入库）` : '收集箱',
    active: isActive('/inbox'),
    dot: inbox.activeCount > 0,
    running: false,
    action: () => {
      haptic('tap');
      closeLibraryDrawer();
      go('/inbox');
    },
  },
  {
    key: 'agent',
    label: 'Agent',
    title: 'Agent',
    icon: 'ai',
    active: isActive('/agent'),
    dot: app.chatUnread,
    running: chat.hasRunning,
    action: () => {
      haptic('tap');
      closeLibraryDrawer();
      go('/agent');
    },
  },
  {
    key: 'me',
    label: '我的',
    title: '我的',
    icon: 'more',
    /* 设置（含设置子页 / Agent 控制台）也属于「我的」，否则进入设置后底栏五项全灰 */
    active: moreOpen.value || isActive('/settings'),
    dot: false,
    running: false,
    action: () => {
      haptic('tap');
      moreOpen.value = true;
    },
  },
]);

/** 面板列表行：点完先收面板再做事（导航要能马上看到） */
function runMore(action: () => void) {
  moreOpen.value = false;
  action();
}

/** 快捷动作（新建页面 / 记一条灵感）：收面板 + 轻振确认，属于「产生内容」的主操作 */
function runQuick(action: () => void) {
  haptic('tap');
  moreOpen.value = false;
  action();
}

interface MoreSheetItem {
  key: string;
  label: string;
  /** 行内第二行说明（可省） */
  sub?: string;
  icon: string;
  dot: boolean;
  action: () => void;
}

/* 「我的」面板列表：rail 在 compact（<600）隐藏后，这些入口仅在此处可达。
   收集箱与 Agent 已升为底栏顶层，不再重复占用这里的行。 */
const moreItems = computed<MoreSheetItem[]>(() => [
  { key: 'search', label: '搜索', sub: 'Wiki 页面与原始资料', icon: 'search', dot: false, action: () => runMore(() => go('/search')) },
  { key: 'graph', label: '知识图谱', icon: 'graph', dot: false, action: () => runMore(() => go('/graph')) },
  { key: 'tasks', label: '任务看板', icon: 'board', dot: false, action: () => runMore(() => go('/tasks')) },
  { key: 'customer-research', label: '客户调研', icon: 'report', dot: false, action: () => runMore(() => go('/customer-research')) },
  { key: 'sync', label: '多端同步', icon: 'cloud-check', dot: false, action: () => runMore(() => go('/settings')) },
  {
    key: 'settings',
    label: '设置',
    dot: updateStore.hasNewVersion || sourceHasUpdate.value || appUpdateStore.hasUpdate,
    icon: 'settings',
    action: () => runMore(() => go('/settings')),
  },
]);

/* 账户行（只读）：名字取同步群组里这台设备的名字，第二行是同步状态；
   没配置多端同步时只说「本机知识库」，不假装有云端账户体系。 */
const accountName = computed(() => (sync.status?.deviceLabel || '').trim() || 'Engram 本机');
const accountInitial = computed(() => Array.from(accountName.value)[0] || 'E');
const accountSyncLine = computed(() => {
  const state = syncStatusView(sync.status, {
    androidLocal: isLocalShellRuntime(capabilities.value.runtime),
    updating: serverUpdate.updating,
  });
  if (!state) return '本机知识库 · 未配置多端同步';
  return state.detail ? `${state.label} · ${state.detail}` : state.label;
});

/* 外观三选：直接走 app.setTheme（localStorage + 服务端设置 + 原生状态栏配色都在那里），
   不在这块面板里另造一套主题逻辑。 */
const themeOptions = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
] as const;
const themeLabel = computed(
  () => themeOptions.find((opt) => opt.value === app.theme)?.label || '跟随系统',
);

/* ===== 下拉刷新（2026-11 设备矩阵）：只给 ≤839 触屏的顶层页，内容在顶部时下拉触发一次同步刷新 =====
 * 手势纪律（与抽屉横滑同一套判定）：
 *  - 只接管「在顶部继续往下拉」；上滑、横滑立刻交还给页面（收集箱卡片横滑、列表滚动都不受干扰）；
 *  - 触点按下去先找真正的纵向滚动容器（首页看板 / 收集箱卡片台各有自己的滚动层），
 *    容器不在顶部就不开始跟手，避免在文章里下拉也把整页拉动；
 *  - 阈值 64px、跟手阻尼 0.55、最多 96px；过阈值松手才刷新，否则回弹。
 * 桌面（≥840）与鼠标操作完全不启用。
 */
const PULL_THRESHOLD = 64;
const PULL_MAX = 96;
/** 只有这三个顶层页支持下拉刷新；/page/:id（阅读）自己管滚动，不抢它的手势 */
const PULL_ROUTES = ['/page', '/inbox', '/tasks'];
/** 下拉刷新等一轮同步对账收尾的上限：慢网下不拦着用户回弹，状态轮询会继续把结果翻面 */
const PULL_SYNC_WAIT_MS = 20_000;
const contentEl = ref<HTMLElement>();
const touchPointer = useTouchPointer();
const pullOffset = ref(0);
const refreshing = ref(false);
let detachPullRefresh: (() => void) | null = null;
let pullTracking = false;
let pullScroller: HTMLElement | null = null;
let pullStartY = 0;
let pullStartX = 0;
let pullIntent: 'none' | 'pull' | 'scroll' = 'none';
let pullThresholdHaptic = false;

const pullAvailable = computed(() =>
  sizeClass.value !== 'expanded'
    && touchPointer.value
    /* 编辑首页时不接管下拉：拖动排序/滚动卡片的手势不能被刷新抢走 */
    && !homeBoard.editing
    && PULL_ROUTES.includes(route.path)
);
const pullProgress = computed(() => Math.min(1, pullOffset.value / PULL_THRESHOLD));
/** 进度环取连接通道色（与同步状态同一套令牌），没配置同步时退回强调色 */
const pullIndicatorClass = computed(() => {
  const view = syncChannelView(sync.status, { updating: serverUpdate.updating });
  return view ? `link-${view.key}` : '';
});

/** 从触点往上找真正的纵向滚动容器；找不到就退回外壳 .content */
function findPullScroller(target: EventTarget | null): HTMLElement | null {
  let el = target instanceof Element ? (target as HTMLElement) : null;
  while (el && el !== document.body) {
    const overflowY = getComputedStyle(el).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 2) return el;
    if (el === contentEl.value) break;
    el = el.parentElement;
  }
  return contentEl.value ?? null;
}

function resetPull() {
  pullTracking = false;
  pullIntent = 'none';
  pullOffset.value = 0;
}

/** 放弃本次下拉（子组件接管了触摸 / 滚动容器已经离开顶部） */
function abortPull() {
  if (!pullTracking && pullOffset.value === 0) return;
  resetPull();
}

/** 跟手位移：阻尼后的像素值（松手回弹由 CSS 过渡完成） */
function installPullRefresh(el: HTMLElement): () => void {
  const onStart = (event: TouchEvent) => {
    if (!pullAvailable.value || refreshing.value || event.touches.length !== 1) return;
    const scroller = findPullScroller(event.target);
    if (!scroller || scroller.scrollTop > 0) return;
    pullScroller = scroller;
    pullStartY = event.touches[0].clientY;
    pullStartX = event.touches[0].clientX;
    pullTracking = true;
    pullIntent = 'none';
    pullThresholdHaptic = false;
  };

  const onMove = (event: TouchEvent) => {
    if (!pullTracking || event.touches.length !== 1) return;
    // 子组件（卡片横滑、面板……）已经接管这次触摸：让给它
    if (event.defaultPrevented || (pullScroller?.scrollTop ?? 0) > 0) {
      abortPull();
      return;
    }
    const dy = event.touches[0].clientY - pullStartY;
    const dx = event.touches[0].clientX - pullStartX;
    if (pullIntent === 'none') {
      if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
      // 只接管「从顶部往下拉」：上滑 / 横滑立刻交还给页面
      if (dy <= 0 || Math.abs(dx) > Math.abs(dy) * 1.2) {
        pullTracking = false;
        pullIntent = 'scroll';
        pullOffset.value = 0;
        return;
      }
      pullIntent = 'pull';
    }
    if (event.cancelable) event.preventDefault();
    pullOffset.value = Math.min(PULL_MAX, dy * 0.55);
    // 过阈值只轻振一次：告诉用户「现在松手会刷新」
    if (!pullThresholdHaptic && pullOffset.value >= PULL_THRESHOLD) {
      pullThresholdHaptic = true;
      haptic('tap');
    }
  };

  const onEnd = () => {
    if (!pullTracking) return;
    const distance = pullOffset.value;
    pullTracking = false;
    pullIntent = 'none';
    if (distance >= PULL_THRESHOLD) void finishPullRefresh();
    else pullOffset.value = 0;
  };

  el.addEventListener('touchstart', onStart, { passive: true });
  el.addEventListener('touchmove', onMove, { passive: false });
  el.addEventListener('touchend', onEnd);
  el.addEventListener('touchcancel', onEnd);
  return () => {
    el.removeEventListener('touchstart', onStart);
    el.removeEventListener('touchmove', onMove);
    el.removeEventListener('touchend', onEnd);
    el.removeEventListener('touchcancel', onEnd);
  };
}

/** 松手后的刷新：保持「刷新中…」一小会儿再回弹，完成落一条 toast */
async function finishPullRefresh() {
  refreshing.value = true;
  pullOffset.value = 56;
  const startedAt = Date.now();
  try {
    await refreshTopLevel();
  } finally {
    const remain = 420 - (Date.now() - startedAt);
    if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain));
    refreshing.value = false;
    pullOffset.value = 0;
    notify.success('已刷新');
  }
}

/**
 * 真正发起一轮同步对账并等它收尾。
 *
 * 手机端没有常驻后台同步，「下拉」是用户唯一的显式「强制同步」手势：只调 sync.refresh()
 * 读状态等于空操作（2026-11 用户实测：下拉后待推队列纹丝不动）。安卓本机服务与 Node
 * 服务端都实现了 POST /api/sync/reconcile（成员端触发一轮对账），这里触发后按状态轮询
 * 直到收尾或超时；超时也不阻塞回弹，后续轮询会继续更新状态。
 */
async function runSyncReconcile(): Promise<void> {
  try {
    await api.post('/api/sync/reconcile');
  } catch {
    return; // 未绑定 / 离线 / 当前角色不支持：仍按下面的本地读取兜底，界面别报错
  }
  const deadline = Date.now() + PULL_SYNC_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await sync.refresh().catch(() => undefined);
    const status = sync.status;
    if (!status) return;
    const busy =
      Boolean(status.running || status.syncing || status.reconciling) ||
      Number(status.pendingPulls || 0) > 0;
    if (!busy) return;
  }
}

/** 顶层页刷新：先真正触发同步对账，再按当前页重读数据；能力位顺手重取（有缓存就不发请求） */
async function refreshTopLevel() {
  const reconciling = runSyncReconcile().catch(() => undefined);
  await Promise.all([
    inbox.load().catch(() => undefined),
    loadRuntimeCapabilities().catch(() => undefined),
  ]);
  await reconciling;
  await sync.refresh().catch(() => undefined);
  if (route.path === '/page') {
    app.bumpSidebar();
    void homeBoard.load();
  } else if (route.path === '/tasks') {
    void homeTasks.load();
  }
}

/* ===== 新建 FAB + 选择面板（2026-11 安卓改版）=====
 * 手机 / 折叠屏（≤839）在知识库首页、目录抽屉收起时出现：底栏在时抬到栏上方，
 * medium 没有底栏就贴右下 24px。一个入口一件事：新建页面 / 记一条灵感 / 收进收集箱 / 扫码绑定。
 */
const newSheetOpen = ref(false);
/*
 * 手机首页的快速灵感卡本身就是「新建 / 记灵感」入口；FAB 浮在它上面会压住 textarea。
 * 卡片在视口内时收起 FAB，滚过卡片后再出现（滚动/切路由都会重算）。
 */
const captureCardVisible = ref(sizeClass.value !== 'expanded');
let captureVisibilityRaf = 0;
function updateCaptureCardVisibility() {
  captureVisibilityRaf = 0;
  if (sizeClass.value === 'expanded') {
    captureCardVisible.value = false;
    return;
  }
  /* 卡片 v2 的灵感卡可能是一行横条 / 竖卡 / 多行编辑器，不能再只认 .editor 版式 */
  const card = document.querySelector<HTMLElement>('.board-grid .home-action');
  if (!card) {
    captureCardVisible.value = false;
    return;
  }
  const rect = card.getBoundingClientRect();
  captureCardVisible.value = rect.bottom > 0 && rect.top < window.innerHeight - 64;
}
function scheduleCaptureCardVisibility() {
  if (!captureVisibilityRaf) captureVisibilityRaf = requestAnimationFrame(updateCaptureCardVisibility);
}
const newFabVisible = computed(() =>
  sizeClass.value !== 'expanded'
    // 面板/抽屉打开时让位：浮层是半透明的，蓝色 FAB 留在后面会透出一块色斑
    && !app.sidebarOpen
    && !app.chatDrawerOpen
    && !moreOpen.value
    && !newSheetOpen.value
    && !captureCardVisible.value
    /* 桌面姿态下半屏已经是操作台，重复的 FAB 只会挡住正文 */
    && !tabletop.value
    && route.path === '/page'
);

function openNewSheet() {
  haptic('tap');
  newSheetOpen.value = true;
}

/** 选完先收面板再做事：建页/跳转要能马上看到，面板不能压在目标页上 */
function runNewAction(action: () => void) {
  newSheetOpen.value = false;
  action();
}

interface NewSheetAction {
  key: string;
  label: string;
  sub?: string;
  icon: string;
  action: () => void;
}

const newActions = computed<NewSheetAction[]>(() => [
  { key: 'page', label: '新建页面', sub: '打开一张空白 Wiki 页面直接写', icon: 'plus', action: () => quickNew() },
  { key: 'idea', label: '记一条灵感', sub: '写进 原始资料/灵感碎片', icon: 'lightbulb', action: () => quickNote() },
  { key: 'inbox', label: '收进收集箱', sub: '先放进去，回头再整理', icon: 'inbox', action: () => go('/inbox') },
  { key: 'scan', label: '扫码绑定中枢', sub: '对准中枢上的二维码完成绑定', icon: 'qr', action: () => go('/settings?section=sync') },
]);

/* ===== 桌面姿态操作台（2026-11）：下半屏只复用壳层已有动作，不创建第二套编辑器状态 ===== */
interface TabletopAction {
  key: string;
  label: string;
  icon: string;
  action: () => void;
}

/** 操作台标题：说明「现在下半屏在操作什么」 */
const tabletopTitle = computed(() => {
  if (route.path === '/page') return '首页看板';
  if (route.path.startsWith('/page/')) return app.readingMode ? '阅读中' : '编辑中';
  if (route.path.startsWith('/inbox')) return '收集箱';
  if (route.path.startsWith('/tasks')) return '任务看板';
  if (route.path.startsWith('/search')) return '搜索';
  if (route.path.startsWith('/graph')) return '知识图谱';
  if (route.path.startsWith('/settings')) return '设置';
  if (route.path.startsWith('/customer-research')) return '客户调研';
  return '操作台';
});

const tabletopActions = computed<TabletopAction[]>(() => {
  const actions: TabletopAction[] = [
    { key: 'new-page', label: '新建页面', icon: 'plus', action: () => quickNew() },
    { key: 'note', label: '记灵感', icon: 'lightbulb', action: () => quickNote() },
    { key: 'catalog', label: '目录', icon: 'list-tree', action: () => toggleSidebar() },
    { key: 'search', label: '搜索', icon: 'search', action: () => go('/search') },
    { key: 'inbox', label: '收集箱', icon: 'inbox', action: () => go('/inbox') },
  ];
  // 阅读 / 编辑页：下半屏给「阅读 ↔ 编辑」开关（与全站同一份 readingMode 状态）
  if (route.path.startsWith('/page/')) {
    actions.push({
      key: 'reading',
      label: app.readingMode ? '去编辑' : '回阅读',
      icon: 'pencil',
      action: () => app.setReadingMode(!app.readingMode),
    });
  }
  actions.push({ key: 'agent', label: 'Agent', icon: 'ai', action: () => app.toggleChat(true) });
  return actions;
});

/** 换了页面就把手势复位（滚动位置是新的，不能带着上一页的跟手位移） */
watch(() => route.path, () => abortPull());

async function quickNew() {
  // Electron 桌面壳不支持原生 prompt()，用应用内 promptDialog
  const title = await promptDialog({
    title: '新建页面',
    message: '页面标题：',
    value: '未命名页面',
    confirmText: '创建',
  });
  if (title === null) return;
  const { data } = await api.post('/api/pages', { dir: 'Wiki', title: title || '未命名页面' });
  sidebarRef.value?.load();
  // 新建的空页面没有可读内容，直接进编辑器
  app.setReadingMode(false);
  router.push(`/page/${data.meta.id}`);
}

/** 左下角「+」与 Ctrl+N：记一条灵感（建到 原始资料/灵感碎片/），新建 Wiki 页面仍走侧栏顶部「+」 */
async function quickNote() {
  const created = await createIdeaNote();
  if (!created) return;
  sidebarRef.value?.load();
  // 不开「强制编辑器」：灵感页现在就是普通页面，跟着全站形态走（默认沉浸阅读，抬头「返回编辑」进编辑器）
  router.push(`/page/${created.id}`);
}

function onKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    if (e.defaultPrevented || isActive('/settings')) return;
    e.preventDefault();
    commandPaletteOpen.value = !commandPaletteOpen.value;
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
    e.preventDefault();
    quickNote();
  } else if (e.key === 'Escape' && commandPaletteOpen.value && !e.defaultPrevented) {
    e.preventDefault();
    commandPaletteOpen.value = false;
  } else if (e.key === 'Escape' && app.sidebarFull && !e.defaultPrevented) {
    // 满窗目录的退出键：与内置 Agent 满窗（ChatDrawer 的 Esc）同一套手感。
    // 弹窗/确认框自己会 preventDefault，编辑器全屏的 Esc 也会先处理，这里不抢。
    app.setSidebarFull(false);
  }
}

function onUpdateNoticeChange(visible: boolean, sourceUpdate: boolean) {
  updateNoticeVisible.value = visible;
  sourceHasUpdate.value = sourceUpdate;
}

/* ===== 软件更新自动检测：两级探测 + 自适应退避 =====
   进入应用 3 秒首查；之后按「这轮有没有发现更新」自适应：没发现就 2→5→10→30→60 分钟逐级拉长（有更新待处理时每分钟复查），
   发现了立刻回到最短间隔。切回前台 / 窗口聚焦 / 网络恢复再补查一次（20 秒去抖）。
   节奏策略与桌面主进程同源：lib/updateCadence.ts ↔ desktop/scripts/lib/update-cadence.js。
   手机端（Android App）走同一套节奏，只是把「检查」换成 App 内的 APK 更新检查：
   App 自己也会在启动/回前台时检查一次（MainActivity → AppUpdater.onForeground），两边互补。 */
async function autoCheckUpdate(): Promise<boolean> {
  const caps = await loadRuntimeCapabilities();
  if (caps.runtime === 'android-local') {
    if (!caps.features.apkUpdate) return false;
    await appUpdateStore.check();
    return true;
  }
  if (!caps.features.serverUpdate) return false;
  const desktop = (window as any).wikiDesktop;
  if (desktop?.getDesktopEnv) {
    try {
      const env = await desktop.getDesktopEnv();
      // 源码模式由主进程检查 Git 提交；Release 版本号不代表日常源码更新。
      if (env && !env.packaged && env.platform === 'win32') return false;
    } catch {
      // 壳信息暂不可用时继续检查服务器更新。
    }
  }
  await updateStore.check();
  return true;
}

let closeStream: (() => void) | null = null;
/** 推送兜底探针：SSE 晚到/丢失时按内容版本号自愈（见 lib/freshness） */
let freshness: ReturnType<typeof createFreshnessProbe> | null = null;
/** 兜底探针间隔：3 秒足够让「保存完成 → 侧栏出现」的体感保持在一瞬，探针本身只有几十字节 */
const FRESHNESS_INTERVAL_MS = 3000;
/** 收集箱 SSE 刷新去抖：批量拖入 / 多端同步连续落盘时合并为一次拉取 */
const INBOX_SSE_DEBOUNCE_MS = 200;
let inboxReloadTimer: ReturnType<typeof setTimeout> | null = null;
let updateTimer: ReturnType<typeof setTimeout> | null = null;
let updateBackoffIndex = 0;
let updatePokedAt = 0;

function scheduleInboxReload() {
  if (homeDisposed) return;
  if (inboxReloadTimer !== null) clearTimeout(inboxReloadTimer);
  inboxReloadTimer = setTimeout(() => {
    inboxReloadTimer = null;
    if (!homeDisposed) void inbox.load();
  }, INBOX_SSE_DEBOUNCE_MS);
}

function scheduleUpdateCheck(delayMs: number) {
  if (updateTimer) clearTimeout(updateTimer);
  updateTimer = setTimeout(() => { updateTimer = null; void runUpdateCheck(); }, delayMs);
}

/** 跑一轮检查并按结果排下一轮；这一形态不需要前端检测（源码模式/Android）就停表 */
async function runUpdateCheck() {
  let ran = false;
  try {
    ran = await autoCheckUpdate();
  } catch {
    // 网络抖动不当作「发现更新」，按未发现继续退避
  }
  if (!ran) return;
  updateBackoffIndex = nextBackoffIndex(updateBackoffIndex, updateStore.hasNewVersion || appUpdateStore.hasUpdate);
  scheduleUpdateCheck(backoffDelay(updateBackoffIndex));
}

/** 回到应用（切前台/聚焦/网络恢复）：补查一次，并把节奏拉回最灵敏档 */
function pokeUpdateCheck() {
  const now = Date.now();
  if (now - updatePokedAt < UPDATE_CHECK_POKE_DEBOUNCE_MS) return;
  updatePokedAt = now;
  updateBackoffIndex = 0;
  scheduleUpdateCheck(800);
}

function onUpdateVisibility() {
  if (document.visibilityState !== 'visible') return;
  pokeUpdateCheck();
  // 后台期间推送可能被节流/掉线：回前台立即对一次账，不等下一个探针周期
  void freshness?.check();
  if (!jobPollStopped && !homeDisposed) {
    if (jobTimer) {
      clearTimeout(jobTimer);
      jobTimer = undefined;
    }
    void pollJobs();
  }
}
function onUpdateOnline() {
  pokeUpdateCheck();
  void freshness?.check();
}
/** 窗口重新获得焦点（切回应用）：与回前台同口径，补一次推送对账 */
function onWindowFocus() {
  pokeUpdateCheck();
  void freshness?.check();
}
/* 切回首页 / 从设置回来后，看板卡片可能刚挂载：稍后再判一次 FAB 与快速灵感卡的重叠 */
watch(
  () => route.path,
  () => {
    scheduleCaptureCardVisibility();
    if (routeCaptureTimer !== undefined) window.clearTimeout(routeCaptureTimer);
    routeCaptureTimer = window.setTimeout(scheduleCaptureCardVisibility, 400);
  },
);
// 看板里任何模块加进来时「补拉」：近期待办在首页首次渲染时可能没有这个模块，
// 之后用户在编辑态加上，任务看板数据得跟着到（数据源在 EditorView，见 loadWelcomeOnce）
watch(
  () => homeBoard.board.modules.some((module) => module.kind === 'tasks'),
  (hasTasks) => {
    if (hasTasks && !homeTasks.board) void homeTasks.load();
  },
);
// 首页若有「收集箱」卡片：同一份 store，进页面时补一次，卡片里的待整理数与角标一致
watch(
  () => homeBoard.board.modules.some((module) => module.kind === 'inbox'),
  (hasInbox) => {
    if (hasInbox) void inbox.load();
  },
);

onMounted(() => {
  homeDisposed = false;
  window.addEventListener('keydown', onKey);
  window.addEventListener('resize', onWindowResize);
  window.addEventListener('resize', scheduleCaptureCardVisibility, { passive: true });
  window.addEventListener('scroll', scheduleCaptureCardVisibility, { capture: true, passive: true });
  initialCaptureTimer = window.setTimeout(scheduleCaptureCardVisibility, 600);
  // Android 返回键/侧滑返回：先收掉应用级浮层（我的面板 → 对话抽屉 → 文件树），
  // 都关着才交回原生（历史后退或退到后台）。桌面端没有原生调用，注册了也不会触发。
  // 折叠屏形态（半开横折 / 桌面姿态）：Viewport Segments 变化时重判上下分屏
  segmentQuery.addEventListener('change', onSegmentChange);
  stopBackHandler = registerBackHandler(() => {
    if (newSheetOpen.value) {
      newSheetOpen.value = false;
      return true;
    }
    if (moreOpen.value) {
      moreOpen.value = false;
      return true;
    }
    if (app.chatDrawerOpen) {
      app.toggleChat(false);
      return true;
    }
    if (app.sidebarFull) {
      closeSidebar();
      return true;
    }
    if (app.sidebarOpen) {
      closeSidebar();
      return true;
    }
    return false;
  });
  // 抽屉横滑手势：aside 一直挂在 DOM 里（v-show 切换），挂载时装一次即可
  if (sidebarEl.value) detachSidebarSwipe = installSidebarSwipe(sidebarEl.value);
  // 下拉刷新手势：.content 是外壳滚动容器（router-view 切换不清空它），挂载时装一次即可
  if (contentEl.value) detachPullRefresh = installPullRefresh(contentEl.value);
  app.loadUiPreferences(); // 侧栏「AI 工作区」默认隐藏，是否显示由服务端设置决定
  // 首页看板布局：先按本地那份画出来（进页面就有内容），服务端答复到了再校正（多端一致）
  void homeBoard.load();
  // 布局改动是去抖写服务端的（600ms）：页面隐藏/卸载前补一次，免得「刚拖完就关掉」只留在本地
  document.addEventListener('visibilitychange', flushHomeBoardOnHide);
  window.addEventListener('pagehide', flushHomeBoardWrite);
  loadRuntimeCapabilities().then((caps) => {
    if (homeDisposed) return;
    if (caps.features.jobs) {
      jobPollStopped = false;
      pollJobs();
    }
    // 本机壳（Android / 鸿蒙）的本地 API 与 WebView 同进程，不建立常驻 SSE；保存与同步会直接刷新对应界面。
    if (!isLocalShellRuntime(caps.runtime)) {
      // 服务端 SSE 实时推送：页面增删改/移动刷新正文与侧栏；Agent 提问弹在对话里，这里只提醒一句
      closeStream = openPageStream((ev) => {
        // 事件自带内容版本号：记下来，兜底探针就不会为这条事件再刷一遍
        freshness?.noteRevision(ev.rev);
        if (ev.type === 'settings-changed') {
          if (!homeBoard.editing) void homeBoard.load();
          void app.loadUiPreferences();
          // 会话分组定义 / 自动归档规则属于会话侧偏好：对端改了要刷新历史对话列表
          if (ev.key === 'session_groups' || ev.key === 'agent_session_policy') {
            void chat.loadSessions();
          }
          return;
        }
        if (ev.type === 'agent-question') {
          if (app.chatDrawerOpen) return;
          app.chatUnread = true;
          notify.info('Agent 在对话里问了一个问题，点选后它接着往下做');
          return;
        }
        // 收集箱变更（本端拖入、外部拷入或对端同步落地）：去抖刷新图标栏角标与列表；
        // 侧栏不展示收集箱，不要白白触发 applyPageEvent 重拉目录
        if (ev.type === 'file-changed' && String(ev.path || '').startsWith('收集箱/')) {
          scheduleInboxReload();
          return;
        }
        // 只对真实知识库内容事件刷新侧栏与编辑器；忽略 session-changed / board-changed 等非页面事件
        if (
          ev.type === 'page-changed'
          || ev.type === 'page-deleted'
          || ev.type === 'page-moved'
          || ev.type === 'file-changed'
        ) {
          app.applyPageEvent(ev);
        }
      }, () => {
        // 断线重连：断线期间的事件服务端不补发，立刻刷新收集箱/侧栏并补一次版本对账
        void inbox.load();
        app.bumpSidebar();
        void freshness?.check();
      });
      // 推送兜底探针：SSE 在反向代理缓冲、电脑休眠唤醒等场景下可能晚到或丢失，
      // 而 EventSource 只在真断开时重连——「连接还在、事件没来」时界面会一直停在旧状态。
      // 这里每 3 秒读一次内容版本号，变了才重读目录（保存后最多一个周期内出现）。
      // Android 本地端没有这个端点（本机服务只做窄代理），仍由同步内容版本号那条路兜底。
      freshness = createFreshnessProbe({
        fetchRevision: async () => Number((await api.get('/api/events/state')).data?.revision ?? 0),
        onChanged: () => {
          inbox.load();
          app.bumpSidebar();
        },
        intervalMs: FRESHNESS_INTERVAL_MS,
        isVisible: () => document.visibilityState === 'visible',
      });
      freshness.start();
    }
  });
  scheduleUpdateCheck(UPDATE_CHECK_STARTUP_MS);
  document.addEventListener('visibilitychange', onUpdateVisibility);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('online', onUpdateOnline);
  // 内置 Agent 正在跑的轮次要接上事件流：页面刷新后、或抽屉从没打开过，
  // 图标栏那颗「运行中」指示也得亮着（跑完还会亮小红点）。
  chat.syncRunningRuns().catch(() => {});
  // 图标栏「收集箱」角标：启动时取一次待整理数量
  inbox.load();
});
onUnmounted(() => {
  homeDisposed = true;
  if (initialCaptureTimer !== undefined) window.clearTimeout(initialCaptureTimer);
  if (routeCaptureTimer !== undefined) window.clearTimeout(routeCaptureTimer);
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('resize', onWindowResize);
  window.removeEventListener('resize', scheduleCaptureCardVisibility);
  window.removeEventListener('scroll', scheduleCaptureCardVisibility, true);
  if (captureVisibilityRaf) {
    cancelAnimationFrame(captureVisibilityRaf);
    captureVisibilityRaf = 0;
  }
  stopBackHandler?.();
  stopBackHandler = null;
  detachSidebarSwipe?.();
  detachSidebarSwipe = null;
  detachPullRefresh?.();
  detachPullRefresh = null;
  segmentQuery.removeEventListener('change', onSegmentChange);
  document.removeEventListener('visibilitychange', onUpdateVisibility);
  document.removeEventListener('visibilitychange', flushHomeBoardOnHide);
  window.removeEventListener('pagehide', flushHomeBoardWrite);
  void flushHomeBoardWrite(); // 卸载时也补一次（视图被整体换掉时不一定收到 pagehide）
  window.removeEventListener('focus', onWindowFocus);
  window.removeEventListener('online', onUpdateOnline);
  if (updateTimer) clearTimeout(updateTimer);
  if (inboxReloadTimer !== null) {
    clearTimeout(inboxReloadTimer);
    inboxReloadTimer = null;
  }
  jobPollStopped = true;
  if (jobTimer) clearTimeout(jobTimer);
  closeStream?.();
  closeStream = null;
  freshness?.stop();
  freshness = null;
});
</script>

<style scoped>
.layout {
  position: relative;
  display: flex;
  height: 100%;
  /*
   * clip 而不是 hidden：hidden 仍然是个「可滚动容器」，卡片从右缘滑入时那一瞬的
   * 溢出会被浏览器「把聚焦元素滚进视野」顺走十几像素，整个界面（图标栏 + 文件树）
   * 跟着横移再弹回，看着就是呼出时左侧抖一下。clip 直接封掉滚动这条路；
   * 前面留一行 hidden 给不认 clip 的老浏览器兜底（那边还有 preventScroll 顶着）。
   */
  overflow: hidden;
  overflow: clip;
  /* 玻璃底交给 body 渐变，壳层透明 */
  background: transparent;
}

/*
 * 无缝一体左轨（2026-12 方案 B）：
 * 贴左通顶通底（52px），与右侧目录栏 0px 无缝连接，中间仅留 1px 发丝分隔线；
 * 上下仍保留 rail-cluster-nav / rail-cluster-tools 语义分组。
 */
.rail {
  position: absolute;
  top: var(--safe-top);
  bottom: var(--safe-bottom);
  left: var(--safe-left);
  width: 52px;
  padding: 10px 4px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  background: var(--sidebar-rail-material);
  border-right: 1px solid var(--sidebar-glass-border);
  z-index: var(--z-chrome);
}

.rail-cluster {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 4px 2px;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

/* 导航胶囊不参与拉伸；窗口很矮时由它自己收（按钮仍由触屏热区兜底） */
.rail-cluster-nav { flex: 0 1 auto; min-height: 0; }
.rail-cluster-tools { flex: none; }

.rail-logo {
  width: 30px;
  height: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 8px;
  border-radius: 8px;
  user-select: none;
  transition: border-color 150ms ease, transform 150ms ease;
}

.rail-logo:active {
  transform: scale(0.96);
}

.rail-btn {
  position: relative;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: var(--radius-control);
  color: var(--text-secondary);
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard), box-shadow var(--motion-fast) var(--ease-standard);
}

.rail-btn:hover {
  color: var(--text);
  background: var(--sidebar-hover);
}

/* 按下反馈：鼠标与触屏共用同一个令牌（触屏没有 hover，全靠这一层） */
.rail-btn:active {
  background: var(--press-bg);
}

.rail-btn:focus-visible,
.rail-logo:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: 2px;
}

.rail-btn.active {
  color: var(--sidebar-accent);
  background: var(--sidebar-selection-strong);
  box-shadow: inset 0 0 0 1px var(--sidebar-selection-border);
}

.rail-btn.open {
  color: var(--sidebar-accent);
  background: transparent;
}

.rail-btn.open:hover {
  background: var(--sidebar-hover);
}

.rail-btn .dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 7px;
  height: 7px;
  border: 1.5px solid var(--sidebar-glass-solid);
  border-radius: 50%;
  background: var(--sidebar-accent);
  pointer-events: none;
}

/* 「内置 Agent 正在回复」：图标呼吸 + 右上一颗脉冲点，抽屉关着也知道它还在干活 */
.rail-btn.is-running {
  color: var(--sidebar-accent);
}

.rail-btn.is-running > svg {
  animation: rail-thinking 1.6s ease-in-out 3;
}

.rail-btn .rail-running {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--sidebar-accent);
  box-shadow: 0 0 0 0 color-mix(in srgb, var(--sidebar-accent) 55%, transparent);
  animation: rail-pulse 1.6s ease-out 3;
  pointer-events: none;
}

/* 跑完的「新回复」小红点要压住脉冲点：同一位置，未读优先可见 */
.rail-btn.is-running .dot {
  border-color: var(--sidebar-glass-solid);
  animation: none;
}

@keyframes rail-thinking {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

@keyframes rail-pulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--sidebar-accent) 55%, transparent); }
  70% { box-shadow: 0 0 0 6px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}

@media (prefers-reduced-motion: reduce) {
  .rail-btn.is-running > svg,
  .rail-btn .rail-running {
    animation: none;
  }
}

.rail-divider {
  width: 20px;
  height: 1px;
  margin: 8px 0;
  background: var(--sidebar-hairline);
}

.sidebar {
  position: absolute;
  top: var(--safe-top);
  bottom: var(--safe-bottom);
  left: calc(52px + var(--safe-left));
  min-width: 0;
  overflow: hidden;
  border: 0;
  border-right: 1px solid var(--sidebar-glass-border);
  border-radius: 0;
  background: var(--sidebar-material);
  box-shadow: none;
  z-index: var(--z-sidebar);
}

.fold-resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  width: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: col-resize;
  touch-action: none;
  z-index: var(--z-resizer);
}

.fold-resizer::after {
  content: '';
  width: 4px;
  height: 44px;
  border-radius: 999px;
  background: var(--border-strong);
  transition: background var(--motion-fast) var(--ease-standard), height var(--motion-fast) var(--ease-standard);
}

.fold-resizer:hover::after,
.fold-resizer:active::after {
  height: 64px;
  background: var(--sidebar-accent);
}

.resizer {
  position: absolute;
  top: var(--safe-top);
  bottom: var(--safe-bottom);
  left: calc(52px + var(--sidebar-width) - 4px + var(--safe-left));
  width: 8px;
  cursor: col-resize;
  background: transparent;
  outline: none;
  z-index: var(--z-resizer);
}

.resizer::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 1px;
  background: transparent;
  transition: width var(--motion-fast) var(--ease-standard),
    left var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard);
}

/* 拖拽中不要过渡：高亮线必须跟着指针走，不能滞后一帧半 */
.layout.sidebar-resizing .resizer::before { transition: none; }

.resizer:hover::before,
.resizer:focus-visible::before {
  left: 3px;
  width: 2px;
  background: var(--sidebar-accent);
}

.resizer:focus-visible {
  box-shadow: 0 0 0 2px var(--sidebar-focus-ring);
}

.content {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding-left: calc(52px + var(--safe-left));
  /*
   * 上下各让开系统栏：安卓边到边后 WebView 顶边就是屏幕顶边，正文不能顶到状态栏/导航栏
   * 底下（视图自己的 absolute 顶栏也挂在 .content 内，会一并被抬到状态栏下方）。
   */
  padding-top: var(--safe-top);
  padding-bottom: var(--safe-bottom);
  /* 横屏时系统导航栏会跑到右侧（inset-right>0）：正文右侧也要让开，否则末列被导航键压住 */
  padding-right: var(--safe-right);
  background: transparent;
  /* 下拉刷新自己接管「顶部继续往下拉」：别让浏览器再叠一层 overscroll 光晕/滚动链 */
  overscroll-behavior-y: contain;
  transition: padding-left var(--motion-base) var(--ease-standard),
    padding-right var(--motion-base) var(--ease-standard),
    padding-top var(--motion-base) var(--ease-standard);
}

.layout.update-notice-visible .content { padding-top: calc(52px + var(--safe-top)); }
.layout.chat-dock-open :deep(.update-notice) { right: calc(var(--chat-w) + 24px); }

/*
 * AI 首页 Agent 工作台（2026-11-30）：满窗对话右侧让出预览栏。
 * --agent-preview-w 由模板按「预览是否显示」给值（0 时对话自动铺满）；
 * 进 / 出工作台时右侧边距走与抽屉同一套几何过渡。
 */
.layout.agent-workspace :deep(.chat-drawer.full) {
  right: var(--agent-preview-w, 0px);
  transition: right var(--motion-base) var(--ease-standard);
}

.agent-preview {
  position: absolute;
  top: var(--safe-top);
  right: var(--safe-right);
  bottom: var(--safe-bottom);
  width: var(--agent-preview-w, 0px);
  min-width: 0;
  overflow: hidden;
  z-index: var(--z-subpanel);
}

/* 满窗目录铺满正文时预览没有位置（工作台本身也会退出），留一条兜底 */
.layout.sidebar-full .agent-preview { display: none; }

/*
 * 宽屏设置页自己管两根滚动条（左侧目录列 / 右侧内容列，见 styles/settings.css），内容区
 * .content 不参与滚动：它是 Home 的整页滚动容器，一旦被顶高就多出第三根滚动条——而设置页里
 * 只要有一个绝对定位元素漏出壳层（浮层残留、第三方库节点……），.content 就会被顶高 264px
 * （2026-09-27 用户报「最外边这根滑动条没用」：拖它什么都看不到，只把整页推歪）。
 * 选择器带上 .layout 提高权重，压过上面 .content[data-v-*] 的 overflow-y: auto。
 * 窄屏（≤768px）设置页退回整页滚动，滚动权就在 .content 手上，这里不能管。
 */
@media (min-width: 769px) {
  .layout.settings-open .content {
    overflow: hidden;
  }
}

.layout.sidebar-open .content {
  padding-left: calc(var(--sidebar-width) + 52px + var(--safe-left));
}

/*
 * 设置页（2026-11 版式评审 P0-1）：进入设置后收起知识库栏。
 * 设置有自己的左栏导航，再并排一棵知识库树会把内容压到 750px 左右，
 * 读起来像「知识库旁边挂了个设置面板」。收起只影响设置路由，离开即恢复。
 * 例外是满窗 Agent 工作台：Agent 已经盖住设置正文，左栏要回到「知识库 / 历史对话」
 * 页签，和从 AI 首页打开是同一页（2026-11-30 用户口径）；退出工作台即恢复设置页版式。
 */
@media (min-width: 769px) {
  .layout.settings-open:not(.agent-workspace) .sidebar,
  .layout.settings-open:not(.agent-workspace) .resizer {
    display: none;
  }
  .layout.settings-open:not(.agent-workspace) .content {
    padding-left: calc(52px + var(--safe-left));
  }
}

/*
 * 知识库目录满窗（2026-10-03）：与内置 Agent 满窗（.chat-drawer.full）同一套落位，
 * 方向相反——贴边铺满正文区、保留左侧图标栏、不再留玻璃边距与圆角。
 * 几何写成具体长度（left / width / top / bottom 都可插值），点一下才是「拉过去」而不是跳过去。
 * width / max-width 带 !important：浮层档（<840px）把侧栏当浮层写死了 min() 与 400px 上限，
 * 「满窗」必须盖过它，否则只铺到 400px（原型里就踩过这一条）。
 */
.sidebar {
  transition: left var(--motion-base) var(--ease-standard), top var(--motion-base) var(--ease-standard),
    bottom var(--motion-base) var(--ease-standard), width var(--motion-base) var(--ease-standard),
    border-radius var(--motion-base) var(--ease-standard), box-shadow var(--motion-base) var(--ease-standard);
}

/* 拖动宽度时不做过渡（否则每帧都在追上一帧的值） */
.layout.sidebar-resizing .sidebar {
  transition: none;
}

/*
 * 满窗目录的头部高度：内置 Agent 在满窗目录里要让出这一条（见 ChatDrawer 的
 * .layout.sidebar-full 规则），目录的「全部展开 / 新建 / 收回」才始终可点。
 * 数值与 Sidebar 的 .kb-head 高度同源，改那边时一起改。
 */
.layout.sidebar-full {
  --kb-head-h: 52px;
}

.layout.sidebar-full .sidebar {
  position: absolute;
  top: var(--safe-top);
  bottom: var(--safe-bottom);
  left: calc(52px + var(--safe-left));
  width: calc(100% - 52px - var(--safe-left)) !important;
  max-width: none !important;
  border-color: transparent;
  border-radius: 0;
  box-shadow: none;
  background: var(--bg);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  z-index: var(--z-subpanel);
}

/* 满窗是「看目录」的形态：正文被盖住，且不该被误点（点目录行才是唯一动作） */
.layout.sidebar-full .content {
  pointer-events: none;
}

/* 满窗下目录就是主角：分隔条让位（目录已经铺满，拖动宽度没有意义） */
.layout.sidebar-full .resizer {
  display: none;
}

/*
 * 内置 Agent 悬浮卡片打开：正文让出卡片宽度（贴边 8px + 呼吸 12px），
 * 与左侧文件树让位同一套节奏——两边都是「浮层出现、正文平移让位」，不是压住正文。
 */
.layout.chat-dock-open .content {
  padding-right: calc(var(--chat-w, 0px) + 20px + var(--safe-right));
}

/* 拖卡片宽度时正文跟手：过渡会把让位拖后 180ms，卡片就压到字上了 */
.layout.chat-dragging .content {
  transition: none;
}

.sidebar-slide-enter-active,
.sidebar-slide-leave-active {
  transition: transform 160ms ease, opacity 160ms ease;
}

.sidebar-slide-enter-from,
.sidebar-slide-leave-to {
  transform: translateX(-14px) scale(0.985);
  opacity: 0;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 160ms ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

.bottom-nav { display: none; }
.mask { display: none; }

.more-mask { display: none; }
.more-sheet { display: none; }

/*
 * 壳层新增件（2026-11 设备矩阵）：宽度切换由 .layout.size-* 类承接（见下方「设备矩阵」段），
 * 这里只写与尺寸档无关的下拉刷新 / 新建 FAB / 新建面板样式。
 */

/* ---- 下拉刷新指示器：贴在滚动容器顶部，跟手位移由模板内联 transform 给 ---- */
.pull-refresh {
  position: absolute;
  top: 0;
  left: 50%;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px 5px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card-bg);
  box-shadow: var(--shadow-raised);
  color: var(--text-secondary);
  font-size: var(--font-sm);
  line-height: 1.4;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
}

.pull-refresh.pulling,
.pull-refresh.refreshing { opacity: 1; }

/* 松手回弹才做过渡；跟手中（.pulling）必须一像素不差地贴着手指 */
.pull-refresh:not(.pulling) { transition: transform var(--motion-base) var(--ease-standard), opacity 160ms ease; }

.pull-ring { display: flex; flex: none; }
.pull-ring svg { display: block; transform: rotate(-90deg); }
.pull-track { stroke: var(--border-strong); stroke-width: 2.4; }
.pull-arc {
  stroke: var(--channel, var(--accent));
  stroke-width: 2.4;
  stroke-linecap: round;
  stroke-dasharray: 56.55px;
  transition: stroke-dashoffset 80ms linear;
}
.pull-refresh.refreshing .pull-ring svg { animation: pull-spin 900ms linear infinite; }

@keyframes pull-spin {
  to { transform: rotate(270deg); }
}

@media (prefers-reduced-motion: reduce) {
  .pull-refresh.refreshing .pull-ring svg { animation: none; }
}

/* ---- 新建 FAB（≤839）：底栏在时抬到栏上方 88px，medium 无底栏时贴右下 24px ---- */
.new-fab {
  position: fixed;
  right: calc(16px + var(--safe-right));
  bottom: calc(88px + var(--safe-bottom));
  z-index: calc(var(--z-chrome) + 1);
  height: 56px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 20px 0 18px;
  border-radius: 18px;
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: 15px;
  font-weight: 600;
  box-shadow: var(--shadow-dialog);
}

.new-fab:active { background: var(--action-solid-pressed); }

/* 软键盘弹起时底栏与常驻胶囊都收起了，FAB 也别挡输入区 */
html.kb-open .new-fab { display: none; }

.fab-pop-enter-active,
.fab-pop-leave-active { transition: opacity 160ms ease, transform 160ms ease; }

.fab-pop-enter-from,
.fab-pop-leave-to { opacity: 0; transform: translateY(10px) scale(0.96); }

/* ---- 「新建」选择面板（Teleport 到 body，宽度档无关）---- */
.new-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 15, 15, 0.26);
  backdrop-filter: blur(3px);
  -webkit-backdrop-filter: blur(3px);
  z-index: var(--z-chrome);
}

.new-sheet {
  position: fixed;
  right: calc(8px + var(--safe-right));
  bottom: calc(64px + var(--safe-bottom));
  left: calc(8px + var(--safe-left));
  padding: 10px 14px 14px;
  border: 1px solid var(--sidebar-glass-border);
  border-radius: 16px;
  background: var(--sidebar-material);
  box-shadow: var(--sidebar-mobile-shadow);
  backdrop-filter: saturate(150%) blur(24px);
  -webkit-backdrop-filter: saturate(150%) blur(24px);
  max-height: calc(100dvh - 72px - var(--safe-top) - var(--safe-bottom));
  overflow-y: auto;
  z-index: calc(var(--z-chrome) + 1);
}

/* medium 起没有底栏：面板直接贴底，只让开系统手势条 */
.new-sheet.no-nav { bottom: calc(8px + var(--safe-bottom)); }

.new-sheet-bar {
  width: 36px;
  height: 4px;
  margin: 0 auto 8px;
  border-radius: 2px;
  background: var(--sidebar-hairline);
}

.new-sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 0 2px 4px;
}

.new-sheet-title {
  margin: 0;
  font-size: 17px;
  font-weight: 650;
  color: var(--text);
}

.new-sheet-close {
  width: 44px;
  height: 44px;
  margin: -6px -8px -6px 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 12px;
  color: var(--text-secondary);
}

.new-sheet-close:active { background: var(--sidebar-hover); }

.new-sheet-actions { display: flex; flex-direction: column; }

.new-action {
  position: relative;
  width: 100%;
  min-height: 60px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 6px 8px 4px;
  text-align: left;
  color: var(--text);
}

.new-action + .new-action::before {
  content: '';
  position: absolute;
  top: 0;
  left: 60px;
  right: 6px;
  height: 1px;
  background: var(--sidebar-hairline);
}

.new-action:active { background: var(--press-bg); }

.new-action-icon {
  width: 44px;
  height: 44px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 12px;
  background: var(--sidebar-selection);
  color: var(--sidebar-accent);
}

.new-action-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.new-action-title { font-size: 15px; font-weight: 600; }
.new-action-sub { font-size: var(--font-sm); color: var(--text-secondary); }
.new-action-chevron { flex: none; color: var(--text-faint); }

@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .rail-cluster { background: var(--sidebar-rail-solid); }
  .sidebar { background: var(--sidebar-material-solid); }
}

/*
 * compact 兜底块（≤768 媒体查询）：<600 的手机直接吃满这一块；
 * 600–768 已经进入 medium，由文件末尾「设备矩阵」段的 .size-medium 规则压掉
 * （rail 重新显示、底栏隐藏、正文让开 72px）。
 */
@media (max-width: 768px) {
  .rail { display: none; }

  /* 直板手机（compact <600px）：微信式全屏直出目录页，铺满底栏之上全部宽度（无窄抽屉与右侧浪费） */
  .sidebar {
    position: fixed;
    top: var(--safe-top);
    bottom: calc(52px + var(--safe-bottom));
    left: var(--safe-left);
    right: var(--safe-right);
    width: auto !important;
    max-width: none !important;
    border: 0;
    border-radius: 0;
    box-shadow: none;
    z-index: var(--z-sidebar);
  }

  .resizer {
    display: none;
  }

  .mask {
    position: fixed;
    inset: 0;
    display: none;
    background: var(--mask);
    z-index: var(--z-mask);
  }

  .content {
    padding-bottom: calc(52px + var(--safe-bottom));
    padding-left: 0;
  }

  .layout.update-notice-visible .content { padding-top: calc(46px + var(--safe-top)); }

  .layout.sidebar-open .content {
    padding-left: 0;
  }

  /* 手机满窗目录（兼容兜底）：直板机默认即全屏，满窗下同样铺满并隐藏底栏 */
  .layout.size-compact.sidebar-full .sidebar {
    top: var(--safe-top);
    bottom: var(--safe-bottom);
    left: var(--safe-left);
    right: var(--safe-right);
    width: auto !important;
    border-radius: 0;
  }

  .layout.size-compact.sidebar-full .bottom-nav {
    display: none;
  }

  .bottom-nav {
    position: fixed;
    right: 0;
    bottom: 0;
    left: 0;
    display: flex;
    height: calc(52px + var(--safe-bottom));
    padding-bottom: var(--safe-bottom);
    overflow: hidden;
    border: 0;
    border-top: 1px solid var(--sidebar-glass-border);
    border-radius: 0;
    background: var(--sidebar-material);
    box-shadow: none;
    z-index: var(--z-chrome);
  }

  .bottom-nav button {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    color: var(--text-secondary);
  }

  /* 按下反馈：整栏是 12px 圆角的外壳，按钮自己只填底色、圆角交给外壳的 overflow 裁 */
  .bottom-nav button:active {
    background: var(--sidebar-active);
  }

  /* 当前分区：图标与文字一起用强调色（底部标签栏的选中态） */
  .bottom-nav button.active {
    color: var(--sidebar-accent);
  }

  .bottom-nav button span { font-size: 10px; }

  /* 底栏图标外层：只负责给「运行中 / 未读」小点定位（图标本身仍是 20px 细线） */
  .bn-icon {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .bn-dot {
    position: absolute;
    top: -3px;
    right: -6px;
    width: 7px;
    height: 7px;
    border: 1.5px solid var(--sidebar-glass-solid);
    border-radius: 50%;
    background: var(--sidebar-accent);
    pointer-events: none;
  }

  /* Agent 还有轮次在跑：与 rail 上同一套脉冲点，抽屉关着也能从底栏看出来 */
  .bn-running {
    position: absolute;
    top: -3px;
    right: -6px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--sidebar-accent);
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--sidebar-accent) 55%, transparent);
    animation: rail-pulse 1.6s ease-out 3;
    pointer-events: none;
  }

  /* 聊天抽屉在窄屏是整屏浮层：底部导航让位，否则盖住输入框与发送按钮 */
  .bottom-nav.chat-open { display: none; }

  /* 「我的」底部面板（2026-11 安卓改版）：列表式，取代原来的「更多」九宫格 */
  .more-mask {
    position: fixed;
    inset: 0;
    display: block;
    background: rgba(15, 15, 15, 0.26);
    backdrop-filter: blur(3px);
    -webkit-backdrop-filter: blur(3px);
    z-index: var(--z-chrome);
  }

  .more-sheet {
    position: fixed;
    right: calc(8px + var(--safe-right));
    bottom: calc(64px + var(--safe-bottom));
    left: calc(8px + var(--safe-left));
    display: block;
    padding: 10px 14px 14px;
    border: 1px solid var(--sidebar-glass-border);
    border-radius: 16px;
    background: var(--sidebar-material);
    box-shadow: var(--sidebar-mobile-shadow);
    backdrop-filter: saturate(150%) blur(24px);
    -webkit-backdrop-filter: saturate(150%) blur(24px);
    /* 矮视口（手机横屏/分屏）时面板会顶出屏幕：限定高度并允许内部滚动 */
    max-height: calc(100dvh - 72px - var(--safe-top) - var(--safe-bottom));
    overflow-y: auto;
    z-index: calc(var(--z-chrome) + 1);
  }

  .more-sheet-bar {
    width: 36px;
    height: 4px;
    margin: 0 auto 8px;
    border-radius: 2px;
    background: var(--sidebar-hairline);
  }

  /* 标题行 + 右上关闭：面板要有名字也要有显式出口（九宫格时代两样都没有） */
  .more-sheet-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 0 2px 4px;
  }

  .more-sheet-title {
    margin: 0;
    font-size: 17px;
    font-weight: 650;
    color: var(--text);
  }

  .more-sheet-close {
    width: 44px;
    height: 44px;
    /* 热区 44px，视觉靠负外边距贴回右上角，标题行不会被撑高 */
    margin: -6px -8px -6px 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 12px;
    color: var(--text-secondary);
  }

  .more-sheet-close:active { background: var(--sidebar-hover); }

  /* 账户行：只读展示（头像 + 本机名 / 同步状态），不做交互 */
  .more-account {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 2px 4px 12px;
  }

  .more-avatar {
    width: 46px;
    height: 46px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--accent-text);
    color: var(--on-accent);
    font-size: 18px;
    font-weight: 700;
  }

  .more-account-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .more-account-name {
    font-size: 16px;
    font-weight: 650;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .more-account-sub {
    font-size: var(--font-sm);
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* 快捷动作：两颗并排的方块按钮，≥52px 高（拇指好点） */
  .more-quick {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    padding: 0 4px 12px;
  }

  .more-quick button {
    min-height: 52px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 0 10px;
    border: 1px solid var(--sidebar-glass-border);
    border-radius: 12px;
    background: var(--card-bg);
    box-shadow: var(--shadow-raised);
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
  }

  .more-quick button:active { background: var(--sidebar-hover); }

  .more-quick-icon {
    display: flex;
    color: var(--sidebar-accent);
  }

  /* 列表：一张卡片里逐行排开；行高 ≥52px、行图标 44px 热区、行尾 chevron */
  .more-list {
    overflow: hidden;
    border: 1px solid var(--sidebar-glass-border);
    border-radius: 14px;
    background: var(--card-bg);
  }

  .more-row {
    position: relative;
    width: 100%;
    min-height: 52px;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px 4px 4px;
    /* 行在列表卡片里是通铺的一条：圆角交给外层 .more-list 的 overflow 裁 */
    border-radius: 0;
    text-align: left;
    color: var(--text);
  }

  .more-row + .more-row::before,
  .more-appearance .more-row::before {
    content: '';
    position: absolute;
    top: 0;
    left: 56px;
    right: 0;
    height: 1px;
    background: var(--sidebar-hairline);
  }

  .more-row:active { background: var(--press-bg); }

  .more-row-icon {
    position: relative;
    width: 44px;
    height: 44px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-secondary);
  }

  .more-row-main {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .more-row-title {
    font-size: 15px;
    font-weight: 550;
    line-height: var(--lh-tight);
    color: var(--text);
  }

  .more-row-sub {
    font-size: var(--fs-small);
    line-height: 1.4;
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .more-row-chevron {
    flex: none;
    color: var(--text-faint);
  }

  .more-dot {
    position: absolute;
    top: 8px;
    right: 8px;
    width: 7px;
    height: 7px;
    border: 1.5px solid var(--card-bg);
    border-radius: 50%;
    background: var(--sidebar-accent);
  }

  /* 外观：三颗分段在 320px 窄屏上会跟标题挤成一排，改成标题行下面整宽排；按钮 44px 高 */
  .more-appearance { display: block; }

  .more-row-static { cursor: default; }
  .more-row-static:active { background: transparent; }

  .more-theme {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: 2px 10px 12px 56px;
  }

  .more-theme button {
    height: 44px;
    border-radius: 10px;
    background: var(--bg-tertiary);
    color: var(--text-secondary);
    font-size: var(--font-sm);
    white-space: nowrap;
  }

  .more-theme button.active {
    background: var(--sidebar-selection-strong);
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--sidebar-focus-ring);
  }

  .more-theme button:active { background: var(--sidebar-active); }

  /*
   * 触屏手机：底部导航整格 48px 已经够高，但 10px 标签在小屏上读不清；
   * 这里只加字号，不抬整条栏（抬高会连带改 .content 的让位高度）。
   */
  @media (hover: none) and (pointer: coarse) {
    .bottom-nav button span { font-size: var(--fs-caption); }
  }
}

/*
 * 设备矩阵（2026-11 安卓改版）：windowSizeClass 的 600 / 840 两档由 .layout.size-* 类承载。
 * 这里不新增宽度 @media——全库断点白名单只管桌面三档（640/768/1024），600/840 是
 * Android WindowSizeClass 的另一套口径，写在 lib/windowSizeClass.ts 并由 JS 判档。
 *   compact  <600   ：五项底栏 + 抽屉侧栏（上面的 ≤768 兜底块已经给全）
 *   medium   600–839：rail + 无底栏；侧栏仍是浮层抽屉；正文让开 rail 72px
 *   expanded ≥840   ：rail + 常驻侧栏（回到本文件的基础桌面样式，桌面行为不变）
 */
.layout.size-medium .rail { display: flex; }

/* 600–839 不再有底栏：正文底部只让开系统栏 */
.layout.size-medium .bottom-nav { display: none; }

.layout.size-medium .content,
.layout.size-medium.sidebar-open .content {
  padding-left: calc(52px + var(--safe-left));
  padding-bottom: var(--safe-bottom);
}

/* 折叠屏 / 平板（medium 600–839）：0px 无缝紧贴左轨弹出大宽侧盖，右缘可拖宽或一键切满屏 */
.layout.size-medium:not(.sidebar-full) .sidebar {
  position: fixed;
  top: calc(var(--win-titlebar-h, 0px) + var(--safe-top));
  bottom: var(--safe-bottom);
  left: calc(52px + var(--safe-left));
  right: auto;
  width: var(--fold-sidebar-w, clamp(420px, 68vw, 520px)) !important;
  max-width: calc(100vw - 52px - var(--safe-left) - var(--safe-right));
  border: 0;
  border-right: 1px solid var(--border-strong);
  border-radius: 0 16px 16px 0;
  box-shadow: var(--sidebar-mobile-shadow);
  z-index: var(--z-sidebar);
}

.layout.size-medium .mask {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: calc(52px + var(--safe-left));
  display: block;
  background: var(--mask);
  z-index: var(--z-mask);
}

.layout.size-medium .resizer { display: none; }

/*
 * 竖屏 medium（安卓平板竖屏 800×1280、折叠屏竖持等）：
 * 侧盖铺满左轨右侧的整屏宽度，不再只占 420–520px、把右侧留成一条蒙层和半截正文（「竖屏左侧占不满」）。
 * 铺满后没有可拖宽空间：拖宽手柄与遮罩一起收起；横屏 medium 仍维持可拖宽侧盖 + 蒙层。
 * 用 orientation 而不是新宽度断点：不新增 600/840 之外的宽度口径。
 */
@media (orientation: portrait) {
  .layout.size-medium:not(.sidebar-full) .sidebar {
    left: calc(52px + var(--safe-left));
    right: var(--safe-right);
    width: auto !important;
    max-width: none !important;
    border-right: 0;
    border-radius: 0;
    box-shadow: none;
  }

  .layout.size-medium .fold-resizer,
  .layout.size-medium .mask { display: none; }
}

/* FAB：medium 没有底栏，贴右下 24px（compact 的 88px 见上面的 .new-fab 基础样式） */
.layout.size-medium .new-fab { bottom: calc(24px + var(--safe-bottom)); }

/* 触屏（折叠屏内屏 / 平板 / 横屏手机）：rail 图标用不可见热区补到 44px，视觉尺寸不变 */
@media (hover: none) and (pointer: coarse) {
  /* 拖宽手柄在触屏上是死控件：手指按不中 8px 竖条，还容易被误当成滚动边界 */
  .resizer { display: none; }

  .layout.size-medium .rail-btn,
  .layout.size-expanded .rail-btn {
    width: 36px;
    height: 36px;
  }

  .layout.size-medium .rail-cluster,
  .layout.size-expanded .rail-cluster { padding: 6px 3px; }

  .layout.size-medium .rail-btn::after,
  .layout.size-medium .rail-logo::after,
  .layout.size-expanded .rail-btn::after,
  .layout.size-expanded .rail-logo::after {
    content: '';
    position: absolute;
    inset: -4px;
    border-radius: 10px;
  }
}

/* 原生移动壳桥（如鸿蒙 ArkWeb 不命中 pointer: coarse）：左轨按钮同样补到 36px 视觉 + 44px 热区。
   直接写 html.native-system-bars 前缀（Vue scoped 只给末尾选择器加 data-v，避免 :global 吞掉后代选择器）。 */
html.native-system-bars .rail-logo { position: relative; }

html.native-system-bars .layout.size-medium .rail-btn,
html.native-system-bars .layout.size-expanded .rail-btn {
  width: 36px;
  height: 36px;
}

html.native-system-bars .layout.size-medium .rail-btn::after,
html.native-system-bars .layout.size-medium .rail-logo::after,
html.native-system-bars .layout.size-expanded .rail-btn::after,
html.native-system-bars .layout.size-expanded .rail-logo::after {
  content: '';
  position: absolute;
  inset: -4px;
  border-radius: 10px;
}

/*
 * 矮视口（手机横屏、分屏、折叠屏半开）：可视高度只有 320-400px。
 * 「更多」面板原来没有高度上限，5 列图标会顶出屏幕；底部导航也让位过多了。
 */
@media (max-height: 480px) {
  .more-sheet { max-height: calc(100dvh - 24px - var(--safe-top) - var(--safe-bottom)); }
}

.more-sheet-enter-active,
.more-sheet-leave-active {
  transition: transform var(--motion-base) var(--ease-standard), opacity var(--motion-base) var(--ease-standard);
}

.more-sheet-enter-from,
.more-sheet-leave-to {
  transform: translateY(24px);
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .rail-logo,
  .rail-btn,
  .resizer::before,
  .sidebar-slide-enter-active,
  .sidebar-slide-leave-active,
  .fade-enter-active,
  .fade-leave-active {
    transition-duration: 0.01ms;
  }
}
</style>
