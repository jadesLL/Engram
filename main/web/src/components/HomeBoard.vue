<template>
  <!-- 首页看板：日期 + 问候 + 可编辑模块列表（加 / 删 / 改 / 拖都由用户自己定） -->
  <div
    ref="boardEl"
    class="board"
    :class="{ 'editing-board': store.editing, 'mobile-edit': mobileEditing, 'ai-inline': aiInline }"
    :style="{ '--board-cols': displayColumns, '--grid-row-h': `${rowUnit}px` }"
  >
    <div class="board-cq">
      <div class="board-inner">
        <div class="board-top">
          <div class="board-date">{{ dateLine }} · ENGRAM</div>
          <div class="board-top-actions">
            <button
              v-if="mode === 'overview'"
              class="layout-btn"
              type="button"
              :class="{ on: store.editing }"
              :aria-pressed="store.editing"
              v-tooltip="store.editing ? '退出编辑' : '编辑首页：加模块、删模块、拖动排序'"
              @click="store.setEditing(!store.editing)"
            >
              <Icon :name="store.editing ? 'check' : 'settings'" :size="14" />
              <span>{{ store.editing ? '完成' : '编辑首页' }}</span>
            </button>
            <div class="home-mode" role="group" aria-label="首页视图">
              <button type="button" :class="{ on: mode === 'ai' }" :aria-pressed="mode === 'ai'" @click="setMode('ai')">AI 首页</button>
              <button type="button" :class="{ on: mode === 'overview' }" :aria-pressed="mode === 'overview'" @click="setMode('overview')">概览</button>
            </div>
          </div>
        </div>

        <HomeAi
          v-show="mode === 'ai'"
          :inline="aiInline"
          :greeting="greeting"
          :pages="stats.pages"
          :files="stats.files"
          :weekly="glance.weekly"
          :task-count="glance.tasks"
          :overdue="glance.overdue"
          :tasks="taskCards"
          :inbox-count="aiInboxCount"
          :recent="recentItems"
          :agent-name="agentName"
          :prompts="aiPrompts"
          :runtime-label="aiRuntimeLabel"
          :sync-label="aiSyncLabel"
          :sync-ok="aiSyncOk"
          @go="go"
          @note="quickNote"
          @inline-open="openInline"
          @inline-close="closeInline"
        />
        <div v-if="mode === 'overview'" class="board-overview">
        <header class="board-hero">
          <div class="board-hero-text">
            <h2 class="board-greeting">{{ greeting }}</h2>
            <p class="muted board-sub">
              库中已有 <strong>{{ stats.pages }}</strong> 个页面、<strong>{{ stats.files }}</strong> 份原始资料
            </p>
          </div>
          <div class="board-glance" aria-label="本周概览">
            <span class="glance-item"><em>本周新增</em><strong>{{ glance.weekly }}</strong></span>
            <span class="glance-item"><em>待办</em><strong>{{ glance.tasks }}</strong></span>
            <span class="glance-item" :class="{ warn: glance.overdue > 0 }"><em>逾期</em><strong>{{ glance.overdue }}</strong></span>
          </div>
        </header>

    <!-- 编辑态工具条：加模块 / 排整齐 / 紧凑 / 恢复默认 -->
    <div v-if="store.editing" class="manage-bar">
      <span class="manage-hint">
        <template v-if="mobileEditing">用每张卡右上角的 ↑ ↓ 调顺序、眼睛图标隐藏卡片；改动会自动保存，可用「撤销」回退。</template>
        <template v-else>拖动卡片 = 换位置；拖右下角 = 改大小；方向键微调、Shift+方向键改尺寸。</template>
      </span>
      <div class="manage-spacer" />
      <button class="manage-btn" type="button" :disabled="!store.history.length" @click="store.undo()">撤销</button>
      <!-- 紧凑 / 排整齐动的是桌面栅格坐标，手机编辑态没有意义：不给误触 -->
      <button v-if="!mobileEditing" class="manage-btn" type="button" title="把卡片往上收，消掉中间的空洞" @click="store.compact()">
        <Icon name="merge" :size="14" /><span>紧凑</span>
      </button>
      <button v-if="!mobileEditing" class="manage-btn" type="button" title="按当前顺序从左到右、从上到下重排一遍" @click="store.autoArrange()">
        <Icon name="refresh" :size="14" /><span>排整齐</span>
      </button>
      <button class="manage-btn primary" type="button" :disabled="store.board.modules.length >= MAX_MODULES" @click="toggleAdd">
        <Icon name="plus" :size="14" /><span>添加模块</span>
      </button>
      <button class="manage-btn" type="button" @click="onReset">恢复默认</button>
    </div>

    <!-- 模块面板：选类型 → 放进第一个空位（面板留着，可连续加） -->
    <div v-if="store.editing && addOpen" class="add-panel">
      <button
        v-for="meta in MODULE_META"
        :key="meta.kind"
        class="add-item"
        type="button"
        :disabled="store.board.modules.length >= MAX_MODULES"
        @click="onAdd(meta.kind)"
      >
        <span class="add-icon"><Icon :name="meta.icon" :size="16" /></span>
        <span class="add-text"><strong>{{ meta.title }}</strong><em>{{ meta.hint }}</em></span>
      </button>
    </div>

    <!--
      栅格看板（2026-10-07「手机桌面」模式）：固定 12 列 × N 行的 CSS Grid（列数见 lib/homeGrid.ts 的 GRID_COLS），
      每张卡用自己的 col/row/w/h 直接落在格子上（位置数据在 lib/homeBoard.ts + lib/homeGrid.ts）。
      拖动 = 改起点、拖右下角 = 改宽高，两者都吸附到格；碰撞由 placeItem 让位，所以不会叠、不会飞出页面。
    -->
    <div
      v-if="store.board.modules.length"
      ref="gridFrameEl"
      class="board-grid-frame"
      :style="mobileCanvas ? undefined : { height: `${canvasHeight}px` }"
    >
    <div
      ref="gridEl"
      class="board-grid"
      :class="{ editing: store.editing, 'mobile-list': mobileCanvas }"
      :style="{ '--grid-rows': gridRows, transform: mobileCanvas ? undefined : `scale(${boardScale})` }"
    >
      <div
        v-for="entry in boardModules"
        :key="entry.module.id"
        class="widget"
        :class="[{ dragging: dragId === entry.module.id }, entry.module.w >= 6 ? 'wide' : '']"
        :style="{
          gridColumn: `${entry.place.col + 1} / span ${entry.place.w}`,
          gridRow: `${entry.place.row + 1} / span ${entry.place.h}`,
          '--pop-index': String(Math.min(entry.index, 8)),
          transform: dragId === entry.module.id && gestureMode === 'move' ? `translate(${ghost.x}px, ${ghost.y}px)` : undefined,
        }"
        :data-module-id="entry.module.id"
        tabindex="-1"
      >
        <!-- 手机编辑：每张卡三个 44dp 按钮（上移 / 下移 / 隐藏），不做拖拽 -->
        <div v-if="mobileEditing" class="widget-tools" @pointerdown.stop @click.stop>
          <button
            type="button"
            class="widget-tool"
            :disabled="(mobileIndexById.get(entry.module.id) ?? 0) === 0"
            :aria-label="`上移「${entry.title}」`"
            @click.stop="moveMobileModule(entry.module, -1)"
          >
            <Icon name="chevron-up" :size="18" />
          </button>
          <button
            type="button"
            class="widget-tool"
            :disabled="(mobileIndexById.get(entry.module.id) ?? 0) === mobileOrdered.length - 1"
            :aria-label="`下移「${entry.title}」`"
            @click.stop="moveMobileModule(entry.module, 1)"
          >
            <Icon name="chevron-down" :size="18" />
          </button>
          <button
            type="button"
            class="widget-tool danger"
            :aria-label="`隐藏「${entry.title}」`"
            @click.stop="hideMobileModule(entry.module)"
          >
            <Icon name="eye-off" :size="18" />
          </button>
        </div>
        <HomeModuleShell
          :kind="entry.module.kind"
          :title="entry.title"
          :width="mobileCanvas ? GRID_COLS : entry.place.w"
          :height="entry.place.h"
          :auto-height="mobileCanvas"
          :capture-style="Number(entry.module.opts.captureStyle) || 2"
          :limit="entry.hasLimit ? entry.limit : undefined"
          :managing="store.editing && !mobileEditing"
          :dragging="dragId === entry.module.id"
          :target="dragId === entry.module.id"
          :summary="summaryOf(entry.module)"
          @activate="activateSummary"
          @remove="onRemove(entry.module)"
          @rename="onRename(entry.module)"
          @set-size="(width, height) => store.place(entry.module.id, { ...entry.module, w: width, h: height })"
          @set-opt="(key, value) => store.update(entry.module.id, { opts: { ...entry.module.opts, [key]: value } })"
          @drag-request="startDrag($event, entry.module.id)"
          @resize-request="startResize($event, entry.module.id)"
          v-slot="{ expanded, open, close, bodyHeight }"
        >
          <HomeAsk v-if="entry.module.kind === 'ask'" :title="entry.title" :width="mobileCanvas ? GRID_COLS : entry.place.w" :height="entry.place.h" :expanded="expanded" @open="open" @close="close" />
          <HomeCapture v-else-if="entry.module.kind === 'capture'" :title="entry.title" :width="mobileCanvas ? GRID_COLS : entry.place.w" :height="entry.place.h" :expanded="expanded" :submit="onIdea" :variant="Number(entry.module.opts.captureStyle) || 2" :ideas="ideaItems" @new="quickNote" @open="open" @go="go" />
          <HomeShortcuts v-else-if="entry.module.kind === 'shortcuts'" :agent-name="agentName" @go="go" @chat="onChat" />
          <HomeRecent v-else-if="entry.module.kind === 'recent'" :items="recentItems" :limit="entry.limit" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeNotes v-else-if="entry.module.kind === 'notes'" :items="ideaItems" :limit="entry.limit" :body-height="expanded ? undefined : bodyHeight" @go="go" @capture="quickNote" />
          <HomeTasks
            v-else-if="entry.module.kind === 'tasks'"
            :cards="taskCards"
            :limit="entry.limit"
            :body-height="expanded ? undefined : bodyHeight"
            :loading="tasksLoading"
            @go="go"
          />
          <HomeFresh v-else-if="entry.module.kind === 'fresh'" :items="freshItems" :limit="entry.limit" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeStats v-else-if="entry.module.kind === 'stats'" :pages="stats.pages" :counts="counts" :words="words" @go="go" />
          <HomeWeekly v-else-if="entry.module.kind === 'weekly'" :rows="weeklyRows" :days="7" @go="go" />
          <HomeTags v-else-if="entry.module.kind === 'tags'" :tags="tagList" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeSections v-else-if="entry.module.kind === 'sections'" :entries="sections" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeRoam v-else-if="entry.module.kind === 'roam'" :pages="roamCandidates" @go="go" @capture="quickNote" />
          <HomeSystem v-else-if="entry.module.kind === 'system'" :counts="counts" :agent-name="agentName" @go="go" />
          <HomeRing v-else-if="entry.module.kind === 'ring'" :pages="props.pages" :files="props.fileCount" @go="go" />
          <HomeHeat v-else-if="entry.module.kind === 'heat'" :pages="props.pages" :weeks="entry.limit" />
          <HomeInbox v-else-if="entry.module.kind === 'inbox'" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeQueue v-else-if="entry.module.kind === 'queue'" :files="rawFiles" :loading="queueLoading" :error="queueError" :limit="12" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeBoardCard v-else-if="entry.module.kind === 'board'" :board="tasks.board" :loading="tasksLoading" @go="go" />
          <HomeActivity v-else-if="entry.module.kind === 'activity'" :items="changeLogItems" :limit="entry.limit" :body-height="expanded ? undefined : bodyHeight" @go="go" />
          <HomeDigest v-else-if="entry.module.kind === 'digest'" :lines="digestLines" :agent-name="agentName" :body-height="expanded ? undefined : bodyHeight" @go="go" @chat="onChat" />
          <HomeSync v-else />
        </HomeModuleShell>
      </div>

      <!-- 拖动时的高亮落点：直接画在栅格上（用户看到的就是松手后卡片的位置） -->
      <div
        v-if="targetPreview"
        class="drop-cell"
        :style="{
          gridColumn: `${targetPreview.col + 1} / span ${targetPreview.w}`,
          gridRow: `${targetPreview.row + 1} / span ${targetPreview.h}`,
        }"
        aria-hidden="true"
      />
    </div>
    </div>
    <div v-else class="board-empty"><p class="board-empty-title">把首页变成你的工作台</p><p class="board-empty-sub">添加常用卡片，从一条灵感开始。</p><button class="manage-btn primary" type="button" @click="openAdd">添加卡片</button></div>
    </div>
        </div>
  </div>
