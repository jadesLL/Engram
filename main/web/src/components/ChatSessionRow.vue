<template>
  <div
    class="session-row"
    :class="{
      active,
      running: session.running,
      selected,
      managing,
      archived: Boolean(session.archived),
      pinned: Boolean(session.pinned),
      dragging,
      'drop-before': dropBefore,
      'drop-after': dropAfter,
    }"
    :draggable="draggable"
    @dragstart="onDragStart"
    @dragend="emit('dragend')"
    @dragover="emit('drag-over', $event)"
    @drop.prevent="emit('drop', $event)"
  >
    <template v-if="renaming && !managing">
      <input
        ref="renameEl"
        v-model="renameDraft"
        class="session-rename"
        type="text"
        aria-label="会话标题"
        @keydown.enter.prevent="commitRename"
        @keydown.esc.prevent="emit('cancel-rename')"
        @blur="commitRename"
      />
    </template>
    <template v-else>
      <button
        class="session-open"
        type="button"
        @click="managing ? emit('toggle-select', session) : emit('open', session.id)"
      >
        <span v-if="managing" class="session-check" :class="{ on: selected }" aria-hidden="true">
          <Icon v-if="selected" name="check" :size="11" />
        </span>
        <span class="session-title">{{ session.title }}</span>
        <span class="session-sub">
          <span v-if="session.running" class="session-state running">
            <AppSpinner :size="11" /> 回复中
          </span>
          <span v-else-if="!archived && chat.unread[session.id]" class="session-state unread">新回复</span>
          <span
            v-else-if="!archived && badge"
            class="session-state"
            :class="badge.kind"
            v-tooltip="badge.tooltip"
          >{{ badge.text }}</span>
          <span v-else-if="archived" class="session-state archived">已归档</span>
          <span v-else-if="session.titleSource === 'auto'" class="session-state auto" v-tooltip="'标题由内置 Agent 按内容自动生成'">自动命名</span>
          <span class="session-time">{{ formatSessionTime(session.updatedAt) }}</span>
        </span>
      </button>
      <template v-if="!managing">
        <button
          v-if="showPin"
          class="session-action pin"
          :class="{ on: session.pinned }"
          type="button"
          v-tooltip="session.pinned ? '取消置顶' : '置顶'"
          :aria-label="session.pinned ? '取消置顶' : '置顶'"
          :aria-pressed="Boolean(session.pinned)"
          @click.stop="emit('pin', session)"
        >
          <Icon name="pin" :size="13" />
        </button>
        <button
          v-if="!archived && chat.autoArchiveSupported"
          class="session-action"
          type="button"
          :disabled="session.running"
          v-tooltip="session.running ? '正在回复，停止后才能归档' : '归档会话'"
          aria-label="归档会话"
          @click="emit('archive', session)"
        >
          <Icon name="archive" :size="13" />
        </button>
        <button
          v-if="archived && chat.autoArchiveSupported"
          class="session-action"
          type="button"
          v-tooltip="'恢复会话'"
          aria-label="恢复会话"
          @click="emit('restore', session)"
        >
          <Icon name="restore" :size="13" />
        </button>
        <button
          v-if="!archived"
          class="session-action"
          type="button"
          v-tooltip="'重命名'"
          aria-label="重命名会话"
          @click="emit('rename', session)"
        >
          <Icon name="pencil" :size="13" />
        </button>
        <button
          class="session-action danger"
          type="button"
          v-tooltip="'删除会话'"
          aria-label="删除会话"
          @click="emit('remove', session)"
        >
          <Icon name="trash" :size="13" />
        </button>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import Icon from './Icon.vue';
import AppSpinner from './ui/AppSpinner.vue';
import { useChatStore, type ChatSession } from '../stores/chat';
import { formatSessionTime } from '../lib/chatTime';
import type { SessionSourceBadge } from '../lib/sessionSource';

/**
 * 历史对话列表的一行（2026-11-30 从 ChatSessionPanel 抽出）：
 * 置顶区、自定义分组、未分组与已归档共用同一份行 UI，操作通过事件回给面板。
 */
const props = defineProps<{
  session: ChatSession;
  active?: boolean;
  selected?: boolean;
  managing?: boolean;
  renaming?: boolean;
  draggable?: boolean;
  dragging?: boolean;
  /** 拖放位置提示：插在这一行之前 / 之后 */
  dropBefore?: boolean;
  dropAfter?: boolean;
  badge?: SessionSourceBadge | null;
  /** 是否显示置顶按钮（系统会话/已归档不显示） */
  showPin?: boolean;
}>();

