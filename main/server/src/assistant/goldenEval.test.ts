import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 8 场景金标准端到端回归评测入口（WP-3.2）：
 * 全程离线、零外网依赖，覆盖检索写页门禁、只读并行+写屏障保序、只读拦截、
 * 429/503 重试、400 溢出压缩、跨协议多工具带图+签名、Zod+SSRF 防护、ask_user 并发与无人值守隔离。
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-golden-eval-'));
process.env.DATA_DIR = temp;

let db: any;
let evalMod: typeof import('./goldenEval.js');

before(async () => {
  const dbMod = await import('../lib/db.js');
  db = dbMod.db;
  dbMod.migrate();
  evalMod = await import('./goldenEval.js');
});

after(() => {
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('Engram Native Agent 8 场景金标准评测全量通过（得分 100）', async () => {
  const traceDir = path.join(temp, 'agent', 'traces');
  const report = await evalMod.runGoldenEvalSuite({ traceDir });
  const summary = evalMod.formatGoldenEvalReport(report);

  assert.equal(report.total, 8, summary);
  assert.equal(report.passed, 8, summary);
  assert.equal(report.failed, 0, summary);
  assert.equal(report.score, 100, summary);
  assert.match(summary, /8\/8 passed \(score=100/);

  const expectedIds = [
    'kb-search-cited-write',
    'parallel-read-write-barrier',
    'readonly-write-interception',
    'transient-retry-recovery',
    'context-overflow-auto-compaction',
    'multitool-images-cross-protocol',
    'zod-validation-and-ssrf-guard',
    'ask-user-bound-and-unattended',
  ];
  assert.deepEqual(report.scenarios.map((s) => s.id), expectedIds);
  for (const s of report.scenarios) {
    assert.equal(s.passed, true, `场景 ${s.id} 失败：\n${summary}`);
    assert.ok(s.checks.length >= 3, `场景 ${s.id} 至少应包含 3 项校验断言`);
  }
});
