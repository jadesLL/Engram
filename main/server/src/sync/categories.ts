import { getSetting, setSetting } from '../lib/db.js';
import { isNestedVaultPath, isTransientBrainPath } from '../lib/brainPaths.js';

export const CATEGORY_DEFAULTS = {
  knowledge: true, materials: true, assets: true, aiWorkspace: true,
  sessions: true, board: true, customerResearch: true, homeCards: false, settings: false,
};
export type SyncCategory = keyof typeof CATEGORY_DEFAULTS;
export const PREFERENCE_KEYS = [
  'home_layout', 'name_fixes', 'show_ai_workspace', 'theme', 'editor_mode', 'customer_research_rules',
  // 2026-11：内置 Agent 模型配置（提供商 / 官方配置 / 默认模型 / 相关 Key）、视频理解总开关、
  // 语音输入的专用 ASR 配置（含 Key）都归「设置」分类。video_config 此前没登记，
  // stampPreference / recordLocalChange 静默失效，导致视频理解开关与 Key 都不同步——这是本次要修的存量 bug。
  'agent_model_config', 'video_config', 'speech_asr_config', 'inbox_distill_config',
  // 办公本接入（2026-11）：类型选择与官方 CLI 登录凭据都归「设置」分类。
  // 凭据值只在服务端同步偏好里流转，不进入 /api/settings 响应、不进日志、不下发前端；
  // Android 的 SyncPreferences.keys 不登记这两个 key，手机只忽略、不落盘。
  'doxent_config', 'doxent_session',
  // 内置 Agent 会话的自动归档规则（JSON：{ autoArchiveDays }）：归「设置」分类。
  // Android 不落盘这条偏好，界面经 /api/assistant/sessions 的 sessionPolicy 字段读中枢口径。
  'agent_session_policy',
  // 历史对话的自定义分组定义（JSON 数组）：与会话本身一起归「会话」分类（见 categoryFor）。
  // 会话行只存 group_id，分组改名/排序靠这份偏好整体同步。
  'session_groups',
  // 侧栏各分区排序（JSON：{ concept, entity, archived, files }）：归「设置」分类（默认不同步，
  // 但始终落本机 SQLite，保证软件更新后不丢）；Android SyncPreferences.keys 同步登记同名 key。
  'sidebar_sort',
] as const;

export function syncCategories(): Record<SyncCategory, boolean> {
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(getSetting('sync_categories') || '{}'); } catch { /* defaults */ }
  return Object.fromEntries(Object.entries(CATEGORY_DEFAULTS).map(([key, value]) =>
    [key, typeof saved?.[key] === 'boolean' ? saved[key] : value])) as Record<SyncCategory, boolean>;
}

export function saveSyncCategories(input: unknown): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('同步分类配置无效');
  const next = syncCategories();
  for (const [key, value] of Object.entries(input)) {
    if (!(Object.hasOwn(CATEGORY_DEFAULTS, key)) || typeof value !== 'boolean') throw new Error('同步分类开关无效');
    next[key as SyncCategory] = value;
  }
  setSetting('sync_categories', JSON.stringify(next));
}

export function categoryFor(kind: string, target: string): SyncCategory | null {
  if (kind === 'preference') {
    // 客户调研流程模板是「客户洞察」板块的一部分：跟着客户洞察开关走，不混进「设置」分类，
    // 否则用户关掉客户洞察同步后，模板仍会跨端覆盖对端的调研流程。
    if (target === 'customer_research_rules') return 'customerResearch';
    // 会话分组定义跟着「会话」同步开关走：关掉会话同步时，别单独把分组名单推过去
    if (target === 'session_groups') return 'sessions';
    return target === 'home_layout' ? 'homeCards'
      : PREFERENCE_KEYS.includes(target as typeof PREFERENCE_KEYS[number]) ? 'settings' : null;
  }
  // 客户调研是 wiki.db 里的记录，不是 brain 文件：必须先于 page/file/delete/move 的路径分类判断
  if (kind === 'research') return 'customerResearch';
  if (kind === 'session') return 'sessions';
  if (kind === 'board') return 'board';
  if (!['page', 'file', 'delete', 'move'].includes(kind)) return null;
  const root = target.replace(/\\/g, '/').split('/')[0];
  if (root === '原始资料') return 'materials';
  if (root === 'AIWorks') return 'aiWorkspace';
  if (root === 'assets') return 'assets';
  return 'knowledge';
}

export function syncAllowed(kind: string, target: string, oldPath = ''): boolean {
  // vault 内嵌套的 brain/ 副本（整库被复制/错误恢复的残留）永远不同步：
  // 一旦放行，两端会把副本当成新内容互相推，每同步一轮就再套一层。
  if (isNestedVaultPath(target) || isNestedVaultPath(oldPath)) return false;
  // 隐藏项与同步/原子写临时文件（*.sync.tmp / *.tmp 等）永远不同步，防止崩溃残留跨端扩散
  if (['page', 'file', 'delete', 'move'].includes(kind)) {
    if (isTransientBrainPath(target) || (oldPath && isTransientBrainPath(oldPath))) return false;
  }
  const flags = syncCategories();
  const category = categoryFor(kind, target);
  if (!category || !flags[category]) return false;
  // 跨分类移动必须两侧都开启，避免关闭的内容被搬入/移除。
  const oldCategory = oldPath ? categoryFor(kind, oldPath) : category;
  return !!oldCategory && flags[oldCategory];
}
