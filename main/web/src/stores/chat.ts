import { defineStore } from 'pinia';
import { api } from '../api';
import { useAppStore } from './app';
import {
  DEFAULT_AUTO_ARCHIVE_DAYS,
  normalizeAutoArchiveDays,
  splitSessions,
} from '../lib/chatSessionArchive';
import {
  buildSelectionContext,
  composeSelectionText,
  type SelectionExcerpt,
  type SelectionLocation,
} from '../lib/askAgent';
import { buildAnswer, parseQuestion, pendingQuestions as pickPendingQuestions, type ChatQuestion } from '../lib/chatQuestions';
import { loadRuntimeCapabilities } from '../lib/capabilities';
import { notify } from '../lib/notify';
import {
  normalizeChatModelPreference,
  normalizeChatModelsPayload,
  type ChatModelRoute,
  type ChatModelsPayload,
} from '../lib/chatModel';
import { DEFAULT_REASONING_EFFORT } from '../lib/reasoningEffort';

/**
 * 内置 Agent（聊天抽屉）的前端状态：会话列表 + 快照 + SSE 增量。
 *
 * 数据面与 v1.1 的聊天抽屉一致（同一套 assistant_* 表与 SSE 契约），驱动方换成了
 * Engram 随包内置的 dsh：正文按步整段到达（delta），思考过程按原始增量逐块到达
 * （delta + kind='reasoning'），工具调用以快照刷新（snapshot）。
 *
 * 多对话：每个会话同时最多一轮运行（服务端单飞），不同会话可并行。事件流按 runId
 * 各开一条并全程保留，所以切走再回来能看到进行中的回复，后台会话跑完会标未读。
 */

/**
 * 随一条消息附带的收集箱文件（刚上传或从收集箱挑选）。
 * 路径必须是收集箱原件；服务端会再过滤一次（非收集箱路径、转换产物都会被拒），
 * 这里只负责界面展示与上下文序列化。
 */
export interface ChatInboxFile {
  /** vault 相对路径，如 收集箱/合同.pdf */
  path: string;
  /** 展示名；默认取文件名 */
  name?: string;
  /** 来源只用于界面 chip 文案：刚上传 / 从收集箱挑选 */
  source?: 'upload' | 'inbox';
}

/**
 * 用户从知识库里挑选的整份文件（Wiki 页面 / 原始资料文件）。
 *
 * 与收集箱附件（ChatInboxFile）是两条通道：收集箱是待整理输入，知识库文件是正式内容，
 * 服务端按知识库的读取与写入规则处理（Wiki 可整页写，原始资料只读）。
 */
export interface ChatLibraryFile {
  /** vault 相对路径，如 Wiki/概念/产品.md、原始资料/文档/年报.pdf */
  path: string;
  /** 展示名：页面标题或文件名 */
  name?: string;
  /** 引用类型，只用于界面图标与提示；服务端按路径重新判定 */
  kind?: 'page' | 'file';
  /** 选择器带上的页面 id（只在前端用，不随消息落 metadata） */
  pageId?: string;
}

export interface ChatContext {
  route?: string;
  currentPage?: { id?: string; title?: string; path?: string };
  currentFile?: { path?: string; name?: string };
  selection?: string;
  /** 随消息附带的收集箱文件（服务端规整后落进用户消息 metadata） */
  inboxFiles?: ChatInboxFile[];
  /** 随消息引用的知识库文件（整份交给 Agent 读，必要时按知识库规则修改） */
  libraryFiles?: ChatLibraryFile[];
}

export type TitleSource = 'default' | 'auto' | 'user';
export type { ChatModelRoute } from '../lib/chatModel';

export interface ChatSession {
  id: string;
  title: string;
  titleSource?: TitleSource;
  /** 该会话当前有正在跑的一轮（服务端按 runs 表实时算） */
  running?: boolean;
  /** 已归档：从会话主列表收进「已归档」，不删内容；发新消息会自动恢复 */
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
  /** 多端同步：产生该会话的设备（与本机节点 id 不同即「来自其他端」） */
  originNodeId?: string;
  originNodeLabel?: string;
  /** 系统会话标记（task_board）：看板自己的会话，不参与会话同步 */
  systemKey?: string;
  /** 本对话指定的模型；null/缺省 = 跟随控制台默认模型 */
  model?: ChatModelRoute | null;
  /** 置顶：历史对话列表单独排在最上面 */
  pinned?: boolean;
  /** 置顶时刻（多个置顶之间的稳定次序） */
  pinnedAt?: string;
  /** 自定义分组 id（空 = 未分组） */
  groupId?: string;
  /** 手动模式下的组内序号 */
  sortOrder?: number;
  /** 最近一次整理时刻（跨端合并依据） */
  arrangedAt?: string;
}

/** 历史对话的自定义分组（定义随偏好同步；会话行只存 groupId） */
export interface ChatSessionGroup {
  id: string;
  name: string;
  order: number;
}

/** 整理一条会话：只提交变化的字段，服务端按 arranged_at 记一次整理 */
export interface ChatSessionArrangeItem {
  id: string;
  pinned?: boolean;
  groupId?: string;
  sortOrder?: number;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  runId?: string;
  role: 'user' | 'assistant';
  content: string;
  metadata: Record<string, any>;
  createdAt: string;
}

/**
 * 一轮的模型用量累计（服务端从 dsh 的 TokenUsage 累加，字段口径见 lib/chatUsage.ts）。
 * 缓存桶缺省 = 这条路由压根没报缓存字段（不是「命中 0」），此时不显示命中率。
 */
export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  /** 累计了几次模型请求（一步一次） */
  steps: number;
}

