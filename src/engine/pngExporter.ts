// 图片导出器：把 canvas 导出为 RPG Maker 2000/2003 兼容的素材文件
//
//   PNG：8 位索引色（bitDepth=8, colorType=3），无 tRNS chunk
//   BMP：8 位索引色（BITMAPINFOHEADER + 256 色调色板）
//
// 两者约定一致：透明色写入调色板 palette[0]，alpha=0 的像素替换为该色。
// 超过 256 色时用中位切分法量化。

import { parseColor, recommendTransparentColor, rgbToHex } from './colorUtils';
import { parsePalette0 } from './transparentColorInference';

export interface ExportOptions {
  /** 透明色（CSS 字符串，如 "#003300"）；alpha=0 的像素会被替换为此色 */
  transparentColor: string;
}

// ── CRC32 ──────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ── zlib 压缩（使用浏览器内置 CompressionStream） ──────
async function zlibCompress(data: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  // 复制到新 ArrayBuffer 以确保类型兼容
  const buf = new Uint8Array(data.length);
  buf.set(data);
  writer.write(buf);
  writer.close();
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

// ── PNG chunk 编码 ─────────────────────────────────────
function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) typeBytes[i] = type.charCodeAt(i);
  const chunk = new Uint8Array(4 + 4 + data.length + 4);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  const crcData = new Uint8Array(4 + data.length);
  crcData.set(typeBytes, 0);
  crcData.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcData));
  return chunk;
}

// ── 颜色量化（简单最近邻） ─────────────────────────────
function quantizeToPalette(
  rgba: Uint8ClampedArray,
  transparentRGB: [number, number, number],
): { palette: Uint8Array; indices: Uint8Array } {
  const n = rgba.length / 4;

  // 收集唯一颜色（RGB，忽略 alpha — 透明色已替换为 transparentColor）
  const colorMap = new Map<number, number>();
  const palette: number[] = [];

  // palette[0] = 透明色
  const tKey = (transparentRGB[0] << 16) | (transparentRGB[1] << 8) | transparentRGB[2];
  palette.push(tKey);
  colorMap.set(tKey, 0);

  let hitLimit = false;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    if (!colorMap.has(key)) {
      if (palette.length >= 256) {
        hitLimit = true;
        break;
      }
      colorMap.set(key, palette.length);
      palette.push(key);
    }
  }

  // 颜色未超过 256，直接映射
  if (!hitLimit) {
    const indices = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      const key = (r << 16) | (g << 8) | b;
      indices[i] = colorMap.get(key) ?? 0;
    }
    const palBytes = new Uint8Array(palette.length * 3);
    for (let i = 0; i < palette.length; i++) {
      palBytes[i * 3] = (palette[i] >> 16) & 0xff;
      palBytes[i * 3 + 1] = (palette[i] >> 8) & 0xff;
      palBytes[i * 3 + 2] = palette[i] & 0xff;
    }
    return { palette: palBytes, indices };
  }

  // 颜色超过 256：用中位切分法量化
  return medianCutQuantize(rgba, transparentRGB);
}

// ── 中位切分量化 ───────────────────────────────────────
interface ColorBox {
  pixels: number[]; // [r,g,b, r,g,b, ...]
  minR: number; maxR: number;
  minG: number; maxG: number;
  minB: number; maxB: number;
  volume: number;
}

