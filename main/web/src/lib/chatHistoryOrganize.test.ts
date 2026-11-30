import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 历史对话整理护栏（2026-11-30）。
 *
 * 用户口径：
 *   - 支持按时间排序（最近更新 / 最早创建 / 手动排序）；
 *   - 支持自定义分组：分组可建、可改名、可删，组与组内会话都能手动拖；
 *   - 支持置顶；
 *   - 置顶 / 分组 / 手动顺序跟随会话多端同步。
 *
 * 这条链路跨 server（列 + 路由 + 同步快照）与 web（store + 面板 + 行组件），
 * 单改一处会让「拖完没保存」「别的端顺序不一样」这类问题悄悄回来，这里逐层锁住。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const mainRoot = path.resolve(here, '..', '..', '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');
const readMain = (rel: string) => fs.readFileSync(path.join(mainRoot, rel), 'utf8');

const db = readMain('server/src/lib/db.ts');
const repo = readMain('server/src/assistant/repository.ts');
const groups = readMain('server/src/assistant/sessionGroups.ts');
const routes = readMain('server/src/routes/assistant.ts');
const syncSessions = readMain('server/src/sync/sessions.ts');
const categories = readMain('server/src/sync/categories.ts');
const store = readSrc('stores/chat.ts');
const panel = readSrc('components/ChatSessionPanel.vue');
const row = readSrc('components/ChatSessionRow.vue');
const home = readSrc('views/Home.vue');

test('会话表新增整理字段：置顶 / 分组 / 手动序号 / 整理时刻', () => {
  for (const column of ['pinned', 'pinned_at', 'group_id', 'sort_order', 'arranged_at']) {
    assert.match(
      db,
      new RegExp(`ensureColumn\\('assistant_sessions', '${column}'`),
      `assistant_sessions 缺少 ${column} 迁移：老库升级后整理状态会丢`
    );
  }
});

