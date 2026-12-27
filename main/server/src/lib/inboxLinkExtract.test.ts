import test from 'node:test';
import assert from 'node:assert/strict';
import { extractInboxLink, extractInboxLinks } from './inboxLinkExtract.js';

test('纯 http/https 链接原样提取且 hasExtraText 为 false', () => {
  const res = extractInboxLinks('https://example.com/articles/123?ref=home');
  assert.equal(res.primary, 'https://example.com/articles/123?ref=home');
  assert.equal(res.hasExtraText, false);
  assert.deepEqual(res.links, [{ url: 'https://example.com/articles/123?ref=home', kind: 'web' }]);
});

test('抖音复制的带口令与标题文案自动提取短链并识别为 douyin', () => {
  const share = '4.87 复制打开抖音，看看【山野阿川的作品】今天分享一个超好用的工具 #知识管理 https://v.douyin.com/iRNBho6u/ 07/15 G@i.cA MJi:/';
  const res = extractInboxLinks(share);
  assert.equal(res.primary, 'https://v.douyin.com/iRNBho6u/');
  assert.equal(res.hasExtraText, true);
  assert.deepEqual(res.links, [{ url: 'https://v.douyin.com/iRNBho6u/', kind: 'douyin' }]);
});

test('B站分享文案（短链、完整视频链、夹带 BV 号）自动提取并识别为 bilibili', () => {
  const b23 = extractInboxLinks('【太震撼了！这个工具彻底改变工作流-哔哩哔哩】 https://b23.tv/AbCdEf1');
  assert.equal(b23.primary, 'https://b23.tv/AbCdEf1');
  assert.equal(b23.links[0].kind, 'bilibili');
  assert.equal(b23.hasExtraText, true);

  const full = extractInboxLinks('推荐视频：https://www.bilibili.com/video/BV1GJ411x7h7/?p=2&vd_source=abc 讲得很透彻');
  assert.equal(full.primary, 'https://www.bilibili.com/video/BV1GJ411x7h7/?p=2&vd_source=abc');
  assert.equal(full.links[0].kind, 'bilibili');
  assert.equal(full.hasExtraText, true);

  const bvInText = extractInboxLinks('看这个视频 BV1GJ411x7h7 太好用了');
  assert.equal(bvInText.primary, 'https://www.bilibili.com/video/BV1GJ411x7h7');
  assert.equal(bvInText.links[0].kind, 'bilibili');
  assert.equal(bvInText.hasExtraText, true);

  const bareBv = extractInboxLinks('BV1GJ411x7h7');
  assert.equal(bareBv.primary, 'https://www.bilibili.com/video/BV1GJ411x7h7');
  assert.equal(bareBv.hasExtraText, false);

  const bareAv = extractInboxLinks('av170001');
  assert.equal(bareAv.primary, 'https://www.bilibili.com/video/av170001');
  assert.equal(bareAv.hasExtraText, false);
});

test('小红书、知乎、微信公众号分享文案（含中文标点、紧贴中文、零宽字符）正确截断链接', () => {
  const xhs = '85 博主发布了一篇小红书笔记，快来看吧！ 😆 abc123 😆 http://xhslink.com/a/BcDeFgHiJk，复制本条信息，打开【小红书】App查看！';
  assert.equal(extractInboxLink(xhs)?.url, 'http://xhslink.com/a/BcDeFgHiJk');

  const zhihu = '《如何搭建个人知识库》https://zhuanlan.zhihu.com/p/123456789（分享自知乎）';
  assert.equal(extractInboxLink(zhihu)?.url, 'https://zhuanlan.zhihu.com/p/123456789');

  const gluedChinese = 'https://v.douyin.com/iRNBho6u/打开抖音观看';
  assert.equal(extractInboxLink(gluedChinese)?.url, 'https://v.douyin.com/iRNBho6u/');
  assert.equal(extractInboxLinks(gluedChinese).hasExtraText, true);

  const zeroWidth = '分享文章：\u200Bhttps://mp.weixin.qq.com/s/abcdef123\uFEFF 点击查看';
  assert.equal(extractInboxLink(zeroWidth)?.url, 'https://mp.weixin.qq.com/s/abcdef123');
});

test('Markdown 链接与英文括号能正确保留成对括号并剔除多余右括号和句末标点', () => {
  assert.equal(
    extractInboxLink('[架构文档](https://example.com/docs/intro_(v2))')?.url,
    'https://example.com/docs/intro_(v2)',
  );
  assert.equal(
    extractInboxLink('See (https://en.wikipedia.org/wiki/Foo_(bar)).')?.url,
    'https://en.wikipedia.org/wiki/Foo_(bar)',
  );
  assert.equal(
    extractInboxLink('参考 https://example.com/post/1, 见文末。')?.url,
    'https://example.com/post/1',
  );
});

test('多行分享文案与多链接文案：按顺序去重提取全部链接', () => {
  const multi = [
    '两篇好文章推荐：',
    '1. https://a.example.com/post-1',
    '2. https://b.example.com/post-2',
    '重复一次：https://a.example.com/post-1',
  ].join('\n');
  const res = extractInboxLinks(multi);
  assert.equal(res.hasExtraText, true);
  assert.equal(res.primary, 'https://a.example.com/post-1');
  assert.deepEqual(
    res.links.map((item) => item.url),
    ['https://a.example.com/post-1', 'https://b.example.com/post-2'],
  );
});

test('省略协议的常见域名和 www 链接可补全 https://，且不误伤版本号或抖音口令码', () => {
  assert.equal(
    extractInboxLink('看看这个 b23.tv/abc123 讲得很清楚')?.url,
    'https://b23.tv/abc123',
  );
  assert.equal(
    extractInboxLink('官网介绍 www.example.com/guide/start 值得收藏')?.url,
    'https://www.example.com/guide/start',
  );
  // 只有抖音乱码口令和版本号时，不能误提取
  assert.equal(extractInboxLink('4.87 复制打开抖音 07/15 G@i.cA MJi:/ v1.5.2'), null);
});

test('纯中文路径的裸 URL 仍能正常解析', () => {
  const res = extractInboxLinks('https://zh.wikipedia.org/wiki/知识库');
  assert.equal(res.primary, 'https://zh.wikipedia.org/wiki/%E7%9F%A5%E8%AF%86%E5%BA%93');
  assert.equal(res.hasExtraText, false);
});

test('非 http(s) 协议与无链接纯文本返回空结果', () => {
  for (const input of ['', '   ', '这里只有标题没有链接', 'file:///tmp/secret', 'javascript:alert(1)', 'ftp://example.com/a']) {
    const res = extractInboxLinks(input);
    assert.equal(res.primary, null, input);
    assert.equal(res.links.length, 0, input);
  }
});

test('回环/私网 http 地址仍会交给抓取器做 SSRF 校验（不在提取阶段吞掉 IPv6 方括号）', () => {
  assert.equal(extractInboxLink('http://127.0.0.1/')?.url, 'http://127.0.0.1/');
  assert.equal(extractInboxLink('http://[::1]/')?.url, 'http://[::1]/');
});
