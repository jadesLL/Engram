#!/usr/bin/env node
/**
 * Engram 品牌图标「唯一生成器」（一次性开发工具，不参与构建 / CI / 运行时代码）
 *
 * 背景：品牌图形（知识核 + 倾斜轨道环 + 轨道电子）原先在 9+ 处各写一份，颜色与几何
 * 互不一致（电子甚至浮在轨道环外）。本脚本把图形几何与配色收敛为**单一来源**，
 * 由一处常量推导出全部落地产物：
 *
 *   docs/brand/                       人看的品牌资产（README 横幅等）
 *     engram-icon-{light,dark}.svg      盒装图标（透明圆角底 + 品牌图形）
 *     engram-mark-{light,dark}.svg      透明标志（无底，用于大尺寸装饰位）
 *     engram-lockup-{light,dark}.svg    图标 + 字标横排（460×120，README 横幅）
 *     preview.html                      两版对照预览页
 *   web/public/                       运行时静态资源（server 直接托管）
 *     brand/icon-{light,dark}.svg       应用内 logo / favicon（与 docs/brand 同字节）
 *     brand/mark-{light,dark}.svg
 *     brand/icon-{light,dark}.png        桌面窗口 / 托盘运行时图标
 *     brand/icon-{light,dark}.ico        Windows 快捷方式运行时图标
 *     favicon.ico                       亮色版 5 尺寸兜底（/favicon.ico 直连）
 *   desktop/build/
 *     icon.png                          512×512 亮色（electron-builder / 安装包）
 *     icon.ico                          16/24/32/48/64/128/256 亮色（exe、桌面、开始菜单）
 *     mark-dark.svg                     启动页 / 错误页内联用（data: URL 页面不能走相对路径）
 *   installer/brand/
 *     icon-light.svg                    安装器 GUI（installer/ui.html）用
 *   mobile/android/app/src/main/res/    Android 启动图标 / 启动屏（亮色）
 *
 * 亮暗规则（见 docs/brand/README.md）：
 *   2026-12 起盒装品牌图标永久锁定为蓝白底（light / dark 输出一致，不再随主题切换）；
 *   仅无底透明标志 mark-light.svg / mark-dark.svg 按所在底色保持对比度。
 *
 * 用法（宿主机 Node，非 Docker）：
 *   node main/scripts/gen-brand-icons.cjs
 * 需要 @napi-rs/canvas（生成 PNG/ICO 用）；pnpm 严格布局下根目录 require 不到，
 * 可用环境变量指定包目录：
 *   ENGRAM_CANVAS=<path-to>/node_modules/@napi-rs/canvas node main/scripts/gen-brand-icons.cjs
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAIN = path.resolve(__dirname, '..');
const REPO = path.resolve(MAIN, '..');

// ---------------------------------------------------------------- 几何（唯一定义）
// 设计坐标系 100 × 100，中心 (50, 50)。所有产物（SVG 与 @napi-rs/canvas）均由以下常量推导。
//
// 2026-12 方案 A2「柔和渐细轨 + 立体光感超椭圆」：
// - 轨道由 -28° 抬陡至 -42°，彻底去除 16–32px 下的「眼睛」错觉；
// - 用纯数学封闭渐细丝带（前弧 8.2 → 后弧 5.6）+ 对称半圆封口净空替代粗暗描边与 SVG mask，
//   杜绝接缝叠印、电子旁硬切凹口，并保证 SVG 与 Canvas 双管线像素级一致；
// - 硬约束：核心半径必须严格小于最宽处的环内孔（coreR ≤ orbitRy − orbitWStart/2），
//   16px 下核与环仍保有近 1px 清晰分离；后弧最细处 ≥ 4.0，小尺寸下不断裂。
const G = {
  orbitRx: 31.8, // 轨道椭圆长半轴
  orbitRy: 19.2, // 轨道椭圆短半轴
  orbitWStart: 8.2, // 前弧饱满宽度（电子右下侧起点）
  orbitWEnd: 5.6, // 后弧柔和收细宽度（电子左上侧终点，16px 依然清晰）
  orbitAngle: -42, // 轨道倾角（度）
  orbitSteps: 120, // 丝带主弧采样段数（弦矢高 < 0.015，512px 下仍完全平滑且保持 SVG 轻巧）
  capSteps: 10, // 两端半圆封口采样段数（SVG/Canvas 共用同一套多边形点，零弧旗标歧义）
  coreR: 9.2, // 知识核半径（内孔短半轴 = 15.1，留足 5.9 净空 ≈ 16px 下 0.94px）
  electronR: 6.2, // 电子卫星半径（略小于核心，主次分明）
  electronAngle: -34, // 电子在椭圆上的参数角（度，约 12:30 顶点附近）
  electronGap: 3.8, // 电子边缘与丝带两端半圆封口间的对称净空
  squircleC: 27.5, // 超椭圆曲率起点（接近 iOS 连续曲率 squircle）
  squircleK: 5.6, // 超椭圆控制点内收量（n ≈ 4.6）
  plateRimWidth: 2.4, // 贴边玻璃高光描边宽（经外轮廓 clip 后向内可见 1.2，杜绝外缘贴纸细边）
};

/** 几何自检：核心不越出内孔、后弧不至过细、电子与弧端保持对称净空 */
function assertGeometry() {
  const holeMinor = G.orbitRy - G.orbitWStart / 2;
  if (G.coreR > holeMinor) {
    throw new Error(
      `知识核 r=${G.coreR} 大于环内孔短半轴 ${holeMinor}：核心会遮断环带，UI 尺寸下 logo 显示不全`,
    );
  }
  if (G.electronR > G.orbitWStart) {
    throw new Error(
      `电子 r=${G.electronR} 超过前弧宽 ${G.orbitWStart}：比例失衡`,
    );
  }
  if (G.orbitWEnd < 4) {
    throw new Error(`后弧最细宽 ${G.orbitWEnd} 过窄：16px 下后半轨道易断裂`);
  }
  if (G.electronGap < 2.5) {
    throw new Error(`电子净空 ${G.electronGap} 过窄：小尺寸下珠子会与弧端粘连`);
  }
}
assertGeometry();

