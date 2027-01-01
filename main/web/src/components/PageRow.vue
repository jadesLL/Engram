<template>
  <div
    class="page-row"
    :class="{ active: !selectionMode && active, selected: selectionMode && selected }"
    role="button"
    tabindex="0"
    :draggable="!touch && !selectionMode"
    @click="onClick"
    @keydown.enter.self="onClick"
    @keydown.space.self.prevent="onClick"
    @dragstart="onDragStart"
    @dragend="$emit('drag-end')"
    @contextmenu.prevent="onContextMenu"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="endPress"
    @pointercancel="endPress"
    @pointerleave="endPress"
  >
    <div class="row-main">
      <span class="page-title" v-tooltip.auto="page.title">{{ page.title }}</span>
      <span class="row-meta" :class="{ 'row-meta-with-actions': !selectionMode }">
        <span v-if="badgeLabel" class="type-chip" :class="badgeTone || 'note'">{{ badgeLabel }}</span>
        <span class="page-time">{{ timeText }}</span>
      </span>
    </div>

    <span v-if="!selectionMode" class="row-actions" @click.stop>
      <a
        class="row-action-link"
        :href="downloadUrl"
        v-tooltip="`下载 ${page.title}`"
        :aria-label="`下载 ${page.title}`"
      >
        <Icon name="download" :size="13" />
      </a>
      <button
        v-if="page.path.startsWith('Wiki/归档/')"
        type="button"
        v-tooltip="'取消归档'"
        aria-label="取消归档"
        @click="$emit('unarchive', page)"
      >
        <Icon name="restore" :size="13" />
      </button>
      <button v-else type="button" v-tooltip="'归档'" aria-label="归档" @click="$emit('archive', page)">
        <Icon name="archive" :size="13" />
      </button>
      <button type="button" v-tooltip="'删除'" aria-label="删除" @click="$emit('remove', page)">
        <Icon name="trash" :size="13" />
      </button>
    </span>

    <!-- 触屏无 hover：非多选态以 ⋯ 常显按钮唤起与右键相同的操作菜单 -->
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

    <!-- 按需多选圆形勾选圈：默认完全不显示不占位（0px），仅进入多选后出现在行右侧 -->
    <span
      class="check"
      :class="{ visible: selectionMode || selected, on: selected }"
      @pointerdown.stop
      @click.stop="$emit('toggle-select', page)"
    >
      <Icon v-if="selected" name="check" :size="11" :stroke-width="2.4" />
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import Icon from './Icon.vue';
import { relativeTimeText } from '../lib/pageTime';
import { isTouchPointer, useTouchPointer } from '../lib/pointer';
import { createLongPress } from '../lib/longPress';
import { haptic } from '../lib/haptics';

const props = defineProps<{
  page: any;
  active: boolean;
  selected?: boolean;
  selectionMode?: boolean;
  badgeLabel?: string;
  badgeTone?: 'concept' | 'entity' | 'archived' | 'note';
}>();
const emit = defineEmits([
  'open', 'archive', 'unarchive', 'remove', 'toggle-select',
  'drag-start', 'drag-end', 'context-menu', 'long-press',
]);

/**
 * 触屏（无 hover + 粗指针）：拖拽、右键都不可用，改用「长按 500ms 进多选 + 行尾 ⋯ 菜单」。
 * 桌面端点击顶栏「多选」按钮或右击条目→「多选」进入多选态。
 */
const touch = useTouchPointer();

/** 下载走 /api/files/download：页面正文引用的图片一并打包成 zip（页面 + assets/）。 */
const downloadUrl = computed(() => `/api/files/download?path=${encodeURIComponent(props.page.path)}`);

const longPress = createLongPress({
  onLongPress: () => {
    haptic('tap');
    emit('long-press', props.page);
  },
});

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
  if (props.selectionMode) emit('toggle-select', props.page);
  else emit('open', props.page);
}

function onDragStart(e: DragEvent) {
  if (touch.value || props.selectionMode) {
    e.preventDefault();
    return;
  }
  if (!e.dataTransfer) return;
  e.dataTransfer.setData('text/plain', props.page.id);
  e.dataTransfer.effectAllowed = 'move';
  emit('drag-start', props.page);
}

function onContextMenu(e: MouseEvent) {
  e.preventDefault();
  if (isTouchPointer()) return;
  emit('context-menu', { x: e.clientX, y: e.clientY, page: props.page });
}

function onKebab(e: MouseEvent) {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  emit('context-menu', { x: rect.right, y: rect.bottom, page: props.page });
}

const timeText = computed(() => relativeTimeText(props.page.updated_at));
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

.row-main {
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
.row-meta.row-meta-with-actions { padding-right: 74px; }

.type-chip {
  padding: 1px 6px;
  border-radius: var(--r-chip);
  font-size: var(--fs-caption);
  font-weight: 500;
  line-height: 1.45;
  background: var(--badge-note-soft);
  color: var(--badge-note);
}
.type-chip.concept { background: var(--badge-concept-soft); color: var(--badge-concept); }
.type-chip.entity { background: var(--badge-entity-soft); color: var(--badge-entity); }
.type-chip.archived { background: var(--bg-tertiary); color: var(--text-faint); }

.page-time {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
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
  background: var(--sidebar-active);
  color: var(--text);
  outline: none;
}

/* 右侧按需圆形勾选圈：默认完全隐藏（0px），仅多选模式显露 */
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
