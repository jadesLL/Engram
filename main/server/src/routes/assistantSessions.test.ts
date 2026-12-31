import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

/**
 * 内置 Agent 会话归档的 HTTP 面：
 *  - GET /api/assistant/sessions 顺带执行自动归档，并下发会话的 archived 与当前规则；
 *  - PATCH /api/assistant/sessions/:id 支持归档 / 恢复（正在回复的会话 409）；
 *  - POST /api/assistant/sessions/bulk 批量归档 / 恢复 / 删除；
 *  - PUT /api/assistant/session-policy 保存 0/7/30/90 天规则并立即应用。
 *
 * 跑法：`cd server && node --import tsx --test src/routes/assistantSessions.test.ts`
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-assistant-sessions-'));
process.env.DATA_DIR = temp;

const DAY = 24 * 60 * 60 * 1000;

let app: ReturnType<typeof Fastify>;
let db: any;
let repo: typeof import('../assistant/repository.js');
let token = '';
/** 手机（Android 本地服务）只持同步成员令牌：会话交互面要放行 */
const memberToken = 'lsync_assistant_sessions_fixture';

before(async () => {
  const dbModule = await import('../lib/db.js');
  db = dbModule.db;
  dbModule.migrate();
  const { createPeer } = await import('../sync/store.js');
  createPeer('Android 会话归档验收', memberToken);
  repo = await import('../assistant/repository.js');
  const { assistantRoutes } = await import('./assistant.js');
  app = Fastify();
  await app.register(jwt, { secret: 'assistant-sessions-route-test-secret' });
  await app.register(assistantRoutes);
  await app.ready();
  token = app.jwt.sign({ sub: 'owner' });
});

after(async () => {
  await app.close();
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

beforeEach(() => {
  db.prepare(`DELETE FROM assistant_sessions`).run();
  db.prepare(`DELETE FROM assistant_messages`).run();
  db.prepare(`DELETE FROM assistant_runs`).run();
  db.prepare(`DELETE FROM settings WHERE key IN ('agent_session_policy', 'chat_model_preference')`).run();
});

const auth = () => ({ authorization: `Bearer ${token}` });

function create(title = '会话'): string {
  return repo.createSession(title).id;
}

function age(id: string, days: number): void {
  db.prepare(`UPDATE assistant_sessions SET updated_at = ? WHERE id = ?`)
    .run(new Date(Date.now() - days * DAY).toISOString(), id);
}

test('列表下发 archived 与自动归档规则；成员令牌可读', async () => {
  const id = create('归档演示');
  const res = await app.inject({ method: 'GET', url: '/api/assistant/sessions', headers: auth() });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.sessionPolicy, { autoArchiveDays: 7 });
  const row = body.sessions.find((session: any) => session.id === id);
  assert.equal(row.archived, false, '会话 DTO 缺 archived：前端分不出活跃与已归档');

  const member = await app.inject({
    method: 'GET',
    url: '/api/assistant/sessions',
    headers: { authorization: `Bearer ${memberToken}` },
  });
  assert.equal(member.statusCode, 200, '同步成员令牌应能读会话列表（手机窄代理）');
});

test('拉列表时自动归档超过 7 天没新消息的会话（含系统会话），且不改最后消息时间', async () => {
  const stale = create('七天前');
  age(stale, 8);
  const fresh = create('今天');
  const staleSystem = repo.createSession('任务看板 旧版', 'task_board').id;
  age(staleSystem, 8);
  const freshSystem = repo.createSession('任务看板 新版', 'task_board').id;
  const before = String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(stale).updated_at);

  const res = await app.inject({ method: 'GET', url: '/api/assistant/sessions', headers: auth() });
  const rows = res.json().sessions as any[];
  assert.equal(rows.find((row) => row.id === stale).archived, true);
  assert.equal(rows.find((row) => row.id === fresh).archived, false);
  assert.equal(rows.find((row) => row.id === staleSystem).archived, true, '长期不用的系统会话应自动归档');
  assert.equal(rows.find((row) => row.id === freshSystem).archived, false, '最近的系统会话保留在活跃列表');
  const after = String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(stale).updated_at);
  assert.equal(after, before, '自动归档改动了 updated_at：会话列表的「最近活动」会失真');
});