// 轨道渐变（椭圆局部坐标系 [-rx..rx, -ry..ry]）：右下前弧亮白 → 左上后弧冰青微透
const ORBIT_GRAD = { x1: 26, y1: 14, x2: -18, y2: -18 };
// 知识核渐变（设计坐标系相对中心）：微弱球面受光层次
const CORE_GRAD = { x1: -6.5, y1: -8.5, x2: 6.5, y2: 8.5 };

function ellipsePoint(deg) {
  const r = (deg * Math.PI) / 180;
  return [G.orbitRx * Math.cos(r), G.orbitRy * Math.sin(r)];
}

function ellipseBasis(deg) {
  const r = (deg * Math.PI) / 180;
  // 切向量 tangent = (-rx sin t, ry cos t)；外法向量 normal = (ry cos t, rx sin t)
  const tx = -G.orbitRx * Math.sin(r);
  const ty = G.orbitRy * Math.cos(r);
  const tLen = Math.hypot(tx, ty);
  const nx = G.orbitRy * Math.cos(r);
  const ny = G.orbitRx * Math.sin(r);
  const nLen = Math.hypot(nx, ny);
  return {
    tx: tx / tLen,
    ty: ty / tLen,
    nx: nx / nLen,
    ny: ny / nLen,
  };
}

/** 电子坐标：椭圆参数点 → 按轨道倾角旋转 → 中心相对坐标 */
function electronPoint() {
  const [lx, ly] = ellipsePoint(G.electronAngle);
  const a = (G.orbitAngle * Math.PI) / 180;
  return {
    x: lx * Math.cos(a) - ly * Math.sin(a),
    y: lx * Math.sin(a) + ly * Math.cos(a),
  };
}

/** 沿椭圆按欧氏距离求与电子中心相距 targetDist 的参数角（dir=+1/-1） */
function findGapAngle(targetDist, dir) {
  const [ex, ey] = ellipsePoint(G.electronAngle);
  let deg = G.electronAngle;
  for (let i = 0; i < 400; i++) {
    deg += dir * 0.25;
    const [px, py] = ellipsePoint(deg);
    if (Math.hypot(px - ex, py - ey) >= targetDist) return deg;
  }
  return G.electronAngle + dir * 20;
}

/** 丝带宽度随弧度 u ∈ [0, 1] 的平滑余弦收束曲线（前弧饱满、后弧柔细、全程无折角） */
function ribbonWidthAt(u) {
  const eased = 0.5 - 0.5 * Math.cos(Math.PI * Math.pow(u, 1.25));
  return G.orbitWStart + (G.orbitWEnd - G.orbitWStart) * eased;
}

/** 计算封闭渐细丝带的全部顶点（含两端向外半圆封口），供 SVG 与 Canvas 共用 */
function buildRibbonPoints() {
  const startDeg = findGapAngle(G.electronR + G.electronGap + G.orbitWStart / 2, 1);
  const endDeg = findGapAngle(G.electronR + G.electronGap + G.orbitWEnd / 2, -1) + 360;
  const outer = [];
  const inner = [];
  for (let i = 0; i <= G.orbitSteps; i++) {
    const u = i / G.orbitSteps;
    const deg = startDeg + (endDeg - startDeg) * u;
    const [px, py] = ellipsePoint(deg);
    const { nx, ny } = ellipseBasis(deg);
    const hw = ribbonWidthAt(u) / 2;
    outer.push([px + nx * hw, py + ny * hw]);
    inner.push([px - nx * hw, py - ny * hw]);
  }
  const endCap = [];
  {
    const [px, py] = ellipsePoint(endDeg);
    const { nx, ny, tx, ty } = ellipseBasis(endDeg);
    const r = G.orbitWEnd / 2;
    for (let i = 1; i < G.capSteps; i++) {
      const a = (i / G.capSteps) * Math.PI; // 0=+normal → π/2=+tangent → π=-normal
      const cn = Math.cos(a);
      const ct = Math.sin(a);
      endCap.push([px + (nx * cn + tx * ct) * r, py + (ny * cn + ty * ct) * r]);
    }
  }
  const startCap = [];
  {
    const [px, py] = ellipsePoint(startDeg);
    const { nx, ny, tx, ty } = ellipseBasis(startDeg);
    const r = G.orbitWStart / 2;
    for (let i = 1; i < G.capSteps; i++) {
      const a = Math.PI + (i / G.capSteps) * Math.PI; // π=-normal → 3π/2=-tangent → 2π=+normal
      const cn = Math.cos(a);
      const ct = Math.sin(a);
      startCap.push([px + (nx * cn + tx * ct) * r, py + (ny * cn + ty * ct) * r]);
    }
  }
  return [...outer, ...endCap, ...inner.reverse(), ...startCap];
}
const RIBBON_POINTS = buildRibbonPoints();

/** 超椭圆轮廓（100×100 设计坐标；缩放系数由调用方乘入） */
function squircleCommands(size = 100) {
  const s = size;
  const c = (s * G.squircleC) / 100;
  const k = (s * G.squircleK) / 100;
  return { s, c, k };
}

function squircleSvgPath(size = 100) {
  const { s, c, k } = squircleCommands(size);
  const f = (v) => n(v);
  return [
    `M ${f(c)} 0`,
    `L ${f(s - c)} 0`,
    `C ${f(s - k)} 0 ${f(s)} ${f(k)} ${f(s)} ${f(c)}`,
    `L ${f(s)} ${f(s - c)}`,
    `C ${f(s)} ${f(s - k)} ${f(s - k)} ${f(s)} ${f(s - c)} ${f(s)}`,
    `L ${f(c)} ${f(s)}`,
    `C ${f(k)} ${f(s)} 0 ${f(s - k)} 0 ${f(s - c)}`,
    `L 0 ${f(c)}`,
    `C 0 ${f(k)} ${f(k)} 0 ${f(c)} 0`,
    'Z',
  ].join(' ');
}

