/* ------------------------------------------------------------------
   cloneTextHelpers — Single-buffer Canvas computer-vision, sliver
   removal, pure-alpha monochrome glyph masks, calibrated typography,
   and bilinear background reconstruction for Clone Text.
   ------------------------------------------------------------------ */

import {
  clampNum,
  median,
  rgbDist,
  type BandPixelBuffer,
  type BBox,
  type LineCurve,
} from './curveDeskew';

export { clampNum as clamp, median, rgbDist };
export type { BandPixelBuffer, BBox, LineCurve };

/** Strictly allow printable ASCII glyphs into GlyphBank (blocks foreign script / blob hallucinations) */
export const VALID_GLYPH_CHAR_RE = /^[A-Za-z0-9.,:;!?'"()\-/%&+=$@#]$/;

export interface TargetStyleSignature {
  inkRgb: [number, number, number];
  bgRgb: [number, number, number];
  isDarkInk: boolean;
  lineHeight: number;
  capHeight: number;
  baselineY: number;
  strokeWidth: number;
  normalizedStroke: number;
  isBold: boolean;
  isSerif: boolean;
  charGap: number;
  wordGap: number;
  blurRadius: number;
  detectedFont: 'serif' | 'sans' | 'mono';
}

export interface HarvestedGlyph {
  char: string;
  /** Tightly cropped ink width & height in sourceCanvas px */
  inkWidth: number;
  inkHeight: number;
  /** Signed distance from tight ink bottom to curved parent baseline (+ = descender) */
  baselineOffset: number;
  confidence: number;
  /** Pure monochrome ink opacity mask (0..255), length = inkWidth * inkHeight */
  alphaMask: Uint8Array;
  /** Lazily populated re-tinted sprite cache keyed by "r,g,b" */
  tintedCache?: { rgbKey: string; canvas: HTMLCanvasElement };
  /** Style metadata from source line for hard rejection gates */
  sourceInkRgb: [number, number, number];
  sourceLineHeight: number;
  sourceStrokeRatio: number;
  lineId: string;
  lineCenterY: number;
}

export interface OcrSymbolInfo {
  text: string;
  confidence: number;
  bbox: BBox;
  /** Exact tight ink bbox inside sourceCanvas px (after sliver cleanup) */
  tightBBox: BBox;
  advanceWidth: number;
}

export interface OcrWordInfo {
  text: string;
  confidence: number;
  bbox: BBox;
  tightBBox: BBox;
  symbols: OcrSymbolInfo[];
}

export interface OcrLineInfo {
  id: string;
  text: string;
  bbox: BBox;
  style: TargetStyleSignature;
  curve: LineCurve;
  lowConfidenceWordCount: number;
  words: OcrWordInfo[];
  symbols: OcrSymbolInfo[];
}

export interface GlyphBank {
  glyphs: Map<string, HarvestedGlyph[]>;
  lines: OcrLineInfo[];
  sourceWidth: number;
  sourceHeight: number;
  revision: number;
}

export type FallbackFontChoice = 'auto' | 'serif' | 'sans' | 'mono';

export interface CloneRenderOptions {
  trackingPx?: number;
  baselineShiftPx?: number;
  extraSoftnessPx?: number;
  fallbackFont?: FallbackFontChoice;
  useSourceCloning?: boolean;
  /** Follow detected scan tilt/curvature (true by default) */
  followCurve?: boolean;
  /** Manual fine tilt adjustment in degrees (-5..+5) */
  tiltDeg?: number;
  /** Optional right clip boundary in sourceCanvas px */
  maxRightX?: number;
}

export interface CloneRenderResult {
  clonedCount: number;
  fallbackCount: number;
  statsLabel: string;
  dirtyBBox: BBox;
}

function clamp(v: number, lo: number, hi: number): number {
  return clampNum(v, lo, hi);
}

/** Perform ONE GPU->CPU readback across the target vertical band. */
export function captureBandBuffer(
  ctx: CanvasRenderingContext2D,
  y0: number,
  y1: number,
): BandPixelBuffer {
  const width = ctx.canvas.width;
  const sy = Math.max(0, Math.floor(y0));
  const ey = Math.min(ctx.canvas.height, Math.ceil(y1));
  const height = Math.max(1, ey - sy);
  const img = ctx.getImageData(0, sy, width, height);
  return {
    data: img.data,
    width,
    height,
    originY: sy,
  };
}

function readBufPixel(
  buf: BandPixelBuffer,
  x: number,
  y: number,
): [number, number, number, number] {
  const px = clamp(Math.floor(x), 0, buf.width - 1);
  const py = clamp(Math.floor(y) - buf.originY, 0, buf.height - 1);
  const idx = (py * buf.width + px) * 4;
  return [buf.data[idx], buf.data[idx + 1], buf.data[idx + 2], buf.data[idx + 3]];
}

/** Sample median background RGB from a 2px outer ring entirely in memory. */
export function sampleBgFromBuf(
  buf: BandPixelBuffer,
  bbox: BBox,
  pad = 2,
): [number, number, number] {
  const maxY = buf.originY + buf.height - 1;
  const left = clamp(Math.floor(bbox.x0) - pad, 0, buf.width - 1);
  const right = clamp(Math.ceil(bbox.x1) + pad, left, buf.width - 1);
  const top = clamp(Math.floor(bbox.y0) - pad, buf.originY, maxY);
  const bottom = clamp(Math.ceil(bbox.y1) + pad, top, maxY);

  const lums: Array<{ lum: number; r: number; g: number; b: number }> = [];
  const pushPx = (x: number, y: number) => {
    const [r, g, b, a] = readBufPixel(buf, x, y);
    if (a < 128) return;
    lums.push({ lum: 0.299 * r + 0.587 * g + 0.114 * b, r, g, b });
  };

  for (let x = left; x <= right; x++) {
    for (let p = 0; p < pad; p++) {
      if (top + p <= maxY) pushPx(x, top + p);
      if (bottom - p >= buf.originY) pushPx(x, bottom - p);
    }
  }
  for (let y = top + pad; y <= bottom - pad; y++) {
    for (let p = 0; p < pad; p++) {
      if (left + p < buf.width) pushPx(left + p, y);
      if (right - p >= 0) pushPx(right - p, y);
    }
  }

  if (lums.length === 0) return [255, 255, 255];
  // Take median of middle/brighter pixels so neighboring descenders don't bias background
  lums.sort((a, b) => a.lum - b.lum);
  const mid = Math.floor(lums.length / 2);
  const lo = Math.max(0, mid - Math.floor(lums.length * 0.25));
  const hi = Math.min(lums.length, mid + Math.ceil(lums.length * 0.25));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let i = lo; i < hi; i++) {
    rs.push(lums[i].r);
    gs.push(lums[i].g);
    bs.push(lums[i].b);
  }
  return [
    Math.round(median(rs)),
    Math.round(median(gs)),
    Math.round(median(bs)),
  ];
}

