<template>
  <section
    ref="readerEl"
    class="reading-preview"
    :class="{
      'outline-hidden': !outlineVisible,
      'outline-panel': outlineIsPanel,
      'numbered-headings': preferences.numberedHeadings,
    }"
    :style="readingStyle"
    tabindex="-1"
    @keydown.esc="onEsc"
  >
    <header ref="toolbarEl" class="reading-toolbar">
      <button
        class="reading-tool back mode-switch-btn"
        type="button"
        aria-label="切换到编辑模式"
        v-tooltip="'切换到编辑模式（Esc）'"
        @click="closeReading"
      >
        <Icon name="pencil" :size="15" />
        <span class="back-label">进入编辑</span>
      </button>
      <span class="reading-mode-sep" aria-hidden="true"></span>

      <BackTrailMenu v-if="canGoBack" :trail="trail ?? []" @select="emit('go-back-to', $event)">
        <template #default="{ open }">
          <button
            class="reading-tool back-page"
            type="button"
            aria-haspopup="menu"
            :aria-expanded="open"
            @click="emit('go-back')"
          >
            <Icon name="undo" :size="16" />
            <span class="back-page-label">返回上一页</span>
            <Icon name="chevron-down" :size="12" />
          </button>
        </template>
      </BackTrailMenu>

      <button class="reading-tool theme-tool" type="button" v-tooltip="dark ? '切换到浅色' : '切换到深色'" @click="app.toggleResolvedTheme()">
        <Icon :name="dark ? 'sun' : 'moon'" :size="17" />
      </button>

      <!-- 导出当前页：PDF（打印通道）与整篇长图；手机档收进「更多」面板（见下方设置面板） -->
      <PageExportMenu
        v-if="!compactToolbar"
        class="export-tool"
        trigger-class="reading-tool export-control"
        :icon-size="16"
        :meta="exportMeta"
      />

      <!-- 本页目录：一级开关（原先埋在「显示」二级菜单里，读者翻不到）。
           宽屏切右侧常驻目录列（跟随持久偏好），≤1024px 开合贴底浮层面板（只属于本次阅读） -->
      <button
        ref="outlineToolRef"
        class="reading-tool outline-tool"
        type="button"
        :disabled="outline.length === 0"
        :aria-pressed="outlineVisible"
        aria-haspopup="dialog"
        v-tooltip="outline.length === 0 ? '本页没有小标题，无法生成目录' : (outlineVisible ? '收起本页目录' : '展开本页目录')"
        @click="toggleOutline"
      >
        <Icon name="list-tree" :size="16" />
        <!-- 触屏上 tooltip 不显示（directives/tooltip.ts 对 hover:none 直接短路），
             置灰的原因必须自己写在按钮上，不能只留在 tooltip 里 -->
        <span class="outline-tool-label">{{ outline.length === 0 ? '无目录' : '目录' }}</span>
      </button>

      <!-- 手机档（≤640px）顶栏放不下这一组低频设置：整组 Teleport 进贴底面板。
           同一份 DOM 只换挂载位置，不复制控件——复制会多出一套字号步进和重复的 aria-label；
           桌面/平板档 Teleport 关闭，这一组仍原地留在顶栏（:disabled 的 Teleport 保留原位渲染） -->
      <Teleport to="body" :disabled="!compactToolbar">
        <div
          class="settings-slot"
          :class="{ 'settings-sheet': compactToolbar, 'settings-sheet-open': compactToolbar && moreOpen }"
        >
          <div v-if="compactToolbar" class="settings-mask" @click="closeMore" />
          <div
            ref="settingsSheetRef"
            class="reading-settings"
            :role="compactToolbar ? 'dialog' : undefined"
            :aria-modal="compactToolbar ? 'true' : undefined"
            :tabindex="compactToolbar ? -1 : undefined"
            :aria-label="compactToolbar ? '阅读设置' : undefined"
            @keydown="onSheetKeydown($event, settingsSheetRef)"
          >
            <header v-if="compactToolbar" class="settings-sheet-head">
              <h4>阅读设置</h4>
              <button type="button" class="settings-sheet-x" aria-label="关闭阅读设置" @click="closeMore">
                <Icon name="x" :size="14" />
              </button>
            </header>

            <div class="font-stepper" aria-label="正文字号">
              <button
                type="button"
                aria-label="减小字号"
                :disabled="preferences.fontSize <= READING_FONT_SIZE_MIN"
                @click="stepFont(-1)"
              >A−</button>
              <div ref="fontPickerEl" class="font-picker">
                <button
                  class="font-size-trigger"
                  type="button"
                  aria-haspopup="listbox"
                  :aria-expanded="fontMenuOpen"
                  aria-label="选择正文字号"
                  v-tooltip="'点这里直接选字号'"
                  @click="toggleFontMenu"
                >
                  <span>{{ preferences.fontSize }}px</span>
                  <Icon name="chevron-down" :size="12" />
                </button>
                <div
                  v-if="fontMenuOpen"
                  ref="fontMenuEl"
                  class="font-menu"
                  role="menu"
                  aria-label="正文字号选项"
                >
                  <button
                    v-for="size in fontSizeOptions"
                    :key="size"
                    class="font-menu-item"
                    :class="{ active: size === preferences.fontSize }"
                    type="button"
                    role="menuitemradio"
                    :aria-checked="size === preferences.fontSize"
                    @click="pickFontSize(size)"
                  >{{ size }}px</button>
                </div>
              </div>
              <button
                type="button"
                aria-label="增大字号"
                :disabled="preferences.fontSize >= READING_FONT_SIZE_MAX"
                @click="stepFont(1)"
              >A+</button>
            </div>

            <div ref="widthPickerEl" class="width-picker">
              <button
                class="width-trigger"
                type="button"
                aria-haspopup="menu"
                :aria-expanded="widthMenuOpen"
                aria-label="选择正文宽度"
                v-tooltip="'正文宽度：按可用区百分比'"
                @click="toggleWidthMenu"
              >
                <span>{{ formatContentWidthRatio(preferences.widthRatio) }}</span>
                <Icon name="chevron-down" :size="12" />
              </button>
              <div
                v-if="widthMenuOpen"
                class="width-menu"
                role="menu"
                aria-label="正文宽度选项"
              >
                <button
                  v-for="ratio in CONTENT_WIDTH_RATIO_STEPS"
                  :key="ratio"
                  type="button"
                  role="menuitemradio"
                  :aria-checked="preferences.widthRatio === ratio"
                  :class="{ active: preferences.widthRatio === ratio }"
                  @click="pickWidthRatio(ratio)"
                >{{ formatContentWidthRatio(ratio) }}</button>
              </div>
            </div>

            <!-- 「显示」菜单只留排版低频项（行距 / 编号）；本页目录已提到顶栏一级开关 -->
            <div ref="displayWrapEl" class="display-wrap">
              <button
                class="reading-tool"
                type="button"
                aria-haspopup="menu"
                :aria-expanded="displayMenuOpen"
                v-tooltip="'显示选项（行距 / 编号）'"
                @click="toggleDisplayMenu"
              >
                <Icon name="more" :size="17" />
                <span class="display-tool-label">行距 / 编号</span>
              </button>
              <div v-if="displayMenuOpen" class="display-menu" role="menu" aria-label="显示选项">
                <div class="display-menu-label">行距</div>
                <div class="display-menu-seg" role="radiogroup" aria-label="正文行距">
                  <button
                    v-for="option in lineHeightOptions"
                    :key="option.value"
                    type="button"
                    role="radio"
                    :aria-checked="preferences.lineHeight === option.value"
                    :class="{ active: preferences.lineHeight === option.value }"
                    @click="pickLineHeight(option.value)"
                  >{{ option.label }}</button>
                </div>
                <div class="display-menu-sep"></div>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  :aria-checked="preferences.numberedHeadings"
                  @click="toggleNumberingMenu"
                ><span class="check" :class="{ on: preferences.numberedHeadings }"></span>标题编号</button>
              </div>
            </div>

            <!-- 手机档：导出收进「更多」设置面板。顶栏第一行必须留给 返回编辑 / 目录 / 主题 / 更多，
                 再多一颗带文案的「导出」会把 360px 档的「更多」挤到第二行（实测 412px 也只剩 68px） -->
            <div v-if="compactToolbar" class="reading-export-block">
              <div class="reading-export-label">导出</div>
              <div class="reading-export-actions">
                <button
                  type="button"
                  :disabled="exportBusy"
                  @click="runExport('pdf')"
                >
                  <Icon name="pdf" :size="15" />
                  {{ exportBusy ? '生成中…' : '导出 PDF' }}
                </button>
                <button
                  type="button"
                  :disabled="exportBusy"
                  @click="runExport('image')"
                >
                  <Icon name="image" :size="15" />
                  {{ exportBusy ? '生成中…' : '导出长图' }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </Teleport>

      <!-- 手机档顶栏常驻「更多」：低频设置收进浮层，第一行只留返回编辑 / 目录 / 主题 / 更多 -->
      <button
        v-if="compactToolbar"
        ref="moreToolRef"
        class="reading-tool more-tool"
        type="button"
        aria-haspopup="dialog"
        :aria-expanded="moreOpen"
        @click="toggleMore"
      >
        <Icon name="more" :size="17" />
        <span class="more-label">更多</span>
      </button>

      <!-- 手机档顶部阅读进度细线：从顶部 0 读到 100%，2px，跟随吸顶工具栏一起停住 -->
      <div
        v-if="narrowReader"
        class="reading-progress"
        role="progressbar"
        aria-label="阅读进度"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="readProgress"
      >
        <i :style="{ width: readProgress + '%' }" />
      </div>
    </header>

    <div class="reading-grid">
      <div ref="mainEl" class="reading-main">
        <article ref="articleEl" class="reading-article" @contextmenu="handleContextMenu">
          <header class="reading-document-head">
            <time v-if="documentTitle.date" class="reading-document-date" :datetime="documentTitle.date">{{ documentTitle.dateLabel }}</time>
            <h1>{{ documentTitle.name }}</h1>
            <div class="reading-meta">
              <span class="reading-type">{{ typeLabel }}</span>              <template v-if="updatedAt">
                <span class="reading-meta-sep">·</span>
                <span>更新于 {{ formatDate(updatedAt) }}</span>
              </template>
              <template v-if="tags.length">
                <span class="reading-meta-sep">·</span>
                <span v-for="tag in tags" :key="tag" class="reading-tag">{{ tag }}</span>
              </template>
            </div>
            <!-- 页面级状态行：调用方按需给（例如灵感页的「正在后台提炼…」）。
                 阅读视图本身不认识任何业务语义，槽里给什么就画什么 -->
            <div v-if="$slots.status" class="reading-status">
              <slot name="status" />
            </div>
          </header>

          <div
            ref="contentEl"
            class="reading-content vditor-reset"
            :aria-busy="rendering"
            @click="handleContentClick"
            @keydown="handleContentKeydown"
          />
        </article>

        <div class="reading-tail-space" :style="{ height: `${tailSpace}px` }" aria-hidden="true" />
      </div>

      <!-- 本页目录：> 1024px 是右侧 220px 常驻列（跟随持久偏好 preferences.outline）；
           ≤1024px 改成贴屏幕底部的浮层面板——旧形态把目录摊在正文流最顶部，正文中部点顶栏
           「目录」时它渲染在屏幕外上方（看着像点了没反应）。浮层不参与正文流，位置与正文无关；
           同一份 DOM 只换挂载位置（Teleport），不复制目录内容，也就不会有两个 aria-label
           与两份滚动状态 -->
      <Teleport to="body" :disabled="!outlineIsPanel">
        <div
          class="outline-slot"
          :class="{ 'outline-sheet': outlineIsPanel, 'outline-sheet-open': outlineIsPanel && mobileOutlineOpen }"
        >
          <!-- 点遮罩关面板（与 RelatedMenu 同一套面板语言） -->
          <div v-if="outlineIsPanel" class="outline-mask" @click="closeOutlinePanel" />
          <aside
            ref="outlineSheetRef"
            class="reading-outline"
            :role="outlineIsPanel ? 'dialog' : undefined"
            :aria-modal="outlineIsPanel ? 'true' : undefined"
            :tabindex="outlineIsPanel ? -1 : undefined"
            aria-label="本页目录"
            @keydown="onSheetKeydown($event, outlineSheetRef)"
          >
            <h2>
              <Icon name="list-tree" :size="15" /> 本页目录
              <button
                v-if="outlineIsPanel"
                type="button"
                class="outline-x"
                aria-label="关闭目录"
                @click="closeOutlinePanel"
              ><Icon name="x" :size="14" /></button>
            </h2>
            <nav ref="outlineNavEl">
              <a
                v-for="heading in outlineItems"
                :key="heading.id"
                :href="`#${heading.id}`"
                :class="{ current: currentHeading === heading.id }"
                :data-level="heading.level"
                @click.prevent="scrollToHeading(heading.id)"
              >
                <span v-if="outlineLevelLabels" class="outline-level" aria-hidden="true">H{{ heading.level }}</span>
                {{ heading.text }}
              </a>
            </nav>
          </aside>
        </div>
      </Teleport>
    </div>

    <!-- 宽表全屏查看弹层：长表/多列 Excel 转换表在弹窗里按原字号铺满视口、表头吸顶 -->
    <Teleport to="body">
      <div
        v-if="tableModalOpen"
        class="table-modal-backdrop"
        @click.self="closeTableModal"
      >
        <div
          ref="tableModalRef"
          class="table-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="tableModalTitle"
          tabindex="-1"
          @keydown="onSheetKeydown($event, tableModalRef)"
        >
          <header class="table-modal-head">
            <div class="table-modal-title-wrap">
              <h2 class="table-modal-title">{{ tableModalTitle }}</h2>
              <span v-if="tableModalMeta" class="table-modal-meta">{{ tableModalMeta }}</span>
            </div>
            <button
              type="button"
              class="table-modal-close"
              aria-label="关闭全屏表格"
              @click="closeTableModal"
            >
              <Icon name="x" :size="16" />
            </button>
          </header>
          <div
            ref="tableModalBodyEl"
            class="table-modal-body"
            :style="{ fontSize: `${preferences.fontSize}px` }"
          />
        </div>
      </div>
    </Teleport>

    <!-- 底部悬浮胶囊：字数 / 阅读时长在左，本页关联在右。
         阅读视图自己没有底栏（字数原在顶栏），这里补一条与编辑视图 .statusbar 同一套语言的胶囊；
         用 sticky 而不是 absolute：.reading-preview 自己就是滚动容器，absolute 会跟着正文滚走，
         sticky 让它贴在可视区底部，滚到文末时自然停在文档流末端 -->
    <div class="reading-statusbar">
      <span class="reading-stat">{{ metrics.units.toLocaleString('zh-CN') }} 字 · 约 {{ metrics.minutes }} 分钟</span>
      <RelatedMenu
        v-if="relatedCount > 0"
        ref="relatedMenuRef"
        :related="related"
        :reset-key="pageKey"
        @open-page="emit('open-related', $event)"
        @open-graph="emit('open-graph')"
      >
        <template #default="{ toggle, open, count }">
          <button
            type="button"
            class="reading-rel"
            aria-haspopup="dialog"
            :aria-expanded="open"
            v-tooltip="'本页关联'"
            @click="toggle"
          >
            <Icon name="link" :size="12" />
            关联 <span class="reading-rel-count">{{ count }}</span>
          </button>
        </template>
      </RelatedMenu>
    </div>

    <!-- 手机档右下「进入编辑」主按钮：贴安全区、位于底部导航上方，点击进入编辑（与顶栏「进入编辑」同一动作）。
         桌面档不渲染：宽屏用顶部「进入编辑」即可，多一个悬浮按钮只会压正文。 -->
    <button
      v-if="narrowReader"
      class="reading-edit-fab"
      :class="{ 'is-hidden': readingFabHidden }"
      type="button"
      aria-label="切换到编辑模式"
      @click="closeReading"
    >
      <Icon name="pencil" :size="18" />
      <span>进入编辑</span>
    </button>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Vditor from 'vditor';
import { useAppStore } from '../stores/app';
import {
  headingNumbers,
  isDuplicateDocumentTitle,
  READING_FONT_SIZE_MAX,
  READING_FONT_SIZE_MIN,
  readingMetrics,
  requiredReadingTailSpace,
  uniqueHeadingId,
  type ReadingLineHeight,
  type ReadingPreferences,
} from '../lib/readingPreview';
import {
  CONTENT_WIDTH_RATIO_STEPS,
  READING_OUTLINE_RAIL_MIN_WIDTH,
  formatContentWidthRatio,
  readingColumnWidth,
  readingTitleSize,
  type ContentWidthRatio,
} from '../lib/contentWidth';
import { wikiLinksToMarkdown, wikiTargetFromHref } from '../lib/wikiLinks';
import { stripTrailingEmptyTableRows } from '../lib/markdownTableCleanup';
import {
  classifyTableColumns,
  computeDesktopTableBleed,
  estimateDesktopTableWidth,
} from '../lib/readingTable';
import { applyImageWidths } from '../lib/imageWidth';
import { documentTitleParts } from '../lib/documentTitle';
import { headingFoldRanges } from '../lib/readingFold';
import { BP_COMPACT, BP_MOBILE, BP_WIDE } from '../lib/layoutBreakpoints';
import { contentZoomState } from '../lib/contentZoom';
import { registerBackHandler } from '../lib/androidBack';
import {
  ensureVditorKatexStyle,
  isVditorSpecialCodeBlock,
  vditorPreviewOptions,
  waitForVditorMathRender,
} from '../lib/vditorPreview';
import { promoteSourceCitations } from '../lib/sourceCitationDom';
import type { PageExportMeta } from '../lib/pageExport';
import { exportPageImage, exportPagePdf } from '../lib/pageExportCapture';
import PageExportMenu from './PageExportMenu.vue';
import {
  decorateCitationsIn,
  handleCitationEvent,
  parseSourceTitles,
} from '../lib/citationBadge';
import { bindDelegatedTooltips } from '../directives/tooltip';
import {
  selectionInside,
  type SelectionContextMenuRequest,
} from '../lib/contextMenu';
import type { PageTrailEntry } from '../lib/pageTrail';
import BackTrailMenu from './BackTrailMenu.vue';
import RelatedMenu from './RelatedMenu.vue';
import Icon from './Icon.vue';

type OutlineItem = {
  id: string;
  level: number;
  text: string;
};

const props = defineProps<{
  markdown: string;
  title?: string;
  /** 原始资料标题按「资料日期 + 名称」显示，Wiki 页面保留完整标题。 */
  formatDocumentTitle?: boolean;
  pageType: string;
  /** 直接指定类型标签（原始资料没有 Wiki 类型概念，传「灵感碎片」「文档」这类分类名） */
  typeLabel?: string;
  tags: string[];
  updatedAt?: string;
  dark: boolean;
  related?: any;
  /** 存在双链/关联跳转轨迹时显示「返回上一页」 */
  canGoBack?: boolean;
  /** 返回轨迹（栈底 → 栈顶）：悬停「返回上一页」时下拉列出全部可返回的页面名称 */
  trail?: PageTrailEntry[];
  /** 当前页面 id：换页时清空按标题收放的状态 */
  pageKey?: string;
}>();

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'go-back'): void;
  (event: 'go-back-to', id: string): void;
  (event: 'open-wikilink', title: string): void;
  (event: 'open-related', id: string): void;
  (event: 'open-graph'): void;
  (event: 'context-menu', request: SelectionContextMenuRequest): void;
}>();