function medianCutQuantize(
  rgba: Uint8ClampedArray,
  transparentRGB: [number, number, number],
): { palette: Uint8Array; indices: Uint8Array } {
  const n = rgba.length / 4;

  // 收集所有像素颜色（去除透明色后）
  const pixels: number[] = [];
  const tKey = (transparentRGB[0] << 16) | (transparentRGB[1] << 8) | transparentRGB[2];
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    if (key !== tKey) {
      pixels.push(r, g, b);
    }
  }

  // 初始 box
  const boxes: ColorBox[] = [makeBox(pixels)];
  while (boxes.length < 255) {
    // 找体积最大的 box
    let maxIdx = -1;
    let maxVol = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].volume > maxVol) {
        maxVol = boxes[i].volume;
        maxIdx = i;
      }
    }
    if (maxIdx < 0 || boxes[maxIdx].pixels.length === 0) break;
    const box = boxes[maxIdx];
    const [b1, b2] = splitBox(box);
    if (!b1 || !b2) break;
    boxes.splice(maxIdx, 1, b1, b2);
  }

  // 构建调色板
  const palColors: [number, number, number][] = [[transparentRGB[0], transparentRGB[1], transparentRGB[2]]];
  const palMap = new Map<number, number>();
  palMap.set(tKey, 0);

  for (const box of boxes) {
    if (box.pixels.length === 0) continue;
    let sr = 0, sg = 0, sb = 0;
    const count = box.pixels.length / 3;
    for (let i = 0; i < box.pixels.length; i += 3) {
      sr += box.pixels[i];
      sg += box.pixels[i + 1];
      sb += box.pixels[i + 2];
    }
    const r = Math.round(sr / count);
    const g = Math.round(sg / count);
    const b = Math.round(sb / count);
    const key = (r << 16) | (g << 8) | b;
    if (!palMap.has(key)) {
      palMap.set(key, palColors.length);
      palColors.push([r, g, b]);
    }
  }

  // 构建索引（最近邻映射）
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    if (palMap.has(key)) {
      indices[i] = palMap.get(key)!;
    } else {
      // 最近邻搜索
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let j = 0; j < palColors.length; j++) {
        const dr = r - palColors[j][0];
        const dg = g - palColors[j][1];
        const db = b - palColors[j][2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = j;
        }
      }
      indices[i] = bestIdx;
    }
  }

  const palBytes = new Uint8Array(palColors.length * 3);
  for (let i = 0; i < palColors.length; i++) {
    palBytes[i * 3] = palColors[i][0];
    palBytes[i * 3 + 1] = palColors[i][1];
    palBytes[i * 3 + 2] = palColors[i][2];
  }
  return { palette: palBytes, indices };
}

function makeBox(pixels: number[]): ColorBox {
  let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    if (r < minR) minR = r; if (r > maxR) maxR = r;
    if (g < minG) minG = g; if (g > maxG) maxG = g;
    if (b < minB) minB = b; if (b > maxB) maxB = b;
  }
  return {
    pixels,
    minR, maxR, minG, maxG, minB, maxB,
    volume: (maxR - minR + 1) * (maxG - minG + 1) * (maxB - minB + 1),
  };
}

function splitBox(box: ColorBox): [ColorBox | null, ColorBox | null] {
  if (box.pixels.length < 6) return [box, null];
  const rRange = box.maxR - box.minR;
  const gRange = box.maxG - box.minG;
  const bRange = box.maxB - box.minB;
  let axis: 0 | 1 | 2;
  if (rRange >= gRange && rRange >= bRange) axis = 0;
  else if (gRange >= bRange) axis = 1;
  else axis = 2;

  // 按最长轴排序
  const indices = Array.from({ length: box.pixels.length / 3 }, (_, i) => i);
  indices.sort((a, b) => box.pixels[a * 3 + axis] - box.pixels[b * 3 + axis]);
  const mid = Math.floor(indices.length / 2);

  const p1: number[] = [];
  const p2: number[] = [];
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    const target = i < mid ? p1 : p2;
    target.push(box.pixels[idx * 3], box.pixels[idx * 3 + 1], box.pixels[idx * 3 + 2]);
  }
  return [makeBox(p1), makeBox(p2)];
}

// ── PNG 编码（8 位索引色） ────────────────────────────
async function encodeIndexedPNG(
  indices: Uint8Array,
  width: number,
  height: number,
  palette: Uint8Array,
): Promise<Uint8Array> {
  // PNG signature
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  // IHDR
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bitDepth = 8
  ihdr[9] = 3; // colorType = 3 (indexed)
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // IDAT: 每行前加 filter byte (0 = None)
  const rawData = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++) {
    rawData[y * (width + 1)] = 0; // filter = None
    rawData.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const compressed = await zlibCompress(rawData);

  // 构建最终 PNG
  const chunks = [
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('PLTE', palette),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    png.set(chunk, offset);
    offset += chunk.length;
  }
  return png;
}

