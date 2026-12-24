/* ------------------------------------------------------------------
   Shared types & helpers for PDF content/text/image overlays.
   All spatial geometry uses zoom-independent PDF point coordinates
   (`RectPt`: origin at top-left, converted cleanly to bottom-left on
   pdf-lib export).
   ------------------------------------------------------------------ */

export type PdfFontFamily = 'helvetica' | 'times' | 'courier';
export type PdfOverflowMode = 'wrap' | 'shrink';

export type PdfOverlayType =
  | 'edited-text'
  | 'added-text'
  | 'image'
  | 'whiteout'
  | 'highlight';

export interface RectPt {
  x: number; // PDF points from left
  y: number; // PDF points from top
  width: number;
  height: number;
}

export interface PdfOverlayBase {
  id: string;
  pageIndex: number;
  type: PdfOverlayType;
  zIndex: number;
  rect: RectPt; // Current movable & resizable position
  originCoverRect?: RectPt; // ONLY for 'edited-text': stays LOCKED over original PDF text
  coverHex?: string; // Sampled background fill for originCoverRect
  rotation?: number; // Optional degrees
  opacity?: number; // 0.1 - 1.0
}

export interface PdfTextOverlay extends PdfOverlayBase {
  type: 'edited-text' | 'added-text';
  baselineOffsetPt: number; // Offset from rect.y to first line baseline
  cellBottomPt?: number; // Optional bottom clamp in PDF points
  text: string;
  fontSizePt: number;
  fontFamily: PdfFontFamily;
  bold: boolean;
  fontWeight?: number;
  italic: boolean;
  letterSpacingEm?: number;
  color: string; // hex e.g. #854D0E
  originalText?: string;
  overflowMode: PdfOverflowMode;
  fontKey?: string;
  sourceFontName?: string;
  cssFontOverride?: string;
  renderAsPatch?: boolean;
  /** Optional pre-rendered high-DPI PNG patch (e.g. from Clone Text OCR compositor) */
  customPatchPngUrl?: string;
  /** Curved-ribbon transparent PNG for erasing original text cleanly on PDF export */
  originErasePngUrl?: string;
  /** Pre-rendered patch natural PDF-point size (used with customPatchPngUrl) */
  customPatchSizePt?: { width: number; height: number };
}

export interface PdfImageOverlay extends PdfOverlayBase {
  type: 'image';
  imageDataUrl: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
}

export interface PdfShapeOverlay extends PdfOverlayBase {
  type: 'whiteout' | 'highlight';
  color: string; // hex
}

export type PdfPageEdit = PdfTextOverlay | PdfImageOverlay | PdfShapeOverlay;

export function isTextEdit(edit: PdfPageEdit): edit is PdfTextOverlay {
  return edit.type === 'edited-text' || edit.type === 'added-text';
}

export function isImageEdit(edit: PdfPageEdit): edit is PdfImageOverlay {
  return edit.type === 'image';
}

export function isShapeEdit(edit: PdfPageEdit): edit is PdfShapeOverlay {
  return edit.type === 'whiteout' || edit.type === 'highlight';
}

/** Convert #RRGGBB hex string to normalized [r, g, b] in 0..1 */
export function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return [0, 0, 0];
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

/** Sanitize text so pdf-lib's StandardFonts (WinAnsi encoding) never throw */
export function sanitizeWinAnsi(input: string): string {
  return input
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '?');
}

