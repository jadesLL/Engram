<template>
  <!-- 会话列表：搜索 / 管理（批量归档·恢复·删除）/ 已归档分组 / 自动归档规则。
       抽屉里替换转录区显示；AI 首页的 Agent 工作台里则挂在左栏「历史对话」页签下（variant=sidebar）。
       两种形态共用同一份数据与动作，不再各写一套列表。 -->
  <section class="session-panel" :class="`variant-${variant}`" aria-label="会话列表">
    <div class="session-tools">
      <div class="session-search">
        <Icon name="search" :size="13" />
        <input
          v-model="chat.sessionQuery"
          type="text"
          placeholder="搜索会话标题"
          aria-label="搜索会话标题"
        />
      </div>
      <button
        v-if="variant === 'sidebar'"
        class="session-manage"
        type="button"
        v-tooltip="'新建对话'"
        aria-label="新建对话"
        @click="emit('new-session')"
      >
        <Icon name="plus" :size="13" />
      </button>
      <button
        v-if="chat.autoArchiveSupported"
        class="session-manage"
        type="button"
        :class="{ on: managing }"
        :aria-pressed="managing"
        @click="toggleManage"
      >{{ managing ? '完成' : '管理' }}</button>
    </div>
    <div class="session-list">
      <div
        v-for="session in chat.filteredSessions"
        :key="session.id"
        class="session-row"
        :class="{
          active: session.id === chat.activeSessionId,
          running: session.running,
          selected: selectedIds.has(session.id),
          managing,
        }"
      >
        <template v-if="renamingId === session.id && !managing">
          <input
            ref="renameEl"
            v-model="renameDraft"
            class="session-rename"
            type="text"
            aria-label="会话标题"
            @keydown.enter.prevent="commitRename(session.id)"
            @keydown.esc.prevent="cancelRename"
            @blur="commitRename(session.id)"
          />
        </template>
        <template v-else>
          <button
            class="session-open"
            type="button"
            @click="managing ? toggleSelected(session) : openSession(session.id)"
          >
            <span
              v-if="managing"
              class="session-check"
              :class="{ on: selectedIds.has(session.id) }"
              aria-hidden="true"
            >
              <Icon v-if="selectedIds.has(session.id)" name="check" :size="11" />
            </span>
            <span class="session-title">{{ session.title }}</span>
            <span class="session-sub">
              <span v-if="session.running" class="session-state running">
                <AppSpinner :size="11" /> 回复中
              </span>
              <span v-else-if="chat.unread[session.id]" class="session-state unread">新回复</span>
              <span
                v-else-if="badge(session)"
                class="session-state"
                :class="badgeKind(session)"
                v-tooltip="badgeTooltip(session)"
              >{{ badgeText(session) }}</span>
              <span v-else-if="session.titleSource === 'auto'" class="session-state auto" v-tooltip="'标题由内置 Agent 按内容自动生成'">自动命名</span>
              <span class="session-time">{{ formatSessionTime(session.updatedAt) }}</span>
            </span>
          </button>
          <template v-if="!managing">
            <button
              v-if="chat.autoArchiveSupported"
              class="session-action"
              type="button"
              :disabled="session.running"
              v-tooltip="session.running ? '正在回复，停止后才能归档' : '归档会话'"
              aria-label="归档会话"
              @click="archiveSession(session)"
            >
              <Icon name="archive" :size="13" />
            </button>
            <button
              class="session-action"
              type="button"
              v-tooltip="'重命名'"
              aria-label="重命名会话"
              @click="startRename(session)"
            >
              <Icon name="pencil" :size="13" />
            </button>
            <button
              class="session-action danger"
              type="button"
              v-tooltip="'删除会话'"
              aria-label="删除会话"
              @click="removeSession(session)"
            >
              <Icon name="trash" :size="13" />
            </button>
          </template>
        </template>
      </div>
      <p v-if="!chat.filteredSessions.length" class="session-empty">
        {{ chat.sessionQuery ? '没有匹配的会话' : (chat.archivedSessions.length ? '没有活跃会话' : '还没有会话') }}
      </p>

      <!-- 已归档：默认收起，搜索时自动展开命中的归档会话（否则「归档 = 搜不到」） -->
      <template v-if="archivedVisible && chat.filteredArchivedSessions.length">
        <div class="session-group-label">
          <Icon name="archive" :size="12" />已归档
        </div>
        <div
          v-for="session in chat.filteredArchivedSessions"
          :key="session.id"
          class="session-row archived"
          :class="{
            active: session.id === chat.activeSessionId,
            running: session.running,
            selected: selectedIds.has(session.id),
            managing,
          }"
        >
          <button
            class="session-open"
            type="button"
            @click="managing ? toggleSelected(session) : openSession(session.id)"
          >
            <span
              v-if="managing"
              class="session-check"
              :class="{ on: selectedIds.has(session.id) }"
              aria-hidden="true"
            >
              <Icon v-if="selectedIds.has(session.id)" name="check" :size="11" />
            </span>
            <span class="session-title">{{ session.title }}</span>
            <span class="session-sub">
              <span v-if="session.running" class="session-state running">
                <AppSpinner :size="11" /> 回复中
              </span>
              <span v-else class="session-state archived">已归档</span>
              <span class="session-time">{{ formatSessionTime(session.updatedAt) }}</span>
            </span>
          </button>
          <template v-if="!managing">
            <button
              v-if="chat.autoArchiveSupported"
              class="session-action"
              type="button"
              v-tooltip="'恢复会话'"
              aria-label="恢复会话"
              @click="restoreSession(session)"
            >
              <Icon name="restore" :size="13" />
            </button>
            <button
              class="session-action danger"
              type="button"
              v-tooltip="'删除会话'"
              aria-label="删除会话"
              @click="removeSession(session)"
            >
              <Icon name="trash" :size="13" />
            </button>
          </template>
        </div>
      </template>
      <p
        v-else-if="archivedVisible && chat.sessionQuery && !chat.filteredArchivedSessions.length"
        class="session-empty"
      >已归档里没有匹配的会话</p>
    </div>

    <!-- 管理态：整行点选，底部一条批量动作条（归档 / 恢复 / 删除） -->
    <div v-if="managing" class="session-bulkbar">
      <button class="session-bulk-link" type="button" @click="toggleSelectAll">
        {{ allVisibleSelected ? '取消全选' : '全选' }}
      </button>
      <span class="session-bulk-count">已选 {{ selectedIds.size }} 个</span>
      <button
        v-if="selectedActive.length"
        class="btn small"
        type="button"
        :disabled="bulkBusy"
        @click="archiveSelected"
      >归档</button>
      <button
        v-if="selectedArchived.length"
        class="btn small"
        type="button"
        :disabled="bulkBusy"
        @click="restoreSelected"
      >恢复</button>
      <button
        class="btn small danger"
        type="button"
        :disabled="bulkBusy || !selectedIds.size"
        @click="deleteSelected"
      >删除</button>
    </div>
    <div v-else-if="chat.autoArchiveSupported || chat.archivedSessions.length" class="session-foot">
      <button
        v-if="chat.archivedSessions.length"
        class="session-archived-toggle"
        type="button"
        :aria-expanded="showArchived"
        @click="showArchived = !showArchived"
      >
        <Icon name="archive" :size="12" />
        <span>已归档 {{ chat.archivedSessions.length }}</span>
        <Icon :name="showArchived ? 'chevron-up' : 'chevron-down'" :size="11" />
      </button>
      <span class="session-foot-spacer" />
      <AppSelect
        v-if="chat.autoArchiveSupported"
        class="session-policy"
        variant="mini"
        :model-value="String(chat.autoArchiveDays)"
        :options="autoArchiveOptions"
        aria-label="会话自动归档规则"
        title="超过所选天数没有新消息的会话会自动收进「已归档」"
        :disabled="savingPolicy"
        @change="saveAutoArchive"
      />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import Icon from './Icon.vue';