</div>
</template>

<script setup lang="ts">
import { computed, effectScope, nextTick, onMounted, onUnmounted, ref, watch, type ComputedRef } from 'vue';
import { confirmDialog, promptDialog } from '../lib/confirm';
import { notify } from '../lib/notify';
import Icon from './Icon.vue';
import HomeModuleShell from './HomeModuleShell.vue';
import HomeAsk from './HomeBoardModules/HomeAsk.vue';
import HomeCapture from './HomeBoardModules/HomeCapture.vue';
import HomeShortcuts from './HomeBoardModules/HomeShortcuts.vue';
import HomeRecent from './HomeBoardModules/HomeRecent.vue';
import HomeNotes from './HomeBoardModules/HomeNotes.vue';
import HomeTasks from './HomeBoardModules/HomeTasks.vue';
import HomeFresh from './HomeBoardModules/HomeFresh.vue';
import HomeStats from './HomeBoardModules/HomeStats.vue';
import HomeWeekly from './HomeBoardModules/HomeWeekly.vue';
import HomeTags from './HomeBoardModules/HomeTags.vue';
import HomeSections from './HomeBoardModules/HomeSections.vue';
import HomeRoam from './HomeBoardModules/HomeRoam.vue';
import HomeSystem from './HomeBoardModules/HomeSystem.vue';
import HomeRing from './HomeBoardModules/HomeRing.vue';
import HomeHeat from './HomeBoardModules/HomeHeat.vue';
import HomeInbox from './HomeBoardModules/HomeInbox.vue';
import HomeQueue from './HomeBoardModules/HomeQueue.vue';
import HomeBoardCard from './HomeBoardModules/HomeBoardSnapshot.vue';
import HomeActivity from './HomeBoardModules/HomeActivity.vue';
import HomeDigest from './HomeBoardModules/HomeDigest.vue';
import HomeSync from './HomeBoardModules/HomeSync.vue';
import HomeAi from './HomeAi.vue';
import { useHomeBoardStore } from '../stores/homeBoard';
import { useTasksStore } from '../stores/tasks';
import { useInboxStore } from '../stores/inbox';
import { useSyncStore } from '../stores/sync';
import {
  DEFAULT_LIMIT,
  MAX_MODULES,
  MODULE_META,
  freshPagesOf,
  homeDigest,
  heatmapDayCounts,
  moveModuleTo,
  kbCounts,
  limitOf,
  moduleMeta,
  moveModuleBy,
  recentPagesOf,
  resizeModuleBy,
  roamPool,
  sectionEntries,
  tagCounts,
  upcomingTasks,
  weeklyStats,
  type HomeModule,
  type HomeBoard,
  type ModuleKind,
} from '../lib/homeBoard.ts';
import { homeAiPrompts } from '../lib/homeAiPrompts.ts';
import { homeDateLine, homeGreeting, pageBadge, sinceShort, dueLabel, taskMeta, isOverdueCard } from '../lib/homeBoardData.ts';
import {
  GRID_COLS,
  GRID_CANVAS_WIDTH,
  GRID_ROW_PITCH,
  canvasScale,
  canvasDelta,
  normalizePlace,
  usedRows,
  viewportColumns,
  viewportPlaces,
  type GridPlace,
} from '../lib/homeGrid.ts';
import { WINDOW_SIZE_EXPANDED } from '../lib/windowSizeClass.ts';
import { boardView, filterCards, EMPTY_FILTER } from '../lib/taskBoard.ts';
import { pendingDistillOf, pendingDistillLabel, rawMaterialRoute, ratioRows } from '../lib/homeBoard.ts';
import type { HomeCardSummary, HomeCardRow } from '../lib/homeCardPresentation.ts';
import { useAppStore } from '../stores/app';
import { useChatStore } from '../stores/chat';
import { useServerUpdateStore } from '../stores/serverUpdate.ts';
import { useRuntimeCapabilities } from '../lib/capabilities';
import { registerBackHandler } from '../lib/androidBack';
import { api } from '../api';
import { syncStatusView } from '../lib/syncStatus.ts';
import { openJobsDrawer } from '../lib/jobsDrawer';
import { APP_VERSION } from '../version.ts';
import { documentTitleParts } from '../lib/documentTitle.ts';

/** 各列表类模块的条数上限（与 lib/homeBoard.ts 的归一口径一致；heat 的「条数」是周数） */
const LIMIT_MAX: Record<string, number> = { recent: 12, notes: 12, fresh: 12, tasks: 20, heat: 12 };

const props = defineProps<{
  /** 全部页面（已按更新时间倒序） */
  pages: any[];
  /** 原始资料份数 */
  fileCount: number;
  /** 「原始资料」整棵树的文件路径（分区导航计数用，可为空） */
  rawPaths: string[];
  /** 最近更新：只含 Wiki 非归档页与灵感碎片 */
  recentItems: any[];
  /** 近期灵感：只含灵感碎片 */
  ideaItems: any[];
  agentName: string;
  /**
   * 灵感落盘回调：请求由上层（编辑页）发出，返回是否成功。
   * 用回调 prop 而不是 emit——Vue 的 emit 返回值是 void，拿不到「成没成功」这个结果。
   */
  onIdea?: (content: string) => Promise<boolean>;
}>();

