/* ------------------------------------------------------------------
   ImageCloneTextOverlay — Zero-freeze Context-Band OCR, cached band
   scanning with Cancel / Skip OCR escape hatch, instant <3ms cached
   live preview, and Fine-Tune popover for ImageEditor.
   ------------------------------------------------------------------ */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getCurveAngleDeg,
  prepareLineRenderCache,
  releaseLineRenderCache,
  renderLineCacheToCanvas,
  type BBox,
  type CloneOcrSession,
  type FallbackFontChoice,
  type GlyphBank,
  type LineRenderCache,
  type OcrLineInfo,
} from '../../core/cloneTextEngine';
import { Icon } from '../icons';

interface ImageCloneTextOverlayProps {
  active: boolean;
  dims: { width: number; height: number };
  workRevision: number;
  workingCanvasRef: React.MutableRefObject<HTMLCanvasElement | null>;
  previewCanvasRef: React.MutableRefObject<HTMLCanvasElement | null>;
  ocrSessionRef: React.MutableRefObject<CloneOcrSession | null>;
  syncPreviewCanvas: () => void;
  onCommitEdit: () => void;
  onErrorChange: (msg: string | null) => void;
}

interface FineTuneState {
  trackingPx: number;
  baselineShiftPx: number;
  extraSoftnessPx: number;
  fallbackFont: FallbackFontChoice;
  useSourceCloning: boolean;
  followCurve: boolean;
  tiltDeg: number;
}

const DEFAULT_FINE_TUNE: FineTuneState = {
  trackingPx: 0,
  baselineShiftPx: 0,
  extraSoftnessPx: 0,
  fallbackFont: 'auto',
  useSourceCloning: true,
  followCurve: true,
  tiltDeg: 0,
};

