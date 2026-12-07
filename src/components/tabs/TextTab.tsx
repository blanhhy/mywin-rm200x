import { useState } from 'react';
import { useStore } from '../../store/useStore';
import {
  BITMAP_FONT_LABELS,
  BITMAP_FONT_LANGUAGE_LABELS,
  DEFAULT_CONFIG,
  getBitmapFontFallbackChain,
  getDefaultBitmapFontId,
  type BitmapFontId,
  type SystemImageRef,
} from '../../types';
import SystemPicker, { type SystemPickerValue } from '../pickers/SystemPicker';
import FontPicker, { type FontPickerValue } from '../pickers/FontPicker';

export default function TextTab() {
  const { config, updateConfig } = useStore();
  const [systemPickerOpen, setSystemPickerOpen] = useState(false);
  /** 当前正在为哪个回退链环节选择字体 */
  const [fontTarget, setFontTarget] = useState<BitmapFontId | null>(null);
  /** 回退链默认只展示当前浏览器语言，展开后显示所有环节 */
  const [chainExpanded, setChainExpanded] = useState(false);

  const font = config.customFont;
  const baseFontId = getDefaultBitmapFontId();
  const fontChain = getBitmapFontFallbackChain(baseFontId);
  const visibleChain: readonly BitmapFontId[] = chainExpanded ? fontChain : [baseFontId];

  /** 取某个环节显式配置的替换字体；没有配置时为 null */
  const explicitReplacementFor = (id: BitmapFontId): FontPickerValue | null => {
    const chained = font.chain?.[id];
    if (chained?.family) return chained;
    if (id === baseFontId && font.family) {
      return { source: font.source, label: font.label, family: font.family };
    }
    return null;
  };

  /** 行内展示与选择器默认值：未替换时就是该环节对应的内置字体 */
  const displayEntryFor = (id: BitmapFontId): FontPickerValue =>
    explicitReplacementFor(id) ?? {
      source: 'builtin',
      label: `${BITMAP_FONT_LABELS[id]}`,
      family: id,
    };

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    updateConfig((c) => ({ ...c, text: e.target.value }));
  };

  const handleSystemApply = (value: SystemPickerValue) => {
    updateConfig((c) => ({
      ...c,
      colorSystem: {
        name: value.name,
        image: value.image,
        transparentColor: value.transparentColor,
      } as SystemImageRef,
    }));
  };

  const handleFontApply = (value: FontPickerValue) => {
    if (!fontTarget) return;
    const target = fontTarget;
    updateConfig((c) => {
      // 选回该环节自己的内置字体 = 恢复默认
      const isDefaultBuiltin = value.source === 'builtin' && value.family === target;
      const chain = { ...c.customFont.chain };
      delete chain[target];
      if (target === baseFontId) {
        return {
          ...c,
          customFont: {
            ...c.customFont,
            source: isDefaultBuiltin ? 'local' : value.source,
            label: isDefaultBuiltin ? '' : value.label,
            family: isDefaultBuiltin ? null : value.family,
            chain,
          },
        };
      }
      if (!isDefaultBuiltin) chain[target] = value;
      return { ...c, customFont: { ...c.customFont, chain } };
    });
  };

  const handleLineSpacing = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    if (e.target.value === '' || Number.isNaN(v)) return;
    updateConfig((c) => ({
      ...c,
      customFont: {
        ...c.customFont,
        lineSpacing: Math.min(64, Math.max(-64, Math.round(v))),
      },
    }));
  };

  /** 还原行距（字体与阴影开关保留） */
  const handleRestoreFont = () => {
    updateConfig((c) => ({
      ...c,
      customFont: {
        ...c.customFont,
        lineSpacing: DEFAULT_CONFIG.customFont.lineSpacing,
      },
    }));
  };

  return (
    <div className="tab-content">
      <div className="field-group">
        <textarea
          className="text-input"
          value={config.text}
          onChange={handleTextChange}
          rows={6}
          placeholder={'请输入文本'}
        />
      </div>

      <div className="field-group">
        <label className="field-label">系统配色</label>
        <div className="picker-row">
          <button
            type="button"
            className="upload-btn"
            onClick={() => setSystemPickerOpen(true)}
            style={{ flex: 1, justifyContent: 'space-between' }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {config.colorSystem.name ?? '- 空 -'}
            </span>
            <span style={{ color: 'var(--color-text-muted)' }}>选择…</span>
          </button>
        </div>
        <div className="transparent-color-row">
          透明色：
          <input
            type="color"
            value={config.colorSystem.transparentColor}
            onChange={(e) =>
              updateConfig((c) => ({
                ...c,
                colorSystem: { ...c.colorSystem, transparentColor: e.target.value },
              }))
            }
          />
          <code style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
            {config.colorSystem.transparentColor.toUpperCase()}
          </code>
        </div>
        {config.colorSystem.image && (
          <div className="system-preview">
            <img
              src={
                config.colorSystem.image instanceof HTMLImageElement
                  ? config.colorSystem.image.src
                  : ''
              }
              alt="System"
              style={{ width: 160, height: 80, imageRendering: 'pixelated' }}
            />
          </div>
        )}
      </div>

      <div className="field-group">
        <span className="field-label">字体设置</span>
        {visibleChain.map((id, index) => {
          const entry = displayEntryFor(id);
          return (
            <div className="picker-row" key={id} style={{ marginBottom: 6 }}>
              {index === 0 ? (
                <button
                  type="button"
                  className="section-toggle"
                  onClick={() => setChainExpanded((v) => !v)}
                  title={chainExpanded ? '收起回退链' : '展开全部回退链'}
                  aria-expanded={chainExpanded}
                >
                  {chainExpanded ? '▾' : '▸'}
                </button>
              ) : (
                <span className="section-toggle-spacer" aria-hidden="true" />
              )}
              <span className="field-label">
                {BITMAP_FONT_LANGUAGE_LABELS[id]}
              </span>
              <button
                type="button"
                className="upload-btn"
                onClick={() => setFontTarget(id)}
                style={{ flex: 1, justifyContent: 'space-between' }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {entry.label}
                </span>
                <span style={{ color: 'var(--color-text-muted)' }}>选择…</span>
              </button>
            </div>
          );
        })}
      </div>

      <div className="field-group">
        <div className="size-row">
          <span className="field-label">行距</span>
          <input
            type="number"
            className="number-input"
            value={font.lineSpacing}
            min={-64}
            max={64}
            onChange={handleLineSpacing}
          />
          <span className="field-label">px</span>
        </div>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={font.shadow}
            onChange={(e) =>
              updateConfig((c) => ({
                ...c,
                customFont: { ...c.customFont, shadow: e.target.checked },
              }))
            }
          />
          <span>绘制阴影</span>
        </label>
      </div>

      <div className="field-group">
        <button className="action-btn" onClick={handleRestoreFont}>
          还原设置
        </button>
        <small className="field-hint">把行距还原为默认值。</small>
      </div>

      <SystemPicker
        open={systemPickerOpen}
        currentName={config.colorSystem.name}
        currentTransparentColor={config.colorSystem.transparentColor}
        onClose={() => setSystemPickerOpen(false)}
        onApply={handleSystemApply}
        title="选择配色 System 图"
      />

      <FontPicker
        open={fontTarget !== null}
        current={fontTarget ? displayEntryFor(fontTarget) : null}
        onClose={() => setFontTarget(null)}
        onApply={handleFontApply}
      />
    </div>
  );
}
