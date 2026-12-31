<template>
  <div v-if="request" class="inbox-card inbox-request-card">
    <div class="ic-head">
      <span class="ic-badge"><Icon name="inbox" :size="15" /></span>
      <div class="ic-heading">
        <b class="ic-title">收集箱提炼</b>
        <span class="ic-sub">已交给 Agent 处理</span>
      </div>
      <span class="ic-status" :class="`tone-${status.tone}`" v-tooltip="status.detail || undefined">
        <AppSpinner v-if="status.live" :size="10" />
        <Icon v-else-if="status.tone === 'ok'" name="check" :size="11" />
        <Icon v-else-if="status.tone === 'error' || status.tone === 'warn'" name="alert" :size="11" />
        {{ status.label }}
      </span>
    </div>
    <div class="ic-file">
      <span class="ic-file-icon"><Icon :name="fileKind.icon" :size="14" /></span>
      <span class="ic-file-name" :title="request.path">{{ request.name }}</span>
      <span class="ic-file-ext">{{ fileKind.label }}</span>
    </div>
    <div class="ic-foot">
      <span class="ic-path" :title="request.path">{{ request.path }}</span>
      <button
        v-if="prompt"
        class="ic-link"
        type="button"
        :aria-expanded="showPrompt"
        @click="showPrompt = !showPrompt"
      >{{ showPrompt ? '收起任务指令' : '查看任务指令' }}</button>
    </div>
    <pre v-if="showPrompt && prompt" class="ic-prompt">{{ prompt }}</pre>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import Icon from './Icon.vue';
import AppSpinner from './ui/AppSpinner.vue';
import { useChatStore, type ChatMessage } from '../stores/chat';
import { useInboxStore } from '../stores/inbox';
import {
  inboxDistillRequestOf,
  inboxDistillRequestStatus,
  inboxDistillResultOf,
  inboxFileKind,
} from '../lib/inboxDistillCard';

/**
 * 收集箱提炼「请求卡」：把发给 Agent 的长提示词包装成一张任务卡。
 * 状态实时跟随这一轮 run（排队 / 正在提炼 / 完成 / 失败 / 已停止）；
 * 原始提示词仍可点开查看，默认收起不占屏。
 */
const props = defineProps<{ message: ChatMessage }>();

const chat = useChatStore();
const inbox = useInboxStore();

const request = computed(() => inboxDistillRequestOf(props.message));
const prompt = computed(() => props.message.content || '');
const run = computed(() => {
  const runId = props.message.runId;
  if (!runId) return null;
  return chat.runs.find((item) => item.id === runId) || null;
});
const inboxItem = computed(() => {
  const path = request.value?.path;
  if (!path) return null;
  return inbox.items.find((item) => item.path === path) || null;
});
const hasResultCard = computed(() => {
  const runId = props.message.runId;
  if (!runId) return false;
  return chat.messages.some((item) => item.runId === runId && Boolean(inboxDistillResultOf(item)));
});
const status = computed(() => {
  const base = inboxDistillRequestStatus(run.value, inboxItem.value, inboxItem.value?.capability);
  // 同轮已经有结果卡但收集箱列表暂未刷新/原件被移除时，不误报「未生成产物」
  if (run.value?.status === 'completed' && hasResultCard.value && base.tone === 'warn') {
    return { ...base, tone: 'ok' as const, label: '提炼完成' };
  }
  return base;
});
const fileKind = computed(() => inboxFileKind(request.value?.name || '', inboxItem.value?.capability));
const showPrompt = ref(false);
</script>

<style scoped>
.inbox-request-card {
  align-self: flex-end;
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  max-width: 88%;
  padding: 11px 13px;
  border: 1px solid color-mix(in srgb, var(--accent) 16%, var(--border));
  border-radius: var(--radius) var(--radius) 4px var(--radius);
  background: var(--card-bg);
  box-shadow: var(--shadow-card);
  color: var(--text);
  text-align: left;
}

.ic-head {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.ic-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent-text);
}

.ic-heading {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.ic-title {
  color: var(--text);
  font-size: var(--fs-body);
  font-weight: 600;
  line-height: 1.3;
}

.ic-sub {
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.3;
}

.ic-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  white-space: nowrap;
}

.ic-status.tone-busy {
  background: var(--accent-soft);
  color: var(--accent-text);
}

.ic-status.tone-ok {
  background: var(--success-soft);
  color: var(--success);
}

.ic-status.tone-error {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}

.ic-status.tone-warn {
  background: color-mix(in srgb, var(--warn) 14%, transparent);
  color: var(--warn);
}

.ic-file {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 5px);
  background: var(--bg-secondary);
}

.ic-file-icon {
  display: inline-flex;
  flex: none;
  color: var(--accent-text);
}

.ic-file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-small);
  font-weight: 600;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-file-ext {
  flex: none;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  letter-spacing: 0.04em;
}

.ic-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.ic-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ic-link {
  flex: none;
  padding: 2px 0;
  color: var(--accent-text);
  font-size: var(--fs-caption);
  line-height: 1.4;
  white-space: nowrap;
}

.ic-link:hover {
  text-decoration: underline;
}

.ic-link:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 4px;
}

.ic-prompt {
  margin: 0;
  max-height: 180px;
  overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

@media (hover: none) and (pointer: coarse) {
  .ic-link {
    min-height: 44px;
    padding: 8px 2px;
  }
}
</style>
