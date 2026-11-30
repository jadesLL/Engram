<template>
  <AppModal :open="open" title="引用知识库文件" width="min(620px, 94vw)" @close="emit('close')">
    <template #subtitle>
      <p class="picker-sub">选中后随这条消息交给 Agent 读整份内容；需要修改时按知识库规则处理，不会移动或删除文件。</p>
    </template>

    <div class="picker">
      <div class="picker-search">
        <Icon name="search" :size="13" />
        <input
          v-model="query"
          type="text"
          placeholder="搜索页面标题、文件名或路径"
          aria-label="搜索知识库文件"
        />
      </div>

      <p v-if="loading && !entries.length" class="picker-state"><AppSpinner :size="13" /> 正在读取知识库…</p>
      <p v-else-if="error" class="picker-state error">{{ error }}</p>
      <p v-else-if="!entries.length" class="picker-state">
        知识库里还没有可以引用的页面或文件：Wiki 页面与「原始资料」下的文件都会出现在这里。
      </p>
      <p v-else-if="!visible.length" class="picker-state">没有匹配「{{ query.trim() }}」的文件。</p>

      <div v-else class="picker-list" role="group" aria-label="知识库文件">
        <template v-for="group in visibleGroups" :key="group.key">
          <p class="picker-group">{{ group.label }}<span>{{ group.items.length }}</span></p>
          <button
            v-for="entry in group.items"
            :key="entry.path"
            class="picker-row"
            :class="{ picked: picked.has(entry.path) }"
            type="button"
            :aria-pressed="picked.has(entry.path)"
            @click="toggle(entry)"
          >
            <span class="picker-check" aria-hidden="true">
              <Icon v-if="picked.has(entry.path)" name="check" :size="11" />
            </span>
            <span class="picker-icon" aria-hidden="true">
              <Icon :name="entry.kind === 'page' ? 'pages' : 'file'" :size="15" />
            </span>
            <span class="picker-main">
              <b class="picker-name">{{ entry.name }}</b>
              <span class="picker-meta">
                <span class="picker-path">{{ entry.path }}</span>
                <span v-if="entry.meta" class="picker-tag" :class="entry.kind">{{ entry.meta }}</span>
              </span>
            </span>
          </button>
        </template>
      </div>
    </div>

    <template #footer>
      <button class="btn small" type="button" @click="emit('close')">取消</button>
      <button class="btn primary small" type="button" :disabled="!pickedFiles.length" @click="confirmPick">
        引用 {{ pickedFiles.length ? pickedFiles.length + ' 份' : '文件' }}
      </button>
    </template>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import AppModal from './ui/AppModal.vue';
import AppSpinner from './ui/AppSpinner.vue';
import Icon from './Icon.vue';
import { api } from '../api';
import { chatLibraryFileFromPath, chatLibraryFileName } from '../lib/chatLibraryFiles';
import type { ChatLibraryFile } from '../stores/chat';

/**
 * 从知识库挑选整份文件交给内置 Agent（2026-12-01：取代输入区原来的「引用当前光标」）。
 *
 * 数据源两路、互不重复：
 *  - 页面：`/api/pages/list` 里的 Wiki 页面（概念/实体/普通页），展示标题；
 *  - 文件：`/api/files/list?dir=原始资料` 的原始资料（PDF/Office/图片/Markdown…），展示文件名。
 * 收集箱与 AIWorks 不在这里出现：前者是待整理输入（走收集箱选择器），后者是 Agent 只读日志区。
 * 选中项由 ChatDrawer 转成引用 chip，随消息落 context.libraryFiles；服务端按知识库口径给 Agent 读取/写入说明。
 */
const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: []; pick: [files: ChatLibraryFile[]] }>();

interface PageRow {
  id: string;
  path: string;
  title?: string;
  type?: string;
  updated_at?: string;
}

interface FileRow {
  path: string;
  name: string;
  ext?: string;
  updated_at?: string;
  extractionStatus?: string | null;
}

interface PickerEntry {
  path: string;
  name: string;
  kind: 'page' | 'file';
  group: 'page' | 'raw';
  meta?: string;
  pageId?: string;
  updatedAt?: string;
}

const query = ref('');
const picked = ref<Set<string>>(new Set());
const loading = ref(false);
const error = ref('');
const entries = ref<PickerEntry[]>([]);

const PAGE_TYPE_LABEL: Record<string, string> = {
  concept: '概念页',
  entity: '实体页',
  page: '页面',
};

/** 页面标题与文件名的展示口径与服务端一致：页面用 title，文件用文件名去扩展名 */
function pageEntry(row: PageRow): PickerEntry {
  const path = String(row.path || '');
  return {
    path,
    name: String(row.title || '').trim() || chatLibraryFileName(path),
    kind: 'page',
    group: 'page',
    meta: PAGE_TYPE_LABEL[String(row.type || '')] || '页面',
    pageId: String(row.id),
    updatedAt: row.updated_at,
  };
}

