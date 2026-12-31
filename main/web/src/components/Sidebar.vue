<template>
  <div
    class="sidebar-inner"
    :class="{ 'is-full': app.sidebarFull, 'is-inline': props.inline, 'is-phone': props.compact, 'select-mode': selectionMode }"
  >
    <header class="sidebar-header">
      <div class="sidebar-titlebar">
        <div v-if="props.tabs.length" class="sidebar-tabs" role="tablist" aria-label="侧栏内容">
          <button
            v-for="tab in props.tabs"
            :key="tab.key"
            class="sidebar-tab"
            type="button"
            role="tab"
            :aria-selected="props.activeTab === tab.key"
            :class="{ active: props.activeTab === tab.key }"
            @click="emit('select-tab', tab.key)"
          >{{ tab.label }}</button>
        </div>
        <h2 v-else>知识库</h2>
        <div class="sidebar-title-actions">
          <!-- 抽屉档（<840px）改在下方独立一行展示通道条，避免挤占标题栏 -->
          <SyncButton v-if="!drawerMode && !historyMode && !props.tabs.length" />
          <button
            v-if="!historyMode"
            class="sidebar-multi"
            :class="{ active: selectionMode }"
            type="button"
            v-tooltip="selectionMode ? '退出多选' : '批量多选'"
            :aria-label="selectionMode ? '退出多选' : '批量多选'"
            :aria-pressed="selectionMode"
            @click="toggleMultiSelect"
          >
            <Icon name="list-checks" :size="16" />
          </button>
          <button
            v-if="!historyMode"
            class="sidebar-sort"
            :class="{ 'menu-open': isSortMenuOpen(activeSortTarget) }"
            type="button"
            v-tooltip="`${activeSortHeading}排序：${activeSortLabel}`"
            :aria-label="`${activeSortHeading}排序，当前 ${activeSortLabel}`"
            aria-haspopup="menu"
            :aria-expanded="isSortMenuOpen(activeSortTarget)"
            @click="openSortMenu($event, activeSortTarget, activeSortHeading)"
          >
            <Icon name="sort" :size="16" />
          </button>
          <button
            v-if="!historyMode"
            class="sidebar-more"
            type="button"
            v-tooltip="'更多操作（上传 / 新建文件 / 导出）'"
            aria-label="更多目录操作"
            aria-haspopup="menu"
            @click="openHeaderMoreMenu($event)"
          >
            <Icon name="more" :size="16" />
          </button>
          <button v-if="!historyMode" class="sidebar-new" type="button" v-tooltip="'新建页面'" aria-label="新建页面" @click="emit('new-page')">
            <Icon name="plus" :size="16" />
          </button>
          <!-- 满窗：折叠屏 / 桌面一键切四列分栏扫描（直板手机默认已全屏，不重复出现） -->
          <button
            v-if="!props.compact && !historyMode && !props.tabs.length"
            class="sidebar-full"
            type="button"
            v-tooltip="'满窗：分栏扫描整个知识库'"
            aria-label="满窗"
            :aria-pressed="app.sidebarFull"
            @click="enterFull"
          >
            <Icon name="maximize" :size="16" />
          </button>
        </div>
      </div>

      <div v-if="drawerMode && !historyMode" class="sidebar-channel-row">
        <SyncButton variant="strip" />
      </div>

      <div v-if="!historyMode" class="search-toolbar">
        <div class="search-field">
          <Icon name="search" :size="14" class="search-icon" />
          <input v-model="filter" aria-label="搜索侧边栏" placeholder="搜索页面与资料" />
          <button
            v-if="filter"
            class="search-clear"
            type="button"
            v-tooltip="'清除搜索'"
            aria-label="清除搜索"
            @click="filter = ''"
          >
            <Icon name="x" :size="12" />
          </button>
        </div>
      </div>

      <!-- 方案 B：顶部分类单行五等分（不再折行；极窄侧栏把「原始资料」简称「资料」），消灭树状多级缩进 -->
      <div v-if="!historyMode" class="dir-tabs" role="tablist" aria-label="知识库分类">
        <button
          v-for="tab in dirTabs"
          :key="tab.key"
          class="dir-tab"
          :class="{
            active: activeCat === tab.key,
            'drop-target': tab.key === 'concept' && dragOverKey === 'concept' && canDropTo('concept'),
          }"
          type="button"
          role="tab"
          :aria-selected="activeCat === tab.key"
          :aria-label="`${tab.label}，${tab.count} 项`"
          @click="selectCategory(tab.key)"
          @contextmenu="tab.key !== 'all' && onDirectoryContextMenu($event, directoryPath(tab.key))"
          @dragover="tab.key === 'concept' && onDragOverSub($event, 'concept')"
          @dragleave="tab.key === 'concept' && onDragLeave('concept')"
          @drop.prevent="tab.key === 'concept' && onDropToType('concept')"
        >
          <span class="dir-tab-label">
            <span class="dir-tab-label-full">{{ tab.label }}</span>
            <span class="dir-tab-label-short">{{ tab.shortLabel }}</span>
          </span>
          <span class="dir-tab-count">{{ tab.count }}</span>
        </button>
      </div>
    </header>

    <slot v-if="historyMode" name="history" />

    <div
      v-else
      class="side-scroll"
      :class="{ 'files-drop': filesDropHot }"
      @dragover="onFilesDragOver"
      @dragleave="onFilesDragLeave"
      @drop.prevent="onFilesDrop"
    >
      <!-- 二级筛选胶囊：实体（人物/客户/组织/项目/其他）与原始资料（文档/对话/灵感碎片） -->
      <div v-if="activeSubPills.length" class="dir-subpills" role="group" :aria-label="`${activeCatLabel}子分类`">
        <button
          v-for="pill in activeSubPills"
          :key="pill.key"
          class="dir-subpill"
          :class="{
            active: activeSub === pill.key,
            'drop-target': activeCat === 'entity' && pill.key !== 'all' && dragOverKey === pill.key && canDropTo(pill.key),
          }"
          type="button"
          @click="activeSub = pill.key"
          @contextmenu="activeCat === 'raw' && pill.key !== 'all' && onDirectoryContextMenu($event, rawDirectoryPath(pill.key))"
          @dragover="activeCat === 'entity' && pill.key !== 'all' && onDragOverSub($event, pill.key)"
          @dragleave="activeCat === 'entity' && pill.key !== 'all' && onDragLeave(pill.key)"
          @drop.prevent="activeCat === 'entity' && pill.key !== 'all' && onDropToType(pill.key)"
        >
          <span>{{ pill.label }}</span>
          <span class="dir-subpill-count">{{ pill.count }}</span>
        </button>
        <div v-if="activeCat === 'raw'" class="dir-raw-quick">
          <button
            class="dir-quick-btn"
            type="button"
            v-tooltip="'新建 Markdown 文件（落「文档」）'"
            aria-label="新建 Markdown 文件"
            @click="createFile"
          >
            <Icon name="file-plus" :size="14" />
            <span class="dir-quick-label">新建</span>
          </button>
          <button
            class="dir-quick-btn"
            type="button"
            v-tooltip="desktopMdOnly ? '导入 Markdown 文档（落「文档」）' : '上传文件（落「文档」）'"
            :aria-label="desktopMdOnly ? '导入 Markdown 文档' : '上传文件'"
            @click="openUpload"
          >
            <Icon name="upload" :size="14" />
            <span class="dir-quick-label">{{ desktopMdOnly ? '导入' : '上传' }}</span>
          </button>
        </div>
      </div>

      <!-- 零缩进全宽目录列表 -->
      <div class="dir-list">
        <template v-for="entry in visibleFlatEntries" :key="entry.key">
          <FileRow
            v-if="entry.kind === 'file'"
            :file="entry.item"
            :active="isActiveFile(entry.item)"
            :selected="selected.has('f:' + entry.item.path)"
            :selection-mode="selectionMode"
            :section-label="entry.chipLabel"
            :section-tone="entry.chipTone === 'idea' ? 'idea' : 'raw'"
            :job="fileJob(entry.item.path)"
            :distill="ideaDistillStatus(entry.item.path)"
            :class="{ 'asset-drop-hot': !!entry.item.pageId && assetDropTarget === entry.item.pageId }"
            @dragover="onRowDragOver($event, entry.item)"
            @dragleave="onRowDragLeave($event, entry.item)"
            @drop="onRowDrop($event, entry.item)"
            @open="openFile"
            @toggle-select="toggleSelect({ id: 'f:' + $event.path })"
            @remove="removeFile"
            @context-menu="onFileContextMenu"
            @long-press="longPressFile(entry.item)"
          />
          <PageRow
            v-else
            :page="entry.item"
            :active="entry.item.id === activeId"
            :selected="selected.has('p:' + entry.item.id)"
            :selection-mode="selectionMode"
            :badge-label="entry.chipLabel"
            :badge-tone="entry.chipTone === 'idea' ? 'note' : entry.chipTone"
            :class="{ 'asset-drop-hot': assetDropTarget === entry.item.id }"
            @dragover="onRowDragOver($event, entry.item)"
            @dragleave="onRowDragLeave($event, entry.item)"
            @drop="onRowDrop($event, entry.item)"
            @open="openPage"
            @archive="archivePage"
            @unarchive="unarchivePage"
            @remove="removePage"
            @toggle-select="toggleSelect"
            @context-menu="onPageContextMenu"
            @drag-start="onDragStart"
            @drag-end="onDragEnd"
            @long-press="longPressPage(entry.item)"
          />
        </template>
        <p v-if="!visibleFlatEntries.length" class="none dir-empty">
          {{ filter ? '没有匹配内容' : '暂无内容' }}
        </p>
      </div>

      <input
        ref="uploadInput"
        type="file"
        :accept="desktopMdOnly ? '.md,.markdown' : undefined"
        multiple
        hidden
        @change="onUpload"
      />
    </div>

    <!-- AI 工作区：服务端自动生成的系统区（操作日志/索引/关系库），只读。
         默认隐藏；在 设置 → 界面与检索 → 外观 打开「显示 AI 工作区」后固定在侧栏底部，
         不随顶部分类标签切换隐藏，也不埋在长目录列表末尾。 -->
    <section v-if="app.showAiWorkspace && !historyMode" class="section ai-log-section">
      <div
        class="sec-row"
        :class="{ expanded: !collapsed.ailog }"
      >
        <button
          class="sec-toggle"
          type="button"
          :aria-expanded="!collapsed.ailog"
          v-tooltip="collapsed.ailog ? '展开 AI 工作区' : '收起 AI 工作区'"
          @click="toggle('ailog')"
          @contextmenu="onDirectoryContextMenu($event, 'AIWorks')"
        >
          <Icon name="chevron-right" :size="14" class="toggle-chevron" />
          <span class="sec-name">AI 工作区</span>
        </button>
        <span class="sec-count">{{ visibleAiLogs.length }}</span>
      </div>
      <div class="collapse" :class="{ collapsed: collapsed.ailog }">
        <div class="sec-body collapse-inner">
          <div
            v-for="p in visibleAiLogs"
            :key="p.id"
            class="page-row log-row"
            :class="{ active: p.id === activeId }"
            role="button"
            tabindex="0"
            @click="openPage(p)"
            @keydown.enter.self="openPage(p)"
            @keydown.space.self.prevent="openPage(p)"
          >
            <Icon name="report" :size="13" class="log-file-icon" />
            <span class="page-title" v-tooltip="p.title">{{ p.title }}</span>
          </div>
          <p v-if="!visibleAiLogs.length" class="none">
            {{ filter ? '没有匹配页面' : '服务端自动生成' }}
          </p>
        </div>
      </div>
    </section>

    <!-- 多选操作栏：进入多选态即出现（支持全选 / 归档 / 导出 / 删除 / 完成） -->
    <transition name="rise">
      <div v-if="selectionMode" class="batch-bar">
        <span class="batch-count">已选 {{ selected.size }} 项</span>
        <button class="batch-btn" type="button" :disabled="!visibleFlatEntries.length" @click="toggleSelectAllVisible">
          {{ allVisibleSelected ? '取消全选' : '全选' }}
        </button>
        <button class="batch-btn" type="button" :disabled="batchBusy || !selectedPageCount" @click="batchArchive">归档</button>
        <button class="batch-btn" type="button" :disabled="batchBusy || (!selectedPageCount && !selectedFileCount) || exporting" @click="exportSelected">
          {{ exporting ? '导出中…' : '导出' }}
        </button>
        <button class="batch-btn danger" type="button" :disabled="batchBusy || !selected.size" @click="batchDelete">删除</button>
        <button class="batch-btn primary-btn" type="button" @click="clearSelection">完成</button>
      </div>
    </transition>

    <!-- 排序下拉：自绘弹层，原生 select 弹层宽度不可控且文字紧贴边缘 -->
    <Teleport to="body">
      <div
        v-if="sortMenu.open"
        ref="sortMenuEl"
        class="sort-menu"
        :class="{ ready: sortMenu.ready }"
        :style="{ left: `${sortMenu.left}px`, top: `${sortMenu.top}px` }"
        role="menu"
        :aria-label="sortMenuLabel"
        @keydown="onSortMenuKeydown"
      >
        <button
          v-for="field in SIDEBAR_SORT_FIELDS"
          :key="field.key"
          class="sort-menu-item"
          type="button"
          role="menuitemradio"
          :data-value="field.key"
          :aria-checked="activeSortState.field === field.key"
          :aria-label="sortFieldAriaLabel(field)"
          @click="chooseSortField(field.key)"
        >
          <Icon
            v-if="activeSortState.field === field.key"
            name="check"
            :size="13"
            class="sort-menu-check"
          />
          <span v-else class="sort-menu-check" />
          <span class="sort-menu-text">{{ field.label }}</span>
          <span
            class="sort-menu-dir"
            :class="{ active: activeSortState.field === field.key }"
            aria-hidden="true"
          >
            <Icon
              v-if="activeSortState.field === field.key"
              :name="sidebarSortDirIcon(activeSortState.dir)"
              :size="13"
            />
          </span>
        </button>
      </div>
    </Teleport>
  </div>

  <!-- 满窗目录（V2 分栏扫描，2026-10-03）：与左边窄栏是同一份数据（typeGroups / rawGroups /
       过滤 / 排序全复用），只换排布——概念 | 实体 | 原始资料 | 归档 各占一列，列内自己滚、
       类目吸顶、长标题折两行读完。折叠有两级：列内的二级类目（人物/客户/…、文档/对话/灵感碎片）
       与窄栏共用同一份折叠状态；整片分区（列）自己收起，收起后只留列头、宽度让给其他列。
       几何（铺满正文区、图标栏保留）在 Home.vue 的 .layout.sidebar-full。
       第二根节点不需要额外类名/属性，父级 <Sidebar> 没传 attrs，不会触发属性透传告警。 -->
  <div v-if="app.sidebarFull" class="kb-panel">
    <div class="kb-head">
      <h2>知识库</h2>
      <span class="kb-hint">分栏扫描：一个分区一列，一眼扫完整个知识库</span>
      <span class="kb-head-spacer" />
      <span class="kb-hint">Esc 收回</span>
      <button
        class="icon-btn"
        type="button"
        :aria-label="fullGroupsCollapsed ? '展开全部类目' : '收起全部类目'"
        v-tooltip="fullGroupsCollapsed ? '展开全部类目' : '收起全部类目'"
        @click="toggleFullGroups"
      >
        <Icon :name="fullGroupsCollapsed ? 'unfold' : 'fold'" :size="16" />
      </button>
      <button class="icon-btn" type="button" v-tooltip="'新建页面'" aria-label="新建页面" @click="emit('new-page')">
        <Icon name="plus" :size="16" />
      </button>
      <button class="icon-btn" type="button" v-tooltip="'收回侧栏'" aria-label="收回侧栏" @click="exitFull">
        <Icon name="minimize" :size="16" />
      </button>
    </div>

    <div class="kb-toolbar">
      <div class="search-field kb-search">
        <Icon name="search" :size="14" class="search-icon" />
        <input v-model="filter" aria-label="搜索页面与资料" placeholder="搜索页面与资料" />
        <button
          v-if="filter"
          class="search-clear"
          type="button"
          v-tooltip="'清除搜索'"
          aria-label="清除搜索"
          @click="filter = ''"
        >
          <Icon name="x" :size="12" />
        </button>
      </div>
      <div class="kb-chips">
        <button
          v-for="chip in fullChips"
          :key="chip.key"
          class="kb-chip"
          :class="{ on: fullTypeFilter === chip.key }"
          type="button"
          :aria-pressed="fullTypeFilter === chip.key"
          @click="fullTypeFilter = chip.key"
        >
          {{ chip.label }}<span class="kb-chip-n">{{ chip.count }}</span>
        </button>
      </div>
      <span class="kb-head-spacer" />
      <span class="kb-hint">共 {{ fullVisibleTotal }} 篇 · 最近更新 {{ fullLatestText }}</span>
    </div>

    <div class="kb-cols" :class="{ single: fullTypeFilter !== 'all' }" :style="fullColsStyle">
      <section
        v-for="col in fullColumns"
        v-show="fullTypeFilter === 'all' || fullTypeFilter === col.key"
        :key="col.key"
        class="kb-col"
        :class="{ folded: isFullColFolded(col.key) }"
      >
        <div class="kb-col-head">
          <button
            class="kb-col-toggle"
            type="button"
            :aria-expanded="!isFullColFolded(col.key)"
            v-tooltip="isFullColFolded(col.key) ? `展开${col.label}（${col.count}）` : `收起${col.label}（${col.count}）`"
            @click="toggleFullColumn(col.key)"
            @contextmenu="onDirectoryContextMenu($event, directoryPath(col.key))"
          >
            <Icon name="chevron-right" :size="13" class="toggle-chevron" />
            <span class="kb-col-name" :class="col.badge">{{ col.label }}</span>
            <span class="kb-col-count">{{ col.count }}</span>
          </button>
          <button
            class="add-btn kb-col-sort"
            type="button"
            :class="{ 'menu-open': isSortMenuOpen(col.sortTarget) }"
            v-tooltip="`${col.label}排序：${sortLabelOrFiles(col)}`"
            :aria-label="`${col.label}排序`"
            aria-haspopup="menu"
            :aria-expanded="isSortMenuOpen(col.sortTarget)"
            @click="openSortMenu($event, col.sortTarget, col.label)"
          >
            <Icon name="sort" :size="13" />
          </button>
        </div>
        <div v-show="!isFullColFolded(col.key)" class="kb-col-body">
          <!-- 每个二级类目自成一块（.kb-group）：吸顶抬头只在自己这一块里粘，滚到下一块就被顶走。
               平铺成兄弟节点时，抬头的 sticky 包含块是整列列体，会全部粘在顶上叠字
               （2026-10-04 用户报障：「人物会重叠到客户那个标题上」「副标题都看不清了」）。 -->
          <section v-for="group in col.groups" :key="group.key" class="kb-group">
            <!-- 列内二级类目：人物/客户/组织/项目/其他、文档/对话/灵感碎片。
                 折叠键与窄栏完全一致（'entity:person' / 'raw:doc'），两边是同一个开关 -->
            <button
              v-if="col.groups.length > 1"
              class="kb-sub-head"
              type="button"
              :aria-expanded="!collapsed[groupCollapseKey(col.key, group.key)]"
              v-tooltip="
                collapsed[groupCollapseKey(col.key, group.key)]
                  ? `展开${group.label}（${group.items.length}）`
                  : `收起${group.label}（${group.items.length}）`
              "
              @click="toggle(groupCollapseKey(col.key, group.key))"
              @contextmenu="onDirectoryContextMenu($event, col.key === 'raw' ? rawDirectoryPath(group.key) : directoryPath(col.key))"
            >
              <Icon name="chevron-right" :size="12" class="toggle-chevron" />
              <span class="kb-sub-name">{{ group.label }}</span>
              <span class="kb-col-count">{{ group.items.length }}</span>
            </button>
            <template v-if="!collapsed[groupCollapseKey(col.key, group.key)]">
              <button
                v-for="item in group.items"
                :key="item.id || item.path"
                class="kb-row"
                type="button"
                :class="{ active: col.key === 'raw' ? isActiveFile(item) : item.id === activeId }"
                @click="col.key === 'raw' ? openFile(item) : openPage(item)"
                @contextmenu.prevent="col.key === 'raw' ? onFileContextMenu({ x: $event.clientX, y: $event.clientY, file: item }) : onPageContextMenu({ x: $event.clientX, y: $event.clientY, page: item })"
              >
                <span class="kb-row-title" v-tooltip.auto="fullItemTitle(col, item)">
                  {{ fullItemTitle(col, item) }}
                </span>
                <!-- 原始资料行的状态标：与窄栏 FileRow 同一套口径（已提炼 / 提炼中 / 提取失败…） -->
                <span
                  v-if="col.key === 'raw' && fullRawMarks[item.path]"
                  class="kb-row-mark"
                  :class="fullRawMarks[item.path].tone"
                  v-tooltip="fullRawMarks[item.path].tip"
                >{{ fullRawMarks[item.path].label }}</span>
                <span class="kb-row-time">{{ relativeTimeText(item.updated_at) }}</span>
              </button>
            </template>
          </section>
          <p v-if="!col.count" class="none">{{ filter ? '没有匹配' : '暂无内容' }}</p>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { SYNC_INDEX_REFRESH_MS, useSyncStore } from '../stores/sync';
