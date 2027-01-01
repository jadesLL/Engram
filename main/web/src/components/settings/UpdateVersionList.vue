<template>
  <div class="uvl">
    <div class="uvl-head">
      <div class="uvl-head-copy">
        <span class="uvl-caption">最新版本</span>
        <span v-if="currentVersion" class="uvl-current">当前运行 v{{ currentVersion }}</span>
      </div>
      <button type="button" class="btn uvl-refresh" :disabled="loading" @click="emit('refresh')">
        <AppSpinner v-if="loading" :size="11" />
        <template v-else>刷新列表</template>
      </button>
    </div>

    <p v-if="loading && !versions.length" class="uvl-note">正在获取版本信息…</p>
    <p v-else-if="error" class="setting-message err uvl-error">{{ error }}</p>
    <p v-else-if="!versions.length" class="uvl-note">{{ emptyText || '远端仓库还没有发布版本。完成一次发版后，这里会显示最新版本。' }}</p>

    <ul v-else class="uvl-list">
      <li v-for="item in visibleVersions" :key="item.tag" class="uvl-row">
        <div class="uvl-main">
          <div class="uvl-version-line">
            <span class="uvl-version">v{{ item.version || item.tag.replace(/^v/i, '') }}</span>
            <span v-if="item.isCurrent" class="uvl-badge is-current">当前</span>
            <span v-if="item.isLatest" class="uvl-badge is-latest">最新</span>
            <span v-if="item.prerelease" class="uvl-badge is-pre">预发布</span>
          </div>
          <span class="uvl-meta">
            {{ releaseMeta(item) }}
          </span>
        </div>
        <div class="uvl-action">
          <span v-if="item.isCurrent" class="uvl-here">正在运行</span>
          <button
            v-else
            type="button"
            class="btn"
            :class="{ primary: item.isLatest }"
            :disabled="busy || !item.imageTag"
            :title="busy ? '更新进行中，完成后再切换版本' : `安装 v${item.version || item.tag}`"
            @click="emit('install', item)"
          >{{ item.isLatest ? '安装此版本' : '切换到此版本' }}</button>
        </div>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
/**
 * 最新版本 / 当前版本展示（版本选择器）：只保留最新版与当前运行版（用户 2027-01-01 要求
 * 不再列出历史版本）；本地服务器与同步中枢共用；安装动作由父组件触发。
 */
import { computed } from 'vue';
import AppSpinner from '../ui/AppSpinner.vue';
import { visibleVersionItems, type AvailableVersionItem } from '../../lib/serverUpdateStatus';

const props = defineProps<{
  versions: AvailableVersionItem[];
  currentVersion?: string;
  loading?: boolean;
  error?: string;
  busy?: boolean;
  emptyText?: string;
}>();

const visibleVersions = computed(() => visibleVersionItems(props.versions));

const emit = defineEmits<{
  install: [item: AvailableVersionItem];
  refresh: [];
}>();

function formatDate(value?: string): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  try {
    return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return raw.slice(0, 10);
  }
}

function releaseMeta(item: AvailableVersionItem): string {
  const parts: string[] = [];
  const date = formatDate(item.publishedAt);
  if (date) parts.push(`${date} 发布`);
  if (item.name) parts.push(item.name);
  else if (item.notesPreview) parts.push(item.notesPreview);
  return parts.join(' · ');
}
</script>

<style scoped>
.uvl {
  margin: 0 0 12px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
}
.uvl-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.uvl-head-copy {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.uvl-caption {
  color: var(--text-secondary);
  font-size: var(--fs-small);
  font-weight: 600;
}
.uvl-current {
  color: var(--text-faint);
  font-size: var(--fs-caption);
}
.uvl-refresh {
  flex: none;
  padding: 4px 10px;
  font-size: var(--fs-caption);
}
.uvl-note {
  margin: 2px 0 0;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.55;
}
.uvl-error {
  margin: 2px 0 0;
}
.uvl-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 2px;
  max-height: 268px;
  overflow-y: auto;
}
.uvl-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 2px;
  border-top: 1px solid var(--border);
}
.uvl-row:first-child {
  border-top: 0;
}
.uvl-main {
  min-width: 0;
  display: grid;
  gap: 2px;
}
.uvl-version-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.uvl-version {
  color: var(--text);
  font-size: var(--fs-small);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.uvl-badge {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: var(--fs-caption);
  font-weight: 600;
  line-height: 1.5;
}
.uvl-badge.is-current {
  color: var(--accent-text, var(--accent));
  background: var(--accent-soft);
}
.uvl-badge.is-latest {
  color: var(--success);
  background: var(--success-soft);
}
.uvl-badge.is-pre {
  color: var(--text-secondary);
  background: var(--bg-tertiary, var(--bg-secondary));
}
.uvl-meta {
  color: var(--text-faint);
  font-size: var(--fs-caption);
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.uvl-action {
  flex: none;
  display: flex;
  align-items: center;
}
.uvl-action .btn {
  padding: 5px 10px;
  font-size: var(--fs-caption);
  white-space: nowrap;
}
.uvl-here {
  color: var(--text-faint);
  font-size: var(--fs-caption);
  white-space: nowrap;
}
@media (max-width: 768px) {
  .uvl-row {
    align-items: flex-start;
    flex-direction: column;
    gap: 6px;
  }
  .uvl-meta {
    white-space: normal;
  }
}
</style>
