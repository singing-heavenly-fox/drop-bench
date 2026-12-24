/* ------------------------------------------------------------------
   PdfContentEditor — interactive single-page PDF studio with:
     • Decoupled zoom-independent PDF point geometry (RectPt)
     • Free-move dragging with magnetic snap guides (4pt threshold)
     • 8-point corner/edge resize handles (aspect-locked for images)
     • Arrow-key nudging (1pt / Shift=10pt) & Delete/Backspace removal
     • Image placement (Add Image button + Ctrl+V clipboard paste)
     • Layer ordering (Front/Back), Align Center H/V, Opacity, Rotation
     • Strict dirty tracking & 4-tier font/color preservation
   ------------------------------------------------------------------ */

import type { MutableRefObject } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Icon } from '../icons';
import {
  extractStyledTextLines,
  fontCategoryToFamily,
} from './extractTextRuns';
import type { TextLine, TextRun } from './extractTextRuns';
import {
  computeAvailableColumnWidth,
  fitFontSize,
  isImageEdit,
  isShapeEdit,
  isTextEdit,
} from './pdfEdits';
import type {
  PdfFontFamily,
  PdfImageOverlay,
  PdfOverflowMode,
  PdfPageEdit,
  PdfShapeOverlay,
  PdfTextOverlay,
  RectPt,
} from './pdfEdits';
import {
  sampleCoverPerimeterHex,
  sampleInkTop20Hex,
} from './pdfFontInspector';
import { matchEmbeddedFont } from './pdfFonts';
import type { LoadedFontEntry } from './pdfFonts';
import {
  createOcrSession,
  getCurveAngleDeg,
  prepareLineRenderCache,
  releaseLineRenderCache,
  renderLineCacheToPatch,
  type BBox,
  type CloneOcrSession,
  type CloneRenderOptions,
  type FallbackFontChoice,
  type GlyphBank,
  type LineRenderCache,
  type OcrLineInfo,
} from '../../core/cloneTextEngine';

function rgbTupleToHex(rgb: [number, number, number]): string {
  return `#${rgb
    .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'))
    .join('')}`;
}

const measureCanvas =
  typeof document !== 'undefined' ? document.createElement('canvas') : null;

function buildEffectiveCssFont(
  family: PdfFontFamily,
  cssOverride?: string,
): string {
  const base =
    family === 'times'
      ? "'Source Serif 4', Georgia, 'Times New Roman', serif"
      : family === 'courier'
        ? "'JetBrains Mono', 'Courier New', monospace"
        : "'Inter', system-ui, -apple-system, sans-serif";
  return cssOverride ? `'${cssOverride}', ${base}` : base;
}

function resolveCssWeight(bold: boolean, fontWeight?: number): number {
  if (!bold) return 400;
  return fontWeight && fontWeight >= 600 ? fontWeight : 700;
}

function measurePreviewTextWidth(
  text: string,
  sizePx: number,
  family: PdfFontFamily,
  bold: boolean,
  italic = false,
  cssOverride?: string,
  fontWeight?: number,
): number {
  const ctx = measureCanvas?.getContext('2d');
  if (!ctx) return text.length * sizePx * 0.56;
  const w = resolveCssWeight(bold, fontWeight);
  ctx.font = `${italic ? 'italic ' : ''}${w} ${sizePx}px ${buildEffectiveCssFont(family, cssOverride)}`;
  return ctx.measureText(text).width;
}

function measureBaselineOffsetPx(
  sizePx: number,
  family: PdfFontFamily,
  bold: boolean,
  italic: boolean,
  lineHeight = 1,
  cssOverride?: string,
  fontWeight?: number,
): number {
  const ctx = measureCanvas?.getContext('2d');
  if (ctx) {
    const w = resolveCssWeight(bold, fontWeight);
    ctx.font = `${italic ? 'italic ' : ''}${w} ${sizePx}px ${buildEffectiveCssFont(family, cssOverride)}`;
    const m = ctx.measureText('Hg');
    if (
      typeof m.fontBoundingBoxAscent === 'number' &&
      typeof m.fontBoundingBoxDescent === 'number' &&
      m.fontBoundingBoxAscent > 0
    ) {
      const boxTotal = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      const halfLeading = (sizePx * lineHeight - boxTotal) / 2;
      return m.fontBoundingBoxAscent + halfLeading;
    }
  }
  return sizePx * (0.78 + (lineHeight - 1) / 2);
}

type ContentTool =
  | 'edit-text'
  | 'pan'
  | 'replace-region'
  | 'add-text'
  | 'redact'
  | 'highlight';
type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface SnapGuide {
  axis: 'x' | 'y';
  posPt: number;
  kind: 'center' | 'edge';
}

const SNAP_THRESHOLD_PT = 4;
const PAGE_MARGIN_PT = 20;

interface PdfContentEditorProps {
  pdfBytes: Uint8Array;
  sourcePageIndex: number;
  pageLabel: string;
  pageCount: number;
  addedRotation: number;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  edits: PdfPageEdit[];
  onEditsChange: (next: PdfPageEdit[]) => void;
  loadedFonts: Record<string, LoadedFontEntry>;
  onAddCustomFont: (file: File) => Promise<LoadedFontEntry | null>;
  /** Ref populated so parent export can synchronously flush an active uncommitted draft */
  flushPendingDraftRef?: MutableRefObject<(() => PdfTextOverlay | null) | null>;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function loadImageDimensions(dataUrl: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = reject;
    img.src = dataUrl;
  });
}

