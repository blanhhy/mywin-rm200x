// 位图字体渲染器
//
// 使用 EasyRPG 的 1-bit 位图字体数据，实现与 RPG Maker 200x 完全一致的像素渲染。
// 每个字形直接以像素位图存储，无需任何缩放或抗锯齿处理。
//
// 字体回退链（与 EasyRPG 一致）：
//   RMG2000 → ttyp0 → Shinonome Mincho → Shinonome Gothic → WQY → 替换字符
//   ttyp0 → Shinonome Gothic → WQY → 替换字符
//   Shinonome Gothic → Baekmuk → WQY → 替换字符

import {
  RPG_CONSTANTS,
  DEFAULT_TEXT_RGB,
  type BitmapFontId,
  type CustomFontEntry,
} from '../types/index.js';
import { BITMAP_FONTS, type BitmapFontData } from './bitmap-fonts/index.js';
import { isExFontCode, getExFontGlyphData, EXFONT_BASE } from './exfont.js';

/** 位图字体显示名（用于字体选择器候选） */
export const BITMAP_FONT_LABELS: Record<BitmapFontId, string> = {
  rmg2000: 'RMG2000',
  ttyp0: 'ttyp0',
  shinonomeGothic: '東雲ゴシック',
  shinonomeMincho: '東雲明朝',
  wqy: '文泉驿点阵宋体',
  baekmuk: '백묵 바탕',
};

/**
 * 位图字体对应的目标语言（用于回退链行标签）
 *
 * 同一时间的回退链上不会出现两个同语言字体，
 * 所以行标签只显示语言，字体名留给右侧的当前选择。
 */
export const BITMAP_FONT_LANGUAGE_LABELS: Record<BitmapFontId, string> = {
  rmg2000: '西文',
  ttyp0: '西文',
  shinonomeGothic: '日文',
  shinonomeMincho: '日文',
  wqy: '中文',
  baekmuk: '韩文',
};

/** 字体选择器里的内置位图字体候选项 */
export const BUILTIN_FONT_ENTRIES: CustomFontEntry[] = (
  Object.keys(BITMAP_FONT_LABELS) as BitmapFontId[]
).map((id) => ({
  source: 'builtin',
  label: `${BITMAP_FONT_LABELS[id]}`,
  family: id,
}));

/** 判断字符串是否为内置位图字体 ID */
export function isBitmapFontId(value: string): value is BitmapFontId {
  return Object.prototype.hasOwnProperty.call(BITMAP_FONT_LABELS, value);
}

/** 替换字符的字形（找不到时显示的菱形） */
const REPLACEMENT_GLYPH_DATA = new Uint16Array([96, 240, 504, 924, 1902, 3967, 4031, 1982, 1020, 440, 240, 96]);
const REPLACEMENT_IS_FULL = true;

/**
 * 在位图字体中二分查找字形索引
 * 返回找到的索引，或 -1
 */
