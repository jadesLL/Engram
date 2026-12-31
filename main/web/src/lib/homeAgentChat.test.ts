import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * AI 首页的对话出口护栏（2026-11-30）。
 *
 * 用户口径：AI 首页发出消息后出现的对话界面，跟左下角 ✨ 打开的内置 Agent 是同一个界面、
 * 共用一套逻辑；首页不再自己画对话顶栏。2026-11-30 起首页每次提问直接开新对话，
 * 右侧原来的「今天」栏也换成了 Agent 修改实时预览（见 agentWorkspace.test.ts）。
 * 同时 AI 首页的提问框要能选「本对话模型」，与聊天抽屉的模型下拉同一份会话级数据。
 *
 * 锁三件最容易在重构里丢的事：
 *   - HomeAi 发送后走 open-agent（不自己挂 ChatDrawer、不碰 ai-inline），且发送前新建会话；
 *   - 看板只转发事件，不再维护主列对话状态；
 *   - Home / EditorView 都从 lib/agentOpen 进同一个入口。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

const homeAi = readSrc('components/HomeAi.vue');
const board = readSrc('components/HomeBoard.vue');
const home = readSrc('views/Home.vue');
const editor = readSrc('views/EditorView.vue');

test('AI 首页发消息后打开内置 Agent，不再自己拼对话壳', () => {
  const sendBody = homeAi.match(/async function send\([\s\S]*?\n\}/)?.[0] || '';
  assert.ok(sendBody, 'HomeAi 的 send 函数不在了：护栏要跟着实现更新');
  assert.match(sendBody, /chat\.send\(/, 'send 没有把问题交给 chat store');
  assert.match(sendBody, /emit\('open-agent', \{ tab: 'history' \}\)/, 'send 没有打开内置 Agent 并停在历史对话');
  assert.ok(!sendBody.includes('app.toggleChat'), 'send 仍在直接操作抽屉（应走共享入口）');
  assert.doesNotMatch(homeAi, /<ChatDrawer\b/, 'HomeAi 又挂了一份 ChatDrawer：对话界面会有第二套');
  assert.doesNotMatch(homeAi, /ai-inline|inline-open|inline-close/, 'HomeAi 还留着主列对话壳的接线');
});

test('看板只转发 open-agent，不维护主列对话状态', () => {
  assert.match(board, /@open-agent="openAgent"/, 'HomeAi 的 open-agent 没有接到看板');
  assert.match(board, /\(e: 'open-agent', detail\?: AgentOpenDetail\): void/, '看板没有声明（并透传）open-agent 事件');
  assert.doesNotMatch(board, /aiInline|ai-inline|ai-home-inline/, '看板还留着主列对话状态/样式');
  assert.doesNotMatch(board, /registerBackHandler/, '主列对话的返回键接管没有撤掉');
});

test('Home 与 EditorView 共用 lib/agentOpen 的入口', () => {
  for (const [name, source] of [
    ['Home.vue', home],
    ['EditorView.vue', editor],
  ] as const) {
    assert.match(
      source,
      /import \{ openAgentChat \} from '\.\.\/lib\/agentOpen'/,
      `${name} 没有接共享的 openAgentChat`
    );
    assert.match(source, /openAgentChat\(router, app/, `${name} 没有调用 openAgentChat`);
  }
  assert.match(editor, /@open-agent="openAgentFromHome"/, 'EditorView 没有把看板的 open-agent 接到入口');
});

test('AI 首页提问框能选本对话模型，并与会话落库口径一致', () => {
  assert.match(homeAi, /<AppSelect\b/, '提问框没有模型下拉');
  assert.match(homeAi, /homeModelOptions/, '模型下拉没有接目录选项');
  assert.match(homeAi, /loadChatModels/, '模型目录没有按需加载');
  assert.match(homeAi, /chat\.setSessionModel\(/, '选模型没有写回当前会话');
  assert.match(
    homeAi,
    /await startNewConversation\(\)[\s\S]{0,200}chat\.send\(/,
    '首页提问没有先新建对话再发送'
  );
  assert.match(homeAi, /chat\.createSession\(/, '首页提问没有新建会话');
  // 与聊天抽屉同一份门禁：没有控制台能力位就不渲染死控件
  assert.match(homeAi, /capabilities\.value\.features\.agentConsole/, '模型下拉没有按能力位显隐');
});

test('AI 首页提问框能选本对话思考强度，未建会话时暂存进 pendingModel 并在首次提问落库', () => {
  assert.match(homeAi, /aria-label="本对话思考强度"/, '缺少思考强度下拉');
  assert.match(homeAi, /homeEffortOptions/, '强度下拉没有接当前模型支持档位');
  assert.match(homeAi, /chatEffortSelectOptions\(/, '强度下拉没有复用聊天抽屉的选项口径');
  assert.match(homeAi, /chatEffortSelectValue\(/, '下拉当前值没有区分「跟随默认」与显式覆盖');
  assert.match(homeAi, /chatModelEffortOverride\(/, '切换模型时没有按会话覆盖强度取舍');
  assert.match(homeAi, /async function onHomeEffortChange\(value: string\)/, '缺少强度切换处理函数');
  assert.match(homeAi, /pendingModel\.value = nextRoute/, '未建会话时选择的强度没有暂存');
  assert.match(homeAi, /reasoningEffort: nextEffort/, '切换强度没有写入会话路由');
  assert.match(homeAi, /已恢复跟随默认思考强度/, '缺少恢复跟随默认强度的提示');
  assert.match(homeAi, /watch\([\s\S]{0,80}modelPickerVisible[\s\S]{0,120}loadChatModels\(\)/, '显示强度控件前没有自动加载模型档位目录');
  assert.match(homeAi, /engram:agent-models-changed/, '设置页改默认模型/强度后首页没有收到刷新通知');
  assert.match(
    homeAi,
    /const route = pendingModel\.value;[\s\S]{0,80}const session = await chat\.createSession\(\);[\s\S]{0,120}await chat\.setSessionModel\(session\.id, route\)/,
    '新建会话前没有先捕获待写模型/思考强度（createSession 触发 watch 会清空 pendingModel）',
  );
});