const emit = defineEmits<{
  (e: 'open', id: string): void;
  (e: 'toggle-select', session: ChatSession): void;
  (e: 'pin', session: ChatSession): void;
  (e: 'archive', session: ChatSession): void;
  (e: 'restore', session: ChatSession): void;
  (e: 'rename', session: ChatSession): void;
  (e: 'remove', session: ChatSession): void;
  (e: 'commit-rename', id: string, title: string): void;
  (e: 'cancel-rename'): void;
  (e: 'dragstart', session: ChatSession, event: DragEvent): void;
  (e: 'dragend'): void;
  (e: 'drag-over', event: DragEvent): void;
  (e: 'drop', event: DragEvent): void;
}>();

const chat = useChatStore();
const archived = computed(() => Boolean(props.session.archived));

const renameEl = ref<HTMLInputElement | null>(null);
const renameDraft = ref('');

watch(
  () => props.renaming,
  (renaming) => {
    if (!renaming) return;
    renameDraft.value = props.session.title;
    void nextTick(() => renameEl.value?.focus());
  },
  { immediate: true }
);

function commitRename() {
  if (!props.renaming) return;
  emit('commit-rename', props.session.id, renameDraft.value);
}

function onDragStart(event: DragEvent) {
  if (!props.draggable || archived.value) {
    event.preventDefault();
    return;
  }
  event.dataTransfer?.setData('text/plain', props.session.id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  emit('dragstart', props.session, event);
}
</script>

<style scoped>
.session-row {
  display: flex;
  align-items: center;
  gap: 2px;
  border: 1px solid transparent;
  border-radius: 8px;
  transition: box-shadow 120ms ease;
}

.session-row:hover {
  background: var(--bg-secondary);
}

.session-row.active {
  border-color: color-mix(in srgb, var(--accent) 24%, var(--border));
  background: var(--accent-soft);
}

.session-row.running .session-title {
  font-weight: 600;
}

.session-row.pinned {
  border-left-color: color-mix(in srgb, var(--accent) 38%, transparent);
}

.session-row[draggable='true'] {
  cursor: grab;
}

.session-row.dragging {
  opacity: 0.5;
}

.session-row.drop-before {
  box-shadow: inset 0 2px 0 var(--accent);
}

.session-row.drop-after {
  box-shadow: inset 0 -2px 0 var(--accent);
}

/* 管理态勾选：整行都是热区（触屏 44px 由行高保证），小方块只做视觉 */
.session-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--on-accent);
}

.session-check.on {
  border-color: var(--accent);
  background: var(--accent);
}

.session-row.managing .session-open {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 6px;
}

.session-row.managing .session-title {
  flex: 1;
}

.session-row.managing .session-sub {
  flex-basis: 100%;
  padding-left: 22px;
}

.session-row.selected {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--border));
  background: var(--accent-soft);
}

/* 已归档：标题与状态都弱化半档，和活跃会话区分开 */
.session-row.archived .session-title {
  color: var(--text-secondary);
}

.session-state.archived {
  color: var(--text-faint);
}

.session-open {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border: none;
  background: none;
  text-align: left;
  cursor: pointer;
}

.session-title {
  overflow: hidden;
  color: var(--text);
  font-size: var(--font-sm);
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.session-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-state {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg);
  font-size: var(--fs-caption);
}

.session-state.running {
  color: var(--accent-text);
}

.session-state.unread {
  background: var(--accent-text);
  color: var(--on-accent);
}

.session-state.auto {
  color: var(--text-faint);
}

/* 来源徽标：本机（中性灰）与别端（描边）——一眼看出这个会话是在哪台设备上产生的 */
.session-state.local {
  color: var(--text-faint);
}

.session-state.foreign {
  color: var(--text-faint);
  border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
}

.session-time {
  margin-left: auto;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.session-action {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 4px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
  /* 桌面端悬停才露出整理按钮，列表一眼看过去更干净；触屏没有悬停，常显（见底部媒体查询） */
  opacity: 0;
  transition: opacity 0.13s ease, background 0.13s ease, color 0.13s ease;
}

.session-row:hover .session-action,
.session-row:focus-within .session-action {
  opacity: 1;
}

.session-action:hover {
  background: var(--bg);
  color: var(--text);
}

.session-action.pin.on {
  color: var(--accent-text);
  opacity: 1;
}

/* 正在回复的会话不能归档：按钮保留但在悬停时也是灰的，避免看起来可点 */
.session-action:disabled,
.session-row:hover .session-action:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.session-action:disabled:hover {
  background: none;
  color: var(--text-faint);
}

.session-action.danger:hover {
  color: var(--danger);
}

.session-rename {
  flex: 1;
  min-width: 0;
  margin: 4px 6px;
  padding: 4px 6px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: var(--font-sm);
}

/* 触屏（无 hover + 粗指针）：桌面靠悬停才露出来的按钮必须常显，热区还要补到 44px */
@media (hover: none) and (pointer: coarse) {
  .session-action {
    opacity: 1;
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }

  .session-row.managing .session-open {
    min-height: 44px;
  }
}
</style>