test('PATCH 归档 / 恢复，正在回复的会话拒绝归档', async () => {
  const id = create('待归档');
  const archived = await app.inject({
    method: 'PATCH',
    url: `/api/assistant/sessions/${id}`,
    headers: auth(),
    payload: { archived: true },
  });
  assert.equal(archived.statusCode, 200);
  assert.equal(archived.json().session.archived, true);

  const restored = await app.inject({
    method: 'PATCH',
    url: `/api/assistant/sessions/${id}`,
    headers: auth(),
    payload: { archived: false },
  });
  assert.equal(restored.json().session.archived, false);

  const message = repo.insertMessage({ sessionId: id, role: 'user', content: '跑一轮' });
  repo.createRun({ sessionId: id, userMessageId: message.id, context: {}, status: 'running' });
  const conflict = await app.inject({
    method: 'PATCH',
    url: `/api/assistant/sessions/${id}`,
    headers: auth(),
    payload: { archived: true },
  });
  assert.equal(conflict.statusCode, 409);
  assert.match(conflict.json().error, /正在回复/);
});

test('批量归档 / 恢复：跳过不存在、系统会话与正在回复的会话', async () => {
  const a = create('A');
  const b = create('B');
  const system = repo.createSession('任务看板', 'task_board').id;
  const running = create('回复中');
  const message = repo.insertMessage({ sessionId: running, role: 'user', content: '跑一轮' });
  repo.createRun({ sessionId: running, userMessageId: message.id, context: {}, status: 'queued' });

  const res = await app.inject({
    method: 'POST',
    url: '/api/assistant/sessions/bulk',
    headers: auth(),
    payload: { action: 'archive', ids: [a, b, a, system, running, 'missing'] },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.affected.sort(), [a, b].sort());
  const skipped = new Map(body.skipped.map((item: any) => [item.id, item.reason]));
  assert.equal(skipped.get(system), 'system');
  assert.equal(skipped.get(running), 'running');
  assert.equal(skipped.get('missing'), 'missing');
  assert.equal(repo.getSession(a)?.archived, true);
  assert.equal(repo.getSession(b)?.archived, true);

  const restore = await app.inject({
    method: 'POST',
    url: '/api/assistant/sessions/bulk',
    headers: auth(),
    payload: { action: 'unarchive', ids: [a, b] },
  });
  assert.deepEqual(restore.json().affected.sort(), [a, b].sort());
  assert.equal(repo.getSession(a)?.archived, false);
});

test('批量删除：删掉的会话连同消息与轮次一起消失，不存在的记 skipped', async () => {
  const a = create('删 A');
  const b = create('删 B');
  repo.insertMessage({ sessionId: a, role: 'user', content: 'hello' });
  const res = await app.inject({
    method: 'POST',
    url: '/api/assistant/sessions/bulk',
    headers: auth(),
    payload: { action: 'delete', ids: [a, 'missing'] },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().affected, [a]);
  assert.deepEqual(res.json().skipped, [{ id: 'missing', reason: 'missing' }]);
  assert.equal(repo.getSession(a), null);
  assert.equal(repo.getSession(b)?.title, '删 B');
  const left = db.prepare(`SELECT COUNT(*) AS n FROM assistant_messages WHERE session_id = ?`).get(a).n;
  assert.equal(Number(left), 0, '删会话没清掉消息');
});

test('批量接口参数校验：空列表 / 未知动作 400', async () => {
  const empty = await app.inject({
    method: 'POST',
    url: '/api/assistant/sessions/bulk',
    headers: auth(),
    payload: { action: 'archive', ids: [] },
  });
  assert.equal(empty.statusCode, 400);
  const unknown = await app.inject({
    method: 'POST',
    url: '/api/assistant/sessions/bulk',
    headers: auth(),
    payload: { action: 'rename', ids: [create('x')] },
  });
  assert.equal(unknown.statusCode, 400);
});

test('保存自动归档规则：立即按新规则收一次，非法值 400 且不改已存规则', async () => {
  const stale = create('三十天前');
  age(stale, 31);
  const bad = await app.inject({
    method: 'PUT',
    url: '/api/assistant/session-policy',
    headers: auth(),
    payload: { autoArchiveDays: 14 },
  });
  assert.equal(bad.statusCode, 400);

  const res = await app.inject({
    method: 'PUT',
    url: '/api/assistant/session-policy',
    headers: auth(),
    payload: { autoArchiveDays: 30 },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().sessionPolicy, { autoArchiveDays: 30 });
  assert.deepEqual(res.json().archived, [stale], '改成 30 天时应当立即收走 31 天前的会话');
  assert.equal(repo.getSession(stale)?.archived, true);

  const listed = await app.inject({ method: 'GET', url: '/api/assistant/sessions', headers: auth() });
  assert.deepEqual(listed.json().sessionPolicy, { autoArchiveDays: 30 });
});

test('PATCH 本对话模型：设置 / 清除 / 非法值 400；成员令牌可切换（手机窄代理），且不改 updated_at', async () => {
  const id = create('换模型');
  const before = String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(id).updated_at);
  const route = { provider: 'dashscope', model: 'qwen3.8-omni-flash' };

  // 手机经同步成员令牌代理进来：会话交互面本来就放行，模型切换也得能用
  const saved = await app.inject({
    method: 'PATCH',
    url: `/api/assistant/sessions/${id}`,
    headers: { authorization: `Bearer ${memberToken}` },
    payload: { model: route },
  });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json().session.model, route);

  const after = String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(id).updated_at);
  assert.equal(after, before, '换模型只是运行配置，不该顶动会话的「最近活动」');

  const listed = await app.inject({ method: 'GET', url: '/api/assistant/sessions', headers: auth() });
  assert.deepEqual(listed.json().sessions.find((session: any) => session.id === id)?.model, route);

  const bad = await app.inject({
    method: 'PATCH',
    url: `/api/assistant/sessions/${id}`,
    headers: auth(),
    payload: { model: { provider: '', model: 'qwen' } },
  });
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(repo.getSession(id)?.model, route, '非法输入不能把已选模型清掉');

  const cleared = await app.inject({
    method: 'PATCH',
    url: `/api/assistant/sessions/${id}`,
    headers: auth(),
    payload: { model: null },
  });
  assert.equal(cleared.statusCode, 200);
  assert.equal(cleared.json().session.model, null);
  assert.equal(repo.getSession(id)?.model, null);
});

