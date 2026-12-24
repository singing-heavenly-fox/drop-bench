# DropBench

**100% local, zero-upload, browser-native file workbench.**

DropBench runs entirely inside your browser as a single pinned tab or standalone PWA. Drop, browse, or paste files to detect formats by magic bytes, run batch processors, inspect and edit individual files—including images, spreadsheets, JSON/text, and PDF text/pages—and download, share, or chain results right back onto the bench without ever touching a server.

---

## Key Principles

- **Zero backend & zero uploads** — All file parsing, rendering, OCR, and encoding run strictly in client-side browser memory.
- **Magic-byte format detection** — Inspects file headers (PNG, JPEG, WebP, GIF, PDF) with content/extension fallback for JSON, CSV, and plain text.
- **Workflow chaining** — Send processed outputs directly back into the bench (`Send Back to Bench`) to pipeline multiple tools without re-uploading or saving intermediate files.
- **Desktop + mobile parity** — Built for both keyboard-driven desktop speed and `360px–430px` touch screens with `100dvh` layouts, pinch-to-zoom, side control docks, and Web Share API integration.
- **Offline PWA** — Pre-cached via `vite-plugin-pwa` (Workbox) for offline usage and standalone installation.

---

## Capabilities

### File Ingestion & Bench Tray
- **Cutting-mat dropzone & global drop overlay** — Drop up to **25 files** anywhere in the window, or use the Quick Paste modal for raw text, JSON, and CSV.
- **Clipboard ingestion** — Global `Ctrl+V` / `⌘+V` paste (screenshots, copied files, text) plus a dedicated touch **Paste Clipboard** action.
- **Live local metadata** — Shows verified format pills, byte sizes, image pixel dimensions, PDF page counts, and `EDITED` status badges.
- **Tray controls** — Reorder files (controls PDF merge / Images-to-PDF order), remove items, or launch the inline Studio Editor on any file.

### Batch Processors (`ActionDeck`)

When both general actions and specialized PDF actions match the current bench, `ActionDeck` groups them under **Core** and **PDF Tools** tabs.

#### Images (`PNG`, `JPEG`, `WebP`, `GIF`)
- **Compress to Target Size** — Binary-searches JPEG/WebP quality (with resolution downscale fallback) to hit a configurable max KB limit (`10–2000 KB`) while stripping EXIF metadata.
- **Convert Format & Strip Metadata** — Convert batches to `WebP`, `PNG`, or `JPEG` with adjustable lossy quality (`10–100%`).
- **Batch Resize** — Constrain max width/height (`128–4096 px`) while preserving aspect ratio.
- **Images to PDF** — Combine images in tray order into a PDF (`Fit to Image`, `A4`, or `US Letter`; `Auto` / `Portrait` / `Landscape`; `None` / `Small` / `Medium` margins).
- **Remove Watermark** — Targeted faint light/dark watermark suppression or top/bottom watermark bar trimming.

#### PDFs
- **Merge PDFs** — Combine 2+ PDFs in File Tray order into `merged.pdf`.
- **Split / Extract Pages** — Extract custom page ranges (e.g. `1-3, 5, 7-9`) or burst all pages into individual 1-page PDFs.
- **PDF to Images** — Lazy-loads `pdfjs-dist` to render selected or all pages to `PNG`, `JPEG`, or `WebP` at `1x (72dpi)`, `2x (144dpi)`, or `3x (216dpi)`.
- **Stamp Watermark & Page Numbers** — Stamp diagonal centered watermark text (`5%–50%` opacity) and/or `1 / N` page numbers (`Bottom Center` / `Bottom Right`).
- **Remove PDF Watermark** — Strip watermark/stamp annotations, marked layers, rotated/low-opacity watermark text, or specific watermark strings.
- **Strip PDF Metadata** — Clear `Title`, `Author`, `Subject`, `Keywords`, `Creator`, `Producer`, and timestamps.

