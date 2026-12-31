<template>
  <AppModal :open="open" :title="modalTitle" width="min(860px, 96vw)" @close="emit('close')">
    <template #subtitle>
      <p class="preview-sub">{{ sourceName || sourcePath }}</p>
    </template>

    <div class="preview-shell">
      <div class="preview-tabs" role="tablist" aria-label="预览内容">
        <button
          class="preview-tab"
          :class="{ active: tab === 'source' }"
          type="button"
          role="tab"
          :aria-selected="tab === 'source'"
          @click="switchTab('source')"
        ><Icon name="eye" :size="13" />原件原文</button>
        <button
          class="preview-tab"
          :class="{ active: tab === 'derived' }"
          type="button"
          role="tab"
          :aria-selected="tab === 'derived'"
          @click="switchTab('derived')"
        ><Icon name="file" :size="13" />提炼稿</button>
        <span class="preview-tab-note">{{ tab === 'source' ? '收集箱原件，不入库' : '将入库的提炼稿全文' }}</span>
      </div>

      <div
        v-if="tab === 'source'"
        class="preview-pane"
        :class="{ 'is-pdf': sourceData?.kind === 'pdf' }"
        role="tabpanel"
      >
        <div v-if="sourceLoading" class="preview-state"><AppSpinner :size="13" /><span>正在读取原文…</span></div>
        <div v-else-if="sourceError" class="preview-state error">
          <span>{{ sourceError }}</span>
          <button class="btn small" type="button" @click="retryCurrent">重试</button>
        </div>
        <template v-else-if="sourceData">
          <div v-if="sourceData.kind === 'text'" class="preview-block">
            <p class="preview-meta">
              自动提取的可读原文 · {{ formatInboxChars(sourceData.chars ?? (sourceData.text || '').length) }}
              <template v-if="sourceData.truncated"> · 仅展示前 20 万字</template>
            </p>
            <pre class="source-text">{{ sourceData.text || '' }}</pre>
          </div>
          <div v-else-if="sourceData.kind === 'image'" class="preview-block">
            <p class="preview-meta">收集箱原图 · {{ formatInboxSize(sourceData.size) }}</p>
            <img class="source-image" :src="sourceData.url" :alt="sourceData.name" />
          </div>
          <div v-else-if="sourceData.kind === 'pdf'" class="preview-block">
            <div class="preview-pdf">
              <PdfViewer :url="sourceData.url || ''" />
            </div>
          </div>
          <div v-else-if="sourceData.kind === 'video' || sourceData.kind === 'audio'" class="preview-block">
            <video
              v-if="sourceData.kind === 'video'"
              class="source-media"
              controls
              playsinline
              preload="metadata"
              :src="sourceData.url"
            />
            <audio v-else class="source-audio" controls preload="metadata" :src="sourceData.url" />
          </div>
          <div v-else-if="sourceData.kind === 'link'" class="preview-block">
            <p class="preview-meta">视频链接占位稿：原文就是原始链接与标题</p>
            <a
              v-if="sourceData.link"
              class="source-link"
              :href="sourceData.link"
              target="_blank"
              rel="noopener noreferrer"
            ><Icon name="link" :size="13" />{{ sourceData.title || sourceData.link }}</a>
            <pre class="source-text">{{ sourceData.text || '' }}</pre>
          </div>
          <div v-else class="preview-block">
            <p class="preview-note">{{ sourceData.note || '这份原件暂不支持在线预览，可下载原文件查看。' }}</p>
            <a
              class="btn small"
              :href="sourceData.downloadUrl || downloadUrl"
              target="_blank"
              rel="noopener noreferrer"
            ><Icon name="download" :size="12" />下载原文件</a>
          </div>
        </template>
      </div>

      <div v-else class="preview-pane" role="tabpanel">
        <div v-if="derivedLoading" class="preview-state"><AppSpinner :size="13" /><span>正在读取提炼稿…</span></div>
        <div v-else-if="derivedError" class="preview-state error">
          <span>{{ derivedError }}</span>
          <button class="btn small" type="button" @click="retryCurrent">重试</button>
        </div>
        <template v-else-if="derived">
          <p class="preview-meta" :title="derivedPath || undefined">
            {{ derived.title || '提炼稿' }} · {{ formatInboxChars(derived.chars) }} · 入库的是这份提炼稿，不是对话
          </p>
          <div class="derived-body" v-html="derivedHtml" />
        </template>
      </div>
    </div>

    <template #footer>
      <div class="preview-actions">
        <span v-if="adoptError" class="preview-error" role="alert">{{ adoptError }}</span>
        <button v-if="!adopted" class="btn primary small" type="button" :disabled="adopting" @click="emit('adopt')">
          <AppSpinner v-if="adopting" :size="11" />
          <Icon v-else name="check" :size="12" />{{ adopting ? '入库中…' : '一键入库' }}
        </button>
        <button v-else-if="pageLink" class="btn primary small" type="button" @click="goPage">
          <Icon name="external" :size="12" />打开已入库页面
        </button>
        <span v-else class="adopted-flag"><Icon name="check" :size="12" />已入库</span>
        <button class="btn small" type="button" @click="emit('close')">关闭</button>
      </div>
    </template>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppModal from './ui/AppModal.vue';
