/* ------------------------------------------------------------------
   DropBench — App
   Obsidian Precision Workbench. 100% local, zero uploads.
   ------------------------------------------------------------------ */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { PDFDocument } from 'pdf-lib';
import { registerImageActions } from './processors/image';
import { registerPdfActions } from './processors/pdf';
import { registerTextDataActions } from './processors/textData';
import { detectFile } from './core/detectFile';
import { registry } from './core/registry';
import { Dropzone, AddMoreDropBar, useGlobalPaste } from './components/Dropzone';
import { FileTray, formatBytes } from './components/FileTray';
import type { FileMeta } from './components/FileTray';
import { ActionDeck } from './components/ActionDeck';
import { ResultBanner } from './components/ResultBanner';
import { FileEditorModal } from './components/editor/FileEditorModal';
import { Icon } from './components/icons';
import type { DetectedFile, ActionDefinition, ProcessOutput } from './core/types';

// Register all Phase 1 processors once at module startup.
registerImageActions();
registerPdfActions();
registerTextDataActions();

const MAX_FILES = 25;

async function detectFromFile(file: File): Promise<DetectedFile> {
  const slice = file.slice(0, 12);
  const ab = await slice.arrayBuffer();
  const bytes = new Uint8Array(ab);
  const detection = detectFile(file, bytes);
  const id = uuidv4();
  const previewUrl =
    detection.category === 'image' ? URL.createObjectURL(file) : undefined;

  return {
    id,
    file,
    name: file.name,
    size: file.size,
    trueMime: detection.trueMime,
    category: detection.category,
    previewUrl,
  };
}

async function detectFromBlob(blob: Blob, filename: string): Promise<DetectedFile> {
  const file = new File([blob], filename, { type: blob.type });
  return detectFromFile(file);
}

/** Extract lightweight UI metadata (image dimensions or PDF page count) locally */
async function extractFileMeta(detected: DetectedFile): Promise<FileMeta | null> {
  if (detected.category === 'image' && detected.previewUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () =>
        resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = detected.previewUrl!;
    });
  }

  if (detected.category === 'pdf') {
    try {
      const ab = await detected.file.arrayBuffer();
      const doc = await PDFDocument.load(ab, { ignoreEncryption: true });
      return { pageCount: doc.getPageCount() };
    } catch {
      return null;
    }
  }

  return null;
}

function revokePreview(file: DetectedFile) {
  if (file.previewUrl) {
    URL.revokeObjectURL(file.previewUrl);
  }
}

