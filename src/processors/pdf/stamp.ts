/* ------------------------------------------------------------------
   PDF Processor — Stamp Watermark & Page Numbers (`pdf-stamp`).

   Optional centered 45° diagonal watermark text with configurable
   opacity (5%–50%, default 18%), plus optional page numbering
   ("1 / N") at Bottom Center or Bottom Right. Built with pdf-lib.
   ------------------------------------------------------------------ */

import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import type { ActionDefinition } from '../../core/types';
import { registry } from '../../core/registry';

function sanitizeWinAnsi(input: string): string {
  return input
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

export const pdfStampAction: ActionDefinition = {
  id: 'pdf-stamp',
  label: 'Stamp Watermark & Page Numbers',
  description:
    'Add a 45° diagonal watermark and/or "1 / N" page numbers.',
  icon: 'Stamp',
  categories: ['pdf'],
  minFiles: 1,
  section: 'pdf-tools',
  options: [
    {
      key: 'watermarkText',
      label: 'Watermark Text (optional)',
      type: 'text',
      default: '',
      placeholder: 'e.g. CONFIDENTIAL or DRAFT',
    },
    {
      key: 'opacity',
      label: 'Watermark Opacity (%)',
      type: 'number',
      default: 18,
    },
    {
      key: 'addPageNumbers',
      label: 'Add Page Numbers (1 / N)',
      type: 'checkbox',
      default: true,
    },
    {
      key: 'pageNumberPosition',
      label: 'Page Number Position',
      type: 'select',
      default: 'bottom-center',
      options: [
        { label: 'Bottom Center', value: 'bottom-center' },
        { label: 'Bottom Right', value: 'bottom-right' },
      ],
    },
  ],
  run: async (files, config = {}, onProgress) => {
    const watermarkRaw = ((config.watermarkText as string) ?? '').trim();
    const watermarkText = sanitizeWinAnsi(watermarkRaw);
    const opacityPct = Math.max(5, Math.min(50, Number(config.opacity) || 18));
    const opacity = opacityPct / 100;
    const addPageNumbers = config.addPageNumbers !== false;
    const position = (config.pageNumberPosition as string) || 'bottom-center';

    if (!watermarkText && !addPageNumbers) {
      throw new Error(
        'Enter watermark text or enable page numbers before running.',
      );
    }

    const results: Array<{ blob: Blob; filename: string }> = [];

    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      const file = files[fIdx];
      const ab = await file.file.arrayBuffer();
      const doc = await PDFDocument.load(ab, { ignoreEncryption: true });
      const boldFont = await doc.embedFont(StandardFonts.HelveticaBold);
      const regularFont = await doc.embedFont(StandardFonts.Helvetica);

      const pages = doc.getPages();
      const total = pages.length;

      for (let i = 0; i < total; i++) {
        onProgress?.(`Stamping page ${i + 1}/${total}...`);
        const page = pages[i];
        const box = page.getCropBox() ?? page.getMediaBox();

        // 1. Centered 45° diagonal watermark
        if (watermarkText) {
          const diag = Math.hypot(box.width, box.height);
          let size = Math.max(24, Math.min(72, diag * 0.065));
          const maxSpan = diag * 0.72;
          const textW = boldFont.widthOfTextAtSize(watermarkText, size);
          if (textW > maxSpan && textW > 0) {
            size = Math.max(14, size * (maxSpan / textW));
          }
          const finalW = boldFont.widthOfTextAtSize(watermarkText, size);
          const rad = Math.PI / 4;
          const cx = box.x + box.width / 2;
          const cy = box.y + box.height / 2;
          const x = cx - (finalW / 2) * Math.cos(rad) + (size * 0.35) * Math.sin(rad);
          const y = cy - (finalW / 2) * Math.sin(rad) - (size * 0.35) * Math.cos(rad);

          page.drawText(watermarkText, {
            x,
            y,
            size,
            font: boldFont,
            color: rgb(0.35, 0.35, 0.4),
            opacity,
            rotate: degrees(45),
          });
        }

        // 2. Page numbers ("1 / N")
        if (addPageNumbers) {
          const label = `${i + 1} / ${total}`;
          const numSize = 10;
          const labelW = regularFont.widthOfTextAtSize(label, numSize);
          const x =
            position === 'bottom-right'
              ? box.x + box.width - labelW - 28
              : box.x + (box.width - labelW) / 2;
          const y = box.y + 20;

          page.drawText(label, {
            x,
            y,
            size: numSize,
            font: regularFont,
            color: rgb(0.35, 0.35, 0.4),
            opacity: 0.85,
          });
        }
      }

      const outBytes = await doc.save();
      const base = file.name.replace(/\.pdf$/i, '');
      results.push({
        blob: new Blob([outBytes as unknown as BlobPart], {
          type: 'application/pdf',
        }),
        filename: `${base}-stamped.pdf`,
      });
    }

    return {
      files: results,
      summary: `Stamped ${files.length} PDF${files.length === 1 ? '' : 's'}.`,
    };
  },
};

export function registerPdfStampAction(): void {
  registry.register(pdfStampAction);
}