#### CSV, JSON & Plain Text
- **JSON Format / Minify / Validate** — Pretty-print, minify, or syntax-check JSON with inline error details and preview.
- **CSV ↔ JSON Converter** — Bidirectional conversion powered by PapaParse.
- **Bulk Text Cleaner** — Trim whitespace, remove empty lines, deduplicate lines, and strip smart quotes / invisible characters.

### Individual File Editor Studio (`FileEditorModal`)

Click **Edit** (or double-click any card) in `FileTray` or on individual output files to open a non-destructive studio editor supporting **Apply to Bench**, **Save as Copy**, **Download**, **Share** (mobile), **Reset**, and inline renaming:

- **`ImageEditor`:**
  - Rotate 90° Left/Right, Flip Horizontal/Vertical, Pan & Zoom (`Fit` / custom `%` / 2-finger pinch), Undo/Redo stack (`Ctrl+Z` / `Ctrl+Y`).
  - Interactive **Crop** overlay (`Free`, `1:1`, `16:9`, `4:3`, `9:16`) with draggable edge/corner handles.
  - Live **Adjustments** (`Brightness`, `Contrast`, `Saturation`, `Grayscale`).
  - **Redact Box** tool (`Pixelate` or `Solid Black`).
  - **Clone Text** (`tesseract.js` local context-band glyph harvesting + optical font fallback + tracking/baseline/softness fine-tuning).
- **`PdfPageEditor` & `PdfContentEditor`:**
  - **Pages mode:** Lazy-rendered `pdfjs-dist` page grid to rotate 90°, reorder, duplicate, delete/restore pages, and edit PDF metadata (`Title`, `Author`, `Subject`).
  - **Edit Content mode:**
    - **Edit Text:** Extracts styled text runs (4-tier font weight, italic, family, ink, and cover background detection) with `Wrap` / `Fit` reflow, custom `.ttf`/`.otf`/`.woff` font upload, and optional 300 DPI PNG visual patching.
    - **Replace Region:** Drag over scanned or flattened PDF regions to run local `tesseract.js` OCR and render matched cloned-glyph patches.
    - **Annotations & Layout:** `Add Text`, `Add Image` (upload or clipboard paste), `Whiteout`, `Highlight`, drag-to-move/resize handles, magnetic alignment snap guides, z-order controls, opacity/rotation, keyboard & mobile D-Pad nudging, and per-page Undo/Redo (`Ctrl+Z` / `Ctrl+Y`).
- **`CsvTableEditor`:** Switch seamlessly between an interactive dark **Table** grid (inline cell editing, column renaming, `+ Row`, `+ Col`, `Trim All`, delete rows/columns) and synchronized **Raw Text** mode.
- **`TextCodeEditor`:** Monospace editor with Tab indentation, Word Wrap toggle, synchronized line numbers, live JSON validation + `Format`/`Minify`, and collapsible **Find & Replace** (`Match Case`, `Regex`, `Replace`, `Replace All`).

### Output Dock (`ResultBanner`)
- Before → after size telemetry (`tabular-nums`) and expandable text previews.
- Separate export paths: **Direct Download** (`.pdf`, `.webp`, etc.), **Download ZIP** (single or multi-file batch via `jszip`), **Save All** sequentially, individual per-file **Edit** / **Save**, clipboard **Copy**, native Web **Share**, and **Send Back to Bench**.

---

## Tech Stack

| Layer | Technology |
| --- | --- |
| Framework & Build | Vite 5, React 18, TypeScript (strict mode) |
| Styling & Icons | Tailwind CSS v4 (`@tailwindcss/vite`), `lucide-react` |
| PDF Manipulation & Rendering | `pdf-lib`, `@pdf-lib/fontkit`, `pdfjs-dist` (lazy-loaded) |
| Offline OCR (Clone Text / Replace Region) | `tesseract.js` (lazy-loaded Web Worker) |
| CSV & Archives | `papaparse`, `jszip` |
| PWA & Offline Cache | `vite-plugin-pwa` (Workbox) |

