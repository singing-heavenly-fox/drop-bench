/* ------------------------------------------------------------------
   Image Processor — Images to PDF (`images-to-pdf`).

   Accepts 1+ images in the current FileTray order.
   Embeds PNG and JPEG directly via pdf-lib; auto-converts WebP/GIF
   via offscreen Canvas before embedding.
   ------------------------------------------------------------------ */

import { PDFDocument, PageSizes } from 'pdf-lib';
import type { ActionDefinition } from '../../core/types';
import { registry } from '../../core/registry';
import {
  canvasToBlob,
  imageToCanvas,
  loadImageFromBytes,
  readFileAsArrayBuffer,
} from './utils';

type PageSizeOption = 'fit' | 'a4' | 'letter';
type OrientationOption = 'auto' | 'portrait' | 'landscape';
type MarginOption = 'none' | 'small' | 'medium';

const MARGIN_PT: Record<MarginOption, number> = {
  none: 0,
  small: 24,
  medium: 48,
};

export const imagesToPdfAction: ActionDefinition = {
  id: 'images-to-pdf',
  label: 'Images to PDF',
  description:
    'Combine images in tray order into a single PDF with page size, orientation, and margin controls.',
  icon: 'Images',
  categories: ['image'],
  minFiles: 1,
  section: 'pdf-tools',
  options: [
    {
      key: 'pageSize',
      label: 'Page Size',
      type: 'select',
      default: 'fit',
      options: [
        { label: 'Fit to Image', value: 'fit' },
        { label: 'A4', value: 'a4' },
        { label: 'US Letter', value: 'letter' },
      ],
    },
    {
      key: 'orientation',
      label: 'Orientation',
      type: 'select',
      default: 'auto',
      options: [
        { label: 'Auto', value: 'auto' },
        { label: 'Portrait', value: 'portrait' },
        { label: 'Landscape', value: 'landscape' },
      ],
    },
    {
      key: 'margin',
      label: 'Margin',
      type: 'select',
      default: 'none',
      options: [
        { label: 'None', value: 'none' },
        { label: 'Small', value: 'small' },
        { label: 'Medium', value: 'medium' },
      ],
    },
  ],
  run: async (files, config = {}, onProgress) => {
    const pageSizeOpt = ((config.pageSize as string) || 'fit') as PageSizeOption;
    const orientationOpt = ((config.orientation as string) || 'auto') as OrientationOption;
    const marginOpt = ((config.margin as string) || 'none') as MarginOption;
    const marginPt = MARGIN_PT[marginOpt] ?? 0;

    const pdfDoc = await PDFDocument.create();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      onProgress?.(`Embedding image ${i + 1}/${files.length}...`);

      const ab = await readFileAsArrayBuffer(file.file);
      const rawBytes = new Uint8Array(ab);

      let embedded;
      if (file.trueMime === 'image/jpeg') {
        embedded = await pdfDoc.embedJpg(rawBytes);
      } else if (file.trueMime === 'image/png') {
        embedded = await pdfDoc.embedPng(rawBytes);
      } else {
        // Convert WebP / GIF / other browser-decodable images to PNG via offscreen Canvas
        const img = await loadImageFromBytes(rawBytes);
        const canvas = imageToCanvas(img);
        const pngBlob = await canvasToBlob(canvas, 'image/png', 1.0);
        const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
        embedded = await pdfDoc.embedPng(pngBytes);
      }

      const imgW = embedded.width;
      const imgH = embedded.height;

      let pageW: number;
      let pageH: number;

      if (pageSizeOpt === 'fit') {
        if (orientationOpt === 'landscape' && imgH > imgW) {
          pageW = imgH + marginPt * 2;
          pageH = imgW + marginPt * 2;
        } else if (orientationOpt === 'portrait' && imgW > imgH) {
          pageW = imgH + marginPt * 2;
          pageH = imgW + marginPt * 2;
        } else {
          pageW = imgW + marginPt * 2;
          pageH = imgH + marginPt * 2;
        }
      } else {
        const [baseW, baseH] =
          pageSizeOpt === 'letter' ? PageSizes.Letter : PageSizes.A4;
        const isLandscape =
          orientationOpt === 'landscape' ||
          (orientationOpt === 'auto' && imgW > imgH);
        pageW = isLandscape ? Math.max(baseW, baseH) : Math.min(baseW, baseH);
        pageH = isLandscape ? Math.min(baseW, baseH) : Math.max(baseW, baseH);
      }

      const page = pdfDoc.addPage([pageW, pageH]);
      const availW = Math.max(1, pageW - marginPt * 2);
      const availH = Math.max(1, pageH - marginPt * 2);
      const scale = Math.min(availW / imgW, availH / imgH);
      const drawW = imgW * scale;
      const drawH = imgH * scale;

      page.drawImage(embedded, {
        x: (pageW - drawW) / 2,
        y: (pageH - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    }

    const pdfBytes = await pdfDoc.save();
    const blob = new Blob([pdfBytes as unknown as BlobPart], {
      type: 'application/pdf',
    });
    const filename =
      files.length === 1
        ? `${files[0].name.replace(/\.[^/.]+$/, '')}.pdf`
        : 'images.pdf';

    return {
      files: [{ blob, filename }],
      summary: `Created ${filename} from ${files.length} image${files.length === 1 ? '' : 's'}.`,
    };
  },
};

export function registerImagesToPdfAction(): void {
  registry.register(imagesToPdfAction);
}
