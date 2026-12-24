/* ------------------------------------------------------------------
   PDF Processor module — registers merge, split, pdf-to-images,
   pdf-stamp, and pdf-clean-meta.
   ------------------------------------------------------------------ */

import { registerMergeAction } from './merge';
import { registerSplitAction } from './split';
import { registerPdfToImagesAction } from './toImages';
import { registerPdfStampAction } from './stamp';
import { registerPdfCleanMetaAction } from './cleanMeta';
import { registerPdfRemoveWatermarkAction } from './removeWatermark';

export function registerPdfActions(): void {
  registerMergeAction();
  registerSplitAction();
  registerPdfToImagesAction();
  registerPdfStampAction();
  registerPdfCleanMetaAction();
  registerPdfRemoveWatermarkAction();
}