import AppSelect from './ui/AppSelect.vue';
import AppSpinner from './ui/AppSpinner.vue';
import {
  useChatStore,
  type ChatSession,
} from '../stores/chat';
import { useSyncStore } from '../stores/sync';
import {
  AUTO_ARCHIVE_DAY_OPTIONS,
  autoArchiveLabel,
  normalizeAutoArchiveDays,
} from '../lib/chatSessionArchive';
import { formatSessionTime } from '../lib/chatTime';
import { confirmDialog } from '../lib/confirm';
import { notify } from '../lib/notify';
import { sessionSourceBadge, type SessionSourceBadge } from '../lib/sessionSource';

/**
 * variant：
 *  - drawer：替换聊天转录区显示（ChatDrawer 头部「会话列表」按钮打开的样子）；
 *  - sidebar：挂进知识库侧栏的「历史对话」页签，跟随左栏宽度与滚动。
 */
const props = defineProps<{ variant?: 'drawer' | 'sidebar' }>();
const emit = defineEmits<{ (e: 'new-session'): void }>();
const variant = computed(() => props.variant || 'drawer');

const chat = useChatStore();
const sync = useSyncStore();

/* ===== 会话归档与批量管理 ===== */
/** 管理态：整行点选，底部出现批量动作条（归档 / 恢复 / 删除） */
const managing = ref(false);
const selectedIds = ref<Set<string>>(new Set());
/** 「已归档」分组是否展开；搜索命中归档会话时临时展开（见 archivedVisible） */
const showArchived = ref(false);
const savingPolicy = ref(false);
const bulkBusy = ref(false);
const autoArchiveOptions = AUTO_ARCHIVE_DAY_OPTIONS.map((days) => ({
  value: String(days),
  label: autoArchiveLabel(days),
}));
const archivedVisible = computed(
  () => showArchived.value || (!!chat.sessionQuery.trim() && chat.filteredArchivedSessions.length > 0)
);
const selectedSessions = computed(() => chat.sessions.filter((session) => selectedIds.value.has(session.id)));
const selectedActive = computed(() =>
  selectedSessions.value.filter((session) => !session.archived && !session.systemKey)
);
const selectedArchived = computed(() =>
  selectedSessions.value.filter((session) => session.archived && !session.systemKey)
);
const allVisibleSelected = computed(() => {
  const visible = [
    ...chat.filteredSessions,
    ...(archivedVisible.value ? chat.filteredArchivedSessions : []),
  ].filter((session) => !session.systemKey);
  return visible.length > 0 && visible.every((session) => selectedIds.value.has(session.id));
});

