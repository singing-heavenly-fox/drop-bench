/* ------------------------------------------------------------------
   PDF Processor — Strip PDF Metadata (`pdf-clean-meta`).

   Clears Title, Author, Subject, Keywords, Creator, Producer,
   creation/modification dates, and any embedded XMP Metadata stream.
   ------------------------------------------------------------------ */

import { PDFDocument, PDFName } from 'pdf-lib';
import type { ActionDefinition } from '../../core/types';
import { registry } from '../../core/registry';

export const pdfCleanMetaAction: ActionDefinition = {
  id: 'pdf-clean-meta',
  label: 'Strip PDF Metadata',
  description:
    'Remove Title, Author, Subject, Keywords, Creator, Producer, and timestamps.',
  icon: 'ShieldOff',
  categories: ['pdf'],
  minFiles: 1,
  section: 'pdf-tools',
  run: async (files, _config = {}, onProgress) => {
    const results: Array<{ blob: Blob; filename: string }> = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      onProgress?.(`Stripping metadata (${i + 1}/${files.length})...`);

      const ab = await file.file.arrayBuffer();
      const doc = await PDFDocument.load(ab, { ignoreEncryption: true });

      doc.setTitle('');
      doc.setAuthor('');
      doc.setSubject('');
      doc.setKeywords([]);
      doc.setCreator('');
      doc.setProducer('');

      // Clear CreationDate, ModDate, and catalog XMP Metadata stream if present
      const infoRef = doc.context.trailerInfo.Info;
      if (infoRef) {
        const infoDict = doc.context.lookup(infoRef);
        if (infoDict && 'delete' in infoDict && typeof infoDict.delete === 'function') {
          infoDict.delete(PDFName.of('CreationDate'));
          infoDict.delete(PDFName.of('ModDate'));
        }
      }
      doc.catalog.delete(PDFName.of('Metadata'));

      const outBytes = await doc.save({ updateFieldAppearances: false });
      const base = file.name.replace(/\.pdf$/i, '');
      results.push({
        blob: new Blob([outBytes as unknown as BlobPart], {
          type: 'application/pdf',
        }),
        filename: `${base}-clean.pdf`,
      });
    }

    return {
      files: results,
      summary: `Stripped metadata from ${files.length} PDF${files.length === 1 ? '' : 's'}.`,
    };
  },
};

export function registerPdfCleanMetaAction(): void {
  registry.register(pdfCleanMetaAction);
}
