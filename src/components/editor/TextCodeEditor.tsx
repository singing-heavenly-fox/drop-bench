/* ------------------------------------------------------------------
   TextCodeEditor — dark JetBrains Mono editor for JSON, TXT, and raw
   CSV. Synchronized line numbers, Tab indentation, Find & Replace
   (Ctrl+F), live stats, and live JSON validation / Format / Minify.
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
import { Icon } from '../icons';
import type { EditorHandle } from './types';

interface TextCodeEditorProps {
  /** Initial text loaded when mounted (or used when standalone with `file`) */
  initialText?: string;
  file?: File;
  mime: string;
  mode: 'json' | 'text' | 'csv';
  /** Controlled text when embedded (e.g., CsvTableEditor raw mode) */
  value?: string;
  onValueChange?: (next: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onEstimatedSizeChange?: (bytes: number | null) => void;
  onErrorChange?: (error: string | null) => void;
  /** Compact mode hides outer padding/border slightly when nested */
  embedded?: boolean;
}

interface JsonStatus {
  valid: boolean;
  line?: number;
  col?: number;
  message?: string;
}

function validateJson(text: string): JsonStatus {
  if (!text.trim()) {
    return { valid: false, line: 1, col: 1, message: 'Empty JSON input' };
  }
  try {
    JSON.parse(text);
    return { valid: true };
  } catch (err) {
    const raw = (err as Error).message || 'Invalid JSON';
    const posMatch = raw.match(/position (\d+)/i);
    if (posMatch) {
      const pos = Number(posMatch[1]);
      const upTo = text.slice(0, pos);
      const lines = upTo.split('\n');
      return {
        valid: false,
        line: lines.length,
        col: (lines[lines.length - 1]?.length ?? 0) + 1,
        message: raw,
      };
    }
    const lineColMatch = raw.match(/line (\d+) column (\d+)/i);
    if (lineColMatch) {
      return {
        valid: false,
        line: Number(lineColMatch[1]),
        col: Number(lineColMatch[2]),
        message: raw,
      };
    }
    return { valid: false, message: raw };
  }
}

function buildSearchRegex(
  query: string,
  matchCase: boolean,
  useRegex: boolean,
): { regex: RegExp | null; error: string | null } {
  if (!query) return { regex: null, error: null };
  const flags = matchCase ? 'g' : 'gi';
  try {
    const pattern = useRegex
      ? query
      : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { regex: new RegExp(pattern, flags), error: null };
  } catch (err) {
    return { regex: null, error: (err as Error).message };
  }
}