import { createThrottledReload } from '../lib/refreshThrottle';
import { createInflightGuard } from '../lib/inflight';
import { createRequestSeq } from '../lib/requestSeq';
import { confirmDialog, promptDialog } from '../lib/confirm';
import { notify } from '../lib/notify';
import { hideTooltip } from '../lib/tooltip';
import {
  openContextMenu,
  type ContextMenuItem,
} from '../lib/contextMenu';
import { openAssetDrawer } from '../lib/assetDrawer';
import { ideaDistillRowStatus } from '../lib/ideaDistill';
import { BP_EXPANDED } from '../lib/layoutBreakpoints';
import { registerBackHandler } from '../lib/androidBack';
import { documentFileTitle } from '../lib/documentTitle';
import { relativeTimeText, latestUpdatedAt } from '../lib/pageTime';
import {
  SIDEBAR_FULL_COLUMNS,
  SIDEBAR_FULL_LABELS,
  SIDEBAR_FULL_BADGES,
  sidebarFullChips,
  sidebarFullFileMark,
  sidebarFullVisibleTotal,
  type SidebarFullColumnKey,
  type SidebarFullFileMark,
} from '../lib/sidebarFull';
import {
  SIDEBAR_SORT_FIELDS,
  DEFAULT_SIDEBAR_SORT_MODE,
  parseSidebarSortMode,
  sidebarSortDirIcon,
  sidebarSortLabel,
  sortSidebarList as sortList,
  toggleSidebarSortField,
  type SidebarSortField,
  type SidebarSortFieldMeta,
  type SidebarSortMode,
} from '../lib/sidebarSort';
import Icon from './Icon.vue';
import PageRow from './PageRow.vue';
import FileRow from './FileRow.vue';
import SyncButton from './SyncButton.vue';

const route = useRoute();
const router = useRouter();
const app = useAppStore();
const sync = useSyncStore();
const emit = defineEmits(['close', 'new-page', 'select-tab']);

/**
 * inline：侧栏与正文并排的常驻形态（2026-11 折叠屏 medium 双栏）。
 * 与抽屉的区别只有一处——点条目后不收起自己：右栏一直开着才是双栏的用法。
 */
const props = withDefaults(defineProps<{
  inline?: boolean;
  compact?: boolean;
  /**
   * AI 首页的 Agent 工作台（2026-11-30）：左栏顶部出现「知识库 / 历史对话」两个页签。
   * 不传时保持原来的单一「知识库」标题，其他页面不受影响。
   */
  tabs?: Array<{ key: string; label: string }>;
  /** 当前页签 key；history 时正文由宿主通过 #history 插槽换成会话列表 */
  activeTab?: string;
}>(), {
  inline: false,
  /** compact 档（<600，手机竖屏 / 折叠屏合上）：满窗入口在手机上会让目录被底栏压住，先不出现 */
  compact: false,
  tabs: () => [],
  activeTab: 'kb',
});
const historyMode = computed(() => props.tabs.length > 0 && props.activeTab === 'history');

/**
 * 抽屉档（<840px，即 compact + medium）：侧栏是浮层，盖在正文上。手机竖屏里它几乎占满整屏，
 * 打开一个页面后不收起抽屉 = 用户看不到刚点开的正文（用户报障 2026-09-29）。
 * 2026-11 设备矩阵后与 Home.vue 的 sidebarOverlay 同一个断点（<BP_EXPANDED）：
 * ≥840（平板横屏 / 桌面）走常驻侧栏，不再当抽屉；数值取自 lib/layoutBreakpoints.ts，
 * 不在组件里再写一遍字面量。
 */
const drawerMode = ref(false);
let drawerQuery: MediaQueryList | null = null;
function onDrawerQueryChange(event: MediaQueryListEvent) {
  drawerMode.value = event.matches;
}

/**
 * 浮层抽屉下打开内容后收起自己；常驻栏（≥840px）保持展开不动。
 * medium 双栏（inline）也是「浮层档但常驻」：点条目不能让右栏消失，所以这里排除 inline。
 */
function closeDrawerIfOverlay() {
  if (drawerMode.value && !props.inline) emit('close');
}

const allPages = ref<any[]>([]);
/** 原始资料「文档」分组：原始资料/文档/ 子树 + 根目录历史资料（服务端 ?section=doc 合并返回） */
const files = ref<any[]>([]);
const filter = ref('');
/**
 * 每个分列独立排序并持久化；AI 整理日志固定按时间倒序。
 * 默认「创建时间倒序」（created-desc）：初始值由 app.sidebarSort 给出（已合并 localStorage 与服务端缓存），
 * 挂载后 app.loadUiPreferences() 再从服务端 settings 拉一次最新持久化值覆盖（跨端口/跨更新找回）。
 */
const groupSort = ref<Record<string, SidebarSortMode>>({
  concept: app.sidebarSort.concept,
  entity: app.sidebarSort.entity,
  archived: app.sidebarSort.archived,
});
const sortFiles = ref(app.sidebarSort.files);
localStorage.removeItem('sortWiki');

function sortLabel(mode: string) {
  return sidebarSortLabel(mode);
}

const sortFilesLabel = computed(() => sidebarSortLabel(sortFiles.value));

/** 排序下拉：自绘弹层。原生 select 的弹层宽度由控件决定，23px 图标触发器下文字紧贴边缘。 */
const SORT_MENU_MIN_WIDTH = 152;
const SORT_MENU_MARGIN = 8;
const sortMenuEl = ref<HTMLElement>();
let sortMenuTrigger: HTMLElement | null = null;
const sortMenu = ref({ open: false, ready: false, left: 0, top: 0, target: '', label: '列表' });

const sortMenuValue = computed(() => {
  if (sortMenu.value.target === 'files') return sortFiles.value;
  return groupSort.value[sortMenu.value.target.replace(/^group:/, '')] || DEFAULT_SIDEBAR_SORT_MODE;
});
const activeSortState = computed(() => parseSidebarSortMode(sortMenuValue.value));

function sortFieldAriaLabel(field: SidebarSortFieldMeta): string {
  if (activeSortState.value.field === field.key) {
    const cur = activeSortState.value.dir === 'asc' ? '正序' : '倒序';
    const next = activeSortState.value.dir === 'asc' ? '倒序' : '正序';
    return `${field.label}，当前${cur}，再点切换为${next}`;
  }
  return `${field.label}，默认${field.defaultDir === 'asc' ? '正序' : '倒序'}`;
}

const sortMenuLabel = computed(() => `${sortMenu.value.label}排序`);

function isSortMenuOpen(target: string) {
  return sortMenu.value.open && sortMenu.value.target === target;
}

function sortMenuItems(): HTMLButtonElement[] {
  return Array.from(sortMenuEl.value?.querySelectorAll<HTMLButtonElement>('.sort-menu-item') || []);
}

function focusSortMenuItem(value?: string) {
  const items = sortMenuItems();
  if (!items.length) return;
  const activeField = value ? parseSidebarSortMode(value).field : '';
  const current = items.find((item) => item.dataset.value === activeField);
  (current || items[0]).focus({ preventScroll: true });
}

async function openSortMenu(event: MouseEvent, target: string, label: string) {
  if (isSortMenuOpen(target)) {
    closeSortMenu();
    return;
  }
  sortMenuTrigger = event.currentTarget as HTMLElement;
  const rect = sortMenuTrigger.getBoundingClientRect();
  sortMenu.value = {
    open: true,
    ready: false,
    target,
    label,
    left: rect.right - SORT_MENU_MIN_WIDTH,
    top: rect.bottom + 4,
  };
  await nextTick();
  const menu = sortMenuEl.value;
  if (!menu) return;
  const { width, height } = menu.getBoundingClientRect();
  const maxLeft = Math.max(SORT_MENU_MARGIN, window.innerWidth - width - SORT_MENU_MARGIN);
  sortMenu.value.left = Math.min(Math.max(SORT_MENU_MARGIN, rect.right - width), maxLeft);
  sortMenu.value.top = rect.bottom + height + 4 > window.innerHeight - SORT_MENU_MARGIN
    ? Math.max(SORT_MENU_MARGIN, rect.top - height - 4)
    : rect.bottom + 4;
  sortMenu.value.ready = true;
  await nextTick();
  focusSortMenuItem(sortMenuValue.value);
}

function closeSortMenu(restoreFocus = false) {
  if (!sortMenu.value.open) return;
  sortMenu.value.open = false;
  sortMenu.value.ready = false;
  if (restoreFocus && sortMenuTrigger) {
    sortMenuTrigger.focus({ preventScroll: true });
    // 焦点回到触发器会触发 v-tooltip 的 focus 提示，选择后立即收起，避免气泡滞留在界面上
    hideTooltip(sortMenuTrigger);
  }
}