function findGlyphIndex(font: BitmapFontData, code: number): number {
  const codes = font.codes;
  let lo = 0;
  let hi = codes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midCode = codes[mid] & 0xffff; // 低 16 位为码点
    if (midCode < code) {
      lo = mid + 1;
    } else if (midCode > code) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * 字体回退链
 * 与 EasyRPG 的 find_*_glyph 函数完全一致（font.cpp:74-132）
 *
 * EasyRPG 回退层级：
 *   find_fallback_glyph: wqy → 替换字符（最终兜底）
 *   find_baekmuk_glyph: baekmuk → fallback(wqy)
 *   find_gothic_glyph: (CP936 先 wqy) → Shinonome Gothic → baekmuk → fallback(wqy)
 *   find_mincho_glyph: (CP936 先 wqy) → Shinonome Mincho → gothic
 *   find_rmg2000_glyph: rmg2000 → ttyp0 → mincho
 *   find_ttyp0_glyph: ttyp0 → gothic
 *
 * 注意：wqy 不是放在最前面就是放在最后（作为 fallback），不会出现在中间。
 * baekmuk 覆盖一些特殊符号（如罗马数字 Ⅰ-Ⅹ），是 wqy 的重要补充。
 */
const FALLBACK_CHAIN: Record<BitmapFontId, BitmapFontId[]> = {
  rmg2000: ['rmg2000', 'ttyp0', 'shinonomeMincho', 'shinonomeGothic', 'baekmuk', 'wqy'],
  ttyp0: ['ttyp0', 'shinonomeGothic', 'baekmuk', 'wqy'],
  shinonomeGothic: ['shinonomeGothic', 'baekmuk', 'wqy'],
  shinonomeMincho: ['shinonomeMincho', 'shinonomeGothic', 'baekmuk', 'wqy'],
  wqy: ['wqy', 'shinonomeGothic', 'baekmuk'],
  baekmuk: ['baekmuk', 'wqy'],
};

/** 取得某个位图字体的回退链（只读） */
export function getBitmapFontFallbackChain(fontId: BitmapFontId): readonly BitmapFontId[] {
  return FALLBACK_CHAIN[fontId];
}

/** 字形查找结果 */
interface GlyphResult {
  /** 像素数据：12 行，每行一个 uint16（bit 0 = 最左列） */
  data: Uint16Array | number[];
  /** 是否全角（true=12px 宽，false=6px 宽） */
  isFull: boolean;
  /** 实际命中的位图字体；ExFont 或替换字符为 null */
  sourceFontId: BitmapFontId | null;
}

/**
 * 查找字形：在回退链中依次查找
 * ExFont 码点（U+F000..U+F033）直接从 exfont.png 提取，不经过位图字体回退链
 */
export function findGlyph(fontId: BitmapFontId, code: number): GlyphResult {
  // ExFont 字形：从 exfont.png 提取 1-bit mask
  if (isExFontCode(code)) {
    const data = getExFontGlyphData(code);
    if (data) {
      return { data, isFull: true, sourceFontId: null }; // ExFont 字形固定 12×12（全角宽度）
    }
    // exfont 未加载时回退到替换字符
    return { data: REPLACEMENT_GLYPH_DATA, isFull: REPLACEMENT_IS_FULL, sourceFontId: null };
  }

  const chain = FALLBACK_CHAIN[fontId];
  for (const fid of chain) {
    const font = BITMAP_FONTS[fid];
    if (!font) continue;
    const idx = findGlyphIndex(font, code);
    if (idx >= 0) {
      const packed = font.codes[idx];
      const isFull = (packed & 0x10000) !== 0;
      // 提取 12 行像素数据
      const offset = idx * 12;
      const data = font.pixels.subarray(offset, offset + 12);
      return { data, isFull, sourceFontId: fid };
    }
  }
  // 回退到替换字符
  return { data: REPLACEMENT_GLYPH_DATA, isFull: REPLACEMENT_IS_FULL, sourceFontId: null };
}

// === 字形缓存 ===
const glyphCache = new Map<string, HTMLCanvasElement>();

/**
 * 缓存条目上限（兜底）
 *
 * 正常情况下同一 (图片, 透明色) 复用同一个渲染器，rendererId 稳定，
 * 条目数收敛在「字形 × 色块位置 × 字体」的量级；这里只是保证任何
 * 新增缓存键的路径都不会让缓存无界增长。
 */
const GLYPH_CACHE_MAX = 8192;

/**
 * 渲染单个位图字形为 canvas
 *
 * 与 EasyRPG Font::RenderImpl 完全一致的着色逻辑：
 * 字形位图作为 alpha mask，颜色来自 System 图色块的对应像素位置。
 * 即文字每个点亮像素 (dx, dy) 取 System 图 (srcX + dx, srcY + dy) 的颜色。
 * 色块本身 16×16，每个像素颜色可能不同（渐变/纹理），不能用单色填充。
 *
 * solidRGB 非空时（\c[RRGGBB] 显式颜色），不走 System 图取样，
 * 所有点亮像素统一用该颜色填充。
 *
 * @param ch 字符
 * @param srcX 色块在 System 图中的取样起点 x
 * @param srcY 色块在 System 图中的取样起点 y
 * @param systemCanvas 处理后的 System 图 canvas（透明色已应用）
 * @param fontId 位图字体 ID
 * @param solidRGB 显式颜色 0xRRGGBB；提供时忽略 srcX / srcY
 */
export function getBitmapGlyph(
  ch: string,
  srcX: number,
  srcY: number,
  systemCanvas: HTMLCanvasElement | null,
  fontId: BitmapFontId,
  rendererId: number,
  solidRGB?: number,
): HTMLCanvasElement {
  const cacheKey = solidRGB !== undefined
    ? `${ch}|solid:${solidRGB}|${fontId}`
    : `${ch}|${srcX},${srcY}|${fontId}|${rendererId}`;
  const cached = glyphCache.get(cacheKey);
  if (cached) return cached;

  const code = ch.codePointAt(0) || 0;
  const { data, isFull } = findGlyph(fontId, code);

  const width = isFull ? RPG_CONSTANTS.FULL_WIDTH : RPG_CONSTANTS.HALF_WIDTH; // 12 or 6
  const height = RPG_CONSTANTS.FONT_HEIGHT; // 12

  // 取样模式下从 System 图取出对应区域的像素数据（width × 12，起点 (srcX, srcY)）
  let sysData: Uint8ClampedArray | null = null;
  if (solidRGB === undefined && systemCanvas) {
    const sysCtx = systemCanvas.getContext('2d', { willReadFrequently: true })!;
    sysData = sysCtx.getImageData(srcX, srcY, width, height).data;
  }
  // 兜底：既没有显式颜色，也无法从 System 图取色时，用白色绘制
  const solidR = solidRGB !== undefined ? (solidRGB >> 16) & 0xff : 0xff;
  const solidG = solidRGB !== undefined ? (solidRGB >> 8) & 0xff : 0xff;
  const solidB = solidRGB !== undefined ? solidRGB & 0xff : 0xff;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = RPG_CONSTANTS.LINE_HEIGHT; // 16，但字形只占上方 12px
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;

  // 直接操作像素数据，性能最优
  const imageData = ctx.createImageData(width, height);
  const pixels = imageData.data;

  for (let y = 0; y < height; y++) {
    const row = data[y] || 0;
    for (let x = 0; x < width; x++) {
      const bit = row & (1 << x);
      const idx = (y * width + x) * 4;
      if (bit) {
        if (sysData) {
          // 按位置对应取 System 图色块的像素颜色
          const sIdx = (y * width + x) * 4;
          pixels[idx] = sysData[sIdx];
          pixels[idx + 1] = sysData[sIdx + 1];
          pixels[idx + 2] = sysData[sIdx + 2];
          // 色块像素是透明色（alpha=0）时不绘制：阴影色为透明色时阴影应不可见
          pixels[idx + 3] = sysData[sIdx + 3];
        } else {
          pixels[idx] = solidR;
          pixels[idx + 1] = solidG;
          pixels[idx + 2] = solidB;
          pixels[idx + 3] = 255;
        }
      }
      // 透明像素 alpha=0（已由 createImageData 初始化）
    }
  }

  ctx.putImageData(imageData, 0, 0);

  // 条目数超限时整体清空
  if (glyphCache.size >= GLYPH_CACHE_MAX) glyphCache.clear();
  glyphCache.set(cacheKey, canvas);
  return canvas;
}

/** 清空位图字形缓存 */
export function clearBitmapGlyphCache(): void {
  glyphCache.clear();
}

/**
 * 计算位图字体文本绘制后的总尺寸（用于自适应窗口大小）
 * 与 renderBitmapText 使用相同的字形宽度逻辑（基于 findGlyph 的实际 isFull）
 */
export function measureBitmapTextBounds(
  text: string,
  fontId: BitmapFontId,
  lineHeight: number = RPG_CONSTANTS.LINE_HEIGHT,
): { width: number; height: number } {
  const lines = parseText(text);
  let maxW = 0;
  for (const line of lines) {
    let w = 0;
    for (const seg of line.segments) {
      if (seg.fillKind !== undefined) {
        w += seg.fillKind === 'half' ? RPG_CONSTANTS.HALF_WIDTH : 1;
        continue;
      }
      for (const ch of seg.text) {
        const code = ch.codePointAt(0) || 0;
        const { isFull } = findGlyph(fontId, code);
        w += isFull ? RPG_CONSTANTS.FULL_WIDTH : RPG_CONSTANTS.HALF_WIDTH;
      }
    }
    if (w > maxW) maxW = w;
  }
  // 最后一行只需 FONT_HEIGHT（12px），不需整行 lineHeight（16px）的行间距
  // 这样自适应高度在 padding=0 时文字能紧贴边缘，无尾部空白
  return {
    width: maxW,
    height: (lines.length - 1) * lineHeight + RPG_CONSTANTS.FONT_HEIGHT,
  };
}

/**
 * 文字取色来源（System 配色）
 *
 * 为 null 时表示没有可用的 System 配色，文字一律用白色兜底、阴影用黑色。
 * 这是"白色是兜底色"规则的落点：即使 \c[n] 指定了配色索引，取不到
 * System 图也只能回退白色。
 */
export interface TextColorSource {
  /** System 图处理后的 canvas（用于按像素位置取色） */
  systemCanvas: HTMLCanvasElement;
  /** SystemImageRenderer 的唯一 ID（用于缓存键） */
  rendererId: number;
  /** 根据颜色索引返回色块在 System 图中的取样起点 */
  getColorSrcPos: (index: number) => { x: number; y: number };
  /** 阴影色块在 System 图中的取样起点 */
  shadowSrcPos: { x: number; y: number };
}

export interface BitmapTextRenderOptions {
  ctx: CanvasRenderingContext2D;
  text: string;
  x: number;
  y: number;
  /** 文字取色来源；null 时文字白色兜底、阴影黑色 */
  colorSource: TextColorSource | null;
  drawShadow?: boolean;
  lineHeight?: number;
  fontId: BitmapFontId;
  /** 收集 \r / \p 标出的填充区域（画布坐标） */
  onFillRegion?: (region: FillRegion) => void;
}

/**
 * 绘制位图字体文字
 * 每行高度 16px，字形高度 12px
 * 阴影：右下偏移 1px
 *
 * 着色逻辑与 EasyRPG Font::RenderImpl 一致：
 * 字形作为 alpha mask，颜色按位置对应取自 System 图的 16×16 色块
 * 没有 System 配色时一律白色兜底（\c[RRGGBB] 扩展语法仍然生效）
 */
export function renderBitmapText(opts: BitmapTextRenderOptions): void {
  const {
    ctx,
    text,
    x,
    y,
    colorSource,
    drawShadow = true,
    lineHeight = RPG_CONSTANTS.LINE_HEIGHT,
    fontId,
    onFillRegion,
  } = opts;

  const lines = parseText(text);
  ctx.imageSmoothingEnabled = false;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const lineY = y + li * lineHeight;
    let curX = x;
    for (const seg of line.segments) {
      // 填充分隔：不画字形，只占位并记录区域，由调用方填充参考图像素
      if (seg.fillKind !== undefined) {
        const w = seg.fillKind === 'half' ? RPG_CONSTANTS.HALF_WIDTH : 1;
        const expandY = seg.fillExpandY ?? 0;
        onFillRegion?.({
          x: curX,
          y: lineY - expandY,
          w,
          h: RPG_CONSTANTS.FONT_HEIGHT + expandY * 2,
        });
        curX += w;
        continue;
      }
      // \c[RRGGBB] 显式颜色优先；没有 System 配色时用白色兜底
      const mainSolid = colorSource ? seg.rgb : seg.rgb ?? DEFAULT_TEXT_RGB;
      const srcPos = colorSource ? colorSource.getColorSrcPos(seg.color) : null;
      for (const ch of seg.text) {
        const mainGlyph = getBitmapGlyph(
          ch,
          srcPos?.x ?? 0,
          srcPos?.y ?? 0,
          colorSource?.systemCanvas ?? null,
          fontId,
          colorSource?.rendererId ?? 0,
          mainSolid,
        );
        const w = mainGlyph.width; // 字形实际宽度（全角 12px / 半角 6px）
        if (drawShadow) {
          const shadowGlyph = getBitmapGlyph(
            ch,
            colorSource?.shadowSrcPos.x ?? 0,
            colorSource?.shadowSrcPos.y ?? 0,
            colorSource?.systemCanvas ?? null,
            fontId,
            colorSource?.rendererId ?? 0,
            colorSource ? undefined : 0x000000,
          );
          ctx.drawImage(shadowGlyph, curX + 1, lineY + 1);
        }
        ctx.drawImage(mainGlyph, curX, lineY);
        curX += w;
      }
    }
  }
}

