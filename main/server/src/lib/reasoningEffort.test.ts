import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REASONING_EFFORT,
  effectiveReasoningEffort,
  modelReasoningEffortValue,
  normalizeModelReasoningEfforts,
  normalizeReasoningEffort,
  resolveModelReasoningEffort,
  resolveModelReasoningEffortChoice,
  supportedModelReasoningEfforts,
} from './reasoningEffort.js';

test('normalizeReasoningEffort：保留任意合法档位名，不再把 xhigh / max 合并成 high', () => {
  assert.equal(normalizeReasoningEffort('low'), 'low');
  assert.equal(normalizeReasoningEffort('minimal'), 'minimal');
  assert.equal(normalizeReasoningEffort('medium'), 'medium');
  assert.equal(normalizeReasoningEffort('high'), 'high');
  assert.equal(normalizeReasoningEffort('xhigh'), 'xhigh');
  assert.equal(normalizeReasoningEffort('max'), 'max');
  assert.equal(normalizeReasoningEffort(' XHIGH '), 'XHIGH');
  assert.equal(normalizeReasoningEffort('超强思考'), '超强思考');
  assert.equal(normalizeReasoningEffort('very_high-2'), 'very_high-2');
  assert.equal(normalizeReasoningEffort('off'), 'off');
  assert.equal(normalizeReasoningEffort('very high'), undefined, '不支持空格');
  assert.equal(normalizeReasoningEffort('bad:key'), undefined, '不支持冒号');
  assert.equal(normalizeReasoningEffort(''), undefined);
  assert.equal(normalizeReasoningEffort(undefined), undefined);
  assert.equal(normalizeReasoningEffort('x'.repeat(41)), undefined, '档位名最长 40 字符');
});

test('effectiveReasoningEffort：未配置或非法值默认中，其余保留原始档位名', () => {
  assert.equal(DEFAULT_REASONING_EFFORT, 'medium');
  assert.equal(effectiveReasoningEffort(undefined), 'medium');
  assert.equal(effectiveReasoningEffort(null), 'medium');
  assert.equal(effectiveReasoningEffort('bad key'), 'medium');
  assert.equal(effectiveReasoningEffort('none'), 'none');
  assert.equal(effectiveReasoningEffort('off'), 'off');
  assert.equal(effectiveReasoningEffort('bogus'), 'bogus');
  assert.equal(effectiveReasoningEffort('low'), 'low');
  assert.equal(effectiveReasoningEffort('max'), 'max');
});

test('normalizeModelReasoningEfforts：保留任意档位名、发送值与声明顺序，兼容 DSH / ZCode 输入', () => {
  assert.equal(normalizeModelReasoningEfforts(undefined), undefined, '未声明与明确清空要区分');
  assert.equal(normalizeModelReasoningEfforts(null), undefined);
  assert.deepEqual(normalizeModelReasoningEfforts(false), {}, 'DSH false 表示不支持任何档位');
  assert.deepEqual(normalizeModelReasoningEfforts({}), {});
  assert.deepEqual(normalizeModelReasoningEfforts([]), {});
  assert.deepEqual(
    normalizeModelReasoningEfforts(['high', 'low', 'bogus']),
    { high: 'high', low: 'low', bogus: 'bogus' },
    'ZCode 风格数组保留顺序，值默认同名',
  );
  assert.deepEqual(
    normalizeModelReasoningEfforts({ minimal: 'low', high: 'max', off: null, '深度思考': 8192 }),
    { minimal: 'low', high: 'max', off: '', '深度思考': '8192' },
    'DSH 对象保留 key 与发送值，off 空值表示不发送',
  );
  assert.deepEqual(
    normalizeModelReasoningEfforts({ medium: 'medium', low: 'low', high: 'high' }),
    { medium: 'medium', low: 'low', high: 'high' },
    '不重排声明顺序',
  );
  assert.deepEqual(normalizeModelReasoningEfforts('XHIGH'), { XHIGH: 'XHIGH' });
  assert.deepEqual(
    normalizeModelReasoningEfforts({ good: 'max', 'bad key': 'x', empty: undefined, badValue: { nested: true } }),
    { good: 'max', empty: '' },
  );
});

test('supportedModelReasoningEfforts：未声明默认全部，显式支持集保持声明顺序', () => {
  assert.deepEqual(supportedModelReasoningEfforts(undefined), ['low', 'medium', 'high']);
  assert.deepEqual(supportedModelReasoningEfforts(false), []);
  assert.deepEqual(supportedModelReasoningEfforts({}), []);
  assert.deepEqual(supportedModelReasoningEfforts({ high: 'high' }), ['high']);
  assert.deepEqual(supportedModelReasoningEfforts(['high', 'low']), ['high', 'low']);
  assert.deepEqual(supportedModelReasoningEfforts({ xhigh: 'max', minimal: 'low' }), ['xhigh', 'minimal']);
});

test('modelReasoningEffortValue / resolveModelReasoningEffortChoice：返回选中的档位名与真实发送值', () => {
  assert.equal(modelReasoningEffortValue({ high: 'max' }, 'high'), 'max');
  assert.equal(modelReasoningEffortValue({ off: '' }, 'off'), '', '显式空发送值不能和未匹配混淆');
  assert.equal(modelReasoningEffortValue({ high: 'max' }, 'low'), undefined);
  assert.equal(modelReasoningEffortValue(undefined, 'medium'), 'medium');
  assert.deepEqual(resolveModelReasoningEffortChoice({ high: 'max' }, 'medium'), { level: 'high', value: 'max' });
  assert.deepEqual(resolveModelReasoningEffortChoice({ '最小': 'low', '最大': 'max' }, '最大'), { level: '最大', value: 'max' });
  assert.deepEqual(resolveModelReasoningEffortChoice({ '最小': 'low', '最大': 'max' }, 'medium'), { level: '最小', value: 'low' });
  assert.deepEqual(resolveModelReasoningEffortChoice({ off: '' }, 'off'), { level: 'off', value: '' });
  assert.equal(resolveModelReasoningEffortChoice(false, 'medium'), undefined);
});

test('resolveModelReasoningEffort：按支持集回落（不超过期望的最高档，否则最低档），空支持集不发送', () => {
  assert.equal(resolveModelReasoningEffort(['low', 'medium', 'high'], 'medium'), 'medium');
  assert.equal(resolveModelReasoningEffort(['low', 'high'], 'medium'), 'low');
  assert.equal(resolveModelReasoningEffort(['high'], 'medium'), 'high');
  assert.equal(resolveModelReasoningEffort(['low', 'medium'], 'high'), 'medium');
  assert.equal(resolveModelReasoningEffort(['medium', 'high'], 'low'), 'medium');
  assert.equal(resolveModelReasoningEffort([], 'medium'), undefined);
  assert.equal(resolveModelReasoningEffort(['low', 'medium', 'high'], 'xhigh'), 'high');
  assert.equal(resolveModelReasoningEffort(['low', 'high', 'max'], 'max'), 'max');
  assert.equal(resolveModelReasoningEffort(['低', '中', '高'], '高'), '高');
  assert.equal(resolveModelReasoningEffort(['低', '中', '高'], 'medium'), '低', '异名档位无同键时取第一档');
  assert.equal(resolveModelReasoningEffort(['低', '中', '高'], undefined), '低');
});