export const TextCodeEditor = forwardRef<EditorHandle, TextCodeEditorProps>(
  function TextCodeEditor(
    {
      initialText,
      file,
      mime,
      mode,
      value,
      onValueChange,
      onDirtyChange,
      onEstimatedSizeChange,
      onErrorChange,
      embedded = false,
    },
    ref,
  ) {
    const isControlled = value !== undefined;
    const [originalText, setOriginalText] = useState(initialText ?? '');
    const [internalText, setInternalText] = useState(initialText ?? '');
    const [loading, setLoading] = useState(Boolean(file && initialText === undefined));

    const text = isControlled ? value : internalText;

    // Find & Replace + mobile word wrap
    const [wordWrap, setWordWrap] = useState(
      () => typeof window !== 'undefined' && window.innerWidth < 768,
    );
    const [findOpen, setFindOpen] = useState(false);
    const [findQuery, setFindQuery] = useState('');
    const [replaceQuery, setReplaceQuery] = useState('');
    const [matchCase, setMatchCase] = useState(false);
    const [useRegex, setUseRegex] = useState(false);
    const [activeMatchIdx, setActiveMatchIdx] = useState(0);

    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const gutterRef = useRef<HTMLDivElement>(null);
    const findInputRef = useRef<HTMLInputElement>(null);

    const setText = useCallback(
      (next: string) => {
        if (isControlled) {
          onValueChange?.(next);
        } else {
          setInternalText(next);
          onValueChange?.(next);
        }
      },
      [isControlled, onValueChange],
    );

    // Load from File on mount (standalone mode)
    useEffect(() => {
      if (!file || initialText !== undefined) return;
      let cancelled = false;
      setLoading(true);
      file
        .text()
        .then((content) => {
          if (cancelled) return;
          setOriginalText(content);
          setInternalText(content);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          onErrorChange?.((err as Error).message || 'Failed to read file');
          setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [file, initialText, onErrorChange]);

    // Dirty & estimated byte size updates
    const byteSize = useMemo(() => new Blob([text]).size, [text]);

    useEffect(() => {
      if (!loading) {
        onDirtyChange?.(text !== originalText);
        onEstimatedSizeChange?.(byteSize);
      }
    }, [text, originalText, byteSize, loading, onDirtyChange, onEstimatedSizeChange]);

    // Imperative handle for FileEditorModal
    useImperativeHandle(
      ref,
      () => ({
        exportBlob: async () => new Blob([text], { type: mime || 'text/plain' }),
        reset: () => {
          setText(originalText);
          onErrorChange?.(null);
        },
      }),
      [text, mime, originalText, setText, onErrorChange],
    );

    // Synchronize gutter scroll with textarea
    const handleScroll = useCallback(() => {
      if (gutterRef.current && textareaRef.current) {
        gutterRef.current.scrollTop = textareaRef.current.scrollTop;
      }
    }, []);

    // Keyboard shortcuts inside editor: Ctrl+F opens Find bar
    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          e.stopPropagation();
          setFindOpen(true);
          window.setTimeout(() => {
            findInputRef.current?.focus();
            findInputRef.current?.select();
          }, 20);
        }
      };
      window.addEventListener('keydown', onKeyDown, true);
      return () => window.removeEventListener('keydown', onKeyDown, true);
    }, []);

    // Tab indentation support (2 spaces)
    const handleTextareaKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          const el = e.currentTarget;
          const start = el.selectionStart;
          const end = el.selectionEnd;

          if (e.shiftKey) {
            // Outdent current line(s) by up to 2 leading spaces
            const lineStart = text.lastIndexOf('\n', start - 1) + 1;
            const before = text.slice(0, lineStart);
            const selected = text.slice(lineStart, end);
            const outdented = selected.replace(/^ {1,2}/gm, '');
            const removed = selected.length - outdented.length;
            if (removed > 0) {
              setText(before + outdented + text.slice(end));
              window.requestAnimationFrame(() => {
                el.selectionStart = Math.max(lineStart, start - (selected.startsWith('  ') ? 2 : selected.startsWith(' ') ? 1 : 0));
                el.selectionEnd = Math.max(el.selectionStart, end - removed);
              });
            }
            return;
          }

          const next = text.slice(0, start) + '  ' + text.slice(end);
          setText(next);
          window.requestAnimationFrame(() => {
            el.selectionStart = el.selectionEnd = start + 2;
          });
        }
      },
      [text, setText],
    );

    // Search regex & match positions
    const { regex: searchRegex, error: regexError } = useMemo(
      () => buildSearchRegex(findQuery, matchCase, useRegex),
      [findQuery, matchCase, useRegex],
    );

    const matches = useMemo(() => {
      if (!searchRegex) return [];
      const found: Array<{ start: number; end: number }> = [];
      let m: RegExpExecArray | null;
      let guard = 0;
      searchRegex.lastIndex = 0;
      while ((m = searchRegex.exec(text)) !== null && guard < 2000) {
        found.push({ start: m.index, end: m.index + m[0].length });
        if (m[0].length === 0) searchRegex.lastIndex += 1;
        guard += 1;
      }
      return found;
    }, [searchRegex, text]);

    useEffect(() => {
      setActiveMatchIdx(0);
    }, [findQuery, matchCase, useRegex]);

    const jumpToMatch = useCallback(
      (idx: number) => {
        if (matches.length === 0 || !textareaRef.current) return;
        const wrapped = ((idx % matches.length) + matches.length) % matches.length;
        setActiveMatchIdx(wrapped);
        const match = matches[wrapped];
        const el = textareaRef.current;
        el.focus();
        el.setSelectionRange(match.start, match.end);
      },
      [matches],
    );

    const handleReplaceOne = useCallback(() => {
      if (!searchRegex || matches.length === 0) return;
      const idx = Math.min(activeMatchIdx, matches.length - 1);
      const match = matches[idx];
      const segment = text.slice(match.start, match.end);
      const singleRegex = new RegExp(
        searchRegex.source,
        matchCase ? '' : 'i',
      );
      const replacement = segment.replace(singleRegex, replaceQuery);
      const next = text.slice(0, match.start) + replacement + text.slice(match.end);
      setText(next);
      window.requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(
            match.start,
            match.start + replacement.length,
          );
        }
      });
    }, [searchRegex, matches, activeMatchIdx, text, matchCase, replaceQuery, setText]);

    const handleReplaceAll = useCallback(() => {
      if (!searchRegex || matches.length === 0) return;
      const next = text.replace(searchRegex, replaceQuery);
      setText(next);
    }, [searchRegex, matches.length, text, replaceQuery, setText]);

    // JSON status + Format / Minify
    const jsonStatus = useMemo(
      () => (mode === 'json' ? validateJson(text) : null),
      [mode, text],
    );

    const handleJsonFormat = useCallback(() => {
      try {
        const parsed = JSON.parse(text);
        setText(JSON.stringify(parsed, null, 2));
        onErrorChange?.(null);
      } catch (err) {
        onErrorChange?.((err as Error).message);
      }
    }, [text, setText, onErrorChange]);

    const handleJsonMinify = useCallback(() => {
      try {
        const parsed = JSON.parse(text);
        setText(JSON.stringify(parsed));
        onErrorChange?.(null);
      } catch (err) {
        onErrorChange?.((err as Error).message);
      }
    }, [text, setText, onErrorChange]);

    // Live footer stats
    const stats = useMemo(() => {
      const lineCount = text.length === 0 ? 1 : text.split('\n').length;
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      const chars = text.length;
      return { lineCount, words, chars, bytes: byteSize };
    }, [text, byteSize]);

    const lineNumbers = useMemo(() => {
      const arr: number[] = [];
      for (let i = 1; i <= stats.lineCount; i++) arr.push(i);
      return arr;
    }, [stats.lineCount]);

    if (loading) {
      return (
        <div className="flex-1 flex items-center justify-center gap-2 text-zinc-400 font-mono text-xs">
          <Icon name="Loader2" size={16} className="animate-spin text-amber-400" />
          <span>Loading file contents…</span>
        </div>
      );
    }

    return (
      <div className={`flex-1 flex flex-col min-h-0 ${embedded ? '' : 'bg-[#09090B]'}`}>
        {/* Compact Toolbar */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2 border-b border-white/[0.07] bg-[#0E0F13]">
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {mode === 'json' && jsonStatus && (
              <>
                {jsonStatus.valid ? (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/25 font-mono text-[11px] font-medium text-emerald-400">
                    <Icon name="CheckCircle" size={12} strokeWidth={2.25} />
                    Valid JSON
                  </span>
                ) : (
                  <span
                    title={jsonStatus.message}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-rose-500/10 border border-rose-500/25 font-mono text-[11px] font-medium text-rose-400 max-w-[180px] sm:max-w-xs truncate"
                  >
                    <Icon name="AlertCircle" size={12} strokeWidth={2.25} className="shrink-0" />
                    <span className="truncate">
                      {jsonStatus.line
                        ? `Line ${jsonStatus.line}:${jsonStatus.col ?? 1}`
                        : jsonStatus.message}
                    </span>
                  </span>
                )}

                <span className="hidden sm:block w-px h-4 bg-white/[0.08]" />

                <button
                  type="button"
                  onClick={handleJsonFormat}
                  disabled={!jsonStatus.valid}
                  className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-amber-500/40 hover:text-amber-300 text-[11px] font-mono text-zinc-200 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Icon name="Sparkles" size={12} strokeWidth={2} />
                  Format
                </button>
                <button
                  type="button"
                  onClick={handleJsonMinify}
                  disabled={!jsonStatus.valid}
                  className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-amber-500/40 hover:text-amber-300 text-[11px] font-mono text-zinc-200 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Icon name="Minimize2" size={12} strokeWidth={2} />
                  Minify
                </button>
              </>
            )}

            {mode !== 'json' && (
              <span className="font-mono text-[11px] uppercase tracking-wider text-zinc-500">
                {mode === 'csv' ? 'Raw CSV' : 'Plain Text'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setWordWrap((v) => !v)}
              title="Toggle Word Wrap"
              className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                wordWrap
                  ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                  : 'border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-white/[0.18]'
              }`}
            >
              <Icon name="WrapText" size={12} strokeWidth={2} />
              <span>Wrap</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setFindOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    window.setTimeout(() => findInputRef.current?.focus(), 20);
                  }
                  return next;
                });
              }}
              className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer ${
                findOpen
                  ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                  : 'border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-white/[0.18]'
              }`}
            >
              <Icon name="Search" size={12} strokeWidth={2} />
              <span>Find</span>
              <kbd className="hidden sm:inline-flex kbd-cap ml-0.5 text-[9px] desktop-kbd-only">Ctrl+F</kbd>
            </button>
          </div>
        </div>

        {/* Responsive Collapsible Find & Replace Bar */}
        {findOpen && (
          <div className="shrink-0 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 px-3 sm:px-4 py-2.5 border-b border-white/[0.07] bg-[#111216] animate-bench-in">
            <div className="grid grid-cols-2 sm:flex items-center gap-1.5">
              <input
                ref={findInputRef}
                type="text"
                value={findQuery}
                onChange={(e) => setFindQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    jumpToMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
                  }
                }}
                placeholder="Find…"
                className="h-9 sm:h-7 w-full sm:w-44 px-2.5 rounded-md bg-[#09090B] border border-white/[0.1] focus:border-amber-500/60 focus:outline-none font-mono text-base sm:text-[11px] text-zinc-100 placeholder:text-zinc-600"
              />
              <input
                type="text"
                value={replaceQuery}
                onChange={(e) => setReplaceQuery(e.target.value)}
                placeholder="Replace…"
                className="h-9 sm:h-7 w-full sm:w-44 px-2.5 rounded-md bg-[#09090B] border border-white/[0.1] focus:border-amber-500/60 focus:outline-none font-mono text-base sm:text-[11px] text-zinc-100 placeholder:text-zinc-600"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 sm:flex-1">
              <button
                type="button"
                onClick={() => setMatchCase((v) => !v)}
                title="Match Case"
                className={`h-9 sm:h-7 px-2.5 sm:px-2 rounded-md font-mono text-[10px] font-semibold border transition-colors cursor-pointer ${
                  matchCase
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-white/[0.08] bg-[#181A20] text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => setUseRegex((v) => !v)}
                title="Use Regular Expression"
                className={`h-9 sm:h-7 px-2.5 sm:px-2 rounded-md font-mono text-[10px] font-semibold border transition-colors cursor-pointer ${
                  useRegex
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-white/[0.08] bg-[#181A20] text-zinc-400 hover:text-zinc-200'
                }`}
              >
                .*
              </button>

              <span className="font-mono text-[10px] text-zinc-400 tabular-nums px-1">
                {regexError
                  ? 'Bad regex'
                  : findQuery
                    ? `${matches.length === 0 ? 0 : activeMatchIdx + 1}/${matches.length}`
                    : ''}
              </span>

              <div className="flex items-center gap-1 ml-auto">
                <button
                  type="button"
                  onClick={() => jumpToMatch(activeMatchIdx - 1)}
                  disabled={matches.length === 0}
                  title="Previous match"
                  className="h-9 w-9 sm:h-7 sm:w-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2] disabled:opacity-35 cursor-pointer"
                >
                  <Icon name="ChevronUp" size={13} />
                </button>
                <button
                  type="button"
                  onClick={() => jumpToMatch(activeMatchIdx + 1)}
                  disabled={matches.length === 0}
                  title="Next match"
                  className="h-9 w-9 sm:h-7 sm:w-7 rounded-md flex items-center justify-center border border-white/[0.08] bg-[#181A20] text-zinc-300 hover:border-white/[0.2] disabled:opacity-35 cursor-pointer"
                >
                  <Icon name="ChevronDown" size={13} />
                </button>
                <button
                  type="button"
                  onClick={handleReplaceOne}
                  disabled={matches.length === 0}
                  className="h-9 sm:h-7 px-2.5 rounded-md border border-white/[0.09] bg-[#181A20] hover:border-amber-500/40 hover:text-amber-300 font-mono text-[11px] text-zinc-200 disabled:opacity-35 cursor-pointer"
                >
                  Replace
                </button>
                <button
                  type="button"
                  onClick={handleReplaceAll}
                  disabled={matches.length === 0}
                  className="h-9 sm:h-7 px-2.5 rounded-md border border-amber-500/35 bg-amber-500/10 hover:bg-amber-500/20 font-mono text-[11px] text-amber-300 disabled:opacity-35 cursor-pointer"
                >
                  All
                </button>
                <button
                  type="button"
                  onClick={() => setFindOpen(false)}
                  aria-label="Close find bar"
                  className="h-9 w-9 sm:h-7 sm:w-7 flex items-center justify-center rounded-md text-zinc-500 hover:text-zinc-200 cursor-pointer"
                >
                  <Icon name="X" size={14} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Code Area with Synchronized Line Number Gutter (hidden when wordWrap is ON so line numbers stay accurate) */}
        <div className="flex-1 min-h-0 flex relative overflow-hidden bg-[#09090B]">
          {!wordWrap && (
            <div
              ref={gutterRef}
              aria-hidden="true"
              className="shrink-0 w-10 sm:w-14 overflow-hidden select-none bg-[#0C0D11] border-r border-white/[0.06] py-3 px-2 text-right font-mono text-xs leading-6 text-zinc-600 tabular-nums"
            >
              {lineNumbers.map((n) => (
                <div
                  key={n}
                  className={
                    jsonStatus && !jsonStatus.valid && jsonStatus.line === n
                      ? 'text-rose-400 font-semibold'
                      : ''
                  }
                >
                  {n}
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onScroll={handleScroll}
            onKeyDown={handleTextareaKeyDown}
            spellCheck={false}
            wrap={wordWrap ? 'soft' : 'off'}
            aria-label="Code and text editor"
            className="flex-1 min-w-0 h-full overflow-auto resize-none bg-transparent py-3 px-3 sm:px-4 font-mono text-base sm:text-xs leading-6 text-zinc-100 placeholder:text-zinc-600 focus:outline-none selection:bg-amber-500/30"
          />
        </div>

        {/* Live Stats Footer */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-3 sm:px-4 py-1.5 border-t border-white/[0.07] bg-[#0E0F13] font-mono text-[11px] text-zinc-500 tabular-nums overflow-x-auto no-scrollbar whitespace-nowrap">
          <div className="flex items-center gap-3">
            <span>{stats.lineCount.toLocaleString()} lines</span>
            <span>{stats.words.toLocaleString()} words</span>
            <span className="hidden sm:inline">{stats.chars.toLocaleString()} chars</span>
            <span>{stats.bytes.toLocaleString()} B</span>
          </div>
          <span className="hidden sm:inline text-zinc-600 desktop-kbd-only">
            Tab: 2 spaces · Shift+Tab: outdent
          </span>
        </div>
      </div>
    );
  },
);