// ---------------------------------------------------------------- 配色（唯一定义）
// 2026-12 用户确认：盒装品牌图标永久锁定为「信捷蓝立体光感超椭圆 + 柔和渐细单轨道」
// （核心色相保持信捷官网亮蓝 #00A4FF），light / dark 两个变体输出完全一致的蓝白盒装图标，
// 不再随界面主题切换变更；仅无底透明标志（mark-light / mark-dark）按所在底色保障对比度。
const LOCKED_BLUE_ICON = {
  // 底部 Android 自适应纯色兜底与主梯度
  plateBase: '#0077C8',
  plateStops: [
    { offset: 0, color: '#22BDFF', opacity: 1 },
    { offset: 0.46, color: '#009CF6', opacity: 1 },
    { offset: 1, color: '#005EB8', opacity: 1 },
  ],
  plateSheen: {
    cx: 24,
    cy: 10,
    r: 70,
    stops: [
      { offset: 0, color: '#FFFFFF', opacity: 0.24 },
      { offset: 0.52, color: '#FFFFFF', opacity: 0.05 },
      { offset: 1, color: '#FFFFFF', opacity: 0 },
    ],
  },
  plateDepth: {
    cx: 80,
    cy: 94,
    r: 62,
    stops: [
      { offset: 0, color: '#003670', opacity: 0.26 },
      { offset: 1, color: '#003670', opacity: 0 },
    ],
  },
  plateRim: [
    { offset: 0, color: '#FFFFFF', opacity: 0.42 },
    { offset: 0.32, color: '#FFFFFF', opacity: 0.14 },
    { offset: 0.72, color: '#FFFFFF', opacity: 0.02 },
    { offset: 1, color: '#002A5C', opacity: 0.24 },
  ],
  orbitStops: [
    { offset: 0, color: '#FFFFFF', opacity: 1 },
    { offset: 0.52, color: '#FFFFFF', opacity: 0.96 },
    { offset: 1, color: '#CBEFFF', opacity: 0.78 },
  ],
  coreStops: [
    { offset: 0, color: '#FFFFFF', opacity: 1 },
    { offset: 1, color: '#EBF8FF', opacity: 1 },
  ],
  electron: '#FFFFFF',
};

const VARIANTS = {
  // 亮色版：信捷蓝立体光感超椭圆盒装图标 + 透明标志（浅底用信捷蓝渐细丝带）
  light: {
    ...LOCKED_BLUE_ICON,
    markOrbitStops: [
      { offset: 0, color: '#008CE6', opacity: 1 },
      { offset: 0.52, color: '#009CF6', opacity: 0.96 },
      { offset: 1, color: '#35B3FF', opacity: 0.78 },
    ],
    markCoreStops: [
      { offset: 0, color: '#009EF8', opacity: 1 },
      { offset: 1, color: '#0077C8', opacity: 1 },
    ],
    markElectron: '#008CE6',
    wordmark: '#121620',
    tagline: '#636D80',
  },
  // 暗色版：盒装图标与亮色完全一致（永久锁定信捷蓝白底）；仅透明标志在深底启动页上保留亮白配色
  dark: {
    ...LOCKED_BLUE_ICON,
    markOrbitStops: [
      { offset: 0, color: '#FFFFFF', opacity: 1 },
      { offset: 0.52, color: '#FFFFFF', opacity: 0.96 },
      { offset: 1, color: '#9EEAF9', opacity: 0.78 },
    ],
    markCoreStops: [
      { offset: 0, color: '#FFFFFF', opacity: 1 },
      { offset: 1, color: '#DFF5FE', opacity: 1 },
    ],
    markElectron: '#FFFFFF',
    wordmark: '#FFFFFF',
    tagline: '#C6CEDB',
  },
};

const GEN_NOTE = '由 main/scripts/gen-brand-icons.cjs 生成，请勿手改；改样式请改生成器后重跑';

// ---------------------------------------------------------------- SVG 生成
const n = (value) => {
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
};
const f2 = (value) => value.toFixed(2);

