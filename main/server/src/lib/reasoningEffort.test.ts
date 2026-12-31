import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REASONING_EFFORT,
  effectiveReasoningEffort,
  normalizeModelReasoningEfforts,
  normalizeReasoningEffort,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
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

test('normalizeModelReasoningEfforts：兼容 DSH 对象 / ZCode 数组 / false，并归一化别名与顺序', () => {
  assert.equal(normalizeModelReasoningEfforts(undefined), undefined, '未声明与明确清空要区分');
  assert.equal(normalizeModelReasoningEfforts(null), undefined);
  assert.deepEqual(normalizeModelReasoningEfforts(false), {}, 'DSH false 表示不支持任何档位');
  assert.deepEqual(normalizeModelReasoningEfforts({}), {});
  assert.deepEqual(normalizeModelReasoningEfforts([]), {});
  assert.deepEqual(normalizeModelReasoningEfforts(['low', 'high', 'bogus']), { low: 'low', high: 'high' });
  assert.deepEqual(normalizeModelReasoningEfforts(['high', 'low']), { low: 'low', high: 'high' }, '顺序固定为低→高且值归一为目标档');
  assert.deepEqual(
    normalizeModelReasoningEfforts({ minimal: 'low', high: 'max', off: null, bogus: 'x' }),
    { low: 'low', high: 'high' },
  );
  assert.deepEqual(
    normalizeModelReasoningEfforts({ medium: 'medium', low: 'low', high: 'high' }),
    { low: 'low', medium: 'medium', high: 'high' },
  );
  assert.deepEqual(normalizeModelReasoningEfforts('XHIGH'), { high: 'high' });
});

test('supportedModelReasoningEfforts：未声明默认全部，空集合为不支持', () => {
  assert.deepEqual(supportedModelReasoningEfforts(undefined), ['low', 'medium', 'high']);
  assert.deepEqual(supportedModelReasoningEfforts(false), []);
  assert.deepEqual(supportedModelReasoningEfforts({}), []);
  assert.deepEqual(supportedModelReasoningEfforts({ high: 'high' }), ['high']);
  assert.deepEqual(supportedModelReasoningEfforts(['low', 'high']), ['low', 'high']);
  assert.deepEqual(supportedModelReasoningEfforts({ xhigh: 'max', minimal: 'low' }), ['low', 'high']);
});

test('resolveModelReasoningEffort：按支持集回落（不超过期望的最高档，否则最低档），空支持集不发送', () => {
  assert.equal(resolveModelReasoningEffort(['low', 'medium', 'high'], 'medium'), 'medium');
  assert.equal(resolveModelReasoningEffort(['low', 'high'], 'medium'), 'low');
  assert.equal(resolveModelReasoningEffort(['high'], 'medium'), 'high');
  assert.equal(resolveModelReasoningEffort(['low', 'medium'], 'high'), 'medium');
  assert.equal(resolveModelReasoningEffort(['medium', 'high'], 'low'), 'medium');
  assert.equal(resolveModelReasoningEffort([], 'medium'), undefined);
  assert.equal(resolveModelReasoningEffort(['low', 'medium', 'high'], 'xhigh'), 'high');
});
