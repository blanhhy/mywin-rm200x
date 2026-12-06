import { useMemo, useState } from 'react';
import { useStore } from '../../store/useStore';
import { loadImage, computeWindowSize } from '../../engine/messageWindow';
import { dataUrlToBytes, parsePalette0 } from '../../engine/transparentColorInference';
import { readPictureDataUrl } from '../../engine/workspace';
import { canvasTo8bitPNG, pickTransparentColor } from '../../engine/pngExporter';
import { InferredImageRenderer } from '../../engine/systemImage';
import {
  RPG_CONSTANTS,
  type BackgroundMode,
  type StretchMode,
  type SystemImageRef,
} from '../../types';
import SystemPicker, { type SystemPickerValue } from '../pickers/SystemPicker';
import BackgroundFrameEditor, { type TileRect } from '../BackgroundFrameEditor';
import Modal from '../Modal';

export default function BackgroundTab() {
  const {
    config,
    updateConfig,
    applyReferenceBackground,
    applyMaskBackground,
    workspace,
    saveAssetToWorkspace,
    selectedPicture,
    syncSelfSustainBackground,
  } = useStore();
  const [systemPickerOpen, setSystemPickerOpen] = useState(false);
  const [frameEditorOpen, setFrameEditorOpen] = useState(false);
  const [referenceDragOver, setReferenceDragOver] = useState(false);
  const [maskDragOver, setMaskDragOver] = useState(false);
  /** 待保存的 System 预览图（null 表示未打开"创建 System"弹窗） */
  const [systemPreview, setSystemPreview] = useState<HTMLCanvasElement | null>(null);
  const [systemName, setSystemName] = useState('System');
  const [systemError, setSystemError] = useState<string | null>(null);
  const [systemSaving, setSystemSaving] = useState(false);
  // 预览只取实际有内容的区域：底纹 + 边框，共 64×32
  const systemPreviewUrl = useMemo(() => {
    if (!systemPreview) return '';
    const crop = document.createElement('canvas');
    crop.width = 64;
    crop.height = 32;
    const cctx = crop.getContext('2d');
    if (!cctx) return '';
    cctx.imageSmoothingEnabled = false;
    cctx.drawImage(systemPreview, 0, 0, 64, 32, 0, 0, 64, 32);
    return crop.toDataURL('image/png');
  }, [systemPreview]);

  /** 遮罩依赖屏幕坐标，只在标准 320×80 窗口下可用（与脸图一致） */
  const { width: winWidth, height: winHeight } = computeWindowSize(config);
  const maskAvailable =
    winWidth === RPG_CONSTANTS.MESSAGE_BOX_WIDTH &&
    winHeight === RPG_CONSTANTS.MESSAGE_BOX_HEIGHT;

  /** 应用可视化框选的结果：同时更新角框/边框厚度与底纹区域 */
  const handleFrameApply = (corner: number, edge: number, rect: TileRect) => {
    updateConfig((c) => ({
      ...c,
      backgroundImageCornerThickness: corner,
      backgroundImageEdgeThickness: edge,
      backgroundImageTileRect: rect,
    }));
  };

  /** 以当前推断的底纹/边框生成 System 预览 */
  const handleCreateSystem = () => {
    if (!config.backgroundImage) return;
    const corner = config.backgroundImageCornerThickness;
    const tileRect = config.backgroundImageTileRect ?? { x: corner, y: corner, w: 2, h: 2 };
    const transparentColor = config.backgroundImageUseTransparentColor
      ? config.backgroundImageTransparentColor
      : null;
    const renderer = new InferredImageRenderer(
      config.backgroundImage,
      corner,
      config.backgroundImageEdgeThickness,
      tileRect,
      transparentColor,
    );
    // 只合成背景推断结果（底纹 + 边框），不合成文字配色
    setSystemPreview(renderer.buildSystemImage());
    setSystemName('System');
    setSystemError(null);
  };

  /** 把预览中的 System 图保存到工作区 System 目录 */
  const handleSaveSystem = async () => {
    if (!systemPreview || systemSaving) return;
    const stem = systemName.trim();
    if (!stem) {
      setSystemError('请输入文件名');
      return;
    }
    if (/[\\/:*?"<>|]/.test(stem)) {
      setSystemError('文件名不能包含 \\ / : * ? " < > |');
      return;
    }
    if (!workspace) {
      setSystemError('未打开工作区，无法保存素材');
      return;
    }

    setSystemSaving(true);
    setSystemError(null);
    try {
      // 8 位索引色 PNG：透明色由画面内容自动挑选，不沿用参考图的透明色
      const transparentColor = pickTransparentColor(systemPreview);
      const bytes = await canvasTo8bitPNG(systemPreview, { transparentColor });
      const entry = await saveAssetToWorkspace(
        'System',
        new File([bytes.slice().buffer], `${stem}.png`, { type: 'image/png' }),
      );
      if (!entry) {
        setSystemError('保存失败');
        return;
      }
      setSystemPreview(null);
    } catch (e) {
      setSystemError(String(e) || '保存失败');
    } finally {
      setSystemSaving(false);
    }
  };

  const handleModeChange = (mode: BackgroundMode) => {
    updateConfig((c) => ({ ...c, backgroundMode: mode }));
  };

  /** 自我维持：不满足覆盖条件时仅提示并在渲染中回退；勾选时立即让背景色跟随目标图片 */
  const handleSelfSustainingChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const checked = e.target.checked;
    updateConfig((c) => ({ ...c, backgroundSelfSustaining: checked }));
    if (checked) syncSelfSustainBackground();
  };

  const handleStretchChange = (mode: StretchMode) => {
    updateConfig((c) => ({ ...c, backgroundStretch: mode }));
  };

  const handleSystemApply = (value: SystemPickerValue) => {
    updateConfig((c) => ({
      ...c,
      backgroundSystem: {
        name: value.name,
        image: value.image,
        transparentColor: value.transparentColor,
      } as SystemImageRef,
    }));
  };

  const handleImageUpload = async (file: File) => {
    const url = URL.createObjectURL(file);
    const img = await loadImage(url);

    // 尝试从调色板提取 idx-0 作为透明色（PNG / BMP 同一条路径）
    let palette0: string | null = null;
    try {
      const buffer = await file.arrayBuffer();
      palette0 = parsePalette0(buffer);
    } catch {
      // 解析失败，不使用透明色
    }

    // 上传的文件来自工作区之外，不记录来源文件名
    applyReferenceBackground(img, palette0, null);
  };

  const handleMaskUpload = async (file: File) => {
    const url = URL.createObjectURL(file);
    const img = await loadImage(url);

    let palette0: string | null = null;
    try {
      const buffer = await file.arrayBuffer();
      palette0 = parsePalette0(buffer);
    } catch {
      // 解析失败，不使用透明色
    }

    applyMaskBackground(img, palette0, null);
  };

  const handleReferenceDragOver = (e: React.DragEvent<HTMLLabelElement>) => {
    if (!e.dataTransfer.types.includes('application/x-mywin-picture')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setReferenceDragOver(true);
  };

  const handleReferenceDragLeave = () => setReferenceDragOver(false);

  const handleReferenceDrop = async (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setReferenceDragOver(false);
    const fileName =
      e.dataTransfer.getData('application/x-mywin-picture') ||
      e.dataTransfer.getData('text/plain');
    if (!fileName) return;
    const pic = useStore.getState().pictures.find((p) => p.fileName === fileName);
    if (!pic) return;
    const workspace = useStore.getState().workspace;
    if (!workspace) return;

    let picDataUrl: string;
    try {
      picDataUrl = await readPictureDataUrl(workspace, pic);
    } catch {
      return;
    }
    const img = await loadImage(picDataUrl);
    // 解析调色板 idx-0 作为透明色（PNG / BMP 同一条路径）
    let palette0: string | null = null;
    try {
      palette0 = parsePalette0(dataUrlToBytes(picDataUrl));
    } catch {
      // 解析失败，不使用透明色
    }
    applyReferenceBackground(img, palette0, pic.fileName);
  };

  const handleMaskDragOver = (e: React.DragEvent<HTMLLabelElement>) => {
    if (!e.dataTransfer.types.includes('application/x-mywin-picture')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setMaskDragOver(true);
  };

  const handleMaskDragLeave = () => setMaskDragOver(false);

  const handleMaskDrop = async (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setMaskDragOver(false);
    const fileName =
      e.dataTransfer.getData('application/x-mywin-picture') ||
      e.dataTransfer.getData('text/plain');
    if (!fileName) return;
    const pic = useStore.getState().pictures.find((p) => p.fileName === fileName);
    if (!pic) return;
    const workspace = useStore.getState().workspace;
    if (!workspace) return;

    let picDataUrl: string;
    try {
      picDataUrl = await readPictureDataUrl(workspace, pic);
    } catch {
      return;
    }
    const img = await loadImage(picDataUrl);
    let palette0: string | null = null;
    try {
      palette0 = parsePalette0(dataUrlToBytes(picDataUrl));
    } catch {
      // 解析失败，不使用透明色
    }
    applyMaskBackground(img, palette0, pic.fileName);
  };

  /** 角框边长；底纹框若吸附在左上角角框上则跟着移动 */
  const handleCornerThickness = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    if (Number.isNaN(v)) return;
    const next = Math.max(0, Math.min(RPG_CONSTANTS.BORDER_THICKNESS, Math.floor(v)));
    updateConfig((c) => {
      const prev = c.backgroundImageCornerThickness;
      const current = c.backgroundImageTileRect;
      const tileRect = !current
        ? { x: next, y: next, w: 2, h: 2 }
        : current.x === prev && current.y === prev
          ? { ...current, x: next, y: next }
          : current;
      return {
        ...c,
        backgroundImageCornerThickness: next,
        backgroundImageTileRect: tileRect,
      };
    });
  };

  /** 边框厚度（四边同步） */
  const handleEdgeThickness = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    if (Number.isNaN(v)) return;
    updateConfig((c) => ({
      ...c,
      backgroundImageEdgeThickness: Math.max(
        0,
        Math.min(RPG_CONSTANTS.BORDER_THICKNESS, Math.floor(v)),
      ),
    }));
  };

  const handleTileRectChange = (
    key: 'x' | 'y' | 'w' | 'h',
    value: number,
  ) => {
    if (Number.isNaN(value)) return;
    const normalizedValue = Math.floor(value);
    const tileSizeLimit =
      key === 'w' ? RPG_CONSTANTS.BG_RECT.w : RPG_CONSTANTS.BG_RECT.h;
    const nextValue = key === 'x' || key === 'y'
      ? Math.max(0, normalizedValue)
      : Math.max(1, Math.min(tileSizeLimit, normalizedValue));
    updateConfig((c) => ({
      ...c,
      backgroundImageTileRect: {
        x: c.backgroundImageTileRect?.x ?? c.backgroundImageCornerThickness,
        y: c.backgroundImageTileRect?.y ?? c.backgroundImageCornerThickness,
        w: c.backgroundImageTileRect?.w ?? 2,
        h: c.backgroundImageTileRect?.h ?? 2,
        [key]: nextValue,
      },
    }));
  };

  return (
    <div className="tab-content">
      <div className="field-group">
        <label className="field-label">背景模式</label>
        <div className="radio-stack">
          <label className="radio-row">
            <input
              type="radio"
              name="bg-mode"
              checked={config.backgroundMode === 'transparent'}
              onChange={() => handleModeChange('transparent')}
            />
            透明
          </label>
          <label className="radio-row">
            <input
              type="radio"
              name="bg-mode"
              checked={config.backgroundMode === 'solid'}
              onChange={() => handleModeChange('solid')}
            />
            纯色
          </label>
          <label className="radio-row">
            <input
              type="radio"
              name="bg-mode"
              checked={config.backgroundMode === 'mask'}
              onChange={() => handleModeChange('mask')}
              disabled={!maskAvailable}
              title={!maskAvailable ? '目前无法使用，因为窗口大小不是标准 320×80' : ''}
            />
            图片遮罩
          </label>
          <label className="radio-row">
            <input
              type="radio"
              name="bg-mode"
              checked={config.backgroundMode === 'system'}
              onChange={() => handleModeChange('system')}
            />
            系统背景
          </label>
          <label className="radio-row">
            <input
              type="radio"
              name="bg-mode"
              checked={config.backgroundMode === 'image'}
              onChange={() => handleModeChange('image')}
            />
            参考已有
          </label>
        </div>
      </div>

      {config.backgroundMode === 'solid' && (
        <div className="field-group">
          <label className="field-label">背景色</label>
          <div className="transparent-color-row">
            颜色：
            <input
              type="color"
              value={config.backgroundColor}
              onChange={(e) =>
                updateConfig((c) => ({ ...c, backgroundColor: e.target.value }))
              }
            />
            <code style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
              {config.backgroundColor.toUpperCase()}
            </code>
          </div>
          <div className="checkbox-row">
            <input
              type="checkbox"
              checked={config.backgroundSelfSustaining}
              onChange={handleSelfSustainingChange}
            />
            <span>保持边缘</span>
          </div>
          {config.backgroundSelfSustaining && !selectedPicture && (
            <small className="warning-banner">
              没有目标图片，保持边缘不会生效。
            </small>
          )}
        </div>
      )}

      {config.backgroundMode === 'mask' && (
        <>
          <div className="field-group">
            <label className="field-label">遮罩图片</label>
            <label
              className={`upload-btn ${maskDragOver ? 'drag-over' : ''}`}
              onDragOver={handleMaskDragOver}
              onDragLeave={handleMaskDragLeave}
              onDrop={handleMaskDrop}
            >
              选择图片或从右侧图库拖入…
              <input
                type="file"
                accept="image/png,image/bmp"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleMaskUpload(f);
                }}
              />
            </label>
            {config.backgroundMask && (
              <div className="image-preview">
                <img
                  src={
                    config.backgroundMask instanceof HTMLImageElement
                      ? config.backgroundMask.src
                      : ''
                  }
                  alt="Mask"
                  style={{ maxWidth: 200, imageRendering: 'pixelated' }}
                />
              </div>
            )}
          </div>
          <div className="field-group">
            <label className="field-label">中心坐标</label>
            <div className="tile-rect-row">
              <label>
                X
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundMaskCenterX}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isNaN(v)) return;
                    updateConfig((c) => ({
                      ...c,
                      backgroundMaskCenterX: Math.round(v),
                    }));
                  }}
                />
              </label>
              <label>
                Y
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundMaskCenterY}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isNaN(v)) return;
                    updateConfig((c) => ({
                      ...c,
                      backgroundMaskCenterY: Math.round(v),
                    }));
                  }}
                />
              </label>
            </div>
            <small className="field-hint">
              相对于游戏屏幕（320×240）的坐标，窗口在底部
            </small>
          </div>
          <div className="field-group">
            <div className="checkbox-row">
              <input
                type="checkbox"
                checked={config.backgroundMaskUseTransparentColor}
                onChange={(e) =>
                  updateConfig((c) => ({
                    ...c,
                    backgroundMaskUseTransparentColor: e.target.checked,
                  }))
                }
                disabled={!config.backgroundMaskTransparentColor}
              />
              <span>
                使用透明色
                {config.backgroundMaskTransparentColor
                  ? `（${config.backgroundMaskTransparentColor.toUpperCase()}）`
                  : '（未检测到调色板）'}
              </span>
            </div>
          </div>
          {!maskAvailable && (
            <small className="warning-banner">
              当前窗口不是标准 320×80，图片遮罩不会生效。
            </small>
          )}
        </>
      )}

      {config.backgroundMode === 'system' && (
        <>
          <div className="field-group">
            <label className="field-label">System 图</label>
            <div className="picker-row">
              <button
                type="button"
                className="upload-btn"
                onClick={() => setSystemPickerOpen(true)}
                style={{ flex: 1, justifyContent: 'space-between' }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {config.backgroundSystem.name ?? '- 空 -'}
                </span>
                <span style={{ color: 'var(--color-text-muted)' }}>选择…</span>
              </button>
            </div>
            <div className="transparent-color-row">
              透明色：
              <input
                type="color"
                value={config.backgroundSystem.transparentColor}
                onChange={(e) =>
                  updateConfig((c) => ({
                    ...c,
                    backgroundSystem: {
                      ...c.backgroundSystem,
                      transparentColor: e.target.value,
                    },
                  }))
                }
              />
              <code style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
                {config.backgroundSystem.transparentColor.toUpperCase()}
              </code>
            </div>
            {config.backgroundSystem.image && (
              <div className="system-preview">
                <img
                  src={
                    config.backgroundSystem.image instanceof HTMLImageElement
                      ? config.backgroundSystem.image.src
                      : ''
                  }
                  alt="System"
                  style={{ width: 160, height: 80, imageRendering: 'pixelated' }}
                />
              </div>
            )}
          </div>
        </>
      )}

      {config.backgroundMode === 'image' && (
        <>
          <div className="field-group">
            <label className="field-label">参考图片</label>
            <label
              className={`upload-btn ${referenceDragOver ? 'drag-over' : ''}`}
              onDragOver={handleReferenceDragOver}
              onDragLeave={handleReferenceDragLeave}
              onDrop={handleReferenceDrop}
            >
              选择 Message 图片或从右侧图库拖入…
              <input
                type="file"
                accept="image/png,image/bmp"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleImageUpload(f);
                }}
              />
            </label>
            {config.backgroundImage && (
              <div className="image-preview">
                <img
                  src={
                    config.backgroundImage instanceof HTMLImageElement
                      ? config.backgroundImage.src
                      : ''
                  }
                  alt="Background"
                  style={{ maxWidth: 200, imageRendering: 'pixelated' }}
                />
              </div>
            )}
          </div>
          <div className="field-group">
            <div className="checkbox-row">
              <input
                type="checkbox"
                checked={config.backgroundImageUseTransparentColor}
                onChange={(e) =>
                  updateConfig((c) => ({
                    ...c,
                    backgroundImageUseTransparentColor: e.target.checked,
                  }))
                }
                disabled={!config.backgroundImageTransparentColor}
              />
              <span>
                使用透明色
                {config.backgroundImageTransparentColor
                  ? `（${config.backgroundImageTransparentColor.toUpperCase()}）`
                  : '（未检测到调色板）'}
              </span>
            </div>
          </div>
          <div className="field-group">
            <label className="field-label">边框厚度</label>
            <div className="tile-rect-row">
              <label>
                角
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundImageCornerThickness}
                  onChange={handleCornerThickness}
                  min={0}
                  max={RPG_CONSTANTS.BORDER_THICKNESS}
                />
              </label>
              <label>
                边
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundImageEdgeThickness}
                  onChange={handleEdgeThickness}
                  min={0}
                  max={RPG_CONSTANTS.BORDER_THICKNESS}
                />
              </label>
            </div>
          </div>
          <div className="field-group">
            <label className="field-label">底纹推断</label>
            <small className="field-hint">
              仅支持重复的底纹，选择最小重复单位
            </small>
            <div className="tile-rect-row">
              <label>
                X
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundImageTileRect?.x ?? config.backgroundImageCornerThickness}
                  onChange={(e) => handleTileRectChange('x', Number(e.target.value))}
                  min={0}
                />
              </label>
              <label>
                Y
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundImageTileRect?.y ?? config.backgroundImageCornerThickness}
                  onChange={(e) => handleTileRectChange('y', Number(e.target.value))}
                  min={0}
                />
              </label>
              <label>
                宽
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundImageTileRect?.w ?? 2}
                  onChange={(e) => handleTileRectChange('w', Number(e.target.value))}
                  min={1}
                  max={RPG_CONSTANTS.BG_RECT.w}
                />
              </label>
              <label>
                高
                <input
                  type="number"
                  className="number-input"
                  value={config.backgroundImageTileRect?.h ?? 2}
                  onChange={(e) => handleTileRectChange('h', Number(e.target.value))}
                  min={1}
                  max={RPG_CONSTANTS.BG_RECT.h}
                />
              </label>
            </div>
            <button
              type="button"
              className="upload-btn frame-editor-open-btn"
              onClick={() => setFrameEditorOpen(true)}
              disabled={!config.backgroundImage}
              title="在放大的参照图上框选边框厚度与底纹区域"
            >
              可视化框选
            </button>
            <button
              type="button"
              className="upload-btn frame-editor-open-btn"
              onClick={handleCreateSystem}
              disabled={!config.backgroundImage}
              title="将推断结果固化为 System 图"
            >
              另存为 System
            </button>
          </div>
        </>
      )}

      {config.backgroundMode !== 'transparent' &&
        config.backgroundMode !== 'solid' &&
        config.backgroundMode !== 'mask' && (
        <div className="field-group">
          <label className="field-label">绘制模式</label>
          <div className="radio-stack">
            <label className="radio-row">
              <input
                type="radio"
                name="stretch-mode"
                checked={config.backgroundStretch === 'stretch'}
                onChange={() => handleStretchChange('stretch')}
              />
              拉伸
            </label>
            <label className="radio-row">
              <input
                type="radio"
                name="stretch-mode"
                checked={config.backgroundStretch === 'tile'}
                onChange={() => handleStretchChange('tile')}
              />
              平铺
            </label>
          </div>
        </div>
      )}

      <Modal
        open={systemPreview !== null}
        title="另存为 System"
        onClose={() => {
          if (systemSaving) return;
          setSystemPreview(null);
          setSystemError(null);
        }}
        width={348}
        footer={
          <>
            <button
              className="modal-btn"
              onClick={() => {
                setSystemPreview(null);
                setSystemError(null);
              }}
              disabled={systemSaving}
            >
              取消
            </button>
            <button
              className="modal-btn primary"
              onClick={handleSaveSystem}
              disabled={systemSaving}
            >
              {systemSaving ? '保存中…' : '保存'}
            </button>
          </>
        }
      >
        {/* modal-body 默认是横向 flex，这里改为纵向：预览在上、文件名在下 */}
        <div className="system-dialog-body">
          <div className="field-group">
            <div className="system-preview">
              <img
                src={systemPreviewUrl}
                alt="生成的 System"
                style={{
                  width: 320,
                  height: 160,
                  imageRendering: 'pixelated',
                  // 棋盘格底：便于看清透明区域
                  backgroundImage:
                    'linear-gradient(45deg, rgba(128,128,128,.35) 25%, transparent 25%, transparent 75%, rgba(128,128,128,.35) 75%), linear-gradient(45deg, rgba(128,128,128,.35) 25%, transparent 25%, transparent 75%, rgba(128,128,128,.35) 75%)',
                  backgroundSize: '16px 16px',
                  backgroundPosition: '0 0, 8px 8px',
                }}
              />
            </div>
          </div>
          <div className="field-group">
            <div className="filename-row">
              <input
                className="filename-input"
                value={systemName}
                autoFocus
                onChange={(e) => {
                  setSystemName(e.target.value);
                  setSystemError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSaveSystem();
                }}
                disabled={systemSaving}
              />
              <span className="filename-dot">.png</span>
            </div>
            {systemError && <small className="filename-error">{systemError}</small>}
          </div>
        </div>
      </Modal>

      <SystemPicker
        open={systemPickerOpen}
        currentName={config.backgroundSystem.name}
        currentTransparentColor={config.backgroundSystem.transparentColor}
        onClose={() => setSystemPickerOpen(false)}
        onApply={handleSystemApply}
        title="选择背景 System 图"
      />

      <BackgroundFrameEditor
        open={frameEditorOpen}
        image={config.backgroundImage}
        cornerThickness={config.backgroundImageCornerThickness}
        edgeThickness={config.backgroundImageEdgeThickness}
        tileRect={config.backgroundImageTileRect}
        onClose={() => setFrameEditorOpen(false)}
        onApply={handleFrameApply}
      />
    </div>
  );
}