function hexToRgba(hex, alpha = 1) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function svgHeader() {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${GEN_NOTE} -->\n`;
}

function svgStops(stops) {
  return stops
    .map((s) => {
      const op = s.opacity !== undefined && s.opacity !== 1 ? ` stop-opacity="${n(s.opacity)}"` : '';
      return `      <stop offset="${n(s.offset)}" stop-color="${s.color}"${op}/>`;
    })
    .join('\n');
}

function ribbonSvgPath() {
  const [first, ...rest] = RIBBON_POINTS;
  return `M ${f2(first[0])} ${f2(first[1])} ` + rest.map(([x, y]) => `L ${f2(x)} ${f2(y)}`).join(' ') + ' Z';
}
const RIBBON_SVG_PATH = ribbonSvgPath();
const SQUIRCLE_SVG_PATH = squircleSvgPath(100);

function plateDefsBlock(variant, uid) {
  const v = VARIANTS[variant];
  return [
    `    <linearGradient id="${uid}-bg" gradientUnits="userSpaceOnUse" x1="10" y1="0" x2="90" y2="100">`,
    svgStops(v.plateStops),
    '    </linearGradient>',
    `    <radialGradient id="${uid}-sheen" gradientUnits="userSpaceOnUse" cx="${v.plateSheen.cx}" cy="${v.plateSheen.cy}" r="${v.plateSheen.r}">`,
    svgStops(v.plateSheen.stops),
    '    </radialGradient>',
    `    <radialGradient id="${uid}-depth" gradientUnits="userSpaceOnUse" cx="${v.plateDepth.cx}" cy="${v.plateDepth.cy}" r="${v.plateDepth.r}">`,
    svgStops(v.plateDepth.stops),
    '    </radialGradient>',
    `    <linearGradient id="${uid}-rim" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="100">`,
    svgStops(v.plateRim),
    '    </linearGradient>',
    `    <clipPath id="${uid}-clip">`,
    `      <path d="${SQUIRCLE_SVG_PATH}"/>`,
    '    </clipPath>',
  ].join('\n');
}

function plateShapes(uid, indent = '  ') {
  return [
    `${indent}<path d="${SQUIRCLE_SVG_PATH}" fill="url(#${uid}-bg)"/>`,
    `${indent}<path d="${SQUIRCLE_SVG_PATH}" fill="url(#${uid}-sheen)"/>`,
    `${indent}<path d="${SQUIRCLE_SVG_PATH}" fill="url(#${uid}-depth)"/>`,
    `${indent}<g clip-path="url(#${uid}-clip)">`,
    `${indent}  <path d="${SQUIRCLE_SVG_PATH}" fill="none" stroke="url(#${uid}-rim)" stroke-width="${n(G.plateRimWidth)}"/>`,
    `${indent}</g>`,
  ].join('\n');
}

function markDefsBlock(variant, uid, unplated = false) {
  const v = VARIANTS[variant];
  const orbitStops = unplated ? v.markOrbitStops : v.orbitStops;
  const coreStops = unplated ? v.markCoreStops : v.coreStops;
  return [
    `    <linearGradient id="${uid}-orbit" gradientUnits="userSpaceOnUse" x1="${ORBIT_GRAD.x1}" y1="${ORBIT_GRAD.y1}" x2="${ORBIT_GRAD.x2}" y2="${ORBIT_GRAD.y2}">`,
    svgStops(orbitStops),
    '    </linearGradient>',
    `    <linearGradient id="${uid}-core" gradientUnits="userSpaceOnUse" x1="${n(50 + CORE_GRAD.x1)}" y1="${n(50 + CORE_GRAD.y1)}" x2="${n(50 + CORE_GRAD.x2)}" y2="${n(50 + CORE_GRAD.y2)}">`,
    svgStops(coreStops),
    '    </linearGradient>',
  ].join('\n');
}

function markShapes(variant, uid, indent = '  ', unplated = false) {
  const el = electronPoint();
  const v = VARIANTS[variant];
  const elFill = unplated ? v.markElectron : v.electron;
  return [
    `${indent}<g transform="translate(50 50) rotate(${n(G.orbitAngle)})">`,
    `${indent}  <path d="${RIBBON_SVG_PATH}" fill="url(#${uid}-orbit)"/>`,
    `${indent}</g>`,
    `${indent}<circle cx="${n(50 + el.x)}" cy="${n(50 + el.y)}" r="${n(G.electronR)}" fill="${elFill}"/>`,
    `${indent}<circle cx="50" cy="50" r="${n(G.coreR)}" fill="url(#${uid}-core)"/>`,
  ].join('\n');
}

/** 透明标志（无底） */
function markSvg(variant) {
  const uid = `engram-${variant}`;
  return [
    svgHeader(),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" role="img" aria-label="Engram">`,
    '  <title>Engram</title>',
    '  <defs>',
    markDefsBlock(variant, uid, true),
    '  </defs>',
    markShapes(variant, uid, '  ', true),
    '</svg>',
    '',
  ].join('\n');
}

/** 盒装图标（立体光感超椭圆 + 柔和渐细单轨道） */
function iconSvg(variant) {
  const uid = `engram-${variant}`;
  return [
    svgHeader(),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" role="img" aria-label="Engram">`,
    '  <title>Engram</title>',
    '  <defs>',
    plateDefsBlock(variant, uid),
    markDefsBlock(variant, uid),
    '  </defs>',
    plateShapes(uid),
    markShapes(variant, uid),
    '</svg>',
    '',
  ].join('\n');
}

/** 图标 + 字标横排（460×120，直接复用盒装底盘与图形定义） */
function lockupSvg(variant) {
  const v = VARIANTS[variant];
  const uid = `engram-${variant}-lockup`;
  return [
    svgHeader(),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 120" width="460" height="120" role="img" aria-label="Engram">`,
    '  <title>Engram</title>',
    '  <defs>',
    plateDefsBlock(variant, uid),
    markDefsBlock(variant, uid),
    '  </defs>',
    '  <g transform="translate(16 16) scale(0.88)">',
    plateShapes(uid, '    '),
    markShapes(variant, uid, '    '),
    '  </g>',
    `  <text x="126" y="66" font-family="Segoe UI, -apple-system, BlinkMacSystemFont, Helvetica Neue, Arial, PingFang SC, Microsoft YaHei, sans-serif" font-size="46" font-weight="700" letter-spacing="-0.6" fill="${v.wordmark}">Engram</text>`,
    `  <text x="128" y="94" font-family="Segoe UI, -apple-system, BlinkMacSystemFont, Helvetica Neue, Arial, PingFang SC, Microsoft YaHei, sans-serif" font-size="15" letter-spacing="0.2" fill="${v.tagline}">LLM 原生个人知识库</text>`,
    '</svg>',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- canvas 渲染
function loadCanvas() {
  const candidates = [];
  if (process.env.ENGRAM_CANVAS) candidates.push(process.env.ENGRAM_CANVAS);
  candidates.push('@napi-rs/canvas');
  // pnpm 布局：<main>/node_modules/.pnpm/@napi-rs+canvas@<ver>/node_modules/@napi-rs/canvas
  for (const root of [MAIN, REPO]) {
    const store = path.join(root, 'node_modules', '.pnpm');
    if (!fs.existsSync(store)) continue;
    for (const entry of fs.readdirSync(store)) {
      if (!entry.startsWith('@napi-rs+canvas@')) continue;
      candidates.push(path.join(store, entry, 'node_modules', '@napi-rs', 'canvas'));
    }
  }
  const errors = [];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      errors.push(`${candidate}: ${error.message.split('\n')[0]}`);
    }
  }
  console.error('未能加载 @napi-rs/canvas，PNG/ICO 产物无法生成。候选：');
  for (const line of errors) console.error('  - ' + line);
  process.exit(1);
}

