/* ------------------------------------------------------------------
   Text/Data Processor — CSV ↔ JSON Converter.

   Bidirectional conversion using papaparse.
   ------------------------------------------------------------------ */

import type { ActionDefinition, DetectedFile, ProcessOutput } from '../../core/types';
import Papa from 'papaparse';
import { registry } from '../../core/registry';

function textBlob(text: string, mime: string): Blob {
  return new Blob([text], { type: mime });
}

function buildOutput(
  files: Array<{ blob: Blob; filename: string }>,
  summary: string,
): ProcessOutput {
  return { files, summary };
}

function outName(file: DetectedFile, ext: string): string {
  const base = file.name.replace(/\.[^/.]+$/, '');
  return `${base}.${ext}`;
}

export const csvJsonAction: ActionDefinition = {
  id: 'textData.csvJson',
  label: 'CSV ↔ JSON Converter',
  description: 'Bidirectional CSV/JSON conversion using PapaParse.',
  icon: 'FileType',
  categories: ['csv', 'json', 'text'],
  minFiles: 1,
  options: [
    {
      key: 'mode',
      label: 'Mode',
      type: 'select',
      default: 'csv-to-json',
      options: [
        { label: 'CSV to JSON', value: 'csv-to-json' },
        { label: 'JSON to CSV', value: 'json-to-csv' },
      ],
    },
  ],
  run: async (files, config = {}) => {
    const mode = (config.mode as string) || 'csv-to-json';
    const results: Array<{ blob: Blob; filename: string }> = [];

    for (const file of files) {
      const text = await file.file.text();
      let out: string;
      let ext: string;
      let mime: string;

      if (mode === 'csv-to-json') {
        const parsed = Papa.parse(text, { header: true, skipEmptyLines: true });
        if (parsed.errors.length > 0) {
          throw new Error(
            `CSV parse error in "${file.name}": ${parsed.errors[0].message}`,
          );
        }
        out = JSON.stringify(parsed.data, null, 2);
        ext = 'json';
        mime = 'application/json';
      } else {
        // json-to-csv
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch (err) {
          throw new Error(`Invalid JSON in "${file.name}": ${(err as Error).message}`);
        }
        const rows = Array.isArray(data) ? data : [data];
        const csv = Papa.unparse(rows);
        out = csv;
        ext = 'csv';
        mime = 'text/csv';
      }

      results.push({
        blob: textBlob(out, mime),
        filename: outName(file, ext),
      });
    }

    return buildOutput(
      results,
      `Converted ${files.length} file${files.length === 1 ? '' : 's'} (${mode}).`,
    );
  },
};

export function registerCsvJsonAction(): void {
  registry.register(csvJsonAction);
}
