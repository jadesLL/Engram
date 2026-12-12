import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VOICE_FAB_DRAG_THRESHOLD,
  VOICE_FAB_EDGE_PAD,
  clampRawVoiceFabPosition,
  clampVoiceFabPosition,
  isVoiceFabDrag,
  voiceFabAreaVisible,
  voiceFabDragTransform,
} from './voiceFabDrag.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

const AREA = { width: 800, height: 600 };
const FAB = { width: 64, height: 40 };

test('落位在编辑区内原样保留', () => {
  assert.deepEqual(clampVoiceFabPosition({ left: 300, top: 240 }, AREA, FAB), { left: 300, top: 240 });
});

test('拖到外面会被收回编辑区内，四边都留出安全距离', () => {
  const topLeft = clampVoiceFabPosition({ left: -120, top: -80 }, AREA, FAB);
  assert.deepEqual(topLeft, { left: VOICE_FAB_EDGE_PAD, top: VOICE_FAB_EDGE_PAD });

  const bottomRight = clampVoiceFabPosition({ left: 5000, top: 5000 }, AREA, FAB);
  assert.deepEqual(bottomRight, {
    left: AREA.width - FAB.width - VOICE_FAB_EDGE_PAD,
    top: AREA.height - FAB.height - VOICE_FAB_EDGE_PAD,
  });
});

test('编辑区比按钮还小时贴左上，不出现负坐标', () => {
  const tiny = clampVoiceFabPosition({ left: 200, top: 200 }, { width: 30, height: 20 }, FAB);
  assert.deepEqual(tiny, { left: VOICE_FAB_EDGE_PAD, top: VOICE_FAB_EDGE_PAD });
});

test('落位按整数像素存，避免反复拖动累积小数', () => {
  assert.deepEqual(clampVoiceFabPosition({ left: 120.4, top: 88.6 }, AREA, FAB), { left: 120, top: 89 });
});

test('小于阈值的位移仍算点击，跨过阈值才算拖动', () => {
  assert.equal(isVoiceFabDrag(1, 2), false);
  assert.equal(isVoiceFabDrag(0, VOICE_FAB_DRAG_THRESHOLD - 0.1), false);
  assert.equal(isVoiceFabDrag(3, 3), true);
  assert.equal(isVoiceFabDrag(VOICE_FAB_DRAG_THRESHOLD, 0), true);
});

test('编辑区隐藏（阅读模式 / 切页过渡）时不算可见，不能拿 0 去收敛位置', () => {
  assert.equal(voiceFabAreaVisible({ width: 0, height: 0 }), false);
  assert.equal(voiceFabAreaVisible({ width: 800, height: 0 }), false);
  assert.equal(voiceFabAreaVisible({ width: 1, height: 1 }), true);
});

test('拖动中计算 translate3d 位移：保留小数顺滑度、贴边收敛并兼容未落位起点', () => {
  const origin = clampRawVoiceFabPosition({ left: 718.5, top: 514.25 }, AREA, FAB);
  assert.deepEqual(
    voiceFabDragTransform(origin, origin, -40.25, -20.5, AREA, FAB),
    { x: -40.25, y: -20.5 }
  );

  // 拖出边界时仍收敛在安全区内
  const maxLeft = AREA.width - FAB.width - VOICE_FAB_EDGE_PAD;
  assert.deepEqual(
    voiceFabDragTransform(origin, origin, 500, -900, AREA, FAB),
    { x: maxLeft - origin.left, y: VOICE_FAB_EDGE_PAD - origin.top }
  );

  // 初始编辑区很窄导致 layoutOrigin 超界时，相对 CSS 布局框补偿出正确偏移
  const tinyLayoutOrigin = { left: -12, top: 514 };
  const clampedOrigin = clampRawVoiceFabPosition(tinyLayoutOrigin, AREA, FAB);
  assert.deepEqual(
    voiceFabDragTransform(clampedOrigin, tinyLayoutOrigin, 10, 0, AREA, FAB),
    { x: clampedOrigin.left + 10 - tinyLayoutOrigin.left, y: 0 }
  );
});

test('MarkdownEditor 悬浮语音按钮拖动走 rAF + translate3d 并隔离 tooltip 与触屏手势', () => {
  const editor = fs.readFileSync(path.resolve(here, '..', 'components', 'MarkdownEditor.vue'), 'utf8');
  assert.match(editor, /requestAnimationFrame\(flushVoiceFabDragFrame\)/, '拖动更新未通过 rAF 合帧');
  assert.match(editor, /style\.transform\s*=\s*`translate3d\(\$\{offset\.x\}px, \$\{offset\.y\}px, 0\)`/, '拖动未使用 GPU translate3d');
  assert.match(editor, /hideTooltip\(voiceFabBtnEl\.value/, '按下/拖动未收起 tooltip，AppTooltip 会在每帧扫描 DOM');
  assert.match(editor, /if \(voiceFabDragging\.value\) return '';/, '拖动期间未屏蔽 tooltip');
  assert.match(editor, /\.voice-fab\s*\{[^}]*touch-action:\s*none;/, '触屏下 button 默认 touch-action: manipulation 会抢走拖动');
});
