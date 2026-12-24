/* ------------------------------------------------------------------
   Image Processor — Convert Format & Strip Metadata.

   Accepts 1+ images. Converts between PNG, JPEG, and WebP via Canvas,
   which automatically strips EXIF/GPS metadata.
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

export const convertAction: ActionDefinition = {
  id: 'image.convert',
  label: 'Convert Format & Strip Metadata',
  description:
    'Convert between PNG, JPEG, and WebP. Canvas re-encode drops EXIF/GPS data.',
  icon: 'RotateCcw',
  categories: ['image'],
  minFiles: 1,
  options: [
    {
      key: 'format',
      label: 'Target format',
      type: 'select',
      default: 'webp',
      options: [
        { label: 'WebP', value: 'webp' },
        { label: 'PNG', value: 'png' },
        { label: 'JPEG', value: 'jpeg' },
      ],
    },
    {
      key: 'quality',
      label: 'Quality (lossy formats)',
      type: 'number',
      default: 92,
      placeholder: '1-100',
    },
  ],
  run: async (files, config = {}) => {
    const format = (config.format as string) || 'webp';
    const mime = formatToMime(format as 'png' | 'jpeg' | 'webp');
    const quality = (Number(config.quality) || 92) / 100;

    const results: Array<{ blob: Blob; filename: string }> = [];

    for (const file of files) {
      const ab = await readFileAsArrayBuffer(file.file);
      const img = await loadImageFromBytes(new Uint8Array(ab));
      const canvas = imageToCanvas(img);
      const blob = await canvasToBlob(canvas, mime, quality);
      results.push({ blob, filename: outName(file, format) });
    }

    return buildOutput(
      results,
      `Converted ${files.length} image${files.length === 1 ? '' : 's'} to ${format.toUpperCase()}.`,
    );
  },
};

export function registerConvertAction(): void {
  registry.register(convertAction);
}