/* ===== 会话列表：切换 / 新建 / 改名 / 删除 ===== */
const renamingId = ref('');
const renameDraft = ref('');
const renameEl = ref<HTMLInputElement | null>(null);

function openSession(id: string) {
  if (id === chat.activeSessionId) return;
  void chat.selectSession(id);
}

function startRename(session: ChatSession) {
  renamingId.value = session.id;
  renameDraft.value = session.title;
  void nextTick(() => renameEl.value?.focus());
}

function cancelRename() {
  renamingId.value = '';
}

async function commitRename(id: string) {
  if (renamingId.value !== id) return;
  const title = renameDraft.value.trim();
  renamingId.value = '';
  if (!title) return;
  try {
    await chat.renameSession(id, title);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '改名失败');
  }
}

async function removeSession(session: ChatSession) {
  const ok = await confirmDialog({
    title: '删除会话',
    message: `「${session.title}」的对话记录会一并删除，已沉淀到知识库的内容不受影响。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  await chat.deleteSession(session.id);
}

/* ===== 会话归档：单个 / 批量 / 自动规则 ===== */

function toggleManage() {
  managing.value = !managing.value;
  renamingId.value = '';
  selectedIds.value = new Set();
}

/** 管理态点整行即勾选；系统会话（任务看板）不参与批量归档/删除 */
function toggleSelected(session: ChatSession) {
  if (session.systemKey) return;
  const next = new Set(selectedIds.value);
  if (next.has(session.id)) next.delete(session.id);
  else next.add(session.id);
  selectedIds.value = next;
}

function toggleSelectAll() {
  if (allVisibleSelected.value) {
    selectedIds.value = new Set();
    return;
  }
  const next = new Set(selectedIds.value);
  for (const session of [
    ...chat.filteredSessions,
    ...(archivedVisible.value ? chat.filteredArchivedSessions : []),
  ]) {
    if (!session.systemKey) next.add(session.id);
  }
  selectedIds.value = next;
}

async function archiveSession(session: ChatSession) {
  if (session.running) return;
  try {
    await chat.setSessionArchived(session.id, true);
    notify.info(`已归档「${session.title}」`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '归档失败');
  }
}

async function restoreSession(session: ChatSession) {
  try {
    await chat.setSessionArchived(session.id, false);
    notify.info(`已恢复「${session.title}」`);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '恢复失败');
  }
}

function exitManage() {
  managing.value = false;
  selectedIds.value = new Set();
}

async function archiveSelected() {
  const ids = selectedActive.value.map((session) => session.id);
  if (!ids.length) return;
  bulkBusy.value = true;
  try {
    const result = await chat.bulkArchiveSessions(ids, true);
    const running = result.skipped.filter((item) => item.reason === 'running').length;
    if (result.affected.length) {
      notify.info(`已归档 ${result.affected.length} 个会话${running ? `，${running} 个正在回复已跳过` : ''}`);
    } else if (running) {
      notify.info('选中的会话正在回复，停止后才能归档');
    } else {
      notify.info('没有需要归档的会话');
    }
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '批量归档失败');
  } finally {
    bulkBusy.value = false;
  }
}

async function restoreSelected() {
  const ids = selectedArchived.value.map((session) => session.id);
  if (!ids.length) return;
  bulkBusy.value = true;
  try {
    const result = await chat.bulkArchiveSessions(ids, false);
    notify.info(`已恢复 ${result.affected.length} 个会话`);
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '批量恢复失败');
  } finally {
    bulkBusy.value = false;
  }
}

async function deleteSelected() {
  const ids = selectedSessions.value.filter((session) => !session.systemKey).map((session) => session.id);
  if (!ids.length) return;
  const ok = await confirmDialog({
    title: '删除会话',
    message: `将删除选中的 ${ids.length} 个会话，对话记录一并删除；已沉淀到知识库的内容不受影响。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  bulkBusy.value = true;
  try {
    const result = await chat.bulkDeleteSessions(ids);
    notify.info(`已删除 ${result.affected.length} 个会话`);
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '批量删除失败');
  } finally {
    bulkBusy.value = false;
  }
}

/** 自动归档规则：保存后服务端立刻按新规则收一次，回执里说清这次收走了几个 */
async function saveAutoArchive(value: string) {
  const days = normalizeAutoArchiveDays(value);
  if (days === chat.autoArchiveDays) return;
  savingPolicy.value = true;
  try {
    const archived = await chat.setAutoArchiveDays(days);
    notify.info(
      `${autoArchiveLabel(days)}${archived.length ? `，已自动归档 ${archived.length} 个会话` : ''}`
    );
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '自动归档规则保存失败');
  } finally {
    savingPolicy.value = false;
  }
}

