/* ------------------------------------------------------------------
   cloneTextEngine — 100% local, zero-freeze Context-Band OCR, strict
   style-gated glyph cloning (monochrome alpha re-tinting + tight-ink
   sliver removal), live-typing cached compositing, and calibrated
   fallback rendering.
   ------------------------------------------------------------------ */

import type Tesseract from 'tesseract.js';
import {
  analyzeTargetLineStyleFromBuf,
  buildCleanBackgroundCanvas,
  captureBandBuffer,
  computeCharDiffWindow,
  computeTightSymbolBBoxFromBuf,
  estimateInkAndBgFromBuf,
  getTintedGlyphCanvas,
  harvestGlyphFromBuffer,
  median,
  renderCalibratedFallbackGlyph,
  rgbDist,
  type BBox,
  type CloneRenderOptions,
  type CloneRenderResult,
  type GlyphBank,
  type HarvestedGlyph,
  type OcrLineInfo,
  type OcrSymbolInfo,
  type OcrWordInfo,
  type TargetStyleSignature,
} from './cloneTextHelpers';

export type {
  BBox,
  CloneRenderOptions,
  CloneRenderResult,
  FallbackFontChoice,
  GlyphBank,
  HarvestedGlyph,
  OcrLineInfo,
  OcrSymbolInfo,
  OcrWordInfo,
  TargetStyleSignature,
} from './cloneTextHelpers';

export interface ContextScanResult {
  bank: GlyphBank;
  matchedLine: OcrLineInfo;
  scannedLines: OcrLineInfo[];
}

export interface LineRenderCache {
  line: OcrLineInfo;
  originX: number;
  originY: number;
  stripWidth: number;
  stripHeight: number;
  lastDirtyWidth: number;
  origStripCanvas: HTMLCanvasElement;
  cleanBgCanvas: HTMLCanvasElement;
  reusableTargetCanvas: HTMLCanvasElement;
  symMap: Array<OcrSymbolInfo | null>;
}

export interface ClonedPatchResult {
  pngDataUrl: string;
  widthPx: number;
  heightPx: number;
  bbox: BBox;
  result: CloneRenderResult;
}