---

## Getting Started

### Prerequisites
- Node.js 18+ and `npm`

### Local Development

```bash
npm install
npm run dev          # Start Vite dev server
```

### Type-Check & Production Build

```bash
npx tsc --noEmit     # Strict TypeScript check
npm run build        # Compile & bundle dist/ + PWA service worker
npm run preview      # Preview production build locally
```

---

## Keyboard Shortcuts

| Context | Shortcut | Action |
| --- | --- | --- |
| Workbench | `Ctrl+V` / `⌘+V` | Paste files, screenshots, or raw text onto bench |
| Workbench | `Enter` | Execute currently selected action |
| Workbench | `Esc` | Dismiss result banner or clear all loaded files |
| Quick Paste Modal | `Ctrl+Enter` / `⌘+Enter` | Load pasted text into bench |
| Text / Code Editor | `Ctrl+F` / `⌘+F` | Toggle Find & Replace bar |
| Image & PDF Content Editors | `Ctrl+Z` / `⌘+Z` | Undo last edit |
| Image & PDF Content Editors | `Ctrl+Y` / `⌘+Shift+Z` | Redo undone edit |
| PDF Content Editor | Arrow keys / `Delete` | Nudge (`1pt`, `Shift` = `10pt`) or delete selected overlay |

---

## Project Structure

```text
drop-bench/
├── index.html
├── package.json
├── vite.config.ts
└── src/
    ├── App.tsx
    ├── index.css
    ├── main.tsx
    ├── core/
    │   ├── types.ts             # FileCategory, DetectedFile, ActionDefinition contracts
    │   ├── detectFile.ts        # Magic-byte sniffing + MIME/extension fallback
    │   ├── registry.ts          # Central ActionRegistry + matching engine
    │   ├── download.ts          # Single download, sequential batch save, ZIP bundler
    │   ├── cloneTextEngine.ts   # Local tesseract.js glyph bank & optical compositor
    │   └── cloneTextHelpers.ts  # Color sampling, ink masking, glyph normalization helpers
    ├── processors/
    │   ├── image/               # compress, convert, resize, images-to-pdf, removeWatermark
    │   ├── pdf/                 # merge, split, pdf-to-images, stamp, cleanMeta, removeWatermark
    │   └── textData/            # json format/minify/validate, csv<->json, cleanText
    └── components/
        ├── Dropzone.tsx         # Cutting-mat dropzone, Quick Paste modal, AddMoreDropBar
        ├── FileTray.tsx         # Loaded files list, metadata, reorder, edit trigger
        ├── ActionDeck.tsx       # Expandable action cards, Core / PDF Tools tabs, CTAs
        ├── ResultBanner.tsx     # Telemetry, ZIP/individual/share export, bench chaining
        ├── icons.tsx
        └── editor/
            ├── FileEditorModal.tsx
            ├── ImageEditor.tsx
            ├── ImageCloneTextOverlay.tsx
            ├── PdfPageEditor.tsx
            ├── PdfContentEditor.tsx
            ├── extractTextRuns.ts
            ├── pdfFontInspector.ts
            ├── pdfFonts.ts
            ├── pdfEdits.ts
            ├── CsvTableEditor.tsx
            └── TextCodeEditor.tsx
```

---

## Adding a New Processor

DropBench decouples UI rendering from processor logic through [`ActionRegistry`](src/core/registry.ts):

1. Create `src/processors/<domain>/<tool>.ts` exporting an `ActionDefinition` (`id`, `label`, `description`, `icon`, `categories`, optional `section`, `options`, and `run(files, config, onProgress)`).
2. Register the action inside `src/processors/<domain>/index.ts` via `registry.register(actionDef)`.
3. Ensure the domain's registration helper is called in `src/App.tsx`. `ActionDeck` will automatically discover and render its inline controls whenever matching files are on the bench.