// ── BMP 编码（8 位索引色） ────────────────────────────
function encodeIndexedBMP(
  indices: Uint8Array,
  width: number,
  height: number,
  palette: Uint8Array,
): Uint8Array {
  const PALETTE_ENTRIES = 256; // 固定 256 项，未用到的填 0（部分工具会按 256 读取）
  const paletteBytes = PALETTE_ENTRIES * 4; // RGBQUAD
  const offBits = 14 + 40 + paletteBytes;
  const rowBytes = (width + 3) & ~3; // 每行 4 字节对齐
  const pixelBytes = rowBytes * height;
  const file = new Uint8Array(offBits + pixelBytes);
  const view = new DataView(file.buffer);

  // BITMAPFILEHEADER
  file[0] = 0x42; // 'B'
  file[1] = 0x4d; // 'M'
  view.setUint32(2, file.length, true); // bfSize
  view.setUint32(10, offBits, true); // bfOffBits

  // BITMAPINFOHEADER
  view.setUint32(14, 40, true); // biSize
  view.setInt32(18, width, true); // biWidth
  view.setInt32(22, height, true); // biHeight（正数 = 自下而上）
  view.setUint16(26, 1, true); // biPlanes
  view.setUint16(28, 8, true); // biBitCount
  view.setUint32(30, 0, true); // biCompression = BI_RGB
  view.setUint32(34, pixelBytes, true); // biSizeImage
  view.setUint32(38, 0, true); // biXPelsPerMeter
  view.setUint32(42, 0, true); // biYPelsPerMeter
  view.setUint32(46, PALETTE_ENTRIES, true); // biClrUsed
  view.setUint32(50, PALETTE_ENTRIES, true); // biClrImportant

  // 调色板：RGBQUAD = B, G, R, 0（palette 为 RGB 三元组序列，idx 0 = 透明色）
  for (let i = 0; i < PALETTE_ENTRIES; i++) {
    const dst = 54 + i * 4;
    const src = i * 3;
    if (src + 2 < palette.length) {
      file[dst] = palette[src + 2];
      file[dst + 1] = palette[src + 1];
      file[dst + 2] = palette[src];
    }
    file[dst + 3] = 0;
  }

  // 像素数据：自下而上逐行拷贝，行尾补齐
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width;
    const dstRow = offBits + y * rowBytes;
    file.set(indices.subarray(srcRow, srcRow + width), dstRow);
  }

  return file;
}

// ── 公共 API ───────────────────────────────────────────

/**
 * 把 canvas 转成索引色图像：透明像素替换为透明色后量化到 ≤256 色
 *
 * PNG / BMP 共用这一步，保证两种格式的调色板与像素索引完全一致。
 */
function buildIndexedImage(
  canvas: HTMLCanvasElement,
  options: ExportOptions,
): { palette: Uint8Array; indices: Uint8Array; width: number; height: number } {
  const ctx = canvas.getContext('2d')!;
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;

  const transparentRGB = parseColor(options.transparentColor);
  if (!transparentRGB) {
    throw new Error(`无效的透明色: ${options.transparentColor}`);
  }
  const [tr, tg, tb] = transparentRGB;

  // 将透明像素替换为透明色（alpha 设为 255）
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) {
      data[i] = tr;
      data[i + 1] = tg;
      data[i + 2] = tb;
      data[i + 3] = 255;
    }
  }

  const { palette, indices } = quantizeToPalette(data, [tr, tg, tb]);
  return { palette, indices, width: canvas.width, height: canvas.height };
}

/**
 * 统计 canvas 中的唯一颜色数量（透明像素视为同一颜色）
 */
export function countUniqueColors(canvas: HTMLCanvasElement): number {
  const ctx = canvas.getContext('2d')!;
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  const colors = new Set<number>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue; // 透明像素统一跳过
    // 将 RGBA 打包为 32 位整数
    colors.add((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]);
  }
  return colors.size;
}

/**
 * 为索引色导出自动挑选透明色
 *
 * 不沿用参考图 / 用户设置里的透明色：先试 RPG Maker 常用的几个候选色，
 * 取第一个当前画面没有用到的（避免不透明像素被当作透明）；都被占用时
 * 再按 RGB 空间顺序找一个空闲色。
 */
export function pickTransparentColor(canvas: HTMLCanvasElement): string {
  const used = collectOpaqueColors(canvas);
  const candidates = [0x003300, 0x00ff00, 0xff00ff, 0x000000, 0xffffff];
  for (const key of candidates) {
    if (!used.has(key)) {
      return rgbToHex((key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff);
    }
  }
  // 兜底：按固定步长在 RGB 空间里找一个空闲色
  for (let key = 0; key < 0x1000000; key += 0x010101) {
    if (!used.has(key)) {
      return rgbToHex((key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff);
    }
  }
  return recommendTransparentColor();
}

/**
 * 将 canvas 导出为 8 位索引色 PNG（bitDepth=8, colorType=3）
 * - 透明像素（alpha=0）被替换为 transparentColor
 * - 调色板 palette[0] = 透明色
 * - 不输出 tRNS chunk（RPG Maker 约定 palette[0] 即透明色）
 * - 颜色超过 256 色时使用中位切分法量化
 */
export async function canvasTo8bitPNG(
  canvas: HTMLCanvasElement,
  options: ExportOptions,
): Promise<Uint8Array> {
  const { palette, indices, width, height } = buildIndexedImage(canvas, options);
  return encodeIndexedPNG(indices, width, height, palette);
}

/**
 * 将 canvas 导出为 8 位索引色 BMP（BITMAPINFOHEADER + 256 色调色板）
 * - 透明像素（alpha=0）被替换为 transparentColor
 * - 调色板 palette[0] = 透明色（RPG Maker 2000 素材约定）
 * - 像素数据自下而上存放，每行按 4 字节对齐
 */
export function canvasTo8bitBMP(
  canvas: HTMLCanvasElement,
  options: ExportOptions,
): Uint8Array {
  const { palette, indices, width, height } = buildIndexedImage(canvas, options);
  return encodeIndexedBMP(indices, width, height, palette);
}

/**
 * 将 canvas 导出为 RGBA PNG（真彩色，无颜色数量限制）
 * 使用浏览器原生 canvas.toBlob() 编码（与右键保存图片同源），
 * 透明像素保留 alpha 通道
 */
export function canvasToRGBAPNG(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('canvas.toBlob 返回空'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error ?? new Error('FileReader 失败'));
      reader.readAsArrayBuffer(blob);
    }, 'image/png');
  });
}

