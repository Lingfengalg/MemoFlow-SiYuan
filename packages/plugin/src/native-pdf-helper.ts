import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { getAllModels } from 'siyuan';
import { cleanExtractedPdfText } from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from './repository.js';

let helperPdfWorkerReady = false;
function ensureHelperPdfWorker(): void {
  if (helperPdfWorkerReady) return;
  helperPdfWorkerReady = true;
  if (typeof window !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = '/plugins/memoflow-siyuan/pdf.worker.min.mjs';
  }
}

export interface OpenNativePdfContext {
  pdfAsset: string;
  outerEl: HTMLElement;
  currentPage: number;
  totalPages: number | null;
}

export interface CapturedPdfForAiResult {
  pdfAsset: string;
  pageNumber: number;
  fullPageAsset: string | null;
  cropAsset: string | null;
  pageText: string;
  selectedText: string;
  selectedAnnoId: string | null;
}

function normalizeAssetPath(raw: string): string {
  let clean = raw.trim();
  if (typeof window !== 'undefined' && window.location?.origin && clean.startsWith(window.location.origin)) {
    clean = clean.slice(window.location.origin.length);
  }
  clean = clean.replace(/^\/+/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw if already decoded
  }
  const qIdx = clean.indexOf('?');
  if (qIdx !== -1) clean = clean.slice(0, qIdx);
  return clean;
}

function isElementVisible(el: HTMLElement): boolean {
  return el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0;
}

/**
 * Finds an open SiYuan native PDF viewer tab (via official `getAllModels().asset`),
 * preferring an exact `pdfAssetPath` match or the currently visible PDF pane.
 */
export function findOpenNativePdfContext(pdfAssetPath?: string | null): OpenNativePdfContext | null {
  try {
    if (typeof getAllModels !== 'function') return null;
    const models = getAllModels() as {
      asset?: Array<{ path?: string; element?: HTMLElement; pdfPage?: number }>;
    };
    const assets = Array.isArray(models?.asset) ? models.asset : [];
    const targetNorm = pdfAssetPath ? normalizeAssetPath(pdfAssetPath) : null;

    let best: OpenNativePdfContext | null = null;
    for (const m of assets) {
      if (!m?.path || !m.element) continue;
      const norm = normalizeAssetPath(m.path);
      if (!norm.toLowerCase().endsWith('.pdf')) continue;
      const outerEl = (m.element.querySelector('.pdf__outer') as HTMLElement | null) ?? m.element;
      if (!outerEl) continue;

      const pageInput = outerEl.querySelector<HTMLInputElement>('#pageNumber');
      const numPagesEl = outerEl.querySelector<HTMLElement>('#numPages');
      const currentPage = Math.max(1, Number(pageInput?.value) || Number(m.pdfPage) || 1);
      const numMatch = (numPagesEl?.textContent || '').match(/\d+/);
      const totalPages = numMatch ? Number(numMatch[0]) : null;
      const ctx: OpenNativePdfContext = { pdfAsset: norm, outerEl, currentPage, totalPages };

      if (targetNorm && norm === targetNorm) {
        if (isElementVisible(outerEl)) return ctx;
        best = ctx;
      } else if (!targetNorm && isElementVisible(outerEl)) {
        return ctx;
      } else if (!targetNorm && !best) {
        best = ctx;
      }
    }
    return best;
  } catch {
    return null;
  }
}

/**
 * Resolves the asset path for a given `.pdf__outer` DOM element using SiYuan's live asset models.
 */