const app = useAppStore();
const documentTitle = computed(() => props.formatDocumentTitle
  ? documentTitleParts(props.title || '')
  : { name: props.title || '无标题', date: '', dateLabel: '' });
const readerEl = ref<HTMLElement>();
const toolbarEl = ref<HTMLElement>();
const mainEl = ref<HTMLElement>();
const articleEl = ref<HTMLElement>();
const contentEl = ref<HTMLDivElement>();
/** 角标提示要按当前页的来源章取标题：换页/改正文时跟着重算 */
const citationTitles = computed(() => parseSourceTitles(props.markdown));
/** 委托式角标提示的卸载函数（角标由 Vditor 注入，挂不上 Vue 指令） */
let citationTooltipUnbind: (() => void) | undefined;
const outlineNavEl = ref<HTMLElement>();
/** ≤1024px 目录浮层容器（Teleport 到 body）：焦点管理用，见 focusSheet */
const outlineSheetRef = ref<HTMLElement>();
/** ≤640px 阅读设置浮层容器（Teleport 到 body）：同上 */
const settingsSheetRef = ref<HTMLElement>();
/** 宽表全屏查看弹窗容器与承载区（clone 真实渲染后的 table，不走 v-html） */
const tableModalOpen = ref(false);
const tableModalTitle = ref('表格详情');
const tableModalMeta = ref('');
const tableModalRef = ref<HTMLElement>();
const tableModalBodyEl = ref<HTMLElement>();
/** 触发浮层的顶栏按钮：关闭面板时把焦点还回去（触屏点按不留焦点，必须有兜底） */
const outlineToolRef = ref<HTMLButtonElement>();
const moreToolRef = ref<HTMLButtonElement>();
const fontPickerEl = ref<HTMLElement>();
const fontMenuEl = ref<HTMLElement>();
const fontMenuOpen = ref(false);
const widthPickerEl = ref<HTMLElement>();
const widthMenuOpen = ref(false);
const displayWrapEl = ref<HTMLElement>();
const displayMenuOpen = ref(false);
const outline = ref<OutlineItem[]>([]);
const currentHeading = ref('');
/* 手机档顶部阅读进度：0–100（滚动到文末 = 100）。桌面不渲染这条线，但值照常算，几乎零成本 */
const readProgress = ref(0);
const rendering = ref(false);
const mobileOutlineOpen = ref(false);
const moreOpen = ref(false);
/* 手机档「更多」面板里的导出动作（桌面/平板走顶栏 PageExportMenu，两处共用 capture 模块） */
const exportBusy = ref(false);
async function runExport(kind: 'pdf' | 'image'): Promise<void> {
  if (exportBusy.value) return;
  exportBusy.value = true;
  closeMore();
  try {
    if (kind === 'pdf') await exportPagePdf(exportMeta.value);
    else await exportPageImage(exportMeta.value);
  } finally {
    exportBusy.value = false;
  }
}
const metrics = ref({ units: 0, minutes: 1 });
const toolbarHeight = ref(56);
const viewportHeight = ref(0);
const tailSpace = ref(0);
/* 正文可用区宽度：--reading-width 按它的百分比算（响应式，随窗口与侧栏变化） */
const availableWidth = ref(0);
/* 手机档 .reading-preview 为底部导航让出的高度（Home.vue .bottom-nav：48px 高 + 8px 下边距）。
   只在脚本量不到容器高度时用来兜底，量到就以容器为准（见 measureLayout） */
const BOTTOM_NAV_RESERVE = 64;
/* 断点状态一律来自 lib/layoutBreakpoints：CSS 媒体查询里的字面量由护栏测试断言与常量一致，
   脚本里不再出现裸 640/768/1024——错配过一次（CSS 按 1024 换目录形态、JS 按 768 判断） */
const wideMedia = window.matchMedia(`(max-width: ${BP_WIDE}px)`);
const compactMedia = window.matchMedia(`(max-width: ${BP_COMPACT}px)`);
const mobileMedia = window.matchMedia(`(max-width: ${BP_MOBILE}px)`);
let renderVersion = 0;
let scrollFrame = 0;
let tailFrame = 0;
let layoutObserver: ResizeObserver | null = null;
/* 安卓返回键那一层的注销函数（面板开着才认领，见 onMounted） */
let unregisterBack: (() => void) | null = null;

const lineHeightOptions: Array<{ value: ReadingLineHeight; label: string }> = [
  { value: 1.6, label: '紧凑' },
  { value: 1.8, label: '舒适' },
  { value: 2, label: '宽松' },
];
/* 下拉里 8–48px 每 1px 一档，与 A−/A+ 的步进范围完全一致 */
const fontSizeOptions: number[] = Array.from(
  { length: READING_FONT_SIZE_MAX - READING_FONT_SIZE_MIN + 1 },
  (_, index) => READING_FONT_SIZE_MIN + index,
);

const preferences = computed(() => app.readingPreferences);
/* 目录是常驻列还是浮层，看的是「阅读容器自己有多宽」而不是视口：
 * Agent 抽屉一开，视口没变、正文可用区却只剩三百多像素，目录再常驻就会把正文压成一条缝，
 * 标题随之变成一列一个字。容器宽度由 measureLayout 实测；首帧还没量到时沿用视口断点兜底。 */
const containerWidth = ref(0);
const outlineIsPanel = computed(() => (
  containerWidth.value > 0
    ? containerWidth.value < READING_OUTLINE_RAIL_MIN_WIDTH
    : wideMedia.matches
));
/* 常驻列 ↔ 浮层换形态时收起浮层临时状态：否则「上次读过目录」会被带到另一侧，
 * 回到窄容器时目录自己弹出来 */
watch(outlineIsPanel, () => { mobileOutlineOpen.value = false; });
/* 手机档（≤640px）顶栏最多两行：低频设置整组进「更多」浮层，不再挤成三行吃掉正文 */
const compactToolbar = ref(compactMedia.matches);
/* 窄屏档（≤768px）：正文列一律占满可用宽度，不再按持久偏好（默认 70%）压窄。
   412px 宽的安卓屏上 70% 只剩 258px：一行放不下十来个字，表格 / 代码块一进来就横向溢出，
   读者看到的是「正文显示不全、要左右拖」。偏好照旧保存，宽屏档仍按它收敛 */
const narrowReader = ref(mobileMedia.matches);
/* 手机上「编辑」FAB 在滚动期间淡出，停稳 500ms 后回来：避免它一直压住正在读的那一行 */
const readingFabHidden = ref(false);
let readingFabTimer: ReturnType<typeof setTimeout> | null = null;
function onReaderScrollForFab() {
  if (!narrowReader.value) return;
  readingFabHidden.value = true;
  if (readingFabTimer) clearTimeout(readingFabTimer);
  readingFabTimer = setTimeout(() => {
    readingFabHidden.value = false;
    readingFabTimer = null;
  }, 500);
}
/* 宽块（表格）按比例缩放的下限：缩到这一档还放不下就保持横向滚动，不再继续缩到读不清 */
const WIDE_BLOCK_MIN_ZOOM = 0.6;
/* 窄屏档表格的「舒适列宽」：每列这个宽度大致放得下三四个字，再窄就要一行一两个字地折。
   列数 × 舒适列宽 = 表格该有的宽度，超过正文列的部分由 fitWideBlocks 按比例缩回来 */
const WIDE_TABLE_COL_MIN = 56;
/* 舒适宽度上限＝桌面档的 620px：再宽的表也只是照桌面排版等比缩小，不额外拉宽 */
const WIDE_TABLE_MIN_WIDTH_MAX = 620;
const outlineVisible = computed(() =>
  outline.value.length > 0 &&
  (outlineIsPanel.value ? mobileOutlineOpen.value : preferences.value.outline)
);
/* 手机档（≤768px）目录面板：按设计稿「本篇导航」只到三级标题。正文里的同名 H1 已在
 * prepareHeadings 移除（文档标题单独渲染在页头），面板用文档标题补一条 H1；
 * 常驻目录列与容器不够宽时的浮层维持原来的 h2–h4 全量，行为不变 */
