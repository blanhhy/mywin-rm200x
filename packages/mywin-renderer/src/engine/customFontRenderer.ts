// RPG 文本的字体替换渲染器
//
// 这里只处理 RPG 文本语义，不处理自由文本：
//   - 字形格固定为 12px 全角 / 6px 半角，行高 = 12 + 行间距
//   - 完整支持控制码、ExFont、System 色盘与 \c[RRGGBB] 扩展色
//   - 颜色始终按像素位置从 System 色块取色（不再判断字号）
//   - 始终输出 1-bit 清晰字形，不暴露像素完美开关
//
// 替换字体只允许「能提供 12px 像素字形」的字体（如 SimSun、文泉驿点阵）。
// 有的字体在 CSS 12px 下并不落在 12×12 网格上（例如文泉驿点阵 12px 需要 15px），
// 所以这里会自动检测能产生 12px 字形的 CSS 字号。
//
// 与将来自由文本组件的区别：没有字号、字间距、任意位置与任意颜色。

import { RPG_CONSTANTS, DEFAULT_TEXT_RGB, type CustomFontConfig } from '../types/index.js';
import { parseText, type FillRegion, type TextColorSource } from './bitmapFontRenderer.js';
import { isExFontCode, getExFontGlyphData } from './exfont.js';

/** 解析出的行类型（复用 bitmapFontRenderer 的解析结果，不额外导出内部类型） */
type ParsedLine = ReturnType<typeof parseText>[number];

/**
 * 清晰化阈值：覆盖率 ≥ 该值才算点亮
 *
 * RPG 文本输出是 1-bit 的。12px 原生字形本身落在像素网格上，
 * 抗锯齿产生的外围虚边（alpha 80~140）应当被丢弃。
 */
const CRISP_ALPHA_THRESHOLD = 224;

const FONT_HEIGHT = RPG_CONSTANTS.FONT_HEIGHT; // 12
const FULL_WIDTH = RPG_CONSTANTS.FULL_WIDTH; // 12
const HALF_WIDTH = RPG_CONSTANTS.HALF_WIDTH; // 6

/** 几何参数：渲染与测量共用，保证两者一致 */
interface FontGeometry {
  family: string;
  /** 实际使用的 CSS 字号；可能是 15px 这类非 12 的值，用于产生 12px 像素字形 */
  size: number;
  /** 行高 = 12 + 行间距 */
  lineHeight: number;
  /** 基线到字盒顶部的距离（按 12px 字形的墨迹顶部对齐） */
  ascent: number;
}

/** 落地字形：x 为整数像素位置 */
interface PlacedGlyph {
  ch: string;
  x: number;
  /** 字形步进宽度（System 色盘按像素取色时用来定位字形格） */
  w: number;
  /** 显式颜色（\c[RRGGBB] 或白色兜底）；null = 按 System 色盘逐像素取色 */
  rgb: number | null;
  /** System 色盘索引 */
  colorIndex: number;
}

/** 一行的排版结果 */
interface LineLayout {
  glyphs: PlacedGlyph[];
  /** 行宽 */
  width: number;
  /** 相对行原点的填充区域 */
  fills: { x: number; w: number; expandY: number }[];
}

/** 共享的测量上下文（只用于 measureText） */
let measureCtx: CanvasRenderingContext2D | null = null;

function getMeasureContext(): CanvasRenderingContext2D {
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d')!;
  }
  return measureCtx;
}

function fontSpec(geo: FontGeometry): string {
  return `${geo.size}px "${geo.family}"`;
}

/**
 * 渲染一个样字，返回"中间过渡像素"（alpha 160~223）占全部墨迹像素的比例
 *
 * 点阵字体在原生尺寸下，轮廓边界落在整数像素上，亮度几乎是二值的：
 * 核心 ≥224，抗锯齿虚边 <160，中间过渡像素接近 0。
 * 非原生尺寸下轮廓落在半像素上，过渡像素会大量出现。
 */
