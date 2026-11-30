<template>
  <!-- AI 首页：左边问，右边是 Agent 修改实时预览（2026-11-30 取代原来的「今天」看板）。
       外壳/侧栏/标题栏都不在这里，保持与看板同一页；提问后不再自己拼一套对话壳，
       直接打开内置 Agent（与左下角 ✨ 同一个入口），转录/输入/模型选择/会话列表全部沿用那边。 -->
  <section class="home-ai" aria-label="AI 首页">
    <!-- 问候语是横跨两栏的页眉：右栏从 ASK 同一高度起，不再顶到问候语（用户口径：右边和 ask 等高） -->
    <header class="ai-hero">
      <h2 class="ai-greeting">{{ greeting }}</h2>
      <p class="ai-sub">
        库里有 <b>{{ pages }}</b> 个页面、<b>{{ files }}</b> 份原始资料<span class="ai-sub-extra"><span class="sep" aria-hidden="true">·</span> {{ taskCount }} 项待办<span class="sep" aria-hidden="true">·</span> 本周新增 <b>{{ weekly }}</b></span>
      </p>
    </header>

    <div class="ai-grid" :class="{ 'chat-open': chatOpen }">
      <div class="ai-main">
        <section class="ai-ask" aria-label="向 Engram 提问">
          <div class="ai-kicker"><span>ASK</span><span class="ai-kicker-rest">内置 Agent · 全库 · 会附上出处</span></div>
          <form class="ai-composer" @submit.prevent="send()">
            <div class="ai-input-row">
              <span class="ai-ps1" aria-hidden="true">&gt;</span>
              <label class="sr-only" for="home-ai-input">向 Engram 提问</label>
              <textarea
                id="home-ai-input"
                ref="inputEl"
                v-model="draft"
                rows="1"
                placeholder="问你的知识库，或让我做点什么…"
                aria-label="向 Engram 提问"
                @input="autoGrow"
                @keydown="onKey"
              />
            </div>
            <div class="ai-composer-foot">
              <!-- 本对话模型：与聊天抽屉同一份口径；没有控制台能力位时退成静态 Agent 标签 -->
              <span
                v-if="modelPickerVisible"
                class="ai-model"
                v-tooltip="'本对话使用的模型：切换后下一轮生效；「跟随默认」用内置 Agent 控制台里的默认模型'"
              >
                <Icon name="ai" :size="12" />
                <AppSelect
                  :model-value="homeModelValue"
                  :options="homeModelOptions"
                  variant="mini"
                  aria-label="本对话模型"
                  placeholder="默认模型"
                  :disabled="savingHomeModel"
                  empty-text="读不到模型列表"
                  @open="loadChatModels()"
                  @change="onHomeModelChange"
                />
              </span>
              <span v-else class="ai-chip"><Icon name="ai" :size="12" />{{ agentName || '内置 Agent' }}</span>
              <span class="ai-scope">全库</span>
              <span class="spacer" />
              <span class="ai-hint">Enter 发送 · Shift+Enter 换行</span>
              <button class="ai-send" type="submit" :disabled="!canSend || busy" :aria-label="busy ? '正在发送' : '发送'">
                <AppSpinner v-if="busy" :size="13" />
                <Icon v-else name="send" :size="14" />
                <span>{{ busy ? '发送中' : '发送' }}</span>
              </button>
            </div>
          </form>
          <p v-if="error" class="ai-error" role="alert">{{ error }}</p>
          <p class="ai-note"><Icon name="lock" :size="11" /> 只在本机检索；回答会标出来源页面。</p>
        </section>

        <section class="ai-suggest" aria-label="建议问题">
          <div class="ai-sec-head">
            <span class="ai-kicker">SUGGESTED <em>· 根据最近 7 天生成</em></span>
            <span class="spacer" />
            <button class="ai-text-btn" type="button" @click="shuffle">换一批</button>
          </div>
          <div class="ai-prompts">
            <button
              v-for="(prompt, index) in visiblePrompts"
              :key="prompt.text + index"
              class="ai-prompt"
              type="button"
              :title="prompt.text"
              @click="send(prompt.text)"
            >
              <span class="ai-idx" aria-hidden="true">{{ String(index + 1).padStart(2, '0') }}</span>
              <span class="ai-q">{{ prompt.text }}</span>
              <span class="ai-kind">{{ prompt.kind }}</span>
              <Icon name="chevron-right" :size="13" class="ai-go" />
            </button>
          </div>
        </section>

        <section class="ai-tools" aria-label="常用工具">
          <div class="ai-sec-head">
            <span class="ai-kicker">TOOLS</span>
            <span class="spacer" />
            <span class="ai-sec-meta">6 个入口</span>
          </div>
          <div class="ai-tool-grid">
            <button v-for="tool in tools" :key="tool.label" class="ai-tool" type="button" @click="runTool(tool)">
              <Icon :name="tool.icon" :size="15" />
              <span class="ai-tool-label">{{ tool.label }}</span>
              <span class="ai-tool-meta">{{ tool.meta }}</span>
            </button>
          </div>
        </section>

        <section class="ai-session" aria-label="上次会话">
          <div class="ai-pane-head">
            <span class="ai-dot ai" />
            <h3>上次会话</h3>
            <span class="ai-pane-meta">{{ lastSession ? sinceShort(lastSession.updatedAt) : '还没有会话' }}</span>
          </div>
          <div v-if="lastSession" class="ai-session-body">
            <span class="ai-badge"><Icon name="ai" :size="12" /></span>
            <div class="ai-session-text">
              <div class="ai-session-title">{{ lastSession.title || '未命名会话' }}</div>
              <div class="ai-session-meta">{{ agentName || '内置 Agent' }} · 全库<span v-if="lastSession.running"> · 正在回复</span></div>
            </div>
            <button class="ai-text-btn" type="button" @click="openLast">继续这个会话</button>
          </div>
          <div v-else class="ai-session-body">
            <span class="ai-badge"><Icon name="ai" :size="12" /></span>
            <div class="ai-session-text">
              <div class="ai-session-title">还没有会话</div>
              <div class="ai-session-meta">和 {{ agentName || '内置 Agent' }} 开始第一次对话</div>
            </div>
            <button class="ai-text-btn" type="button" @click="openLast">打开对话</button>
          </div>
        </section>

        <p class="ai-foot"><b>Enter</b> 发送<span class="sep" aria-hidden="true">·</span><b>Shift</b>+<b>Enter</b> 换行<span class="sep" aria-hidden="true">·</span><b>Ctrl</b>+<b>K</b> 搜索</p>
      </div>

      <!-- 右栏（2026-11-30）：不再放与对话无关的「今天」，改成 Agent 修改实时预览。
           对话在工作台里打开时这一栏让位给外壳右侧的整高预览（见 Home.vue），这里卸载避免两份同时订阅。 -->
      <aside v-if="!chatOpen" class="ai-preview" aria-label="修改预览">
        <AgentChangePreview />
      </aside>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import Icon from './Icon.vue';
