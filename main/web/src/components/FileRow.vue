<template>
  <div
    class="page-row file-row"
    :class="{ active: !selectionMode && active, selected: selectionMode && selected, 'has-document-date': documentName.date }"
    role="button"
    :aria-label="[documentName.dateLabel, documentName.name].filter(Boolean).join(' ')"
    tabindex="0"
    @click="onClick"
    @keydown.enter.self="onClick"
    @keydown.space.self.prevent="onClick"
    @contextmenu.prevent="onRowContextMenu"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="endPress"
    @pointercancel="endPress"
    @pointerleave="endPress"
  >
    <div class="file-copy">
      <span class="page-title" v-tooltip.auto="file.name">{{ documentName.name }}</span>
      <span class="row-meta" :class="{ 'row-meta-with-actions': !selectionMode }">
        <span v-if="sectionLabel" class="type-chip" :class="sectionTone || 'raw'">{{ sectionLabel }}</span>
        <span class="file-ext-tag" :class="fileIconClass(file.ext)">
          <Icon :name="fileIcon(file.ext)" :size="12" :stroke-width="1.8" />
          <span>{{ extBadge }}</span>
        </span>
        <time v-if="documentName.date" class="file-date" :datetime="documentName.date">{{ documentName.date.replace(/-/g, '.') }}</time>
        <span
          v-if="distill"
          class="status-text distill-flag"
          :class="distill.kind"
          v-tooltip="distill.kind === 'running' ? '正在后台提炼这条灵感' : '提炼失败：原文已保存，进灵感页可重新提炼'"
        >
          <AppSpinner v-if="distill.kind === 'running'" :size="10" />
          {{ distill.label }}
        </span>
        <span
          v-else-if="job"
          class="status-text ingest-progress"
          v-tooltip="job.detail || job.stage"
        >
          {{ job.stage }} {{ job.progress }}%
        </span>
        <span
          v-else-if="file.distilled"
          class="status-text distilled"
          v-tooltip="'已由外部 Agent 提炼入库（来源证据抽屉可复核）'"
        >已提炼</span>
        <span
          v-else-if="file.extractionStatus === 'failed'"
          class="status-text failed"
          v-tooltip="file.extractionError ? `提取失败：${humanError(file.extractionError)}` : '提取失败，可重试'"
        >提取失败</span>
        <span
          v-else-if="file.extractionStatus === 'partial'"
          class="status-text warning"
          v-tooltip="file.extractionError || '部分页面无文字层，识别交由外部 Agent'"
        >部分提取</span>
        <span
          v-else-if="file.extractionStatus === 'completed'"
          class="status-text extracted"
          v-tooltip="'文字已提取，可被检索；提炼由外部 Agent 处理'"
        >已提取</span>
        <span
          v-else-if="file.extractionStatus"
          class="status-text unsupported"
          v-tooltip="'待提取'"
        >待提取</span>
      </span>
    </div>

    <span v-if="!selectionMode" class="row-actions" @click.stop>
      <a
        class="row-action-link"
        :href="downloadUrl"
        v-tooltip="`下载 ${file.name}`"
        :aria-label="`下载 ${file.name}`"
      >
        <Icon name="download" :size="13" />
      </a>
      <button type="button" v-tooltip="'删除'" aria-label="删除" @click="$emit('remove', file)">
        <Icon name="trash" :size="13" />
      </button>
    </span>

    <!-- 触屏无 hover：非多选态以 ⋯ 常显按钮唤起操作菜单 -->
    <button
      v-if="!selectionMode"
      class="row-kebab"
      type="button"
      aria-label="更多操作"
      @pointerdown.stop
      @click.stop="onKebab"
    >
      <Icon name="more" :size="15" />
    </button>

    <!-- 按需多选圆形勾选圈：默认 0px 不显示，仅进入多选后出现在行右侧 -->
    <span
      class="check"
      :class="{ visible: selectionMode || selected, on: selected }"
      @pointerdown.stop
      @click.stop="$emit('toggle-select', file)"
    >
      <Icon v-if="selected" name="check" :size="11" :stroke-width="2.4" />
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import Icon from './Icon.vue';
import AppSpinner from './ui/AppSpinner.vue';
import { humanError } from '../lib/ingestError';
import { documentFileTitle } from '../lib/documentTitle';
import { isTouchPointer } from '../lib/pointer';
import { createLongPress } from '../lib/longPress';
import { haptic } from '../lib/haptics';