const MOBILE_OUTLINE_MAX_LEVEL = 3;
const outlineItems = computed<OutlineItem[]>(() => {
  if (!narrowReader.value) return outline.value;
  const items = outline.value.filter((item) => item.level <= MOBILE_OUTLINE_MAX_LEVEL);
  const title = (documentTitle.value.name || '').trim();
  return title ? [{ id: '', level: 1, text: title }, ...items] : items;
});
/* H1/H2/H3 级别标记只在手机面板里画（桌面常驻列保持原排版，不加标记） */
const outlineLevelLabels = computed(() => narrowReader.value && outlineIsPanel.value);
/* 正文列：窄屏档恒取 100%；其余档按比例，但不下探到 460px 以下（容器不够就让正文取满） */
const articleColumn = computed(() => (
  availableWidth.value > 0
    ? readingColumnWidth(narrowReader.value ? 1 : preferences.value.widthRatio, availableWidth.value)
    : 0
));
const readingStyle = computed(() => {
  const z = contentZoomState.factor;
  return {
    /* 正文列宽 = 可用区 × 百分比（可用区没量到前回落到 100%，不闪成 0）；
       窄屏档恒取 100%，宽档也有 460px 下限——容器不够时不再按比例压成一条缝 */
    '--reading-width': articleColumn.value > 0 ? `${articleColumn.value}px` : '100%',
    /* 标题字号跟正文列走（不是 vw）：列宽没量到时不写，CSS 兜底 clamp(28px, 4vw, 38px) */
    '--reading-title-size': articleColumn.value > 0 ? `${readingTitleSize(articleColumn.value)}px` : undefined,
    '--reading-font-size': `${preferences.value.fontSize}px`,
    '--reading-line-height': String(preferences.value.lineHeight),
    '--reading-toolbar-height': `${toolbarHeight.value}px`,
    '--reading-anchor-offset': `${toolbarHeight.value + 28}px`,
    /* 还没量到阅读容器高度时写 100%（与 CSS 兜底同义：解析不出具体高度就等于不限高）。
       写 0 会让目录列 max-height 的 calc() 变负、整列塌成 0 高；量到之后就是真实的可视高度 */
    '--reading-viewport-height': viewportHeight.value > 0 ? `${viewportHeight.value}px` : '100%',
    ...(Math.abs(z - 1) >= 0.001 ? { '--content-zoom': String(z) } : {}),
  };
});
const typeLabel = computed(() => {
  // 原始资料（灵感碎片等）没有 Wiki 的类型概念，调用方直接给标签（如「灵感碎片」）；
  // 没给就按 Wiki 的页面类型文案（'note' 是「知识页面」的原口径，不带类型信息的旧页面用）
  if (props.typeLabel) return props.typeLabel;
  return ({
    concept: '概念',
    person: '人物',
    customer: '客户',
    org: '组织',
    project: '项目',
    other: '其他',
    note: '知识页面',
  }[props.pageType] || '知识页面');
});
/* 导出当前页需要的元数据：标题拆日期、类型标签、标签与更新时间都直接取阅读视图这一份，
   导出稿不会因为「页面类型 / 标签刚改过还没保存」之类的路径和屏幕上看到的对不上 */
const exportMeta = computed<PageExportMeta>(() => ({
  title: props.title || documentTitle.value.name,
  markdown: props.markdown,
  typeLabel: typeLabel.value,
  tags: props.tags,
  updatedAt: props.updatedAt,
  formatDocumentTitle: props.formatDocumentTitle,
}));
/* 本页关联：展示交给底部胶囊里的 RelatedMenu（原先正文尾部有一行折叠摘要，
 * 展开态记在 localStorage；本次连同那一行一起去掉，面板开合不再跨会话记忆） */
const relatedMenuRef = ref<InstanceType<typeof RelatedMenu>>();
const relatedCount = computed(() =>
  (props.related?.neighbors?.length || 0) +
  (props.related?.similar?.length || 0) +
  (props.related?.entities?.length || 0)
);

function updatePreferences(value: Partial<ReadingPreferences>) {
  app.updateReadingPreferences(value);
}

/* 字号连续可调：每次 ±1px，仅在安全区间两端收敛 */
function stepFont(direction: number) {
  updatePreferences({ fontSize: preferences.value.fontSize + direction });
}

/* 点字号直接下拉选（8–48px 每 1px 一档，与步进共用同一套偏好与收敛逻辑） */
function toggleFontMenu() {
  fontMenuOpen.value = !fontMenuOpen.value;
  if (!fontMenuOpen.value) return;
  // 打开时把当前档位滚到可视区中间，41 项也不用找（只滚菜单本身，不动正文）
  nextTick(() => {
    const menu = fontMenuEl.value;
    const active = menu?.querySelector<HTMLElement>('.active');
    if (!menu || !active) return;
    menu.scrollTop = active.offsetTop - menu.clientHeight / 2 + active.clientHeight / 2;
  });
}

function pickFontSize(size: number) {
  updatePreferences({ fontSize: size });
  fontMenuOpen.value = false;
}

/* 正文宽度：点开百分比菜单选档（40%–100%，默认 70%），选择即写入偏好 */
function toggleWidthMenu() {
  widthMenuOpen.value = !widthMenuOpen.value;
}

function pickWidthRatio(ratio: ContentWidthRatio) {
  updatePreferences({ widthRatio: ratio });
  widthMenuOpen.value = false;
}

/* 下拉打开时：点别处或按 Esc 收起；Esc 在菜单关闭后才交回「返回编辑」 */
function onDocumentPointerDown(event: MouseEvent) {
  if (fontMenuOpen.value && !fontPickerEl.value?.contains(event.target as Node)) {
    fontMenuOpen.value = false;
  }
  if (widthMenuOpen.value && !widthPickerEl.value?.contains(event.target as Node)) {
    widthMenuOpen.value = false;
  }
  if (displayMenuOpen.value && !displayWrapEl.value?.contains(event.target as Node)) {
    displayMenuOpen.value = false;
  }
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  /* 面板里的按钮 Teleport 到 body 之后不再是本组件的 DOM 后代，根节点上的 @keydown.esc
     收不到；所以 Esc 关面板也挂到 document（非捕获：RelatedMenu 的捕获监听先关自己那层） */
  if (closeTransientPanels()) return;
  if (fontMenuOpen.value) fontMenuOpen.value = false;
  if (widthMenuOpen.value) widthMenuOpen.value = false;
  if (displayMenuOpen.value) displayMenuOpen.value = false;
}

function onEsc() {
  /* 关联面板开着时 Esc 只关面板：阅读视图的 Esc 默认是「返回编辑」，不能顺手把人踢出去 */
  if (relatedMenuRef.value?.open) {
    relatedMenuRef.value.close();
    return;
  }
  /* 浮层面板（目录 / 阅读设置）同样只属于本次阅读：Esc 先收面板，别顺手把人踢出阅读态 */
  if (closeTransientPanels()) return;
  if (fontMenuOpen.value) {
    fontMenuOpen.value = false;
    return;
  }
  if (widthMenuOpen.value) {
    widthMenuOpen.value = false;
    return;
  }
  if (displayMenuOpen.value) {
    displayMenuOpen.value = false;
    return;
  }
  closeReading();
}

/* 「显示」菜单：行距 / 标题编号低频项从顶栏收进菜单，顶栏只留页宽+字号+主题 */
function toggleDisplayMenu() {
  displayMenuOpen.value = !displayMenuOpen.value;
}

function pickLineHeight(value: ReadingLineHeight) {
  updatePreferences({ lineHeight: value });
}

function toggleNumberingMenu() {
  updatePreferences({ numberedHeadings: !preferences.value.numberedHeadings });
}

/* ---------- 浮层面板（≤1024px 目录 / ≤640px 阅读设置） ---------- */

/**
 * 浮层面板的焦点管理。
 *
 * 两个面板都 Teleport 到 body：打开后焦点还留在顶栏按钮上，键盘用户 Tab 一下就跑回正文
 * （面板在组件的 DOM 树外，Shift+Tab 也回不来），读屏软件也不会念「对话框已打开」。
 * 所以打开时把焦点送进面板、Tab 在面板内循环，关闭时还给触发它的那个按钮。
 */
let sheetReturnFocus: HTMLElement | null = null;

async function focusSheet(root: HTMLElement | null | undefined, trigger: HTMLElement | null | undefined) {
  if (!root) return;
  const active = document.activeElement as HTMLElement | null;
  // 触屏点按钮不会留下焦点（activeElement 还是 body），所以再给一个明确的回焦兜底
  sheetReturnFocus = active && active !== document.body ? active : (trigger ?? null);
  await nextTick();
  root.focus({ preventScroll: true });
}

function restoreSheetFocus() {
  const target = sheetReturnFocus;
  sheetReturnFocus = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
}

/** 面板内 Tab 循环：到末尾再 Tab 回到第一个，Shift+Tab 反之 */
function onSheetKeydown(event: KeyboardEvent, root: HTMLElement | null | undefined) {
  if (event.key !== 'Tab' || !root) return;
  const focusables = Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  const inside = active ? root.contains(active) : false;
  if (event.shiftKey) {
    if (!inside || active === first || active === root) {
      event.preventDefault();
      last.focus();
    }
  } else if (!inside || active === last) {
    event.preventDefault();
    first.focus();
  }
}

function closeOutlinePanel() {
  mobileOutlineOpen.value = false;
  restoreSheetFocus();
}

function toggleMore() {
  if (moreOpen.value) {
    closeMore();
    return;
  }
  moreOpen.value = true;
  void focusSheet(settingsSheetRef.value, moreToolRef.value);
}

function closeMore() {
  moreOpen.value = false;
  /* 面板里可能还开着字号/宽度/显示下拉：跟着一起收，下次打开是干净状态 */
  fontMenuOpen.value = false;
  widthMenuOpen.value = false;
  displayMenuOpen.value = false;
  restoreSheetFocus();
}

/** 收掉本组件自己的浮层面板；收了任意一层返回 true（Esc 与安卓返回键共用一套判断） */
function closeTransientPanels(): boolean {
  if (tableModalOpen.value) {
    closeTableModal();
    return true;
  }
  if (mobileOutlineOpen.value) {
    closeOutlinePanel();
    return true;
  }
  if (moreOpen.value) {
    closeMore();
    return true;
  }
  return false;
}

async function openTableModal(table: HTMLTableElement, trigger?: HTMLElement | null) {
  const rowCount = table.querySelectorAll('tbody tr').length || Math.max(0, table.rows.length - 1);
  const colCount = table.rows[0]?.cells.length || 0;
  // 往上找最近的章节标题当弹窗标题，找不到就用页面标题兜底
  let headingText = '';
  const block = table.closest('.reading-table-block');
  let cursor: Element | null = block?.previousElementSibling ?? null;
  while (cursor) {
    if (/^H[1-6]$/.test(cursor.tagName)) {
      headingText = (cursor.textContent || '').trim();
      break;
    }
    cursor = cursor.previousElementSibling;
  }
  tableModalTitle.value = headingText || documentTitle.value.name || '表格详情';
  tableModalMeta.value = colCount > 0 ? `${rowCount} 行 · ${colCount} 列` : '';
  tableModalOpen.value = true;
  await nextTick();
  const host = tableModalBodyEl.value;
  if (host) {
    const cloned = table.cloneNode(true) as HTMLTableElement;
    cloned.style.zoom = '';
    cloned.style.removeProperty('--reading-table-min');
    host.replaceChildren(cloned);
  }
  void focusSheet(tableModalRef.value, trigger);
}

function closeTableModal() {
  tableModalOpen.value = false;
  tableModalBodyEl.value?.replaceChildren();
  restoreSheetFocus();
}

function toggleOutline() {
  /* 容器不够宽时目录是浮层面板：开合是本次阅读的临时状态，不写 localStorage
     （常驻列才跟随持久偏好，宽容器里的桌面行为保持原样） */
  if (outlineIsPanel.value) {
    if (mobileOutlineOpen.value) {
      closeOutlinePanel();
      return;
    }
    mobileOutlineOpen.value = true;
    void focusSheet(outlineSheetRef.value, outlineToolRef.value);
    return;
  }
  updatePreferences({ outline: !preferences.value.outline });
}