import AppSelect from './ui/AppSelect.vue';
import AgentChangePreview from './AgentChangePreview.vue';
import AppSpinner from './ui/AppSpinner.vue';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { useChatStore } from '../stores/chat';
import { useRuntimeCapabilities } from '../lib/capabilities';
import {
  chatModelRouteLabel,
  chatModelSelectOptions,
  modelChoiceValue,
  normalizeChatModelsPayload,
  parseModelChoiceValue,
  type ChatModelRoute,
  type ChatModelsPayload,
} from '../lib/chatModel';
import { errorMessage } from '../lib/agentConsoleApi';
import { notify } from '../lib/notify';
import { sinceShort } from '../lib/homeBoardData';
import type { HomeAiPrompt } from '../lib/homeAiPrompts';

interface AiTool {
  icon: string;
  label: string;
  meta: string;
  path?: string;
  note?: boolean;
}

const props = defineProps<{
  greeting: string;
  pages: number;
  files: number;
  weekly: number;
  taskCount: number;
  inboxCount: number;
  agentName: string;
  prompts: HomeAiPrompt[];
}>();

const emit = defineEmits<{
  (e: 'go', path: string): void;
  (e: 'note'): void;
  /** 打开内置 Agent：宿主与左下角 ✨ 走同一个入口（桌面满窗 / 手机独立页） */
  (e: 'open-agent'): void;
}>();

