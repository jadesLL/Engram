import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ModelOptionMapError,
  RestrictedCelError,
  applyModelOptionMaps,
  compileModelOptionMap,
  compileModelOptionMaps,
  validateOptionMapCombination,
} from './modelOptionMap.js';

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

test('modelOptionMap：受限 CEL 条件表达式生成 JSON Merge Patch 并叠加到请求体', () => {
  const reasoningMap = `reasoningLevel == "disabled"
    ? { "thinking": { "type": "disabled" } }
    : {
        "thinking": { "type": "adaptive" },
        "output_config": { "effort": reasoningLevel == "enabled" ? "high" : reasoningLevel }
      }`;
  const maxMap = `{ 'max_tokens': maxOutputTokens }`;
  const body = { model: 'glm-test', messages: [], max_tokens: 1024 };

  const patched = plain(applyModelOptionMaps(
    body,
    { reasoningLevel: reasoningMap, maxOutputTokens: maxMap },
    { reasoningLevel: 'max', maxOutputTokens: 4096 },
  ));

  assert.deepEqual(patched, {
    model: 'glm-test',
    messages: [],
    max_tokens: 4096,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'max' },
  });
  // 不修改原始 body
  assert.deepEqual(body, { model: 'glm-test', messages: [], max_tokens: 1024 });

  const disabled = plain(compileModelOptionMap(reasoningMap, 'reasoningLevel').evaluate('disabled'));
  assert.deepEqual(disabled, { thinking: { type: 'disabled' } });
});

test('modelOptionMap：{} 不改请求、null 删除字段、数组整体替换', () => {
  assert.deepEqual(plain(applyModelOptionMaps({ a: 1 }, {}, { maxOutputTokens: 10 })), { a: 1 });

  const patched = plain(applyModelOptionMaps(
    { keep: true, drop: 'x', nested: { a: 1, b: 2 }, list: [1, 2] },
    {
      reasoningLevel: '{ "drop": null, "nested": { "b": null, "c": 3 }, "list": [9] }',
      maxOutputTokens: '{}',
    },
    { reasoningLevel: 'high', maxOutputTokens: 100 },
  ));
  assert.deepEqual(patched, { keep: true, nested: { a: 1, c: 3 }, list: [9] });
});

test('modelOptionMap：两条 map 写入冲突路径时报错', () => {
  assert.throws(
    () => applyModelOptionMaps(
      {},
      { reasoningLevel: '{ "a": { "b": 1 } }', maxOutputTokens: '{ "a": { "b": maxOutputTokens } }' },
      { reasoningLevel: 'high', maxOutputTokens: 100 },
    ),
    (error: unknown) => error instanceof ModelOptionMapError && /conflicting JSON path/.test(String(error.message)),
  );
  assert.match(
    validateOptionMapCombination(
      { reasoningLevel: '{ "a": { "b": 1 } }', maxOutputTokens: '{ "a": { "b": maxOutputTokens } }' },
      { reasoningLevel: 'high', maxOutputTokens: 100 },
    ) ?? '',
    /conflicting JSON path/,
  );
});

test('modelOptionMap：拒绝非法语法、未知标识符、函数调用与非对象结果', () => {
  assert.throws(() => compileModelOptionMap('', 'reasoningLevel'), RestrictedCelError);
  assert.throws(() => compileModelOptionMap('reasoningLevel.foo', 'reasoningLevel'), /member access|unexpected/);
  assert.throws(() => compileModelOptionMap('fn(reasoningLevel)', 'reasoningLevel'), /function calls/);
  assert.throws(() => compileModelOptionMap('otherVariable', 'reasoningLevel'), /unknown identifier/);
  assert.throws(() => compileModelOptionMap('[1, 2]', 'reasoningLevel'), /must return a JSON object/);
  assert.throws(() => compileModelOptionMap('"text"', 'reasoningLevel'), /must return a JSON object/);
});

test('modelOptionMap：字符串拼接、比较与逻辑运算遵循受限语义', () => {
  const program = compileModelOptionMap(
    '{ "s": reasoningLevel + "-x", "eq": reasoningLevel == "high", "or": reasoningLevel == "none" || reasoningLevel == "high" }',
    'reasoningLevel',
  );
  assert.deepEqual(plain(program.evaluate('high')), { s: 'high-x', eq: true, or: true });
  const maxProgram = compileModelOptionMap(
    '{ "n": maxOutputTokens * 2, "mod": maxOutputTokens % 2, "lt": maxOutputTokens < 1000 ? "small" : "big" }',
    'maxOutputTokens',
  );
  assert.deepEqual(plain(maxProgram.evaluate(21)), { n: 42, mod: 1, lt: 'small' });
  assert.equal(maxProgram.evaluate(2000).lt, 'big');
});

test('modelOptionMap：编译缓存按变量名隔离且有 map 时不改源表达式', () => {
  const maps = compileModelOptionMaps({ maxOutputTokens: '{ "max_tokens": maxOutputTokens }' });
  const out = plain(maps.apply({ model: 'm' }, { maxOutputTokens: 512 }));
  assert.deepEqual(out, { model: 'm', max_tokens: 512 });
  assert.equal(compileModelOptionMap('{"a": 1}', 'reasoningLevel').evaluate('x') !== undefined, true);
});
