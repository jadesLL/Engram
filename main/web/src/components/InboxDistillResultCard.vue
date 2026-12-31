<template>
  <div v-if="card" class="inbox-card inbox-result-card" :class="{ adopted }">
    <div class="ir-head">
      <span class="ir-badge"><Icon :name="fileKind.icon" :size="15" /></span>
      <div class="ir-heading">
        <span class="ir-kicker">收集箱提炼 · {{ adopted ? '已入库' : '产物已就绪' }}</span>
        <b class="ir-title">{{ card.title }}</b>
      </div>
      <span class="ir-chip" :class="{ ok: adopted }">
        <Icon :name="adopted ? 'check' : 'sparkles'" :size="11" />{{ adopted ? '已入库' : formatInboxChars(card.chars) }}
      </span>
    </div>

    <p v-if="card.excerpt" class="ir-excerpt">{{ card.excerpt }}</p>

    <div class="ir-meta">
      <Icon name="file" :size="11" />
      <span class="ir-derived" :title="card.derivedPath">{{ card.derivedPath }}</span>
    </div>

    <div v-if="adopted" class="ir-adopted">
      <Icon name="check" :size="12" />
      <span class="ir-adopted-text">已入库为知识库原始资料<template v-if="adoptedPath">：{{ adoptedPath }}</template></span>
    </div>
    <p v-else class="ir-note">入库的是这份提炼稿，不是对话记录；原件仍留在收集箱。</p>

    <p v-if="adoptError" class="ir-error" role="alert">{{ adoptError }}</p>

    <div class="ir-actions">
      <span v-if="!adopted" class="tip-wrap" v-tooltip="'把提炼稿复制进知识库「原始资料/文档」，原件仍留在收集箱'">
        <button class="btn primary small" type="button" :disabled="adopting" @click="adopt">
          <AppSpinner v-if="adopting" :size="11" />
          <Icon v-else name="check" :size="12" />
          {{ adopting ? '入库中…' : '一键入库' }}
        </button>
      </span>
      <button v-else-if="pageLink" class="btn small" type="button" @click="goPage">
        <Icon name="external" :size="12" />打开已入库页面
      </button>
      <button class="btn small" type="button" @click="openPreview('source')">
        <Icon name="eye" :size="12" />查看原文
      </button>
      <button class="btn small" type="button" @click="openPreview('derived')">
        <Icon name="file" :size="12" />查看提炼稿
      </button>
    </div>

    <InboxDistillPreviewModal
      :open="previewOpen"
      :source-path="card.sourcePath"
      :source-name="card.sourceName"
      :derived-path="card.derivedPath"
      :initial-tab="previewTab"
      :adopting="adopting"
      :adopted="adopted"
      :adopted-path="adoptedPath"
      :page-link="pageLink"
      :adopt-error="adoptError"
      @close="previewOpen = false"
      @adopt="adopt"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import Icon from './Icon.vue';
import AppSpinner from './ui/AppSpinner.vue';
import InboxDistillPreviewModal from './InboxDistillPreviewModal.vue';
import type { ChatMessage } from '../stores/chat';
import { useInboxStore } from '../stores/inbox';
import { useAppStore } from '../stores/app';
import { notify } from '../lib/notify';
import {
  adoptedPageLink,
  formatInboxChars,
  inboxDistillResultOf,
  inboxFileKind,
} from '../lib/inboxDistillCard';

/**
 * 收集箱提炼「结果卡」（Agent 发给用户的卡片）：
 * 一键入库走 /api/inbox/adopt，入库的是提炼产物（收集箱/转换结果/*.md → 原始资料/文档/），
 * 不是把这段 Agent 对话沉淀成资料；「查看原文 / 查看提炼稿」在入库前可先核对。
 */
const props = defineProps<{ message: ChatMessage }>();

const router = useRouter();
const inbox = useInboxStore();
const app = useAppStore();

const card = computed(() => inboxDistillResultOf(props.message));
const inboxItem = computed(() => {
  const sourcePath = card.value?.sourcePath;
  if (!sourcePath) return null;
  return inbox.items.find((item) => item.path === sourcePath) || null;
});
const fileKind = computed(() => inboxFileKind(card.value?.sourceName || '', inboxItem.value?.capability));
const adopting = ref(false);
const adoptError = ref('');
const localAdopted = ref<{ pageId?: string; pagePath?: string } | null>(null);
const adoptedPath = computed(() => localAdopted.value?.pagePath || inboxItem.value?.adoptedPath || '');
const adopted = computed(() => Boolean(adoptedPath.value) || inboxItem.value?.status === 'adopted');
const pageLink = computed(() => adoptedPageLink(
  localAdopted.value?.pageId || '',
  adoptedPath.value || inboxItem.value?.adoptedPath || '',
));
const previewOpen = ref(false);
const previewTab = ref<'source' | 'derived'>('source');

function openPreview(tab: 'source' | 'derived'): void {
  previewTab.value = tab;
  previewOpen.value = true;
}

async function adopt(): Promise<void> {
  const current = card.value;
  if (!current || adopting.value || adopted.value) return;
  adopting.value = true;
  adoptError.value = '';
  try {
    const result = await inbox.adopt(current.sourcePath);
    localAdopted.value = { pageId: result.pageId, pagePath: result.pagePath };
    app.bumpSidebar();
    notify.success(`已入库到 ${result.pagePath}`);
  } catch (error: any) {
    adoptError.value = error?.response?.data?.error || error?.message || '入库失败';
    notify.error(adoptError.value);
  } finally {
    adopting.value = false;
  }
}

function goPage(): void {
  if (!pageLink.value) return;
  previewOpen.value = false;
  void router.push(pageLink.value);
}

onMounted(() => {
  // 结果卡出现时刷新一次收集箱状态：多端/无 SSE 的壳层也能立刻对齐产物是否已入库
  void inbox.load();
});
</script>

<style scoped>
.inbox-result-card {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  margin-left: 29px;
  padding: 13px 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 18%, var(--border));
  border-radius: var(--radius);
  background: var(--card-bg);
  box-shadow: var(--shadow-card);
  color: var(--text);
}

.inbox-result-card.adopted {
  border-color: color-mix(in srgb, var(--success) 26%, var(--border));
}

.ir-head {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.ir-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent-text);
}

.adopted .ir-badge {
  background: var(--success-soft);
  color: var(--success);
}

.ir-heading {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1;
  min-width: 0;
}

.ir-kicker {
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.35;
}

.ir-title {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-h3);
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.ir-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: var(--fs-caption);
  white-space: nowrap;
}

.ir-chip.ok {
  background: var(--success-soft);
  color: var(--success);
}

.ir-excerpt {
  margin: 0;
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.65;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.ir-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.4;
}

.ir-derived {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ir-note {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.5;
}

.ir-adopted {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--success-soft);
  color: var(--success);
  font-size: var(--fs-caption);
  line-height: 1.5;
}

.ir-adopted-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.ir-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--fs-caption);
  line-height: 1.5;
}

.ir-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  padding-top: 2px;
}

.ir-actions .btn {
  gap: 5px;
}

@media (hover: none) and (pointer: coarse) {
  .ir-actions .btn {
    min-height: 44px;
  }
}

@media (max-width: 640px) {
  .inbox-result-card {
    margin-left: 0;
  }
}
</style>
