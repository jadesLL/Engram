import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('nativeRuntime：输出被 max_tokens 截断且本轮无工具调用时自动续写，最多 3 次', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-native-runtime-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmp;
  let dbMod: typeof import('../lib/db.js') | null = null;
  try {
    dbMod = await import('../lib/db.js');
    dbMod.migrate();
    const { getNativeModelsConfig, saveNativeModelsConfig } = await import('./nativeConfig.js');
    const cfg = getNativeModelsConfig();
    saveNativeModelsConfig({
      ...cfg,
      providers: {
        ...cfg.providers,
        mock: {
          displayName: 'Mock',
          api: 'openai-completions',
          baseURL: 'https://mock.local/v1',
          apiKeyEnv: 'MOCK_API_KEY',
          models: [{ id: 'mock-model', name: 'mock-model', contextWindow: 128000, input: ['text'] }],
          sync: false,
        },
      },
      keys: { ...cfg.keys, MOCK_API_KEY: 'sk-mock' },
      default: { provider: 'mock', model: 'mock-model' },
    });
    const { startAgentTurn } = await import('./nativeRuntime.js');

    const calls: any[] = [];
    const events: any[] = [];
    const transcript: any[] = [];
    let callIndex = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push(JSON.parse(String(init?.body || '{}')));
      callIndex += 1;
      if (callIndex === 1) {
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"前半段"},"finish_reason":"length"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"后半段"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    };

    const turn = startAgentTurn({
      key: 'test-output-continuation',
      systemPrompt: 'SYS',
      userContent: '写一篇长文',
      fetchImpl,
      retryBaseDelayMs: 1,
      onEvent: (event) => events.push(event),
      onTranscript: (messages) => {
        transcript.length = 0;
        transcript.push(...messages);
      },
    });
    const outcome = await turn.done;

    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(calls.length, 2, '截断且无工具调用时应自动发起一次续写');
    const secondMessages = calls[1].messages || [];
    assert.ok(
      secondMessages.some((m: any) => m.role === 'assistant' && String(m.content).includes('前半段')),
      '续写请求应保留上一段被截断的助手正文',
    );
    assert.ok(
      secondMessages.some((m: any) => m.role === 'user' && String(m.content).includes('Output token limit hit')),
      '续写请求应带上合成续写指令',
    );
    const streamed = events.filter((e) => e.kind === 'text-delta').map((e) => e.text).join('');
    assert.equal(streamed, '前半段后半段');
    assert.ok(
      transcript.some((m: any) => m.role === 'user' && String(m.content).includes('Output token limit hit')),
      '转写应保留续写指令，供下一轮原样回放',
    );
    assert.ok(events.some((e) => e.kind === 'status' && /自动续写/.test(e.text)));

    // 一直截断时最多续写 3 次（初始 1 + 3 次续写 = 4 次请求），之后保留当前内容收口
    const alwaysCalls: any[] = [];
    const alwaysLengthFetch: typeof fetch = async (_url, init) => {
      alwaysCalls.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"length"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    };
    const cappedTurn = startAgentTurn({
      key: 'test-output-continuation-cap',
      systemPrompt: 'SYS',
      userContent: '继续写',
      fetchImpl: alwaysLengthFetch,
      retryBaseDelayMs: 1,
      onEvent: () => {},
    });
    const cappedOutcome = await cappedTurn.done;
    assert.equal(cappedOutcome.ok, true, cappedOutcome.error);
    assert.equal(alwaysCalls.length, 4, '初始 1 次 + 最多 3 次自动续写');
    const continuationCount = alwaysCalls
      .slice(1)
      .filter((body) => (body.messages || []).some((m: any) => m.role === 'user' && String(m.content).includes('Output token limit hit')))
      .length;
    assert.equal(continuationCount, 3);
  } finally {
    try { dbMod?.db.close(); } catch { /* ignore */ }
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
