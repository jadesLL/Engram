<template>
  <SettingsGroup
    anchor="agent-console"
    title="内置 Agent 控制台"
    hint="模型提供商、联网搜索与专精推理引擎的配置入口"
  >
    <div class="setting-row">
      <div class="setting-copy">
        <strong>引擎状态</strong>
        <span>{{ statusDetail }}</span>
      </div>
      <!-- 状态只在这里出现一处：卡头不再重复徽标，也不再用状态点 + 文字的旧写法 -->
      <span class="setting-value" :class="stateValueTone">{{ state.text }}</span>
    </div>

    <div class="setting-row">
      <div class="setting-copy">
        <strong>控制台</strong>
        <span>进程内原生专精引擎常驻就绪，修改模型或搜索配置立即对下一轮对话生效。</span>
      </div>
      <div class="setting-actions">
        <!-- 主次清晰：次按钮细框在前，唯一主按钮放最右（原先「黑实心 + 裸字刷新 + 裸字新标签」） -->
        <button class="btn" type="button" :disabled="busy" @click="refresh">
          {{ busy ? '处理中…' : '刷新' }}
        </button>
        <!-- 新标签只对浏览器 / Docker 端有意义：Electron 壳与手机 App 里都没有真正的浏览器标签页 -->
        <a
          v-if="!isDesktop && !isAndroidLocal"
          class="btn new-tab"
          href="/settings/agent-console"
          target="_blank"
          rel="noopener"
        >新标签打开</a>
        <button class="btn primary" type="button" @click="openConsole">打开控制台</button>
      </div>
    </div>

    <p v-if="problem" class="setting-note tone-warn">{{ problem }}</p>
    <p class="setting-note">原生引擎直连知识库与 SQLite 配置，无需额外后台子进程或 Node 运行时。</p>
  </SettingsGroup>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { notify } from '../../lib/notify';
import SettingsGroup from './SettingsGroup.vue';
import {
  errorMessage,
  getConsoleStatus,
  type ConsoleStatusPayload,
} from '../../lib/agentConsoleApi';
import { consoleStateLabel, formatStartedAt, normalizeConsoleState } from '../../lib/agentConsoleUi';
import { useRuntimeCapabilities, isLocalShellRuntime } from '../../lib/capabilities';

/**
 * 设置页里的「内置 Agent 控制台」入口卡（2026-10 原生化）：
 * 只保留运行状态 + 生命周期按钮 + 打开控制台（router push 到整页 /settings/agent-console）。
 * 配置表单在 views/AgentConsoleView.vue 的三个面板里，这里只保留入口与生命周期操作。
 *
 * 桌面端（window.wikiDesktop）不显示「在新标签打开」：Electron 壳里新标签没有意义；
 * 手机（android-local）同理不显示（v1.5.1）：App 内没有标签页概念，点开只会是一个无意义的 WebView；
 * 浏览器 / Docker 端保留一个 <a target="_blank"> 方便把控制台钉到另一个标签页。
 */

const router = useRouter();
const { capabilities } = useRuntimeCapabilities();
const isDesktop = Boolean((window as any).wikiDesktop);
/** 手机 App 内的本地服务：绑定中枢后控制台可用（窄代理），但「新标签打开」没有意义 */
const isAndroidLocal = computed(() => isLocalShellRuntime(capabilities.value.runtime));

const status = ref<ConsoleStatusPayload | null>(null);
const loadError = ref('');
const busy = ref(false);

const state = computed(() => consoleStateLabel(status.value));
const startedAtLabel = computed(() => formatStartedAt(status.value?.startedAt));

/** 运行状态行的说明：启动时间（dsh 版本已在上方「内置 Agent」卡片展示，这里不重复） */
const statusDetail = computed(() => {
  if (startedAtLabel.value) return `启动于 ${startedAtLabel.value}`;
  return '点「刷新」重新读取状态。';
});

/** 行尾状态色：运行中 = 已完成，失败 = 需处理，未读取 / 未启动 = 普通值不上色 */
const stateValueTone = computed(() => {
  if (state.value.tone === 'ok') return 'tone-ok';
  if (state.value.tone === 'warn') return 'tone-warn';
  return '';
});

/** 「哪里不对」的一句话；空串表示正常（只讲原因与下一步，不重复行尾状态词） */
const problem = computed(() => {
  if (loadError.value) return `状态读取失败：${loadError.value}`;
  const current = status.value;
  if (!current) return '';
  if (!current.running) {
    return current.error
      ? `启动失败：${current.error}`
      : '点「刷新」拉起控制台，或进控制台页里重试。';
  }
  if (!current.upstreamReady) return '内置 Agent 引擎尚未就绪，稍等片刻再点「刷新」。';
  return '';
});

function openConsole(): void {
  void router.push('/settings/agent-console');
}

/** 读取状态：BFF 的 GET /status 会确保控制台已启动（与旧版状态接口的行为一致） */
async function load(): Promise<void> {
  loadError.value = '';
  try {
    status.value = normalizeConsoleState(await getConsoleStatus());
  } catch (error) {
    loadError.value = errorMessage(error, '服务端没有响应');
  }
}

async function refresh(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await load();
    if (status.value?.running) notify.success('控制台状态已刷新');
  } finally {
    busy.value = false;
  }
}

onMounted(() => void load());
</script>

<style scoped>
/* 「新标签打开」是链接形态的按钮：去掉链接下划线（含悬停），其余交给 .btn 基元 */
.new-tab,
.new-tab:hover {
  text-decoration: none;
}
</style>
