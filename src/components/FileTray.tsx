/* ------------------------------------------------------------------
   FileTray — compact vertical stack of loaded material cards.
   Thumbnails / tinted monograms, verified format badge, size,
   dimensions / PDF page count, reorder controls, and remove button.
   ------------------------------------------------------------------ */

import { useCallback, useState } from 'react';
import type { DetectedFile, FileCategory } from '../core/types';
import { downloadBlob } from '../core/download';
import { Icon } from './icons';
import { isEditableCategory } from './editor/types';

export interface FileMeta {
  width?: number;
  height?: number;
  pageCount?: number;
}

interface FileTrayProps {
  files: DetectedFile[];
  metadata: Record<string, FileMeta>;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onReorder: (from: number, to: number) => void;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatBadgeLabel(mime: string, category: FileCategory): string {
  const sub = mime.split('/').pop()?.toLowerCase() ?? '';
  if (sub === 'jpeg') return 'JPG';
  if (sub === 'plain') return 'TXT';
  if (sub && sub !== 'octet-stream') return sub.toUpperCase();
  return category.toUpperCase();
}

const CATEGORY_STYLES: Record<
  FileCategory,
  { monogram: string; box: string; pill: string }
> = {
  pdf: {
    monogram: 'PDF',
    box: 'bg-rose-500/10 border-rose-500/20 text-rose-400',
    pill: 'bg-rose-500/10 border-rose-500/20 text-rose-300',
  },
  image: {
    monogram: 'IMG',
    box: 'bg-sky-500/10 border-sky-500/20 text-sky-400',
    pill: 'bg-sky-500/10 border-sky-500/20 text-sky-300',
  },
  csv: {
    monogram: 'CSV',
    box: 'bg-amber-500/10 border-amber-500/20 text-amber-400',
    pill: 'bg-amber-500/10 border-amber-500/20 text-amber-300',
  },
  json: {
    monogram: 'JSON',
    box: 'bg-amber-500/10 border-amber-500/20 text-amber-400',
    pill: 'bg-amber-500/10 border-amber-500/20 text-amber-300',
  },
  text: {
    monogram: 'TXT',
    box: 'bg-violet-500/10 border-violet-500/20 text-violet-400',
    pill: 'bg-violet-500/10 border-violet-500/20 text-violet-300',
  },
  unknown: {
    monogram: 'BIN',
    box: 'bg-zinc-800/80 border-white/10 text-zinc-400',
    pill: 'bg-zinc-800/80 border-white/10 text-zinc-400',
  },
};

export function FileTray({
  files,
  metadata,
  onEdit,
  onRemove,
  onReorder,
}: FileTrayProps) {
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const onDragStart = useCallback((e: React.DragEvent, index: number) => {
    setDraggedIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-dropbench-reorder', String(index));
  }, []);

  const onDragOver = useCallback(
    (e: React.DragEvent, index: number) => {
      if (draggedIndex === null) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      setDragOverIndex(index);
    },
    [draggedIndex],
  );

  const onDrop = useCallback(
    (e: React.DragEvent, index: number) => {
      if (draggedIndex === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (draggedIndex !== index) {
        onReorder(draggedIndex, index);
      }
      setDraggedIndex(null);
      setDragOverIndex(null);
    },
    [draggedIndex, onReorder],
  );

  const onDragEnd = useCallback(() => {
    setDraggedIndex(null);
    setDragOverIndex(null);
  }, []);

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const canReorder = files.length > 1;

  return (
    <div className="space-y-3">
      {/* Section Header */}
      <div className="flex items-center justify-between px-0.5">
        <span className="text-[11px] font-mono tracking-widest uppercase text-zinc-500">
          Loaded Materials
        </span>
        <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
          {files.length} · {formatBytes(totalBytes)}
        </span>
      </div>

      {/* File Card Stack */}
      <div className="space-y-2.5">
        {files.map((file, index) => {
          const style = CATEGORY_STYLES[file.category] ?? CATEGORY_STYLES.unknown;
          const isImage = file.category === 'image';
          const badge = formatBadgeLabel(file.trueMime, file.category);
          const meta = metadata[file.id];
          const isDragging = draggedIndex === index;
          const isDropTarget = dragOverIndex === index && draggedIndex !== index;
          const editable = isEditableCategory(file.category);

          return (
            <div
              key={file.id}
              draggable={canReorder}
              onDoubleClick={() => {
                if (editable) onEdit(file.id);
              }}
              title={editable ? 'Double-click to edit file' : undefined}
              onDragStart={(e) => onDragStart(e, index)}
              onDragOver={(e) => onDragOver(e, index)}
              onDrop={(e) => onDrop(e, index)}
              onDragEnd={onDragEnd}
              className={`group relative rounded-xl border bg-[#111216] p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] transition-all duration-150 ${
                canReorder ? 'md:cursor-grab md:active:cursor-grabbing' : ''
              } ${
                isDragging
                  ? 'opacity-50 border-amber-500/50 scale-[0.99]'
                  : isDropTarget
                    ? 'border-amber-500/70 bg-[#181A20]'
                    : 'border-white/[0.07] hover:bg-[#181A20] hover:border-white/[0.14]'
              }`}
            >
              <div className="flex items-center gap-3">
                {/* Index tag when multiple files exist (helps PDF merge order) */}
                {canReorder && (
                  <span
                    className="flex w-4 justify-center text-[10px] font-mono text-zinc-600 tabular-nums select-none shrink-0"
                    title={`Position ${index + 1}`}
                  >
                    {index + 1}
                  </span>
                )}

                {/* 44×44 Thumbnail or Format Monogram */}
                <div
                  className={`relative shrink-0 w-11 h-11 rounded-lg overflow-hidden border flex items-center justify-center ${
                    isImage && file.previewUrl
                      ? 'border-white/[0.1] bg-[#09090B]'
                      : style.box
                  }`}
                >
                  {isImage && file.previewUrl ? (
                    <img
                      src={file.previewUrl}
                      alt={file.name}
                      className="w-full h-full object-cover"
                      draggable={false}
                    />
                  ) : (
                    <span className="font-mono text-[10px] font-semibold tracking-wider">
                      {style.monogram}
                    </span>
                  )}
                </div>

                {/* Filename & mono metadata row */}
                <div className="flex-1 min-w-0">
                  <p
                    className="text-[13px] font-medium text-zinc-100 truncate"
                    title={file.name}
                  >
                    {file.name}
                  </p>

                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-zinc-400 tabular-nums">
                    <span>{formatBytes(file.size)}</span>
                    <span
                      className={`inline-flex items-center px-1.5 py-px rounded text-[10px] font-medium border leading-tight ${style.pill}`}
                    >
                      {badge}
                    </span>
                    {meta?.width && meta?.height && (
                      <span className="text-zinc-500">
                        {meta.width}×{meta.height}
                      </span>
                    )}
                    {meta?.pageCount !== undefined && (
                      <span className="text-zinc-500">
                        {meta.pageCount} {meta.pageCount === 1 ? 'page' : 'pages'}
                      </span>
                    )}
                    {file.isEdited && (
                      <span className="inline-flex items-center px-1.5 py-px rounded text-[9px] font-semibold tracking-wider border border-amber-500/35 bg-amber-500/15 text-amber-400 leading-tight">
                        EDITED
                      </span>
                    )}
                  </div>
                </div>

                {/* Desktop right-side controls (always visible, zero hover-only traps) */}
                <div className="desktop-kbd-only flex shrink-0 items-center gap-0.5">
                  {file.isEdited && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        downloadBlob(file.file, file.name);
                      }}
                      title={`Download ${file.name}`}
                      aria-label={`Download ${file.name}`}
                      className="p-1.5 rounded-lg text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/15 transition-all cursor-pointer"
                    >
                      <Icon name="Download" size={14} strokeWidth={2.1} />
                    </button>
                  )}

                  {editable && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onEdit(file.id);
                      }}
                      title={`Edit ${file.name}`}
                      aria-label={`Edit ${file.name}`}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-amber-400 hover:bg-amber-500/10 transition-all cursor-pointer"
                    >
                      <Icon name="Pencil" size={14} strokeWidth={2} />
                    </button>
                  )}

                  {canReorder && (
                    <div className="flex flex-col gap-0.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReorder(index, index - 1);
                        }}
                        disabled={index === 0}
                        title="Move up"
                        aria-label={`Move ${file.name} up`}
                        className="p-0.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] disabled:opacity-25 disabled:pointer-events-none transition-colors cursor-pointer"
                      >
                        <Icon name="ChevronUp" size={13} strokeWidth={2.25} />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReorder(index, index + 1);
                        }}
                        disabled={index === files.length - 1}
                        title="Move down"
                        aria-label={`Move ${file.name} down`}
                        className="p-0.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] disabled:opacity-25 disabled:pointer-events-none transition-colors cursor-pointer"
                      >
                        <Icon name="ChevronDown" size={13} strokeWidth={2.25} />
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(file.id);
                    }}
                    title="Remove file"
                    aria-label={`Remove ${file.name}`}
                    className="ml-0.5 p-1.5 rounded-lg text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10 transition-all cursor-pointer"
                  >
                    <Icon name="X" size={15} strokeWidth={2} />
                  </button>
                </div>
              </div>

              {/* Mobile/touch permanent bottom action bar (>= 40x40px touch targets, zero hover traps) */}
              <div className="touch-ui-only flex items-center justify-between gap-1.5 pt-2.5 mt-2.5 border-t border-white/[0.06]">
                <div className="flex items-center gap-1.5">
                  {editable && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onEdit(file.id);
                      }}
                      aria-label={`Edit ${file.name}`}
                      className="inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-amber-500/35 bg-amber-500/10 text-amber-300 text-xs font-medium cursor-pointer"
                    >
                      <Icon name="Pencil" size={13} strokeWidth={2} />
                      <span>Edit</span>
                    </button>
                  )}

                  {file.isEdited && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        downloadBlob(file.file, file.name);
                      }}
                      aria-label={`Download ${file.name}`}
                      className="inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-emerald-500/35 bg-emerald-500/10 text-emerald-300 text-xs font-medium cursor-pointer"
                    >
                      <Icon name="Download" size={13} strokeWidth={2.1} />
                      <span>Save</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1 ml-auto">
                  {canReorder && (
                    <>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReorder(index, index - 1);
                        }}
                        disabled={index === 0}
                        aria-label={`Move ${file.name} up`}
                        className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-300 disabled:opacity-25 cursor-pointer"
                      >
                        <Icon name="ChevronUp" size={16} strokeWidth={2.25} />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReorder(index, index + 1);
                        }}
                        disabled={index === files.length - 1}
                        aria-label={`Move ${file.name} down`}
                        className="w-10 h-10 rounded-lg flex items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-300 disabled:opacity-25 cursor-pointer"
                      >
                        <Icon name="ChevronDown" size={16} strokeWidth={2.25} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(file.id);
                    }}
                    aria-label={`Remove ${file.name}`}
                    className="w-10 h-10 rounded-lg flex items-center justify-center border border-rose-500/25 bg-rose-500/10 text-rose-400 cursor-pointer"
                  >
                    <Icon name="Trash2" size={15} strokeWidth={2} />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