export function PdfContentEditor({
  pdfBytes,
  sourcePageIndex,
  pageLabel,
  pageCount,
  addedRotation,
  canPrev,
  canNext,
  onPrev,
  onNext,
  edits,
  onEditsChange,
  loadedFonts,
  onAddCustomFont,
  flushPendingDraftRef,
}: PdfContentEditorProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const stageScrollRef = useRef<HTMLDivElement>(null);
  const fontInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  const dragStartPtRef = useRef<{ x: number; y: number } | null>(null);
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
  const initialMobileFitDoneRef = useRef(false);
  const nudgeTimerRef = useRef<{ timeout?: number; interval?: number } | null>(null);
  const draggingOverlayRef = useRef<{
    id: string;
    startClientX: number;
    startClientY: number;
    origRect: RectPt;
  } | null>(null);
  const resizingOverlayRef = useRef<{
    id: string;
    handle: ResizeHandle;
    startClientX: number;
    startClientY: number;
    origRect: RectPt;
    aspectRatio: number | null;
  } | null>(null);

  const [tool, setTool] = useState<ContentTool>('edit-text');
  const [zoom, setZoom] = useState(1);
  const [mobileSheetCollapsed, setMobileSheetCollapsed] = useState(false);
  const [mobileInspectorTab, setMobileInspectorTab] = useState<
    'style' | 'nudge' | 'clone'
  >('style');
  const [debugHitboxes, setDebugHitboxes] = useState(false);
  const [redactColor, setRedactColor] = useState('#FFFFFF');
  const [rendering, setRendering] = useState(true);
  const [pageSize, setPageSize] = useState({ width: 612, height: 792 });
  const [viewBox, setViewBox] = useState<number[]>([0, 0, 612, 792]);
  const [lines, setLines] = useState<TextLine[]>([]);
  const [rawTextItems, setRawTextItems] = useState<number>(0);
  const [imageOpCount, setImageOpCount] = useState<number>(0);
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);
  const [activeEditId, setActiveEditId] = useState<string | null>(null);
  const [draftEdit, setDraftEdit] = useState<PdfTextOverlay | null>(null);
  const draftBaselineRef = useRef<PdfTextOverlay | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [draftRectPt, setDraftRectPt] = useState<RectPt | null>(null);
  const [ocrScanning, setOcrScanning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrStatus, setOcrStatus] = useState('');
  const [showCloneFineTune, setShowCloneFineTune] = useState(false);
  const [cloneFineTune, setCloneFineTune] = useState<
    CloneRenderOptions & { statsLabel?: string }
  >({
    trackingPx: 0,
    baselineShiftPx: 0,
    extraSoftnessPx: 0,
    fallbackFont: 'auto',
    useSourceCloning: true,
    followCurve: true,
    tiltDeg: 0,
  });

  const ocrSessionRef = useRef<CloneOcrSession | null>(null);
  if (!ocrSessionRef.current && typeof document !== 'undefined') {
    ocrSessionRef.current = createOcrSession();
  }
  const unmountedRef = useRef(false);
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const pageSizeRef = useRef(pageSize);
  pageSizeRef.current = pageSize;
  const sourcePageIndexRef = useRef(sourcePageIndex);
  sourcePageIndexRef.current = sourcePageIndex;

  const bandBankMapRef = useRef<Map<number, GlyphBank>>(new Map());
  const lineCacheMapRef = useRef<Map<string, LineRenderCache>>(new Map());
  const clonedLinesMapRef = useRef<Map<string, OcrLineInfo>>(new Map());
  const clonedOptsMapRef = useRef<
    Map<string, CloneRenderOptions & { statsLabel?: string }>
  >(new Map());
  const redoStackMapRef = useRef<Map<number, PdfPageEdit[]>>(new Map());
  const [redoCount, setRedoCount] = useState(0);
  const scanAbortRef = useRef<AbortController | null>(null);
  const pendingScanRef = useRef<{
    canvas: HTMLCanvasElement;
    capturedPageIndex: number;
    dragBBoxPx: BBox;
  } | null>(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (nudgeTimerRef.current?.timeout) {
        window.clearTimeout(nudgeTimerRef.current.timeout);
      }
      if (nudgeTimerRef.current?.interval) {
        window.clearInterval(nudgeTimerRef.current.interval);
      }
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      for (const c of lineCacheMapRef.current.values()) {
        releaseLineRenderCache(c);
      }
      lineCacheMapRef.current.clear();
      bandBankMapRef.current.clear();
      clonedLinesMapRef.current.clear();
      clonedOptsMapRef.current.clear();
      for (const rList of redoStackMapRef.current.values()) {
      for (const rItem of rList) {
        releaseLineRenderCache(lineCacheMapRef.current.get(rItem.id));
      }
    }
    redoStackMapRef.current.clear();
    void ocrSessionRef.current?.terminate();
      ocrSessionRef.current = null;
    };
  }, []);

  // Pre-warm OCR Web Worker lazily when Replace Region activates (0 upfront scan!)
  useEffect(() => {
    if (tool === 'replace-region') {
      ocrSessionRef.current?.warmUp();
    }
  }, [tool]);

  useEffect(() => {
    if (!activeEditId) {
      setShowCloneFineTune(false);
      setMobileSheetCollapsed(false);
      return;
    }
    const saved = clonedOptsMapRef.current.get(activeEditId);
    if (saved) {
      setCloneFineTune(saved);
    } else {
      setCloneFineTune({
        trackingPx: 0,
        baselineShiftPx: 0,
        extraSoftnessPx: 0,
        fallbackFont: 'auto',
        useSourceCloning: true,
        followCurve: true,
        tiltDeg: 0,
      });
    }
    setShowCloneFineTune(false);
    setMobileSheetCollapsed(false);
    if (clonedLinesMapRef.current.has(activeEditId)) {
      setMobileInspectorTab('clone');
    } else {
      const target = editsRef.current.find((e) => e.id === activeEditId);
      setMobileInspectorTab(target && !isTextEdit(target) ? 'nudge' : 'style');
    }
  }, [activeEditId]);

  const allRuns = useMemo(() => lines.flatMap((l) => l.runs), [lines]);
  const baseDisplayWidth = Math.min(820, Math.max(460, pageSize.width * 1.15));
  const displayWidth = Math.round(baseDisplayWidth * zoom);
  const pxPerPt = displayWidth / Math.max(1, pageSize.width);

  const fitToWidth = useCallback(() => {
    const el = stageScrollRef.current;
    if (!el) return;
    const pad = window.innerWidth < 768 ? 72 : 64;
    const availW = Math.max(220, el.clientWidth - pad);
    const fit = Math.max(
      0.35,
      Math.min(2.2, Number((availW / Math.max(1, baseDisplayWidth)).toFixed(2))),
    );
    setZoom(fit);
  }, [baseDisplayWidth]);

  // Auto-fit page width on phone screens so initial PDF fits inside 360-430px without horizontal clipping
  useEffect(() => {
    if (initialMobileFitDoneRef.current) return;
    if (typeof window !== 'undefined' && window.innerWidth < 768 && stageScrollRef.current) {
      initialMobileFitDoneRef.current = true;
      fitToWidth();
    }
  }, [pageSize.width, fitToWidth]);

  const nextZIndex = useMemo(
    () =>
      edits.reduce((max, e) => Math.max(max, e.zIndex), 0) + 1,
    [edits],
  );
  const nextZIndexRef = useRef(nextZIndex);
  nextZIndexRef.current = nextZIndex;

  // Render active page at hi-DPI and extract true per-run styled TextLines
  useEffect(() => {
    let cancelled = false;
    setRedoCount((redoStackMapRef.current.get(sourcePageIndex) ?? []).length);
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    pendingScanRef.current = null;
    setOcrScanning(false);
    setRendering(true);
    setLines([]);
    setActiveEditId(null);
    setDraftEdit(null);
    draftBaselineRef.current = null;

    (async () => {
      try {
        const pdfjsLib = await import('pdfjs-dist');
        pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
          'pdfjs-dist/build/pdf.worker.min.mjs',
          import.meta.url,
        ).toString();

        const loadingTask = pdfjsLib.getDocument({
          data: pdfBytes.slice(0),
          disableFontFace: false,
        });
        const pdfProxy = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }

        const page = await pdfProxy.getPage(sourcePageIndex + 1);
        const vp1 = page.getViewport({ scale: 1 });
        setPageSize({ width: vp1.width, height: vp1.height });

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const renderScale = Math.min(
          3.0,
          Math.max(2.0, (1100 / Math.max(vp1.width, 1)) * dpr),
        );
        const vp = page.getViewport({ scale: renderScale });

        const canvas = canvasRef.current;
        if (canvas && !cancelled) {
          canvas.width = Math.max(1, Math.round(vp.width));
          canvas.height = Math.max(1, Math.round(vp.height));
          await page.render({ canvas, viewport: vp }).promise;
        }

        const {
          lines: extractedLines,
          rawTextItems: itemCount,
          imageOpCount: imgOps,
          viewBox: vb,
        } = await extractStyledTextLines(
          page,
          pdfjsLib,
          pdfBytes,
          sourcePageIndex,
          canvasRef.current,
        );

        page.cleanup();
        await loadingTask.destroy();

        if (!cancelled) {
          setLines(extractedLines);
          setRawTextItems(itemCount);
          setImageOpCount(imgOps);
          setViewBox(vb);
          setRendering(false);
          if (itemCount === 0 || extractedLines.length === 0) {
            setTool('replace-region');
          }
        }
      } catch {
        if (!cancelled) {
          setRendering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfBytes, sourcePageIndex]);

  const activeEdit = useMemo(
    () =>
      edits.find((e) => e.id === activeEditId) ??
      (draftEdit && draftEdit.id === activeEditId ? draftEdit : null),
    [edits, activeEditId, draftEdit],
  );
  const activeEditRef = useRef<PdfPageEdit | null>(null);
  activeEditRef.current = activeEdit;

  const replacedIds = useMemo(() => {
    const set = new Set<string>();
    for (const e of edits) {
      if (e.type === 'edited-text') set.add(e.id);
    }
    return set;
  }, [edits]);

  const sortedEdits = useMemo(
    () => [...edits].sort((a, b) => a.zIndex - b.zIndex),
    [edits],
  );

  const clearActiveSelection = useCallback(() => {
    setActiveEditId(null);
    setDraftEdit(null);
    draftBaselineRef.current = null;
    setSnapGuides([]);
  }, []);

  const isDraftChanged = useCallback(
    (next: PdfTextOverlay, base: PdfTextOverlay): boolean =>
      next.text !== base.text ||
      next.fontFamily !== base.fontFamily ||
      next.bold !== base.bold ||
      next.italic !== base.italic ||
      next.fontSizePt !== base.fontSizePt ||
      next.color !== base.color ||
      next.coverHex !== base.coverHex ||
      next.fontKey !== base.fontKey ||
      next.renderAsPatch !== base.renderAsPatch ||
      next.overflowMode !== base.overflowMode ||
      Math.abs(next.rect.x - base.rect.x) > 0.5 ||
      Math.abs(next.rect.y - base.rect.y) > 0.5 ||
      Math.abs(next.rect.width - base.rect.width) > 1 ||
      Math.abs((next.rotation ?? 0) - (base.rotation ?? 0)) > 0.1 ||
      Math.abs((next.opacity ?? 1) - (base.opacity ?? 1)) > 0.01,
    [],
  );

  const draftEditRef = useRef<PdfTextOverlay | null>(null);
  draftEditRef.current = draftEdit;

  useEffect(() => {
    if (!flushPendingDraftRef) return;
    flushPendingDraftRef.current = () => {
      const curr = draftEditRef.current;
      const base = draftBaselineRef.current;
      if (!curr || !base) return null;
      return isDraftChanged(curr, base) ? curr : null;
    };
    return () => {
      flushPendingDraftRef.current = null;
    };
  }, [flushPendingDraftRef, isDraftChanged]);

  const updateEdit = useCallback(
    (id: string, patch: Record<string, unknown>) => {
      if (draftEdit && draftEdit.id === id) {
        const nextDraft = { ...draftEdit, ...patch } as PdfTextOverlay;
        const base = draftBaselineRef.current ?? draftEdit;
        if (isDraftChanged(nextDraft, base)) {
          onEditsChange([...edits, nextDraft]);
          setDraftEdit(null);
          draftBaselineRef.current = null;
        } else {
          setDraftEdit(nextDraft);
        }
        return;
      }

      onEditsChange(
        edits.map((item) =>
          item.id === id ? ({ ...item, ...patch } as PdfPageEdit) : item,
        ),
      );
    },
    [draftEdit, edits, onEditsChange, isDraftChanged],
  );

  const deleteEdit = useCallback(
    (id: string) => {
      if (draftEdit && draftEdit.id === id) {
        clearActiveSelection();
        return;
      }
      const cache = lineCacheMapRef.current.get(id);
      if (cache) {
        releaseLineRenderCache(cache);
        lineCacheMapRef.current.delete(id);
      }
      clonedLinesMapRef.current.delete(id);
      clonedOptsMapRef.current.delete(id);
      onEditsChange(edits.filter((item) => item.id !== id));
      if (activeEditId === id) clearActiveSelection();
    },
    [draftEdit, edits, onEditsChange, activeEditId, clearActiveSelection],
  );

  const clearRedoForPage = useCallback((pageIdx: number) => {
    const existing = redoStackMapRef.current.get(pageIdx);
    if (existing && existing.length > 0) {
      for (const item of existing) {
        const c = lineCacheMapRef.current.get(item.id);
        if (c) {
          releaseLineRenderCache(c);
          lineCacheMapRef.current.delete(item.id);
        }
        clonedLinesMapRef.current.delete(item.id);
        clonedOptsMapRef.current.delete(item.id);
      }
      redoStackMapRef.current.delete(pageIdx);
      if (sourcePageIndexRef.current === pageIdx) setRedoCount(0);
    }
  }, []);

  const undoLastEdit = useCallback(() => {
    const currEdits = editsRef.current;
    if (currEdits.length === 0) return;
    const removed = currEdits[currEdits.length - 1];
    const pIdx = sourcePageIndexRef.current;
    const nextRedo = [...(redoStackMapRef.current.get(pIdx) ?? []), removed];
    redoStackMapRef.current.set(pIdx, nextRedo);
    setRedoCount(nextRedo.length);
    onEditsChange(currEdits.slice(0, -1));
    if (activeEditId === removed.id) clearActiveSelection();
  }, [onEditsChange, activeEditId, clearActiveSelection]);

  const redoLastEdit = useCallback(() => {
    const pIdx = sourcePageIndexRef.current;
    const currRedo = redoStackMapRef.current.get(pIdx) ?? [];
    if (currRedo.length === 0) return;
    const restored = currRedo[currRedo.length - 1];
    const remRedo = currRedo.slice(0, -1);
    redoStackMapRef.current.set(pIdx, remRedo);
    setRedoCount(remRedo.length);
    onEditsChange([...editsRef.current, restored]);
    setDraftEdit(null);
    draftBaselineRef.current = null;
    setActiveEditId(restored.id);
  }, [onEditsChange]);

  /** Place a new image overlay (from file picker or Ctrl+V clipboard) */
  const placeImageBlob = useCallback(
    async (blob: Blob) => {
      const mime = blob.type || 'image/png';
      let dataUrl = await readBlobAsDataUrl(blob);
      let dims = await loadImageDimensions(dataUrl);

      // Normalize WebP/GIF into PNG data URL so pdf-lib embeds cleanly
      if (mime !== 'image/png' && mime !== 'image/jpeg') {
        const c = document.createElement('canvas');
        c.width = dims.w;
        c.height = dims.h;
        const img = new Image();
        await new Promise<void>((res, rej) => {
          img.onload = () => res();
          img.onerror = rej;
          img.src = dataUrl;
        });
        c.getContext('2d')?.drawImage(img, 0, 0);
        dataUrl = c.toDataURL('image/png');
        dims = { w: c.width, h: c.height };
      }

      const maxInitialW = pageSize.width * 0.42;
      const ratio = dims.h / Math.max(1, dims.w);
      const widthPt = Math.min(maxInitialW, Math.max(72, dims.w * 0.5));
      const heightPt = Math.min(pageSize.height * 0.5, widthPt * ratio);
      const finalWidth = heightPt / Math.max(0.01, ratio);

      const imgEdit: PdfImageOverlay = {
        id: `img-${uuidv4()}`,
        pageIndex: sourcePageIndex,
        type: 'image',
        zIndex: nextZIndex,
        rect: {
          x: Math.max(12, (pageSize.width - finalWidth) / 2),
          y: Math.max(12, (pageSize.height - heightPt) / 2),
          width: finalWidth,
          height: heightPt,
        },
        imageDataUrl: dataUrl,
        mimeType: mime === 'image/jpeg' ? 'image/jpeg' : 'image/png',
        naturalWidth: dims.w,
        naturalHeight: dims.h,
        opacity: 1,
        rotation: 0,
      };
      onEditsChange([...edits, imgEdit]);
      setDraftEdit(null);
      setActiveEditId(imgEdit.id);
      setTool('edit-text');
    },
    [pageSize.width, pageSize.height, sourcePageIndex, nextZIndex, edits, onEditsChange],
  );

  // Clipboard image paste inside PDF Content Editor
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      const items = Array.from(e.clipboardData?.items ?? []);
      const imgItem = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'));
      const imgFile = imgItem?.getAsFile();
      if (imgFile) {
        e.preventDefault();
        e.stopPropagation();
        placeImageBlob(imgFile);
      }
    };
    window.addEventListener('paste', onPaste, true);
    return () => window.removeEventListener('paste', onPaste, true);
  }, [placeImageBlob]);

  // Ctrl/Cmd+Z (Undo) and Ctrl/Cmd+Y / Ctrl+Shift+Z (Redo) for PDF edits
  useEffect(() => {
    const onUndoRedoKey = (e: KeyboardEvent) => {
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
        if (editsRef.current.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          undoLastEdit();
        }
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        const pIdx = sourcePageIndexRef.current;
        if ((redoStackMapRef.current.get(pIdx) ?? []).length > 0) {
          e.preventDefault();
          e.stopPropagation();
          redoLastEdit();
        }
      }
    };
    window.addEventListener('keydown', onUndoRedoKey);
    return () => window.removeEventListener('keydown', onUndoRedoKey);
  }, [undoLastEdit, redoLastEdit]);

  // Arrow-key nudging (1pt, Shift=10pt) & Delete/Backspace when overlay selected
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!activeEdit) return;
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

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        deleteEdit(activeEdit.id);
        return;
      }

      const step = e.shiftKey ? 10 : 1;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step;
      else if (e.key === 'ArrowDown') dy = step;
      else return;

      e.preventDefault();
      updateEdit(activeEdit.id, {
        rect: {
          ...activeEdit.rect,
          x: Math.max(0, Math.min(pageSize.width - activeEdit.rect.width, activeEdit.rect.x + dx)),
          y: Math.max(0, Math.min(pageSize.height - activeEdit.rect.height, activeEdit.rect.y + dy)),
        },
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeEdit, deleteEdit, updateEdit, pageSize.width, pageSize.height]);

  /** Convert pointer client coordinates to PDF point coordinates on the page */
  const getPointerPt = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } => {
      const box = stageRef.current?.getBoundingClientRect();
      if (!box || box.width === 0 || box.height === 0) return { x: 0, y: 0 };
      return {
        x: Math.max(0, Math.min(pageSize.width, (clientX - box.left) / pxPerPt)),
        y: Math.max(0, Math.min(pageSize.height, (clientY - box.top) / pxPerPt)),
      };
    },
    [pageSize.width, pageSize.height, pxPerPt],
  );

  /** Compute magnetic snap targets and return snapped (x, y) + visual guides */
  const computeSnappedPos = useCallback(
    (
      movingId: string,
      candX: number,
      candY: number,
      w: number,
      h: number,
    ): { x: number; y: number; guides: SnapGuide[] } => {
      const xTargets: Array<{ val: number; kind: 'center' | 'edge' }> = [
        { val: PAGE_MARGIN_PT, kind: 'edge' },
        { val: pageSize.width / 2, kind: 'center' },
        { val: pageSize.width - PAGE_MARGIN_PT, kind: 'edge' },
      ];
      const yTargets: Array<{ val: number; kind: 'center' | 'edge' }> = [
        { val: PAGE_MARGIN_PT, kind: 'edge' },
        { val: pageSize.height / 2, kind: 'center' },
        { val: pageSize.height - PAGE_MARGIN_PT, kind: 'edge' },
      ];

      for (const other of edits) {
        if (other.id === movingId) continue;
        xTargets.push(
          { val: other.rect.x, kind: 'edge' },
          { val: other.rect.x + other.rect.width / 2, kind: 'center' },
          { val: other.rect.x + other.rect.width, kind: 'edge' },
        );
        yTargets.push(
          { val: other.rect.y, kind: 'edge' },
          { val: other.rect.y + other.rect.height / 2, kind: 'center' },
          { val: other.rect.y + other.rect.height, kind: 'edge' },
        );
      }

      let bestDx = SNAP_THRESHOLD_PT + 1;
      let snappedX = candX;
      let xGuide: SnapGuide | null = null;

      const xAnchors = [candX, candX + w / 2, candX + w];
      for (const anchor of xAnchors) {
        for (const t of xTargets) {
          const d = t.val - anchor;
          if (Math.abs(d) < Math.abs(bestDx)) {
            bestDx = d;
            snappedX = candX + d;
            xGuide = { axis: 'x', posPt: t.val, kind: t.kind };
          }
        }
      }

      let bestDy = SNAP_THRESHOLD_PT + 1;
      let snappedY = candY;
      let yGuide: SnapGuide | null = null;

      const yAnchors = [candY, candY + h / 2, candY + h];
      for (const anchor of yAnchors) {
        for (const t of yTargets) {
          const d = t.val - anchor;
          if (Math.abs(d) < Math.abs(bestDy)) {
            bestDy = d;
            snappedY = candY + d;
            yGuide = { axis: 'y', posPt: t.val, kind: t.kind };
          }
        }
      }

      const guides: SnapGuide[] = [];
      if (xGuide && Math.abs(bestDx) <= SNAP_THRESHOLD_PT) guides.push(xGuide);
      if (yGuide && Math.abs(bestDy) <= SNAP_THRESHOLD_PT) guides.push(yGuide);

      return {
        x: Math.max(0, Math.min(pageSize.width - w, snappedX)),
        y: Math.max(0, Math.min(pageSize.height - h, snappedY)),
        guides,
      };
    },
    [edits, pageSize.width, pageSize.height],
  );

  /** Click an existing TextRun -> Selection Mode (draftEdit) with zero mutation */
  const handleSelectRun = useCallback(
    (run: TextRun) => {
      if (tool !== 'edit-text') return;
      const existing = edits.find((e) => e.id === run.id);
      if (existing) {
        setDraftEdit(null);
        draftBaselineRef.current = null;
        setActiveEditId(existing.id);
        return;
      }

      const canvas = canvasRef.current;
      const bgHex = run.bgColor.hex;
      const fgHex = run.color.hex;

      const { widthPt, cellBottomPt } = computeAvailableColumnWidth(
        run,
        allRuns,
        pageSize.width,
        pageSize.height,
        canvas,
        bgHex,
      );

      const fontFamily = fontCategoryToFamily(run.fontCategory);
      const matchedFont = matchEmbeddedFont(
        loadedFonts,
        run.rawFontName,
        run.pdfFontId,
      );
      const cssOverride = matchedFont?.cssFamily || run.loadedCssFont || undefined;

      const origRect: RectPt = {
        x: Math.max(0, run.x - 0.8),
        y: Math.max(0, run.y - 0.5),
        width: Math.min(pageSize.width - run.x, run.width + 1.8),
        height: Math.min(pageSize.height - run.y, run.height + 1.2),
      };

      const baselineOffsetPt = run.baselineNy * pageSize.height - origRect.y;

      let letterSpacingEm = 0;
      if (!cssOverride && run.text.length > 2) {
        const measuredOrig = measurePreviewTextWidth(
          run.text,
          run.fontSize,
          fontFamily,
          run.isBold,
          run.isItalic,
          undefined,
          run.fontWeight,
        );
        if (measuredOrig > run.width * 1.01) {
          const deficitPt = measuredOrig - run.width;
          const perCharEm = -deficitPt / (run.text.length * Math.max(6, run.fontSize));
          letterSpacingEm = Math.max(-0.045, Math.round(perCharEm * 1000) / 1000);
        }
      }

      const draft: PdfTextOverlay = {
        id: run.id,
        pageIndex: sourcePageIndex,
        type: 'edited-text',
        zIndex: nextZIndex,
        rect: {
          x: origRect.x,
          y: origRect.y,
          width: Math.max(origRect.width, widthPt),
          height: origRect.height,
        },
        originCoverRect: origRect,
        coverHex: bgHex,
        baselineOffsetPt,
        cellBottomPt,
        text: run.text,
        originalText: run.text,
        fontSizePt: run.fontSize,
        fontFamily,
        bold: run.isBold,
        fontWeight: run.fontWeight,
        italic: run.isItalic,
        letterSpacingEm,
        color: fgHex,
        fontKey: matchedFont?.key,
        sourceFontName: matchedFont?.displayName ?? run.rawFontName,
        cssFontOverride: cssOverride,
        renderAsPatch: false,
        overflowMode: 'wrap',
        opacity: 1,
        rotation: 0,
      };

      draftBaselineRef.current = draft;
      setDraftEdit(draft);
      setActiveEditId(draft.id);
    },
    [tool, edits, allRuns, loadedFonts, pageSize.width, pageSize.height, sourcePageIndex, nextZIndex],
  );

  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (twoFingerActiveRef.current || !e.isPrimary) return;

      if (tool === 'pan') {
        const vp = stageScrollRef.current;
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

      if (e.target !== stageRef.current && e.target !== canvasRef.current) return;
      const pt = getPointerPt(e.clientX, e.clientY);

      if (tool === 'edit-text') {
        clearActiveSelection();
        return;
      }

      if (tool === 'add-text') {
        const canvas = canvasRef.current;
        const bgHex = canvas
          ? sampleCoverPerimeterHex(
              canvas,
              (pt.x / pageSize.width) * canvas.width,
              (pt.y / pageSize.height) * canvas.height,
              8,
              8,
            )
          : '#FFFFFF';
        const fgHex = canvas
          ? sampleInkTop20Hex(
              canvas,
              (pt.x / pageSize.width) * canvas.width,
              (pt.y / pageSize.height) * canvas.height,
              8,
              8,
              bgHex,
            )
          : '#111111';
        const fontSizePt = 14;
        const widthPt = Math.min(220, pageSize.width - PAGE_MARGIN_PT - pt.x);
        const heightPt = fontSizePt * 1.25;
        const added: PdfTextOverlay = {
          id: `add-${uuidv4()}`,
          pageIndex: sourcePageIndex,
          type: 'added-text',
          zIndex: nextZIndex,
          rect: {
            x: pt.x,
            y: pt.y,
            width: Math.max(60, widthPt),
            height: heightPt,
          },
          baselineOffsetPt: fontSizePt * 0.92,
          text: 'New text',
          fontSizePt,
          fontFamily: 'helvetica',
          bold: false,
          italic: false,
          color: fgHex,
          overflowMode: 'wrap',
          opacity: 1,
          rotation: 0,
        };
        onEditsChange([...edits, added]);
        setDraftEdit(null);
        setActiveEditId(added.id);
        setTool('edit-text');
        return;
      }

      if (tool === 'redact' || tool === 'highlight' || tool === 'replace-region') {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragStartPtRef.current = pt;
        setDraftRectPt({ x: pt.x, y: pt.y, width: 0, height: 0 });
      }
    },
    [tool, getPointerPt, clearActiveSelection, pageSize.width, pageSize.height, sourcePageIndex, nextZIndex, edits, onEditsChange],
  );

  const handleStagePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (twoFingerActiveRef.current || !e.isPrimary) return;

      if (panningRef.current) {
        const vp = stageScrollRef.current;
        if (!vp) return;
        const dx = e.clientX - panningRef.current.startClientX;
        const dy = e.clientY - panningRef.current.startClientY;
        vp.scrollLeft = panningRef.current.scrollLeft - dx;
        vp.scrollTop = panningRef.current.scrollTop - dy;
        return;
      }

      if (resizingOverlayRef.current) {
        const r = resizingOverlayRef.current;
        const dxPt = (e.clientX - r.startClientX) / pxPerPt;
        const dyPt = (e.clientY - r.startClientY) / pxPerPt;
        let { x, y, width, height } = r.origRect;
        const minW = 14;
        const minH = 10;

        if (r.handle.includes('e')) {
          width = Math.max(minW, Math.min(pageSize.width - x, r.origRect.width + dxPt));
        }
        if (r.handle.includes('s')) {
          height = Math.max(minH, Math.min(pageSize.height - y, r.origRect.height + dyPt));
        }
        if (r.handle.includes('w')) {
          const maxLeft = r.origRect.x + r.origRect.width - minW;
          const nextX = Math.max(0, Math.min(maxLeft, r.origRect.x + dxPt));
          width = r.origRect.x + r.origRect.width - nextX;
          x = nextX;
        }
        if (r.handle.includes('n')) {
          const maxTop = r.origRect.y + r.origRect.height - minH;
          const nextY = Math.max(0, Math.min(maxTop, r.origRect.y + dyPt));
          height = r.origRect.y + r.origRect.height - nextY;
          y = nextY;
        }

        // Preserve image aspect ratio on corner drags unless Shift is held
        const isCorner = r.handle.length === 2;
        if (r.aspectRatio && isCorner && !e.shiftKey) {
          height = Math.max(minH, width / r.aspectRatio);
          if (r.handle.includes('n')) {
            y = r.origRect.y + r.origRect.height - height;
          }
        }

        updateEdit(r.id, { rect: { x, y, width, height } });
        return;
      }

      if (draggingOverlayRef.current) {
        const d = draggingOverlayRef.current;
        const dxPt = (e.clientX - d.startClientX) / pxPerPt;
        const dyPt = (e.clientY - d.startClientY) / pxPerPt;
        const candX = d.origRect.x + dxPt;
        const candY = d.origRect.y + dyPt;

        const snapped = computeSnappedPos(
          d.id,
          candX,
          candY,
          d.origRect.width,
          d.origRect.height,
        );
        setSnapGuides(snapped.guides);
        updateEdit(d.id, {
          rect: {
            ...d.origRect,
            x: snapped.x,
            y: snapped.y,
          },
        });
        return;
      }

      if (!dragStartPtRef.current) return;
      const pt = getPointerPt(e.clientX, e.clientY);
      setDraftRectPt({
        x: Math.min(dragStartPtRef.current.x, pt.x),
        y: Math.min(dragStartPtRef.current.y, pt.y),
        width: Math.abs(pt.x - dragStartPtRef.current.x),
        height: Math.abs(pt.y - dragStartPtRef.current.y),
      });
    },
    [pxPerPt, pageSize.width, pageSize.height, updateEdit, computeSnappedPos, getPointerPt],
  );

  const applyClonedPatchWithCache = useCallback(
    (
      editId: string,
      existing: PdfTextOverlay,
      lineCache: LineRenderCache,
      bank: GlyphBank | null,
      canvas: HTMLCanvasElement,
      nextText: string,
      nextOpts: CloneRenderOptions & { statsLabel?: string },
    ) => {
      const scaleX = canvas.width / Math.max(1, pageSizeRef.current.width);
      const scaleY = canvas.height / Math.max(1, pageSizeRef.current.height);
      const patchRes = renderLineCacheToPatch(lineCache, bank, nextText, {
        ...nextOpts,
        maxRightX: canvas.width - 12,
      });
      const newWidthPt = Math.max(8, patchRes.widthPx / scaleX);
      const newHeightPt = Math.max(6, patchRes.heightPx / scaleY);

      const savedMeta = {
        ...nextOpts,
        statsLabel: patchRes.result.statsLabel,
      };
      clonedOptsMapRef.current.set(editId, savedMeta);
      setCloneFineTune(savedMeta);

      updateEdit(editId, {
        text: nextText,
        customPatchPngUrl: patchRes.pngDataUrl,
        originErasePngUrl: patchRes.erasePngDataUrl,
        customPatchSizePt: { width: newWidthPt, height: newHeightPt },
        rect: {
          ...existing.rect,
          width: newWidthPt,
          height: newHeightPt,
        },
      });
    },
    [updateEdit],
  );

  const recomputeClonedPatch = useCallback(
    (
      editId: string,
      nextText: string,
      nextOpts: CloneRenderOptions & { statsLabel?: string },
    ) => {
      const existing = editsRef.current.find((e) => e.id === editId);
      const lineInfo = clonedLinesMapRef.current.get(editId);
      const canvas = canvasRef.current;

      if (!existing || !isTextEdit(existing) || !lineInfo || !canvas) {
        updateEdit(editId, { text: nextText });
        return;
      }

      let lineCache = lineCacheMapRef.current.get(editId);
      if (!lineCache) {
        lineCache = prepareLineRenderCache(canvas, lineInfo, canvas.width - 12);
        lineCacheMapRef.current.set(editId, lineCache);
      }
      const bank = bandBankMapRef.current.get(sourcePageIndexRef.current) ?? null;

      applyClonedPatchWithCache(
        editId,
        existing,
        lineCache,
        bank,
        canvas,
        nextText,
        nextOpts,
      );
    },
    [updateEdit, applyClonedPatchWithCache],
  );

  const commitScannedRegionLine = useCallback(
    (
      canvas: HTMLCanvasElement,
      capturedPageIndex: number,
      matchedLine: OcrLineInfo,
      bank: GlyphBank | null,
    ) => {
      const pSize = pageSizeRef.current;
      const scaleX = canvas.width / Math.max(1, pSize.width);
      const scaleY = canvas.height / Math.max(1, pSize.height);

      const lineCache = prepareLineRenderCache(
        canvas,
        matchedLine,
        canvas.width - 12,
      );
      const prefillText = matchedLine.text;
      const initialOpts: CloneRenderOptions & { statsLabel?: string } = {
        trackingPx: 0,
        baselineShiftPx: 0,
        extraSoftnessPx: 0,
        fallbackFont: 'auto',
        useSourceCloning: true,
        followCurve: true,
        tiltDeg: 0,
      };
      const patchRes = renderLineCacheToPatch(lineCache, bank, prefillText, {
        ...initialOpts,
        maxRightX: canvas.width - 12,
      });

      const patchRectPt: RectPt = {
        x: patchRes.bbox.x0 / scaleX,
        y: patchRes.bbox.y0 / scaleY,
        width: Math.max(8, patchRes.widthPx / scaleX),
        height: Math.max(6, patchRes.heightPx / scaleY),
      };
      const bgHex = rgbTupleToHex(matchedLine.style.bgRgb);
      const fgHex = rgbTupleToHex(matchedLine.style.inkRgb);
      const fontSizePt = Math.max(
        8,
        Math.min(48, Math.round(matchedLine.style.capHeight / scaleY / 0.72)),
      );

      const editId = `region-${uuidv4()}`;
      const savedMeta = {
        ...initialOpts,
        statsLabel: prefillText
          ? `Detected "${prefillText}" · type to clone glyphs`
          : 'Custom region · type with calibrated font',
      };
      lineCacheMapRef.current.set(editId, lineCache);
      clonedLinesMapRef.current.set(editId, matchedLine);
      clonedOptsMapRef.current.set(editId, savedMeta);
      if (bank) bandBankMapRef.current.set(capturedPageIndex, bank);

      const regionEdit: PdfTextOverlay = {
        id: editId,
        pageIndex: capturedPageIndex,
        type: 'edited-text',
        zIndex: nextZIndexRef.current,
        rect: { ...patchRectPt },
        originCoverRect: { ...patchRectPt },
        coverHex: bgHex,
        baselineOffsetPt: Math.max(
          6,
          (matchedLine.style.baselineY - patchRes.bbox.y0) / scaleY,
        ),
        text: prefillText,
        originalText: prefillText,
        fontSizePt,
        fontFamily: fontCategoryToFamily(matchedLine.style.detectedFont),
        bold: matchedLine.style.isBold,
        italic: false,
        color: fgHex,
        overflowMode: 'wrap',
        opacity: 1,
        rotation: 0,
        customPatchPngUrl: patchRes.pngDataUrl,
        originErasePngUrl: patchRes.erasePngDataUrl,
        customPatchSizePt: {
          width: patchRectPt.width,
          height: patchRectPt.height,
        },
      };

      clearRedoForPage(capturedPageIndex);
      onEditsChange([...editsRef.current, regionEdit]);
      setDraftEdit(null);
      setCloneFineTune(savedMeta);
      setActiveEditId(editId);
    },
    [onEditsChange],
  );

  const handleCancelOcrScan = useCallback(() => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    pendingScanRef.current = null;
    setOcrScanning(false);
  }, []);

  const handleSkipOcrScan = useCallback(() => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    setOcrScanning(false);
    const pending = pendingScanRef.current;
    pendingScanRef.current = null;
    const session = ocrSessionRef.current;
    if (!pending || !session) return;

    const existingBank =
      bandBankMapRef.current.get(pending.capturedPageIndex) ?? null;
    const synthLine = session.synthesizeLineWithoutOcr(
      pending.canvas,
      pending.dragBBoxPx,
      existingBank,
    );
    commitScannedRegionLine(
      pending.canvas,
      pending.capturedPageIndex,
      synthLine,
      existingBank,
    );
  }, [commitScannedRegionLine]);

  const handleStagePointerUp = useCallback(() => {
    if (panningRef.current) {
      panningRef.current = null;
      return;
    }
    if (resizingOverlayRef.current) {
      resizingOverlayRef.current = null;
      return;
    }
    if (draggingOverlayRef.current) {
      draggingOverlayRef.current = null;
      setSnapGuides([]);
      return;
    }
    if (!dragStartPtRef.current || !draftRectPt) {
      dragStartPtRef.current = null;
      setDraftRectPt(null);
      return;
    }
    if (draftRectPt.width > 6 && draftRectPt.height > 5) {
      if (tool === 'replace-region') {
        const canvas = canvasRef.current;
        const session = ocrSessionRef.current;
        const capturedRectPt: RectPt = { ...draftRectPt };
        const capturedPageIndex = sourcePageIndex;

        dragStartPtRef.current = null;
        setDraftRectPt(null);

        if (!canvas || !session) return;

        const pSize = pageSizeRef.current;
        const scaleX = canvas.width / Math.max(1, pSize.width);
        const scaleY = canvas.height / Math.max(1, pSize.height);
        const dragBBoxPx: BBox = {
          x0: capturedRectPt.x * scaleX,
          y0: capturedRectPt.y * scaleY,
          x1: (capturedRectPt.x + capturedRectPt.width) * scaleX,
          y1: (capturedRectPt.y + capturedRectPt.height) * scaleY,
        };

        scanAbortRef.current?.abort();
        const ctrl = new AbortController();
        scanAbortRef.current = ctrl;
        pendingScanRef.current = { canvas, capturedPageIndex, dragBBoxPx };
        setOcrScanning(true);
        setOcrProgress(6);
        setOcrStatus('Scanning selection locally...');

        void (async () => {
          try {
            const scanRes = await session.scanContextBand(
              canvas,
              dragBBoxPx,
              capturedPageIndex,
              {
                signal: ctrl.signal,
                onProgress: (p01, st) => {
                  if (unmountedRef.current || ctrl.signal.aborted) return;
                  setOcrProgress(Math.round(p01 * 100));
                  setOcrStatus(st);
                },
              },
            );
            if (
              unmountedRef.current ||
              ctrl.signal.aborted ||
              sourcePageIndexRef.current !== capturedPageIndex
            ) {
              return;
            }
            pendingScanRef.current = null;
            setOcrScanning(false);
            commitScannedRegionLine(
              canvas,
              capturedPageIndex,
              scanRes.matchedLine,
              scanRes.bank,
            );
          } catch {
            if (!unmountedRef.current && !ctrl.signal.aborted) {
              pendingScanRef.current = null;
              setOcrScanning(false);
            }
          }
        })();
        return;
      } else {
        const shapeEdit: PdfShapeOverlay = {
          id: `${tool}-${uuidv4()}`,
          pageIndex: sourcePageIndex,
          type: tool === 'highlight' ? 'highlight' : 'whiteout',
          zIndex: nextZIndex,
          rect: draftRectPt,
          color: tool === 'highlight' ? '#FACC15' : redactColor,
          opacity: tool === 'highlight' ? 0.35 : 1,
          rotation: 0,
        };
        onEditsChange([...edits, shapeEdit]);
        setDraftEdit(null);
        setActiveEditId(shapeEdit.id);
      }
    }
    dragStartPtRef.current = null;
    setDraftRectPt(null);
  }, [
    draftRectPt,
    tool,
    sourcePageIndex,
    nextZIndex,
    redactColor,
    edits,
    onEditsChange,
    pageSize.width,
    pageSize.height,
    commitScannedRegionLine,
  ]);

  const bringToFront = useCallback(
    (id: string) => {
      updateEdit(id, { zIndex: nextZIndex });
    },
    [updateEdit, nextZIndex],
  );

  const sendToBack = useCallback(
    (id: string) => {
      const minZ = edits.reduce((m, e) => Math.min(m, e.zIndex), 1);
      updateEdit(id, { zIndex: minZ - 1 });
    },
    [edits, updateEdit],
  );

  const centerHorizontally = useCallback(
    (edit: PdfPageEdit) => {
      updateEdit(edit.id, {
        rect: {
          ...edit.rect,
          x: Math.max(0, (pageSize.width - edit.rect.width) / 2),
        },
      });
    },
    [updateEdit, pageSize.width],
  );

  const centerVertically = useCallback(
    (edit: PdfPageEdit) => {
      updateEdit(edit.id, {
        rect: {
          ...edit.rect,
          y: Math.max(0, (pageSize.height - edit.rect.height) / 2),
        },
      });
    },
    [updateEdit, pageSize.height],
  );

  const resetOverlayPos = useCallback(
    (edit: PdfPageEdit) => {
      if (edit.originCoverRect) {
        updateEdit(edit.id, {
          rect: { ...edit.originCoverRect },
        });
      }
    },
    [updateEdit],
  );

  const nudgeActiveBy = useCallback(
    (dx: number, dy: number) => {
      const target = activeEditRef.current;
      if (!target) return;
      updateEdit(target.id, {
        rect: {
          ...target.rect,
          x: Math.max(
            0,
            Math.min(pageSizeRef.current.width - target.rect.width, target.rect.x + dx),
          ),
          y: Math.max(
            0,
            Math.min(pageSizeRef.current.height - target.rect.height, target.rect.y + dy),
          ),
        },
      });
    },
    [updateEdit],
  );

  const stopNudgeHold = useCallback(() => {
    if (nudgeTimerRef.current?.timeout) {
      window.clearTimeout(nudgeTimerRef.current.timeout);
    }
    if (nudgeTimerRef.current?.interval) {
      window.clearInterval(nudgeTimerRef.current.interval);
    }
    nudgeTimerRef.current = null;
  }, []);

  const startNudgeHold = useCallback(
    (dx: number, dy: number) => {
      stopNudgeHold();
      nudgeActiveBy(dx, dy);
      const timeout = window.setTimeout(() => {
        const interval = window.setInterval(() => nudgeActiveBy(dx, dy), 55);
        nudgeTimerRef.current = { interval };
      }, 260);
      nudgeTimerRef.current = { timeout };
    },
    [nudgeActiveBy, stopNudgeHold],
  );

  const scrollOverlayIntoView = useCallback(
    (edit: PdfPageEdit) => {
      const vp = stageScrollRef.current;
      if (!vp) return;
      const topPx = edit.rect.y * pxPerPt;
      vp.scrollTo({
        top: Math.max(0, topPx - Math.max(40, vp.clientHeight * 0.25)),
        behavior: 'smooth',
      });
    },
    [pxPerPt],
  );

  // 2-finger pinch-to-zoom & pan handlers on the PDF viewport
  const handleStageTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 2 && stageScrollRef.current) {
        twoFingerActiveRef.current = true;
        dragStartPtRef.current = null;
        draggingOverlayRef.current = null;
        resizingOverlayRef.current = null;
        panningRef.current = null;
        setDraftRectPt(null);

        const t0 = e.touches[0];
        const t1 = e.touches[1];
        pinchRef.current = {
          dist0: Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)),
          zoom0: zoom,
          midX0: (t0.clientX + t1.clientX) / 2,
          midY0: (t0.clientY + t1.clientY) / 2,
          scrollLeft0: stageScrollRef.current.scrollLeft,
          scrollTop0: stageScrollRef.current.scrollTop,
        };
      }
    },
    [zoom],
  );

  const handleStageTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 2 && pinchRef.current && stageScrollRef.current) {
        e.preventDefault();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        const ratio = dist / pinchRef.current.dist0;
        const nextZoom = Math.max(0.35, Math.min(2.5, Number((pinchRef.current.zoom0 * ratio).toFixed(2))));
        setZoom(nextZoom);

        const vp = stageScrollRef.current;
        vp.scrollLeft = pinchRef.current.scrollLeft0 - (midX - pinchRef.current.midX0);
        vp.scrollTop = pinchRef.current.scrollTop0 - (midY - pinchRef.current.midY0);
      }
    },
    [],
  );

  const handleStageTouchEnd = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) {
      pinchRef.current = null;
      if (e.touches.length === 0) twoFingerActiveRef.current = false;
    }
  }, []);

  const RESIZE_HANDLES: Array<{ handle: ResizeHandle; style: React.CSSProperties; cls: string }> = [
    { handle: 'nw', style: { left: '0%', top: '0%' }, cls: 'cursor-nwse-resize' },
    { handle: 'n', style: { left: '50%', top: '0%' }, cls: 'cursor-ns-resize' },
    { handle: 'ne', style: { left: '100%', top: '0%' }, cls: 'cursor-nesw-resize' },
    { handle: 'e', style: { left: '100%', top: '50%' }, cls: 'cursor-ew-resize' },
    { handle: 'se', style: { left: '100%', top: '100%' }, cls: 'cursor-nwse-resize' },
    { handle: 's', style: { left: '50%', top: '100%' }, cls: 'cursor-ns-resize' },
    { handle: 'sw', style: { left: '0%', top: '100%' }, cls: 'cursor-nesw-resize' },
    { handle: 'w', style: { left: '0%', top: '50%' }, cls: 'cursor-ew-resize' },
  ];

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#09090B]">
      {/* Horizontal Scrollable Single-Row Tool Rail */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 sm:px-4 py-2 border-b border-white/[0.07] bg-[#0E0F13] overflow-x-auto no-scrollbar">
        <div className="flex items-center gap-1 shrink-0">
          {(
            [
              { id: 'edit-text', label: 'Edit Text', icon: 'MousePointerClick' },
              { id: 'pan', label: 'Pan', icon: 'Hand' },
              { id: 'replace-region', label: 'Replace Region', icon: 'ScanText' },
              { id: 'add-text', label: 'Add Text', icon: 'Type' },
              { id: 'redact', label: 'Whiteout', icon: 'Eraser' },
              { id: 'highlight', label: 'Highlight', icon: 'Highlighter' },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTool(t.id)}
              className={`shrink-0 inline-flex items-center gap-1.5 h-9 md:h-7 px-2.5 rounded-md border font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                tool === t.id
                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                  : 'border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
              }`}
            >
              <Icon name={t.icon} size={12} strokeWidth={2} />
              <span>{t.label}</span>
            </button>
          ))}

          {/* Add Image button */}
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) placeImageBlob(f);
            }}
          />
          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            title="Place an image / signature / logo (or press Ctrl+V)"
            className="shrink-0 inline-flex items-center gap-1.5 h-9 md:h-7 px-2.5 rounded-md border border-white/[0.08] bg-[#181A20] hover:border-amber-500/45 hover:text-amber-300 font-mono text-[11px] font-medium text-zinc-300 transition-colors cursor-pointer"
          >
            <Icon name="ImagePlus" size={12} strokeWidth={2} />
            <span>Add Image</span>
          </button>

          {tool === 'redact' && (
            <div className="shrink-0 inline-flex items-center gap-1 ml-1 pl-2 border-l border-white/[0.08]">
              {['#FFFFFF', '#000000'].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setRedactColor(c)}
                  title={c === '#FFFFFF' ? 'Whiteout' : 'Black Redact'}
                  className={`w-7 h-7 md:w-5 md:h-5 rounded border cursor-pointer ${
                    redactColor === c
                      ? 'border-amber-400 ring-1 ring-amber-400/50'
                      : 'border-white/25'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          )}

          {(edits.length > 0 || redoCount > 0) && (
            <div className="hidden md:inline-flex shrink-0 ml-1 items-center gap-1">
              <button
                type="button"
                onClick={undoLastEdit}
                disabled={edits.length === 0}
                title="Undo last edit on this page (Ctrl+Z)"
                className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] disabled:opacity-30 font-mono text-[11px] text-zinc-300 cursor-pointer disabled:cursor-not-allowed"
              >
                <Icon name="Undo2" size={12} />
                <span>Undo</span>
              </button>
              <button
                type="button"
                onClick={redoLastEdit}
                disabled={redoCount === 0}
                title="Redo last undone edit (Ctrl+Y)"
                className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] disabled:opacity-30 font-mono text-[11px] text-zinc-300 cursor-pointer disabled:cursor-not-allowed"
              >
                <Icon name="Redo2" size={12} />
              </button>
            </div>
          )}
        </div>

        {/* Desktop Page Nav + Debug Hitboxes + Fit Width + Zoom (mobile controls live on the side rail) */}
        <div className="hidden md:flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setDebugHitboxes((v) => !v)}
            title="Show extracted text hitboxes & page telemetry"
            className={`inline-flex items-center gap-1 h-7 px-2 rounded-md border font-mono text-[10px] font-medium transition-colors cursor-pointer ${
              debugHitboxes
                ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-300'
                : 'border-white/[0.08] bg-[#181A20] text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>Debug</span>
          </button>
          {pageCount > 1 && (
            <div className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-300 tabular-nums">
              <button
                type="button"
                onClick={onPrev}
                disabled={!canPrev}
                className="w-7 h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] disabled:opacity-30 cursor-pointer"
              >
                <Icon name="ChevronLeft" size={13} />
              </button>
              <span className="px-1">{pageLabel}</span>
              <button
                type="button"
                onClick={onNext}
                disabled={!canNext}
                className="w-7 h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] disabled:opacity-30 cursor-pointer"
              >
                <Icon name="ChevronRight" size={13} />
              </button>
            </div>
          )}

          <div className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-400 tabular-nums">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.35, Number((z - 0.15).toFixed(2))))}
              title="Zoom out"
              className="w-7 h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] cursor-pointer"
            >
              <Icon name="ZoomOut" size={12} />
            </button>
            <button
              type="button"
              onClick={fitToWidth}
              title="Fit page width"
              className="h-7 px-2 rounded-md border border-white/[0.08] bg-[#181A20] text-[10px] hover:text-zinc-100 cursor-pointer"
            >
              Fit ({Math.round(zoom * 100)}%)
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
              title="Zoom in"
              className="w-7 h-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] hover:border-white/[0.2] cursor-pointer"
            >
              <Icon name="ZoomIn" size={12} />
            </button>
          </div>
        </div>
      </div>

      {/* Sticky Zero-Text / Image-Only Page Banner directly beneath toolbar */}
      {!rendering && (rawTextItems === 0 || allRuns.length === 0) && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-amber-500/30 bg-amber-500/10 text-xs">
          <div className="flex items-center gap-2 text-amber-200">
            <Icon name="AlertTriangle" size={14} className="text-amber-400 shrink-0" />
            <span>
              No editable text layer detected on this page (scanned or flattened PDF). Use{' '}
              <strong className="text-amber-300">Replace Region</strong> to drag over any text and edit it.
            </span>
          </div>
          {tool !== 'replace-region' && (
            <button
              type="button"
              onClick={() => setTool('replace-region')}
              className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-[11px] cursor-pointer"
            >
              <Icon name="ScanText" size={12} />
              Switch to Replace Region
            </button>
          )}
        </div>
      )}

      {/* Desktop Contextual Style, Alignment & Layer Bar */}
      {activeEdit && (
        <div className="hidden md:flex shrink-0 flex-col border-b border-amber-500/20 bg-amber-500/[0.05] text-xs animate-bench-in">
          <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          {isTextEdit(activeEdit) && (
            <>
              <input
                type="text"
                value={activeEdit.text}
                autoFocus
                onChange={(e) => {
                  const val = e.target.value;
                  if (clonedLinesMapRef.current.has(activeEdit.id)) {
                    recomputeClonedPatch(activeEdit.id, val, cloneFineTune);
                  } else {
                    updateEdit(activeEdit.id, { text: val });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.stopPropagation();
                    clearActiveSelection();
                  }
                }}
                placeholder="Replacement text (leave blank to erase)…"
                className="flex-1 min-w-[160px] h-7 px-2.5 rounded-md bg-[#09090B] border border-amber-500/50 font-mono text-xs text-zinc-100 focus:outline-none"
              />

              {clonedLinesMapRef.current.has(activeEdit.id) ? (
                <>
                  <button
                    type="button"
                    onClick={() => setShowCloneFineTune((v) => !v)}
                    title="Fine-tune cloned glyph tracking, baseline, blur & fallback"
                    className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-md border font-mono text-[10px] font-medium cursor-pointer transition-colors ${
                      showCloneFineTune
                        ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                        : 'border-white/[0.1] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
                    }`}
                  >
                    <Icon name="Wand2" size={11} />
                    <span>Fine-Tune</span>
                  </button>
                  {(() => {
                    const cLine = clonedLinesMapRef.current.get(activeEdit.id);
                    const cDeg = cLine
                      ? getCurveAngleDeg(cLine.curve, cLine.bbox.x0, cLine.bbox.x1)
                      : 0;
                    const hasC =
                      cLine !== undefined &&
                      (Math.abs(cDeg) >= 0.25 || cLine.curve.mode === 'quadratic');

                    return (
                      <>
                        {hasC && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 font-mono text-[10px] text-amber-300 tabular-nums">
                            Curve Lock: {cDeg >= 0 ? '+' : ''}
                            {cDeg.toFixed(1)}°
                          </span>
                        )}
                        {cLine && cLine.lowConfidenceWordCount > 0 && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/35 font-mono text-[10px] text-rose-300">
                            Low-conf OCR ({cLine.lowConfidenceWordCount})
                          </span>
                        )}
                        {cloneFineTune.statsLabel && (
                          <span className="font-mono text-[10px] text-emerald-400/90 truncate max-w-[260px]">
                            {cloneFineTune.statsLabel}
                          </span>
                        )}
                      </>
                    );
                  })()}
                </>
              ) : (
                <>

              <select
                value={activeEdit.fontFamily}
                onChange={(e) =>
                  updateEdit(activeEdit.id, {
                    fontFamily: e.target.value as PdfFontFamily,
                    fontKey: undefined,
                    cssFontOverride: undefined,
                  })
                }
                aria-label="Font family"
                className="h-7 px-2 rounded-md bg-[#09090B] border border-white/[0.1] font-mono text-[11px] text-zinc-200 focus:outline-none"
              >
                <option value="helvetica">Sans</option>
                <option value="times">Serif</option>
                <option value="courier">Mono</option>
              </select>

              <input
                ref={fontInputRef}
                type="file"
                accept=".ttf,.otf,.woff,.woff2"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (!f || !activeEdit) return;
                  const entry = await onAddCustomFont(f);
                  if (entry) {
                    updateEdit(activeEdit.id, {
                      fontKey: entry.key,
                      cssFontOverride: entry.cssFamily || undefined,
                      renderAsPatch: false,
                    });
                  }
                }}
              />
              <button
                type="button"
                onClick={() => fontInputRef.current?.click()}
                title="Load a local .ttf / .otf font file"
                className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-white/[0.1] bg-[#181A20] hover:border-amber-500/45 hover:text-amber-300 font-mono text-[10px] text-zinc-300 cursor-pointer"
              >
                <Icon name="Upload" size={11} />
                <span>Font</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  updateEdit(activeEdit.id, {
                    renderAsPatch: !activeEdit.renderAsPatch,
                  })
                }
                title="300 DPI PNG visual patch"
                className={`inline-flex items-center gap-1 h-7 px-2 rounded-md border font-mono text-[10px] font-medium cursor-pointer transition-colors ${
                  activeEdit.renderAsPatch
                    ? 'border-sky-500/55 bg-sky-500/15 text-sky-300'
                    : 'border-white/[0.1] bg-[#181A20] text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Icon name="Image" size={11} />
                <span>Patch</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  updateEdit(activeEdit.id, {
                    bold: !activeEdit.bold,
                    fontWeight: !activeEdit.bold ? 700 : 400,
                  })
                }
                title="Bold"
                className={`h-7 w-7 rounded-md flex items-center justify-center border cursor-pointer ${
                  activeEdit.bold
                    ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                    : 'border-white/[0.1] bg-[#181A20] text-zinc-400'
                }`}
              >
                <Icon name="Bold" size={12} strokeWidth={2.5} />
              </button>

              <button
                type="button"
                onClick={() => updateEdit(activeEdit.id, { italic: !activeEdit.italic })}
                title="Italic"
                className={`h-7 w-7 rounded-md flex items-center justify-center border cursor-pointer ${
                  activeEdit.italic
                    ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                    : 'border-white/[0.1] bg-[#181A20] text-zinc-400'
                }`}
              >
                <Icon name="Italic" size={12} strokeWidth={2.25} />
              </button>

              <div className="inline-flex p-0.5 rounded-md bg-[#09090B] border border-white/[0.1]">
                {(
                  [
                    { id: 'wrap', label: 'Wrap' },
                    { id: 'shrink', label: 'Fit' },
                  ] as Array<{ id: PdfOverflowMode; label: string }>
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => updateEdit(activeEdit.id, { overflowMode: mode.id })}
                    className={`px-2 py-0.5 rounded font-mono text-[10px] font-medium cursor-pointer transition-colors ${
                      activeEdit.overflowMode === mode.id
                        ? 'bg-amber-500 text-zinc-950 font-semibold'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              <div className="inline-flex items-center gap-1 bg-[#09090B] border border-white/[0.1] rounded-md px-1.5 h-7">
                <button
                  type="button"
                  onClick={() =>
                    updateEdit(activeEdit.id, {
                      fontSizePt: Math.max(6, activeEdit.fontSizePt - 1),
                    })
                  }
                  className="text-zinc-400 hover:text-zinc-100 px-1 cursor-pointer"
                >
                  -
                </button>
                <span className="font-mono text-[10px] text-zinc-200 w-7 text-center tabular-nums">
                  {Math.round(activeEdit.fontSizePt)}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    updateEdit(activeEdit.id, {
                      fontSizePt: Math.min(72, activeEdit.fontSizePt + 1),
                    })
                  }
                  className="text-zinc-400 hover:text-zinc-100 px-1 cursor-pointer"
                >
                  +
                </button>
              </div>

              <label className="inline-flex items-center gap-1 text-[10px] font-mono text-zinc-400">
                <span>Ink</span>
                <input
                  type="color"
                  value={activeEdit.color}
                  onChange={(e) => updateEdit(activeEdit.id, { color: e.target.value })}
                  className="w-6 h-6 rounded border border-white/20 bg-transparent cursor-pointer"
                />
              </label>

              {activeEdit.type === 'edited-text' && (
                <label className="inline-flex items-center gap-1 text-[10px] font-mono text-zinc-400">
                  <span>Cover</span>
                  <input
                    type="color"
                    value={activeEdit.coverHex ?? '#FFFFFF'}
                    onChange={(e) => updateEdit(activeEdit.id, { coverHex: e.target.value })}
                    className="w-6 h-6 rounded border border-white/20 bg-transparent cursor-pointer"
                  />
                </label>
              )}
                </>
              )}
            </>
          )}

          {isShapeEdit(activeEdit) && (
            <>
              <span className="font-mono text-[11px] text-zinc-300">
                {activeEdit.type === 'highlight' ? 'Highlight' : 'Whiteout'}
              </span>
              <input
                type="color"
                value={activeEdit.color}
                onChange={(e) => updateEdit(activeEdit.id, { color: e.target.value })}
                className="w-6 h-6 rounded border border-white/20 bg-transparent cursor-pointer"
              />
            </>
          )}

          {isImageEdit(activeEdit) && (
            <span className="font-mono text-[11px] text-zinc-300 tabular-nums">
              Image · {Math.round(activeEdit.rect.width)}×{Math.round(activeEdit.rect.height)}pt
            </span>
          )}

          {/* Shared Alignment, Opacity, Rotation & Layer controls */}
          <span className="w-px h-4 bg-white/[0.1]" />

          <button
            type="button"
            onClick={() => centerHorizontally(activeEdit)}
            title="Center horizontally on page"
            className="h-7 w-7 rounded-md flex items-center justify-center border border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-amber-500/40 hover:text-amber-300 cursor-pointer"
          >
            <Icon name="AlignCenterHorizontal" size={12} />
          </button>
          <button
            type="button"
            onClick={() => centerVertically(activeEdit)}
            title="Center vertically on page"
            className="h-7 w-7 rounded-md flex items-center justify-center border border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-amber-500/40 hover:text-amber-300 cursor-pointer"
          >
            <Icon name="AlignCenterVertical" size={12} />
          </button>

          <button
            type="button"
            onClick={() => bringToFront(activeEdit.id)}
            title="Bring to front"
            className="h-7 w-7 rounded-md flex items-center justify-center border border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-white/[0.22] cursor-pointer"
          >
            <Icon name="ArrowUpToLine" size={12} />
          </button>
          <button
            type="button"
            onClick={() => sendToBack(activeEdit.id)}
            title="Send to back"
            className="h-7 w-7 rounded-md flex items-center justify-center border border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-white/[0.22] cursor-pointer"
          >
            <Icon name="ArrowDownToLine" size={12} />
          </button>

          {(isImageEdit(activeEdit) || isShapeEdit(activeEdit)) && (
            <label className="inline-flex items-center gap-1.5 text-[10px] font-mono text-zinc-400">
              <span>Opacity</span>
              <input
                type="range"
                min={10}
                max={100}
                step={5}
                value={Math.round((activeEdit.opacity ?? 1) * 100)}
                onChange={(e) =>
                  updateEdit(activeEdit.id, { opacity: Number(e.target.value) / 100 })
                }
                className="w-16 accent-amber-500 cursor-pointer"
              />
            </label>
          )}

          {isImageEdit(activeEdit) && (
            <button
              type="button"
              onClick={() =>
                updateEdit(activeEdit.id, {
                  rotation: ((activeEdit.rotation ?? 0) + 90) % 360,
                })
              }
              title="Rotate 90°"
              className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-amber-500/40 font-mono text-[10px] cursor-pointer"
            >
              <Icon name="RotateCw" size={11} />
              <span>{activeEdit.rotation ?? 0}°</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => deleteEdit(activeEdit.id)}
            title="Delete (Del)"
            className="ml-auto h-7 w-7 rounded-md flex items-center justify-center border border-rose-500/30 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 cursor-pointer"
          >
            <Icon name="Trash2" size={12} />
          </button>

          <button
            type="button"
            onClick={clearActiveSelection}
            className="h-7 px-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-[11px] cursor-pointer"
          >
            Done
          </button>
          </div>

          {isTextEdit(activeEdit) &&
            clonedLinesMapRef.current.has(activeEdit.id) &&
            showCloneFineTune && (
              <div className="flex flex-wrap items-center gap-4 px-4 py-2 border-t border-white/[0.07] bg-[#0E0F13]/80 font-mono text-[10px]">
                <label className="inline-flex items-center gap-2 text-zinc-400">
                  <span>Tracking</span>
                  <input
                    type="range"
                    min={-2}
                    max={4}
                    step={0.1}
                    value={cloneFineTune.trackingPx ?? 0}
                    onChange={(e) => {
                      const next = { ...cloneFineTune, trackingPx: Number(e.target.value) };
                      recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                    }}
                    className="w-20 accent-amber-500 cursor-pointer"
                  />
                  <span className="text-zinc-200 tabular-nums w-11">
                    {(cloneFineTune.trackingPx ?? 0) >= 0 ? '+' : ''}
                    {(cloneFineTune.trackingPx ?? 0).toFixed(1)}px
                  </span>
                </label>

                <label className="inline-flex items-center gap-2 text-zinc-400">
                  <span>Baseline</span>
                  <input
                    type="range"
                    min={-4}
                    max={4}
                    step={0.5}
                    value={cloneFineTune.baselineShiftPx ?? 0}
                    onChange={(e) => {
                      const next = { ...cloneFineTune, baselineShiftPx: Number(e.target.value) };
                      recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                    }}
                    className="w-20 accent-amber-500 cursor-pointer"
                  />
                  <span className="text-zinc-200 tabular-nums w-11">
                    {(cloneFineTune.baselineShiftPx ?? 0) >= 0 ? '+' : ''}
                    {(cloneFineTune.baselineShiftPx ?? 0).toFixed(1)}px
                  </span>
                </label>

                <label className="inline-flex items-center gap-2 text-zinc-400">
                  <span>Softness</span>
                  <input
                    type="range"
                    min={0}
                    max={1.2}
                    step={0.1}
                    value={cloneFineTune.extraSoftnessPx ?? 0}
                    onChange={(e) => {
                      const next = { ...cloneFineTune, extraSoftnessPx: Number(e.target.value) };
                      recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                    }}
                    className="w-20 accent-amber-500 cursor-pointer"
                  />
                  <span className="text-zinc-200 tabular-nums w-9">
                    {(cloneFineTune.extraSoftnessPx ?? 0).toFixed(1)}px
                  </span>
                </label>

                <label className="inline-flex items-center gap-2 text-zinc-400">
                  <span>Tilt</span>
                  <input
                    type="range"
                    min={-5}
                    max={5}
                    step={0.1}
                    value={cloneFineTune.tiltDeg ?? 0}
                    onChange={(e) => {
                      const next = { ...cloneFineTune, tiltDeg: Number(e.target.value) };
                      recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                    }}
                    className="w-20 accent-amber-500 cursor-pointer"
                  />
                  <span className="text-zinc-200 tabular-nums w-10">
                    {(cloneFineTune.tiltDeg ?? 0) >= 0 ? '+' : ''}
                    {(cloneFineTune.tiltDeg ?? 0).toFixed(1)}°
                  </span>
                </label>

                <div className="inline-flex items-center gap-1">
                  <span className="text-zinc-500 mr-1">Fallback:</span>
                  {(['auto', 'serif', 'sans', 'mono'] as FallbackFontChoice[]).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => {
                        const next = { ...cloneFineTune, fallbackFont: f };
                        recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                      }}
                      className={`px-1.5 py-0.5 rounded uppercase cursor-pointer ${
                        (cloneFineTune.fallbackFont ?? 'auto') === f
                          ? 'bg-amber-500 text-zinc-950 font-semibold'
                          : 'bg-[#181A20] border border-white/[0.08] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {f}
                    </button>
                  ))}
                </div>

                <label className="inline-flex items-center gap-1.5 text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={cloneFineTune.followCurve ?? true}
                    onChange={(e) => {
                      const next = { ...cloneFineTune, followCurve: e.target.checked };
                      recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                    }}
                    className="accent-amber-500"
                  />
                  <span>Follow Scan Curve</span>
                </label>

                <label className="inline-flex items-center gap-1.5 text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={cloneFineTune.useSourceCloning ?? true}
                    onChange={(e) => {
                      const next = { ...cloneFineTune, useSourceCloning: e.target.checked };
                      recomputeClonedPatch(activeEdit.id, activeEdit.text, next);
                    }}
                    className="accent-amber-500"
                  />
                  <span>Clone Glyphs</span>
                </label>
              </div>
            )}
        </div>
      )}

      {/* Main Page Stage + Mobile Side Control Dock */}
      <div className="relative flex-1 min-h-0 flex overflow-hidden">
        <div
          ref={stageScrollRef}
          onTouchStart={handleStageTouchStart}
          onTouchMove={handleStageTouchMove}
          onTouchEnd={handleStageTouchEnd}
          onTouchCancel={handleStageTouchEnd}
          className="flex-1 min-h-0 overflow-auto flex p-3 pr-14 md:p-8"
        >
        <div className="relative flex flex-col items-center gap-2 m-auto shrink-0">
          <div
            ref={stageRef}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
            onPointerCancel={handleStagePointerUp}
            style={{
              width: `${displayWidth}px`,
              transform: addedRotation ? `rotate(${addedRotation}deg)` : undefined,
            }}
            className={`relative bg-white rounded-sm shadow-[0_20px_60px_rgba(0,0,0,0.85)] select-none ${
              tool === 'pan'
                ? 'cursor-grab active:cursor-grabbing touch-none'
                : tool === 'replace-region' || tool === 'redact' || tool === 'highlight'
                  ? 'cursor-dark-crosshair touch-none'
                  : tool === 'add-text'
                    ? 'cursor-dark-crosshair touch-pan-x touch-pan-y'
                    : 'cursor-default touch-pan-x touch-pan-y'
            }`}
          >
            <canvas ref={canvasRef} className="block w-full h-auto rounded-sm" />

            {ocrScanning && (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="pointer-events-auto absolute top-3 left-1/2 -translate-x-1/2 z-50 inline-flex items-center gap-2.5 px-3 py-1.5 rounded-full bg-[#111216]/95 border border-amber-500/45 shadow-lg cursor-default whitespace-nowrap"
              >
                <Icon name="Loader2" size={13} className="text-amber-400 animate-spin" />
                <span className="font-mono text-[11px] text-zinc-200 tabular-nums">
                  {ocrStatus || 'Scanning selection locally...'} {ocrProgress}%
                </span>
                <span className="w-px h-3.5 bg-white/[0.12]" />
                <button
                  type="button"
                  onClick={handleSkipOcrScan}
                  className="min-h-[34px] px-1.5 font-mono text-[10px] font-medium text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  Skip OCR
                </button>
                <button
                  type="button"
                  onClick={handleCancelOcrScan}
                  className="min-h-[34px] px-1.5 font-mono text-[10px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Debug Hitboxes Telemetry Pill */}
            {debugHitboxes && (
              <div className="pointer-events-none absolute top-2 left-2 z-50 px-2.5 py-1 rounded-md bg-zinc-950/90 border border-cyan-400/50 font-mono text-[10px] text-cyan-300 tabular-nums shadow-lg">
                items: {rawTextItems} | blocks: {allRuns.length} | images/page: {imageOpCount} | zoom:{' '}
                {Math.round(zoom * 100)}% | view: [{viewBox.map((n) => Math.round(n)).join(',')}]
              </div>
            )}

            {rendering && (
              <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/75 rounded-sm">
                <div className="flex items-center gap-2 font-mono text-xs text-zinc-300">
                  <Icon name="Loader2" size={16} className="animate-spin text-amber-400" />
                  <span>Extracting styled text runs…</span>
                </div>
              </div>
            )}

            {/* Magnetic Alignment Snap Guides */}
            {snapGuides.map((g, idx) =>
              g.axis === 'x' ? (
                <div
                  key={`gx-${idx}`}
                  style={{ left: `${(g.posPt / pageSize.width) * 100}%` }}
                  className={`pointer-events-none absolute top-0 bottom-0 w-px border-l border-dashed z-40 ${
                    g.kind === 'center' ? 'border-emerald-400' : 'border-amber-400'
                  }`}
                />
              ) : (
                <div
                  key={`gy-${idx}`}
                  style={{ top: `${(g.posPt / pageSize.height) * 100}%` }}
                  className={`pointer-events-none absolute left-0 right-0 h-px border-t border-dashed z-40 ${
                    g.kind === 'center' ? 'border-emerald-400' : 'border-amber-400'
                  }`}
                />
              ),
            )}

            {/* Per-run interactive hitboxes inside exact canvas coordinate wrapper */}
            {!rendering &&
              (tool === 'edit-text' || debugHitboxes) &&
              lines.map((line) =>
                line.runs.map((run) => {
                  if (replacedIds.has(run.id)) return null;
                  const isHover = hoveredRunId === run.id;
                  const isSelectedDraft =
                    draftEdit?.id === run.id && activeEditId === run.id;
                  const styleSummary = [
                    run.rawFontName,
                    `${run.fontSize}pt`,
                    run.isBold ? `Bold (${run.fontWeight})` : '',
                    run.isItalic ? 'Italic' : '',
                    run.color.hex,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <button
                      key={run.id}
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onMouseEnter={() => setHoveredRunId(run.id)}
                      onMouseLeave={() => setHoveredRunId(null)}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectRun(run);
                      }}
                      title={`${styleSummary}\n"${run.text}"`}
                      style={{
                        left: `${run.nx * 100}%`,
                        top: `${run.ny * 100}%`,
                        width: `${run.nw * 100}%`,
                        height: `${run.nh * 100}%`,
                        ...(debugHitboxes
                          ? {
                              border: '1px dashed #06B6D4',
                              backgroundColor: 'rgba(6, 182, 212, 0.12)',
                            }
                          : undefined),
                      }}
                      className={`absolute rounded-[2px] transition-all cursor-text pointer-events-auto ${
                        isSelectedDraft
                          ? 'ring-2 ring-amber-400 bg-amber-400/10 z-20'
                          : isHover
                            ? 'bg-amber-400/20 ring-1 ring-amber-400/90 z-[9]'
                            : 'hover:bg-amber-400/15 z-[8]'
                      }`}
                    />
                  );
                }),
              )}

            {/* Applied overlays (sorted by zIndex) */}
            {sortedEdits.map((edit) => {
              const isSelected = activeEditId === edit.id;
              const leftPct = (edit.rect.x / pageSize.width) * 100;
              const topPct = (edit.rect.y / pageSize.height) * 100;
              const widthPct = (edit.rect.width / pageSize.width) * 100;
              const heightPct = (edit.rect.height / pageSize.height) * 100;

              const startDragOverlay = (e: React.PointerEvent) => {
                if (twoFingerActiveRef.current || !e.isPrimary) return;
                e.stopPropagation();
                setActiveEditId(edit.id);
                setDraftEdit(null);
                draggingOverlayRef.current = {
                  id: edit.id,
                  startClientX: e.clientX,
                  startClientY: e.clientY,
                  origRect: { ...edit.rect },
                };
                stageRef.current?.setPointerCapture(e.pointerId);
              };

              const startResizeOverlay = (e: React.PointerEvent, handle: ResizeHandle) => {
                if (twoFingerActiveRef.current || !e.isPrimary) return;
                e.stopPropagation();
                resizingOverlayRef.current = {
                  id: edit.id,
                  handle,
                  startClientX: e.clientX,
                  startClientY: e.clientY,
                  origRect: { ...edit.rect },
                  aspectRatio: isImageEdit(edit)
                    ? edit.naturalWidth / Math.max(1, edit.naturalHeight)
                    : null,
                };
                stageRef.current?.setPointerCapture(e.pointerId);
              };

              const renderHandles = () =>
                isSelected
                  ? RESIZE_HANDLES.map(({ handle, style, cls }) => (
                      <div
                        key={handle}
                        onPointerDown={(e) => startResizeOverlay(e, handle)}
                        style={style}
                        className={`touch-none absolute w-10 h-10 -translate-x-1/2 -translate-y-1/2 flex items-center justify-center z-30 ${cls}`}
                      >
                        <span className="w-3 h-3 rounded-[2px] bg-amber-400 border border-zinc-950 shadow" />
                      </div>
                    ))
                  : null;

              if (isShapeEdit(edit)) {
                return (
                  <div
                    key={edit.id}
                    onPointerDown={startDragOverlay}
                    style={{
                      left: `${leftPct}%`,
                      top: `${topPct}%`,
                      width: `${widthPct}%`,
                      height: `${heightPct}%`,
                      backgroundColor: edit.color,
                      opacity: edit.opacity ?? 1,
                      zIndex: 10 + edit.zIndex,
                    }}
                    className={`touch-none absolute cursor-move ${
                      isSelected ? 'ring-2 ring-amber-400' : 'hover:ring-1 hover:ring-amber-400/60'
                    }`}
                  >
                    {renderHandles()}
                  </div>
                );
              }

              if (isImageEdit(edit)) {
                return (
                  <div
                    key={edit.id}
                    onPointerDown={startDragOverlay}
                    style={{
                      left: `${leftPct}%`,
                      top: `${topPct}%`,
                      width: `${widthPct}%`,
                      height: `${heightPct}%`,
                      opacity: edit.opacity ?? 1,
                      transform: edit.rotation ? `rotate(${edit.rotation}deg)` : undefined,
                      zIndex: 10 + edit.zIndex,
                    }}
                    className={`touch-none absolute cursor-move ${
                      isSelected ? 'ring-2 ring-amber-400' : 'hover:ring-1 hover:ring-amber-400/60'
                    }`}
                  >
                    <img
                      src={edit.imageDataUrl}
                      alt="Placed graphic"
                      draggable={false}
                      className="w-full h-full object-fill pointer-events-none select-none"
                    />
                    {renderHandles()}
                  </div>
                );
              }

              // Text overlay ('edited-text' | 'added-text')
              const maxWidthPx = edit.rect.width * pxPerPt;
              const desiredFontPx = edit.fontSizePt * pxPerPt;
              const renderedFontPx =
                edit.overflowMode === 'shrink'
                  ? fitFontSize(
                      edit.text,
                      desiredFontPx,
                      maxWidthPx,
                      (s, sz) =>
                        measurePreviewTextWidth(
                          s,
                          sz,
                          edit.fontFamily,
                          edit.bold,
                          edit.italic,
                          edit.cssFontOverride,
                          edit.fontWeight,
                        ),
                      5 * pxPerPt,
                    )
                  : desiredFontPx;

              const effectiveLineHeight = edit.overflowMode === 'shrink' ? 1 : 1.18;
              const baselineOffsetPx = measureBaselineOffsetPx(
                renderedFontPx,
                edit.fontFamily,
                edit.bold,
                edit.italic,
                effectiveLineHeight,
                edit.cssFontOverride,
                edit.fontWeight,
              );
              const adjustedTopPt = edit.customPatchPngUrl
                ? edit.rect.y
                : edit.rect.y + edit.baselineOffsetPt - baselineOffsetPx / pxPerPt;
              const adjustedTopPct = (adjustedTopPt / pageSize.height) * 100;

              return (
                <div key={edit.id}>
                  {/* DECOUPLED originCoverRect: stays LOCKED over original PDF text (curved ribbon PNG when available) */}
                  {edit.type === 'edited-text' && edit.originCoverRect && (edit.originErasePngUrl || edit.coverHex) && (
                    edit.originErasePngUrl ? (
                      <img
                        src={edit.originErasePngUrl}
                        alt=""
                        aria-hidden="true"
                        draggable={false}
                        style={{
                          left: `${(edit.originCoverRect.x / pageSize.width) * 100}%`,
                          top: `${(edit.originCoverRect.y / pageSize.height) * 100}%`,
                          width: `${(edit.originCoverRect.width / pageSize.width) * 100}%`,
                          height: `${(edit.originCoverRect.height / pageSize.height) * 100}%`,
                        }}
                        className="pointer-events-none absolute z-[5] object-fill select-none"
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        style={{
                          left: `${(edit.originCoverRect.x / pageSize.width) * 100}%`,
                          top: `${(edit.originCoverRect.y / pageSize.height) * 100}%`,
                          width: `${(edit.originCoverRect.width / pageSize.width) * 100}%`,
                          height: `${(edit.originCoverRect.height / pageSize.height) * 100}%`,
                          backgroundColor: edit.coverHex,
                        }}
                        className="pointer-events-none absolute z-[5]"
                      />
                    )
                  )}

                  {/* Movable & Resizable Text Overlay */}
                  <div
                    onPointerDown={startDragOverlay}
                    style={{
                      left: `${leftPct}%`,
                      top: `${adjustedTopPct}%`,
                      width: `${widthPct}%`,
                      height: edit.customPatchPngUrl ? `${heightPct}%` : undefined,
                      zIndex: 10 + edit.zIndex,
                    }}
                    className={`touch-none absolute cursor-move ${
                      isSelected
                        ? 'ring-2 ring-amber-400 rounded-[2px]'
                        : 'hover:ring-1 hover:ring-amber-400/60 rounded-[2px]'
                    }`}
                  >
                    {edit.customPatchPngUrl ? (
                      <img
                        src={edit.customPatchPngUrl}
                        alt={edit.text || 'Cloned text region'}
                        draggable={false}
                        className="w-full h-full object-fill pointer-events-none select-none"
                      />
                    ) : (
                      <div
                        style={{
                          color: edit.color,
                          fontSize: `${renderedFontPx}px`,
                          fontFamily: buildEffectiveCssFont(
                            edit.fontFamily,
                            edit.cssFontOverride,
                          ),
                          fontWeight: resolveCssWeight(edit.bold, edit.fontWeight),
                          fontStyle: edit.italic ? 'italic' : 'normal',
                          letterSpacing: edit.letterSpacingEm
                            ? `${edit.letterSpacingEm}em`
                            : undefined,
                          lineHeight: effectiveLineHeight,
                          whiteSpace:
                            edit.overflowMode === 'shrink' ? 'nowrap' : 'pre-wrap',
                          overflowWrap: 'anywhere',
                          wordBreak: 'break-word',
                          overflow: 'hidden',
                          minHeight: `${edit.rect.height * pxPerPt}px`,
                        }}
                      >
                        <span
                          style={{
                            backgroundColor:
                              edit.type === 'edited-text' && edit.coverHex
                                ? edit.coverHex
                                : undefined,
                            boxDecorationBreak: 'clone',
                            WebkitBoxDecorationBreak: 'clone',
                          }}
                        >
                          {edit.text || (isSelected ? ' ' : '')}
                        </span>
                      </div>
                    )}
                    {renderHandles()}
                  </div>
                </div>
              );
            })}

            {draftRectPt && draftRectPt.width > 0 && (
              <div
                style={{
                  left: `${(draftRectPt.x / pageSize.width) * 100}%`,
                  top: `${(draftRectPt.y / pageSize.height) * 100}%`,
                  width: `${(draftRectPt.width / pageSize.width) * 100}%`,
                  height: `${(draftRectPt.height / pageSize.height) * 100}%`,
                  backgroundColor:
                    tool === 'highlight'
                      ? 'rgba(250, 204, 21, 0.35)'
                      : tool === 'replace-region'
                        ? 'rgba(245, 158, 11, 0.14)'
                        : redactColor,
                }}
                className="pointer-events-none absolute border border-dashed border-amber-400 z-30"
              />
            )}
          </div>

          <p className="font-mono text-[10px] text-zinc-500 pt-1 text-center px-2">
            {tool === 'edit-text' &&
              'Tap any text to edit · Drag overlays to move · 2 fingers pinch/pan'}
            {tool === 'pan' && 'Drag with 1 finger to pan · Pinch with 2 fingers to zoom'}
            {tool === 'replace-region' &&
              'Drag a box over text to edit · 2 fingers to pan/zoom'}
            {tool === 'add-text' && 'Tap anywhere on the page to place a text box'}
            {tool === 'redact' && 'Drag a rectangle to whiteout or cover content'}
            {tool === 'highlight' && 'Drag a rectangle to highlight text'}
          </p>
        </div>
        </div>

        {/* Floating Side Rail on Mobile (< md): Undo/Redo, Page Turning & Zoom */}
        <div
          className="md:hidden pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 z-30 max-h-[calc(100%-12px)] flex flex-col justify-center"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="pointer-events-auto flex flex-col items-center gap-0.5 p-1 rounded-2xl bg-[#111216]/90 backdrop-blur-md border border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_12px_32px_rgba(0,0,0,0.75)] overflow-y-auto no-scrollbar">
            {/* Undo & Redo */}
            <button
              type="button"
              onClick={undoLastEdit}
              disabled={edits.length === 0}
              aria-label="Undo last edit"
              title="Undo"
              className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
            >
              <Icon name="Undo2" size={16} strokeWidth={2} />
            </button>
            <button
              type="button"
              onClick={redoLastEdit}
              disabled={redoCount === 0}
              aria-label="Redo last undone edit"
              title="Redo"
              className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
            >
              <Icon name="Redo2" size={16} strokeWidth={2} />
            </button>

            {/* Page Turning */}
            {pageCount > 1 && (
              <>
                <span className="w-6 h-px bg-white/[0.08] my-0.5 shrink-0" />
                <button
                  type="button"
                  onClick={onPrev}
                  disabled={!canPrev}
                  aria-label="Previous page"
                  title="Previous page"
                  className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Icon name="ChevronUp" size={16} strokeWidth={2.2} />
                </button>
                <span className="font-mono text-[9px] text-zinc-300 tabular-nums leading-none py-0.5 shrink-0">
                  {pageLabel.replace(/\s+/g, '')}
                </span>
                <button
                  type="button"
                  onClick={onNext}
                  disabled={!canNext}
                  aria-label="Next page"
                  title="Next page"
                  className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Icon name="ChevronDown" size={16} strokeWidth={2.2} />
                </button>
              </>
            )}

            <span className="w-6 h-px bg-white/[0.08] my-0.5 shrink-0" />

            {/* Zoom Controls */}
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
              aria-label="Zoom in"
              title="Zoom in"
              className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 cursor-pointer"
            >
              <Icon name="ZoomIn" size={16} strokeWidth={2} />
            </button>
            <button
              type="button"
              onClick={fitToWidth}
              aria-label="Fit page width"
              title="Fit page width"
              className="w-10 h-10 shrink-0 rounded-xl flex flex-col items-center justify-center bg-[#181A20]/90 border border-white/[0.08] hover:border-amber-500/45 text-zinc-200 active:bg-amber-500/20 cursor-pointer"
            >
              <span className="font-mono text-[9px] font-semibold leading-none text-amber-400">
                Fit
              </span>
              <span className="font-mono text-[8px] text-zinc-400 tabular-nums leading-tight mt-0.5">
                {Math.round(zoom * 100)}%
              </span>
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.35, Number((z - 0.15).toFixed(2))))}
              aria-label="Zoom out"
              title="Zoom out"
              className="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center text-zinc-200 hover:bg-white/[0.06] active:bg-amber-500/20 cursor-pointer"
            >
              <Icon name="ZoomOut" size={16} strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>

      {/* Mobile Collapsible Bottom Inspector Sheet (< md): D-Pad Nudge + Style + Clone Fine-Tune */}
      {activeEdit && (
        <div className="md:hidden shrink-0 border-t border-amber-500/35 bg-[#111216] pb-safe shadow-[0_-16px_40px_rgba(0,0,0,0.9)] z-40">
          {/* Pinned quick header row (always visible above keyboard) */}
          <div className="flex items-center gap-2 px-3 py-2 border-b border-white/[0.06]">
            {isTextEdit(activeEdit) ? (
              <input
                type="text"
                value={activeEdit.text}
                onFocus={() => scrollOverlayIntoView(activeEdit)}
                onChange={(e) => {
                  const val = e.target.value;
                  if (clonedLinesMapRef.current.has(activeEdit.id)) {
                    recomputeClonedPatch(activeEdit.id, val, cloneFineTune);
                  } else {
                    updateEdit(activeEdit.id, { text: val });
                  }
                }}
                placeholder="Edit text (blank to erase)…"
                className="flex-1 min-w-0 h-10 px-3 rounded-lg bg-[#09090B] border border-amber-500/50 font-mono text-base text-zinc-100 focus:outline-none"
              />
            ) : (
              <span className="flex-1 font-mono text-xs text-zinc-200 truncate">
                {isImageEdit(activeEdit)
                  ? `Image · ${Math.round(activeEdit.rect.width)}×${Math.round(activeEdit.rect.height)}pt`
                  : activeEdit.type === 'highlight'
                    ? 'Highlight Region'
                    : 'Whiteout / Cover'}
              </span>
            )}

            <button
              type="button"
              onClick={() => setMobileSheetCollapsed((v) => !v)}
              aria-label={mobileSheetCollapsed ? 'Expand controls' : 'Collapse controls'}
              className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] text-zinc-300 cursor-pointer shrink-0"
            >
              <Icon name={mobileSheetCollapsed ? 'ChevronUp' : 'ChevronDown'} size={16} />
            </button>

            <button
              type="button"
              onClick={clearActiveSelection}
              className="h-10 px-3.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs cursor-pointer shrink-0"
            >
              Done
            </button>
          </div>

          {!mobileSheetCollapsed && (
            <div className="max-h-[38dvh] overflow-y-auto px-3 py-2.5 space-y-3">
              {/* Sheet Tab Switcher */}
              <div className="flex items-center justify-between gap-2">
                <div className="inline-flex p-0.5 rounded-lg bg-[#09090B] border border-white/[0.08]">
                  <button
                    type="button"
                    onClick={() => setMobileInspectorTab('nudge')}
                    className={`min-h-[34px] px-2.5 rounded-md font-mono text-[10px] font-medium cursor-pointer ${
                      mobileInspectorTab === 'nudge'
                        ? 'bg-amber-500 text-zinc-950 font-semibold'
                        : 'text-zinc-400'
                    }`}
                  >
                    Position
                  </button>
                  {isTextEdit(activeEdit) && !clonedLinesMapRef.current.has(activeEdit.id) && (
                    <button
                      type="button"
                      onClick={() => setMobileInspectorTab('style')}
                      className={`min-h-[34px] px-2.5 rounded-md font-mono text-[10px] font-medium cursor-pointer ${
                        mobileInspectorTab === 'style'
                          ? 'bg-amber-500 text-zinc-950 font-semibold'
                          : 'text-zinc-400'
                      }`}
                    >
                      Style
                    </button>
                  )}
                  {isTextEdit(activeEdit) && clonedLinesMapRef.current.has(activeEdit.id) && (
                    <button
                      type="button"
                      onClick={() => setMobileInspectorTab('clone')}
                      className={`min-h-[34px] px-2.5 rounded-md font-mono text-[10px] font-medium cursor-pointer ${
                        mobileInspectorTab === 'clone'
                          ? 'bg-amber-500 text-zinc-950 font-semibold'
                          : 'text-zinc-400'
                      }`}
                    >
                      Clone Tuning
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => deleteEdit(activeEdit.id)}
                  className="inline-flex items-center gap-1 min-h-[36px] px-2.5 rounded-lg border border-rose-500/35 bg-rose-500/10 text-rose-400 font-mono text-[11px] cursor-pointer"
                >
                  <Icon name="Trash2" size={13} />
                  <span>Delete</span>
                </button>
              </div>

              {/* Tab: Position & Touch Nudge D-Pad */}
              {mobileInspectorTab === 'nudge' && (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onPointerDown={() => startNudgeHold(-1, 0)}
                      onPointerUp={stopNudgeHold}
                      onPointerLeave={stopNudgeHold}
                      onPointerCancel={stopNudgeHold}
                      aria-label="Nudge left 1pt"
                      className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] active:bg-amber-500/20 text-zinc-200 touch-none cursor-pointer"
                    >
                      <Icon name="ArrowLeft" size={15} />
                    </button>
                    <button
                      type="button"
                      onPointerDown={() => startNudgeHold(0, -1)}
                      onPointerUp={stopNudgeHold}
                      onPointerLeave={stopNudgeHold}
                      onPointerCancel={stopNudgeHold}
                      aria-label="Nudge up 1pt"
                      className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] active:bg-amber-500/20 text-zinc-200 touch-none cursor-pointer"
                    >
                      <Icon name="ArrowUp" size={15} />
                    </button>
                    <button
                      type="button"
                      onPointerDown={() => startNudgeHold(0, 1)}
                      onPointerUp={stopNudgeHold}
                      onPointerLeave={stopNudgeHold}
                      onPointerCancel={stopNudgeHold}
                      aria-label="Nudge down 1pt"
                      className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] active:bg-amber-500/20 text-zinc-200 touch-none cursor-pointer"
                    >
                      <Icon name="ArrowDown" size={15} />
                    </button>
                    <button
                      type="button"
                      onPointerDown={() => startNudgeHold(1, 0)}
                      onPointerUp={stopNudgeHold}
                      onPointerLeave={stopNudgeHold}
                      onPointerCancel={stopNudgeHold}
                      aria-label="Nudge right 1pt"
                      className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] active:bg-amber-500/20 text-zinc-200 touch-none cursor-pointer"
                    >
                      <Icon name="ArrowRight" size={15} />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => centerHorizontally(activeEdit)}
                      title="Center horizontally"
                      className="h-10 px-2.5 rounded-lg inline-flex items-center gap-1 border border-white/[0.1] bg-[#181A20] text-zinc-300 font-mono text-[10px] cursor-pointer"
                    >
                      <Icon name="AlignCenterHorizontal" size={13} />
                      <span>Center H</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => centerVertically(activeEdit)}
                      title="Center vertically"
                      className="h-10 px-2.5 rounded-lg inline-flex items-center gap-1 border border-white/[0.1] bg-[#181A20] text-zinc-300 font-mono text-[10px] cursor-pointer"
                    >
                      <Icon name="AlignCenterVertical" size={13} />
                      <span>Center V</span>
                    </button>
                    {activeEdit.originCoverRect && (
                      <button
                        type="button"
                        onClick={() => resetOverlayPos(activeEdit)}
                        className="h-10 px-2.5 rounded-lg border border-white/[0.1] bg-[#181A20] text-zinc-300 font-mono text-[10px] cursor-pointer"
                      >
                        Reset Pos
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => bringToFront(activeEdit.id)}
                      aria-label="Bring to front"
                      className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] text-zinc-300 cursor-pointer"
                    >
                      <Icon name="ArrowUpToLine" size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => sendToBack(activeEdit.id)}
                      aria-label="Send to back"
                      className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.1] bg-[#181A20] text-zinc-300 cursor-pointer"
                    >
                      <Icon name="ArrowDownToLine" size={14} />
                    </button>
                  </div>

                  {(isImageEdit(activeEdit) || isShapeEdit(activeEdit)) && (
                    <div className="w-full flex items-center gap-3 pt-1">
                      <label className="flex-1 inline-flex items-center gap-2 text-[11px] font-mono text-zinc-300">
                        <span>Opacity</span>
                        <input
                          type="range"
                          min={10}
                          max={100}
                          step={5}
                          value={Math.round((activeEdit.opacity ?? 1) * 100)}
                          onChange={(e) =>
                            updateEdit(activeEdit.id, { opacity: Number(e.target.value) / 100 })
                          }
                          className="flex-1 accent-amber-500"
                        />
                      </label>
                      {isShapeEdit(activeEdit) && (
                        <input
                          type="color"
                          value={activeEdit.color}
                          onChange={(e) => updateEdit(activeEdit.id, { color: e.target.value })}
                          aria-label="Fill color"
                          className="w-10 h-10 rounded border border-white/20 bg-transparent cursor-pointer"
                        />
                      )}
                      {isImageEdit(activeEdit) && (
                        <button
                          type="button"
                          onClick={() =>
                            updateEdit(activeEdit.id, {
                              rotation: ((activeEdit.rotation ?? 0) + 90) % 360,
                            })
                          }
                          className="h-10 px-3 rounded-lg inline-flex items-center gap-1 border border-white/[0.1] bg-[#181A20] text-zinc-200 font-mono text-[11px] cursor-pointer"
                        >
                          <Icon name="RotateCw" size={13} />
                          <span>{activeEdit.rotation ?? 0}°</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Tab: Style Controls */}
              {mobileInspectorTab === 'style' && isTextEdit(activeEdit) && (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={activeEdit.fontFamily}
                    onChange={(e) =>
                      updateEdit(activeEdit.id, {
                        fontFamily: e.target.value as PdfFontFamily,
                        fontKey: undefined,
                        cssFontOverride: undefined,
                      })
                    }
                    className="h-10 px-2.5 rounded-lg bg-[#09090B] border border-white/[0.1] font-mono text-base text-zinc-200"
                  >
                    <option value="helvetica">Sans</option>
                    <option value="times">Serif</option>
                    <option value="courier">Mono</option>
                  </select>

                  <button
                    type="button"
                    onClick={() => fontInputRef.current?.click()}
                    className="h-10 px-2.5 rounded-lg inline-flex items-center gap-1 border border-white/[0.1] bg-[#181A20] font-mono text-[11px] text-zinc-300 cursor-pointer"
                  >
                    <Icon name="Upload" size={13} />
                    <span>Font</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      updateEdit(activeEdit.id, {
                        renderAsPatch: !activeEdit.renderAsPatch,
                      })
                    }
                    className={`h-10 px-2.5 rounded-lg inline-flex items-center gap-1 border font-mono text-[11px] cursor-pointer ${
                      activeEdit.renderAsPatch
                        ? 'border-sky-500/55 bg-sky-500/15 text-sky-300'
                        : 'border-white/[0.1] bg-[#181A20] text-zinc-400'
                    }`}
                  >
                    <Icon name="Image" size={13} />
                    <span>Patch</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      updateEdit(activeEdit.id, {
                        bold: !activeEdit.bold,
                        fontWeight: !activeEdit.bold ? 700 : 400,
                      })
                    }
                    aria-label="Bold"
                    className={`w-10 h-10 rounded-lg flex items-center justify-center border cursor-pointer ${
                      activeEdit.bold
                        ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                        : 'border-white/[0.1] bg-[#181A20] text-zinc-400'
                    }`}
                  >
                    <Icon name="Bold" size={14} strokeWidth={2.5} />
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      updateEdit(activeEdit.id, { italic: !activeEdit.italic })
                    }
                    aria-label="Italic"
                    className={`w-10 h-10 rounded-lg flex items-center justify-center border cursor-pointer ${
                      activeEdit.italic
                        ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                        : 'border-white/[0.1] bg-[#181A20] text-zinc-400'
                    }`}
                  >
                    <Icon name="Italic" size={14} strokeWidth={2.25} />
                  </button>

                  <div className="inline-flex items-center gap-1 bg-[#09090B] border border-white/[0.1] rounded-lg px-1 h-10">
                    <button
                      type="button"
                      onClick={() =>
                        updateEdit(activeEdit.id, {
                          fontSizePt: Math.max(6, activeEdit.fontSizePt - 1),
                        })
                      }
                      className="w-8 h-8 flex items-center justify-center text-zinc-300 cursor-pointer"
                    >
                      -
                    </button>
                    <span className="font-mono text-xs text-zinc-200 w-7 text-center tabular-nums">
                      {Math.round(activeEdit.fontSizePt)}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        updateEdit(activeEdit.id, {
                          fontSizePt: Math.min(72, activeEdit.fontSizePt + 1),
                        })
                      }
                      className="w-8 h-8 flex items-center justify-center text-zinc-300 cursor-pointer"
                    >
                      +
                    </button>
                  </div>

                  <div className="inline-flex p-0.5 rounded-lg bg-[#09090B] border border-white/[0.1]">
                    {(['wrap', 'shrink'] as PdfOverflowMode[]).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => updateEdit(activeEdit.id, { overflowMode: mode })}
                        className={`h-9 px-2.5 rounded-md font-mono text-[10px] font-medium cursor-pointer ${
                          activeEdit.overflowMode === mode
                            ? 'bg-amber-500 text-zinc-950 font-semibold'
                            : 'text-zinc-400'
                        }`}
                      >
                        {mode === 'wrap' ? 'Wrap' : 'Fit'}
                      </button>
                    ))}
                  </div>

                  <label className="inline-flex items-center gap-1.5 text-[11px] font-mono text-zinc-400">
                    <span>Ink</span>
                    <input
                      type="color"
                      value={activeEdit.color}
                      onChange={(e) => updateEdit(activeEdit.id, { color: e.target.value })}
                      className="w-9 h-9 rounded border border-white/20 bg-transparent cursor-pointer"
                    />
                  </label>

                  {activeEdit.type === 'edited-text' && (
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-mono text-zinc-400">
                      <span>Cover</span>
                      <input
                        type="color"
                        value={activeEdit.coverHex ?? '#FFFFFF'}
                        onChange={(e) => updateEdit(activeEdit.id, { coverHex: e.target.value })}
                        className="w-9 h-9 rounded border border-white/20 bg-transparent cursor-pointer"
                      />
                    </label>
                  )}
                </div>
              )}

              {/* Tab: Clone Text Fine-Tune */}
              {mobileInspectorTab === 'clone' &&
                isTextEdit(activeEdit) &&
                clonedLinesMapRef.current.has(activeEdit.id) &&
                (() => {
                  const cLine = clonedLinesMapRef.current.get(activeEdit.id);
                  const cDeg = cLine
                    ? getCurveAngleDeg(cLine.curve, cLine.bbox.x0, cLine.bbox.x1)
                    : 0;
                  const hasC =
                    cLine !== undefined &&
                    (Math.abs(cDeg) >= 0.25 || cLine.curve.mode === 'quadratic');

                  return (
                    <div className="space-y-2.5 font-mono text-[11px]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {cloneFineTune.statsLabel && (
                          <span className="text-emerald-400/90 text-[10px] truncate">
                            {cloneFineTune.statsLabel}
                          </span>
                        )}
                        {hasC && (
                          <span className="inline-flex items-center px-1.5 py-px rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[10px] tabular-nums">
                            Curve Lock: {cDeg >= 0 ? '+' : ''}
                            {cDeg.toFixed(1)}°
                          </span>
                        )}
                        {cLine && cLine.lowConfidenceWordCount > 0 && (
                          <span className="inline-flex items-center px-1.5 py-px rounded bg-rose-500/15 border border-rose-500/35 text-rose-300 text-[10px]">
                            Low-conf OCR ({cLine.lowConfidenceWordCount})
                          </span>
                        )}
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1 text-zinc-400 text-[10px]">
                          <div className="flex justify-between">
                            <span>Tracking</span>
                            <span className="text-zinc-200 tabular-nums">
                              {(cloneFineTune.trackingPx ?? 0).toFixed(1)}px
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-2}
                            max={4}
                            step={0.1}
                            value={cloneFineTune.trackingPx ?? 0}
                            onChange={(e) =>
                              recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                ...cloneFineTune,
                                trackingPx: Number(e.target.value),
                              })
                            }
                            className="w-full accent-amber-500"
                          />
                        </label>
                        <label className="space-y-1 text-zinc-400 text-[10px]">
                          <div className="flex justify-between">
                            <span>Baseline</span>
                            <span className="text-zinc-200 tabular-nums">
                              {(cloneFineTune.baselineShiftPx ?? 0).toFixed(1)}px
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-4}
                            max={4}
                            step={0.5}
                            value={cloneFineTune.baselineShiftPx ?? 0}
                            onChange={(e) =>
                              recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                ...cloneFineTune,
                                baselineShiftPx: Number(e.target.value),
                              })
                            }
                            className="w-full accent-amber-500"
                          />
                        </label>
                        <label className="space-y-1 text-zinc-400 text-[10px]">
                          <div className="flex justify-between">
                            <span>Blur</span>
                            <span className="text-zinc-200 tabular-nums">
                              {(cloneFineTune.extraSoftnessPx ?? 0).toFixed(1)}px
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={1.2}
                            step={0.1}
                            value={cloneFineTune.extraSoftnessPx ?? 0}
                            onChange={(e) =>
                              recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                ...cloneFineTune,
                                extraSoftnessPx: Number(e.target.value),
                              })
                            }
                            className="w-full accent-amber-500"
                          />
                        </label>
                        <label className="space-y-1 text-zinc-400 text-[10px]">
                          <div className="flex justify-between">
                            <span>Tilt</span>
                            <span className="text-zinc-200 tabular-nums">
                              {(cloneFineTune.tiltDeg ?? 0) >= 0 ? '+' : ''}
                              {(cloneFineTune.tiltDeg ?? 0).toFixed(1)}°
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-5}
                            max={5}
                            step={0.1}
                            value={cloneFineTune.tiltDeg ?? 0}
                            onChange={(e) =>
                              recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                ...cloneFineTune,
                                tiltDeg: Number(e.target.value),
                              })
                            }
                            className="w-full accent-amber-500"
                          />
                        </label>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="inline-flex items-center gap-1">
                          {(['auto', 'serif', 'sans', 'mono'] as FallbackFontChoice[]).map((f) => (
                            <button
                              key={f}
                              type="button"
                              onClick={() =>
                                recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                  ...cloneFineTune,
                                  fallbackFont: f,
                                })
                              }
                              className={`h-8 px-2 rounded uppercase text-[10px] cursor-pointer ${
                                (cloneFineTune.fallbackFont ?? 'auto') === f
                                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                                  : 'bg-[#181A20] border border-white/[0.08] text-zinc-300'
                              }`}
                            >
                              {f}
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-3">
                          <label className="inline-flex items-center gap-1.5 text-zinc-200 text-[11px] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={cloneFineTune.followCurve ?? true}
                              onChange={(e) =>
                                recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                  ...cloneFineTune,
                                  followCurve: e.target.checked,
                                })
                              }
                              className="w-4 h-4 accent-amber-500"
                            />
                            <span>Follow Curve</span>
                          </label>
                          <label className="inline-flex items-center gap-1.5 text-zinc-200 text-[11px] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={cloneFineTune.useSourceCloning ?? true}
                              onChange={(e) =>
                                recomputeClonedPatch(activeEdit.id, activeEdit.text, {
                                  ...cloneFineTune,
                                  useSourceCloning: e.target.checked,
                                })
                              }
                              className="w-4 h-4 accent-amber-500"
                            />
                            <span>Clone Glyphs</span>
                          </label>
                        </div>
                      </div>
                    </div>
                  );
                })()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