export interface ChatRun {
  id: string;
  sessionId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  error?: string;
  ingestedPath?: string;
  /** 本轮主对话的累计用量（缓存命中率据此显示；老轮次没有用量事件时缺省） */
  usage?: ChatUsage;
  /** 本轮子代理的累计用量：单独统计，不混进主对话的命中率 */
  subagentUsage?: ChatUsage;
  createdAt: string;
}

export interface ChatToolCall {
  id: string;
  runId: string;
  name: string;
  args: string;
  status: string;
  ok: boolean;
  text: string;
  createdAt: string;
}

/** 子代理状态：running 在跑 / completed 成功 / failed 失败 / background 本轮结束时仍在后台跑 */
export type ChatSubagentStatus = 'running' | 'completed' | 'failed' | 'background';

/** 子代理过程里的一步（子会话里的工具调用） */
export interface ChatSubagentActivity {
  name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed';
  text?: string;
  at: string;
}

/** 内置 Agent 派出的子代理（dsh 的 subagent / subagent_fork / workflow / ralph 子会话） */
export interface ChatSubagent {
  id: string;
  runId?: string;
  /** 派它的那次工具调用行 id：那张工具卡会合并进子代理卡，不再重复显示 */
  parentCallId?: string;
  parentSessionId: string;
  childSessionId: string;
  label: string;
  mode: string;
  provider: string;
  prompt: string;
  status: ChatSubagentStatus;
  stopReason: string;
  result: string;
  activity: ChatSubagentActivity[];
  createdAt: string;
  updatedAt: string;
}

export interface ChatSnapshot {
  session: ChatSession;
  messages: ChatMessage[];
  runs: ChatRun[];
  toolCalls: ChatToolCall[];
  subagents: ChatSubagent[];
  /** 还在等用户点选的 Agent 提问（对话最下侧弹窗渲染；答复后从快照里消失） */
  questions?: ChatQuestion[];
}

/** 批量归档 / 删除的回执：skipped 说明哪些没动（不存在 / 系统会话 / 正在回复 / 状态没变） */
export interface ChatSessionBatchResult {
  affected: string[];
  skipped: Array<{ id: string; reason: 'missing' | 'system' | 'running' | 'unchanged' }>;
}

/**
 * 每个运行一条 SSE 连接，放在 store 之外：EventSource 不该进 Vue 响应式代理，
 * 且切换会话时连接要保留（后台会话照常收事件、跑完标未读）。
 */
const connections = new Map<string, {
  source: EventSource;
  sessionId: string;
  pollTimer?: number;
  polling?: boolean;
  notifiedQuestionIds: Set<string>;
}>();
const ANDROID_AGENT_SNAPSHOT_POLL_MS = 2_000;

function closeConnection(runId: string): void {
  const entry = connections.get(runId);
  if (!entry) return;
  connections.delete(runId);
  if (entry.pollTimer !== undefined) window.clearInterval(entry.pollTimer);
  entry.source.close();
}

function closeSessionConnections(sessionId: string): void {
  for (const [runId, entry] of [...connections]) {
    if (entry.sessionId === sessionId) closeConnection(runId);
  }
}

function errorText(error: any): string {
  return error?.response?.data?.error || error?.message || '请求失败';
}

/** 快照里正在跑的那一轮的 id（同一会话同时只有一轮在跑，取最后一条活动轮） */
function activeRunIdOf(snapshot: ChatSnapshot | null): string {
  const runs = snapshot?.runs || [];
  return [...runs].reverse().find((run) => ['queued', 'running'].includes(run.status))?.id || '';
}

/**
 * 全局模型 / 思考强度保存协调器（模块级，避免组件重复实例或切页导致状态割裂）：
 *  - 界面每次点击立即乐观更新，绝不因为上一次保存未完成而丢弃后续切换；
 *  - HTTP PUT 严格串行发出（前一条落地再发下一条），服务器不会乱序覆盖成旧选择；
 *  - 发送消息前 `flushModelPreference()` 等待落库完成，保证「刚切完就发」用的也是当前显示的模型。
 */
const modelPreferenceSync = {
  chain: Promise.resolve() as Promise<unknown>,
  seq: 0,
  pending: 0,
  revision: 0,
};

function sameChatModelPreference(a: ChatModelRoute | null | undefined, b: ChatModelRoute): boolean {
  return (a?.provider || '') === (b.provider || '')
    && (a?.model || '') === (b.model || '')
    && (a?.reasoningEffort || '') === (b.reasoningEffort || '');
}