export function resolvePdfAssetForOuterElement(outerEl: HTMLElement): string | null {
  try {
    if (typeof getAllModels !== 'function') return null;
    const models = getAllModels() as {
      asset?: Array<{ path?: string; element?: HTMLElement }>;
    };
    for (const m of models?.asset ?? []) {
      if (m?.element && (m.element === outerEl || m.element.contains(outerEl)) && m.path) {
        const norm = normalizeAssetPath(m.path);
        if (norm.toLowerCase().endsWith('.pdf')) return norm;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array | null> {
  if (!canvas.width || !canvas.height) return null;
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob || blob.size === 0) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Captures the LIVE rendered page `<canvas>` straight out of SiYuan's native PDF viewer DOM
 * (instant ~50ms capture, plus automatic detection of selected text or selected `.pdf__rect--selected` box!).
 */
export async function captureLiveNativePdfDom(
  outerEl: HTMLElement,
  pageOverride?: number,
): Promise<{
  pageNumber: number;
  fullPagePng: Uint8Array | null;
  cropPng: Uint8Array | null;
  pageText: string;
  selectedText: string;
  selectedAnnoId: string | null;
}> {
  const pageInput = outerEl.querySelector<HTMLInputElement>('#pageNumber');
  const pageNumber = Math.max(1, pageOverride ?? (Number(pageInput?.value) || 1));

  // Detect any active selection or clicked annotation box inside the native PDF viewer
  let selectedText = '';
  let selectedAnnoId: string | null = null;
  let selectedRectEl: HTMLElement | null = null;

  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    const rng = sel.getRangeAt(0);
    if (outerEl.contains(rng.commonAncestorContainer)) {
      selectedText = sel.toString().trim();
    }
  }

  const clickedAnno = outerEl.querySelector<HTMLElement>('.pdf__rect--selected');
  if (clickedAnno) {
    selectedAnnoId = clickedAnno.getAttribute('data-node-id');
    const annoContent = clickedAnno.getAttribute('data-content')?.trim() || '';
    if (!selectedText && annoContent) selectedText = annoContent;
    selectedRectEl = (clickedAnno.firstElementChild as HTMLElement | null) ?? clickedAnno;
  }

  const pageEl =
    outerEl.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`) ??
    outerEl.querySelector<HTMLElement>('.page canvas')?.closest<HTMLElement>('.page') ??
    null;

  let fullPagePng: Uint8Array | null = null;
  let cropPng: Uint8Array | null = null;
  let pageText = '';

  if (pageEl) {
    const textLayer = pageEl.querySelector<HTMLElement>('.textLayer');
    if (textLayer?.textContent) {
      pageText = cleanExtractedPdfText(textLayer.textContent, 3000);
    }

    const canvas = pageEl.querySelector<HTMLCanvasElement>('canvas');
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      fullPagePng = await canvasToPngBytes(canvas);

      // If user clicked a highlighted/rectangle annotation on this page, crop a zoomed PNG of that box too!
      if (selectedRectEl && pageEl.contains(selectedRectEl)) {
        try {
          const cRect = canvas.getBoundingClientRect();
          const aRect = selectedRectEl.getBoundingClientRect();
          if (cRect.width > 10 && cRect.height > 10 && aRect.width > 6 && aRect.height > 6) {
            const scaleX = canvas.width / cRect.width;
            const scaleY = canvas.height / cRect.height;
            const pad = 12;
            const sx = Math.max(0, Math.round((aRect.left - cRect.left) * scaleX) - pad);
            const sy = Math.max(0, Math.round((aRect.top - cRect.top) * scaleY) - pad);
            const sw = Math.max(16, Math.min(canvas.width - sx, Math.round(aRect.width * scaleX) + pad * 2));
            const sh = Math.max(16, Math.min(canvas.height - sy, Math.round(aRect.height * scaleY) + pad * 2));
            const outCanvas = document.createElement('canvas');
            outCanvas.width = sw;
            outCanvas.height = sh;
            const ctx = outCanvas.getContext('2d');
            if (ctx) {
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, sw, sh);
              ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
              cropPng = await canvasToPngBytes(outCanvas);
            }
          }
        } catch {
          // Non-fatal: full page PNG is already captured
        }
      }
    }
  }

  return { pageNumber, fullPagePng, cropPng, pageText, selectedText, selectedAnnoId };
}

/**
 * Offscreen fallback renderer using bundled pdf.js + JBIG2/CJK wasm/cmaps:
 * Renders ANY page of a PDF (even scanned Chinese textbooks) to a crisp PNG,
 * and optionally crops a `.pdf.sya` rectangle annotation `[x1, y1, x2, y2]` in PDF coordinates!
 */
export async function renderPdfPageOffscreenToPng(
  repo: MemoFlowRepository,
  pdfAssetPath: string,
  pageNumber: number,
  pdfRect?: [number, number, number, number] | null,
): Promise<{ fullPagePng: Uint8Array | null; cropPng: Uint8Array | null; pageText: string }> {
  ensureHelperPdfWorker();
  const cleanPdf = normalizeAssetPath(pdfAssetPath);
  const bytes = await repo.api.getFileBinary(cleanPdf);

  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
  const pdfjsBase = `${origin}/plugins/memoflow-siyuan/pdfjs/`;

  const loadingTask = pdfjsLib.getDocument({
    data: bytes,
    cMapUrl: `${pdfjsBase}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfjsBase}standard_fonts/`,
    wasmUrl: `${pdfjsBase}wasm/`,
    iccUrl: `${pdfjsBase}iccs/`,
    useSystemFonts: true,
  } as unknown as Parameters<typeof pdfjsLib.getDocument>[0]);

  let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfDoc = await loadingTask.promise;
    const safePage = Math.max(1, Math.min(pdfDoc.numPages, Math.round(pageNumber)));
    const page = await pdfDoc.getPage(safePage);

    let pageText = '';
    try {
      const tc = await page.getTextContent();
      const raw = tc.items.map((it) => ('str' in it ? String(it.str) : '')).join(' ');
      pageText = cleanExtractedPdfText(raw, 3000);
    } catch {
      // Scanned page without text layer
    }

    const scale = 1.75;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { fullPagePng: null, cropPng: null, pageText };

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;

    const fullPagePng = await canvasToPngBytes(canvas);
    let cropPng: Uint8Array | null = null;

    if (pdfRect && pdfRect.length === 4) {
      try {
        const p1 = viewport.convertToViewportPoint(pdfRect[0], pdfRect[1]);
        const p2 = viewport.convertToViewportPoint(pdfRect[2], pdfRect[3]);
        const pad = 16;
        const left = Math.max(0, Math.floor(Math.min(p1[0], p2[0])) - pad);
        const top = Math.max(0, Math.floor(Math.min(p1[1], p2[1])) - pad);
        const right = Math.min(canvas.width, Math.ceil(Math.max(p1[0], p2[0])) + pad);
        const bottom = Math.min(canvas.height, Math.ceil(Math.max(p1[1], p2[1])) + pad);
        const sw = right - left;
        const sh = bottom - top;
        if (sw >= 16 && sh >= 16) {
          const outCanvas = document.createElement('canvas');
          outCanvas.width = sw;
          outCanvas.height = sh;
          const octx = outCanvas.getContext('2d');
          if (octx) {
            octx.fillStyle = '#ffffff';
            octx.fillRect(0, 0, sw, sh);
            octx.drawImage(canvas, left, top, sw, sh, 0, 0, sw, sh);
            cropPng = await canvasToPngBytes(outCanvas);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    return { fullPagePng, cropPng, pageText };
  } finally {
    try {
      await pdfDoc?.cleanup();
    } catch {
      // ignore
    }
    try {
      await loadingTask.destroy();
    } catch {
      // ignore
    }
  }
}

/**
 * Unified 1-click PDF page + optional annotation crop capture & upload to SiYuan assets.
 * Tries the live native SiYuan PDF viewer DOM first (instant!), falling back to offscreen pdf.js render.
 */
export async function captureAndUploadPdfPageForAi(
  repo: MemoFlowRepository,
  options: {
    pdfAsset: string;
    pageNumber?: number | null;
    nativeOuterEl?: HTMLElement | null;
    pdfRect?: [number, number, number, number] | null;
  },
): Promise<CapturedPdfForAiResult> {
  const cleanPdf = normalizeAssetPath(options.pdfAsset);
  const openCtx = options.nativeOuterEl
    ? {
        pdfAsset: cleanPdf,
        outerEl: options.nativeOuterEl,
        currentPage: Math.max(
          1,
          options.pageNumber ?? (Number(options.nativeOuterEl.querySelector<HTMLInputElement>('#pageNumber')?.value) || 1),
        ),
      }
    : findOpenNativePdfContext(cleanPdf);

  const targetPage = Math.max(1, options.pageNumber ?? openCtx?.currentPage ?? 1);
  let fullPagePng: Uint8Array | null = null;
  let cropPng: Uint8Array | null = null;
  let pageText = '';
  let selectedText = '';
  let selectedAnnoId: string | null = null;

  // 1. Fast path: grab directly from SiYuan's live native PDF viewer canvas if rendered on this page
  if (openCtx && !options.pdfRect) {
    const live = await captureLiveNativePdfDom(openCtx.outerEl, targetPage);
    fullPagePng = live.fullPagePng;
    cropPng = live.cropPng;
    pageText = live.pageText;
    selectedText = live.selectedText;
    selectedAnnoId = live.selectedAnnoId;
  }

  // 2. Offscreen pdf.js fallback (always used when cropping a .pdf.sya rect or when canvas isn't currently mounted)
  if (!fullPagePng || (options.pdfRect && !cropPng)) {
    const off = await renderPdfPageOffscreenToPng(repo, cleanPdf, targetPage, options.pdfRect ?? null);
    if (!fullPagePng) fullPagePng = off.fullPagePng;
    if (!cropPng) cropPng = off.cropPng;
    if (!pageText) pageText = off.pageText;
  }

  const ts = Date.now();
  let fullPageAsset: string | null = null;
  let cropAsset: string | null = null;

  if (cropPng) {
    cropAsset = await repo.api.uploadImageAsset(`mf-pdf-anno-p${targetPage}-${ts}.png`, cropPng, 'image/png');
  }
  if (fullPagePng) {
    fullPageAsset = await repo.api.uploadImageAsset(`mf-pdf-page-p${targetPage}-${ts}.png`, fullPagePng, 'image/png');
  }

  return {
    pdfAsset: cleanPdf,
    pageNumber: targetPage,
    fullPageAsset,
    cropAsset,
    pageText,
    selectedText,
    selectedAnnoId,
  };
}
