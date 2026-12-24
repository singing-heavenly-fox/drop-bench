/* ------------------------------------------------------------------
   PDF Processor — PDF to Images (`pdf-to-images`).

   Dynamically imports pdfjs-dist ONLY on run so initial bundle stays lean.
   Renders selected (or all) pages at 1x/2x/3x scale into PNG, JPEG, or WebP.
   ------------------------------------------------------------------ */

import type { ActionDefinition } from '../../core/types';
import { registry } from '../../core/registry';

function parsePageRanges(input: string, totalPages: number): number[] | null {
  const pages = new Set<number>();
  const parts = input.split(',').map((p) => p.trim()).filter(Boolean);

  for (const part of parts) {
    const range = part.split('-').map((s) => s.trim()).filter(Boolean);
    if (range.length === 1) {
      const n = Number(range[0]);
      if (!Number.isInteger(n) || n < 1 || n > totalPages) return null;
      pages.add(n);
    } else if (range.length === 2) {
      const start = Number(range[0]);
      const end = Number(range[1]);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end > totalPages ||
        start > end
      ) {
        return null;
      }
      for (let n = start; n <= end; n++) pages.add(n);
    } else {
      return null;
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

function formatToMime(fmt: string): { mime: string; ext: string; quality: number } {
  if (fmt === 'jpeg') return { mime: 'image/jpeg', ext: 'jpg', quality: 0.92 };
  if (fmt === 'webp') return { mime: 'image/webp', ext: 'webp', quality: 0.92 };
  return { mime: 'image/png', ext: 'png', quality: 1.0 };
}

export const pdfToImagesAction: ActionDefinition = {
  id: 'pdf-to-images',
  label: 'PDF to Images',
  description:
    'Render PDF pages to PNG, JPEG, or WebP at 1x–3x resolution (72–216 dpi).',
  icon: 'FileOutput',
  categories: ['pdf'],
  minFiles: 1,
  section: 'pdf-tools',
  options: [
    {
      key: 'format',
      label: 'Format',
      type: 'select',
      default: 'png',
      options: [
        { label: 'PNG', value: 'png' },
        { label: 'JPEG', value: 'jpeg' },
        { label: 'WebP', value: 'webp' },
      ],
    },
    {
      key: 'scale',
      label: 'Resolution / Scale',
      type: 'select',
      default: '2',
      options: [
        { label: '1x 72dpi', value: '1' },
        { label: '2x 144dpi', value: '2' },
        { label: '3x 216dpi', value: '3' },
      ],
    },
    {
      key: 'pages',
      label: 'Page Range (optional)',
      type: 'text',
      placeholder: 'e.g. 1-3, 5 (blank = all pages)',
    },
  ],
  run: async (files, config = {}, onProgress) => {
    const format = (config.format as string) || 'png';
    const scale = Math.max(1, Math.min(3, Number(config.scale) || 2));
    const pagesInput = ((config.pages as string) ?? '').trim();
    const { mime, ext, quality } = formatToMime(format);

    onProgress?.('Loading PDF renderer...');
    const pdfjsLib = await import('pdfjs-dist');
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url,
    ).toString();

    const results: Array<{ blob: Blob; filename: string }> = [];

    for (const file of files) {
      const ab = await file.file.arrayBuffer();
      const bytes = new Uint8Array(ab);
      const loadingTask = pdfjsLib.getDocument({ data: bytes });
      const pdfProxy = await loadingTask.promise;

      try {
        const total = pdfProxy.numPages;
        let indices: number[];
        if (pagesInput === '') {
          indices = Array.from({ length: total }, (_, i) => i + 1);
        } else {
          const parsed = parsePageRanges(pagesInput, total);
          if (!parsed || parsed.length === 0) {
            throw new Error(
              `Invalid page range "${pagesInput}" for "${file.name}" (${total} pages).`,
            );
          }
          indices = parsed;
        }

        const base = file.name.replace(/\.pdf$/i, '');
        const padLen = Math.max(2, String(total).length);

        for (let idx = 0; idx < indices.length; idx++) {
          const pageNum = indices[idx];
          onProgress?.(`Rendering page ${idx + 1}/${indices.length}...`);

          const page = await pdfProxy.getPage(pageNum);
          const viewport = page.getViewport({ scale });

          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          const ctx = canvas.getContext('2d');
          if (ctx && mime === 'image/jpeg') {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }

          await page.render({ canvas, viewport }).promise;
          const blob = await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(
              (b) => (b ? resolve(b) : reject(new Error('Image encoding failed'))),
              mime,
              quality,
            );
          });
          page.cleanup();

          results.push({
            blob,
            filename: `${base}_page-${String(pageNum).padStart(padLen, '0')}.${ext}`,
          });
        }
      } finally {
        await loadingTask.destroy();
      }
    }

    return {
      files: results,
      summary: `Rendered ${results.length} page image${results.length === 1 ? '' : 's'} (${format.toUpperCase()} @ ${scale}x).`,
    };
  },
};

export function registerPdfToImagesAction(): void {
  registry.register(pdfToImagesAction);
}
