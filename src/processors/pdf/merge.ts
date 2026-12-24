/* ------------------------------------------------------------------
   PDF Processor — Merge PDFs.

   Requires 2+ PDFs. Combines them in the current tray order using
   pdf-lib. Entirely in-browser.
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

export const mergeAction: ActionDefinition = {
  id: 'pdf.merge',
  label: 'Merge PDFs',
  description: 'Combine 2+ PDFs in the current tray order.',
  icon: 'FilePlus',
  categories: ['pdf'],
  minFiles: 2,
  run: async (files, _config = {}) => {
    const merged = await PDFDocument.create();

    for (const file of files) {
      const ab = await file.file.arrayBuffer();
      const source = await PDFDocument.load(ab, { ignoreEncryption: true });
      const copied = await merged.copyPages(source, source.getPageIndices());
      for (const page of copied) {
        merged.addPage(page);
      }
    }

    const pdfBytes = await merged.save();
    const blob = new Blob([pdfBytes as unknown as BlobPart], {
      type: 'application/pdf',
    });

    return buildOutput(
      [{ blob, filename: 'merged.pdf' }],
      `Merged ${files.length} PDFs into merged.pdf (${(blob.size / 1024).toFixed(1)} KB).`,
    );
  },
};

export function registerMergeAction(): void {
  registry.register(mergeAction);
}