function closeReading() {
  emit('close');
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function wrapTables(root: HTMLElement) {
  for (const table of Array.from(root.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('reading-table-scroll')) continue;
    const allRows = Array.from(table.rows);
    const headerRow = table.tHead?.rows[0] ?? allRows[0];
    const headers = headerRow
      ? Array.from(headerRow.cells).map((cell) => cell.textContent || '')
      : [];
    const bodyRows = (table.tBodies[0] ? Array.from(table.tBodies[0].rows) : allRows.slice(1)).map(
      (row) => Array.from(row.cells).map((cell) => cell.textContent || ''),
    );
    const plans = classifyTableColumns(headers, bodyRows);
    const desiredWidth = estimateDesktopTableWidth(plans);

    for (const row of allRows) {
      const cells = Array.from(row.cells);
      cells.forEach((cell, colIndex) => {
        const plan = plans[colIndex];
        if (!plan) return;
        cell.classList.add(`rt-col-${plan.kind}`);
        if (cell.tagName === 'TH' && plan.headerNowrap) {
          cell.classList.add('rt-th-nowrap');
        }
        if (plan.cellNowrap) {
          cell.classList.add('rt-cell-nowrap');
        } else if (plan.minWidthEm > 0) {
          cell.style.setProperty('--rt-col-min', `${plan.minWidthEm}em`);
        }
      });
    }

    const block = document.createElement('div');
    block.className = 'reading-table-block';
    block.dataset.desiredWidth = String(desiredWidth);
    block.dataset.colCount = String(plans.length);

    const actions = document.createElement('div');
    actions.className = 'reading-table-actions';
    const fullBtn = document.createElement('button');
    fullBtn.type = 'button';
    fullBtn.className = 'reading-table-btn';
    fullBtn.dataset.tableAction = 'fullscreen';
    fullBtn.setAttribute('aria-label', '全屏查看表格');
    fullBtn.textContent = '全屏查看';
    actions.appendChild(fullBtn);

    const wrapper = document.createElement('div');
    wrapper.className = 'reading-table-scroll';
    table.replaceWith(block);
    wrapper.appendChild(table);
    block.append(actions, wrapper);
  }
}

function updateTableOverflowHint(block: HTMLElement | null, wrapper: HTMLElement) {
  if (!block) return;
  const maxScroll = Math.max(0, wrapper.scrollWidth - wrapper.clientWidth);
  const scrollable = maxScroll > 2;
  block.classList.toggle('is-scrollable', scrollable);
  block.classList.toggle('has-scroll-left', scrollable && wrapper.scrollLeft > 2);
  block.classList.toggle('has-scroll-right', scrollable && wrapper.scrollLeft < maxScroll - 2);
}

function bindTableScrollHints(root: HTMLElement) {
  for (const wrapper of Array.from(root.querySelectorAll<HTMLElement>('.reading-table-scroll'))) {
    if (wrapper.dataset.scrollHintBound === '1') continue;
    wrapper.dataset.scrollHintBound = '1';
    const block = wrapper.closest<HTMLElement>('.reading-table-block');
    wrapper.addEventListener(
      'scroll',
      () => updateTableOverflowHint(block, wrapper),
      { passive: true },
    );
  }
}

/* 宽块（表格）按比例缩放：正文列容不下整表时，把表缩到列宽内，整幅可见。
   起因（用户报障）：手机上八列表格只看得见前四列，右侧被裁掉，要靠表内横向滚动才看得到——
   「正文页显示不全，要按比例缩放」。这里按「自然宽度 / 可用宽度」算缩放比，只缩不放；
   缩到 WIDE_BLOCK_MIN_ZOOM 还放不下就维持横向滚动（宁可能滚，也不缩到读不清）。
   用 zoom 而不是 transform: scale：zoom 参与布局，容器高度与 scrollWidth 会跟着变，
   不会出现「视觉缩了、布局还是原来那么高」的空档，也不会让 sticky 定位错位。 */
function fitWideBlocks(root: HTMLElement) {
  const desktop = !narrowReader.value;
  const articleWidth = articleEl.value?.clientWidth || articleColumn.value || 0;
  const z = contentZoomState.factor || 1;
  const maxWidth = availableWidth.value > 0 ? availableWidth.value / z : articleWidth;
  const fontScale = (preferences.value.fontSize * 0.92) / 15;

  for (const wrapper of Array.from(root.querySelectorAll<HTMLElement>('.reading-table-scroll'))) {
    const table = wrapper.querySelector<HTMLElement>('table');
    if (!table) continue;
    const block = wrapper.closest<HTMLElement>('.reading-table-block');
    /* 先给表格一个「每列放得下三四个字」的舒适宽度：列数决定它有多宽。
       三列表自然比正文列窄，照旧 100% 铺满、不缩放；八列表撑到 8×56px，再由下面按比例缩回来。
       只缩不裁——这比把八列硬挤进 368px（每格折成四行）和横向拖着看都更接近「整幅可见」。 */
    const columnCount = table.querySelector('tr')?.children.length || 0;
    const comfortMin = Math.min(WIDE_TABLE_COL_MIN * columnCount, WIDE_TABLE_MIN_WIDTH_MAX);
    if (table.style.getPropertyValue('--reading-table-min') !== `${comfortMin}px`) {
      table.style.setProperty('--reading-table-min', `${comfortMin}px`);
      // 最小宽度变了要立刻拿到新布局，否则这一帧量到的还是旧宽度
      void table.offsetWidth;
    }
    const applied = table.style.zoom;
    /* 量自然宽度前先把缩放摘掉：Chromium 的 zoom 不体现在 clientWidth / scrollWidth /
       getBoundingClientRect 上（实测三者都报缩放前的布局尺寸），Firefox / Safari 又各报各的——
       与其按引擎猜，不如摘掉量完再决定，结果可复现、也不会随引擎或量测时机抖动。 */
    if (applied) {
      table.style.zoom = '';
      void table.offsetWidth;
    }
    if (block) {
      const desiredWidth = Number(block.dataset.desiredWidth || 0) * fontScale;
      const bleed = desktop
        ? computeDesktopTableBleed({
            articleWidth,
            availableWidth: maxWidth,
            desiredWidth,
            columnCount,
            expanded: block.dataset.expanded === '1',
          })
        : 0;
      if (bleed > 0) {
        block.classList.add('is-wide');
        block.style.setProperty('--rt-bleed', `${bleed}px`);
      } else {
        block.classList.remove('is-wide');
        block.style.removeProperty('--rt-bleed');
      }
    }
    const available = wrapper.clientWidth;
    if (available <= 0) continue;
    /* 自然宽度取 scrollWidth：Vditor 把 table 写成 display:block + overflow:auto，
       表格盒子会停在列宽（100%），真正撑出去的是单元格内容——只看 rect 宽度会以为它「刚好放下」 */
    const natural = Math.max(table.scrollWidth, table.getBoundingClientRect().width);
    if (natural <= 0) continue;
    /* 桌面宽屏已放开自动换行并自动利用两侧留白，不再按 0.6 把字缩成蚂蚁；超宽表保持清晰字号 + 横向滚动 */
    const fitted = desktop || natural <= available + 1
      ? 1
      : Math.max(WIDE_BLOCK_MIN_ZOOM, available / natural);
    const next = fitted === 1 ? '' : String(fitted);
    // 值没变就原样放回（刚才为量测摘过一次），变了才写新值
    table.style.zoom = next === applied ? applied : next;
    updateTableOverflowHint(block, wrapper);
  }
}

function addImageCaptions(root: HTMLElement) {
  for (const image of Array.from(root.querySelectorAll<HTMLImageElement>('img[alt]'))) {
    const alt = image.alt.trim();
    if (!alt || image.closest('figure')) continue;
    const paragraph = image.parentElement;
    if (!paragraph || paragraph.tagName !== 'P' || paragraph.childElementCount !== 1) continue;
    const figure = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = alt;
    paragraph.replaceWith(figure);
    figure.append(image, caption);
  }
}

function prepareHeadings(root: HTMLElement) {
  const firstH1 = root.querySelector<HTMLElement>('h1');
  if (firstH1 && isDuplicateDocumentTitle(firstH1.textContent || '', props.title ?? '')) {
    firstH1.remove();
  }

  const headings = Array.from(root.querySelectorAll<HTMLElement>('h2, h3, h4'));
  const used = new Set<string>();
  const numbers = headingNumbers(headings.map((heading) => ({
    level: Number(heading.tagName.slice(1)),
    text: heading.textContent || '',
  })));

  outline.value = headings.map((heading, index) => {
    const id = uniqueHeadingId(heading.textContent || '', used);
    const level = Number(heading.tagName.slice(1));
    heading.id = id;
    heading.classList.add('reading-heading');
    heading.dataset.readingNumber = numbers[index];
    if (numbers[index]) heading.classList.add('reading-numbered');
    ensureFoldButton(heading);
    return { id, level, text: heading.textContent || '' };
  });
  currentHeading.value = outline.value[0]?.id || '';
}

/* ---------- 按标题收放 ---------- */

type FoldSection = {
  id: string;
  level: number;
  heading: HTMLElement;
  /** 随该标题一起收放的块（含其下子节） */
  targets: HTMLElement[];
};

const foldSections = ref<FoldSection[]>([]);
/** 已收起的标题 id：仅当前会话有效（切页/刷新后恢复展开） */
const collapsedHeadings = ref<Set<string>>(new Set());

function ensureFoldButton(heading: HTMLElement) {
  if (heading.querySelector(':scope > .reading-fold')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'reading-fold';
  button.setAttribute('aria-expanded', 'true');
  button.setAttribute('aria-label', '收起本节');
  button.innerHTML =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"' +
    ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="m6 9 6 6 6-6"/></svg>';
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggleFold(heading.id);
  });
  heading.prepend(button);
}

/** 扫描正文块，重建「标题 → 收放范围」映射，并套用当前收放状态 */
function bindFoldSections(root: HTMLElement) {
  const blocks = Array.from(root.children) as HTMLElement[];
  const headingBlocks = blocks
    .map((element, block) => ({ element, block }))
    .filter((item) => item.element.classList.contains('reading-heading'));
  const ranges = headingFoldRanges(
    headingBlocks.map((item) => ({ level: Number(item.element.tagName.slice(1)), block: item.block })),
    blocks.length,
  );

  foldSections.value = headingBlocks.map((item, index) => ({
    id: item.element.id,
    level: ranges[index].level,
    heading: item.element,
    targets: blocks.slice(ranges[index].block + 1, ranges[index].end),
  }));
  applyFoldState();
}

function applyFoldState() {
  // 一个块可能同时属于外层（H2）和内层（H3）两个收放范围：只要任一外层收起就必须隐藏，
  // 因此先求并集再统一切换，避免内层「展开」把外层收起的块又放出来
  const hidden = new Set<HTMLElement>();
  for (const section of foldSections.value) {
    if (!collapsedHeadings.value.has(section.id)) continue;
    for (const target of section.targets) hidden.add(target);
  }
  for (const section of foldSections.value) {
    for (const target of section.targets) {
      target.classList.toggle('reading-folded', hidden.has(target));
    }
    const collapsed = collapsedHeadings.value.has(section.id);
    section.heading.classList.toggle('reading-collapsed', collapsed);
    const button = section.heading.querySelector<HTMLElement>(':scope > .reading-fold');
    button?.setAttribute('aria-expanded', String(!collapsed));
    button?.setAttribute('aria-label', collapsed ? '展开本节' : '收起本节');
  }
}

