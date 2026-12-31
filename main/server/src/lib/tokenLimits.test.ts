import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_TOKEN_LIMIT,
  parseTokenLimit,
} from './tokenLimits.js';

test('parseTokenLimit：纯数字与 K / M 单位（大小写均可）换算为整数 token', () => {
  assert.equal(parseTokenLimit('128k'), 128_000);
  assert.equal(parseTokenLimit('128K'), 128_000);
  assert.equal(parseTokenLimit('1m'), 1_000_000);
  assert.equal(parseTokenLimit('1M'), 1_000_000);
  assert.equal(parseTokenLimit(' 1.5 M '), 1_500_000);
  assert.equal(parseTokenLimit('64 k'), 64_000);
  assert.equal(parseTokenLimit('16384'), 16_384);
  assert.equal(parseTokenLimit('0.5K'), 500);
  assert.equal(parseTokenLimit('abc'), undefined);
  assert.equal(parseTokenLimit('12KB'), undefined);
  assert.equal(parseTokenLimit(''), undefined);
  assert.equal(parseTokenLimit('0'), undefined);
  assert.equal(parseTokenLimit(-5), undefined);
  assert.equal(parseTokenLimit('11m'), 11_000_000);
});

test('Agent 默认上下文与最大输出预算：1M / 128K，且校验上限 10M', () => {
  assert.equal(DEFAULT_CONTEXT_WINDOW_TOKENS, 1_000_000);
  assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 128_000);
  assert.equal(MAX_TOKEN_LIMIT, 10_000_000);
});
