/* ------------------------------------------------------------------
   Dropzone — tactile cutting-mat empty state, quick-paste text modal,
   and compact AddMoreDropBar for the active workbench left column.
   ------------------------------------------------------------------ */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';

interface DropzoneProps {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
}

const ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.csv,.json,.txt';

const FORMAT_LEGEND = [
  { label: 'PDF', dot: 'bg-rose-400' },
  { label: 'PNG / JPG / WEBP', dot: 'bg-sky-400' },
  { label: 'CSV / JSON', dot: 'bg-amber-400' },
  { label: 'TXT', dot: 'bg-violet-400' },
];

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

/** Detect whether pasted raw text is JSON, CSV, or plain text */
function fileFromPastedText(raw: string): File {
  const trimmed = raw.trim();
  if (/^[\[{]/.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      return new File([raw], 'pasted-data.json', { type: 'application/json' });
    } catch {
      // Still label .json if it looks like JSON so user can validate/fix line errors
      return new File([raw], 'pasted-data.json', { type: 'application/json' });
    }
  }
  const lines = trimmed.split(/\r?\n/);
  if (lines.length >= 2 && /,/.test(lines[0])) {
    const headerCols = lines[0].split(',').length;
    const secondCols = lines[1].split(',').length;
    if (headerCols >= 2 && secondCols === headerCols) {
      return new File([raw], 'pasted-table.csv', { type: 'text/csv' });
    }
  }
  return new File([raw], 'pasted-text.txt', { type: 'text/plain' });
}

/**
 * Attempt to read files/images/text via Async Clipboard API (for phone tap-paste
 * where Ctrl+V does not exist). Returns fallbackToModal=true on denial/empty.
 */
async function readClipboardToFiles(): Promise<{
  files: File[];
  fallbackToModal: boolean;
}> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return { files: [], fallbackToModal: true };
  }

  const collected: File[] = [];
  try {
    if (typeof navigator.clipboard.read === 'function') {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          const blob = await item.getType(imgType);
          const ext = imgType.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
          collected.push(
            new File([blob], `clipboard-${Date.now()}.${ext}`, { type: imgType }),
          );
          continue;
        }
        if (item.types.includes('text/plain')) {
          const blob = await item.getType('text/plain');
          const txt = await blob.text();
          if (txt.trim()) collected.push(fileFromPastedText(txt));
        }
      }
      if (collected.length > 0) {
        return { files: collected, fallbackToModal: false };
      }
    }
  } catch {
    // Try readText fallback before opening modal
  }

  try {
    if (typeof navigator.clipboard.readText === 'function') {
      const txt = await navigator.clipboard.readText();
      if (txt && txt.trim()) {
        return { files: [fileFromPastedText(txt)], fallbackToModal: false };
      }
    }
  } catch {
    return { files: [], fallbackToModal: true };
  }

  return { files: [], fallbackToModal: true };
}

