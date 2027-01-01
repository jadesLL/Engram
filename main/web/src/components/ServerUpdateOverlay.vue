<template>
  <Teleport to="body">
    <div v-if="blocking" class="server-update-screen" role="alertdialog" aria-modal="true" aria-label="服务器更新进度">
      <div class="server-update-card">
        <div class="su-brand"><span class="su-brand-dot" aria-hidden="true" /><span>ENGRAM</span></div>

        <template v-if="job">
          <div class="su-icon" aria-hidden="true">
            <Icon name="download" :size="22" />
          </div>
          <h1 class="su-title">{{ runningTitle }}</h1>
          <p class="su-sub">{{ runningSubtitle }}</p>
          <p v-if="targetText" class="su-target">目标版本：{{ targetText }}</p>

          <div class="su-progress">
            <div class="su-progress-head">
              <span class="su-step">{{ stepText }}</span>
              <span v-if="percent !== null" class="su-pct">{{ percent }}%</span>
              <span v-else class="su-pct">进行中</span>
            </div>
            <div class="su-bar" :class="{ indeterminate: percent === null || !reachable }">
              <i :style="percent !== null && reachable ? { width: percent + '%' } : undefined" />
            </div>
          </div>
          <div v-if="logs.length" class="su-logs" aria-live="polite">
            <div v-for="(line, i) in logs" :key="i">{{ line }}</div>
          </div>
          <p class="su-hint">
            {{ !reachable ? '服务器正在重启，等待恢复… 恢复后本页会自动显示更新结果。' : '更新期间暂时无法访问。请不要关闭本页，完成后会自动恢复。' }}
          </p>
        </template>

        <template v-else-if="result">
          <div class="su-icon" :class="result.ok ? 'is-success' : 'is-failed'" aria-hidden="true">
            <Icon v-if="result.ok" name="check" :size="24" :stroke-width="2.2" />
            <Icon v-else name="alert" :size="24" />
          </div>
          <h1 class="su-title">{{ result.ok ? resultTitleOk : resultTitleFailed }}</h1>
          <p class="su-sub">
            {{ result.ok
              ? '新版本已经启动，现在可以继续使用 Engram。'
              : (result.rolledBack ? '新版本未能正常启动，已自动回滚到原版本。' : '本次更新没有完成，服务仍可正常使用。') }}
          </p>

          <div v-if="result.ok" class="su-result-meta">
            <div class="su-result-line">{{ resultChangeText }}</div>
            <div class="su-result-line is-muted">更新时间：{{ formatUpdateTime(result.at) }}</div>
          </div>
          <div v-else class="su-error-box">{{ result.error || '更新失败，请稍后重试' }}</div>
          <p v-if="!result.ok" class="su-result-line is-muted">时间：{{ formatUpdateTime(result.at) }}</p>

          <div class="su-actions">
            <button v-if="!result.ok" type="button" class="su-btn ghost" @click="dismiss">知道了</button>
            <button type="button" class="su-btn primary" @click="enterApp">{{ result.ok ? '进入应用' : '重新加载' }}</button>
          </div>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
/**
 * 服务器更新的全屏进度 / 结果页（全局唯一入口，网页与桌面端共用）。
 *
 * 用户 2027-01-01 反馈：更新时不该还能继续逛旧网页，要给明确的进度条；成功/失败要说清楚；
 * 网页点的更新桌面端也要看得到。状态来自 stores/serverUpdateStatus（服务端落盘、客户端轮询）：
 *  - 有进行中任务 → 全屏阻断展示进度条/步骤/日志；
 *  - 任务刚结束 → 全屏显示成功或失败结果，直到用户点「进入应用 / 重新加载 / 知道了」。
 */
import { computed, onMounted, onUnmounted } from 'vue';
import Icon from './Icon.vue';
import {
  formatUpdateTime,
  jobPercent,
  jobStepText,
  jobTargetText,
  shortUpdateCommit,
  versionIdentityText,
} from '../lib/serverUpdateStatus';
import { useServerUpdateStatusStore } from '../stores/serverUpdateStatus';

const store = useServerUpdateStatusStore();

const job = computed(() => (store.active ? store.activeJob : null));
const result = computed(() => store.result);
const blocking = computed(() => Boolean(job.value) || Boolean(result.value));
const reachable = computed(() => store.reachable);

const isHub = computed(() => store.target === 'hub');
const who = computed(() => {
  if (!isHub.value) return '服务器';
  return store.hubHost ? `同步服务器（${store.hubHost}）` : '同步服务器';
});

const runningTitle = computed(() => {
  if (!reachable.value) return isHub.value ? '同步服务器正在重启' : '服务器正在重启';
  return isHub.value ? '同步服务器正在更新' : '服务器正在更新';
});
const runningSubtitle = computed(() => (
  isHub.value
    ? '同步服务器更新期间，这里的页面会暂停访问；完成后自动恢复。'
    : '更新期间页面已暂停访问，完成后自动恢复。'
));
const resultTitleOk = computed(() => `${who.value}更新成功`);
const resultTitleFailed = computed(() => `${who.value}更新失败`);

