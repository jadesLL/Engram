import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_OFFICIAL_INPUT_MODALITIES,
  MODEL_INPUT_MODALITIES,
  inferVideoSupport,
  normalizeInputModalities,
} from './modelCapabilities.js';

/**
 * 输入能力（模态）是「模型支持图片 / 视频」的唯一判定依据：
 * 只认 text / image / video，去重、过滤脏值；空/非法一律退回 fallback，避免把空能力写进配置。
 */

test('暴露 text / image / video 三种输入能力', () => {
  assert.deepEqual([...MODEL_INPUT_MODALITIES], ['text', 'image', 'video']);
  assert.deepEqual(DEFAULT_OFFICIAL_INPUT_MODALITIES, ['text', 'image']);
});

test('合法数组保留首次出现顺序并去重', () => {
  assert.deepEqual(normalizeInputModalities(['text', 'image'], ['text']), ['text', 'image']);
  assert.deepEqual(normalizeInputModalities(['image'], ['text']), ['image']);
  assert.deepEqual(normalizeInputModalities(['image', 'text', 'image'], ['text']), ['image', 'text']);
  assert.deepEqual(normalizeInputModalities([' text '], ['image']), ['text']);
});

test('过滤未知类型与非字符串', () => {
  assert.deepEqual(normalizeInputModalities(['text', 'audio', 'video'], []), ['text', 'video']);
  assert.deepEqual(normalizeInputModalities(['text', null, 1, {}, 'IMAGE'], []), ['text']);
});

test('inferVideoSupport：仅按已知多模态视频模型名兜底推断', () => {
  assert.equal(inferVideoSupport('qwen3.8-omni-flash'), true);
  assert.equal(inferVideoSupport('gemini-2.5-pro'), true);
  assert.equal(inferVideoSupport('qwen2.5-vl-72b'), true);
  assert.equal(inferVideoSupport('deepseek-chat'), false);
  assert.equal(inferVideoSupport('gpt-4.1'), false);
});

test('非数组 / 空数组 / 全部非法时退回 fallback', () => {
  assert.deepEqual(normalizeInputModalities(undefined, ['text']), ['text']);
  assert.deepEqual(normalizeInputModalities(null, ['text']), ['text']);
  assert.deepEqual(normalizeInputModalities('image', ['text']), ['text']);
  assert.deepEqual(normalizeInputModalities([], ['text']), ['text']);
  assert.deepEqual(normalizeInputModalities(['audio'], ['text']), ['text']);
});

test('返回新数组：改结果不会污染 fallback', () => {
  const fallback = ['text'];
  const empty = normalizeInputModalities([], fallback);
  assert.notEqual(empty, fallback);
  empty.push('image');
  assert.deepEqual(fallback, ['text']);

  const kept = normalizeInputModalities(['image'], fallback);
  kept.push('text');
  assert.deepEqual(fallback, ['text']);
});