function chooseSortField(field: SidebarSortField) {
  const target = sortMenu.value.target;
  const next = toggleSidebarSortField(sortMenuValue.value, field);
  if (target === 'files') sortFiles.value = next;
  else if (target.startsWith('group:')) groupSort.value[target.slice('group:'.length)] = next;
  // 保持菜单打开，方便立即看到最右侧方向箭头变化，或再点一次直接翻转正/倒序
}

function onSortMenuKeydown(event: KeyboardEvent) {
  const items = sortMenuItems();
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === 'Escape') {
    event.preventDefault();
    closeSortMenu(true);
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    items[(current + 1 + items.length) % items.length]?.focus();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    items[(current - 1 + items.length) % items.length]?.focus();
  } else if (event.key === 'Home') {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === 'End') {
    event.preventDefault();
    items[items.length - 1]?.focus();
  } else if (event.key === 'Tab') {
    closeSortMenu();
  }
}

function onSortMenuPointerDown(event: PointerEvent) {
  if (!sortMenu.value.open) return;
  const node = event.target as Node;
  if (sortMenuEl.value?.contains(node) || sortMenuTrigger?.contains(node)) return;
  closeSortMenu();
}

/** 滚动、缩放、失焦时收起弹层，避免弹层与触发器脱节 */
function closeSortMenuOnViewportChange() {
  closeSortMenu();
}

const uploadInput = ref<HTMLInputElement>();
// Windows 桌面版导入只收 Markdown：其他格式落盘后无法作为页面提炼，拦在入口并把原因说清楚
const desktopMdOnly = Boolean((window as any).wikiDesktop);
const MD_EXTS = ['.md', '.markdown'];
const defaultCollapsed: Record<string, boolean> = {
  concept: true,
  entity: true,
  archived: true,
  files: true,
  ailog: true,
  // 原始资料的三个二级分组默认展开（与顶层分区默认收起相反：进料口要一眼看见）
  'raw:doc': false,
  'raw:chat': false,
  'raw:idea': false,
};

function loadCollapsedState() {
  try {
    const saved = JSON.parse(localStorage.getItem('sidebarCollapsed') || 'null');
    return saved && typeof saved === 'object'
      ? { ...defaultCollapsed, ...saved }
      : { ...defaultCollapsed };
  } catch {
    return { ...defaultCollapsed };
  }
}

const collapsed = ref<Record<string, boolean>>(loadCollapsedState());

/** 满窗分栏与 AI 日志区的折叠键（窄栏已改用方案 B 顶标签零缩进列表） */
const COLLAPSE_ALL_KEYS = [
  'concept', 'entity', 'archived', 'files', 'ailog',
  'raw:doc', 'raw:chat', 'raw:idea',
  'entity:person', 'entity:customer', 'entity:org', 'entity:project', 'entity:other',
];
let chatTimer: ReturnType<typeof setTimeout> | undefined;
let chatStopped = false;
/** 轻量刷新「对话」分组：外部 Agent 经 save_chat 写入后，数秒内出现新文件 */
async function refreshChats() {
  try {
    const { data } = await api.get('/api/files/list?section=chat');
    chatFiles.value = data.files;
  } catch { /* 保留上次状态 */ }
  if (!chatStopped) chatTimer = setTimeout(refreshChats, 5000);
}

/** 文件行提取进度：后台处理保持隐藏，只把当前文件自身的进度就地展示 */
function fileJob(path: string) {
  return app.fileJob(path);
}

/**
 * 灵感碎片行的提炼状态：数据源是 app.jobs（Home 外壳在轮询 /api/jobs），
 * 按 payload.path 精确匹配、取最新一条任务；映射口径全在 lib/ideaDistill.ts 的纯函数里。
 * 三个原始资料分组的行共用这一个入口——非灵感文件永远匹配不到 idea_distill 任务，不会误标。
 */
function ideaDistillStatus(path: string) {
  return ideaDistillRowStatus(path, app.jobs);
}
/** 多选状态：'p:<pageId>' 或 'f:<path>'。点击顶栏多选按钮或右键「多选」显式开启，默认不占行宽 */
const explicitSelectMode = ref(false);
const selected = ref(new Set<string>());
const selectionMode = computed(() => explicitSelectMode.value || selected.value.size > 0);
const selectedPageCount = computed(() =>
  [...selected.value].filter((key) => key.startsWith('p:')).length
);
const selectedFileCount = computed(() =>
  [...selected.value].filter((key) => key.startsWith('f:')).length
);
const exporting = ref(false);

function toggleMultiSelect() {
  if (selectionMode.value) {
    clearSelection();
  } else {
    explicitSelectMode.value = true;
  }
}

/** 单文件下载：链接直接指服务端，正文带图片的 md 会被打包成 zip（md + assets/，链接改相对路径），
 *  其余原样下载。文件名交给 Content-Disposition，所以不能加 download 属性——
 *  否则浏览器会用 .md 这个名字存下一个其实是 zip 的文件。 */
function downloadOne(filePath: string) {
  const link = document.createElement('a');
  link.href = `/api/files/download?path=${encodeURIComponent(filePath)}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** 把给定路径列表打包成 zip 下载。单文件走 /api/files/download（带图 md 由服务端打包）。
 *  name 为 zip 文件名前缀（如"原始资料"/"Wiki导出"），默认"导出"。 */
async function exportFiles(paths: string[], name?: string) {
  if (!paths.length) return;
  if (paths.length === 1) {
    downloadOne(paths[0]);
    return;
  }
  exporting.value = true;
  try {
    const res = await api.post('/api/files/export', { paths, name }, { responseType: 'blob' });
    const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const label = name || '导出';
    link.download = `${label}-${new Date().toISOString().slice(0, 10)}.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    notify.success(`已导出 ${paths.length} 个文件`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '导出失败');
  } finally {
    exporting.value = false;
  }
}

/** 批量导出选中项：同时支持文件(f:)与页面(p:)。
 *  页面选中存的是 pageId，需从 allPages 反查 path。 */
async function exportSelected() {
  const filePaths = [...selected.value].filter((k) => k.startsWith('f:')).map((k) => k.slice(2));
  const pageIds = [...selected.value].filter((k) => k.startsWith('p:')).map((k) => k.slice(2));
  const pagePaths = pageIds
    .map((id) => allPages.value.find((p) => p.id === id)?.path)
    .filter(Boolean) as string[];
  const paths = [...filePaths, ...pagePaths];
  if (!paths.length) return;
  await exportFiles(paths);
}

async function exportAllFiles() {
  // 「导出全部资料」= 原始资料三个二级分组的全部文件
  const paths = [...files.value, ...chatFiles.value, ...ideaFiles.value]
    .map((f: any) => f.path)
    .filter(Boolean);
  if (!paths.length) return;
  await exportFiles(paths, '原始资料');
}

function toggleSelect(item: any) {
  const key = String(item.id).startsWith('f:') || String(item.id).startsWith('p:')
    ? String(item.id)
    : 'p:' + item.id;
  const s = new Set(selected.value);
  if (s.has(key)) s.delete(key);
  else s.add(key);
  selected.value = s;
}

function clearSelection() {
  explicitSelectMode.value = false;
  selected.value = new Set();
}

/** 批量动作门闩：在途期间忽略重复触发（双击/回车连发不再提交两遍），busy 绑按钮 disabled。
 *  原来的顺序是「先循环发请求、全部完成才清选择」——没有闸时第二次点击会再发一整轮。 */
const batchGuard = createInflightGuard();
const batchBusy = batchGuard.busy;

/** 行内动作在途去重：同一项重复点击（右键菜单/行按钮同时触发）只放行一次 */
const rowGuard = createInflightGuard();

async function batchArchive() {
  const pageIds = [...selected.value].filter((k) => k.startsWith('p:')).map((k) => k.slice(2));
  if (!pageIds.length) return;
  await batchGuard.run('batch', async () => {
    try {
      for (const id of pageIds) {
        await api.post(`/api/pages/${id}/archive`);
      }
      clearSelection();
    } catch (error: any) {
      // 部分失败时保留选择（用户可以直接重试）；列表还是要刷新——成功的那些已经变了
      notify.error(error?.response?.data?.error || '批量归档失败');
    } finally {
      await load();
    }
  });
}