function fileEntry(row: FileRow): PickerEntry {
  const path = String(row.path || '');
  const ext = String(row.ext || path.split('.').pop() || '').toUpperCase();
  const status = row.extractionStatus;
  return {
    path,
    name: String(row.name || '').trim() || chatLibraryFileName(path),
    kind: 'file',
    group: 'raw',
    // 已索引/可读的文件优先提示「提取文本可用」，其余只标扩展名
    meta: status === 'completed' ? '已索引' : ext || '文件',
    updatedAt: row.updated_at,
  };
}

async function load() {
  loading.value = true;
  error.value = '';
  const [pagesResult, filesResult] = await Promise.allSettled([
    api.get('/api/pages/list'),
    api.get('/api/files/list', { params: { dir: '原始资料' } }),
  ]);
  const next: PickerEntry[] = [];
  const pageRows: PageRow[] = pagesResult.status === 'fulfilled' && Array.isArray(pagesResult.value.data?.pages)
    ? pagesResult.value.data.pages
    : [];
  for (const row of pageRows) {
    // 只收 Wiki 页面：原始资料 Markdown 会从文件列表来（避免同一文件出现两行）
    if (!String(row.path || '').startsWith('Wiki/')) continue;
    next.push(pageEntry(row));
  }
  const fileRows: FileRow[] = filesResult.status === 'fulfilled' && Array.isArray(filesResult.value.data?.files)
    ? filesResult.value.data.files
    : [];
  const seen = new Set(next.map((entry) => entry.path));
  for (const row of fileRows) {
    const entry = fileEntry(row);
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    next.push(entry);
  }
  if (pagesResult.status === 'rejected' && filesResult.status === 'rejected') {
    error.value = '读取知识库失败，请检查连接后重试。';
  } else {
    entries.value = next;
  }
  loading.value = false;
}

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    query.value = '';
    picked.value = new Set();
    void load();
  },
  { immediate: true }
);

const visible = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  if (!keyword) return entries.value;
  return entries.value.filter((entry) =>
    `${entry.name} ${entry.path}`.toLowerCase().includes(keyword)
  );
});

const visibleGroups = computed(() => {
  const groups = [
    { key: 'page' as const, label: 'Wiki 页面', items: visible.value.filter((entry) => entry.group === 'page') },
    { key: 'raw' as const, label: '原始资料', items: visible.value.filter((entry) => entry.group === 'raw') },
  ];
  return groups.filter((group) => group.items.length);
});

const pickedFiles = computed<ChatLibraryFile[]>(() => {
  const files: ChatLibraryFile[] = [];
  for (const entry of entries.value) {
    if (!picked.value.has(entry.path)) continue;
    const file = chatLibraryFileFromPath(entry.path, entry.name, entry.pageId);
    if (file) files.push(file);
  }
  return files;
});

function toggle(entry: PickerEntry) {
  const next = new Set(picked.value);
  if (next.has(entry.path)) next.delete(entry.path);
  else next.add(entry.path);
  picked.value = next;
}

function confirmPick() {
  if (!pickedFiles.value.length) return;
  emit('pick', pickedFiles.value);
  emit('close');
}
</script>

<style scoped>
.picker-sub {
  margin: 4px 0 0;
  font-size: var(--fs-small);
  color: var(--faint);
  line-height: 1.45;
}

.picker {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
}

.picker-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--faint);
  background: var(--bg-sunken, transparent);
}

.picker-search input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: var(--font-md);
}

.picker-state {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 2px 10px;
  font-size: var(--font-sm);
  line-height: 1.55;
  color: var(--faint);
}

.picker-state.error {
  color: var(--danger);
}

.picker-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(460px, 56vh);
  overflow-y: auto;
  padding-right: 2px;
}

.picker-group {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 10px 4px 2px;
  font-size: var(--fs-caption);
  font-weight: 600;
  color: var(--faint);
  letter-spacing: 0.04em;
}

.picker-group:first-child {
  margin-top: 0;
}

.picker-group span {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--hover, rgba(127, 127, 127, 0.1));
  font-weight: 500;
  letter-spacing: 0;
}

.picker-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.picker-row:hover {
  background: var(--hover, rgba(127, 127, 127, 0.08));
}

.picker-row.picked {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.picker-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  margin-top: 2px;
  border: 1px solid var(--border);
  border-radius: 4px;
  color: var(--accent);
}

.picker-row.picked .picker-check {
  border-color: var(--accent);
}

.picker-icon {
  flex: none;
  display: inline-flex;
  margin-top: 1px;
  color: var(--faint);
}

.picker-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.picker-name {
  font-size: var(--font-md);
  font-weight: 500;
  word-break: break-all;
}

.picker-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: var(--fs-caption);
  color: var(--faint);
}

.picker-path {
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-tag {
  flex: none;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  line-height: 1.5;
}

.picker-tag.page {
  border-color: color-mix(in srgb, var(--ai) 26%, transparent);
  color: var(--ai);
}

@media (max-width: 640px) {
  .picker-list {
    max-height: min(52vh, 420px);
  }

  .picker-path {
    max-width: 240px;
  }
}
</style>
