import test from 'node:test';
import assert from 'node:assert/strict';
import {
  releasesUrl,
  parseReleasesResponse,
  compareSemverDesc,
} from './giteaRelease.js';

test('releasesUrl 拼接列表地址并限制 limit 范围', () => {
  assert.equal(
    releasesUrl('https://gitea.xxx.com/', 'example/Engram'),
    'https://gitea.xxx.com/api/v1/repos/example/Engram/releases?limit=40',
  );
  assert.match(releasesUrl('https://gitea.xxx.com', 'a/b', 999), /limit=100$/);
  assert.match(releasesUrl('https://gitea.xxx.com', 'a/b', 0), /limit=1$/);
});

test('parseReleasesResponse 解析版本号/日期/标题，按语义版本倒序并标记预发布', () => {
  const body = JSON.stringify([
    {
      tag_name: 'v1.5.9',
      name: '稳定版 1.5.9',
      body: '- 修复问题',
      published_at: '2026-11-01T10:00:00Z',
      prerelease: false,
      draft: false,
    },
    {
      tag_name: 'v1.10.0',
      name: '新版本 1.10.0',
      body: '- 新功能',
      published_at: '2026-12-20T10:00:00Z',
      prerelease: true,
      draft: false,
    },
    {
      tag_name: 'v1.5.10',
      name: '',
      created_at: '2026-11-10T10:00:00Z',
      draft: false,
    },
    { tag_name: 'draft-release', body: 'no version' },
  ]);
  const list = parseReleasesResponse(200, body);
  assert.equal(list.length, 3);
  // 语义版本倒序：1.10.0 > 1.5.10 > 1.5.9
  assert.deepEqual(list.map((v) => v.version), ['1.10.0', '1.5.10', '1.5.9']);
  assert.deepEqual(list.map((v) => v.imageTag), ['1.10.0', '1.5.10', '1.5.9']);
  assert.equal(list[0].prerelease, true);
  assert.equal(list[1].publishedAt, '2026-11-10T10:00:00Z');
});

test('parseReleasesResponse 404 返回空数组，非 2xx 抛可读错误', () => {
  assert.deepEqual(parseReleasesResponse(404, '{}'), []);
  assert.throws(() => parseReleasesResponse(403, JSON.stringify({ message: 'forbidden' })), /仓库 API 403: forbidden/);
  assert.throws(() => parseReleasesResponse(200, 'not json'), /合法 JSON/);
});

test('compareSemverDesc 10 大于 9 而非字符串比较', () => {
  assert.ok(compareSemverDesc('1.10.0', '1.9.0') < 0);
  assert.ok(compareSemverDesc('1.9.0', '1.10.0') > 0);
  assert.equal(compareSemverDesc('1.5.8', 'v1.5.8'), 0);
});
