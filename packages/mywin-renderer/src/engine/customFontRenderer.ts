// RPG 文本的字体替换渲染器
//
// 这里只处理 RPG 文本语义，不处理自由文本：
//   - 字形格固定为 12px 全角 / 6px 半角，行高 = 12 + 行间距
//   - 完整支持控制码、ExFont、System 色盘与 \c[RRGGBB] 扩展色
//   - 颜色始终按像素位置从 System 色块取色（不再判断字号）
//   - 始终输出 1-bit 清晰字形，不暴露像素完美开关
//
// 回退链替换：
//   先用内置位图字体的回退链确定每个字符实际由哪个环节提供，
//   再把该环节替换成对应的原生字体；未配置的环节继续绘制内置位图字形。
//   这样中文、日文、韩文、西文可以分别使用不同的替换字体，
//   不会让一个字体包揽所有语言。
//
// 与将来自由文本组件的区别：没有字号、字间距、任意位置与任意颜色。

import {
  RPG_CONSTANTS,
  DEFAULT_TEXT_RGB,
  type BitmapFontId,
  type CustomFontConfig,
  type CustomFontEntry,
} from '../types/index.js';
import {
  parseText,
  findGlyph,
  getBitmapGlyph,
  isBitmapFontId,
  type FillRegion,
  type TextColorSource,
} from './bitmapFontRenderer.js';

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

/** 单个原生字体为了产生 12px 字形所需的几何参数 */
interface NativeGeometry {
  family: string;
  /** CSS 字号；可能是 15px 这类非 12 的值，用于产生 12px 像素字形 */
  size: number;
  /** 基线到字盒顶部的距离（按 12px 字形的墨迹顶部对齐） */
  ascent: number;
}

/** 落地字形：x 为整数像素位置 */
interface PlacedGlyph {
  ch: string;
  x: number;
  /** 字形格宽度：全角 12px / 半角 6px */
  w: number;
  /** 是否全角 */
  isFull: boolean;
  /** 绘制时使用的内置位图字体根节点（未命中时由它继续回退） */
  bitmapFontId: BitmapFontId;
  /** 原生替换字体 family；null 表示绘制内置位图 */
  nativeFamily: string | null;
  /** 显式颜色（\c[RRGGBB]）；null = 按 System 色盘逐像素取色 */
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

/** 一层的着色方式 */
interface LayerPaint {
  /** 显式颜色；null = 按 System 色盘逐像素取色 */
  rgb: number | null;
  /** 色块在 System 图中的取样起点（rgb 为 null 时有效） */
  src: { x: number; y: number } | null;
}

// === 原生字体几何 ===

/** 共享的测量上下文（只用于 measureText） */
let measureCtx: CanvasRenderingContext2D | null = null;

function getMeasureContext(): CanvasRenderingContext2D {
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d')!;
  }
  return measureCtx;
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

/** 原生字体几何缓存；只缓存检测成功的字体 */
const geometryCache = new Map<string, NativeGeometry>();

function getNativeGeometry(family: string): NativeGeometry {
  const cached = geometryCache.get(family);
  if (cached) return cached;

  const detected = detectNativeSize(family);
  const size = detected ?? FONT_HEIGHT;
  const ctx = getMeasureContext();
  ctx.font = `${size}px "${family}"`;
  // 按 12px 字形的墨迹顶部对齐：点阵字体的字体度量往往比实际墨迹大 1~2px
  const inkAscent = Math.round(ctx.measureText('永').actualBoundingBoxAscent);
  const metrics = ctx.measureText('Mg');
  const ascent =
    inkAscent > 0 ? inkAscent : Math.ceil(metrics.fontBoundingBoxAscent ?? size * 0.8);
  const geo: NativeGeometry = { family, size, ascent };
  // 字体尚未加载时不要缓存回退几何，等它真正可用后重新检测
  if (detected !== null) geometryCache.set(family, geo);
  return geo;
}

// === 排版 ===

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

/** 解析一个字符最终用哪个字体绘制、占多宽 */
function resolveGlyph(
  ch: string,
  baseFontId: BitmapFontId,
  config: CustomFontConfig,
): { isFull: boolean; bitmapFontId: BitmapFontId; nativeFamily: string | null } {
  const code = ch.codePointAt(0) ?? 0;
  const baseInfo = findGlyph(baseFontId, code);
  const baseBitmapId = baseInfo.sourceFontId ?? baseFontId;
  const replacement = replacementFor(config, baseFontId, baseInfo.sourceFontId);
  if (replacement) {
    if (replacement.source === 'builtin') {
      // 显式换成另一个内置位图字体：用它自己的回退链重新取字形与宽度
      if (isBitmapFontId(replacement.family)) {
        return {
          isFull: findGlyph(replacement.family, code).isFull,
          bitmapFontId: replacement.family,
          nativeFamily: null,
        };
      }
    } else {
      return {
        isFull: baseInfo.isFull,
        bitmapFontId: baseBitmapId,
        nativeFamily: replacement.family,
      };
    }
  }
  return { isFull: baseInfo.isFull, bitmapFontId: baseBitmapId, nativeFamily: null };
}

/**
 * 按内置位图字体的回退链排版一行
 *
 * 默认宽度来自位图字形的 isFull 标志（12/6）；
 * 如果某个环节被显式替换成另一个内置位图字体，则按替换字体的字形宽度排版。
 */
function layoutLine(
  line: ParsedLine,
  bitmapFontId: BitmapFontId,
  colorSource: TextColorSource | null,
  config: CustomFontConfig,
): LineLayout {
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
      const resolved = resolveGlyph(ch, bitmapFontId, config);
      const w = resolved.isFull ? FULL_WIDTH : HALF_WIDTH;
      glyphs.push({
        ch,
        x: Math.round(penX),
        w,
        isFull: resolved.isFull,
        bitmapFontId: resolved.bitmapFontId,
        nativeFamily: resolved.nativeFamily,
        rgb: paint.rgb,
        colorIndex: paint.colorIndex,
      });
      penX += w;
    }
  }
  return {
    glyphs,
    width: Math.max(0, penX),
    fills,
  };
}

