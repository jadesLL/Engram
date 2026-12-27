import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractInboxLink,
  extractInboxLinks,
  inboxLinkKindLabel,
  normalizePastedLinkText,
  splicePastedLinkText,
} from './inboxLink.ts';

test('各平台带标题/文案的分享内容可自动识别并筛选出纯链接', () => {
  const douyin = extractInboxLinks(
    '4.87 复制打开抖音，看看【山野阿川的作品】今天分享工具 https://v.douyin.com/iRNBho6u/ 07/15 G@i.cA',
  );
  assert.equal(douyin.primary, 'https://v.douyin.com/iRNBho6u/');
  assert.equal(douyin.hasExtraText, true);
  assert.equal(douyin.links[0].kind, 'douyin');
  assert.equal(inboxLinkKindLabel(douyin.links[0].kind), '抖音');

  const bili = extractInboxLinks('【深度解析-哔哩哔哩】 https://b23.tv/AbCdEf1');
  assert.equal(bili.primary, 'https://b23.tv/AbCdEf1');
  assert.equal(bili.hasExtraText, true);
  assert.equal(bili.links[0].kind, 'bilibili');
  assert.equal(inboxLinkKindLabel(bili.links[0].kind), 'B站');

  const xhs = extractInboxLinks(
    '85 博主发布了笔记 😆 http://xhslink.com/a/BcDeFgHiJk，复制本条信息，打开【小红书】App查看！',
  );
  assert.equal(xhs.primary, 'http://xhslink.com/a/BcDeFgHiJk');
  assert.equal(xhs.hasExtraText, true);
  assert.equal(inboxLinkKindLabel(xhs.links[0].kind), '网页');

  const zhihu = extractInboxLinks('《如何搭建知识库》https://zhuanlan.zhihu.com/p/123456789（分享自知乎）');
  assert.equal(zhihu.primary, 'https://zhuanlan.zhihu.com/p/123456789');
  assert.equal(zhihu.hasExtraText, true);
});

test('纯链接不触发多余文案提示；多链接按顺序去重返回', () => {
  const bare = extractInboxLinks('https://mp.weixin.qq.com/s/abc123');
  assert.equal(bare.primary, 'https://mp.weixin.qq.com/s/abc123');
  assert.equal(bare.hasExtraText, false);

  const multi = extractInboxLinks('第一篇 https://a.example.com/1 第二篇 https://b.example.com/2 重复 https://a.example.com/1');
  assert.equal(multi.hasExtraText, true);
  assert.deepEqual(
    multi.links.map((item) => item.url),
    ['https://a.example.com/1', 'https://b.example.com/2'],
  );
});

test('单行粘贴多行文本时把换行转成空格，避免下一行粘到 URL 末尾', () => {
  const multiline = '推荐看这个抖音视频\nhttps://v.douyin.com/iRNBho6u/\n07/15 G@i.cA';
  const normalized = normalizePastedLinkText(multiline);
  assert.equal(normalized, '推荐看这个抖音视频 https://v.douyin.com/iRNBho6u/ 07/15 G@i.cA');
  assert.equal(extractInboxLink(normalized)?.url, 'https://v.douyin.com/iRNBho6u/');

  const spliced = splicePastedLinkText('前缀  后缀', '第一行\r\nhttps://example.com/a\n第二行', 3, 3);
  assert.equal(spliced, '前缀 第一行 https://example.com/a 第二行 后缀');
});

test('无有效链接或非法协议返回空结果', () => {
  assert.equal(extractInboxLink('只有标题没有链接'), null);
  assert.equal(extractInboxLink('javascript:alert(1)'), null);
  assert.equal(extractInboxLink('file:///C:/secret.txt'), null);
});