function toggleFold(id: string) {
  if (!id) return;
  const next = new Set(collapsedHeadings.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsedHeadings.value = next;
  applyFoldState();
  scheduleTailSpace();
  updateCurrentHeading();
}

/** 展开包含目标标题的所有折叠节（目录跳到被收起的小节时用），由外到内逐层解开 */
function expandAncestors(heading: HTMLElement): boolean {
  const toExpand = new Set<string>();
  for (let pass = 0; pass < foldSections.value.length; pass++) {
    let changed = false;
    for (const section of foldSections.value) {
      if (toExpand.has(section.id) || !collapsedHeadings.value.has(section.id)) continue;
      if (section.targets.includes(heading)) {
        toExpand.add(section.id);
        changed = true;
      }
    }
    if (!changed) break;
  }
  if (!toExpand.size) return false;
  const next = new Set(collapsedHeadings.value);
  for (const id of toExpand) next.delete(id);
  collapsedHeadings.value = next;
  applyFoldState();
  return true;
}

function prepareLinks(root: HTMLElement) {
  for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const href = link.getAttribute('href') || '';
    if (wikiTargetFromHref(href)) {
      link.classList.add('reading-wikilink');
    } else if (/^https?:\/\//i.test(href)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  }
}

/** 阅读渲染缓存：Vditor.preview + 后处理对 15 万字页是一次 ~2s 的同步主线程阻塞。
 * 按「标题+转换后正文」作键（内容或标题变即失效），LRU 限 3 份。
 * **小页也缓存**：主题（dark/light）在 watch 里会让整页重新渲染，不缓存的话每次切换
 * 都要对当前页再跑一遍 Vditor.preview——小页渲染虽 <100ms，但切换主题时它是白跑的。
 * 存 innerHTML 字符串而非 detached DOM：复访省 cloneNode，内存也更省；
 * 缓存的 HTML 与主题无关（配色走 CSS 变量，与切换前行为一致）。 */
const RENDER_CACHE_MAX = 3;
const renderCache = new Map<string, { html: string; outline: OutlineItem[]; metrics: { units: number; minutes: number } }>();

async function renderMarkdown() {
  const host = contentEl.value;
  if (!host) return;
  const version = ++renderVersion;
  /* 表格尾部的全空数据行（表格工具保存时常见的 `|   |   |` 残留）会被 Vditor 渲染成
     一行带内边距的空 <tr>，读者看到表格下面多一条空白条带。渲染前只清掉 GFM 表格尾部的
     全空行，代码围栏与其余正文不动；缓存键和 Vditor.preview 用同一个清理后的值，避免命中
     旧缓存时又把空行渲染回来。 */
  const source = stripTrailingEmptyTableRows(wikiLinksToMarkdown(props.markdown));
  const cacheKey = `${props.title}\u0000${source}`;
  const cached = renderCache.get(cacheKey);
  if (cached) {
    renderCache.delete(cacheKey);
    renderCache.set(cacheKey, cached); // LRU 命中刷新
    host.innerHTML = cached.html;
    if (host.querySelector('.language-math, .katex')) ensureVditorKatexStyle();
    outline.value = cached.outline;
    currentHeading.value = cached.outline[0]?.id || '';
    metrics.value = cached.metrics;
    bindFoldSections(host);
    bindTableScrollHints(host);
    await nextTick();
    if (version !== renderVersion) return;
    readerEl.value?.scrollTo({ top: 0 });
    measureLayout();
    scheduleTailSpace();
    return;
  }
  rendering.value = true;
  const next = document.createElement('div');
  try {
    await Vditor.preview(next, source, vditorPreviewOptions(props.dark));
    if (version !== renderVersion) return;
    // 图片宽度写在 URL fragment（`#w=`）里，Vditor 只认 src；渲染后补一次 inline width
    applyImageWidths(next);
    wrapTables(next);
    addImageCaptions(next);
    prepareHeadings(next);
    prepareLinks(next);
    /* 纪要文首的「来源/会议时间/链接/整理说明」引用块折成一行，点开再看详情 */
    promoteSourceCitations(next);
    /* Vditor 的 highlight.js 是异步脚本：preview 返回时脚本经常还没就绪，代码块落成纯文本
     * 还被存进渲染缓存（阅读态从此一直无高亮，2026-11-22 验收样张复现）。这里等 hljs 到位
     * （最多 2s）后补一遍同步高亮：已带 hljs 类的块不动（Vditor 自己已高亮），纯文本块现场补
     * ——渲染缓存排在高亮之后，不会再固化无高亮版本。
     *
     * 但**只有页面里真有未高亮的代码块才值得等**：没有 <pre><code> 时 Vditor 的
     * highlightRender 直接 return，根本不会去加载 hljs，window.hljs 永远不会出现。
     * 旧逻辑无条件等满 20×100ms，普通笔记/报告每切一次就白等 2s 才落地正文
     * （用户报障「刚切过去是白屏，过一会才出现文字」）。 */
    const hasPendingCodeBlock = Array.from(next.querySelectorAll<HTMLElement>('pre code')).some(
      (block) => !block.classList.contains('hljs') && !isVditorSpecialCodeBlock(block),
    );
    if (hasPendingCodeBlock) {
      for (let i = 0; i < 20; i++) {
        const highlightElement = (
          window as unknown as { hljs?: { highlightElement?: (el: HTMLElement) => void } }
        ).hljs?.highlightElement;
        if (highlightElement) {
          next.querySelectorAll('pre code').forEach((el) => {
            const block = el as HTMLElement;
            if (block.classList.contains('hljs') || isVditorSpecialCodeBlock(block)) return;
            try {
              highlightElement(block);
            } catch {
              /* 未知语言等高亮失败不阻塞正文渲染 */
            }
          });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (version !== renderVersion) return;
    // Vditor.preview 内的 mathRender 是异步脚本回调：必须等 KaTeX 渲染完成再入缓存与上屏，
    // 否则缓存里固化的是未渲染的原始 LaTeX 代码，再次进入阅读模式就会整页公式变代码。
    await waitForVditorMathRender(next);
    if (version !== renderVersion) return;
    // textContent 而非 innerText：纯遍历无布局开销，15 万字页面省数百毫秒，计数结果一致
    metrics.value = readingMetrics(`${props.title}\n${next.textContent}`);
    // 小页也进缓存（主题切换会重跑整页渲染，见 renderCache 注释）
    renderCache.set(cacheKey, { html: next.innerHTML, outline: [...outline.value], metrics: metrics.value });
    while (renderCache.size > RENDER_CACHE_MAX) {
      renderCache.delete(renderCache.keys().next().value!);
    }
    host.replaceChildren(...Array.from(next.childNodes));
    // 引用角标：Vditor 把 `[1]` 原样输出成文本，这里补成可点的上标（悬停看是哪条来源）
    decorateCitationsIn(host, parseSourceTitles(source));
    bindFoldSections(host);
    bindTableScrollHints(host);
    await nextTick();
    readerEl.value?.scrollTo({ top: 0 });
    measureLayout();
    scheduleTailSpace();
  } catch (error) {
    if (version !== renderVersion) return;
    console.error('阅读预览渲染失败', error);
    host.textContent = props.markdown;
    outline.value = [];
    metrics.value = readingMetrics(`${props.title}\n${props.markdown}`);
  } finally {
    if (version === renderVersion) rendering.value = false;
  }
}

function handleContentClick(event: MouseEvent) {
  const tableActionBtn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-table-action]');
  if (tableActionBtn) {
    const action = tableActionBtn.dataset.tableAction;
    const block = tableActionBtn.closest<HTMLElement>('.reading-table-block');
    const table = block?.querySelector<HTMLTableElement>('table');
    if (action === 'fullscreen' && table) {
      void openTableModal(table, tableActionBtn);
    }
    return;
  }
  // 引用角标与来源行：整页是同一份报告，两者互跳
  if (handleCitationEvent(contentEl.value, event)) return;
  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
  if (!link) return;
  const target = wikiTargetFromHref(link.getAttribute('href') || '');
  if (!target) return;
  event.preventDefault();
  emit('open-wikilink', target);
}

/** 角标是 role=button + tabindex=0，键盘上回车/空格要与点击等价 */
function handleContentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (!handleCitationEvent(contentEl.value, event)) return;
  event.preventDefault();
}

function handleContextMenu(event: MouseEvent) {
  event.preventDefault();
  emit('context-menu', {
    x: event.clientX,
    y: event.clientY,
    selection: selectionInside(event.currentTarget as HTMLElement),
  });
}

/* 点目录项跳转。这里锁死两步顺序：先收面板、等布局稳定，再量标题位置定位。
   反过来（先 scrollTo 再收面板）时面板还在参与布局，收起动作会在平滑滚动动画中抽走高度，
   落点偏移约等于目录那块的高度——手机上就是「跳到的地方不是点的那个标题」。 */
async function scrollToHeading(id: string) {
  const heading = id ? contentEl.value?.querySelector<HTMLElement>(`#${CSS.escape(id)}`) : null;
  // id 为空 = 手机面板顶部那条 H1（文档标题）：滚回正文开头
  if (!heading && id) return;
  if (outlineIsPanel.value && mobileOutlineOpen.value) {
    // 走 closeOutlinePanel：顺手把焦点还给顶栏「目录」按钮（面板一收，焦点原本会掉到 body）
    closeOutlinePanel();
    await nextTick();
  }
  const reader = readerEl.value;
  if (!reader) return;
  if (!heading) {
    reader.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  // 目录里点到被收起的小节时，先把包含它的折叠节逐层展开再定位
  if (expandAncestors(heading)) scheduleTailSpace();
  /* 停靠位置 = sticky 顶栏实测高度（--reading-toolbar-height 由 measureLayout 量、ResizeObserver
     跟着顶栏换行重算）+ 28px 呼吸位，与 .reading-heading 的 scroll-margin-top 同一个算式 */
  const readerRect = reader.getBoundingClientRect();
  const headingY = reader.scrollTop + heading.getBoundingClientRect().top - readerRect.top;
  reader.scrollTo({
    top: Math.max(0, headingY - toolbarHeight.value - 28),
    behavior: 'smooth',
  });
}

function keepCurrentOutlineVisible() {
  const nav = outlineNavEl.value;
  const link = nav?.querySelector<HTMLElement>(`a[href="#${CSS.escape(currentHeading.value)}"]`);
  if (!nav || !link) return;
  const navRect = nav.getBoundingClientRect();
  const linkRect = link.getBoundingClientRect();
  if (linkRect.top < navRect.top) {
    nav.scrollBy({ top: linkRect.top - navRect.top, behavior: 'smooth' });
  } else if (linkRect.bottom > navRect.bottom) {
    nav.scrollBy({ top: linkRect.bottom - navRect.bottom, behavior: 'smooth' });
  }
}

/** 当前可见（未被折叠节收进去）的标题 */
function visibleHeadings(): HTMLElement[] {
  return Array.from(contentEl.value?.querySelectorAll<HTMLElement>('.reading-heading') || [])
    .filter((heading) => heading.offsetParent !== null);
}

/** 阅读进度 0–100：.reading-preview 自己就是滚动容器（scrollHeight 与 clientHeight 都取它） */
function updateReadProgress() {
  const reader = readerEl.value;
  if (!reader) return;
  const max = reader.scrollHeight - reader.clientHeight;
  // 内容不足一屏（或刚好一屏）时没有可滚区间：按 0 显示，不假装读完了
  const next = max > 8 ? Math.min(100, Math.max(0, Math.round((reader.scrollTop / max) * 100))) : 0;
  if (next !== readProgress.value) readProgress.value = next;
}

function updateCurrentHeading() {
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    updateReadProgress();
    // 被收起的小节不在视口里参与「当前标题」判定（display:none 的 rect 会退化成 0）
    const headings = visibleHeadings();
    let current = headings[0]?.id || '';
    /* 锚线必须和 scrollToHeading 同一坐标系：标题 rect 是视口坐标，而「顶栏 + 28px」是相对
       阅读容器（.reading-preview）的偏移。桌面壳标题栏 46px、手机安全区都会把阅读容器整体
       下移，只用 toolbarHeight + 28 会让刚点中的标题判成「还没到锚线」，高亮退回上一节
       （点第三层、正文停在第三层，目录却亮在第二层）。
       平滑滚动的落点会因亚像素取整比锚线多出不到 1px（实测 84.3px）：留 2px 容差，
       否则刚点中的标题会被判成「还没到」，高亮又退回上一节。 */
    const anchorOffset =
      (readerEl.value?.getBoundingClientRect().top ?? 0) + toolbarHeight.value + 28 + 2;
    for (const heading of headings) {
      if (heading.getBoundingClientRect().top <= anchorOffset) current = heading.id;
      else break;
    }
    if (currentHeading.value !== current) {
      currentHeading.value = current;
      requestAnimationFrame(keepCurrentOutlineVisible);
    }
  });
}

function measureLayout() {
  toolbarHeight.value = Math.ceil(toolbarEl.value?.getBoundingClientRect().height || 56);
  /* 可视高度取阅读容器自己的 clientHeight：.reading-preview 才是滚动容器，它比整个视口小
   * （手机档为底部导航让出 64px），拿 100dvh / window.innerHeight 会把目录列的 max-height
   * 算大、底部被系统导航栏裁掉。只有量不到容器时才兜底，并按断点扣掉那 64px */
  const measured = readerEl.value?.clientHeight || 0;
  viewportHeight.value = measured > 0
    ? measured
    : Math.max(0, window.innerHeight - (mobileMedia.matches ? BOTTOM_NAV_RESERVE : 0));
  /* 正文可用区 = 阅读栅格里正文那一列的宽度（已扣掉工具栏留白与右侧目录列），
   * --reading-width 取它的百分比；量不到（首帧）时保持 0，样式回落 100% */
  const main = mainEl.value;
  if (main) availableWidth.value = Math.round(main.clientWidth);
  /* 阅读容器自身的宽度决定目录形态（常驻列 / 顶栏浮层）：Agent 抽屉、侧栏或窗口
     都会改变它，而视口可能完全没动。先量容器，再让正文列与标题字号跟着算 */
  containerWidth.value = Math.round(readerEl.value?.clientWidth || 0);
  /* 正文列宽刚变过（跨断点、旋屏、侧栏让位）就要重算一次宽块缩放：
     列窄了表要跟着缩，列宽了要把它放回去 */
  const host = contentEl.value;
  if (host) fitWideBlocks(host);
}

function scheduleTailSpace() {
  cancelAnimationFrame(tailFrame);
  tailFrame = requestAnimationFrame(() => {
    const reader = readerEl.value;
    const lastHeading = visibleHeadings().at(-1);
    if (!reader || !lastHeading) {
      tailSpace.value = 0;
      return;
    }
    const readerRect = reader.getBoundingClientRect();
    const lastHeadingY =
      reader.scrollTop + lastHeading.getBoundingClientRect().top - readerRect.top;
    tailSpace.value = requiredReadingTailSpace({
      lastHeadingY,
      anchorOffset: toolbarHeight.value + 28,
      scrollHeightWithoutTail: reader.scrollHeight - tailSpace.value,
      viewportHeight: reader.clientHeight,
    });
  });
}

function handleLayoutChange() {
  measureLayout();
  scheduleTailSpace();
  updateReadProgress();
}

/* 跨断点换形态：形态本身已由 outlineIsPanel（按容器宽度）驱动，这里不再有媒体查询监听；
   面板开合状态在 outlineIsPanel 的 watch 里统一收起，避免「上次读过目录」被带到另一侧 */

function onCompactChange(event: MediaQueryListEvent) {
  compactToolbar.value = event.matches;
  if (!event.matches) moreOpen.value = false;
}

/* 手机档容器高度、兜底留白与正文列宽口径都跟着这一档变，重新量一次 */
function onMobileChange(event: MediaQueryListEvent) {
  narrowReader.value = event.matches;
  handleLayoutChange();
}

watch(
  () => [props.markdown, props.title, props.dark],
  () => void renderMarkdown(),
);

/* 字号、正文列宽或内容缩放变更时，重新计算宽表的外扩宽度与横向溢出提示 */
watch(
  () => [preferences.value.widthRatio, preferences.value.fontSize, contentZoomState.factor],
  () => void nextTick(handleLayoutChange),
);

/* 换页即恢复展开：按标题收放的状态只属于当前这次阅读会话 */
watch(
  () => props.pageKey,
  () => {
    if (!collapsedHeadings.value.size) return;
    collapsedHeadings.value = new Set();
    applyFoldState();
  },
);

onMounted(() => {
  void renderMarkdown();
  readerEl.value?.focus();
  // 角标是 Vditor 注入的 DOM，挂不上 Vue 指令：在正文容器上做委托式提示
  if (contentEl.value) {
    citationTooltipUnbind = bindDelegatedTooltips(contentEl.value, 'sup.cite[data-cite]', (el) => {
      const num = el.dataset.cite || '';
      return {
        title: `来源 [${num}]`,
        body: citationTitles.value.get(Number(num)) || '报告里没有这一条来源',
        meta: '点击跳到「来源与结论对照」',
      };
    });
  }
  readerEl.value?.addEventListener('scroll', updateCurrentHeading, { passive: true });
  readerEl.value?.addEventListener('scroll', onReaderScrollForFab, { passive: true });
  layoutObserver = new ResizeObserver(handleLayoutChange);
  if (readerEl.value) layoutObserver.observe(readerEl.value);
  if (toolbarEl.value) layoutObserver.observe(toolbarEl.value);
  /* 目录形态切换会改变正文列宽，但阅读容器本身宽度不变：不观察 mainEl 就会少一次重算 */
  if (mainEl.value) layoutObserver.observe(mainEl.value);
  measureLayout();
  compactMedia.addEventListener('change', onCompactChange);
  mobileMedia.addEventListener('change', onMobileChange);
  /* 安卓返回键：面板开着就吃掉这一层（关面板、返回 true），都没开就交回上层。
     只认领本组件自己的浮层，不抢别的层（后注册的先处理，见 lib/androidBack） */
  unregisterBack = registerBackHandler(() => {
    if (closeTransientPanels()) return true;
    return false;
  });
  // pointerdown 覆盖真实点击，click 兜底程序化点击（自动化/辅助工具）
  document.addEventListener('pointerdown', onDocumentPointerDown);
  document.addEventListener('click', onDocumentPointerDown);
  document.addEventListener('keydown', onDocumentKeydown);
});

onBeforeUnmount(() => {
  renderVersion++;
  cancelAnimationFrame(scrollFrame);
  cancelAnimationFrame(tailFrame);
  citationTooltipUnbind?.();
  layoutObserver?.disconnect();
  readerEl.value?.removeEventListener('scroll', updateCurrentHeading);
  readerEl.value?.removeEventListener('scroll', onReaderScrollForFab);
  if (readingFabTimer) { clearTimeout(readingFabTimer); readingFabTimer = null; }
  compactMedia.removeEventListener('change', onCompactChange);
  mobileMedia.removeEventListener('change', onMobileChange);
  unregisterBack?.();
  document.removeEventListener('pointerdown', onDocumentPointerDown);
  document.removeEventListener('click', onDocumentPointerDown);
  document.removeEventListener('keydown', onDocumentKeydown);
});
</script>

<style scoped>
.reading-preview {
  --reading-width: 780px;
  --reading-font-size: 16px;
  --reading-line-height: 1.8;
  --reading-toolbar-height: 56px;
  --reading-anchor-offset: 84px;
  /* 目录列的高度基准。真实值由 measureLayout() 量 .reading-preview 的 clientHeight 写进内联样式；
     这里的兜底不写 100dvh —— 那是整个视口，比阅读容器高（手机档还给底部导航让出 64px），
     照它算 max-height 只会把目录列算大、底部被裁；100% 在本容器里解析不出具体高度时等于不限高，
     宁可不限高也不能裁掉目录（首帧就会被脚本量到的值覆盖） */
  --reading-viewport-height: 100%;
  position: absolute;
  inset: 0;
  z-index: 20;
  overflow-y: auto;
  background: var(--bg);
  color: var(--text);
}
.reading-toolbar {
  position: sticky;
  top: 0;
  z-index: 5;
  min-height: 56px;
  display: flex;
  /* 容器窄时换行，不要把「返回编辑」压成一列字：视口可能没变（Agent 抽屉只挤正文列） */
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 9px 18px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 94%, transparent);
  backdrop-filter: blur(12px);
}
/* 手机档顶部阅读进度细线：贴在吸顶工具栏的下沿（sticky 元素是绝对定位的包含块，
   滚动时跟着工具栏一起停住），2px、强调色；桌面档不渲染这条线，样式不参与桌面布局 */
.reading-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  overflow: hidden;
  background: var(--border);
  pointer-events: none;
}
.reading-progress i {
  display: block;
  height: 100%;
  width: 0;
  background: var(--accent);
  transition: width 80ms linear;
}
/* 只作用于步进按钮本身：用直接子选择器，避免样式漏进字号下拉里的 option 按钮 */
.reading-tool,
.font-stepper > button,
.width-segment button {
  min-height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  color: var(--text-secondary);
}
.reading-tool {
  /* 折行时按钮保持原宽：被压缩会先折自己的标签，看起来比折行更糟 */
  flex: none;
  padding: 0 10px;
}
.reading-tool:hover,
.reading-tool[aria-pressed="true"] {
  border-color: var(--control-border);
  background: var(--control-bg-hover);
  color: var(--text);
}
.reading-tool:active {
  background: var(--control-bg-pressed);
}
/* 独立模式切换主按钮（阅读 → 编辑）：高对比实心胶囊 + 分隔线独立成区，
   与编辑态顶栏最左「阅读模式」同位同形，桌面与移动端均一眼可辨 */
