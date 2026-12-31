import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REASONING_EFFORT,
  effectiveReasoningEffort,
  normalizeReasoningEffort,
} from './reasoningEffort.js';

test('normalizeReasoningEffort：low / medium / high 与旧版别名归一化', () => {
  assert.equal(normalizeReasoningEffort('low'), 'low');
  assert.equal(normalizeReasoningEffort('minimal'), 'low');
  assert.equal(normalizeReasoningEffort('medium'), 'medium');
  assert.equal(normalizeReasoningEffort('high'), 'high');
  assert.equal(normalizeReasoningEffort('xhigh'), 'high');
  assert.equal(normalizeReasoningEffort('max'), 'high');
  assert.equal(normalizeReasoningEffort(' XHIGH '), 'high');
  assert.equal(normalizeReasoningEffort('bogus'), undefined);
  assert.equal(normalizeReasoningEffort(''), undefined);
  assert.equal(normalizeReasoningEffort(undefined), undefined);
});

test('effectiveReasoningEffort：未配置或非法值默认中，旧版关闭值也回到默认中', () => {
  assert.equal(DEFAULT_REASONING_EFFORT, 'medium');
  assert.equal(effectiveReasoningEffort(undefined), 'medium');
  assert.equal(effectiveReasoningEffort(null), 'medium');
  assert.equal(effectiveReasoningEffort('none'), 'medium');
  assert.equal(effectiveReasoningEffort('off'), 'medium');
  assert.equal(effectiveReasoningEffort('bogus'), 'medium');
  assert.equal(effectiveReasoningEffort('low'), 'low');
  assert.equal(effectiveReasoningEffort('high'), 'high');
});
