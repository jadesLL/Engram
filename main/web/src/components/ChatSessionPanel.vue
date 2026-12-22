<template>
  <!-- 会话列表：搜索 / 整理（时间排序·自定义分组·拖动）/ 置顶 / 管理（批量归档·恢复·删除）/ 已归档。
       抽屉里替换转录区显示；AI 首页的 Agent 工作台里挂在左栏「历史对话」页签下（variant=sidebar）。 -->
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

    <!-- 整理条：时间排序 / 手动排序 + 分组入口。管理态隐藏（底部批量条接管）。 -->
    <div v-if="!managing" class="session-organize">
      <span class="session-sort">
        <Icon name="sort" :size="12" />
        <AppSelect
          :model-value="sortMode"
          :options="sortOptions"
          variant="mini"
          aria-label="会话排序方式"
          @change="setSortMode"
        />
      </span>
      <span class="spacer" />
      <span v-if="sortMode === 'manual'" class="session-organize-hint">拖动排序</span>
      <div class="session-groups-anchor">
        <button
          ref="groupBtnEl"
          class="session-groups-btn"
          type="button"
          :class="{ on: groupMenuOpen }"
          v-tooltip="'管理自定义分组'"
          aria-label="管理自定义分组"
          aria-haspopup="menu"
          :aria-expanded="groupMenuOpen"
          @click="groupMenuOpen = !groupMenuOpen"
        >
          <Icon name="folder-plus" :size="13" />
          <span>分组</span>
        </button>
        <div
          v-if="groupMenuOpen"
          ref="groupMenuEl"
          class="session-groups-menu"
          role="menu"
          aria-label="自定义分组"
        >
          <button class="session-groups-item primary" type="button" role="menuitem" @click="createGroup">
            <Icon name="plus" :size="13" /><span>新建分组</span>
          </button>
          <div v-if="!chat.sessionGroups.length" class="session-groups-empty">还没有分组</div>
          <div v-for="group in chat.sessionGroups" :key="group.id" class="session-groups-row">
            <span class="session-groups-name" :title="group.name">{{ group.name }}</span>
            <span class="session-groups-count">{{ groupSessionCount(group.id) }}</span>
            <button class="session-groups-action" type="button" v-tooltip="'重命名'" aria-label="重命名分组" @click="renameGroup(group)">
              <Icon name="pencil" :size="12" />
            </button>
            <button class="session-groups-action danger" type="button" v-tooltip="'删除分组'" aria-label="删除分组" @click="removeGroup(group)">
              <Icon name="trash" :size="12" />
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="session-list">
      <template v-for="section in sections" :key="section.key">
        <div
          v-if="section.kind !== 'flat'"
          class="session-section-head"
          :class="{
            'drop-target': (!!section.groupId && groupDropId === section.groupId) || (dropSectionKey === section.key && !dropTarget?.beforeId),
            dragging: !!section.groupId && groupDragId === section.groupId,
          }"
          :draggable="section.kind === 'group' && groupDragEnabled"
          @dragstart="onGroupDragStart(section, $event)"
          @dragend="clearGroupDrag"
          @dragover="onSectionDragOver(section, $event)"
          @drop.prevent="dropOnSection(section, $event)"
        >
          <Icon
            v-if="section.kind === 'group' && groupDragEnabled"
            name="grip-vertical"
            :size="12"
            class="session-section-grip"
            aria-hidden="true"
          />
          <Icon v-if="section.kind === 'pinned'" name="pin" :size="12" class="session-section-icon" />
          <span class="session-section-name" :title="section.title">{{ section.title }}</span>
          <span class="session-section-count">{{ section.sessions.length }}</span>
        </div>

        <div
          class="session-section-body"
          :class="{ 'drop-target': dropSectionKey === section.key && !dropTarget?.beforeId }"
          @dragover="onSectionDragOver(section, $event)"
          @drop.prevent="dropOnSection(section, $event)"
        >
          <ChatSessionRow
            v-for="session in section.sessions"
            :key="session.id"
            :session="session"
            :active="session.id === chat.activeSessionId"
            :selected="selectedIds.has(session.id)"
            :managing="managing"
            :renaming="renamingId === session.id"
            :draggable="canDragRows && !session.systemKey"
            :dragging="dragSessionId === session.id"
            :drop-before="dropTarget?.sectionKey === section.key && dropTarget?.beforeId === session.id"
            :drop-after="dropAfterId === session.id"
            :badge="badgeOf(session)"
            :show-pin="!managing && !session.systemKey"
            @open="openSession"
            @toggle-select="toggleSelected"
            @pin="togglePin"
            @archive="archiveSession"
            @restore="restoreSession"
            @rename="startRename"
            @remove="removeSession"
            @commit-rename="commitRename"
            @cancel-rename="cancelRename"
            @dragstart="onRowDragStart"
            @dragend="clearRowDrag"
            @drag-over="onRowDragOver(section, session, $event)"
            @drop="dropOnRow(section, session, $event)"
          />
          <p
            v-if="!section.sessions.length && (section.kind === 'group' || section.kind === 'ungrouped')"
            class="session-section-empty"
          >{{ section.kind === 'ungrouped' ? '拖到这里 = 取消分组' : '拖会话到这里' }}</p>
        </div>
      </template>

      <p v-if="!sections.some((section) => section.sessions.length) && !chat.filteredArchivedSessions.length" class="session-empty">
        {{ chat.sessionQuery ? '没有匹配的会话' : (chat.sessions.length ? '没有活跃会话' : '还没有会话') }}
      </p>

      <!-- 已归档：默认收起，搜索时自动展开命中的归档会话（否则「归档 = 搜不到」） -->
      <template v-if="archivedVisible && archivedSessions.length">
        <div class="session-group-label">
          <Icon name="archive" :size="12" />已归档
        </div>
        <ChatSessionRow
          v-for="session in archivedSessions"
          :key="session.id"
          :session="session"
          :active="session.id === chat.activeSessionId"
          :selected="selectedIds.has(session.id)"
          :managing="managing"
          :renaming="renamingId === session.id"
          :draggable="false"
          :show-pin="false"
          :badge="null"
          @open="openSession"
          @toggle-select="toggleSelected"
          @pin="togglePin"
          @archive="archiveSession"
          @restore="restoreSession"
          @rename="startRename"
          @remove="removeSession"
          @commit-rename="commitRename"
          @cancel-rename="cancelRename"
          @dragstart="onRowDragStart"
          @dragend="clearRowDrag"
          @drag-over="() => {}"
          @drop="() => {}"
        />
      </template>
      <p
        v-else-if="archivedVisible && chat.sessionQuery && !chat.filteredArchivedSessions.length"
        class="session-empty"
      >已归档里没有匹配的会话</p>
    </div>

    <!-- 管理态：整行点选，底部一条批量动作条（归档 / 恢复 / 移到分组 / 删除） -->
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
      <AppSelect
        v-if="chat.sessionGroups.length"
        class="session-bulk-group"
        variant="mini"
        :model-value="bulkGroupValue"
        :options="bulkGroupOptions"
        aria-label="移到分组"
        :disabled="bulkBusy || !selectedIds.size"
        @update:model-value="moveSelectedToGroup"
      />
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
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import AppSelect from './ui/AppSelect.vue';
import ChatSessionRow from './ChatSessionRow.vue';
import {
  useChatStore,
  type ChatSession,
  type ChatSessionGroup,
} from '../stores/chat';
import { useSyncStore } from '../stores/sync';
import {
  AUTO_ARCHIVE_DAY_OPTIONS,
  autoArchiveLabel,
  normalizeAutoArchiveDays,
} from '../lib/chatSessionArchive';
import { confirmDialog, promptDialog } from '../lib/confirm';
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