function probeMidRatio(family: string, size: number): number {
  const W = size * 2 + 12;
  const H = size * 3 + 12;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  ctx.font = `${size}px "${family}"`;
  const ascent = Math.ceil(ctx.measureText('Mg').fontBoundingBoxAscent ?? size * 0.8);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#fff';
  ctx.fillText('永', 4, 4 + ascent);
  const data = ctx.getImageData(0, 0, W, H).data;
  let ink = 0;
  let mid = 0;
  for (let i = 3; i < data.length; i += 4) {
    const a = data[i];
    if (a === 0) continue;
    ink++;
    if (a >= 160 && a < 224) mid++;
  }
  return ink === 0 ? 1 : mid / ink;
}

/**
 * 字体原生 12px 像素尺寸缓存
 *
 * 只缓存成功结果：字体尚未注册时测出来的 null 不能永久缓存，
 * 否则字体加载完成后会一直回退到 12px。
 */
const nativeSizeCache = new Map<string, number>();

/**
 * 找出能产生 12px 全角字形的 CSS 字号
 *
 * 检测条件：
 *   - 全角字形步进宽度 ≈ 12px
 *   - 中间过渡像素占比接近 0（轮廓落在整数像素网格上）
 *
 * 没有找到时返回 null，调用方回退到 CSS 12px。
 */
function detectNativeSize(family: string): number | null {
  if (!family) return null;
  const cached = nativeSizeCache.get(family);
  if (cached !== undefined) return cached;

  const ctx = getMeasureContext();
  let best: number | null = null;
  let bestScore = Infinity;
  // 12px 像素字形的 CSS 字号通常落在 8..32 之间
  for (let n = 8; n <= 32; n++) {
    ctx.font = `${n}px "${family}"`;
    if (Math.abs(ctx.measureText('永').width - FULL_WIDTH) >= 0.5) continue;
    if (probeMidRatio(family, n) >= 0.05) continue;
    const score = Math.abs(n - FONT_HEIGHT);
    if (score < bestScore) {
      bestScore = score;
      best = n;
    }
  }
  if (best !== null) nativeSizeCache.set(family, best);
  return best;
}

/** 解析字体几何参数（字号自动检测，行高按 RPG 的 12px 字形计算） */
function resolveGeometry(font: CustomFontConfig): FontGeometry {
  const family = font.family ?? '';
  const size = detectNativeSize(family) ?? FONT_HEIGHT;
  const ctx = getMeasureContext();
  ctx.font = `${size}px "${family}"`;
  // 按 12px 字形的墨迹顶部对齐：点阵字体的字体度量往往比实际墨迹大 1~2px
  const inkAscent = Math.round(ctx.measureText('永').actualBoundingBoxAscent);
  const metrics = ctx.measureText('Mg');
  const ascent =
    inkAscent > 0 ? inkAscent : Math.ceil(metrics.fontBoundingBoxAscent ?? size * 0.8);
  return {
    family,
    size,
    lineHeight: Math.max(1, FONT_HEIGHT + font.lineSpacing),
    ascent,
  };
}

/**
 * 解析某一段文字的着色方式
 * \c[RRGGBB] 显式颜色优先；否则按 System 色盘逐像素取色。
 * 没有 System 配色时用白色兜底。
 */
function resolveSegmentPaint(
  seg: ParsedLine['segments'][number],
  colorSource: TextColorSource | null,
): { rgb: number | null; colorIndex: number } {
  if (seg.rgb !== undefined) return { rgb: seg.rgb, colorIndex: seg.color };
  if (colorSource) return { rgb: null, colorIndex: seg.color };
  return { rgb: DEFAULT_TEXT_RGB, colorIndex: seg.color };
}

