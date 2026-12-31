import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_OPTIONS,
  normalizeReasoningEffort,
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
});