/** 管理态下改搜索词会隐藏已勾选的行：清掉勾选，避免「看不见却还在批量范围内」 */
watch(() => chat.sessionQuery, () => {
  if (managing.value) selectedIds.value = new Set();
});

/**
 * 每个会话的来源徽标：**本机产生的会话也标出来**（「本机」），别端来的标「来自 <设备>」。
 * 名字是服务端按中枢配置解析好的成员名（不是电脑主机名），全部逻辑在 lib/sessionSource。
 *
 * 未参与同步（role=none）时不标：那种情况下每个会话都是本机的，标满一列「本机」只是噪音；
 * 本机节点 id 还没取到时也不标（宁可少一个徽标，也不要误标成别端的）。
 */
const sourceBadges = computed(() => {
  const map = new Map<string, SessionSourceBadge>();
  const localNodeId = sync.configured ? sync.status?.nodeId : '';
  const localName = sync.status?.deviceLabel;
  for (const session of chat.filteredSessions) {
    const badge = sessionSourceBadge(session, localNodeId, localName);
    if (badge) map.set(session.id, badge);
  }
  return map;
});

function badge(session: { id: string }): SessionSourceBadge | null {
  return sourceBadges.value.get(session.id) || null;
}

/** 徽标配色：本机（中性）/ 别端（描边），取值直接当 class 用 */
function badgeKind(session: { id: string }): 'local' | 'foreign' {
  return badge(session)?.kind || 'local';
}

function badgeText(session: { id: string }): string {
  return badge(session)?.text || '';
}

function badgeTooltip(session: { id: string }): string {
  return badge(session)?.tooltip || '';
}
</script>

<style scoped>
.session-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
}

/* 左栏页签形态：跟着侧栏自己撑满，列表区内部滚动；页签头部已有「历史对话」标题，不再重复 */
.session-panel.variant-sidebar {
  height: 100%;
  padding: 8px 10px 6px;
}

/* 搜索框与「管理」并排：管理态整行点选、底部出批量动作条 */
.session-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}

.session-search {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-faint);
}