.reading-tool.back {
  padding: 0 13px;
  gap: 6px;
  border-color: transparent;
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--font-sm);
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
  transition: background-color var(--motion-fast) var(--ease-standard),
    transform var(--motion-fast) var(--ease-enter);
}
.reading-tool.back:hover {
  border-color: transparent;
  background: var(--action-solid-hover);
  color: var(--on-action-solid);
  transform: translateY(-0.5px);
}
.reading-tool.back:active {
  background: var(--action-solid-pressed);
  color: var(--on-action-solid);
  transform: scale(var(--press-scale));
}
.reading-mode-sep {
  flex: none;
  width: 1px;
  height: 18px;
  background: var(--border);
}
/* 双链跳转后的返回入口：跟随工具栏，与「返回编辑」区分开图标与文案 */
.back-page {
  border-color: var(--control-border);
  background: var(--control-bg);
  color: var(--text);
  font-weight: 600;
}
.back-page:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
/* 本页目录一级开关：图标+「目录」。开启态不再用灰底（全站唯一一处），
   改成和「导出」展开态同一套 accent-soft —— 两者都是「开 / 关」语义 */
.outline-tool {
  padding: 0 11px;
  font-weight: 600;
}
.outline-tool[aria-pressed="true"]:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent) 32%, transparent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.outline-tool[aria-pressed="true"]:not(:disabled):hover {
  border-color: color-mix(in srgb, var(--accent) 46%, transparent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.outline-tool-label {
  font-size: var(--font-sm);
  letter-spacing: 0.02em;
}
/* 导出一级入口：和 A−/16px/100% 同一套白底控件（发丝描边 + 底缘加深），
   字号/字重对齐「目录」；展开时强调色、caret 翻转。 */
.export-tool :deep(.export-control) {
  /* 触发钮在子组件内部，拿不到本组件的 scoped .reading-tool 规则，底座要在这里补全 */
  min-height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 11px;
  border: 1px solid var(--control-border);
  border-bottom-color: var(--control-border-strong);
  border-radius: var(--radius-control);
  background: var(--control-bg);
  color: var(--text);
  font-size: var(--font-sm);
  font-weight: 600;
  letter-spacing: 0.02em;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.export-tool :deep(.export-control > svg:first-child) {
  color: var(--text-secondary);
}
.export-tool :deep(.export-control > svg:last-child) {
  margin-left: 1px;
  color: var(--text-faint);
  transition: transform 0.16s ease, color 0.14s ease;
}
.export-tool :deep(.export-control:hover) {
  border-color: var(--control-border-strong);
  background: var(--control-bg-hover);
  color: var(--text);
}
.export-tool :deep(.export-control:hover > svg:first-child) {
  color: var(--text);
}
.export-tool :deep(.export-control:active) {
  background: var(--control-bg-pressed);
}
.export-tool :deep(.export-control[aria-expanded="true"]) {
  border-color: color-mix(in srgb, var(--accent) 46%, transparent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.export-tool :deep(.export-control[aria-expanded="true"] > svg) {
  color: var(--accent-text);
}
.export-tool :deep(.export-control[aria-expanded="true"] > svg:last-child) {
  transform: rotate(180deg);
}
.export-tool :deep(.export-control:disabled) {
  opacity: 0.55;
  cursor: default;
}
.export-tool :deep(.export-control:disabled:hover) {
  border-color: var(--control-border);
  border-bottom-color: var(--control-border-strong);
  background: var(--control-bg);
  color: var(--text);
}
/* 「显示」触发钮在桌面是图标+tooltip；手机档它落在设置面板里、触屏又没有 tooltip，
   所以窄屏/触屏下补一行可见文案（见文末的触屏块） */
.display-tool-label { display: none; }
/* 手机档顶栏的「更多」：低频设置整组收进浮层（只在 ≤640px 渲染，见模板 v-if） */
.more-tool {
  gap: 6px;
  font-weight: 600;
}
.more-label {
  font-size: var(--font-sm);
  letter-spacing: 0.02em;
}
/* 本页没有小标题时按钮留在原位（不闪不跳），只把它标成不可用 */
.reading-tool:disabled {
  color: var(--text-faint);
  opacity: 0.45;
  cursor: not-allowed;
}
.reading-tool:disabled:hover {
  border-color: transparent;
  background: transparent;
  color: var(--text-faint);
}
.font-stepper > button:hover,
.width-segment button:hover:not([aria-pressed="true"]) {
  background: var(--control-bg-hover);
  color: var(--text);
}
.reading-settings {
  display: flex;
  align-items: center;
  gap: 8px;
}
.font-stepper,
.width-picker {
  min-height: 34px;
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--control-border);
  border-bottom-color: var(--control-border-strong);
  border-radius: var(--radius-control);
  background: var(--control-bg);
  overflow: hidden;
}
/* 字号下拉要溢出到工具栏下方，不能被组容器的圆角裁剪 */
.font-stepper { overflow: visible; }
.font-stepper > button {
  width: 32px;
  border-radius: 0;
}
.font-stepper > button:first-child { border-radius: var(--radius-control) 0 0 var(--radius-control); }
.font-stepper > button:last-child { border-radius: 0 var(--radius-control) var(--radius-control) 0; }
.font-stepper > button:disabled {
  color: var(--text-faint);
  opacity: 0.45;
  cursor: not-allowed;
}
.font-stepper > button:disabled:hover {
  background: transparent;
  color: var(--text-faint);
}
/* 字号触发器 + 下拉面板：41 档一列可滚动，当前档位高亮 */
.font-picker {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.font-size-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 62px;
  min-height: 32px;
  padding: 0 6px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.font-size-trigger:hover,
.font-size-trigger[aria-expanded="true"] {
  background: var(--control-bg-hover);
  color: var(--text);
}
.font-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 50%;
  z-index: 20;
  width: 76px;
  max-height: 264px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 5px;
  transform: translateX(-50%);
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  box-shadow: var(--shadow);
}
.font-menu-item {
  display: block;
  width: 100%;
  padding: 5px 6px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
  text-align: center;
  cursor: pointer;
}
.font-menu-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.font-menu-item.active {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}
/* 正文宽度触发器 + 百分比菜单：按「可用区百分比」选档（默认 70%） */
.width-picker {
  position: relative;
  display: inline-flex;
  overflow: visible;
}
.width-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 58px;
  min-height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.width-trigger:hover,
.width-trigger[aria-expanded="true"] {
  background: var(--control-bg-hover);
  color: var(--text);
}
.width-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 50%;
  z-index: 20;
  width: 84px;
  padding: 5px;
  transform: translateX(-50%);
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  box-shadow: var(--shadow);
}
.width-menu button {
  display: block;
  width: 100%;
  padding: 5px 6px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
  text-align: center;
  cursor: pointer;
}
.width-menu button:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.width-menu button.active {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}
/* 「显示」菜单：触发钮 + 浮层（行距分段 + 两个勾选项） */
.display-wrap {
  position: relative;
  display: inline-flex;
}
.display-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 20;
  width: 176px;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  box-shadow: var(--shadow);
}
.display-menu-label {
  padding: 4px 8px 2px;
  font-size: var(--fs-caption);
  font-weight: 600;
  color: var(--text-faint);
  letter-spacing: 0.04em;
}
.display-menu-seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-control);
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  margin: 2px 4px 4px;
}
.display-menu-seg button {
  flex: 1;
  padding: 4px 0;
  border: 0;
  border-radius: calc(var(--radius-control) - 2px);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  cursor: pointer;
}
.display-menu-seg button:hover { color: var(--text); }
.display-menu-seg button.active {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}
.display-menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--border);
}
.display-menu > button {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-sm);
  cursor: pointer;
  text-align: left;
}
.display-menu > button:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }
.display-menu > button:disabled { opacity: 0.45; cursor: not-allowed; }
.display-menu .check {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 4px;
  border: 1px solid var(--control-border-strong);
  background: var(--control-bg);
  position: relative;
}
.display-menu .check.on {
  background: var(--accent);
  border-color: var(--accent);
}
.display-menu .check.on::after {
  content: '';
  position: absolute;
  left: 4px;
  top: 1px;
  width: 4px;
  height: 8px;
  border: solid #fff;
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.reading-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 220px;
  gap: 34px;
  align-items: start;
  /* 左右留白随容器收放：固定 38px 在 350px 容器里要吃掉近 20% 宽度 */
  padding: 34px clamp(16px, 4%, 38px) 70px;
}
.reading-tail-space {
  min-height: 0;
  pointer-events: none;
}
/* 目录收进顶栏浮层（容器不够宽）或没有目录时，栅格只剩正文一列 */
.outline-panel .reading-grid,
.outline-hidden .reading-grid { grid-template-columns: minmax(0, 1fr); }
.outline-hidden .reading-outline { display: none; }
.reading-main { min-width: 0; }
.reading-article {
  /* 正文列视觉宽度严格按用户设置的文字占比（--reading-width）恒定不变，仅等比缩放列内内容 */
  width: min(100%, calc(var(--reading-width) / var(--content-zoom, 1)));
  margin-inline: auto;
  zoom: var(--content-zoom, 1);
}
.reading-article {
  font-size: var(--reading-font-size);
  line-height: var(--reading-line-height);
  overflow-wrap: anywhere;
}
.reading-document-head {
  margin-bottom: 34px;
  padding-bottom: 22px;
  border-bottom: 1px solid var(--border);
}
.reading-document-head h1 {
  margin: 0 0 12px;
  /* 字号由脚本按「正文列宽」写成 --reading-title-size（22–38px）；还没量到时用视口兜底 */
  font-size: var(--reading-title-size, clamp(28px, 4vw, 38px));
  line-height: 1.28;
  letter-spacing: 0;
  /* 两行时均分，避免第二行只剩一个字 */
  text-wrap: balance;
}
.reading-document-date { display: block; margin-bottom: 10px; color: var(--text-secondary); font-size: var(--font-md); font-variant-numeric: tabular-nums; }
.reading-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 9px;
  color: var(--text-faint);
  font-size: var(--fs-small);
}
.reading-type {
  color: var(--accent-text);
  font-weight: 650;
}
.reading-meta-sep {
  color: var(--text-faint);
  opacity: 0.7;
}
.reading-tag {
  padding: 2px 8px;
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
  color: var(--text-secondary);
}
/* 状态行：一行细字 + 细边框，压在文档头下面，不抢正文（默认调用方不传就没有） */
.reading-status {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: var(--lh-ui);
}
/* 失败态由调用方在槽内容上加 class（这里用 :deep 是为了能命中槽里的元素） */
.reading-status :deep(.failed) {
  color: var(--danger);
}
.reading-content {
  min-height: 240px;
  color: var(--text);
  font-size: inherit;
  line-height: inherit;
  /* Vditor 默认 .vditor-reset 带 overflow:auto，会裁掉桌面宽表向两侧留白对称外扩的负边距；
     代码/表格/公式各自已有独立横滚容器，这里在桌面端放开溢出让宽表能利用左右空白 */
  overflow: visible;
  /* 折叠箭头要落在标题左侧的空槽里，而 .vditor-reset 自带 overflow:auto 会把负边距
   * 溢出的内容裁掉：这里把内容盒向左扩 22px 并用等宽 padding 抵消，
   * 箭头落在 padding 区内（不被裁剪、可点击），标题文字仍与正文左对齐 */
  margin-left: -22px;
  padding-left: 22px;
}
.reading-content[aria-busy="true"] { opacity: 0.65; }
/* 正文首个块去掉上外边距：实体页删掉与标题重复的 H1 后，「## 当前理解」的
 * 2.3em 上边距会与文档头的 34px 下边距叠加成 ~90px 空行 */
.reading-content :deep(> :first-child) { margin-top: 0; }
.reading-content :deep(h1) { font-size: 1.75em; }
.reading-content :deep(h2),
.reading-content :deep(h3),
.reading-content :deep(h4) {
  position: relative;
  color: var(--text);
  letter-spacing: 0;
}
.reading-content :deep(.reading-heading) {
  display: flex;
  align-items: center;
  gap: 4px;
  scroll-margin-top: var(--reading-anchor-offset);
}
/* 折叠箭头：桌面落在标题左侧空槽里（标题文字仍与正文左对齐），窄屏改为内联避免出屏 */
.reading-content :deep(.reading-fold) {
  order: -1;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-left: -22px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}
.reading-content :deep(.reading-fold:hover) {
  background: var(--control-bg-hover);
  color: var(--accent-text);
}
.reading-content :deep(.reading-fold svg) {
  transition: transform 140ms ease;
}
.reading-content :deep(.reading-collapsed > .reading-fold svg) {
  transform: rotate(-90deg);
}
/* 收起的块整体隐藏；标题本身保留，方便再点开 */
.reading-content :deep(.reading-folded) { display: none; }
.reading-content :deep(.reading-collapsed) { color: var(--text-secondary); }
.reading-content :deep(h2) {
  margin: 2.3em 0 0.8em;
  padding-bottom: 0.35em;
  border-bottom: 1px solid var(--border);
  font-size: 1.52em;
  line-height: 1.38;
}
.reading-content :deep(h3) {
  margin: 1.85em 0 0.65em;
  font-size: 1.22em;
  line-height: 1.45;
}
.reading-content :deep(h4) {
  margin: 1.55em 0 0.55em;
  color: var(--text-secondary);
  font-size: 1em;
  line-height: var(--lh-ui);
}
.numbered-headings .reading-content :deep(.reading-heading.reading-numbered::before) {
  content: attr(data-reading-number);
  margin-right: 0.5em;
  color: var(--accent-text);
  font-variant-numeric: tabular-nums;
}
.reading-content :deep(p) { margin: 0 0 1.05em; }
.reading-content :deep(a.reading-wikilink) {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent-text);
  text-decoration: none;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}