const app = useAppStore();
const chat = useChatStore();
const { capabilities } = useRuntimeCapabilities();
/** 对话已在工作台里打开：右栏预览交给外壳，这里卸载自己，避免两份预览同时订阅事件 */
const chatOpen = computed(() => app.chatDrawerOpen && app.chatDrawerMode === 'full');

const draft = ref('');
const busy = ref(false);
const error = ref('');
const inputEl = ref<HTMLTextAreaElement | null>(null);
const batch = ref(0);
const canSend = computed(() => draft.value.trim().length > 0);

/* ===== 本对话模型（2026-11-30） =====
 * 与聊天抽屉同一份口径：模型按会话存（只影响当前对话、下一轮生效），空 = 跟随控制台默认。
 * 首页这里只是同一份数据的另一个入口；选中后打开内置 Agent，抽屉里的模型下拉也会跟着变。 */
const chatModels = ref<ChatModelsPayload | null>(null);
const chatModelsLoading = ref(false);
const savingHomeModel = ref(false);
let chatModelsLoadedAt = 0;
/** 还没有任何会话时先把选择记在这里：第一次提问建好会话后立刻写进去，不让选择落空 */
const pendingModel = ref<ChatModelRoute | null>(null);

const activeChatSession = computed(() => {
  const id = chat.activeSessionId;
  const fromList = (chat.sessions || []).find((session) => session.id === id);
  if (fromList) return fromList;
  // 列表还没拉回来时用快照兜底：两边是同一个会话，模型值一致
  const snapshot = chat.snapshot?.session;
  return snapshot && snapshot.id === id ? snapshot : null;
});
const homeSessionModel = computed<ChatModelRoute | null>(() =>
  activeChatSession.value ? activeChatSession.value.model ?? null : pendingModel.value
);
const homeModelValue = computed(() => modelChoiceValue(homeSessionModel.value));
const homeModelOptions = computed(() => chatModelSelectOptions(chatModels.value, homeSessionModel.value));
/** 与控制台同一能力位：服务端 / 桌面端恒开，手机绑定中枢后开 */
const modelPickerVisible = computed(() => capabilities.value.features.agentConsole);

/** 选择一旦落到具体会话上（新建 / 切换会话），悬空的待写值就作废 */
watch(activeChatSession, (session) => {
  if (session) pendingModel.value = null;
});

/**
 * 模型目录按需加载：展开下拉时才拉（60 秒内复用），不打开菜单就不会发任何请求。
 * 走 /api/assistant/models（profile patch + dump-config），不会顺带拉起控制台进程。
 */
async function loadChatModels(force = false): Promise<void> {
  if (chatModelsLoading.value) return;
  if (!force && chatModels.value && Date.now() - chatModelsLoadedAt < 60_000) return;
  chatModelsLoading.value = true;
  try {
    const { data } = await api.get('/api/assistant/models');
    chatModels.value = normalizeChatModelsPayload(data);
    chatModelsLoadedAt = Date.now();
  } catch {
    // 旧服务端 / 临时失败：保留已有目录；首次失败时下拉只剩「跟随默认」，不影响发消息
  } finally {
    chatModelsLoading.value = false;
  }
}

async function onHomeModelChange(value: string): Promise<void> {
  if (savingHomeModel.value) return;
  const next = parseModelChoiceValue(value);
  const current = homeSessionModel.value;
  if ((next?.provider || '') === (current?.provider || '') && (next?.model || '') === (current?.model || '')) return;
  const session = activeChatSession.value;
  if (!session) {
    // 还没有会话来落库：先记着，第一次提问建好会话后由 applyPendingModel 写进去
    pendingModel.value = next;
    notify.success(
      next
        ? `已选择 ${chatModelRouteLabel(chatModels.value, next)}，下一次提问生效`
        : '已恢复跟随默认模型，下一次提问生效'
    );
    return;
  }
  savingHomeModel.value = true;
  try {
    await chat.setSessionModel(session.id, next);
    notify.success(
      next
        ? `已切换到 ${chatModelRouteLabel(chatModels.value, next)}，下一轮生效`
        : '已恢复跟随默认模型，下一轮生效'
    );
  } catch (err) {
    notify.error(errorMessage(err, '切换模型失败'));
  } finally {
    savingHomeModel.value = false;
  }
}