const emit = defineEmits<{
  (e: 'go', path: string): void;
  (e: 'chat'): void;
  (e: 'note'): void;
}>();

const store = useHomeBoardStore();
const tasks = useTasksStore();
const inbox = useInboxStore();

/** 侧栏接口已经携带真实账本状态；只在首页放了待提炼卡时读取，所有实例共用一份。 */
const rawFiles = ref<any[]>([]);
const queueLoading = ref(false);
const queueError = ref('');
const hasQueue = computed(() => store.board.modules.some((module) => module.kind === 'queue'));
async function refreshQueue() {
  if (!hasQueue.value || queueLoading.value || document.hidden) return;
  queueLoading.value = true;
  try {
    const { data } = await api.get('/api/files/list', { params: { dir: '原始资料' } });
    rawFiles.value = Array.isArray(data.files) ? data.files : [];
    queueError.value = '';
  } catch {
    queueError.value = rawFiles.value.length ? '刷新失败，显示上次清单' : '待提炼清单读取失败，稍后重试';
  } finally {
    queueLoading.value = false;
  }
}
watch([hasQueue, () => props.pages, () => props.fileCount], () => { void refreshQueue(); }, { immediate: true });
let queueTimer: ReturnType<typeof setInterval> | undefined;

const boardEl = ref<HTMLElement>();
const gridEl = ref<HTMLElement>();
const gridFrameEl = ref<HTMLElement>();
/*
 * 首页视图：默认「AI 首页」，可切回原卡片看板（概览）。
 * 选择写在 localStorage，跟本机设备走；不塞进 home_layout，避免多端同步时互相覆盖。
 */
type HomeViewMode = 'ai' | 'overview';
const HOME_VIEW_KEY = 'homeViewMode';
function readHomeView(): HomeViewMode {
  try { return localStorage.getItem(HOME_VIEW_KEY) === 'overview' ? 'overview' : 'ai'; } catch { return 'ai'; }
}
const mode = ref<HomeViewMode>(readHomeView());
/** AI 首页发出问题后主列转成对话：看板要给它整屏高度（.board-inner 变 flex 列） */
const aiInline = ref(false);
/** AI 首页要待办/收集箱；看板没放对应模块时也要拉一次，卡片切回来才有数 */
function loadAiData() {
  if (!tasks.board && !tasks.loading) void tasks.load();
  if (!inbox.loaded && !inbox.loading) void inbox.load();
}
function setMode(next: HomeViewMode) {
  if (mode.value === next) return;
  // 离开 AI 首页就把主列对话收掉：概览是看板，不该被一只聊天界面占着高度
  if (next !== 'ai') closeInline();
  mode.value = next;
  if (next === 'ai') store.setEditing(false);
  try { localStorage.setItem(HOME_VIEW_KEY, next); } catch { /* 隐私模式禁用存储时只影响记忆 */ }
  boardEl.value?.scrollTo({ top: 0 });
  if (next === 'ai') loadAiData();
}
const dateLine = computed(() => homeDateLine());
const greeting = computed(() => homeGreeting());
/** 页头右侧本周快照：与卡片同源的数据，只做三个数字，细节点开卡片看 */
const glance = computed(() => ({
  weekly: weeklyRows.value.reduce((n, row) => n + row.created, 0),
  tasks: taskCards.value.length,
  overdue: overdueCount.value,
}));
const stats = computed(() => ({ pages: (props.pages || []).length, files: props.fileCount || 0 }));
const counts = computed(() => kbCounts(props.pages, props.fileCount));
const sections = computed(() => sectionEntries(props.pages, props.rawPaths));
const tasksLoading = computed(() => tasks.loading && !tasks.board);
/** 全库字数（「知识库概览」与「运行状态」共用） */
const words = computed(() =>
  (props.pages || []).reduce((sum, page) => sum + Math.max(0, Number(page?.word_count) || 0), 0)
);
/** 本周新增（最近 7 天创建的页面） */
const freshItems = computed(() => freshPagesOf(props.pages, 7));
/** 本周动态：最近 7 天的新增 / 改动 / 字数，按分区归类（空的分类不画） */
const weeklyRows = computed(() => weeklyStats(props.pages, 7));
/** 随机漫游的候选池（组件自己从里面挑一篇，「换一个」不重渲染整页） */
const roamCandidates = computed(() => roamPool(props.pages));
/** 常用标签：库里出现最多的前 12 个 */
const tagList = computed(() => tagCounts(props.pages, 12));
/** 「最近改动」用同一批数据，观感是时间线（点 + 竖线） */
const changeLogItems = computed(() => recentPagesOf(props.pages));
/** 「Agent 摘要」：库存量 + 近 7 天动静 + 待办与收集箱，本地拼句，不调模型 */
const digestLines = computed(() =>
  homeDigest({
    pages: props.pages,
    files: props.fileCount,
    taskCount: taskCards.value.length,
    inboxPending: Number(inbox.activeCount || 0),
  })
);

/** 近期待办：与旧欢迎页同一口径（逾期 → 窗口内日期 → 周期 → 待定），条数由模块选项决定 */
const taskCards = computed(() => {
  if (!tasks.board) return [];
  const cards = filterCards(tasks.board, EMPTY_FILTER);
  const view = boardView(cards, { start: tasks.windowStart, end: tasks.windowEnd });
  return upcomingTasks(view.day, 20);
});
/** 逾期件数：待办卡的角标（「2 逾期」），没有逾期不显示 */
const overdueCount = computed(() => {
  if (!tasks.board) return 0;
  const cards = filterCards(tasks.board, EMPTY_FILTER);
  const view = boardView(cards, { start: tasks.windowStart, end: tasks.windowEnd });
  return view.day.filter((b) => b.bucket === 'overdue').reduce((n, b) => n + b.cards.length, 0);
});

/** AI 首页：收集箱条目与推荐问题（纯逻辑见 lib/homeAiPrompts.ts，含单测） */
const aiInboxCount = computed(() => Number(inbox.activeCount || 0));
const aiPrompts = computed(() => homeAiPrompts({
  tasks: taskCards.value.length,
  overdue: overdueCount.value,
  inbox: aiInboxCount.value,
  ideas: (props.ideaItems || []).length,
}));

function titleOf(module: HomeModule): string {
  return module.title || moduleMeta(module.kind).title;
}

/**
 * 模板用的模块视图：把「标题、条数」这类每帧要用的值一次算好。
 * hasLimit 说明这块模块有没有「显示 N 条」这一项（没有就不画步进器）。
 * 手机单列是 flex 布局，col/row 不参与排版、只认 DOM 顺序：用户改过手机顺序时按 mobileOrder 重排，
 * 没改过的老布局保持原数组顺序（观感不变）；桌面仍按栅格坐标落位，与这里的顺序无关。
 */
const boardModules = computed(() => {
  const source = previewBoard.value || store.board;
  const modules = mobileCanvas.value && mobileHasCustomOrder.value ? mobileOrderList() : source.modules;
  const placeById = new Map(source.modules.map((module, index) => [module.id, displayPlaces.value[index]]));
  return modules.map((module, index) => {
    const max = LIMIT_MAX[module.kind] || 0;
    const hasLimit = max > 0;
    const fallback = DEFAULT_LIMIT[module.kind] || 6;
    return {
      module: dragId.value === module.id && gestureMode.value === 'move' ? { ...module, ...gesture!.origin } : module,
      place: dragId.value === module.id && gestureMode.value === 'move' ? gesture!.origin : (placeById.get(module.id) ?? displayPlaces.value[index]),
      index,
      title: titleOf(module),
      hasLimit,
      limit: hasLimit ? limitOf(module.opts, fallback, max) : 0,
    };
  });
});

const sync = useSyncStore();
const serverUpdate = useServerUpdateStore();
const app = useAppStore();
const chat = useChatStore();
const { capabilities } = useRuntimeCapabilities();

/* ===== 主界面直转对话（2026-11-29） =====
 * 首页发出问题后不再打开右侧抽屉：看板给主列整屏高度，HomeAi 在里面挂 ChatDrawer 的
 * 嵌入形态。这里只管高度让位、返回键与「后打开者优先」——对话内容不进看板。 */