/* 报告引用角标：可点回「来源与结论对照」，所以指针与键盘焦点都留可见反馈。
   0.72em 在手机上只有约 10px 热区，padding 撑开、负 margin 抵消布局外扩 */
.reading-content :deep(sup.cite) {
  color: var(--accent-text);
  font-size: 0.72em;
  font-weight: 600;
  padding: 3px 4px;
  margin: -3px -3px;
  border-radius: 3px;
  cursor: pointer;
}
.reading-content :deep(sup.cite:hover) { background: var(--accent-soft); }
.reading-content :deep(sup.cite:focus-visible) { outline: 2px solid var(--accent); outline-offset: 1px; }
/* 落到来源章那一条时的短暂高亮；动画结束自己回落，不靠 JS 记状态 */
.reading-content :deep(li.cite-hot),
.reading-content :deep(p.cite-hot) { animation: cite-flash var(--motion-flash) var(--ease-standard); border-radius: 6px; }
@keyframes cite-flash {
  from { background: var(--accent-soft); box-shadow: 0 0 0 4px var(--accent-soft); }
  to { background: transparent; box-shadow: 0 0 0 4px transparent; }
}
.reading-content :deep(blockquote) {
  margin: 1.3em 0;
  padding: 12px 16px;
  border: 0;
  border-radius: 10px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
}
/* 出处块：默认只占一行；发丝线上下夹住，点开露出字段表（无底色色条） */
.reading-content :deep(.cite-fold) {
  margin: 1.15em 0 1.6em;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}
.reading-content :deep(.cite-summary) {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 44px;
  padding: 8px 2px;
  list-style: none;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: var(--font-sm);
}
.reading-content :deep(.cite-summary::-webkit-details-marker) { display: none; }
.reading-content :deep(.cite-summary:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 4px;
}
.reading-content :deep(.cite-tag) {
  flex: none;
  font-size: 10.5px;
  letter-spacing: 0.2em;
  color: var(--text-faint);
}
.reading-content :deep(.cite-title) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.reading-content :deep(.cite-meta) {
  flex: none;
  font-size: var(--fs-small);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.reading-content :deep(.cite-chevron) {
  flex: none;
  display: inline-flex;
  margin-left: auto;
  color: var(--text-faint);
  transition: transform 0.18s ease;
}
.reading-content :deep(.cite-fold[open] .cite-chevron) { transform: rotate(180deg); }
.reading-content :deep(.cite-body) { padding: 1px 2px 13px; }
.reading-content :deep(.cite-dl) {
  display: grid;
  margin: 0;
  row-gap: 7px;
}
.reading-content :deep(.cite-row) {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  column-gap: 16px;
  align-items: baseline;
}
.reading-content :deep(.cite-row dt) {
  font-size: var(--fs-small);
  line-height: 1.75;
  color: var(--text-faint);
}
.reading-content :deep(.cite-row dd) {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
.reading-content :deep(ul),
.reading-content :deep(ol) {
  margin: 0.75em 0 1.2em;
  padding-left: 1.65em;
}
.reading-content :deep(li) {
  margin: 0.35em 0;
  padding-left: 0.18em;
}
.reading-content :deep(li::marker) {
  color: var(--accent-text);
  font-weight: 650;
}
.reading-content :deep(pre) {
  margin: 1.25em 0;
  padding: 18px 20px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
  overflow-x: auto;
}
.reading-content :deep(code) {
  border-radius: var(--radius-control);
  padding: 0.15em 0.38em;
  background: var(--bg-tertiary);
  color: var(--accent-text);
  font-family: 'Cascadia Code', 'SFMono-Regular', Consolas, monospace;
  font-size: 0.86em;
}
/* 代码块里的代码：vditor 的 .vditor-reset code:not(.hljs) 是三个类，优先级高于
   .reading-content pre code（两个类），不压回去就把代码块内容画成行内代码那样的小胶囊
   （灰底 + 内边距），外面再套一层卡片就是「白卡片里套灰块」。这里补上 .vditor-reset
   一起提优先级，并把横向滚动交给卡片本身：内层 code 不再自带滚动条，也不再折行 */
.reading-content :deep(pre code),
.reading-content.vditor-reset :deep(pre code) {
  display: block;
  width: max-content;
  min-width: 100%;
  padding: 0;
  overflow: visible;
  white-space: pre;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font-size: 0.86em;
  line-height: var(--lh-body);
}
/* 表格描边只留「顶一条、底一条」：容器只画顶边，底边交给末行单元格的下边框
   （th/td 本来就有 1px 下边框，见下）。原先容器再画一条 border-bottom，加上 Vditor
   给 table 的 margin-bottom，就是用户报的「末行线下面隔一截又一条线」的底部双线。 */
.reading-content :deep(.reading-table-block) {
  position: relative;
  margin: 1.25em 0;
}
.reading-content :deep(.reading-table-block.is-wide) {
  width: calc(100% + var(--rt-bleed, 0px) * 2);
  margin-left: calc(var(--rt-bleed, 0px) * -1);
}
.reading-content :deep(.reading-table-block::before),
.reading-content :deep(.reading-table-block::after) {
  content: '';
  position: absolute;
  top: 1px;
  bottom: 1px;
  width: 26px;
  pointer-events: none;
  opacity: 0;
  transition: opacity var(--motion-fast) var(--ease-standard);
  z-index: 1;
}
.reading-content :deep(.reading-table-block::before) {
  left: 0;
  background: linear-gradient(to right, var(--bg), transparent);
}
.reading-content :deep(.reading-table-block::after) {
  right: 0;
  background: linear-gradient(to left, var(--bg), transparent);
}
.reading-content :deep(.reading-table-block.has-scroll-left::before),
.reading-content :deep(.reading-table-block.has-scroll-right::after) {
  opacity: 1;
}
.reading-content :deep(.reading-table-actions) {
  position: absolute;
  top: -12px;
  right: 6px;
  z-index: 2;
  display: inline-flex;
  gap: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--motion-fast) var(--ease-standard);
}
.reading-content :deep(.reading-table-block:hover .reading-table-actions),
.reading-content :deep(.reading-table-block:focus-within .reading-table-actions),
.reading-content :deep(.reading-table-block.is-scrollable .reading-table-actions) {
  opacity: 1;
  pointer-events: auto;
}
.reading-content :deep(.reading-table-btn) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--shadow-raised);
  transition: color var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard),
    background var(--motion-fast) var(--ease-standard);
}
.reading-content :deep(.reading-table-btn:hover) {
  color: var(--text);
  border-color: var(--border-strong);
  background: var(--bg-secondary);
}
.reading-content :deep(.reading-table-scroll) {
  margin: 0;
  overflow-x: auto;
  border-top: 1px solid var(--border);
}
.reading-content :deep(table) {
  display: table;
  width: 100%;
  /* Vditor 的 .vditor-reset table 自带 margin-bottom（16px）：会把末行线与容器底边
     隔出一条空白带，也让「末行 td 作底边」落不到表格底部，这里归零 */
  margin: 0;
  /* 桌面档的正文列 780px，620px 是「一行七八列还能读」的下限；低于它的列宽由
     fitWideBlocks() 按比例缩放整表（见脚本注释），不再让表格溢出后被裁掉 */
  min-width: min(620px, 100%);
  border-collapse: collapse;
  word-break: normal;
  font-size: 0.92em;
  line-height: 1.55;
}
.reading-content :deep(th),
.reading-content :deep(td) {
  padding: 9px 12px;
  border: 0;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
  white-space: normal;
  overflow-wrap: anywhere;
}
.reading-content :deep(th) {
  background: var(--bg-secondary);
  font-weight: 650;
}
.reading-content :deep(tbody tr:hover td) {
  background: color-mix(in srgb, var(--bg-secondary) 55%, transparent);
}
@media (min-width: 769px) {
  .reading-content :deep(th.rt-th-nowrap),
  .reading-content :deep(.rt-cell-nowrap) {
    white-space: nowrap;
  }
  .reading-content :deep(.rt-col-medium),
  .reading-content :deep(.rt-col-wide) {
    min-width: var(--rt-col-min, auto);
  }
}
/* 表格底边由末行单元格的下边框收口（th/td 已有 1px border-bottom，这里显式点名末行，
   避免以后表格 reset 顺手抹掉它时整条底边消失） */
.reading-content :deep(.reading-table-scroll tr:last-child > td) {
  border-bottom: 1px solid var(--border);
}
.reading-content :deep(img) {
  display: block;
  /* 保持文字占比列宽不变的同时，以 100% 基准列宽封顶，使全宽大图在缩小时也能同步等比缩小 */
  max-width: min(100%, var(--reading-width));
  height: auto;
  margin-inline: auto;
  border-radius: var(--radius);
}
.reading-content :deep(figure) { margin: 1.4em 0; }
.reading-content :deep(figcaption) {
  margin-top: 8px;
  color: var(--text-faint);
  font-size: var(--fs-small);
  text-align: center;
}
.reading-content :deep(.katex-display),
.reading-content :deep(div.language-math) {
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
}
.reading-content :deep(div.language-math) {
  margin: 1.15em 0;
}
.reading-content :deep(.katex-display) {
  margin: 0.25em 0;
  padding: 0.2em 0;
}
.reading-content :deep(svg) {
  max-width: 100%;
  height: auto;
}
/* KaTeX 用 <svg> 画根号（\sqrt）、大括号与伸缩箭头，依赖 katex.min.css 的 height: inherit 与
   无上限宽度（根号 svg 宽达 400em）；上方给通用插图/图表的 svg 约束会把根号压成高度 0 而消失，
   这里还原给 KaTeX */
