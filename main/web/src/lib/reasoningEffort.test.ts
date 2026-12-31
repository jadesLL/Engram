import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_OPTIONS,
  modelReasoningEffortsFromLevels,
  normalizeModelReasoningEfforts,
  normalizeReasoningEffort,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
} from './reasoningEffort.ts';

test('normalizeReasoningEffort：低/中/高及旧版别名映射，缺省和未知值回到中', () => {
  assert.equal(DEFAULT_REASONING_EFFORT, 'medium');
  assert.equal(normalizeReasoningEffort('low'), 'low');
  assert.equal(normalizeReasoningEffort('minimal'), 'low');
  assert.equal(normalizeReasoningEffort('medium'), 'medium');
  assert.equal(normalizeReasoningEffort('high'), 'high');
  assert.equal(normalizeReasoningEffort('xhigh'), 'high');
  assert.equal(normalizeReasoningEffort('max'), 'high');
  assert.equal(normalizeReasoningEffort(' XHIGH '), 'high');
  assert.equal(normalizeReasoningEffort(''), 'medium');
  assert.equal(normalizeReasoningEffort(null), 'medium');
  assert.equal(normalizeReasoningEffort('none'), 'medium');
  assert.equal(normalizeReasoningEffort('bogus'), 'medium');
});

test('REASONING_EFFORT_OPTIONS：固定提供低、中、高三档且默认档为高亮中的「中」', () => {
  assert.deepEqual(REASONING_EFFORT_OPTIONS.map((o) => o.value), ['low', 'medium', 'high']);
  assert.match(REASONING_EFFORT_OPTIONS[0].label, /^低/);
  assert.match(REASONING_EFFORT_OPTIONS[1].label, /^中.*默认/);
  assert.match(REASONING_EFFORT_OPTIONS[2].label, /^高/);
  assert.deepEqual(REASONING_EFFORT_LABELS, { low: '低', medium: '中', high: '高' });
});

test('模型思考强度支持集：兼容 DSH 对象 / ZCode 数组 / false，缺省与显式空集区分', () => {
  assert.equal(normalizeModelReasoningEfforts(undefined), undefined);
  assert.equal(normalizeModelReasoningEfforts(null), undefined);
  assert.deepEqual(normalizeModelReasoningEfforts(false), {});
  assert.deepEqual(normalizeModelReasoningEfforts([]), {});
  assert.deepEqual(normalizeModelReasoningEfforts(['high', 'low', 'bogus']), { low: 'low', high: 'high' });
  assert.deepEqual(normalizeModelReasoningEfforts({ minimal: 'low', high: 'max', off: null }), { low: 'low', high: 'high' });
  assert.deepEqual(normalizeModelReasoningEfforts('XHIGH'), { high: 'high' });
  assert.deepEqual(modelReasoningEffortsFromLevels(['high', 'low']), { low: 'low', high: 'high' });

  assert.deepEqual(supportedModelReasoningEfforts(undefined), ['low', 'medium', 'high']);
  assert.deepEqual(supportedModelReasoningEfforts(false), []);
  assert.deepEqual(supportedModelReasoningEfforts({ high: 'high' }), ['high']);
  assert.deepEqual(supportedModelReasoningEfforts(['low', 'high']), ['low', 'high']);
});

test('resolveModelReasoningEffort：按模型支持集回落', () => {
  assert.equal(resolveModelReasoningEffort(['low', 'medium', 'high'], 'medium'), 'medium');
  assert.equal(resolveModelReasoningEffort(['low', 'high'], 'medium'), 'low');
  assert.equal(resolveModelReasoningEffort(['high'], 'medium'), 'high');
  assert.equal(resolveModelReasoningEffort(['low', 'medium'], 'high'), 'medium');
  assert.equal(resolveModelReasoningEffort(['medium', 'high'], 'low'), 'medium');
  assert.equal(resolveModelReasoningEffort([], 'medium'), undefined);
});
