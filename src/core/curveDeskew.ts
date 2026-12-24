/* ------------------------------------------------------------------
   curveDeskew — Lightweight computer-vision geometry for tilted,
   skewed, and bowed scanned documents (0 extra dependencies):
     • Weighted quadratic / linear curve tracking across text strips
     • MAD outlier rejection & non-descender symbol refinement
     • Bilinear column-shear strip dewarping before Tesseract OCR
     • Global page skew detection (-10°..+10°) & paper-matched rotate
   ------------------------------------------------------------------ */

export interface BBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Single readback pixel slice covering y in [originY, originY + height) across full width */
export interface BandPixelBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  originY: number;
}

export interface LineCurve {
  /** y(x) = a * (x - originX)^2 + b * (x - originX) + c */
  a: number;
  b: number;
  c: number;
  originX: number;
  lineHeight: number;
  ascent: number;
  descent: number;
  mode: 'flat' | 'linear' | 'quadratic';
  evalY: (x: number) => number;
  evalSlope: (x: number) => number;
  /** Clamped local tangent angle in radians (±12°) */
  evalAngle: (x: number) => number;
}

const MAX_TANGENT_RAD = (12 * Math.PI) / 180;
const MAX_SLOPE = Math.tan(MAX_TANGENT_RAD);

export function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function rgbDist(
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

export function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function createLineCurve(params: {
  a: number;
  b: number;
  c: number;
  originX: number;
  lineHeight: number;
  ascent?: number;
  descent?: number;
}): LineCurve {
  const a = Number.isFinite(params.a) ? params.a : 0;
  const b = clampNum(Number.isFinite(params.b) ? params.b : 0, -MAX_SLOPE, MAX_SLOPE);
  const c = Number.isFinite(params.c) ? params.c : 0;
  const originX = Number.isFinite(params.originX) ? params.originX : 0;
  const lineHeight = Math.max(6, params.lineHeight);
  const ascent = Math.max(5, params.ascent ?? lineHeight);
  const descent = Math.max(2, params.descent ?? Math.round(lineHeight * 0.28));
  const mode: LineCurve['mode'] =
    Math.abs(a) > 1e-6 ? 'quadratic' : Math.abs(b) > 0.004 ? 'linear' : 'flat';

  return {
    a,
    b,
    c,
    originX,
    lineHeight,
    ascent,
    descent,
    mode,
    evalY: (x: number) => {
      const dx = x - originX;
      return a * dx * dx + b * dx + c;
    },
    evalSlope: (x: number) => {
      const dx = x - originX;
      return clampNum(2 * a * dx + b, -MAX_SLOPE, MAX_SLOPE);
    },
    evalAngle: (x: number) => {
      const dx = x - originX;
      return clampNum(Math.atan(2 * a * dx + b), -MAX_TANGENT_RAD, MAX_TANGENT_RAD);
    },
  };
}

export function createFlatCurve(
  originX: number,
  baselineY: number,
  lineHeight: number,
  ascent?: number,
  descent?: number,
): LineCurve {
  return createLineCurve({
    a: 0,
    b: 0,
    c: baselineY,
    originX,
    lineHeight,
    ascent,
    descent,
  });
}

/** Average tangent angle (deg) over horizontal extent [x0, x1] */
export function getCurveAngleDeg(curve: LineCurve, x0: number, x1: number): number {
  const midX = (x0 + x1) / 2;
  return (curve.evalAngle(midX) * 180) / Math.PI;
}

/** Return flattened or manually tilted curve while keeping baseline anchored cleanly */
export function resolveEffectiveCurve(
  curve: LineCurve,
  anchorX: number,
  followCurve = true,
  extraTiltDeg = 0,
): LineCurve {
  const base = followCurve
    ? curve
    : createFlatCurve(
        anchorX,
        curve.evalY(anchorX),
        curve.lineHeight,
        curve.ascent,
        curve.descent,
      );

  if (Math.abs(extraTiltDeg) <= 0.02) return base;

  const extraSlope = Math.tan((clampNum(extraTiltDeg, -10, 10) * Math.PI) / 180);
  // Shift quadratic curve's origin to anchorX: y(x) = a*(x-anchorX)^2 + b_anchor*(x-anchorX) + y_anchor
  const yAnchor = base.evalY(anchorX);
  const bAnchor = 2 * base.a * (anchorX - base.originX) + base.b + extraSlope;
  return createLineCurve({
    a: base.a,
    b: bAnchor,
    c: yAnchor,
    originX: anchorX,
    lineHeight: base.lineHeight,
    ascent: base.ascent,
    descent: base.descent,
  });
}

interface StripPoint {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Weighted linear regression y = m*(x - originX) + c */
function fitWeightedLinear(
  pts: StripPoint[],
  originX: number,
): { m: number; c: number } {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const p of pts) {
    const dx = p.x - originX;
    const w = p.w;
    sw += w;
    sx += w * dx;
    sy += w * p.y;
    sxx += w * dx * dx;
    sxy += w * dx * p.y;
  }
  const denom = sw * sxx - sx * sx;
  if (Math.abs(denom) < 1e-6 || sw < 1e-6) {
    return { m: 0, c: pts.length > 0 ? median(pts.map((p) => p.y)) : 0 };
  }
  const m = (sw * sxy - sx * sy) / denom;
  const c = (sy - m * sx) / sw;
  return { m: clampNum(m, -MAX_SLOPE, MAX_SLOPE), c };
}

/** Normalized weighted quadratic regression y = a*(x-ox)^2 + b*(x-ox) + c via 3x3 Gauss elimination */
function fitWeightedQuadratic(
  pts: StripPoint[],
  originX: number,
  halfSpan: number,
): { a: number; b: number; c: number } | null {
  const hs = Math.max(20, halfSpan);
  // M * [c, bNorm, aNorm]^T = R where u = (x - originX) / hs in [-1, 1]
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let r0 = 0;
  let r1 = 0;
  let r2 = 0;

  for (const p of pts) {
    const u = (p.x - originX) / hs;
    const u2 = u * u;
    const w = p.w;
    s0 += w;
    s1 += w * u;
    s2 += w * u2;
    s3 += w * u2 * u;
    s4 += w * u2 * u2;
    r0 += w * p.y;
    r1 += w * u * p.y;
    r2 += w * u2 * p.y;
  }

  const mat = [
    [s0, s1, s2, r0],
    [s1, s2, s3, r1],
    [s2, s3, s4, r2],
  ];

  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(mat[r][col]) > Math.abs(mat[piv][col])) piv = r;
    }
    if (Math.abs(mat[piv][col]) < 1e-8) return null;
    if (piv !== col) {
      const tmp = mat[col];
      mat[col] = mat[piv];
      mat[piv] = tmp;
    }
    const diag = mat[col][col];
    for (let c = col; c < 4; c++) mat[col][c] /= diag;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = mat[r][col];
      for (let c = col; c < 4; c++) mat[r][c] -= factor * mat[col][c];
    }
  }

  const c = mat[0][3];
  const bNorm = mat[1][3];
  const aNorm = mat[2][3];
  if (!Number.isFinite(c) || !Number.isFinite(bNorm) || !Number.isFinite(aNorm)) {
    return null;
  }
  // Reject flat or implausibly curved noise fits
  if (Math.abs(aNorm) < 1.1 || Math.abs(aNorm) > 22) return null;

  return {
    a: aNorm / (hs * hs),
    b: bNorm / hs,
    c,
  };
}

