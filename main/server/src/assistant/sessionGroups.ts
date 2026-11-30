import crypto from 'node:crypto';
import { db, getSetting, setSetting } from '../lib/db.js';
import * as repo from './repository.js';
import { recordLocalChange, recordSessionChange } from '../sync/index.js';
import { stampPreference } from '../sync/preferences.js';
import { currentNodeId } from '../sync/store.js';

/**
 * 历史对话的自定义分组（2026-11-30）。
 *
 * 分组定义只有「id / 名称 / 顺序」三样，量小且需要整体一致，所以存在设置偏好
 * `session_groups` 里（归「会话」同步分类），而不是单独开表：
 *  - 会话行只存 group_id，分组改名/排序通过偏好整体同步；
 *  - 两端同时改分组时按偏好的 updatedAt 最后写入者胜（与看板/调研模板同一套口径）；
 *  - 删除分组时把仍挂在这个组里的会话退回未分组，并广播这些会话的变更。
 */

export const SESSION_GROUPS_KEY = 'session_groups';
export const MAX_SESSION_GROUPS = 50;
export const MAX_SESSION_GROUP_NAME = 40;

export interface SessionGroup {
  id: string;
  name: string;
  /** 组在列表里的顺序（数组顺序即顺序；留字段方便客户端直接消费） */
  order: number;
}

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function normalizeName(value: unknown): string {
  return str(value).replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_GROUP_NAME);
}

function isGroupId(value: string): boolean {
  return /^sg_[a-z0-9]{8,32}$/.test(value);
}

export function getSessionGroups(): SessionGroup[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(getSetting(SESSION_GROUPS_KEY) || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const groups: SessionGroup[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const id = str((item as any).id);
    const name = normalizeName((item as any).name);
    if (!isGroupId(id) || !name || seen.has(id)) continue;
    seen.add(id);
    groups.push({ id, name, order: groups.length });
  }
  return groups.slice(0, MAX_SESSION_GROUPS);
}

export interface SessionGroupsInput {
  id?: string;
  name?: string;
}

/**
 * 整体保存分组列表：新建（无 id）自动生成稳定 id，已有 id 只按传入顺序重排/改名，
 * 没出现在列表里的分组视为删除。返回规整后的新列表。
 */
export function saveSessionGroups(input: unknown): SessionGroup[] {
  if (!Array.isArray(input)) throw new Error('分组列表格式不对');
  if (input.length > MAX_SESSION_GROUPS) throw new Error(`最多 ${MAX_SESSION_GROUPS} 个分组`);
  const previous = getSessionGroups();
  const previousIds = new Set(previous.map((group) => group.id));
  const next: SessionGroup[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') throw new Error('分组条目格式不对');
    const id = str((raw as any).id);
    const name = normalizeName((raw as any).name);
    if (!name) throw new Error('分组名称不能为空');
    if (seenNames.has(name.toLowerCase())) throw new Error(`分组名称重复：${name}`);
    seenNames.add(name.toLowerCase());
    if (id) {
      if (!isGroupId(id) || !previousIds.has(id)) throw new Error('分组不存在或 id 无效');
      if (seenIds.has(id)) throw new Error('分组 id 重复');
      seenIds.add(id);
      next.push({ id, name, order: next.length });
    } else {
      let fresh = `sg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      while (previousIds.has(fresh) || seenIds.has(fresh)) {
        fresh = `sg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      }
      seenIds.add(fresh);
      next.push({ id: fresh, name, order: next.length });
    }
  }
  const removed = previous.filter((group) => !seenIds.has(group.id)).map((group) => group.id);
  setSetting(SESSION_GROUPS_KEY, JSON.stringify(next));
  stampPreference(SESSION_GROUPS_KEY, currentNodeId());
  recordLocalChange('preference', SESSION_GROUPS_KEY);
  if (removed.length) {
    // 删除分组：组内会话退回未分组，并把这些会话的整理状态同步出去
    const affected = repo.ungroupSessionsByGroupIds(removed);
    for (const id of affected) recordSessionChange(id);
  }
  return next;
}

/** 会话数据里附带的分组列表（列表接口一次返回，前端不用再多发一个请求） */
export function sessionGroupsPayload(): SessionGroup[] {
  return getSessionGroups();
}

/** 测试 / 诊断用：某个分组里还有多少会话 */
export function countSessionsInGroup(groupId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM assistant_sessions WHERE group_id = ? AND COALESCE(archived, 0) = 0`)
    .get(String(groupId)) as { n: number } | undefined;
  return Number(row?.n || 0);
}
