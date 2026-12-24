/* ------------------------------------------------------------------
   FileEditorModal — unified Obsidian Precision Workbench studio modal
   wrapping the category-specific editors (Image, PDF, JSON/TXT, CSV).
   ------------------------------------------------------------------ */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DetectedFile } from '../../core/types';
import { downloadBlob } from '../../core/download';
import { formatBytes } from '../FileTray';
import { Icon } from '../icons';
import { ImageEditor } from './ImageEditor';
import { PdfPageEditor } from './PdfPageEditor';
import { TextCodeEditor } from './TextCodeEditor';
import { CsvTableEditor } from './CsvTableEditor';
import type { EditorHandle } from './types';

interface FileEditorModalProps {
  file: DetectedFile;
  onClose: () => void;
  onApply: (fileId: string, blob: Blob, filename: string) => Promise<void>;
  onSaveAsCopy: (blob: Blob, filename: string) => Promise<void>;
}

function getExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

function formatBadge(mime: string, category: string): string {
  const sub = mime.split('/').pop()?.toLowerCase() ?? '';
  if (sub === 'jpeg') return 'JPG';
  if (sub === 'plain') return 'TXT';
  if (sub && sub !== 'octet-stream') return sub.toUpperCase();
  return category.toUpperCase();
}

export function FileEditorModal({
  file,
  onClose,
  onApply,
  onSaveAsCopy,
}: FileEditorModalProps) {
  const editorRef = useRef<EditorHandle>(null);

  const [filename, setFilename] = useState(file.name);
  const [dirty, setDirty] = useState(false);
  const [estimatedSize, setEstimatedSize] = useState<number | null>(file.size);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'apply' | 'copy' | 'download' | 'share' | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileRenameOpen, setMobileRenameOpen] = useState(false);

  const originalExt = useMemo(() => getExtension(file.name), [file.name]);
  const currentExt = useMemo(() => getExtension(filename.trim()), [filename]);
  const extChanged = Boolean(originalExt && currentExt !== originalExt);
  const nameDirty = filename.trim() !== file.name;
  const hasUnsaved = dirty || nameDirty;

  const badge = formatBadge(file.trueMime, file.category);

  const safeFilename = useCallback(() => {
    const trimmed = filename.trim();
    return trimmed.length > 0 ? trimmed : file.name;
  }, [filename, file.name]);

  const requestClose = useCallback(() => {
    if (busyAction) return;
    if (hasUnsaved && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onClose();
  }, [busyAction, hasUnsaved, confirmClose, onClose]);

  // Escape closes the modal (with lightweight inline confirm if unsaved)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (confirmClose) {
          setConfirmClose(false);
        } else {
          requestClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmClose, requestClose]);

  // Lock background scroll while modal is open
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const handleReset = useCallback(() => {
    editorRef.current?.reset();
    setFilename(file.name);
    setConfirmClose(false);
    setError(null);
  }, [file.name]);

  const handleDownload = useCallback(async () => {
    if (!editorRef.current || busyAction) return;
    setBusyAction('download');
    setError(null);
    try {
      const blob = await editorRef.current.exportBlob();
      downloadBlob(blob, safeFilename());
    } catch (err) {
      setError((err as Error).message || 'Export failed.');
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, safeFilename]);

  const handleSaveCopy = useCallback(async () => {
    if (!editorRef.current || busyAction) return;
    setBusyAction('copy');
    setError(null);
    try {
      const blob = await editorRef.current.exportBlob();
      await onSaveAsCopy(blob, safeFilename());
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Failed to save copy.');
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, safeFilename, onSaveAsCopy, onClose]);

  const handleApply = useCallback(async () => {
    if (!editorRef.current || busyAction) return;
    setBusyAction('apply');
    setError(null);
    try {
      const blob = await editorRef.current.exportBlob();
      await onApply(file.id, blob, safeFilename());
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Failed to apply changes.');
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, file.id, safeFilename, onApply, onClose]);

  const canShareApi =
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function';

  const handleShare = useCallback(async () => {
    if (!editorRef.current || busyAction) return;
    setBusyAction('share');
    setMobileMenuOpen(false);
    setError(null);
    try {
      const blob = await editorRef.current.exportBlob();
      const shareFile = new File([blob], safeFilename(), {
        type: blob.type || file.trueMime || 'application/octet-stream',
      });
      if (navigator.canShare?.({ files: [shareFile] })) {
        await navigator.share({ files: [shareFile], title: safeFilename() });
      } else {
        downloadBlob(blob, safeFilename());
      }
    } catch (err) {
      const name = (err as Error)?.name;
      if (name !== 'AbortError') {
        setError((err as Error).message || 'Share failed.');
      }
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, safeFilename, file.trueMime]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-0 md:p-4 bg-[#09090B]/90 backdrop-blur-md animate-bench-in"
      role="dialog"
      aria-modal="true"
      aria-label={`Editing ${file.name}`}
      onClick={requestClose}
    >
      <div
        className="w-full h-[100dvh] md:h-[88dvh] md:max-w-6xl rounded-none md:rounded-2xl bg-[#111216] border-0 md:border md:border-white/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_32px_90px_-20px_rgba(0,0,0,0.95)] flex flex-col overflow-hidden pt-safe pb-safe animate-bench-up"
        onClick={(e) => {
          e.stopPropagation();
          if (mobileMenuOpen) setMobileMenuOpen(false);
        }}
      >
        {/* Top Studio Bar — crisp single-row on mobile with overflow menu */}
        <header className="shrink-0 relative flex items-center justify-between gap-2 px-3 sm:px-4 py-2.5 md:py-3 border-b border-white/[0.08] bg-[#111216]">
          {/* Left: close + filename (tappable pill on < md, full inline input on md+) */}
          <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={requestClose}
              title="Close editor (Esc)"
              aria-label="Close editor"
              className="shrink-0 w-10 h-10 md:w-8 md:h-8 rounded-lg flex items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-400 hover:text-zinc-100 hover:border-white/[0.18] transition-colors cursor-pointer"
            >
              <Icon name="X" size={16} strokeWidth={2} />
            </button>

            {/* Mobile compact tappable filename button */}
            <button
              type="button"
              onClick={() => setMobileRenameOpen((v) => !v)}
              className="md:hidden min-w-0 flex-1 flex items-center gap-1.5 h-10 px-2.5 rounded-lg bg-[#09090B] border border-white/[0.09] text-left cursor-pointer"
            >
              <span className="font-mono text-xs text-zinc-100 truncate flex-1">
                {filename}
              </span>
              {hasUnsaved && (
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />
              )}
              <Icon name="Pencil" size={12} className="text-zinc-500 shrink-0" />
            </button>

            {/* Desktop inline filename editor */}
            <div className="hidden md:block min-w-0 flex-1 max-w-sm">
              <input
                type="text"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
                aria-label="Filename"
                className={`w-full h-8 px-2.5 rounded-lg bg-[#09090B] border text-xs font-mono text-zinc-100 focus:outline-none transition-colors ${
                  extChanged
                    ? 'border-amber-500/60 focus:border-amber-400'
                    : 'border-white/[0.09] focus:border-amber-500/60'
                }`}
              />
            </div>

            <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/[0.08] font-mono text-[10px] font-semibold text-zinc-300">
              {badge}
            </span>

            <span className="hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#09090B] border border-white/[0.07] font-mono text-[10px] text-zinc-400 tabular-nums">
              <span>{estimatedSize !== null ? `~${formatBytes(estimatedSize)}` : '—'}</span>
            </span>

            {hasUnsaved && (
              <span className="hidden lg:inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/25 font-mono text-[10px] font-medium text-amber-400">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                Unsaved
              </span>
            )}
          </div>

          {/* Right: Desktop full buttons + Mobile ⋯ overflow + Apply */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              onClick={handleReset}
              disabled={!hasUnsaved || busyAction !== null}
              className="hidden md:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-white/[0.09] bg-[#181A20] hover:border-white/[0.18] text-xs font-medium text-zinc-300 disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              <Icon name="RotateCcw" size={13} strokeWidth={2} />
              <span>Reset</span>
            </button>

            <button
              type="button"
              onClick={handleDownload}
              disabled={busyAction !== null}
              className="hidden md:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-white/[0.09] bg-[#181A20] hover:border-emerald-500/40 hover:text-emerald-300 text-xs font-medium text-zinc-200 disabled:opacity-45 cursor-pointer transition-colors"
            >
              <Icon
                name={busyAction === 'download' ? 'Loader2' : 'Download'}
                size={13}
                strokeWidth={2}
                className={busyAction === 'download' ? 'animate-spin' : ''}
              />
              <span>Download</span>
            </button>

            <button
              type="button"
              onClick={handleSaveCopy}
              disabled={busyAction !== null}
              className="hidden md:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-white/[0.09] bg-[#181A20] hover:border-white/[0.2] text-xs font-medium text-zinc-200 disabled:opacity-45 cursor-pointer transition-colors"
            >
              <Icon
                name={busyAction === 'copy' ? 'Loader2' : 'CopyPlus'}
                size={13}
                strokeWidth={2}
                className={busyAction === 'copy' ? 'animate-spin' : ''}
              />
              <span>Save as Copy</span>
            </button>

            {/* Mobile ⋯ overflow menu */}
            <div className="relative md:hidden">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setMobileMenuOpen((v) => !v);
                }}
                aria-label="More file actions"
                aria-expanded={mobileMenuOpen}
                className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.09] bg-[#181A20] text-zinc-200 cursor-pointer"
              >
                <Icon name="MoreVertical" size={16} />
              </button>

              {mobileMenuOpen && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-0 top-12 z-50 w-52 rounded-xl bg-[#16181E] border border-white/[0.12] shadow-[0_16px_40px_rgba(0,0,0,0.9)] p-1.5 space-y-1 animate-bench-in"
                >
                  <div className="px-2.5 py-1.5 flex items-center justify-between font-mono text-[10px] text-zinc-500 border-b border-white/[0.06]">
                    <span>{badge}</span>
                    <span className="tabular-nums">
                      {estimatedSize !== null ? `~${formatBytes(estimatedSize)}` : '—'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      void handleDownload();
                    }}
                    disabled={busyAction !== null}
                    className="w-full flex items-center gap-2.5 min-h-[42px] px-2.5 rounded-lg text-xs font-medium text-zinc-200 hover:bg-white/[0.06] cursor-pointer"
                  >
                    <Icon name="Download" size={14} className="text-emerald-400" />
                    <span>Download File</span>
                  </button>
                  {canShareApi && (
                    <button
                      type="button"
                      onClick={() => void handleShare()}
                      disabled={busyAction !== null}
                      className="w-full flex items-center gap-2.5 min-h-[42px] px-2.5 rounded-lg text-xs font-medium text-zinc-200 hover:bg-white/[0.06] cursor-pointer"
                    >
                      <Icon name="Share2" size={14} className="text-sky-400" />
                      <span>Share File</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      void handleSaveCopy();
                    }}
                    disabled={busyAction !== null}
                    className="w-full flex items-center gap-2.5 min-h-[42px] px-2.5 rounded-lg text-xs font-medium text-zinc-200 hover:bg-white/[0.06] cursor-pointer"
                  >
                    <Icon name="CopyPlus" size={14} className="text-amber-400" />
                    <span>Save as Copy</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      handleReset();
                    }}
                    disabled={!hasUnsaved || busyAction !== null}
                    className="w-full flex items-center gap-2.5 min-h-[42px] px-2.5 rounded-lg text-xs font-medium text-zinc-300 hover:bg-white/[0.06] disabled:opacity-35 cursor-pointer"
                  >
                    <Icon name="RotateCcw" size={14} className="text-zinc-400" />
                    <span>Reset Original</span>
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={handleApply}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 h-10 md:h-8 px-3.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-all cursor-pointer disabled:opacity-50"
            >
              <Icon
                name={busyAction === 'apply' ? 'Loader2' : 'Check'}
                size={14}
                strokeWidth={2.5}
                className={busyAction === 'apply' ? 'animate-spin' : ''}
              />
              <span className="md:hidden">Apply</span>
              <span className="hidden md:inline">Apply to Bench</span>
            </button>
          </div>
        </header>

        {/* Mobile inline filename edit popover bar */}
        {mobileRenameOpen && (
          <div className="md:hidden shrink-0 flex items-center gap-2 px-3 py-2 border-b border-white/[0.08] bg-[#0E0F13] animate-bench-in">
            <input
              type="text"
              autoFocus
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') {
                  e.stopPropagation();
                  setMobileRenameOpen(false);
                }
              }}
              aria-label="Edit filename"
              className="flex-1 min-w-0 h-10 px-3 rounded-lg bg-[#09090B] border border-amber-500/55 font-mono text-base text-zinc-100 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setMobileRenameOpen(false)}
              className="h-10 px-3.5 rounded-lg bg-amber-500 text-zinc-950 font-semibold text-xs cursor-pointer"
            >
              Done
            </button>
          </div>
        )}

        {/* Inline warnings / unsaved confirm strip */}
        {extChanged && (
          <div className="shrink-0 flex items-center gap-2 px-4 py-1.5 border-b border-amber-500/20 bg-amber-500/[0.06] text-[11px] font-mono text-amber-300">
            <Icon name="AlertTriangle" size={13} />
            <span>
              Extension changed from <strong>.{originalExt}</strong> to{' '}
              <strong>{currentExt ? `.${currentExt}` : '(none)'}</strong> — file bytes stay{' '}
              {badge} encoded.
            </span>
          </div>
        )}

        {confirmClose && (
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-rose-500/25 bg-rose-500/[0.08] text-xs">
            <span className="flex items-center gap-2 text-rose-200 font-medium">
              <Icon name="AlertCircle" size={14} className="text-rose-400" />
              Discard unsaved changes to <span className="font-mono">{file.name}</span>?
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmClose(false)}
                className="h-7 px-3 rounded-md bg-[#181A20] border border-white/[0.1] text-zinc-200 hover:bg-white/[0.08] cursor-pointer"
              >
                Keep Editing
              </button>
              <button
                type="button"
                onClick={onClose}
                className="h-7 px-3 rounded-md bg-rose-500 hover:bg-rose-400 text-zinc-950 font-semibold cursor-pointer"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-2 border-b border-rose-500/25 bg-rose-500/[0.08] font-mono text-[11px] text-rose-300">
            <span className="flex items-center gap-2">
              <Icon name="AlertTriangle" size={13} className="text-rose-400" />
              {error}
            </span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="p-0.5 text-rose-300 hover:text-white cursor-pointer"
            >
              <Icon name="X" size={13} />
            </button>
          </div>
        )}

        {/* Active Category Editor */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {file.category === 'image' && (
            <ImageEditor
              ref={editorRef}
              file={file.file}
              mime={file.trueMime}
              onDirtyChange={setDirty}
              onEstimatedSizeChange={setEstimatedSize}
              onErrorChange={setError}
            />
          )}

          {file.category === 'pdf' && (
            <PdfPageEditor
              ref={editorRef}
              file={file.file}
              onDirtyChange={setDirty}
              onEstimatedSizeChange={setEstimatedSize}
              onErrorChange={setError}
            />
          )}

          {(file.category === 'json' || file.category === 'text') && (
            <TextCodeEditor
              ref={editorRef}
              file={file.file}
              mime={file.trueMime}
              mode={file.category === 'json' ? 'json' : 'text'}
              onDirtyChange={setDirty}
              onEstimatedSizeChange={setEstimatedSize}
              onErrorChange={setError}
            />
          )}

          {file.category === 'csv' && (
            <CsvTableEditor
              ref={editorRef}
              file={file.file}
              mime={file.trueMime}
              onDirtyChange={setDirty}
              onEstimatedSizeChange={setEstimatedSize}
              onErrorChange={setError}
            />
          )}
        </div>
      </div>
    </div>
  );
}
