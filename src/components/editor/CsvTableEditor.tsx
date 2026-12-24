/* ------------------------------------------------------------------
   CsvTableEditor — interactive spreadsheet grid + synchronized Raw
   Text view backed by PapaParse.
   ------------------------------------------------------------------ */

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import Papa from 'papaparse';
import { Icon } from '../icons';
import { TextCodeEditor } from './TextCodeEditor';
import type { EditorHandle } from './types';

interface CsvTableEditorProps {
  file: File;
  mime: string;
  onDirtyChange: (dirty: boolean) => void;
  onEstimatedSizeChange: (bytes: number | null) => void;
  onErrorChange: (error: string | null) => void;
}

interface ParsedTable {
  headers: string[];
  rows: string[][];
}

function parseCsvToTable(csv: string): ParsedTable {
  const result = Papa.parse<string[]>(csv, {
    header: false,
    skipEmptyLines: true,
  });
  const all = result.data.filter((r) => Array.isArray(r));
  if (all.length === 0) {
    return { headers: ['Column 1'], rows: [['']] };
  }
  const maxCols = Math.max(
    1,
    ...all.map((r) => r.length),
  );
  const headers = Array.from({ length: maxCols }, (_, i) =>
    all[0][i] !== undefined ? String(all[0][i]) : `Column ${i + 1}`,
  );
  const rows = all.slice(1).map((r) =>
    Array.from({ length: maxCols }, (_, i) =>
      r[i] !== undefined ? String(r[i]) : '',
    ),
  );
  return { headers, rows };
}

function serializeTable(table: ParsedTable): string {
  return Papa.unparse([table.headers, ...table.rows]);
}

