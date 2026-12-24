/* ------------------------------------------------------------------
   Text/Data Processor — JSON Format / Minify / Validate.

   Pretty-print (2 spaces), minify, or validate JSON with clear error
   line feedback.
   ------------------------------------------------------------------ */

import type { ActionDefinition, DetectedFile, ProcessOutput } from '../../core/types';
import { registry } from '../../core/registry';

function textBlob(text: string): Blob {
  return new Blob([text], { type: 'application/json' });
}

function buildOutput(
  files: Array<{ blob: Blob; filename: string }>,
  summary: string,
  textPreview?: string,
): ProcessOutput {
  return { files, summary, textPreview };
}

function outName(file: DetectedFile, suffix: string): string {
  const base = file.name.replace(/\.[^/.]+$/, '');
  return `${base}${suffix}.json`;
}

export const jsonAction: ActionDefinition = {
  id: 'textData.json',
  label: 'JSON Format / Minify',
  description:
    'Pretty-print (2 spaces), minify, or validate JSON with error line feedback.',
  icon: 'Code',
  categories: ['json'],
  minFiles: 1,
  options: [
    {
      key: 'mode',
      label: 'Mode',
      type: 'select',
      default: 'format',
      options: [
        { label: 'Format (pretty print)', value: 'format' },
        { label: 'Minify', value: 'minify' },
        { label: 'Validate', value: 'validate' },
      ],
    },
  ],
  run: async (files, config = {}) => {
    const mode = (config.mode as string) || 'format';
    const results: Array<{ blob: Blob; filename: string }> = [];
    let textPreview: string | undefined;
    let summary = '';

    for (const file of files) {
      const text = await file.file.text();
      let out = '';
      let nameSuffix = '';
      try {
        const parsed = JSON.parse(text);

        switch (mode) {
          case 'format': {
            out = JSON.stringify(parsed, null, 2);
            nameSuffix = '.formatted';
            break;
          }
          case 'minify': {
            out = JSON.stringify(parsed);
            nameSuffix = '.min';
            break;
          }
          case 'validate': {
            out = JSON.stringify(parsed, null, 2);
            nameSuffix = '.valid';
            break;
          }
        }
      } catch (err) {
        const message = (err as Error).message;
        const lineMatch = message.match(/position (\d+)/);
        const pos = lineMatch ? Number(lineMatch[1]) : 0;
        const lines = text.split('\n');
        let lineNo = 1;
        let charNo = 1;
        let remaining = pos;
        for (const line of lines) {
          if (remaining <= line.length + 1) {
            charNo = remaining;
            break;
          }
          remaining -= line.length + 1;
          lineNo++;
        }
        throw new Error(
          `Invalid JSON in "${file.name}" at line ${lineNo}, col ${charNo}: ${message}`,
        );
      }

      results.push({
        blob: textBlob(out),
        filename: outName(file, nameSuffix),
      });
    }

    if (results.length === 1) {
      textPreview = new TextDecoder().decode(
        await results[0].blob.arrayBuffer(),
      ).slice(0, 500);
      summary = `JSON ${mode}ed for "${files[0].name}".`;
    } else {
      summary = `JSON ${mode}ed ${files.length} files.`;
    }

    return buildOutput(results, summary, textPreview);
  },
};

export function registerJsonAction(): void {
  registry.register(jsonAction);
}
