import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTraceRecorder,
  listTraceFiles,
  pruneTraceFiles,
  readTraceFile,
  tracePreview,
  type AgentTraceEvent,
} from './traceLog.js';

test('traceLog：关闭时不建目录不写盘，但内存观察者仍可订阅事件', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-trace-off-')), 'traces');
  const observed: AgentTraceEvent[] = [];
  const recorder = createTraceRecorder({
    sessionId: 's-off',
    runId: 'r-off',
    diskEnabled: false,
    traceDir: dir,
    onEvent: (ev) => observed.push(ev),
  });

  recorder.record({
    kind: 'llm_retry',
    step: 1,
    attempt: 1,
    maxRetries: 3,
    delayMs: 500,
    code: 'rate_limit',
    reason: 'Bearer sk-should-never-leak-123456',
  });

  assert.equal(fs.existsSync(dir), false, '关闭磁盘开关时不得创建 traces 目录');
  assert.equal(observed.length, 1);
  assert.equal(observed[0].kind, 'llm_retry');
  if (observed[0].kind === 'llm_retry') {
    assert.equal(observed[0].reason.includes('sk-should-never-leak-123456'), false);
  }
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('traceLog：开启时落盘脱敏 JSONL、支持大小滚动与过期清理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-trace-on-'));
  const dir = path.join(root, 'traces');
  fs.mkdirSync(dir, { recursive: true });

  // 预埋一份 30 天前的过期日志，验证首写自动清理
  const oldFile = path.join(dir, '2026-11-01.jsonl');
  fs.writeFileSync(oldFile, '{"kind":"run_end"}\n', 'utf8');

  const fixedNow = new Date('2026-12-31T12:00:00.000Z');
  const recorder = createTraceRecorder({
    sessionId: 's-1',
    runId: 'r-1',
    diskEnabled: true,
    traceDir: dir,
    maxFileBytes: 1024,
    retentionDays: 14,
    now: () => fixedNow,
  });

  for (let i = 0; i < 6; i += 1) {
    recorder.record({
      kind: 'tool_call',
      step: 1,
      callId: `call_${i}`,
      name: 'web_fetch',
      parallelSafe: true,
      durationMs: 12,
      ok: true,
      argsPreview: tracePreview(`{"url":"https://user:pw@example.com?api_key=sk-secret-value-${i}1234567890"}`),
      resultPreview: tracePreview(`Authorization: Bearer lwiki_abcdef0123456789 ${'内容'.repeat(160)}`),
      imageCount: 0,
    });
  }

  assert.equal(fs.existsSync(oldFile), false, '过期轨迹文件应自动清理');
  const files = listTraceFiles(dir);
  assert.ok(files.length >= 2, `触发 1KB 阈值后应滚动生成多个分片，实际 ${files.length}`);

  const allRaw = files.map((f) => fs.readFileSync(f.path, 'utf8')).join('\n');
  assert.equal(allRaw.includes('sk-secret-value'), false, 'API Key 绝不可落盘');
  assert.equal(allRaw.includes('user:pw@'), false, 'URL 凭据绝不可落盘');
  assert.equal(allRaw.includes('lwiki_abcdef0123456789'), false, 'Engram 令牌绝不可落盘');

  const allEvents = files.flatMap((f) => readTraceFile(f.path));
  assert.equal(allEvents.length, 6);
  assert.equal(allEvents.every((ev) => ev.kind === 'tool_call' && ev.sessionId === 's-1'), true);

  // maxFiles 裁剪校验
  const removed = pruneTraceFiles(dir, { retentionDays: 30, maxFiles: 1, now: fixedNow });
  assert.ok(removed >= 1);
  assert.equal(listTraceFiles(dir).length, 1);

  fs.rmSync(root, { recursive: true, force: true });
});