test('PATCH 本对话模型支持思考强度：保存、按模型支持集回落、清掉无效档位，旧客户端仍兼容', async () => {
  const { getNativeModelsConfig, saveNativeModelsConfig } = await import('../assistant/nativeConfig.js');
  const initial = getNativeModelsConfig();
  const id = create('换思考强度');
  const before = String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(id).updated_at);
  try {
    saveNativeModelsConfig({
      ...initial,
      providers: {
        ...initial.providers,
        'effort-chat': {
          displayName: '会话强度测试',
          api: 'openai-completions',
          baseURL: 'https://effort-chat.example/v1',
          models: [
            { id: 'mixed', name: '混合档位', reasoningEfforts: { '快速': 'low', '平衡': 'high' }, input: ['text'] },
            { id: 'none', name: '不发送强度', reasoningEfforts: false as any, input: ['text'] },
          ],
        },
      },
    });

    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: { provider: 'effort-chat', model: 'mixed', reasoningEffort: '平衡' } },
    });
    assert.equal(saved.statusCode, 200);
    const highRoute = { provider: 'effort-chat', model: 'mixed', reasoningEffort: '平衡' };
    assert.deepEqual(saved.json().session.model, highRoute);
    assert.deepEqual(repo.getSession(id)?.model, highRoute);
    assert.equal(repo.getSessionModelRoute(id)?.reasoningEffort, '平衡', '会话路由应保留模型声明的自定义档位名');
    assert.equal(
      String(db.prepare(`SELECT updated_at FROM assistant_sessions WHERE id = ?`).get(id).updated_at),
      before,
      '换思考强度同样只是运行配置，不该顶动会话最近活动',
    );
    const listed = await app.inject({ method: 'GET', url: '/api/assistant/sessions', headers: auth() });
    assert.deepEqual(listed.json().sessions.find((session: any) => session.id === id)?.model, highRoute);

    // 非法档位 400，已保存的会话配置保持不变
    const bad = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: { provider: 'effort-chat', model: 'mixed', reasoningEffort: 'bad level' } },
    });
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(repo.getSession(id)?.model, highRoute);

    // 期望中档但模型只声明自定义档位：回落到第一档「快速」
    const fallback = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: { provider: 'effort-chat', model: 'mixed', reasoningEffort: 'medium' } },
    });
    assert.equal(fallback.statusCode, 200);
    assert.deepEqual(fallback.json().session.model, {
      provider: 'effort-chat',
      model: 'mixed',
      reasoningEffort: '快速',
    });

    // 模型明确不支持任何档位：落库时清掉强度，避免残留旧值
    const none = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: { provider: 'effort-chat', model: 'none', reasoningEffort: 'high' } },
    });
    assert.equal(none.statusCode, 200);
    assert.deepEqual(none.json().session.model, { provider: 'effort-chat', model: 'none' });

    // 旧客户端只传 provider/model：整体替换路由并清掉旧的强度
    const legacy = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: { provider: 'effort-chat', model: 'mixed' } },
    });
    assert.equal(legacy.statusCode, 200);
    assert.deepEqual(legacy.json().session.model, { provider: 'effort-chat', model: 'mixed' });

    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: null },
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.json().session.model, null);
  } finally {
    saveNativeModelsConfig(initial);
  }
});