function openInline() {
  // 抽屉与主列对话共用一份会话：抽屉还开着就先收掉，别同屏两份聊天界面
  if (app.chatDrawerOpen) app.toggleChat(false);
  aiInline.value = true;
}
function closeInline() {
  if (!aiInline.value) return;
  aiInline.value = false;
  chat.toggleSessionPanel(false);
}
/* 从 rail / 状态胶囊打开抽屉时主列对话让位（与窄窗口侧栏「后打开者优先」同一口径） */
watch(
  () => app.chatDrawerOpen,
  (open) => {
    if (open) closeInline();
  }
);
/* 这一屏就是对话：清掉未读；同时用 body 类收掉「已最小化」胶囊，别压住输入区 */
watch(aiInline, (on) => {
  document.body.classList.toggle('ai-home-inline', on);
  if (on) app.chatUnread = false;
});
let stopInlineBack: (() => void) | null = null;
/** AI 首页右栏底部：运行形态 + 同步状态；没有同步配置时只说「本地模式」 */
const aiRuntimeLabel = computed(() =>
  capabilities.value.runtime === 'desktop' ? '桌面端本地服务'
    : capabilities.value.runtime === 'android-local' ? '手机本地服务'
      : '服务器 / Docker'
);
const aiSyncView = computed(() => syncStatusView(sync.status, {
  androidLocal: capabilities.value.runtime === 'android-local',
  updating: serverUpdate.updating,
}));
const aiSyncLabel = computed(() => aiSyncView.value?.label || '本地模式');
const aiSyncOk = computed(() => aiSyncView.value?.tone === 'ok');
function activateSummary(row: HomeCardRow) { if (row.action === 'chat') onChat(); else if (row.action === 'capture') quickNote(); else if (row.action === 'jobs') openJobsDrawer(); else if (row.path) go(row.path); }

/**
 * 摘要记忆：模板对每块模块每帧都要读 summaryOf（拖动时一帧一次），每次重算都是上百个
 * 字符串与对象的分配。这里按模块 id 记一份 computed——依赖没变就直接复用。
 * 拖动中的 preview 副本不参与：摘要由 store 里的模块配置（kind/opts）与各数据源决定，
 * 与卡片落点无关，所以查 store 里的同名模块即可（拖动中只有这一处 O(n) 查找）。
 */
/** 缓存里的 computed 由组件自己的 effectScope 收口：卸载时统一 stop，不留订阅 */
const summaryScope = effectScope();
const summaryCache = new Map<string, ComputedRef<HomeCardSummary>>();
function summaryOf(module: HomeModule): HomeCardSummary {
  let cached = summaryCache.get(module.id);
  if (!cached) {
    cached = summaryScope.run(() => computed(() => {
      const live = store.board.modules.find((item) => item.id === module.id) ?? module;
      return computeSummary(live);
    }))!;
    summaryCache.set(module.id, cached);
  }
  return cached.value;
}

function computeSummary(module: HomeModule): HomeCardSummary {
  const rowsOf = (list: any[], max = 12): HomeCardRow[] => list.slice(0,max).map(p=>({ text:documentTitleParts(p.title || String(p.path || '').split('/').pop() || '未命名').name, detail:p.updated_at ? sinceShort(p.updated_at) : '', meta:pageBadge(p).meta,type:pageBadge(p).label, path:p.id ? `/page/${p.id}` : p.path ? `/page?file=${encodeURIComponent(p.path)}` : undefined }));
  const pageSummary = (list: any[], empty: string, footer = '按更新时间'): HomeCardSummary => {
    const rows = rowsOf(list, limitOf(module.opts, 12, 20));
    return { value:list.length, label:'篇页面', presentation:'list', rows, header:`${rows.length} 条`, footer, empty };
  };
  /**
   * 近期灵感（2026-11-10 卡片美化）：跟「最近更新」并排时不能再长得一样。
   * 最近更新按「多久以前更新」排，这里按「哪天记下的 + 灵感碎片」排；标题里的日期前缀已经由 documentTitleParts 去掉。
   */
  const recordedDate = (page: any): string => {
    const matched = String(page?.title || '').match(/(\d{4})[.\-](\d{1,2})[.\-](\d{1,2})/);
    if (matched) return `${matched[1]}.${matched[2].padStart(2,'0')}.${matched[3].padStart(2,'0')}`;
    const stamp = page?.created_at || page?.updated_at;
    return stamp ? String(stamp).slice(0, 10).split('-').join('.') : '';
  };
  const noteRowsOf = (list: any[], max = 12): HomeCardRow[] => list.slice(0,max).map(p=>({ text:documentTitleParts(p.title || String(p.path || '').split('/').pop() || '未命名').name, detail:recordedDate(p), meta:'灵感碎片', type:'灵感', tone:'idea', path:p.id ? `/page/${p.id}` : undefined }));
  const facts: HomeCardRow[] = [
    {text:'概念',detail:counts.value.concepts,amount:counts.value.concepts,path:'/search?q=概念',tone:'concept'},
    {text:'实体',detail:counts.value.entities,amount:counts.value.entities,path:'/search?q=实体',tone:'entity'},
    {text:'资料',detail:counts.value.files,amount:counts.value.files,path:'/search?q=原始资料',tone:'note'},
  ];
  switch (module.kind) {
    case 'ask': return { value:'问答', label:'向 Agent 提问', action:true };
    case 'capture': return {value:'记灵感',label:'随手一句，稍后整理',action:true,rows:rowsOf(props.ideaItems),empty:'记一条灵感，稍后整理'};
    case 'stats': return {value:stats.value.pages,label:'知识页面',rows:facts,chart:'bars',footer:`总计 ${words.value.toLocaleString()} 字`};
    case 'ring': { const ratios=ratioRows(props.pages,props.fileCount);return {value:ratios.total,label:'项知识与资料',rows:ratios.rows.map((r,i)=>({...facts[i],detail:`${r.value} · ${Math.round(r.ratio*100)}%`})),chart:'ring'}; }
    case 'tasks': return {value:taskCards.value.length,label:'件待办',presentation:'tasks',badge:overdueCount.value?{tone:'danger',text:`${overdueCount.value} 逾期`}:undefined,footer:'按到期日',rows:taskCards.value.slice(0,limitOf(module.opts,5,20)).map(c=>({text:c.text,meta:taskMeta(c),badge:{text:dueLabel(c),tone:isOverdueCard(c)?'danger':'plain'},path:'/tasks'})),empty:tasksLoading.value?'正在读取任务…':'近期没有待办，打开看板查看'};
    case 'notes': {
      const rows = noteRowsOf(props.ideaItems, limitOf(module.opts, 12, 20));
      return {value:props.ideaItems.length,label:'条灵感',presentation:'list',rows,header:`${rows.length} 条`,footer:'按记录日期',empty:'还没有灵感，记下一条想法'};
    }
    case 'recent': return pageSummary(props.recentItems,'还没有最近更新的页面');
    case 'activity': return pageSummary(changeLogItems.value,'近期没有页面改动','按改动时间');
    case 'fresh': return pageSummary(freshItems.value,'最近七天还没有新增页面','近 7 天');
    // 热力卡的摘要只在 1×1 磁贴或窄卡上用：给「本周改动了多少篇」，别让磁贴显示 0
    case 'heat': {
      const days = heatmapDayCounts(props.pages, 12).filter((cell) => !cell.future);
      return { value: days.filter((cell) => cell.count > 0).length, label: '活跃日' };
    }
    case 'weekly': {
      const TONES: Record<string, 'concept'|'entity'|'note'|'idea'> = { concept:'concept', entity:'entity', note:'note', idea:'idea' };
      const created = weeklyRows.value.reduce((n,r)=>n+r.created,0);
      const changed = weeklyRows.value.reduce((n,r)=>n+r.updated,0);
      return {value:changed,label:'本周改动',header:'近 7 天',chart:'bars',footer:`近 7 天新增 ${created} 篇`,rows:weeklyRows.value.map(r=>({text:r.label,detail:String(r.updated),amount:r.updated,tone:TONES[r.key],path:`/search?q=${encodeURIComponent(r.label)}`})),empty:'本周还没有更新记录'};
    }
    case 'tags': return {value:tagList.value.length,label:'个常用标签',rows:tagList.value.map(r=>({text:r.tag,detail:r.count,path:`/search?q=${encodeURIComponent(r.tag)}`})),empty:'给页面加一个标签，这里就会显示'};
    case 'sections': return {value:sections.value.length,label:'个分区',rows:sections.value.map(r=>({text:r.label,detail:r.count,amount:r.count,path:`/search?q=${encodeURIComponent(r.label)}`})),chart:'bars'};
    case 'shortcuts': return {value:'快捷入口',label:'搜索 · 新建 · 图谱 · Agent',action:true,rows:[{text:'搜索',detail:'知识库',path:'/search'},{text:'新建',detail:'Wiki',path:'/page'},{text:'图谱',detail:'关系',path:'/graph'},{text:'Agent',detail:'对话',action:'chat'},{text:'看板',detail:'任务',path:'/tasks'},{text:'收集',detail:'资料',path:'/inbox'}]};
    case 'roam': return {value:'换一篇',label:`${roamCandidates.value.length} 篇可漫游`,action:true,rows:rowsOf(roamCandidates.value,8),empty:'知识库还没有可漫游的页面'};
    case 'inbox': return {value:Number(inbox.activeCount || 0),label:'份资料还没入库',presentation:'list',footer:'按入库时间',rows:(inbox.activeItems || []).slice(0,12).map((item:any)=>({text:String(item.path || '').split('/').pop() || '未命名资料',detail:item.status==='converted'?'已转换':'待整理',path:'/inbox'})),empty:'收集箱是空的，拖文件进来开始整理'};
    case 'queue': { const candidates=pendingDistillOf(rawFiles.value,rawFiles.value.length);return {value:queueError.value && !rawFiles.value.length ? '—' : queueLoading.value && !rawFiles.value.length ? '…' : candidates.length,label:queueError.value || '份资料等待提炼',rows:candidates.map(file=>({text:documentTitleParts(file.name).name,meta:String(file.path || '').split('/').slice(0,-1).join(' / '),detail:pendingDistillLabel(file),path:rawMaterialRoute(file)})),empty:queueError.value || (queueLoading.value ? '正在读取待提炼资料…' : '没有等待提炼的资料')}; }
    case 'board': return {value:tasks.board ? filterCards(tasks.board,EMPTY_FILTER).length : 0,label:'件任务',rows:(tasks.board?.groups || []).map(g=>({text:g.title,detail:g.cards.length,amount:g.cards.length,path:'/tasks'})),chart:'bars',empty:tasksLoading.value?'正在读取看板…':'暂无看板，打开任务页面生成'};
    case 'digest': return {value:digestLines.value.length,label:props.agentName || 'Agent 摘要',presentation:'list',rows:digestLines.value.map(text=>({text,action:'chat'}))};
    case 'system': { const jobs=app.jobs;const failed=Number(jobs?.failed || 0);const runtime=capabilities.value.runtime==='desktop'?'桌面端本地服务':capabilities.value.runtime==='android-local'?'手机本地服务':'服务器 / Docker';return {value:'运行中',label:runtime,status:{tone:failed?'warn':'ok',text:failed?`${failed} 项失败`:'运行中'},rows:[{text:'版本',detail:APP_VERSION,path:'/settings?section=update'},{text:'模式',detail:capabilities.value.runtime,path:'/settings'},{text:'Agent',detail:props.agentName || '未配置',action:'chat'},{text:'执行',detail:Number(jobs?.running || 0),action:'jobs'},{text:'排队',detail:Number(jobs?.pending || 0),action:'jobs'},{text:'失败',detail:failed,action:'jobs'}]}; }
    case 'sync': { const view=syncStatusView(sync.status,{androidLocal:capabilities.value.runtime==='android-local',updating:serverUpdate.updating});return {value:view?.label || '待配置同步',label:view?.detail || '添加成员设备后开始同步',presentation:'sync',status:{tone:view?.tone || 'muted',text:view?.label || '待配置同步'},rows:[...(sync.status?.peers || []).map(p=>({text:p.name,detail:p.online?'在线':'离线',path:'/settings?section=sync'})),{text:'待推送',detail:Number(sync.status?.pending || 0),path:'/settings?section=sync'}]}; }
  }
}

