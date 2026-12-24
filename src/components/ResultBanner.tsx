/* ------------------------------------------------------------------
   ResultBanner — elevated Output Dock rendered at the top of the
   right column when an action finishes.
   Before → After telemetry, text preview, separate download options
   (direct file, ZIP archive, download all individually, per-file
   direct download), Copy (text or single image), and "Send Back to
   Bench" chain workflow.
   ------------------------------------------------------------------ */

import { useCallback, useMemo, useState } from 'react';
import type { ProcessOutput } from '../core/types';
import {
  downloadBlob,
  downloadZip,
  downloadFilesIndividually,
  copyToClipboard,
} from '../core/download';
import { formatBytes } from './FileTray';
import { Icon } from './icons';
import { isEditableCategory } from './editor/types';
import type { FileCategory } from '../core/types';

interface ResultBannerProps {
  result: ProcessOutput;
  beforeBytes: number;
  onEditOutput: (index: number) => void;
  onSendBack: (files: ProcessOutput['files']) => void;
  onDismiss: () => void;
  disabled?: boolean;
}

function guessCategoryFromOutput(file: ProcessOutput['files'][number]): FileCategory {
  const mime = (file.blob.type || '').toLowerCase();
  const ext = file.filename.split('.').pop()?.toLowerCase() ?? '';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
    return 'image';
  }
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mime === 'application/json' || ext === 'json') return 'json';
  if (mime === 'text/csv' || ext === 'csv') return 'csv';
  if (mime.startsWith('text/') || ['txt', 'md', 'log'].includes(ext)) return 'text';
  return 'unknown';
}

function fileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) return 'FILE';
  return filename.slice(dot + 1).toUpperCase();
}

function buildZipName(files: ProcessOutput['files']): string {
  if (files.length === 1) {
    const base = files[0].filename.replace(/\.[^/.]+$/, '');
    return `${base}.zip`;
  }
  return `dropbench-${files.length}-files.zip`;
}