/** Robust linear + optional quadratic fit with RANSAC + MAD outlier pruning */
function fitCurveFromPoints(
  pts: StripPoint[],
  originX: number,
  spanW: number,
  lineHeight: number,
  ascent?: number,
  descent?: number,
): LineCurve {
  if (pts.length < 3) {
    const base = pts.length > 0 ? median(pts.map((p) => p.y)) : 0;
    return createFlatCurve(originX, base, lineHeight, ascent, descent);
  }

  // Quick consensus over pair slopes when >= 4 points so edge blobs don't bias initial linear fit
  let initial = fitWeightedLinear(pts, originX);
  if (pts.length >= 4) {
    let bestInliers = -1;
    let bestM = initial.m;
    let bestC = initial.c;
    const thresh = Math.max(2.0, lineHeight * 0.22);
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const dx = pts[j].x - pts[i].x;
        if (Math.abs(dx) < 18) continue;
        const mCand = (pts[j].y - pts[i].y) / dx;
        if (Math.abs(mCand) > MAX_SLOPE) continue;
        const cCand = pts[i].y - mCand * (pts[i].x - originX);
        let cnt = 0;
        for (const p of pts) {
          if (Math.abs(p.y - (mCand * (p.x - originX) + cCand)) <= thresh) cnt += 1;
        }
        if (cnt > bestInliers) {
          bestInliers = cnt;
          bestM = mCand;
          bestC = cCand;
        }
      }
    }
    if (bestInliers >= 3) {
      initial = { m: bestM, c: bestC };
    }
  }

  const residuals = pts.map((p) =>
    Math.abs(p.y - (initial.m * (p.x - originX) + initial.c)),
  );
  const mad = Math.max(1.2, median(residuals) * 1.4826);
  const inliers = pts.filter((_, i) => residuals[i] <= 2.4 * mad);
  const cleanPts = inliers.length >= 3 ? inliers : pts;

  const lin = fitWeightedLinear(cleanPts, originX);

  // Only attempt quadratic curvature on spans >= 180px with >= 5 inliers
  if (spanW >= 180 && cleanPts.length >= 5) {
    const quad = fitWeightedQuadratic(cleanPts, originX, spanW / 2);
    if (quad) {
      // Final MAD filter against quadratic fit
      const qRes = cleanPts.map((p) => {
        const dx = p.x - originX;
        return Math.abs(p.y - (quad.a * dx * dx + quad.b * dx + quad.c));
      });
      const qMad = Math.max(1.0, median(qRes) * 1.4826);
      const qInliers = cleanPts.filter((_, i) => qRes[i] <= 2.4 * qMad);
      if (qInliers.length >= 5) {
        const refined = fitWeightedQuadratic(qInliers, originX, spanW / 2);
        if (refined) {
          return createLineCurve({
            a: refined.a,
            b: refined.b,
            c: refined.c,
            originX,
            lineHeight,
            ascent,
            descent,
          });
        }
      }
      return createLineCurve({
        a: quad.a,
        b: quad.b,
        c: quad.c,
        originX,
        lineHeight,
        ascent,
        descent,
      });
    }
  }

  return createLineCurve({
    a: 0,
    b: lin.m,
    c: lin.c,
    originX,
    lineHeight,
    ascent,
    descent,
  });
}