test('分组定义走 session_groups 偏好，并归「会话」同步分类', () => {
  assert.match(categories, /'session_groups',/, 'session_groups 没登记进同步偏好键');
  assert.match(
    categories,
    /if \(target === 'session_groups'\) return 'sessions';/,
    '分组定义没有跟「会话」同步分类走：关掉会话同步仍会把分组名单推过去'
  );
  assert.match(groups, /export function saveSessionGroups/, '缺少分组整体保存函数');
  assert.match(groups, /stampPreference\(SESSION_GROUPS_KEY/, '分组保存没有登记偏好同步时间戳');
  assert.match(groups, /recordLocalChange\('preference', SESSION_GROUPS_KEY\)/, '分组保存没有登记同步变更');
  assert.match(groups, /ungroupSessionsByGroupIds/, '删除分组没有把组内会话退回未分组');
});

test('会话 DTO / 仓库带整理字段，置顶不碰 updated_at', () => {
  for (const field of ['pinned', 'pinnedAt', 'groupId', 'sortOrder', 'arrangedAt']) {
    assert.match(repo, new RegExp(`${field}:`), `SessionDto 缺少 ${field}`);
  }
  assert.match(repo, /export function setSessionPinned/, '缺少置顶写入口');
  assert.match(repo, /export function arrangeSessions/, '缺少批量整理写入口');
  const pinBody = repo.slice(repo.indexOf('export function setSessionPinned'), repo.indexOf('export interface SessionArrangeItem'));
  assert.match(pinBody, /arranged_at = \?/, '置顶没有记整理时刻（跨端合并无法判定新旧）');
  assert.doesNotMatch(pinBody, /updated_at = \?/, '置顶改了 updated_at：会把会话顶成最近活动、打乱聊天时间线');
});

test('路由：列表带分组，置顶走 PATCH，拖动整理走 arrange，分组整体 PUT', () => {
  assert.match(routes, /sessionGroups: sessionGroupsPayload\(\)/, '会话列表没有随带分组定义');
  assert.match(routes, /app\.post\('\/api\/assistant\/sessions\/arrange'/, '缺少批量整理接口');
  assert.match(routes, /app\.put\('\/api\/assistant\/session-groups'/, '缺少分组整体保存接口');
  assert.match(routes, /body\.pinned === 'boolean'|typeof body\.pinned === 'boolean'/, 'PATCH 会话没有处理置顶');
  assert.match(routes, /recordSessionChange\(item\.id\)/, '整理后没有逐条登记会话同步');
});

test('同步快照带整理字段，按 arranged_at 合并，指纹也能发现整理变化', () => {
  for (const field of ['pinned', 'pinnedAt', 'groupId', 'sortOrder', 'arrangedAt']) {
    assert.match(syncSessions, new RegExp(`${field}:`), `会话同步快照缺少 ${field}`);
  }
  assert.match(syncSessions, /pinned: Number\(row\.pinned/, 'collectSessionSnapshot 没有带置顶标记');
  assert.match(
    syncSessions,
    /COALESCE\(excluded\.arranged_at, ''\) >= COALESCE\(assistant_sessions\.arranged_at, ''\)/,
    '整理字段没有按 arranged_at 判定新旧：别端整理会被旧快照顶回去'
  );
  const fingerprint = syncSessions.slice(
    syncSessions.indexOf('function fingerprintOf('),
    syncSessions.lastIndexOf('/**\n * 清单指纹')
  );
  for (const field of ["session.pinned", "session.pinned_at", "session.group_id", "session.sort_order", "session.arranged_at"]) {
    assert.match(fingerprint, new RegExp(field.replace('.', '\\.')), `清单指纹没有算 ${field}：只整理不聊天时不会触发同步`);
  }
});

test('前端 store：会话带整理字段，置顶 / 整理 / 分组各有动作', () => {
  for (const field of ['pinned', 'pinnedAt', 'groupId', 'sortOrder', 'arrangedAt']) {
    assert.match(store, new RegExp(`${field}\\?:`), `ChatSession 缺少 ${field}`);
  }
  assert.match(store, /sessionGroups: \[\] as ChatSessionGroup\[\]/, 'store 没有分组列表状态');
  assert.match(store, /async setSessionPinned\(/, 'store 缺少置顶动作');
  assert.match(store, /async arrangeSessions\(/, 'store 缺少批量整理动作');
  assert.match(store, /async saveSessionGroups\(/, 'store 缺少分组保存动作');
});

test('历史对话面板：三种排序 + 分组菜单 + 置顶 + 拖动 + 批量移组', () => {
  assert.match(panel, /value: 'recent', label: '最近更新'/, '缺少「最近更新」排序');
  assert.match(panel, /value: 'created', label: '最早创建'/, '缺少「最早创建」排序');
  assert.match(panel, /value: 'manual', label: '手动排序'/, '缺少「手动排序」');
  assert.match(panel, /会话排序方式/, '排序下拉没有无障碍名');
  assert.match(panel, /新建分组/, '没有新建分组入口');
  assert.match(panel, /renameGroup/, '没有分组改名入口');
  assert.match(panel, /removeGroup/, '没有分组删除入口');
  assert.match(panel, /kind === 'pinned'/, '没有置顶分区');
  assert.match(panel, /@drop="dropOnRow\(section, session, \$event\)"/, '行没有接拖放');
  assert.match(panel, /onGroupDragStart/, '分组头没有接拖动排序');
  assert.match(panel, /moveSelectedToGroup/, '管理态没有「移到分组」兜底（触屏）');
  assert.match(panel, /sessionGroups\.length/, '未分组/分组分区没有按分组状态切换');
});

test('会话行：置顶按钮与拖动属性，归档行不可拖', () => {
  assert.match(row, /name="pin"/, '行里没有置顶图标');
  assert.match(row, /emit\('pin', session\)/, '置顶按钮没有回传事件');
  assert.match(row, /:draggable="draggable"/, '行没有可拖属性');
  assert.match(row, /archived\.value\) \{\s*event\.preventDefault\(\)/, '归档行仍然可以被拖动');
});

test('Android 窄代理补齐整理路由：分组 / 批量整理', () => {
  const local = readMain('mobile/android/app/src/main/java/com/engram/app/EngramLocalServer.kt');
  assert.match(local, /get\("\/api\/assistant\/session-groups"\)/, '手机本地服务没有代理分组读取');
  assert.match(local, /put\("\/api\/assistant\/session-groups"\)/, '手机本地服务没有代理分组保存');
  assert.match(local, /post\("\/api\/assistant\/sessions\/arrange"\)/, '手机本地服务没有代理批量整理');
});

test('右侧修改预览支持收起，首页不再放预览', () => {
  assert.match(home, /const previewCollapsed = ref/, 'Home 没有预览收起状态');
  assert.match(home, /workspacePreviewOn = computed\(\(\) =>[\s\S]{0,120}?previewCollapsed/, '预览显隐没有计入收起状态');
  assert.match(home, /@toggle-preview="toggleWorkspacePreview"/, '对话头部没有预览开关');
  assert.match(home, /localStorage\.setItem\('workspacePreviewOpen'/, '预览收起状态没有记住');
});