/** 按逐字符整数位置排版一行 */
function layoutLine(
  line: ParsedLine,
  geo: FontGeometry,
  colorSource: TextColorSource | null,
): LineLayout {
  const ctx = getMeasureContext();
  ctx.font = fontSpec(geo);
  const glyphs: PlacedGlyph[] = [];
  const fills: LineLayout['fills'] = [];
  let penX = 0;
  for (const seg of line.segments) {
    // 填充分隔：\r 固定占半角字宽 6px、\p 固定占 1px，不画字形
    if (seg.fillKind !== undefined) {
      const w = seg.fillKind === 'half' ? HALF_WIDTH : 1;
      fills.push({ x: Math.round(penX), w, expandY: seg.fillExpandY ?? 0 });
      penX += w;
      continue;
    }
    const paint = resolveSegmentPaint(seg, colorSource);
    for (const ch of seg.text) {
      // ExFont 图标固定 12×12，不跟随字体步进
      const isIcon = isExFontCode(ch.codePointAt(0) ?? 0);
      const advance = isIcon ? FULL_WIDTH : ctx.measureText(ch).width;
      glyphs.push({
        ch,
        x: Math.round(penX),
        w: Math.max(1, Math.round(advance)),
        rgb: paint.rgb,
        colorIndex: paint.colorIndex,
      });
      penX += advance;
    }
  }
  return {
    glyphs,
    width: Math.max(0, penX),
    fills,
  };
}

/**
 * 栅格化一组字形，返回每个源像素的覆盖率（0..255）
 *
 * RPG 文本只接受 12px 原生字形，因此这里始终按原生尺寸栅格化，
 * 不做超采样；清晰化交给后面的阈值处理。
 */
function coverageOf(
  geo: FontGeometry,
  glyphs: PlacedGlyph[],
  wSrc: number,
  hSrc: number,
): Uint8ClampedArray {
  const cv = document.createElement('canvas');
  cv.width = wSrc;
  cv.height = hSrc;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  ctx.font = fontSpec(geo);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  for (const g of glyphs) {
    // ExFont 图标不经过字体：直接用 1-bit 掩码按 12px 绘制
    const code = g.ch.codePointAt(0) ?? 0;
    if (isExFontCode(code) && drawExFontGlyph(ctx, code, g.x, geo)) continue;
    ctx.fillText(g.ch, g.x, geo.ascent);
  }
  const src = ctx.getImageData(0, 0, cv.width, cv.height).data;
  const cov = new Uint8ClampedArray(wSrc * hSrc);
  for (let i = 0; i < cov.length; i++) cov[i] = src[i * 4 + 3];
  return cov;
}

/**
 * 把一个 ExFont 图标画进覆盖率画布
 *
 * 图标为 12×12 的 1-bit 掩码；底边贴基线，与内置位图字体同一行内的高度一致。
 *
 * @returns false 表示 exfont 未加载，调用方回退到字体自身的绘制
 */
function drawExFontGlyph(
  ctx: CanvasRenderingContext2D,
  code: number,
  x: number,
  geo: FontGeometry,
): boolean {
  const data = getExFontGlyphData(code);
  if (!data) return false;

  const top = geo.ascent - FONT_HEIGHT;
  for (let y = 0; y < FONT_HEIGHT; y++) {
    const row = data[y] || 0;
    if (row === 0) continue;
    for (let x0 = 0; x0 < FONT_HEIGHT; x0++) {
      if ((row & (1 << x0)) === 0) continue;
      ctx.fillRect(x + x0, top + y, 1, 1);
    }
  }
  return true;
}

/** 读取 System 图里一个 16×16 色块的像素 */
function readColorBlock(
  systemCanvas: HTMLCanvasElement,
  x: number,
  y: number,
): Uint8ClampedArray {
  const ctx = systemCanvas.getContext('2d', { willReadFrequently: true })!;
  return ctx.getImageData(x, y, 16, 16).data;
}

/**
 * 找到覆盖某个像素的字形格，返回格内坐标（0..15）
 *
 * EasyRPG 是按"字形内像素位置"从 16×16 色块取色的，这里保持同样的规则；
 * 抗锯齿溢出的像素夹到最近的格边缘，避免取到色块外。
 */