const props = defineProps<{
  file: any;
  active: boolean;
  selected?: boolean;
  selectionMode?: boolean;
  sectionLabel?: string;
  sectionTone?: 'raw' | 'idea';
  job?: any;
  distill?: { label: string; kind: 'running' | 'failed' } | null;
}>();
const emit = defineEmits([
  'open', 'toggle-select', 'remove', 'context-menu', 'long-press',
]);

const documentName = computed(() => documentFileTitle(props.file.name));
const extBadge = computed(() => {
  const ext = String(props.file.ext || '').toLowerCase();
  if (ext === 'markdown') return 'MD';
  if (ext === 'docx') return 'DOC';
  if (ext === 'xlsx') return 'XLS';
  if (ext === 'pptx') return 'PPT';
  return ext ? ext.toUpperCase() : 'FILE';
});

const longPress = createLongPress({
  onLongPress: () => {
    haptic('tap');
    emit('long-press', props.file);
  },
});

const downloadUrl = computed(() => `/api/files/download?path=${encodeURIComponent(props.file.path)}`);

function onPointerDown(e: PointerEvent) {
  longPress.start(e);
}

function onPointerMove(e: PointerEvent) {
  longPress.move(e);
}

function endPress() {
  longPress.end();
}

function onClick() {
  if (longPress.consumeClick()) return;
  if (props.selectionMode) emit('toggle-select', props.file);
  else emit('open', props.file);
}

function emitContextMenu(x: number, y: number) {
  emit('context-menu', { x, y, file: props.file });
}

function onRowContextMenu(e: MouseEvent) {
  e.preventDefault();
  if (isTouchPointer()) return;
  emitContextMenu(e.clientX, e.clientY);
}

function onKebab(e: MouseEvent) {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  emitContextMenu(rect.right, rect.bottom);
}

function fileIcon(ext: string): string {
  if (['md', 'markdown'].includes(ext)) return 'markdown';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image';
  if (['docx', 'doc'].includes(ext)) return 'word';
  if (['xlsx', 'xls'].includes(ext)) return 'excel';
  if (['pptx', 'ppt'].includes(ext)) return 'ppt';
  return 'attach';
}

function fileIconClass(ext: string): string {
  if (['md', 'markdown'].includes(ext)) return 'is-md';
  if (ext === 'pdf') return 'is-pdf';
  if (['docx', 'doc'].includes(ext)) return 'is-word';
  if (['xlsx', 'xls'].includes(ext)) return 'is-excel';
  if (['pptx', 'ppt'].includes(ext)) return 'is-ppt';
  return '';
}
</script>

<style scoped>
.page-row {
  position: relative;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--r-control);
  border: 1px solid transparent;
  cursor: pointer;
  font-size: var(--fs-body);
  outline: none;
  transition: color var(--motion-fast) var(--ease-standard),
    background var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard);
  touch-action: pan-y;
  -webkit-touch-callout: none;
  user-select: none;
  -webkit-user-select: none;
}
.page-row:hover { background: var(--sidebar-hover); }
.page-row:focus-visible { box-shadow: inset 0 0 0 2px var(--sidebar-accent); }
.page-row.active,
.page-row.selected {
  background: var(--sidebar-selection);
  border-color: var(--sidebar-selection-border);
}
.page-row.active .page-title { font-weight: 500; }
.page-row.long-pressing { background: var(--press-bg); }