/* ===== 加模块 ===== */
const addOpen = ref(false);
function openAdd() {
  store.setEditing(true);
  addOpen.value = true;
}
function toggleAdd() {
  addOpen.value = !addOpen.value;
}
function onAdd(kind: ModuleKind) {
  if (!store.add(kind)) {
    notify.info(`首页最多 ${MAX_MODULES} 块模块`);
    return;
  }
  // 手机编辑：新卡片补到手机顺序末尾（之前改过顺序的保持不动）
  if (mobileEditing.value) {
    const added = store.board.modules.at(-1);
    if (added) persistMobileOrder([...mobileOrderList().filter((module) => module.id !== added.id), added]);
  }
  // 新模块落在末尾：下一帧把它滚进视野，否则「点了没反应」
  void nextTick(() => {
    const last = store.board.modules.at(-1);
    if (!last) return;
    boardEl.value
      ?.querySelector(`[data-module-id="${last.id}"]`)
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

/* ===== 删除 / 改名 / 恢复默认 ===== */
async function onRemove(module: HomeModule) {
  const ok = await confirmDialog({
    title: `删除「${titleOf(module)}」？`,
    message: '只从首页移除这块模块，知识库内容不受影响。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  store.remove(module.id);
  // 手机编辑：删掉一张后把顺序重新编号，避免 mobileOrder 出现空洞
  if (mobileEditing.value) persistMobileOrder(mobileOrderList());
}

async function onRename(module: HomeModule) {
  const current = module.title || moduleMeta(module.kind).title;
  const next = await promptDialog({
    title: '模块标题',
    message: '留空恢复默认标题：',
    value: current,
    confirmText: '保存',
  });
  if (next === null) return;
  const text = next.trim();
  store.update(module.id, { title: text });
  // 空标题 = 回到类型默认名：同时清掉「改过名」的标记（预览里显示的才是真名）
  if (!text) store.update(module.id, { opts: { ...module.opts, custom: false } });
}

async function onReset() {
  const ok = await confirmDialog({
    title: '恢复默认首页布局？',
    message: '当前模块的顺序、宽度、标题与删除记录都会被重置。',
    confirmText: '恢复默认',
    danger: true,
  });
  if (ok) store.resetToDefault();
}

/* ===== 模块内容回调 ===== */
/** 速记模块把内容递上来（它自己发请求与显示错误）；落盘由上层回调完成 */
async function onIdea(content: string): Promise<boolean> {
  const ok = (await props.onIdea?.(content)) ?? false;
  if (ok) void refreshQueue();
  return ok;
}
function go(path: string) {
  emit('go', path);
}
function onChat() {
  emit('chat');
}
function quickNote() {
  emit('note');
}

/* ===== 手势预览只在内存里计算；松手保存一次，取消不改变布局 ===== */
const dragId = ref('');
const targetPreview = ref<GridPlace | null>(null);
const previewBoard = ref<HomeBoard | null>(null);
const ghost = ref({ x: 0, y: 0 });
const gestureMode = ref<'move' | 'resize'>('move');
const gridWidth = ref(GRID_CANVAS_WIDTH);
const availableWidth = ref(GRID_CANVAS_WIDTH);
const mobileMedia = window.matchMedia('(max-width: 768px)');
const mobileBoard = ref(mobileMedia.matches);
/*
 * 手机编辑（2026-11 安卓改版）：≤839（compact + medium）不再强塞 1056px 画布横拖，
 * 改成「单列 + 每张卡上移/下移/隐藏」；桌面（≥840）仍是原来的拖拽/缩放编辑，零改动。
 * 顺序写在每个模块的 opts.mobileOrder 里：跟着 home_layout 同一份 JSON 落盘（服务端 + localStorage），
 * 桌面布局读的是 col/row，两套互不干扰；没改过顺序的设备按原视觉顺序（行优先）回退，观感不变。
 */
const viewportWidth = ref(window.innerWidth);
const mobileEditWidth = computed(() => viewportWidth.value < WINDOW_SIZE_EXPANDED);
const mobileEditing = computed(() => store.editing && mobileEditWidth.value);
/** 手机浏览/编辑走「按内容宽度重排」的窄画布；桌面浏览/编辑仍是固定 12 列画布 */
const mobileCanvas = computed(() => mobileBoard.value || mobileEditing.value);
/** 手机编辑的单列行高：与桌面一格同量级，卡片高度仍按原来的 h（行数） */
const MOBILE_EDIT_ROW_H = 76;

/** 手机顺序是否被用户改过：改过才按 mobileOrder 重排单列 DOM，没改过的沿用数组顺序 */
const mobileHasCustomOrder = computed(() =>
  store.board.modules.some((module) => Number.isFinite(Number(module.opts.mobileOrder)))
);

/** 手机浏览顺序：opts.mobileOrder 优先，否则按原视觉顺序（行优先） */
function mobileOrderList(): HomeModule[] {
  const modules = store.board.modules;
  const visualRank = new Map<string, number>();
  modules
    .map((module, index) => ({ module, index }))
    .sort((a, b) => a.module.row - b.module.row || a.module.col - b.module.col || a.index - b.index)
    .forEach((entry, at) => visualRank.set(entry.module.id, at));
  // 已经有一张卡改过手机顺序后，桌面端后加的卡（没有 mobileOrder）统一排在自定义顺序之后，
  // 免得它的「视觉名次」和 0..N-1 的自定义序号撞在一起、插到某张卡前面。
  const hasCustom = modules.some((module) => Number.isFinite(Number(module.opts.mobileOrder)));
  const orderOf = (module: HomeModule) => {
    const custom = Number(module.opts.mobileOrder);
    if (Number.isFinite(custom)) return custom;
    const rank = visualRank.get(module.id) ?? 0;
    return hasCustom ? 1000 + rank : rank;
  };
  return [...modules].sort(
    (a, b) => orderOf(a) - orderOf(b) || (visualRank.get(a.id) ?? 0) - (visualRank.get(b.id) ?? 0)
  );
}
const mobileOrdered = computed(() => mobileOrderList());
const mobileIndexById = computed(() => new Map(mobileOrdered.value.map((module, index) => [module.id, index])));

/** 手机顺序统一写进 opts.mobileOrder：一次 commit = 一次落盘，桌面 col/row 原样不动 */
function persistMobileOrder(ordered: HomeModule[]) {
  const position = new Map(ordered.map((module, index) => [module.id, index]));
  const modules = store.board.modules.map((module) => ({
    ...module,
    opts: { ...module.opts, mobileOrder: position.get(module.id) ?? 0 },
  }));
  store.commit({ ...store.board, modules });
}

/** 上移 / 下移一格：只在相邻两张之间换序（不引入拖拽） */
function moveMobileModule(module: HomeModule, step: -1 | 1) {
  const ordered = [...mobileOrderList()];
  const at = ordered.findIndex((item) => item.id === module.id);
  const target = at + step;
  if (at < 0 || target < 0 || target >= ordered.length) return;
  [ordered[at], ordered[target]] = [ordered[target], ordered[at]];
  persistMobileOrder(ordered);
}

/** 隐藏：从首页移除这张卡（与桌面「移除」同一个 store.commit 通道，保留「撤销」历史） */
function hideMobileModule(module: HomeModule) {
  const remaining = mobileOrderList().filter((item) => item.id !== module.id);
  const position = new Map(remaining.map((item, index) => [item.id, index]));
  const modules = store.board.modules
    .filter((item) => item.id !== module.id)
    .map((item) => ({ ...item, opts: { ...item.opts, mobileOrder: position.get(item.id) ?? 0 } }));
  store.commit({ ...store.board, modules });
}

// 桌面浏览/编辑共用固定画布；手机浏览按可用空间重排，手机编辑固定单列。
const displayColumns = computed(() => {
  if (mobileEditing.value) return 1;
  return !mobileBoard.value || store.editing ? GRID_COLS : viewportColumns(gridWidth.value);
});
const displayPlaces = computed(() => {
  const modules = (previewBoard.value || store.board).modules;
  if (mobileCanvas.value) {
    // 手机：row 传「手机顺序序号」，viewportPlaces 会按它排序并顺次填空
    const indexById = new Map(mobileOrdered.value.map((module, index) => [module.id, index]));
    const places = modules.map((module, index) => ({
      col: 0,
      row: indexById.get(module.id) ?? index,
      w: module.w,
      h: module.h,
    }));
    return viewportPlaces(places, displayColumns.value);
  }
  return viewportPlaces(
    modules.map((module) => ({ col: module.col, row: module.row, w: module.w, h: module.h })),
    displayColumns.value
  );
});
/*
 * 列宽（横轴一格）随画布实测宽度算：宽窗铺满后列变宽，卡片横向吃掉多出来的空间。
 * 行高不跟着列宽等比放大（否则宽屏上卡片会被拉成两倍高、内容稀稀拉拉）：
 * 桌面固定用设计稿行高 GRID_ROW_PITCH，纵向密度与窄窗一致，首页仍在可控的滚动长度内。
 */
const unit = computed(() => {
  if (mobileEditing.value) return MOBILE_EDIT_ROW_H;
  return Math.max(1, (gridWidth.value - 14 * (displayColumns.value - 1)) / displayColumns.value);
});
const rowUnit = computed(() => (mobileEditing.value ? MOBILE_EDIT_ROW_H : GRID_ROW_PITCH));
const gridRows = computed(() => Math.max(2, usedRows(displayPlaces.value)));
const boardScale = computed(() => (mobileCanvas.value ? 1 : canvasScale(availableWidth.value)));
const canvasHeight = computed(() => (gridRows.value * (rowUnit.value + 14) - 14) * boardScale.value);
let frameObserver: ResizeObserver | null = null;
watch(gridFrameEl, (el) => {
  frameObserver?.disconnect();
  if (!el) return;
  frameObserver = new ResizeObserver(([entry]) => { availableWidth.value = entry.contentRect.width; });
  frameObserver.observe(el);
});
let gridObserver: ResizeObserver | null = null;
watch(gridEl, (el) => {
  gridObserver?.disconnect();
  if (!el) return;
  gridObserver = new ResizeObserver(([entry]) => { gridWidth.value = entry.contentRect.width; });
  gridObserver.observe(el);
});
let frame = 0;
let gesture: {
  mode: 'move' | 'resize'; id: string; pointer: number;
  startX: number; startY: number; x: number; y: number; scroll: number; scrollX: number;
  origin: GridPlace; snapshot: HomeBoard; cellX: number; cellY: number; scale: number; active: boolean;
} | null = null;
function modulePlace(module: HomeModule): GridPlace { return { col: module.col, row: module.row, w: module.w, h: module.h }; }
function startDrag(event: PointerEvent, id: string) { beginGesture(event, id, 'move'); }
function startResize(event: PointerEvent, id: string) { beginGesture(event, id, 'resize'); }
function preventTouchScroll(event: TouchEvent) { if (gesture) event.preventDefault(); }
function beginGesture(event: PointerEvent, id: string, mode: 'move' | 'resize') {
  if (gesture || event.button !== 0) return;
  if (!store.editing && event.pointerType !== 'touch') return;
  // 手机编辑没有拖拽：长按/拖动的等价入口是卡片右上角的 ↑ ↓（顺序写 mobileOrder）
  if (mobileEditing.value) return;
  // 手机先切回完整列数编辑画布，下一次拖动再使用稳定坐标。
  if (!store.editing && displayColumns.value < GRID_COLS) { store.setEditing(true); return; }
  const module = store.board.modules.find((m) => m.id === id);
  if (!module) return;
  store.setEditing(true);
  gestureMode.value = mode;
  gesture = { mode, id, pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
    x: event.clientX, y: event.clientY, scroll: boardEl.value?.scrollTop || 0, scrollX: boardEl.value?.scrollLeft || 0,
    origin: modulePlace(module), snapshot: JSON.parse(JSON.stringify(store.board)),
    cellX: unit.value + 14, cellY: rowUnit.value + 14, scale: boardScale.value, active: false };
  window.addEventListener('pointermove', onGestureMove, { passive: false });
  window.addEventListener('pointerup', onGestureEnd);
  window.addEventListener('pointercancel', onGestureEnd);
  window.addEventListener('touchmove', preventTouchScroll, { passive: false });
  event.preventDefault();
}
function updateGesture() {
  frame = 0;
  if (!gesture?.active) return;
  const g = gesture, host = boardEl.value;
  // 只有移动卡片需要边缘自动滚动。缩放时滚动会让高度变大，新增的页面高度
  // 又允许继续滚动，指针不动也会一帧一帧把卡片拉长。
  if (host && g.mode === 'move') {
    const box = host.getBoundingClientRect();
    const edge = 54;
    const delta = g.y < box.top + edge ? -Math.min(14, (box.top + edge - g.y) / 4) : g.y > box.bottom - edge ? Math.min(14, (g.y - box.bottom + edge) / 4) : 0;
    if (delta) host.scrollTop += delta;
    const deltaX = g.x < box.left + edge ? -Math.min(14, (box.left + edge - g.x) / 4) : g.x > box.right - edge ? Math.min(14, (g.x - box.right + edge) / 4) : 0;
    if (deltaX) host.scrollLeft += deltaX;
  }
  const dx = canvasDelta(g.x - g.startX + (g.mode === 'move' ? (host?.scrollLeft || 0) - g.scrollX : 0), g.scale);
  const dy = canvasDelta(g.y - g.startY + (g.mode === 'move' ? (host?.scrollTop || 0) - g.scroll : 0), g.scale);
  ghost.value = { x: dx, y: dy };
  const wanted = normalizePlace(g.mode === 'move'
    ? { ...g.origin, col: g.origin.col + Math.round(dx / g.cellX), row: g.origin.row + Math.round(dy / g.cellY) }
    : { ...g.origin, w: g.origin.w + Math.round(dx / g.cellX), h: g.origin.h + Math.round(dy / g.cellY) });
  targetPreview.value = wanted;
  previewBoard.value = moveModuleTo(g.snapshot, g.id, wanted);
  // 缩放只在指针移动时重算；移动卡片则持续更新以支持边缘自动滚动。
  if (g.mode === 'move') frame = requestAnimationFrame(updateGesture);
}
function onGestureMove(event: PointerEvent) {
  if (!gesture || event.pointerId !== gesture.pointer) return;
  gesture.x = event.clientX; gesture.y = event.clientY;
  if (!gesture.active && Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 4) return;
  gesture.active = true; dragId.value = gesture.id;
  document.body.style.userSelect = 'none';
  document.body.style.cursor = gesture.mode === 'resize' ? 'nwse-resize' : 'grabbing';
  event.preventDefault();
  if (!frame) frame = requestAnimationFrame(updateGesture);
}
function onGestureEnd(event?: PointerEvent) {
  if (event && gesture && event.pointerId !== gesture.pointer) return;
  if (gesture?.active && event?.type === 'pointerup') {
    if (frame) cancelAnimationFrame(frame);
    updateGesture();
    if (previewBoard.value) store.commit(previewBoard.value);
  }
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  const id = gesture?.id;
  gesture = null; previewBoard.value = null; targetPreview.value = null; dragId.value = ''; ghost.value = { x: 0, y: 0 };
  document.body.style.userSelect = ''; document.body.style.cursor = '';
  window.removeEventListener('pointermove', onGestureMove); window.removeEventListener('pointerup', onGestureEnd);
  window.removeEventListener('pointercancel', onGestureEnd); window.removeEventListener('touchmove', preventTouchScroll);
  if (id) void nextTick(() => (boardEl.value?.querySelector(`[data-module-id="${id}"] .shell`) as HTMLElement)?.focus());
}
watch(() => store.editing, (editing) => { if (!editing) onGestureEnd(); });
// 侧栏开合或窗口改宽时取消尚未提交的手势，避免中途更换坐标系。
// 宽窗铺满后 scale 恒为 1，列宽（unit）自己会变，所以列宽也要盯。
watch([boardScale, unit], () => { if (gesture) onGestureEnd(); });

/** 键盘微调：方向键挪位、Shift+方向键改尺寸（触屏与键盘用户的等价入口） */
function onModuleKey(module: HomeModule, dx: number, dy: number, resize: boolean) {
  if (!store.editing || mobileEditing.value) return;
  const index = store.board.modules.findIndex((item) => item.id === module.id);
  if (index < 0) return;
  const next = resize ? resizeModuleBy(store.board, index, dx, dy) : moveModuleBy(store.board, index, dx, dy);
  const after = next.modules[index];
  if (!after) return;
  const before = JSON.stringify(modulePlace(module));
  if (before === JSON.stringify(modulePlace(after))) return;
  store.place(module.id, modulePlace(after));
}

/* ===== 键盘：Esc 退出编辑态；方向键挪格子 / Shift+方向键改尺寸 =====
   Esc 在应用里已经有多处用途（弹窗、侧栏满窗、编辑器全屏），这里只认「编辑态 + 没被上层拦掉」，
   别的场景一律放行；退出编辑时顺手把添加面板收掉，避免下一次进来还挂着。
   方向键只在焦点真的落在某张卡上时才接管（判 data-module-id 的祖先），否则放行给别的组件。 */
function onBoardKey(event: KeyboardEvent) {
  if ((event.target as HTMLElement)?.closest('dialog')) return;
  if (event.key === 'Escape' && !event.defaultPrevented && store.editing) {
    if (gesture) { event.preventDefault(); onGestureEnd(); return; }
    addOpen.value = false;
    store.setEditing(false);
    return;
  }
  const arrows: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  const step = arrows[event.key];
  if (!step) return;
  if (event.defaultPrevented || !store.editing) return;
  // 只认落在卡片上的那一次：别处在用方向键的组件（编辑器、下拉选择…）不受影响
  const target = event.target as HTMLElement | null;
  if (!target?.closest?.('.shell') || target.closest('input,textarea,select,button,a')) return;
  const id = target.closest('[data-module-id]')?.getAttribute('data-module-id');
  if (!id) return;
  const module = store.board.modules.find((m) => m.id === id);
  if (!module) return;
  event.preventDefault();
  onModuleKey(module, step[0], step[1], event.shiftKey);
}
function onBoardViewportChange(event: MediaQueryListEvent) {
  onGestureEnd();
  mobileBoard.value = event.matches;
}
/** 视口宽度：判「手机编辑」用（≤839 单列排序，≥840 仍是桌面拖拽编辑） */
function onViewportResize() {
  viewportWidth.value = window.innerWidth;
}
onMounted(() => {
  // 安卓返回键：主列对话这一层由看板消费，先收会话列表再退出对话（与 /agent 页同一层级）
  stopInlineBack = registerBackHandler(() => {
    if (!aiInline.value) return false;
    if (chat.sessionPanelOpen) {
      chat.toggleSessionPanel(false);
      return true;
    }
    closeInline();
    return true;
  });
  if (mode.value === 'ai') {
    store.setEditing(false);
    loadAiData();
  }
  mobileMedia.addEventListener('change', onBoardViewportChange);
  window.addEventListener('resize', onViewportResize);
  window.addEventListener('keydown', onBoardKey);
  window.addEventListener('focus', refreshQueue);
  document.addEventListener('visibilitychange', refreshQueue);
  queueTimer = setInterval(refreshQueue, 10_000);
});

onUnmounted(() => {
  stopInlineBack?.();
  stopInlineBack = null;
  document.body.classList.remove('ai-home-inline');
  chat.toggleSessionPanel(false);
  summaryScope.stop();
  mobileMedia.removeEventListener('change', onBoardViewportChange);
  window.removeEventListener('resize', onViewportResize);
  clearInterval(queueTimer);
  window.removeEventListener('focus', refreshQueue);
  document.removeEventListener('visibilitychange', refreshQueue);
  onGestureEnd(); gridObserver?.disconnect(); frameObserver?.disconnect();
  window.removeEventListener('keydown', onBoardKey);
  window.removeEventListener('pointermove', onGestureMove);
  window.removeEventListener('pointerup', onGestureEnd);
  window.removeEventListener('pointercancel', onGestureEnd);
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
});
</script>

<style scoped>
/*
 * 首页看板整页可滚：内容比一屏高时从顶上开始（居中只用 auto 外边距——
 * flex 的 align-items: center 在溢出时会吃掉顶部一截，安卓上实测够不着；
 * 2026-10-01 的「首页显示不全」就是这么来的）。
 */
.board {
  height: 100%;
  display: flex;
  min-width: 0;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
}
/*
 * 主列转成对话：看板不再自己滚，整屏高度一路交给 HomeAi → ChatDrawer（对话内部滚动）。
 * 滚动条槽也让出来，否则 Windows 上聊天列右边会多一条 15px 空白。
 */
.board.ai-inline { overflow-y: hidden; scrollbar-gutter: auto; }
.board.ai-inline .board-inner {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding-top: 24px;
  padding-bottom: 24px;
}
.board.ai-inline .board-top { flex: none; }
/*
 * 容器查询的宿主：整页可滚容器是 .board，居中则由 .board-inner 的 auto 外边距负责，
 * 所以中间再垫一层。它只做一件事——把「正文实际有多宽」暴露给下面的 @container 规则
 * （侧栏展开、Agent 悬浮卡打开都会改这个宽度，媒体查询看不到）。
 */
.board-cq {
  container-type: inline-size;
  width: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}
/* 上下 auto 之外，.board-inner 原有的 margin: auto 也把左右留白一起管了 */
.board-cq > .board-inner { margin-top: 0; margin-bottom: 0; }
/*
 * 桌面卡片栅格随正文宽度铺满（2026-11 用户口径：「首页要占满全屏」）：
 * 不再锁 1120px 上限——正文有多宽画布就多宽，12 列均分、列随之变宽（行高固定，见 rowUnit）；
 * 可用宽度不足 1056px 时仍按原逻辑整体等比缩小（见 canvasScale），窄窗观感不变。
 * 浏览/编辑预留相同滚动条空间，比例保持一致。
 */
.board-inner {
  margin: auto;
  width: 100%;
  padding: 40px 32px 64px;
}

.board-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.board-top-actions { flex: none; display: flex; align-items: center; gap: 8px; }
/* AI 首页 ⇄ 概览：跟主题的选中态同一套（accent-soft 底 + accent 字），不做大按钮 */
.home-mode {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
}
.home-mode button {
  height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  white-space: nowrap;
}
.home-mode button:hover { color: var(--text); }
.home-mode button.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.home-mode button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.board-date {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.12em;
  color: var(--text-faint);
}
.board-hero {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  margin: 10px 0 18px;
}
.board-hero-text { min-width: 0; }
.board-greeting { font-size: 28px; font-weight: 700; letter-spacing: -0.015em; line-height: 1.2; }
.board-sub { margin-top: 5px; font-size: 13.5px; }
.board-sub strong { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
/* 本周快照：问候语右侧不再留一大片空白，三个数字和卡片数据同源 */
.board-glance { flex: none; display: flex; align-items: stretch; }
.glance-item { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; padding: 0 16px; border-left: 1px solid var(--border); }
.glance-item:first-child { border-left: 0; }
.glance-item em { font-style: normal; font-size: var(--fs-caption); line-height: 1.2; color: var(--text-faint); white-space: nowrap; }
.glance-item strong { font-size: 17px; line-height: 1.15; font-weight: 650; letter-spacing: -0.01em; color: var(--text); font-variant-numeric: tabular-nums; }
.glance-item.warn strong { color: var(--danger); }

.layout-btn {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--font-sm);
  transition: border-color 150ms ease, color 150ms ease, background 150ms ease;
}
.layout-btn:hover { border-color: var(--accent); color: var(--accent); }
.layout-btn.on { border-color: transparent; background: var(--accent-soft); color: var(--accent); }
.layout-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* 编辑态工具条 */
.manage-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-secondary);
}
.manage-hint { font-size: var(--fs-small); color: var(--text-faint); }
.manage-spacer { flex: 1; }

/* 整页列数：2–5，当前档高亮（与底栏的宽度档同一套观感） */
.cols {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px 4px 2px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg);
}
.cols-label { margin-right: 6px; font-size: var(--fs-caption); color: var(--text-faint); white-space: nowrap; }
.cols-btn {
  min-width: 24px;
  height: 22px;
  padding: 0 6px;
  border-radius: 999px;
  color: var(--text-faint);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
  transition: background 150ms ease, color 150ms ease;
}
.cols-btn:hover { color: var(--text-secondary); background: var(--sidebar-hover); }
.cols-btn.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.cols-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.manage-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--font-sm);
  transition: border-color 150ms ease, color 150ms ease;
}
.manage-btn:hover { border-color: var(--accent); color: var(--accent); }
.manage-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.manage-btn.primary { border-color: transparent; background: var(--action-solid); color: var(--on-action-solid); }
.manage-btn.primary:hover { background: var(--action-solid-hover); color: var(--on-action-solid); }
.manage-btn.primary:active { background: var(--action-solid-pressed); }
.manage-btn:disabled { opacity: 0.5; cursor: not-allowed; }

