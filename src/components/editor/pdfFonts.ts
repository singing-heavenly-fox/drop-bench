/* ------------------------------------------------------------------
   pdfFonts — 100% local embedded PDF font extraction, browser
   FontFace registration, custom .ttf/.otf font loading, and 300 DPI
   visual patch rendering for pixel-exact PDF editing.
   ------------------------------------------------------------------ */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  decodePDFRawStream,
} from 'pdf-lib';

export interface LoadedFontEntry {
  /** Normalized lookup key (also used to match source PDF fonts) */
  key: string;
  /** Human-readable display name (subset prefix stripped) */
  displayName: string;
  /** Source of the font bytes */
  source: 'pdf-embedded' | 'custom-file';
  /** Raw TTF/OTF bytes ready for pdfDoc.embedFont(bytes) */
  bytes: Uint8Array;
  /** Registered CSS FontFace family name for exact live-preview rendering */
  cssFamily: string;
  /** Set of Unicode code points present in the font (if parsed via fontkit) */
  glyphCheck?: (text: string) => { ok: boolean; missing: string[] };
}

/** Strip 6-letter PDF subset prefix like "ABCDEF+Inter-Bold" -> "Inter-Bold" */
export function stripSubsetPrefix(name: string): string {
  return name.replace(/^[A-Z]{6}\+/, '').replace(/^\//, '').trim();
}

/** Normalize font names for fuzzy matching between pdfjs & pdf-lib */
export function normalizeFontKey(name: string): string {
  return stripSubsetPrefix(name)
    .toLowerCase()
    .replace(/[\s,_+-]+/g, '');
}

/** Load a raw Uint8Array font into the browser's document.fonts registry */
export async function registerBrowserFontFace(
  cssFamily: string,
  bytes: Uint8Array,
): Promise<FontFace | null> {
  if (typeof FontFace === 'undefined' || !('fonts' in document)) return null;
  try {
    const face = new FontFace(cssFamily, bytes.slice(0).buffer);
    await face.load();
    document.fonts.add(face);
    return face;
  } catch {
    return null;
  }
}

/** Check whether an embedded font dictionary contains a usable TTF/OTF stream */
function extractFontBytesFromDict(
  fontDict: PDFDict,
  context: PDFDocument['context'],
): { rawName: string; bytes: Uint8Array } | null {
  try {
    const baseFontObj = fontDict.lookup(PDFName.of('BaseFont'));
    const rawName = baseFontObj ? baseFontObj.toString().replace(/^\//, '') : '';

    // Check direct FontDescriptor or Type0 DescendantFonts[0].FontDescriptor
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
    if (!descriptor) return null;

    // Prefer TrueType /FontFile2; skip raw PostScript Type1 (/FontFile)
    const rawObj = descriptor.lookup(PDFName.of('FontFile2'));
    if (!(rawObj instanceof PDFRawStream)) return null;

    const decoded = decodePDFRawStream(rawObj).decode();
    if (!decoded || decoded.length < 100) return null;

    return { rawName, bytes: decoded };
  } catch {
    return null;
  }
}

/**
 * Extract usable embedded TrueType fonts (/FontFile2) from the source PDF,
 * register them via FontFace for exact live-preview rendering, and inspect
 * available glyphs using lazy-loaded @pdf-lib/fontkit.
 */
export async function extractEmbeddedPdfFonts(
  pdfBytes: Uint8Array,
): Promise<{
  fonts: Record<string, LoadedFontEntry>;
  faces: FontFace[];
}> {
  const fonts: Record<string, LoadedFontEntry> = {};
  const faces: FontFace[] = [];

  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const context = doc.context;
    const seen = new Set<string>();

    // Lazy-load fontkit so initial app load stays lean
    const fontkitMod = await import('@pdf-lib/fontkit');
    const fontkit = (fontkitMod.default ?? fontkitMod) as {
      create: (bytes: Uint8Array) => {
        hasGlyphForCodePoint?: (cp: number) => boolean;
      };
    };

    for (let i = 0; i < doc.getPageCount(); i++) {
      const page = doc.getPage(i);
      const resources = page.node.lookupMaybe(PDFName.of('Resources'), PDFDict);
      if (!resources) continue;
      const fontMap = resources.lookupMaybe(PDFName.of('Font'), PDFDict);
      if (!fontMap) continue;

      for (const [, ref] of fontMap.entries()) {
        try {
          const fontDict = context.lookupMaybe(ref, PDFDict);
          if (!fontDict) continue;

          const extracted = extractFontBytesFromDict(fontDict, context);
          if (!extracted || !extracted.rawName) continue;

          const key = normalizeFontKey(extracted.rawName);
          if (!key || seen.has(key)) continue;
          seen.add(key);

          let glyphCheck: LoadedFontEntry['glyphCheck'];
          try {
            const parsed = fontkit.create(extracted.bytes);
            if (typeof parsed.hasGlyphForCodePoint === 'function') {
              glyphCheck = (text: string) => {
                const missingSet = new Set<string>();
                for (const ch of text) {
                  const cp = ch.codePointAt(0);
                  if (cp === undefined || ch === '\n' || ch === '\r' || ch === '\t') {
                    continue;
                  }
                  if (!parsed.hasGlyphForCodePoint!(cp)) {
                    missingSet.add(ch);
                  }
                }
                const missing = Array.from(missingSet);
                return { ok: missing.length === 0, missing };
              };
            }
          } catch {
            continue;
          }

          const cssFamily = `db-pdf-emb-${key.slice(0, 24)}-${i}`;
          const face = await registerBrowserFontFace(cssFamily, extracted.bytes);
          if (face) faces.push(face);

          fonts[key] = {
            key,
            displayName: stripSubsetPrefix(extracted.rawName),
            source: 'pdf-embedded',
            bytes: extracted.bytes,
            cssFamily: face ? cssFamily : '',
            glyphCheck,
          };
        } catch {
          // Skip unreadable font entry without aborting other fonts
        }
      }
    }
  } catch {
    // Graceful fallback to standard/patch rendering
  }

  return { fonts, faces };
}

/**
 * Load a user-selected local .ttf / .otf font file completely in browser memory.
 */
export async function loadCustomFontFile(
  file: File,
): Promise<{ entry: LoadedFontEntry; face: FontFace | null }> {
  const ab = await file.arrayBuffer();
  const bytes = new Uint8Array(ab);

  const fontkitMod = await import('@pdf-lib/fontkit');
  const fontkit = (fontkitMod.default ?? fontkitMod) as {
    create: (b: Uint8Array) => {
      hasGlyphForCodePoint?: (cp: number) => boolean;
    };
  };

  // Validate font file parses cleanly
  const parsed = fontkit.create(bytes);
  let glyphCheck: LoadedFontEntry['glyphCheck'];
  if (typeof parsed.hasGlyphForCodePoint === 'function') {
    glyphCheck = (text: string) => {
      const missingSet = new Set<string>();
      for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp === undefined || ch === '\n' || ch === '\r' || ch === '\t') {
          continue;
        }
        if (!parsed.hasGlyphForCodePoint!(cp)) {
          missingSet.add(ch);
        }
      }
      const missing = Array.from(missingSet);
      return { ok: missing.length === 0, missing };
    };
  }

  const baseName = file.name.replace(/\.(ttf|otf|woff2?)$/i, '');
  const key = `custom-${Date.now()}-${normalizeFontKey(baseName)}`;
  const cssFamily = `db-pdf-custom-${Date.now()}`;
  const face = await registerBrowserFontFace(cssFamily, bytes);

  return {
    entry: {
      key,
      displayName: baseName,
      source: 'custom-file',
      bytes,
      cssFamily: face ? cssFamily : '',
      glyphCheck,
    },
    face,
  };
}

