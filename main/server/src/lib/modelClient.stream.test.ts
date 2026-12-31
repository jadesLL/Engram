import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ModelEmptyResponseError,
  ModelOutputTruncatedError,
  streamText,
} from './modelClient.js';

/**
 * 流式补全的线协议解析（2026-12，就地 AI 实时写入）。
 *
 * 锁住：
 *  1) 三种线协议（openai-completions / anthropic-messages / openai-responses）的正文增量；
 *  2) reasoning / 思考帧不进正文；
 *  3) 输出上限与中途断线都按 `ModelOutputTruncatedError` 带部分正文收尾（编辑器保留已写出的字）；
 *  4) 网关不支持流式（400 / 回普通 JSON）时退回一次性补全，不把功能打崩。
 */

const CONFIG = {
  apiKey: 'test-key',
  baseUrl: 'https://gateway.test/v1',
  model: 'test-model',
  api: 'openai-completions',
};

function sseResponse(frames: string[], contentType = 'text/event-stream; charset=utf-8'): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': contentType } });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function frame(data: unknown, event?: string): string {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
}

test('openai-completions：逐段回调正文，忽略 reasoning 帧', async () => {
  const deltas: string[] = [];
  const result = await streamText([{ role: 'user', content: '写一段' }], {
    config: CONFIG,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      assert.equal(body.stream, true, '没有打开流式');
      return sseResponse([
        frame({ choices: [{ delta: { reasoning_content: '思考中…' } }] }),
        frame({ choices: [{ delta: { content: '第一句。' } }] }),
        frame({ choices: [{ delta: { content: '第二句。' }, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]);
    },
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.text, '第一句。第二句。');
  assert.deepEqual(deltas, ['第一句。', '第二句。']);
});

test('anthropic-messages：只取 text_delta，message_delta 截断按上限处理', async () => {
  const deltas: string[] = [];
  const result = await streamText([{ role: 'user', content: '改写' }], {
    config: { ...CONFIG, api: 'anthropic-messages' },
    fetchImpl: async () => sseResponse([
      frame({ type: 'message_start', message: { model: 'claude-test' } }, 'message_start'),
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想想' } }, 'content_block_delta'),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '改好了' } }, 'content_block_delta'),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, 'message_delta'),
      frame({ type: 'message_stop' }, 'message_stop'),
    ]),
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.text, '改好了');
  assert.deepEqual(deltas, ['改好了']);

  await assert.rejects(
    () => streamText([{ role: 'user', content: '改写' }], {
      config: { ...CONFIG, api: 'anthropic-messages' },
      fetchImpl: async () => sseResponse([
        frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半截' } }, 'content_block_delta'),
        frame({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, 'message_delta'),
      ]),
    }),
    (error: any) => error instanceof ModelOutputTruncatedError && error.partial === '半截',
  );
});

test('openai-responses：output_text.delta 拼正文，incomplete 视为截断', async () => {
  const deltas: string[] = [];
  const result = await streamText([{ role: 'user', content: '写' }], {
    config: { ...CONFIG, api: 'openai-responses' },
    fetchImpl: async () => sseResponse([
      frame({ type: 'response.created', response: { status: 'in_progress' } }, 'response.created'),
      frame({ type: 'response.output_text.delta', delta: '甲' }, 'response.output_text.delta'),
      frame({ type: 'response.output_text.delta', delta: '乙' }, 'response.output_text.delta'),
      frame({ type: 'response.completed', response: { status: 'completed' } }, 'response.completed'),
    ]),
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.text, '甲乙');
  assert.deepEqual(deltas, ['甲', '乙']);

  await assert.rejects(
    () => streamText([{ role: 'user', content: '写' }], {
      config: { ...CONFIG, api: 'openai-responses' },
      fetchImpl: async () => sseResponse([
        frame({ type: 'response.output_text.delta', delta: '甲' }, 'response.output_text.delta'),
        frame({ type: 'response.incomplete', response: { status: 'incomplete' } }, 'response.incomplete'),
      ]),
    }),
    (error: any) => error instanceof ModelOutputTruncatedError && error.partial === '甲',
  );
});

test('上游流式报错但已有正文：按截断保留部分内容', async () => {
  await assert.rejects(
    () => streamText([{ role: 'user', content: '写' }], {
      config: CONFIG,
      fetchImpl: async () => sseResponse([
        frame({ choices: [{ delta: { content: '已经写了一半' } }] }),
        frame({ type: 'error', error: { message: '连接被重置' } }),
      ]),
    }),
    (error: any) => error instanceof ModelOutputTruncatedError && /连接被重置/.test(error.message) && error.partial === '已经写了一半',
  );
});

test('网关回普通 JSON：一次性取回正文并回调一次', async () => {
  const deltas: string[] = [];
  const result = await streamText([{ role: 'user', content: '写' }], {
    config: CONFIG,
    fetchImpl: async () => jsonResponse({
      choices: [{ message: { content: '普通回包' }, finish_reason: 'stop' }],
    }),
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.text, '普通回包');
  assert.deepEqual(deltas, ['普通回包']);
});

test('网关拒绝流式参数：退回一次性补全', async () => {
  let calls = 0;
  const result = await streamText([{ role: 'user', content: '写' }], {
    config: CONFIG,
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(JSON.parse(String(init?.body || '{}')).stream, true);
        return jsonResponse({ error: 'stream is not supported' }, 400);
      }
      assert.equal(JSON.parse(String(init?.body || '{}')).stream, false);
      return jsonResponse({ choices: [{ message: { content: '回退成功' } }] });
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.text, '回退成功');
});

test('空输出与空事件流都有明确错误', async () => {
  await assert.rejects(
    () => streamText([{ role: 'user', content: '写' }], {
      config: CONFIG,
      fetchImpl: async () => sseResponse([
        frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]),
    }),
    ModelEmptyResponseError,
  );
});

test('三种线协议按需回调思考增量，且不混入正文', async () => {
  // openai-completions
  const oaText: string[] = [];
  const oaReason: string[] = [];
  const r1 = await streamText([{ role: 'user', content: '分析' }], {
    config: CONFIG,
    fetchImpl: async () => sseResponse([
      frame({ choices: [{ delta: { reasoning_content: '先看表头' } }] }),
      frame({ choices: [{ delta: { reasoning: '，再核对数字' } }] }),
      frame({ choices: [{ delta: { content: '| 指标 | 数值 |' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]),
    onDelta: (t) => oaText.push(t),
    onReasoningDelta: (t) => oaReason.push(t),
  });
  assert.equal(r1.text, '| 指标 | 数值 |');
  assert.deepEqual(oaText, ['| 指标 | 数值 |']);
  assert.deepEqual(oaReason, ['先看表头', '，再核对数字']);

  // anthropic-messages
  const claudeReason: string[] = [];
  const r2 = await streamText([{ role: 'user', content: '分析' }], {
    config: { ...CONFIG, api: 'anthropic-messages' },
    fetchImpl: async () => sseResponse([
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '分段整理' } }, 'content_block_delta'),
      frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '正文' } }, 'content_block_delta'),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, 'message_delta'),
    ]),
    onReasoningDelta: (t) => claudeReason.push(t),
  });
  assert.equal(r2.text, '正文');
  assert.deepEqual(claudeReason, ['分段整理']);

  // openai-responses
  const respReason: string[] = [];
  const r3 = await streamText([{ role: 'user', content: '分析' }], {
    config: { ...CONFIG, api: 'openai-responses' },
    fetchImpl: async () => sseResponse([
      frame({ type: 'response.reasoning_summary_text.delta', delta: '核对日期' }, 'response.reasoning_summary_text.delta'),
      frame({ type: 'response.output_text.delta', delta: '结论' }, 'response.output_text.delta'),
      frame({ type: 'response.completed', response: { status: 'completed' } }, 'response.completed'),
    ]),
    onReasoningDelta: (t) => respReason.push(t),
  });
  assert.equal(r3.text, '结论');
  assert.deepEqual(respReason, ['核对日期']);
});

test('流式请求遇到 max_tokens 超限错误时自动降到 8192 重试流式', async () => {
  const sentMaxTokens: number[] = [];
  const deltas: string[] = [];
  const result = await streamText([{ role: 'user', content: '转换' }], {
    config: CONFIG,
    maxTokens: 32_768,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sentMaxTokens.push(body.max_tokens);
      if (sentMaxTokens.length === 1) {
        return jsonResponse({ error: { message: 'max_tokens exceeds maximum allowed (8192)' } }, 400);
      }
      return sseResponse([
        frame({ choices: [{ delta: { content: '重试成功' }, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]);
    },
    onDelta: (t) => deltas.push(t),
  });
  assert.deepEqual(sentMaxTokens, [32_768, 8192]);
  assert.equal(result.text, '重试成功');
  assert.deepEqual(deltas, ['重试成功']);
});

test('固定温度模型：400 invalid temperature 时去掉 temperature 重试流式请求', async () => {
  const deltas: string[] = [];
  const bodies: any[] = [];
  const result = await streamText([{ role: 'user', content: '写一段' }], {
    config: { ...CONFIG, model: 'custom-m' },
    temperature: 0.2,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (bodies.length === 1) {
        return jsonResponse({ error: { message: 'invalid temperature: only 1 is allowed for this model', type: 'invalid_request_error' } }, 400);
      }
      return sseResponse([
        frame({ choices: [{ delta: { content: '可以写' } }] }),
        frame({ choices: [{ delta: { content: '。' }, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]);
    },
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.text, '可以写。');
  assert.deepEqual(deltas, ['可以写', '。']);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].temperature, 0.2);
  assert.equal('temperature' in bodies[1], false);
});
