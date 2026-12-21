import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-inbox-config-'));
process.env.DATA_DIR = temp;

let db: any;
let getInboxDistillConfig: typeof import('./inboxConfig.js').getInboxDistillConfig;
let setInboxDistillConfig: typeof import('./inboxConfig.js').setInboxDistillConfig;
let applyInboxDistillConfigInput: typeof import('./inboxConfig.js').applyInboxDistillConfigInput;
let resolveModelRouteConfig: typeof import('./inboxConfig.js').resolveModelRouteConfig;
let inboxEditorCandidates: typeof import('./inboxConfig.js').inboxEditorCandidates;

const dshHome = path.join(temp, 'dsh');

function seedDshModels(): void {
  const patch = path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(
    patch,
    [
      '- id: agent-default-model',
      '  config:',
      '    provider: deepseek-official',
      '    model: deepseek-flash',
      '- id: llm-deepseek',
      '  config:',
      '    apiKeyEnv: DEEPSEEK_API_KEY',
      '    models:',
      '    - id: deepseek-flash',
      '    - id: deepseek-reasoner',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      anthropic-gw:',
      '        displayName: Claude 网关',
      '        api: anthropic-messages',
      '        baseURL: https://claude.example/v1',
      '        apiKeyEnv: ANTHROPIC_GW_API_KEY',
      '        models:',
      '        - id: claude-sonnet-4',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dshHome, '.credentials.yaml'),
    [
      'refs:',
      '  {',
      "    DEEPSEEK_API_KEY: 'sk-ds-test',",
      "    ANTHROPIC_GW_API_KEY: 'sk-claude-test',",
      '  }',
    ].join('\n'),
    'utf8',
  );
}

before(async () => {
  const dbMod = await import('./db.js');
  db = dbMod.db;
  dbMod.migrate();
  ({
    getInboxDistillConfig,
    setInboxDistillConfig,
    applyInboxDistillConfigInput,
    resolveModelRouteConfig,
    inboxEditorCandidates,
  } = await import('./inboxConfig.js'));
});

after(() => {
  try { db?.close(); } catch { /* closed */ }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('默认配置：跟随控制台默认模型，B站字幕优先', () => {
  assert.deepEqual(getInboxDistillConfig(), {
    modelRoute: null,
    bilibiliStrategy: 'subtitle-first',
  });
});

test('保存与解析：独立模型路由和 B站画面优先策略可正常读写并归一化非法值', () => {
  const { changed, next } = applyInboxDistillConfigInput({
    modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' },
    bilibiliStrategy: 'video-first',
  });
  assert.equal(changed, true);
  assert.deepEqual(next, {
    modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' },
    bilibiliStrategy: 'video-first',
  });
  assert.deepEqual(getInboxDistillConfig(), next);

  // 清空 modelRoute 回到跟随默认模型
  setInboxDistillConfig({ modelRoute: null });
  assert.equal(getInboxDistillConfig().modelRoute, null);
  assert.equal(getInboxDistillConfig().bilibiliStrategy, 'video-first');
});

test('inboxEditorCandidates：配置的独立提炼模型排在控制台默认模型之前，并正确解析凭据', () => {
  seedDshModels();
  const custom = resolveModelRouteConfig({ provider: 'anthropic-gw', model: 'claude-sonnet-4' }, { home: dshHome, env: {} });
  assert.equal(custom?.model, 'claude-sonnet-4');
  assert.equal(custom?.api, 'anthropic-messages');
  assert.equal(custom?.apiKey, 'sk-claude-test');

  setInboxDistillConfig({ modelRoute: { provider: 'anthropic-gw', model: 'claude-sonnet-4' } });
  const chain = inboxEditorCandidates({ home: dshHome, env: {}, fallback: {} });
  assert.equal(chain.length, 2);
  assert.equal(chain[0].label, '收集箱提炼模型');
  assert.equal(chain[0].config.model, 'claude-sonnet-4');
  assert.equal(chain[1].label, '控制台默认模型');
  assert.equal(chain[1].config.model, 'deepseek-flash');

  // 独立模型失效（提供商不存在）时静默回退到控制台默认模型
  setInboxDistillConfig({ modelRoute: { provider: 'missing-provider', model: 'x' } });
  const fallbackChain = inboxEditorCandidates({ home: dshHome, env: {}, fallback: {} });
  assert.equal(fallbackChain.length, 1);
  assert.equal(fallbackChain[0].config.model, 'deepseek-flash');
});