export function ImageCloneTextOverlay({
  active,
  dims,
  workRevision,
  workingCanvasRef,
  previewCanvasRef,
  ocrSessionRef,
  syncPreviewCanvas,
  onCommitEdit,
  onErrorChange,
}: ImageCloneTextOverlayProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanStatus, setScanStatus] = useState('');
  const [scannedLines, setScannedLines] = useState<OcrLineInfo[]>([]);

  const [hoveredLineId, setHoveredLineId] = useState<string | null>(null);
  const [activeLine, setActiveLine] = useState<OcrLineInfo | null>(null);
  const [draftText, setDraftText] = useState('');
  const [fineTune, setFineTune] = useState<FineTuneState>(DEFAULT_FINE_TUNE);
  const [showFineTune, setShowFineTune] = useState(false);
  const [statsLabel, setStatsLabel] = useState('');

  const [manualDragPx, setManualDragPx] = useState<BBox | null>(null);
  const [scanAnchorBox, setScanAnchorBox] = useState<BBox | null>(null);
  const dragStartPxRef = useRef<{ x: number; y: number } | null>(null);
  const [isDesktop, setIsDesktop] = useState(
    () => typeof window === 'undefined' || window.innerWidth >= 768,
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const glyphBankRef = useRef<GlyphBank | null>(null);
  const lineCacheRef = useRef<LineRenderCache | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const pendingDragRef = useRef<{
    work: HTMLCanvasElement;
    dragBox: BBox;
  } | null>(null);
  const unmountedRef = useRef(false);

  const cleanupActiveEdit = useCallback(
    (restorePreview: boolean) => {
      if (lineCacheRef.current) {
        releaseLineRenderCache(lineCacheRef.current);
        lineCacheRef.current = null;
      }
      setActiveLine(null);
      setDraftText('');
      setShowFineTune(false);
      setStatsLabel('');
      if (restorePreview) syncPreviewCanvas();
    },
    [syncPreviewCanvas],
  );

  // Unmount safety
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      releaseLineRenderCache(lineCacheRef.current);
      lineCacheRef.current = null;
    };
  }, []);

  // Reset cached outlines and edit state when canvas mutates (rotate/crop/undo/redo/commit)
  useEffect(() => {
    scanAbortRef.current?.abort();
    setScanning(false);
    setScanAnchorBox(null);
    setScannedLines([]);
    glyphBankRef.current = null;
    cleanupActiveEdit(true);
  }, [workRevision, cleanupActiveEdit]);

  // Background pre-warm ONLY when Clone Text becomes active (0 upfront OCR scan!)
  useEffect(() => {
    if (!active) {
      scanAbortRef.current?.abort();
      setScanning(false);
      setScanAnchorBox(null);
      setManualDragPx(null);
      cleanupActiveEdit(true);
      return;
    }
    ocrSessionRef.current?.warmUp();
  }, [active, ocrSessionRef, cleanupActiveEdit]);

  const openLineEditor = useCallback(
    (work: HTMLCanvasElement, line: OcrLineInfo, bank: GlyphBank | null) => {
      syncPreviewCanvas();
      releaseLineRenderCache(lineCacheRef.current);
      lineCacheRef.current = prepareLineRenderCache(work, line);
      glyphBankRef.current = bank;

      setActiveLine(line);
      setDraftText(line.text);
      setFineTune(DEFAULT_FINE_TUNE);
      setShowFineTune(false);
      setStatsLabel(
        line.text
          ? `Ready · ${line.words.length} word${line.words.length === 1 ? '' : 's'} detected`
          : 'Custom region · type to synthesize with calibrated font',
      );
    },
    [syncPreviewCanvas],
  );

  // Instant live preview (< 3ms per keystroke using cached strip & background!)
  useEffect(() => {
    if (!active || !activeLine || !lineCacheRef.current) return;
    const preview = previewCanvasRef.current;
    const cache = lineCacheRef.current;
    if (!preview) return;

    const rafId = window.requestAnimationFrame(() => {
      const work = workingCanvasRef.current;
      if (work && (preview.width !== work.width || preview.height !== work.height)) {
        preview.width = work.width;
        preview.height = work.height;
        preview.getContext('2d')?.drawImage(work, 0, 0);
      }
      const res = renderLineCacheToCanvas(
        cache,
        preview,
        glyphBankRef.current,
        draftText,
        fineTune,
      );
      setStatsLabel(res.statsLabel);
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [
    active,
    activeLine,
    draftText,
    fineTune,
    workingCanvasRef,
    previewCanvasRef,
  ]);

  const handleCancelLine = useCallback(() => {
    cleanupActiveEdit(true);
  }, [cleanupActiveEdit]);

  const handleApplyLine = useCallback(() => {
    const work = workingCanvasRef.current;
    const cache = lineCacheRef.current;
    if (!work || !cache || !activeLine) return;

    renderLineCacheToCanvas(
      cache,
      work,
      glyphBankRef.current,
      draftText,
      fineTune,
    );

    cleanupActiveEdit(false);
    onCommitEdit();
  }, [workingCanvasRef, activeLine, draftText, fineTune, cleanupActiveEdit, onCommitEdit]);

  const handleCancelScan = useCallback(() => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    pendingDragRef.current = null;
    setScanAnchorBox(null);
    setScanning(false);
  }, []);

  const handleSkipOcr = useCallback(() => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    setScanAnchorBox(null);
    setScanning(false);
    const pending = pendingDragRef.current;
    pendingDragRef.current = null;
    const session = ocrSessionRef.current;
    if (!pending || !session) return;

    const line = session.synthesizeLineWithoutOcr(
      pending.work,
      pending.dragBox,
      glyphBankRef.current,
    );
    openLineEditor(pending.work, line, glyphBankRef.current);
  }, [ocrSessionRef, openLineEditor]);

  const runBandScanForRegion = useCallback(
    async (work: HTMLCanvasElement, dragBox: BBox) => {
      const session = ocrSessionRef.current;
      if (!session) return;

      scanAbortRef.current?.abort();
      const ctrl = new AbortController();
      scanAbortRef.current = ctrl;
      pendingDragRef.current = { work, dragBox };
      setScanAnchorBox(dragBox);
      setScanning(true);
      setScanProgress(6);
      setScanStatus('Scanning selection locally...');

      try {
        const res = await session.scanContextBand(work, dragBox, workRevision, {
          signal: ctrl.signal,
          onProgress: (p01, st) => {
            if (unmountedRef.current || ctrl.signal.aborted) return;
            setScanProgress(Math.round(p01 * 100));
            setScanStatus(st);
          },
        });

        if (unmountedRef.current || ctrl.signal.aborted) return;
        pendingDragRef.current = null;
        setScanAnchorBox(null);
        setScanning(false);

        setScannedLines((prev) => {
          const map = new Map(prev.map((l) => [l.id, l]));
          for (const nl of res.scannedLines) map.set(nl.id, nl);
          return Array.from(map.values());
        });

        openLineEditor(work, res.matchedLine, res.bank);
      } catch (err) {
        if (unmountedRef.current || ctrl.signal.aborted) return;
        pendingDragRef.current = null;
        setScanAnchorBox(null);
        setScanning(false);
        const msg = err instanceof Error ? err.message : 'OCR scan failed';
        if (!msg.includes('terminated') && !msg.includes('aborted')) {
          onErrorChange(msg);
        }
      }
    },
    [ocrSessionRef, workRevision, openLineEditor, onErrorChange],
  );

  const toCanvasCoords = (e: React.PointerEvent<HTMLDivElement>): { x: number; y: number } => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0 || dims.width <= 0 || dims.height <= 0) {
      return { x: 0, y: 0 };
    }
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x: nx * dims.width, y: ny * dims.height };
  };

  if (!active || dims.width <= 0 || dims.height <= 0) return null;

  const showAbove = activeLine !== null && activeLine.bbox.y1 / dims.height > 0.62;
  const barTopPct = activeLine
    ? showAbove
      ? Math.max(4, (activeLine.bbox.y0 / dims.height) * 100 - 2)
      : Math.min(84, (activeLine.bbox.y1 / dims.height) * 100 + 2)
    : 0;
  const alignRight =
    activeLine !== null && activeLine.bbox.x0 / dims.width > 0.55;
  const barLeftPct = activeLine
    ? Math.max(2, Math.min(55, (activeLine.bbox.x0 / dims.width) * 100))
    : 2;
  const barRightPct = activeLine
    ? Math.max(2, Math.min(55, 100 - (activeLine.bbox.x1 / dims.width) * 100))
    : 2;

  const scanPillAbove = scanAnchorBox !== null && scanAnchorBox.y1 / dims.height > 0.72;
  const scanPillTopPct = scanAnchorBox
    ? scanPillAbove
      ? Math.max(4, (scanAnchorBox.y0 / dims.height) * 100 - 2)
      : Math.min(86, (scanAnchorBox.y1 / dims.height) * 100 + 2)
    : 4;
  const scanPillCenterPct = scanAnchorBox
    ? Math.max(18, Math.min(82, (((scanAnchorBox.x0 + scanAnchorBox.x1) / 2) / dims.width) * 100))
    : 50;

  return (
    <div
      ref={containerRef}
      onPointerDown={(e) => {
        if (scanning || !e.isPrimary) return;
        const work = workingCanvasRef.current;
        if (!work) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        const pt = toCanvasCoords(e);
        dragStartPxRef.current = pt;
        setManualDragPx({ x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
      }}
      onPointerMove={(e) => {
        if (!dragStartPxRef.current || !e.isPrimary) return;
        const pt = toCanvasCoords(e);
        const st = dragStartPxRef.current;
        setManualDragPx({
          x0: Math.min(st.x, pt.x),
          y0: Math.min(st.y, pt.y),
          x1: Math.max(st.x, pt.x),
          y1: Math.max(st.y, pt.y),
        });
      }}
      onPointerUp={(e) => {
        if (!e.isPrimary || !dragStartPxRef.current || !manualDragPx) {
          dragStartPxRef.current = null;
          setManualDragPx(null);
          return;
        }
        e.stopPropagation();
        const box = { ...manualDragPx };
        const w = box.x1 - box.x0;
        const h = box.y1 - box.y0;
        dragStartPxRef.current = null;
        setManualDragPx(null);

        const work = workingCanvasRef.current;
        if (work && w >= 10 && h >= 8) {
          void runBandScanForRegion(work, box);
        }
      }}
      className={`absolute inset-0 z-20 touch-none ${
        scanning ? 'cursor-wait' : 'cursor-dark-crosshair'
      }`}
    >
      {/* Interactive OCR progress pill anchored near the dragged selection (visible even when zoomed) */}
      {scanning && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{
            top: `${scanPillTopPct}%`,
            left: `${scanPillCenterPct}%`,
            transform: scanPillAbove
              ? 'translate(-50%, -100%)'
              : 'translate(-50%, 0)',
          }}
          className="pointer-events-auto absolute z-50 inline-flex items-center gap-2.5 px-3 py-1.5 rounded-full bg-[#111216]/95 border border-amber-500/45 shadow-lg cursor-default whitespace-nowrap"
        >
          <Icon name="Loader2" size={13} className="text-amber-400 animate-spin" />
          <span className="font-mono text-[11px] text-zinc-200 tabular-nums">
            {scanStatus || 'Scanning selection locally...'} {scanProgress}%
          </span>
          <span className="w-px h-3.5 bg-white/[0.12]" />
          <button
            type="button"
            onClick={handleSkipOcr}
            className="min-h-[34px] px-1.5 font-mono text-[10px] font-medium text-amber-300 hover:text-amber-200 cursor-pointer"
          >
            Skip OCR
          </button>
          <button
            type="button"
            onClick={handleCancelScan}
            className="min-h-[34px] px-1.5 font-mono text-[10px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Outlines for lines in previously scanned bands (instant re-click) */}
      {!scanning &&
        scannedLines.map((line) => {
          const isEditingThis = activeLine?.id === line.id;
          const isHovered = hoveredLineId === line.id;
          const deg = getCurveAngleDeg(line.curve, line.bbox.x0, line.bbox.x1);
          return (
            <button
              key={line.id}
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onMouseEnter={() => setHoveredLineId(line.id)}
              onMouseLeave={() => setHoveredLineId(null)}
              onClick={(e) => {
                e.stopPropagation();
                const work = workingCanvasRef.current;
                if (work) openLineEditor(work, line, glyphBankRef.current);
              }}
              title={`Edit line: "${line.text}"`}
              style={{
                left: `${(line.bbox.x0 / dims.width) * 100}%`,
                top: `${(line.bbox.y0 / dims.height) * 100}%`,
                width: `${((line.bbox.x1 - line.bbox.x0) / dims.width) * 100}%`,
                height: `${((line.bbox.y1 - line.bbox.y0) / dims.height) * 100}%`,
                transform: Math.abs(deg) >= 0.4 ? `rotate(${deg.toFixed(2)}deg)` : undefined,
              }}
              className={`absolute rounded-[2px] transition-all cursor-text ${
                isEditingThis
                  ? 'ring-2 ring-amber-400 bg-transparent'
                  : isHovered
                    ? 'ring-1 ring-amber-400/90 bg-amber-400/10'
                    : 'ring-1 ring-white/15 hover:ring-amber-400/80'
              }`}
            />
          );
        })}

      {/* Drag selection rectangle */}
      {manualDragPx && (
        <div
          style={{
            left: `${(manualDragPx.x0 / dims.width) * 100}%`,
            top: `${(manualDragPx.y0 / dims.height) * 100}%`,
            width: `${((manualDragPx.x1 - manualDragPx.x0) / dims.width) * 100}%`,
            height: `${((manualDragPx.y1 - manualDragPx.y0) / dims.height) * 100}%`,
          }}
          className="pointer-events-none absolute border border-dashed border-amber-400 bg-amber-500/10"
        />
      )}

      {/* Floating inline bar on md+, docked bottom edit sheet on < md phone */}
      {activeLine && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={
            isDesktop
              ? {
                  ...(alignRight
                    ? { right: `${barRightPct}%` }
                    : { left: `${barLeftPct}%` }),
                  top: `${barTopPct}%`,
                  transform: showAbove ? 'translateY(-100%)' : undefined,
                }
              : undefined
          }
          className="fixed inset-x-0 bottom-0 md:inset-auto md:absolute z-50 md:w-[min(480px,92%)] rounded-t-2xl md:rounded-xl bg-[#111216]/98 border-t md:border border-amber-500/45 shadow-[0_-16px_40px_rgba(0,0,0,0.9)] md:shadow-[0_14px_38px_rgba(0,0,0,0.85)] p-3 md:p-2.5 pb-safe md:pb-2.5 space-y-2 cursor-default"
        >
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
            <input
              type="text"
              autoFocus
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleApplyLine();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  handleCancelLine();
                }
              }}
              placeholder="Edit line text..."
              className="flex-1 min-w-[140px] h-10 md:h-7 px-2.5 rounded-md bg-[#09090B] border border-white/[0.12] focus:border-amber-500/60 font-mono text-base md:text-xs text-zinc-100 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowFineTune((v) => !v)}
              title="Fine-tune tracking, baseline, softness & fallback"
              className={`h-10 md:h-7 px-2.5 md:px-2 rounded-md border font-mono text-[10px] transition-colors cursor-pointer ${
                showFineTune
                  ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                  : 'border-white/[0.1] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
              }`}
            >
              Fine-Tune
            </button>
            <button
              type="button"
              onClick={handleCancelLine}
              className="h-10 md:h-7 px-2.5 md:px-2 rounded-md text-[11px] font-medium text-zinc-400 hover:text-zinc-200 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApplyLine}
              className="inline-flex items-center gap-1 h-10 md:h-7 px-3 md:px-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-[11px] cursor-pointer"
            >
              <Icon name="Check" size={12} strokeWidth={2.5} />
              Apply
            </button>
          </div>

          {(() => {
            const detectedCurveDeg = getCurveAngleDeg(
              activeLine.curve,
              activeLine.bbox.x0,
              activeLine.bbox.x1,
            );
            const hasCurve =
              Math.abs(detectedCurveDeg) >= 0.25 ||
              activeLine.curve.mode === 'quadratic';

            return (
              <>
                {(statsLabel || hasCurve || activeLine.lowConfidenceWordCount > 0) && (
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono text-zinc-400 px-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      {statsLabel && (
                        <span className="text-emerald-400/90 truncate">{statsLabel}</span>
                      )}
                      {hasCurve && (
                        <span className="inline-flex items-center px-1.5 py-px rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 tabular-nums">
                          Curve Lock: {detectedCurveDeg >= 0 ? '+' : ''}
                          {detectedCurveDeg.toFixed(1)}°
                        </span>
                      )}
                      {activeLine.lowConfidenceWordCount > 0 && (
                        <span className="inline-flex items-center px-1.5 py-px rounded bg-rose-500/15 border border-rose-500/35 text-rose-300">
                          Low-conf OCR ({activeLine.lowConfidenceWordCount})
                        </span>
                      )}
                    </div>
                    <span className="desktop-kbd-only text-zinc-500 shrink-0 ml-2">
                      Enter apply · Esc cancel
                    </span>
                  </div>
                )}

                {showFineTune && (
                  <div className="pt-2 border-t border-white/[0.08] space-y-2.5 text-[10px] font-mono">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <label className="space-y-1">
                        <div className="flex justify-between text-zinc-400">
                          <span>Tracking</span>
                          <span className="text-zinc-200 tabular-nums">
                            {fineTune.trackingPx >= 0 ? '+' : ''}
                            {fineTune.trackingPx.toFixed(1)}px
                          </span>
                        </div>
                        <input
                          type="range"
                          min={-2}
                          max={4}
                          step={0.1}
                          value={fineTune.trackingPx}
                          onChange={(e) =>
                            setFineTune((p) => ({ ...p, trackingPx: Number(e.target.value) }))
                          }
                          className="w-full accent-amber-500 cursor-pointer"
                        />
                      </label>

                      <label className="space-y-1">
                        <div className="flex justify-between text-zinc-400">
                          <span>Baseline</span>
                          <span className="text-zinc-200 tabular-nums">
                            {fineTune.baselineShiftPx >= 0 ? '+' : ''}
                            {fineTune.baselineShiftPx.toFixed(1)}px
                          </span>
                        </div>
                        <input
                          type="range"
                          min={-4}
                          max={4}
                          step={0.5}
                          value={fineTune.baselineShiftPx}
                          onChange={(e) =>
                            setFineTune((p) => ({
                              ...p,
                              baselineShiftPx: Number(e.target.value),
                            }))
                          }
                          className="w-full accent-amber-500 cursor-pointer"
                        />
                      </label>

                      <label className="space-y-1">
                        <div className="flex justify-between text-zinc-400">
                          <span>Softness</span>
                          <span className="text-zinc-200 tabular-nums">
                            {fineTune.extraSoftnessPx.toFixed(1)}px
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={1.2}
                          step={0.1}
                          value={fineTune.extraSoftnessPx}
                          onChange={(e) =>
                            setFineTune((p) => ({
                              ...p,
                              extraSoftnessPx: Number(e.target.value),
                            }))
                          }
                          className="w-full accent-amber-500 cursor-pointer"
                        />
                      </label>

                      <label className="space-y-1">
                        <div className="flex justify-between text-zinc-400">
                          <span>Tilt</span>
                          <span className="text-zinc-200 tabular-nums">
                            {fineTune.tiltDeg >= 0 ? '+' : ''}
                            {fineTune.tiltDeg.toFixed(1)}°
                          </span>
                        </div>
                        <input
                          type="range"
                          min={-5}
                          max={5}
                          step={0.1}
                          value={fineTune.tiltDeg}
                          onChange={(e) =>
                            setFineTune((p) => ({
                              ...p,
                              tiltDeg: Number(e.target.value),
                            }))
                          }
                          className="w-full accent-amber-500 cursor-pointer"
                        />
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1">
                        <span className="text-zinc-500 mr-1">Fallback:</span>
                        {(['auto', 'serif', 'sans', 'mono'] as FallbackFontChoice[]).map(
                          (f) => (
                            <button
                              key={f}
                              type="button"
                              onClick={() => setFineTune((p) => ({ ...p, fallbackFont: f }))}
                              className={`px-1.5 py-0.5 rounded uppercase transition-colors cursor-pointer ${
                                fineTune.fallbackFont === f
                                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                                  : 'bg-[#181A20] border border-white/[0.08] text-zinc-400 hover:text-zinc-200'
                              }`}
                            >
                              {f}
                            </button>
                          ),
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-zinc-300">
                          <input
                            type="checkbox"
                            checked={fineTune.followCurve}
                            onChange={(e) =>
                              setFineTune((p) => ({
                                ...p,
                                followCurve: e.target.checked,
                              }))
                            }
                            className="accent-amber-500"
                          />
                          <span>Follow Scan Curve</span>
                        </label>

                        <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-zinc-300">
                          <input
                            type="checkbox"
                            checked={fineTune.useSourceCloning}
                            onChange={(e) =>
                              setFineTune((p) => ({
                                ...p,
                                useSourceCloning: e.target.checked,
                              }))
                            }
                            className="accent-amber-500"
                          />
                          <span>Clone Glyphs</span>
                        </label>
                      </div>
                    </div>
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}
    </div>
  );
}