/** Match a pdfjs font descriptor name against extracted embedded PDF fonts */
export function matchEmbeddedFont(
  fonts: Record<string, LoadedFontEntry>,
  realFontName?: string,
  pdfFontName?: string,
): LoadedFontEntry | null {
  const candidates = [realFontName, pdfFontName].filter(
    (s): s is string => Boolean(s && s.trim()),
  );
  for (const cand of candidates) {
    const k = normalizeFontKey(cand);
    if (fonts[k]) return fonts[k];
  }
  // Fuzzy substring match (handles trailing encoding suffixes)
  for (const cand of candidates) {
    const k = normalizeFontKey(cand);
    if (k.length < 4) continue;
    for (const entry of Object.values(fonts)) {
      if (entry.source === 'pdf-embedded' && (entry.key.includes(k) || k.includes(entry.key))) {
        return entry;
      }
    }
  }
  return null;
}

/** Decode a base64 data URL synchronously into a Uint8Array (no fetch/CSP issues) */
export function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) {
    throw new Error('Invalid image data URL.');
  }
  const b64 = dataUrl.slice(comma + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Render wrapped/auto-fitted text as a crisp ~300 DPI transparent PNG patch
 * using the browser's exact font stack (preserves emojis, non-Latin scripts,
 * system fonts, custom FontFaces, bold/italic, and letter spacing 1:1).
 */
export function renderTextPatchPng(opts: {
  lines: string[];
  fontSizePt: number;
  lineHeightPt: number;
  cssFont: string;
  bold: boolean;
  fontWeight?: number;
  italic: boolean;
  color: string;
  letterSpacingEm?: number;
  maxWidthPt: number;
}): { pngDataUrl: string; widthPt: number; heightPt: number } {
  const SCALE = 4; // 4 × 72 dpi = 288 DPI razor-sharp export patch
  const widthPt = Math.max(8, Math.ceil(opts.maxWidthPt));
  const totalHeightPt = Math.max(
    Math.ceil(opts.fontSizePt * 1.4),
    Math.ceil(opts.lines.length * opts.lineHeightPt + opts.fontSizePt * 0.45),
  );

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(widthPt * SCALE));
  canvas.height = Math.max(1, Math.ceil(totalHeightPt * SCALE));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to create 2D context for 300 DPI text patch.');
  }

  ctx.scale(SCALE, SCALE);
  ctx.clearRect(0, 0, widthPt, totalHeightPt);
  ctx.fillStyle = opts.color;
  ctx.textBaseline = 'alphabetic';
  const weight = opts.bold ? (opts.fontWeight && opts.fontWeight >= 600 ? opts.fontWeight : 700) : 400;
  ctx.font = `${opts.italic ? 'italic ' : ''}${weight} ${opts.fontSizePt}px ${opts.cssFont}`;
  if ('letterSpacing' in ctx && opts.letterSpacingEm) {
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing =
      `${opts.letterSpacingEm}em`;
  }

  const firstBaselinePt = opts.fontSizePt * 0.92;
  for (let i = 0; i < opts.lines.length; i++) {
    const line = opts.lines[i];
    if (!line) continue;
    ctx.fillText(line, 0, firstBaselinePt + i * opts.lineHeightPt);
  }

  const pngDataUrl = canvas.toDataURL('image/png');
  canvas.width = 0;
  canvas.height = 0;

  return {
    pngDataUrl,
    widthPt,
    heightPt: totalHeightPt,
  };
}