/** Estimate background and core foreground ink RGB inside `bbox` in memory. */
export function estimateInkAndBgFromBuf(
  buf: BandPixelBuffer,
  bbox: BBox,
): { bgRgb: [number, number, number]; inkRgb: [number, number, number]; isDarkInk: boolean } {
  const bgRgb = sampleBgFromBuf(buf, bbox, 2);
  const bgLum = 0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2];

  const x0 = clamp(Math.floor(bbox.x0), 0, buf.width);
  const x1 = clamp(Math.ceil(bbox.x1), x0, buf.width);
  const y0 = clamp(Math.floor(bbox.y0), buf.originY, buf.originY + buf.height);
  const y1 = clamp(Math.ceil(bbox.y1), y0, buf.originY + buf.height);

  if (x1 - x0 < 2 || y1 - y0 < 2) {
    const fallback: [number, number, number] =
      bgLum > 128 ? [24, 24, 27] : [244, 244, 245];
    return { bgRgb, inkRgb: fallback, isDarkInk: bgLum > 128 };
  }

  const stepX = x1 - x0 > 600 ? 2 : 1;
  const candidates: Array<{ d: number; r: number; g: number; b: number }> = [];

  for (let py = y0; py < y1; py++) {
    const rowOff = (py - buf.originY) * buf.width;
    for (let px = x0; px < x1; px += stepX) {
      const idx = (rowOff + px) * 4;
      if (buf.data[idx + 3] < 64) continue;
      const r = buf.data[idx];
      const g = buf.data[idx + 1];
      const b = buf.data[idx + 2];
      const d = rgbDist(r, g, b, bgRgb[0], bgRgb[1], bgRgb[2]);
      if (d > 20) {
        candidates.push({ d, r, g, b });
      }
    }
  }

  if (candidates.length === 0) {
    const fallback: [number, number, number] =
      bgLum > 128 ? [24, 24, 27] : [244, 244, 245];
    return { bgRgb, inkRgb: fallback, isDarkInk: bgLum > 128 };
  }

  candidates.sort((a, b) => b.d - a.d);
  const topN = Math.max(1, Math.ceil(candidates.length * 0.25));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let i = 0; i < topN; i++) {
    rs.push(candidates[i].r);
    gs.push(candidates[i].g);
    bs.push(candidates[i].b);
  }
  const inkRgb: [number, number, number] = [
    Math.round(median(rs)),
    Math.round(median(gs)),
    Math.round(median(bs)),
  ];
  const inkLum = 0.299 * inkRgb[0] + 0.587 * inkRgb[1] + 0.114 * inkRgb[2];
  return { bgRgb, inkRgb, isDarkInk: inkLum < bgLum };
}

/**
 * Measure exact tight ink bounds + run 4-neighbor connected-component filtering
 * to strip stray neighbor slivers touching extreme left/right bbox edges.
 */
