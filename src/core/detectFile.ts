/* ------------------------------------------------------------------
   Magic-byte file format sniffing (first 12 bytes) with MIME /
   extension / content fallback.

   Inspects the raw file signature so mislabeled / wrong-extension
   files are still identified correctly. Falls back to extension and
   content heuristics for JSON, CSV, and plain text.
   ------------------------------------------------------------------ */

export type FileCategory = 'image' | 'pdf' | 'csv' | 'json' | 'text' | 'unknown';

export interface DetectionResult {
  trueMime: string;
  category: FileCategory;
  method: 'magic' | 'extension' | 'content';
}

const SIGNATURES: Array<{
  bytes: number[];
  trueMime: string;
  category: FileCategory;
}> = [
  { bytes: [0x89, 0x50, 0x4e, 0x47], trueMime: 'image/png', category: 'image' },
  { bytes: [0xff, 0xd8, 0xff], trueMime: 'image/jpeg', category: 'image' },
  { bytes: [0x47, 0x49, 0x46, 0x38], trueMime: 'image/gif', category: 'image' },
  { bytes: [0x25, 0x50, 0x44, 0x46], trueMime: 'application/pdf', category: 'pdf' },
];

const EXTENSION_MAP: Record<string, { trueMime: string; category: FileCategory }> = {
  png: { trueMime: 'image/png', category: 'image' },
  jpg: { trueMime: 'image/jpeg', category: 'image' },
  jpeg: { trueMime: 'image/jpeg', category: 'image' },
  webp: { trueMime: 'image/webp', category: 'image' },
  gif: { trueMime: 'image/gif', category: 'image' },
  pdf: { trueMime: 'application/pdf', category: 'pdf' },
  csv: { trueMime: 'text/csv', category: 'csv' },
  json: { trueMime: 'application/json', category: 'json' },
  txt: { trueMime: 'text/plain', category: 'text' },
};

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  if (bytes.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

function extensionOf(fileName: string): string | undefined {
  return fileName.split('.').pop()?.toLowerCase();
}

/**
 * Detect the true category/MIME of a file.
 * `bytes` should be at least the first 12 bytes of the file (full file OK too).
 */
export function detectFile(
  file: File,
  bytes: Uint8Array,
): DetectionResult {
  // --- 1. Magic-byte sniffing (most reliable) ---
  // WebP: RIFF container header at 0, "WEBP" at offset 8.
  if (
    bytes.length >= 12 &&
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes.slice(8), [0x57, 0x45, 0x42, 0x50])
  ) {
    return { trueMime: 'image/webp', category: 'image', method: 'magic' };
  }
  for (const sig of SIGNATURES) {
    if (startsWith(bytes, sig.bytes)) {
      return { trueMime: sig.trueMime, category: sig.category, method: 'magic' };
    }
  }

  // --- 2. Extension fallback ---
  const ext = extensionOf(file.name);
  if (ext && EXTENSION_MAP[ext]) {
    return { ...EXTENSION_MAP[ext], method: 'extension' };
  }

  // --- 3. Content sniff for text-like files ---
  const head = new TextDecoder().decode(bytes.slice(0, 64));
  const trimmed = head.trim();
  if (trimmed.length > 0) {
    // JSON: starts with { or [
    if (/^[\[{]/.test(trimmed)) {
      return { trueMime: 'application/json', category: 'json', method: 'content' };
    }
    // CSV: looks like comma-separated header row
    if (/,/.test(trimmed.split('\n')[0] ?? '') && trimmed.split('\n').length >= 1) {
      return { trueMime: 'text/csv', category: 'csv', method: 'content' };
    }
    return { trueMime: 'text/plain', category: 'text', method: 'content' };
  }

  return {
    trueMime: file.type || 'application/octet-stream',
    category: 'unknown',
    method: 'extension',
  };
}
