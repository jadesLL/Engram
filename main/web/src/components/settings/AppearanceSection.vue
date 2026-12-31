<template>
  <SettingsGroup class="settings-native" anchor="account-appearance" title="外观" :default-open="true" flush>
    <div class="setting-row">
      <div class="setting-copy">
        <strong>主题</strong>
        <span>选择界面明暗外观，修改后立即生效。</span>
      </div>
      <div class="segmented" role="radiogroup" aria-label="主题">
        <button
          v-for="opt in themeOptions"
          :key="opt.value"
          type="button"
          role="radio"
          :aria-checked="app.theme === opt.value"
          :class="{ active: app.theme === opt.value }"
          @click="app.setTheme(opt.value as any)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div v-if="uiZoomState.supported" class="setting-row">
      <div class="setting-copy">
        <strong>界面缩放</strong>
        <span>调整整个软件的显示比例，不绑定快捷键；编辑页与阅读页可用 Ctrl + 滚轮等比缩放页面内容。</span>
      </div>
      <div class="setting-actions ui-zoom-controls">
        <button
          class="btn ui-zoom-step"
          type="button"
          aria-label="缩小界面"
          :disabled="uiZoomState.factor <= UI_ZOOM_MIN"
          @click="stepGlobalZoom(-1)"
        >−</button>
        <AppSelect
          class="ui-zoom-select"
          :model-value="uiZoomValue"
          :options="uiZoomOptions"
          aria-label="界面缩放比例"
          @update:model-value="onSelectGlobalZoom"
        />
        <button
          class="btn ui-zoom-step"
          type="button"
          aria-label="放大界面"
          :disabled="uiZoomState.factor >= UI_ZOOM_MAX"
          @click="stepGlobalZoom(1)"
        >+</button>
        <button
          class="btn"
          type="button"
          :disabled="isDefaultUiZoom"
          @click="resetUiZoom"
        >重置</button>
      </div>
    </div>

    <div class="setting-row">
      <div class="setting-copy">
        <strong>悬停提示</strong>
        <span>提示气泡尽量不遮挡内容，必要时换边或收窄。</span>
      </div>
      <label class="switch-control">
        <input
          type="checkbox"
          :checked="tipStrict"
          :aria-label="'悬停提示严格避让，' + (tipStrict ? '已开启' : '已关闭')"
          @change="toggleTipStrict"
        />
        <span aria-hidden="true"></span>
      </label>
    </div>

    <div class="setting-row">
      <div class="setting-copy">
        <strong>显示 AI 工作区</strong>
        <span>在侧栏底部显示 AI 工作日志与关系库（只读）。</span>
      </div>
      <label class="switch-control">
        <input
          type="checkbox"
          :checked="app.showAiWorkspace"
          :aria-label="'显示 AI 工作区，' + (app.showAiWorkspace ? '已显示' : '已隐藏')"
          @change="toggleAiWorkspace"
        />
        <span aria-hidden="true"></span>
      </label>
    </div>
    <!-- 手机轻振开关并入「外观」卡（原先另起一张无折叠箭头的「触觉反馈」卡，导致列表摘要与卡数不一致） -->
    <div v-if="mobileLayout" class="setting-row">
      <div class="setting-copy">
        <strong>轻振确认</strong>
        <span>入库、删除、切换底栏时轻振一下。</span>
      </div>
      <label class="switch-control">
        <input
          type="checkbox"
          :checked="hapticsOn"
          :aria-label="'触觉反馈，' + (hapticsOn ? '已开启' : '已关闭')"
          @change="toggleHaptics"
        />
        <span aria-hidden="true"></span>
      </label>
    </div>
  </SettingsGroup>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import SettingsGroup from './SettingsGroup.vue';
import AppSelect from '../ui/AppSelect.vue';
import { useAppStore } from '../../stores/app';
import { notify } from '../../lib/notify';
import { getTooltipStrict, setTooltipStrict } from '../../lib/tooltip';
import { haptic, isHapticsEnabled, setHapticsEnabled } from '../../lib/haptics';
import {
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEPS,
  resetUiZoom,
  setUiZoom,
  stepUiZoom,
  uiZoomState,
  zoomPercent,
} from '../../lib/uiZoom';

/**
 * 「界面与检索 → 外观」分组。
 * 2026-09-28 从 AccountPanel 拆出（方案 A「一事一类」）：外观属于「界面与检索」，
 * 与账户凭据不再同页；拆出后 AccountPanel 只剩账户与连接通道。
 *
 * 2026-11 第二轮内容精修：行说明压到一句（说结果，不写「逐边比较、不外移、不画引导线」这类
 * 实现细节）；开关旁不再重复「已开启/已关闭」，状态由开关本身 + aria-label 承担；卡头说明
 * 只写「本机即时生效」，不再复读卡内信息。
 */
const app = useAppStore();

const mobileMedia = window.matchMedia('(max-width: 768px)');
const mobileLayout = ref(mobileMedia.matches);
function onMobileMediaChange(event: MediaQueryListEvent) {
  mobileLayout.value = event.matches;
}
mobileMedia.addEventListener('change', onMobileMediaChange);
onBeforeUnmount(() => mobileMedia.removeEventListener('change', onMobileMediaChange));

const hapticsOn = ref(isHapticsEnabled());
function toggleHaptics(event: Event): void {
  const on = (event.target as HTMLInputElement).checked;
  hapticsOn.value = on;
  setHapticsEnabled(on);
  if (on) haptic('tap');
  notify.success(on ? '触觉反馈：已开启' : '触觉反馈：已关闭');
}

// 悬停提示避让强度（全局偏好，存 localStorage；提示引擎每次显示时读取）
const tipStrict = ref(getTooltipStrict());
function toggleTipStrict(event: Event): void {
  const on = (event.target as HTMLInputElement).checked;
  tipStrict.value = on;
  setTooltipStrict(on);
  notify.success(on ? '悬停提示：严格避让（不遮挡内容）' : '悬停提示：就近优先');
}

/** 侧栏「AI 工作区」显示开关：默认隐藏，打开后写服务端设置（多端一致，失败回滚） */
async function toggleAiWorkspace(event: Event): Promise<void> {
  const on = (event.target as HTMLInputElement).checked;
  try {
    await app.setShowAiWorkspace(on);
    notify.success(on ? 'AI 工作区：已显示在侧栏底部' : 'AI 工作区：已隐藏');
  } catch {
    notify.error('保存失败，请重试');
  }
}

const themeOptions = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

const uiZoomValue = computed(() => String(uiZoomState.factor));
const isDefaultUiZoom = computed(() => Math.abs(uiZoomState.factor - 1) < 0.001);
const uiZoomOptions = computed(() => {
  const steps: number[] = [...UI_ZOOM_STEPS];
  if (!steps.some((step) => Math.abs(step - uiZoomState.factor) < 0.001)) {
    steps.push(uiZoomState.factor);
    steps.sort((a, b) => a - b);
  }
  return steps.map((step) => ({
    value: String(step),
    label: `${zoomPercent(step)}%`,
  }));
});

function stepGlobalZoom(direction: 1 | -1): void {
  setUiZoom(stepUiZoom(uiZoomState.factor, direction));
}

function onSelectGlobalZoom(raw: string): void {
  const next = Number(raw);
  if (Number.isFinite(next)) setUiZoom(next);
}
</script>

<style scoped>
.ui-zoom-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ui-zoom-step {
  min-width: 32px;
  padding: 0 8px;
}
.ui-zoom-select {
  width: 92px;
}
</style>