/**
 * 首页每次提问都直接开一条新对话（2026-11-30 用户口径）：
 * 首页是「想到就问」的入口，不该接着上次没聊完的会话往下写；
 * 想继续旧对话走「上次会话」卡片或 Agent 工作台左栏的「历史对话」。
 * 还没有会话时选的模型随第一条消息一起落到这条新会话上。
 */
async function startNewConversation(): Promise<void> {
  const session = await chat.createSession();
  const route = pendingModel.value;
  if (route) {
    await chat.setSessionModel(session.id, route);
    pendingModel.value = null;
  }
}

/** 继续旧会话前，把「还没有会话时选的模型」落到当前会话上 */
async function applyPendingModel(): Promise<void> {
  const route = pendingModel.value;
  if (!route) return;
  await chat.init();
  const id = chat.activeSessionId;
  if (!id) return;
  await chat.setSessionModel(id, route);
  pendingModel.value = null;
}


/** 8 条推荐问题分两屏；数据变了回到第一屏，避免停在一个空屏 */
const visiblePrompts = computed(() => {
  const all = props.prompts || [];
  if (all.length <= 4) return all;
  const start = (batch.value * 4) % all.length;
  return Array.from({ length: 4 }, (_, index) => all[(start + index) % all.length]);
});
function shuffle() {
  const pages = Math.max(1, Math.ceil((props.prompts || []).length / 4));
  batch.value = (batch.value + 1) % pages;
}
watch(() => props.prompts, () => { batch.value = 0; });

const tools = computed<AiTool[]>(() => [
  { icon: 'lightbulb', label: '记想法', meta: 'Ctrl N', note: true },
  { icon: 'inbox', label: '收集箱', meta: props.inboxCount ? `${props.inboxCount} 待整理` : '空', path: '/inbox' },
  { icon: 'board', label: '任务看板', meta: `${props.taskCount} 项`, path: '/tasks' },
  { icon: 'graph', label: '知识图谱', meta: '全库关联', path: '/graph' },
  { icon: 'users', label: '客户调研', meta: '客户资料', path: '/customer-research' },
  { icon: 'search', label: '搜索', meta: 'Ctrl K', path: '/search' },
]);
function runTool(tool: AiTool) {
  if (tool.note) emit('note');
  else if (tool.path) emit('go', tool.path);
}

const lastSession = computed(() => {
  // 已归档的会话不再当「上次会话」：用户收起来的就是不常看的，继续入口要跟着藏
  const sessions = (chat.sessions || []).filter((session) => !session.systemKey && !session.archived);
  return [...sessions].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] || null;
});
onMounted(() => {
  void chat.loadSessions().catch(() => {});
  autoGrow();
});
async function openLast() {
  try {
    await applyPendingModel();
  } catch {
    /* 模型没写进去不挡打开：抽屉里还能再切 */
  }
  const session = lastSession.value;
  if (session) await chat.selectSession(session.id).catch(() => {});
  // 还没有任何会话也直接进：ChatDrawer 的 init 会创建第一条会话
  emit('open-agent');
}

function autoGrow() {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}
function onKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void send();
}

/**
 * 发送后打开内置 Agent（与左下角 ✨ 同一个入口、同一份 ChatDrawer）：
 * 首页只负责把问题递出去，转录、附件、工具轨迹、来源与模型选择都留在对话里。
 * 桌面 expanded 档会以三栏工作台展开：左栏知识库/历史对话、中栏对话、右栏修改预览。
 */