/* 添加模块面板：两列类型卡，点一下追加一块 */
.add-panel {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 14px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--card-bg);
  box-shadow: var(--shadow-card);
}
.add-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-secondary);
  text-align: left;
  transition: border-color 150ms ease, background 150ms ease;
}
.add-item:hover { border-color: var(--accent); background: var(--card-bg); }
.add-item:disabled { opacity: 0.5; cursor: not-allowed; }
.add-icon {
  width: 30px;
  height: 30px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 9px;
  background: var(--accent-soft);
  color: var(--accent);
}
.add-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.add-text strong { font-size: var(--font-sm); font-weight: 600; color: var(--text); }
.add-text em {
  font-style: normal;
  font-size: var(--fs-caption);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 栅格看板（2026-10-07「手机桌面」模式）：固定 12 列 × N 行的 CSS Grid。
 * 每张卡的 grid-column / grid-row 由数据（col/row/w/h）直接写成内联样式，
 * 所以拖动 = 改数字、缩放 = 改数字，浏览器负责摆位——不会出现「卡片飞出页面」这种事
 * （2026-10-06 的瀑布流用绝对定位 + 脚本算像素，拖动时确实会跑到容器外）。
 * ResizeObserver 按实际画布宽度算列宽；行高固定为设计稿 GRID_ROW_PITCH（宽窗只加宽、不加高）。
 * 画布宽度 = max(正文宽度, 1056px)，宽窗铺满（>1056 时不再缩放），窄窗才是「1056 画布等比缩小」。
 * 手势按列宽 / 行高分别换算落格。
 */
.board-grid-frame {
  position: relative;
  width: 100%;
  overflow: clip;
}
.board-grid {
  display: grid;
  /*
   * 画布宽度：正文比设计稿（1056px）宽时跟着铺满，窄时保底 1056 再整体缩放。
   * 两种情况的 drag/resize 都走同一套换算：横向按列宽、纵向按行高，缩放再乘 canvasScale。
   */
  width: max(100%, 1056px);
  grid-template-columns: repeat(var(--board-cols), minmax(0, 1fr));
  grid-auto-rows: var(--grid-row-h);
  /* 只画用到的行数（--grid-rows 由脚本按内容算），避免底部留一大片空白 */
  grid-template-rows: repeat(var(--grid-rows, 4), var(--grid-row-h));
  gap: 14px;
  align-items: stretch;
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: top left;
}
/*
 * 手机单列（2026-11-18 卡片 v2）：不再沿用桌面的 12 列格高，改成 flex 列表，
 * 每张卡由内容决定高度。desktop 的 grid 坐标仍原样保留在数据里，切回桌面不受影响。
 */
.board-grid.mobile-list {
  position: relative;
  width: 100%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  grid-template-columns: none;
  grid-template-rows: none;
}
.board-grid.mobile-list .widget {
  width: 100%;
  min-height: 0;
  grid-column: auto;
  grid-row: auto;
}
.board-grid.mobile-list .widget > .shell { height: auto; flex: none; }
.board-grid.mobile-list.editing { background-image: none; }
/* 编辑态：把栅格线画出来（手机桌面那种「看得见的格子」） */
.board-grid.editing {
  background-image:
    linear-gradient(to right, var(--border) 1px, transparent 1px),
    linear-gradient(to bottom, var(--border) 1px, transparent 1px);
  background-size:
    calc((100% + 14px) / var(--board-cols)) 100%,
    100% calc(var(--grid-row-h) + 14px);
  background-position: -1px -1px;
  border-radius: 12px;
}
.widget {
  min-width: 0;
  min-height: 0;
  /* 卡片大小由栅格决定；小卡摘要与完整详情由外壳按实际空间切换。 */
  overflow: visible;
  display: flex;
  flex-direction: column;
}
.widget > .shell { flex: 1; min-height: 0; }
.widget.dragging { z-index: 3; animation: none; }
/* 入场（2026-11-17）：首屏与新增卡片淡入 + 上浮 10px + 轻微放大，按栅格顺序错峰 30ms。
   fill-mode 只用 backwards——动画结束后不再压住拖动用的 inline transform。 */
.widget {
  animation: card-pop .4s cubic-bezier(.22,1,.36,1) backwards;
  animation-delay: calc(var(--pop-index, 0) * 30ms);
}
@keyframes card-pop {
  from {
    opacity: 0;
    transform: translateY(10px) scale(.965);
  }
}

/* 拖动时的落点高亮：直接占在栅格的格里 */
.drop-cell {
  grid-area: auto;
  border: 2px dashed var(--accent);
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  pointer-events: none;
  z-index: 1;
}
@media (max-width: 768px) {
  .board-top { flex-wrap: wrap; row-gap: 8px; }
  .board-top-actions { margin-left: auto; }
}
@media (pointer: coarse) {
  .home-mode button { height: 44px; padding: 0 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .widget { transition: none; animation: none; }
}

.board-empty { padding: 28px 24px; text-align: center; }
.board-empty-title { font-size: 15px; font-weight: 600; }
.board-empty-sub { margin-top: 6px; font-size: var(--font-sm); }
.board-empty-actions { display: flex; justify-content: center; gap: 8px; margin-top: 16px; }

.board-tip {
  margin-top: 26px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  line-height: var(--lh-body);
}

@media (max-width: 1024px) {
  .board-hero { align-items: center; gap: 12px; }
}
/* 手机：页头只留问候与库规模，本周快照让位给下面的卡片，避免右侧三个数字把问候语挤窄 */
@media (max-width: 768px) {
  .board-glance { display: none; }
}
@media (max-width: 768px) {
  .board { overflow-x: hidden; }
  .board.editing-board { overflow-x: auto; }
  .board-inner { width: 100%; min-width: 0; max-width: 100%; }
  .editing-board .board-inner { min-width: 930px; }
  .board-grid { position: relative; width: 100%; min-width: 0; }
  .board-greeting { font-size: 24px; }
  .board-inner { padding: 24px 14px 40px; }
  /* 主列对话在手机上多吃一点高度：底栏已经由 .content 的 padding-bottom 让开 */
  .board.ai-inline .board-inner { padding-top: 12px; padding-bottom: 10px; }
  .add-panel { grid-template-columns: 1fr; }
  .manage-bar { flex-wrap: wrap; }
  .manage-hint { width: 100%; }
}

/* ===== 手机编辑（2026-11 安卓改版）：单列 + 每张卡「上移 / 下移 / 隐藏」，不引入拖拽 =====
 * 只在 .mobile-edit（≤839 且编辑态）命中；桌面编辑的栅格拖拽 / 缩放规则一个字没动。 */
.board.mobile-edit { overflow-x: hidden; }

.board.mobile-edit .board-inner {
  /* 手机编辑不再强塞 930px 画布：覆盖 ≤768 兜底块里的 min-width */
  min-width: 0;
  max-width: 100%;
}

.board.mobile-edit .board-grid {
  position: relative;
  width: 100%;
  min-width: 0;
}

/* 单列不画栅格线：列表语义下格子线只会让人以为还能拖 */
.board.mobile-edit .board-grid.editing { background-image: none; }

.board.mobile-edit .widget { position: relative; }

/* 每张卡的三个编辑按钮：44dp 触控热区，贴在卡片右上角（不占卡片内容布局） */
.widget-tools {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 4;
  display: flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--card-bg);
  box-shadow: var(--shadow-raised);
}

.widget-tool {
  width: 44px;
  height: 44px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 12px;
  color: var(--text-secondary);
}

.widget-tool:active { background: var(--press-bg); }
.widget-tool.danger { color: var(--danger); }
.widget-tool:disabled { opacity: 0.35; }
@media (prefers-reduced-motion: reduce) {
  .layout-btn,
  .manage-btn,
  .add-item { transition-duration: 0.01ms; }
}
</style>

<style>
/* 主列对话打开时，「已最小化」胶囊是重复状态，还会压住输入区（与 /agent 页同一口径） */
body.ai-home-inline .agent-pill { display: none; }
/* 手机新建 FAB 会压在对话输入区的发送键上：对话态它就是第三个新建入口，收掉 */
body.ai-home-inline .new-fab { display: none; }
</style>
