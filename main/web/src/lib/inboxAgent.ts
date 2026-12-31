import type { InboxItem } from '../stores/inbox';

/**
 * 收集箱行内「主操作」与「让 Agent 处理」入口的纯逻辑。
 *
 * 每行只留一个主操作，其余动作收进 ⋯ 菜单；判定规则与文案抽在这里，
 * 视图只负责渲染和发请求，单测不用挂 Vue 就能把待整理 / 失败 / 已转换 / 不可转各种状态过一遍。
 *
 * 2026-12 统一收口：所有可提炼格式（文档 / 表格 / PDF / 网页 / 图片 / 音视频与视频链接）
 * 均由主操作直接推给内置 Agent 按内置 Skill 提炼，不再区分服务端直调与重复的 Agent 菜单项。
 */

/** ⋯ 菜单里的 Agent 入口：文案要说明它不只是聊天，还会总结并按语义转换 */
export const AGENT_MENU_LABEL = '让 Agent 总结并转换';

/** 服务端转不了、但 Agent 能读的条目（图片 / 音视频）的主操作文案 */
export const AGENT_PRIMARY_LABEL = '让 Agent 处理';

/** 主操作 / 菜单项的悬停提示：产物仍留在收集箱，要用户确认后才入库 */
export const AGENT_ACTION_TIP =
  '打开 Agent 对话，让它读这份原件、总结并按语义转换；产物仍留在收集箱，确认后再入库';

/**
 * 收集箱统一交给内置 Agent 提炼的能力集合（与 server 的 convertCapability 对齐）。
 * 含文档/表格/PDF/网页/音视频与图片（agent-only）；仅 unsupported（压缩包等）不可提炼。
 */
export const SERVER_CONVERTIBLE_CAPABILITIES: readonly string[] = ['office', 'pdf', 'text', 'video', 'agent-only'];

/** 这份格式服务端能不能直接转；界面不自己猜扩展名 */
export function isServerConvertible(capability: string): boolean {
  return SERVER_CONVERTIBLE_CAPABILITIES.includes(capability);
}

/** 行内主操作：同一时刻只渲染一个 */
export type InboxPrimaryKind =
  | 'convert'
  | 'process'
  | 'retry'
  | 'adopt'
  | 'review'
  | 'agent'
  | 'none';

/** 判定只需要这两个字段：与 store 的 InboxItem 结构兼容，单测可直接造最小对象 */
export type InboxPrimarySubject = Pick<InboxItem, 'status' | 'capability'>;

/**
 * 行内唯一主操作按状态切换：
 * 待整理=转换/提炼（统一走内置 Agent），转换中=查看过程，失败=重试，
 * 已转换=入库，已入库=查看产物，不可转（unsupported）=无。
 */
export function inboxPrimaryKind(item: InboxPrimarySubject): InboxPrimaryKind {
  if (item.status === 'converting') return 'process';
  if (item.status === 'failed') return 'retry';
  if (item.status === 'adopted') return 'review';
  if (item.status === 'converted') return 'adopt';
  if (isServerConvertible(item.capability)) return 'convert';
  return 'none';
}

/** 「转换 / 重新转换」按钮是否可点：服务端能转且不在转换中（失败可重试，重复提交没有意义） */
export function canConvertItem(item: InboxPrimarySubject): boolean {
  return isServerConvertible(item.capability) && item.status !== 'converting';
}

/** 重新转换还需要知道「有没有旧产物」：已转换 / 已入库的条目靠这个入口再跑一版 */
export type InboxReconvertSubject = InboxPrimarySubject & Pick<InboxItem, 'derivedPath'>;

/**
 * 已转换 / 已入库条目能不能再跑一版：有产物、服务端能转、且当前不在转换中。
 *
 * 重新转换成功后只替换收集箱里的旧产物；已入库的副本不会跟着改，
 * 需要用户看过新产物再决定是否入库（界面文案每次都把这点说明白）。
 */
export function canReconvertItem(item: InboxReconvertSubject): boolean {
  return Boolean(item.derivedPath) && canConvertItem(item);
}

/**
 * 行内主操作文案：视频条目说「提炼视频」（走的是视频理解模型，不是格式转换），
 * 其他服务端可转格式保持原来的「转为 Markdown」。
 */
export function inboxPrimaryLabel(capability: string): string {
  return capability === 'video' ? '提炼视频' : '转为 Markdown';
}

/** 失败重试时的主操作文案：视频是「重新提炼」，其他格式是「重新转换」 */
export function inboxRetryLabel(capability: string): string {
  return capability === 'video' ? '重新提炼' : '重新转换';
}
