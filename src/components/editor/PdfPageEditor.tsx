/* ------------------------------------------------------------------
   PdfPageEditor — visual PDF studio powered by pdf-lib and
   lazy-loaded pdfjs-dist.
   Two integrated modes:
     • Pages        — thumbnails, rotate 90°, reorder, duplicate,
                      soft-delete/restore, and document metadata drawer
     • Edit Content — click existing PDF text to edit in place, add
                      new text, whiteout/redact, and highlight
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
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import type { PDFFont } from 'pdf-lib';
import { v4 as uuidv4 } from 'uuid';
import { Icon } from '../icons';
import { PdfContentEditor } from './PdfContentEditor';
import {
  fitFontSize,
  hexToRgb01,
  isImageEdit,
  isShapeEdit,
  isTextEdit,
  sanitizeWinAnsi,
  wrapTextLines,
} from './pdfEdits';
import type { PdfFontFamily, PdfPageEdit, PdfTextOverlay, RectPt } from './pdfEdits';
import {
  dataUrlToUint8Array,
  extractEmbeddedPdfFonts,
  loadCustomFontFile,
  renderTextPatchPng,
} from './pdfFonts';
import type { LoadedFontEntry } from './pdfFonts';
import type { EditorHandle } from './types';

interface PdfPageEditorProps {
  file: File;
  onDirtyChange: (dirty: boolean) => void;
  onEstimatedSizeChange: (bytes: number | null) => void;
  onErrorChange: (error: string | null) => void;
}

interface PageItem {
  uid: string;
  sourceIndex: number; // 0-based page index in original PDF
  addedRotation: number; // 0 | 90 | 180 | 270
  deleted: boolean;
}

interface PdfMetadata {
  title: string;
  author: string;
  subject: string;
}

const DEFAULT_META: PdfMetadata = { title: '', author: '', subject: '' };

function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

function standardFontKey(
  family: PdfFontFamily,
  bold: boolean,
  italic: boolean,
): StandardFonts {
  if (family === 'times') {
    if (bold && italic) return StandardFonts.TimesRomanBoldItalic;
    if (bold) return StandardFonts.TimesRomanBold;
    if (italic) return StandardFonts.TimesRomanItalic;
    return StandardFonts.TimesRoman;
  }
  if (family === 'courier') {
    if (bold && italic) return StandardFonts.CourierBoldOblique;
    if (bold) return StandardFonts.CourierBold;
    if (italic) return StandardFonts.CourierOblique;
    return StandardFonts.Courier;
  }
  if (bold && italic) return StandardFonts.HelveticaBoldOblique;
  if (bold) return StandardFonts.HelveticaBold;
  if (italic) return StandardFonts.HelveticaOblique;
  return StandardFonts.Helvetica;
}

export const PdfPageEditor = forwardRef<EditorHandle, PdfPageEditorProps>(
  function PdfPageEditor(
    { file, onDirtyChange, onEstimatedSizeChange, onErrorChange },
    ref,
  ) {
    const [loading, setLoading] = useState(true);
    const [viewMode, setViewMode] = useState<'pages' | 'content'>('pages');
    const [activePageUid, setActivePageUid] = useState<string | null>(null);
    const [pages, setPages] = useState<PageItem[]>([]);
    const [initialPages, setInitialPages] = useState<PageItem[]>([]);
    const [thumbnails, setThumbnails] = useState<Record<number, string>>({});
    const [annotations, setAnnotations] = useState<Record<string, PdfPageEdit[]>>({});
    const [meta, setMeta] = useState<PdfMetadata>(DEFAULT_META);
    const [initialMeta, setInitialMeta] = useState<PdfMetadata>(DEFAULT_META);
    const [metaDrawerOpen, setMetaDrawerOpen] = useState(false);
    const [dragIdx, setDragIdx] = useState<number | null>(null);
    const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
    const [deletedStack, setDeletedStack] = useState<string[]>([]);
    const [loadedFonts, setLoadedFonts] = useState<Record<string, LoadedFontEntry>>({});

    const pdfBytesRef = useRef<Uint8Array | null>(null);
    const fontFacesRef = useRef<FontFace[]>([]);
    const flushPendingDraftRef = useRef<(() => PdfTextOverlay | null) | null>(null);

    // Synchronous ref mirror of latest editor state (prevents stale closures on export)
    const latestStateRef = useRef({
      pages,
      annotations,
      meta,
      loadedFonts,
      activePageUid,
    });
    latestStateRef.current = {
      pages,
      annotations,
      meta,
      loadedFonts,
      activePageUid,
    };

    // Clean up registered browser FontFaces when unmounting
    useEffect(() => {
      return () => {
        if ('fonts' in document) {
          for (const face of fontFacesRef.current) {
            document.fonts.delete(face);
          }
        }
        fontFacesRef.current = [];
      };
    }, []);

    // Load PDF with pdf-lib + lazy-loaded pdfjs-dist for crisp thumbnails
    useEffect(() => {
      let cancelled = false;
      setLoading(true);
      setThumbnails({});
      setAnnotations({});

      (async () => {
        try {
          const ab = await file.arrayBuffer();
          const bytes = new Uint8Array(ab);
          pdfBytesRef.current = bytes;

          const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
          const count = doc.getPageCount();
          const initial: PageItem[] = Array.from({ length: count }, (_, i) => ({
            uid: `orig-${i}`,
            sourceIndex: i,
            addedRotation: 0,
            deleted: false,
          }));
          const loadedMeta: PdfMetadata = {
            title: doc.getTitle() ?? '',
            author: doc.getAuthor() ?? '',
            subject: doc.getSubject() ?? '',
          };

          if (cancelled) return;
          setInitialPages(initial);
          setPages(initial);
          setInitialMeta(loadedMeta);
          setMeta(loadedMeta);
          setActivePageUid(initial[0]?.uid ?? null);
          // For single-page PDFs (e.g. split output pages), jump right into text editing!
          setViewMode(count === 1 ? 'content' : 'pages');
          setLoading(false);

          // Extract embedded TrueType fonts in the background for exact preview & export match
          extractEmbeddedPdfFonts(bytes).then(({ fonts, faces }) => {
            if (cancelled) {
              if ('fonts' in document) {
                for (const face of faces) document.fonts.delete(face);
              }
              return;
            }
            fontFacesRef.current.push(...faces);
            setLoadedFonts((prev) => ({ ...fonts, ...prev }));
          });

          // Dynamically import pdfjs-dist only when PDF editor opens
          const pdfjsLib = await import('pdfjs-dist');
          pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
            'pdfjs-dist/build/pdf.worker.min.mjs',
            import.meta.url,
          ).toString();

          const loadingTask = pdfjsLib.getDocument({ data: bytes.slice(0) });
          const pdfProxy = await loadingTask.promise;

          for (let pageNum = 1; pageNum <= pdfProxy.numPages; pageNum++) {
            if (cancelled) {
              await loadingTask.destroy();
              return;
            }
            const page = await pdfProxy.getPage(pageNum);
            const baseViewport = page.getViewport({ scale: 1 });
            const scale = Math.min(1.5, 280 / Math.max(baseViewport.width, 1));
            const viewport = page.getViewport({ scale });

            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(viewport.width));
            canvas.height = Math.max(1, Math.round(viewport.height));

            await page.render({ canvas, viewport }).promise;
            const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
            canvas.width = 0;
            canvas.height = 0;

            if (!cancelled) {
              setThumbnails((prev) => ({ ...prev, [pageNum - 1]: dataUrl }));
            }
            page.cleanup();
          }
          await loadingTask.destroy();
        } catch (err) {
          if (!cancelled) {
            onErrorChange((err as Error).message || 'Failed to load PDF pages.');
            setLoading(false);
          }
        }
      })();

      return () => {
        cancelled = true;
      };
    }, [file, onErrorChange]);

    const totalEditCount = useMemo(
      () =>
        Object.values(annotations).reduce((sum, list) => sum + list.length, 0),
      [annotations],
    );

    // Dirty check
    const isDirty = useMemo(() => {
      if (loading) return false;
      if (totalEditCount > 0) return true;
      if (
        meta.title !== initialMeta.title ||
        meta.author !== initialMeta.author ||
        meta.subject !== initialMeta.subject
      ) {
        return true;
      }
      if (pages.length !== initialPages.length) return true;
      return pages.some((p, i) => {
        const orig = initialPages[i];
        return (
          !orig ||
          p.sourceIndex !== orig.sourceIndex ||
          p.addedRotation !== orig.addedRotation ||
          p.deleted !== orig.deleted
        );
      });
    }, [loading, totalEditCount, pages, initialPages, meta, initialMeta]);

    const activePages = useMemo(
      () => pages.filter((p) => !p.deleted),
      [pages],
    );

    useEffect(() => {
      if (loading) return;
      onDirtyChange(isDirty);
      const baseCount = Math.max(1, initialPages.length);
      const est =
        Math.round((file.size * Math.max(1, activePages.length)) / baseCount) +
        totalEditCount * 120;
      onEstimatedSizeChange(activePages.length === 0 ? 0 : est);
    }, [
      loading,
      isDirty,
      activePages.length,
      initialPages.length,
      totalEditCount,
      file.size,
      onDirtyChange,
      onEstimatedSizeChange,
    ]);

    const handleAddCustomFont = useCallback(
      async (fontFile: File): Promise<LoadedFontEntry | null> => {
        try {
          const { entry, face } = await loadCustomFontFile(fontFile);
          if (face) fontFacesRef.current.push(face);
          setLoadedFonts((prev) => ({ ...prev, [entry.key]: entry }));
          onErrorChange(null);
          return entry;
        } catch (err) {
          onErrorChange(
            `Could not load font "${fontFile.name}": ${(err as Error).message}`,
          );
          return null;
        }
      },
      [onErrorChange],
    );

    // Rebuild PDF cleanly using pdf-lib, baking all text edits, embedded/custom fonts,
    // 300 DPI visual patches, images, redactions, highlights, and metadata.
    const buildEditedPdf = useCallback(async (): Promise<Blob> => {
      if (!pdfBytesRef.current) throw new Error('PDF data not ready.');

      // 1. Read synchronous ref mirror & flush any active uncommitted draft
      const snapshot = latestStateRef.current;
      const mergedAnnotations: Record<string, PdfPageEdit[]> = {
        ...snapshot.annotations,
      };
      const pendingDraft = flushPendingDraftRef.current?.() ?? null;
      if (pendingDraft && snapshot.activePageUid) {
        const currentList = mergedAnnotations[snapshot.activePageUid] ?? [];
        if (!currentList.some((e) => e.id === pendingDraft.id)) {
          mergedAnnotations[snapshot.activePageUid] = [...currentList, pendingDraft];
        }
      }

      const active = snapshot.pages.filter((p) => !p.deleted);
      if (active.length === 0) {
        throw new Error('Cannot export a PDF with 0 pages. Restore at least one page.');
      }

      const sourceBytes = pdfBytesRef.current;
      const sourceDoc = await PDFDocument.load(sourceBytes, {
        ignoreEncryption: true,
      });
      const outDoc = await PDFDocument.create();

      // Register fontkit lazily only when exporting custom/embedded TrueType fonts
      const hasTrueTypeEdit = active.some((item) =>
        (mergedAnnotations[item.uid] ?? []).some(
          (e) =>
            isTextEdit(e) &&
            Boolean(e.fontKey && snapshot.loadedFonts[e.fontKey]),
        ),
      );
      if (hasTrueTypeEdit) {
        const fontkitMod = await import('@pdf-lib/fontkit');
        const fontkit = (fontkitMod.default ?? fontkitMod) as Parameters<
          typeof outDoc.registerFontkit
        >[0];
        outDoc.registerFontkit(fontkit);
      }

      const fontCache = new Map<string, PDFFont>();
      const getStandardFont = async (
        family: PdfFontFamily,
        bold: boolean,
        italic: boolean,
      ) => {
        const key = standardFontKey(family, bold, italic);
        let font = fontCache.get(key);
        if (!font) {
          font = await outDoc.embedFont(key);
          fontCache.set(key, font);
        }
        return font;
      };
      const getCustomFont = async (entry: LoadedFontEntry): Promise<PDFFont | null> => {
        const cacheKey = `tt:${entry.key}`;
        const existing = fontCache.get(cacheKey);
        if (existing) return existing;
        try {
          const embedded = await outDoc.embedFont(entry.bytes, { subset: false });
          fontCache.set(cacheKey, embedded);
          return embedded;
        } catch (err) {
          console.warn(
            `[DropBench PDF Export] Failed to embed TrueType font "${entry.displayName}", falling back to 300 DPI PNG patch:`,
            err,
          );
          return null;
        }
      };

      const sanitizeRectPt = (
        r: RectPt,
        box: { x: number; y: number; width: number; height: number },
      ): RectPt => {
        const x = Number.isFinite(r.x) ? Math.max(0, r.x) : 0;
        const y = Number.isFinite(r.y) ? Math.max(0, r.y) : 0;
        const width =
          Number.isFinite(r.width) && r.width > 0
            ? r.width
            : Math.max(12, box.width * 0.25);
        const height =
          Number.isFinite(r.height) && r.height > 0
            ? r.height
            : Math.max(10, 14);
        return { x, y, width, height };
      };

      const copied = await outDoc.copyPages(
        sourceDoc,
        active.map((p) => p.sourceIndex),
      );

      for (let idx = 0; idx < copied.length; idx++) {
        const copiedPage = copied[idx];
        const item = active[idx];
        const pageEdits = mergedAnnotations[item.uid] ?? [];
        const box = copiedPage.getCropBox() ?? copiedPage.getMediaBox();
        const existingAngle = normalizeDeg(copiedPage.getRotation().angle);

        console.debug('[DropBench PDF Export]', {
          outputPageIndex: idx,
          sourcePageIndex: item.sourceIndex,
          overlayCount: pageEdits.length,
          flushedDraftId: pendingDraft?.id ?? null,
          pageBox: box,
          existingAngle,
        });

        if (pageEdits.length > 0) {
          const orderedEdits = [...pageEdits].sort((a, b) => a.zIndex - b.zIndex);

          for (const edit of orderedEdits) {
            const safeRect = sanitizeRectPt(edit.rect, box);
            // Convert top-left PDF point coordinates into pdf-lib bottom-left coordinates
            const pdfX = box.x + safeRect.x;
            const pdfY = box.y + box.height - safeRect.y - safeRect.height;

            if (isShapeEdit(edit)) {
              const [r, g, b] = hexToRgb01(edit.color);
              console.debug('[DropBench PDF Export] overlay', {
                id: edit.id,
                type: edit.type,
                path: 'shape-rect',
                pdfX,
                pdfY,
                width: safeRect.width,
                height: safeRect.height,
                box: { width: box.width, height: box.height },
              });
              copiedPage.drawRectangle({
                x: pdfX,
                y: pdfY,
                width: safeRect.width,
                height: safeRect.height,
                color: rgb(r, g, b),
                opacity: edit.opacity ?? 1,
              });
              continue;
            }

            if (isImageEdit(edit)) {
              const imgBytes = dataUrlToUint8Array(edit.imageDataUrl);
              const embeddedImg =
                edit.mimeType === 'image/jpeg'
                  ? await outDoc.embedJpg(imgBytes)
                  : await outDoc.embedPng(imgBytes);
              const totalAngle = normalizeDeg(
                existingAngle - (edit.rotation ?? 0),
              );
              console.debug('[DropBench PDF Export] overlay', {
                id: edit.id,
                type: edit.type,
                path: 'embedded-image',
                pdfX,
                pdfY,
                width: safeRect.width,
                height: safeRect.height,
                box: { width: box.width, height: box.height },
              });
              copiedPage.drawImage(embeddedImg, {
                x: pdfX,
                y: pdfY,
                width: safeRect.width,
                height: safeRect.height,
                opacity: edit.opacity ?? 1,
                rotate: totalAngle !== 0 ? degrees(totalAngle) : undefined,
              });
              continue;
            }

            if (!isTextEdit(edit)) continue;

            if (edit.customPatchPngUrl) {
              if (edit.type === 'edited-text' && edit.originCoverRect) {
                const safeCover = sanitizeRectPt(edit.originCoverRect, box);
                const covX = box.x + safeCover.x;
                const covY =
                  box.y + box.height - safeCover.y - safeCover.height;

                if (edit.originErasePngUrl) {
                  const eraseBytes = dataUrlToUint8Array(edit.originErasePngUrl);
                  const embeddedErase = await outDoc.embedPng(eraseBytes);
                  copiedPage.drawImage(embeddedErase, {
                    x: covX,
                    y: covY,
                    width: safeCover.width,
                    height: safeCover.height,
                  });
                } else if (edit.coverHex) {
                  const [br, bg, bb] = hexToRgb01(edit.coverHex);
                  copiedPage.drawRectangle({
                    x: covX - 0.5,
                    y: covY - 0.5,
                    width: safeCover.width + 1,
                    height: safeCover.height + 1,
                    color: rgb(br, bg, bb),
                  });
                }
              }

              const patchBytes = dataUrlToUint8Array(edit.customPatchPngUrl);
              const embeddedPatch = await outDoc.embedPng(patchBytes);
              const totalAngle = normalizeDeg(existingAngle - (edit.rotation ?? 0));
              console.debug('[DropBench PDF Export] overlay', {
                id: edit.id,
                type: edit.type,
                path: 'clone-text-png',
                pdfX,
                pdfY,
                width: safeRect.width,
                height: safeRect.height,
                box: { width: box.width, height: box.height },
              });
              copiedPage.drawImage(embeddedPatch, {
                x: pdfX,
                y: pdfY,
                width: safeRect.width,
                height: safeRect.height,
                opacity: edit.opacity ?? 1,
                rotate: totalAngle !== 0 ? degrees(totalAngle) : undefined,
              });
              continue;
            }

            const matchedEntry = edit.fontKey
              ? snapshot.loadedFonts[edit.fontKey]
              : undefined;
            const glyphCheck = matchedEntry?.glyphCheck?.(edit.text);
            const needsNonLatinPatch =
              /[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF\u2013\u2014\u2018-\u201F\u2022\u2026\u2190\u2192]/.test(
                edit.text,
              );
            const subsetMissing = Boolean(
              matchedEntry && glyphCheck && !glyphCheck.ok,
            );

            let font: PDFFont | null = null;
            let usePatch = Boolean(edit.renderAsPatch);

            if (!usePatch && matchedEntry && !subsetMissing) {
              font = await getCustomFont(matchedEntry);
            }
            if (
              !usePatch &&
              !font &&
              (subsetMissing ||
                needsNonLatinPatch ||
                (edit.type === 'edited-text' && Boolean(edit.cssFontOverride)))
            ) {
              usePatch = true;
            }
            if (!usePatch && !font) {
              font = await getStandardFont(edit.fontFamily, edit.bold, edit.italic);
            }

            const renderPath = usePatch
              ? 'canvas-png'
              : matchedEntry && font
                ? 'vector-ttf'
                : 'standard-font';

            const maxWidthPt = Math.max(12, safeRect.width);
            let finalSizePt = Math.max(4, Number.isFinite(edit.fontSizePt) ? edit.fontSizePt : 12);
            let lines: string[] = [];

            const rawText =
              usePatch || (matchedEntry && font)
                ? edit.text
                : sanitizeWinAnsi(edit.text);

            const baseCss =
              edit.fontFamily === 'times'
                ? "'Source Serif 4', Georgia, 'Times New Roman', serif"
                : edit.fontFamily === 'courier'
                  ? "'JetBrains Mono', 'Courier New', monospace"
                  : "'Inter', system-ui, -apple-system, sans-serif";
            const cssFont = edit.cssFontOverride
              ? `'${edit.cssFontOverride}', ${baseCss}`
              : baseCss;
            const cssWeight = edit.bold
              ? edit.fontWeight && edit.fontWeight >= 600
                ? edit.fontWeight
                : 700
              : 400;

            const measureWidth = (s: string, sz: number) => {
              if (font && !usePatch) return font.widthOfTextAtSize(s, sz);
              const mc = document.createElement('canvas').getContext('2d');
              if (!mc) return s.length * sz * 0.56;
              mc.font = `${edit.italic ? 'italic ' : ''}${cssWeight} ${sz}px ${cssFont}`;
              return mc.measureText(s).width;
            };

            if (rawText.length > 0) {
              if (edit.overflowMode === 'shrink') {
                finalSizePt = fitFontSize(
                  rawText,
                  finalSizePt,
                  maxWidthPt,
                  measureWidth,
                  5,
                );
                lines = [rawText];
              } else {
                lines = wrapTextLines(rawText, maxWidthPt, (s) =>
                  measureWidth(s, finalSizePt),
                );
              }
            }

            const lineHeightPt = finalSizePt * 1.18;
            const maxLines =
              edit.cellBottomPt !== undefined
                ? Math.max(
                    1,
                    Math.floor(
                      (edit.cellBottomPt - safeRect.y) / Math.max(1, lineHeightPt),
                    ),
                  )
                : lines.length;
            const clippedLines = lines.slice(0, maxLines);

            // 1. Draw DECOUPLED originCoverRect FIRST (locked over original PDF text)
            if (edit.type === 'edited-text' && edit.originCoverRect && edit.coverHex) {
              const safeCover = sanitizeRectPt(edit.originCoverRect, box);
              const [br, bg, bb] = hexToRgb01(edit.coverHex);
              const covX = box.x + safeCover.x - 0.5;
              const covY = box.y + box.height - safeCover.y - safeCover.height - 0.5;
              copiedPage.drawRectangle({
                x: covX,
                y: covY,
                width: safeCover.width + 1,
                height: safeCover.height + 1,
                color: rgb(br, bg, bb),
              });
            }

            const baselineOff = Number.isFinite(edit.baselineOffsetPt)
              ? edit.baselineOffsetPt
              : finalSizePt * 0.92;
            const firstBaselineTopY = safeRect.y + baselineOff;
            const firstBaselinePdfY = box.y + box.height - firstBaselineTopY;

            console.debug('[DropBench PDF Export] overlay', {
              id: edit.id,
              type: edit.type,
              path: renderPath,
              pdfX,
              pdfY: firstBaselinePdfY,
              width: safeRect.width,
              height: safeRect.height,
              lineCount: clippedLines.length,
              box: { width: box.width, height: box.height },
            });

            if (clippedLines.length > 0 && usePatch) {
              const patch = renderTextPatchPng({
                lines: clippedLines,
                fontSizePt: finalSizePt,
                lineHeightPt,
                cssFont,
                bold: edit.bold,
                fontWeight: edit.fontWeight,
                italic: edit.italic,
                color: edit.color,
                letterSpacingEm: edit.letterSpacingEm,
                maxWidthPt,
              });
              const pngBytes = dataUrlToUint8Array(patch.pngDataUrl);
              const embeddedPng = await outDoc.embedPng(pngBytes);

              if (edit.type === 'edited-text' && edit.coverHex) {
                const [br, bg, bb] = hexToRgb01(edit.coverHex);
                for (let lineIdx = 0; lineIdx < clippedLines.length; lineIdx++) {
                  const lt = clippedLines[lineIdx];
                  if (!lt) continue;
                  const linePdfY = firstBaselinePdfY - lineIdx * lineHeightPt;
                  copiedPage.drawRectangle({
                    x: pdfX - 0.5,
                    y: linePdfY - finalSizePt * 0.22,
                    width: Math.min(maxWidthPt, measureWidth(lt, finalSizePt)) + 1,
                    height: finalSizePt * 1.12,
                    color: rgb(br, bg, bb),
                  });
                }
              }

              copiedPage.drawImage(embeddedPng, {
                x: pdfX,
                y: firstBaselinePdfY - (patch.heightPt - finalSizePt * 0.92),
                width: patch.widthPt,
                height: patch.heightPt,
                opacity: edit.opacity ?? 1,
                rotate: existingAngle !== 0 ? degrees(existingAngle) : undefined,
              });
            } else if (clippedLines.length > 0 && font) {
              const [tr, tg, tb] = hexToRgb01(edit.color);
              for (let lineIdx = 0; lineIdx < clippedLines.length; lineIdx++) {
                const lineText = clippedLines[lineIdx];
                if (!lineText) continue;
                const linePdfY = firstBaselinePdfY - lineIdx * lineHeightPt;
                if (edit.type === 'edited-text' && edit.coverHex) {
                  const [br, bg, bb] = hexToRgb01(edit.coverHex);
                  const lineW = Math.min(
                    maxWidthPt,
                    font.widthOfTextAtSize(lineText, finalSizePt),
                  );
                  copiedPage.drawRectangle({
                    x: pdfX - 0.5,
                    y: linePdfY - finalSizePt * 0.22,
                    width: lineW + 1,
                    height: finalSizePt * 1.12,
                    color: rgb(br, bg, bb),
                  });
                }
                copiedPage.drawText(lineText, {
                  x: pdfX,
                  y: linePdfY,
                  size: finalSizePt,
                  font,
                  color: rgb(tr, tg, tb),
                  opacity: edit.opacity ?? 1,
                  rotate: existingAngle !== 0 ? degrees(existingAngle) : undefined,
                });
              }
            }
          }
        }

        const nextAngle = normalizeDeg(existingAngle + item.addedRotation);
        copiedPage.setRotation(degrees(nextAngle));
        outDoc.addPage(copiedPage);
      }

      if (snapshot.meta.title.trim()) outDoc.setTitle(snapshot.meta.title.trim());
      if (snapshot.meta.author.trim()) outDoc.setAuthor(snapshot.meta.author.trim());
      if (snapshot.meta.subject.trim()) outDoc.setSubject(snapshot.meta.subject.trim());

      const outBytes = await outDoc.save();
      if (!outBytes || outBytes.byteLength === 0) {
        throw new Error('Exported PDF is empty (0 bytes).');
      }

      console.debug('[DropBench PDF Export] complete', {
        inputBytes: sourceBytes.byteLength,
        outputBytes: outBytes.byteLength,
        exportedPages: copied.length,
      });

      return new Blob([outBytes as unknown as BlobPart], {
        type: 'application/pdf',
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        exportBlob: buildEditedPdf,
        reset: () => {
          setPages(initialPages.map((p) => ({ ...p })));
          setMeta({ ...initialMeta });
          setAnnotations({});
          setDeletedStack([]);
          onErrorChange(null);
        },
      }),
      [buildEditedPdf, initialPages, initialMeta, onErrorChange],
    );

    // Per-page mutations
    const rotatePage = useCallback((uid: string) => {
      setPages((prev) =>
        prev.map((p) =>
          p.uid === uid
            ? { ...p, addedRotation: normalizeDeg(p.addedRotation + 90) }
            : p,
        ),
      );
    }, []);

    const movePage = useCallback((from: number, to: number) => {
      if (from === to) return;
      setPages((prev) => {
        if (to < 0 || to >= prev.length) return prev;
        const next = [...prev];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        return next;
      });
    }, []);

    const duplicatePage = useCallback(
      (index: number) => {
        setPages((prev) => {
          const target = prev[index];
          if (!target) return prev;
          const newUid = `dup-${uuidv4()}`;
          const clone: PageItem = {
            ...target,
            uid: newUid,
            deleted: false,
          };
          const existingEdits = annotations[target.uid];
          if (existingEdits && existingEdits.length > 0) {
            setAnnotations((prevAnn) => ({
              ...prevAnn,
              [newUid]: existingEdits.map((e) => ({ ...e })),
            }));
          }
          const next = [...prev];
          next.splice(index + 1, 0, clone);
          return next;
        });
      },
      [annotations],
    );

    const toggleDeletePage = useCallback((uid: string) => {
      setPages((prev) => {
        const target = prev.find((p) => p.uid === uid);
        if (!target) return prev;
        const nextDeleted = !target.deleted;
        setDeletedStack((stack) =>
          nextDeleted ? [...stack, uid] : stack.filter((id) => id !== uid),
        );
        return prev.map((p) => (p.uid === uid ? { ...p, deleted: nextDeleted } : p));
      });
    }, []);

    const undoLastDelete = useCallback(() => {
      setDeletedStack((stack) => {
        if (stack.length === 0) return stack;
        const uid = stack[stack.length - 1];
        setPages((prev) =>
          prev.map((p) => (p.uid === uid ? { ...p, deleted: false } : p)),
        );
        return stack.slice(0, -1);
      });
    }, []);

    // Ctrl+Z undoes last page deletion while in Pages view
    useEffect(() => {
      if (viewMode !== 'pages') return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        if (e.key.toLowerCase() === 'z' && deletedStack.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          undoLastDelete();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [viewMode, deletedStack.length, undoLastDelete]);

    const openPageContentEditor = useCallback((uid: string) => {
      setActivePageUid(uid);
      setViewMode('content');
    }, []);

    // Active page item for Edit Content mode
    const activePageIdxInList = activePages.findIndex((p) => p.uid === activePageUid);
    const activePage =
      activePageIdxInList >= 0 ? activePages[activePageIdxInList] : (activePages[0] ?? null);

    if (loading) {
      return (
        <div className="flex-1 flex items-center justify-center gap-2 text-zinc-400 font-mono text-xs">
          <Icon name="Loader2" size={16} className="animate-spin text-amber-400" />
          <span>Loading PDF studio…</span>
        </div>
      );
    }

    return (
      <div className="flex-1 flex min-h-0 bg-[#09090B] overflow-hidden relative">
        <div className="flex-1 min-w-0 flex flex-col min-h-0">
          {/* Top Mode Bar (scrollable single row on mobile) */}
          <div className="shrink-0 flex items-center justify-between gap-2 px-3 sm:px-4 py-2 border-b border-white/[0.07] bg-[#0E0F13] overflow-x-auto no-scrollbar">
            <div className="flex items-center gap-2 shrink-0">
              {/* Segmented Pages | Edit Content switcher */}
              <div className="inline-flex p-0.5 rounded-lg bg-[#09090B] border border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => setViewMode('pages')}
                  className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1 rounded-md font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                    viewMode === 'pages'
                      ? 'bg-amber-500 text-zinc-950 font-semibold'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Icon name="Layers" size={12} strokeWidth={2.25} />
                  Pages ({activePages.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!activePage && activePages[0]) setActivePageUid(activePages[0].uid);
                    setViewMode('content');
                  }}
                  disabled={activePages.length === 0}
                  className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1 rounded-md font-mono text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 ${
                    viewMode === 'content'
                      ? 'bg-amber-500 text-zinc-950 font-semibold'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Icon name="Type" size={12} strokeWidth={2.25} />
                  Edit Content
                  {totalEditCount > 0 && (
                    <span
                      className={`ml-0.5 px-1.5 rounded-full text-[9px] tabular-nums ${
                        viewMode === 'content'
                          ? 'bg-zinc-950/20 text-zinc-950'
                          : 'bg-amber-500/20 text-amber-300'
                      }`}
                    >
                      {totalEditCount}
                    </span>
                  )}
                </button>
              </div>

              {viewMode === 'pages' && deletedStack.length > 0 && (
                <button
                  type="button"
                  onClick={undoLastDelete}
                  className="inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 sm:h-6 px-2.5 sm:px-2 rounded-md border border-amber-500/35 bg-amber-500/10 hover:bg-amber-500/20 text-[10px] font-mono text-amber-300 cursor-pointer shrink-0"
                >
                  <Icon name="Undo2" size={11} />
                  Undo Delete
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {viewMode === 'pages' && (
                <span className="desktop-kbd-only font-mono text-[10px] text-zinc-600">
                  Double-click a page to edit its text
                </span>
              )}
              <button
                type="button"
                onClick={() => setMetaDrawerOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-7 px-2.5 rounded-md border text-[11px] font-mono transition-colors cursor-pointer shrink-0 ${
                  metaDrawerOpen
                    ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                    : 'border-white/[0.09] bg-[#181A20] text-zinc-300 hover:border-white/[0.2]'
                }`}
              >
                <Icon name="PanelRight" size={13} />
                Metadata
              </button>
            </div>
          </div>

          {/* Mode Body */}
          {viewMode === 'content' && activePage && pdfBytesRef.current ? (
            <PdfContentEditor
              pdfBytes={pdfBytesRef.current}
              sourcePageIndex={activePage.sourceIndex}
              pageLabel={`${(activePageIdxInList >= 0 ? activePageIdxInList : 0) + 1} / ${activePages.length}`}
              pageCount={activePages.length}
              addedRotation={activePage.addedRotation}
              canPrev={activePageIdxInList > 0}
              canNext={
                activePageIdxInList >= 0 &&
                activePageIdxInList < activePages.length - 1
              }
              onPrev={() => {
                const prev = activePages[activePageIdxInList - 1];
                if (prev) setActivePageUid(prev.uid);
              }}
              onNext={() => {
                const next = activePages[activePageIdxInList + 1];
                if (next) setActivePageUid(next.uid);
              }}
              edits={annotations[activePage.uid] ?? []}
              onEditsChange={(nextEdits) =>
                setAnnotations((prev) => ({ ...prev, [activePage.uid]: nextEdits }))
              }
              loadedFonts={loadedFonts}
              onAddCustomFont={handleAddCustomFont}
              flushPendingDraftRef={flushPendingDraftRef}
            />
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-5">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 sm:gap-4">
                {pages.map((page, index) => {
                  const thumb = thumbnails[page.sourceIndex];
                  const isDragging = dragIdx === index;
                  const isDropTarget = dragOverIdx === index && dragIdx !== index;
                  const pageEditCount = annotations[page.uid]?.length ?? 0;

                  return (
                    <div
                      key={page.uid}
                      draggable
                      onDoubleClick={() => {
                        if (!page.deleted) openPageContentEditor(page.uid);
                      }}
                      onDragStart={(e) => {
                        setDragIdx(index);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('application/x-pdf-page', String(index));
                      }}
                      onDragOver={(e) => {
                        if (dragIdx === null) return;
                        e.preventDefault();
                        setDragOverIdx(index);
                      }}
                      onDrop={(e) => {
                        if (dragIdx === null) return;
                        e.preventDefault();
                        movePage(dragIdx, index);
                        setDragIdx(null);
                        setDragOverIdx(null);
                      }}
                      onDragEnd={() => {
                        setDragIdx(null);
                        setDragOverIdx(null);
                      }}
                      className={`group relative rounded-xl border p-2.5 flex flex-col gap-2 transition-all md:cursor-grab md:active:cursor-grabbing ${
                        page.deleted
                          ? 'border-rose-500/35 bg-rose-500/[0.04] opacity-60'
                          : isDropTarget
                            ? 'border-amber-500/80 bg-amber-500/[0.06] scale-[1.01]'
                            : isDragging
                              ? 'border-amber-500/40 opacity-40'
                              : 'border-white/[0.08] bg-[#111216] hover:border-white/[0.18]'
                      }`}
                    >
                      {/* Thumbnail Preview */}
                      <div className="relative aspect-[3/4] rounded-lg overflow-hidden bg-[#09090B] border border-white/[0.06] flex items-center justify-center">
                        {thumb ? (
                          <img
                            src={thumb}
                            alt={`Page ${page.sourceIndex + 1}`}
                            draggable={false}
                            style={{
                              transform: `rotate(${page.addedRotation}deg)`,
                            }}
                            className={`max-w-full max-h-full object-contain transition-transform duration-200 ${
                              page.deleted ? 'grayscale opacity-40' : ''
                            }`}
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-1.5 text-zinc-600 font-mono text-[10px]">
                            <Icon name="Loader2" size={14} className="animate-spin text-zinc-500" />
                            <span>p.{page.sourceIndex + 1}</span>
                          </div>
                        )}

                        {!page.deleted && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openPageContentEditor(page.uid);
                            }}
                            className="desktop-kbd-only inline-flex opacity-0 group-hover:opacity-100 absolute bottom-2 left-1/2 -translate-x-1/2 items-center gap-1 px-2.5 py-1 rounded-md bg-zinc-950/90 border border-amber-500/50 text-[10px] font-mono font-medium text-amber-300 hover:bg-amber-500 hover:text-zinc-950 transition-all cursor-pointer whitespace-nowrap"
                          >
                            <Icon name="Type" size={11} />
                            Edit Text
                          </button>
                        )}

                        {page.deleted && (
                          <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/55">
                            <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 font-mono text-[10px] font-semibold text-rose-300 uppercase tracking-wider">
                              Deleted
                            </span>
                          </div>
                        )}

                        {!page.deleted && pageEditCount > 0 && (
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 font-mono text-[9px] font-semibold text-amber-300 tabular-nums">
                            {pageEditCount} {pageEditCount === 1 ? 'edit' : 'edits'}
                          </span>
                        )}

                        {!page.deleted && page.addedRotation !== 0 && (
                          <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-zinc-950/85 border border-amber-500/35 font-mono text-[9px] text-amber-400 tabular-nums">
                            +{page.addedRotation}°
                          </span>
                        )}
                      </div>

                      {/* Row 1: Page number + permanent Edit button on phone */}
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                          {index + 1}
                          {page.sourceIndex !== index && (
                            <span className="text-zinc-600 text-[10px] ml-1">
                              (src {page.sourceIndex + 1})
                            </span>
                          )}
                        </span>

                        {!page.deleted && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openPageContentEditor(page.uid);
                            }}
                            className="touch-ui-only inline-flex items-center gap-1 min-h-[34px] px-2.5 rounded-md bg-amber-500/15 border border-amber-500/40 font-mono text-[10px] font-semibold text-amber-300 cursor-pointer"
                          >
                            <Icon name="Type" size={11} />
                            Edit
                          </button>
                        )}

                        {/* Desktop inline action icons */}
                        <div className="desktop-kbd-only flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => movePage(index, index - 1)}
                            disabled={index === 0}
                            title="Move Left"
                            className="p-1 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] disabled:opacity-25 cursor-pointer"
                          >
                            <Icon name="ChevronLeft" size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => movePage(index, index + 1)}
                            disabled={index === pages.length - 1}
                            title="Move Right"
                            className="p-1 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] disabled:opacity-25 cursor-pointer"
                          >
                            <Icon name="ChevronRight" size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => rotatePage(page.uid)}
                            disabled={page.deleted}
                            title="Rotate 90°"
                            className="p-1 rounded text-zinc-400 hover:text-amber-300 hover:bg-amber-500/10 disabled:opacity-25 cursor-pointer"
                          >
                            <Icon name="RotateCw" size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => duplicatePage(index)}
                            title="Duplicate Page"
                            className="p-1 rounded text-zinc-400 hover:text-sky-300 hover:bg-sky-500/10 cursor-pointer"
                          >
                            <Icon name="CopyPlus" size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleDeletePage(page.uid)}
                            title={page.deleted ? 'Restore Page' : 'Delete Page'}
                            className={`p-1 rounded cursor-pointer ${
                              page.deleted
                                ? 'text-emerald-400 hover:bg-emerald-500/15'
                                : 'text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10'
                            }`}
                          >
                            <Icon name={page.deleted ? 'RotateCcw' : 'Trash2'} size={12} />
                          </button>
                        </div>
                      </div>

                      {/* Touch permanent action row (never hidden on hover) */}
                      <div className="touch-ui-only grid grid-cols-5 gap-1 pt-1.5 border-t border-white/[0.06]">
                        <button
                          type="button"
                          onClick={() => movePage(index, index - 1)}
                          disabled={index === 0}
                          aria-label="Move Left"
                          className="h-9 rounded-md flex items-center justify-center bg-[#181A20] border border-white/[0.07] text-zinc-300 disabled:opacity-25 cursor-pointer"
                        >
                          <Icon name="ChevronLeft" size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => movePage(index, index + 1)}
                          disabled={index === pages.length - 1}
                          aria-label="Move Right"
                          className="h-9 rounded-md flex items-center justify-center bg-[#181A20] border border-white/[0.07] text-zinc-300 disabled:opacity-25 cursor-pointer"
                        >
                          <Icon name="ChevronRight" size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => rotatePage(page.uid)}
                          disabled={page.deleted}
                          aria-label="Rotate 90°"
                          className="h-9 rounded-md flex items-center justify-center bg-[#181A20] border border-white/[0.07] text-zinc-300 disabled:opacity-25 cursor-pointer"
                        >
                          <Icon name="RotateCw" size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => duplicatePage(index)}
                          aria-label="Duplicate Page"
                          className="h-9 rounded-md flex items-center justify-center bg-[#181A20] border border-white/[0.07] text-zinc-300 cursor-pointer"
                        >
                          <Icon name="CopyPlus" size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleDeletePage(page.uid)}
                          aria-label={page.deleted ? 'Restore Page' : 'Delete Page'}
                          className={`h-9 rounded-md flex items-center justify-center border cursor-pointer ${
                            page.deleted
                              ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-400'
                              : 'border-rose-500/25 bg-rose-500/10 text-rose-400'
                          }`}
                        >
                          <Icon name={page.deleted ? 'RotateCcw' : 'Trash2'} size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Collapsible PDF Metadata Drawer (Bottom sheet on < md, side panel on md+) */}
        {metaDrawerOpen && (
          <>
            <div
              onClick={() => setMetaDrawerOpen(false)}
              className="md:hidden fixed inset-0 z-30 bg-black/60 backdrop-blur-[2px]"
            />
            <aside className="fixed inset-x-0 bottom-0 z-40 rounded-t-2xl border-t border-white/[0.12] max-h-[75dvh] pb-safe md:static md:inset-auto md:z-auto md:rounded-none md:border-t-0 md:border-l md:border-white/[0.07] md:w-72 md:max-h-none bg-[#0E0F13] p-4 space-y-4 overflow-y-auto animate-bench-in">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
                  Document Metadata
                </span>
                <button
                  type="button"
                  onClick={() => setMetaDrawerOpen(false)}
                  className="w-9 h-9 md:w-auto md:h-auto flex items-center justify-center p-1 rounded text-zinc-400 hover:text-zinc-200 cursor-pointer"
                >
                  <Icon name="X" size={14} />
                </button>
              </div>

              <div className="space-y-3">
                {(
                  [
                    { key: 'title', label: 'Title', placeholder: 'Document title' },
                    { key: 'author', label: 'Author', placeholder: 'Author name' },
                    { key: 'subject', label: 'Subject', placeholder: 'Summary or topic' },
                  ] as const
                ).map(({ key, label, placeholder }) => (
                  <div key={key} className="space-y-1">
                    <label className="block text-xs font-medium text-zinc-300">
                      {label}
                    </label>
                    <input
                      type="text"
                      value={meta[key]}
                      placeholder={placeholder}
                      onChange={(e) =>
                        setMeta((prev) => ({ ...prev, [key]: e.target.value }))
                      }
                      className="w-full h-10 md:h-8 px-2.5 rounded-lg bg-[#09090B] border border-white/[0.09] focus:border-amber-500/60 focus:outline-none text-base md:text-xs font-mono text-zinc-100 placeholder:text-zinc-600"
                    />
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <p className="text-[11px] text-zinc-500 leading-relaxed">
                  Changes are written directly into the PDF dictionary when exporting.
                </p>
                <button
                  type="button"
                  onClick={() => setMetaDrawerOpen(false)}
                  className="md:hidden shrink-0 h-10 px-4 rounded-lg bg-amber-500 text-zinc-950 font-semibold text-xs cursor-pointer"
                >
                  Done
                </button>
              </div>
            </aside>
          </>
        )}
      </div>
    );
  },
);
