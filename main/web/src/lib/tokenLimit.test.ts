import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  formatTokenLimit,
  parseTokenLimit,
  tokenLimitError,
} from './tokenLimit.ts';

test('parseTokenLimit：纯数字与 K / M 单位（大小写均可）换算为整数 token', () => {
  assert.equal(parseTokenLimit('128k'), 128_000);
  assert.equal(parseTokenLimit('128K'), 128_000);
  assert.equal(parseTokenLimit('1m'), 1_000_000);
  assert.equal(parseTokenLimit('1M'), 1_000_000);
  assert.equal(parseTokenLimit(' 1.5 M '), 1_500_000);
  assert.equal(parseTokenLimit('64 k'), 64_000);
  assert.equal(parseTokenLimit('16384'), 16_384);
  assert.equal(parseTokenLimit('0.5K'), 500);
  assert.equal(parseTokenLimit('1.5K'), 1_500);
  assert.equal(parseTokenLimit('abc'), null);
  assert.equal(parseTokenLimit('12Q'), null);
  assert.equal(parseTokenLimit('12KB'), null);
  assert.equal(parseTokenLimit(''), null);
  assert.equal(parseTokenLimit('0'), null);
  assert.equal(parseTokenLimit('-5'), null);
});

test('formatTokenLimit：常见预算回显为 1M / 128K，非整千值保持原数字', () => {
  assert.equal(formatTokenLimit(DEFAULT_CONTEXT_WINDOW_TOKENS), '1M');
  assert.equal(formatTokenLimit(DEFAULT_MAX_OUTPUT_TOKENS), '128K');
  assert.equal(formatTokenLimit(256_000), '256K');
  assert.equal(formatTokenLimit(1_500_000), '1.5M');
  assert.equal(formatTokenLimit(16_384), '16384');
  assert.equal(formatTokenLimit(0), '');
  assert.equal(formatTokenLimit('1m'), '1M');
  assert.equal(formatTokenLimit('not-a-number'), '');
});

test('tokenLimitError：空串按调用方语义放行，0 可按模型级默认放行，非法值与越界值给中文原因', () => {
  assert.equal(tokenLimitError('128k'), '');
  assert.equal(tokenLimitError('', {}), '');
  assert.equal(tokenLimitError('0', { allowZeroAsEmpty: true }), '');
  assert.match(tokenLimitError('0', {}), /格式无效/);
  assert.match(tokenLimitError('12KB'), /格式无效/);
  assert.equal(tokenLimitError('16K', { min: 16_000, max: 2_000_000 }), '');
  assert.match(tokenLimitError('8K', { min: 16_000, max: 2_000_000 }), /超出范围/);
  assert.match(tokenLimitError('3M', { min: 16_000, max: 2_000_000 }), /超出范围/);
  assert.match(tokenLimitError('11M'), /超出范围/);
});
