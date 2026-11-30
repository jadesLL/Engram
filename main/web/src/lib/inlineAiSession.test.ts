import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INLINE_AI_ANCHOR_AFTER,
  INLINE_AI_ANCHOR_BEFORE,
  INLINE_AI_MAX_TURNS,
  normalizeInlineSession,
} from './inlineAiSession.ts';

/**
 * 就地 AI 会话的存储校验（2026-12）。
 *
 * 会话会从 sessionStorage 读回来放进正文旁的面板，坏数据不能把整页正文搞脏：
 * 页码缺失、空会话、非法角色、超长记录都要在这里挡掉或裁剪。
 */

test('正常会话：字段裁剪、轮次过滤与中断标记保留', () => {
  const session = normalizeInlineSession({
    pageId: ' page-1 ',
    before: '前'.repeat(400),
    after: '后'.repeat(200),
    draft: '再短一点',
    updatedAt: 1234,
    turns: [
      { role: 'user', text: '写一段' },
      { role: 'system', text: '非法角色' },
      { role: 'assistant', text: '写好了', interrupted: true },
      { role: 'assistant', text: '   ' },
    ],
  });
  assert.ok(session);
  assert.equal(session.pageId, 'page-1');
  assert.equal(session.before.length, INLINE_AI_ANCHOR_BEFORE);
  assert.equal(session.after.length, INLINE_AI_ANCHOR_AFTER);
  assert.equal(session.draft, '再短一点');
  assert.equal(session.updatedAt, 1234);
  assert.deepEqual(session.turns, [
    { role: 'user', text: '写一段' },
    { role: 'assistant', text: '写好了', interrupted: true },
  ]);
});

test('会话轮次只保留最近 20 条', () => {
  const turns = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `第${index}轮`,
  }));
  const session = normalizeInlineSession({ pageId: 'p', turns, draft: '' });
  assert.ok(session);
  assert.equal(session.turns.length, INLINE_AI_MAX_TURNS);
  assert.equal(session.turns[session.turns.length - 1].text, '第29轮');
});

test('缺页码、空会话、非对象都返回 null', () => {
  assert.equal(normalizeInlineSession(null), null);
  assert.equal(normalizeInlineSession('x'), null);
  assert.equal(normalizeInlineSession({ pageId: '', draft: '有草稿' }), null);
  assert.equal(normalizeInlineSession({ pageId: 'p', draft: '   ', turns: [] }), null);
  assert.equal(normalizeInlineSession({ pageId: 'p', turns: [{ role: 'user', text: '' }] }), null);
});

test('有草稿、没有轮次也算有效会话（输入过就要驻留）', () => {
  const session = normalizeInlineSession({ pageId: 'p', draft: '先别关' });
  assert.ok(session);
  assert.equal(session.draft, '先别关');
  assert.equal(session.turns.length, 0);
});