async function send(text?: string) {
  if (busy.value) return;
  const fromDraft = text === undefined;
  const content = String(fromDraft ? draft.value : text).trim();
  if (!content) {
    inputEl.value?.focus();
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    // 每次首页提问都开新对话；建会话失败就停下（不能把问题写进上一条会话）
    try {
      await startNewConversation();
    } catch (err) {
      throw new Error(errorMessage(err, '新建对话失败，请稍后重试'));
    }
    const accepted = await chat.send(content, { route: '/' });
    if (!accepted) throw new Error(chat.error || '问题没有发出，请稍后重试。');
    if (fromDraft) {
      draft.value = '';
      await nextTick();
      autoGrow();
    }
    emit('open-agent');
  } catch (err: any) {
    error.value = err?.message || '发送失败，请稍后重试。';
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.home-ai { min-width: 0; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }

.ai-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 318px;
  gap: 18px;
  align-items: start;
  /* 页眉（问候语）已经在上方独占一行，这里只留它到两栏的间距：右栏与 ASK 同一高度起 */
  margin-top: 24px;
}
.ai-main { min-width: 0; }
.ai-hero { min-width: 0; margin-top: 34px; }
.ai-greeting { margin: 0; font-size: clamp(28px, 2.6vw, 34px); font-weight: 600; letter-spacing: -0.02em; line-height: 1.18; }
.ai-sub { margin: 7px 0 0; font-size: var(--font-sm); color: var(--text-secondary); }
.ai-sub b { font-weight: 600; color: var(--text); }
.ai-sub .sep { margin: 0 7px; color: var(--border-strong); }
.ai-sub-extra { display: inline; }

.ai-kicker {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-family: var(--cc-mono);
  font-size: var(--fs-caption);
  font-weight: 650;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--text-faint);
}
.ai-kicker em { font-style: normal; font-weight: 400; letter-spacing: 0.04em; text-transform: none; }
.ai-kicker-rest { font-family: inherit; font-size: var(--fs-caption); font-weight: 400; letter-spacing: 0; text-transform: none; }

.ai-ask { margin-top: 0; }
.ai-ask > .ai-kicker { display: flex; margin-bottom: 8px; }
.ai-ask .ai-kicker-rest { margin-left: auto; }
.ai-composer {
  padding: 12px 13px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  background: var(--cc-composer, var(--card-bg));
  box-shadow: var(--shadow-raised);
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.ai-composer:focus-within { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft), var(--shadow-raised); }
.ai-input-row { display: flex; align-items: flex-start; gap: 9px; }
.ai-ps1 { flex: none; margin-top: 1px; color: var(--accent); font-family: var(--cc-mono); font-size: var(--fs-h3); font-weight: 600; line-height: 1.7; user-select: none; }
.ai-input-row textarea {
  flex: 1;
  min-width: 0;
  min-height: 46px;
  max-height: 160px;
  padding: 0;
  border: 0;
  border-radius: 0;
  outline: 0;
  background: transparent;
  /* 焦点环只留给 .ai-composer：全局 textarea:focus 的光圈会在框内再套一层 */
  box-shadow: none;
  color: var(--text);
  font-size: var(--fs-h3);
  line-height: 1.7;
  resize: none;
  overflow-y: auto;
}
.ai-input-row textarea::placeholder { color: var(--text-faint); }
.ai-composer-foot { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
.ai-composer-foot .spacer { flex: 1; }
.ai-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  white-space: nowrap;
}
.ai-chip svg { color: var(--accent); }
/* 本对话模型：胶囊里嵌一只 mini 下拉（与抽屉输入区的模型选择同一口径），长模型名省略 */
.ai-model {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: min(320px, 52%);
  height: 24px;
  padding: 0 3px 0 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
}
.ai-model > svg { flex: none; color: var(--accent); }
.ai-model :deep(.app-select) { flex: 0 1 auto; min-width: 0; }
/* 选择器带上 .v-mini：AppSelect 的 mini 样式是三段式，少一层会被 160px 上限截断 */
.ai-model :deep(.app-select.v-mini .app-select-trigger) {
  height: 22px;
  max-width: none;
  padding: 0 4px 0 0;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: var(--fs-caption);
}
.ai-model :deep(.app-select.v-mini .app-select-trigger:hover:not(:disabled)) { background: transparent; color: var(--text); }
.ai-model :deep(.app-select.v-mini.is-open .app-select-trigger) {
  border-color: transparent;
  background: transparent;
  box-shadow: none;
}
.ai-model :deep(.app-select.v-mini .app-select-trigger:focus-visible) {
  border-radius: 999px;
  outline: 1px solid var(--accent);
  outline-offset: 1px;
  box-shadow: none;
}
.ai-model :deep(.app-select.v-mini .app-select-label) { max-width: 250px; }
.ai-scope { font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); }
.ai-hint { font-size: var(--fs-caption); color: var(--text-faint); white-space: nowrap; }
.ai-send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  min-width: 30px;
  padding: 0 11px;
  border: 0;
  border-radius: 999px;
  background: var(--action-solid);
  color: var(--on-action-solid);
  font-size: var(--fs-small);
  font-weight: 600;
  white-space: nowrap;
  transition: background 150ms ease, color 150ms ease;
}
.ai-send:hover:not(:disabled) { background: var(--action-solid-hover); }
.ai-send:active:not(:disabled) { background: var(--action-solid-pressed); }
.ai-send:disabled {
  background: transparent;
  color: color-mix(in srgb, var(--action-solid) 60%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--action-solid) 28%, transparent);
}
.ai-error { margin: 8px 2px 0; font-size: var(--fs-small); line-height: 1.5; color: var(--danger); }
.ai-note { margin: 8px 2px 0; display: flex; align-items: center; gap: 5px; font-size: var(--fs-caption); color: var(--text-faint); }
.ai-note svg { color: var(--success); }