// === 文本解析（从 textRenderer 复制，避免循环依赖） ===
//
// 支持 RPG Maker 2000/2003 全部消息控制字符：
//   \c[n] / \C[n]  颜色（n=0..19，>19 回到 0，空 [] 等价 \c[0]）
//                   参数可以是 \v[n] 等运行时变量（如 \c[\v[2]]），
//                   此时颜色静态不可知，保持当前颜色
//                   取不到 System 配色时回退白色
//   \c[RRGGBB]      mywin 扩展：6 位 16 进制颜色（可带 #），直接用该颜色绘制
//   \s[n] / \S[n]  文字速度        → 丢弃（静态展示无意义）
//   \n[n] / \N[n]  角色名          → 保留原始代码
//   \v[n] / \V[n]  变量值          → 保留原始代码
//   \\             反斜杠字面量     → '\'
//   \$             显示金钱        → 保留原始代码
//   \!             等待按键        → 丢弃
//   \.             延迟 1/4 秒     → 丢弃
//   \|             延迟 1 秒       → 丢弃
//   \^             不等待按键关闭   → 丢弃
//   \_             半角空格        → ' '
//   \>             加速显示        → 丢弃
//   \<             减速显示        → 丢弃
//   \r             mywin 专用填充分隔：固定占半角字宽 6px，
//   \r[n]          带参数时区域高度上下各扩展 n 像素
//   \p / \p[n]     mywin 专用填充分隔：占 1px 宽、字符高度，带参数同上
//                  覆盖写模式下由调用方从参考图取该位置的像素
//   $A-$Z / $a-$z  ExFont 图标