/* ===== 排序方式（只影响本机的查看顺序；手动排序本身的顺序随会话同步） ===== */
type SortMode = 'recent' | 'created' | 'manual';
const SORT_STORAGE_KEY = 'chatSessionSort';
const SORT_OPTIONS: Array<{ value: SortMode; label: string }> = [
  { value: 'recent', label: '最近更新' },
  { value: 'created', label: '最早创建' },
  { value: 'manual', label: '手动排序' },
];
function readSortMode(): SortMode {
  const saved = localStorage.getItem(SORT_STORAGE_KEY);
  return saved === 'created' || saved === 'manual' ? saved : 'recent';
}
const sortMode = ref<SortMode>(readSortMode());
const sortOptions = SORT_OPTIONS;

function setSortMode(value: string) {
  const next = value === 'created' || value === 'manual' ? value : 'recent';
  sortMode.value = next;
  localStorage.setItem(SORT_STORAGE_KEY, next);
}

function sortSessions(list: ChatSession[]): ChatSession[] {
  const copy = [...list];
  if (sortMode.value === 'created') {
    return copy.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }
  if (sortMode.value === 'manual') {
    return copy.sort((a, b) => {
      const order = Number(a.sortOrder || 0) - Number(b.sortOrder || 0);
      if (order) return order;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }
  return copy.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/* ===== 分区：置顶 / 自定义分组 / 未分组（无分组时是平铺列表） ===== */
interface SessionSection {
  key: string;
  title: string;
  kind: 'pinned' | 'group' | 'ungrouped' | 'flat';
  groupId: string;
  sessions: ChatSession[];
}

const knownGroupIds = computed(() => new Set(chat.sessionGroups.map((group) => group.id)));
const activeSessions = computed(() => chat.sessions.filter((session) => !session.archived));
const pinnedSessions = computed(() => sortSessions(activeSessions.value.filter((session) => session.pinned)));
const ungroupedSessions = computed(() =>
  sortSessions(
    activeSessions.value.filter(
      (session) => !session.pinned && (!session.groupId || !knownGroupIds.value.has(session.groupId))
    )
  )
);
const sections = computed<SessionSection[]>(() => {
  if (chat.sessionQuery.trim() || managing.value) {
    return [{ key: 'flat', title: '', kind: 'flat', groupId: '', sessions: sortSessions(chat.filteredSessions) }];
  }
  const out: SessionSection[] = [];
  if (pinnedSessions.value.length) {
    out.push({ key: 'pinned', title: '置顶', kind: 'pinned', groupId: '', sessions: pinnedSessions.value });
  }
  if (chat.sessionGroups.length) {
    for (const group of chat.sessionGroups) {
      out.push({
        key: `group:${group.id}`,
        title: group.name,
        kind: 'group',
        groupId: group.id,
        sessions: sortSessions(
          activeSessions.value.filter((session) => !session.pinned && session.groupId === group.id)
        ),
      });
    }
    out.push({ key: 'ungrouped', title: '未分组', kind: 'ungrouped', groupId: '', sessions: ungroupedSessions.value });
  } else {
    out.push({
      key: 'flat',
      title: '',
      kind: 'flat',
      groupId: '',
      sessions: sortSessions(activeSessions.value.filter((session) => !session.pinned)),
    });
  }
  return out;
});

const archivedSessions = computed(() => sortSessions(chat.filteredArchivedSessions));

/* ===== 拖动：手动排序模式拖会话；分组头任何排序模式都能拖 ===== */
const dragSessionId = ref('');
const dropTarget = ref<{ sectionKey: string; beforeId: string } | null>(null);
const dropSectionKey = ref('');
const dropAfterId = ref('');
const groupDragId = ref('');
const groupDropId = ref('');
const groupDragEnabled = computed(
  () => !managing.value && !chat.sessionQuery.trim() && chat.sessionGroups.length > 1
);
const canDragRows = computed(
  () => sortMode.value === 'manual' && !managing.value && !chat.sessionQuery.trim()
);

function clearRowDrag() {
  dragSessionId.value = '';
  dropTarget.value = null;
  dropSectionKey.value = '';
  dropAfterId.value = '';
}

function onRowDragStart(session: ChatSession) {
  dragSessionId.value = session.id;
  groupDragId.value = '';
}

function onRowDragOver(section: SessionSection, session: ChatSession, event: DragEvent) {
  if (!dragSessionId.value || dragSessionId.value === session.id) return;
  event.preventDefault();
  // 行内的 dragover 不再冒泡到分区体：否则分区体会把落点改成「整组末尾」
  event.stopPropagation();
  const row = (event.target as HTMLElement | null)?.closest('.session-row');
  if (!row) return;
  const rect = row.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  const rest = section.sessions.filter((item) => item.id !== dragSessionId.value);
  const index = rest.findIndex((item) => item.id === session.id);
  const beforeId = after ? rest[index + 1]?.id || '' : session.id;
  dropTarget.value = { sectionKey: section.key, beforeId };
  dropSectionKey.value = section.key;
  dropAfterId.value = after ? session.id : index > 0 ? rest[index - 1]?.id || '' : '';
}

function onSectionDragOver(section: SessionSection, event: DragEvent) {
  if (!dragSessionId.value && !groupDragId.value) return;
  event.preventDefault();
  if (groupDragId.value) {
    if (section.kind !== 'group' || section.groupId === groupDragId.value) return;
    groupDropId.value = section.groupId;
    return;
  }
  dropSectionKey.value = section.key;
  dropTarget.value = { sectionKey: section.key, beforeId: '' };
  dropAfterId.value = section.sessions[section.sessions.length - 1]?.id || '';
}

function dropOnRow(section: SessionSection, session: ChatSession, event: DragEvent) {
  if (!dragSessionId.value || dragSessionId.value === session.id) return;
  event.preventDefault();
  // 行上的 drop 不再冒泡到分区体：否则同一次松手会排两次
  event.stopPropagation();
  void dropSession(dragSessionId.value, section);
}

function dropOnSection(section: SessionSection, event: DragEvent) {
  if (groupDragId.value) {
    event.preventDefault();
    void dropGroup(section);
    return;
  }
  if (!dragSessionId.value) return;
  event.preventDefault();
  void dropSession(dragSessionId.value, section);
}

async function dropSession(sessionId: string, targetSection: SessionSection) {
  const dragged = chat.sessions.find((session) => session.id === sessionId);
  const source = sections.value.find((section) => section.sessions.some((session) => session.id === sessionId));
  if (!dragged || !source) {
    clearRowDrag();
    return;
  }
  const targetList = targetSection.sessions.filter((session) => session.id !== sessionId);
  const target = dropTarget.value?.sectionKey === targetSection.key ? dropTarget.value : null;
  let index = target?.beforeId ? targetList.findIndex((session) => session.id === target.beforeId) : -1;
  if (index < 0) index = targetList.length;
  targetList.splice(index, 0, dragged);

  const items: Array<{ id: string; sortOrder: number; pinned?: boolean; groupId?: string }> = [];
  if (source.key !== targetSection.key) {
    source.sessions
      .filter((session) => session.id !== sessionId)
      .forEach((session, order) => items.push({ id: session.id, sortOrder: order }));
  }
  targetList.forEach((session, order) => {
    const item: { id: string; sortOrder: number; pinned?: boolean; groupId?: string } = {
      id: session.id,
      sortOrder: order,
    };
    if (session.id === sessionId) {
      if (targetSection.kind === 'pinned') item.pinned = true;
      else if (targetSection.kind === 'group') {
        item.pinned = false;
        item.groupId = targetSection.groupId;
      } else {
        item.pinned = false;
        item.groupId = '';
      }
    }
    items.push(item);
  });

  // 先动本地让拖放立刻有结果；服务端失败再重拉对齐
  const updates = new Map(items.map((item) => [item.id, item]));
  chat.sessions = chat.sessions.map((session) => {
    const patch = updates.get(session.id);
    return patch ? { ...session, ...patch } : session;
  });
  clearRowDrag();
  try {
    await chat.arrangeSessions(items);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '保存排序失败');
    await chat.loadSessions().catch(() => {});
  }
}

function onGroupDragStart(section: SessionSection, event: DragEvent) {
  if (section.kind !== 'group' || !groupDragEnabled.value) {
    event.preventDefault();
    return;
  }
  groupDragId.value = section.groupId;
  dragSessionId.value = '';
  event.dataTransfer?.setData('text/plain', section.groupId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function clearGroupDrag() {
  groupDragId.value = '';
  groupDropId.value = '';
}

async function dropGroup(targetSection: SessionSection) {
  const from = groupDragId.value;
  const to = targetSection.kind === 'group' ? targetSection.groupId : '';
  clearGroupDrag();
  if (!from || !to || from === to) return;
  const groups = [...chat.sessionGroups];
  const fromIndex = groups.findIndex((group) => group.id === from);
  const toIndex = groups.findIndex((group) => group.id === to);
  if (fromIndex < 0 || toIndex < 0) return;
  const [moved] = groups.splice(fromIndex, 1);
  groups.splice(toIndex, 0, moved);
  try {
    await chat.saveSessionGroups(groups.map((group) => ({ id: group.id, name: group.name })));
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '保存分组顺序失败');
  }
}

/* ===== 分组管理：新建 / 改名 / 删除（整体提交，分组定义随「会话」同步） ===== */
const groupMenuOpen = ref(false);
const groupBtnEl = ref<HTMLElement | null>(null);
const groupMenuEl = ref<HTMLElement | null>(null);

function onGroupMenuPointerDown(event: PointerEvent) {
  if (!groupMenuOpen.value) return;
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (groupMenuEl.value?.contains(target) || groupBtnEl.value?.contains(target)) return;
  groupMenuOpen.value = false;
}
document.addEventListener('pointerdown', onGroupMenuPointerDown, true);
onBeforeUnmount(() => document.removeEventListener('pointerdown', onGroupMenuPointerDown, true));

function groupSessionCount(groupId: string): number {
  return chat.sessions.filter((session) => session.groupId === groupId).length;
}

async function saveGroups(groups: Array<{ id?: string; name: string }>): Promise<boolean> {
  try {
    await chat.saveSessionGroups(groups);
    return true;
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '保存分组失败');
    return false;
  }
}

async function createGroup() {
  const name = await promptDialog({
    title: '新建分组',
    message: '分组名称：',
    value: '',
    confirmText: '创建',
  });
  const trimmed = String(name || '').trim();
  if (!trimmed) return;
  const saved = await saveGroups([
    ...chat.sessionGroups.map((group) => ({ id: group.id, name: group.name })),
    { name: trimmed },
  ]);
  if (saved) groupMenuOpen.value = false;
}

async function renameGroup(group: ChatSessionGroup) {
  const name = await promptDialog({
    title: '重命名分组',
    message: '分组名称：',
    value: group.name,
    confirmText: '保存',
  });
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed === group.name) return;
  const saved = await saveGroups(
    chat.sessionGroups.map((item) => ({ id: item.id, name: item.id === group.id ? trimmed : item.name }))
  );
  if (saved) groupMenuOpen.value = false;
}

async function removeGroup(group: ChatSessionGroup) {
  const count = groupSessionCount(group.id);
  const ok = await confirmDialog({
    title: '删除分组',
    message: count
      ? `「${group.name}」里的 ${count} 个会话会退回「未分组」，会话本身不会被删除。`
      : `删除分组「${group.name}」？`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  const saved = await saveGroups(
    chat.sessionGroups.filter((item) => item.id !== group.id).map((item) => ({ id: item.id, name: item.name }))
  );
  if (saved) groupMenuOpen.value = false;
}

/* ===== 置顶 / 打开 / 新建 / 改名 / 删除 ===== */
async function togglePin(session: ChatSession) {
  try {
    await chat.setSessionPinned(session.id, !session.pinned);
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '置顶失败');
  }
}

function openSession(id: string) {
  if (id === chat.activeSessionId) return;
  void chat.selectSession(id);
}

const renamingId = ref('');

function startRename(session: ChatSession) {
  renamingId.value = session.id;
}

function cancelRename() {
  renamingId.value = '';
}

async function commitRename(id: string, title: string) {
  if (renamingId.value !== id) return;
  renamingId.value = '';
  const trimmed = String(title || '').trim();
  if (!trimmed) return;
  try {
    await chat.renameSession(id, trimmed);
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

/* ===== 归档与批量管理 ===== */
const managing = ref(false);
const selectedIds = ref<Set<string>>(new Set());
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
  const visible = [...chat.filteredSessions, ...(archivedVisible.value ? chat.filteredArchivedSessions : [])]
    .filter((session) => !session.systemKey);
  return visible.length > 0 && visible.every((session) => selectedIds.value.has(session.id));
});
/** 批量移组下拉的占位值：不选它，避免和「未分组」（空串）混在一起 */
const BULK_GROUP_PLACEHOLDER = '__pick_group__';
const bulkGroupValue = ref(BULK_GROUP_PLACEHOLDER);
const bulkGroupOptions = computed(() => [
  { value: BULK_GROUP_PLACEHOLDER, label: '移到分组', disabled: true },
  { value: '', label: '未分组' },
  ...chat.sessionGroups.map((group) => ({ value: group.id, label: group.name })),
]);

function toggleManage() {
  managing.value = !managing.value;
  renamingId.value = '';
  selectedIds.value = new Set();
  groupMenuOpen.value = false;
}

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

/** 批量移到分组（触屏没有拖拽时的整理入口）：追加到目标组末尾 */
async function moveSelectedToGroup(groupId: string) {
  if (groupId === BULK_GROUP_PLACEHOLDER) return;
  const ids = selectedSessions.value.filter((session) => !session.systemKey).map((session) => session.id);
  if (!ids.length) return;
  const maxOrder = Math.max(
    -1,
    ...chat.sessions
      .filter((session) => (session.groupId || '') === groupId && !session.pinned)
      .map((session) => Number(session.sortOrder || 0))
  );
  const items = ids.map((id, index) => ({ id, groupId, sortOrder: maxOrder + 1 + index }));
  bulkBusy.value = true;
  try {
    await chat.arrangeSessions(items);
    exitManage();
  } catch (error: any) {
    notify.error(error?.response?.data?.error || '移到分组失败');
  } finally {
    bulkBusy.value = false;
    bulkGroupValue.value = BULK_GROUP_PLACEHOLDER;
  }
}

/** 自动归档规则：保存后服务端立刻按新规则收一次，回执里说清这次收走了几个 */
async function saveAutoArchive(value: string) {
  const days = normalizeAutoArchiveDays(value);
  if (days === chat.autoArchiveDays) return;
  savingPolicy.value = true;
  try {
    const archived = await chat.setAutoArchiveDays(days);
    notify.info(`${autoArchiveLabel(days)}${archived.length ? `，已自动归档 ${archived.length} 个会话` : ''}`);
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

/* ===== 来源徽标 ===== */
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

function badgeOf(session: ChatSession): SessionSourceBadge | null {
  return sourceBadges.value.get(session.id) || null;
}
</script>

<style scoped>
.session-panel {
  position: relative;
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
  color: var(--accent-text);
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

/* 整理条：排序方式 + 分组入口 */
.session-organize {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
}

.session-organize .spacer {
  flex: 1;
}

.session-sort {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--text-faint);
}

.session-sort :deep(.app-select.v-mini .app-select-trigger) {
  height: 24px;
  border-color: transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-caption);
}

.session-sort :deep(.app-select.v-mini .app-select-trigger:hover:not(:disabled)) {
  border-color: var(--border);
  background: var(--bg-secondary);
  color: var(--text);
}

.session-organize-hint {
  font-size: var(--fs-caption);
  color: var(--text-faint);
  white-space: nowrap;
}

.session-groups-anchor {
  position: relative;
  flex: none;
}

.session-groups-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text-secondary);
  font-size: var(--fs-caption);
}

.session-groups-btn:hover,
.session-groups-btn.on {
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
  color: var(--text);
}

.session-groups-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 12;
  width: 220px;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card-bg);
  box-shadow: var(--shadow-raised);
}

