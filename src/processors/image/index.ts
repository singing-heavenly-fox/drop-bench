/* ------------------------------------------------------------------
   Image Processor module — registers compress, convert, resize, images-to-pdf.
   ------------------------------------------------------------------ */

import { registerCompressAction } from './compress';
import { registerConvertAction } from './convert';
import { registerResizeAction } from './resize';
import { registerImagesToPdfAction } from './toPdf';
import { registerImageRemoveWatermarkAction } from './removeWatermark';

export function registerImageActions(): void {
  registerCompressAction();
  registerConvertAction();
  registerResizeAction();
  registerImagesToPdfAction();
  registerImageRemoveWatermarkAction();
}
