/* ------------------------------------------------------------------
   PDF Processor — Split / Extract Pages.

   Requires 1 PDF. Accepts page-range syntax like "1-3, 5, 7-9", or a
   toggle to burst into individual pages (delivered as ZIP).
   ------------------------------------------------------------------ */

import type { ActionDefinition, ProcessOutput } from '../../core/types';
import { PDFDocument } from 'pdf-lib';
import { registry } from '../../core/registry';

function buildOutput(
  files: Array<{ blob: Blob; filename: string }>,
  summary: string,
): ProcessOutput {
  return { files, summary };
}

/** Parse "1-3, 5, 7-9" into 1-based page numbers, deduped & sorted. */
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

export const splitAction: ActionDefinition = {
  id: 'pdf.split',
  label: 'Split / Extract Pages',
  description:
    'Extract pages into one PDF, or toggle Burst for 1-page PDFs.',
  icon: 'Scissors',
  categories: ['pdf'],
  minFiles: 1,
  maxFiles: 1,
  options: [
    {
      key: 'pages',
      label: 'Pages',
      type: 'text',
      placeholder: 'e.g. 1-3, 5, 7-9 (blank = all pages when Burst is on)',
    },
    {
      key: 'burst',
      label: 'Burst into individual 1-page PDFs',
      type: 'checkbox',
      default: false,
    },
  ],
  run: async (files, config = {}) => {
    const file = files[0];
    const ab = await file.file.arrayBuffer();
    const pdf = await PDFDocument.load(ab, { ignoreEncryption: true });
    const total = pdf.getPageCount();

    const pagesInput = (config.pages as string) ?? '';
    const trimmed = pagesInput.trim();
    const burst = config.burst === true;

    let indices: number[];
    if (trimmed === '') {
      if (!burst) {
        throw new Error(
          'Enter page ranges (e.g. "1-3, 5") or turn on Burst to split all pages.',
        );
      }
      indices = Array.from({ length: total }, (_, i) => i + 1);
    } else {
      const parsed = parsePageRanges(trimmed, total);
      if (!parsed || parsed.length === 0) {
        throw new Error(
          `Invalid page range "${pagesInput}" (document has ${total} page${total === 1 ? '' : 's'}).`,
        );
      }
      indices = parsed;
    }

    const base = file.name.replace(/\.pdf$/i, '');

    // Burst mode: 1 separate PDF per selected page (or all pages if blank)
    if (burst) {
      const results: Array<{ blob: Blob; filename: string }> = [];
      for (const p of indices) {
        const single = await PDFDocument.create();
        const [copied] = await single.copyPages(pdf, [p - 1]);
        single.addPage(copied);
        const bytes = await single.save();
        results.push({
          blob: new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' }),
          filename: `${base}-page-${String(p).padStart(2, '0')}.pdf`,
        });
      }
      return buildOutput(
        results,
        `Burst ${indices.length} page${indices.length === 1 ? '' : 's'} into individual PDFs.`,
      );
    }

    // Extract mode: combine selected pages into a single PDF
    const extracted = await PDFDocument.create();
    const copiedPages = await extracted.copyPages(
      pdf,
      indices.map((p) => p - 1),
    );
    for (const page of copiedPages) {
      extracted.addPage(page);
    }
    const bytes = await extracted.save();
    const filename = `${base}-extracted.pdf`;
    return buildOutput(
      [
        {
          blob: new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' }),
          filename,
        },
      ],
      `Extracted ${indices.length} page${indices.length === 1 ? '' : 's'} into ${filename}.`,
    );
  },
};

export function registerSplitAction(): void {
  registry.register(splitAction);
}