const percent = computed(() => jobPercent(job.value));
const stepText = computed(() => {
  if (!reachable.value) return '服务器重启中，等待恢复…';
  return jobStepText(job.value) || '正在更新…';
});
const targetText = computed(() => jobTargetText(job.value));
const logs = computed(() => {
  const list = job.value?.logs || [];
  return list.filter(Boolean).slice(-5);
});

const resultChangeText = computed(() => {
  const r = result.value;
  if (!r) return '';
  const from = versionIdentityText(r.fromVersion, r.fromCommit);
  const to = versionIdentityText(r.toVersion, r.toCommit);
  if (from === '—' && to === '—') return '已切换到新版本';
  if (from === '—') return `当前版本：${to}`;
  if (to === '—') return `原版本：${from}`;
  // 仅提交号变化（main 通道）时也把短提交号摆出来，避免版本号相同看不出变化
  if (r.fromVersion === r.toVersion && r.fromVersion) {
    return `v${r.fromVersion} · ${shortUpdateCommit(r.fromCommit) || '旧构建'} → ${shortUpdateCommit(r.toCommit) || '新构建'}`;
  }
  return `${from} → ${to}`;
});

function dismiss(): void {
  store.dismissResult();
}
function enterApp(): void {
  store.dismissResult();
  // 服务端换容器后旧页面资源可能已过期：重新加载取得新版本前端
  location.reload();
}

onMounted(() => {
  void store.start();
});
onUnmounted(() => {
  store.stop();
});
</script>

<style scoped>
.server-update-screen {
  position: fixed;
  inset: 0;
  z-index: 2600;
  display: flex;
  padding: calc(24px + var(--safe-top)) calc(24px + var(--safe-right)) calc(24px + var(--safe-bottom)) calc(24px + var(--safe-left));
  background: var(--bg);
  color: var(--text);
  overflow-y: auto;
}
.server-update-card {
  /* 内容超一屏时用 auto 外边距居中，避免 flex 居中把顶部推出滚动范围 */
  margin: auto;
  width: min(560px, 100%);
  background: var(--card-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-dialog);
  padding: 28px 28px 24px;
}
.su-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 18px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.06em;
}
.su-brand-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
}
.su-icon {
  width: 46px;
  height: 46px;
  display: grid;
  place-items: center;
  margin-bottom: 14px;
  border-radius: 12px;
  background: var(--accent-soft);
  color: var(--accent);
}
.su-icon.is-success {
  background: var(--success-soft);
  color: var(--success);
}
.su-icon.is-failed {
  background: var(--danger-soft);
  color: var(--danger);
}
.su-title {
  margin: 0 0 6px;
  font-size: var(--fs-h1);
  line-height: 1.35;
  font-weight: 700;
}
.su-sub {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.su-target {
  margin: 6px 0 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}
.su-progress {
  margin-top: 22px;
}
.su-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
.su-step {
  min-width: 0;
  color: var(--text);
  font-size: var(--fs-small);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.su-pct {
  flex: none;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.su-bar {
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--bg-secondary);
  border: 1px solid var(--border);
}
.su-bar > i {
  display: block;
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: var(--accent);
  transition: width var(--motion-base, 220ms) var(--ease-standard, ease);
}
.su-bar.indeterminate > i {
  width: 35%;
  animation: su-slide 1.4s ease-in-out infinite;
}
@keyframes su-slide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(320%); }
}
.su-logs {
  margin-top: 14px;
  padding: 10px 12px;
  max-height: 112px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--fs-caption);
  line-height: 1.55;
}
.su-logs div {
  overflow-wrap: anywhere;
}
.su-hint {
  margin: 16px 0 0;
  padding: 10px 12px;
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.55;
}
.su-result-meta {
  display: grid;
  gap: 4px;
  margin-top: 14px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: var(--bg-secondary);
}
.su-result-line {
  color: var(--text);
  font-size: var(--fs-small);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.su-result-line.is-muted {
  color: var(--text-secondary);
  font-size: var(--fs-caption);
}
.su-error-box {
  margin-top: 14px;
  padding: 11px 13px;
  border-radius: var(--radius-control);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--fs-small);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.su-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
.su-btn {
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  padding: 8px 16px;
  font-size: var(--fs-small);
  font-weight: 600;
  cursor: pointer;
}
.su-btn.ghost {
  background: var(--card-bg);
  border-color: var(--border-strong, var(--border));
  color: var(--text-secondary);
}
.su-btn.ghost:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.su-btn.primary {
  background: var(--action-solid);
  border-color: var(--action-solid);
  color: var(--on-action-solid);
}
.su-btn.primary:hover {
  background: var(--action-solid-hover, var(--action-solid));
  border-color: var(--action-solid-hover, var(--action-solid));
}
.su-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
@media (max-width: 768px) {
  .server-update-screen {
    padding-top: calc(48px + var(--safe-top));
  }
  .server-update-card {
    padding: 22px 20px 20px;
  }
}
</style>