function QuickPasteModal({
  pasteText,
  onChangeText,
  onClose,
  onSubmit,
  isMac,
}: {
  pasteText: string;
  onChangeText: (next: string) => void;
  onClose: () => void;
  onSubmit: () => void;
  isMac: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const id = window.setTimeout(() => textareaRef.current?.focus(), 40);
    return () => window.clearTimeout(id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        onSubmit();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, onSubmit]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-zinc-950/80 backdrop-blur-sm animate-bench-in"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="paste-modal-title"
    >
      <div
        className="w-full max-w-xl max-h-[92dvh] rounded-t-2xl sm:rounded-2xl bg-[#111216] border-t sm:border border-white/[0.1] shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_28px_70px_-20px_rgba(0,0,0,0.9)] overflow-hidden flex flex-col pb-safe animate-bench-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5">
            <span className="w-7 h-7 rounded-lg flex items-center justify-center bg-[#181A20] border border-white/[0.08] text-amber-400">
              <Icon name="ClipboardPaste" size={15} strokeWidth={1.75} />
            </span>
            <div>
              <h2
                id="paste-modal-title"
                className="font-heading text-sm font-semibold text-zinc-100"
              >
                Paste raw text, JSON, or CSV
              </h2>
              <p className="text-[11px] text-zinc-500 font-mono">
                Format auto-detected locally in memory
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="w-10 h-10 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06] transition-colors cursor-pointer"
          >
            <Icon name="X" size={16} strokeWidth={2} />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-3">
          <textarea
            ref={textareaRef}
            value={pasteText}
            onChange={(e) => onChangeText(e.target.value)}
            rows={8}
            placeholder={'{"name": "DropBench", "local": true}\n\n— or paste CSV rows / messy text to clean...'}
            spellCheck={false}
            className="w-full rounded-xl bg-[#09090B] border border-white/[0.08] focus:border-amber-500/60 focus:outline-none focus:ring-1 focus:ring-amber-500/30 p-3.5 font-mono text-base sm:text-xs text-zinc-200 placeholder:text-zinc-600 leading-relaxed resize-y"
          />

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[11px] font-mono text-zinc-500 flex items-center gap-1.5 tabular-nums min-w-0 truncate">
              {pasteText.trim() ? (
                <>
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />
                  <span className="truncate">
                    {fileFromPastedText(pasteText).name} ·{' '}
                    {new Blob([pasteText]).size.toLocaleString()} B
                  </span>
                </>
              ) : (
                <>
                  <span className="desktop-kbd-only">
                    Press <kbd className="kbd-cap mx-0.5">{isMac ? '⌘' : 'Ctrl'}</kbd> +{' '}
                    <kbd className="kbd-cap mx-0.5">↵</kbd> to load
                  </span>
                  <span className="touch-ui-only">
                    Auto-detects JSON, CSV, or text
                  </span>
                </>
              )}
            </span>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] px-3.5 py-2 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05] transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onSubmit}
                disabled={!pasteText.trim()}
                className="inline-flex items-center gap-1.5 min-h-[40px] px-4 py-2 rounded-lg text-xs font-semibold bg-amber-500 hover:bg-amber-400 disabled:bg-zinc-800 disabled:text-zinc-500 text-zinc-950 transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <span>Load to bench</span>
                <Icon name="ArrowRight" size={13} strokeWidth={2.25} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Dropzone({ onFiles, disabled = false }: DropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const [dragOver, setDragOver] = useState(false);
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);

  const handleFiles = useCallback(
    (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;
      onFiles(files);
    },
    [onFiles],
  );

  const openPicker = useCallback(() => {
    if (disabled) return;
    inputRef.current?.click();
  }, [disabled]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      handleFiles(e.target.files);
      e.target.value = '';
    }
  };

  const openPasteModal = (e: React.MouseEvent) => {
    e.stopPropagation();
    setPasteModalOpen(true);
  };

  const closePasteModal = useCallback(() => {
    setPasteModalOpen(false);
    setPasteText('');
  }, []);

  const submitPasteModal = useCallback(() => {
    if (!pasteText.trim()) return;
    onFiles([fileFromPastedText(pasteText)]);
    setPasteModalOpen(false);
    setPasteText('');
  }, [pasteText, onFiles]);

  const handlePasteClipboardTap = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (disabled) return;
      const { files: pasted, fallbackToModal } = await readClipboardToFiles();
      if (pasted.length > 0) {
        onFiles(pasted);
      } else if (fallbackToModal) {
        setPasteModalOpen(true);
      }
    },
    [disabled, onFiles],
  );

  // Local drag events on the cutting mat
  const handleDragEnter = (e: React.DragEvent) => {
    if (disabled) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (disabled) return;
    e.preventDefault();
    setDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (disabled) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (disabled) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    if (e.dataTransfer.files.length > 0) {
      handleFiles(e.dataTransfer.files);
    }
  };

  const bracketColor = dragOver
    ? 'border-amber-400'
    : 'border-white/20 group-hover:border-amber-400';

  return (
    <div className="w-full max-w-3xl mx-auto flex flex-col items-center animate-bench-up">
      {/* Tactile Cutting-Mat Dropzone */}
      <div
        role="button"
        tabIndex={0}
        onClick={openPicker}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openPicker();
          }
        }}
        aria-label="Drop files onto the bench or tap to browse"
        className={`group relative w-full min-h-[340px] sm:min-h-[420px] flex flex-col rounded-2xl p-3 sm:p-4 cursor-pointer select-none transition-all duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/60 ${
          disabled ? 'opacity-60 pointer-events-none' : ''
        } ${
          dragOver
            ? 'bg-[#12110E] border border-amber-500/50 shadow-[inset_0_1px_0_rgba(245,158,11,0.12)]'
            : 'bg-[#0E0F13] border border-white/[0.07] hover:border-white/[0.14] shadow-[inset_0_1px_0_rgba(255,255,255,0.05),0_24px_60px_-24px_rgba(0,0,0,0.8)]'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          onChange={handleInputChange}
        />

        {/* Hairline dashed inner drafting frame + 4 L-shaped registration brackets */}
        <div
          className={`relative w-full flex-1 rounded-xl border border-dashed flex flex-col items-center justify-center gap-7 sm:gap-8 px-4 sm:px-6 py-8 sm:py-10 transition-colors duration-200 ${
            dragOver
              ? 'border-amber-500/50 bg-amber-500/[0.025]'
              : 'border-white/10 group-hover:border-white/[0.16]'
          }`}
        >
          {/* Corner registration brackets (aligned concentrically to rounded-xl corners) */}
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute -top-px -left-px w-4 h-4 border-t-2 border-l-2 rounded-tl-xl transition-colors duration-200 ${bracketColor}`}
          />
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute -top-px -right-px w-4 h-4 border-t-2 border-r-2 rounded-tr-xl transition-colors duration-200 ${bracketColor}`}
          />
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute -bottom-px -left-px w-4 h-4 border-b-2 border-l-2 rounded-bl-xl transition-colors duration-200 ${bracketColor}`}
          />
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute -bottom-px -right-px w-4 h-4 border-b-2 border-r-2 rounded-br-xl transition-colors duration-200 ${bracketColor}`}
          />

          {/* Center stack */}
          <div className="flex flex-col items-center text-center gap-4">
            <div
              className={`w-12 h-12 rounded-xl flex items-center justify-center bg-[#16181E] border shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_8px_20px_-8px_rgba(0,0,0,0.8)] transition-all duration-200 ${
                dragOver
                  ? '-translate-y-1 border-amber-500/60 text-amber-400'
                  : 'border-white/[0.09] text-zinc-300 group-hover:-translate-y-0.5 group-hover:border-white/[0.16] group-hover:text-zinc-100'
              }`}
            >
              <Icon name="Layers" size={22} strokeWidth={1.75} />
            </div>

            <div className="space-y-2">
              <h1 className="font-heading text-xl sm:text-[26px] font-semibold tracking-tight text-zinc-100 leading-tight">
                <span className="desktop-kbd-only">Drop files onto the bench</span>
                <span className="touch-ui-only">Add files to the bench</span>
              </h1>
              <p className="desktop-kbd-only text-sm text-zinc-400 flex flex-wrap items-center justify-center gap-1.5 leading-none">
                <span>Click to browse, drag anywhere, or paste with</span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="kbd-cap">{isMac ? '⌘' : 'Ctrl'}</kbd>
                  <span className="text-[10px] font-mono text-zinc-500">+</span>
                  <kbd className="kbd-cap">V</kbd>
                </span>
              </p>
              <p className="touch-ui-only text-xs text-zinc-400">
                Select files from your phone or paste from clipboard — 100% processed locally.
              </p>
            </div>

            {/* Prominent touch-friendly Tap to select & Paste actions on mobile/touch */}
            <div className="touch-ui-only flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  openPicker();
                }}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] cursor-pointer"
              >
                <Icon name="Plus" size={15} strokeWidth={2.5} />
                <span>Tap to select files</span>
              </button>
              <button
                type="button"
                onClick={handlePasteClipboardTap}
                className="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 rounded-xl bg-[#181A20] border border-white/[0.12] hover:border-amber-500/45 text-zinc-200 text-xs font-medium cursor-pointer"
              >
                <Icon name="ClipboardPaste" size={15} strokeWidth={1.85} className="text-amber-400" />
                <span>Paste Clipboard</span>
              </button>
            </div>
          </div>

          {/* Format legend strip */}
          <div className="flex flex-wrap items-center justify-center gap-2">
            {FORMAT_LEGEND.map((fmt) => (
              <span
                key={fmt.label}
                className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-[#111216] border border-white/[0.07] text-[11px] font-mono text-zinc-400 tracking-wide"
              >
                <span className={`w-1.5 h-1.5 rounded-full ${fmt.dot}`} />
                {fmt.label}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Quick Paste Text & Clipboard triggers */}
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2 md:gap-1">
        <button
          type="button"
          onClick={handlePasteClipboardTap}
          className="desktop-kbd-only inline-flex items-center gap-2 min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.04] transition-colors cursor-pointer"
        >
          <Icon name="Copy" size={14} strokeWidth={1.75} className="text-zinc-500" />
          <span>Paste from clipboard</span>
        </button>
        <span className="desktop-kbd-only w-px h-3.5 bg-white/[0.08]" aria-hidden="true" />
        <button
          type="button"
          onClick={openPasteModal}
          className="inline-flex items-center gap-2 min-h-[44px] md:min-h-[40px] px-3.5 md:px-3 py-2 md:py-1.5 rounded-xl md:rounded-lg border border-white/[0.08] md:border-transparent bg-[#111216] md:bg-transparent text-xs font-medium text-zinc-300 md:text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.04] transition-colors cursor-pointer"
        >
          <Icon name="ClipboardPaste" size={14} strokeWidth={1.75} className="text-amber-400 md:text-zinc-500" />
          <span>Quick Paste Text / JSON</span>
        </button>
      </div>

      {/* Quick Paste Modal */}
      {pasteModalOpen && (
        <QuickPasteModal
          pasteText={pasteText}
          onChangeText={setPasteText}
          onClose={closePasteModal}
          onSubmit={submitPasteModal}
          isMac={isMac}
        />
      )}
    </div>
  );
}

interface AddMoreDropBarProps {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  maxFiles: number;
}

/** Compact horizontal drop bar placed at the top of the File Tray column */
export function AddMoreDropBar({
  onFiles,
  disabled = false,
  maxFiles,
}: AddMoreDropBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onFiles(Array.from(e.target.files));
      e.target.value = '';
    }
  };

  const handlePasteTap = async () => {
    if (disabled) return;
    const { files: pasted, fallbackToModal } = await readClipboardToFiles();
    if (pasted.length > 0) {
      onFiles(pasted);
    } else if (fallbackToModal) {
      setPasteModalOpen(true);
    }
  };

  const submitPasteModal = useCallback(() => {
    if (!pasteText.trim()) return;
    onFiles([fileFromPastedText(pasteText)]);
    setPasteModalOpen(false);
    setPasteText('');
  }, [pasteText, onFiles]);

  return (
    <>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => !disabled && inputRef.current?.click()}
          disabled={disabled}
          onDragOver={(e) => {
            if (disabled || !e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            if (disabled) return;
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files.length > 0) {
              onFiles(Array.from(e.dataTransfer.files));
            }
          }}
          className={`group flex-1 min-h-[48px] sm:h-14 px-3.5 sm:px-4 rounded-xl border border-dashed flex items-center justify-center gap-2 text-xs font-medium transition-all duration-150 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
            dragOver
              ? 'border-amber-500/70 bg-amber-500/[0.06] text-amber-300'
              : 'border-white/[0.11] bg-[#0E0F13] text-zinc-400 hover:border-white/[0.2] hover:bg-[#14161B] hover:text-zinc-200'
          }`}
        >
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPT}
            className="hidden"
            onChange={handleInputChange}
          />
          <Icon
            name="Plus"
            size={15}
            strokeWidth={2}
            className={dragOver ? 'text-amber-400' : 'text-zinc-500 group-hover:text-amber-400 transition-colors'}
          />
          {disabled ? (
            <span className="font-mono text-[11px]">
              Bench full ({maxFiles} files max)
            </span>
          ) : (
            <>
              <span className="touch-ui-only font-medium text-zinc-200">
                Add files
              </span>
              <span className="desktop-kbd-only flex items-center gap-1.5">
                <span>Drop more files or</span>
                <kbd className="kbd-cap">{isMac ? '⌘' : 'Ctrl'}</kbd>
                <span className="text-zinc-600">+</span>
                <kbd className="kbd-cap">V</kbd>
                <span>to append</span>
              </span>
            </>
          )}
        </button>

        {!disabled && (
          <button
            type="button"
            onClick={handlePasteTap}
            title="Paste image or text from clipboard"
            aria-label="Paste from clipboard"
            className="touch-ui-only shrink-0 inline-flex items-center justify-center gap-1.5 min-h-[48px] px-3.5 rounded-xl border border-white/[0.11] bg-[#111216] hover:border-amber-500/45 text-xs font-medium text-zinc-200 cursor-pointer"
          >
            <Icon name="ClipboardPaste" size={15} className="text-amber-400" />
            <span>Paste</span>
          </button>
        )}
      </div>

      {pasteModalOpen && (
        <QuickPasteModal
          pasteText={pasteText}
          onChangeText={setPasteText}
          onClose={() => {
            setPasteModalOpen(false);
            setPasteText('');
          }}
          onSubmit={submitPasteModal}
          isMac={isMac}
        />
      )}
    </>
  );
}

/** Utility hook: global Ctrl/Cmd+V paste listener that ignores text inputs */
export function useGlobalPaste(
  onFiles: (files: File[]) => void,
  enabled = true,
) {
  useEffect(() => {
    if (!enabled) return;
    const onPaste = (e: ClipboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const files = items
        .filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile())
        .filter((f): f is File => f !== null);

      if (files.length > 0) {
        e.preventDefault();
        onFiles(files);
        return;
      }

      const text = e.clipboardData?.getData('text');
      if (text && text.trim()) {
        e.preventDefault();
        onFiles([fileFromPastedText(text)]);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [onFiles, enabled]);
}