/**
 * Column-slice ink centroid & baseline tracking (< 2ms from BandPixelBuffer).
 * Walks outward from the dragged region center so neighboring tilted lines do
 * not capture the tracking corridor.
 */
export function estimateLineCurveFromBuf(
  buf: BandPixelBuffer,
  targetRegion: BBox,
  bgRgb: [number, number, number],
  maxInkDist: number,
): LineCurve {
  const boxH = Math.max(8, targetRegion.y1 - targetRegion.y0);
  const centerX = (targetRegion.x0 + targetRegion.x1) / 2;
  const initCenterY = (targetRegion.y0 + targetRegion.y1) / 2;
  const defaultBaseY = targetRegion.y0 + boxH * 0.78;
  const defaultLh = Math.max(8, boxH * 0.72);

  // Extend horizontally ±120px to capture subtle page curvature cleanly
  const trackX0 = Math.max(0, Math.floor(targetRegion.x0 - 120));
  const trackX1 = Math.min(buf.width, Math.ceil(targetRegion.x1 + 120));
  const spanW = trackX1 - trackX0;
  if (spanW < 24) {
    return createFlatCurve(centerX, defaultBaseY, defaultLh);
  }

  const numStrips = clampNum(Math.round(spanW / 28), 8, 16);
  const stripW = spanW / numStrips;
  const thresh = Math.max(24, maxInkDist * 0.34);
  const corridorHalfH = Math.max(12, Math.min(48, boxH * 0.72));

  const analyzeStrip = (sIdx: number, expectedY: number): StripPoint | null => {
    const sx0 = clampNum(Math.floor(trackX0 + sIdx * stripW), 0, buf.width - 1);
    const sx1 = clampNum(Math.ceil(trackX0 + (sIdx + 1) * stripW), sx0 + 1, buf.width);
    const sw = sx1 - sx0;
    const yStart = clampNum(Math.floor(expectedY - corridorHalfH), buf.originY, buf.originY + buf.height - 1);
    const yEnd = clampNum(Math.ceil(expectedY + corridorHalfH), yStart + 1, buf.originY + buf.height);
    const rh = yEnd - yStart;
    if (rh < 4 || sw < 3) return null;

    const proj = new Float32Array(rh);
    let maxRowInk = 0;
    for (let ry = 0; ry < rh; ry++) {
      const rowOff = (yStart + ry - buf.originY) * buf.width;
      let rowHits = 0;
      for (let px = sx0; px < sx1; px++) {
        const idx = (rowOff + px) * 4;
        if (buf.data[idx + 3] < 64) continue;
        if (
          rgbDist(
            buf.data[idx],
            buf.data[idx + 1],
            buf.data[idx + 2],
            bgRgb[0],
            bgRgb[1],
            bgRgb[2],
          ) >= thresh
        ) {
          rowHits += 1;
        }
      }
      proj[ry] = rowHits;
      if (rowHits > maxRowInk) maxRowInk = rowHits;
    }

    const minHits = Math.max(1.5, sw * 0.06);
    if (maxRowInk < minHits) return null;

    // Extract contiguous ink bands (line segments) and select closest to expectedY
    const bands: Array<{ top: number; bot: number; mass: number; cy: number; peak: number }> = [];
    let inBand = false;
    let bTop = 0;
    let bMass = 0;
    let bWeightedY = 0;
    let bPeak = 0;
    for (let ry = 0; ry < rh; ry++) {
      if (proj[ry] >= minHits) {
        if (!inBand) {
          inBand = true;
          bTop = ry;
          bMass = 0;
          bWeightedY = 0;
          bPeak = 0;
        }
        bMass += proj[ry];
        bWeightedY += proj[ry] * (yStart + ry);
        if (proj[ry] > bPeak) bPeak = proj[ry];
      } else if (inBand) {
        bands.push({
          top: yStart + bTop,
          bot: yStart + ry,
          mass: bMass,
          cy: bWeightedY / Math.max(1, bMass),
          peak: bPeak,
        });
        inBand = false;
      }
    }
    if (inBand) {
      bands.push({
        top: yStart + bTop,
        bot: yStart + rh,
        mass: bMass,
        cy: bWeightedY / Math.max(1, bMass),
        peak: bPeak,
      });
    }

    if (bands.length === 0) return null;

    // Merge tiny gaps (<= 2px vertical dot gap) or pick main band closest to expectedY
    let best = bands[0];
    let bestScore = Math.abs(best.cy - expectedY) - Math.min(8, best.mass * 0.02);
    for (let i = 1; i < bands.length; i++) {
      const cand = bands[i];
      if (cand.bot - cand.top < 3 && cand.mass < best.mass * 0.25) continue;
      const sc = Math.abs(cand.cy - expectedY) - Math.min(8, cand.mass * 0.02);
      if (sc < bestScore) {
        bestScore = sc;
        best = cand;
      }
    }

    // Ignore thin sparse descender tail below 22% peak density so strip bot tracks true baseline
    let baselineRow = best.bot;
    const baseThresh = Math.max(minHits, best.peak * 0.22);
    for (let ry = best.bot - 1 - yStart; ry >= best.top - yStart; ry--) {
      if (proj[ry] >= baseThresh) {
        baselineRow = yStart + ry + 1;
        break;
      }
    }

    const hEst = Math.max(4, baselineRow - best.top);
    if (hEst > boxH * 1.45) return null;

    return {
      x: (sx0 + sx1) / 2,
      y: baselineRow,
      w: Math.sqrt(Math.max(1, best.mass)),
      h: hEst,
    };
  };

  // Walk center -> right and center -> left tracking expected Y incrementally
  const centerIdx = Math.min(
    numStrips - 1,
    Math.max(0, Math.floor((centerX - trackX0) / stripW)),
  );
  const collected: StripPoint[] = [];

  let currY = initCenterY;
  for (let s = centerIdx; s < numStrips; s++) {
    const pt = analyzeStrip(s, currY);
    if (pt) {
      collected.push(pt);
      currY = pt.y - pt.h * 0.45;
    }
  }

  currY = collected.length > 0 ? collected[0].y - collected[0].h * 0.45 : initCenterY;
  for (let s = centerIdx - 1; s >= 0; s--) {
    const pt = analyzeStrip(s, currY);
    if (pt) {
      collected.push(pt);
      currY = pt.y - pt.h * 0.45;
    }
  }

  collected.sort((a, b) => a.x - b.x);
  if (collected.length < 3) {
    return createFlatCurve(centerX, defaultBaseY, defaultLh);
  }

  const heights = collected.map((p) => p.h);
  const estLh = clampNum(median(heights), 7, boxH * 1.15);
  return fitCurveFromPoints(collected, centerX, spanW, estLh);
}