function extractCleanedGlyphMask(
  buf: BandPixelBuffer,
  rawBBox: BBox,
  knownBgRgb: [number, number, number],
  maxInkDistOverride?: number,
): {
  tightBBox: BBox;
  width: number;
  height: number;
  alphaMask: Uint8Array;
  inkRgb: [number, number, number];
  keptCompCount: number;
} | null {
  const x0 = clamp(Math.floor(rawBBox.x0), 0, buf.width);
  const x1 = clamp(Math.ceil(rawBBox.x1), x0, buf.width);
  const y0 = clamp(Math.floor(rawBBox.y0), buf.originY, buf.originY + buf.height);
  const y1 = clamp(Math.ceil(rawBBox.y1), y0, buf.originY + buf.height);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 1 || h < 1) return null;

  const total = w * h;
  const dists = new Float32Array(total);
  const fgSamples: Array<{ d: number; r: number; g: number; b: number }> = [];

  for (let py = 0; py < h; py++) {
    const rowOff = (y0 + py - buf.originY) * buf.width;
    for (let px = 0; px < w; px++) {
      const idx = (rowOff + x0 + px) * 4;
      if (buf.data[idx + 3] < 64) continue;
      const d = rgbDist(
        buf.data[idx],
        buf.data[idx + 1],
        buf.data[idx + 2],
        knownBgRgb[0],
        knownBgRgb[1],
        knownBgRgb[2],
      );
      dists[py * w + px] = d;
      if (d > 20) {
        fgSamples.push({
          d,
          r: buf.data[idx],
          g: buf.data[idx + 1],
          b: buf.data[idx + 2],
        });
      }
    }
  }

  if (fgSamples.length === 0) return null;

  fgSamples.sort((a, b) => b.d - a.d);
  const p95Dist = fgSamples[Math.floor(fgSamples.length * 0.05)].d;
  const maxDist = Math.max(36, maxInkDistOverride ?? p95Dist, p95Dist);
  const noiseFloor = Math.min(18, maxDist * 0.2);

  // Core median ink RGB (top 25% strongest pixels)
  const coreN = Math.max(1, Math.ceil(fgSamples.length * 0.25));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let i = 0; i < coreN; i++) {
    rs.push(fgSamples[i].r);
    gs.push(fgSamples[i].g);
    bs.push(fgSamples[i].b);
  }
  const inkRgb: [number, number, number] = [
    Math.round(median(rs)),
    Math.round(median(gs)),
    Math.round(median(bs)),
  ];

  // Continuous alpha array (0..255) + binary mask for connected components
  const rawAlpha = new Uint8Array(total);
  const binMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const a = clamp((dists[i] - noiseFloor) / Math.max(1, maxDist - noiseFloor), 0, 1);
    rawAlpha[i] = Math.round(a * 255);
    if (a >= 0.22) binMask[i] = 1;
  }

  // Lightweight 4-neighbor connected-component labeling
  const labels = new Int32Array(total);
  interface CompStats {
    id: number;
    area: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }
  const comps: CompStats[] = [];
  const queue = new Int32Array(total);
  let nextLabel = 1;
  let totalBinArea = 0;

  for (let start = 0; start < total; start++) {
    if (binMask[start] !== 1 || labels[start] !== 0) continue;
    const id = nextLabel++;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    labels[start] = id;

    let area = 0;
    let minX = w;
    let maxX = -1;
    let minY = h;
    let maxY = -1;

    while (head < tail) {
      const curr = queue[head++];
      const cx = curr % w;
      const cy = Math.floor(curr / w);
      area += 1;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      if (cx > 0 && binMask[curr - 1] === 1 && labels[curr - 1] === 0) {
        labels[curr - 1] = id;
        queue[tail++] = curr - 1;
      }
      if (cx + 1 < w && binMask[curr + 1] === 1 && labels[curr + 1] === 0) {
        labels[curr + 1] = id;
        queue[tail++] = curr + 1;
      }
      if (cy > 0 && binMask[curr - w] === 1 && labels[curr - w] === 0) {
        labels[curr - w] = id;
        queue[tail++] = curr - w;
      }
      if (cy + 1 < h && binMask[curr + w] === 1 && labels[curr + w] === 0) {
        labels[curr + w] = id;
        queue[tail++] = curr + w;
      }
    }

    totalBinArea += area;
    comps.push({ id, area, minX, maxX, minY, maxY });
  }

  if (comps.length === 0) return null;

  // Identify main body component (largest area)
  let mainComp = comps[0];
  for (let i = 1; i < comps.length; i++) {
    if (comps[i].area > mainComp.area) mainComp = comps[i];
  }

  const dropLabels = new Set<number>();
  if (comps.length > 1) {
    for (const c of comps) {
      if (c.id === mainComp.id) continue;
      if (c.area >= totalBinArea * 0.12) continue;

      const touchesEdge = c.minX === 0 || c.maxX === w - 1;
      const overlapsMainHorizontally =
        c.maxX >= mainComp.minX - 1 && c.minX <= mainComp.maxX + 1;

      // Drop tiny disconnected edge slivers that don't align with main glyph body
      if (touchesEdge && !overlapsMainHorizontally) {
        dropLabels.add(c.id);
      }
    }
  }

  if (dropLabels.size > 0) {
    for (let i = 0; i < total; i++) {
      const lb = labels[i];
      if (lb !== 0 && dropLabels.has(lb)) {
        rawAlpha[i] = 0;
        // Also zero 1px AA halo around dropped sliver
        const px = i % w;
        const py = Math.floor(i / w);
        if (px > 0 && labels[i - 1] === 0) rawAlpha[i - 1] = 0;
        if (px + 1 < w && labels[i + 1] === 0) rawAlpha[i + 1] = 0;
        if (py > 0 && labels[i - w] === 0) rawAlpha[i - w] = 0;
        if (py + 1 < h && labels[i + w] === 0) rawAlpha[i + w] = 0;
      }
    }
  }

  // Trim empty border rows/columns to tight ink bounds
  let tMinX = w;
  let tMaxX = -1;
  let tMinY = h;
  let tMaxY = -1;
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      if (rawAlpha[py * w + px] > 16) {
        if (px < tMinX) tMinX = px;
        if (px > tMaxX) tMaxX = px;
        if (py < tMinY) tMinY = py;
        if (py > tMaxY) tMaxY = py;
      }
    }
  }

  if (tMaxX < tMinX || tMaxY < tMinY) return null;

  const tightW = tMaxX - tMinX + 1;
  const tightH = tMaxY - tMinY + 1;
  const trimmed = new Uint8Array(tightW * tightH);
  for (let py = 0; py < tightH; py++) {
    const srcStart = (tMinY + py) * w + tMinX;
    trimmed.set(rawAlpha.subarray(srcStart, srcStart + tightW), py * tightW);
  }

  return {
    tightBBox: {
      x0: x0 + tMinX,
      y0: y0 + tMinY,
      x1: x0 + tMaxX + 1,
      y1: y0 + tMaxY + 1,
    },
    width: tightW,
    height: tightH,
    alphaMask: trimmed,
    inkRgb,
    keptCompCount: Math.max(1, comps.length - dropLabels.size),
  };
}

/** Measure tight ink bbox of a symbol in buffer without building sprite */
export function computeTightSymbolBBoxFromBuf(
  buf: BandPixelBuffer,
  rawBBox: BBox,
  bgRgb: [number, number, number],
  maxInkDist?: number,
): BBox {
  const res = extractCleanedGlyphMask(buf, rawBBox, bgRgb, maxInkDist);
  return res ? res.tightBBox : rawBBox;
}

/**
 * Extract full TargetStyleSignature from pixel buffer + OCR line structure.
 * Computes exact non-descender baseline, letter spacing, bold weight, and serif detection.
 */