async function batchDelete() {
  const n = selected.value.size;
  const ok = await confirmDialog({
    title: '批量删除',
    message: `删除选中的 ${n} 项？（移入回收站）`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  await batchGuard.run('batch', async () => {
    try {
      for (const key of selected.value) {
        if (key.startsWith('p:')) await api.delete(`/api/pages/${key.slice(2)}`);
        else await api.delete('/api/files', { data: { path: key.slice(2) } });
      }
      clearSelection();
    } catch (error: any) {
      notify.error(error?.response?.data?.error || '批量删除失败');
    } finally {
      await load();
    }
  });
}

const TYPE_LABELS: Record<string, string> = {
  concept: '概念', person: '人物', customer: '客户', org: '组织',
  project: '项目', other: '其他',
};

/** 拖拽改归属：拖动页面行到实体子类/概念标题上，改变页面 type */
const draggedPage = ref<any | null>(null);
const dragOverKey = ref('');

function canDropTo(typeKey: string): boolean {
  return !!draggedPage.value
    && !draggedPage.value.path.startsWith('Wiki/归档/')
    && draggedPage.value.type !== typeKey;
}

function onDragStart(page: any) {
  draggedPage.value = page;
}

function onDragEnd() {
  draggedPage.value = null;
  dragOverKey.value = '';
}

function onDragOverSub(e: DragEvent, typeKey: string) {
  if (!canDropTo(typeKey)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'move';
  if (dragOverKey.value !== typeKey) dragOverKey.value = typeKey;
}

function onDragLeave(typeKey: string) {
  if (dragOverKey.value === typeKey) dragOverKey.value = '';
}

async function onDropToType(typeKey: string) {
  const page = draggedPage.value;
  dragOverKey.value = '';
  draggedPage.value = null;
  if (!page || page.type === typeKey) return;
  await changePageType(page, typeKey);
}

async function changePageType(page: any, newType: string) {
  try {
    await api.put(`/api/pages/${page.id}`, { type: newType });
    await load();
    notify.success(`已将「${page.title}」移动到${TYPE_LABELS[newType] || newType}`);
  } catch (e: any) {
    notify.error(e.response?.data?.error || '移动失败');
  }
}

/** 右键页面行：查看引用图片 / 归档 / 删除（语义合并交给外部 Agent 处理） */
const desktopFiles = (window as any).wikiDesktop;
function directoryPath(key: string): string {
  return ({ concept: 'Wiki/概念', entity: 'Wiki/实体', archived: 'Wiki/归档', raw: '原始资料' } as Record<string, string>)[key] || 'AIWorks/log';
}
function rawDirectoryPath(key: string): string {
  const label = rawSectionMeta.value[key]?.label || ({ doc: '文档', chat: '对话', idea: '灵感碎片' } as Record<string, string>)[key];
  return `原始资料/${label}`;
}
function explorerItems(path: string): ContextMenuItem[] {
  if (!desktopFiles?.revealBrainPath) return [];
  return [{ id: 'explorer', label: '在资源管理器中打开', icon: 'folder', action: async () => {
    try {
      const result = await desktopFiles.revealBrainPath(path);
      if (!result?.ok) notify.error(result?.error || '打开本地路径失败');
    } catch { notify.error('打开本地路径失败'); }
  } }];
}
function onDirectoryContextMenu(event: MouseEvent, path: string) {
  const items = explorerItems(path);
  if (!items.length) return;
  event.preventDefault();
  openContextMenu({ x: event.clientX, y: event.clientY, items });
}

function onPageContextMenu({ x, y, page }: { x: number; y: number; page: any }) {
  const isArchived = page.path.startsWith('Wiki/归档/');
  const count = Number(page.assetCount || 0);
  const items: ContextMenuItem[] = [
    ...explorerItems(page.path),
    {
      /* 桌面右键 / 触屏 ⋯ 统一提供「多选」入口，与顶栏 list-checks 按钮同源 */
      id: 'select',
      label: '多选',
      icon: 'list-checks',
      action: () => {
        explicitSelectMode.value = true;
        selected.value = new Set(['p:' + page.id]);
      },
    },
    {
      id: 'download',
      label: '下载',
      icon: 'download',
      // 与资料行同一套动作：正文带图片时服务端打成 zip（md + assets/），这里先说清楚
      hint: count ? `含 ${count} 张图` : undefined,
      action: () => downloadOne(page.path),
    },
    {
      id: 'assets',
      label: '查看引用图片',
      icon: 'image',
      // 图片是这份内容的私有资产，没有全局入口：只有这里能进；没有图片时置灰
      disabled: count === 0,
      hint: count ? String(count) : '无',
      action: () => openAssetDrawer({ id: page.id, title: page.title, path: page.path }),
    },
    {
      id: 'archive',
      label: isArchived ? '取消归档' : '归档',
      icon: isArchived ? 'restore' : 'archive',
      action: () => (isArchived ? unarchivePage(page) : archivePage(page)),
    },
    { id: 'delete', label: '删除', icon: 'trash', action: () => removePage(page) },
  ];
  openContextMenu({ x, y, items });
}

/** 右键/⋯ 资料行：下载 / 查看引用图片 / 删除（只有 md 有图片资产，其余置灰） */
function onFileContextMenu({ x, y, file }: { x: number; y: number; file: any }) {
  const count = Number(file.assetCount || 0);
  const items: ContextMenuItem[] = [
    ...explorerItems(file.path),
    {
      id: 'select',
      label: '多选',
      icon: 'list-checks',
      action: () => {
        explicitSelectMode.value = true;
        selected.value = new Set(['f:' + file.path]);
      },
    },
    {
      id: 'download',
      label: '下载',
      icon: 'download',
      // 有图片时服务端会打成 zip（正文里的图一起走），先在这里说清楚，免得用户以为只下了 md
      hint: count ? `含 ${count} 张图` : undefined,
      action: () => downloadOne(file.path),
    },
    {
      id: 'assets',
      label: '查看引用图片',
      icon: 'image',
      // 非 md 资料没有图片资产（不抽 docx/pdf/pptx 的内嵌图），同样置灰
      disabled: count === 0 || !file.pageId,
      hint: count ? String(count) : '无',
      action: () => openAssetDrawer({ id: file.pageId, title: file.name, path: file.path }),
    },
    { id: 'delete', label: '删除', icon: 'trash', action: () => removeFile(file) },
  ];
  openContextMenu({ x, y, items });
}

const activeId = computed(() => (route.params.id as string) || '');
const fileQuery = computed(() => (route.query.file as string) || '');

const GROUPS = [
  { key: 'concept', label: '概念' },
  {
    key: 'entity',
    label: '实体',
    subs: [
      { key: 'person', label: '人物' },
      { key: 'customer', label: '客户' },
      { key: 'org', label: '组织' },
      { key: 'project', label: '项目' },
      { key: 'other', label: '其他' },
    ],
  },
  { key: 'archived', label: '归档' },
];

/** 已从词表移除的历史类型（place/work）：归到「其他」，避免老页面在侧栏消失 */
const LEGACY_ENTITY_TYPES = ['place', 'work'];

/** 顶层分组：概念 / 实体 / 归档（状态分类），其余走原始资料、AI 日志等专属分区 */
function topGroupOf(p: any): string {
  if (p.path.startsWith('原始资料/')) return 'raw'; // 原始资料只在文件区展示
  if (p.path.startsWith('AIWorks/')) return 'system'; // AI 工作区只在日志区展示
  if (p.path.startsWith('Wiki/归档/')) return 'archived';
  if (p.path.startsWith('Wiki/查询/')) return 'qa';
  if (p.type === 'concept') return 'concept';
  if (['person', 'customer', 'org', 'project', 'other', ...LEGACY_ENTITY_TYPES].includes(p.type)) return 'entity';
  return 'unclassified'; // 未分类页面只在「全部页面」出现
}

/** 实体下的子类：人物 / 客户 / 组织 / 项目 / 其他 */
function subGroupOf(p: any): string | null {
  if (p.type === 'person') return 'person';
  if (p.type === 'customer') return 'customer';
  if (p.type === 'org') return 'org';
  if (p.type === 'project') return 'project';
  if (LEGACY_ENTITY_TYPES.includes(p.type)) return 'other';
  if (p.type === 'other') return 'other';
  return null;
}

const typeGroups = computed(() =>
  GROUPS.map((g) => {
    const sortMode = groupSort.value[g.key];
    if (g.subs) {
      const subGroups = g.subs
        .map((s) => ({
          ...s,
          pages: allPages.value.filter(
            (p) => topGroupOf(p) === g.key && subGroupOf(p) === s.key
          ),
        }))
        .filter((s) => s.pages.length > 0); // 空子类不展示
      const visibleSubs = subGroups
        .map((s) => {
          const filtered = filteredPages(s.pages);
          return filtered.length ? { ...s, pages: sortList(filtered, sortMode) } : null;
        })
        .filter(Boolean) as any[];
      const visibleCount = visibleSubs.reduce((sum, s) => sum + s.pages.length, 0);
      return { ...g, pages: [] as any[], visiblePages: [] as any[], subGroups, visibleSubs, visibleCount };
    }
    const pages = allPages.value.filter((p) => topGroupOf(p) === g.key);
    const visiblePages = sortList(filteredPages(pages), sortMode);
    return {
      ...g,
      pages,
      visiblePages,
      subGroups: undefined,
      visibleSubs: [] as any[],
      visibleCount: visiblePages.length,
    };
  })
);

/** 已废弃的冲突备份机制遗留（2026-09-12 前那套备份页）：系统区不再产生这类页面，
 *  历史遗留（旧库/旧快照播种的成员端）一律不入侧栏，等启动迁移收进回收站 */
const LEGACY_CONFLICT_RE = /^AIWorks\/同步冲突\/|^AIWorks\/log\/conflict\.md$|^同步冲突\//;

/** AI 系统区（操作日志/索引/关系结构，含历史版本遗留路径）在日志区展示 */
const aiLogs = computed(() =>
  allPages.value.filter(
    (p) =>
      !LEGACY_CONFLICT_RE.test(p.path) &&
      (p.path.startsWith('AIWorks/') ||
        p.path.startsWith('Wiki/关系/') ||
        p.path === 'Wiki/index.md' ||
        p.path === 'Wiki/log.md')
  )
);

/** 原始资料二级分类（与服务端 lib/rawSections.ts 同一套口径）：
 *  文档 = 原始资料/文档/ + 根目录历史资料；对话 = save_chat 沉积；灵感碎片 = 随手记。
 *  label 只是兜底默认值，挂载时用服务端 /api/files/sections 的定义覆盖，
 *  分类口径只有服务端一处来源；子分组的标记与样式与「实体」子类完全一致。 */
const RAW_GROUPS = [
  { key: 'doc', label: '文档', empty: '暂无文档' },
  { key: 'chat', label: '对话', empty: '暂无对话' },
  { key: 'idea', label: '灵感碎片', empty: '暂无灵感碎片' },
] as const;
/** 服务端下发的分类名（拿不到就用上面的兜底值） */
const rawSectionMeta = ref<Record<string, { label?: string }>>({});
/** 对话分组文件（原始资料/对话/，递归） */
const chatFiles = ref<any[]>([]);
/** 灵感碎片分组文件（原始资料/灵感碎片/，递归） */
const ideaFiles = ref<any[]>([]);

const normalizedFilter = computed(() => filter.value.trim().toLocaleLowerCase('zh-CN'));

function textMatches(value: unknown) {
  return String(value || '').toLocaleLowerCase('zh-CN').includes(normalizedFilter.value);
}

function filteredPages(pages: any[]) {
  if (!normalizedFilter.value) return pages;
  return pages.filter(
    (page) =>
      textMatches(page.title) ||
      textMatches(page.path) ||
      (page.tags || []).some((tag: string) => textMatches(tag))
  );
}

function filteredFiles(list: any[]) {
  if (!normalizedFilter.value) return list;
  return list.filter((file) => textMatches(file.name) || textMatches(file.path));
}

const visibleFiles = computed(() => filteredFiles(files.value));

const visibleChatFiles = computed(() => filteredFiles(chatFiles.value));

const visibleIdeaFiles = computed(() => filteredFiles(ideaFiles.value));

/** 三个二级分组（供模板 v-for）：排序统一走分区级「原始资料排序」 */
const rawGroups = computed(() => {
  const byKey: Record<string, any[]> = {
    doc: sortList(visibleFiles.value, sortFiles.value),
    chat: sortList(visibleChatFiles.value, sortFiles.value),
    idea: sortList(visibleIdeaFiles.value, sortFiles.value),
  };
  return RAW_GROUPS.map((g) => ({
    ...g,
    label: rawSectionMeta.value[g.key]?.label || g.label,
    files: byKey[g.key] || [],
  }));
});

const visibleRawTotal = computed(
  () => visibleFiles.value.length + visibleChatFiles.value.length + visibleIdeaFiles.value.length
);
const visibleAiLogs = computed(() => sortList(filteredPages(aiLogs.value), 'updated-desc'));

/* ===================== 方案 B：顶部分类 Tab + 二级筛选胶囊 + 零缩进全宽列表 ===================== */
type DirCategoryKey = 'all' | 'concept' | 'entity' | 'raw' | 'archived';
const DIR_CAT_KEYS: readonly DirCategoryKey[] = ['all', 'concept', 'entity', 'raw', 'archived'];

function loadActiveCat(): DirCategoryKey {
  const saved = localStorage.getItem('sidebarActiveTab') as DirCategoryKey | null;
  return saved && DIR_CAT_KEYS.includes(saved) ? saved : 'all';
}

const activeCat = ref<DirCategoryKey>(loadActiveCat());
const activeSub = ref<string>('all');

function selectCategory(key: DirCategoryKey) {
  activeCat.value = key;
  activeSub.value = 'all';
  try { localStorage.setItem('sidebarActiveTab', key); } catch { /* ignore */ }
}

const conceptGroup = computed(() => typeGroups.value.find((g) => g.key === 'concept'));
const entityGroup = computed(() => typeGroups.value.find((g) => g.key === 'entity'));
const archivedGroup = computed(() => typeGroups.value.find((g) => g.key === 'archived'));

const totalDirCount = computed(
  () =>
    (conceptGroup.value?.visibleCount || 0)
    + (entityGroup.value?.visibleCount || 0)
    + visibleRawTotal.value
    + (archivedGroup.value?.visibleCount || 0)
);

const dirTabs = computed<Array<{ key: DirCategoryKey; label: string; shortLabel: string; count: number }>>(() => [
  { key: 'all', label: '全部', shortLabel: '全部', count: totalDirCount.value },
  { key: 'concept', label: '概念', shortLabel: '概念', count: conceptGroup.value?.visibleCount || 0 },
  { key: 'entity', label: '实体', shortLabel: '实体', count: entityGroup.value?.visibleCount || 0 },
  { key: 'raw', label: '原始资料', shortLabel: '资料', count: visibleRawTotal.value },
  { key: 'archived', label: '归档', shortLabel: '归档', count: archivedGroup.value?.visibleCount || 0 },
]);

const activeCatLabel = computed(() => dirTabs.value.find((t) => t.key === activeCat.value)?.label || '全部');

const activeSubPills = computed<Array<{ key: string; label: string; count: number }>>(() => {
  if (activeCat.value === 'entity') {
    const subs = entityGroup.value?.visibleSubs || [];
    if (!subs.length) return [];
    const total = subs.reduce((sum: number, s: any) => sum + s.pages.length, 0);
    return [
      { key: 'all', label: '全部', count: total },
      ...subs.map((s: any) => ({ key: s.key, label: s.label, count: s.pages.length })),
    ];
  }
  if (activeCat.value === 'raw') {
    return [
      { key: 'all', label: '全部', count: visibleRawTotal.value },
      ...rawGroups.value.map((g: any) => ({ key: g.key, label: g.label, count: g.files.length })),
    ];
  }
  return [];
});

watch(activeSubPills, (pills) => {
  if (activeSub.value !== 'all' && !pills.some((p) => p.key === activeSub.value)) {
    activeSub.value = 'all';
  }
});

interface FlatDirEntry {
  key: string;
  selectKey: string;
  kind: 'page' | 'file';
  item: any;
  chipLabel: string;
  chipTone: 'concept' | 'entity' | 'archived' | 'note' | 'idea';
  title: string;
  name: string;
  updated_at?: string;
  created_at?: string;
}

const activeSortTarget = computed(() => {
  if (activeCat.value === 'raw') return 'files';
  if (activeCat.value === 'entity') return 'group:entity';
  if (activeCat.value === 'archived') return 'group:archived';
  return 'group:concept';
});

const activeSortHeading = computed(() =>
  activeCat.value === 'all' ? '全部目录' : activeCatLabel.value
);

const activeSortMode = computed(() =>
  activeSortTarget.value === 'files'
    ? sortFiles.value
    : groupSort.value[activeSortTarget.value.replace(/^group:/, '')] || DEFAULT_SIDEBAR_SORT_MODE
);

const activeSortLabel = computed(() => sortLabel(activeSortMode.value));

const visibleFlatEntries = computed<FlatDirEntry[]>(() => {
  const pageEntry = (
    p: any,
    chipLabel: string,
    chipTone: 'concept' | 'entity' | 'archived' | 'note'
  ): FlatDirEntry => ({
    key: 'p:' + p.id,
    selectKey: 'p:' + p.id,
    kind: 'page',
    item: p,
    chipLabel,
    chipTone,
    title: p.title || '',
    name: p.title || '',
    updated_at: p.updated_at,
    created_at: p.created_at,
  });

  const fileEntry = (f: any, groupKey: string, groupLabel: string): FlatDirEntry => {
    const cleanName = documentFileTitle(f.name).name;
    return {
      key: 'f:' + f.path,
      selectKey: 'f:' + f.path,
      kind: 'file',
      item: f,
      chipLabel: groupLabel,
      chipTone: groupKey === 'idea' ? 'idea' : 'note',
      title: cleanName,
      name: cleanName,
      updated_at: f.updated_at,
      created_at: f.created_at,
    };
  };

  if (activeCat.value === 'concept') {
    return (conceptGroup.value?.visiblePages || []).map((p: any) => pageEntry(p, '概念', 'concept'));
  }

  if (activeCat.value === 'entity') {
    const subs = entityGroup.value?.visibleSubs || [];
    const matched = activeSub.value === 'all'
      ? subs
      : subs.filter((s: any) => s.key === activeSub.value);
    const list = matched.flatMap((s: any) => s.pages.map((p: any) => pageEntry(p, s.label, 'entity')));
    return activeSub.value === 'all' ? sortList(list, groupSort.value.entity) : list;
  }

  if (activeCat.value === 'raw') {
    const groups = activeSub.value === 'all'
      ? rawGroups.value
      : rawGroups.value.filter((g: any) => g.key === activeSub.value);
    const list = groups.flatMap((g: any) => g.files.map((f: any) => fileEntry(f, g.key, g.label)));
    return activeSub.value === 'all' ? sortList(list, sortFiles.value) : list;
  }

  if (activeCat.value === 'archived') {
    return (archivedGroup.value?.visiblePages || []).map((p: any) => pageEntry(p, '归档', 'archived'));
  }

  // activeCat === 'all'：全库零缩进统一视图，按当前排序方式排列
  const all: FlatDirEntry[] = [
    ...(conceptGroup.value?.visiblePages || []).map((p: any) => pageEntry(p, '概念', 'concept')),
    ...(entityGroup.value?.visibleSubs || []).flatMap((s: any) =>
      s.pages.map((p: any) => pageEntry(p, s.label, 'entity'))
    ),
    ...rawGroups.value.flatMap((g: any) => g.files.map((f: any) => fileEntry(f, g.key, g.label))),
    ...(archivedGroup.value?.visiblePages || []).map((p: any) => pageEntry(p, '归档', 'archived')),
  ];
  return sortList(all, groupSort.value.concept);
});

const allVisibleSelected = computed(
  () =>
    visibleFlatEntries.value.length > 0
    && visibleFlatEntries.value.every((entry) => selected.value.has(entry.selectKey))
);

function toggleSelectAllVisible() {
  const next = new Set(selected.value);
  if (allVisibleSelected.value) {
    for (const entry of visibleFlatEntries.value) next.delete(entry.selectKey);
  } else {
    explicitSelectMode.value = true;
    for (const entry of visibleFlatEntries.value) next.add(entry.selectKey);
  }
  selected.value = next;
}

function openHeaderMoreMenu(event: MouseEvent) {
  const anchor = menuAnchor(event);
  const items: ContextMenuItem[] = [
    {
      id: 'new-md',
      label: '新建 Markdown 文件',
      icon: 'file-plus',
      action: () => createFile(),
    },
    {
      id: 'upload',
      label: desktopMdOnly ? '导入 Markdown 文档' : '上传原始资料',
      icon: 'upload',
      action: () => openUpload(),
    },
    {
      id: 'export-current',
      label: activeCat.value === 'raw' ? '导出全部原始资料' : `导出当前列表（${visibleFlatEntries.value.length} 项）`,
      icon: 'download',
      separatorBefore: true,
      disabled: !visibleFlatEntries.value.length || exporting.value,
      action: () => {
        if (activeCat.value === 'raw') {
          void exportAllFiles();
          return;
        }
        const paths = visibleFlatEntries.value.map((e) => e.item?.path).filter(Boolean) as string[];
        void exportFiles(paths, `${activeCatLabel.value}导出`);
      },
    },
  ];
  openContextMenu({ ...anchor, items });
}

/* ===================== 满窗目录（V2 分栏扫描） ===================== */
/*
 * 入口在标题栏（.sidebar-full），几何在 Home.vue 的 .layout.sidebar-full：
 * 贴边铺满正文区、保留左侧图标栏、Esc 或「收回侧栏」回去；满窗里点开一篇由
 * router.afterEach 统一收回窄栏（与内置 Agent 满窗导航即最小化同一处规则）。
 * 这里只负责「满窗后用哪套排布」——四列分栏，数据和窄栏完全同源。
 */

/** 满窗顶部的类型筛选：全部 / 概念 / 实体 / 资料 / 归档 */
const fullTypeFilter = ref<SidebarFullColumnKey | 'all'>('all');

/*
 * 分区（列）折叠：收起的分区只留列头，让出的宽度平分给其他列。
 * 状态**不**复用窄栏的 collapsed：窄栏四个分区默认就是收起的（defaultCollapsed 里
 * concept/entity/archived/files 都是 true），满窗一进来跟着它就会四列全空壳——
 * 满窗本来就该是一眼全看。这里存的是「哪几列不想看」，与「满窗开不开」无关，
 * 所以写 localStorage 记下来（满窗形态本身仍是会话态，见 stores/app.ts 的 setSidebarFull）。
 */
const FULL_FOLDED_KEY = 'kbColsFolded';

function loadFullFolded(): Record<string, boolean> {
  try {
    const saved = JSON.parse(localStorage.getItem(FULL_FOLDED_KEY) || 'null');
    return saved && typeof saved === 'object' ? (saved as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

const fullFolded = ref<Record<string, boolean>>(loadFullFolded());

function isFullColFolded(key: string) {
  return Boolean(fullFolded.value[key]);
}

function toggleFullColumn(key: string) {
  fullFolded.value = { ...fullFolded.value, [key]: !fullFolded.value[key] };
  try {
    localStorage.setItem(FULL_FOLDED_KEY, JSON.stringify(fullFolded.value));
  } catch { /* 隐私模式/配额满：折叠只在本次会话生效，别让它拖垮点击 */ }
}

/**
 * 四列的轨道：展开的平分（minmax(0, 1fr)），收起的按列头内容宽度（auto）。
 * 单选筛选（chips 只留一列）时不写内联模板：那条路走 .kb-cols.single 的整列占满，
 * 否则被筛选的那列要是恰好收起着，会缩成一小条。
 */
const fullColsStyle = computed(() => {
  if (fullTypeFilter.value !== 'all') return undefined;
  return {
    gridTemplateColumns: SIDEBAR_FULL_COLUMNS.map((key) =>
      fullFolded.value[key] ? 'auto' : 'minmax(0, 1fr)'
    ).join(' '),
  };
});

function enterFull() {
  app.setSidebarFull(true);
}

function exitFull() {
  app.setSidebarFull(false);
}

/** 列头排序按钮的提示文案（原始资料跟着「原始资料排序」走，其余跟着各自分区排序） */
function sortLabelOrFiles(col: { key: SidebarFullColumnKey }) {
  return col.key === 'raw' ? sortFilesLabel.value : sortLabel(groupSort.value[col.key]);
}

/**
 * 四列：概念 | 实体 | 原始资料 | 归档。
 * - 概念 / 归档：单组平铺（groups 只有一个，模板据此不渲染子类标题）
 * - 实体：人物 / 客户 / 组织 / 项目 / 其他，空子类不占位
 * - 原始资料：文档 / 对话 / 灵感碎片（分类名以服务端下发为准）
 * 排序沿用各自分区已有的排序偏好，不在满窗里另立一套。
 */
const fullColumns = computed(() => {
  return SIDEBAR_FULL_COLUMNS.map((key) => {
    if (key === 'raw') {
      const groups = rawGroups.value.map((g: any) => ({ key: g.key, label: g.label, items: g.files }));
      return {
        key,
        label: SIDEBAR_FULL_LABELS[key],
        badge: SIDEBAR_FULL_BADGES[key],
        sortTarget: 'files',
        groups,
        count: groups.reduce((n: number, g: any) => n + g.items.length, 0),
      };
    }
    const group: any = typeGroups.value.find((g: any) => g.key === key);
    const groups =
      key === 'entity'
        ? (group?.visibleSubs || []).map((sub: any) => ({
            key: sub.key,
            label: sub.label,
            items: sub.pages,
          }))
        : [
            {
              key,
              label: group?.label || SIDEBAR_FULL_LABELS[key],
              items: group?.visiblePages || [],
            },
          ];
    return {
      key,
      label: group?.label || SIDEBAR_FULL_LABELS[key],
      badge: SIDEBAR_FULL_BADGES[key],
      sortTarget: `group:${key}`,
      groups,
      count: groups.reduce((n: number, g: any) => n + g.items.length, 0),
    };
  });
});

const fullCounts = computed(() => {
  const counts: Partial<Record<SidebarFullColumnKey, number>> = {};
  for (const col of fullColumns.value) counts[col.key as SidebarFullColumnKey] = col.count;
  return counts;
});

const fullChips = computed(() => sidebarFullChips(fullCounts.value));
const fullVisibleTotal = computed(() => sidebarFullVisibleTotal(fullCounts.value, fullTypeFilter.value));

/** 顶部「最近更新」：四个分区里最新的那一条（没有资料时给个占位符，不留空） */
const fullLatestText = computed(() => {
  const items = fullColumns.value.flatMap((col: any) => col.groups.flatMap((g: any) => g.items));
  const latest = latestUpdatedAt(items);
  return latest ? relativeTimeText(latest) : '—';
});

/**
 * 原始资料列的状态标（已提炼 / 提炼中 / 提炼失败 / 提取失败…）：与窄栏 FileRow 同一套优先级，
 * 口径全在 lib/sidebarFull.ts 的纯函数里。按 path 先算一遍，模板里每行只查表，不在渲染里重算。
 */
const fullRawMarks = computed(() => {
  const marks: Record<string, SidebarFullFileMark> = {};
  for (const group of rawGroups.value) {
    for (const file of group.files) {
      const mark = sidebarFullFileMark(file, fileJob(file.path), ideaDistillStatus(file.path));
      if (mark) marks[file.path] = mark;
    }
  }
  return marks;
});

/**
 * 列内二级类目的折叠键：与窄栏写的是同一批键（窄栏是 `${g.key}:${sub.key}` / `raw:${g.key}`），
 * 于是两边是同一个开关——在满窗里收起的「文档」，回到窄栏也是收起的，反之亦然。
 */
function groupCollapseKey(colKey: string, groupKey: string) {
  return `${colKey}:${groupKey}`;
}

/** 满窗里能被「全部收起」收起的东西：列内的二级类目（分区本身另有各列的折叠） */
const FULL_GROUP_KEYS = COLLAPSE_ALL_KEYS.filter((key) => key.includes(':'));
const fullGroupsCollapsed = computed(() => FULL_GROUP_KEYS.every((key) => collapsed.value[key]));

/**
 * 展开全部类目时暂时让位的 Agent：展开满窗目录是为了扫列，右侧 Agent 页会把列体和
 * 目录头部一起盖住（z 同级、DOM 在后）。所以「全部展开」= 先把 Agent 收起来，
 * 记住它当时开没开；「收起全部类目」时再按原样恢复，本来关着就一直关着。
 * 退出满窗（Esc / 导航）不自动恢复：导航有自己的「满窗 Agent 收起」规则，
 * 回来时把 Agent 弹回去会盖住刚打开的页面。
 */
let restoreChatForFullGroups = false;

watch(
  () => app.chatDrawerOpen,
  (open) => {
    // 用户在展开状态下又自己打开了 Agent：已经不再需要替他恢复
    if (open) restoreChatForFullGroups = false;
  }
);

function toggleFullGroups() {
  const willExpand = fullGroupsCollapsed.value;
  if (willExpand) {
    restoreChatForFullGroups = app.chatDrawerOpen;
    if (restoreChatForFullGroups) app.minimizeChat();
  } else if (restoreChatForFullGroups) {
    restoreChatForFullGroups = false;
    app.toggleChat(true);
  }
  const target = !willExpand;
  for (const key of FULL_GROUP_KEYS) collapsed.value[key] = target;
}

function toggle(key: string) {
  collapsed.value[key] = !collapsed.value[key];
}

watch(sortFiles, (value) => {
  app.setSidebarSort({ files: value });
});
watch(
  groupSort,
  (value) => {
    app.setSidebarSort({
      concept: value.concept,
      entity: value.entity,
      archived: value.archived,
    });
  },
  { deep: true }
);
// 服务端返回的持久化排序（如更新后换了端口、本机 localStorage 为空）到达后同步到当前列表；
// 与上面两个 watcher 配合时只在值真正不同才改 ref，不会形成回写循环。
watch(
  () => app.sidebarSort,
  (value) => {
    if (groupSort.value.concept !== value.concept) groupSort.value.concept = value.concept;
    if (groupSort.value.entity !== value.entity) groupSort.value.entity = value.entity;
    if (groupSort.value.archived !== value.archived) groupSort.value.archived = value.archived;
    if (sortFiles.value !== value.files) sortFiles.value = value.files;
  },
  { deep: true }
);
watch(
  collapsed,
  (value) => localStorage.setItem('sidebarCollapsed', JSON.stringify(value)),
  { deep: true }
);

/** 列表加载序号：SSE 触发的重载（sidebarVersion / 同步进行中的节流刷新）可能与手动 load
 *  重叠，先发的慢响应不能把后发的新列表覆盖回旧数据。 */
const loadSeq = createRequestSeq();

/** 列表加载失败（服务端刚唤醒/正忙）时的补读定时器：不能让侧栏静默停在旧数据上 */
let loadRetryTimer: ReturnType<typeof setTimeout> | undefined;
let sidebarDisposed = false;

let sectionsLoaded = false;

async function load(retry = 0) {
  const seq = loadSeq.next();
  let loaded: any[];
  try {
    loaded = await Promise.all([
      api.get('/api/pages/list'),
      api.get('/api/files/list?section=doc'),
      api.get('/api/files/list?section=chat'),
      api.get('/api/files/list?section=idea'),
    ]);
  } catch {
    // 偶发失败（服务端刚休眠唤醒、正忙、代理抖动）不静默留在旧列表：最多补两次
    if (!sidebarDisposed && retry < 2) {
      if (loadRetryTimer) clearTimeout(loadRetryTimer);
      loadRetryTimer = setTimeout(() => { void load(retry + 1); }, 1500);
    }
    return;
  }
  const [{ data: pl }, { data: doc }, { data: cf }, { data: idea }] = loaded;
  if (!loadSeq.isCurrent(seq)) return; // 期间有更新的一次加载：这次结果作废
  allPages.value = pl.pages;
  // 桌面标题栏品牌块副行「知识库 · N 页」复用这次列表结果，不另发一份请求
  app.setLibraryPages(Array.isArray(pl.pages) ? pl.pages.length : null);
  files.value = doc.files;
  chatFiles.value = cf.files;
  ideaFiles.value = idea.files;
  // 分类名以服务端为准（只在首次命中后缓存，避免每次 SSE 重载都额外请求一次）
  if (!sectionsLoaded) {
    try {
      const { data } = await api.get('/api/files/sections');
      if (!loadSeq.isCurrent(seq)) return;
      const meta: Record<string, { label?: string }> = {};
      for (const section of data?.sections || []) {
        if (section?.key) meta[section.key] = { label: section.label };
      }
      rawSectionMeta.value = meta;
      sectionsLoaded = true;
    } catch { /* 旧服务端没有这个接口时保持兜底文案 */ }
  }
}

function openPage(p: any) {
  // 满窗状态下点击「当前已经在看的页面」不会触发 router.afterEach，这里显式收回满窗
  app.exitSidebarFullForNavigation();
  router.push(`/page/${p.id}`);
  closeDrawerIfOverlay();
}

function openFile(f: any) {
  app.exitSidebarFullForNavigation();
  // md 文件直接进编辑器（可编辑），其他格式走预览
  if (f.pageId) {
    router.push(`/page/${f.pageId}`);
  } else {
    router.push({ path: '/page', query: { file: f.path } });
  }
  closeDrawerIfOverlay();
}

function isActiveFile(file: any) {
  return fileQuery.value === file.path ||
    (!!file.pageId && String(file.pageId) === String(activeId.value));
}

async function createFile() {
  // Electron 桌面壳不支持原生 prompt()，用应用内 promptDialog
  const name = await promptDialog({
    title: '新建文件',
    message: '文件名（.md 可直接编辑）：',
    value: '未命名.md',
    confirmText: '创建',
  });
  if (name === null) return;
  try {
    const { data } = await api.post('/api/files/create', { name: name || '未命名.md', section: 'doc' });
    await load();
    app.exitSidebarFullForNavigation();
    if (data.pageId) router.push(`/page/${data.pageId}`);
    else router.push({ path: '/page', query: { file: data.path } });
  } catch (e: any) {
    notify.error(e.response?.data?.error || '创建失败');
  }
}

/** 桌面版导入前的格式闸门；返回放行的文件，被拦下的逐个点名提示 */
function gateImport(list: File[]): File[] {
  if (!desktopMdOnly) return list;
  const keep = list.filter((f) => MD_EXTS.some((ext) => f.name.toLowerCase().endsWith(ext)));
  const skipped = list.filter((f) => !keep.includes(f));
  if (skipped.length) {
    notify.error(
      `Windows 版只接收 Markdown 文档，以下文件未导入：${skipped.map((f) => f.name).join('、')}；` +
        '其他格式请先用外置 Agent 转成 Markdown 再导入（ZCode / Codex / Claude Code 经 engram 命令读写本库）',
    );
  }
  return keep;
}

async function uploadFiles(list: File[]) {
  list = gateImport(list);
  if (!list.length) return;
  const fd = new FormData();
  // 上传落「文档」二级目录（原始资料/文档），与服务端默认落点一致
  fd.append('dir', '原始资料/文档');
  for (const f of list) fd.append('files', f);
  try {
    const { data } = await api.post('/api/files/upload', fd);
    // 部分文件重复时提示，但已成功的照常导入
    if (data.duplicates?.length) {
      notify.info(`以下文件已存在，未重复导入：${data.duplicates.join('、')}`);
    }
  } catch (err: any) {
    notify.error(err.response?.data?.error || '上传失败');
  }
  await load();
}

async function onUpload(e: Event) {
  const input = e.target as HTMLInputElement;
  await uploadFiles([...(input.files || [])]);
  input.value = '';
}

/** 外部文件拖入原始资料分区即上传；内部页面拖拽（types 无 Files）不受影响 */
const filesDropHot = ref(false);

function isFileDrag(e: DragEvent): boolean {
  return !!(e.dataTransfer && [...e.dataTransfer.types].includes('Files'));
}

function onFilesDragOver(e: DragEvent) {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
  filesDropHot.value = true;
}

function onFilesDragLeave(e: DragEvent) {
  if (!isFileDrag(e)) return;
  const rt = e.relatedTarget as Node | null;
  if (rt && (e.currentTarget as Node).contains(rt)) return;
  filesDropHot.value = false;
}

async function onFilesDrop(e: DragEvent) {
  if (!isFileDrag(e)) return;
  filesDropHot.value = false;
  const list = [...(e.dataTransfer?.files || [])];
  // 图片不能作为独立资料落进「原始资料」：它必须是某个内容的私有资产。
  // 引导用户把图片拖到具体条目上（见 onRowDragOver / onRowDrop）。
  if (list.some((f) => isImageFile(f))) {
    notify.error('图片不能单独放进原始资料：请把它拖到某个页面或 Markdown 资料上，图片会成为那份内容的资产');
    return;
  }
  await uploadFiles(list);
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const MD_EXT_RE = /\.(md|markdown)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name);
}

/** 拖拽悬停的条目路径：给行加高亮，告诉用户图片会落到哪份内容上 */
const assetDropTarget = ref('');

/** 只有 md 条目能接图片（Wiki 页面 / 原始资料里的 md）；非 md 资料没有图片资产 */
function assetDropParent(item: any): string {
  if (item?.id && item?.path && MD_EXT_RE.test(String(item.path))) return String(item.id);
  if (item?.pageId && item?.path && MD_EXT_RE.test(String(item.path))) return String(item.pageId);
  return '';
}

function onRowDragOver(e: DragEvent, item: any) {
  if (!isFileDrag(e)) return;
  const parent = assetDropParent(item);
  if (!parent) return;
  // 不 stopPropagation：「原始资料」分区自己的落点高亮要继续工作，
  // 文档拖到行上仍然按原路径落进原始资料（只有图片会被行接走）
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
  assetDropTarget.value = parent;
}

function onRowDragLeave(_e: DragEvent, item: any) {
  const parent = assetDropParent(item);
  if (parent && assetDropTarget.value === parent) assetDropTarget.value = '';
}

/** 把图片拖到某个条目上 = 插进那份内容：存成它的资产并把引用追加到正文末尾。
 *  不是图片（或目标不是 md）时直接放行，让事件冒泡给分区级处理器。 */
async function onRowDrop(e: DragEvent, item: any) {
  if (!isFileDrag(e)) return;
  const parent = assetDropParent(item);
  const files = [...(e.dataTransfer?.files || [])].filter(isImageFile);
  if (!parent || !files.length) return;
  e.preventDefault();
  e.stopPropagation();
  assetDropTarget.value = '';
  const fd = new FormData();
  fd.append('parent', parent);
  fd.append('insert', 'append');
  for (const file of files) fd.append('files', file);
  try {
    const { data } = await api.post('/api/assets/upload', fd);
    const n = data.saved?.length || 0;
    notify.success(`已插入 ${n} 张图片到「${item.title || item.name}」${data.appended ? '，引用已加到正文末尾' : ''}`);
    // 页面正文被服务端改过，SSE 的 page-changed 会让已打开的编辑器自行重载
    await load();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '插入图片失败');
  }
}

/** 行内动作的统一收口：同一项在途时忽略重复触发，失败给出明确提示（原来失败是完全静默的） */
async function runRowAction(key: string, action: () => Promise<void>, failMessage: string) {
  try {
    await rowGuard.run(key, action);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || failMessage);
  }
}

async function archivePage(p: any) {
  await runRowAction(`p:${p.id}`, async () => {
    await api.post(`/api/pages/${p.id}/archive`);
    await load();
    if (p.id === activeId.value) router.push('/page');
  }, '归档失败');
}

async function unarchivePage(p: any) {
  await runRowAction(`p:${p.id}`, async () => {
    await api.post(`/api/pages/${p.id}/unarchive`);
    await load();
  }, '取消归档失败');
}

async function removePage(p: any) {
  const ok = await confirmDialog({
    title: '删除页面',
    message: `确定删除「${p.title}」？（移入回收站）`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  await runRowAction(`p:${p.id}`, async () => {
    await api.delete(`/api/pages/${p.id}`);
    await load();
    if (p.id === activeId.value) router.push('/page');
  }, '删除失败');
}

async function removeFile(f: any) {
  const ok = await confirmDialog({
    title: '删除文件',
    message: `确定删除「${f.name}」？（移入回收站）`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  await runRowAction(`f:${f.path}`, async () => {
    await api.delete('/api/files', { data: { path: f.path } });
    await load();
  }, '删除失败');
}

function openUpload() {
  uploadInput.value?.click();
}

/* ===== 触屏交互（2026-11 安卓端目录整改） =====
 * 手机上没有 hover 与右键：分区操作收进一个 ⋯ 动作面板；多选由长按进入（不再常显勾选框）。
 * 这些处理只改变「怎么触发」，动作本身仍复用桌面同一套函数（导出 / 新建 / 上传 / 排序）。 */

/** 长按页面行：进入多选并选中这一行（行组件在触屏上把 contextmenu 让给了长按） */
function longPressPage(page: any) {
  if (!selectionMode.value) {
    selected.value = new Set(['p:' + page.id]);
    return;
  }
  toggleSelect(page);
}

/** 长按资料行：同上，键是 f:<path> */
function longPressFile(file: any) {
  const key = 'f:' + file.path;
  const next = new Set(selected.value);
  if (selectionMode.value && next.has(key)) next.delete(key);
  else next.add(key);
  selected.value = next;
}

/**
 * 满窗目录的原始资料列：磁盘名是 `YYYY.MM.DD_标题.md`，展示时与窄栏 FileRow 同口径拆出标题；
 * 非 md 的原始资料同样带日期前缀（分享进来的 .txt/.pdf），也走同一个纯函数，不再显示原文件名。
 */
function fullItemTitle(col: any, item: any) {
  if (col.key !== 'raw') return item.title;
  return documentFileTitle(item.name).name;
}

function menuAnchor(event: MouseEvent): { x: number; y: number } {
  const rect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect();
  return { x: rect ? rect.right : event.clientX, y: rect ? rect.bottom : event.clientY };
}

/** 排序弹层也接返回键：手机返回键先收弹层，而不是把整个抽屉关掉 */
let stopSortBack: (() => void) | null = null;

defineExpose({ load, openUpload });
/** SSE 事件成串到达时（带外批量改写、整目录导入）攒一拍再刷：否则一秒内会打出几十次列表请求。
 *  单个事件（保存/改名/删除）延迟 200ms 无感。 */
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => app.sidebarVersion, () => {
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    void load();
  }, 200);
});
// Android 没有常驻页面 SSE；共享状态轮询既通知「同步结束」，也通知「一轮同步进行中」：
// 首轮全量对账要几分钟，只在结束时刷新会让侧栏全程空白、结束时一次性冒出来。
// 指纹里含本机内容版本号（每落地一项 +1），所以对账期间文件是一个个出现的；
// 重读一次要打 4 个列表接口，对账期间本地服务正忙着写库，所以节流到每 5 秒最多一次。
const reloadDuringSync = createThrottledReload(() => app.bumpSidebar(), SYNC_INDEX_REFRESH_MS);
watch(() => sync.indexRevision, () => reloadDuringSync());
onMounted(() => {
  load();
  chatStopped = false;
  refreshChats();
  document.addEventListener('pointerdown', onSortMenuPointerDown, true);
  window.addEventListener('resize', closeSortMenuOnViewportChange);
  window.addEventListener('blur', closeSortMenuOnViewportChange);
  window.addEventListener('scroll', closeSortMenuOnViewportChange, true);
  // 断点变化时抽屉/桌面栏互换形态：通道条与「点开就收起」的行为都要跟着切。
  // <840 才是抽屉（839.98 而不是 840：与 windowSizeClassFor 的 expanded 起点严格对齐，
  // 整 840 时壳层已经是常驻栏，抽屉模式不能再多接住这一格）
  drawerQuery = window.matchMedia(`(max-width: ${BP_EXPANDED - 0.02}px)`);
  drawerMode.value = drawerQuery.matches;
  drawerQuery.addEventListener('change', onDrawerQueryChange);
  // 排序弹层与多选态接入返回键：先收弹层 / 退多选，不连侧栏一起关掉
  stopSortBack = registerBackHandler(() => {
    if (sortMenu.value.open) {
      closeSortMenu(true);
      return true;
    }
    if (selectionMode.value) {
      clearSelection();
      return true;
    }
    return false;
  });
  document.addEventListener('keydown', onSelectEscKeydown);
});
function onSelectEscKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && selectionMode.value && !sortMenu.value.open) {
    e.preventDefault();
    clearSelection();
  }
}
onUnmounted(() => {
  chatStopped = true;
  sidebarDisposed = true;
  if (chatTimer) clearTimeout(chatTimer);
  if (reloadTimer) clearTimeout(reloadTimer);
  if (loadRetryTimer) clearTimeout(loadRetryTimer);
  document.removeEventListener('pointerdown', onSortMenuPointerDown, true);
  document.removeEventListener('keydown', onSelectEscKeydown);
  window.removeEventListener('resize', closeSortMenuOnViewportChange);
  window.removeEventListener('blur', closeSortMenuOnViewportChange);
  window.removeEventListener('scroll', closeSortMenuOnViewportChange, true);
  drawerQuery?.removeEventListener('change', onDrawerQueryChange);
  drawerQuery = null;
  stopSortBack?.();
  stopSortBack = null;
});
</script>
<style scoped>
.sidebar-inner {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  color: var(--text);
  /* 顶部分类轨按侧栏自身宽度分档（用 @container，不按视口宽度新增断点） */
  container-type: inline-size;
  container-name: sidebar-nav;
}
/* 满窗：窄栏那套（含滚动位置）留在 DOM 里不出声，回来时还是原样 */
.sidebar-inner.is-full {
  display: none;
}
.sidebar-header {
  flex-shrink: 0;
  padding: 12px 11px 7px;
  /* 覆盖 claude-code.css 的 .sidebar-header 底线：一级凹槽轨与二级胶囊靠留白分层，不加细横线 */
  border-bottom: 0;
}

.sidebar-titlebar {
  min-height: 32px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  row-gap: 4px;
  padding: 0 3px 8px 5px;
}

.sidebar-titlebar h2 {
  margin: 0;
  flex: 0 0 auto;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  letter-spacing: 0;
  white-space: nowrap;
}

.sidebar-title-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
}

/* AI 首页 Agent 工作台的左栏页签：知识库 / 历史对话。
   两枚小胶囊嵌在标题位，激活项用卡片底 + 发丝框，与其他分段控件同一套语言。 */
.sidebar-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
}