/**
 * Dewarp a band via bilinear vertical column-shear interpolation into `ocrCanvas`
 * (and invert luminance on dark-mode strips inside the same buffer pass).
 */
export function buildDewarpedOcrCanvas(params: {
  bandBuf: BandPixelBuffer;
  curve: LineCurve;
  refCenterX: number;
  maxOcrW: number;
  bgRgb: [number, number, number];
}): {
  canvas: HTMLCanvasElement;
  ocrW: number;
  ocrH: number;
  scaleXToSrc: number;
  scaleYToSrc: number;
  refY: number;
  maxAbsShift: number;
} {
  const { bandBuf, curve, refCenterX, maxOcrW, bgRgb } = params;
  const bandW = bandBuf.width;
  const bandH = bandBuf.height;
  const bandY0 = bandBuf.originY;
  const ocrW = bandW > maxOcrW ? maxOcrW : bandW;
  const ocrH = Math.max(1, Math.round((bandH * ocrW) / Math.max(1, bandW)));
  const scaleXToSrc = bandW / ocrW;
  const scaleYToSrc = bandH / ocrH;

  const refY = curve.evalY(clampNum(refCenterX, 0, bandW - 1));
  let maxAbsShift = 0;
  for (let ox = 0; ox < ocrW; ox += 4) {
    const sh = Math.abs(curve.evalY(ox * scaleXToSrc) - refY);
    if (sh > maxAbsShift) maxAbsShift = sh;
  }

  const canvas = document.createElement('canvas');
  canvas.width = ocrW;
  canvas.height = ocrH;
  const oCtx = canvas.getContext('2d', { willReadFrequently: true });
  if (!oCtx) {
    return { canvas, ocrW, ocrH, scaleXToSrc, scaleYToSrc, refY, maxAbsShift: 0 };
  }

  const imgData = oCtx.createImageData(ocrW, ocrH);
  const out = imgData.data;
  const src = bandBuf.data;
  const maxSrcY = bandY0 + bandH - 1;

  let lumSum = 0;
  let lumCount = 0;

  for (let ox = 0; ox < ocrW; ox++) {
    const srcXf = clampNum(ox * scaleXToSrc, 0, bandW - 1);
    const x0 = Math.floor(srcXf);
    const x1 = Math.min(bandW - 1, x0 + 1);
    const fx = srcXf - x0;
    const shiftY = maxAbsShift >= 0.5 ? curve.evalY(srcXf) - refY : 0;

    for (let oy = 0; oy < ocrH; oy++) {
      const srcYf = bandY0 + oy * scaleYToSrc + shiftY;
      const dIdx = (oy * ocrW + ox) * 4;

      if (srcYf < bandY0 || srcYf > maxSrcY) {
        out[dIdx] = bgRgb[0];
        out[dIdx + 1] = bgRgb[1];
        out[dIdx + 2] = bgRgb[2];
        out[dIdx + 3] = 255;
        continue;
      }

      const y0 = Math.floor(srcYf);
      const y1 = Math.min(maxSrcY, y0 + 1);
      const fy = srcYf - y0;

      const row0 = (y0 - bandY0) * bandW;
      const row1 = (y1 - bandY0) * bandW;
      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const r = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
      const g = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
      const b = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;

      out[dIdx] = r;
      out[dIdx + 1] = g;
      out[dIdx + 2] = b;
      out[dIdx + 3] = 255;

      if ((oy & 3) === 0 && (ox & 3) === 0) {
        lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
        lumCount += 1;
      }
    }
  }

  // Invert dark-mode bands so Tesseract reads bright ink on dark paper cleanly
  if (lumCount > 0 && lumSum / lumCount < 115) {
    for (let p = 0; p < out.length; p += 4) {
      out[p] = 255 - out[p];
      out[p + 1] = 255 - out[p + 1];
      out[p + 2] = 255 - out[p + 2];
    }
  }

  oCtx.putImageData(imgData, 0, 0);
  return { canvas, ocrW, ocrH, scaleXToSrc, scaleYToSrc, refY, maxAbsShift };
}

