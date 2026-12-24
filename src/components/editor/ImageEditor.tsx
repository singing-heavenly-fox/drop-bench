/* ------------------------------------------------------------------
   ImageEditor — pure HTML5 Canvas editor (zero extra deps).
   Supports Rotate 90° L/R, Flip H/V, Interactive Crop (Free / 1:1 /
   16:9 / 4:3 / 9:16), Live Brightness / Contrast / Saturation /
   Grayscale adjustments, Redact (Pixelate or Solid Black) box tool,
   and Undo / Redo history stack.
   ------------------------------------------------------------------ */

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { Icon } from '../icons';
import {
  createOcrSession,
  detectGlobalSkewAngle,
  rotateCanvasWithPaperBg,
  type CloneOcrSession,
} from '../../core/cloneTextEngine';
import { ImageCloneTextOverlay } from './ImageCloneTextOverlay';
import type { EditorHandle } from './types';

interface ImageEditorProps {
  file: File;
  mime: string;
  onDirtyChange: (dirty: boolean) => void;
  onEstimatedSizeChange: (bytes: number | null) => void;
  onErrorChange: (error: string | null) => void;
}

interface Adjustments {
  brightness: number;
  contrast: number;
  saturation: number;
  grayscale: boolean;
}

const DEFAULT_ADJ: Adjustments = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  grayscale: false,
};

type ToolMode = 'none' | 'pan' | 'crop' | 'redact' | 'clone-text';
type CropHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
type RedactStyle = 'pixelate' | 'black';
type AspectPreset = 'free' | '1:1' | '16:9' | '4:3' | '9:16';

interface NormRect {
  x: number; // 0..1 relative to image width
  y: number; // 0..1 relative to image height
  w: number; // 0..1
  h: number; // 0..1
}

interface HistorySnapshot {
  imageData: ImageData;
}

const MAX_HISTORY = 15;

const ASPECT_RATIO_MAP: Record<AspectPreset, number | null> = {
  free: null,
  '1:1': 1,
  '16:9': 16 / 9,
  '4:3': 4 / 3,
  '9:16': 9 / 16,
};

function buildCssFilter(adj: Adjustments): string {
  const parts = [
    `brightness(${adj.brightness}%)`,
    `contrast(${adj.contrast}%)`,
    `saturate(${adj.saturation}%)`,
  ];
  if (adj.grayscale) parts.push('grayscale(100%)');
  return parts.join(' ');
}

function isDefaultAdj(adj: Adjustments): boolean {
  return (
    adj.brightness === 100 &&
    adj.contrast === 100 &&
    adj.saturation === 100 &&
    !adj.grayscale
  );
}

function outputMimeFor(mime: string): { targetMime: string; quality: number } {
  if (mime === 'image/jpeg') return { targetMime: 'image/jpeg', quality: 0.92 };
  if (mime === 'image/webp') return { targetMime: 'image/webp', quality: 0.92 };
  // PNG and GIF fallback to lossless PNG via canvas
  return { targetMime: 'image/png', quality: 1.0 };
}

function cloneImageData(src: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
}

function pixelateRegion(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  blockSize: number,
) {
  const safeW = Math.max(1, Math.round(w));
  const safeH = Math.max(1, Math.round(h));
  const safeX = Math.max(0, Math.round(x));
  const safeY = Math.max(0, Math.round(y));

  const temp = document.createElement('canvas');
  const smallW = Math.max(1, Math.round(safeW / blockSize));
  const smallH = Math.max(1, Math.round(safeH / blockSize));
  temp.width = smallW;
  temp.height = smallH;

  const tctx = temp.getContext('2d');
  if (!tctx) return;
  tctx.imageSmoothingEnabled = false;
  tctx.drawImage(ctx.canvas, safeX, safeY, safeW, safeH, 0, 0, smallW, smallH);

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(temp, 0, 0, smallW, smallH, safeX, safeY, safeW, safeH);
  ctx.restore();
}

