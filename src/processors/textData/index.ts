/* ------------------------------------------------------------------
   Text/Data Processor module — registers json, csvJson, cleanText.
   ------------------------------------------------------------------ */

import { registerJsonAction } from './json';
import { registerCsvJsonAction } from './csvJson';
import { registerCleanTextAction } from './cleanText';

export function registerTextDataActions(): void {
  registerJsonAction();
  registerCsvJsonAction();
  registerCleanTextAction();
}