function addStops(gradient, stops) {
  for (const s of stops) {
    gradient.addColorStop(s.offset, hexToRgba(s.color, s.opacity === undefined ? 1 : s.opacity));
  }
}

function traceSquircle(ctx, size) {
  const { s, c, k } = squircleCommands(size);
  ctx.beginPath();
  ctx.moveTo(c, 0);
  ctx.lineTo(s - c, 0);
  ctx.bezierCurveTo(s - k, 0, s, k, s, c);
  ctx.lineTo(s, s - c);
  ctx.bezierCurveTo(s, s - k, s - k, s, s - c, s);
  ctx.lineTo(c, s);
  ctx.bezierCurveTo(k, s, 0, s - k, 0, s - c);
  ctx.lineTo(0, c);
  ctx.bezierCurveTo(0, k, k, 0, c, 0);
  ctx.closePath();
}

/** 用当前已 trace 好的闭合轮廓填充 3 层立体光感底盘并裁切贴边玻璃高光 */
function fillOpticalPlate(ctx, size, variant, traceFn) {
  const v = VARIANTS[variant];
  const unit = size / 100;

  // 1) 斜向信捷蓝主渐变
  const bg = ctx.createLinearGradient(10 * unit, 0, 90 * unit, 100 * unit);
  addStops(bg, v.plateStops);
  traceFn();
  ctx.fillStyle = bg;
  ctx.fill();

  // 2) 左上柔光
  const sheen = ctx.createRadialGradient(
    v.plateSheen.cx * unit,
    v.plateSheen.cy * unit,
    0,
    v.plateSheen.cx * unit,
    v.plateSheen.cy * unit,
    v.plateSheen.r * unit,
  );
  addStops(sheen, v.plateSheen.stops);
  traceFn();
  ctx.fillStyle = sheen;
  ctx.fill();

  // 3) 右下暗部景深
  const depth = ctx.createRadialGradient(
    v.plateDepth.cx * unit,
    v.plateDepth.cy * unit,
    0,
    v.plateDepth.cx * unit,
    v.plateDepth.cy * unit,
    v.plateDepth.r * unit,
  );
  addStops(depth, v.plateDepth.stops);
  traceFn();
  ctx.fillStyle = depth;
  ctx.fill();

  // 4) 贴边玻璃高光（严格裁切到轮廓内，杜绝外缘青色贴纸细边）
  ctx.save();
  traceFn();
  ctx.clip();
  const rim = ctx.createLinearGradient(0, 0, 0, size);
  addStops(rim, v.plateRim);
  traceFn();
  ctx.strokeStyle = rim;
  ctx.lineWidth = G.plateRimWidth * unit;
  ctx.stroke();
  ctx.restore();
}

/** 画立体光感超椭圆盒装底 */
function paintPlate(ctx, size, variant) {
  fillOpticalPlate(ctx, size, variant, () => traceSquircle(ctx, size));
}

/** 画品牌图形（与 SVG 共用同一组 RIBBON_POINTS）；unit = 每个设计单位的像素数 */
function paintMark(ctx, unit, variant, unplated = false) {
  const v = VARIANTS[variant];
  const orbitStops = unplated ? v.markOrbitStops : v.orbitStops;
  const coreStops = unplated ? v.markCoreStops : v.coreStops;
  const elFill = unplated ? v.markElectron : v.electron;
  const el = electronPoint();

  ctx.save();
  ctx.scale(unit, unit);

  // 渐细丝带轨道（纯封闭填充，与 SVG 逐点同构）
  ctx.save();
  ctx.rotate((G.orbitAngle * Math.PI) / 180);
  const orbitGrad = ctx.createLinearGradient(ORBIT_GRAD.x1, ORBIT_GRAD.y1, ORBIT_GRAD.x2, ORBIT_GRAD.y2);
  addStops(orbitGrad, orbitStops);
  ctx.beginPath();
  ctx.moveTo(RIBBON_POINTS[0][0], RIBBON_POINTS[0][1]);
  for (let i = 1; i < RIBBON_POINTS.length; i++) {
    ctx.lineTo(RIBBON_POINTS[i][0], RIBBON_POINTS[i][1]);
  }
  ctx.closePath();
  ctx.fillStyle = orbitGrad;
  ctx.fill();
  ctx.restore();

  // 轨道卫星电子（无暗描边，靠对称净空产生通透感）
  ctx.beginPath();
  ctx.arc(el.x, el.y, G.electronR, 0, Math.PI * 2);
  ctx.fillStyle = elFill;
  ctx.fill();

  // 中心知识核（微弱受光渐变）
  const coreGrad = ctx.createLinearGradient(CORE_GRAD.x1, CORE_GRAD.y1, CORE_GRAD.x2, CORE_GRAD.y2);
  addStops(coreGrad, coreStops);
  ctx.beginPath();
  ctx.arc(0, 0, G.coreR, 0, Math.PI * 2);
  ctx.fillStyle = coreGrad;
  ctx.fill();

  ctx.restore();
}

function renderIcon(canvasLib, size, variant) {
  const canvas = canvasLib.createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  paintPlate(ctx, size, variant);
  ctx.save();
  ctx.translate(size / 2, size / 2);
  paintMark(ctx, size / 100, variant);
  ctx.restore();
  return canvas;
}

function renderMark(canvasLib, size, variant, scale, unplated = true) {
  const canvas = canvasLib.createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.translate(size / 2, size / 2);
  paintMark(ctx, (size * (scale === undefined ? 1 : scale)) / 100, variant, unplated);
  ctx.restore();
  return canvas;
}