/**
 * Refine LineCurve using exact tight bottoms of non-descender OCR letters after
 * un-mapping dewarped OCR coordinates back onto the curved source canvas.
 */
export function refineLineCurveFromSymbols(params: {
  preCurve: LineCurve;
  symbols: Array<{
    text: string;
    confidence: number;
    tightBBox: BBox;
  }>;
  lineBBox: BBox;
  lineHeight: number;
  capHeight: number;
}): LineCurve {
  const { preCurve, symbols, lineBBox, lineHeight, capHeight } = params;
  const pts: StripPoint[] = [];

  for (const s of symbols) {
    if (s.confidence < 70) continue;
    if (!/^[A-Za-z0-9]$/.test(s.text) || /[gjpqyQ]/.test(s.text)) continue;
    const tb = s.tightBBox;
    const sw = tb.x1 - tb.x0;
    const sh = tb.y1 - tb.y0;
    if (sw < 1 || sh < 4) continue;
    if (sh > lineHeight * 1.45 || sh < lineHeight * 0.42) continue;

    pts.push({
      x: (tb.x0 + tb.x1) / 2,
      y: tb.y1,
      w: Math.max(0.5, s.confidence / 100),
      h: sh,
    });
  }

  const originX = (lineBBox.x0 + lineBBox.x1) / 2;
  const spanW = pts.length >= 2 ? pts[pts.length - 1].x - pts[0].x : 0;
  const descent = Math.max(2, Math.round(lineHeight * 0.28));

  if (pts.length >= 4 && spanW >= 35) {
    return fitCurveFromPoints(
      pts,
      originX,
      spanW,
      lineHeight,
      capHeight,
      descent,
    );
  }

  // Fallback: re-anchor preCurve vertical offset to detected non-descender baseline
  if (pts.length >= 1) {
    const offsets = pts.map((p) => p.y - preCurve.evalY(p.x));
    const medOff = median(offsets);
    return createLineCurve({
      a: preCurve.a,
      b: preCurve.b,
      c: preCurve.c + medOff,
      originX: preCurve.originX,
      lineHeight,
      ascent: capHeight,
      descent,
    });
  }

  return createLineCurve({
    a: preCurve.a,
    b: preCurve.b,
    c: preCurve.c,
    originX: preCurve.originX,
    lineHeight,
    ascent: capHeight,
    descent,
  });
}

