/* ------------------------------------------------------------------
   PDF Processor — Remove Watermark (`pdf-remove-watermark`).

   100% client-side watermark removal using pdf-lib:
     1. Strips /Watermark and /Stamp annotations from each page.
     2. Strips marked-content /Watermark artifact blocks (/Artifact ... BDC ... EMC).
     3. Removes `BT ... ET` text blocks matching optional Watermark Text
        and/or rotated / low-opacity watermark text blocks.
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
import type { ActionDefinition } from '../../core/types';
import { registry } from '../../core/registry';

/** Extract plain text fragments inside a PDF `BT ... ET` block */
function extractBlockText(block: string): string {
  const parts: string[] = [];
  // Literal strings (...) accounting for escaped parens
  const parenRe = /\(((?:\\.|[^\\()])*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = parenRe.exec(block)) !== null) {
    parts.push(
      m[1]
        .replace(/\\([()\\])/g, '$1')
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t'),
    );
  }
  // Hex strings <...> used by some generators
  const hexRe = /<([0-9A-Fa-f\s]{2,})>/g;
  while ((m = hexRe.exec(block)) !== null) {
    const clean = m[1].replace(/\s+/g, '');
    if (clean.length % 2 !== 0) continue;
    let decoded = '';
    for (let i = 0; i < clean.length; i += 2) {
      const code = parseInt(clean.slice(i, i + 2), 16);
      if (code >= 32 && code <= 126) decoded += String.fromCharCode(code);
    }
    if (decoded) parts.push(decoded);
  }
  return parts.join('');
}

/** Check if a `BT ... ET` block has a rotated text matrix (`a b c d e f Tm`) */
function isRotatedTextBlock(block: string): boolean {
  const tmRe =
    /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+Tm\b/g;
  let m: RegExpExecArray | null;
  while ((m = tmRe.exec(block)) !== null) {
    const b = Math.abs(Number(m[2]));
    const c = Math.abs(Number(m[3]));
    if (b > 0.08 && c > 0.08) return true;
  }
  return false;
}

