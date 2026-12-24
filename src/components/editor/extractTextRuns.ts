/* ------------------------------------------------------------------
   extractTextRuns — Extracts true per-run style metadata (TextRun)
   grouped into visual lines (TextLine) using the 4-Tier Detector:
     1. Raw PDF Font Dictionary + SFNT OS/2 table (pdf-lib)
     2. pdf.js page.commonObjs + getOperatorList() (textRenderingMode)
     3. Rendered canvas pixel stroke-thickness fallback
     4. Perimeter median Cover + Top-20% Euclidean distance Ink sampler
   ------------------------------------------------------------------ */

import type { PDFPageProxy } from 'pdfjs-dist/types/src/display/api';
import {
  cssFontFamily,
  guessFontBold,
  guessFontFamily,
  guessFontItalic,
  hexToRgb01,
} from './pdfEdits';

const fallbackMeasureCanvas =
  typeof document !== 'undefined' ? document.createElement('canvas') : null;

function measureFallbackTextWidthPt(
  str: string,
  fontSize: number,
  family: PdfFontFamily,
  bold: boolean,
  italic: boolean,
): number {
  const ctx = fallbackMeasureCanvas?.getContext('2d');
  if (!ctx) return Math.max(fontSize * 0.6, str.length * fontSize * 0.52);
  ctx.font = `${italic ? 'italic ' : ''}${bold ? 700 : 400} ${fontSize}px ${cssFontFamily(family)}`;
  return Math.max(fontSize * 0.5, ctx.measureText(str).width);
}
import type { PdfFontFamily } from './pdfEdits';
import {
  inspectPdfPageFontDicts,
  lookupDictFontInfo,
  measureCanvasStrokeWidthPx,
  sampleCoverPerimeterHex,
  sampleInkTop20Hex,
} from './pdfFontInspector';
import { stripSubsetPrefix } from './pdfFonts';

export interface RgbColor {
  r: number; // 0..255
  g: number; // 0..255
  b: number; // 0..255
  hex: string; // #RRGGBB
}

export interface TextRun {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  pdfFontId: string;     // pdf.js internal fontName (e.g. "g_d0_f1")
  rawFontName: string;   // cleaned real name with 6-char subset prefix stripped (e.g. "Inter-Bold")
  loadedCssFont: string; // pdf.js loaded @font-face name if available
  fontCategory: 'sans' | 'serif' | 'mono';
  isBold: boolean;
  fontWeight: number;    // 400 | 500 | 600 | 700
  isItalic: boolean;
  color: RgbColor;
  bgColor: RgbColor;
  // Normalized coordinates (0..1 relative to scale-1 viewport, origin top-left)
  nx: number;
  ny: number;
  nw: number;
  nh: number;
  baselineNy: number;
}

export interface TextLine {
  id: string;
  baselineNy: number;
  y: number;
  height: number;
  runs: TextRun[];
}

export function fontCategoryToFamily(cat: 'sans' | 'serif' | 'mono'): PdfFontFamily {
  if (cat === 'serif') return 'times';
  if (cat === 'mono') return 'courier';
  return 'helvetica';
}

export function familyToFontCategory(fam: PdfFontFamily): 'sans' | 'serif' | 'mono' {
  if (fam === 'times') return 'serif';
  if (fam === 'courier') return 'mono';
  return 'sans';
}

function hexToRgbColor(hex: string): RgbColor {
  const [r01, g01, b01] = hexToRgb01(hex);
  const r = Math.round(r01 * 255);
  const g = Math.round(g01 * 255);
  const b = Math.round(b01 * 255);
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return { r, g, b, hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase() };
}

function colorDistance(a: RgbColor, b: RgbColor): number {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
}

/** Parse pdfjs operator color argument across v3–v6 formats */
function parseOpRgb(args: unknown[]): RgbColor | null {
  if (!args || args.length === 0) return null;

  if (typeof args[0] === 'string' && args[0].startsWith('#')) {
    return hexToRgbColor(args[0]);
  }

  const first = args[0] as ArrayLike<number> | undefined;
  if (first && typeof first !== 'number' && typeof first !== 'string' && first.length >= 3) {
    const scale = first[0] <= 1 && first[1] <= 1 && first[2] <= 1 ? 255 : 1;
    const toHex = (n: number) =>
      Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    const r = Math.round(first[0] * scale);
    const g = Math.round(first[1] * scale);
    const b = Math.round(first[2] * scale);
    return { r, g, b, hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase() };
  }

  if (
    args.length >= 3 &&
    typeof args[0] === 'number' &&
    typeof args[1] === 'number' &&
    typeof args[2] === 'number'
  ) {
    const scale = args[0] <= 1 && args[1] <= 1 && args[2] <= 1 ? 255 : 1;
    const toHex = (n: number) =>
      Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    const r = Math.round(args[0] * scale);
    const g = Math.round(args[1] * scale);
    const b = Math.round(args[2] * scale);
    return { r, g, b, hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase() };
  }

  return null;
}

