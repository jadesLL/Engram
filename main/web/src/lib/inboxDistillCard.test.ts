import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, ChatRun } from '../stores/chat';
import type { InboxItem } from '../stores/inbox';
import {
  adoptedPageLink,
  formatInboxChars,
  inboxDistillRequestOf,
  inboxDistillRequestStatus,
  inboxDistillResultOf,
  inboxFileKind,
  splitDerivedPreview,
} from './inboxDistillCard.ts';

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'assistant',
    content: '',
    metadata: {},
    createdAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

test('请求卡识别：用户消息 metadata.inboxDistillPath 才算，展示名取附件或路径末段', () => {
  const request = inboxDistillRequestOf(message({
    role: 'user',
    content: '请直接提炼收集箱里的原件：…',
    metadata: {
      inboxDistillPath: '收集箱/合同.pdf',
      inboxFiles: [{ path: '收集箱/合同.pdf', name: '合同.pdf', source: 'inbox' }],
    },
  }));
  assert.deepEqual(request, { path: '收集箱/合同.pdf', name: '合同.pdf' });
  const fallback = inboxDistillRequestOf(message({
    role: 'user',
    metadata: { inboxDistillPath: '收集箱/会议记录.txt' },
  }));
  assert.deepEqual(fallback, { path: '收集箱/会议记录.txt', name: '会议记录.txt' });
  assert.equal(inboxDistillRequestOf(message({ role: 'assistant', metadata: { inboxDistillPath: '收集箱/a.txt' } })), null);
  assert.equal(inboxDistillRequestOf(message({ role: 'user', metadata: {} })), null);
});

test('结果卡识别：只认 metadata.card.type=inbox-distill-result 且路径齐全的助手消息', () => {
  const card = inboxDistillResultOf(message({
    metadata: {
      card: {
        type: 'inbox-distill-result',
        sourcePath: '收集箱/合同.pdf',
        sourceName: '合同.pdf',
        derivedPath: '收集箱/转换结果/2026.12.31_合同要点.md',
        title: '合同要点',
        chars: 3200,
        excerpt: '合同核心条款摘要',
      },
    },
  }));
  assert.ok(card);
  assert.equal(card.sourcePath, '收集箱/合同.pdf');
  assert.equal(card.derivedPath, '收集箱/转换结果/2026.12.31_合同要点.md');
  assert.equal(card.title, '合同要点');
  assert.equal(card.chars, 3200);
  assert.equal(inboxDistillResultOf(message({ metadata: { card: { type: 'other' } } })), null);
  assert.equal(inboxDistillResultOf(message({ metadata: { card: { type: 'inbox-distill-result', sourcePath: '收集箱/a.txt' } } })), null);
  assert.equal(inboxDistillResultOf(message({ role: 'user', metadata: { card: { type: 'inbox-distill-result', sourcePath: 'a', derivedPath: 'b' } } })), null);
});

test('请求卡状态：排队/提炼/完成/失败/停止，以及无 run 时回退收集箱状态', () => {
  const item = (status: InboxItem['status'], extra: Partial<InboxItem> = {}) => ({
    status, derivedPath: null, adoptedPath: null, error: '', ...extra,
  } as Pick<InboxItem, 'status' | 'derivedPath' | 'adoptedPath' | 'error'>);
  const run = (status: ChatRun['status'], error = '') => ({ status, error });
  assert.equal(inboxDistillRequestStatus(run('queued'), item('pending'), 'pdf').label, '排队中');
  assert.equal(inboxDistillRequestStatus(run('running'), item('pending'), 'pdf').live, true);
  assert.equal(inboxDistillRequestStatus(run('running'), item('pending'), 'video').label, '正在提炼视频…');
  assert.equal(inboxDistillRequestStatus(run('completed'), item('converted', { derivedPath: '收集箱/转换结果/a.md' }), 'pdf').label, '提炼完成');
  assert.equal(inboxDistillRequestStatus(run('completed'), item('pending'), 'pdf').tone, 'warn');
  const adopted = inboxDistillRequestStatus(run('completed'), item('adopted', { adoptedPath: '原始资料/文档/a.md' }), 'pdf');
  assert.equal(adopted.label, '已入库');
  assert.equal(adopted.detail, '原始资料/文档/a.md');
  assert.equal(inboxDistillRequestStatus(run('failed', '模型不可用'), item('pending'), 'pdf').label, '提炼失败');
  assert.equal(inboxDistillRequestStatus(run('cancelled'), item('pending'), 'pdf').label, '已停止');
  // 无 run 记录的历史会话：按收集箱条目状态展示
  assert.equal(inboxDistillRequestStatus(null, item('converting')).tone, 'busy');
  assert.equal(inboxDistillRequestStatus(null, item('converted')).label, '提炼完成');
  assert.equal(inboxDistillRequestStatus(null, item('failed', { error: '失败原因' })).detail, '失败原因');
  assert.equal(inboxDistillRequestStatus(null, null).label, '已发送');
});

test('展示口径：文件徽标、字数、入库页面路由与提炼稿 frontmatter 剥离', () => {
  assert.deepEqual(inboxFileKind('合同.pdf'), { label: 'PDF', icon: 'pdf' });
  assert.deepEqual(inboxFileKind('B站视频.md', 'video'), { label: '视频', icon: 'play' });
  assert.deepEqual(inboxFileKind('现场照片.png'), { label: 'PNG', icon: 'image' });
  assert.equal(formatInboxChars(1234), '1,234 字');
  assert.equal(formatInboxChars(12345), '1.2 万字');
  assert.equal(adoptedPageLink('abc', '原始资料/文档/a.md'), '/page/abc');
  assert.equal(adoptedPageLink('', '原始资料/文档/a.md'), `/page?file=${encodeURIComponent('原始资料/文档/a.md')}`);
  assert.equal(adoptedPageLink('', ''), '');
  const preview = splitDerivedPreview('---\n标题: 合同要点\n来源: 收集箱/合同.pdf\n---\n\n# 合同要点\n\n正文');
  assert.equal(preview.title, '合同要点');
  assert.equal(preview.body, '# 合同要点\n\n正文');
});