// === 绘制 ===

/** 读取 System 图里一个 16×16 色块的像素 */
function readColorBlock(
  systemCanvas: HTMLCanvasElement,
  x: number,
  y: number,
): Uint8ClampedArray {
  const ctx = systemCanvas.getContext('2d', { willReadFrequently: true })!;
  return ctx.getImageData(x, y, 16, 16).data;
}

/** 原生字形画布缓存（同一字体、字符、颜色只栅格化一次） */
const nativeGlyphCache = new Map<string, HTMLCanvasElement>();
const NATIVE_GLYPH_CACHE_MAX = 2048;

/**
 * 栅格化一个原生字形为 12px 高的 1-bit 画布
 *
 * 字形格宽度为 12/6；颜色可以整字统一，也可以按像素位置从 System 色块取。
 */
function getNativeGlyph(
  ch: string,
  w: number,
  family: string,
  paint: LayerPaint,
  colorSource: TextColorSource | null,
): HTMLCanvasElement {
  const rendererId = colorSource?.rendererId ?? 0;
  const paintKey =
    paint.rgb !== null
      ? `solid:${paint.rgb}`
      : paint.src
        ? `src:${paint.src.x},${paint.src.y}`
        : 'none';
  const key = `${family}|${ch}|${w}|${paintKey}|${rendererId}`;
  const cached = nativeGlyphCache.get(key);
  if (cached) return cached;

  const geo = getNativeGeometry(family);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = FONT_HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.font = `${geo.size}px "${family}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(ch, 0, geo.ascent);
  const src = ctx.getImageData(0, 0, w, FONT_HEIGHT).data;

  const block =
    paint.rgb === null && paint.src && colorSource
      ? readColorBlock(colorSource.systemCanvas, paint.src.x, paint.src.y)
      : null;
  const solidR = paint.rgb !== null ? (paint.rgb >> 16) & 0xff : 0;
  const solidG = paint.rgb !== null ? (paint.rgb >> 8) & 0xff : 0;
  const solidB = paint.rgb !== null ? paint.rgb & 0xff : 0;

  const out = ctx.createImageData(w, FONT_HEIGHT);
  const dst = out.data;
  for (let py = 0; py < FONT_HEIGHT; py++) {
    for (let px = 0; px < w; px++) {
      const alpha = src[(py * w + px) * 4 + 3];
      if (alpha < CRISP_ALPHA_THRESHOLD) continue;
      const idx = (py * w + px) * 4;
      if (block) {
        // 字形内像素位置直接对应 System 16×16 色块
        const si = (Math.min(15, py) * 16 + Math.min(15, px)) * 4;
        dst[idx] = block[si];
        dst[idx + 1] = block[si + 1];
        dst[idx + 2] = block[si + 2];
        // 色块像素是透明色（alpha=0）时不绘制
        dst[idx + 3] = block[si + 3];
      } else {
        dst[idx] = solidR;
        dst[idx + 1] = solidG;
        dst[idx + 2] = solidB;
        dst[idx + 3] = 255;
      }
    }
  }
  ctx.putImageData(out, 0, 0);

  if (nativeGlyphCache.size >= NATIVE_GLYPH_CACHE_MAX) nativeGlyphCache.clear();
  nativeGlyphCache.set(key, canvas);
  return canvas;
}

/** 取一个字形对应的内置位图画布（ExFont、替换字符、未替换环节都走这里） */
function getBitmapGlyphFor(
  glyph: PlacedGlyph,
  paint: LayerPaint,
  colorSource: TextColorSource | null,
): HTMLCanvasElement {
  return getBitmapGlyph(
    glyph.ch,
    paint.src?.x ?? 0,
    paint.src?.y ?? 0,
    colorSource?.systemCanvas ?? null,
    glyph.bitmapFontId,
    colorSource?.rendererId ?? 0,
    paint.rgb ?? undefined,
  );
}

/** 文字层的着色方式 */
function textPaintFor(glyph: PlacedGlyph, colorSource: TextColorSource | null): LayerPaint {
  if (glyph.rgb !== null) return { rgb: glyph.rgb, src: null };
  if (colorSource) return { rgb: null, src: colorSource.getColorSrcPos(glyph.colorIndex) };
  return { rgb: DEFAULT_TEXT_RGB, src: null };
}

/** 阴影层的着色方式 */
function shadowPaintFor(colorSource: TextColorSource | null): LayerPaint {
  return colorSource
    ? { rgb: null, src: colorSource.shadowSrcPos }
    : { rgb: 0x000000, src: null };
}

/**
 * 查某个位图环节是否配置了替换字体
 *
 * 主字段 family 作用于当前语言的基准字体（回退链第一项）；
 * chain 里显式配置的环节优先。
 */
function replacementFor(
  config: CustomFontConfig,
  baseFontId: BitmapFontId,
  sourceFontId: BitmapFontId | null,
): CustomFontEntry | null {
  if (!sourceFontId) return null;
  const chained = config.chain?.[sourceFontId];
  if (chained?.family) return chained;
  if (sourceFontId === baseFontId && config.family) {
    return { source: config.source, label: config.label, family: config.family };
  }
  return null;
}

/** 绘制一个字形（原生替换或内置位图） */
function drawGlyph(
  ctx: CanvasRenderingContext2D,
  glyph: PlacedGlyph,
  originX: number,
  lineTop: number,
  paint: LayerPaint,
  colorSource: TextColorSource | null,
  isShadow: boolean,
): void {
  const x = originX + glyph.x + (isShadow ? 1 : 0);
  const y = lineTop + (isShadow ? 1 : 0);
  if (glyph.nativeFamily) {
    ctx.drawImage(
      getNativeGlyph(glyph.ch, glyph.w, glyph.nativeFamily, paint, colorSource),
      x,
      y,
    );
  } else {
    ctx.drawImage(getBitmapGlyphFor(glyph, paint, colorSource), x, y);
  }
}

export interface CustomFontRenderOptions {
  ctx: CanvasRenderingContext2D;
  text: string;
  x: number;
  y: number;
  /** 字体替换设置 */
  font: CustomFontConfig;
  /** 当前语言的基准位图字体，决定回退链与字形宽度 */
  bitmapFontId: BitmapFontId;
  /** 文字取色来源；null 时一律白色兜底、阴影黑色 */
  colorSource: TextColorSource | null;
  /** 收集 \r / \p 标出的填充区域（画布坐标） */
  onFillRegion?: (region: FillRegion) => void;
}

/** 是否配置了任何字体替换（主字体或回退链环节） */
export function hasCustomFontReplacement(font: CustomFontConfig): boolean {
  if (font.family) return true;
  return !!font.chain && Object.keys(font.chain).length > 0;
}

/** 用替换字体绘制 RPG 文本（阴影先画、文字后画，避免阴影盖住字形内部像素） */
export function renderCustomFontText(opts: CustomFontRenderOptions): void {
  const { ctx, text, x, y, font, bitmapFontId, colorSource, onFillRegion } = opts;
  if (!hasCustomFontReplacement(font)) return;

  const lineHeight = Math.max(1, FONT_HEIGHT + font.lineSpacing);
  const lines = parseText(text);
  ctx.imageSmoothingEnabled = false;

  // 先排版所有行，顺便收集填充区域
  const rows = lines.map((line, li) => {
    const lineTop = y + li * lineHeight;
    const layout = layoutLine(line, bitmapFontId, colorSource, font);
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
  if (font.shadow) {
    const paint = shadowPaintFor(colorSource);
    for (const { layout, lineTop } of rows) {
      for (const glyph of layout.glyphs) {
        drawGlyph(ctx, glyph, x, lineTop, paint, colorSource, true);
      }
    }
  }

  // 第二趟：文字
  for (const { layout, lineTop } of rows) {
    for (const glyph of layout.glyphs) {
      drawGlyph(
        ctx,
        glyph,
        x,
        lineTop,
        textPaintFor(glyph, colorSource),
        colorSource,
        false,
      );
    }
  }
}

/**
 * 计算替换字体文本绘制后的总尺寸（用于自适应窗口大小）
 *
 * 与 renderCustomFontText 使用同一套逐字形解析，
 * 显式换成内置位图字体时也能得到正确的 12/6 宽度。
 */
export function measureCustomFontTextBounds(
  text: string,
  font: CustomFontConfig,
  bitmapFontId: BitmapFontId,
): { width: number; height: number } {
  const lineHeight = Math.max(1, FONT_HEIGHT + font.lineSpacing);
  const lines = parseText(text);
  let maxW = 0;
  for (const line of lines) {
    maxW = Math.max(maxW, layoutLine(line, bitmapFontId, null, font).width);
  }
  return {
    width: Math.ceil(maxW),
    height: (lines.length - 1) * lineHeight + FONT_HEIGHT,
  };
}