.sidebar-tab {
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--fs-small);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}

.sidebar-tab:hover {
  color: var(--text);
}

.sidebar-tab.active {
  background: var(--card-bg);
  color: var(--text);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--text) 8%, transparent);
}

.sidebar-tab:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: 1px;
}

.sidebar-multi,
.sidebar-sort,
.sidebar-more,
.sidebar-new,
.sidebar-full {
  width: 26px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-row);
  color: var(--text-secondary);
}

.sidebar-multi:hover,
.sidebar-sort:hover,
.sidebar-more:hover,
.sidebar-new:hover,
.sidebar-full:hover {
  color: var(--text);
  background: var(--sidebar-hover);
}

.sidebar-multi.active,
.sidebar-sort.menu-open {
  color: var(--accent-text);
  background: var(--accent-soft);
}

/* 按下时再深一档（桌面与触屏统一） */
.sidebar-multi:active,
.sidebar-sort:active,
.sidebar-more:active,
.sidebar-new:active,
.sidebar-full:active,
.search-clear:active {
  background: var(--press-bg);
}

/* 方案 2（凹槽分段控件）：一级分类放进浅灰凹槽轨道，选中项浮成白底细边小瓷片；
   二级默认透明，仅在选中时铺淡蓝胶囊，避免两层色块同时抢视线。
   分类轨固定单行五等分，不再用 flex-wrap 折行（旧实现窄栏会折出「4 + 1」孤儿行，
   多占约 30px 且「归档 0」被拉满整行）；宽度档位由底部 @container sidebar-nav 按侧栏
   自身宽度分档：≥358px 完整标签 + 计数，≥318px 完整标签（计数收起），<318px 用「资料」简称。
   不用隐藏滚动条的横向滚动——否则右侧「原始资料 / 归档」会被裁成半截或「原始资」缺字。 */