/** Collect ExtGState resource names on a page that have fill/stroke opacity < 0.6 */
function collectLowOpacityStates(
  pageDict: PDFDict,
  context: PDFDocument['context'],
): Set<string> {
  const lowNames = new Set<string>();
  const resources = pageDict.lookupMaybe(PDFName.of('Resources'), PDFDict);
  if (!resources) return lowNames;
  const extGState = resources.lookupMaybe(PDFName.of('ExtGState'), PDFDict);
  if (!extGState) return lowNames;

  for (const [key, ref] of extGState.entries()) {
    const gs = context.lookupMaybe(ref, PDFDict);
    if (!gs) continue;
    const caObj = gs.lookup(PDFName.of('ca'));
    const CAObj = gs.lookup(PDFName.of('CA'));
    const ca = caObj instanceof PDFNumber ? caObj.asNumber() : 1;
    const CA = CAObj instanceof PDFNumber ? CAObj.asNumber() : 1;
    if (ca < 0.6 || CA < 0.6) {
      lowNames.add(key.toString().replace(/^\//, ''));
    }
  }
  return lowNames;
}

/** Clean a decoded PDF content stream string and return { cleaned, removedCount } */
function stripWatermarksFromStream(
  content: string,
  opts: {
    targetText: string;
    stripMarkedLayers: boolean;
    stripRotatedFaint: boolean;
    lowOpacityGs: Set<string>;
  },
): { cleaned: string; removedCount: number } {
  let out = content;
  let removedCount = 0;

  // 1. Strip marked-content /Watermark blocks (/Watermark ... BDC ... EMC)
  if (opts.stripMarkedLayers) {
    const markedRe = /\/(?:Artifact|OC)\b[^\n]*\/Watermark\b[\s\S]*?\bEMC\b/gi;
    out = out.replace(markedRe, () => {
      removedCount += 1;
      return '';
    });
  }

  // 2. Strip matching or rotated/faint `BT ... ET` text blocks
  const targetLower = opts.targetText.toLowerCase();
  const btEtRe = /\bBT\b[\s\S]*?\bET\b/g;

  out = out.replace(btEtRe, (block) => {
    const blockText = extractBlockText(block);
    if (targetLower && blockText.toLowerCase().includes(targetLower)) {
      removedCount += 1;
      return '';
    }

    if (opts.stripRotatedFaint) {
      const rotated = isRotatedTextBlock(block);
      let usesLowOpacity = false;
      if (opts.lowOpacityGs.size > 0) {
        for (const gsName of opts.lowOpacityGs) {
          if (new RegExp(`/${gsName}\\s+gs\\b`).test(block)) {
            usesLowOpacity = true;
            break;
          }
        }
      }
      if (rotated && (usesLowOpacity || blockText.trim().length > 0)) {
        removedCount += 1;
        return '';
      }
    }

    return block;
  });

  // Also check `q ... gs ... BT ... ET ... Q` wrappers where `gs` sits right outside `BT`
  if (opts.stripRotatedFaint && opts.lowOpacityGs.size > 0) {
    const gsGroupRe = /\bq\b[^Q]*?\bET\b\s*\bQ\b/g;
    out = out.replace(gsGroupRe, (group) => {
      let usesLow = false;
      for (const gsName of opts.lowOpacityGs) {
        if (new RegExp(`/${gsName}\\s+gs\\b`).test(group)) {
          usesLow = true;
          break;
        }
      }
      if (usesLow && isRotatedTextBlock(group)) {
        removedCount += 1;
        return '';
      }
      return group;
    });
  }

  return { cleaned: out, removedCount };
}

export const pdfRemoveWatermarkAction: ActionDefinition = {
  id: 'pdf-remove-watermark',
  label: 'Remove PDF Watermark',
  description:
    'Strip watermark/stamp annotations, watermark layers, and rotated or matching watermark text.',
  icon: 'Eraser',
  categories: ['pdf'],
  minFiles: 1,
  section: 'pdf-tools',
  options: [
    {
      key: 'watermarkText',
      label: 'Watermark Text (optional)',
      type: 'text',
      default: '',
      placeholder: 'e.g. CONFIDENTIAL, DRAFT (blank = auto-detect)',
    },
    {
      key: 'stripMarkedLayers',
      label: 'Remove watermark/stamp annotations & layers',
      type: 'checkbox',
      default: true,
    },
    {
      key: 'stripRotatedFaint',
      label: 'Remove rotated / low-opacity watermark text',
      type: 'checkbox',
      default: true,
    },
  ],
  run: async (files, config = {}, onProgress) => {
    const targetText = ((config.watermarkText as string) ?? '').trim();
    const stripMarkedLayers = config.stripMarkedLayers !== false;
    const stripRotatedFaint = config.stripRotatedFaint !== false;

    const results: Array<{ blob: Blob; filename: string }> = [];
    let totalRemoved = 0;

    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      const file = files[fIdx];
      const ab = await file.file.arrayBuffer();
      const doc = await PDFDocument.load(ab, { ignoreEncryption: true });
      const pages = doc.getPages();

      for (let i = 0; i < pages.length; i++) {
        onProgress?.(`Cleaning page ${i + 1}/${pages.length}...`);
        const page = pages[i];

        // A. Strip /Watermark and /Stamp annotations
        if (stripMarkedLayers) {
          const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
          if (annots) {
            for (let aIdx = annots.size() - 1; aIdx >= 0; aIdx--) {
              const annotDict = doc.context.lookupMaybe(annots.get(aIdx), PDFDict);
              if (!annotDict) continue;
              const subtype = annotDict.lookup(PDFName.of('Subtype'))?.toString();
              if (subtype === '/Watermark' || subtype === '/Stamp') {
                annots.remove(aIdx);
                totalRemoved += 1;
              }
            }
          }
        }

        // B. Clean page content streams
        const lowOpacityGs = collectLowOpacityStates(page.node, doc.context);
        const contentsObj = page.node.lookup(PDFName.of('Contents'));

        const cleanStream = (stream: PDFRawStream): PDFRawStream | null => {
          try {
            const rawBytes = decodePDFRawStream(stream).decode();
            const text = new TextDecoder('latin1').decode(rawBytes);
            const { cleaned, removedCount } = stripWatermarksFromStream(text, {
              targetText,
              stripMarkedLayers,
              stripRotatedFaint,
              lowOpacityGs,
            });
            if (removedCount === 0) return null;
            totalRemoved += removedCount;
            const outBytes = new Uint8Array(cleaned.length);
            for (let k = 0; k < cleaned.length; k++) {
              outBytes[k] = cleaned.charCodeAt(k) & 0xff;
            }
            return doc.context.flateStream(outBytes);
          } catch {
            return null;
          }
        };

        if (contentsObj instanceof PDFRawStream) {
          const replacement = cleanStream(contentsObj);
          if (replacement) {
            const ref = doc.context.register(replacement);
            page.node.set(PDFName.of('Contents'), ref);
          }
        } else if (contentsObj instanceof PDFArray) {
          for (let sIdx = 0; sIdx < contentsObj.size(); sIdx++) {
            const item = doc.context.lookup(contentsObj.get(sIdx));
            if (item instanceof PDFRawStream) {
              const replacement = cleanStream(item);
              if (replacement) {
                const ref = doc.context.register(replacement);
                contentsObj.set(sIdx, ref);
              }
            }
          }
        }
      }

      const outBytes = await doc.save();
      const base = file.name.replace(/\.pdf$/i, '');
      results.push({
        blob: new Blob([outBytes as unknown as BlobPart], {
          type: 'application/pdf',
        }),
        filename: `${base}-nowatermark.pdf`,
      });
    }

    return {
      files: results,
      summary:
        totalRemoved > 0
          ? `Removed ${totalRemoved} watermark element${totalRemoved === 1 ? '' : 's'} across ${files.length} PDF${files.length === 1 ? '' : 's'}.`
          : `Processed ${files.length} PDF${files.length === 1 ? '' : 's'} (no matching text/annotation watermarks found — if rasterized, use Whiteout in Edit Content).`,
    };
  },
};

export function registerPdfRemoveWatermarkAction(): void {
  registry.register(pdfRemoveWatermarkAction);
}