function parseOpGray(args: unknown[]): RgbColor | null {
  const val = args?.[0];
  if (typeof val !== 'number') return null;
  const g = Math.round(val <= 1 ? val * 255 : val);
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return { r: g, g, b: g, hex: `#${toHex(g)}${toHex(g)}${toHex(g)}`.toUpperCase() };
}

function parseOpCmyk(args: unknown[]): RgbColor | null {
  if (!args || args.length < 4) return null;
  const c = Number(args[0]);
  const m = Number(args[1]);
  const y = Number(args[2]);
  const k = Number(args[3]);
  if ([c, m, y, k].some((n) => Number.isNaN(n))) return null;
  const r = Math.round(255 * (1 - c) * (1 - k));
  const g = Math.round(255 * (1 - m) * (1 - k));
  const b = Math.round(255 * (1 - y) * (1 - k));
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return { r, g, b, hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase() };
}

interface DrawState {
  fill: RgbColor;
  fontId: string;
  fontSize: number;
  textRenderingMode: number;
}

/**
 * Tier 2 operator-list scanner: recovers fill RGB color and synthetic bold
 * (`setTextRenderingMode === 2`, Fill+Stroke) per text draw op.
 */
async function extractDrawSequence(
  page: PDFPageProxy,
  OPS: typeof import('pdfjs-dist')['OPS'],
): Promise<{
  sequence: Array<{ fontId: string; color: RgbColor; syntheticBold: boolean }>;
  imageOpCount: number;
}> {
  const sequence: Array<{ fontId: string; color: RgbColor; syntheticBold: boolean }> = [];
  let imageOpCount = 0;
  try {
    const opList = await page.getOperatorList();
    const stack: DrawState[] = [];
    let state: DrawState = {
      fill: { r: 0, g: 0, b: 0, hex: '#000000' },
      fontId: '',
      fontSize: 12,
      textRenderingMode: 0,
    };

    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i] as unknown[];

      if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject ||
        fn === OPS.paintImageMaskXObject
      ) {
        imageOpCount += 1;
      } else if (fn === OPS.save) {
        stack.push({ ...state, fill: { ...state.fill } });
      } else if (fn === OPS.restore) {
        const popped = stack.pop();
        if (popped) state = popped;
      } else if (fn === OPS.setFont && args?.length >= 2) {
        state.fontId = String(args[0] ?? '');
        state.fontSize = Number(args[1]) || state.fontSize;
      } else if (fn === OPS.setTextRenderingMode && args?.length >= 1) {
        state.textRenderingMode = Number(args[0]) || 0;
      } else if (fn === OPS.setFillRGBColor) {
        const parsed = parseOpRgb(args);
        if (parsed) state.fill = parsed;
      } else if (fn === OPS.setFillGray) {
        const parsed = parseOpGray(args);
        if (parsed) state.fill = parsed;
      } else if (fn === OPS.setFillCMYKColor) {
        const parsed = parseOpCmyk(args);
        if (parsed) state.fill = parsed;
      } else if (
        fn === OPS.showText ||
        fn === OPS.showSpacedText ||
        fn === OPS.nextLineShowText ||
        fn === OPS.nextLineSetSpacingShowText
      ) {
        sequence.push({
          fontId: state.fontId,
          color: { ...state.fill },
          syntheticBold: state.textRenderingMode === 2,
        });
      }
    }
  } catch {
    // Graceful fallback to Tier 3 & Tier 4
  }
  return { sequence, imageOpCount };
}