import AppSpinner from './ui/AppSpinner.vue';
import Icon from './Icon.vue';
import { api } from '../api';
import { renderMarkdown } from '../lib/markdown';
import {
  formatInboxChars,
  formatInboxSize,
  splitDerivedPreview,
  type InboxSourcePreview,
} from '../lib/inboxDistillCard';

/**
 * 「查看原文 / 查看提炼稿」弹窗：
 * - 原件原文：走 /api/inbox/source 按类型显示提取文本、图片、PDF、音视频或视频链接；
 * - 提炼稿：走 /api/inbox/derived 显示将入库的 Markdown 全文（去掉 frontmatter）；
 * - 底部固定「一键入库」，手机返回键由 AppModal 统一接管。
 */
const PdfViewer = defineAsyncComponent(() => import('./PdfViewer.vue'));

const props = withDefaults(defineProps<{
  open: boolean;
  sourcePath: string;
  sourceName?: string;
  derivedPath?: string;
  initialTab?: 'source' | 'derived';
  adopting?: boolean;
  adopted?: boolean;
  adoptedPath?: string;
  pageLink?: string;
  adoptError?: string;
}>(), {
  sourceName: '',
  derivedPath: '',
  initialTab: 'source',
  adopting: false,
  adopted: false,
  adoptedPath: '',
  pageLink: '',
  adoptError: '',
});

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'adopt'): void;
}>();

const router = useRouter();
const tab = ref<'source' | 'derived'>('source');
const sourceData = ref<InboxSourcePreview | null>(null);
const sourceLoading = ref(false);
const sourceError = ref('');
const derived = ref<{ title: string; body: string; chars: number } | null>(null);
const derivedLoading = ref(false);
const derivedError = ref('');
let sourceSeq = 0;
let derivedSeq = 0;

const modalTitle = computed(() => (tab.value === 'source' ? '查看原文' : '查看提炼稿'));
const downloadUrl = computed(() => `/api/inbox/download?path=${encodeURIComponent(props.sourcePath)}`);
const derivedHtml = computed(() => (derived.value ? renderMarkdown(derived.value.body) : ''));

function reset(): void {
  sourceData.value = null;
  sourceError.value = '';
  sourceLoading.value = false;
  derived.value = null;
  derivedError.value = '';
  derivedLoading.value = false;
  sourceSeq += 1;
  derivedSeq += 1;
}

async function loadSource(): Promise<void> {
  if (!props.sourcePath || sourceLoading.value) return;
  const seq = ++sourceSeq;
  sourceLoading.value = true;
  sourceError.value = '';
  try {
    const { data } = await api.get('/api/inbox/source', { params: { path: props.sourcePath } });
    if (seq !== sourceSeq) return;
    sourceData.value = data as InboxSourcePreview;
  } catch (error: any) {
    if (seq !== sourceSeq) return;
    sourceError.value = error?.response?.data?.error || error?.message || '读取原文失败';
  } finally {
    if (seq === sourceSeq) sourceLoading.value = false;
  }
}

async function loadDerived(): Promise<void> {
  if (!props.sourcePath || derivedLoading.value) return;
  const seq = ++derivedSeq;
  derivedLoading.value = true;
  derivedError.value = '';
  try {
    const { data } = await api.get('/api/inbox/derived', { params: { path: props.sourcePath } });
    if (seq !== derivedSeq) return;
    const parts = splitDerivedPreview(String(data?.markdown || ''));
    derived.value = {
      title: parts.title || props.sourceName || '',
      body: parts.body,
      chars: Number(data?.chars) || parts.body.length,
    };
  } catch (error: any) {
    if (seq !== derivedSeq) return;
    derivedError.value = error?.response?.data?.error || error?.message || '读取提炼稿失败';
  } finally {
    if (seq === derivedSeq) derivedLoading.value = false;
  }
}

function ensureLoaded(): void {
  if (tab.value === 'source') {
    if (!sourceData.value && !sourceLoading.value && !sourceError.value) void loadSource();
  } else if (!derived.value && !derivedLoading.value && !derivedError.value) {
    void loadDerived();
  }
}

function switchTab(next: 'source' | 'derived'): void {
  tab.value = next;
  ensureLoaded();
}

function retryCurrent(): void {
  if (tab.value === 'source') {
    sourceError.value = '';
    sourceData.value = null;
    void loadSource();
  } else {
    derivedError.value = '';
    derived.value = null;
    void loadDerived();
  }
}

function goPage(): void {
  emit('close');
  if (props.pageLink) void router.push(props.pageLink);
}