export function analyzeTargetLineStyleFromBuf(
  buf: BandPixelBuffer,
  lineBBox: BBox,
  words: OcrWordInfo[],
  symbols: OcrSymbolInfo[],
  fallbackBaselineY?: number,
): TargetStyleSignature {
  // Ignore low-confidence / garbled foreign-script words when estimating style metrics
  const trustedWords = words.filter((w) => w.confidence >= 45);
  const activeWords = trustedWords.length > 0 ? trustedWords : words;
  const trustedSyms = trustedWords.flatMap((w) => w.symbols);
  const activeSymbols = trustedSyms.length > 0 ? trustedSyms : symbols;

  const { bgRgb, inkRgb, isDarkInk } = estimateInkAndBgFromBuf(buf, lineBBox);
  const maxInkDist = Math.max(
    42,
    rgbDist(inkRgb[0], inkRgb[1], inkRgb[2], bgRgb[0], bgRgb[1], bgRgb[2]),
  );

  // Measure tight heights + true baseline from non-descender letters
  const letterHeights: number[] = [];
  const capHeights: number[] = [];
  const baseBottoms: number[] = [];

  for (const s of activeSymbols) {
    const tb = s.tightBBox;
    const sh = tb.y1 - tb.y0;
    if (sh < 3) continue;
    if (/[A-Za-z0-9]/.test(s.text)) {
      letterHeights.push(sh);
    }
    if (/[A-Z0-9bdfhklt]/.test(s.text)) {
      capHeights.push(sh);
    }
    if (/^[A-Za-z0-9]$/.test(s.text) && !/[gjpqyQ]/.test(s.text)) {
      baseBottoms.push(tb.y1);
    }
  }

  const lineHeight =
    letterHeights.length > 0
      ? median(letterHeights)
      : Math.max(8, (lineBBox.y1 - lineBBox.y0) * 0.78);
  const capHeight =
    capHeights.length > 0 ? median(capHeights) : lineHeight;
  const baselineY =
    baseBottoms.length >= 2
      ? median(baseBottoms)
      : fallbackBaselineY ?? lineBBox.y1 - lineHeight * 0.2;

  // Measure inter-character gap (within words, including tracked UI headers) & inter-word gap
  const charGaps: number[] = [];
  for (const w of activeWords) {
    for (let i = 1; i < w.symbols.length; i++) {
      const gap = w.symbols[i].tightBBox.x0 - w.symbols[i - 1].tightBBox.x1;
      if (gap >= 0.3 && gap < lineHeight * 0.9) {
        charGaps.push(gap);
      }
    }
  }
  const charGap =
    charGaps.length > 0 ? median(charGaps) : Math.max(1, lineHeight * 0.08);

  const wordGaps: number[] = [];
  for (let i = 1; i < activeWords.length; i++) {
    const wg = activeWords[i].tightBBox.x0 - activeWords[i - 1].tightBBox.x1;
    if (wg > Math.max(2, charGap * 1.35) && wg < lineHeight * 1.8) {
      wordGaps.push(wg);
    }
  }
  const wordGap =
    wordGaps.length > 0 ? median(wordGaps) : Math.max(4, lineHeight * 0.36);

  // Measure horizontal stroke thickness across middle 40% vertical slice + edge blur
  const x0 = clamp(Math.floor(lineBBox.x0), 0, buf.width);
  const x1 = clamp(Math.ceil(lineBBox.x1), x0 + 1, buf.width);
  const y0 = clamp(Math.floor(lineBBox.y0), buf.originY, buf.originY + buf.height - 1);
  const y1 = clamp(Math.ceil(lineBBox.y1), y0 + 1, buf.originY + buf.height);
  const h = y1 - y0;
  const sliceTop = Math.floor(y0 + h * 0.3);
  const sliceBot = Math.ceil(y0 + h * 0.7);

  const runWidths: number[] = [];
  const edgeWidths: number[] = [];
  const stepX = x1 - x0 > 900 ? 2 : 1;

  for (let py = sliceTop; py < sliceBot; py++) {
    const rowOff = (py - buf.originY) * buf.width;
    let run = 0;
    let transRun = 0;
    for (let px = x0; px < x1; px += stepX) {
      const idx = (rowOff + px) * 4;
      const frac =
        rgbDist(
          buf.data[idx],
          buf.data[idx + 1],
          buf.data[idx + 2],
          bgRgb[0],
          bgRgb[1],
          bgRgb[2],
        ) / maxInkDist;

      if (frac > 0.15 && frac < 0.85) {
        transRun += stepX;
      } else if (transRun > 0) {
        if (transRun <= 4) edgeWidths.push(transRun);
        transRun = 0;
      }

      if (frac >= 0.45) {
        run += stepX;
      } else if (run > 0) {
        if (run < h * 0.58) runWidths.push(run);
        run = 0;
      }
    }
    if (run > 0 && run < h * 0.58) runWidths.push(run);
  }

  const strokeWidth =
    runWidths.length > 0 ? median(runWidths) : Math.max(1.2, lineHeight * 0.095);
  const normalizedStroke = strokeWidth / Math.max(1, lineHeight);
  const isBold = normalizedStroke >= 0.11;
  const rawEdge = edgeWidths.length > 0 ? median(edgeWidths) : 1;
  const blurRadius = clamp((rawEdge - 0.8) * 0.24, 0.15, 0.75);

  // Monospace check
  let detectedFont: 'serif' | 'sans' | 'mono' = 'sans';
  if (activeSymbols.length >= 6) {
    const advs = activeSymbols.map((s) => s.advanceWidth).filter((a) => a > 0);
    const meanAdv = advs.reduce((s, v) => s + v, 0) / Math.max(1, advs.length);
    const narrowCount = advs.filter((a) => Math.abs(a - meanAdv) < meanAdv * 0.15).length;
    if (narrowCount / Math.max(1, advs.length) > 0.8) {
      detectedFont = 'mono';
    }
  }

  // Serif detection works for BOTH regular AND bold fonts (e.g. Bold Times/Georgia headings)
  let isSerif = false;
  if (detectedFont !== 'mono' && activeSymbols.length >= 3) {
    let serifHits = 0;
    let checked = 0;
    for (const s of activeSymbols) {
      if (!/[HIJMNTUVWYijlmnprtuv]/.test(s.text)) continue;
      const tb = s.tightBBox;
      const sx0 = clamp(Math.floor(tb.x0), 0, buf.width - 1);
      const sx1 = clamp(Math.ceil(tb.x1), sx0 + 1, buf.width);
      const sy0 = clamp(Math.floor(tb.y0), buf.originY, buf.originY + buf.height - 1);
      const sy1 = clamp(Math.ceil(tb.y1), sy0 + 1, buf.originY + buf.height);
      const sw = sx1 - sx0;
      const sh = sy1 - sy0;
      if (sw < 4 || sh < 7) continue;
      checked += 1;

      const midY = clamp(Math.round(sy0 + sh * 0.5), buf.originY, buf.originY + buf.height - 1);
      const botY = clamp(Math.round(sy0 + sh * 0.9), buf.originY, buf.originY + buf.height - 1);
      const topY = clamp(Math.round(sy0 + sh * 0.08), buf.originY, buf.originY + buf.height - 1);

      const countWidthAtRow = (ry: number) => {
        const rowOff = (ry - buf.originY) * buf.width;
        let cnt = 0;
        for (let px = sx0; px < sx1; px++) {
          const idx = (rowOff + px) * 4;
          if (
            rgbDist(
              buf.data[idx],
              buf.data[idx + 1],
              buf.data[idx + 2],
              bgRgb[0],
              bgRgb[1],
              bgRgb[2],
            ) >
            maxInkDist * 0.45
          ) {
            cnt += 1;
          }
        }
        return cnt;
      };

      const midW = Math.max(1, countWidthAtRow(midY));
      const botW = countWidthAtRow(botY);
      const topW = countWidthAtRow(topY);
      if (botW >= midW * 1.24 || (/[HIJMNTVWYl]/.test(s.text) && topW >= midW * 1.24)) {
        serifHits += 1;
      }
    }
    if (checked >= 2 && serifHits / checked >= 0.42) {
      isSerif = true;
      detectedFont = 'serif';
    }
  }

  return {
    inkRgb,
    bgRgb,
    isDarkInk,
    lineHeight,
    capHeight,
    baselineY,
    strokeWidth,
    normalizedStroke,
    isBold,
    isSerif,
    charGap,
    wordGap,
    blurRadius,
    detectedFont,
  };
}

