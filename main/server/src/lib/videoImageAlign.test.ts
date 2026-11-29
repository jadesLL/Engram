import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtractedFrame } from './videoFrames.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-image-align-'));
process.env.DATA_DIR = temp;

let mod: typeof import('./videoImageAlign.js');

before(async () => {
  mod = await import('./videoImageAlign.js');
});

after(() => {
  try {
    fs.rmSync(temp, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响断言 */
  }
});

test('buildCandidateTimes：前后扩窗口、含原时间点、按顺序去重', () => {
  assert.deepEqual(mod.buildCandidateTimes(52, 300, 9, 3), [43, 46, 49, 52, 55, 58, 61]);
  assert.deepEqual(mod.buildCandidateTimes(2, 0, 9, 3), [2, 5, 8, 11]);
  assert.deepEqual(mod.buildCandidateTimes(298, 300, 9, 3), [289, 292, 295, 298]);
});

test('buildSectionCandidateTimes：按笔记时间点把候选扩到下一节，覆盖小节后半段', () => {
  const notes = [0, 28, 36, 52, 130, 198, 242, 279, 305];
  const intro = mod.buildSectionCandidateTimes(0, 300, notes);
  assert.ok(intro.includes(28), '00:00 所在的节要能看到 00:28 的直线尺画面');
  assert.ok(intro.every((value) => value >= 0 && value <= 30));

  const direction = mod.buildSectionCandidateTimes(198, 300, notes);
  assert.ok(direction.includes(242), '方向小节要覆盖到 04:02（A/B 线圈/齿轮）');
  assert.ok(direction.some((value) => value > 210 && value < 242), '中间要有候选帧，不能只取两端');

  const chip = mod.buildSectionCandidateTimes(279, 300, notes);
  assert.ok(chip.includes(299), '片尾不能超过 duration-1');
});

test('buildSectionCandidateTimes：没有笔记时间点时退回固定窗口', () => {
  assert.deepEqual(mod.buildSectionCandidateTimes(52, 300, []), [43, 46, 49, 52, 55, 58, 61]);
});

test('paragraphBeforePlaceholder：取占位前最近一段正文，跳过标题和图片', () => {
  const article = [
    '# 标题',
    '',
    '第一段：发射线圈通交流电。',
    '',
    '## 原理',
    '',
    '第二段：金属片遮住一半，输出 V1 − V2。',
    '',
    '![图](frame:01:17)',
  ].join('\n');
  const start = article.indexOf('![图]');
  assert.equal(mod.paragraphBeforePlaceholder(article, start), '第二段：金属片遮住一半，输出 V1 − V2。');
});

test('paragraphBeforePlaceholder：占位紧跟标题时继续往前找正文', () => {
  const article = [
    '第一段：两个接收线圈翻转交叉连接。',
    '',
    '## 下一节',
    '',
    '![图](frame:00:52)',
  ].join('\n');
  const start = article.indexOf('![图]');
  assert.match(mod.paragraphBeforePlaceholder(article, start), /两个接收线圈翻转交叉连接/);
});

test('sectionParagraphs：返回占位所在小节的正文段落，带原文位置', () => {
  const article = [
    '# 标题',
    '',
    '导语。',
    '',
    '## 原理',
    '',
    '第一段：发射线圈。',
    '',
    '第二段：金属片遮住一半，输出 V1 − V2。',
    '',
    '![图](frame:01:17)',
    '',
    '第三段：金属片移动，电压变化。',
    '',
    '## 下一节',
    '',
    '别的小节。',
  ].join('\n');
  const start = article.indexOf('![图]');
  const paragraphs = mod.sectionParagraphs(article, start);
  assert.deepEqual(paragraphs.map((paragraph) => paragraph.text), [
    '第一段：发射线圈。',
    '第二段：金属片遮住一半，输出 V1 − V2。',
    '第三段：金属片移动，电压变化。',
  ]);
  for (const paragraph of paragraphs) {
    assert.equal(article.slice(paragraph.start, paragraph.end), paragraph.text);
  }
});

test('parsePlacementChoice：同时读段落号与候选号', () => {
  assert.deepEqual(mod.parsePlacementChoice('2,3', 3, 6), { paragraph: 2, candidate: 3 });
  assert.deepEqual(mod.parsePlacementChoice('段落 2 候选 3', 3, 6), { paragraph: 2, candidate: 3 });
  assert.deepEqual(mod.parsePlacementChoice('候选 3 段落 2', 3, 6), { paragraph: 2, candidate: 3 });
  assert.deepEqual(mod.parsePlacementChoice('2，3', 3, 6), { paragraph: 2, candidate: 3 });
  assert.deepEqual(mod.parsePlacementChoice('第2段，第3张', 3, 6), { paragraph: 2, candidate: 3 });
  assert.deepEqual(mod.parsePlacementChoice('段落 2；候选 3', 3, 6), { paragraph: 2, candidate: 3 });
  assert.deepEqual(mod.parsePlacementChoice('0,0', 3, 6), { paragraph: 0, candidate: 0 });
  assert.deepEqual(mod.parsePlacementChoice('都不匹配', 3, 6), { paragraph: 0, candidate: 0 });
  assert.equal(mod.parsePlacementChoice('2', 3, 6), null);
  assert.equal(mod.parsePlacementChoice('9,2', 3, 6), null);
});

test('buildPlacementParts：段落编号 + 图注 + 候选帧', () => {
  const parts = mod.buildPlacementParts(
    [
      { start: 0, end: 10, text: '第一段。' },
      { start: 20, end: 30, text: '第二段。' },
    ],
    '图注',
    [
      { seconds: 43, base64: 'AAA' },
      { seconds: 46, base64: 'BBB' },
    ]
  );
  const text = (parts[0] as any).text as string;
  assert.match(text, /段落 1：第一段。/);
  assert.match(text, /段落 2：第二段。/);
  assert.match(text, /图注/);
  assert.match(text, /段落号,候选号/);
  assert.equal(parts.filter((part) => part.type === 'image_url').length, 2);
});

test('placeFrameImages：图片移动到目标段落之后，原占位删除', () => {
  const article = [
    '# 标题',
    '',
    '第一段：输出 V1 − V2。',
    '',
    '第二段：电压曲线。',
    '',
    '![线圈](frame:00:52)',
    '',
    '第三段：收尾。',
  ].join('\n');
  const placeholders = mod.sectionParagraphs(article, article.indexOf('![图'));
  // 直接构造决策：图片应插到第一段后，而不是小节末尾
  const frame = {
    start: article.indexOf('![线圈]'),
    end: article.indexOf('![线圈]') + '![线圈](frame:00:52)'.length,
    alt: '线圈',
    timestamp: '00:52',
    seconds: 52,
  };
  const result = mod.placeFrameImages(article, [
    { placeholder: frame, url: '/media/id/frame-01-56.jpg', target: placeholders[0] },
  ]);
  const imageAt = result.indexOf('![线圈](/media/id/frame-01-56.jpg)');
  const secondAt = result.indexOf('第二段');
  assert.ok(imageAt >= 0);
  assert.ok(imageAt < secondAt, '图应插在第一段后，第二段前');
  assert.equal(result.includes('frame:00:52'), false);
});

test('parseAlignmentChoice：只认候选编号，0/都不匹配表示删图', () => {
  assert.equal(mod.parseAlignmentChoice('2', 7), 2);
  assert.equal(mod.parseAlignmentChoice('候选 3。', 7), 3);
  assert.equal(mod.parseAlignmentChoice('候选 2（00:46）', 7), 2);
  assert.equal(mod.parseAlignmentChoice('时间点是 43 秒，候选 2 最匹配', 7), 2);
  assert.equal(mod.parseAlignmentChoice('０', 7), 0);
  assert.equal(mod.parseAlignmentChoice('都不匹配', 7), 0);
  assert.equal(mod.parseAlignmentChoice('没有合适的', 7), 0);
  assert.equal(mod.parseAlignmentChoice('9', 7), null);
  assert.equal(mod.parseAlignmentChoice('abc', 7), null);
});

test('buildAlignmentParts：段落 + 图注 + 每张候选带编号与 image_url', () => {
  const parts = mod.buildAlignmentParts('段落文字', '图注', [
    { seconds: 43, base64: 'AAA' },
    { seconds: 46, base64: 'BBB' },
  ]);
  assert.equal(parts[0].type, 'text');
  assert.match((parts[0] as any).text, /段落文字/);
  assert.match((parts[0] as any).text, /图注/);
  const images = parts.filter((part) => part.type === 'image_url');
  assert.equal(images.length, 2);
  assert.match((images[0] as any).image_url.url, /^data:image\/jpeg;base64,AAA$/);
  assert.match((images[1] as any).image_url.url, /^data:image\/jpeg;base64,BBB$/);
});

test('alignAndReplaceFrames：模型选中候选 2 时用第二张替换', async () => {
  const article = '# 标题\n\n段落一。\n\n![线圈](frame:00:52)';
  const extracted: ExtractedFrame[] = [];
  const result = await mod.alignAndReplaceFrames({
    article,
    video: { path: 'video.mp4', durationSec: 300, mime: 'video/mp4' },
    ffmpegPath: 'ffmpeg',
    extract: async (_ffmpeg, _video, times, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      const frames: ExtractedFrame[] = [];
      times.forEach((seconds, index) => {
        const file = path.join(destDir, `frame-${index}.jpg`);
        fs.writeFileSync(file, 'fake-' + seconds);
        frames.push({ seconds, path: file, bytes: 5 });
      });
      extracted.push(...frames);
      return frames;
    },
    choose: async () => '1,2',
    saveFrame: (frame) => `/media/id/frame-${frame.seconds}.jpg`,
  });
  assert.equal(result.count, 1);
  assert.equal(result.dropped, 0);
  assert.match(result.article, /!\[线圈\]\(\/media\/id\/frame-46\.jpg\)/);
  assert.equal(result.article.includes('frame:00:52'), false);
  assert.equal(extracted.length, 7);
});

test('alignAndReplaceFrames：模型说都不匹配时删掉占位', async () => {
  const result = await mod.alignAndReplaceFrames({
    article: '# 标题\n\n段落一。\n\n![线圈](frame:00:52)',
    video: { path: 'video.mp4', durationSec: 300, mime: 'video/mp4' },
    ffmpegPath: 'ffmpeg',
    extract: async (_ffmpeg, _video, times, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      return times.map((seconds, index) => {
        const file = path.join(destDir, `frame-${index}.jpg`);
        fs.writeFileSync(file, 'fake');
        return { seconds, path: file, bytes: 4 };
      });
    },
    choose: async () => '0,0',
    saveFrame: () => '/media/id/unused.jpg',
  });
  assert.equal(result.count, 0);
  assert.equal(result.dropped, 1);
  assert.equal(result.article.includes('frame:00:52'), false);
  assert.equal(result.article.includes('![线圈]'), false);
});

test('alignAndReplaceFrames：校验请求失败时移除未确认的配图', async () => {
  const result = await mod.alignAndReplaceFrames({
    article: '# 标题\n\n段落一。\n\n![线圈](frame:00:52)',
    video: { path: 'video.mp4', durationSec: 300, mime: 'video/mp4' },
    ffmpegPath: 'ffmpeg',
    extract: async (_ffmpeg, _video, times, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      return times.map((seconds, index) => {
        const file = path.join(destDir, `frame-${index}.jpg`);
        fs.writeFileSync(file, 'fake');
        return { seconds, path: file, bytes: 4 };
      });
    },
    choose: async () => {
      throw new Error('网关超时');
    },
    saveFrame: () => '/media/id/unused.jpg',
  });
  assert.equal(result.count, 0);
  assert.equal(result.dropped, 1);
  assert.equal(result.article.includes('frame:00:52'), false);
  assert.equal(result.article.includes('![线圈]'), false);
});
