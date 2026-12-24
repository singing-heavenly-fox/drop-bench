/* ------------------------------------------------------------------
   Image Processor — Compress to Target Size.

   Accepts 1+ images. Binary-searches JPEG/WebP quality (0.05–1.0) so
   the encoded blob lands at or under the target KB. If even the lowest
   quality still exceeds the target, falls back to slight downscaling.
   Canvas encoding automatically strips EXIF/GPS metadata.
   ------------------------------------------------------------------ */

import type { ActionDefinition, DetectedFile, ProcessOutput } from '../../core/types';
import { registry } from '../../core/registry';
import {
  readFileAsArrayBuffer,
  loadImageFromBytes,
  imageToCanvas,
  canvasToBlob,
  formatToMime,
  formatExt,
} from './utils';

const KB = 1024;
const MIN_QUALITY = 0.05;
const MAX_QUALITY = 1.0;
const ITERATIONS = 12;
const DOWNSCALE_STEP = 0.9;

function outName(file: DetectedFile, format: string): string {
  const base = file.name.replace(/\.[^/.]+$/, '');
  return `${base}.${formatExt(format as 'png' | 'jpeg' | 'webp')}`;
}

function buildOutput(
  files: Array<{ blob: Blob; filename: string }>,
  summary: string,
): ProcessOutput {
  return { files, summary };
}

/** Binary-search quality so the encoded canvas is at or under targetKB. */
async function compressToTarget(
  canvas: HTMLCanvasElement,
  mime: string,
  targetBytes: number,
): Promise<{ blob: Blob; quality: number } | null> {
  let low = MIN_QUALITY;
  let high = MAX_QUALITY;
  let best: { blob: Blob; quality: number } | null = null;

  for (let i = 0; i < ITERATIONS; i++) {
    const mid = (low + high) / 2;
    const blob = await canvasToBlob(canvas, mime, mid);

    if (blob.size <= targetBytes) {
      best = { blob, quality: mid };
      low = mid; // try higher quality
    } else {
      high = mid; // too big, lower quality
    }
  }
  return best;
}

/** Downscale a canvas by a factor, returning a new canvas. */
function downscale(canvas: HTMLCanvasElement, factor: number): HTMLCanvasElement {
  const smaller = document.createElement('canvas');
  smaller.width = Math.max(1, Math.round(canvas.width * factor));
  smaller.height = Math.max(1, Math.round(canvas.height * factor));
  const ctx = smaller.getContext('2d')!;
  ctx.drawImage(canvas, 0, 0, smaller.width, smaller.height);
  return smaller;
}

export const compressAction: ActionDefinition = {
  id: 'image.compress',
  label: 'Compress to Target Size',
  description:
    'Shrink images to a target max size (KB) using quality binary search.',
  icon: 'Layout',
  categories: ['image'],
  minFiles: 1,
  options: [
    {
      key: 'targetKB',
      label: 'Target max size (KB)',
      type: 'number',
      default: 200,
      placeholder: 'e.g. 200',
    },
    {
      key: 'format',
      label: 'Output format',
      type: 'select',
      default: 'jpeg',
      options: [
        { label: 'JPEG', value: 'jpeg' },
        { label: 'WebP', value: 'webp' },
      ],
    },
  ],
  run: async (files, config = {}) => {
    const targetKB = Number(config.targetKB) || 200;
    const format = (config.format as string) || 'jpeg';
    const mime = formatToMime(format as 'png' | 'jpeg' | 'webp');
    const targetBytes = targetKB * KB;

    const results: Array<{ blob: Blob; filename: string }> = [];
    let totalBefore = 0;
    let totalAfter = 0;

    for (const file of files) {
      totalBefore += file.size;
      const ab = await readFileAsArrayBuffer(file.file);
      const img = await loadImageFromBytes(new Uint8Array(ab));
      const canvas = imageToCanvas(img);

      // Try quality search at native resolution.
      let result = await compressToTarget(canvas, mime, targetBytes);

      // Downscaling fallback: keep shrinking until we fit or hit a min size.
      let scale = 1.0;
      while (!result && scale > 0.25) {
        scale *= DOWNSCALE_STEP;
        const smaller = downscale(canvas, scale);
        result = await compressToTarget(smaller, mime, targetBytes);
      }

      if (!result) {
        // Last resort: lowest quality at smallest reasonable size.
        const smaller = downscale(canvas, 0.25);
        const blob = await canvasToBlob(smaller, mime, MIN_QUALITY);
        result = { blob, quality: MIN_QUALITY };
      }

      const blob = result.blob;
      totalAfter += blob.size;
      results.push({ blob, filename: outName(file, format) });
    }

    const savings = ((1 - totalAfter / Math.max(totalBefore, 1)) * 100).toFixed(0);
    return buildOutput(
      results,
      `Compressed ${files.length} image${files.length === 1 ? '' : 's'} to ≤${targetKB} KB (≈${savings}% smaller).`,
    );
  },
};

export function registerCompressAction(): void {
  registry.register(compressAction);
}