interface TextSegment {
  /** 普通文字内容（填充标记为空串） */
  text: string;
  /** System 配色索引（0-19）；显式颜色时无意义 */
  color: number;
  /** mywin 扩展：\c[RRGGBB] 指定的显式颜色（0xRRGGBB），否则 undefined */
  rgb?: number;
  /** \r / \p 填充标记的种类（'half' = 半角字符宽，'pixel' = 1px 宽）；普通文字时为 undefined */
  fillKind?: 'half' | 'pixel';
  /** \r[n] / \p[n] 的上下扩展量（像素），无参数时为 0 */
  fillExpandY?: number;
}

interface ParsedLine {
  segments: TextSegment[];
}

/** \r / \p 标记出的填充区域（画布坐标） */
export interface FillRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 扫描 \x[...] 的参数区（bracketIndex 指向左方括号）
 *
 * 与 EasyRPG Game_Message::ParseParam（game_message.cpp:188）一致：
 *   - 参数内可嵌套 \v[n]（含 \v[\v[m]] 多层嵌套），其值运行时才知道
 *   - 遇到非数字即停止数值解析，但仍吞到与之匹配的右方括号
 *   - 没有右方括号时一直吞到行尾
 *
 * 这里只关心"参数原文"和"是否含运行时变量"，具体取值交给调用方判断。
 */