/**
 * Fast global page skew detector (-10°..+10°): maximizes horizontal projection
 * variance of foreground ink pixels. Returns canvas rotation degrees to straighten
 * the document (returns 0 if image is already within ~0.2° of level).
 */
export function detectGlobalSkewAngle(sourceCanvas: HTMLCanvasElement): number {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  if (w < 40 || h < 40) return 0;

  const targetW = Math.min(480, w);
  const targetH = Math.max(40, Math.round((h * targetW) / w));
  const tmp = document.createElement('canvas');
  tmp.width = targetW;
  tmp.height = targetH;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 0;

  ctx.drawImage(sourceCanvas, 0, 0, targetW, targetH);
  const data = ctx.getImageData(0, 0, targetW, targetH).data;
  tmp.width = 0;
  tmp.height = 0;

  const lums = new Float32Array(targetW * targetH);
  const hist = new Int32Array(256);
  for (let i = 0; i < targetW * targetH; i++) {
    const off = i * 4;
    const lum = 0.299 * data[off] + 0.587 * data[off + 1] + 0.114 * data[off + 2];
    lums[i] = lum;
    hist[clampNum(Math.round(lum), 0, 255)] += 1;
  }

  // Median luminance serves as paper tone; accept darker-than-paper OR lighter-than-paper text
  const totalPx = targetW * targetH;
  let cum = 0;
  let paperLum = 255;
  for (let v = 0; v < 256; v++) {
    cum += hist[v];
    if (cum >= totalPx * 0.5) {
      paperLum = v;
      break;
    }
  }
  const isDarkBg = paperLum < 120;

  // Collect foreground ink points (excluding outer 4% border frame noise)
  const marginX = Math.floor(targetW * 0.04);
  const marginY = Math.floor(targetH * 0.04);
  const ptsX: number[] = [];
  const ptsY: number[] = [];
  const cx = targetW / 2;
  const cy = targetH / 2;

  for (let py = marginY; py < targetH - marginY; py++) {
    const rowOff = py * targetW;
    for (let px = marginX; px < targetW - marginX; px++) {
      const lum = lums[rowOff + px];
      const isInk = isDarkBg ? lum > paperLum + 32 : lum < paperLum - 32;
      if (isInk) {
        ptsX.push(px - cx);
        ptsY.push(py - cy);
      }
    }
  }

  if (ptsX.length < 80) return 0;

  // Cap sample count cleanly at ~14,000 points for < 15ms execution
  const stride = Math.max(1, Math.floor(ptsX.length / 14000));
  const sx: number[] = [];
  const sy: number[] = [];
  for (let i = 0; i < ptsX.length; i += stride) {
    sx.push(ptsX[i]);
    sy.push(ptsY[i]);
  }

  const binSize = 2;
  const maxDim = Math.ceil(Math.hypot(targetW, targetH));
  const numBins = Math.ceil(maxDim / binSize) + 4;
  const halfBins = numBins / 2;
  const bins = new Int32Array(numBins);

  const scoreAngle = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    bins.fill(0);

    for (let i = 0; i < sx.length; i++) {
      const yRot = sx[i] * sinA + sy[i] * cosA;
      const b = Math.floor(yRot / binSize + halfBins);
      if (b >= 0 && b < numBins) bins[b] += 1;
    }

    let energy = 0;
    for (let b = 0; b < numBins; b++) {
      const v = bins[b];
      if (v > 0) energy += v * v;
    }
    return energy;
  };

  // Coarse search: -10°..+10° every 0.5°
  let bestCoarseDeg = 0;
  let bestCoarseScore = scoreAngle(0);
  const zeroScore = bestCoarseScore;

  for (let deg = -10; deg <= 10.01; deg += 0.5) {
    const sc = scoreAngle(deg);
    if (sc > bestCoarseScore) {
      bestCoarseScore = sc;
      bestCoarseDeg = deg;
    }
  }

  // Fine search: ±0.6° every 0.1°
  let bestDeg = bestCoarseDeg;
  let bestScore = bestCoarseScore;
  for (
    let deg = Math.max(-10, bestCoarseDeg - 0.6);
    deg <= Math.min(10, bestCoarseDeg + 0.6) + 0.01;
    deg += 0.1
  ) {
    const rounded = Math.round(deg * 10) / 10;
    const sc = scoreAngle(rounded);
    if (sc > bestScore) {
      bestScore = sc;
      bestDeg = rounded;
    }
  }

  // Ignore negligible sub-pixel improvements on already-level documents
  if (Math.abs(bestDeg) < 0.2 || bestScore < zeroScore * 1.015) {
    return 0;
  }
  return Math.round(bestDeg * 10) / 10;
}

