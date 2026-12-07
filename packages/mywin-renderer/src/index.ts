export * from './types/index.js';

export {
  computeWindowSize,
  getDefaultBitmapFontId,
  loadImage,
  loadImageBitmap,
  renderMessageWindow,
  type RenderResult,
  type RenderOptions,
} from './engine/messageWindow.js';
export {
  getSystemImageRenderer,
  InferredImageRenderer,
  SystemImageRenderer,
  type WindowRenderer,
} from './engine/systemImage.js';
export {
  BITMAP_FONT_LABELS,
  BITMAP_FONT_LANGUAGE_LABELS,
  BUILTIN_FONT_ENTRIES,
  clearBitmapGlyphCache,
  getBitmapFontFallbackChain,
  isBitmapFontId,
  measureBitmapTextBounds,
  parseText,
  renderBitmapText,
  type BitmapTextRenderOptions,
  type FillRegion,
  type TextColorSource,
} from './engine/bitmapFontRenderer.js';
export {
  renderCustomFontText,
  type CustomFontRenderOptions,
} from './engine/customFontRenderer.js';
export {
  applyTransparentColor,
  parseColor,
  recommendTransparentColor,
  rgbToHex,
} from './engine/colorUtils.js';
export {
  EXFONT_BASE,
  EXFONT_COUNT,
  getExFontGlyphData,
  isExFontCode,
  isExFontLoaded,
  loadExFont,
} from './engine/exfont.js';
export {
  detectImageFormat,
  inferTransparentColor,
  inferTransparentColorFromBuffer,
  parseBMPPalette0,
  parsePNGPalette0,
  parsePalette0,
  type ImageFormat,
  type InferOptions,
} from './engine/transparentColorInference.js';