export const ImageEditor = forwardRef<EditorHandle, ImageEditorProps>(
  function ImageEditor(
    { file, mime, onDirtyChange, onEstimatedSizeChange, onErrorChange },
    ref,
  ) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const workingCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const originalDataRef = useRef<ImageData | null>(null);

    const [loading, setLoading] = useState(true);
    const [dims, setDims] = useState({ width: 0, height: 0 });
    const [adj, setAdj] = useState<Adjustments>(DEFAULT_ADJ);
    const [tool, setTool] = useState<ToolMode>('none');
    const [zoom, setZoom] = useState<number | 'fit'>('fit');
    const [mobileAdjustOpen, setMobileAdjustOpen] = useState(false);
    const [redactStyle, setRedactStyle] = useState<RedactStyle>('pixelate');
    const [aspect, setAspect] = useState<AspectPreset>('free');
    const [cropRect, setCropRect] = useState<NormRect | null>(null);
    const [draftRect, setDraftRect] = useState<NormRect | null>(null);
    const [historyInfo, setHistoryInfo] = useState({ index: 0, length: 0 });
    const [workRevision, setWorkRevision] = useState(0);
    const [canvasDirty, setCanvasDirty] = useState(false);
    const [manualSkewDeg, setManualSkewDeg] = useState(0);
    const [deskewNotice, setDeskewNotice] = useState<string | null>(null);

    const ocrSessionRef = useRef<CloneOcrSession | null>(null);
    if (!ocrSessionRef.current && typeof document !== 'undefined') {
      ocrSessionRef.current = createOcrSession();
    }

    useEffect(() => {
      return () => {
        void ocrSessionRef.current?.terminate();
        ocrSessionRef.current = null;
      };
    }, []);

    const historyRef = useRef<HistorySnapshot[]>([]);
    const historyIdxRef = useRef<number>(-1);
    const viewportRef = useRef<HTMLDivElement>(null);
    const dragStartRef = useRef<{ x: number; y: number } | null>(null);
    const movingCropRef = useRef<{
      startX: number;
      startY: number;
      orig: NormRect;
    } | null>(null);
    const resizingCropRef = useRef<{
      handle: CropHandle;
      startPt: { x: number; y: number };
      orig: NormRect;
    } | null>(null);
    const panningRef = useRef<{
      startClientX: number;
      startClientY: number;
      scrollLeft: number;
      scrollTop: number;
    } | null>(null);
    const pinchRef = useRef<{
      dist0: number;
      zoom0: number;
      midX0: number;
      midY0: number;
      scrollLeft0: number;
      scrollTop0: number;
    } | null>(null);
    const twoFingerActiveRef = useRef(false);

    const syncPreviewCanvas = useCallback(() => {
      const work = workingCanvasRef.current;
      const preview = canvasRef.current;
      if (!work || !preview) return;
      preview.width = work.width;
      preview.height = work.height;
      const pctx = preview.getContext('2d');
      if (!pctx) return;
      pctx.clearRect(0, 0, preview.width, preview.height);
      pctx.drawImage(work, 0, 0);
      setDims({ width: work.width, height: work.height });
    }, []);

    const pushHistory = useCallback((canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const snap = cloneImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
      const trimmed = historyRef.current.slice(0, historyIdxRef.current + 1);
      trimmed.push({ imageData: snap });
      if (trimmed.length > MAX_HISTORY) {
        trimmed.shift();
      }
      historyRef.current = trimmed;
      historyIdxRef.current = trimmed.length - 1;
      setHistoryInfo({ index: historyIdxRef.current, length: trimmed.length });
      setWorkRevision((r) => r + 1);
    }, []);

    const restoreSnapshot = useCallback(
      (index: number) => {
        const snap = historyRef.current[index];
        const work = workingCanvasRef.current;
        if (!snap || !work) return;
        work.width = snap.imageData.width;
        work.height = snap.imageData.height;
        const ctx = work.getContext('2d');
        if (!ctx) return;
        ctx.putImageData(cloneImageData(snap.imageData), 0, 0);
        historyIdxRef.current = index;
        setHistoryInfo({ index, length: historyRef.current.length });
        setManualSkewDeg(0);
        setDeskewNotice(null);
        setWorkRevision((r) => r + 1);
        setCanvasDirty(index > 0);
        syncPreviewCanvas();
      },
      [syncPreviewCanvas],
    );

    const renderExportCanvas = useCallback((): HTMLCanvasElement | null => {
      const work = workingCanvasRef.current;
      if (!work) return null;
      const source =
        Math.abs(manualSkewDeg) > 0.05
          ? rotateCanvasWithPaperBg(work, manualSkewDeg)
          : work;
      const out = document.createElement('canvas');
      out.width = source.width;
      out.height = source.height;
      const ctx = out.getContext('2d');
      if (!ctx) {
        if (source !== work) {
          source.width = 0;
          source.height = 0;
        }
        return null;
      }
      ctx.filter = buildCssFilter(adj);
      ctx.drawImage(source, 0, 0);
      if (source !== work) {
        source.width = 0;
        source.height = 0;
      }
      return out;
    }, [adj, manualSkewDeg]);

    // Load original image once
    useEffect(() => {
      let cancelled = false;
      const url = URL.createObjectURL(file);
      const img = new Image();

      img.onload = () => {
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        const work = document.createElement('canvas');
        work.width = img.naturalWidth;
        work.height = img.naturalHeight;
        const ctx = work.getContext('2d');
        if (!ctx) {
          onErrorChange('Could not initialize canvas context.');
          URL.revokeObjectURL(url);
          return;
        }
        ctx.drawImage(img, 0, 0);
        workingCanvasRef.current = work;
        originalDataRef.current = cloneImageData(
          ctx.getImageData(0, 0, work.width, work.height),
        );
        historyRef.current = [{ imageData: cloneImageData(originalDataRef.current) }];
        historyIdxRef.current = 0;
        setHistoryInfo({ index: 0, length: 1 });
        setWorkRevision((r) => r + 1);
        setDims({ width: work.width, height: work.height });
        setLoading(false);
        URL.revokeObjectURL(url);
      };

      img.onerror = () => {
        if (!cancelled) {
          onErrorChange('Failed to decode image file.');
          setLoading(false);
        }
        URL.revokeObjectURL(url);
      };

      img.src = url;
      return () => {
        cancelled = true;
        URL.revokeObjectURL(url);
      };
    }, [file, onErrorChange]);

    // Draw preview canvas whenever loading finishes
    useEffect(() => {
      if (!loading) {
        syncPreviewCanvas();
      }
    }, [loading, syncPreviewCanvas]);

    // Dirty flag
    useEffect(() => {
      if (loading) return;
      onDirtyChange(canvasDirty || !isDefaultAdj(adj) || Math.abs(manualSkewDeg) > 0.05);
    }, [canvasDirty, adj, manualSkewDeg, loading, onDirtyChange]);

    // Debounced live estimated size
    useEffect(() => {
      if (loading || !workingCanvasRef.current) return;
      const timer = window.setTimeout(() => {
        const out = renderExportCanvas();
        if (!out) return;
        const { targetMime, quality } = outputMimeFor(mime);
        out.toBlob(
          (b) => {
            if (b) onEstimatedSizeChange(b.size);
          },
          targetMime,
          quality,
        );
      }, 220);
      return () => window.clearTimeout(timer);
    }, [dims, adj, historyInfo.index, loading, mime, renderExportCanvas, onEstimatedSizeChange]);

    // Transform helpers
    const rotate = useCallback(
      (dir: 'left' | 'right') => {
        const work = workingCanvasRef.current;
        if (!work) return;
        const temp = document.createElement('canvas');
        temp.width = work.height;
        temp.height = work.width;
        const tctx = temp.getContext('2d');
        if (!tctx) return;

        tctx.translate(temp.width / 2, temp.height / 2);
        tctx.rotate(dir === 'right' ? Math.PI / 2 : -Math.PI / 2);
        tctx.drawImage(work, -work.width / 2, -work.height / 2);

        work.width = temp.width;
        work.height = temp.height;
        work.getContext('2d')?.drawImage(temp, 0, 0);

        setCropRect(null);
        pushHistory(work);
        setCanvasDirty(true);
        syncPreviewCanvas();
      },
      [pushHistory, syncPreviewCanvas],
    );

    const flip = useCallback(
      (axis: 'h' | 'v') => {
        const work = workingCanvasRef.current;
        if (!work) return;
        const temp = document.createElement('canvas');
        temp.width = work.width;
        temp.height = work.height;
        const tctx = temp.getContext('2d');
        if (!tctx) return;

        if (axis === 'h') {
          tctx.translate(temp.width, 0);
          tctx.scale(-1, 1);
        } else {
          tctx.translate(0, temp.height);
          tctx.scale(1, -1);
        }
        tctx.drawImage(work, 0, 0);

        const ctx = work.getContext('2d');
        if (!ctx) return;
        ctx.clearRect(0, 0, work.width, work.height);
        ctx.drawImage(temp, 0, 0);

        setCropRect(null);
        pushHistory(work);
        setCanvasDirty(true);
        syncPreviewCanvas();
      },
      [pushHistory, syncPreviewCanvas],
    );

    const commitRotationDeg = useCallback(
      (deg: number, noticeMsg?: string) => {
        const work = workingCanvasRef.current;
        if (!work) return;
        const rotated = rotateCanvasWithPaperBg(work, deg);
        work.width = rotated.width;
        work.height = rotated.height;
        work.getContext('2d')?.drawImage(rotated, 0, 0);
        rotated.width = 0;
        rotated.height = 0;

        setCropRect(null);
        setManualSkewDeg(0);
        if (noticeMsg) setDeskewNotice(noticeMsg);
        pushHistory(work);
        setCanvasDirty(true);
        syncPreviewCanvas();
      },
      [pushHistory, syncPreviewCanvas],
    );

    const handleAutoDeskew = useCallback(() => {
      const work = workingCanvasRef.current;
      if (!work) return;
      const detectedDeg = detectGlobalSkewAngle(work);
      if (Math.abs(detectedDeg) < 0.2) {
        setManualSkewDeg(0);
        setDeskewNotice('Already level (0.0°)');
        return;
      }
      commitRotationDeg(
        detectedDeg,
        `Straightened ${detectedDeg >= 0 ? '+' : ''}${detectedDeg.toFixed(1)}°`,
      );
    }, [commitRotationDeg]);

    const applyPendingSkewIfNeeded = useCallback(() => {
      if (Math.abs(manualSkewDeg) > 0.05) {
        commitRotationDeg(
          manualSkewDeg,
          `Applied tilt ${manualSkewDeg >= 0 ? '+' : ''}${manualSkewDeg.toFixed(1)}°`,
        );
      }
    }, [manualSkewDeg, commitRotationDeg]);

    const applyCrop = useCallback(() => {
      const work = workingCanvasRef.current;
      if (!work || !cropRect) return;
      const sx = Math.round(cropRect.x * work.width);
      const sy = Math.round(cropRect.y * work.height);
      const sw = Math.max(1, Math.round(cropRect.w * work.width));
      const sh = Math.max(1, Math.round(cropRect.h * work.height));

      const temp = document.createElement('canvas');
      temp.width = sw;
      temp.height = sh;
      temp.getContext('2d')?.drawImage(work, sx, sy, sw, sh, 0, 0, sw, sh);

      work.width = sw;
      work.height = sh;
      work.getContext('2d')?.drawImage(temp, 0, 0);

      setCropRect(null);
      setTool('none');
      pushHistory(work);
      setCanvasDirty(true);
      syncPreviewCanvas();
    }, [cropRect, pushHistory, syncPreviewCanvas]);

    // Initialize default crop box when entering crop mode
    const toggleCropMode = useCallback(() => {
      setTool((prev) => {
        if (prev === 'crop') {
          setCropRect(null);
          return 'none';
        }
        const ratio = ASPECT_RATIO_MAP[aspect];
        if (ratio && dims.width > 0 && dims.height > 0) {
          const imgRatio = dims.width / dims.height;
          let w = 0.8;
          let h = (w * imgRatio) / ratio;
          if (h > 0.8) {
            h = 0.8;
            w = (h * ratio) / imgRatio;
          }
          setCropRect({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
        } else {
          setCropRect({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
        }
        return 'crop';
      });
    }, [aspect, dims.width, dims.height]);

    // Update crop box when aspect preset changes
    const handleAspectChange = useCallback(
      (preset: AspectPreset) => {
        setAspect(preset);
        const ratio = ASPECT_RATIO_MAP[preset];
        if (tool !== 'crop') return;
        if (!ratio || dims.width === 0 || dims.height === 0) return;

        const imgRatio = dims.width / dims.height;
        const cx = cropRect ? cropRect.x + cropRect.w / 2 : 0.5;
        const cy = cropRect ? cropRect.y + cropRect.h / 2 : 0.5;
        let w = cropRect ? cropRect.w : 0.8;
        let h = (w * imgRatio) / ratio;
        if (h > 0.92) {
          h = 0.92;
          w = (h * ratio) / imgRatio;
        }
        if (w > 0.92) {
          w = 0.92;
          h = (w * imgRatio) / ratio;
        }
        const x = Math.max(0, Math.min(1 - w, cx - w / 2));
        const y = Math.max(0, Math.min(1 - h, cy - h / 2));
        setCropRect({ x, y, w, h });
      },
      [tool, dims.width, dims.height, cropRect],
    );

    // Normalized pointer coords relative to preview canvas
    const getNormCoords = useCallback((e: React.PointerEvent): { x: number; y: number } => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
      const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      return { x, y };
    }, []);

    const makeRectFromPoints = useCallback(
      (
        a: { x: number; y: number },
        b: { x: number; y: number },
        constrainAspect: boolean,
      ): NormRect => {
        const dirX = b.x < a.x ? -1 : 1;
        const dirY = b.y < a.y ? -1 : 1;
        let w = Math.abs(b.x - a.x);
        let h = Math.abs(b.y - a.y);

        const ratio = constrainAspect ? ASPECT_RATIO_MAP[aspect] : null;
        if (ratio && dims.width > 0 && dims.height > 0) {
          const imgRatio = dims.width / dims.height;
          const maxW = dirX < 0 ? a.x : 1 - a.x;
          const maxH = dirY < 0 ? a.y : 1 - a.y;
          h = (w * imgRatio) / ratio;
          if (h > maxH) {
            h = maxH;
            w = (h * ratio) / imgRatio;
          }
          if (w > maxW) {
            w = maxW;
            h = (w * imgRatio) / ratio;
          }
        }

        const x = Math.max(0, dirX < 0 ? a.x - w : a.x);
        const y = Math.max(0, dirY < 0 ? a.y - h : a.y);
        return { x, y, w, h };
      },
      [aspect, dims.width, dims.height],
    );

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (twoFingerActiveRef.current || !e.isPrimary) return;
      if (tool === 'none' || tool === 'clone-text') return;

      if (tool === 'pan') {
        const vp = viewportRef.current;
        if (!vp) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        panningRef.current = {
          startClientX: e.clientX,
          startClientY: e.clientY,
          scrollLeft: vp.scrollLeft,
          scrollTop: vp.scrollTop,
        };
        return;
      }

      e.currentTarget.setPointerCapture(e.pointerId);
      const pt = getNormCoords(e);

      // In crop mode, dragging inside the existing crop box moves it
      if (
        tool === 'crop' &&
        cropRect &&
        pt.x >= cropRect.x &&
        pt.x <= cropRect.x + cropRect.w &&
        pt.y >= cropRect.y &&
        pt.y <= cropRect.y + cropRect.h
      ) {
        movingCropRef.current = { startX: pt.x, startY: pt.y, orig: cropRect };
        return;
      }

      dragStartRef.current = pt;
      setDraftRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
    };

    const startCropHandleDrag = (
      e: React.PointerEvent<HTMLDivElement>,
      handle: CropHandle,
    ) => {
      if (!cropRect || twoFingerActiveRef.current || !e.isPrimary) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      resizingCropRef.current = {
        handle,
        startPt: getNormCoords(e),
        orig: { ...cropRect },
      };
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (twoFingerActiveRef.current || !e.isPrimary) return;
      if (panningRef.current) {
        const vp = viewportRef.current;
        if (!vp) return;
        const dx = e.clientX - panningRef.current.startClientX;
        const dy = e.clientY - panningRef.current.startClientY;
        vp.scrollLeft = panningRef.current.scrollLeft - dx;
        vp.scrollTop = panningRef.current.scrollTop - dy;
        return;
      }
      if (resizingCropRef.current) {
        const { handle, startPt, orig } = resizingCropRef.current;
        const pt = getNormCoords(e);
        const dx = pt.x - startPt.x;
        const dy = pt.y - startPt.y;
        const minSize = 0.04;

        let left = orig.x;
        let top = orig.y;
        let right = orig.x + orig.w;
        let bottom = orig.y + orig.h;

        if (handle.includes('w')) left = Math.max(0, Math.min(right - minSize, orig.x + dx));
        if (handle.includes('e')) right = Math.min(1, Math.max(left + minSize, orig.x + orig.w + dx));
        if (handle.includes('n')) top = Math.max(0, Math.min(bottom - minSize, orig.y + dy));
        if (handle.includes('s')) bottom = Math.min(1, Math.max(top + minSize, orig.y + orig.h + dy));

        let nw = right - left;
        let nh = bottom - top;

        const ratio = ASPECT_RATIO_MAP[aspect];
        if (ratio && dims.width > 0 && dims.height > 0) {
          const imgRatio = dims.width / dims.height;
          if (handle === 'n' || handle === 's') {
            nw = Math.min(1, (nh * ratio) / imgRatio);
            left = Math.max(0, Math.min(1 - nw, orig.x + (orig.w - nw) / 2));
          } else {
            nh = (nw * imgRatio) / ratio;
            if (top + nh > 1) {
              nh = 1 - top;
              nw = (nh * ratio) / imgRatio;
            }
          }
          if (handle.includes('w')) left = Math.max(0, right - nw);
          if (handle.includes('n') && handle !== 'n') top = Math.max(0, bottom - nh);
        }

        setCropRect({
          x: Math.max(0, left),
          y: Math.max(0, top),
          w: Math.min(1 - Math.max(0, left), nw),
          h: Math.min(1 - Math.max(0, top), nh),
        });
        return;
      }
      if (movingCropRef.current) {
        const pt = getNormCoords(e);
        const { startX, startY, orig } = movingCropRef.current;
        const nx = Math.max(0, Math.min(1 - orig.w, orig.x + (pt.x - startX)));
        const ny = Math.max(0, Math.min(1 - orig.h, orig.y + (pt.y - startY)));
        setCropRect({ ...orig, x: nx, y: ny });
        return;
      }
      if (!dragStartRef.current) return;
      const pt = getNormCoords(e);
      setDraftRect(makeRectFromPoints(dragStartRef.current, pt, tool === 'crop'));
    };

    const onPointerUp = () => {
      if (panningRef.current) {
        panningRef.current = null;
        return;
      }
      if (resizingCropRef.current) {
        resizingCropRef.current = null;
        return;
      }
      if (movingCropRef.current) {
        movingCropRef.current = null;
        return;
      }
      if (!dragStartRef.current || !draftRect) {
        dragStartRef.current = null;
        setDraftRect(null);
        return;
      }

      if (draftRect.w > 0.015 && draftRect.h > 0.015) {
        if (tool === 'crop') {
          setCropRect(draftRect);
        } else if (tool === 'redact') {
          const work = workingCanvasRef.current;
          const ctx = work?.getContext('2d');
          if (work && ctx) {
            const x = draftRect.x * work.width;
            const y = draftRect.y * work.height;
            const w = draftRect.w * work.width;
            const h = draftRect.h * work.height;
            if (redactStyle === 'black') {
              ctx.fillStyle = '#000000';
              ctx.fillRect(x, y, w, h);
            } else {
              const block = Math.max(8, Math.round(Math.min(work.width, work.height) / 48));
              pixelateRegion(ctx, x, y, w, h, block);
            }
            pushHistory(work);
            setCanvasDirty(true);
            syncPreviewCanvas();
          }
        }
      }

      dragStartRef.current = null;
      setDraftRect(null);
    };

    // Imperative handle for FileEditorModal
    useImperativeHandle(
      ref,
      () => ({
        exportBlob: async () => {
          const out = renderExportCanvas();
          if (!out) throw new Error('Unable to export image.');
          const { targetMime, quality } = outputMimeFor(mime);
          return new Promise<Blob>((resolve, reject) => {
            out.toBlob(
              (b) => (b ? resolve(b) : reject(new Error('Image encoding failed'))),
              targetMime,
              quality,
            );
          });
        },
        reset: () => {
          const orig = originalDataRef.current;
          const work = workingCanvasRef.current;
          if (!orig || !work) return;
          work.width = orig.width;
          work.height = orig.height;
          work.getContext('2d')?.putImageData(cloneImageData(orig), 0, 0);
          historyRef.current = [{ imageData: cloneImageData(orig) }];
          historyIdxRef.current = 0;
          setHistoryInfo({ index: 0, length: 1 });
          setWorkRevision((r) => r + 1);
          setAdj(DEFAULT_ADJ);
          setManualSkewDeg(0);
          setDeskewNotice(null);
          setCropRect(null);
          setZoom('fit');
          setTool('none');
          setCanvasDirty(false);
          onErrorChange(null);
          syncPreviewCanvas();
        },
      }),
      [renderExportCanvas, mime, syncPreviewCanvas, onErrorChange],
    );

    const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
    const getEffectiveZoom = (): number => {
      if (zoom !== 'fit') return zoom;
      const rect = canvasRef.current?.getBoundingClientRect();
      if (rect && dims.width > 0) {
        return Math.max(0.1, rect.width / dims.width);
      }
      return 1;
    };
    const handleZoomOut = () => {
      const curr = getEffectiveZoom();
      const prev = [...ZOOM_STEPS].reverse().find((s) => s < curr - 0.03) ?? ZOOM_STEPS[0];
      setZoom(prev);
    };
    const handleZoomIn = () => {
      const curr = getEffectiveZoom();
      const next = ZOOM_STEPS.find((s) => s > curr + 0.03) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
      setZoom(next);
    };

    // Keyboard shortcuts: Ctrl/Cmd+Z = Undo, Ctrl/Cmd+Y (or Ctrl+Shift+Z) = Redo
    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        const mod = e.ctrlKey || e.metaKey;
        if (!mod || e.altKey) return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        const key = e.key.toLowerCase();
        if (key === 'z' && !e.shiftKey) {
          if (historyIdxRef.current > 0) {
            e.preventDefault();
            e.stopPropagation();
            restoreSnapshot(historyIdxRef.current - 1);
          }
        } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
          if (historyIdxRef.current < historyRef.current.length - 1) {
            e.preventDefault();
            e.stopPropagation();
            restoreSnapshot(historyIdxRef.current + 1);
          }
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [restoreSnapshot]);

    const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 2 && viewportRef.current) {
        twoFingerActiveRef.current = true;
        dragStartRef.current = null;
        movingCropRef.current = null;
        resizingCropRef.current = null;
        panningRef.current = null;
        setDraftRect(null);

        const t0 = e.touches[0];
        const t1 = e.touches[1];
        pinchRef.current = {
          dist0: Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)),
          zoom0: getEffectiveZoom(),
          midX0: (t0.clientX + t1.clientX) / 2,
          midY0: (t0.clientY + t1.clientY) / 2,
          scrollLeft0: viewportRef.current.scrollLeft,
          scrollTop0: viewportRef.current.scrollTop,
        };
      }
    };

    const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 2 && pinchRef.current && viewportRef.current) {
        e.preventDefault();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        const ratio = dist / pinchRef.current.dist0;
        const nextZoom = Math.max(0.25, Math.min(3, Number((pinchRef.current.zoom0 * ratio).toFixed(2))));
        setZoom(nextZoom);

        const vp = viewportRef.current;
        vp.scrollLeft = pinchRef.current.scrollLeft0 - (midX - pinchRef.current.midX0);
        vp.scrollTop = pinchRef.current.scrollTop0 - (midY - pinchRef.current.midY0);
      }
    };

    const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length < 2) {
        pinchRef.current = null;
        if (e.touches.length === 0) twoFingerActiveRef.current = false;
      }
    };

    const CROP_HANDLES: Array<{ handle: CropHandle; style: React.CSSProperties; cls: string }> = [
      { handle: 'nw', style: { left: '0%', top: '0%' }, cls: 'cursor-nwse-resize' },
      { handle: 'n', style: { left: '50%', top: '0%' }, cls: 'cursor-ns-resize' },
      { handle: 'ne', style: { left: '100%', top: '0%' }, cls: 'cursor-nesw-resize' },
      { handle: 'e', style: { left: '100%', top: '50%' }, cls: 'cursor-ew-resize' },
      { handle: 'se', style: { left: '100%', top: '100%' }, cls: 'cursor-nwse-resize' },
      { handle: 's', style: { left: '50%', top: '100%' }, cls: 'cursor-ns-resize' },
      { handle: 'sw', style: { left: '0%', top: '100%' }, cls: 'cursor-nesw-resize' },
      { handle: 'w', style: { left: '0%', top: '50%' }, cls: 'cursor-ew-resize' },
    ];

    const renderAdjustmentsContent = () => (
      <>
        <div className="flex items-center justify-between">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
            Adjustments
          </span>
          {!isDefaultAdj(adj) && (
            <button
              type="button"
              onClick={() => setAdj(DEFAULT_ADJ)}
              className="font-mono text-[11px] text-amber-400 hover:text-amber-300 cursor-pointer"
            >
              Reset
            </button>
          )}
        </div>

        <div className="space-y-4">
          {(
            [
              { key: 'brightness', label: 'Brightness', min: 0, max: 200 },
              { key: 'contrast', label: 'Contrast', min: 0, max: 200 },
              { key: 'saturation', label: 'Saturation', min: 0, max: 200 },
            ] as const
          ).map(({ key, label, min, max }) => {
            const val = adj[key];
            const pct = ((val - min) / (max - min)) * 100;
            return (
              <div key={key} className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300">{label}</span>
                  <span className="font-mono text-[11px] text-amber-400 tabular-nums">
                    {val}%
                  </span>
                </div>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={1}
                  value={val}
                  onChange={(e) =>
                    setAdj((prev) => ({ ...prev, [key]: Number(e.target.value) }))
                  }
                  className="bench-slider"
                  style={{
                    background: `linear-gradient(to right, #F59E0B ${pct}%, rgba(255,255,255,0.10) ${pct}%)`,
                  }}
                />
              </div>
            );
          })}

          <button
            type="button"
            role="switch"
            aria-checked={adj.grayscale}
            onClick={() =>
              setAdj((prev) => ({ ...prev, grayscale: !prev.grayscale }))
            }
            className="w-full flex items-center justify-between py-1.5 cursor-pointer"
          >
            <span className="text-xs font-medium text-zinc-300">Grayscale</span>
            <span
              className={`relative w-9 h-5 rounded-full border transition-all ${
                adj.grayscale
                  ? 'bg-amber-500/20 border-amber-500/60'
                  : 'bg-[#09090B] border-white/[0.12]'
              }`}
            >
              <span
                className={`absolute top-0.5 w-3.5 h-3.5 rounded-full transition-all ${
                  adj.grayscale ? 'left-[18px] bg-amber-400' : 'left-0.5 bg-zinc-500'
                }`}
              />
            </span>
          </button>

          {/* Straighten / Fine Deskew Angle (-10°..+10°, step 0.1°) */}
          <div className="pt-3 border-t border-white/[0.07] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
                Straighten
              </span>
              <span className="font-mono text-[11px] text-amber-400 tabular-nums">
                {manualSkewDeg >= 0 ? '+' : ''}
                {manualSkewDeg.toFixed(1)}°
              </span>
            </div>
            <input
              type="range"
              min={-10}
              max={10}
              step={0.1}
              value={manualSkewDeg}
              onChange={(e) => {
                setDeskewNotice(null);
                setManualSkewDeg(Number(e.target.value));
              }}
              aria-label="Fine straighten angle in degrees"
              className="bench-slider"
              style={{
                background: `linear-gradient(to right, #F59E0B ${((manualSkewDeg + 10) / 20) * 100}%, rgba(255,255,255,0.10) ${((manualSkewDeg + 10) / 20) * 100}%)`,
              }}
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleAutoDeskew}
                className="flex-1 min-h-[36px] sm:min-h-0 sm:h-7 px-2 rounded-md border border-white/[0.1] bg-[#181A20] hover:border-amber-500/45 hover:text-amber-300 font-mono text-[11px] text-zinc-200 inline-flex items-center justify-center gap-1 cursor-pointer"
              >
                <Icon name="Sparkles" size={11} />
                <span>Auto-Deskew</span>
              </button>
              {Math.abs(manualSkewDeg) > 0.05 && (
                <>
                  <button
                    type="button"
                    onClick={() => setManualSkewDeg(0)}
                    className="min-h-[36px] sm:min-h-0 sm:h-7 px-2 rounded-md text-[11px] font-mono text-zinc-400 hover:text-zinc-200 cursor-pointer"
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      commitRotationDeg(
                        manualSkewDeg,
                        `Straightened ${manualSkewDeg >= 0 ? '+' : ''}${manualSkewDeg.toFixed(1)}°`,
                      )
                    }
                    className="min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-[11px] font-mono cursor-pointer"
                  >
                    Apply
                  </button>
                </>
              )}
            </div>
            {deskewNotice && (
              <p className="font-mono text-[10px] text-emerald-400/90">
                {deskewNotice}
              </p>
            )}
          </div>
        </div>

        {mime === 'image/gif' && (
          <p className="rounded-lg border border-amber-500/20 bg-amber-500/[0.05] p-2.5 text-[11px] text-amber-200/90 leading-relaxed">
            Canvas editing exports static PNG frames (animation is flattened).
          </p>
        )}
      </>
    );

    const activeOverlayRect = tool === 'crop' ? (draftRect ?? cropRect) : draftRect;
    const canUndo = historyInfo.index > 0;
    const canRedo = historyInfo.index < historyInfo.length - 1;

    if (loading) {
      return (
        <div className="flex-1 flex items-center justify-center gap-2 text-zinc-400 font-mono text-xs">
          <Icon name="Loader2" size={16} className="animate-spin text-amber-400" />
          <span>Decoding image canvas…</span>
        </div>
      );
    }

    return (
      <div className="flex-1 flex flex-col lg:flex-row min-h-0 bg-[#09090B]">
        {/* Left/Main Canvas Stage */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          {/* Top horizontal scrollable tool rail */}
          <div className="shrink-0 flex items-center gap-1.5 px-3 sm:px-4 py-2 border-b border-white/[0.07] bg-[#0E0F13] overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => restoreSnapshot(historyInfo.index - 1)}
              disabled={!canUndo}
              title="Undo (Ctrl+Z)"
              className="hidden md:flex shrink-0 w-7 h-7 rounded-md items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2] disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <Icon name="Undo2" size={14} />
            </button>
            <button
              type="button"
              onClick={() => restoreSnapshot(historyInfo.index + 1)}
              disabled={!canRedo}
              title="Redo (Ctrl+Y)"
              className="hidden md:flex shrink-0 w-7 h-7 rounded-md items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2] disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <Icon name="Redo2" size={14} />
            </button>

            <span className="hidden md:block shrink-0 w-px h-4 bg-white/[0.08] mx-0.5" />

            <button
              type="button"
              onClick={() => rotate('left')}
              title="Rotate 90° Left"
              className="shrink-0 inline-flex items-center gap-1 h-10 md:h-7 px-2.5 md:px-2 rounded-md border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] text-[11px] font-mono text-zinc-300 cursor-pointer"
            >
              <Icon name="RotateCcw" size={13} />
              <span className="hidden sm:inline">90° L</span>
            </button>
            <button
              type="button"
              onClick={() => rotate('right')}
              title="Rotate 90° Right"
              className="shrink-0 inline-flex items-center gap-1 h-10 md:h-7 px-2.5 md:px-2 rounded-md border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] text-[11px] font-mono text-zinc-300 cursor-pointer"
            >
              <Icon name="RotateCw" size={13} />
              <span className="hidden sm:inline">90° R</span>
            </button>
            <button
              type="button"
              onClick={() => flip('h')}
              title="Flip Horizontal"
              className="shrink-0 w-10 h-10 md:w-7 md:h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] text-zinc-300 cursor-pointer"
            >
              <Icon name="FlipHorizontal2" size={14} />
            </button>
            <button
              type="button"
              onClick={() => flip('v')}
              title="Flip Vertical"
              className="shrink-0 w-10 h-10 md:w-7 md:h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] text-zinc-300 cursor-pointer"
            >
              <Icon name="FlipVertical2" size={14} />
            </button>
            <button
              type="button"
              onClick={handleAutoDeskew}
              title="Detect & straighten page skew (-10°..+10°) in 1 tap"
              className="shrink-0 inline-flex items-center gap-1.5 h-10 md:h-7 px-2.5 rounded-md border border-white/[0.08] bg-[#181A20] hover:border-amber-500/45 hover:text-amber-300 text-[11px] font-mono text-zinc-300 transition-colors cursor-pointer"
            >
              <Icon name="Sparkles" size={12} className="text-amber-400" />
              <span>Auto-Deskew</span>
            </button>

            <span className="shrink-0 w-px h-4 bg-white/[0.08] mx-0.5" />

            <button
              type="button"
              onClick={() => {
                setCropRect(null);
                setTool((prev) => (prev === 'pan' ? 'none' : 'pan'));
              }}
              title="Pan / Scroll zoomed image"
              className={`shrink-0 inline-flex items-center gap-1.5 h-10 md:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                tool === 'pan'
                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                  : 'border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
              }`}
            >
              <Icon name="Hand" size={13} />
              <span>Pan</span>
            </button>

            <button
              type="button"
              onClick={() => {
                applyPendingSkewIfNeeded();
                toggleCropMode();
              }}
              className={`shrink-0 inline-flex items-center gap-1.5 h-10 md:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                tool === 'crop'
                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                  : 'border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
              }`}
            >
              <Icon name="Crop" size={13} />
              <span>Crop</span>
            </button>

            <button
              type="button"
              onClick={() => {
                applyPendingSkewIfNeeded();
                setCropRect(null);
                setTool((prev) => (prev === 'redact' ? 'none' : 'redact'));
              }}
              className={`shrink-0 inline-flex items-center gap-1.5 h-10 md:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                tool === 'redact'
                  ? 'border-rose-500/60 bg-rose-500/15 text-rose-300'
                  : 'border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
              }`}
            >
              <Icon name="EyeOff" size={13} />
              <span>Redact</span>
            </button>

            <button
              type="button"
              onClick={() => {
                applyPendingSkewIfNeeded();
                setCropRect(null);
                setTool((prev) => (prev === 'clone-text' ? 'none' : 'clone-text'));
              }}
              className={`shrink-0 inline-flex items-center gap-1.5 h-10 md:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                tool === 'clone-text'
                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                  : 'border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
              }`}
            >
              <Icon name="Wand2" size={13} />
              <span>Clone Text</span>
            </button>

            <button
              type="button"
              onClick={() => setMobileAdjustOpen((v) => !v)}
              className={`lg:hidden shrink-0 inline-flex items-center gap-1.5 h-10 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                mobileAdjustOpen
                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                  : 'border-white/[0.08] bg-[#181A20] text-zinc-300'
              }`}
            >
              <Icon name="SlidersHorizontal" size={13} />
              <span>Adjust</span>
            </button>

            <div className="hidden md:flex shrink-0 ml-auto pl-2 items-center gap-2">
              <div className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-400 tabular-nums">
                <button
                  type="button"
                  onClick={handleZoomOut}
                  title="Zoom out"
                  className="w-7 h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] text-zinc-300 cursor-pointer"
                >
                  <Icon name="ZoomOut" size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
                  title="Toggle Fit / 100% actual size"
                  className={`h-7 px-2 rounded-md border font-mono text-[10px] font-medium transition-colors cursor-pointer ${
                    zoom === 'fit'
                      ? 'border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
                      : 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                  }`}
                >
                  {zoom === 'fit' ? 'Fit' : `${Math.round(zoom * 100)}%`}
                </button>
                <button
                  type="button"
                  onClick={handleZoomIn}
                  title="Zoom in"
                  className="w-7 h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] text-zinc-300 cursor-pointer"
                >
                  <Icon name="ZoomIn" size={12} />
                </button>
              </div>

              <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                {dims.width}×{dims.height}
              </span>
            </div>
          </div>

          {/* Sub-toolbar for Crop or Redact */}
          {tool === 'crop' && (
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-white/[0.07] bg-amber-500/[0.04]">
              <div className="flex flex-wrap items-center gap-1">
                {(['free', '1:1', '16:9', '4:3', '9:16'] as AspectPreset[]).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => handleAspectChange(preset)}
                    className={`px-2 py-1 rounded font-mono text-[10px] font-medium transition-colors cursor-pointer ${
                      aspect === preset
                        ? 'bg-amber-500 text-zinc-950 font-semibold'
                        : 'bg-[#181A20] border border-white/[0.08] text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {preset === 'free' ? 'Free' : preset}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setCropRect(null);
                    setTool('none');
                  }}
                  className="h-7 px-2.5 rounded-md text-[11px] font-medium text-zinc-400 hover:text-zinc-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={applyCrop}
                  disabled={!cropRect}
                  className="inline-flex items-center gap-1 h-7 px-3 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-[11px] cursor-pointer disabled:opacity-40"
                >
                  <Icon name="Check" size={12} strokeWidth={2.5} />
                  Apply Crop
                </button>
              </div>
            </div>
          )}

          {tool === 'redact' && (
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-white/[0.07] bg-rose-500/[0.04]">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] text-rose-300">
                  Drag boxes on image to permanently hide sensitive areas
                </span>
              </div>
              <div className="inline-flex p-0.5 rounded-md bg-[#09090B] border border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => setRedactStyle('pixelate')}
                  className={`px-2.5 py-1 rounded font-mono text-[10px] font-medium cursor-pointer ${
                    redactStyle === 'pixelate'
                      ? 'bg-rose-500 text-zinc-950 font-semibold'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Pixelate
                </button>
                <button
                  type="button"
                  onClick={() => setRedactStyle('black')}
                  className={`px-2.5 py-1 rounded font-mono text-[10px] font-medium cursor-pointer ${
                    redactStyle === 'black'
                      ? 'bg-rose-500 text-zinc-950 font-semibold'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Solid Black
                </button>
              </div>
            </div>
          )}

          {tool === 'clone-text' && (
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-white/[0.07] bg-amber-500/[0.04]">
              <span className="font-mono text-[11px] text-amber-300">
                Drag a box over any text to scan &amp; edit with cloned source glyphs
              </span>
              <button
                type="button"
                onClick={() => setTool('none')}
                className="h-7 px-2.5 rounded-md text-[11px] font-medium text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                Done
              </button>
            </div>
          )}

          {/* Checkerboard canvas viewport + Mobile side dock */}
          <div className="relative flex-1 min-h-0 flex overflow-hidden">
            <div
              ref={viewportRef}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              onTouchCancel={handleTouchEnd}
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  if (e.deltaY < 0) handleZoomIn();
                  else handleZoomOut();
                }
              }}
              className="flex-1 min-h-0 flex p-4 pr-14 md:p-6 overflow-auto select-none"
              style={{
                backgroundImage:
                  'linear-gradient(45deg, rgba(255,255,255,0.03) 25%, transparent 25%), linear-gradient(-45deg, rgba(255,255,255,0.03) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.03) 75%), linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.03) 75%)',
                backgroundSize: '20px 20px',
                backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
              }}
            >
            <div
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              className={`relative inline-block m-auto shrink-0 leading-none shadow-[0_16px_48px_rgba(0,0,0,0.85)] ${
                tool === 'pan'
                  ? 'cursor-grab active:cursor-grabbing touch-none'
                  : tool === 'crop' || tool === 'redact'
                    ? 'cursor-dark-crosshair touch-none'
                    : ''
              }`}
            >
              <canvas
                ref={canvasRef}
                style={
                  zoom === 'fit'
                    ? {
                        filter: buildCssFilter(adj),
                        transform:
                          Math.abs(manualSkewDeg) > 0.05
                            ? `rotate(${manualSkewDeg}deg)`
                            : undefined,
                      }
                    : {
                        width: `${Math.max(1, Math.round(dims.width * zoom))}px`,
                        height: `${Math.max(1, Math.round(dims.height * zoom))}px`,
                        maxWidth: 'none',
                        maxHeight: 'none',
                        filter: buildCssFilter(adj),
                        transform:
                          Math.abs(manualSkewDeg) > 0.05
                            ? `rotate(${manualSkewDeg}deg)`
                            : undefined,
                      }
                }
                className={
                  zoom === 'fit'
                    ? 'block max-w-full max-h-[calc(100dvh-230px)] md:max-h-[calc(88dvh-215px)] w-auto h-auto rounded-sm transition-transform duration-75'
                    : 'block shrink-0 rounded-sm transition-transform duration-75'
                }
              />

              {/* Subtle horizontal alignment guide lines while dialing Straighten slider */}
              {Math.abs(manualSkewDeg) > 0.05 && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 grid grid-rows-4 opacity-50"
                >
                  <div className="border-b border-amber-400/50 border-dashed" />
                  <div className="border-b border-amber-400/65 border-dashed" />
                  <div className="border-b border-amber-400/50 border-dashed" />
                  <div />
                </div>
              )}

              {/* Interactive Crop / Redact Overlay with 40x40px corner/edge touch hit targets */}
              {activeOverlayRect && activeOverlayRect.w > 0 && activeOverlayRect.h > 0 && (
                <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-sm">
                  <div
                    style={{
                      left: `${activeOverlayRect.x * 100}%`,
                      top: `${activeOverlayRect.y * 100}%`,
                      width: `${activeOverlayRect.w * 100}%`,
                      height: `${activeOverlayRect.h * 100}%`,
                    }}
                    className={`absolute border-2 ${
                      tool === 'crop'
                        ? 'border-amber-400 shadow-[0_0_0_9999px_rgba(9,9,11,0.62)] cursor-move'
                        : 'border-rose-400 bg-rose-500/20 border-dashed'
                    }`}
                  >
                    {tool === 'crop' && (
                      <>
                        {!draftRect &&
                          CROP_HANDLES.map(({ handle, style, cls }) => (
                            <div
                              key={handle}
                              onPointerDown={(e) => startCropHandleDrag(e, handle)}
                              style={style}
                              className={`pointer-events-auto touch-none absolute w-10 h-10 -translate-x-1/2 -translate-y-1/2 flex items-center justify-center z-30 ${cls}`}
                            >
                              <span className="w-3 h-3 rounded-[2px] bg-amber-400 border border-zinc-950 shadow" />
                            </div>
                          ))}
                        <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded bg-zinc-950/85 font-mono text-[9px] text-amber-300 tabular-nums">
                          {Math.round(activeOverlayRect.w * dims.width)}×
                          {Math.round(activeOverlayRect.h * dims.height)}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              )}

              <ImageCloneTextOverlay
                active={tool === 'clone-text'}
                dims={dims}
                workRevision={workRevision}
                workingCanvasRef={workingCanvasRef}
                previewCanvasRef={canvasRef}
                ocrSessionRef={ocrSessionRef}
                syncPreviewCanvas={syncPreviewCanvas}
                onCommitEdit={() => {
                  const work = workingCanvasRef.current;
                  if (!work) return;
                  pushHistory(work);
                  setCanvasDirty(true);
                  syncPreviewCanvas();
                }}
                onErrorChange={onErrorChange}
              />
            </div>
            </div>

            {/* Floating Side Rail on Mobile (< md): Undo/Redo & Zoom */}
            <div
              className="md:hidden pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 z-30 max-h-[calc(100%-12px)] flex flex-col justify-center"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="pointer-events-auto flex flex-col items-center gap-0.5 p-1 rounded-2xl bg-[#111216]/90 backdrop-blur-md border border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_12px_32px_rgba(0,0,0,0.75)] overflow-y-auto no-scrollbar">
                <button
                  type="button"
                  onClick={() => restoreSnapshot(historyInfo.index - 1)}
                  disabled={!canUndo}
                  aria-label="Undo"
                  title="Undo"
                  className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Icon name="Undo2" size={16} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  onClick={() => restoreSnapshot(historyInfo.index + 1)}
                  disabled={!canRedo}
                  aria-label="Redo"
                  title="Redo"
                  className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Icon name="Redo2" size={16} strokeWidth={2} />
                </button>

                <span className="w-6 h-px bg-white/[0.08] my-0.5 shrink-0" />

                <button
                  type="button"
                  onClick={handleZoomIn}
                  aria-label="Zoom in"
                  title="Zoom in"
                  className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 cursor-pointer"
                >
                  <Icon name="ZoomIn" size={16} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  onClick={() => setZoom((z) => (z === 'fit' ? 1 : 'fit'))}
                  aria-label="Toggle Fit or 100% zoom"
                  title="Toggle Fit / 100% actual size"
                  className={`w-10 h-10 shrink-0 rounded-xl flex items-center justify-center font-mono text-[10px] font-semibold border cursor-pointer ${
                    zoom === 'fit'
                      ? 'bg-[#181A20]/90 border-white/[0.08] text-amber-400'
                      : 'bg-amber-500/20 border-amber-500/45 text-amber-300'
                  }`}
                >
                  {zoom === 'fit' ? 'Fit' : `${Math.round(zoom * 100)}%`}
                </button>
                <button
                  type="button"
                  onClick={handleZoomOut}
                  aria-label="Zoom out"
                  title="Zoom out"
                  className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 cursor-pointer"
                >
                  <Icon name="ZoomOut" size={16} strokeWidth={2} />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Mobile collapsible Bottom Adjustments Sheet (< lg, preserves >= 60% image canvas) */}
        {mobileAdjustOpen && (
          <div className="lg:hidden shrink-0 max-h-[38dvh] overflow-y-auto border-t border-white/[0.1] bg-[#0E0F13] p-4 pb-safe space-y-4 animate-bench-up">
            {renderAdjustmentsContent()}
          </div>
        )}

        {/* Desktop Right Adjustments Sidebar */}
        <aside className="hidden lg:block shrink-0 w-64 border-l border-white/[0.07] bg-[#0E0F13] p-4 space-y-5 overflow-y-auto">
          {renderAdjustmentsContent()}
        </aside>
      </div>
    );
  },
);
