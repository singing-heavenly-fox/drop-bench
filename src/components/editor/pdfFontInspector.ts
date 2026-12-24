/* ------------------------------------------------------------------
   pdfFontInspector — 4-Tier PDF Font Weight, Style, and Color Detector.

   Tier 1: Raw PDF Font Dictionary + SFNT OS/2 table via DataView
   Tier 2: pdf.js page.commonObjs + getOperatorList() (textRenderingMode)
   Tier 3: Rendered canvas stroke-thickness fallback (catches opaque subsets)
   Tier 4: Perimeter median Cover + Top-20% Euclidean distance Ink sampler
   ------------------------------------------------------------------ */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  decodePDFRawStream,
} from 'pdf-lib';
import { hexToRgb01 } from './pdfEdits';
import { normalizeFontKey, stripSubsetPrefix } from './pdfFonts';

export interface PdfDictFontInfo {
  key: string;
  baseFont: string;
  isBold: boolean;
  fontWeight: number;
  isItalic: boolean;
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  const hex = (n: number) => clamp(n).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`.toUpperCase();
}

function medianSorted(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function medianRgb(rs: number[], gs: number[], bs: number[]): string {
  if (rs.length === 0) return '#FFFFFF';
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  return rgbToHex(medianSorted(rs), medianSorted(gs), medianSorted(bs));
}

function euclideanDist(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Parse SFNT table directory via DataView to read OS/2 `usWeightClass` (offset 4)
 * and `fsSelection` (offset 62) from an embedded TrueType /FontFile2 stream.
 */
function parseSfntOs2(
  bytes: Uint8Array,
): { usWeightClass: number; fsSelection: number } | null {
  if (bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(4, false);
  if (numTables === 0 || 12 + numTables * 16 > bytes.length) return null;

  for (let i = 0; i < numTables; i++) {
    const recOffset = 12 + i * 16;
    const tag = String.fromCharCode(
      bytes[recOffset],
      bytes[recOffset + 1],
      bytes[recOffset + 2],
      bytes[recOffset + 3],
    );
    if (tag === 'OS/2') {
      const tableOffset = view.getUint32(recOffset + 8, false);
      const tableLength = view.getUint32(recOffset + 12, false);
      if (tableOffset + 64 <= bytes.length && tableLength >= 64) {
        const usWeightClass = view.getUint16(tableOffset + 4, false);
        const fsSelection = view.getUint16(tableOffset + 62, false);
        return { usWeightClass, fsSelection };
      }
      return null;
    }
  }
  return null;
}

/**
 * Tier 1: Inspect raw PDF /Resources -> /Font dictionaries and embedded /FontFile2
 * SFNT OS/2 tables for the target page via pdf-lib.
 */
export async function inspectPdfPageFontDicts(
  pdfBytes: Uint8Array,
  pageIndex: number,
): Promise<{
  fonts: Record<string, PdfDictFontInfo>;
  encrypted: boolean;
  inspectorError: string | null;
}> {
  const result: Record<string, PdfDictFontInfo> = {};
  let encrypted = false;
  let inspectorError: string | null = null;

  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    encrypted = doc.isEncrypted;
    if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
      return { fonts: result, encrypted, inspectorError };
    }

    const context = doc.context;
    const page = doc.getPage(pageIndex);
    const resources = page.node.lookupMaybe(PDFName.of('Resources'), PDFDict);
    if (!resources) return { fonts: result, encrypted, inspectorError };
    const fontMap = resources.lookupMaybe(PDFName.of('Font'), PDFDict);
    if (!fontMap) return { fonts: result, encrypted, inspectorError };

    for (const [, ref] of fontMap.entries()) {
      try {
        const fontDict = context.lookupMaybe(ref, PDFDict);
        if (!fontDict) continue;

        const baseFontObj = fontDict.lookup(PDFName.of('BaseFont'));
        const rawBaseFont = baseFontObj
          ? baseFontObj.toString().replace(/^\//, '')
          : '';
        if (!rawBaseFont) continue;

        const cleanName = stripSubsetPrefix(rawBaseFont);
        const key = normalizeFontKey(rawBaseFont);

        let descriptor = fontDict.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
        if (!descriptor) {
          const descendants = fontDict.lookupMaybe(
            PDFName.of('DescendantFonts'),
            PDFArray,
          );
          if (descendants && descendants.size() > 0) {
            const firstDesc = context.lookupMaybe(descendants.get(0), PDFDict);
            if (firstDesc) {
              descriptor = firstDesc.lookupMaybe(
                PDFName.of('FontDescriptor'),
                PDFDict,
              );
            }
          }
        }

        let isBold = false;
        let isItalic = false;
        let fontWeight = 400;

        if (descriptor) {
          try {
            const weightObj = descriptor.lookup(PDFName.of('FontWeight'));
            if (weightObj instanceof PDFNumber) {
              const w = weightObj.asNumber();
              if (w > 0) fontWeight = w;
              if (w >= 600) isBold = true;
            }

            const stemVObj = descriptor.lookup(PDFName.of('StemV'));
            if (stemVObj instanceof PDFNumber && stemVObj.asNumber() >= 105) {
              isBold = true;
              if (fontWeight < 600) fontWeight = 700;
            }

            const italicAngleObj = descriptor.lookup(PDFName.of('ItalicAngle'));
            if (italicAngleObj instanceof PDFNumber && italicAngleObj.asNumber() !== 0) {
              isItalic = true;
            }

            const flagsObj = descriptor.lookup(PDFName.of('Flags'));
            if (flagsObj instanceof PDFNumber) {
              const flags = flagsObj.asNumber();
              if ((flags & 64) !== 0) isItalic = true;
              if ((flags & 262144) !== 0) {
                isBold = true;
                if (fontWeight < 600) fontWeight = 700;
              }
            }

            // Embedded TrueType /FontFile2 OS/2 table check (skip Type1 /FontFile & CFF /FontFile3)
            const rawStreamObj = descriptor.lookup(PDFName.of('FontFile2'));
            if (rawStreamObj instanceof PDFRawStream) {
              try {
                const ttfBytes = decodePDFRawStream(rawStreamObj).decode();
                const os2 = parseSfntOs2(ttfBytes);
                if (os2) {
                  if (os2.usWeightClass >= 100 && os2.usWeightClass <= 1000) {
                    fontWeight = os2.usWeightClass;
                  }
                  if (os2.usWeightClass >= 600 || (os2.fsSelection & 0x20) !== 0) {
                    isBold = true;
                    if (fontWeight < 600) fontWeight = 700;
                  }
                  if ((os2.fsSelection & 0x01) !== 0) {
                    isItalic = true;
                  }
                }
              } catch {
                // Skip malformed subset / non-TTF stream gracefully
              }
            }
          } catch {
            // Skip unreadable FontDescriptor fields gracefully
          }
        }

        const lower = cleanName.toLowerCase();
        if (
          !isBold &&
          (lower.includes('bold') ||
            lower.includes('semibold') ||
            lower.includes('demi') ||
            lower.includes('black') ||
            lower.includes('heavy'))
        ) {
          isBold = true;
          fontWeight = 700;
        }
        if (!isItalic && (lower.includes('italic') || lower.includes('oblique'))) {
          isItalic = true;
        }

        result[key] = {
          key,
          baseFont: cleanName,
          isBold,
          fontWeight,
          isItalic,
        };
      } catch {
        // Never let a single malformed font entry abort inspection of the remaining fonts
      }
    }
  } catch (err) {
    inspectorError = (err as Error).message || 'Font inspection failed';
  }

  return { fonts: result, encrypted, inspectorError };
}

/** Match a pdfjs font name against Tier 1 PDF dictionary results */
export function lookupDictFontInfo(
  dicts: Record<string, PdfDictFontInfo>,
  rawFontName?: string,
  pdfFontId?: string,
): PdfDictFontInfo | null {
  const candidates = [rawFontName, pdfFontId].filter(
    (s): s is string => Boolean(s && s.trim()),
  );
  for (const cand of candidates) {
    const k = normalizeFontKey(cand);
    if (dicts[k]) return dicts[k];
  }
  for (const cand of candidates) {
    const k = normalizeFontKey(cand);
    if (k.length < 4) continue;
    for (const entry of Object.values(dicts)) {
      if (entry.key.includes(k) || k.includes(entry.key)) {
        return entry;
      }
    }
  }
  return null;
}

/**
 * Tier 4A: Sample Cover (background) color from the 2px perimeter immediately
 * outside the text bounding box using channel-wise median RGB.
 */
export function sampleCoverPerimeterHex(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
): string {
  const ctx = canvas.getContext('2d');
  if (!ctx) return '#FFFFFF';

  const maxX = canvas.width - 1;
  const maxY = canvas.height - 1;
  const left = Math.max(0, Math.floor(x) - 2);
  const right = Math.min(maxX, Math.ceil(x + w) + 2);
  const top = Math.max(0, Math.floor(y) - 2);
  const bottom = Math.min(maxY, Math.ceil(y + h) + 2);

  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];

  const sampleSpan = (sx: number, sy: number, sw: number, sh: number) => {
    if (sw <= 0 || sh <= 0) return;
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    const step = Math.max(1, Math.floor((sw * sh) / 120));
    for (let i = 0; i < data.length; i += 4 * step) {
      if (data[i + 3] < 128) continue;
      rs.push(data[i]);
      gs.push(data[i + 1]);
      bs.push(data[i + 2]);
    }
  };

  // Top & bottom 2px strips, plus left & right 2px strips
  sampleSpan(left, top, right - left + 1, Math.min(2, bottom - top + 1));
  sampleSpan(left, Math.max(top, bottom - 1), right - left + 1, 2);
  sampleSpan(left, top, Math.min(2, right - left + 1), bottom - top + 1);
  sampleSpan(Math.max(left, right - 1), top, 2, bottom - top + 1);

  return medianRgb(rs, gs, bs);
}

/**
 * Tier 4B: Sample Ink (foreground) color from the top 20% pixels inside the
 * bounding box with the largest Euclidean RGB distance from `coverHex` (taking
 * their median RGB). Never assumes ink is darker than background — works
 * identically for white/amber text on dark green headers or dark text on white.
 */
export function sampleInkTop20Hex(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
  coverHex: string,
): string {
  const ctx = canvas.getContext('2d');
  if (!ctx) return '#111111';

  const sx = Math.max(0, Math.floor(x));
  const sy = Math.max(0, Math.floor(y));
  const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil(w)));
  const sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil(h)));

  const [cr, cg, cb] = hexToRgb01(coverHex).map((v) => Math.round(v * 255));
  const data = ctx.getImageData(sx, sy, sw, sh).data;
  const step = Math.max(1, Math.floor(Math.sqrt((sw * sh) / 2400)));

  const pixels: Array<{ dist: number; r: number; g: number; b: number }> = [];
  for (let py = 0; py < sh; py += step) {
    for (let px = 0; px < sw; px += step) {
      const i = (py * sw + px) * 4;
      if (data[i + 3] < 160) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const dist = euclideanDist(r, g, b, cr, cg, cb);
      if (dist > 35) {
        pixels.push({ dist, r, g, b });
      }
    }
  }

  if (pixels.length === 0) {
    const lum = 0.299 * cr + 0.587 * cg + 0.114 * cb;
    return lum < 130 ? '#F4F4F5' : '#111111';
  }

  pixels.sort((a, b) => b.dist - a.dist);
  const topCount = Math.max(1, Math.ceil(pixels.length * 0.2));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let i = 0; i < topCount; i++) {
    rs.push(pixels[i].r);
    gs.push(pixels[i].g);
    bs.push(pixels[i].b);
  }

  return medianRgb(rs, gs, bs);
}

/**
 * Tier 3: Measure median horizontal continuous foreground pixel run-length
 * (stroke thickness in px) across the middle 60% vertical slice of a text bbox.
 */
export function measureCanvasStrokeWidthPx(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
  coverHex: string,
): number {
  const ctx = canvas.getContext('2d');
  if (!ctx || w < 4 || h < 4) return 0;

  const sx = Math.max(0, Math.floor(x));
  const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil(w)));
  // Middle 60% vertical slice
  const sliceTop = Math.max(0, Math.floor(y + h * 0.2));
  const sliceBot = Math.min(canvas.height - 1, Math.ceil(y + h * 0.8));
  const sh = Math.max(1, sliceBot - sliceTop + 1);

  const [cr, cg, cb] = hexToRgb01(coverHex).map((v) => Math.round(v * 255));
  const data = ctx.getImageData(sx, sliceTop, sw, sh).data;
  const runLengths: number[] = [];

  for (let py = 0; py < sh; py++) {
    let currentRun = 0;
    for (let px = 0; px < sw; px++) {
      const i = (py * sw + px) * 4;
      const dist = euclideanDist(data[i], data[i + 1], data[i + 2], cr, cg, cb);
      if (data[i + 3] >= 140 && dist > 45) {
        currentRun += 1;
      } else if (currentRun > 0) {
        // Ignore overly wide solid blocks (like underscores or filled boxes)
        if (currentRun < h * 0.55) {
          runLengths.push(currentRun);
        }
        currentRun = 0;
      }
    }
    if (currentRun > 0 && currentRun < h * 0.55) {
      runLengths.push(currentRun);
    }
  }

  if (runLengths.length === 0) return 0;
  runLengths.sort((a, b) => a - b);
  return medianSorted(runLengths);
}
