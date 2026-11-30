/**
 * 就地 AI 会话的跨页驻留。
 *
 * 用户在这个位置输入过内容之后，面板就钉在正文里：点别处不消失，切页再切回来还要
 * 原样出现，只有点「关闭」才结束（点「删除」是清空记录与草稿、面板回到初始态）。
 * 会话只存在 sessionStorage（当前标签页/应用会话内），不写进知识库文件，也不参与同步。
 *
 * 锚点用「插入点前纯文本尾部 + 后文头部」：页面 DOM 切走再回来时按文本找回位置，
 * 不依赖会随保存变化的字符偏移。
 */

export interface InlineAiSessionTurn {
  role: 'user' | 'assistant';
  text: string;
  /** 生成中途被打断：界面上给一行提示，不当成完整回复 */
  interrupted?: boolean;
}

export interface InlineAiSession {
  pageId: string;
  /** 插入点之前的纯文本尾部（最多 120 字） */
  before: string;
  /** 插入点之后的纯文本头部（before 重复时消歧） */
  after: string;
  draft: string;
  turns: InlineAiSessionTurn[];
  updatedAt: number;
}

const STORAGE_KEY = 'engram:inline-ai-sessions:v1';
/** 只留最近用过的几个页面，避免 sessionStorage 无限长 */
export const INLINE_AI_MAX_SESSIONS = 12;
export const INLINE_AI_MAX_TURNS = 20;
export const INLINE_AI_ANCHOR_BEFORE = 120;
export const INLINE_AI_ANCHOR_AFTER = 80;

let cache: Map<string, InlineAiSession> | null = null;

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function normalizeTurn(raw: unknown): InlineAiSessionTurn | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const role = record.role === 'assistant' ? 'assistant' : record.role === 'user' ? 'user' : '';
  const text = typeof record.text === 'string' ? record.text : '';
  if (!role || !text.trim()) return null;
  return {
    role,
    text: text.slice(0, 20000),
    ...(record.interrupted === true ? { interrupted: true } : {}),
  };
}

/** 从存储/外部输入还原一条会话；坏数据返回 null（不把脏内容带进编辑器） */
export function normalizeInlineSession(raw: unknown): InlineAiSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const pageId = typeof record.pageId === 'string' ? record.pageId.trim() : '';
  if (!pageId) return null;
  const turns = Array.isArray(record.turns)
    ? record.turns.map(normalizeTurn).filter((turn): turn is InlineAiSessionTurn => Boolean(turn)).slice(-INLINE_AI_MAX_TURNS)
    : [];
  const draft = typeof record.draft === 'string' ? record.draft.slice(0, 4000) : '';
  if (!draft.trim() && !turns.length) return null;
  return {
    pageId,
    before: typeof record.before === 'string' ? record.before.slice(-INLINE_AI_ANCHOR_BEFORE) : '',
    after: typeof record.after === 'string' ? record.after.slice(0, INLINE_AI_ANCHOR_AFTER) : '',
    draft,
    turns,
    updatedAt: Number.isFinite(record.updatedAt) ? Number(record.updatedAt) : 0,
  };
}

function loadAll(): Map<string, InlineAiSession> {
  if (cache) return cache;
  cache = new Map();
  const store = storage();
  if (!store) return cache;
  try {
    const raw = store.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const session = normalizeInlineSession(item);
        if (session) cache.set(session.pageId, session);
      }
    }
  } catch {
    /* 坏数据直接丢弃 */
  }
  return cache;
}

function persist() {
  const store = storage();
  if (!store) return;
  const sessions = [...loadAll().values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const kept = sessions.slice(0, INLINE_AI_MAX_SESSIONS);
  cache = new Map(kept.map((session) => [session.pageId, session]));
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    /* 存储满了/被禁用：内存里仍保留，切页仍可用 */
  }
}

export function loadInlineAiSession(pageId: string): InlineAiSession | null {
  const id = String(pageId || '').trim();
  if (!id) return null;
  return loadAll().get(id) || null;
}

export function saveInlineAiSession(session: InlineAiSession): void {
  const normalized = normalizeInlineSession(session);
  if (!normalized) {
    if (session?.pageId) clearInlineAiSession(session.pageId);
    return;
  }
  loadAll().set(normalized.pageId, { ...normalized, updatedAt: Date.now() });
  persist();
}

export function clearInlineAiSession(pageId: string): void {
  const id = String(pageId || '').trim();
  if (!id) return;
  const all = loadAll();
  if (!all.delete(id)) return;
  persist();
}

/** 仅供测试/诊断：当前所有会话（按最近使用排序） */
export function listInlineAiSessions(): InlineAiSession[] {
  return [...loadAll().values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
