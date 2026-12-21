<template>
  <AppModal :open="open" title="收集箱提炼设置" width="480px" @close="emit('close')">
    <div class="distill-settings">
      <p v-if="loading && !loaded" class="ds-note">正在读取提炼设置…</p>
      <p v-else-if="loadError" class="ds-note ds-err">{{ loadError }}</p>
      <template v-else>
        <div class="ds-field">
          <label class="ds-label" for="inbox-distill-model">文档与视频成文模型</label>
          <p class="ds-hint">
            网页、PDF/Office 文档整理与视频/音频成文默认跟随内置 Agent 控制台的默认模型；
            如平时对话用轻量模型，可在这里单独指定更强的长文本模型，直接复用控制台已配好的 API Key。
          </p>
          <select
            id="inbox-distill-model"
            v-model="selectedModelKey"
            class="ds-select"
            :disabled="saving"
          >
            <option value="">{{ defaultModelOptionLabel }}</option>
            <option
              v-for="opt in modelOptions"
              :key="optionKey(opt.provider, opt.model)"
              :value="optionKey(opt.provider, opt.model)"
            >
              {{ opt.providerLabel }} · {{ opt.label }}
            </option>
          </select>
        </div>

        <div class="ds-field">
          <span class="ds-label">B站视频提炼方式</span>
          <p class="ds-hint">
            有 CC 字幕的教程、测评或 PPT 讲解类视频，如发现按字幕提炼丢失画面图表，可切换为「画面优先」。
          </p>
          <div class="ds-radio-group" role="radiogroup" aria-label="B站视频提炼方式">
            <label class="ds-radio-card" :class="{ active: bilibiliStrategy === 'subtitle-first' }">
              <input
                v-model="bilibiliStrategy"
                type="radio"
                value="subtitle-first"
                :disabled="saving"
              />
              <div>
                <strong>字幕优先（默认）</strong>
                <small>有 CC 字幕时直接校对口播字幕成文，不下载视频，速度更快、更省流量。</small>
              </div>
            </label>
            <label class="ds-radio-card" :class="{ active: bilibiliStrategy === 'video-first' }">
              <input
                v-model="bilibiliStrategy"
                type="radio"
                value="video-first"
                :disabled="saving"
              />
              <div>
                <strong>画面优先（含关键帧配图）</strong>
                <small>始终下载视频由多模态模型观看画面与口播，长视频自动分段理解并抽取关键帧配图。</small>
              </div>
            </label>
          </div>
        </div>
      </template>
    </div>

    <template #footer>
      <button class="btn ghost" type="button" :disabled="saving" @click="emit('close')">取消</button>
      <button class="btn primary" type="button" :disabled="saving || !loaded" @click="save">
        {{ saving ? '保存中…' : '保存设置' }}
      </button>
    </template>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api } from '../api';
import { notify } from '../lib/notify';
import AppModal from './ui/AppModal.vue';

interface ModelRoute {
  provider: string;
  model: string;
}

interface ModelOption {
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
}

interface InboxConfigResponse {
  config: {
    modelRoute: ModelRoute | null;
    bilibiliStrategy: 'subtitle-first' | 'video-first';
  };
  models?: {
    default: ModelRoute | null;
    options: ModelOption[];
  };
}

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved'): void }>();

const loading = ref(false);
const loaded = ref(false);
const saving = ref(false);
const loadError = ref('');
const selectedModelKey = ref('');
const bilibiliStrategy = ref<'subtitle-first' | 'video-first'>('subtitle-first');
const defaultRoute = ref<ModelRoute | null>(null);
const modelOptions = ref<ModelOption[]>([]);

function optionKey(provider: string, model: string): string {
  return `${provider}::${model}`;
}

function parseOptionKey(key: string): ModelRoute | null {
  if (!key) return null;
  const idx = key.indexOf('::');
  if (idx <= 0) return null;
  const provider = key.slice(0, idx).trim();
  const model = key.slice(idx + 2).trim();
  return provider && model ? { provider, model } : null;
}

const defaultModelOptionLabel = computed(() => {
  if (defaultRoute.value?.model) {
    return `跟随内置 Agent 默认模型（当前：${defaultRoute.value.model}）`;
  }
  return '跟随内置 Agent 默认模型';
});

async function load(): Promise<void> {
  loading.value = true;
  loadError.value = '';
  try {
    const { data } = await api.get<InboxConfigResponse>('/api/inbox/config');
    const cfg = data?.config;
    bilibiliStrategy.value = cfg?.bilibiliStrategy === 'video-first' ? 'video-first' : 'subtitle-first';
    defaultRoute.value = data?.models?.default ?? null;
    const opts = Array.isArray(data?.models?.options) ? [...data.models!.options] : [];
    const saved = cfg?.modelRoute;
    if (saved && !opts.some((o) => o.provider === saved.provider && o.model === saved.model)) {
      opts.unshift({
        provider: saved.provider,
        providerLabel: saved.provider,
        model: saved.model,
        label: saved.model,
      });
    }
    modelOptions.value = opts;
    selectedModelKey.value = saved ? optionKey(saved.provider, saved.model) : '';
    loaded.value = true;
  } catch (error: any) {
    loadError.value = error?.response?.data?.error || error?.message || '读取收集箱提炼设置失败';
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    await api.put('/api/inbox/config', {
      config: {
        modelRoute: parseOptionKey(selectedModelKey.value),
        bilibiliStrategy: bilibiliStrategy.value,
      },
    });
    notify.success('已保存收集箱提炼设置');
    emit('saved');
    emit('close');
  } catch (error: any) {
    notify.error(error?.response?.data?.error || error?.message || '保存收集箱提炼设置失败');
  } finally {
    saving.value = false;
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) void load();
  },
  { immediate: true },
);
</script>

<style scoped>
.distill-settings {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.ds-note {
  margin: 0;
  font-size: var(--fs-body);
  color: var(--text-muted);
}

.ds-err {
  color: var(--danger);
}

.ds-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ds-label {
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--text);
}

.ds-hint {
  margin: 0;
  font-size: var(--fs-small);
  line-height: 1.55;
  color: var(--text-muted);
}

.ds-select {
  width: 100%;
  min-height: 38px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-secondary);
  color: var(--text);
  font-size: var(--fs-body);
}

.ds-select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.ds-radio-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ds-radio-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-secondary);
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.ds-radio-card.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.ds-radio-card input {
  margin-top: 3px;
  accent-color: var(--accent);
}

.ds-radio-card strong {
  display: block;
  font-size: var(--fs-body);
  font-weight: 600;
  color: var(--text);
}

.ds-radio-card small {
  display: block;
  margin-top: 2px;
  font-size: var(--fs-small);
  line-height: 1.5;
  color: var(--text-muted);
}
</style>
