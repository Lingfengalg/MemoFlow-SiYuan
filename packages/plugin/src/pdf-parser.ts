import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  buildPdfChapterPlan,
  cleanExtractedPdfText,
  type BuildPdfChapterPlanInput,
  type PdfChapterPlan,
  type RawPdfOutlineItem,
} from '@memoflow-siyuan/core';

let workerConfigured = false;

function ensurePdfWorkerConfigured(): void {
  if (workerConfigured) return;
  workerConfigured = true;
  if (typeof window !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = '/plugins/memoflow-siyuan/pdf.worker.min.mjs';
  }
}

interface PdfOutlineNode {
  title: string;
  dest: string | unknown[] | null;
  items?: PdfOutlineNode[];
}

export interface ParsePdfOptions {
  bookTitle: string;
  pagesPerChunk?: number;
  maxOutlineLevel?: number;
  maxSections?: number;
  startPriority?: BuildPdfChapterPlanInput['startPriority'];
  endPriority?: BuildPdfChapterPlanInput['endPriority'];
  staggerDaysPerSection?: number;
  immediateDueCount?: number;
  extractSummaries?: boolean;
  nowMs?: number;
  onProgress?: (stage: string, done: number, total: number) => void;
}

/**
 * Parses a PDF buffer (even large multi-hundred-page textbooks) to extract:
 * 1) Total pages & hierarchical embedded outline (bookmarks) -> exact 1-based page numbers
 * 2) Opening-page text summaries for every planned section (when extractSummaries !== false)
 * 3) Complete Foliole staggered priority chapter plan
 */
export async function parsePdfToChapterPlan(
  bytes: Uint8Array,
  options: ParsePdfOptions,
): Promise<PdfChapterPlan> {
  ensurePdfWorkerConfigured();
  options.onProgress?.('正在打开 PDF 并读取目录结构...', 0, 1);

  const dataCopy = new Uint8Array(bytes.byteLength);
  dataCopy.set(bytes);

  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
  const pdfjsBase = `${origin}/plugins/memoflow-siyuan/pdfjs/`;
  const loadingTask = pdfjsLib.getDocument({
    data: dataCopy,
    useSystemFonts: true,
    isEvalSupported: false,
    ...(typeof window === 'undefined'
      ? { disableWorker: true }
      : {
          cMapUrl: `${pdfjsBase}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${pdfjsBase}standard_fonts/`,
          wasmUrl: `${pdfjsBase}wasm/`,
          iccUrl: `${pdfjsBase}iccs/`,
        }),
  } as unknown as Parameters<typeof pdfjsLib.getDocument>[0]);

  const pdf = await loadingTask.promise;
  try {
    const totalPages = pdf.numPages;
    const rawOutline: RawPdfOutlineItem[] = [];

    const outlineTree = (await pdf.getOutline().catch(() => null)) as PdfOutlineNode[] | null;
    if (Array.isArray(outlineTree) && outlineTree.length > 0) {
      const resolveDestPage = async (dest: string | unknown[] | null): Promise<number | null> => {
        try {
          let explicitDest: unknown[] | null = null;
          if (typeof dest === 'string') {
            explicitDest = (await pdf.getDestination(dest)) as unknown[] | null;
          } else if (Array.isArray(dest)) {
            explicitDest = dest;
          }
          if (!explicitDest || explicitDest.length === 0) return null;
          const ref = explicitDest[0];
          if (typeof ref === 'number') return ref + 1;
          if (ref && typeof ref === 'object') {
            const pageIdx = await pdf.getPageIndex(ref as Parameters<typeof pdf.getPageIndex>[0]);
            return pageIdx + 1;
          }
          return null;
        } catch {
          return null;
        }
      };

      const walk = async (items: PdfOutlineNode[], level: number): Promise<void> => {
        for (const item of items) {
          const title = (item.title ?? '').trim();
          if (title) {
            const pageNum = await resolveDestPage(item.dest);
            if (pageNum !== null && pageNum >= 1 && pageNum <= totalPages) {
              rawOutline.push({ title, pageNumber: pageNum, level });
            }
          }
          if (Array.isArray(item.items) && item.items.length > 0 && level < 2) {
            await walk(item.items, level + 1);
          }
        }
      };

      await walk(outlineTree, 0);
    }

    // Build initial plan to know exact starting pages before extracting text summaries
    const initialPlan = buildPdfChapterPlan({
      bookTitle: options.bookTitle,
      totalPages,
      outline: rawOutline,
      pagesPerChunk: options.pagesPerChunk,
      maxOutlineLevel: options.maxOutlineLevel,
      maxSections: options.maxSections,
      startPriority: options.startPriority,
      endPriority: options.endPriority,
      staggerDaysPerSection: options.staggerDaysPerSection,
      immediateDueCount: options.immediateDueCount,
      nowMs: options.nowMs,
    });

    const pageSummaries = new Map<number, string>();
    if (options.extractSummaries !== false) {
      const uniqueStartPages = [...new Set(initialPlan.sections.map((s) => s.pageStart))];
      for (let i = 0; i < uniqueStartPages.length; i++) {
        const pageNum = uniqueStartPages[i]!;
        options.onProgress?.(`正在提取章节首页摘要（第 ${pageNum} 页）...`, i + 1, uniqueStartPages.length);
        try {
          const page = await pdf.getPage(pageNum);
          const content = await page.getTextContent();
          const joined = (content.items as Array<{ str?: string; hasEOL?: boolean }>)
            .map((it) => (it.str ?? '') + (it.hasEOL ? '\n' : ' '))
            .join('');
          const cleaned = cleanExtractedPdfText(joined, 520);
          if (cleaned.length >= 12) {
            pageSummaries.set(pageNum, cleaned);
          }
          page.cleanup();
        } catch {
          // Scanned image page or font glitch -> safely skip text summary
        }
      }
    }

    return buildPdfChapterPlan({
      bookTitle: options.bookTitle,
      totalPages,
      outline: rawOutline,
      pagesPerChunk: options.pagesPerChunk,
      maxOutlineLevel: options.maxOutlineLevel,
      maxSections: options.maxSections,
      startPriority: options.startPriority,
      endPriority: options.endPriority,
      staggerDaysPerSection: options.staggerDaysPerSection,
      immediateDueCount: options.immediateDueCount,
      nowMs: options.nowMs,
      pageSummaries,
    });
  } finally {
    await loadingTask.destroy();
  }
}