// ── 透明色推荐（替换模式） ─────────────────────────────

/** 解码 dataURL 中的字节数据 */
function dataUrlToBytes(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const meta = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (!meta.includes('base64')) {
    try {
      return new TextEncoder().encode(decodeURIComponent(payload));
    } catch {
      return null;
    }
  }
  try {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function loadImageElement(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** 收集 canvas 中不透明像素使用的颜色集合（打包为 RGB 整数） */
function collectOpaqueColors(canvas: HTMLCanvasElement): Set<number> {
  const ctx = canvas.getContext('2d')!;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const colors = new Set<number>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
  }
  return colors;
}

/**
 * 从对照图片推荐透明色（替换模式）
 *
 * 1. 索引色文件（PNG / BMP）：读取调色板 index 0（最准确，
 *    兼容 RTP 素材与工具自身的导出产物）；若当前画面已经用到该颜色则跳过
 * 2. 其他格式：统计不透明颜色的面积，从大到小尝试，
 *    优先选择不与当前画面颜色冲突的颜色（避免导出时把画面误判为透明）
 *
 * 仅在图片无法解码时返回 null
 */
export async function recommendTransparentColorFromPicture(
  dataUrl: string,
  renderCanvas: HTMLCanvasElement,
): Promise<string | null> {
  // 策略 1：解析索引色文件的调色板 index 0
  const bytes = dataUrlToBytes(dataUrl);
  if (bytes) {
    const palette0 = parsePalette0(bytes);
    if (palette0) {
      // 画面（文字/边框/遮罩等）可能已经用了这个颜色；
      // 直接沿用会让导出把画面像素误判为透明，此时改走策略 2。
      const rgb = parseColor(palette0);
      const key = rgb ? (rgb[0] << 16) | (rgb[1] << 8) | rgb[2] : -1;
      if (key < 0 || !collectOpaqueColors(renderCanvas).has(key)) return palette0;
    }
  }

  // 策略 2：按面积从大到小尝试
  const img = await loadImageElement(dataUrl);
  if (!img || !img.naturalWidth || !img.naturalHeight) return null;

  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);

  // 统计各颜色面积（仅不透明像素）
  const areas = new Map<number, number>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    areas.set(key, (areas.get(key) ?? 0) + 1);
  }

  // 当前画面实际使用的颜色：作为透明色会导致这些画面像素被误判为透明
  const renderColors = collectOpaqueColors(renderCanvas);

  const sorted = [...areas.entries()].sort((a, b) => b[1] - a[1]);
  for (const [key] of sorted) {
    if (!renderColors.has(key)) {
      return rgbToHex((key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff);
    }
  }
  // 对照图的颜色画面全都在用：退而求其次，从画面未使用的颜色里挑一个
  return pickTransparentColor(renderCanvas);
}

/**
 * 触发浏览器下载
 */
export function downloadPNG(pngData: Uint8Array, filename: string, mime = 'image/png'): void {
  const buf = new ArrayBuffer(pngData.byteLength);
  const view = new Uint8Array(buf);
  view.set(pngData);
  const blob = new Blob([buf], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 导出 canvas 为 8 位 PNG 并下载
 */
export async function exportCanvasAsPNG(
  canvas: HTMLCanvasElement,
  filename: string,
  options: ExportOptions,
): Promise<void> {
  const pngData = await canvasTo8bitPNG(canvas, options);
  downloadPNG(pngData, filename);
}

export { recommendTransparentColor };