.ai-suggest { margin-top: 28px; }
.ai-tools { margin-top: 28px; }
.ai-session { margin-top: 28px; }
.ai-sec-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.ai-sec-head .spacer { flex: 1; }
.ai-sec-meta { font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); }
.ai-text-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 3px 5px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  white-space: nowrap;
}
.ai-text-btn:hover { background: var(--hover, var(--sidebar-hover)); color: var(--text); }

.ai-prompts { display: flex; flex-direction: column; gap: 6px; }
.ai-prompt {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 38px;
  padding: 8px 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  color: var(--text-secondary);
  font-size: var(--fs-small);
  text-align: left;
  transition: border-color 150ms ease, background 150ms ease, transform 150ms ease, box-shadow 150ms ease;
}
.ai-prompt:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text);
  transform: translateY(-1px);
  box-shadow: 0 3px 10px color-mix(in srgb, var(--accent) 12%, transparent);
}
.ai-idx { flex: none; width: 18px; font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); }
.ai-q { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ai-kind { flex: none; padding: 1px 6px; border: 1px solid var(--border); border-radius: 4px; font-size: var(--fs-caption); color: var(--text-faint); }
.ai-prompt:hover .ai-kind { border-color: color-mix(in srgb, var(--accent) 40%, transparent); color: var(--accent); }
.ai-go { flex: none; color: var(--text-faint); opacity: 0.45; transition: opacity 150ms ease, transform 150ms ease; }
.ai-prompt:hover .ai-go { color: var(--accent); opacity: 1; transform: translateX(2px); }

.ai-tool-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  overflow: hidden;
}
.ai-tool {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  height: 52px;
  padding: 0 13px;
  border: 0;
  border-left: 1px solid var(--border);
  /* 全局 button 默认 999px 胶囊：这里是表格单元格，圆角会让 hover 底色缩成一块药丸 */
  border-radius: 0;
  background: transparent;
  text-align: left;
}
.ai-tool:nth-child(3n + 1) { border-left: 0; }
.ai-tool:nth-child(n + 4) { border-top: 1px solid var(--border); }
.ai-tool:hover { background: var(--hover, var(--sidebar-hover)); }
/* 表格外框 overflow: hidden，键盘焦点环往里收才不会被裁掉 */
.ai-tool:focus-visible { outline-offset: -2px; }
.ai-tool svg { flex: none; color: var(--text-faint); }
.ai-tool:hover svg { color: var(--accent); }
.ai-tool-label { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--fs-small); font-weight: 600; color: var(--text-secondary); }
.ai-tool:hover .ai-tool-label { color: var(--text); }
.ai-tool-meta { flex: none; margin-left: auto; font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); }
.ai-tool:hover .ai-tool-meta { color: var(--text-secondary); }