.dir-tabs {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  align-items: center;
  gap: 2px;
  margin-top: 8px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  background: var(--bg-tertiary);
}

.dir-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  gap: 3px;
  min-height: 28px;
  padding: 5px 2px;
  border-radius: var(--r-control);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard),
    color var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard),
    box-shadow var(--motion-fast) var(--ease-standard);
}

.dir-tab:hover {
  color: var(--text);
}

.dir-tab.active {
  background: var(--card-bg);
  color: var(--text);
  border-color: var(--border);
  box-shadow: var(--shadow-raised);
  font-weight: 600;
}

.dir-tab.drop-target {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent-text);
}

.dir-tab-label {
  display: inline-flex;
  align-items: baseline;
}

.dir-tab-label-full {
  display: none;
}

.dir-tab-label-short {
  display: inline;
}

.dir-tab-count {
  display: none;
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.dir-tab.active .dir-tab-count {
  color: var(--accent-text);
}

/* 二级筛选胶囊（实体子类 / 原始资料子类）：默认透明轻量，仅选中铺淡蓝胶囊；
   紧凑内边距 + 右侧图标快捷按钮保证「原始资料」二级胶囊与快捷按钮在同一行放下。
   下方不加分割线，纯留白衔接文件列表，避免一条细线把目录切碎。 */
.dir-subpills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 2px 0 6px;
  margin-bottom: 4px;
}

.dir-subpill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-height: 26px;
  padding: 2px 6px;
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard),
    color var(--motion-fast) var(--ease-standard);
}

.dir-subpill:hover {
  color: var(--text);
  background: var(--sidebar-hover);
}

.dir-subpill.active {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}

.dir-subpill.drop-target {
  box-shadow: inset 0 0 0 1.5px var(--accent);
  color: var(--accent-text);
}

.dir-subpill-count {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  opacity: 0.78;
}

.dir-raw-quick {
  flex-shrink: 0;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

/* 小号图标按钮（24px）：文字收进 aria-label 与 tooltip，避免「新建/导入」把二级筛选挤到下一行 */
.dir-quick-btn {
  width: 24px;
  height: 24px;
  min-height: 24px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: var(--r-row);
  border: 1px solid var(--border);
  background: var(--card-bg);
  color: var(--text-secondary);
  cursor: pointer;
}

.dir-quick-label {
  display: none;
}

.dir-quick-btn:hover {
  color: var(--text);
  border-color: var(--border-strong);
  background: var(--sidebar-hover);
}

/* 零缩进全宽目录列表 */
.dir-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dir-empty {
  padding: 20px 10px;
  text-align: center;
}

/* AI 工作区固定在侧栏底部：脱离 .side-scroll 长列表，不随分类标签隐藏，也不用滚到底找。
   .sec-body 与 .collapse-inner 同元素，限高 + overflow-y:auto 不影响 0fr 收起（min-height:0 归零隐藏）。 */
.ai-log-section {
  flex-shrink: 0;
  margin-top: 0;
  padding: 4px 10px 8px;
  border-top: 1px solid var(--border);
  background: var(--bg-secondary);
}

.ai-log-section .sec-body {
  max-height: min(36vh, 280px);
  overflow-y: auto;
}

/* 抽屉档那一行通道条（SyncButton variant="strip"）：只负责给它一行位置与下间距，
   条本身的长相在 SyncButton 里（两处不重复定义颜色和圆角） */
.sidebar-channel-row {
  margin: 0 0 8px;
}

.search-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.search-field {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 30px;
  display: flex;
  align-items: center;
  border: 1px solid var(--sidebar-control-border);
  border-bottom-color: color-mix(in srgb, var(--sidebar-control-border) 60%, var(--text-faint));
  border-radius: var(--radius-control);
  background: var(--sidebar-control);
  transition: border-color var(--motion-fast) var(--ease-standard), box-shadow var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard);
}

