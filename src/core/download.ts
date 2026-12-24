/* ------------------------------------------------------------------
   Download helpers: single-file save, auto-ZIP batch, output delivery.
   All runs in-browser; zero network calls.
   ------------------------------------------------------------------ */

import JSZip from 'jszip';
import type { ProcessOutput } from './types';

/** Trigger a browser download of a single blob. Revokes the object URL. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Download each output file individually in its own format, lightly spaced. */
export async function downloadFilesIndividually(
  files: Array<{ blob: Blob; filename: string }>,
  onProgress?: (completed: number, total: number) => void,
  delayMs = 180,
): Promise<void> {
  for (let i = 0; i < files.length; i++) {
    downloadBlob(files[i].blob, files[i].filename);
    onProgress?.(i + 1, files.length);
    if (i < files.length - 1) {
      await new Promise((resolve) => window.setTimeout(resolve, delayMs));
    }
  }
}

/** Copy text to the clipboard. Returns false if the API is unavailable. */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Download a batch of output files as a single .zip via jszip. */
export async function downloadZip(
  files: Array<{ blob: Blob; filename: string }>,
  zipName = 'drop-bench.zip',
): Promise<void> {
  const zip = new JSZip();
  for (const f of files) {
    zip.file(f.filename, f.blob);
  }
  const content = await zip.generateAsync({ type: 'blob' });
  downloadBlob(content, zipName);
}

/**
 * Deliver a ProcessOutput to the user:
 *   - 1 file  -> direct download
 *   - 2+ files -> auto-bundle into a .zip
 */
export async function deliverOutput(output: ProcessOutput): Promise<void> {
  if (output.files.length === 0) return;
  if (output.files.length === 1) {
    downloadBlob(output.files[0].blob, output.files[0].filename);
  } else {
    await downloadZip(output.files, `drop-bench-${Date.now()}.zip`);
  }
}