.ai-session { border: 1px solid var(--border); border-radius: 10px; background: var(--card-bg); overflow: hidden; }
.ai-pane-head {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 11px 0 12px;
  border-bottom: 1px solid var(--border);
}
.ai-pane-head h3 { margin: 0; font-size: var(--font-sm); font-weight: 600; letter-spacing: 0.01em; }
.ai-pane-meta { margin-left: auto; font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); white-space: nowrap; }
.ai-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--text-faint); flex: none; }
.ai-dot.ai { background: var(--accent); }
.ai-dot.ok { background: var(--success); }

.ai-session-body { display: flex; align-items: center; gap: 9px; padding: 11px 12px; }
.ai-badge {
  flex: none;
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: linear-gradient(135deg, var(--accent), var(--ai, var(--accent)));
  color: var(--on-accent);
}
.ai-session-text { min-width: 0; flex: 1; }
.ai-session-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--font-sm); font-weight: 600; color: var(--text); }
.ai-session-meta { margin-top: 2px; font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); }
.ai-session .ai-text-btn { flex: none; }

.ai-foot { margin: 24px 0 0; font-family: var(--cc-mono); font-size: var(--fs-caption); color: var(--text-faint); }
.ai-foot b { font-weight: 500; color: var(--text-secondary); }
.ai-foot .sep { margin: 0 7px; color: var(--border-strong); }

/* 右栏：Agent 修改实时预览（替代原来的「今天」看板）。
   卡片形态与左栏各分区同一档：10px 圆角、发丝框、白卡底；高度跟视口走，内部自己滚。 */
.ai-preview {
  display: flex;
  min-width: 0;
  position: sticky;
  top: 0;
  height: min(620px, calc(100vh - 210px));
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
}
.ai-preview :deep(.change-preview) {
  flex: 1;
  min-width: 0;
  border-left: 0;
  background: transparent;
}
/* 对话已在工作台打开：右栏让给外壳的整高预览，这里不重复占列 */
.ai-grid.chat-open { grid-template-columns: 1fr; }

@media (max-width: 1024px) {
  .ai-hint { display: none; }
}
@container (max-width: 840px) {
  .ai-grid { grid-template-columns: 1fr; }
  /* 窄容器先保问答主列：预览只在工作台（外壳右栏）里出现 */
  .ai-preview { display: none; }
}
@container (max-width: 600px) {
  .ai-hero { margin-top: 26px; }
  .ai-grid { gap: 14px; }
  .ai-sub-extra { display: none; }
  .ai-greeting { font-size: clamp(24px, 6vw, 26px); }
  .ai-prompt { min-height: 40px; padding: 8px 9px; }
  .ai-prompt .ai-kind { display: none; }
  .ai-prompt .ai-idx { width: 14px; }
  .ai-tool-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ai-tool:nth-child(3n + 1) { border-left: 1px solid var(--border); }
  .ai-tool:nth-child(2n + 1) { border-left: 0; }
  .ai-tool:nth-child(n + 3) { border-top: 1px solid var(--border); }
  .ai-session-body { flex-wrap: wrap; }
  .ai-session .ai-text-btn { margin-left: 33px; }
  .home-ai { padding-bottom: 48px; }
}
/* ============ 本对话模型（2026-11-30） ============ */
/* 模型胶囊在窄容器里先让出「全库」标签，再自己截断：发送键与提示永远不挤掉 */
@container (max-width: 600px) {
  .ai-scope { display: none; }
  .ai-model { max-width: 62%; }
}

@media (pointer: coarse) {
  .ai-prompt { min-height: 48px; }
  .ai-tool { height: 58px; }
  .ai-send { min-height: 44px; padding: 0 14px; }
  .ai-text-btn { min-height: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  .ai-prompt, .ai-send, .ai-go { transition: none; }
  .ai-prompt:hover { transform: none; }
}
</style>