export function ResultBanner({
  result,
  beforeBytes,
  onEditOutput,
  onSendBack,
  onDismiss,
  disabled = false,
}: ResultBannerProps) {
  const [copied, setCopied] = useState(false);
  const [zipping, setZipping] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [individualProgress, setIndividualProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [showFiles, setShowFiles] = useState(true);

  const fileCount = result.files.length;
  const isMultiple = fileCount > 1;
  const afterBytes = result.files.reduce((sum, f) => sum + f.blob.size, 0);
  const singleFile = fileCount === 1 ? result.files[0] : null;
  const singleExt = singleFile ? fileExtension(singleFile.filename) : '';
  const isSingleImage =
    singleFile !== null && singleFile.blob.type.startsWith('image/');
  const canCopy = Boolean(result.textPreview) || isSingleImage;
  const isBusyDownloading = zipping || sharing || individualProgress !== null;

  const canShareFiles = useMemo(() => {
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.canShare !== 'function' ||
      typeof navigator.share !== 'function' ||
      fileCount === 0
    ) {
      return false;
    }
    try {
      const shareFiles = result.files.map(
        (f) =>
          new File([f.blob], f.filename, {
            type: f.blob.type || 'application/octet-stream',
          }),
      );
      return navigator.canShare({ files: shareFiles });
    } catch {
      return false;
    }
  }, [result.files, fileCount]);

  const canShareText =
    !canShareFiles &&
    Boolean(result.textPreview) &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function';

  const handleShare = useCallback(async () => {
    if (sharing || fileCount === 0) return;
    setSharing(true);
    try {
      if (canShareFiles) {
        const shareFiles = result.files.map(
          (f) =>
            new File([f.blob], f.filename, {
              type: f.blob.type || 'application/octet-stream',
            }),
        );
        await navigator.share({
          files: shareFiles,
          title: 'DropBench Output',
        });
      } else if (canShareText && result.textPreview) {
        await navigator.share({
          title: 'DropBench Output',
          text: result.textPreview,
        });
      }
    } catch {
      // User dismissed native share sheet cleanly
    } finally {
      setSharing(false);
    }
  }, [sharing, fileCount, canShareFiles, canShareText, result.files, result.textPreview]);

  const deltaPct =
    beforeBytes > 0 ? ((afterBytes - beforeBytes) / beforeBytes) * 100 : 0;
  const showSizeReduction =
    beforeBytes > 0 && afterBytes < beforeBytes && Math.abs(deltaPct) >= 0.5;
  const showSizeIncrease =
    beforeBytes > 0 && afterBytes > beforeBytes && Math.abs(deltaPct) >= 0.5;

  /** Download the single modified file directly in its own format */
  const handleDownloadDirect = useCallback(() => {
    if (!singleFile) return;
    downloadBlob(singleFile.blob, singleFile.filename);
  }, [singleFile]);

  /** Download one specific file from a batch directly in its own format */
  const handleDownloadOne = useCallback((file: ProcessOutput['files'][number]) => {
    downloadBlob(file.blob, file.filename);
  }, []);

  /** Bundle all output files (including splits) into a single ZIP */
  const handleDownloadZip = useCallback(async () => {
    if (fileCount === 0) return;
    setZipping(true);
    try {
      await downloadZip(result.files, buildZipName(result.files));
    } finally {
      setZipping(false);
    }
  }, [result.files, fileCount]);

  /** Download every output file individually in its native format */
  const handleDownloadAllIndividually = useCallback(async () => {
    if (fileCount === 0) return;
    setIndividualProgress({ done: 0, total: fileCount });
    try {
      await downloadFilesIndividually(result.files, (done, total) => {
        setIndividualProgress({ done, total });
      });
    } finally {
      window.setTimeout(() => setIndividualProgress(null), 350);
    }
  }, [result.files, fileCount]);

  const handleCopy = useCallback(async () => {
    let ok = false;
    if (result.textPreview) {
      ok = await copyToClipboard(result.textPreview);
    } else if (
      singleFile &&
      isSingleImage &&
      navigator.clipboard &&
      'ClipboardItem' in window
    ) {
      try {
        let blobToCopy = singleFile.blob;
        if (blobToCopy.type !== 'image/png') {
          const url = URL.createObjectURL(blobToCopy);
          try {
            const img = await new Promise<HTMLImageElement>((resolve, reject) => {
              const el = new Image();
              el.onload = () => resolve(el);
              el.onerror = reject;
              el.src = url;
            });
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d')?.drawImage(img, 0, 0);
            blobToCopy = await new Promise<Blob>((resolve, reject) => {
              canvas.toBlob(
                (b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))),
                'image/png',
              );
            });
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': blobToCopy }),
        ]);
        ok = true;
      } catch {
        ok = false;
      }
    }

    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  }, [result.textPreview, singleFile, isSingleImage]);

  return (
    <section
      aria-label="Output result"
      className="rounded-xl border border-emerald-500/30 bg-[#111216] shadow-[inset_0_1px_0_rgba(16,185,129,0.14),0_16px_36px_-18px_rgba(0,0,0,0.85)] overflow-hidden animate-bench-up"
    >
      {/* Header strip */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-emerald-500/15 bg-emerald-500/[0.04]">
        <div className="flex items-center gap-2">
          <Icon name="CheckCircle" size={14} strokeWidth={2.25} className="text-emerald-400" />
          <span className="font-mono text-[11px] font-medium tracking-widest uppercase text-emerald-400">
            Output Ready
          </span>
          <span className="text-zinc-600">·</span>
          <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
            {fileCount} {fileCount === 1 ? 'file' : 'files'}
          </span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          title="Dismiss result"
          aria-label="Dismiss result"
          className="p-1 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06] transition-colors cursor-pointer"
        >
          <Icon name="X" size={14} strokeWidth={2} />
        </button>
      </div>

      <div className="p-4 space-y-4">
        {/* Before → After Telemetry Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 font-mono text-sm sm:text-base font-medium tabular-nums">
              {beforeBytes > 0 && (
                <>
                  <span className="text-zinc-400">{formatBytes(beforeBytes)}</span>
                  <Icon name="ArrowRight" size={14} strokeWidth={2} className="text-zinc-600" />
                </>
              )}
              <span className="text-zinc-100 font-semibold">{formatBytes(afterBytes)}</span>
            </div>
            <p className="text-xs text-zinc-400">{result.summary}</p>
          </div>

          {showSizeReduction && (
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 font-mono text-xs font-semibold text-emerald-400 tabular-nums">
              {deltaPct.toFixed(1)}%
            </span>
          )}
          {showSizeIncrease && (
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-amber-500/10 border border-amber-500/25 font-mono text-xs font-medium text-amber-300 tabular-nums">
              +{deltaPct.toFixed(1)}%
            </span>
          )}
        </div>

        {/* Scrollable text preview */}
        {result.textPreview && (
          <div className="rounded-lg border border-white/[0.08] bg-[#09090B] max-h-48 overflow-auto p-3">
            <pre className="font-mono text-[11px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-words">
              {result.textPreview}
            </pre>
          </div>
        )}

        {/* Separate Download & Share Options */}
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2">
            {isMultiple ? (
              <>
                {/* 1. Download all files (including splits) as a single ZIP */}
                <button
                  type="button"
                  onClick={handleDownloadZip}
                  disabled={disabled || isBusyDownloading || fileCount === 0}
                  className="inline-flex items-center justify-center gap-2 min-h-[40px] sm:h-9 px-3.5 sm:px-4 rounded-lg text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Icon
                    name={zipping ? 'Loader2' : 'FileArchive'}
                    size={14}
                    strokeWidth={2.25}
                    className={zipping ? 'animate-spin' : ''}
                  />
                  <span>
                    {zipping ? 'Packing ZIP…' : `Download ZIP (${fileCount})`}
                  </span>
                </button>

                {/* 2. Download all files individually in their native format */}
                <button
                  type="button"
                  onClick={handleDownloadAllIndividually}
                  disabled={disabled || isBusyDownloading || fileCount === 0}
                  className="inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:h-9 px-3 sm:px-3.5 rounded-lg text-xs font-medium border border-white/[0.1] bg-[#181A20] text-zinc-200 hover:border-emerald-500/40 hover:text-emerald-200 hover:bg-emerald-500/[0.06] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Icon
                    name={individualProgress ? 'Loader2' : 'Download'}
                    size={14}
                    strokeWidth={2}
                    className={
                      individualProgress ? 'animate-spin text-emerald-400' : 'text-zinc-400'
                    }
                  />
                  <span>
                    {individualProgress
                      ? `${individualProgress.done}/${individualProgress.total}…`
                      : `Save All (${fileCount})`}
                  </span>
                </button>
              </>
            ) : (
              <>
                {/* 1. Directly download single modified file in its own format */}
                <button
                  type="button"
                  onClick={handleDownloadDirect}
                  disabled={disabled || isBusyDownloading || !singleFile}
                  className="inline-flex items-center justify-center gap-2 min-h-[40px] sm:h-9 px-3.5 sm:px-4 rounded-lg text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Icon name="Download" size={14} strokeWidth={2.25} />
                  <span>Download .{singleExt.toLowerCase()}</span>
                </button>

                {/* 2. Download single output wrapped as ZIP */}
                <button
                  type="button"
                  onClick={handleDownloadZip}
                  disabled={disabled || isBusyDownloading || !singleFile}
                  className="inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:h-9 px-3 sm:px-3.5 rounded-lg text-xs font-medium border border-white/[0.1] bg-[#181A20] text-zinc-200 hover:border-white/[0.18] hover:bg-[#1F222A] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Icon
                    name={zipping ? 'Loader2' : 'FileArchive'}
                    size={14}
                    strokeWidth={2}
                    className={zipping ? 'animate-spin text-amber-400' : 'text-zinc-400'}
                  />
                  <span>{zipping ? 'Packing…' : 'Download ZIP'}</span>
                </button>

                {/* 3. Edit single output directly */}
                {singleFile && isEditableCategory(guessCategoryFromOutput(singleFile)) && (
                  <button
                    type="button"
                    onClick={() => onEditOutput(0)}
                    disabled={disabled}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:h-9 px-3 sm:px-3.5 rounded-lg text-xs font-medium border border-amber-500/35 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 hover:border-amber-500/55 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Icon name="Pencil" size={13} strokeWidth={2} />
                    <span>Edit</span>
                  </button>
                )}
              </>
            )}

            {/* Native Mobile Share (Web Share API) */}
            {(canShareFiles || canShareText) && (
              <button
                type="button"
                onClick={handleShare}
                disabled={disabled || isBusyDownloading}
                className="inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:h-9 px-3 sm:px-3.5 rounded-lg text-xs font-medium border border-sky-500/35 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20 hover:border-sky-500/55 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Icon
                  name={sharing ? 'Loader2' : 'Share2'}
                  size={14}
                  strokeWidth={2}
                  className={sharing ? 'animate-spin' : ''}
                />
                <span>{sharing ? 'Sharing…' : 'Share'}</span>
              </button>
            )}

            {/* Copy text or single image */}
            {canCopy && (
              <button
                type="button"
                onClick={handleCopy}
                disabled={disabled}
                className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:h-9 px-3 sm:px-3.5 rounded-lg text-xs font-medium border transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  copied
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-white/[0.1] bg-[#181A20] text-zinc-200 hover:border-white/[0.18] hover:bg-[#1F222A]'
                }`}
              >
                <Icon
                  name={copied ? 'Check' : 'Copy'}
                  size={14}
                  strokeWidth={2}
                  className={copied ? 'text-emerald-400' : 'text-zinc-400'}
                />
                <span>{copied ? 'Copied!' : 'Copy'}</span>
              </button>
            )}

            {/* Chain workflow */}
            <button
              type="button"
              onClick={() => onSendBack(result.files)}
              disabled={disabled || fileCount === 0}
              className="col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1.5 min-h-[40px] sm:h-9 px-3.5 rounded-lg text-xs font-medium border border-white/[0.1] bg-[#181A20] text-zinc-200 hover:border-amber-500/40 hover:text-amber-200 hover:bg-amber-500/[0.06] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Icon name="CornerUpLeft" size={14} strokeWidth={2} className="text-zinc-400" />
              <span>Send Back to Bench</span>
            </button>
          </div>

          {/* Per-file direct download list when multiple files (e.g. splits or batch) */}
          {isMultiple && (
            <div className="rounded-lg border border-white/[0.07] bg-[#09090B] overflow-hidden">
              <button
                type="button"
                onClick={() => setShowFiles((prev) => !prev)}
                className="w-full flex items-center justify-between px-3 py-2 text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
                aria-expanded={showFiles}
              >
                <span className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
                  Individual Files ({fileCount})
                </span>
                <Icon
                  name="ChevronDown"
                  size={14}
                  strokeWidth={2}
                  className={`text-zinc-500 transition-transform duration-150 ${
                    showFiles ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {showFiles && (
                <ul className="divide-y divide-white/[0.05] border-t border-white/[0.06] max-h-48 overflow-y-auto">
                  {result.files.map((file, idx) => {
                    const editable = isEditableCategory(guessCategoryFromOutput(file));
                    return (
                      <li
                        key={`${file.filename}-${idx}`}
                        onDoubleClick={() => {
                          if (editable && !disabled) onEditOutput(idx);
                        }}
                        title={editable ? 'Double-click to edit' : undefined}
                        className="flex items-center gap-2 px-3 py-2 hover:bg-white/[0.03] transition-colors"
                      >
                        <span className="shrink-0 px-1.5 py-px rounded border border-white/[0.08] bg-[#111216] font-mono text-[9px] font-medium text-zinc-400">
                          {fileExtension(file.filename)}
                        </span>
                        <span
                          className="flex-1 min-w-0 font-mono text-[11px] text-zinc-200 truncate"
                          title={file.filename}
                        >
                          {file.filename}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-zinc-500 tabular-nums">
                          {formatBytes(file.blob.size)}
                        </span>
                        {editable && (
                          <button
                            type="button"
                            onClick={() => onEditOutput(idx)}
                            disabled={disabled}
                            title={`Edit ${file.filename}`}
                            aria-label={`Edit ${file.filename}`}
                            className="shrink-0 inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 sm:h-6 px-2.5 sm:px-2 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-amber-500/45 hover:text-amber-300 hover:bg-amber-500/[0.08] text-[10px] font-mono text-zinc-300 transition-colors cursor-pointer disabled:opacity-40"
                          >
                            <Icon name="Pencil" size={11} strokeWidth={2} />
                            <span>Edit</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDownloadOne(file)}
                          disabled={disabled}
                          title={`Download ${file.filename}`}
                          aria-label={`Download ${file.filename}`}
                          className="shrink-0 inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 sm:h-6 px-2.5 sm:px-2 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-emerald-500/40 hover:text-emerald-300 hover:bg-emerald-500/[0.08] text-[10px] font-mono text-zinc-300 transition-colors cursor-pointer disabled:opacity-40"
                        >
                          <Icon name="Download" size={11} strokeWidth={2.25} />
                          <span>Save</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
