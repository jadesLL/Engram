import test from 'node:test';
import assert from 'node:assert/strict';
import { openAgentChat, type AgentOpenHost } from './agentOpen.ts';
import type { ChatDrawerOpenMode } from './chatDrawer.ts';

/**
 * 打开内置 Agent 的唯一入口（2026-11-30）。
 *
 * 用户口径：AI 首页发消息后出现的对话界面，必须和左下角 ✨ 打开的完全是同一个
 * （同一份 ChatDrawer / AgentView），不再在首页旁边另拼一套对话壳，也不留「今天」右栏。
 * 这里钉住入口分支：桌面 expanded 按页面选停靠/满窗，窄档一律进 /agent。
 */

function stubHost() {
  const calls: string[] = [];
  let mode: ChatDrawerOpenMode | null = null;
  const app: AgentOpenHost = {
    setChatDrawerMode(next) {
      mode = next;
      calls.push(`mode:${next}`);
    },
    toggleChat(open) {
      calls.push(`toggle:${open === undefined ? 'auto' : open}`);
    },
    minimizeChatForNavigation() {
      calls.push('minimize');
    },
  };
  return { app, calls, mode: () => mode };
}

function stubRouter() {
  const pushes: string[] = [];
  return {
    pushes,
    router: {
      push: (path: string) => {
        pushes.push(path);
        return Promise.resolve();
      },
      // Pick<Router,'push'> 只取这一个方法
    } as any,
  };
}

test('expanded：文档 / 文章页走右侧停靠，其他页走满窗', () => {
  const { app, calls, mode } = stubHost();
  const { router, pushes } = stubRouter();

  openAgentChat(router, app, { pageId: 'p1' }, 1440);
  assert.equal(mode(), 'dock');
  assert.deepEqual(calls, ['mode:dock', 'toggle:true']);

  const second = stubHost();
  openAgentChat(router, second.app, {}, 1440);
  assert.equal(second.mode(), 'full');
  assert.deepEqual(second.calls, ['mode:full', 'toggle:true']);
  assert.deepEqual(pushes, []);
});

test('compact / medium：不进抽屉，直接去 /agent（与底栏 Agent 同一页）', () => {
  for (const width of [390, 600, 839]) {
    const { app, calls } = stubHost();
    const { router, pushes } = stubRouter();
    openAgentChat(router, app, {}, width);
    assert.deepEqual(calls, ['minimize']);
    assert.deepEqual(pushes, ['/agent']);
  }
});
