<template>
  <section class="console-panel settings-native">
    <header class="panel-head">
      <div>
        <h3>高级</h3>
        <p>内置 Agent 原生进程内引擎的运行状态与诊断信息；配置存于本地 SQLite，无需独立子进程。</p>
      </div>
      <span v-if="payload && !payload.writable" class="readonly-badge">只读</span>
    </header>

    <div v-if="loading && !payload" class="panel-loading" aria-busy="true">
      <span class="skeleton-line" />
      <span class="skeleton-line short" />
    </div>
    <div v-else-if="error && !payload" class="panel-error">
      <p><Icon name="alert" :size="15" /> 高级设置读取失败：{{ error }}</p>
      <button class="btn small" type="button" @click="emit('retry')">重试</button>
    </div>

    <template v-else>
      <p v-if="error" class="state-strip tone-warn panel-strip">
        <span class="state-dot" aria-hidden="true" />
        <span>刷新失败：{{ error }}（仍显示上一次读取的配置）</span>
      </p>
      <p v-if="payload && !payload.writable" class="state-strip panel-strip">
        <span class="state-dot" aria-hidden="true" />
        <span>当前环境不允许修改高级设置：以下内容仅供查看。</span>
      </p>

      <!-- 本地运行轨迹日志 -->
      <article class="console-card">
        <div class="card-head">
          <div>
            <h4>本地运行轨迹日志</h4>
            <p>按日以 JSONL 记录每轮推理步数、工具调用耗时、压缩与重试轨迹，便于排查复杂任务。</p>
          </div>
        </div>
        <div class="card-body">
          <div class="setting-line">
            <div class="setting-copy">
              <strong>记录本地结构化运行轨迹（JSONL）</strong>
              <span>默认关闭；开启后仅落盘到本机数据目录并自动脱敏密钥与令牌、按天滚动且保留 14 天，永不上传。</span>
            </div>
            <label class="switch-control">
              <input
                type="checkbox"
                :checked="data.sessionLog.enabled"
                :disabled="!data.writable || savingSessionLog"
                @change="toggleSessionLog"
              />
              <span aria-hidden="true"></span>
              <em>{{ savingSessionLog ? '保存中…' : data.sessionLog.enabled ? '已开启' : '已关闭' }}</em>
            </label>
          </div>
        </div>
      </article>

      <!-- 诊断 -->
      <article class="console-card">
        <div class="card-head">
          <div>
            <h4>引擎诊断</h4>
            <p>Engram 原生进程内 Agent 引擎的数据目录与运行状态。</p>
          </div>
        </div>
        <div class="card-body">
          <div class="diag-rows">
            <div class="diag-row">
              <span>运行引擎</span>
              <strong class="diag-value">{{ status?.dshVersion || 'Engram Native 1.0.0' }}</strong>
            </div>
            <div class="diag-row">
              <span>数据目录</span>
              <strong class="diag-value path">{{ home || '未知' }}</strong>
            </div>
            <div v-if="traceDir" class="diag-row">
              <span>轨迹目录</span>
              <strong class="diag-value path">{{ traceDir }}</strong>
            </div>
            <div class="diag-row">
              <span>引擎状态</span>
              <strong class="diag-value" :class="status?.upstreamReady ? 'state-ok' : 'state-muted'">
                {{ status?.upstreamReady ? '已就绪（进程内常驻）' : '未就绪' }}
              </strong>
            </div>
            <div v-if="status?.origin" class="diag-row">
              <span>服务地址</span>
              <strong class="diag-value path">{{ status.origin }}</strong>
            </div>
            <div v-if="status?.error && !status.running" class="diag-row">
              <span>错误</span>
              <strong class="diag-value state-warn">{{ status.error }}</strong>
            </div>
          </div>
          <p class="faint small diag-foot">
            原生引擎直接运行在 Engram 服务进程内，零外部子进程开销；模型与联网搜索配置存于本地 SQLite，保存后立即对下一轮对话生效。
          </p>
        </div>
      </article>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import Icon from '../Icon.vue';
import { notify } from '../../lib/notify';
import {
  errorMessage,
  putSessionLog,
  type AdvancedPayload,
  type ConsoleStatusPayload,
} from '../../lib/agentConsoleApi';
import { normalizeAdvanced, revisionConflict } from '../../lib/agentConsoleUi';

/**
 * 高级面板：Engram 原生进程内 Agent 本地运行轨迹开关与引擎诊断信息。
 */