.session-groups-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 30px;
  padding: 4px 7px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-small);
  text-align: left;
}

.session-groups-item.primary {
  color: var(--accent-text);
}

.session-groups-item:hover {
  background: var(--bg-secondary);
  color: var(--text);
}

.session-groups-empty {
  padding: 7px 8px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-groups-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  padding: 2px 4px 2px 8px;
  border-radius: 6px;
  color: var(--text-secondary);
  font-size: var(--fs-small);
}

.session-groups-row:hover {
  background: var(--bg-secondary);
}

.session-groups-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.session-groups-count {
  flex: none;
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.session-groups-action {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-faint);
}

.session-groups-action:hover {
  background: var(--bg);
  color: var(--text);
}

.session-groups-action.danger:hover {
  color: var(--danger);
}

.session-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* 分区头：置顶 / 自定义分组 / 未分组 */
.session-section-head {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  margin-top: 4px;
  padding: 3px 5px;
  border-radius: 6px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
  font-weight: 600;
  letter-spacing: 0.02em;
}

.session-section-head:first-child {
  margin-top: 0;
}

.session-section-head[draggable='true'] {
  cursor: grab;
}

.session-section-head.drop-target {
  background: var(--accent-soft);
  color: var(--accent-text);
}

.session-section-head.dragging {
  opacity: 0.45;
}