watch(
  () => [props.open, props.initialTab, props.sourcePath] as const,
  ([open, initialTab, sourcePath], previous) => {
    if (!open) return;
    const previousOpen = previous?.[0];
    const previousTab = previous?.[1];
    const previousPath = previous?.[2];
    if (!previousOpen || sourcePath !== previousPath) {
      reset();
      tab.value = initialTab === 'derived' ? 'derived' : 'source';
      ensureLoaded();
      return;
    }
    if (initialTab !== previousTab) {
      tab.value = initialTab === 'derived' ? 'derived' : 'source';
      ensureLoaded();
    }
  },
);
</script>

<style scoped>
.preview-sub {
  color: var(--text-faint);
  font-size: var(--fs-small);
  overflow-wrap: anywhere;
}

.preview-shell {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.preview-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
}

.preview-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.4;
  transition: background var(--motion-fast) var(--ease-standard),
    color var(--motion-fast) var(--ease-standard),
    border-color var(--motion-fast) var(--ease-standard);
}

.preview-tab:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

.preview-tab.active {
  border-color: color-mix(in srgb, var(--accent) 38%, var(--border));
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}

.preview-tab:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.preview-tab-note {
  margin-left: auto;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.preview-pane {
  min-height: 220px;
  max-height: min(64vh, 640px);
  overflow: auto;
}

.preview-pane.is-pdf {
  overflow: hidden;
}

.preview-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 180px;
  color: var(--text-secondary);
  font-size: var(--fs-small);
}

.preview-state.error {
  color: var(--danger);
}

.preview-block {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
}

.preview-meta {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.5;
}

.preview-note {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.6;
}

.source-text {
  box-sizing: border-box;
  width: 100%;
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 4px);
  background: var(--bg-secondary);
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-small);
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.source-image {
  display: block;
  max-width: 100%;
  max-height: min(58vh, 560px);
  margin: 0 auto;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 4px);
  background: var(--bg-secondary);
  object-fit: contain;
}

.preview-pdf {
  width: 100%;
  height: min(60vh, 560px);
  min-height: 320px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 4px);
  background: var(--card-solid);
}

.source-media {
  display: block;
  width: 100%;
  max-height: min(60vh, 560px);
  border-radius: calc(var(--radius) - 4px);
  background: var(--bg-tertiary);
}

.source-audio {
  width: 100%;
}

.source-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--accent-text);
  font-size: var(--fs-small);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.derived-body {
  color: var(--text);
  font-size: var(--fs-body);
  line-height: var(--lh-body);
  overflow-wrap: anywhere;
}

.derived-body :deep(:first-child) {
  margin-top: 0;
}

.derived-body :deep(:last-child) {
  margin-bottom: 0;
}

.derived-body :deep(h1),
.derived-body :deep(h2),
.derived-body :deep(h3),
.derived-body :deep(h4) {
  margin: 1.1em 0 0.5em;
  color: var(--text);
  font-weight: 600;
  line-height: 1.35;
}

.derived-body :deep(h1) {
  font-size: var(--fs-h2);
}

.derived-body :deep(h2) {
  font-size: var(--fs-h3);
}

.derived-body :deep(h3),
.derived-body :deep(h4) {
  font-size: var(--fs-body);
}

.derived-body :deep(p) {
  margin: 0.6em 0;
}

.derived-body :deep(ul),
.derived-body :deep(ol) {
  margin: 0.6em 0;
  padding-left: 1.4em;
}

.derived-body :deep(li) {
  margin: 0.25em 0;
}

.derived-body :deep(blockquote) {
  margin: 0.8em 0;
  padding: 6px 12px;
  border-left: 3px solid var(--border-strong);
  border-radius: 0 8px 8px 0;
  background: var(--bg-secondary);
  color: var(--text-secondary);
}

.derived-body :deep(a) {
  color: var(--accent-text);
  text-decoration: underline;
}

.derived-body :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 8px;
}

.derived-body :deep(code) {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--bg-tertiary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-small);
}

.derived-body :deep(pre) {
  margin: 0.8em 0;
  padding: 10px 12px;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
}

.derived-body :deep(pre code) {
  padding: 0;
  background: transparent;
}

.derived-body :deep(.md-table-scroll) {
  margin: 0.8em 0;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.derived-body :deep(table) {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-small);
}

.derived-body :deep(th),
.derived-body :deep(td) {
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}

.derived-body :deep(th) {
  background: var(--bg-secondary);
  font-weight: 600;
}

.derived-body :deep(tr:last-child td) {
  border-bottom: none;
}

.derived-body :deep(hr) {
  margin: 1em 0;
  border: none;
  border-top: 1px solid var(--border);
}

.preview-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  width: 100%;
}

.preview-error {
  margin-right: auto;
  color: var(--danger);
  font-size: var(--fs-caption);
  line-height: 1.4;
}

.adopted-flag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--success);
  font-size: var(--fs-small);
  font-weight: 600;
}

@media (hover: none) and (pointer: coarse) {
  .preview-tab {
    min-height: 44px;
    padding: 8px 14px;
  }

  .preview-actions .btn {
    min-height: 44px;
  }
}
</style>