.search-field:hover {
  background: var(--sidebar-control-focus);
}

/* Win11 文本框聚焦：无 halo，底缘 2px 强调线 */
.search-field:focus-within {
  background: var(--sidebar-control-focus);
  border-bottom-color: var(--sidebar-accent);
  box-shadow: inset 0 -1px 0 var(--sidebar-accent);
}

.search-icon {
  position: absolute;
  left: 9px;
  color: var(--text-faint);
  pointer-events: none;
}

.search-field input {
  width: 100%;
  height: 100%;
  min-width: 0;
  border: 0;
  border-radius: inherit;
  padding: 0 28px 0 30px;
  background: transparent;
  box-shadow: none;
  font-size: var(--font-md);
}

.search-field input:focus {
  border-color: transparent;
}

.search-field input::placeholder {
  color: var(--text-faint);
}

.search-clear {
  position: absolute;
  right: 4px;
  width: 22px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  color: var(--text-faint);
}

.search-clear:hover {
  color: var(--text);
  background: var(--sidebar-hover);
}

.sort-control {
  height: 24px;
  max-width: 116px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  padding: 0 5px;
  border: 1px solid var(--sidebar-control-border);
  border-radius: 4px;
  color: var(--text-faint);
  background: var(--sidebar-control);
  transition: color 150ms ease, background 150ms ease, box-shadow 150ms ease;
}

.sort-control:hover {
  color: var(--text-secondary);
  background: var(--sidebar-hover);
}

.sort-control:focus-within {
  color: var(--text);
  box-shadow: 0 0 0 2px var(--sidebar-focus-ring);
}

.sort-control.section-sort {
  position: relative;
  width: 23px;
  height: 23px;
  max-width: none;
  flex: 0 0 23px;
  justify-content: center;
  margin-left: 0;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: color 150ms ease, background 150ms ease, opacity 150ms ease;
}

.sec-row:hover .sort-control.section-sort,
.sec-row:focus-within .sort-control.section-sort,
.sort-control.section-sort:hover,
.sort-control.section-sort:focus-within,
.sort-control.section-sort.menu-open {
  opacity: 1;
  pointer-events: auto;
}

/* 弹层展开时保持触发器高亮，鼠标移入弹层后图标不消失 */
.sort-control.section-sort.menu-open {
  color: var(--text);
  background: var(--sidebar-hover);
}

/* 排序弹层：宽 152px 起，选项左右留白，当前项打勾 */
.sort-menu {
  position: fixed;
  z-index: var(--z-menu);
  min-width: 152px;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--card-bg) 92%, transparent);
  box-shadow: var(--shadow);
  backdrop-filter: saturate(150%) blur(20px);
  -webkit-backdrop-filter: saturate(150%) blur(20px);
  color: var(--text);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}

.sort-menu.ready {
  opacity: 1;
  pointer-events: auto;
}

.sort-menu-item {
  width: 100%;
  min-height: 30px;
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) 16px;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-md);
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}

.sort-menu-item:hover,
.sort-menu-item:focus {
  outline: 0;
  background: var(--bg-hover);
  color: var(--text);
}

.sort-menu-item[aria-checked='true'] {
  color: var(--text);
}

.sort-menu-check {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--sidebar-accent);
}

.sort-menu-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sort-menu-dir {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  justify-self: end;
  color: var(--text-faint);
}

.sort-menu-dir.active {
  color: var(--sidebar-accent);
}

.side-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 3px 10px 14px;
}

.side-scroll::-webkit-scrollbar {
  width: 6px;
  /* 滑块颜色交给全局 ::-webkit-scrollbar-thumb（--scrollbar 令牌），这里只收宽度 */
}

.sidebar-category {
  margin-bottom: 0;
}

.section-separator {
  height: 1px;
  margin: 10px 8px;
  background: var(--sidebar-hairline);
}

.section {
  margin-bottom: 1px;
}

.sec-row {
  position: relative;
  min-width: 0;
  height: 34px;
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 8px 0 6px;
  border-radius: 6px;
  user-select: none;
  transition: background 150ms ease;
}

.sec-row:hover {
  background: var(--sidebar-hover);
}

.sec-toggle {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border-radius: 6px;
  color: var(--text);
  text-align: left;
}

.sec-toggle:focus-visible,
.add-btn:focus-visible,
.sidebar-multi:focus-visible,
.sidebar-sort:focus-visible,
.sidebar-more:focus-visible,
.sidebar-new:focus-visible,
.sidebar-full:focus-visible,
.dir-tab:focus-visible,
.dir-subpill:focus-visible,
.dir-quick-btn:focus-visible,
.search-clear:focus-visible,
.batch-btn:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: 1px;
}

/*
 * 折叠箭头（2026-09-29）：旧版用「左侧一条 2px 灰竖线」表示展开状态，用户报障看不懂
 * （「也不叫分支吧，很突兀」）。改成所有人都认识的 ▸/▾：同一个 chevron-right 图标，
 * 展开时旋转 90°，既说明「这里能下拉」，也说明「现在展开着」。
 */
.toggle-chevron {
  flex: none;
  color: var(--text-faint);
  transition: transform 160ms cubic-bezier(0.2, 0, 0, 1), color 150ms ease;
}

.sec-row.expanded .toggle-chevron,
.sub-group.expanded > .sub-head .toggle-chevron {
  transform: rotate(90deg);
  color: var(--text-secondary);
}

.sec-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0;
}

.sec-actions {
  display: flex;
  align-items: center;
  gap: 1px;
}

.sec-count {
  min-width: 19px;
  flex-shrink: 0;
  padding: 0 3px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 18px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.add-btn {
  width: 23px;
  height: 23px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 4px;
  color: var(--text-faint);
  opacity: 0;
  transition: color 150ms ease, background 150ms ease, opacity 150ms ease;
}

.sec-row:hover .add-btn,
.sec-row:focus-within .add-btn,
.add-btn:focus-visible {
  opacity: 1;
}

.add-btn:hover {
  color: var(--text);
  background: var(--sidebar-active);
}

/* 触屏档的分区「更多」：替代 hover 才出现的导出/新建/上传三个图标，
   一个 44px 动作面板入口，避免 4 个 44px 按钮把类目名挤到 0 宽（折叠屏 214px 实测）。
   鼠标设备仍走原来的 hover 图标，这一颗不出现。 */
.sec-more {
  display: none;
  width: 23px;
  height: 23px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 4px;
  color: var(--text-faint);
  flex: 0 0 auto;
}

.sec-more:active {
  color: var(--text);
  background: var(--sidebar-active);
}

/*
 * 展开/收起的高度过渡。v-show 只能整块 display:none，展开是硬跳变（用户报障「下拉框拉下来
 * 很突兀」）；这里用 grid 的 0fr↔1fr 让高度真的动起来，收起动画结束后再靠 visibility 把内容
 * 移出 Tab 序列（否则键盘会 Tab 进看不见的行）。浏览器不支持 fr 插值时退化为原来的瞬间切换。
 */
.collapse {
  display: grid;
  grid-template-rows: 1fr;
  transition: grid-template-rows 200ms cubic-bezier(0.2, 0, 0, 1);
}

.collapse.collapsed {
  grid-template-rows: 0fr;
}

.collapse-inner {
  min-height: 0;
  overflow: hidden;
}

.collapse.collapsed > .collapse-inner {
  visibility: hidden;
  transition: visibility 0s linear 200ms;
}

/* 缩进导轨：一级分区内容缩进一格并带一条细分隔线，层级一眼看得出来 */
.sec-body {
  margin-left: 5px;
  padding: 2px 0 6px 13px;
  border-left: 1px solid var(--sidebar-hairline);
}

.sub-group {
  position: relative;
}

.sub-group + .sub-group {
  margin-top: 2px;
}

.sub-head {
  position: relative;
  display: flex;
  width: 100%;
  min-height: 30px;
  align-items: center;
  gap: 6px;
  padding: 0 8px 0 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-sm);
  font-weight: 500;
  letter-spacing: 0;
  text-align: left;
  cursor: pointer;
  user-select: none;
}

.sub-head:hover {
  color: var(--text);
  background: var(--sidebar-hover);
}

.sub-head.drop-target,
.sec-toggle.drop-target {
  background: color-mix(in srgb, var(--sidebar-accent) 15%, transparent);
  box-shadow: inset 0 0 0 2px var(--sidebar-accent);
  color: var(--sidebar-accent);
}

/* 外部文件拖入原始资料分区的落点高亮 */
.section.files-drop {
  outline: 2px dashed var(--sidebar-accent);
  outline-offset: -2px;
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--sidebar-accent) 8%, transparent);
}

.sub-head:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: 1px;
}

.sub-body {
  padding: 1px 0 4px 8px;
}

.sub-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sub-count {
  min-width: 19px;
  margin-left: auto;
  flex-shrink: 0;
  padding: 0 3px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 18px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

/*
 * AI 工作区那几行（本文件自己的 .page-row.log-row 标记）。
 * 选择器一律带上 .log-row：不这么写，父组件的 scoped 规则会连子组件（PageRow / FileRow）的
 * 根元素一起命中——子组件根元素同时带父作用域标记，两边规则同权重，最后就看谁先注入，
 * 结果是子组件的行高/圆角被这里悄悄盖掉（2026-09-29 手机版行高改不动就是这个原因）。
 */
.page-row.log-row {
  position: relative;
  height: 30px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px;
  border-radius: 6px;
  cursor: pointer;
  font-size: var(--font-sm);
  outline: none;
  transition: color 150ms ease, background 150ms ease, box-shadow 150ms ease;
}

.page-row.log-row:hover {
  background: var(--sidebar-hover);
}

.page-row.log-row:active {
  background: var(--press-bg);
}

.page-row.log-row:focus-visible {
  box-shadow: inset 0 0 0 2px var(--sidebar-accent);
}

.page-row.log-row.active {
  color: var(--text);
  background: var(--sidebar-selection);
  box-shadow: inset 0 0 0 1px var(--sidebar-selection-border);
  font-weight: 500;
}

/* Win11 NavigationView 选中指示条：行左缘 3px 圆角强调色 pill */
.page-row.log-row.active::before {
  content: '';
  position: absolute;
  top: 7px;
  bottom: 7px;
  left: 0;
  width: 3px;
  border-radius: 2px;
  background: var(--sidebar-accent);
}

.page-row.log-row.selected {
  background: var(--sidebar-selection-strong);
}

/* 图片拖到某个 md 条目上：行高亮，表示图片会成为这份内容的资产 */
.page-row.log-row.asset-drop-hot {
  background: var(--sidebar-selection-strong);
  box-shadow: inset 0 0 0 1.5px var(--sidebar-accent);
}

.page-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.log-file-icon {
  flex-shrink: 0;
  color: var(--text-faint);
}

.log-row {
  padding-left: 8px;
}

.none {
  margin: 2px 0;
  padding: 5px 8px 5px 20px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.batch-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 8px 10px;
  border-top: 1px solid var(--border);
  background: var(--bg-secondary);
}

.batch-count {
  flex: 1;
  min-width: 0;
  color: var(--accent-text);
  font-size: var(--fs-caption);
  font-weight: 600;
  white-space: nowrap;
}

.batch-btn {
  min-width: 40px;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--r-row);
  border: 1px solid var(--border);
  color: var(--text);
  background: var(--card-bg);
  font-size: var(--fs-caption);
  font-weight: 500;
}

.batch-btn.primary-btn {
  border-color: var(--action-solid);
  background: var(--action-solid);
  color: var(--on-action-solid);
}

.batch-btn:hover {
  color: var(--text);
  background: var(--sidebar-active);
}

.batch-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.batch-btn.danger {
  color: var(--danger);
}

.faint-btn {
  color: var(--text-faint);
}

.rise-enter-active,
.rise-leave-active {
  transition: transform 160ms ease, opacity 160ms ease;
}

.rise-enter-from,
.rise-leave-to {
  transform: translateY(8px);
  opacity: 0;
}

@media (max-width: 768px) {
  .sidebar-header {
    padding-top: 12px;
  }

  .add-btn {
    opacity: 0.82;
  }

  .sort-control.section-sort {
    opacity: 0.72;
    pointer-events: auto;
  }
}

