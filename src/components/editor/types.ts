/* ------------------------------------------------------------------
   Shared contracts for the Individual File Editor Studio
   ------------------------------------------------------------------ */

import type { FileCategory } from '../../core/types';

export interface EditorHandle {
  /** Build and return the edited file Blob */
  exportBlob: () => Promise<Blob>;
  /** Reset all edits back to the original file */
  reset: () => void;
}

export interface EditorCommonProps {
  file: File;
  mime: string;
  filename: string;
  onDirtyChange: (dirty: boolean) => void;
  onEstimatedSizeChange: (bytes: number | null) => void;
  onErrorChange: (error: string | null) => void;
  onValidChange?: (valid: boolean) => void;
}

export const EDITABLE_CATEGORIES: ReadonlySet<FileCategory> = new Set([
  'image',
  'pdf',
  'json',
  'csv',
  'text',
]);

export function isEditableCategory(category: FileCategory): boolean {
  return EDITABLE_CATEGORIES.has(category);
}