export default function App() {
  const [files, setFiles] = useState<DetectedFile[]>([]);
  const [metadata, setMetadata] = useState<Record<string, FileMeta>>({});
  const [selected, setSelected] = useState<ActionDefinition | null>(null);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [currentResult, setCurrentResult] = useState<ProcessOutput | null>(null);
  const [lastBeforeBytes, setLastBeforeBytes] = useState<number>(0);
  const [processing, setProcessing] = useState(false);
  const [progressMessage, setProgressMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; kind: 'success' | 'error' } | null>(null);
  const [dragOverlay, setDragOverlay] = useState(false);
  const [mobileTab, setMobileTab] = useState<'files' | 'actions' | 'output'>('files');
  const [editingTarget, setEditingTarget] = useState<
    | { source: 'tray'; fileId: string }
    | { source: 'result'; index: number; detected: DetectedFile }
    | null
  >(null);

  const filesRef = useRef<DetectedFile[]>(files);
  filesRef.current = files;
  const dragDepthRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string, kind: 'success' | 'error') => {
    setToast({ msg, kind });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4000);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  /** Enrich newly added files with image dimensions / PDF page count asynchronously */
  const hydrateMetadata = useCallback((newFiles: DetectedFile[]) => {
    for (const df of newFiles) {
      extractFileMeta(df).then((meta) => {
        if (!meta) return;
        setMetadata((prev) => ({ ...prev, [df.id]: meta }));
      });
    }
  }, []);

  /** Add files (drop / picker / paste) */
  const addFiles = useCallback(
    async (fileList: File[]) => {
      const remaining = MAX_FILES - filesRef.current.length;
      if (remaining <= 0) {
        showToast(`Bench limit reached (${MAX_FILES} files max).`, 'error');
        return;
      }

      const slice = fileList.slice(0, remaining);
      const next = await Promise.all(slice.map(detectFromFile));
      if (next.length === 0) return;

      const combined = [...filesRef.current, ...next];
      setFiles(combined);
      hydrateMetadata(next);
      setCurrentResult(null);

      // Auto-select top recommended action when tray updates
      const matched = registry.getMatchingActions(combined);
      setSelected((prev) =>
        prev && matched.some((m) => m.id === prev.id) ? prev : (matched[0] ?? null),
      );

      if (fileList.length > remaining) {
        showToast(`Added ${next.length} files (limit of ${MAX_FILES} reached).`, 'error');
      }
    },
    [hydrateMetadata, showToast],
  );

  /** Global Ctrl/Cmd+V paste listener (paused while editor modal is open) */
  useGlobalPaste(addFiles, editingTarget === null);

  /** Tray mutations */
  const removeFile = useCallback((id: string) => {
    const existing = filesRef.current;
    const removed = existing.find((f) => f.id === id);
    if (removed) revokePreview(removed);

    const remaining = existing.filter((f) => f.id !== id);
    setFiles(remaining);
    setEditingTarget((prev) =>
      prev?.source === 'tray' && prev.fileId === id ? null : prev,
    );
    setMetadata((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setCurrentResult(null);

    const matched = registry.getMatchingActions(remaining);
    setSelected((prev) =>
      prev && matched.some((m) => m.id === prev.id) ? prev : (matched[0] ?? null),
    );
  }, []);

  const clearAll = useCallback(() => {
    filesRef.current.forEach(revokePreview);
    setFiles([]);
    setEditingTarget(null);
    setMetadata({});
    setSelected(null);
    setConfig({});
    setCurrentResult(null);
    setLastBeforeBytes(0);
    setMobileTab('files');
  }, []);

  const reorderFiles = useCallback((from: number, to: number) => {
    if (from === to) return;
    setFiles((prev) => {
      if (to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }, []);

  /** Reset config defaults whenever the selected action changes */
  useEffect(() => {
    if (selected) {
      const defaults: Record<string, unknown> = {};
      (selected.options ?? []).forEach((o) => {
        if (o.default !== undefined) defaults[o.key] = o.default;
      });
      setConfig(defaults);
    } else {
      setConfig({});
    }
  }, [selected?.id]);

  const setConfigField = useCallback((key: string, value: unknown) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
  }, []);

  /** Run the currently selected action */
  const runSelected = useCallback(async () => {
    if (!selected || files.length === 0 || processing) return;
    if (files.length < selected.minFiles) {
      showToast(`Requires at least ${selected.minFiles} file(s).`, 'error');
      return;
    }
    if (selected.maxFiles !== undefined && files.length > selected.maxFiles) {
      showToast(`Requires at most ${selected.maxFiles} file(s).`, 'error');
      return;
    }

    const beforeBytes = files.reduce((sum, f) => sum + f.size, 0);
    setProcessing(true);
    setProgressMessage(null);
    try {
      const result = await selected.run(files, config, (status) => {
        setProgressMessage(status);
      });
      setLastBeforeBytes(beforeBytes);
      setCurrentResult(result);
      setMobileTab('output');
    } catch (err) {
      showToast((err as Error).message || 'Action failed', 'error');
    } finally {
      setProcessing(false);
      setProgressMessage(null);
    }
  }, [selected, files, config, processing, showToast]);

  /** Chain workflow: replace current tray with processed output files */
  const sendBackToBench = useCallback(
    async (outputFiles: ProcessOutput['files']) => {
      if (outputFiles.length === 0) return;
      const oldFiles = filesRef.current;
      const next = await Promise.all(
        outputFiles.map((f) => detectFromBlob(f.blob, f.filename)),
      );
      oldFiles.forEach(revokePreview);
      setFiles(next);
      setMetadata({});
      hydrateMetadata(next);
      setCurrentResult(null);
      setLastBeforeBytes(0);

      const matched = registry.getMatchingActions(next);
      setSelected(matched[0] ?? null);
      setMobileTab('actions');
      showToast(
        `Loaded ${next.length} output ${next.length === 1 ? 'file' : 'files'} onto bench.`,
        'success',
      );
    },
    [hydrateMetadata, showToast],
  );

  /** Open an output file from ResultBanner directly in the editor studio */
  const handleEditOutput = useCallback(
    async (index: number) => {
      const target = currentResult?.files[index];
      if (!target) return;
      const detected = await detectFromBlob(target.blob, target.filename);
      setEditingTarget({ source: 'result', index, detected });
    },
    [currentResult],
  );

  /** Apply edited file in-place (either in tray or inside currentResult outputs) */
  const handleApplyEdit = useCallback(
    async (fileId: string, blob: Blob, newFilename: string) => {
      if (editingTarget?.source === 'result') {
        const resultIdx = editingTarget.index;
        revokePreview(editingTarget.detected);
        setCurrentResult((prev) => {
          if (!prev) return prev;
          const nextFiles = [...prev.files];
          if (!nextFiles[resultIdx]) return prev;
          nextFiles[resultIdx] = { blob, filename: newFilename };
          return {
            ...prev,
            files: nextFiles,
            summary: `Edited "${newFilename}".`,
          };
        });
        showToast(`Updated output "${newFilename}".`, 'success');
        return;
      }

      const existing = filesRef.current;
      const idx = existing.findIndex((f) => f.id === fileId);
      if (idx === -1) return;

      const oldFile = existing[idx];
      const replacementRaw = new File([blob], newFilename, {
        type: blob.type || oldFile.trueMime,
        lastModified: Date.now(),
      });
      const updated = await detectFromFile(replacementRaw);
      const nextItem: DetectedFile = { ...updated, isEdited: true };

      revokePreview(oldFile);

      const nextList = [...existing];
      nextList[idx] = nextItem;
      setFiles(nextList);
      setMetadata((prev) => {
        const copy = { ...prev };
        delete copy[fileId];
        return copy;
      });
      hydrateMetadata([nextItem]);
      setCurrentResult(null);

      const matched = registry.getMatchingActions(nextList);
      setSelected((prev) =>
        prev && matched.some((m) => m.id === prev.id) ? prev : (matched[0] ?? null),
      );
      showToast(`Applied edits to ${newFilename}.`, 'success');
    },
    [editingTarget, hydrateMetadata, showToast],
  );

  const handleCloseEditor = useCallback(() => {
    if (editingTarget?.source === 'result') {
      revokePreview(editingTarget.detected);
    }
    setEditingTarget(null);
  }, [editingTarget]);

  /** Save edited output as a new copy in the tray */
  const handleSaveAsCopy = useCallback(
    async (blob: Blob, newFilename: string) => {
      if (filesRef.current.length >= MAX_FILES) {
        showToast(`Bench limit reached (${MAX_FILES} files max).`, 'error');
        return;
      }
      const copyRaw = new File([blob], newFilename, { type: blob.type });
      const detected = await detectFromFile(copyRaw);
      const nextItem: DetectedFile = { ...detected, isEdited: true };
      const combined = [...filesRef.current, nextItem];
      setFiles(combined);
      hydrateMetadata([nextItem]);
      setCurrentResult(null);

      const matched = registry.getMatchingActions(combined);
      setSelected((prev) =>
        prev && matched.some((m) => m.id === prev.id) ? prev : (matched[0] ?? null),
      );
      showToast(`Saved copy "${newFilename}" to bench.`, 'success');
    },
    [hydrateMetadata, showToast],
  );

  /** Global viewport drag overlay (only reacts to external file drags) */
  useEffect(() => {
    if (editingTarget !== null) {
      dragDepthRef.current = 0;
      setDragOverlay(false);
      return;
    }
    const isFileDrag = (e: DragEvent) =>
      Boolean(e.dataTransfer?.types?.includes('Files'));

    const onDragEnter = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragOverlay(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
    };

    const onDragLeave = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragOverlay(false);
    };

    const onDrop = async (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragOverlay(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        await addFiles(Array.from(e.dataTransfer.files));
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [addFiles, editingTarget]);

  /** Global keyboard shortcuts: Escape & Enter (paused while editor modal is open) */
  useEffect(() => {
    if (editingTarget !== null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (currentResult) {
          setCurrentResult(null);
        } else if (files.length > 0) {
          clearAll();
        }
        return;
      }

      if (e.key === 'Enter' && selected && !processing) {
        const target = e.target as HTMLElement | null;
        if (!target) return;
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          tag === 'BUTTON' ||
          tag === 'A' ||
          target.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        runSelected();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected, files.length, currentResult, processing, editingTarget, runSelected, clearAll]);

  /** Revoke remaining preview object URLs strictly on component unmount */
  useEffect(() => {
    return () => {
      filesRef.current.forEach(revokePreview);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  const matchedActions = useMemo(
    () => registry.getMatchingActions(files),
    [files],
  );
  const editingFile =
    editingTarget?.source === 'tray'
      ? (files.find((f) => f.id === editingTarget.fileId) ?? null)
      : editingTarget?.source === 'result'
        ? editingTarget.detected
        : null;

  return (
    <div className="min-h-[100dvh] flex flex-col">
      {/* Global Full-Viewport Drag Overlay */}
      {dragOverlay && (
        <div
          className="fixed inset-0 z-50 bg-zinc-950/80 backdrop-blur-sm p-5 sm:p-8 flex items-center justify-center pointer-events-none animate-bench-in"
          aria-hidden="true"
        >
          <div className="w-full h-full rounded-2xl border-2 border-dashed border-amber-500/80 bg-amber-500/[0.03] flex items-center justify-center">
            <div className="flex flex-col items-center gap-3 px-8 py-6 rounded-2xl bg-[#111216] border border-amber-500/40 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_20px_50px_rgba(0,0,0,0.8)]">
              <div className="w-11 h-11 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center text-amber-400">
                <Icon name="Upload" size={20} strokeWidth={2} />
              </div>
              <span className="font-heading text-base font-semibold text-zinc-100">
                Release to add to bench
              </span>
              <span className="font-mono text-[11px] text-zinc-400">
                100% local · processed in memory
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Top Command Header */}
      <header className="sticky top-0 z-30 pt-safe border-b border-white/[0.07] bg-[#09090B]/90 backdrop-blur-md shrink-0">
        <div className="h-14 max-w-6xl mx-auto px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-4">
          {/* Left: Geometric anvil/hex SVG mark + Brand */}
          <div className="flex items-center gap-2 min-w-0">
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
              className="shrink-0"
            >
              <path
                d="M12 2L20.66 7V17L12 22L3.34 17V7L12 2Z"
                fill="#111216"
                stroke="#F59E0B"
                strokeWidth="1.75"
                strokeLinejoin="round"
              />
              <path
                d="M6.75 9.25H17.25L15.1 13.1H8.9L6.75 9.25Z"
                fill="#F59E0B"
              />
              <rect x="8.5" y="14.5" width="7" height="1.75" rx="0.875" fill="#F59E0B" />
            </svg>
            <div className="flex items-baseline gap-1.5 sm:gap-2">
              <span className="font-heading font-bold text-sm sm:text-[15px] tracking-tight text-zinc-100">
                DROPBENCH
              </span>
              <span className="hidden sm:inline text-zinc-700 font-mono text-xs select-none">/</span>
              <span className="hidden sm:inline font-mono text-[11px] text-zinc-500">v1.0</span>
            </div>
          </div>

          {/* Right: Local Sandbox Pill + Active Bench Counter & Clear */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <div
              title="100% processed locally in memory — 0 B sent over network"
              className="inline-flex items-center gap-1.5 sm:gap-2 px-2 sm:px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-[10px] sm:text-xs font-mono tabular-nums"
            >
              <span className="relative flex h-1.5 w-1.5 shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-400" />
              </span>
              <span className="hidden sm:inline">
                LOCAL SANDBOX ·{' '}
                {files.length > 0
                  ? `${formatBytes(totalSize)} LOADED (${files.length} ${files.length === 1 ? 'FILE' : 'FILES'})`
                  : '0 B LOADED'}
              </span>
              <span className="sm:hidden">
                LOCAL · {formatBytes(totalSize)}
              </span>
            </div>

            {files.length > 0 && (
              <>
                <span className="hidden lg:block w-px h-4 bg-white/[0.08]" />
                <span className="hidden lg:inline font-mono text-[11px] text-zinc-400 tabular-nums">
                  {files.length} {files.length === 1 ? 'file' : 'files'} ·{' '}
                  {formatBytes(totalSize)}
                </span>
                <button
                  type="button"
                  onClick={clearAll}
                  aria-label="Clear all files"
                  className="inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:min-h-0 sm:h-8 px-2.5 rounded-lg text-xs font-medium text-zinc-300 hover:text-zinc-100 hover:bg-white/[0.06] border border-white/[0.07] sm:border-transparent sm:hover:border-white/[0.08] transition-colors cursor-pointer"
                >
                  <Icon name="X" size={14} className="sm:hidden" />
                  <span>Clear</span>
                  <kbd className="hidden sm:inline-flex kbd-cap desktop-kbd-only">Esc</kbd>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Mobile Segmented Workbench Tabs (< lg) when files loaded */}
        {files.length > 0 && (
          <div className="lg:hidden border-t border-white/[0.06] bg-[#0B0C10]/95 px-3 py-1.5">
            <div className="grid grid-cols-3 gap-1 p-0.5 rounded-xl bg-[#09090B] border border-white/[0.08]">
              <button
                type="button"
                onClick={() => setMobileTab('files')}
                className={`min-h-[38px] px-2 rounded-lg font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                  mobileTab === 'files'
                    ? 'bg-amber-500 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Files ({files.length})
              </button>
              <button
                type="button"
                onClick={() => setMobileTab('actions')}
                className={`min-h-[38px] px-2 rounded-lg font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                  mobileTab === 'actions'
                    ? 'bg-amber-500 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Actions ({matchedActions.length})
              </button>
              <button
                type="button"
                disabled={!currentResult}
                onClick={() => setMobileTab('output')}
                className={`inline-flex items-center justify-center gap-1.5 min-h-[38px] px-2 rounded-lg font-mono text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                  mobileTab === 'output'
                    ? 'bg-emerald-500 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {currentResult && mobileTab !== 'output' && (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                )}
                <span>Output</span>
              </button>
            </div>
          </div>
        )}
      </header>

      {/* Main Content Area */}
      <main
        className={`flex-1 w-full max-w-6xl mx-auto px-3 sm:px-6 pb-safe ${
          files.length === 0
            ? 'flex items-center justify-center py-6 sm:py-16'
            : 'py-4 sm:py-8'
        }`}
      >
        {files.length === 0 ? (
          <Dropzone onFiles={addFiles} />
        ) : (
          <div className="w-full grid grid-cols-1 lg:grid-cols-12 gap-6 items-start animate-bench-up">
            {/* Left Column (5 cols): Add-More Bar + File Tray */}
            <div
              className={`lg:col-span-5 space-y-4 ${
                mobileTab === 'files' ? 'block' : 'hidden lg:block'
              }`}
            >
              <AddMoreDropBar
                onFiles={addFiles}
                disabled={files.length >= MAX_FILES}
                maxFiles={MAX_FILES}
              />
              <FileTray
                files={files}
                metadata={metadata}
                onEdit={(id) => setEditingTarget({ source: 'tray', fileId: id })}
                onRemove={removeFile}
                onReorder={reorderFiles}
              />

              {/* Mobile sticky 1-tap CTA from Files tab -> Actions tab */}
              {matchedActions.length > 0 && (
                <div className="lg:hidden sticky bottom-0 pt-3 pb-2 bg-gradient-to-t from-[#09090B] via-[#09090B]/95 to-transparent">
                  <button
                    type="button"
                    onClick={() => setMobileTab('actions')}
                    className="w-full min-h-[46px] px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_12px_30px_rgba(0,0,0,0.75)] cursor-pointer"
                  >
                    <span>Choose Action ({matchedActions.length})</span>
                    <Icon name="ArrowRight" size={16} strokeWidth={2.5} />
                  </button>
                </div>
              )}
            </div>

            {/* Right Column (7 cols): Output Dock + Smart Actions */}
            <div
              className={`lg:col-span-7 space-y-5 ${
                mobileTab === 'files' ? 'hidden lg:block' : 'block'
              }`}
            >
              {currentResult && (
                <div className={mobileTab === 'output' ? 'block' : 'hidden lg:block'}>
                  <ResultBanner
                    result={currentResult}
                    beforeBytes={lastBeforeBytes}
                    onEditOutput={handleEditOutput}
                    onSendBack={sendBackToBench}
                    onDismiss={() => {
                      setCurrentResult(null);
                      if (mobileTab === 'output') setMobileTab('actions');
                    }}
                    disabled={processing}
                  />
                </div>
              )}

              <div className={mobileTab === 'actions' ? 'block' : 'hidden lg:block'}>
                <ActionDeck
                  files={files}
                  selected={selected}
                  onSelect={setSelected}
                  config={config}
                  onConfigChange={setConfigField}
                  onRun={runSelected}
                  processing={processing}
                  progressMessage={progressMessage}
                />
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Individual File Editor Studio Modal */}
      {editingFile && (
        <FileEditorModal
          file={editingFile}
          onClose={handleCloseEditor}
          onApply={handleApplyEdit}
          onSaveAsCopy={handleSaveAsCopy}
        />
      )}

      {/* Toast notification */}
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 max-w-[calc(100vw-2rem)] flex items-center gap-2.5 pl-3.5 pr-2 py-2 rounded-xl bg-[#111216] border border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_16px_40px_rgba(0,0,0,0.85)] animate-bench-up"
        >
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              toast.kind === 'success' ? 'bg-emerald-400' : 'bg-rose-400'
            }`}
          />
          <span className="text-xs font-medium text-zinc-200 truncate">
            {toast.msg}
          </span>
          <button
            type="button"
            onClick={dismissToast}
            aria-label="Dismiss notification"
            className="p-1 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06] transition-colors cursor-pointer"
          >
            <Icon name="X" size={14} strokeWidth={2} />
          </button>
        </div>
      )}
    </div>
  );
}
