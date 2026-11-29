import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 首页「主界面直转对话」的接线护栏（2026-11-29）。
 *
 * 用户口径：在 AI 首页问答框里输入后，像 Claude 一样直接在主页面上变成对话界面，
 * 不再打开右侧抽屉。实现上对话仍复用 ChatDrawer（嵌入形态），首页只负责把主列切过去；
 * 这里锁住三件最容易在后续重构里丢的事：
 *   - send 不再调用 app.toggleChat(true)；
 *   - 对话态确实挂的是 ChatDrawer 的 embedded 形态；
 *   - 看板给内嵌对话让出整屏高度，并接管安卓返回键（先收会话列表再退出对话）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

const homeAi = readSrc('components/HomeAi.vue');
const board = readSrc('components/HomeBoard.vue');

test('AI 首页发送后主列转对话，不再打开右侧抽屉', () => {
  const sendBody = homeAi.match(/async function send\([\s\S]*?\n\}/)?.[0] || '';
  assert.ok(sendBody, 'HomeAi 的 send 函数不在了：护栏要跟着实现更新');
  assert.ok(!sendBody.includes('app.toggleChat(true)'), 'send 仍在打开右侧抽屉');
  assert.match(sendBody, /openInline\(content\)/, 'send 没有把主列切成对话');
  assert.match(
    homeAi,
    /<ChatDrawer ref="inlineDrawer" embedded/,
    '对话态没有复用 ChatDrawer 的嵌入形态：转录/流式/停止会变成第二套实现',
  );
  assert.match(homeAi, /emit\('inline-open'\)/, 'HomeAi 没有把对话态交给看板（高度让位会缺席）');
});

test('看板为内嵌对话让出整屏高度，并接管返回键', () => {
  assert.match(board, /'ai-inline': aiInline/, 'board 没挂 ai-inline 类');
  assert.match(
    board,
    /\.board\.ai-inline \.board-inner \{[\s\S]*?height: 100%/,
    'board-inner 没让出整屏高度：对话输入区会掉到页面下方',
  );
  assert.match(
    board,
    /registerBackHandler\([\s\S]*?sessionPanelOpen[\s\S]*?closeInline\(\)/,
    '返回键没有先收会话列表再退出对话',
  );
  assert.match(
    board,
    /<HomeAi[\s\S]{0,900}?@inline-open="openInline"/,
    'HomeAi 的 inline-open 没有接到看板',
  );
});