// ---------------------------------------------------------------- ICO 编码
function encodeBmpEntry(rgba, width, height) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  header.writeInt32LE(height * 2, 8); // 高度含 AND 掩码
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(width * height * 4, 20);

  const pixels = Buffer.alloc(width * height * 4);
  const maskRow = Math.ceil(width / 32) * 4;
  const mask = Buffer.alloc(maskRow * height);
  for (let y = 0; y < height; y++) {
    const flipped = height - 1 - y; // DIB 自下而上
    for (let x = 0; x < width; x++) {
      const s = (flipped * width + x) * 4;
      const d = (y * width + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
      if (rgba[s + 3] < 128) mask[y * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, pixels, mask]);
}

/** payloads: [{ width, height, data: Buffer }]，256 用 PNG（与历史 ico 一致），其余 BMP */
function encodeIco(payloads) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(payloads.length, 4);
  const directory = Buffer.alloc(16 * payloads.length);
  let offset = 6 + 16 * payloads.length;
  payloads.forEach((payload, index) => {
    const base = index * 16;
    directory.writeUInt8(payload.width >= 256 ? 0 : payload.width, base);
    directory.writeUInt8(payload.height >= 256 ? 0 : payload.height, base + 1);
    directory.writeUInt8(0, base + 2);
    directory.writeUInt8(0, base + 3);
    directory.writeUInt16LE(1, base + 4);
    directory.writeUInt16LE(32, base + 6);
    directory.writeUInt32LE(payload.data.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += payload.data.length;
  });
  return Buffer.concat([header, directory, ...payloads.map((payload) => payload.data)]);
}

function buildIco(canvasLib, sizes, variant) {
  const payloads = sizes.map((size) => {
    const canvas = renderIcon(canvasLib, size, variant);
    const data = size >= 256
      ? canvas.toBuffer('image/png')
      : encodeBmpEntry(canvas.getContext('2d').getImageData(0, 0, size, size).data, size, size);
    return { width: size, height: size, data };
  });
  return encodeIco(payloads);
}

// ---------------------------------------------------------------- 落盘
const written = [];
function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  written.push([path.relative(REPO, target).split(path.sep).join('/'), Buffer.byteLength(content)]);
}

const LEGACY = [
  'docs/brand/engram-icon.svg',
  'docs/brand/engram-mark.svg',
  'docs/brand/engram-favicon.svg',
  'docs/brand/logo-lockup.svg',
  'docs/brand/brand-preview3.png',
  'mobile/scripts/gen-icons.cjs',
  'mobile/android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml', // Capacitor 默认安卓机器人，无任何引用
];

function pruneLegacy() {
  for (const rel of LEGACY) {
    const target = path.join(MAIN, ...rel.split('/'));
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target);
    console.log('prune', rel);
  }
}

// ---------------------------- Android 资源（尺寸沿用 gen-icons.cjs 的历史规格）
const ANDROID_LAUNCHER = {
  mdpi: 48,
  hdpi: 72,
  xhdpi: 96,
  xxhdpi: 144,
  xxxhdpi: 192,
};
const ANDROID_FOREGROUND = {
  mdpi: 108,
  hdpi: 162,
  xhdpi: 216,
  xxhdpi: 324,
  xxxhdpi: 432,
};
const ADAPTIVE_FOREGROUND_SCALE = 0.72;

/** 读 PNG 的 IHDR 尺寸（不依赖 canvas） */
function pngSize(file) {
  const head = Buffer.alloc(24);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 24, 0);
  } finally {
    fs.closeSync(fd);
  }
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/** 现有 splash.png 全量（drawable/ 与 drawable-{port,land}-{density}/），原地按原尺寸重绘 */
function splashTargets(res) {
  return fs
    .readdirSync(res)
    .filter((name) => name === 'drawable' || name.startsWith('drawable-'))
    .map((name) => path.join(res, name, 'splash.png'))
    .filter((file) => fs.existsSync(file));
}