test('PATCH 只覆盖思考强度：继续跟随默认模型，可恢复跟随默认强度', async () => {
  const {
    getNativeModelsConfig,
    resolveNativeModelEndpoint,
    saveNativeModelsConfig,
  } = await import('../assistant/nativeConfig.js');
  const initial = getNativeModelsConfig();
  const id = create('只改思考强度');
  try {
    saveNativeModelsConfig({
      ...initial,
      keys: { ...initial.keys, EFFORT_DEFAULT_KEY: 'test-key' },
      default: { provider: 'effort-default', model: 'mixed', reasoningEffort: '平衡' },
      providers: {
        ...initial.providers,
        'effort-default': {
          displayName: '默认强度测试',
          api: 'openai-completions',
          baseURL: 'https://effort-default.example/v1',
          apiKeyEnv: 'EFFORT_DEFAULT_KEY',
          models: [
            { id: 'mixed', name: '混合档位', reasoningEfforts: { '快速': 'low', '平衡': 'high' }, input: ['text'] },
          ],
        },
      },
    });

    // 只传 reasoningEffort：模型继续跟随默认，不改模型选择
    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: { reasoningEffort: '快速' } },
    });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json().session.model, { reasoningEffort: '快速' });
    assert.deepEqual(repo.getSessionModelRoute(id), { reasoningEffort: '快速' });
    const endpoint = resolveNativeModelEndpoint(repo.getSessionModelRoute(id));
    assert.equal(endpoint?.provider, 'effort-default', '只覆盖强度时仍用默认模型');
    assert.equal(endpoint?.model, 'mixed');
    assert.equal(endpoint?.reasoningEffort, '快速', '会话覆盖的思考强度要进入端点解析');

    // 空对象 / 半截模型 / 非法档位都 400，且不破坏已保存的覆盖
    for (const bad of [{}, { provider: '', model: '' }, { reasoningEffort: 'bad level' }]) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/assistant/sessions/${id}`,
        headers: auth(),
        payload: { model: bad },
      });
      assert.equal(res.statusCode, 400, `model=${JSON.stringify(bad)} 应当 400`);
    }
    assert.deepEqual(repo.getSessionModelRoute(id), { reasoningEffort: '快速' });

    // 清掉会话覆盖后回到默认模型 + 设置里的默认强度
    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${id}`,
      headers: auth(),
      payload: { model: null },
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.json().session.model, null);
    assert.equal(resolveNativeModelEndpoint(repo.getSessionModelRoute(id))?.reasoningEffort, '平衡');
  } finally {
    saveNativeModelsConfig(initial);
  }
});