.session-manage {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
  line-height: 1.4;
  cursor: pointer;
}

.session-manage:hover {
  color: var(--text);
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
}

.session-manage.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.session-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: none;
  color: var(--text);
  font-size: var(--fs-small);
  outline: none;
}

.session-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.session-row {
  display: flex;
  align-items: center;
  gap: 2px;
  border: 1px solid transparent;
  border-radius: 8px;
}

.session-row:hover {
  background: var(--bg-secondary);
}

.session-row.active {
  border-color: color-mix(in srgb, var(--accent) 24%, var(--border));
  background: var(--accent-soft);
}

.session-row.running .session-title {
  font-weight: 600;
}

/* 管理态勾选：整行都是热区（触屏 44px 由行高保证），小方块只做视觉 */
.session-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--on-accent);
}

.session-check.on {
  border-color: var(--accent);
  background: var(--accent);
}

.session-row.managing .session-open {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 6px;
}

.session-row.managing .session-title {
  flex: 1;
}

.session-row.managing .session-sub {
  flex-basis: 100%;
  padding-left: 22px;
}

.session-row.selected {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--border));
  background: var(--accent-soft);
}

/* 已归档：标题与状态都弱化半档，和活跃会话区分开 */
.session-row.archived .session-title {
  color: var(--text-secondary);
}

.session-state.archived {
  color: var(--text-faint);
}

.session-group-label {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 8px 2px 0;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-group-label::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--border);
}

.session-open {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border: none;
  background: none;
  text-align: left;
  cursor: pointer;
}

.session-title {
  overflow: hidden;
  color: var(--text);
  font-size: var(--font-sm);
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.session-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-state {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg);
  font-size: var(--fs-caption);
}

.session-state.running {
  color: var(--accent);
}

.session-state.unread {
  background: var(--accent);
  color: var(--on-accent);
}

.session-state.auto {
  color: var(--text-faint);
}

/* 来源徽标：本机（中性灰）与别端（描边）——一眼看出这个会话是在哪台设备上产生的 */
.session-state.local {
  color: var(--text-faint);
}

.session-state.foreign {
  color: var(--text-faint);
  border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
}

.session-time {
  margin-left: auto;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.session-action {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 4px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-faint);
  cursor: pointer;
  /* 桌面端悬停才露出改名/删除，列表一眼看过去更干净；触屏没有悬停，常显（见底部媒体查询） */
  opacity: 0;
  transition: opacity 0.13s ease, background 0.13s ease, color 0.13s ease;
}

.session-row:hover .session-action,
.session-row:focus-within .session-action {
  opacity: 1;
}

.session-action:hover {
  background: var(--bg);
  color: var(--text);
}

/* 正在回复的会话不能归档：按钮保留但在悬停时也是灰的，避免看起来可点 */
.session-action:disabled,
.session-row:hover .session-action:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.session-action:disabled:hover {
  background: none;
  color: var(--text-faint);
}

.session-action.danger:hover {
  color: var(--danger);
}

.session-rename {
  flex: 1;
  min-width: 0;
  margin: 4px 6px;
  padding: 4px 6px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: var(--font-sm);
}

.session-empty {
  margin: 12px 4px;
  color: var(--text-faint);
  font-size: var(--fs-small);
}

/* 底部：左边「已归档 N」展开/收起，右边自动归档规则（管理态换成批量动作条） */
.session-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
}

.session-foot-spacer {
  flex: 1;
}

.session-archived-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 6px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  cursor: pointer;
}

.session-archived-toggle:hover {
  background: var(--bg-secondary);
  color: var(--text);
}

.session-policy {
  flex: none;
  max-width: 150px;
}

.session-bulkbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}

.session-bulk-link {
  padding: 3px 4px;
  border: none;
  background: none;
  color: var(--accent);
  font-size: var(--fs-caption);
  cursor: pointer;
}

.session-bulk-count {
  margin-right: auto;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

/* 触屏（无 hover + 粗指针）：桌面靠悬停才露出来的按钮必须常显，热区还要补到 44px */
@media (hover: none) and (pointer: coarse) {
  .session-action {
    opacity: 1;
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }

  .session-manage,
  .session-archived-toggle,
  .session-bulk-link,
  .session-bulkbar .btn {
    min-height: 44px;
    align-items: center;
  }

  .session-row.managing .session-open {
    min-height: 44px;
  }
}
</style>