export const useChatStore = defineStore('chat', {
  state: () => ({
    initialized: false,
    loading: false,
    sessions: [] as ChatSession[],
    /** 历史对话的自定义分组（列表接口随会话一起返回） */
    sessionGroups: [] as ChatSessionGroup[],
    activeSessionId: localStorage.getItem('chatSessionId') || '',
    snapshot: null as ChatSnapshot | null,
    currentContext: {} as ChatContext,
    /** 输入框上方逐条展示的选中片段（右击「在 Agent 中提问」累积） */
    selections: [] as SelectionExcerpt[],
    statusText: '',
    error: '',
    /** 会话列表面板（替换转录区显示） */
    sessionPanelOpen: false,
    sessionQuery: '',
    /** 自动归档规则（天；0 = 关闭）：服务端偏好，随「设置」分类同步 */
    autoArchiveDays: DEFAULT_AUTO_ARCHIVE_DAYS,
    /** 当前服务端是否支持归档（旧中枢不带 sessionPolicy/archived）：不支持时不渲染死控件 */
    autoArchiveSupported: false,
    /** 对话输入区模型 / 思考强度目录（含全局记住的 preference），抽屉与 AI 首页共用同一份 */
    chatModels: null as ChatModelsPayload | null,
    chatModelsLoading: false,
    chatModelsLoadedAt: 0,
    savingModelPreference: false,
    /** 服务端最后一次确认过的全局偏好：保存失败时回滚到这里（而不是回滚到某次乐观值） */
    confirmedChatModelPreference: {} as ChatModelRoute,
    /** 后台会话跑完但还没看：会话列表里标「新回复」 */
    unread: {} as Record<string, boolean>,
    /**
     * 本端已经接上事件流、还没收到终态的轮次（runId → sessionId）。
     * 会话列表里的 running 是「拉取那一刻」的快照，这里是实时事实：抽屉关着、
     * 甚至从没打开过，也要能让用户看到「还在跑」。
     */
    activeRuns: {} as Record<string, string>,
  }),
  getters: {
    messages(state): ChatMessage[] {
      return state.snapshot?.messages || [];
    },
    runs(state): ChatRun[] {
      return state.snapshot?.runs || [];
    },
    /**
     * 正在跑的那一轮（只有 running；排队中的轮次还没送进 dsh，不算在跑）。
     * 输入框的可用性、秒表、状态条都以它为准。
     */
    currentRun(state): ChatRun | null {
      const runs = state.snapshot?.runs || [];
      return [...runs].reverse().find((run) => run.status === 'running') || null;
    },
    /** 排队中的轮次（先来后到）：消息已经在对话里，等当前这轮收口自动接着回复 */
    queuedRuns(state): ChatRun[] {
      return (state.snapshot?.runs || []).filter((run) => run.status === 'queued');
    },
    latestRun(state): ChatRun | null {
      return state.snapshot?.runs?.[state.snapshot.runs.length - 1] || null;
    },
    sessionToolCalls(state): ChatToolCall[] {
      return state.snapshot?.toolCalls || [];
    },
    sessionSubagents(state): ChatSubagent[] {
      return state.snapshot?.subagents || [];
    },
    /** 等用户点选的 Agent 提问（对话最下侧弹窗渲染；服务端只把 pending 的放进快照） */
    pendingQuestions(state): ChatQuestion[] {
      return pickPendingQuestions(state.snapshot?.questions);
    },
    /** 本轮派出的子代理（快照是唯一来源；本轮不在跑就为空） */
    currentSubagents(state): ChatSubagent[] {
      const runId = activeRunIdOf(state.snapshot);
      const all = state.snapshot?.subagents || [];
      return runId ? all.filter((item) => item.runId === runId) : [];
    },
    /** 正在跑的子代理（含后台跑着的），状态条据此报「N 个子代理在跑」 */
    runningSubagents(state): ChatSubagent[] {
      const runId = activeRunIdOf(state.snapshot);
      if (!runId) return [];
      return (state.snapshot?.subagents || []).filter(
        (item) => item.runId === runId && item.status === 'running'
      );
    },
    /**
     * 正在跑的会话数：服务端列表 + 本端实时跟踪的轮次取并集。
     * 头部按钮上给个数字，抽屉关着也知道有活儿在跑。
     */
    runningCount(state): number {
      const ids = new Set(state.sessions.filter((session) => session.running).map((session) => session.id));
      for (const sessionId of Object.values(state.activeRuns)) ids.add(sessionId);
      return ids.size;
    },
    /** 是否有任意会话在跑（图标栏/导航的「运行中」指示） */
    hasRunning(state): boolean {
      if (state.sessions.some((session) => session.running)) return true;
      return Object.keys(state.activeRuns).length > 0;
    },
    /** 未归档的会话（主列表；系统会话仍保留，看板提炼过程可翻） */
    activeSessions(state): ChatSession[] {
      return state.sessions.filter((session) => !session.archived);
    },
    /** 已归档会话（含闲置后被自动归档的系统会话） */
    archivedSessions(state): ChatSession[] {
      return splitSessions(state.sessions).archived;
    },
    filteredSessions(state): ChatSession[] {
      return splitSessions(state.sessions, state.sessionQuery).active;
    },
    filteredArchivedSessions(state): ChatSession[] {
      return splitSessions(state.sessions, state.sessionQuery).archived;
    },
  },
  actions: {
    /**
     * 打开抽屉时调用：刷新会话列表与当前会话快照。
     * 不做「只初始化一次」的短路——抽屉是随开关挂载/卸载的，重开时必须重新对齐
     * （后台跑完的一轮、自动更名后的标题、别人改过的会话都要能立刻看到）。
     */
    async init() {
      if (this.loading) return;
      this.loading = true;
      try {
        await this.loadSessions();
        if (!this.sessions.length) {
          await this.createSession();
        } else {
          const exists = this.sessions.some((s) => s.id === this.activeSessionId);
          // 上次打开的会话被归档了也继续打开它（发消息即恢复）；没有可用的就按主列表优先
          await this.selectSession(
            exists ? this.activeSessionId : (this.activeSessions[0] || this.sessions[0]).id
          );
        }
        this.initialized = true;
      } finally {
        this.loading = false;
      }
    },
    async loadSessions() {
      const { data } = await api.get('/api/assistant/sessions');
      this.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      if (Array.isArray(data.sessionGroups)) {
        this.sessionGroups = data.sessionGroups as ChatSessionGroup[];
      }
      // 旧服务端没有 sessionPolicy：保留本端已知值，不要每次刷新都退回默认；
      // 同时不渲染归档规则（换了中枢后要按新中枢的事实重新判定）
      if (data.sessionPolicy?.autoArchiveDays !== undefined) {
        this.autoArchiveDays = normalizeAutoArchiveDays(data.sessionPolicy.autoArchiveDays);
        this.autoArchiveSupported = true;
      } else {
        this.autoArchiveSupported = false;
      }
    },
    /** 把快照/列表里的会话信息并回会话列表（标题自动更名后要立刻反映到列表） */
    mergeSession(session: ChatSession | undefined) {
      if (!session?.id) return;
      const index = this.sessions.findIndex((item) => item.id === session.id);
      if (index === -1) return;
      const merged = { ...this.sessions[index], ...session };
      this.sessions = [
        ...this.sessions.slice(0, index),
        merged,
        ...this.sessions.slice(index + 1),
      ];
    },
    async createSession(title?: string) {
      const { data } = await api.post('/api/assistant/sessions', { title });
      this.sessions = [data.session, ...this.sessions.filter((s) => s.id !== data.session.id)];
      await this.selectSession(data.session.id);
      return data.session as ChatSession;
    },
    async selectSession(id: string) {
      if (!id) return;
      this.activeSessionId = id;
      localStorage.setItem('chatSessionId', id);
      this.sessionPanelOpen = false;
      this.statusText = '';
      if (this.unread[id]) this.unread = { ...this.unread, [id]: false };
      await this.reload(id);
    },
    /** 重新拉取某个会话的快照；进行中的一轮顺带把事件流接上（连接已在则不重复接） */
    async reload(id: string) {
      const { data } = await api.get(`/api/assistant/sessions/${id}`);
      if (this.activeSessionId !== id) return;
      this.snapshot = data as ChatSnapshot;
      this.mergeSession(data.session);
      const active = this.currentRun;
      if (active) this.connect(active.id, id);
    },
    async renameSession(id: string, title: string) {
      const next = title.trim();
      if (!next) return;
      const { data } = await api.patch(`/api/assistant/sessions/${id}`, { title: next });
      if (data?.session) this.mergeSession(data.session);
      if (this.snapshot?.session.id === id) this.snapshot.session = { ...this.snapshot.session, ...data.session };
    },
    /** 单个归档 / 恢复：列表行上的按钮与「已归档」分组的恢复都走这里 */
    async setSessionArchived(id: string, archived: boolean) {
      const { data } = await api.patch(`/api/assistant/sessions/${encodeURIComponent(id)}`, { archived });
      if (data?.session) this.mergeSession(data.session);
      if (this.snapshot?.session.id === id && data?.session) {
        this.snapshot.session = { ...this.snapshot.session, ...data.session };
      }
    },
    /** 本对话切换模型（兼容旧调用）：null = 跟随控制台默认模型。只写本机会话行，不参与同步 */
    async setSessionModel(id: string, model: ChatModelRoute | null) {
      const { data } = await api.patch(`/api/assistant/sessions/${encodeURIComponent(id)}`, { model });
      if (data?.session) this.mergeSession(data.session);
      if (this.snapshot?.session.id === id && data?.session) {
        this.snapshot.session = { ...this.snapshot.session, ...data.session };
      }
    },
    /**
     * 模型目录：首次能看到选择器时自动加载一次，60 秒内复用；展开下拉时传 force 强制刷新。
     * 目录里带有服务端记住的全局 `preference`。若请求期间用户又改了选择（revision 变化）或有保存未落库，
     * 保留本地最新选择不被旧响应回写——避免刚切换又闪回旧模型。
     */
    async loadChatModels(force = false): Promise<void> {
      if (this.chatModelsLoading) return;
      if (!force && this.chatModels && Date.now() - this.chatModelsLoadedAt < 60_000) return;
      const startRevision = modelPreferenceSync.revision;
      this.chatModelsLoading = true;
      try {
        const { data } = await api.get('/api/assistant/models');
        const normalized = normalizeChatModelsPayload(data);
        if (normalized) {
          const staleDuringFlight = modelPreferenceSync.revision !== startRevision || modelPreferenceSync.pending > 0;
          const preference = staleDuringFlight
            ? (this.chatModels?.preference ?? normalized.preference)
            : normalized.preference;
          this.chatModels = { ...normalized, preference };
          if (!staleDuringFlight) this.confirmedChatModelPreference = normalized.preference;
          this.chatModelsLoadedAt = Date.now();
        } else {
          this.chatModels = null;
        }
      } catch {
        // 旧服务端 / 临时失败：保留已有目录，不影响发消息
      } finally {
        this.chatModelsLoading = false;
      }
    },
    /**
     * 保存全局记住的模型 / 思考强度（`PUT /api/assistant/chat-preference`）：
     * 立即乐观更新（对话栏同步看到新模型），请求串行落库、以最后一次选择为准；只有最新一次失败才回滚到上次已确认值。
     */
    async saveChatModelPreference(next: ChatModelRoute): Promise<ChatModelRoute> {
      const cleaned = normalizeChatModelPreference(next);
      if (modelPreferenceSync.pending === 0 && sameChatModelPreference(this.chatModels?.preference, cleaned)) {
        return this.chatModels?.preference ?? cleaned;
      }
      const seq = ++modelPreferenceSync.seq;
      modelPreferenceSync.revision += 1;
      modelPreferenceSync.pending += 1;
      if (this.chatModels) {
        this.chatModels = { ...this.chatModels, preference: cleaned };
      } else {
        // 目录还没加载完成用户就切了模型：先立最小目录保存本地选择，loadChatModels 回来后再补齐目录并保留它
        this.chatModels = {
          default: null,
          defaultReasoningEffort: DEFAULT_REASONING_EFFORT,
          preference: cleaned,
          options: [],
        };
      }
      this.savingModelPreference = true;
      const payload = {
        ...(cleaned.provider && cleaned.model ? { provider: cleaned.provider, model: cleaned.model } : {}),
        ...(cleaned.reasoningEffort ? { reasoningEffort: cleaned.reasoningEffort } : {}),
      };
      const request = modelPreferenceSync.chain.then(() => api.put('/api/assistant/chat-preference', payload));
      modelPreferenceSync.chain = request.catch(() => undefined);
      try {
        const { data } = await request;
        if (seq === modelPreferenceSync.seq) {
          const saved = normalizeChatModelPreference(data?.preference ?? cleaned);
          if (this.chatModels) this.chatModels = { ...this.chatModels, preference: saved };
          this.confirmedChatModelPreference = saved;
          return saved;
        }
        return this.chatModels?.preference ?? cleaned;
      } catch (error) {
        if (seq === modelPreferenceSync.seq) {
          const rollback = { ...this.confirmedChatModelPreference };
          if (this.chatModels) this.chatModels = { ...this.chatModels, preference: rollback };
        }
        throw error;
      } finally {
        modelPreferenceSync.pending -= 1;
        this.savingModelPreference = modelPreferenceSync.pending > 0;
      }
    },
    /** 等待当前排队的模型 / 强度保存全部落库（供发送前调用，避免刚切完模型就发消息打到旧模型上） */
    async flushModelPreference(): Promise<void> {
      await modelPreferenceSync.chain;
    },
    /** 选模型：记住模型，保已经选过的思考强度 */
    async chooseChatModel(route: { provider: string; model: string }): Promise<ChatModelRoute> {
      const pref = this.chatModels?.preference;
      return this.saveChatModelPreference({
        provider: route.provider,
        model: route.model,
        ...(pref?.reasoningEffort ? { reasoningEffort: pref.reasoningEffort } : {}),
      });
    },
    /** 选思考强度：记住档位，已经选过的模型也保留 */
    async chooseChatEffort(level: string): Promise<ChatModelRoute> {
      const pref = this.chatModels?.preference;
      return this.saveChatModelPreference({
        ...(pref?.provider && pref?.model ? { provider: pref.provider, model: pref.model } : {}),
        reasoningEffort: level,
      });
    },
    /**
     * 置顶 / 取消置顶：只改整理字段，不动 updated_at（不会把会话顶成「最近活动」）。
     * 置顶状态随会话同步到其他端。
     */
    async setSessionPinned(id: string, pinned: boolean): Promise<void> {
      const { data } = await api.patch(`/api/assistant/sessions/${encodeURIComponent(id)}`, { pinned });
      if (data?.session) this.mergeSession(data.session);
      if (this.snapshot?.session.id === id && data?.session) {
        this.snapshot.session = { ...this.snapshot.session, ...data.session };
      }
    },

    /**
     * 批量整理（拖动排序 / 跨分组 / 置顶区拖拽）。服务端返回整份列表与分组，
     * 直接替换本地状态，避免前端自己再猜一次顺序。
     */
    async arrangeSessions(items: ChatSessionArrangeItem[]): Promise<void> {
      if (!items.length) return;
      const { data } = await api.post('/api/assistant/sessions/arrange', { items });
      if (Array.isArray(data?.sessions)) this.sessions = data.sessions as ChatSession[];
      else await this.loadSessions();
      if (Array.isArray(data?.sessionGroups)) this.sessionGroups = data.sessionGroups as ChatSessionGroup[];
      this.syncActiveArchivedFlag();
      if (this.snapshot?.session && Array.isArray(data?.sessions)) {
        const fresh = (data.sessions as ChatSession[]).find((item) => item.id === this.snapshot!.session.id);
        if (fresh) this.snapshot.session = { ...this.snapshot.session, ...fresh };
      }
    },

    /** 整体保存分组定义（新建 / 改名 / 排序 / 删除）；删除分组会让组内会话退回未分组 */
    async saveSessionGroups(groups: Array<{ id?: string; name: string }>): Promise<void> {
      const { data } = await api.put('/api/assistant/session-groups', { groups });
      if (Array.isArray(data?.groups)) this.sessionGroups = data.groups as ChatSessionGroup[];
      await this.loadSessions();
    },

    /** 批量归档 / 恢复：服务端逐条沿用单个动作的口径（跳过正在回复的会话） */
    async bulkArchiveSessions(ids: string[], archived: boolean): Promise<ChatSessionBatchResult> {
      const empty: ChatSessionBatchResult = { affected: [], skipped: [] };
      if (!ids.length) return empty;
      const { data } = await api.post('/api/assistant/sessions/bulk', {
        action: archived ? 'archive' : 'unarchive',
        ids,
      });
      await this.loadSessions();
      this.syncActiveArchivedFlag();
      return {
        affected: Array.isArray(data?.affected) ? data.affected : [],
        skipped: Array.isArray(data?.skipped) ? data.skipped : [],
      };
    },
    /** 批量删除：在跑的轮次由服务端停掉，附件按引用计数清理 */
    async bulkDeleteSessions(ids: string[]): Promise<ChatSessionBatchResult> {
      const empty: ChatSessionBatchResult = { affected: [], skipped: [] };
      if (!ids.length) return empty;
      const { data } = await api.post('/api/assistant/sessions/bulk', { action: 'delete', ids });
      const removed = new Set(ids);
      for (const id of removed) closeSessionConnections(id);
      this.activeRuns = Object.fromEntries(
        Object.entries(this.activeRuns).filter(([, sessionId]) => !removed.has(sessionId))
      );
      this.sessions = this.sessions.filter((session) => !removed.has(session.id));
      if (removed.has(this.activeSessionId)) {
        this.snapshot = null;
        const next = this.activeSessions[0] || this.sessions[0];
        if (next) await this.selectSession(next.id);
        else await this.createSession();
      }
      return {
        affected: Array.isArray(data?.affected) ? data.affected : [],
        skipped: Array.isArray(data?.skipped) ? data.skipped : [],
      };
    },
    /** 保存自动归档规则：服务端立刻按新规则收一次，返回这轮自动归档了哪些会话 */
    async setAutoArchiveDays(days: number): Promise<string[]> {
      const { data } = await api.put('/api/assistant/session-policy', { autoArchiveDays: days });
      this.autoArchiveDays = normalizeAutoArchiveDays(data?.sessionPolicy?.autoArchiveDays ?? days);
      await this.loadSessions();
      this.syncActiveArchivedFlag();
      return Array.isArray(data?.archived) ? data.archived : [];
    },
    /** 列表刷新后把当前打开会话的归档标记对齐（头部「已归档」chip 据此显隐） */
    syncActiveArchivedFlag() {
      const active = this.sessions.find((session) => session.id === this.activeSessionId);
      if (this.snapshot?.session && active && this.snapshot.session.archived !== active.archived) {
        this.snapshot.session = { ...this.snapshot.session, archived: active.archived };
      }
    },
    async deleteSession(id: string) {
      if (!id) return;
      await api.delete(`/api/assistant/sessions/${id}`);
      closeSessionConnections(id);
      this.activeRuns = Object.fromEntries(
        Object.entries(this.activeRuns).filter(([, sessionId]) => sessionId !== id)
      );
      this.sessions = this.sessions.filter((session) => session.id !== id);
      if (this.activeSessionId !== id) return;
      this.snapshot = null;
      const next = this.activeSessions[0] || this.sessions[0];
      if (next) await this.selectSession(next.id);
      else await this.createSession();
    },
    toggleSessionPanel(open?: boolean) {
      this.sessionPanelOpen = open ?? !this.sessionPanelOpen;
      if (this.sessionPanelOpen) this.sessionQuery = '';
    },
    setContext(context: ChatContext) {
      this.currentContext = context;
    },
    /**
     * 选中文字提问：把片段追加进列表（同一段不重复加），刷新所在位置上下文，
     * 并把全部片段拼成 wire 上的 `selection`。片段本身留给抽屉在输入框上方逐条展示。
     */
    askAboutSelection(input: { text: string; source?: string; location: SelectionLocation }) {
      const text = (input.text || '').trim();
      if (!text) return;
      const source = (input.source || '').trim();
      if (!this.selections.some((item) => item.text === text && item.source === source)) {
        this.selections.push({
          id: `sel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          text,
          source,
        });
      }
      this.currentContext = {
        ...buildSelectionContext(input.location),
        ...(composeSelectionText(this.selections)
          ? { selection: composeSelectionText(this.selections) }
          : {}),
      };
    },
    removeSelection(id: string) {
      this.selections = this.selections.filter((item) => item.id !== id);
      this.syncSelectionText();
    },
    clearSelections() {
      this.selections = [];
      this.syncSelectionText();
    },
    /** 片段增删后同步 wire 上的 selection：没有片段就整条去掉，避免送出空上下文 */
    syncSelectionText() {
      const text = composeSelectionText(this.selections);
      const next: ChatContext = { ...this.currentContext };
      if (text) next.selection = text;
      else delete next.selection;
      this.currentContext = next;
    },
    clearContext() {
      this.currentContext = {};
      this.selections = [];
    },
    /**
     * 发一条消息。会话正在回复时也照发：服务端把它落库成「排队中」的轮次，
     * 当前这轮一收口自动接着回复（前端重取快照就能看到那条消息与排队标记）。
     */
    async send(message: string, context?: ChatContext): Promise<boolean> {
      if (!this.initialized) await this.init();
      const text = message.trim();
      if (!text || !this.activeSessionId) return false;
      // 刚切完模型就点发送：先等模型偏好落库，确保这一轮用的模型与对话栏当前显示一致
      await this.flushModelPreference();
      const sessionId = this.activeSessionId;
      const wireContext: ChatContext = { ...(context || this.currentContext) };
      // 服务端会把同一份附件落进用户消息 metadata；乐观插入的本地消息先照着画，
      // 等快照回来再以服务端规整后的版本为准（不重复显示）。
      const inboxFiles = Array.isArray(wireContext.inboxFiles) ? wireContext.inboxFiles : [];
      const libraryFiles = Array.isArray(wireContext.libraryFiles) ? wireContext.libraryFiles : [];
      const localMetadata: Record<string, unknown> = {};
      if (inboxFiles.length) localMetadata.inboxFiles = inboxFiles;
      if (libraryFiles.length) {
        // pageId 只给选择器用，不随消息沉淀；metadata 只留路径/展示名/类型
        localMetadata.libraryFiles = libraryFiles.map((file) => ({
          path: file.path,
          name: file.name,
          kind: file.kind,
        }));
      }
      this.error = '';
      this.statusText = '';
      let accepted = false;
      try {
        const { data } = await api.post(`/api/assistant/sessions/${sessionId}/runs`, {
          message: text,
          context: wireContext,
        });
        accepted = true;
        if (data.queued) {
          // 排队：服务端已经把这条消息落库了，直接取快照让它立刻出现在转录里
          if (this.activeSessionId === sessionId) await this.reload(sessionId);
        } else if (this.snapshot && this.activeSessionId === sessionId) {
          // 先本地插入用户消息，不等服务端快照
          this.snapshot.messages.push({
            id: `local-${Date.now()}`,
            sessionId,
            runId: data.run.id,
            role: 'user',
            content: text,
            metadata: localMetadata,
            createdAt: new Date().toISOString(),
          });
          this.connect(data.run.id, sessionId);
        } else {
          this.connect(data.run.id, sessionId);
        }
        await this.loadSessions();
      } catch (error) {
        this.error = errorText(error);
      }
      return accepted;
    },
    connect(runId: string, sessionId: string) {
      if (connections.has(runId)) return; // 同一轮只接一条流，切会话来回不重复叠加
      const source = new EventSource(`/api/assistant/runs/${encodeURIComponent(runId)}/events`);
      const connection: {
        source: EventSource;
        sessionId: string;
        pollTimer?: number;
        polling?: boolean;
        notifiedQuestionIds: Set<string>;
      } = { source, sessionId, notifiedQuestionIds: new Set<string>() };
      connections.set(runId, connection);
      this.activeRuns = { ...this.activeRuns, [runId]: sessionId };
      const isActive = () => this.activeSessionId === sessionId;

      // Android 中枢链路可能经过手机网络 / 反向代理，SSE 偶尔会断流或漏掉增量。
      // Agent 运行期间用低频快照兜底，只同步待答问题与终态；不覆盖正在流式生成的正文。
      void loadRuntimeCapabilities().then((caps) => {
        if (caps.runtime !== 'android-local' || !connections.has(runId)) return;
        connection.pollTimer = window.setInterval(() => {
          if (document.visibilityState === 'hidden') return;
          void this.refreshRunSnapshot(runId, sessionId);
        }, ANDROID_AGENT_SNAPSHOT_POLL_MS);
      });

      source.addEventListener('snapshot', (event) => {
        let snapshot: ChatSnapshot;
        try {
          snapshot = JSON.parse((event as MessageEvent).data) as ChatSnapshot;
        } catch { return; /* 忽略坏帧 */ }
        // 标题可能刚被自动更名：列表与快照都要跟上
        this.mergeSession(snapshot.session);
        if (!isActive()) return;
        // 保留本地插入但服务端还没有的乐观消息
        const serverIds = new Set(snapshot.messages.map((m) => m.runId));
        const pending = this.messages.filter((m) => m.id.startsWith('local-') && m.runId && !serverIds.has(m.runId));
        this.snapshot = snapshot;
        for (const question of pickPendingQuestions(snapshot.questions)) {
          this.noticeQuestion(runId, sessionId, question);
        }
        if (pending.length) snapshot.messages.push(...pending);
      });
      source.addEventListener('status', (event) => {
        if (!isActive()) return;
        try {
          this.statusText = JSON.parse((event as MessageEvent).data).text || '';
        } catch { /* 忽略坏帧 */ }
      });
      source.addEventListener('delta', (event) => {
        if (!isActive() || !this.snapshot) return;
        let data: any;
        try {
          data = JSON.parse((event as MessageEvent).data);
        } catch { return; /* 忽略坏帧 */ }
        this.statusText = '';
        let message = this.snapshot.messages.find((m) => m.id === data.messageId);
        if (!message) {
          message = {
            id: data.messageId,
            sessionId,
            runId,
            role: 'assistant',
            content: '',
            metadata: data.kind === 'reasoning' ? { kind: 'reasoning' } : {},
            createdAt: new Date().toISOString(),
          };
          this.snapshot.messages.push(message);
        }
        message.content += data.text;
      });
      // Agent 提问（engram ask 挂起等你点选）：立刻弹在对话最下侧，不等下一次快照
      source.addEventListener('question', (event) => {
        let incoming: ChatQuestion | null = null;
        try {
          incoming = parseQuestion(JSON.parse((event as MessageEvent).data));
        } catch { /* 坏帧忽略：快照那条路还会再对一次 */ }
        if (!incoming) return;
        if (incoming.status === 'pending') this.noticeQuestion(runId, sessionId, incoming);
        if (!isActive() || !this.snapshot) {
          if (isActive()) {
            void this.reload(sessionId).then(() => this.upsertQuestion(incoming!)).catch(() => {});
          }
          return;
        }
        const rest = (this.snapshot.questions || []).filter((item) => item.id !== incoming!.id);
        this.snapshot.questions = incoming.status === 'pending' ? [...rest, incoming] : rest;
      });
      source.addEventListener('completed', () => {
        closeConnection(runId);
        this.forgetRun(runId);
        void this.finishRun(sessionId);
      });
      source.addEventListener('error', (event) => {
        if (!isActive()) return;
        if (event instanceof MessageEvent && event.data) {
          try {
            this.error = JSON.parse(event.data).message || '';
          } catch { /* 网络抖动会让 EventSource 自动重连 */ }
        }
      });
    },
    /** Android SSE 兜底：从持久化会话快照补回待答问题，避免问题卡无声丢失。 */
    async refreshRunSnapshot(runId: string, sessionId: string) {
      const connection = connections.get(runId);
      if (!connection || connection.polling) return;
      connection.polling = true;
      try {
        const { data } = await api.get(`/api/assistant/sessions/${encodeURIComponent(sessionId)}`);
        if (!connections.has(runId)) return;
        const remote = data as ChatSnapshot;
        const pending = pickPendingQuestions(remote.questions);
        for (const question of pending) this.noticeQuestion(runId, sessionId, question);
        if (Array.isArray(remote.questions) && this.activeSessionId === sessionId && this.snapshot?.session.id === sessionId) {
          this.snapshot.questions = remote.questions;
        }
        const remoteRun = (remote.runs || []).find((item) => item.id === runId);
        if (remoteRun && ['completed', 'failed', 'cancelled', 'interrupted'].includes(remoteRun.status)) {
          closeConnection(runId);
          this.forgetRun(runId);
          await this.finishRun(sessionId);
        }
      } catch {
        // 中枢暂时不可达时保留现有事件流与本地状态，下一轮可见时再重试。
      } finally {
        const current = connections.get(runId);
        if (current) current.polling = false;
      }
    },
    /** 把问题提示到合适的会话，并在对话未打开时点亮入口、给出短提示。 */
    noticeQuestion(runId: string, sessionId: string, question: ChatQuestion) {
      const connection = connections.get(runId);
      if (connection?.notifiedQuestionIds.has(question.id)) return;
      connection?.notifiedQuestionIds.add(question.id);
      const app = useAppStore();
      if (this.activeSessionId === sessionId && app.chatDrawerOpen) return;
      this.unread = { ...this.unread, [sessionId]: true };
      app.chatUnread = true;
      if (!app.chatDrawerOpen) {
        const text = question.question.length > 56 ? `${question.question.slice(0, 56)}…` : question.question;
        notify.info(`Agent 等你答复：${text}`);
      }
    },
    /** 新快照可能恰好与问题事件交错；合并时以事件里的状态为准。 */
    upsertQuestion(question: ChatQuestion) {
      if (!this.snapshot || this.snapshot.session.id !== question.sessionId) return;
      const rest = (this.snapshot.questions || []).filter((item) => item.id !== question.id);
      this.snapshot.questions = question.status === 'pending' ? [...rest, question] : rest;
    },
    /** 一轮收口（或流被关掉）：从「正在跑」集合里摘掉，指示器才不会一直亮着 */
    forgetRun(runId: string) {
      if (!this.activeRuns[runId]) return;
      const next = { ...this.activeRuns };
      delete next[runId];
      this.activeRuns = next;
    },
    /**
     * 应用启动时调用：把服务端正在跑的轮次接上事件流。
     * 场景是「页面刷新 / 抽屉从没打开过」——此时 store 里没有任何轮次信息，
     * 图标栏的那颗「运行中」指示就无从谈起。
     */
    async syncRunningRuns() {
      try {
        const { data } = await api.get('/api/assistant/runs/active');
        const runs: Array<{ id: string; sessionId: string }> = data?.runs || [];
        for (const run of runs) this.connect(run.id, run.sessionId);
        // 服务端已经收口的轮次，本端还挂着的连接要摘掉（例如另一标签页停了它）
        const alive = new Set(runs.map((run) => run.id));
        for (const runId of Object.keys(this.activeRuns)) {
          if (alive.has(runId)) continue;
          closeConnection(runId);
          this.forgetRun(runId);
        }
      } catch {
        /* 离线/未登录时静默：打开抽屉会重新对齐 */
      }
    },
    /** 一轮收口：刷新列表；当前会话重取快照，后台会话标未读 */
    async finishRun(sessionId: string) {
      const app = useAppStore();
      if (!app.chatDrawerOpen) app.chatUnread = true;
      await this.loadSessions().catch(() => {});
      if (this.activeSessionId === sessionId) {
        this.statusText = '';
        await this.reload(sessionId).catch(() => {});
        return;
      }
      this.unread = { ...this.unread, [sessionId]: true };
    },
    closeEvents(runId?: string) {
      if (runId) {
        closeConnection(runId);
        this.forgetRun(runId);
        return;
      }
      for (const id of [...connections.keys()]) closeConnection(id);
      this.activeRuns = {};
    },
    /**
     * 停止：服务端立刻落终态并广播，这里同步把本端运行态收干净（不等 SSE 终态到达），
     * 再重取快照——按钮按下即见效，不会还挂着「正在回复」。
     *
     * @returns 被一并撤下的排队消息原文（停止 = 全停，交回抽屉填进输入框）
     */
    async cancel(): Promise<string[]> {
      const run = this.currentRun;
      if (!run) return [];
      const sessionId = run.sessionId;
      const { data } = await api.post(`/api/assistant/runs/${run.id}/cancel`);
      closeConnection(run.id);
      this.forgetRun(run.id);
      this.statusText = '';
      if (this.activeSessionId === sessionId) {
        await this.reload(sessionId).catch(() => {});
      }
      await this.loadSessions().catch(() => {});
      return Array.isArray(data?.released) ? (data.released as string[]) : [];
    },
    async retry(runId?: string) {
      const target = runId || this.latestRun?.id;
      if (!target) return;
      const sessionId = this.snapshot?.session.id || this.activeSessionId;
      const { data } = await api.post(`/api/assistant/runs/${target}/retry`);
      // 重试也可能被排到队尾（会话里还有一轮在跑）：那种情况等它转正自然会接上事件流
      if (data.queued) {
        if (this.activeSessionId === sessionId) await this.reload(sessionId).catch(() => {});
      } else {
        this.connect(data.run.id, sessionId);
      }
      await this.loadSessions().catch(() => {});
    },
    async ingest(runId?: string) {
      const target = runId || this.latestRun?.id;
      if (!target) return;
      const { data } = await api.post(`/api/assistant/runs/${target}/ingest`);
      await this.reload(this.activeSessionId);
      return data.meta as { path: string; title: string };
    },
    /**
     * 答复 Agent 的提问（对话最下侧弹窗点选）。
     * 服务端据此唤醒挂起的 engram ask 长轮询——Agent 在同一轮里拿到答复继续往下做，
     * 随后推来的快照会让这条提问从列表里消失。
     */
    async answerQuestion(questionId: string, selected: string[], custom = '') {
      const question = (this.snapshot?.questions || []).find((item) => item.id === questionId);
      const payload = question ? buildAnswer(question, selected, custom) : { selected, custom };
      const { data } = await api.post(
        `/api/assistant/questions/${encodeURIComponent(questionId)}/answer`,
        payload
      );
      // 本地先摘掉：点选即见效，不等下一帧快照
      if (this.snapshot?.questions) {
        this.snapshot.questions = this.snapshot.questions.filter((item) => item.id !== questionId);
      }
      return data.question as ChatQuestion;
    },
  },
});
