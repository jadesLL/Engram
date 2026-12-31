import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REASONING_EFFORT,
  effectiveReasoningEffort,
  modelReasoningEffortsFromEntries,
  normalizeModelReasoningEfforts,
  normalizeReasoningEffort,
  reasoningEffortLabel,
  reasoningEffortShortLabel,
  resolveModelReasoningEffort,
  supportedModelReasoningEfforts,
} from './reasoningEffort.ts';

test('normalizeReasoningEffort / effectiveReasoningEffort：保留自定义档位名，缺省或非法值回到中', () => {
  assert.equal(DEFAULT_REASONING_EFFORT, 'medium');
  assert.equal(normalizeReasoningEffort('low'), 'low');
  assert.equal(normalizeReasoningEffort('minimal'), 'minimal');
  assert.equal(normalizeReasoningEffort('high'), 'high');
  assert.equal(normalizeReasoningEffort('xhigh'), 'xhigh');
  assert.equal(normalizeReasoningEffort('max'), 'max');
  assert.equal(normalizeReasoningEffort(' XHIGH '), 'XHIGH');
  assert.equal(normalizeReasoningEffort('超强思考'), '超强思考');
  assert.equal(normalizeReasoningEffort(''), undefined);
  assert.equal(normalizeReasoningEffort(null), undefined);
  assert.equal(normalizeReasoningEffort('very high'), undefined);
  assert.equal(effectiveReasoningEffort(''), 'medium');
  assert.equal(effectiveReasoningEffort('none'), 'none');
  assert.equal(effectiveReasoningEffort('off'), 'off');
  assert.equal(effectiveReasoningEffort('bogus'), 'bogus');
});

test('reasoningEffortLabel：所有标准档位统一「中文（原始档位名）」，自定义名称原样显示', () => {
  assert.equal(reasoningEffortLabel('low'), '低（low）');
  assert.equal(reasoningEffortLabel('medium'), '中（medium）');
  assert.equal(reasoningEffortLabel('high'), '高（high）');
  assert.equal(reasoningEffortLabel('minimal'), '极低（minimal）');
  assert.equal(reasoningEffortLabel('xhigh'), '超高（xhigh）');
  assert.equal(reasoningEffortLabel('max'), '最高（max）');
  assert.equal(reasoningEffortLabel('off'), '关闭思考（off）');
  assert.equal(reasoningEffortLabel('超强思考'), '超强思考');
  assert.equal(reasoningEffortShortLabel('low'), '低');
  assert.equal(reasoningEffortShortLabel('medium'), '中');
  assert.equal(reasoningEffortShortLabel('high'), '高');
  assert.equal(reasoningEffortShortLabel('max'), '最高（max）');
  assert.equal(reasoningEffortShortLabel('超强思考'), '超强思考');
});

test('模型思考强度支持集：兼容 DSH 对象 / ZCode 数组 / false，保留任意名称、发送值与顺序', () => {
  assert.equal(normalizeModelReasoningEfforts(undefined), undefined);
  assert.equal(normalizeModelReasoningEfforts(null), undefined);
  assert.deepEqual(normalizeModelReasoningEfforts(false), {});
  assert.deepEqual(normalizeModelReasoningEfforts([]), {});
  assert.deepEqual(normalizeModelReasoningEfforts(['high', 'low']), { high: 'high', low: 'low' });
  assert.deepEqual(
    normalizeModelReasoningEfforts({ minimal: 'low', high: 'max', off: null }),
    { minimal: 'low', high: 'max', off: '' },
  );
  assert.deepEqual(normalizeModelReasoningEfforts('XHIGH'), { XHIGH: 'XHIGH' });
  assert.deepEqual(
    modelReasoningEffortsFromEntries([
      { level: ' 低 ', value: 'low' },
      { level: '最高', value: 'max' },
      { level: '关闭', value: '' },
      { level: '低', value: 'ignored-duplicate' },
      { level: 'bad key', value: 'x' },
    ]),
    { 低: 'low', 最高: 'max', 关闭: '' },
  );

  assert.deepEqual(supportedModelReasoningEfforts(undefined), ['low', 'medium', 'high']);
  assert.deepEqual(supportedModelReasoningEfforts(false), []);
  assert.deepEqual(supportedModelReasoningEfforts({ high: 'max' }), ['high']);
  assert.deepEqual(supportedModelReasoningEfforts(['high', 'low']), ['high', 'low']);
});

test('resolveModelReasoningEffort：按模型支持集回落，异名档位取模型第一档', () => {
  assert.equal(resolveModelReasoningEffort(['low', 'medium', 'high'], 'medium'), 'medium');
  assert.equal(resolveModelReasoningEffort(['low', 'high'], 'medium'), 'low');
  assert.equal(resolveModelReasoningEffort(['high'], 'medium'), 'high');
  assert.equal(resolveModelReasoningEffort(['low', 'medium'], 'high'), 'medium');
  assert.equal(resolveModelReasoningEffort(['medium', 'high'], 'low'), 'medium');
  assert.equal(resolveModelReasoningEffort([], 'medium'), undefined);
  assert.equal(resolveModelReasoningEffort(['low', 'high', 'max'], 'max'), 'max');
  assert.equal(resolveModelReasoningEffort(['低', '中', '高'], '高'), '高');
  assert.equal(resolveModelReasoningEffort(['低', '中', '高'], 'medium'), '低');
});