const props = defineProps<{
  payload: AdvancedPayload | null;
  status: ConsoleStatusPayload | null;
  loading: boolean;
  error: string;
}>();

const emit = defineEmits<{
  (e: 'saved', payload: AdvancedPayload): void;
  (e: 'conflict'): void;
  (e: 'retry'): void;
}>();

const data = computed<AdvancedPayload>(() => props.payload ?? normalizeAdvanced(null));
const home = computed(() => data.value.console.home);
const traceDir = computed(() => data.value.console.traceDir || '');
const savingSessionLog = ref(false);

async function toggleSessionLog(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  if (!input || !data.value.writable || savingSessionLog.value) return;
  const nextEnabled = input.checked;
  savingSessionLog.value = true;
  try {
    const updated = normalizeAdvanced(
      await putSessionLog({
        enabled: nextEnabled,
        expectedRevision: data.value.sessionLog.revision,
      }),
    );
    emit('saved', updated);
    notify.success(nextEnabled ? '已开启本地运行轨迹日志（自动脱敏、不上传）' : '已关闭本地运行轨迹日志');
  } catch (err) {
    input.checked = data.value.sessionLog.enabled;
    if (revisionConflict(err)) {
      notify.error('配置已在别处被修改，已刷新为最新版本，请重试');
      emit('conflict');
    } else {
      notify.error(errorMessage(err, '保存运行轨迹开关失败'));
    }
  } finally {
    savingSessionLog.value = false;
  }
}
</script>

<style scoped>
.console-panel {
  container-type: inline-size;
}
.panel-head {
  align-items: flex-start;
  padding: 0 2px 16px;
  border-bottom: 0;
}
.readonly-badge {
  flex: none;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  font-weight: 600;
  white-space: nowrap;
}
.panel-loading {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 0 14px;
}
.skeleton-line {
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--bg-secondary), var(--border), var(--bg-secondary));
  background-size: 200% 100%;
  animation: console-skeleton 1.2s ease-in-out infinite;
}
.skeleton-line.short {
  width: 56%;
}
@keyframes console-skeleton {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.panel-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--font-sm);
}
.panel-error p {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.panel-strip {
  margin: 0 0 14px;
}
.console-card {
  margin-bottom: 18px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--card-bg);
  box-shadow: 0 1px 2px rgba(29, 27, 23, 0.035);
  overflow: hidden;
}
.console-card:last-child {
  margin-bottom: 0;
}
.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 15px 20px 6px;
  border-bottom: 0;
  background: transparent;
}
.card-head h4 {
  margin: 0;
  font-size: var(--fs-h3);
  font-weight: 600;
}
.card-head p {
  margin: 4px 0 0;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.55;
}
.card-body {
  padding: 0 20px 16px;
}
.setting-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.setting-copy {
  min-width: 0;
}
.setting-copy strong {
  display: block;
  font-size: var(--font-md);
  font-weight: 600;
}
.setting-copy span {
  display: block;
  margin-top: 5px;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  line-height: 1.55;
}
.diag-rows {
  border: 0;
  border-radius: 0;
  background: transparent;
  overflow: hidden;
}
.diag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 9px 0;
  border-bottom: 1px solid var(--border);
  font-size: var(--fs-small);
}
.diag-row:last-child {
  border-bottom: 0;
}
.diag-row > span {
  flex: none;
  color: var(--text-faint);
}
.diag-value {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-weight: 500;
  text-align: right;
  overflow-wrap: anywhere;
}
.diag-value.path {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
}
.state-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-faint);
}
.state-dot.tone-ok {
  background: var(--success);
}
.state-dot.tone-warn {
  background: var(--warning);
}
.state-dot.tone-muted {
  background: var(--text-faint);
}
.state-ok {
  color: var(--success);
}
.state-warn {
  color: var(--warning);
}
.state-muted {
  color: var(--text-secondary);
}
.diag-foot {
  margin: 12px 0 0;
  line-height: var(--lh-body);
}
.faint {
  color: var(--text-faint);
}
.small {
  font-size: 11.5px;
}

@container (max-width: 620px) {
  .setting-line {
    flex-direction: column;
    align-items: flex-start;
  }
  .diag-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
  }
  .diag-value {
    text-align: left;
  }
}

@media (max-width: 768px) {
  .card-head {
    flex-direction: column;
  }
  .panel-error {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