function rgbDiff(
  a: [number, number, number],
  b: [number, number, number],
): number {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

/** Sample dominant edge background color around a rectangle on a canvas */
export function sampleBackgroundHex(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
): string {
  const ctx = canvas.getContext('2d');
  if (!ctx) return '#FFFFFF';

  const pad = 3;
  const maxX = canvas.width - 1;
  const maxY = canvas.height - 1;
  const points: Array<[number, number]> = [
    [x - pad, y + h / 2],
    [x + w + pad, y + h / 2],
    [x + w / 2, y - pad],
    [x + w / 2, y + h + pad],
    [x - pad, y - pad],
    [x + w + pad, y - pad],
    [x - pad, y + h + pad],
    [x + w + pad, y + h + pad],
  ];

  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  for (const [px, py] of points) {
    const cx = Math.max(0, Math.min(maxX, Math.round(px)));
    const cy = Math.max(0, Math.min(maxY, Math.round(py)));
    const data = ctx.getImageData(cx, cy, 1, 1).data;
    if (data[3] < 128) continue;
    const qr = data[0] & 0xf8;
    const qg = data[1] & 0xf8;
    const qb = data[2] & 0xf8;
    const key = `${qr},${qg},${qb}`;
    const prev = buckets.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      buckets.set(key, { count: 1, r: data[0], g: data[1], b: data[2] });
    }
  }

  let best = { count: 0, r: 255, g: 255, b: 255 };
  for (const entry of buckets.values()) {
    if (entry.count > best.count) best = entry;
  }

  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(best.r)}${toHex(best.g)}${toHex(best.b)}`.toUpperCase();
}

/**
 * Compute real available column width (in PDF points) for a selected text item:
 *   - Scans all other items on the same horizontal band (`|other.y - item.y| < item.height * 1.4`)
 *     for the nearest neighbor to the right (`other.x > item.x + item.width`).
 *   - If a neighbor exists: `nearestRightNeighbor.x - item.x - 10`
 *   - Otherwise: `pageWidth - rightMargin - item.x` (rightMargin = 20pt)
 */
export function computeAvailableColumnWidth(
  item: {
    x: number;
    y: number;
    width: number;
    height: number;
    nx: number;
    ny: number;
    nw: number;
    nh: number;
  },
  allItems: Array<{ x: number; y: number; width: number; height: number }>,
  pageWidthPt: number,
  pageHeightPt: number,
  canvas: HTMLCanvasElement | null,
  bgHex: string,
  rightMarginPt = 20,
): { widthPt: number; cellBottomPt?: number } {
  let nearestRightX: number | null = null;
  const bandThreshold = item.height * 1.4;
  const itemRightX = item.x + item.width;

  for (const other of allItems) {
    if (other === item) continue;
    if (Math.abs(other.y - item.y) < bandThreshold && other.x > itemRightX) {
      if (nearestRightX === null || other.x < nearestRightX) {
        nearestRightX = other.x;
      }
    }
  }

  let availableWidthPt =
    nearestRightX !== null
      ? nearestRightX - item.x - 10
      : pageWidthPt - rightMarginPt - item.x;

  const canvasBounds: { maxNw: number; cellBottomNy?: number } = canvas
    ? detectCellBounds(canvas, item, bgHex, [])
    : {
        maxNw: Math.max(
          item.nw,
          (pageWidthPt - rightMarginPt - item.x) / pageWidthPt,
        ),
      };

  const borderMaxPt = canvasBounds.maxNw * pageWidthPt;
  if (borderMaxPt < availableWidthPt && borderMaxPt >= item.width) {
    availableWidthPt = borderMaxPt;
  }

  const clampedPt = Math.max(
    item.width,
    Math.min(pageWidthPt - item.x - 4, availableWidthPt),
  );
  return {
    widthPt: clampedPt,
    cellBottomPt:
      canvasBounds.cellBottomNy !== undefined
        ? canvasBounds.cellBottomNy * pageHeightPt
        : undefined,
  };
}

/**
 * Scan the rendered PDF canvas for the nearest vertical border line to the right
 * and horizontal bottom border so edits stay inside table columns.
 */
export function detectCellBounds(
  canvas: HTMLCanvasElement,
  box: { nx: number; ny: number; nw: number; nh: number },
  bgHex: string,
  allTextBoxes: Array<{ nx: number; ny: number; nw: number; nh: number }>,
): { maxNw: number; cellBottomNy?: number; hasLineBelow: boolean } {
  const ctx = canvas.getContext('2d');
  const bgRgb01 = hexToRgb01(bgHex);
  const bgRgb: [number, number, number] = [
    Math.round(bgRgb01[0] * 255),
    Math.round(bgRgb01[1] * 255),
    Math.round(bgRgb01[2] * 255),
  ];

  let neighborRightNx = 0.97;
  const bandTop = box.ny - box.nh * 0.35;
  const bandBot = box.ny + box.nh * 1.35;
  const minColumnGap = Math.max(0.032, box.nh * 2.2);
  for (const other of allTextBoxes) {
    if (other === box) continue;
    const otherMidY = other.ny + other.nh / 2;
    if (otherMidY < bandTop || otherMidY > bandBot) continue;
    if (other.nx >= box.nx + box.nw + minColumnGap) {
      neighborRightNx = Math.min(neighborRightNx, other.nx - 0.008);
    }
  }

  let neighborBelowNy: number | undefined;
  const lineRightEdge = Math.max(box.nx + box.nw, neighborRightNx);
  for (const other of allTextBoxes) {
    if (other === box) continue;
    if (other.ny <= box.ny + box.nh * 0.72) continue;
    if (other.ny > box.ny + box.nh * 2.3) continue;
    const horizOverlap =
      other.nx < lineRightEdge && other.nx + other.nw > box.nx - 0.02;
    if (horizOverlap) {
      if (neighborBelowNy === undefined || other.ny < neighborBelowNy) {
        neighborBelowNy = other.ny - 0.002;
      }
    }
  }

  let borderRightNx: number | null = null;
  let borderBottomNy: number | undefined;

  if (ctx && canvas.width > 10 && canvas.height > 10) {
    const startX = Math.max(0, Math.round((box.nx + box.nw) * canvas.width) + 2);
    const maxScanX = Math.min(canvas.width - 2, Math.round(0.98 * canvas.width));
    const sampleH = Math.max(24, Math.round(box.nh * canvas.height * 2.4));
    const midY = Math.round((box.ny + box.nh / 2) * canvas.height);
    const scanTop = Math.max(0, midY - Math.round(sampleH / 2));
    const scanBot = Math.min(canvas.height - 1, midY + Math.round(sampleH / 2));
    const spanH = scanBot - scanTop + 1;

    if (startX < maxScanX && spanH >= 12) {
      const strip = ctx.getImageData(startX, scanTop, maxScanX - startX, spanH).data;
      const stripW = maxScanX - startX;
      const colorThreshold = 26;

      for (let dx = 0; dx < stripW; dx++) {
        let hits = 0;
        for (let dy = 0; dy < spanH; dy++) {
          const i = (dy * stripW + dx) * 4;
          const diff = rgbDiff([strip[i], strip[i + 1], strip[i + 2]], bgRgb);
          if (diff >= colorThreshold) hits += 1;
        }
        if (hits / spanH >= 0.72) {
          const foundX = startX + dx;
          borderRightNx = (foundX - Math.max(4, canvas.width * 0.008)) / canvas.width;
          break;
        }
      }
    }

    const boxLeftPx = Math.max(0, Math.round(box.nx * canvas.width));
    const boxRightPx = Math.min(
      canvas.width - 1,
      Math.round((box.nx + Math.max(box.nw, 0.08)) * canvas.width),
    );
    const stripW = Math.max(16, boxRightPx - boxLeftPx);
    const scanStartY = Math.min(
      canvas.height - 2,
      Math.round((box.ny + box.nh) * canvas.height) + 2,
    );
    const maxScanY = Math.min(
      canvas.height - 1,
      scanStartY + Math.round(canvas.height * 0.25),
    );
    if (scanStartY < maxScanY && stripW >= 16) {
      const hStrip = ctx.getImageData(
        boxLeftPx,
        scanStartY,
        stripW,
        maxScanY - scanStartY,
      ).data;
      const stripH = maxScanY - scanStartY;
      for (let dy = 0; dy < stripH; dy++) {
        let hits = 0;
        for (let dx = 0; dx < stripW; dx++) {
          const i = (dy * stripW + dx) * 4;
          if (rgbDiff([hStrip[i], hStrip[i + 1], hStrip[i + 2]], bgRgb) >= 26) {
            hits += 1;
          }
        }
        if (hits / stripW >= 0.8) {
          borderBottomNy = (scanStartY + dy - 2) / canvas.height;
          break;
        }
      }
    }
  }

  const limitRightNx =
    borderRightNx !== null
      ? Math.min(borderRightNx, neighborRightNx)
      : neighborRightNx;

  const computedMaxNw = Math.max(box.nw, limitRightNx - box.nx);

  let cellBottomNy: number | undefined;
  if (neighborBelowNy !== undefined && borderBottomNy !== undefined) {
    cellBottomNy = Math.min(neighborBelowNy, borderBottomNy);
  } else {
    cellBottomNy = neighborBelowNy ?? borderBottomNy;
  }

  return {
    maxNw: Math.min(1 - box.nx, Math.max(0.02, computedMaxNw)),
    cellBottomNy,
    hasLineBelow: neighborBelowNy !== undefined,
  };
}

export function contrastingTextHex(bgHex: string): string {
  const [r, g, b] = hexToRgb01(bgHex);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum < 0.52 ? '#F4F4F5' : '#111111';
}

export function guessFontFamily(
  pdfFontName: string,
  styleFontFamily?: string,
  realFontName?: string,
): PdfFontFamily {
  const combined = `${realFontName ?? ''} ${pdfFontName} ${styleFontFamily ?? ''}`.toLowerCase();
  if (
    combined.includes('courier') ||
    combined.includes('mono') ||
    combined.includes('consolas') ||
    combined.includes('menlo') ||
    combined.includes('fira') ||
    combined.includes('code')
  ) {
    return 'courier';
  }
  const stripped = combined.replace(/sans[- ]?serif/g, 'sans');
  if (
    stripped.includes('times') ||
    stripped.includes('serif') ||
    stripped.includes('georgia') ||
    stripped.includes('cambria') ||
    stripped.includes('garamond') ||
    stripped.includes('palatino')
  ) {
    return 'times';
  }
  return 'helvetica';
}

export function guessFontBold(pdfFontName: string, realFontName?: string): boolean {
  const lower = `${realFontName ?? ''} ${pdfFontName}`.toLowerCase();
  return (
    lower.includes('bold') ||
    lower.includes('semibold') ||
    lower.includes('demi') ||
    lower.includes('black') ||
    lower.includes('heavy') ||
    lower.includes('extrabold')
  );
}

export function guessFontItalic(
  pdfFontName: string,
  realFontName?: string,
  transform?: number[],
): boolean {
  const lower = `${realFontName ?? ''} ${pdfFontName}`.toLowerCase();
  if (lower.includes('italic') || lower.includes('oblique')) return true;
  if (transform && Math.abs(transform[2]) > 0.05 && Math.abs(transform[3]) > 0.05) {
    const skew = Math.abs(transform[2] / transform[3]);
    if (skew > 0.1 && skew < 0.5) return true;
  }
  return false;
}

export function cssFontFamily(family: PdfFontFamily): string {
  if (family === 'times') return "'Source Serif 4', Georgia, 'Times New Roman', serif";
  if (family === 'courier') return "'JetBrains Mono', 'Courier New', monospace";
  return "'Inter', system-ui, -apple-system, sans-serif";
}

export function wrapTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (s: string) => number,
): string[] {
  if (!text) return [''];
  if (maxWidth <= 0) return [text];

  const output: string[] = [];
  const paragraphs = text.split('\n');

  for (const para of paragraphs) {
    if (para === '') {
      output.push('');
      continue;
    }

    const words = para.split(/(\s+)/);
    let current = '';

    for (const token of words) {
      if (!token) continue;
      const candidate = current + token;
      if (measureWidth(candidate) <= maxWidth) {
        current = candidate;
        continue;
      }

      if (current.trim().length > 0) {
        output.push(current.trimEnd());
        current = '';
      }

      if (/^\s+$/.test(token)) continue;

      if (measureWidth(token) <= maxWidth) {
        current = token;
        continue;
      }

      let chunk = '';
      for (const ch of token) {
        if (measureWidth(chunk + ch) <= maxWidth || chunk.length === 0) {
          chunk += ch;
        } else {
          output.push(chunk);
          chunk = ch;
        }
      }
      current = chunk;
    }

    if (current.length > 0) {
      output.push(current.trimEnd());
    }
  }

  return output.length > 0 ? output : [''];
}

export function fitFontSize(
  text: string,
  desiredSize: number,
  maxWidth: number,
  measureAtSize: (s: string, size: number) => number,
  minSize = 5,
): number {
  if (!text || maxWidth <= 0) return desiredSize;
  const widthAtDesired = measureAtSize(text, desiredSize);
  if (widthAtDesired <= maxWidth) return desiredSize;
  const ratio = maxWidth / widthAtDesired;
  return Math.max(minSize, Math.floor(desiredSize * ratio * 10) / 10);
}