/* 触屏（无 hover）：分区操作按钮、排序、日志行下载常显，769-1024px 触屏（折叠屏内屏）同样适用 */
@media (hover: none) and (pointer: coarse) {
  /*
   * 分区动作收口：手机上不再并排 4 个 44px 图标（原始资料 = 排序 + 导出 + 新建 + 上传 + 计数，
   * 合计 ~220px，320px 抽屉里已经吃掉整行，折叠屏 280px 常驻栏直接把「原始资料」压成 0 宽）。
   * 导出/新建/上传进 ⋯ 动作面板（AppContextMenu 在触屏是贴底面板），排序保留一颗 44px。
   */
  .add-btn {
    display: none;
  }

  .sec-more {
    display: flex;
    width: 44px;
    height: 44px;
  }

  .sec-more:active {
    background: var(--sidebar-active);
  }

  /* 搜索框 30px 在手机上太扁，点不准也看不清 */
  .search-field {
    height: 44px;
  }

  .search-field input {
    font-size: 14px;
  }

  /* 满窗头部在手机上不显示「Esc 收回」与「分栏扫描」说明：触屏没有 Esc，说明也挤位置；
     满窗头部有 minimize 按钮可收回。 */
  .kb-head > .kb-hint {
    display: none;
  }

  /* 满窗行：手指点得准（≥48dp） */
  .kb-row {
    min-height: 48px;
    align-items: center;
    padding-block: 8px;
  }

  .kb-sub-head,
  .kb-col-head {
    min-height: 48px;
  }

  .kb-row-time {
    padding-top: 0;
  }

  .add-btn {
    opacity: 0.82;
  }

  .sort-control.section-sort {
    opacity: 0.72;
    pointer-events: auto;
  }

  /* 以下是热区补足（桌面 hover 完全不受影响，这个媒体查询在鼠标设备上不匹配）。
     触屏目标按 44px 起步：抽屉在手机档最宽 320px（Home.vue），下面每处都留了余量说明。 */

  /* 标题栏三个 26px 图标按钮：彼此只隔 2px，热区各伸 1px 没有意义；
     更左还是 SyncButton（不归本文件管，不能伸过去抢它的点击），所以只能连视觉一起放大到 44px。
     代价是标题栏高 12px、actions 组宽 54px——320px 抽屉里「知识库」标题仍然放得下 */
  .sidebar-multi,
  .sidebar-sort,
  .sidebar-more,
  .sidebar-new,
  .sidebar-full {
    width: 40px;
    height: 40px;
  }

  /* 分类轨单行五等分 + @container 分档：触屏只撑高触控热区；
     横向内边距、标签简称与计数显隐都由底部的 @container sidebar-nav 统一决定 */
  .dir-tabs {
    gap: 1px;
  }

  .dir-tab {
    min-height: 34px;
  }

  .dir-subpill {
    min-height: 32px;
    padding: 4px 7px;
  }

  /* 触屏下图标快捷按钮保持方形内边距为 0，避免宽 padding 把 14px 图标挤出按钮 */
  .dir-quick-btn {
    width: 30px;
    height: 30px;
    min-height: 30px;
    padding: 0;
  }

  /* 搜索框里的清除键 22px：热区补到 44×36（纵向借搜索框上下的内边距，不会被裁切），
     横向往输入框的 padding-right(28px) 里伸，不会盖到已输入的文字 */
  .search-clear::after {
    content: '';
    position: absolute;
    inset: -7px -11px;
  }

  /* 分区行只有 32px，放不下 44px 的按钮：触屏撑到 44px。
     只影响 4 个分区标题行，不会把下面的页面/资料行撑高 */
  .sec-row {
    height: 44px;
  }

  /* 分区排序键与导出/新建/上传键都是 23px 的方块：同一行最多并排 4 个（原始资料），
     彼此只隔 1px，热区没法互相借位，只能各自长到 44px。
     4×44+3 + 计数 25 = 204px，320px 抽屉里仍留得下分区名（「原始资料」约 54px） */
  .sort-control.section-sort,
  .add-btn {
    width: 44px;
    height: 44px;
  }

  /* 子分组标题（人物/标记…）是整行按钮，但只有 ~20px 高、两行之间只隔 2px：
     撑到 44px 才不至于点「文档」结果展开「标记」 */
  .sub-head {
    min-height: 44px;
  }

  /* 触屏字号：抽屉里默认字号偏小（12.5px），手指点按的目标也偏扁。
     分区名与子分组名各上调一档，和系统字体的实际观感对齐（安卓系统字体多数比 Segoe UI 大一号）。 */
  .sec-name {
    font-size: 14px;
  }

  .sub-head {
    font-size: var(--font-md);
  }

  /* 按住时的反馈：触屏没有 hover，只有 :active 这一层（形状跟着各自圆角走，不会变方） */
  .sec-toggle:active,
  .sub-head:active {
    background: var(--press-bg);
  }

  /* 排序弹层是纯手指操作（点一下选一种排序），选项从 30px 撑到 44px */
  .sort-menu-item {
    min-height: 44px;
  }

  /* 多选操作栏在侧栏底部，26px 高偏小；热区补到 44px 而不撑高整条栏
     （栏高直接吃掉内容可视区，底部栏尤其明显） */
  .batch-btn {
    position: relative;
  }
  .batch-btn::after {
    content: '';
    position: absolute;
    inset: -9px -2px;
  }
}

/* 原生移动壳桥（如鸿蒙 ArkWeb 不命中 pointer: coarse）：顶栏按钮与分类胶囊按触屏热区兜底，
   横向放不下时由上面的 flex-wrap 整颗换行，绝不截字。
   注意：Vue scoped 只在末尾选择器加 data-v，不要写 :global(html.native-system-bars) .x
   （部分编译版本会把 :global 后的 .x 丢掉、把规则直接套到 html 上导致页面塌成 36px）。 */
html.native-system-bars .sidebar-multi,
html.native-system-bars .sidebar-sort,
html.native-system-bars .sidebar-more,
html.native-system-bars .sidebar-new,
html.native-system-bars .sidebar-full {
  width: 34px;
  height: 34px;
}

html.native-system-bars .dir-tabs {
  gap: 2px;
}

html.native-system-bars .dir-tab {
  min-height: 34px;
  padding-top: 4px;
  padding-bottom: 4px;
}

/* 分类轨宽度分档（容器查询）：容器是 .sidebar-inner，宽度约等于侧栏外宽减右缘 1px 边框。
   单行五等分、永不折行：
   - ≥358px：完整标签 + 计数（flex 按内容宽度分配，原始资料 169 也放得下）
   - ≥318px：完整标签，计数收起（默认 320px 窄栏仍显示「原始资料」）
   - <318px：极窄侧栏 / 手机窄抽屉用「资料」简称（与满窗筛选同口径）
   放在触屏与原生壳兜底规则之后：横向内边距与间距由档位统一，触屏/原生壳只撑热区高度。 */
.dir-tab {
  padding: 5px 2px;
  gap: 3px;
}

@container sidebar-nav (min-width: 318px) {
  .dir-tab-label-full { display: inline; }
  .dir-tab-label-short { display: none; }
}

@container sidebar-nav (min-width: 338px) {
  .dir-tab { padding: 5px 4px; }
}

@container sidebar-nav (min-width: 358px) {
  .dir-tabs { display: flex; }
  .dir-tab { flex: 1 1 auto; padding: 5px 5px; }
  .dir-tab-count { display: inline; }
}

@media (prefers-reduced-motion: reduce) {
  .search-field,
  .sec-row,
  .add-btn,
  .page-row,
  .toggle-chevron,
  .collapse,
  .rise-enter-active,
  .rise-leave-active {
    transition-duration: 0.01ms;
  }
}

/* ===================== 满窗目录（V2 分栏扫描，2026-10-03） =====================
   点标题栏那颗满窗按钮后，.sidebar 在 Home.vue 里铺满正文区（.layout.sidebar-full）；
   这里只负责面板内部的排布：一条头部 + 一条工具行 + 四列分栏，列内自己滚、子类吸顶。
   窄栏 232–420px 里长标题只能省略号（「一排页面看着一模一样，选不出要开哪一篇」），
   满窗给的正是宽度：标题折两行读完，右边留出更新时间。 */
.kb-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  color: var(--text);
  background: var(--bg);
}

.kb-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 52px;
  padding: 0 max(16px, calc((100% - 1080px) / 2));
  border-bottom: 1px solid var(--border);
}

.kb-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.kb-head-spacer {
  flex: 1;
  min-width: 0;
}

.kb-hint {
  color: var(--text-faint);
  font-size: var(--fs-small);
  white-space: nowrap;
}

.kb-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px max(16px, calc((100% - 1080px) / 2)) 8px;
}

.kb-search {
  flex: 0 1 340px;
  min-width: 120px;
  height: 32px;
  background: var(--card-bg);
}

.kb-chips {
  display: flex;
  align-items: center;
  gap: 6px;
}

.kb-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border-radius: 14px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--font-sm);
  white-space: nowrap;
}

.kb-chip:hover {
  background: var(--sidebar-active);
}

.kb-chip.on {
  background: var(--accent-soft);
  color: var(--sidebar-accent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sidebar-accent) 32%, transparent);
}

.kb-chip-n {
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

.kb-chip.on .kb-chip-n {
  color: inherit;
  opacity: 0.72;
}

.kb-cols {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  /*
   * 行高必须钉死在容器里（minmax(0, 1fr)），不能留给 auto：auto 行会被列内容撑到内容高度，
   * 60 行的列能把行撑成 1875px，整块溢出后被 .sidebar 的 overflow:hidden 剪掉——列内的
   * overflow-y:auto 永远等不到「内容比自身高」，滚动条也就永远不出现，看着就是「满窗不能下拉」
   * （2026-10-03 用户报障，根因在这一条）。≤1024px 的两行两列同样是隐式行，base 规则一并覆盖。
   */
  grid-auto-rows: minmax(0, 1fr);
  border-top: 1px solid var(--border);
}

/* 选了某个类型：只剩一列，让它占满（grid 的轨道数是固定的，不这么写会留三条空轨） */
.kb-cols.single {
  grid-template-columns: minmax(0, 1fr);
}

.kb-col {
  display: flex;
  flex-direction: column;
  /* 网格项默认 min-height:auto，不给 0 的话列仍会被内容顶高，把滚动条挤没（同上） */
  min-height: 0;
  min-width: 0;
  border-right: 1px solid var(--border);
}

.kb-col:last-child {
  border-right: 0;
}

.kb-col-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 42px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-secondary);
}

/* 列头主体（chevron + 列名 + 数量）整块可点：点一下收起/展开这一片分区 */
.kb-col-toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 100%;
  color: inherit;
  text-align: left;
}

.kb-col-toggle:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: 1px;
  border-radius: 4px;
}

/* 与窄栏同一套 ▸/▾ 语言：展开时旋转 90°（.toggle-chevron 本体在窄栏那段定义） */
.kb-col:not(.folded) .kb-col-toggle .toggle-chevron,
.kb-sub-head[aria-expanded='true'] .toggle-chevron {
  transform: rotate(90deg);
  color: var(--text-secondary);
}

/* 收起的分区：只留列头（列名 + 数量 + 排序），正文让位——轨道宽度在 fullColsStyle 里给 auto */
.kb-col.folded .kb-col-head {
  padding: 0 8px;
}

.kb-col.folded .kb-col-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kb-col-name {
  font-size: 13.5px;
  font-weight: 600;
}

/* 列头跟着类型色走（与首页「最近更新」的类型徽章同一套令牌） */
.kb-col-name.concept { color: var(--badge-concept); }
.kb-col-name.entity { color: var(--badge-entity); }
.kb-col-name.note { color: var(--badge-note); }
.kb-col-name.idea { color: var(--badge-idea); }
.kb-col-name.archived { color: var(--text-faint); }

.kb-col-count {
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 18px;
  font-variant-numeric: tabular-nums;
}

/* 列头排序按钮：满窗里鼠标不悬停也要看得见（列头是「这一列怎么排」的入口） */
.kb-col-sort {
  opacity: 1;
}

/*
 * 列体不给上内边距：吸顶抬头（.kb-sub-head）只能粘到「内容区上沿」，列体一旦有 padding-top，
 * 抬头吸住后与列头之间就会留出那几像素，滚动的行正好从缝里穿过去（2026-10-05 用户报障：
 * 「副标题被拉上去之后跟上面的一级标题中间有个缝」）。静止时那点呼吸位改由第一个类目自己给
 * （见下面的 .kb-group:first-child 两条），观感不变、吸顶时无缝。
 */
.kb-col-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 8px 18px;
}

/* 静止时列体顶部原本是「6px 内边距 + 4px 抬头外边距」＝10px 呼吸位，挪到这里原样保留 */
.kb-group:first-child > .kb-sub-head {
  margin-top: 10px;
}

/* 单组平铺的列（概念 / 归档）没有副标题，呼吸位就落在第一行自己身上 */
.kb-group:first-child > .kb-row:first-child {
  margin-top: 6px;
}

/*
 * 二级类目自己的块：吸顶抬头（.kb-sub-head）的 sticky 包含块就是它，
 * 于是滚出这一块时抬头被下一块顶走——同一时刻只有一个抬头停在列体顶部。
 * 平铺（不给包裹层）时包含块变成整列列体，所有抬头会一起粘在顶上叠字：
 * 2026-10-04 用户报障「人物会重叠到客户那个标题上」「副标题都看不清了」。
 * flow-root 建 BFC 只为两点：挡住外边距塌陷（抬头的 4px 上边距不会漏到块外），
 * 且不引入 overflow——sticky 遇到 overflow:hidden 祖先会直接失效。
 */
.kb-group {
  display: flow-root;
  min-width: 0;
}

.kb-sub-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 28px;
  margin: 4px 0 1px;
  padding: 0 6px;
  border: 0;
  border-radius: 6px;
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

/*
 * 悬停底色必须不透明：抬头底下正滚着这一组的行（sticky 就是干这个的），
 * 半透明底色会让行文字透上来，标题立刻看不清。--bg-secondary 与列头同一档灰，是实色。
 */
.kb-sub-head:hover {
  background: var(--bg-secondary);
  color: var(--text);
}

.kb-sub-head:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: -2px;
}

.kb-sub-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kb-sub-head .kb-col-count {
  margin-left: auto;
}

.kb-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  color: var(--text);
  font-size: var(--font-md);
  text-align: left;
  /* 与窄栏行一致：长按是 App 的多选/菜单手势，不能被 WebView 原生文本选择抢走 */
  user-select: none;
  -webkit-user-select: none;
}

.kb-row:hover {
  background: var(--sidebar-hover);
}

.kb-row:active {
  background: var(--press-bg);
}

.kb-row.active {
  background: var(--sidebar-selection);
  box-shadow: inset 0 0 0 1px var(--sidebar-selection-border);
}

/* 满窗里标题折两行读完（窄栏那一行的省略号正是本次要解决的问题） */
.kb-row-title {
  flex: 1;
  min-width: 0;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  line-height: 1.45;
}

.kb-row-time {
  flex: 0 0 auto;
  padding-top: 2px;
  color: var(--text-faint);
  font-size: 10.5px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

/*
 * 原始资料行的状态标（已提炼 / 提炼中 / 提炼失败 / 提取失败…）：配色沿用窄栏 FileRow 的行尾状态位
 * （成功色 = 已提炼、强调色 = 提炼中、告警色 = 失败），只把文字留在标题与时间之间，不占圆点。
 */
.kb-row-mark {
  flex: 0 0 auto;
  padding-top: 2px;
  color: var(--text-faint);
  font-size: 10.5px;
  white-space: nowrap;
}

.kb-row-mark.success { color: var(--success); }
.kb-row-mark.running,
.kb-row-mark.extracted { color: var(--accent-text); }
.kb-row-mark.failed { color: var(--danger); }
.kb-row-mark.warning { color: var(--warning); }
.kb-row-mark.muted { color: var(--text-faint); }

.kb-row:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: -2px;
}

/* 769–1024px（折叠屏内屏/平板竖屏）：四列变两行两列，头部那句说明先让位。
   行高不用在这里再写一遍：上面 base 的 grid-auto-rows 管的就是隐式行 */
@media (max-width: 1024px) {
  .kb-cols {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .kb-head,
  .kb-toolbar {
    padding-left: 14px;
    padding-right: 14px;
  }

  .kb-head h2 + .kb-hint {
    display: none;
  }
}

/* ≤768px（手机）：分栏在这么窄的屏上没有意义，退回「一条竖列 + 分区标题」，
   仍是满窗铺满，只是排布从分栏回到列表。 */
@media (max-width: 768px) {
  .kb-cols {
    display: block;
    overflow-y: auto;
  }

  .kb-col {
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }

  .kb-col:last-child {
    border-bottom: 0;
  }

  .kb-col-body {
    overflow: visible;
  }

  .kb-toolbar {
    flex-wrap: wrap;
  }

  .kb-chips {
    max-width: 100%;
    overflow-x: auto;
  }

  .kb-toolbar > .kb-hint {
    display: none;
  }
}
</style>