function scanParam(
  rawLine: string,
  bracketIndex: number,
): { end: number; raw: string; runtime: boolean } {
  let i = bracketIndex + 1;
  let runtime = false;
  let stop = false;
  while (i < rawLine.length && rawLine[i] !== ']') {
    const c = rawLine[i];
    if (stop) {
      i++;
      continue;
    }
    if (c >= '0' && c <= '9') {
      i++;
      continue;
    }
    // 嵌套变量：\v[...] 内部可能还有 \v[...]，递归跳过
    if (c === '\\' && (rawLine[i + 1] === 'v' || rawLine[i + 1] === 'V')) {
      let nestedEnd = i + 2;
      if (rawLine[nestedEnd] === '[') {
        nestedEnd = scanParam(rawLine, nestedEnd).end;
      }
      runtime = true;
      i = nestedEnd;
      continue;
    }
    stop = true;
  }
  return {
    end: i < rawLine.length ? i + 1 : i,
    raw: rawLine.slice(bracketIndex + 1, i),
    runtime,
  };
}

export function parseText(text: string): ParsedLine[] {
  const lines: ParsedLine[] = [];
  const rawLines = text.split('\n');
  // 未指定配色时用索引 0；取不到 System 配色时渲染层回退白色
  // 颜色状态跨行保持：\c[n] 的作用域是整个消息，不只是当前行
  let currentColor = 0;
  let currentRGB: number | undefined;
  for (const rawLine of rawLines) {
    const segments: TextSegment[] = [];
    let buf = '';
    let i = 0;
    while (i < rawLine.length) {
      const ch = rawLine[i];
      // ExFont 转义：$A-$Z → 索引 0-25，$a-$z → 索引 26-51
      if (ch === '$') {
        const next = rawLine[i + 1];
        if (next >= 'A' && next <= 'Z') {
          buf += String.fromCodePoint(EXFONT_BASE + (next.charCodeAt(0) - 65));
          i += 2;
          continue;
        }
        if (next >= 'a' && next <= 'z') {
          buf += String.fromCodePoint(EXFONT_BASE + (next.charCodeAt(0) - 97 + 26));
          i += 2;
          continue;
        }
        // $ 后非字母：视为普通 $ 字符
      }
      if (ch === '\\') {
        const next = rawLine[i + 1];
        // 带参数的控制字符：\x[...]
        if (next && 'cCsSnNvV'.indexOf(next) !== -1) {
          if (rawLine[i + 2] === '[') {
            // 逐字符扫描到匹配的 ]，允许参数内嵌套 \v[...]（如 \c[\v[2]]）
            const param = scanParam(rawLine, i + 2);
            const codeEnd = param.end;
            // \c[n] 需要解析颜色
            if (next === 'c' || next === 'C') {
              if (buf) {
                segments.push({ text: buf, color: currentColor, rgb: currentRGB });
                buf = '';
              }
              // 参数含 \v[...]：颜色索引运行时才确定，静态预览无法求值 → 保持原色
              if (!param.runtime) {
                const raw = param.raw.trim();
                const hex = /^#?([0-9a-fA-F]{6})$/.exec(raw);
                if (hex) {
                  // mywin 扩展：6 位 16 进制颜色，直接用该颜色绘制文字
                  currentRGB = parseInt(hex[1], 16);
                  currentColor = 0;
                } else {
                  // 与 RPG_RT 一致：只读取开头的十进制数字，读不到即 0
                  const digits = /^\d+/.exec(raw);
                  const num = digits ? parseInt(digits[0], 10) : 0;
                  currentRGB = undefined;
                  currentColor = num > 19 ? 0 : num;
                }
              }
              i = codeEnd;
              continue;
            }
            // \s[n] 丢弃（纯速度参数，静态展示无意义）
            if (next === 's' || next === 'S') {
              i = codeEnd;
              continue;
            }
            // \n[n] \v[n] 保留原始代码（运行时才有内容）
            buf += rawLine.slice(i, codeEnd);
            i = codeEnd;
            continue;
          }
          // 不带 [ 的 \c 退化为颜色 0；其他不带 [ 的控制字符视为普通文本
          if (next === 'c' || next === 'C') {
            if (buf) {
              segments.push({ text: buf, color: currentColor, rgb: currentRGB });
              buf = '';
            }
            currentColor = 0;
            currentRGB = undefined;
            i += 2;
            continue;
          }
          // \s \n \v 不带 [ 时按普通字符处理
        }
        if (next === '\\') {
          buf += '\\';
          i += 2;
          continue;
        }
        if (next === '_') {
          buf += ' ';
          i += 2;
          continue;
        }
        if (next === '$') {
          // \$ 显示金钱，保留原始代码
          buf += '\\$';
          i += 2;
          continue;
        }
        // mywin 专用填充标记（与 RPG Maker 无关，仅覆盖写模式生效）：
        //   \r 占半角字符宽度（6px），\p 占 1px 宽，高度均为字符高度；
        //   带参数 \r[n] / \p[n] 时区域高度上下各扩展 n 像素
        if (next === 'r' || next === 'p') {
          if (buf) {
            segments.push({ text: buf, color: currentColor, rgb: currentRGB });
            buf = '';
          }
          let expandY = 0;
          let nextIndex = i + 2;
          if (rawLine[i + 2] === '[') {
            const closeIdx = rawLine.indexOf(']', i + 3);
            if (closeIdx !== -1) {
              const num = parseInt(rawLine.slice(i + 3, closeIdx), 10);
              expandY = Number.isNaN(num) ? 0 : Math.max(0, num);
              nextIndex = closeIdx + 1;
            }
          }
          segments.push({
            text: '',
            color: currentColor,
            fillKind: next === 'r' ? 'half' : 'pixel',
            fillExpandY: expandY,
          });
          i = nextIndex;
          continue;
        }
        // 无参数控制字符：\! \. \| \^ \> \< → 丢弃
        if (next && '!.|^<>'.indexOf(next) !== -1) {
          i += 2;
          continue;
        }
      }
      buf += ch;
      i++;
    }
    if (buf) {
      segments.push({ text: buf, color: currentColor, rgb: currentRGB });
    }
    lines.push({ segments });
  }
  return lines;
}