/**
 * Harvest a tightly-cropped, sliver-free monochrome alpha glyph directly from
 * the already read BandPixelBuffer (zero GPU readback!).
 * Enforces strict ASCII, confidence >= 78, aspect ratio (0.12..2.2), and
 * multi-component blob rejection so foreign scripts never enter GlyphBank.
 */
export function harvestGlyphFromBuffer(
  buf: BandPixelBuffer,
  sym: OcrSymbolInfo,
  parentStyle: TargetStyleSignature,
  lineId: string,
  lineCenterY: number,
  parentCurve?: LineCurve,
): HarvestedGlyph | null {
  if (sym.confidence < 78 || !VALID_GLYPH_CHAR_RE.test(sym.text)) return null;

  const maxInkDist = Math.max(
    42,
    rgbDist(
      parentStyle.inkRgb[0],
      parentStyle.inkRgb[1],
      parentStyle.inkRgb[2],
      parentStyle.bgRgb[0],
      parentStyle.bgRgb[1],
      parentStyle.bgRgb[2],
    ),
  );
  const bg = sampleBgFromBuf(buf, sym.bbox, 2);
  const extracted = extractCleanedGlyphMask(buf, sym.bbox, bg, maxInkDist);
  if (!extracted || extracted.width < 1 || extracted.height < 1) return null;

  const aspect = extracted.width / Math.max(1, extracted.height);
  if (aspect < 0.12 || aspect > 2.2) return null;
  if (
    extracted.keptCompCount >= 4 ||
    (extracted.keptCompCount === 3 && sym.text !== '%')
  ) {
    return null;
  }

  const symCenterX = (extracted.tightBBox.x0 + extracted.tightBBox.x1) / 2;
  const localBaselineY = parentCurve
    ? parentCurve.evalY(symCenterX)
    : parentStyle.baselineY;

  return {
    char: sym.text,
    inkWidth: extracted.width,
    inkHeight: extracted.height,
    baselineOffset: extracted.tightBBox.y1 - localBaselineY,
    confidence: sym.confidence,
    alphaMask: extracted.alphaMask,
    sourceInkRgb: extracted.inkRgb,
    sourceLineHeight: parentStyle.lineHeight,
    sourceStrokeRatio: parentStyle.normalizedStroke,
    lineId,
    lineCenterY,
  };
}

/**
 * Stamp/return a re-tinted HTMLCanvasElement from a glyph's monochrome alphaMask
 * colored strictly to exact `targetInkRgb` (eliminates multi-color ransom-note artifacts).
 */
export function getTintedGlyphCanvas(
  glyph: HarvestedGlyph,
  targetInkRgb: [number, number, number],
): HTMLCanvasElement {
  const key = `${targetInkRgb[0]},${targetInkRgb[1]},${targetInkRgb[2]}`;
  if (glyph.tintedCache && glyph.tintedCache.rgbKey === key) {
    return glyph.tintedCache.canvas;
  }

  const canvas = glyph.tintedCache?.canvas ?? document.createElement('canvas');
  canvas.width = glyph.inkWidth;
  canvas.height = glyph.inkHeight;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(glyph.inkWidth, glyph.inkHeight);
    const d = img.data;
    const r = targetInkRgb[0];
    const g = targetInkRgb[1];
    const b = targetInkRgb[2];
    const len = glyph.alphaMask.length;
    for (let p = 0; p < len; p++) {
      const idx = p * 4;
      d[idx] = r;
      d[idx + 1] = g;
      d[idx + 2] = b;
      d[idx + 3] = glyph.alphaMask[p];
    }
    ctx.putImageData(img, 0, 0);
  }
  glyph.tintedCache = { rgbKey: key, canvas };
  return canvas;
}

/**
 * Clean bilinear edge-interpolated background patch renderer (called ONCE when
 * building LineRenderCache so rapid typing never re-runs background sampling!).
 */