/**
 * Sample median paper background color from the four perimeter corners and
 * render a smoothly rotated canvas expanded cleanly to avoid corner cropping.
 */
export function rotateCanvasWithPaperBg(
  sourceCanvas: HTMLCanvasElement,
  angleDeg: number,
): HTMLCanvasElement {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const rad = (angleDeg * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));

  const newW = Math.max(1, Math.ceil(w * absCos + h * absSin));
  const newH = Math.max(1, Math.ceil(w * absSin + h * absCos));

  // Sample median corner/edge color so rotated triangles match scanned paper
  let bgCss = '#FFFFFF';
  const sCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (sCtx && w >= 8 && h >= 8) {
    const patches = [
      sCtx.getImageData(0, 0, Math.min(6, w), Math.min(6, h)).data,
      sCtx.getImageData(Math.max(0, w - 6), 0, Math.min(6, w), Math.min(6, h)).data,
      sCtx.getImageData(0, Math.max(0, h - 6), Math.min(6, w), Math.min(6, h)).data,
      sCtx.getImageData(Math.max(0, w - 6), Math.max(0, h - 6), Math.min(6, w), Math.min(6, h)).data,
    ];
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (const d of patches) {
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 128) continue;
        rs.push(d[i]);
        gs.push(d[i + 1]);
        bs.push(d[i + 2]);
      }
    }
    if (rs.length > 0) {
      bgCss = `rgb(${Math.round(median(rs))}, ${Math.round(median(gs))}, ${Math.round(median(bs))})`;
    }
  }

  const out = document.createElement('canvas');
  out.width = newW;
  out.height = newH;
  const oCtx = out.getContext('2d');
  if (oCtx) {
    oCtx.fillStyle = bgCss;
    oCtx.fillRect(0, 0, newW, newH);
    oCtx.save();
    oCtx.imageSmoothingEnabled = true;
    oCtx.imageSmoothingQuality = 'high';
    oCtx.translate(newW / 2, newH / 2);
    oCtx.rotate(rad);
    oCtx.drawImage(sourceCanvas, -w / 2, -h / 2);
    oCtx.restore();
  }
  return out;
}