function cellCoord(glyphs: PlacedGlyph[], px: number, py: number): { dx: number; dy: number } {
  let target = glyphs[0];
  let bestDist = Infinity;
  for (const g of glyphs) {
    if (px >= g.x && px < g.x + g.w) {
      target = g;
      bestDist = 0;
      break;
    }
    const dist = px < g.x ? g.x - px : px - (g.x + g.w - 1);
    if (dist < bestDist) {
      bestDist = dist;
      target = g;
    }
  }
  return {
    dx: Math.min(15, Math.max(0, px - target.x)),
    dy: Math.min(15, Math.max(0, py)),
  };
}

/** 一层的着色方式 */
interface LayerPaint {
  /** 显式颜色；null = 按 System 色盘逐像素取色 */
  rgb: number | null;
  /** 色块在 System 图中的取样起点（rgb 为 null 时有效） */
  src: { x: number; y: number } | null;
}

/**
 * 绘制一层字形（阴影层或文字层）
 *
 * 覆盖率决定 alpha；颜色可以整层统一，也可以按像素位置从 System 色块取，
 * 和内置位图字体的着色方式完全一致。所有像素统一做 1-bit 阈值处理。
 */
function drawLayer(
  ctx: CanvasRenderingContext2D,
  geo: FontGeometry,
  glyphs: PlacedGlyph[],
  wSrc: number,
  hSrc: number,
  originX: number,
  lineTop: number,
  paint: LayerPaint,
  colorSource: TextColorSource | null,
): void {
  const cov = coverageOf(geo, glyphs, wSrc, hSrc);

  const block =
    paint.rgb === null && paint.src && colorSource
      ? readColorBlock(colorSource.systemCanvas, paint.src.x, paint.src.y)
      : null;

  const solidR = paint.rgb !== null ? (paint.rgb >> 16) & 0xff : 0;
  const solidG = paint.rgb !== null ? (paint.rgb >> 8) & 0xff : 0;
  const solidB = paint.rgb !== null ? paint.rgb & 0xff : 0;

  const out = new ImageData(wSrc, hSrc);
  const dst = out.data;
  for (let py = 0; py < hSrc; py++) {
    for (let px = 0; px < wSrc; px++) {
      let alpha = cov[py * wSrc + px];
      if (alpha < CRISP_ALPHA_THRESHOLD) continue;
      alpha = 255;
      const idx = (py * wSrc + px) * 4;
      if (block) {
        const { dx, dy } = cellCoord(glyphs, px, py);
        const si = (dy * 16 + dx) * 4;
        dst[idx] = block[si];
        dst[idx + 1] = block[si + 1];
        dst[idx + 2] = block[si + 2];
        // 色块像素是透明色（alpha=0）时不绘制：阴影色为透明色时阴影应不可见
        alpha = block[si + 3];
      } else {
        dst[idx] = solidR;
        dst[idx + 1] = solidG;
        dst[idx + 2] = solidB;
      }
      dst[idx + 3] = alpha;
    }
  }

  const layer = document.createElement('canvas');
  layer.width = wSrc;
  layer.height = hSrc;
  layer.getContext('2d')!.putImageData(out, 0, 0);
  ctx.drawImage(layer, originX, lineTop);
}

/**
 * 绘制一行字形
 *
 * paintOf 返回每个字形的着色方式（阴影层统一、文字层逐字形）；
 * 连续相同着色的字形合成一层，避免相邻不同颜色互相串色。
 */