export const CsvTableEditor = forwardRef<EditorHandle, CsvTableEditorProps>(
  function CsvTableEditor(
    { file, mime, onDirtyChange, onEstimatedSizeChange, onErrorChange },
    ref,
  ) {
    const [loading, setLoading] = useState(true);
    const [viewMode, setViewMode] = useState<'table' | 'raw'>('table');
    const [originalCsv, setOriginalCsv] = useState('');
    const [rawCsv, setRawCsv] = useState('');
    const [table, setTable] = useState<ParsedTable>({ headers: [], rows: [] });
    const [editingHeader, setEditingHeader] = useState<number | null>(null);
    const [activeCell, setActiveCell] = useState<{ r: number; c: number } | null>(null);

    const rawEditorRef = useRef<EditorHandle>(null);

    // Initial load
    useEffect(() => {
      let cancelled = false;
      setLoading(true);
      file
        .text()
        .then((content) => {
          if (cancelled) return;
          setOriginalCsv(content);
          setRawCsv(content);
          setTable(parseCsvToTable(content));
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          onErrorChange((err as Error).message || 'Failed to read CSV');
          setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [file, onErrorChange]);

    // Current serialized CSV depending on active mode
    const currentCsv = useMemo(
      () => (viewMode === 'table' ? serializeTable(table) : rawCsv),
      [viewMode, table, rawCsv],
    );

    const byteSize = useMemo(() => new Blob([currentCsv]).size, [currentCsv]);

    useEffect(() => {
      if (loading) return;
      onDirtyChange(currentCsv !== originalCsv);
      onEstimatedSizeChange(byteSize);
    }, [currentCsv, originalCsv, byteSize, loading, onDirtyChange, onEstimatedSizeChange]);

    // Switch between Table and Raw Text keeping data synced
    const switchView = useCallback(
      (next: 'table' | 'raw') => {
        if (next === viewMode) return;
        if (next === 'raw') {
          setRawCsv(serializeTable(table));
        } else {
          setTable(parseCsvToTable(rawCsv));
        }
        setEditingHeader(null);
        setActiveCell(null);
        setViewMode(next);
      },
      [viewMode, table, rawCsv],
    );

    // Imperative handle
    useImperativeHandle(
      ref,
      () => ({
        exportBlob: async () =>
          new Blob([currentCsv], { type: mime || 'text/csv' }),
        reset: () => {
          setRawCsv(originalCsv);
          setTable(parseCsvToTable(originalCsv));
          setEditingHeader(null);
          setActiveCell(null);
          onErrorChange(null);
        },
      }),
      [currentCsv, mime, originalCsv, onErrorChange],
    );

    // Table mutations
    const updateCell = useCallback((r: number, c: number, value: string) => {
      setTable((prev) => {
        const nextRows = prev.rows.map((row, rowIdx) =>
          rowIdx === r ? row.map((cell, colIdx) => (colIdx === c ? value : cell)) : row,
        );
        return { ...prev, rows: nextRows };
      });
    }, []);

    const updateHeader = useCallback((c: number, value: string) => {
      setTable((prev) => ({
        ...prev,
        headers: prev.headers.map((h, idx) => (idx === c ? value : h)),
      }));
    }, []);

    const addRow = useCallback(() => {
      setTable((prev) => ({
        ...prev,
        rows: [...prev.rows, prev.headers.map(() => '')],
      }));
    }, []);

    const deleteRow = useCallback((r: number) => {
      setTable((prev) => ({
        ...prev,
        rows: prev.rows.filter((_, idx) => idx !== r),
      }));
    }, []);

    const addColumn = useCallback(() => {
      setTable((prev) => ({
        headers: [...prev.headers, `Column ${prev.headers.length + 1}`],
        rows: prev.rows.map((row) => [...row, '']),
      }));
    }, []);

    const deleteColumn = useCallback((c: number) => {
      setTable((prev) => {
        if (prev.headers.length <= 1) return prev;
        return {
          headers: prev.headers.filter((_, idx) => idx !== c),
          rows: prev.rows.map((row) => row.filter((_, idx) => idx !== c)),
        };
      });
    }, []);

    const trimAllCells = useCallback(() => {
      setTable((prev) => ({
        headers: prev.headers.map((h) => h.trim()),
        rows: prev.rows.map((row) => row.map((cell) => cell.trim())),
      }));
    }, []);

    if (loading) {
      return (
        <div className="flex-1 flex items-center justify-center gap-2 text-zinc-400 font-mono text-xs">
          <Icon name="Loader2" size={16} className="animate-spin text-amber-400" />
          <span>Parsing CSV…</span>
        </div>
      );
    }

    return (
      <div className="flex-1 flex flex-col min-h-0 bg-[#09090B]">
        {/* Header toolbar: View Switcher + CSV Tools */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2 border-b border-white/[0.07] bg-[#0E0F13]">
          {/* Segmented Table | Raw Text switcher */}
          <div className="inline-flex p-0.5 rounded-lg bg-[#09090B] border border-white/[0.08]">
            <button
              type="button"
              onClick={() => switchView('table')}
              className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1 rounded-md font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                viewMode === 'table'
                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Icon name="Table" size={12} strokeWidth={2.25} />
              Table
            </button>
            <button
              type="button"
              onClick={() => switchView('raw')}
              className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1 rounded-md font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                viewMode === 'raw'
                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Icon name="FileCode2" size={12} strokeWidth={2.25} />
              Raw Text
            </button>
          </div>

          {viewMode === 'table' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={addRow}
                className="inline-flex items-center gap-1 min-h-[38px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-amber-500/40 hover:text-amber-300 font-mono text-[11px] text-zinc-200 transition-colors cursor-pointer"
              >
                <Icon name="Rows3" size={12} />
                + Row
              </button>
              <button
                type="button"
                onClick={addColumn}
                className="inline-flex items-center gap-1 min-h-[38px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-amber-500/40 hover:text-amber-300 font-mono text-[11px] text-zinc-200 transition-colors cursor-pointer"
              >
                <Icon name="Columns3" size={12} />
                + Col
              </button>
              <button
                type="button"
                onClick={trimAllCells}
                className="inline-flex items-center gap-1 min-h-[38px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-emerald-500/40 hover:text-emerald-300 font-mono text-[11px] text-zinc-200 transition-colors cursor-pointer"
              >
                <Icon name="Sparkles" size={12} />
                Trim All
              </button>
            </div>
          )}
        </div>

        {/* Body */}
        {viewMode === 'raw' ? (
          <TextCodeEditor
            ref={rawEditorRef}
            value={rawCsv}
            onValueChange={setRawCsv}
            mime={mime}
            mode="csv"
            embedded
            onErrorChange={onErrorChange}
          />
        ) : (
          <>
            <div className="flex-1 min-h-0 overflow-auto">
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 z-10 bg-[#111216]">
                  <tr>
                    <th className="w-10 px-2 py-2 border-b border-r border-white/[0.08] text-center text-[10px] text-zinc-600 select-none">
                      #
                    </th>
                    {table.headers.map((header, colIdx) => (
                      <th
                        key={colIdx}
                        className="group min-w-[120px] sm:min-w-[140px] px-2.5 py-2 border-b border-r border-white/[0.08] font-semibold text-zinc-200"
                      >
                        <div className="flex items-center justify-between gap-1.5 min-h-[36px] sm:min-h-0">
                          {editingHeader === colIdx ? (
                            <input
                              type="text"
                              value={header}
                              autoFocus
                              onChange={(e) => updateHeader(colIdx, e.target.value)}
                              onBlur={() => setEditingHeader(null)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === 'Escape') {
                                  e.stopPropagation();
                                  setEditingHeader(null);
                                }
                              }}
                              className="w-full px-1.5 py-1 sm:py-0.5 rounded bg-[#09090B] border border-amber-500/60 text-base sm:text-xs text-zinc-100 focus:outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => setEditingHeader(colIdx)}
                              title="Tap to rename column"
                              className="flex-1 text-left truncate hover:text-amber-300 transition-colors cursor-text min-h-[32px] sm:min-h-0"
                            >
                              {header || <span className="text-zinc-600">(empty)</span>}
                            </button>
                          )}
                          {table.headers.length > 1 && (
                            <button
                              type="button"
                              onClick={() => deleteColumn(colIdx)}
                              title={`Delete column "${header}"`}
                              aria-label={`Delete column ${header}`}
                              className="opacity-100 md:opacity-0 md:group-hover:opacity-100 w-7 h-7 sm:w-6 sm:h-6 inline-flex items-center justify-center rounded text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 transition-all cursor-pointer"
                            >
                              <Icon name="X" size={12} />
                            </button>
                          )}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((row, rowIdx) => (
                    <tr
                      key={rowIdx}
                      className="group/row hover:bg-white/[0.02] transition-colors"
                    >
                      <td className="w-12 sm:w-10 px-1 py-1.5 border-b border-r border-white/[0.06] text-center text-[10px] text-zinc-600 tabular-nums select-none bg-[#0C0D11]">
                        <span className="hidden md:inline group-hover/row:hidden">
                          {rowIdx + 1}
                        </span>
                        <div className="flex items-center justify-center gap-0.5 md:hidden md:group-hover/row:flex">
                          <span className="md:hidden text-[9px] text-zinc-500 mr-0.5">
                            {rowIdx + 1}
                          </span>
                          <button
                            type="button"
                            onClick={() => deleteRow(rowIdx)}
                            title="Delete row"
                            aria-label={`Delete row ${rowIdx + 1}`}
                            className="inline-flex items-center justify-center w-8 h-8 sm:w-6 sm:h-6 rounded text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                          >
                            <Icon name="Trash2" size={12} />
                          </button>
                        </div>
                      </td>
                      {table.headers.map((_, colIdx) => {
                        const isEditing =
                          activeCell?.r === rowIdx && activeCell?.c === colIdx;
                        const cellValue = row[colIdx] ?? '';
                        return (
                          <td
                            key={colIdx}
                            onClick={() => setActiveCell({ r: rowIdx, c: colIdx })}
                            className={`min-w-[110px] border-b border-r border-white/[0.06] px-2.5 py-2.5 sm:py-1.5 text-zinc-300 ${
                              isEditing ? 'bg-amber-500/[0.06] ring-1 ring-inset ring-amber-500/60' : 'cursor-text'
                            }`}
                          >
                            {isEditing ? (
                              <input
                                type="text"
                                value={cellValue}
                                autoFocus
                                onChange={(e) => updateCell(rowIdx, colIdx, e.target.value)}
                                onBlur={() => setActiveCell(null)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === 'Escape') {
                                    e.stopPropagation();
                                    setActiveCell(null);
                                  } else if (e.key === 'Tab') {
                                    e.preventDefault();
                                    const nextC = colIdx + (e.shiftKey ? -1 : 1);
                                    if (nextC >= 0 && nextC < table.headers.length) {
                                      setActiveCell({ r: rowIdx, c: nextC });
                                    } else if (!e.shiftKey && rowIdx + 1 < table.rows.length) {
                                      setActiveCell({ r: rowIdx + 1, c: 0 });
                                    } else if (e.shiftKey && rowIdx - 1 >= 0) {
                                      setActiveCell({ r: rowIdx - 1, c: table.headers.length - 1 });
                                    }
                                  }
                                }}
                                className="w-full min-h-[28px] sm:min-h-0 bg-transparent text-base sm:text-xs text-zinc-100 focus:outline-none"
                              />
                            ) : (
                              <div className="truncate max-w-[320px] min-h-[24px] sm:min-h-[16px] leading-6 sm:leading-normal">
                                {cellValue}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  {table.rows.length === 0 && (
                    <tr>
                      <td
                        colSpan={table.headers.length + 1}
                        className="px-4 py-8 text-center text-zinc-500 text-xs"
                      >
                        No data rows. Use <span className="text-zinc-300">+ Row</span> to add one.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Footer stats */}
            <div className="shrink-0 flex items-center justify-between px-4 py-1.5 border-t border-white/[0.07] bg-[#0E0F13] font-mono text-[11px] text-zinc-500 tabular-nums">
              <div className="flex items-center gap-3">
                <span>{table.rows.length} rows</span>
                <span>{table.headers.length} columns</span>
                <span>{byteSize.toLocaleString()} B</span>
              </div>
              <span className="desktop-kbd-only text-zinc-600">
                Click any cell to edit · Click header to rename
              </span>
              <span className="touch-ui-only text-zinc-600">
                Tap any cell or header to edit
              </span>
            </div>
          </>
        )}
      </div>
    );
  },
);
