import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRedactedError, redactSecrets, redactUnknown } from './redact.js';

test('redactSecrets：脱敏 Bearer、API Key、Engram 令牌、Cookie、JWT 与 URL 凭据且不破坏正常文本', () => {
  const raw = [
    'Authorization: Bearer sk-live-1234567890abcdef',
    'x-api-key: tvly-abcdef1234567890',
    'cookie: session=secret123; sid=abc',
    'URL https://alice:s3cr3t@api.example.com/v1?api_key=my_secret_key&q=Engram',
    'tokens: lwiki_0123456789abcdef lsync_fedcba9876543210',
    'jwt: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.signaturepart123456',
    'json: {"apiKey":"sk-ant-api03-1234567890abcdef","model":"deepseek-chat"}',
    '普通中文内容：[[客户总览]] 共 42 页，版本 1.5.28。',
  ].join('\n');

  const cleaned = redactSecrets(raw);
  assert.equal(cleaned.includes('sk-live-1234567890abcdef'), false);
  assert.equal(cleaned.includes('tvly-abcdef1234567890'), false);
  assert.equal(cleaned.includes('session=secret123'), false);
  assert.equal(cleaned.includes('alice:s3cr3t'), false);
  assert.equal(cleaned.includes('my_secret_key'), false);
  assert.equal(cleaned.includes('lwiki_0123456789abcdef'), false);
  assert.equal(cleaned.includes('lsync_fedcba9876543210'), false);
  assert.equal(cleaned.includes('signaturepart123456'), false);
  assert.equal(cleaned.includes('sk-ant-api03-1234567890abcdef'), false);

  assert.match(cleaned, /q=Engram/);
  assert.match(cleaned, /"model":"deepseek-chat"/);
  assert.match(cleaned, /普通中文内容：\[\[客户总览\]\] 共 42 页，版本 1\.5\.28。/);
});

test('redactUnknown 与 formatRedactedError：递归脱敏敏感键、省略大图 base64、安全处理循环引用', () => {
  const cyclic: Record<string, unknown> = {
    apiKey: 'sk-should-hide-1234567890',
    nested: {
      headers: {
        Authorization: 'Bearer super-secret-token',
        Cookie: 'sid=xyz',
        Accept: 'application/json',
      },
      dataBase64: 'A'.repeat(200),
      note: '请求 https://x.example?token=abc12345 失败',
    },
  };
  cyclic.self = cyclic;

  const redacted = redactUnknown(cyclic) as any;
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.nested.headers.Authorization, '[REDACTED]');
  assert.equal(redacted.nested.headers.Cookie, '[REDACTED]');
  assert.equal(redacted.nested.headers.Accept, 'application/json');
  assert.equal(redacted.nested.dataBase64, '[base64:200B]');
  assert.equal(redacted.nested.note.includes('abc12345'), false);
  assert.equal(redacted.self, '[Circular]');

  const errText = formatRedactedError(new Error('HTTP 401 with Bearer sk-1234567890abcdef'));
  assert.equal(errText.includes('sk-1234567890abcdef'), false);
  assert.match(errText, /\[REDACTED\]/);
});