.session-section-grip {
  flex: none;
  opacity: 0.55;
}

.session-section-icon {
  flex: none;
  color: var(--accent-text);
}

.session-section-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.session-section-count {
  flex: none;
  font-family: var(--font-mono);
  font-size: var(--fs-caption);
  color: var(--text-faint);
}

.session-section-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 2px;
  border-radius: 6px;
}

.session-section-body.drop-target {
  background: color-mix(in srgb, var(--accent-soft) 40%, transparent);
}

.session-section-empty {
  margin: 0;
  padding: 7px 9px;
  border: 1px dashed var(--border);
  border-radius: 7px;
  color: var(--text-faint);
  font-size: var(--fs-caption);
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
  color: var(--accent-text);
  font-size: var(--fs-caption);
  cursor: pointer;
}

.session-bulk-count {
  margin-right: auto;
  color: var(--text-faint);
  font-size: var(--fs-caption);
}

.session-bulk-group {
  flex: 0 0 auto;
  max-width: 130px;
}

/* 触屏（无 hover + 粗指针）：文字小按钮补足 44px 高 */
@media (hover: none) and (pointer: coarse) {
  .session-manage,
  .session-archived-toggle,
  .session-bulk-link,
  .session-bulkbar .btn,
  .session-groups-btn {
    min-height: 44px;
    align-items: center;
  }

  .session-groups-action {
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }
}
</style>
