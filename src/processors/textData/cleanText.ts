/* ------------------------------------------------------------------
   Text/Data Processor — Bulk Text Cleaner.

   Works on .txt, .csv, or pasted text. Toggles for:
   trim whitespace, remove empty lines, deduplicate lines,
   strip smart quotes / invisible characters.
   ------------------------------------------------------------------ */

import type { ActionDefinition, DetectedFile, ProcessOutput } from '../../core/types';
import { registry } from '../../core/registry';

function textBlob(text: string): Blob {
  return new Blob([text], { type: 'text/plain' });
}

function buildOutput(
  files: Array<{ blob: Blob; filename: string }>,
  summary: string,
): ProcessOutput {
  return { files, summary };
}

function outName(file: DetectedFile): string {
  const base = file.name.replace(/\.[^/.]+$/, '');
  return `${base}.clean.txt`;
}

// Invisible / control characters except common whitespace
const INVISIBLE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200d\u2060\ufeff]/g;
// Smart quotes and related
const SMART_QUOTE_RE = /[\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f]/g;

export const cleanTextAction: ActionDefinition = {
  id: 'textData.cleanText',
  label: 'Bulk Text Cleaner',
  description:
    'Trim whitespace, remove empty lines, deduplicate, strip smart quotes/invisible chars.',
  icon: 'Text',
  categories: ['text', 'csv', 'json'],
  minFiles: 1,
  options: [
    {
      key: 'trimWhitespace',
      label: 'Trim whitespace',
      type: 'checkbox',
      default: true,
    },
    {
      key: 'removeEmptyLines',
      label: 'Remove empty lines',
      type: 'checkbox',
      default: true,
    },
    {
      key: 'deduplicate',
      label: 'Deduplicate lines',
      type: 'checkbox',
      default: false,
    },
    {
      key: 'stripSmartQuotes',
      label: 'Strip smart quotes / invisible chars',
      type: 'checkbox',
      default: true,
    },
  ],
  run: async (files, config = {}) => {
    const trimWhitespace = config.trimWhitespace !== false;
    const removeEmptyLines = config.removeEmptyLines !== false;
    const deduplicate = config.deduplicate === true;
    const stripSmartQuotes = config.stripSmartQuotes !== false;

    const results: Array<{ blob: Blob; filename: string }> = [];
    let totalLines = 0;
    let keptLines = 0;

    for (const file of files) {
      let text = await file.file.text();

      if (stripSmartQuotes) {
        text = text.replace(SMART_QUOTE_RE, '"').replace(INVISIBLE_RE, '');
      }

      const lines = text.split(/\r?\n/);
      totalLines += lines.length;
      const seen = new Set<string>();
      const kept: string[] = [];

      for (const line of lines) {
        let l = trimWhitespace ? line.trim() : line;
        if (removeEmptyLines && l === '') continue;
        if (deduplicate) {
          if (seen.has(l)) continue;
          seen.add(l);
        }
        kept.push(l);
        keptLines++;
      }

      let out = kept.join('\n');
      if (kept.length > 0) out += '\n';

      results.push({
        blob: textBlob(out),
        filename: outName(file),
      });
    }

    return buildOutput(
      results,
      `Cleaned ${files.length} file${files.length === 1 ? '' : 's'} (${keptLines}/${totalLines} lines kept).`,
    );
  },
};

export function registerCleanTextAction(): void {
  registry.register(cleanTextAction);
}
