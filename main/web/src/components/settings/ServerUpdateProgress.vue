<template>
  <div v-if="job" class="suv-progress" role="status" aria-live="polite">
    <div class="suv-progress-head">
      <span class="suv-progress-step">{{ stepText }}</span>
      <span class="suv-progress-pct">{{ percent === null || !reachable ? '进行中' : percent + '%' }}</span>
    </div>
    <div class="suv-progress-bar" :class="{ indeterminate: percent === null || !reachable }">
      <i :style="percent !== null && reachable ? { width: percent + '%' } : undefined" />
    </div>
    <p class="suv-progress-hint">
      {{ reachable ? '更新期间页面已暂停访问，完成后自动恢复；也可在「可用版本」下方查看结果。' : '服务器正在重启，等待恢复…' }}
    </p>
    <div v-if="logs.length" class="suv-progress-log">
      <div v-for="(line, i) in logs" :key="i">{{ line }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 设置页里的服务器更新进度条（本地服务器与同步中枢共用）。
 * 状态与全屏遮罩同源（stores/serverUpdateStatus），只是这里嵌在卡片里。
 */
import { computed } from 'vue';
import { jobPercent, jobStepText } from '../../lib/serverUpdateStatus';
import { useServerUpdateStatusStore } from '../../stores/serverUpdateStatus';

const store = useServerUpdateStatusStore();
const job = computed(() => (store.active ? store.activeJob : null));
const reachable = computed(() => store.reachable);
const percent = computed(() => jobPercent(job.value));
const stepText = computed(() => (reachable.value ? (jobStepText(job.value) || '正在更新…') : '服务器重启中，等待恢复…'));
const logs = computed(() => (job.value?.logs || []).filter(Boolean).slice(-6));
</script>

<style scoped>
.suv-progress {
  margin: 0 0 12px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
}
.suv-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
.suv-progress-step {
  min-width: 0;
  color: var(--text);
  font-size: var(--fs-small);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.suv-progress-pct {
  flex: none;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.suv-progress-bar {
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--bg-tertiary, var(--bg-secondary));
  border: 1px solid var(--border);
}
.suv-progress-bar > i {
  display: block;
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: var(--accent);
  transition: width var(--motion-base, 220ms) var(--ease-standard, ease);
}
.suv-progress-bar.indeterminate > i {
  width: 35%;
  animation: suv-slide 1.4s ease-in-out infinite;
}
@keyframes suv-slide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(320%); }
}
.suv-progress-hint {
  margin: 8px 0 0;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.5;
}
.suv-progress-log {
  margin-top: 8px;
  padding: 8px 10px;
  max-height: 110px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--card-bg);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--fs-caption);
  line-height: 1.5;
}
.suv-progress-log div {
  overflow-wrap: anywhere;
}
</style>