export function buildCleanBackgroundCanvas(
  sourceCanvas: HTMLCanvasElement,
  bbox: BBox,
  knownBgRgb?: [number, number, number],
): HTMLCanvasElement {
  const cw = sourceCanvas.width;
  const ch = sourceCanvas.height;
  const x0 = Math.max(0, Math.floor(bbox.x0));
  const y0 = Math.max(0, Math.floor(bbox.y0));
  const x1 = Math.min(cw, Math.ceil(bbox.x1));
  const y1 = Math.min(ch, Math.ceil(bbox.y1));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const oCtx = outCanvas.getContext('2d');
  const sCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!oCtx || !sCtx) return outCanvas;

  // Read single strip including 3px perimeter ring outside bbox
  const pad = 3;
  const rx0 = Math.max(0, x0 - pad);
  const ry0 = Math.max(0, y0 - pad);
  const rx1 = Math.min(cw, x1 + pad);
  const ry1 = Math.min(ch, y1 + pad);
  const rw = Math.max(1, rx1 - rx0);
  const rh = Math.max(1, ry1 - ry0);
  const data = sCtx.getImageData(rx0, ry0, rw, rh).data;

  const fallbackBg = knownBgRgb ?? [255, 255, 255];

  const pxAt = (gx: number, gy: number): [number, number, number, number] => {
    const lx = clamp(gx - rx0, 0, rw - 1);
    const ly = clamp(gy - ry0, 0, rh - 1);
    const idx = (ly * rw + lx) * 4;
    return [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
  };

  const ringLums: number[] = [];
  const topEdge: Array<[number, number, number]> = new Array(w);
  const botEdge: Array<[number, number, number]> = new Array(w);
  for (let col = 0; col < w; col++) {
    const gx = x0 + col;
    const tRs: number[] = [];
    const tGs: number[] = [];
    const tBs: number[] = [];
    const bRs: number[] = [];
    const bGs: number[] = [];
    const bBs: number[] = [];
    for (let d = 1; d <= pad; d++) {
      const [tr, tg, tb, ta] = pxAt(gx, y0 - d);
      if (ta >= 128 && rgbDist(tr, tg, tb, fallbackBg[0], fallbackBg[1], fallbackBg[2]) < 48) {
        tRs.push(tr);
        tGs.push(tg);
        tBs.push(tb);
        ringLums.push(0.299 * tr + 0.587 * tg + 0.114 * tb);
      }
      const [br, bg, bb, ba] = pxAt(gx, y1 - 1 + d);
      if (ba >= 128 && rgbDist(br, bg, bb, fallbackBg[0], fallbackBg[1], fallbackBg[2]) < 48) {
        bRs.push(br);
        bGs.push(bg);
        bBs.push(bb);
        ringLums.push(0.299 * br + 0.587 * bg + 0.114 * bb);
      }
    }
    topEdge[col] =
      tRs.length > 0
        ? [Math.round(median(tRs)), Math.round(median(tGs)), Math.round(median(tBs))]
        : col > 0
          ? topEdge[col - 1]
          : fallbackBg;
    botEdge[col] =
      bRs.length > 0
        ? [Math.round(median(bRs)), Math.round(median(bGs)), Math.round(median(bBs))]
        : col > 0
          ? botEdge[col - 1]
          : fallbackBg;
  }

  const leftEdge: Array<[number, number, number]> = new Array(h);
  const rightEdge: Array<[number, number, number]> = new Array(h);
  for (let row = 0; row < h; row++) {
    const gy = y0 + row;
    const lRs: number[] = [];
    const lGs: number[] = [];
    const lBs: number[] = [];
    const rRs: number[] = [];
    const rGs: number[] = [];
    const rBs: number[] = [];
    for (let d = 1; d <= pad; d++) {
      const [lr, lg, lb, la] = pxAt(x0 - d, gy);
      if (la >= 128 && rgbDist(lr, lg, lb, fallbackBg[0], fallbackBg[1], fallbackBg[2]) < 48) {
        lRs.push(lr);
        lGs.push(lg);
        lBs.push(lb);
      }
      const [rr, rg, rb, ra] = pxAt(x1 - 1 + d, gy);
      if (ra >= 128 && rgbDist(rr, rg, rb, fallbackBg[0], fallbackBg[1], fallbackBg[2]) < 48) {
        rRs.push(rr);
        rGs.push(rg);
        rBs.push(rb);
      }
    }
    leftEdge[row] =
      lRs.length > 0
        ? [Math.round(median(lRs)), Math.round(median(lGs)), Math.round(median(lBs))]
        : row > 0
          ? leftEdge[row - 1]
          : fallbackBg;
    rightEdge[row] =
      rRs.length > 0
        ? [Math.round(median(rRs)), Math.round(median(rGs)), Math.round(median(rBs))]
        : row > 0
          ? rightEdge[row - 1]
          : fallbackBg;
  }

  let noiseStd = 0.7;
  if (ringLums.length >= 6) {
    const mean = ringLums.reduce((s, v) => s + v, 0) / ringLums.length;
    const variance =
      ringLums.reduce((s, v) => s + (v - mean) * (v - mean), 0) / ringLums.length;
    noiseStd = clamp(Math.sqrt(variance) * 0.45, 0.35, 1.8);
  }

  const outImg = oCtx.createImageData(w, h);
  const out = outImg.data;
  const maxX = Math.max(1, w - 1);
  const maxY = Math.max(1, h - 1);

  // Prioritize vertical top<->bottom samples directly per column on wide lines so gradients blend seamlessly
  const hWeight = w > h * 1.8 ? 0.14 : 0.4;
  const vWeight = 1 - hWeight;

  for (let py = 0; py < h; py++) {
    const v = py / maxY;
    const lRgb = leftEdge[py] ?? fallbackBg;
    const rRgb = rightEdge[py] ?? fallbackBg;
    for (let px = 0; px < w; px++) {
      const u = px / maxX;
      const tRgb = topEdge[px] ?? fallbackBg;
      const bRgb = botEdge[px] ?? fallbackBg;

      const vertR = tRgb[0] * (1 - v) + bRgb[0] * v;
      const vertG = tRgb[1] * (1 - v) + bRgb[1] * v;
      const vertB = tRgb[2] * (1 - v) + bRgb[2] * v;

      const horizR = lRgb[0] * (1 - u) + rRgb[0] * u;
      const horizG = lRgb[1] * (1 - u) + rRgb[1] * u;
      const horizB = lRgb[2] * (1 - u) + rRgb[2] * u;

      const seed = Math.sin((x0 + px) * 12.9898 + (y0 + py) * 78.233) * 43758.5453;
      const grain = ((seed - Math.floor(seed)) * 2 - 1) * noiseStd;

      const idx = (py * w + px) * 4;
      out[idx] = clamp(Math.round(vertR * vWeight + horizR * hWeight + grain), 0, 255);
      out[idx + 1] = clamp(Math.round(vertG * vWeight + horizG * hWeight + grain), 0, 255);
      out[idx + 2] = clamp(Math.round(vertB * vWeight + horizB * hWeight + grain), 0, 255);
      out[idx + 3] = 255;
    }
  }

  oCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * Curved-ribbon background reconstruction: for each column `x`, samples clean
 * paper immediately above `topY(x)` and below `botY(x)` and paints ONLY inside
 * the curved text ribbon (`alpha = 0` outside so tilted neighbor lines stay untouched).
 */
export function buildCurvedRibbonEraseCanvas(params: {
  sourceCanvas: HTMLCanvasElement;
  originX: number;
  originY: number;
  stripWidth: number;
  stripHeight: number;
  curve: LineCurve;
  knownBgRgb?: [number, number, number];
}): HTMLCanvasElement {
  const {
    sourceCanvas,
    originX,
    originY,
    stripWidth,
    stripHeight,
    curve,
    knownBgRgb,
  } = params;
  const cw = sourceCanvas.width;
  const ch = sourceCanvas.height;
  const w = Math.max(1, stripWidth);
  const h = Math.max(1, stripHeight);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const oCtx = outCanvas.getContext('2d');
  const sCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!oCtx || !sCtx) return outCanvas;

  const padSample = 4;
  const ribbonPadTop = Math.max(3, Math.round(curve.lineHeight * 0.16));
  const ribbonPadBot = Math.max(3, Math.round(curve.lineHeight * 0.18));

  const rx0 = Math.max(0, originX - 2);
  const ry0 = Math.max(0, originY - padSample - 2);
  const rx1 = Math.min(cw, originX + w + 2);
  const ry1 = Math.min(ch, originY + h + padSample + 2);
  const rw = Math.max(1, rx1 - rx0);
  const rh = Math.max(1, ry1 - ry0);
  const data = sCtx.getImageData(rx0, ry0, rw, rh).data;
  const fallbackBg = knownBgRgb ?? [255, 255, 255];

  const pxAt = (gx: number, gy: number): [number, number, number, number] => {
    const lx = clamp(Math.round(gx) - rx0, 0, rw - 1);
    const ly = clamp(Math.round(gy) - ry0, 0, rh - 1);
    const idx = (ly * rw + lx) * 4;
    return [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
  };

  const outImg = oCtx.createImageData(w, h);
  const out = outImg.data;
  const ringLums: number[] = [];
  const topEdges: Array<[number, number, number]> = new Array(w);
  const botEdges: Array<[number, number, number]> = new Array(w);
  const topYs = new Float32Array(w);
  const botYs = new Float32Array(w);

  for (let col = 0; col < w; col++) {
    const gx = originX + col;
    const baseY = curve.evalY(gx);
    const topY = baseY - curve.ascent - ribbonPadTop;
    const botY = baseY + curve.descent + ribbonPadBot;
    topYs[col] = topY;
    botYs[col] = botY;

    const tRs: number[] = [];
    const tGs: number[] = [];
    const tBs: number[] = [];
    const bRs: number[] = [];
    const bGs: number[] = [];
    const bBs: number[] = [];

    const topSampleBase = Math.floor(topY);
    const botSampleBase = Math.ceil(botY);
    for (let d = 1; d <= padSample; d++) {
      const [tr, tg, tb, ta] = pxAt(gx, topSampleBase - d);
      if (ta >= 128 && rgbDist(tr, tg, tb, fallbackBg[0], fallbackBg[1], fallbackBg[2]) < 52) {
        tRs.push(tr);
        tGs.push(tg);
        tBs.push(tb);
        ringLums.push(0.299 * tr + 0.587 * tg + 0.114 * tb);
      }
      const [br, bg, bb, ba] = pxAt(gx, botSampleBase + d);
      if (ba >= 128 && rgbDist(br, bg, bb, fallbackBg[0], fallbackBg[1], fallbackBg[2]) < 52) {
        bRs.push(br);
        bGs.push(bg);
        bBs.push(bb);
        ringLums.push(0.299 * br + 0.587 * bg + 0.114 * bb);
      }
    }

    topEdges[col] =
      tRs.length > 0
        ? [Math.round(median(tRs)), Math.round(median(tGs)), Math.round(median(tBs))]
        : col > 0
          ? topEdges[col - 1]
          : fallbackBg;
    botEdges[col] =
      bRs.length > 0
        ? [Math.round(median(bRs)), Math.round(median(bGs)), Math.round(median(bBs))]
        : col > 0
          ? botEdges[col - 1]
          : fallbackBg;
  }

  let noiseStd = 0.7;
  if (ringLums.length >= 6) {
    const mean = ringLums.reduce((s, v) => s + v, 0) / ringLums.length;
    const variance =
      ringLums.reduce((s, v) => s + (v - mean) * (v - mean), 0) / ringLums.length;
    noiseStd = clamp(Math.sqrt(variance) * 0.45, 0.35, 1.8);
  }

  for (let col = 0; col < w; col++) {
    const gx = originX + col;
    const topY = topYs[col];
    const botY = botYs[col];
    const spanY = Math.max(1, botY - topY);
    const tRgb = topEdges[col];
    const bRgb = botEdges[col];

    const localTop = clamp(Math.floor(topY - originY), 0, h - 1);
    const localBot = clamp(Math.ceil(botY - originY), localTop, h - 1);

    for (let py = localTop; py <= localBot; py++) {
      const gy = originY + py;
      const v = clamp((gy - topY) / spanY, 0, 1);

      const distEdge = Math.min(gy - topY, botY - gy);
      const alpha =
        distEdge < 0
          ? clamp(Math.round((1 + distEdge) * 255), 0, 255)
          : distEdge < 0.7
            ? clamp(Math.round(205 + (distEdge / 0.7) * 50), 180, 255)
            : 255;

      const seed = Math.sin(gx * 12.9898 + gy * 78.233) * 43758.5453;
      const grain = ((seed - Math.floor(seed)) * 2 - 1) * noiseStd;

      const idx = (py * w + col) * 4;
      out[idx] = clamp(Math.round(tRgb[0] * (1 - v) + bRgb[0] * v + grain), 0, 255);
      out[idx + 1] = clamp(Math.round(tRgb[1] * (1 - v) + bRgb[1] * v + grain), 0, 255);
      out[idx + 2] = clamp(Math.round(tRgb[2] * (1 - v) + bRgb[2] * v + grain), 0, 255);
      out[idx + 3] = alpha;
    }
  }

  oCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

/**
 * Character-level prefix and suffix preservation (no snapping mid-word backward!).
 * Example: "International" -> "Interheloo" preserves exact "Inter" (`prefixLen = 5`).
 */
export function computeCharDiffWindow(
  originalText: string,
  editedText: string,
): {
  prefixLen: number;
  origSuffixStart: number;
  editSuffixStart: number;
} {
  let p = 0;
  const minLen = Math.min(originalText.length, editedText.length);
  while (p < minLen && originalText[p] === editedText[p]) {
    p += 1;
  }

  let s = 0;
  while (
    s < originalText.length - p &&
    s < editedText.length - p &&
    originalText[originalText.length - 1 - s] ===
      editedText[editedText.length - 1 - s]
  ) {
    s += 1;
  }

  return {
    prefixLen: p,
    origSuffixStart: Math.max(p, originalText.length - s),
    editSuffixStart: Math.max(p, editedText.length - s),
  };
}

const capRatioCache = new Map<string, number>();

function measureFontCapHeightRatio(cssFont: string, weight: number): number {
  const key = `${weight}|${cssFont}`;
  const cached = capRatioCache.get(key);
  if (cached !== undefined) return cached;

  const c = document.createElement('canvas');
  c.width = 160;
  c.height = 160;
  const ctx = c.getContext('2d');
  if (!ctx) return 0.71;
  ctx.font = `${weight} 100px ${cssFont}`;
  ctx.textBaseline = 'alphabetic';
  const m = ctx.measureText('H');
  const measured =
    Number.isFinite(m.actualBoundingBoxAscent) && m.actualBoundingBoxAscent > 10
      ? (m.actualBoundingBoxAscent + Math.max(0, m.actualBoundingBoxDescent)) / 100
      : 0.71;
  c.width = 0;
  c.height = 0;
  capRatioCache.set(key, measured);
  return measured;
}

/**
 * Render an optically calibrated fallback character trimmed to its tight ink
 * bounds and aligned identically to HarvestedGlyph (`baselineOffset` relative to baseline).
 */
export function renderCalibratedFallbackGlyph(opts: {
  char: string;
  capHeightPx: number;
  inkRgb: [number, number, number];
  isBold: boolean;
  strokeWidth: number;
  blurRadius: number;
  fontChoice: 'serif' | 'sans' | 'mono';
}): {
  canvas: HTMLCanvasElement;
  inkWidth: number;
  inkHeight: number;
  baselineOffset: number;
} {
  const { char, capHeightPx, inkRgb, isBold, strokeWidth, blurRadius, fontChoice } = opts;
  const weight =
    isBold || strokeWidth / Math.max(1, capHeightPx) >= 0.11 ? 700 : 400;

  const cssFont =
    fontChoice === 'serif'
      ? 'Georgia, "Times New Roman", "Noto Sans Devanagari", "Nirmala UI", serif'
      : fontChoice === 'mono'
        ? '"JetBrains Mono", "Courier New", "Noto Sans Devanagari", "Nirmala UI", monospace'
        : 'Inter, Helvetica, Arial, "Noto Sans Devanagari", "Kohinoor Devanagari", "Nirmala UI", sans-serif';

  const capRatio = measureFontCapHeightRatio(cssFont, weight);
  const fontSize = Math.max(8, capHeightPx / Math.max(0.5, capRatio));

  const pad = Math.ceil(Math.max(4, blurRadius * 3));
  const canvas = document.createElement('canvas');
  const mctx = canvas.getContext('2d', { willReadFrequently: true })!;
  mctx.font = `${weight} ${fontSize}px ${cssFont}`;
  const metrics = mctx.measureText(char);
  const rawW = Math.max(fontSize * 0.25, metrics.width);

  const cw = Math.max(8, Math.ceil(rawW + pad * 2));
  const ch = Math.max(8, Math.ceil(fontSize * 1.65 + pad * 2));
  canvas.width = cw;
  canvas.height = ch;

  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.font = `${weight} ${fontSize}px ${cssFont}`;
  ctx.fillStyle = `rgb(${inkRgb[0]}, ${inkRgb[1]}, ${inkRgb[2]})`;
  ctx.textBaseline = 'alphabetic';
  if (blurRadius > 0.05) {
    ctx.filter = `blur(${blurRadius.toFixed(2)}px)`;
  }
  const drawBaselineY = Math.round(fontSize * 1.05 + pad);
  ctx.fillText(char, pad, drawBaselineY);
  ctx.filter = 'none';

  // Trim to tight ink bounds so spacing uses exact inkWidth + targetCharGap
  const data = ctx.getImageData(0, 0, cw, ch).data;
  let tMinX = cw;
  let tMaxX = -1;
  let tMinY = ch;
  let tMaxY = -1;
  for (let py = 0; py < ch; py++) {
    for (let px = 0; px < cw; px++) {
      if (data[(py * cw + px) * 4 + 3] > 16) {
        if (px < tMinX) tMinX = px;
        if (px > tMaxX) tMaxX = px;
        if (py < tMinY) tMinY = py;
        if (py > tMaxY) tMaxY = py;
      }
    }
  }

  if (tMaxX < tMinX || tMaxY < tMinY) {
    return {
      canvas,
      inkWidth: Math.max(2, Math.round(rawW)),
      inkHeight: Math.max(2, Math.round(capHeightPx)),
      baselineOffset: 0,
    };
  }

  const inkWidth = tMaxX - tMinX + 1;
  const inkHeight = tMaxY - tMinY + 1;
  const baselineOffset = tMaxY + 1 - drawBaselineY;

  const cropped = document.createElement('canvas');
  cropped.width = inkWidth;
  cropped.height = inkHeight;
  cropped
    .getContext('2d')!
    .drawImage(canvas, tMinX, tMinY, inkWidth, inkHeight, 0, 0, inkWidth, inkHeight);

  canvas.width = 0;
  canvas.height = 0;

  return { canvas: cropped, inkWidth, inkHeight, baselineOffset };
}