function drawLine(
  ctx: CanvasRenderingContext2D,
  geo: FontGeometry,
  layout: LineLayout,
  originX: number,
  lineTop: number,
  paintOf: (g: PlacedGlyph) => LayerPaint,
  colorSource: TextColorSource | null,
): void {
  const glyphs = layout.glyphs;
  if (glyphs.length === 0) return;
  // 阴影右下偏移 1px，多留 2px 余量避免最右侧字形被裁切
  const wSrc = Math.max(1, Math.ceil(layout.width) + 2);
  const hSrc = Math.max(FONT_HEIGHT + 2, geo.ascent + 2);

  const samePaint = (a: PlacedGlyph, b: PlacedGlyph) =>
    a.rgb === b.rgb && a.colorIndex === b.colorIndex;

  let start = 0;
  for (let i = 1; i <= glyphs.length; i++) {
    if (i === glyphs.length || !samePaint(glyphs[i], glyphs[start])) {
      drawLayer(
        ctx,
        geo,
        glyphs.slice(start, i),
        wSrc,
        hSrc,
        originX,
        lineTop,
        paintOf(glyphs[start]),
        colorSource,
      );
      start = i;
    }
  }
}

export interface CustomFontRenderOptions {
  ctx: CanvasRenderingContext2D;
  text: string;
  x: number;
  y: number;
  /** 字体设置（family 为 null 时直接返回，不绘制） */
  font: CustomFontConfig;
  /** 文字取色来源；null 时一律白色兜底、阴影黑色 */
  colorSource: TextColorSource | null;
  /** 收集 \r / \p 标出的填充区域（画布坐标） */
  onFillRegion?: (region: FillRegion) => void;
}

/** 用替换字体绘制 RPG 文本（阴影先画、文字后画，避免阴影盖住字形内部像素） */
export function renderCustomFontText(opts: CustomFontRenderOptions): void {
  const { ctx, text, x, y, font, colorSource, onFillRegion } = opts;
  if (!font.family) return;

  const geo = resolveGeometry(font);
  const lines = parseText(text);
  ctx.imageSmoothingEnabled = false;

  // 先排版所有行，顺便收集填充区域
  const rows = lines.map((line, li) => {
    const lineTop = y + li * geo.lineHeight;
    const layout = layoutLine(line, geo, colorSource);
    for (const f of layout.fills) {
      onFillRegion?.({
        x: x + f.x,
        y: lineTop - f.expandY,
        w: f.w,
        h: FONT_HEIGHT + f.expandY * 2,
      });
    }
    return { layout, lineTop };
  });

  // 第一趟：阴影（右下偏移 1px）
  // 有 System 配色时阴影也按像素从阴影色块取色（与内置位图字体一致）
  if (font.shadow) {
    const shadowPaint: LayerPaint = colorSource
      ? { rgb: null, src: colorSource.shadowSrcPos }
      : { rgb: 0x000000, src: null };
    for (const { layout, lineTop } of rows) {
      if (layout.glyphs.length === 0) continue;
      drawLine(ctx, geo, layout, x + 1, lineTop + 1, () => shadowPaint, colorSource);
    }
  }

  // 第二趟：文字
  const textPaintOf = (g: PlacedGlyph): LayerPaint =>
    g.rgb === null
      ? { rgb: null, src: colorSource ? colorSource.getColorSrcPos(g.colorIndex) : null }
      : { rgb: g.rgb, src: null };
  for (const { layout, lineTop } of rows) {
    if (layout.glyphs.length === 0) continue;
    drawLine(ctx, geo, layout, x, lineTop, textPaintOf, colorSource);
  }
}

/**
 * 计算替换字体文本绘制后的总尺寸（用于自适应窗口大小）
 * 最后一行只占 12px 字形高度，不留尾部空行
 */
export function measureCustomFontTextBounds(
  text: string,
  font: CustomFontConfig,
): { width: number; height: number } {
  if (!font.family) return { width: 0, height: 0 };

  const geo = resolveGeometry(font);
  const lines = parseText(text);
  let maxW = 0;
  for (const line of lines) {
    maxW = Math.max(maxW, Math.ceil(layoutLine(line, geo, null).width));
  }
  return {
    width: maxW,
    height: (lines.length - 1) * geo.lineHeight + FONT_HEIGHT,
  };
}
