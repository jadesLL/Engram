import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// 测试由 node 内置类型擦除直接跑（web 包无额外测试框架），相对导入要带真实扩展名
import {
  BOTTOM_EPSILON_PX,
  distanceToBottom,
  isStuckToBottom,
  shouldShowJumpToBottom,
} from './chatScroll.ts';
import type { ScrollMetrics } from './chatScroll.ts';

/** 造一份滚动度量：默认 1000px 内容、400px 可视区（可滚动区间 600px），参数是已滚距离 */
function metrics(scrollTop: number, scrollHeight = 1000, clientHeight = 400): ScrollMetrics {
  return { scrollTop, scrollHeight, clientHeight };
}

test('贴底容差只吸收像素舍入，不再留几十像素的上滑盲区', () => {
  assert.ok(BOTTOM_EPSILON_PX > 0 && BOTTOM_EPSILON_PX <= 4);
});

test('distanceToBottom 就是 max(0, scrollHeight - scrollTop - clientHeight)', () => {
  assert.equal(distanceToBottom(metrics(0)), 600);
  assert.equal(distanceToBottom(metrics(123)), 477);
  assert.equal(distanceToBottom(metrics(600)), 0);
  assert.equal(distanceToBottom(metrics(0, 800, 800)), 0); // 内容正好一屏
});

test('短内容或几乎不可滚动：算贴底、不出按钮', () => {
  // 内容比可视区还短：本来就没有可滚的地方
  assert.equal(distanceToBottom(metrics(0, 380, 400)), 0);
  assert.equal(isStuckToBottom(metrics(0, 380, 400)), true);
  assert.equal(shouldShowJumpToBottom(metrics(0, 380, 400)), false);
  // 可滚动区间只有 1~2px（亚像素布局）：不算离底，不出按钮
  for (const scrollHeight of [401, 402]) {
    assert.equal(isStuckToBottom(metrics(0, scrollHeight, 400)), true);
    assert.equal(shouldShowJumpToBottom(metrics(0, scrollHeight, 400)), false);
  }
});

test('在最底部（含容差内）：继续跟随，不显示按钮', () => {
  assert.equal(isStuckToBottom(metrics(600)), true);
  assert.equal(shouldShowJumpToBottom(metrics(600)), false);
  assert.equal(isStuckToBottom(metrics(599)), true); // 离底 1px，仍在舍入容差内
  assert.equal(shouldShowJumpToBottom(metrics(599)), false);
  assert.equal(isStuckToBottom(metrics(598)), true); // 离底 2px，容差边界
  assert.equal(shouldShowJumpToBottom(metrics(598)), false);
});

test('只要离开底部，哪怕只上滑几像素也停止跟随并显示回底箭头（回归 64/96 阈值坑）', () => {
  // 旧的 64px 贴底盲区里，这几个位置都会被下一次流式增量拽回底部
  for (const distance of [3, 5, 16, 32, 63, 64, 70, 95, 96]) {
    const m = metrics(600 - distance);
    assert.equal(distanceToBottom(m), distance);
    assert.equal(isStuckToBottom(m), false, `离底 ${distance}px 不应再算贴底`);
    assert.equal(shouldShowJumpToBottom(m), true, `离底 ${distance}px 应立即出现回底按钮`);
  }
});

test('明显上翻到顶部：停止跟随，显示按钮；回到最底部立即恢复跟随', () => {
  const top = metrics(0);
  assert.equal(isStuckToBottom(top), false);
  assert.equal(shouldShowJumpToBottom(top), true);
  // 滚回最底部后自动恢复跟随、按钮收起
  const back = metrics(600);
  assert.equal(isStuckToBottom(back), true);
  assert.equal(shouldShowJumpToBottom(back), false);
});

test('负数与异常值归零：越界回弹、NaN、Infinity 都不会算出负距离', () => {
  assert.equal(distanceToBottom(metrics(900)), 0);
  assert.equal(isStuckToBottom(metrics(900)), true);
  assert.equal(shouldShowJumpToBottom(metrics(900)), false);
  const nanTop = metrics(Number.NaN);
  assert.equal(distanceToBottom(nanTop), 0);
  assert.equal(isStuckToBottom(nanTop), true);
  assert.equal(shouldShowJumpToBottom(nanTop), false);
  assert.equal(distanceToBottom(metrics(0, Number.POSITIVE_INFINITY, 400)), 0);
  assert.equal(isStuckToBottom(metrics(0, Number.POSITIVE_INFINITY, 400)), true);
  assert.equal(shouldShowJumpToBottom(metrics(0, Number.POSITIVE_INFINITY, 400)), false);
  assert.equal(distanceToBottom(metrics(0, -100, 400)), 0);
});

function sectionBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `ChatDrawer 缺少片段：${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `ChatDrawer 片段未闭合：${startMarker}`);
  return source.slice(start, end);
}

test('ChatDrawer 接线：滚轮/触屏上滑立即脱离跟随，未跟随时刷新按钮不重开跟随', () => {
  const drawer = readFileSync(new URL('../components/ChatDrawer.vue', import.meta.url), 'utf8');
  assert.match(drawer, /@wheel\.passive="onBodyWheel"/);
  assert.match(drawer, /@touchmove\.passive="onBodyTouchMove"/);

  const wheel = sectionBetween(drawer, 'function onBodyWheel(', '\n}\n');
  assert.match(wheel, /pauseFollowForUpwardInput\(\)/, '滚轮上滑必须立即暂停自动跟随');
  assert.doesNotMatch(wheel, /el\.scrollTop\s*=/, '滚轮上滑不能改写滚动位置');

  const touch = sectionBetween(drawer, 'function onBodyTouchMove(', '\n}\n');
  assert.match(touch, /pauseFollowForUpwardInput\(\)/, '触屏上滑必须立即暂停自动跟随');

  // 用户上滑暂停后，尾随落在底部附近的程序化滚动事件不能把跟随改回 true
  const pause = sectionBetween(drawer, 'function pauseFollowForUpwardInput(', '\n}\n');
  assert.match(pause, /markUserPausedFollow\(\)/);
  assert.match(pause, /resumeFollowIntent = false/);
  const apply = sectionBetween(drawer, 'function applyScrollState(', '\n}\n');
  assert.match(apply, /!followPausedByUser \|\| resumeFollowIntent \|\| resumedByDrag/);
  assert.doesNotMatch(apply, /isStuckToBottom\(/, '底部容差判断不能直接覆盖用户主动上翻的暂停锁');

  const reset = sectionBetween(drawer, 'function resetFollowState(', '\n}\n');
  assert.match(reset, /stickToBottom = true/);
  assert.match(reset, /followPausedByUser = false/);

  // 流式增量触发未跟随时：只刷新按钮显隐，不能把 stickToBottom 重新改成 true
  const auto = sectionBetween(drawer, 'async function scrollToBottom(', '\n}\n');
  const early = sectionBetween(auto, 'if (!force && (!stickToBottom || jumpingToBottom)) {', '\n  }');
  assert.match(early, /refreshJumpButton\(\)/);
  assert.doesNotMatch(early, /stickToBottom\s*=\s*true/);
  assert.doesNotMatch(early, /resetFollowState\(\)/);
  assert.doesNotMatch(early, /applyScrollState\(/);
});