.reading-content :deep(.katex svg) {
  max-width: none;
  height: inherit;
}
.reading-outline {
  position: sticky;
  top: calc(var(--reading-toolbar-height) + 22px);
  max-height: calc(var(--reading-viewport-height) - var(--reading-toolbar-height) - 44px);
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 6px 0 0 18px;
  border-left: 1px solid var(--border);
}
.reading-outline h2 {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 10px;
  color: var(--text-secondary);
  font-size: var(--fs-small);
}
.reading-outline nav {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.reading-outline a {
  padding: 5px 8px;
  border-left: 2px solid transparent;
  color: var(--text-faint);
  font-size: var(--fs-small);
  line-height: 1.45;
  text-decoration: none;
}
.reading-outline a[data-level="3"] { padding-left: 18px; }
.reading-outline a[data-level="4"] { padding-left: 30px; }
.reading-outline a:hover,
.reading-outline a.current {
  border-left-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
/* ---------- 底部悬浮胶囊：字数 / 阅读时长 + 本页关联入口 ----------
   sticky 贴可视区底部（见模板注释）；与编辑视图 .statusbar 同一套毛玻璃语言，
   留白也同一套来源：正文区（.content）已经让开系统手势条，这里桌面 12px、
   手机档换 --statusbar-gap（8px），安全区不再加第二次 */
.reading-statusbar {
  position: sticky;
  bottom: 12px;
  z-index: 6;
  display: flex;
  align-items: center;
  gap: 12px;
  width: fit-content;
  max-width: calc(100% - 36px);
  height: 30px;
  /* 与 bottom 同值：滚到文末时胶囊停在文档流末端，不会因为多留白而往上跳一格 */
  margin: 0 18px 12px;
  padding: 0 6px 0 12px;
  border: 1px solid var(--border);
  border-radius: 15px;
  background: var(--glass-bg);
  -webkit-backdrop-filter: var(--glass-blur);
  backdrop-filter: var(--glass-blur);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 6px 18px rgba(0, 0, 0, 0.08);
  color: var(--text-faint);
  font-size: 11.5px;
}
.reading-stat { white-space: nowrap; }
.reading-rel {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 12px;
  padding: 2px 7px;
  border: 0;
  border-radius: 12px;
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.reading-rel:hover { background: var(--bg-hover); color: var(--accent-text); }
.reading-rel[aria-expanded="true"] { background: var(--accent-soft); color: var(--accent-text); }
.reading-rel-count {
  min-width: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.reading-rel[aria-expanded="true"] .reading-rel-count {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent-text);
}
/* ---------- ≤1024px：目录改成贴屏幕底部的浮层面板（照 RelatedMenu 那套面板语言） ----------
   旧的「摊在正文流最顶部」形态有两个毛病：正文中部点顶栏「目录」时目录渲染在屏幕外上方，
   看着像点了没反应；点条目跳转时收起目录又会抽走一整块布局，落点偏移约等于目录高度。
   浮层不参与正文流，两个问题一起消失；开合只属于本次阅读，不写偏好。
   注意 Teleport 到 body 之后不再继承 .reading-preview 上的 --reading-* 局部变量
   （全局变量在 :root 上，照常可用），面板尺寸一律用视口单位与全局变量 */
.outline-slot { display: contents; }
.outline-sheet {
  position: fixed;
  inset: 0;
  z-index: var(--z-popup);
  display: none;
  align-items: flex-end;
}
.outline-sheet-open { display: flex; }
.outline-mask,
.settings-mask {
  position: absolute;
  inset: 0;
  background: rgba(15, 15, 15, 0.26);
}
.outline-sheet .reading-outline {
  position: relative;
  /* 基准样式里的 sticky top 对 relative 仍然生效，必须显式清掉（值里的局部变量已失效） */
  top: auto;
  width: 100%;
  max-height: 62vh;
  padding: 0 6px calc(var(--statusbar-gap) + var(--safe-bottom));
  border: 0;
  border-top: 1px solid var(--border);
  /* 与编辑器「插入」面板同一套底部面板语言：22px 顶圆角 */
  border-radius: 22px 22px 0 0;
  background: var(--card-bg);
  box-shadow: 0 -10px 30px rgba(0, 0, 0, 0.16);
}
/* 抓手：提示这是一张可以点遮罩关掉的下侧弹窗 */
.outline-sheet .reading-outline::before {
  content: '';
  flex: none;
  display: block;
  width: 34px;
  height: 4px;
  margin: 8px auto 0;
  border-radius: 2px;
  background: var(--border-strong);
}
.outline-sheet .reading-outline h2 {
  margin-bottom: 0;
  padding: 4px 8px 9px 7px;
  border-bottom: 0;
  color: var(--text);
  font-size: var(--font-md);
  font-weight: 600;
}
.outline-sheet .reading-outline nav {
  display: flex;
  padding: 4px 0 6px;
}
.outline-sheet .reading-outline a,
.outline-sheet .reading-outline a[data-level="3"],
.outline-sheet .reading-outline a[data-level="4"] {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: 9px 12px;
  font-size: var(--font-md);
}
/* 面板右上角的关闭按钮（遮罩之外的第二条明确出路） */
.outline-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: auto;
  padding: 4px;
  border: 0;
  border-radius: var(--radius-control);
  background: none;
  color: var(--text-faint);
  cursor: pointer;
}
.outline-x:hover { background: var(--bg-hover); color: var(--text); }
/* 手机档目录面板：H1–H3 级别标记；第三级用缩进表达层级（桌面常驻列不渲染标记，排版不变） */
.outline-level {
  flex: none;
  width: 18px;
  color: var(--text-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.outline-sheet .reading-outline a[data-level="3"] { padding-left: 30px; }

/* ---------- ≤640px：低频设置整组进贴底面板 ----------
   Teleport 到 body 是必须的：顶栏自己有 backdrop-filter，会成为 fixed 后代的包含块 */
.settings-slot { display: contents; }
.settings-sheet {
  position: fixed;
  inset: 0;
  z-index: var(--z-popup);
  display: none;
  align-items: flex-end;
}
.settings-sheet-open { display: flex; }
.settings-sheet .reading-settings {
  position: relative;
  width: 100%;
  max-height: 62vh;
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  overflow-y: auto;
  padding: 0 14px calc(var(--statusbar-gap) + var(--safe-bottom));
  border-top: 1px solid var(--border);
  border-radius: 14px 14px 0 0;
  background: var(--card-bg);
  box-shadow: 0 -10px 30px rgba(0, 0, 0, 0.16);
}
.settings-sheet .reading-settings::before {
  content: '';
  flex: none;
  display: block;
  width: 34px;
  height: 4px;
  margin: 8px auto 0;
  border-radius: 2px;
  background: var(--border-strong);
}
.settings-sheet-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-bottom: 2px;
}
.settings-sheet-head h4 {
  margin: 0;
  font-size: var(--font-md);
  font-weight: 600;
}
.settings-sheet-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: auto;
  padding: 4px;
  border: 0;
  border-radius: var(--radius-control);
  background: none;
  color: var(--text-faint);
  cursor: pointer;
}
.settings-sheet-x:hover { background: var(--bg-hover); color: var(--text); }
.settings-sheet .font-stepper,
.settings-sheet .width-picker,
.settings-sheet .display-wrap { width: 100%; }
.settings-sheet .font-stepper { justify-content: center; }
.settings-sheet .width-trigger { flex: 1; }
.settings-sheet .display-wrap {
  display: flex;
  flex-direction: column;
}
/* 「显示」下拉在面板里就地铺开：可滚动容器里的绝对定位浮层会被裁在滚动区外 */
.settings-sheet .display-menu {
  position: static;
  width: 100%;
  margin-top: 6px;
  box-shadow: none;
}
/* 手机档「更多」里的导出块：与上面的字号 / 宽度 / 显示同为一组设置，用分隔线隔开 */
.reading-export-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.reading-export-label {
  padding: 0 2px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-weight: 600;
  letter-spacing: 0.04em;
}
.reading-export-actions {
  display: flex;
  gap: 8px;
}
.reading-export-actions button {
  flex: 1;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-control);
  background: var(--control-bg);
  color: var(--text);
  font-size: var(--font-md);
  font-weight: 600;
  cursor: pointer;
}
.reading-export-actions button:active { background: var(--control-bg-pressed); }
.reading-export-actions button:disabled { opacity: 0.55; cursor: default; }

@media (max-width: 1024px) {
  /* 工具栏折行现在由容器宽度驱动（基样式），这里保留窄视口这一档的同一行为，
     与 layoutBreakpoints 的 BP_WIDE 字面量对齐 */
  .reading-toolbar { flex-wrap: wrap; }
}
@media (max-width: 768px) {
  .reading-grid { padding: 24px 20px 54px; }
  /* 窄屏没有左槽：箭头改内联，标题文字右移而不是溢出到屏幕外 */
  .reading-content { margin-left: 0; padding-left: 0; overflow-x: clip; }
  .reading-content :deep(.reading-fold) { margin-left: 0; }
  .reading-content :deep(.reading-table-block.is-wide) { width: 100%; margin-left: 0; }
  /* 手机上表格列多：10×12px 的内边距在 368px 正文列里要吃掉近一半宽度。
     收紧到 7×8px，让每列多留两个字的位置（桌面档不受影响） */
  .reading-content :deep(th),
  .reading-content :deep(td) {
    padding: 7px 8px;
    /* 表格「显示不全」的真正根因：Vditor 的 .vditor-reset 给每个单元格钉了
       white-space: nowrap、给 table 钉了 word-break: keep-all，于是列的固有宽度 = 该列最长一行的
       整宽（八列合计 613px），窄屏上永远放不下——表格只能横向滚动，读者看到的是被裁掉的后几列。
       窄屏档把换行权还给浏览器：中文按字断行、长英文词按词断行，整表缩进正文宽度内。
       桌面档保持 Vditor 原样（列宽 620px 起，横向滚动是合理交互） */
    white-space: normal;
  }
  .reading-content :deep(table) {
    font-size: 0.86em;
    /* Vditor 默认 display: block（表格变成自己的滚动容器）+ keep-all，一并还原成真正的表格语义 */
    display: table;
    word-break: normal;
    /* 舒适宽度由脚本按列数写进 --reading-table-min（见 fitWideBlocks）：
       列少 → 比正文列窄，照旧 100% 铺满；列多 → 先撑到舒适宽度，再按比例缩到正文列里，整幅可见 */
    min-width: var(--reading-table-min, 0px);
  }
  /* 与编辑态 .statusbar 同一个留白来源：正文区已经为底部导航（Home.vue .bottom-nav）让出
     64px + 系统手势条，胶囊只再加 --statusbar-gap（手机档 8px）。
     安全区只在正文区算一次——这里再加一次会让胶囊比底部导航高出整整一条系统栏。
     右侧给「编辑」FAB 让出 106px：胶囊和 FAB 同处一行，不能让按钮压住字数/关联 */
  .reading-statusbar {
    bottom: var(--statusbar-gap);
    margin: 0 10px var(--statusbar-gap);
    max-width: calc(100% - 116px);
  }
  .reading-stat {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .reading-rel { flex: none; }
  /* 手机档右下「编辑」主按钮：贴右缘与安全区，落在底部导航（56px）上方，不压正文。
     正文底部留白同步加到 104px，滚到文末时最后一行不会被 FAB 盖住 */
  .reading-edit-fab {
    position: fixed;
    right: calc(16px + var(--safe-right));
    bottom: calc(68px + var(--safe-bottom));
    z-index: var(--z-popup);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 52px;
    padding: 0 18px 0 15px;
    border: 0;
    border-radius: 16px;
    background: var(--action-solid);
    color: var(--on-action-solid);
    font: inherit;
    font-size: 15px;
    font-weight: 600;
    box-shadow: var(--shadow-card);
    transition: transform var(--motion-fast) var(--ease-standard),
      opacity var(--motion-fast) var(--ease-standard),
      background var(--motion-fast) var(--ease-standard);
  }
  .reading-edit-fab.is-hidden {
    opacity: 0;
    transform: translateY(10px);
    pointer-events: none;
  }
  .reading-edit-fab:active {
    transform: scale(0.97);
    background: var(--action-solid-pressed);
  }
  .reading-grid {
    padding-bottom: 104px;
  }
}
@media (max-width: 640px) {
  /* 手机顶栏压到两行内：第一行＝返回编辑（带文案）/ 目录 / 主题 / 更多；
     第二行只有「返回上一页」存在时才出现（没有轨迹时不留空行）。低频设置整组进了「更多」浮层 */
  .reading-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px 8px;
    padding: 8px 10px;
  }
  /* 手机档的「进入编辑」延续桌面高对比实心主按钮，图标 + 清晰文字一眼可辨 */
  .back {
    order: 1;
    width: auto;
    padding: 0 12px;
    border-color: transparent;
    background: var(--action-solid);
    color: var(--on-action-solid);
    font-weight: 600;
  }
  .reading-mode-sep { display: none; }
  .outline-tool { order: 2; padding: 0 12px; }
  .theme-tool {
    order: 3;
    width: 36px;
    padding: 0;
  }
  /* 导出排在主题之后、「更多」之前：第一行依次是 返回编辑 / 目录 / 主题 / 导出 / 更多 */
  .export-tool { order: 4; }
  .more-tool { order: 4; margin-left: auto; padding: 0 12px; }
  /* 返回入口外面包着悬停下拉容器：让它独占第二行，里面的按钮撑满整行 */
  .reading-toolbar :deep(.back-trail) {
    order: 5;
    flex: 1 1 100%;
    display: flex;
  }
  .reading-toolbar :deep(.back-trail) .back-page {
    width: 100%;
    justify-content: center;
  }
  .display-tool-label { display: inline; }
  /* 底部留白同时给「编辑」FAB 让位（与 ≤768 档同一口径，后面这条会覆盖上面的值） */
  .reading-grid { padding: 20px 16px 104px; }
  /* 窄屏折叠行只留「出处 + 标题」：日期/时长在展开后的会议时间里，不挤标题 */
  .reading-content :deep(.cite-meta) { display: none; }
}

/* 触屏（无 hover、指针粗）：本组件原有热区只有 22–34px，手机上点不准。
   顶栏按钮的视觉尺寸不能动——顶栏每高一行就吃一行正文，所以只用 ::after 向外扩命中区
   （视觉不变，命中区到 44px）；面板与清单里的行没有顶栏那种高度约束，直接给 44px 行高。
   触屏上 tooltip 一律不显示（directives/tooltip.ts 对 hover:none 直接短路），
   所以纯图标的按钮在这里必须有可见文案，不能只靠 tooltip 解释 */
@media (hover: none) and (pointer: coarse) {
  .reading-tool,
  .font-stepper > button,
  .font-size-trigger,
  .width-trigger { position: relative; }
  .reading-tool::after,
  .font-stepper > button::after,
  .font-size-trigger::after,
  .width-trigger::after {
    content: '';
    position: absolute;
    /* 34px 的按钮/32px 的触发器各向外 6px，都够 44px 命中区 */
    inset: -6px;
  }
  /* 折叠箭头只有 22px，且它旁边没有任何文案：同样只扩命中区，视觉仍是那个小箭头，
     收起状态照旧靠箭头旋转与整节隐藏表达 */
  .reading-content :deep(.reading-fold) { position: relative; }
  .reading-content :deep(.reading-fold)::after {
    content: '';
    position: absolute;
    inset: -11px;
  }
  .reading-outline a,
  .reading-outline a[data-level="3"],
  .reading-outline a[data-level="4"],
  .display-menu > button,
  .display-menu-seg button,
  .font-menu-item,
  .width-menu button,
  .outline-x,
  .settings-sheet-x { min-height: 44px; }
  /* 底部胶囊整条抬到 44px：里面那个「关联」入口才有真实的 44px 可点高度（30px 胶囊塞不下） */
  .reading-statusbar {
    height: auto;
    min-height: 44px;
    padding-right: 10px;
    border-radius: 22px;
  }
  .reading-rel {
    min-height: 44px;
    padding: 0 10px;
    border-radius: 22px;
  }
  /* 触屏同样看不到「显示选项」的 tooltip */
  .display-tool-label { display: inline; }
  :global(.table-modal-close) { min-width: 44px; min-height: 44px; }
}

/* ---------- 宽表全屏查看弹窗（Teleport 到 body，仅作用于自身类名） ---------- */
:global(.table-modal-backdrop) {
  position: fixed;
  inset: 0;
  z-index: var(--z-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--mask);
  backdrop-filter: blur(4px);
}
:global(.table-modal) {
  width: min(96vw, 1520px);
  max-height: min(90vh, 960px);
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-dialog);
  overflow: hidden;
  outline: none;
}
:global(.table-modal-head) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-secondary);
  flex-shrink: 0;
}
:global(.table-modal-title-wrap) {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 10px;
}
:global(.table-modal-title) {
  margin: 0;
  font-size: var(--fs-h3);
  font-weight: 650;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:global(.table-modal-meta) {
  flex-shrink: 0;
  font-size: var(--fs-caption);
  color: var(--text-faint);
}
:global(.table-modal-close) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
:global(.table-modal-close:hover) {
  background: var(--sidebar-hover);
  color: var(--text);
}
:global(.table-modal-body) {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0 20px 24px;
  color: var(--text);
  line-height: 1.6;
}
:global(.table-modal-body table) {
  display: table;
  width: 100%;
  margin: 0;
  border-collapse: collapse;
  word-break: normal;
  font-size: 0.94em;
  line-height: 1.55;
}
:global(.table-modal-body th),
:global(.table-modal-body td) {
  padding: 10px 14px;
  border: 0;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
  white-space: normal;
  overflow-wrap: anywhere;
}
:global(.table-modal-body th) {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg-secondary);
  font-weight: 650;
}
:global(.table-modal-body a) {
  color: var(--accent-text);
  text-decoration: none;
}
:global(.table-modal-body a:hover) {
  text-decoration: underline;
}
:global(.table-modal-body code) {
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 0.88em;
  padding: 0.12em 0.35em;
  border-radius: 4px;
  background: var(--bg-tertiary);
}
:global(.table-modal-body th.rt-th-nowrap),
:global(.table-modal-body .rt-cell-nowrap) {
  white-space: nowrap;
}
:global(.table-modal-body .rt-col-medium),
:global(.table-modal-body .rt-col-wide) {
  min-width: var(--rt-col-min, auto);
}
:global(.table-modal-body tbody tr:hover td) {
  background: color-mix(in srgb, var(--bg-secondary) 55%, transparent);
}
</style>