export interface CloneOcrSession {
  warmUp: () => void;
  scanContextBand: (
    sourceCanvas: HTMLCanvasElement,
    targetRegion: BBox,
    revision: number,
    opts?: {
      signal?: AbortSignal;
      onProgress?: (progress01: number, status: string) => void;
    },
  ) => Promise<ContextScanResult>;
  synthesizeLineWithoutOcr: (
    sourceCanvas: HTMLCanvasElement,
    targetRegion: BBox,
    cachedBank?: GlyphBank | null,
  ) => OcrLineInfo;
  terminate: () => Promise<void>;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

/**
 * Release offscreen sprite/tint canvases held inside a GlyphBank.
 */
export function releaseGlyphBank(bank: GlyphBank | null | undefined): void {
  if (!bank) return;
  for (const list of bank.glyphs.values()) {
    for (const g of list) {
      if (g.tintedCache) {
        g.tintedCache.canvas.width = 0;
        g.tintedCache.canvas.height = 0;
        g.tintedCache = undefined;
      }
    }
  }
  bank.glyphs.clear();
}

/** Release offscreen canvases held by a LineRenderCache. */
export function releaseLineRenderCache(cache: LineRenderCache | null | undefined): void {
  if (!cache) return;
  cache.origStripCanvas.width = 0;
  cache.origStripCanvas.height = 0;
  cache.cleanBgCanvas.width = 0;
  cache.cleanBgCanvas.height = 0;
  cache.reusableTargetCanvas.width = 0;
  cache.reusableTargetCanvas.height = 0;
}

function buildStyleBucketKey(char: string, style: TargetStyleSignature): string {
  return `${char}|${Math.round(style.inkRgb[0] / 35)}_${Math.round(style.inkRgb[1] / 35)}_${Math.round(style.inkRgb[2] / 35)}|${Math.round(style.lineHeight / 3)}|${style.isBold ? 1 : 0}`;
}

/**
 * Create a reusable local OCR session that:
 *  - Pre-warms ONE Tesseract worker lazily without running full-page OCR
 *  - Scans only a tight horizontal context band when the user drags a box
 *  - Uses ONE getImageData() readback per band + early stop + yields
 *  - Caches scanned bands per revision
 */
export function createOcrSession(): CloneOcrSession {
  let workerPromise: Promise<Tesseract.Worker> | null = null;
  let activeProgress: ((progress01: number, status: string) => void) | undefined;
  let terminated = false;

  interface CachedBand {
    revision: number;
    bandY0: number;
    bandY1: number;
    bank: GlyphBank;
  }
  let cachedBands: CachedBand[] = [];
  let cachedRevision = -1;

  const clearBandCache = () => {
    for (const b of cachedBands) {
      releaseGlyphBank(b.bank);
    }
    cachedBands = [];
    cachedRevision = -1;
  };

  const getWorker = async (): Promise<Tesseract.Worker> => {
    if (terminated) {
      throw new Error('OCR session was terminated.');
    }
    if (!workerPromise) {
      workerPromise = (async () => {
        activeProgress?.(0.05, 'Loading local OCR engine...');
        const tesseractMod = await import('tesseract.js');
        const worker = await tesseractMod.createWorker('eng', undefined, {
          logger: (msg) => {
            if (terminated) return;
            const rawStatus = msg.status || 'Processing';
            const p = clamp(msg.progress ?? 0, 0, 1);
            if (rawStatus === 'recognizing text') {
              activeProgress?.(0.25 + p * 0.75, 'Scanning selection locally...');
            } else {
              activeProgress?.(0.05 + p * 0.2, 'Preparing local OCR...');
            }
          },
        });
        if (terminated) {
          await worker.terminate().catch(() => undefined);
          throw new Error('OCR session was terminated.');
        }
        return worker;
      })();
    }
    return workerPromise;
  };

  const warmUp = (): void => {
    if (terminated || workerPromise) return;
    void getWorker().catch(() => undefined);
  };

  const synthesizeLineWithoutOcr = (
    sourceCanvas: HTMLCanvasElement,
    targetRegion: BBox,
    cachedBank?: GlyphBank | null,
  ): OcrLineInfo => {
    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    let bgRgb: [number, number, number] = [255, 255, 255];
    let inkRgb: [number, number, number] = [24, 24, 27];
    let isDarkInk = true;
    let strokeWidth = Math.max(1.4, (targetRegion.y1 - targetRegion.y0) * 0.085);

    if (srcCtx) {
      const buf = captureBandBuffer(srcCtx, targetRegion.y0 - 4, targetRegion.y1 + 4);
      const sampled = estimateInkAndBgFromBuf(buf, targetRegion);
      bgRgb = sampled.bgRgb;
      inkRgb = sampled.inkRgb;
      isDarkInk = sampled.isDarkInk;

      // Measure horizontal run thickness from center slice inside dragged rect
      const sx0 = clamp(Math.floor(targetRegion.x0), 0, buf.width);
      const sx1 = clamp(Math.ceil(targetRegion.x1), sx0, buf.width);
      const sy0 = clamp(
        Math.floor(targetRegion.y0 + (targetRegion.y1 - targetRegion.y0) * 0.3),
        buf.originY,
        buf.originY + buf.height - 1,
      );
      const sy1 = clamp(
        Math.ceil(targetRegion.y0 + (targetRegion.y1 - targetRegion.y0) * 0.7),
        sy0 + 1,
        buf.originY + buf.height,
      );
      const maxD = Math.max(42, rgbDist(inkRgb[0], inkRgb[1], inkRgb[2], bgRgb[0], bgRgb[1], bgRgb[2]));
      const runs: number[] = [];
      for (let py = sy0; py < sy1; py++) {
        const rowOff = (py - buf.originY) * buf.width;
        let run = 0;
        for (let px = sx0; px < sx1; px++) {
          const i = (rowOff + px) * 4;
          const d = rgbDist(buf.data[i], buf.data[i + 1], buf.data[i + 2], bgRgb[0], bgRgb[1], bgRgb[2]);
          if (d >= maxD * 0.45) {
            run += 1;
          } else if (run > 0) {
            if (run < (targetRegion.y1 - targetRegion.y0) * 0.6) runs.push(run);
            run = 0;
          }
        }
        if (run > 0 && run < (targetRegion.y1 - targetRegion.y0) * 0.6) runs.push(run);
      }
      if (runs.length > 0) strokeWidth = median(runs);
    }

    const boxH = Math.max(8, targetRegion.y1 - targetRegion.y0);
    const lineHeight = Math.max(8, boxH * 0.72);
    const capHeight = lineHeight;
    const normalizedStroke = strokeWidth / Math.max(1, lineHeight);
    const refStyle = cachedBank?.lines[0]?.style;

    return {
      id: `manual-region-${Math.round(targetRegion.x0)}-${Math.round(targetRegion.y0)}`,
      text: '',
      bbox: { ...targetRegion },
      style: {
        inkRgb,
        bgRgb,
        isDarkInk,
        lineHeight,
        capHeight,
        baselineY: targetRegion.y0 + boxH * 0.78,
        strokeWidth,
        normalizedStroke,
        isBold: normalizedStroke >= 0.11,
        isSerif: refStyle?.isSerif ?? false,
        charGap: Math.max(1, lineHeight * 0.08),
        wordGap: Math.max(4, lineHeight * 0.36),
        blurRadius: refStyle?.blurRadius ?? 0.28,
        detectedFont: refStyle?.detectedFont ?? 'sans',
      },
      words: [],
      symbols: [],
    };
  };

  const scanContextBand = async (
    sourceCanvas: HTMLCanvasElement,
    targetRegion: BBox,
    revision: number,
    opts?: {
      signal?: AbortSignal;
      onProgress?: (progress01: number, status: string) => void;
    },
  ): Promise<ContextScanResult> => {
    if (revision !== cachedRevision) {
      clearBandCache();
      cachedRevision = revision;
    }

    // Instant cache hit if an already-scanned band covers targetRegion (+16px pad)
    const padReqY0 = Math.max(0, targetRegion.y0 - 16);
    const padReqY1 = Math.min(sourceCanvas.height, targetRegion.y1 + 16);
    const existingBand = cachedBands.find(
      (b) => b.bandY0 <= padReqY0 && b.bandY1 >= padReqY1,
    );
    if (existingBand) {
      opts?.onProgress?.(1, 'Ready');
      const matchedLine = findLineInRegion(
        sourceCanvas,
        existingBand.bank,
        targetRegion,
        synthesizeLineWithoutOcr,
      );
      return {
        bank: existingBand.bank,
        matchedLine,
        scannedLines: existingBand.bank.lines,
      };
    }

    if (opts?.signal?.aborted) {
      throw new DOMException('OCR scan aborted', 'AbortError');
    }

    activeProgress = opts?.onProgress;
    const worker = await getWorker();
    if (terminated || opts?.signal?.aborted) {
      throw new DOMException('OCR scan aborted', 'AbortError');
    }

    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    if (!srcCtx) {
      throw new Error('Unable to read source canvas 2D context.');
    }

    // Tight horizontal context band: full width x max(300px, dragHeight + 220px)
    const desiredBandH = Math.max(300, Math.round(targetRegion.y1 - targetRegion.y0 + 220));
    const centerY = (targetRegion.y0 + targetRegion.y1) / 2;
    let bandY0 = Math.max(0, Math.round(centerY - desiredBandH / 2));
    const bandY1 = Math.min(sourceCanvas.height, bandY0 + desiredBandH);
    bandY0 = Math.max(0, bandY1 - desiredBandH);
    const bandW = sourceCanvas.width;
    const bandH = Math.max(1, bandY1 - bandY0);

    // Downscale temp band copy (max 1100px on mobile/low-memory, 1300px desktop) so OCR stays fast and memory-safe
    const devMem =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
        : undefined;
    const isMobileOrLowMem =
      (typeof window !== 'undefined' && window.innerWidth < 768) ||
      (devMem !== undefined && devMem <= 4);
    const maxOcrW = isMobileOrLowMem ? 1100 : 1300;
    const ocrW = bandW > maxOcrW ? maxOcrW : bandW;
    const ocrH = Math.max(1, Math.round((bandH * ocrW) / Math.max(1, bandW)));
    const scaleXToSrc = bandW / ocrW;
    const scaleYToSrc = bandH / ocrH;

    const ocrCanvas = document.createElement('canvas');
    ocrCanvas.width = ocrW;
    ocrCanvas.height = ocrH;
    const oCtx = ocrCanvas.getContext('2d', { willReadFrequently: true });
    if (oCtx) {
      oCtx.imageSmoothingEnabled = true;
      oCtx.imageSmoothingQuality = 'high';
      oCtx.drawImage(sourceCanvas, 0, bandY0, bandW, bandH, 0, 0, ocrW, ocrH);

      // Auto-invert dark-mode bands on temporary ocrCanvas only so Tesseract reads white/muted text cleanly
      const ocrImg = oCtx.getImageData(0, 0, ocrW, ocrH);
      const od = ocrImg.data;
      let lumSum = 0;
      let lumSamples = 0;
      for (let p = 0; p < od.length; p += 32) {
        if (od[p + 3] < 128) continue;
        lumSum += 0.299 * od[p] + 0.587 * od[p + 1] + 0.114 * od[p + 2];
        lumSamples += 1;
      }
      if (lumSamples > 0 && lumSum / lumSamples < 115) {
        for (let p = 0; p < od.length; p += 4) {
          od[p] = 255 - od[p];
          od[p + 1] = 255 - od[p + 1];
          od[p + 2] = 255 - od[p + 2];
        }
        oCtx.putImageData(ocrImg, 0, 0);
      }
    }

    const tOcrStart = performance.now();
    let result: Tesseract.RecognizeResult;
    try {
      result = await worker.recognize(ocrCanvas, undefined, { blocks: true });
    } finally {
      ocrCanvas.width = 0;
      ocrCanvas.height = 0;
    }
    const ocrMs = performance.now() - tOcrStart;

    if (terminated || opts?.signal?.aborted) {
      throw new DOMException('OCR scan aborted', 'AbortError');
    }

    // SINGLE getImageData readback for the entire band
    const tHarvestStart = performance.now();
    const bandBuf = captureBandBuffer(srcCtx, bandY0, bandY1);
    const glyphs = new Map<string, HarvestedGlyph[]>();
    const styleCounts = new Map<string, number>();
    const lines: OcrLineInfo[] = [];

    const blocks = result.data.blocks ?? [];
    let lineCounter = 0;
    let symCounter = 0;

    for (const block of blocks) {
      for (const para of block.paragraphs ?? []) {
        for (const rawLine of para.lines ?? []) {
          const lineBBox: BBox = {
            x0: rawLine.bbox.x0 * scaleXToSrc,
            y0: bandY0 + rawLine.bbox.y0 * scaleYToSrc,
            x1: rawLine.bbox.x1 * scaleXToSrc,
            y1: bandY0 + rawLine.bbox.y1 * scaleYToSrc,
          };
          const approxEst = estimateInkAndBgFromBuf(bandBuf, lineBBox);
          const approxMaxDist = Math.max(
            42,
            rgbDist(
              approxEst.inkRgb[0],
              approxEst.inkRgb[1],
              approxEst.inkRgb[2],
              approxEst.bgRgb[0],
              approxEst.bgRgb[1],
              approxEst.bgRgb[2],
            ),
          );

          const words: OcrWordInfo[] = [];
          const lineSymbols: OcrSymbolInfo[] = [];
          const sortedRawWords = [...(rawLine.words ?? [])].sort(
            (a, b) => a.bbox.x0 - b.bbox.x0,
          );

          for (const rawWord of sortedRawWords) {
            const cleanWordText = (rawWord.text ?? '').replace(/\s+/g, '');
            if (!cleanWordText) continue;

            const sortedSyms = [...(rawWord.symbols ?? [])].sort(
              (a, b) => a.bbox.x0 - b.bbox.x0,
            );
            const wordSyms: OcrSymbolInfo[] = [];

            for (let sIdx = 0; sIdx < sortedSyms.length; sIdx++) {
              const sym = sortedSyms[sIdx];
              const symText = sym.text ?? '';
              if (!symText || symText.trim().length === 0) continue;

              const sx0 = sym.bbox.x0 * scaleXToSrc;
              const sy0 = bandY0 + sym.bbox.y0 * scaleYToSrc;
              const sx1 = sym.bbox.x1 * scaleXToSrc;
              const sy1 = bandY0 + sym.bbox.y1 * scaleYToSrc;
              const rawBBox: BBox = { x0: sx0, y0: sy0, x1: sx1, y1: sy1 };
              const symW = Math.max(1, sx1 - sx0);

              let adv = symW * 1.06;
              if (sIdx + 1 < sortedSyms.length) {
                const nextX0 = sortedSyms[sIdx + 1].bbox.x0 * scaleXToSrc;
                const diff = nextX0 - sx0;
                if (diff > symW * 0.45 && diff < symW * 2.5) adv = diff;
              }

              const tightBBox = computeTightSymbolBBoxFromBuf(
                bandBuf,
                rawBBox,
                approxEst.bgRgb,
                approxMaxDist,
              );

              const symInfo: OcrSymbolInfo = {
                text: symText,
                confidence: sym.confidence ?? 0,
                bbox: rawBBox,
                tightBBox,
                advanceWidth: adv,
              };
              wordSyms.push(symInfo);
              lineSymbols.push(symInfo);
            }

            if (wordSyms.length === 0) continue;
            const tightWordBox: BBox = {
              x0: Math.min(...wordSyms.map((s) => s.tightBBox.x0)),
              y0: Math.min(...wordSyms.map((s) => s.tightBBox.y0)),
              x1: Math.max(...wordSyms.map((s) => s.tightBBox.x1)),
              y1: Math.max(...wordSyms.map((s) => s.tightBBox.y1)),
            };
            words.push({
              text: cleanWordText,
              confidence: rawWord.confidence ?? 0,
              bbox: {
                x0: rawWord.bbox.x0 * scaleXToSrc,
                y0: bandY0 + rawWord.bbox.y0 * scaleYToSrc,
                x1: rawWord.bbox.x1 * scaleXToSrc,
                y1: bandY0 + rawWord.bbox.y1 * scaleYToSrc,
              },
              tightBBox: tightWordBox,
              symbols: wordSyms,
            });
          }

          const lineText = words.map((w) => w.text).join(' ').trim();
          if (!lineText || lineSymbols.length === 0) continue;

          const lineId = `band-${bandY0}-line-${lineCounter++}`;
          const lineCenterY = (lineBBox.y0 + lineBBox.y1) / 2;
          const fallbackBaseY =
            rawLine.baseline &&
            Number.isFinite(rawLine.baseline.y0) &&
            Number.isFinite(rawLine.baseline.y1)
              ? bandY0 + ((rawLine.baseline.y0 + rawLine.baseline.y1) / 2) * scaleYToSrc
              : undefined;

          const style = analyzeTargetLineStyleFromBuf(
            bandBuf,
            lineBBox,
            words,
            lineSymbols,
            fallbackBaseY,
          );

          // Early-stop harvest: keep at most 3 clean samples per (char, styleBucket)
          for (const sym of lineSymbols) {
            if (sym.confidence < 75 || sym.text.trim().length !== 1) continue;
            const sKey = buildStyleBucketKey(sym.text, style);
            const countSoFar = styleCounts.get(sKey) ?? 0;
            if (countSoFar >= 3) continue;

            const glyph = harvestGlyphFromBuffer(
              bandBuf,
              sym,
              style,
              lineId,
              lineCenterY,
            );
            if (!glyph) continue;

            styleCounts.set(sKey, countSoFar + 1);
            const bucket = glyphs.get(glyph.char) ?? [];
            bucket.push(glyph);
            glyphs.set(glyph.char, bucket);

            symCounter += 1;
            if (symCounter % 25 === 0) {
              await yieldToMain();
              if (terminated || opts?.signal?.aborted) {
                throw new DOMException('OCR scan aborted', 'AbortError');
              }
            }
          }

          lines.push({
            id: lineId,
            text: lineText,
            bbox: lineBBox,
            style,
            words,
            symbols: lineSymbols,
          });
        }
      }
    }

    const harvestMs = performance.now() - tHarvestStart;
    console.debug('[DropBench CloneText]', {
      bandY: [bandY0, bandY1],
      ocrSize: [ocrW, ocrH],
      ocrMs: Math.round(ocrMs),
      harvestMs: Math.round(harvestMs),
      lines: lines.length,
    });

    const bank: GlyphBank = {
      glyphs,
      lines,
      sourceWidth: sourceCanvas.width,
      sourceHeight: sourceCanvas.height,
      revision,
    };
    cachedBands.push({ revision, bandY0, bandY1, bank });
    opts?.onProgress?.(1, 'Ready');

    const matchedLine = findLineInRegion(
      sourceCanvas,
      bank,
      targetRegion,
      synthesizeLineWithoutOcr,
    );
    return { bank, matchedLine, scannedLines: lines };
  };

  const terminate = async (): Promise<void> => {
    terminated = true;
    clearBandCache();
    if (workerPromise) {
      const p = workerPromise;
      workerPromise = null;
      try {
        const w = await p;
        await w.terminate();
      } catch {
        // Ignore terminate race errors
      }
    }
  };

  return { warmUp, scanContextBand, synthesizeLineWithoutOcr, terminate };
}

/**
 * Find the best matching OCR line overlapping `region`, slicing contiguous
 * selected words if the user dragged over a specific word/phrase on a line.
 */
export function findLineInRegion(
  sourceCanvas: HTMLCanvasElement,
  bank: GlyphBank,
  region: BBox,
  fallbackSynth?: (
    canvas: HTMLCanvasElement,
    reg: BBox,
    b: GlyphBank,
  ) => OcrLineInfo,
): OcrLineInfo {
  let bestLine: OcrLineInfo | null = null;
  let bestScore = 0;

  for (const line of bank.lines) {
    const ix0 = Math.max(region.x0, line.bbox.x0);
    const iy0 = Math.max(region.y0, line.bbox.y0);
    const ix1 = Math.min(region.x1, line.bbox.x1);
    const iy1 = Math.min(region.y1, line.bbox.y1);
    if (ix1 <= ix0 || iy1 <= iy0) continue;

    const interArea = (ix1 - ix0) * (iy1 - iy0);
    const lineArea = Math.max(
      1,
      (line.bbox.x1 - line.bbox.x0) * (line.bbox.y1 - line.bbox.y0),
    );
    const regArea = Math.max(
      1,
      (region.x1 - region.x0) * (region.y1 - region.y0),
    );
    const score = interArea / Math.min(lineArea, regArea);
    if (score > bestScore) {
      bestScore = score;
      bestLine = line;
    }
  }

  if (bestLine && bestScore >= 0.15) {
    const selectedWords = bestLine.words.filter((w) => {
      const ix0 = Math.max(region.x0 - 4, w.tightBBox.x0);
      const iy0 = Math.max(region.y0 - 4, w.tightBBox.y0);
      const ix1 = Math.min(region.x1 + 4, w.tightBBox.x1);
      const iy1 = Math.min(region.y1 + 4, w.tightBBox.y1);
      if (ix1 <= ix0 || iy1 <= iy0) return false;
      const wordW = Math.max(1, w.tightBBox.x1 - w.tightBBox.x0);
      const wordH = Math.max(1, w.tightBBox.y1 - w.tightBBox.y0);
      return (ix1 - ix0) / wordW >= 0.35 && (iy1 - iy0) / wordH >= 0.3;
    });

    if (
      selectedWords.length > 0 &&
      selectedWords.length < bestLine.words.length
    ) {
      const subSyms = selectedWords.flatMap((w) => w.symbols);
      const subBox: BBox = {
        x0: Math.min(...selectedWords.map((w) => w.tightBBox.x0)),
        y0: Math.min(...selectedWords.map((w) => w.tightBBox.y0)),
        x1: Math.max(...selectedWords.map((w) => w.tightBBox.x1)),
        y1: Math.max(...selectedWords.map((w) => w.tightBBox.y1)),
      };
      return {
        ...bestLine,
        id: `${bestLine.id}-sub-${Math.round(subBox.x0)}`,
        text: selectedWords.map((w) => w.text).join(' '),
        bbox: subBox,
        words: selectedWords,
        symbols: subSyms,
      };
    }
    return bestLine;
  }

  if (fallbackSynth) {
    return fallbackSynth(sourceCanvas, region, bank);
  }

  const boxH = Math.max(8, region.y1 - region.y0);
  const lh = Math.max(8, boxH * 0.72);
  return {
    id: `manual-${Math.round(region.x0)}-${Math.round(region.y0)}`,
    text: '',
    bbox: { ...region },
    style: {
      inkRgb: [24, 24, 27],
      bgRgb: [255, 255, 255],
      isDarkInk: true,
      lineHeight: lh,
      capHeight: lh,
      baselineY: region.y0 + boxH * 0.78,
      strokeWidth: Math.max(1.2, lh * 0.09),
      normalizedStroke: 0.09,
      isBold: false,
      isSerif: false,
      charGap: Math.max(1, lh * 0.08),
      wordGap: Math.max(4, lh * 0.36),
      blurRadius: 0.28,
      detectedFont: 'sans',
    },
    words: [],
    symbols: [],
  };
}

/** Map each char offset in `line.text` to its symbol (handling merged ligatures cleanly). */
function buildCharSymbolMap(line: OcrLineInfo): Array<OcrSymbolInfo | null> {
  const map: Array<OcrSymbolInfo | null> = new Array(line.text.length).fill(null);
  let cursor = 0;

  for (let wIdx = 0; wIdx < line.words.length; wIdx++) {
    const word = line.words[wIdx];
    const syms = word.symbols;
    let symIdx = 0;
    let c = 0;

    while (c < word.text.length && cursor < line.text.length) {
      while (cursor < line.text.length && line.text[cursor] === ' ') {
        cursor += 1;
      }
      if (cursor >= line.text.length) break;

      const sym = syms[symIdx];
      if (sym) {
        const span =
          sym.text.length > 1 && word.text.startsWith(sym.text, c)
            ? sym.text.length
            : 1;
        for (let k = 0; k < span && cursor + k < line.text.length; k++) {
          map[cursor + k] = sym;
        }
        symIdx += 1;
        c += span;
        cursor += span;
      } else {
        c += 1;
        cursor += 1;
      }
    }
    if (
      wIdx + 1 < line.words.length &&
      cursor < line.text.length &&
      line.text[cursor] === ' '
    ) {
      cursor += 1;
    }
  }
  return map;
}

/**
 * Hard-gated style matching: NEVER mixes wrong ink colors, font sizes,
 * or thin-vs-bold weights. Prefers calibrated fallback over a mismatched clone.
 */
function selectStyleMatchedGlyphs(
  bank: GlyphBank | null | undefined,
  targetLine: OcrLineInfo,
  ch: string,
): HarvestedGlyph[] {
  if (!bank) return [];
  const pool = bank.glyphs.get(ch);
  if (!pool || pool.length === 0) return [];

  const targetStyle = targetLine.style;
  const targetCenterY = (targetLine.bbox.y0 + targetLine.bbox.y1) / 2;

  const passed: HarvestedGlyph[] = [];
  for (const g of pool) {
    // Gate 1: Confidence >= 75
    if (g.confidence < 75) continue;
    // Gate 2: Ink Color Euclidean distance <= 55 (kills wrong-color logo glyphs)
    if (rgbDist(g.sourceInkRgb[0], g.sourceInkRgb[1], g.sourceInkRgb[2], targetStyle.inkRgb[0], targetStyle.inkRgb[1], targetStyle.inkRgb[2]) > 55) {
      continue;
    }
    // Gate 3: Line height within ±16%
    if (
      Math.abs(g.sourceLineHeight - targetStyle.lineHeight) /
        Math.max(1, targetStyle.lineHeight) >
      0.16
    ) {
      continue;
    }
    // Gate 4: Stroke weight ratio within ±25% (blocks thin chars on bold headings)
    if (
      Math.abs(g.sourceStrokeRatio - targetStyle.normalizedStroke) /
        Math.max(0.03, targetStyle.normalizedStroke) >
      0.25
    ) {
      continue;
    }
    passed.push(g);
  }

  if (passed.length === 0) return [];

  // Rank: (a) same line first, (b) closest Y proximity & size, (c) confidence
  passed.sort((a, b) => {
    const aSame = a.lineId === targetLine.id ? 0 : 1;
    const bSame = b.lineId === targetLine.id ? 0 : 1;
    if (aSame !== bSame) return aSame - bSame;

    const aProx =
      Math.abs(a.lineCenterY - targetCenterY) +
      Math.abs(a.sourceLineHeight - targetStyle.lineHeight) * 8;
    const bProx =
      Math.abs(b.lineCenterY - targetCenterY) +
      Math.abs(b.sourceLineHeight - targetStyle.lineHeight) * 8;
    if (Math.abs(aProx - bProx) > 8) return aProx - bProx;

    return b.confidence - a.confidence;
  });

  return passed.slice(0, 3);
}

/**
 * Pre-compute the clean background patch + untouched pixel snapshot ONCE per
 * line selection so every keystroke composites in < 5ms.
 */
export function prepareLineRenderCache(
  sourceCanvas: HTMLCanvasElement,
  line: OcrLineInfo,
  maxExtendRightX?: number,
): LineRenderCache {
  const originX = Math.max(0, Math.floor(line.bbox.x0 - 4));
  const originY = Math.max(0, Math.floor(line.bbox.y0 - 6));
  const bottomY = Math.min(sourceCanvas.height, Math.ceil(line.bbox.y1 + 6));
  const rightCap =
    maxExtendRightX !== undefined
      ? Math.min(sourceCanvas.width, Math.ceil(maxExtendRightX))
      : sourceCanvas.width;
  const maxWidthNeed = Math.ceil(
    line.bbox.x1 + Math.max(220, (line.bbox.x1 - line.bbox.x0) * 1.4),
  );
  const rightEdge = Math.min(rightCap, maxWidthNeed);
  const stripWidth = Math.max(8, rightEdge - originX);
  const stripHeight = Math.max(8, bottomY - originY);

  const origStripCanvas = document.createElement('canvas');
  origStripCanvas.width = stripWidth;
  origStripCanvas.height = stripHeight;
  const oCtx = origStripCanvas.getContext('2d');
  if (oCtx) {
    oCtx.drawImage(
      sourceCanvas,
      originX,
      originY,
      stripWidth,
      stripHeight,
      0,
      0,
      stripWidth,
      stripHeight,
    );
  }

  // Bilinear edge-interpolated background computed ONCE for this strip
  const cleanBgCanvas = buildCleanBackgroundCanvas(
    sourceCanvas,
    {
      x0: originX,
      y0: originY,
      x1: originX + stripWidth,
      y1: originY + stripHeight,
    },
    line.style.bgRgb,
  );

  const reusableTargetCanvas = document.createElement('canvas');
  reusableTargetCanvas.width = stripWidth;
  reusableTargetCanvas.height = stripHeight;

  return {
    line,
    originX,
    originY,
    stripWidth,
    stripHeight,
    lastDirtyWidth: Math.min(stripWidth, Math.max(8, Math.ceil(line.bbox.x1 + 2 - originX))),
    origStripCanvas,
    cleanBgCanvas,
    reusableTargetCanvas,
    symMap: buildCharSymbolMap(line),
  };
}

function compositeIntoReusableStrip(
  cache: LineRenderCache,
  bank: GlyphBank | null,
  editedText: string,
  opts: CloneRenderOptions = {},
): {
  usedWidthPx: number;
  result: CloneRenderResult;
} {
  const { line, originX, originY, stripWidth, stripHeight, origStripCanvas, cleanBgCanvas, reusableTargetCanvas, symMap } = cache;
  const rCtx = reusableTargetCanvas.getContext('2d', { willReadFrequently: true });
  const origLineWidth = Math.max(8, Math.ceil(line.bbox.x1 + 2 - originX));

  if (!rCtx) {
    return {
      usedWidthPx: origLineWidth,
      result: {
        clonedCount: 0,
        fallbackCount: 0,
        statsLabel: 'Canvas unavailable',
        dirtyBBox: { ...line.bbox },
      },
    };
  }

  const style = line.style;
  const trackingPx = opts.trackingPx ?? 0;
  const baselineShiftPx = opts.baselineShiftPx ?? 0;
  const extraSoftnessPx = opts.extraSoftnessPx ?? 0;
  const useSourceCloning = opts.useSourceCloning ?? true;
  const fontChoice =
    opts.fallbackFont && opts.fallbackFont !== 'auto'
      ? opts.fallbackFont
      : style.detectedFont;

  const isEmptySynth = line.words.length === 0 && line.text === '';
  const hasStyleShift =
    Math.abs(trackingPx) > 0.01 ||
    Math.abs(baselineShiftPx) > 0.01 ||
    Math.abs(extraSoftnessPx) > 0.01;

  rCtx.clearRect(0, 0, stripWidth, stripHeight);
  rCtx.drawImage(origStripCanvas, 0, 0);

  if (!isEmptySynth && editedText === line.text && !hasStyleShift) {
    return {
      usedWidthPx: origLineWidth,
      result: {
        clonedCount: 0,
        fallbackCount: 0,
        statsLabel: 'Original pixels untouched',
        dirtyBBox: { ...line.bbox },
      },
    };
  }

  const effBaselineY = style.baselineY + baselineShiftPx;
  const totalBlur = clamp(style.blurRadius + extraSoftnessPx, 0, 1.5);

  let prefixLen = 0;
  let origSuffixStart = line.text.length;
  let editSuffixStart = editedText.length;

  if (!isEmptySynth && !hasStyleShift) {
    const diff = computeCharDiffWindow(line.text, editedText);
    prefixLen = diff.prefixLen;
    origSuffixStart = diff.origSuffixStart;
    editSuffixStart = diff.editSuffixStart;

    // Never split a merged ligature symbol mid-character
    while (
      prefixLen > 0 &&
      prefixLen < line.text.length &&
      symMap[prefixLen - 1] !== null &&
      symMap[prefixLen - 1] === symMap[prefixLen]
    ) {
      prefixLen -= 1;
    }
    if (origSuffixStart < prefixLen) origSuffixStart = prefixLen;
    if (editSuffixStart < prefixLen) editSuffixStart = prefixLen;

    // If diff stops cleanly on a matching word space, keep word space in middle and start suffix on the next word's first ink edge
    if (
      origSuffixStart < line.text.length &&
      line.text[origSuffixStart] === ' ' &&
      editSuffixStart < editedText.length &&
      editedText[editSuffixStart] === ' ' &&
      editSuffixStart > prefixLen
    ) {
      origSuffixStart += 1;
      editSuffixStart += 1;
    } else if (
      origSuffixStart < line.text.length &&
      line.text[origSuffixStart] === ' ' &&
      editSuffixStart === prefixLen
    ) {
      origSuffixStart += 1;
    }
  }

  // Compute exact untouched prefix pixel cutoff (`prefixEndCanvasX`)
  let prefixEndCanvasX = line.bbox.x0;
  let cursorX = line.bbox.x0;

  if (prefixLen > 0) {
    const lastPrefChar = line.text[prefixLen - 1];
    if (lastPrefChar === ' ') {
      let nextCanvasX = line.bbox.x0;
      let foundNext = false;
      for (let i = prefixLen; i < line.text.length; i++) {
        const s = symMap[i];
        if (s) {
          nextCanvasX = s.tightBBox.x0;
          foundNext = true;
          break;
        }
      }
      if (!foundNext) {
        for (let i = prefixLen - 1; i >= 0; i--) {
          const s = symMap[i];
          if (s) {
            nextCanvasX = s.tightBBox.x1 + style.wordGap;
            break;
          }
        }
      }
      prefixEndCanvasX = Math.max(line.bbox.x0, nextCanvasX - 0.5);
      cursorX = nextCanvasX;
    } else {
      let foundPrevEnd = line.bbox.x0;
      for (let i = prefixLen - 1; i >= 0; i--) {
        const s = symMap[i];
        if (s) {
          foundPrevEnd = s.tightBBox.x1;
          break;
        }
      }
      prefixEndCanvasX = foundPrevEnd;
      const middleFirstChar = editedText[prefixLen];
      cursorX =
        middleFirstChar === ' ' ? foundPrevEnd : foundPrevEnd + style.charGap;
    }
  }

  let localSuffixSrcX = stripWidth;
  let localSuffixW = 0;
  if (origSuffixStart < line.text.length) {
    for (let i = origSuffixStart; i < line.text.length; i++) {
      const s = symMap[i];
      if (s) {
        localSuffixSrcX = clamp(Math.floor(s.tightBBox.x0 - originX), 0, stripWidth);
        localSuffixW = Math.max(
          0,
          Math.min(stripWidth - localSuffixSrcX, origLineWidth - localSuffixSrcX),
        );
        break;
      }
    }
  }

  const maxRightCanvasX =
    opts.maxRightX !== undefined
      ? Math.min(originX + stripWidth, opts.maxRightX)
      : originX + stripWidth;

  // Pre-measure / collect middle glyphs so we only erase `[localEraseStartX .. endLocalX]`
  const middleSegment = editedText.slice(prefixLen, editSuffixStart);
  const usedCounts = new Map<string, number>();
  let clonedCount = 0;
  let fallbackCount = 0;

  interface PlannedDraw {
    kind: 'space' | 'glyph' | 'fallback';
    x: number;
    y: number;
    w: number;
    h: number;
    canvas?: HTMLCanvasElement;
    disposeCanvas?: boolean;
  }
  const draws: PlannedDraw[] = [];

  for (let i = 0; i < middleSegment.length; i++) {
    if (cursorX >= maxRightCanvasX) break;
    const ch = middleSegment[i];
    if (ch === ' ') {
      cursorX += style.wordGap + trackingPx;
      continue;
    }

    const candidates = useSourceCloning
      ? selectStyleMatchedGlyphs(bank, line, ch)
      : [];

    if (candidates.length > 0) {
      const used = usedCounts.get(ch) ?? 0;
      usedCounts.set(ch, used + 1);
      const glyph = candidates[used % candidates.length];
      const scale = clamp(
        style.lineHeight / Math.max(1, glyph.sourceLineHeight),
        0.84,
        1.16,
      );
      const drawW = glyph.inkWidth * scale;
      const drawH = glyph.inkHeight * scale;
      const destTopY = effBaselineY + glyph.baselineOffset * scale - drawH;
      const tinted = getTintedGlyphCanvas(glyph, style.inkRgb);

      draws.push({
        kind: 'glyph',
        x: Math.round(cursorX - originX),
        y: Math.round(destTopY - originY),
        w: Math.max(1, Math.round(drawW)),
        h: Math.max(1, Math.round(drawH)),
        canvas: tinted,
      });

      cursorX += drawW + style.charGap + trackingPx;
      clonedCount += 1;
    } else {
      const fb = renderCalibratedFallbackGlyph({
        char: ch,
        capHeightPx: style.capHeight,
        inkRgb: style.inkRgb,
        isBold: style.isBold,
        strokeWidth: style.strokeWidth,
        blurRadius: totalBlur,
        fontChoice,
      });

      const destTopY = effBaselineY + fb.baselineOffset - fb.inkHeight;
      draws.push({
        kind: 'fallback',
        x: Math.round(cursorX - originX),
        y: Math.round(destTopY - originY),
        w: fb.inkWidth,
        h: fb.inkHeight,
        canvas: fb.canvas,
        disposeCanvas: true,
      });

      cursorX += fb.inkWidth + style.charGap + trackingPx;
      fallbackCount += 1;
    }
  }

  const endLocalX = Math.min(
    stripWidth,
    Math.max(
      origLineWidth,
      Math.ceil(cursorX - originX + localSuffixW + 4),
    ),
  );

  // Erase ONLY [localEraseStartX .. endLocalX] using pre-computed cleanBgCanvas (preserving all pixels to the right)
  const localEraseStartX = clamp(
    Math.ceil(prefixEndCanvasX + 0.5 - originX),
    0,
    endLocalX,
  );
  if (localEraseStartX < endLocalX) {
    rCtx.drawImage(
      cleanBgCanvas,
      localEraseStartX,
      0,
      endLocalX - localEraseStartX,
      stripHeight,
      localEraseStartX,
      0,
      endLocalX - localEraseStartX,
      stripHeight,
    );
  }

  // Stamp middle glyphs strictly clipped inside [localEraseStartX .. endLocalX]
  rCtx.save();
  rCtx.beginPath();
  rCtx.rect(
    localEraseStartX,
    0,
    Math.max(0, Math.min(endLocalX, Math.ceil(maxRightCanvasX - originX)) - localEraseStartX),
    stripHeight,
  );
  rCtx.clip();

  for (const item of draws) {
    if (!item.canvas) continue;
    rCtx.save();
    rCtx.globalCompositeOperation = style.isDarkInk ? 'multiply' : 'source-over';
    if (item.kind === 'glyph' && extraSoftnessPx > 0.05) {
      rCtx.filter = `blur(${extraSoftnessPx.toFixed(2)}px)`;
    }
    rCtx.drawImage(item.canvas, item.x, item.y, item.w, item.h);
    rCtx.restore();
    if (item.disposeCanvas) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
  }

  // Stamp untouched suffix pixels shifted horizontally to cursorX
  if (localSuffixW > 0 && cursorX < maxRightCanvasX) {
    const destSuffixX = Math.round(cursorX - originX);
    rCtx.save();
    rCtx.globalCompositeOperation = 'source-over';
    rCtx.drawImage(
      origStripCanvas,
      localSuffixSrcX,
      0,
      localSuffixW,
      stripHeight,
      destSuffixX,
      0,
      localSuffixW,
      stripHeight,
    );
    rCtx.restore();
  }

  rCtx.restore();
  const weightTag = style.isBold ? ' bold' : '';
  let statsLabel = 'Original pixels untouched';
  if (clonedCount > 0 && fallbackCount > 0) {
    statsLabel = `${clonedCount} cloned · ${fallbackCount} font-matched`;
  } else if (clonedCount > 0) {
    statsLabel = `${clonedCount} cloned`;
  } else if (fallbackCount > 0) {
    statsLabel = `${fallbackCount} font-matched (${fontChoice}${weightTag})`;
  }

  return {
    usedWidthPx: Math.max(8, endLocalX),
    result: {
      clonedCount,
      fallbackCount,
      statsLabel,
      dirtyBBox: {
        x0: originX,
        y0: originY,
        x1: originX + endLocalX,
        y1: originY + stripHeight,
      },
    },
  };
}

/**
 * Fast cached composite directly onto a live ImageEditor preview/working canvas (< 3ms).
 */
export function renderLineCacheToCanvas(
  cache: LineRenderCache,
  targetCanvas: HTMLCanvasElement,
  bank: GlyphBank | null,
  editedText: string,
  opts: CloneRenderOptions = {},
): CloneRenderResult {
  const { usedWidthPx, result } = compositeIntoReusableStrip(
    cache,
    bank,
    editedText,
    opts,
  );
  const copyWidth = Math.min(
    cache.stripWidth,
    Math.max(usedWidthPx, cache.lastDirtyWidth),
  );
  cache.lastDirtyWidth = usedWidthPx;
  const tCtx = targetCanvas.getContext('2d');
  if (tCtx) {
    tCtx.drawImage(
      cache.reusableTargetCanvas,
      0,
      0,
      copyWidth,
      cache.stripHeight,
      cache.originX,
      cache.originY,
      copyWidth,
      cache.stripHeight,
    );
  }
  return result;
}

/**
 * Fast cached composite into a cropped PNG data URL for PDF Replace Region (< 4ms).
 */
export function renderLineCacheToPatch(
  cache: LineRenderCache,
  bank: GlyphBank | null,
  editedText: string,
  opts: CloneRenderOptions = {},
): ClonedPatchResult {
  const { usedWidthPx, result } = compositeIntoReusableStrip(
    cache,
    bank,
    editedText,
    opts,
  );

  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = usedWidthPx;
  cropCanvas.height = cache.stripHeight;
  const cCtx = cropCanvas.getContext('2d');
  if (cCtx) {
    cCtx.drawImage(
      cache.reusableTargetCanvas,
      0,
      0,
      usedWidthPx,
      cache.stripHeight,
      0,
      0,
      usedWidthPx,
      cache.stripHeight,
    );
  }
  const pngDataUrl = cropCanvas.toDataURL('image/png');
  cropCanvas.width = 0;
  cropCanvas.height = 0;

  return {
    pngDataUrl,
    widthPx: usedWidthPx,
    heightPx: cache.stripHeight,
    bbox: {
      x0: cache.originX,
      y0: cache.originY,
      x1: cache.originX + usedWidthPx,
      y1: cache.originY + cache.stripHeight,
    },
    result,
  };
}