function renderSplash(canvasLib, width, height, variant) {
  const canvas = canvasLib.createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const unit = Math.min(width, height);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.translate(width / 2, height / 2 - unit * 0.08);
  paintMark(ctx, (unit * 0.3) / 100, variant, true);
  ctx.restore();

  ctx.fillStyle = VARIANTS.light.wordmark;
  ctx.font = `600 ${unit * 0.075}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Engram', width / 2, height / 2 + unit * 0.16);
  return canvas;
}

function buildAndroidResources(canvasLib) {
  const res = path.join(MAIN, 'mobile/android/app/src/main/res');
  for (const [density, size] of Object.entries(ANDROID_LAUNCHER)) {
    const dir = path.join(res, `mipmap-${density}`);
    writeFile(path.join(dir, 'ic_launcher.png'), renderIcon(canvasLib, size, 'light').toBuffer('image/png'));
    writeFile(path.join(dir, 'ic_launcher_round.png'), renderRoundIcon(canvasLib, size, 'light').toBuffer('image/png'));
    writeFile(
      path.join(dir, 'ic_launcher_foreground.png'),
      renderMark(canvasLib, ANDROID_FOREGROUND[density], 'light', ADAPTIVE_FOREGROUND_SCALE, false).toBuffer('image/png'),
    );
  }
  for (const file of splashTargets(res)) {
    const { width, height } = pngSize(file);
    writeFile(file, renderSplash(canvasLib, width, height, 'light').toBuffer('image/png'));
  }

  writeFile(
    path.join(res, 'drawable', 'ic_launcher_background.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<!-- ${GEN_NOTE} -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:fillColor="${VARIANTS.light.plateBase}" android:pathData="M0,0h108v108h-108z" />
</vector>
`,
  );
  writeFile(
    path.join(res, 'values', 'ic_launcher_background.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<!-- ${GEN_NOTE} -->
<resources>
    <color name="ic_launcher_background">${VARIANTS.light.plateBase}</color>
</resources>
`,
  );
}

function renderRoundIcon(canvasLib, size, variant) {
  const canvas = canvasLib.createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  fillOpticalPlate(ctx, size, variant, () => {
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  });
  ctx.save();
  ctx.translate(size / 2, size / 2);
  paintMark(ctx, size / 100, variant);
  ctx.restore();
  return canvas;
}

// ---------------------------------------------------------------- 预览页
function previewHtml() {
  const chip = (variant, size, label) => `      <figure class="chip-${variant}">
        <img src="engram-icon-${variant}.svg" width="${size}" height="${size}" alt="${label}">
        <figcaption>${label}</figcaption>
      </figure>`;
  const sizes = [16, 24, 32, 48, 64, 128];
  return `<!DOCTYPE html>
<!-- ${GEN_NOTE} -->
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>Engram 品牌图标预览</title>
  <style>
    body { margin: 0; padding: 32px; font: 14px/1.6 "Segoe UI", system-ui, sans-serif; background: #f7f6f4; color: #1f2329; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    h2 { font-size: 14px; margin: 32px 0 12px; color: #0f6cbd; }
    .hint { color: #6b7280; margin: 0 0 8px; }
    .row { display: flex; align-items: flex-end; gap: 24px; flex-wrap: wrap; }
    figure { margin: 0; text-align: center; }
    figcaption { font-size: 11px; color: #6b7280; margin-top: 6px; }
    .panel { padding: 20px; border-radius: 12px; display: flex; align-items: flex-end; gap: 24px; flex-wrap: wrap; }
    .light { background: #f7f6f4; border: 1px solid #e3e0dc; }
    .dark { background: #1e1d1c; border: 1px solid #33302d; }
    .dark h2, .dark figcaption { color: #c9c9c9; }
    .card { background: #fff; border: 1px solid #e3e0dc; border-radius: 12px; padding: 20px; }
    code { background: #ecebe8; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
    table { border-collapse: collapse; margin-top: 8px; }
    td, th { border: 1px solid #e3e0dc; padding: 6px 12px; text-align: left; font-size: 13px; }
    th { background: #f0efec; }
    img { display: block; }
  </style>
</head>
<body>
  <h1>Engram 品牌图标</h1>
  <p class="hint">全部产物由 <code>main/scripts/gen-brand-icons.cjs</code> 生成；几何与配色只有这一份定义。</p>

  <h2>小尺寸可读性（亮色版盒装图标）</h2>
  <div class="panel light">
${sizes.map((size) => chip('light', size, `${size}px`)).join('\n')}
  </div>

  <h2>亮色版 / 暗色版盒装图标</h2>
  <div class="panel light">
${[64, 48, 32, 16].map((size) => chip('light', size, `light ${size}`)).join('\n')}
${[64, 48, 32, 16].map((size) => chip('dark', size, `dark ${size}`)).join('\n')}
  </div>
  <div class="panel dark">
${[64, 48, 32, 16].map((size) => chip('dark', size, `dark ${size}`)).join('\n')}
${[64, 48, 32, 16].map((size) => chip('light', size, `light ${size}`)).join('\n')}
  </div>

  <h2>透明标志（大尺寸装饰位 / 登录页、欢迎页）</h2>
  <div class="row">
    <div class="panel light">
      <img src="engram-mark-light.svg" width="72" height="72" alt="light mark">
    </div>
    <div class="panel dark">
      <img src="engram-mark-dark.svg" width="72" height="72" alt="dark mark">
    </div>
  </div>

  <h2>软件内 chip 模拟（导航 rail 30px / 标题栏 20px）</h2>
  <div class="row">
    ${['light', 'dark'].map((variant) => `<div class="panel ${variant}">
      <img src="engram-icon-${variant}.svg" width="30" height="30" alt="rail">
      <img src="engram-icon-${variant}.svg" width="20" height="20" alt="titlebar">
      <img src="engram-mark-${variant}.svg" width="40" height="40" alt="welcome">
      <img src="engram-icon-${variant}.svg" width="52" height="52" alt="login">
    </div>`).join('\n    ')}
  </div>

  <h2>字标横排（README 横幅）</h2>
  <div class="row">
    <div class="panel light"><img src="engram-lockup-light.svg" width="440" height="115" alt="Engram"></div>
    <div class="panel dark"><img src="engram-lockup-dark.svg" width="440" height="115" alt="Engram"></div>
  </div>

  <h2>落地方位与版本规则</h2>
  <table>
    <tr><th>位置</th><th>版本</th></tr>
    <tr><td>Windows exe 内嵌图标 / 安装包</td><td>亮色</td></tr>
    <tr><td>桌面快捷方式 / 开始菜单 / 窗口 / 托盘</td><td>固定信捷蓝立体光感超椭圆</td></tr>
    <tr><td>Android 启动图标（含自适应前景、圆形图标）</td><td>固定信捷蓝白底</td></tr>
    <tr><td>网页标签 favicon、应用内盒装 logo（标题栏 / rail / 登录）</td><td>固定信捷蓝立体光感超椭圆</td></tr>
    <tr><td>无底透明装饰标（欢迎页、桌面深色启动页）</td><td>跟随所在底色（浅底信捷蓝 / 深底亮白）</td></tr>
    <tr><td>Android 启动屏（白底，当前不随系统暗色）</td><td>信捷蓝透明图形</td></tr>
  </table>
</body>
</html>
`;
}

// ---------------------------------------------------------------- 对照图（评审用 PNG）
const SHEET_FONT = '13px "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';

/** 把两版图标铺到浅色/深色背景上，出一张可放大检查的对照图 */
function renderContactSheet(canvasLib) {
  const width = 1000;
  const bandHeight = 204;
  const bands = [
    { bg: '#f6f7f9', fg: '#4a5365', label: '浅色界面 —— 盒装图标（16 / 24 / 32 / 48 / 64 / 128）', variant: 'light', sizes: [16, 24, 32, 48, 64, 128] },
    { bg: '#0e1116', fg: '#a6b0c3', label: '深色界面 —— 盒装图标（锁定信捷蓝）', variant: 'dark', sizes: [16, 24, 32, 48, 64, 128] },
    { bg: '#f6f7f9', fg: '#4a5365', label: '交叉验证：浅色画布放 dark 产物（与 light 完全一致）', variant: 'dark', sizes: [64, 48, 32] },
    { bg: '#0e1116', fg: '#a6b0c3', label: '交叉验证：深色画布放 light 产物', variant: 'light', sizes: [64, 48, 32] },
    { bg: '#f6f7f9', fg: '#4a5365', label: '软件内位置：导航 rail 30 / 标题栏 20 / 登录页 52 / 欢迎页透明标 72', variant: 'light', chips: true },
    { bg: '#0e1116', fg: '#a6b0c3', label: '软件内位置（深色）', variant: 'dark', chips: true },
  ];
  const height = bands.length * bandHeight;
  const canvas = canvasLib.createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.textBaseline = 'alphabetic';

  bands.forEach((band, index) => {
    const top = index * bandHeight;
    ctx.fillStyle = band.bg;
    ctx.fillRect(0, top, width, bandHeight);
    ctx.fillStyle = band.fg;
    ctx.font = SHEET_FONT;
    ctx.textAlign = 'left';
    ctx.fillText(band.label, 32, top + 30);

    let x = 32;
    if (band.chips) {
      const middle = top + bandHeight / 2 + 22;
      for (const size of [30, 20, 52]) {
        ctx.drawImage(renderIcon(canvasLib, size, band.variant), x, middle - size / 2);
        x += size + 28;
      }
      ctx.drawImage(renderMark(canvasLib, 72, band.variant, 1, true), x, middle - 36);
      return;
    }

    const baseline = top + bandHeight - 36;
    for (const size of band.sizes) {
      ctx.drawImage(renderIcon(canvasLib, size, band.variant), x, baseline - size);
      ctx.fillStyle = band.fg;
      ctx.font = '11px "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';
      ctx.fillText(`${size}px`, x, top + bandHeight - 20);
      x += size + 28;
    }
  });
  return canvas;
}

// ---------------------------------------------------------------- 主流程
function main() {
  const canvasLib = loadCanvas();

  // 1) 人看的品牌资产
  const docs = path.join(MAIN, 'docs/brand');
  writeFile(path.join(docs, 'engram-mark-light.svg'), markSvg('light'));
  writeFile(path.join(docs, 'engram-mark-dark.svg'), markSvg('dark'));
  writeFile(path.join(docs, 'engram-icon-light.svg'), iconSvg('light'));
  writeFile(path.join(docs, 'engram-icon-dark.svg'), iconSvg('dark'));
  writeFile(path.join(docs, 'engram-lockup-light.svg'), lockupSvg('light'));
  writeFile(path.join(docs, 'engram-lockup-dark.svg'), lockupSvg('dark'));
  writeFile(path.join(docs, 'preview.html'), previewHtml());
  writeFile(path.join(docs, 'brand-preview.png'), renderContactSheet(canvasLib).toBuffer('image/png'));

  // 2) 运行时资源（与 docs/brand 同字节）
  const publicBrand = path.join(MAIN, 'web/public/brand');
  writeFile(path.join(publicBrand, 'icon-light.svg'), iconSvg('light'));
  writeFile(path.join(publicBrand, 'icon-dark.svg'), iconSvg('dark'));
  writeFile(path.join(publicBrand, 'mark-light.svg'), markSvg('light'));
  writeFile(path.join(publicBrand, 'mark-dark.svg'), markSvg('dark'));
  for (const variant of ['light', 'dark']) {
    writeFile(path.join(publicBrand, `icon-${variant}.png`), renderIcon(canvasLib, 512, variant).toBuffer('image/png'));
    writeFile(path.join(publicBrand, `icon-${variant}.ico`), buildIco(canvasLib, [16, 24, 32, 48, 64, 128, 256], variant));
  }
  writeFile(
    path.join(MAIN, 'web/public/favicon.ico'),
    buildIco(canvasLib, [16, 24, 32, 48, 64], 'light'),
  );

  // 3) 桌面端（始终亮色）
  const desktopBuild = path.join(MAIN, 'desktop/build');
  writeFile(path.join(desktopBuild, 'icon.png'), renderIcon(canvasLib, 512, 'light').toBuffer('image/png'));
  writeFile(path.join(desktopBuild, 'icon.ico'), buildIco(canvasLib, [16, 24, 32, 48, 64, 128, 256], 'light'));
  // 启动页/错误页是 data: URL 页面（相对路径不可用），main.js 直接读这份 SVG 源码内联；
  // 启动页底色 #0d1424 与暗色贴片太接近，故用透明标志而不是盒装图标。
  writeFile(path.join(desktopBuild, 'mark-dark.svg'), markSvg('dark'));

  // 3b) 安装器 GUI（installer/ui.html 为 file:// 页面，用相对路径引用亮色版）
  writeFile(path.join(MAIN, 'installer/brand/icon-light.svg'), iconSvg('light'));

  // 4) Android（始终亮色）
  buildAndroidResources(canvasLib);

  // 4b) 鸿蒙端启动图标（432×432）与 AGC 上架图标（1024×1024 / 216×216），同步锁定信捷蓝立体光感超椭圆
  const harmonyIcon = renderIcon(canvasLib, 432, 'light').toBuffer('image/png');
  writeFile(path.join(MAIN, 'harmony/AppScope/resources/base/media/app_icon.png'), harmonyIcon);
  writeFile(path.join(MAIN, 'harmony/entry/src/main/resources/base/media/app_icon.png'), harmonyIcon);
  writeFile(path.join(docs, 'engram-agc-icon-1024.png'), renderIcon(canvasLib, 1024, 'light').toBuffer('image/png'));
  writeFile(path.join(docs, 'engram-agc-icon-216.png'), renderIcon(canvasLib, 216, 'light').toBuffer('image/png'));

  // 5) 清理被本生成器取代/无引用的历史文件
  pruneLegacy();

  let total = 0;
  for (const [rel, bytes] of written) {
    total += bytes;
    console.log('write', rel.padEnd(58), `${bytes} B`);
  }
  console.log(`\n完成：${written.length} 个文件，共 ${total} 字节`);
}

main();
