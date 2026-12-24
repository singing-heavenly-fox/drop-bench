/* ------------------------------------------------------------------
   DropBench core types (Phase 1 architecture)
   ------------------------------------------------------------------ */

export type FileCategory = 'image' | 'pdf' | 'csv' | 'json' | 'text' | 'unknown';

export type ActionOptionType = 'number' | 'select' | 'text' | 'checkbox';

export interface DetectedFile {
  id: string;
  file: File;
  name: string;
  size: number;
  trueMime: string;
  category: FileCategory;
  previewUrl?: string;
  isEdited?: boolean;
}

export interface ActionOption {
  key: string;
  label: string;
  type: ActionOptionType;
  default?: string | number | boolean;
  placeholder?: string;
  options?: Array<{ label: string; value: string | number }>;
}

export interface ProcessOutputFile {
  blob: Blob;
  filename: string;
}

export interface ProcessOutput {
  files: ProcessOutputFile[];
  textPreview?: string;
  summary: string;
}

export type ActionSection = 'core' | 'pdf-tools';

export interface ActionDefinition {
  id: string;
  label: string;
  description: string;
  icon: string;
  categories: FileCategory[];
  minFiles: number;
  maxFiles?: number;
  /** Optional UI section grouping so related tools appear in separate tabs/sidebars */
  section?: ActionSection;
  options?: ActionOption[];
  run: (
    files: DetectedFile[],
    config: Record<string, unknown>,
    onProgress?: (status: string) => void,
  ) => Promise<ProcessOutput>;
}