.file-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.page-title {
  color: var(--text);
  line-height: 1.44;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--fs-caption);
  color: var(--text-faint);
}
/* 悬停操作胶囊常驻在元信息带右侧（标题下方）：提前留出胶囊宽度，显隐不换行不位移 */
.row-meta.row-meta-with-actions { padding-right: 50px; }

.type-chip {
  padding: 1px 6px;
  border-radius: var(--r-chip);
  font-size: var(--fs-caption);
  font-weight: 500;
  line-height: 1.45;
  background: var(--badge-note-soft);
  color: var(--badge-note);
}
.type-chip.idea { background: var(--badge-idea-soft); color: var(--badge-idea); }

.file-ext-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 5px;
  border-radius: var(--r-chip);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  line-height: 1.4;
}
.file-ext-tag.is-md { color: var(--file-markdown); }
.file-ext-tag.is-word { color: var(--file-word); }
.file-ext-tag.is-excel { color: var(--file-excel); }
.file-ext-tag.is-ppt { color: var(--file-ppt); }
.file-ext-tag.is-pdf { color: var(--file-pdf); }

.file-date {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.status-text {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--fs-caption);
  font-weight: 500;
  white-space: nowrap;
}
.status-text.distilled { color: var(--success); }
.status-text.extracted { color: var(--accent-text); }
.status-text.warning { color: var(--warning); }
.status-text.failed { color: var(--danger); }
.status-text.unsupported { color: var(--text-faint); }
.status-text.running { color: var(--accent-text); }
.ingest-progress {
  padding: 0 5px;
  border-radius: var(--r-chip);
  color: var(--accent-text);
  background: var(--accent-soft);
  font-variant-numeric: tabular-nums;
}

/* 桌面悬停浮出操作胶囊：落在行尾元信息带（标题下方），不压标题；
   高度 24px 与元信息行齐平，只占元信息带与行底留白，不侵入标题 */
.row-actions {
  position: absolute;
  right: 6px;
  bottom: 2px;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0;
  border-radius: var(--r-row);
  border: 1px solid var(--border);
  background: var(--card-bg);
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--motion-fast) var(--ease-standard);
}
.page-row:hover .row-actions,
.page-row:focus-within .row-actions {
  opacity: 1;
  pointer-events: auto;
}
.row-actions button,
.row-action-link {
  width: 22px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: var(--r-chip);
  color: var(--text-faint);
  text-decoration: none;
}
.row-actions button:hover,
.row-actions button:focus-visible,
.row-action-link:hover,
.row-action-link:focus-visible {
  color: var(--text);
  background: var(--sidebar-active);
  outline: none;
}

/* 右侧按需圆形勾选圈：默认 0px 不占位 */
.check {
  display: none;
  width: 19px;
  height: 19px;
  flex-shrink: 0;
  border: 1.5px solid var(--border-strong);
  border-radius: 999px;
  background: var(--card-bg);
  align-items: center;
  justify-content: center;
  color: var(--on-accent);
  transition: background var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard);
}
.check.visible { display: inline-flex; }
.page-row:hover .check.visible { border-color: var(--accent-text); }
.check.on,
.page-row.selected .check {
  background: var(--accent-text);
  border-color: var(--accent-text);
}

.row-kebab { display: none; }

@media (hover: none) and (pointer: coarse) {
  .page-row {
    height: auto;
    min-height: 44px;
    padding: 10px 10px;
  }
  .page-row:active { background: var(--press-bg); }
  .row-actions { display: none; }
  .row-meta.row-meta-with-actions { padding-right: 0; }
  .row-kebab {
    position: relative;
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: var(--r-row);
    color: var(--text-faint);
  }
  .row-kebab::after {
    content: '';
    position: absolute;
    inset: -8px;
  }
  .row-kebab:active {
    color: var(--text);
    background: var(--sidebar-active);
  }
  .page-title {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

@media (prefers-reduced-motion: reduce) {
  .page-row,
  .check,
  .row-actions {
    transition-duration: 0.01ms;
  }
}
</style>
