/* ------------------------------------------------------------------
   Image Processor — Batch Resize.

   Accepts 1+ images. Max width/height input preserving aspect ratio.
   Encodes to the original detected format (JPEG/WebP default to JPEG
   quality 92; PNG stays PNG).
   ------------------------------------------------------------------ */

import type { ActionDefinition, ProcessOutput } from '../../core/types';
import { registry } from '../../core/registry';
import {
  readFileAsArrayBuffer,
  loadImageFromBytes,
  canvasToBlob,
} from './utils';

function extOf(fileName: string): string {
  return fileName.split('.').pop()?.toLowerCase() ?? '';
}

function buildOutput(
  files: Array<{ blob: Blob; filename: string }>,
  summary: string,
): ProcessOutput {
  return { files, summary };
}

export const resizeAction: ActionDefinition = {
  id: 'image.resize',
  label: 'Batch Resize',
  description: 'Resize images to a max width/height, preserving aspect ratio.',
  icon: 'Maximize',
  categories: ['image'],
  minFiles: 1,
  options: [
    {
      key: 'maxWidth',
      label: 'Max width (px)',
      type: 'number',
      default: 1920,
      placeholder: 'e.g. 1920',
    },
    {
      key: 'maxHeight',
      label: 'Max height (px)',
      type: 'number',
      default: 1080,
      placeholder: 'e.g. 1080',
    },
  ],
  run: async (files, config = {}) => {
    const maxW = Number(config.maxWidth) || 1920;
    const maxH = Number(config.maxHeight) || 1080;

    const results: Array<{ blob: Blob; filename: string }> = [];

    for (const file of files) {
      const ab = await readFileAsArrayBuffer(file.file);
      const img = await loadImageFromBytes(new Uint8Array(ab));

      const scale = Math.min(
        1,
        maxW / img.naturalWidth,
        maxH / img.naturalHeight,
      );

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const ext = extOf(file.name).toLowerCase();
      let mime: string;
      let quality: number;
      let outExt: string;

      if (ext === 'png') {
        mime = 'image/png';
        quality = 1.0;
        outExt = 'png';
      } else if (ext === 'webp') {
        mime = 'image/webp';
        quality = 0.92;
        outExt = 'webp';
      } else {
        mime = 'image/jpeg';
        quality = 0.92;
        outExt = 'jpg';
      }

      const blob = await canvasToBlob(canvas, mime, quality);
      results.push({
        blob,
        filename: file.name.replace(/\.[^/.]+$/, '') + '.' + outExt,
      });
    }

    return buildOutput(
      results,
      `Resized ${files.length} image${files.length === 1 ? '' : 's'} to ≤${maxW}×${maxH}.`,
    );
  },
};

export function registerResizeAction(): void {
  registry.register(resizeAction);
}