test('模型与思考强度全局记忆：PUT chat-preference 持久保存到 SQLite，跨会话/新建会话/重启读取一致，端点解析用记住的选择', async () => {
  const {
    getNativeModelsConfig,
    resolveNativeModelEndpoint,
    saveNativeModelsConfig,
  } = await import('../assistant/nativeConfig.js');
  const { chatModelPreferenceRoute, getChatModelPreference, CHAT_MODEL_PREFERENCE_KEY } = await import('../assistant/chatModels.js');
  const initial = getNativeModelsConfig();
  try {
    saveNativeModelsConfig({
      ...initial,
      keys: { ...initial.keys, MEM_MODEL_KEY: 'test-key' },
      default: { provider: 'mem-test', model: 'default-m', reasoningEffort: 'medium' },
      providers: {
        ...initial.providers,
        'mem-test': {
          displayName: '记忆测试',
          api: 'openai-completions',
          baseURL: 'https://mem-test.example/v1',
          apiKeyEnv: 'MEM_MODEL_KEY',
          models: [
            { id: 'default-m', name: '默认模型', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' }, input: ['text'] },
            { id: 'chosen-m', name: '用户选的模型', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' }, input: ['text'] },
          ],
        },
      },
    });

    // 初始：没有记忆，preference 为空对象，目录 default 仍是控制台默认模型
    const initialPayload = await app.inject({ method: 'GET', url: '/api/assistant/models', headers: auth() });
    assert.deepEqual(initialPayload.json().preference, {});
    assert.equal(initialPayload.json().default.model, 'default-m');

    // 参数校验：半截模型对 / 非法强度 400
    for (const bad of [null, { provider: 'mem-test' }, { model: 'chosen-m' }, { reasoningEffort: 'bad level' }]) {
      const res = await app.inject({ method: 'PUT', url: '/api/assistant/chat-preference', headers: auth(), payload: bad });
      assert.equal(res.statusCode, 400, `chat-preference ${JSON.stringify(bad)} 应当 400`);
    }

    // 保存「chosen-m + low」：不同会话行不影响运行时模型选择，端点解析读全局记忆
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/assistant/chat-preference',
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { provider: 'mem-test', model: 'chosen-m', reasoningEffort: 'low' },
    });
    assert.equal(saved.statusCode, 200, '成员令牌（手机窄代理）也可以写全局记忆');
    assert.deepEqual(saved.json().preference, { provider: 'mem-test', model: 'chosen-m', reasoningEffort: 'low' });
    assert.deepEqual(
      JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = ?`).get(CHAT_MODEL_PREFERENCE_KEY).value),
      { provider: 'mem-test', model: 'chosen-m', reasoningEffort: 'low' },
      '必须真正落 SQLite settings 表，重启不丢'
    );

    const modelsAfter = await app.inject({ method: 'GET', url: '/api/assistant/models', headers: auth() });
    assert.deepEqual(modelsAfter.json().preference, { provider: 'mem-test', model: 'chosen-m', reasoningEffort: 'low' });
    assert.deepEqual(
      chatModelPreferenceRoute(getChatModelPreference()),
      { provider: 'mem-test', model: 'chosen-m', reasoningEffort: 'low' }
    );
    // 新会话（没有 session.model）按全局记忆解析模型与强度
    const newSessionId = create('新建会话');
    assert.equal(repo.getSession(newSessionId)?.model, null, '新建会话自身不带 session.model 覆盖');
    const endpoint = resolveNativeModelEndpoint(chatModelPreferenceRoute(getChatModelPreference()));
    assert.equal(endpoint?.provider, 'mem-test');
    assert.equal(endpoint?.model, 'chosen-m');
    assert.equal(endpoint?.reasoningEffort, 'low');

    // 只改思考强度时保留已记住的模型：客户端传完整 preference（store chooseChatEffort 行为）
    await app.inject({
      method: 'PUT',
      url: '/api/assistant/chat-preference',
      headers: auth(),
      payload: { provider: 'mem-test', model: 'chosen-m', reasoningEffort: 'high' },
    });
    assert.equal(resolveNativeModelEndpoint(chatModelPreferenceRoute(getChatModelPreference()))?.model, 'chosen-m');
    assert.equal(resolveNativeModelEndpoint(chatModelPreferenceRoute(getChatModelPreference()))?.reasoningEffort, 'high');

    // 旧客户端走 PATCH session model 也会同步到全局记忆；model: null 清空记忆回控制台默认
    await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${newSessionId}`,
      headers: auth(),
      payload: { model: { provider: 'mem-test', model: 'default-m', reasoningEffort: 'medium' } },
    });
    assert.equal(getChatModelPreference().model, 'default-m');
    await app.inject({
      method: 'PATCH',
      url: `/api/assistant/sessions/${newSessionId}`,
      headers: auth(),
      payload: { model: null },
    });
    assert.deepEqual(getChatModelPreference(), {}, '清空记忆后回到未选过状态，使用控制台默认');
  } finally {
    saveNativeModelsConfig(initial);
  }
});

