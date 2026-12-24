/* ------------------------------------------------------------------
   Image Processor — Remove Watermark (`image-remove-watermark`).

   100% client-side watermark removal for images:
     • Clean Faint Overlay: removes light/semi-transparent watermark
       text/logos on uniform backgrounds via luminance/saturation restore.
     • Trim Bottom Bar / Trim Top Bar: crops off corner/edge watermark
       banners (e.g., 5%–25% of height).
   ------------------------------------------------------------------ */

import type { ActionDefinition } from '../../core/types';
import { registry } from '../../core/registry';
import {
  canvasToBlob,
  imageToCanvas,
  loadImageFromBytes,
  readFileAsArrayBuffer,
} from './utils';

type CleanMode = 'faint-light' | 'faint-dark' | 'trim-bottom' | 'trim-top';

function outputFormatFor(mime: string): { targetMime: string; ext: string; quality: number } {
  if (mime === 'image/jpeg') return { targetMime: 'image/jpeg', ext: 'jpg', quality: 0.92 };
  if (mime === 'image/webp') return { targetMime: 'image/webp', ext: 'webp', quality: 0.92 };
  return { targetMime: 'image/png', ext: 'png', quality: 1.0 };
}

/**
 * Clean faint/semi-transparent gray/tinted watermark pixels on light or dark
 * backgrounds while keeping crisp high-contrast foreground content intact.
 */
function cleanFaintOverlay(
  canvas: HTMLCanvasElement,
  mode: 'faint-light' | 'faint-dark',
  strength: number,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height);
  const d = imgData.data;

  // Threshold tuned by strength (10..80)
  const norm = Math.max(10, Math.min(80, strength)) / 100;

  if (mode === 'faint-light') {
    // Background is white/near-white; faint watermark sits in light-mid gray band
    const minLum = 255 * (1 - norm * 0.72); // e.g. ~190 at strength 35
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 20) continue;
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum >= minLum && sat < 65) {
        d[i] = 255;
        d[i + 1] = 255;
        d[i + 2] = 255;
      }
    }
  } else {
    // Background is dark; faint watermark is slightly brighter low-contrast gray
    const maxLum = 255 * (norm * 0.68);
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 20) continue;
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum <= maxLum && sat < 55) {
        d[i] = 12;
        d[i + 1] = 12;
        d[i + 2] = 14;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

/** Crop off top or bottom watermark bar */
function trimEdgeBar(
  src: HTMLCanvasElement,
  edge: 'trim-bottom' | 'trim-top',
  pct: number,
): HTMLCanvasElement {
  const frac = Math.max(0.03, Math.min(0.35, pct / 100));
  const cutH = Math.round(src.height * frac);
  const keepH = Math.max(1, src.height - cutH);

  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = keepH;
  const ctx = out.getContext('2d')!;
  const sy = edge === 'trim-top' ? cutH : 0;
  ctx.drawImage(src, 0, sy, src.width, keepH, 0, 0, src.width, keepH);
  return out;
}

export const imageRemoveWatermarkAction: ActionDefinition = {
  id: 'image-remove-watermark',
  label: 'Remove Watermark',
  description:
    'Clean faint overlaid watermarks or trim corner/edge watermark bars (use Edit → Redact for spot removal).',
  icon: 'Eraser',
  categories: ['image'],
  minFiles: 1,
  section: 'core',
  options: [
    {
      key: 'mode',
      label: 'Removal Mode',
      type: 'select',
      default: 'faint-light',
      options: [
        { label: 'Faint on Light Bg', value: 'faint-light' },
        { label: 'Faint on Dark Bg', value: 'faint-dark' },
        { label: 'Trim Bottom Bar', value: 'trim-bottom' },
        { label: 'Trim Top Bar', value: 'trim-top' },
      ],
    },
    {
      key: 'strength',
      label: 'Strength / Trim %',
      type: 'number',
      default: 35,
    },
  ],
  run: async (files, config = {}, onProgress) => {
    const mode = ((config.mode as string) || 'faint-light') as CleanMode;
    const strength = Math.max(5, Math.min(80, Number(config.strength) || 35));

    const results: Array<{ blob: Blob; filename: string }> = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      onProgress?.(`Cleaning image ${i + 1}/${files.length}...`);

      const ab = await readFileAsArrayBuffer(file.file);
      const img = await loadImageFromBytes(new Uint8Array(ab));
      let canvas = imageToCanvas(img);

      if (mode === 'trim-bottom' || mode === 'trim-top') {
        const trimPct = Math.max(5, Math.min(30, Math.round(strength / 2.5)));
        canvas = trimEdgeBar(canvas, mode, trimPct);
      } else {
        cleanFaintOverlay(canvas, mode, strength);
      }

      const { targetMime, ext, quality } = outputFormatFor(file.trueMime);
      const blob = await canvasToBlob(canvas, targetMime, quality);
      const base = file.name.replace(/\.[^/.]+$/, '');
      results.push({
        blob,
        filename: `${base}-clean.${ext}`,
      });
    }

    return {
      files: results,
      summary: `Cleaned watermark on ${files.length} image${files.length === 1 ? '' : 's'}.`,
    };
  },
};

export function registerImageRemoveWatermarkAction(): void {
  registry.register(imageRemoveWatermarkAction);
}