function isFontLoadedInBrowser(familyName: string): boolean {
  if (!familyName || typeof document === 'undefined' || !('fonts' in document)) {
    return false;
  }
  for (const face of document.fonts) {
    if (face.status === 'loaded' && face.family.replace(/['"]/g, '') === familyName) {
      return true;
    }
  }
  return false;
}

function hasVerticalBorderBetween(
  canvas: HTMLCanvasElement | null,
  left: TextRun,
  right: TextRun,
): boolean {
  if (!canvas || canvas.width < 10 || canvas.height < 10) return false;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  const x1 = Math.max(0, Math.round((left.nx + left.nw) * canvas.width) + 1);
  const x2 = Math.min(canvas.width - 1, Math.round(right.nx * canvas.width) - 1);
  if (x2 - x1 < 2) return false;

  const midY = Math.round(((left.ny + right.ny) / 2 + left.nh / 2) * canvas.height);
  const halfH = Math.max(12, Math.round(left.nh * canvas.height * 1.2));
  const y1 = Math.max(0, midY - halfH);
  const y2 = Math.min(canvas.height - 1, midY + halfH);
  const spanH = y2 - y1 + 1;
  if (spanH < 10) return false;

  const w = x2 - x1 + 1;
  const data = ctx.getImageData(x1, y1, w, spanH).data;
  const bgR = data[0];
  const bgG = data[1];
  const bgB = data[2];

  for (let dx = 0; dx < w; dx++) {
    let hits = 0;
    for (let dy = 0; dy < spanH; dy++) {
      const i = (dy * w + dx) * 4;
      const diff =
        Math.abs(data[i] - bgR) +
        Math.abs(data[i + 1] - bgG) +
        Math.abs(data[i + 2] - bgB);
      if (diff >= 24) hits += 1;
    }
    if (hits / spanH >= 0.72) return true;
  }
  return false;
}

function hasHorizontalBorderBetween(
  canvas: HTMLCanvasElement | null,
  top: TextRun,
  bottom: TextRun,
): boolean {
  if (!canvas || canvas.width < 10 || canvas.height < 10) return false;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  const y1 = Math.max(0, Math.round((top.ny + top.nh) * canvas.height) + 1);
  const y2 = Math.min(canvas.height - 1, Math.round(bottom.ny * canvas.height) - 1);
  if (y2 - y1 < 1) return false;

  const x1 = Math.max(0, Math.round(Math.min(top.nx, bottom.nx) * canvas.width));
  const x2 = Math.min(
    canvas.width - 1,
    Math.round(Math.max(top.nx + top.nw, bottom.nx + bottom.nw) * canvas.width),
  );
  const spanW = x2 - x1 + 1;
  if (spanW < 12) return false;

  const h = y2 - y1 + 1;
  const data = ctx.getImageData(x1, y1, spanW, h).data;
  const bgR = data[0];
  const bgG = data[1];
  const bgB = data[2];

  for (let dy = 0; dy < h; dy++) {
    let hits = 0;
    for (let dx = 0; dx < spanW; dx++) {
      const i = (dy * spanW + dx) * 4;
      const diff =
        Math.abs(data[i] - bgR) +
        Math.abs(data[i + 1] - bgG) +
        Math.abs(data[i + 2] - bgB);
      if (diff >= 24) hits += 1;
    }
    if (hits / spanW >= 0.75) return true;
  }
  return false;
}

/**
 * Extract true styled `TextRun` objects grouped into `TextLine[]`.
 * Must be called AFTER `page.render()` resolves so `page.commonObjs` and
 * the rendered `<canvas>` are both populated for Tiers 2, 3, and 4.
 */
export async function extractStyledTextLines(
  page: PDFPageProxy,
  pdfjsLib: typeof import('pdfjs-dist'),
  pdfBytes: Uint8Array,
  sourcePageIndex: number,
  canvas: HTMLCanvasElement | null,
): Promise<{
  lines: TextLine[];
  rawTextItems: number;
  imageOpCount: number;
  viewBox: number[];
  pageWidth: number;
  pageHeight: number;
}> {
  const vp1 = page.getViewport({ scale: 1 });

  // Run Tier 1 & Tier 2 safely — never let font inspection abort text extraction
  const [textContent, dictRes, drawRes] = await Promise.all([
    page.getTextContent(),
    inspectPdfPageFontDicts(pdfBytes, sourcePageIndex).catch((err) => ({
      fonts: {},
      encrypted: false,
      inspectorError: (err as Error)?.message || 'Inspector failed',
    })),
    extractDrawSequence(page, pdfjsLib.OPS).catch(() => ({
      sequence: [],
      imageOpCount: 0,
    })),
  ]);

  const dictFonts = dictRes.fonts;
  const drawSequence = drawRes.sequence;
  const imageOpCount = drawRes.imageOpCount;
  const stylesMap = (textContent.styles ?? {}) as Record<
    string,
    { fontFamily?: string }
  >;

  interface PendingRun {
    run: TextRun;
    needsStrokeFallback: boolean;
    strokeWidthPx: number;
    renderedHeightPx: number;
  }

  const pending: PendingRun[] = [];
  let opCursor = 0;
  let rawTextItems = 0;

  for (let i = 0; i < textContent.items.length; i++) {
    const item = textContent.items[i] as {
      str?: string;
      transform?: number[];
      width?: number;
      height?: number;
      fontName?: string;
    };
    if (!item.str || !item.str.trim() || !item.transform) continue;
    rawTextItems += 1;

    const tx = pdfjsLib.Util.transform(vp1.transform, item.transform);
    const fontSize = Math.max(
      6,
      Math.hypot(tx[2], tx[3]) || (item.height && item.height > 0 ? item.height : 12),
    );
    const x = tx[4];
    const baselineY = tx[5];
    const y = baselineY - fontSize * 0.92;
    const height = fontSize * 1.18;

    const pdfFontId = item.fontName ?? '';
    const styleInfo = stylesMap[pdfFontId];

    // Tier 2: page.commonObjs (populated after page.render())
    let rawFontName = '';
    let loadedCssFont = '';
    let commonBold = false;
    let commonItalic = false;
    if (pdfFontId && page.commonObjs) {
      try {
        const fontObj = page.commonObjs.get(pdfFontId) as
          | {
              name?: string;
              loadedName?: string;
              bold?: boolean;
              italic?: boolean;
              black?: boolean;
            }
          | undefined;
        if (fontObj) {
          if (typeof fontObj.name === 'string') {
            rawFontName = stripSubsetPrefix(fontObj.name);
          }
          if (
            typeof fontObj.loadedName === 'string' &&
            isFontLoadedInBrowser(fontObj.loadedName)
          ) {
            loadedCssFont = fontObj.loadedName;
          }
          if (fontObj.bold || fontObj.black) commonBold = true;
          if (fontObj.italic) commonItalic = true;
        }
      } catch {
        // Ignore unresolved commonObj
      }
    }

    if (!rawFontName) {
      rawFontName = stripSubsetPrefix(styleInfo?.fontFamily || pdfFontId || 'Helvetica');
    }

    const dictInfo = lookupDictFontInfo(dictFonts, rawFontName, pdfFontId);

    let opColor: RgbColor | null = null;
    let opSyntheticBold = false;
    for (let c = opCursor; c < Math.min(drawSequence.length, opCursor + 12); c++) {
      if (!drawSequence[c].fontId || drawSequence[c].fontId === pdfFontId) {
        opColor = drawSequence[c].color;
        opSyntheticBold = drawSequence[c].syntheticBold;
        opCursor = c;
        break;
      }
    }

    const family = guessFontFamily(pdfFontId, styleInfo?.fontFamily, rawFontName);
    const fontCategory = familyToFontCategory(family);

    const isBold =
      Boolean(dictInfo?.isBold) ||
      commonBold ||
      opSyntheticBold ||
      guessFontBold(pdfFontId, rawFontName);

    let fontWeight = dictInfo?.fontWeight ?? (isBold ? 700 : 400);
    if (isBold && fontWeight < 600) fontWeight = 700;

    const isItalic =
      Boolean(dictInfo?.isItalic) ||
      commonItalic ||
      guessFontItalic(pdfFontId, rawFontName, item.transform);

    // Never drop items with width <= 0: measure via offscreen canvas fallback
    const width =
      item.width && item.width > 0
        ? item.width
        : measureFallbackTextWidthPt(item.str, fontSize, family, isBold, isItalic);

    const nx = Math.min(0.99, Math.max(0, x / vp1.width));
    const ny = Math.min(0.99, Math.max(0, y / vp1.height));
    const nw = Math.min(1 - nx, Math.max(0.008, width / vp1.width));
    const nh = Math.min(1 - ny, Math.max(0.01, height / vp1.height));
    const baselineNy = baselineY / vp1.height;

    // Tier 4: Contrast-based Perimeter Cover & Top-20% Euclidean Ink Sampler
    const bgHex = canvas
      ? sampleCoverPerimeterHex(
          canvas,
          nx * canvas.width,
          ny * canvas.height,
          nw * canvas.width,
          nh * canvas.height,
        )
      : '#FFFFFF';
    const bgColor = hexToRgbColor(bgHex);

    const sampledFgHex = canvas
      ? sampleInkTop20Hex(
          canvas,
          nx * canvas.width,
          ny * canvas.height,
          nw * canvas.width,
          nh * canvas.height,
          bgHex,
        )
      : (opColor?.hex ?? '#111111');
    const sampledColor = hexToRgbColor(sampledFgHex);

    // Use vector opColor if well-contrasted and non-default, otherwise trust Top-20% pixel sample
    let color = sampledColor;
    if (
      opColor &&
      colorDistance(opColor, bgColor) >= 65 &&
      opColor.hex !== '#000000'
    ) {
      color = opColor;
    }

    // Measure Tier 3 stroke thickness on canvas
    const strokeWidthPx =
      canvas && !isBold
        ? measureCanvasStrokeWidthPx(
            canvas,
            nx * canvas.width,
            ny * canvas.height,
            nw * canvas.width,
            nh * canvas.height,
            bgHex,
          )
        : 0;
    const renderedHeightPx = canvas ? nh * canvas.height : fontSize;

    pending.push({
      run: {
        id: `run-${sourcePageIndex}-${i}`,
        text: item.str,
        x,
        y,
        width,
        height,
        fontSize: Math.round(fontSize * 10) / 10,
        pdfFontId,
        rawFontName,
        loadedCssFont,
        fontCategory,
        isBold,
        fontWeight,
        isItalic,
        color,
        bgColor,
        nx,
        ny,
        nw,
        nh,
        baselineNy,
      },
      needsStrokeFallback: !isBold && strokeWidthPx > 0,
      strokeWidthPx,
      renderedHeightPx,
    });
  }

  // Tier 3: Compare candidate stroke thickness against page median body stroke width
  const bodyStrokeRatios: number[] = [];
  const bodyStrokeWidths: number[] = [];
  for (const item of pending) {
    if (!item.run.isBold && item.strokeWidthPx > 0 && item.renderedHeightPx >= 6) {
      bodyStrokeWidths.push(item.strokeWidthPx);
      bodyStrokeRatios.push(item.strokeWidthPx / item.renderedHeightPx);
    }
  }
  bodyStrokeWidths.sort((a, b) => a - b);
  const pageBodyStrokeWidth =
    bodyStrokeWidths.length > 0
      ? bodyStrokeWidths[Math.floor(bodyStrokeWidths.length / 2)]
      : 0;

  for (const item of pending) {
    if (!item.needsStrokeFallback || item.renderedHeightPx <= 0) continue;
    const strokeRatio = item.strokeWidthPx / item.renderedHeightPx;
    if (
      strokeRatio >= 0.11 ||
      (pageBodyStrokeWidth > 0 && item.strokeWidthPx >= 1.38 * pageBodyStrokeWidth)
    ) {
      item.run.isBold = true;
      item.run.fontWeight = 700;
    }
  }

  const rawRuns = pending.map((p) => p.run);

  // Sort runs top-to-bottom by baseline, then left-to-right
  const sorted = [...rawRuns].sort((a, b) => {
    const dy = (a.baselineNy - b.baselineNy) * vp1.height;
    if (Math.abs(dy) > 2.2) return dy;
    return a.nx - b.nx;
  });

  // Group into lines AND merge ONLY strictly identical-style adjacent fragments
  const lines: TextLine[] = [];

  for (const curr of sorted) {
    const lastLine = lines[lines.length - 1];
    const sameLine =
      lastLine &&
      Math.abs(curr.baselineNy - lastLine.baselineNy) * vp1.height <=
        Math.max(2.2, curr.fontSize * 0.25);

    if (!sameLine) {
      lines.push({
        id: `line-${sourcePageIndex}-${lines.length}`,
        baselineNy: curr.baselineNy,
        y: curr.y,
        height: curr.height,
        runs: [{ ...curr }],
      });
      continue;
    }

    const prev = lastLine.runs[lastLine.runs.length - 1];
    const gapPt = (curr.nx - (prev.nx + prev.nw)) * vp1.width;
    const sameStyle =
      curr.pdfFontId === prev.pdfFontId &&
      curr.rawFontName === prev.rawFontName &&
      curr.fontCategory === prev.fontCategory &&
      curr.isBold === prev.isBold &&
      curr.isItalic === prev.isItalic &&
      Math.abs(curr.fontSize - prev.fontSize) <= 0.6 &&
      colorDistance(curr.color, prev.color) <= 22;

    const maxMergeGapPt = Math.max(4, prev.fontSize * 0.72);
    const blockedByBorder =
      sameStyle && gapPt > 2 && hasVerticalBorderBetween(canvas, prev, curr);

    if (
      sameStyle &&
      !blockedByBorder &&
      gapPt >= -prev.fontSize * 0.35 &&
      gapPt <= maxMergeGapPt
    ) {
      const needsSpace =
        gapPt > prev.fontSize * 0.16 &&
        !prev.text.endsWith(' ') &&
        !curr.text.startsWith(' ');
      const rightEdge = Math.max(prev.nx + prev.nw, curr.nx + curr.nw);
      const topEdge = Math.min(prev.ny, curr.ny);
      const bottomEdge = Math.max(prev.ny + prev.nh, curr.ny + curr.nh);

      prev.text = needsSpace ? `${prev.text} ${curr.text}` : `${prev.text}${curr.text}`;
      prev.nw = rightEdge - prev.nx;
      prev.ny = topEdge;
      prev.nh = bottomEdge - topEdge;
      prev.width = prev.nw * vp1.width;
      prev.height = prev.nh * vp1.height;
      prev.y = prev.ny * vp1.height;
    } else {
      lastLine.runs.push({ ...curr });
    }

    lastLine.y = Math.min(lastLine.y, curr.y);
    lastLine.height = Math.max(lastLine.height, curr.height);
  }

  // Merge consecutive multi-line paragraphs in the same cell:
  // If the next line directly below shares the same x alignment (|next.x - item.x| < 4),
  // same font style, and vertical gap < item.height * 1.6 (and no horizontal border between),
  // group them into one editable block so wrapping flows naturally without colliding below.
  const mergedLines: TextLine[] = [];
  for (const line of lines) {
    const prevLine = mergedLines[mergedLines.length - 1];
    if (
      prevLine &&
      prevLine.runs.length === 1 &&
      line.runs.length === 1
    ) {
      const prevRun = prevLine.runs[0];
      const nextRun = line.runs[0];
      const verticalGap = nextRun.y - (prevRun.y + prevRun.height);
      const sameX = Math.abs(nextRun.x - prevRun.x) < 4;
      const sameStyle =
        prevRun.fontCategory === nextRun.fontCategory &&
        prevRun.isBold === nextRun.isBold &&
        prevRun.isItalic === nextRun.isItalic &&
        Math.abs(prevRun.fontSize - nextRun.fontSize) <= 0.6 &&
        colorDistance(prevRun.color, nextRun.color) <= 22 &&
        prevRun.rawFontName === nextRun.rawFontName;

      if (
        sameX &&
        sameStyle &&
        verticalGap >= -prevRun.height * 0.4 &&
        verticalGap < prevRun.height * 1.6 &&
        !hasHorizontalBorderBetween(canvas, prevRun, nextRun)
      ) {
        const rightEdge = Math.max(prevRun.nx + prevRun.nw, nextRun.nx + nextRun.nw);
        const topEdge = Math.min(prevRun.ny, nextRun.ny);
        const bottomEdge = Math.max(prevRun.ny + prevRun.nh, nextRun.ny + nextRun.nh);

        const sep = prevRun.text.endsWith('-') || prevRun.text.endsWith(' ') ? '' : ' ';
        prevRun.text = `${prevRun.text}${sep}${nextRun.text}`;
        prevRun.nx = Math.min(prevRun.nx, nextRun.nx);
        prevRun.ny = topEdge;
        prevRun.nw = rightEdge - prevRun.nx;
        prevRun.nh = bottomEdge - topEdge;
        prevRun.x = prevRun.nx * vp1.width;
        prevRun.y = prevRun.ny * vp1.height;
        prevRun.width = prevRun.nw * vp1.width;
        prevRun.height = prevRun.nh * vp1.height;
        prevLine.height = Math.max(prevLine.height, prevRun.height);
        continue;
      }
    }
    mergedLines.push(line);
  }

  console.debug('[DropBench PDF Page]', {
    pageIndex: sourcePageIndex,
    rawTextItems,
    groupedBlocks: mergedLines.length,
    imageOpCount,
    viewBox: vp1.viewBox,
    encrypted: dictRes.encrypted,
    inspectorError: dictRes.inspectorError,
  });

  console.info('[DropBench Hitbox Check]', {
    rawTextItems,
    groupedBlocks: mergedLines.length,
    imageOpCount,
    pageRect: { width: vp1.width, height: vp1.height },
    firstBlock: mergedLines[0]?.runs[0] ?? null,
  });

  return {
    lines: mergedLines,
    rawTextItems,
    imageOpCount,
    viewBox: Array.from(vp1.viewBox ?? [0, 0, vp1.width, vp1.height]),
    pageWidth: vp1.width,
    pageHeight: vp1.height,
  };
}
