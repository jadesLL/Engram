import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_FAB_DRAG_THRESHOLD,
  VOICE_FAB_EDGE_PAD,
  clampVoiceFabPosition,
  isVoiceFabDrag,
  voiceFabAreaVisible,
} from './voiceFabDrag.ts';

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
