import { normalizePriority } from './priority.js';
import type { PushQueuePriority } from './types.js';

export interface RawPdfOutlineItem {
  title: string;
  pageNumber: number; // 1-based
  level: number; // 0 = chapter, 1 = section, 2 = subsection
}

export interface PlannedPdfSection {
  index: number;
  title: string;
  level: number;
  pageStart: number;
  pageEnd: number;
  priority: PushQueuePriority;
  staggerOffsetDays: number;
  dueAt: number;
  leadSummary: string;
}

export interface BuildPdfChapterPlanInput {
  bookTitle: string;
  totalPages: number;
  outline: ReadonlyArray<RawPdfOutlineItem>;
  /** Fallback pages per section if PDF has no embedded outline (default 10) */
  pagesPerChunk?: number;
  /** Maximum outline depth to expand: 0 = chapters only, 1 = chapters + sections (default 1) */
  maxOutlineLevel?: number;
  /** Maximum sections to generate (safety ceiling for huge PDFs, default 80) */
  maxSections?: number;
  /** Priority for first section (default 2) */
  startPriority?: PushQueuePriority;
  /** Priority for last section (default 7) */
  endPriority?: PushQueuePriority;
  /** Days between consecutive initial due dates (default 1: Ch1 today, Ch2 tomorrow...) */
  staggerDaysPerSection?: number;
  /** How many initial sections start due immediately today (default 2) */
  immediateDueCount?: number;
  nowMs?: number;
  /** Optional map of 1-based pageNumber -> extracted opening text summary */
  pageSummaries?: ReadonlyMap<number, string> | Record<number, string>;
}

export interface PdfChapterPlan {
  bookTitle: string;
  totalPages: number;
  strategy: 'outline' | 'page-chunks';
  sections: PlannedPdfSection[];
}

function getSummaryForPage(
  summaries: BuildPdfChapterPlanInput['pageSummaries'],
  pageNum: number,
): string {
  if (!summaries) return '';
  if (summaries instanceof Map) return (summaries.get(pageNum) ?? '').trim();
  return ((summaries as Record<number, string>)[pageNum] ?? '').trim();
}

export function cleanExtractedPdfText(rawText: string, maxChars = 520): string {
  const normalized = rawText
    .replace(/\r\n?/g, '\n')
    .replace(/-\s*\n\s*/g, '') // de-hyphenate line breaks
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  const slice = normalized.slice(0, maxChars);
  const lastStop = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('. '), slice.lastIndexOf('\n'));
  return (lastStop > maxChars * 0.55 ? slice.slice(0, lastStop + 1) : slice).trim() + ' …';
}

/**
 * Turns a PDF's outline (or page count when no outline exists) into a ready-to-enroll
 * Foliole incremental reading plan with smooth priority gradient and staggered start dates.
 */
export function buildPdfChapterPlan(input: BuildPdfChapterPlanInput): PdfChapterPlan {
  const totalPages = Math.max(1, Math.round(input.totalPages));
  const pagesPerChunk = Math.max(2, Math.min(50, Math.round(input.pagesPerChunk ?? 10)));
  const maxLevel = Math.max(0, Math.min(3, Math.round(input.maxOutlineLevel ?? 1)));
  const maxSections = Math.max(1, Math.min(200, Math.round(input.maxSections ?? 80)));
  const startPriority = normalizePriority(input.startPriority ?? 2);
  const endPriority = normalizePriority(input.endPriority ?? 7);
  const staggerDays = Math.max(0, Math.min(14, Number(input.staggerDaysPerSection ?? 1)));
  const immediateCount = Math.max(1, Math.min(10, Math.round(input.immediateDueCount ?? 2)));
  const nowMs = input.nowMs ?? Date.now();

  // Filter outline by depth; if too many sections at maxLevel, gracefully collapse to level 0
  const validOutline = input.outline
    .filter((item) => item.title.trim().length > 0 && Number.isFinite(item.pageNumber) && item.pageNumber >= 1 && item.pageNumber <= totalPages)
    .map((item) => ({
      title: item.title.trim().replace(/\s+/g, ' '),
      pageNumber: Math.round(item.pageNumber),
      level: Math.max(0, Math.round(item.level)),
    }));

  let chosen = validOutline.filter((x) => x.level <= maxLevel);
  if (chosen.length > maxSections && maxLevel > 0) {
    const level0 = validOutline.filter((x) => x.level === 0);
    if (level0.length >= 2) chosen = level0;
  }

  // Deduplicate identical (pageNumber, title) and keep ascending page order
  const deduped: RawPdfOutlineItem[] = [];
  const seen = new Set<string>();
  for (const item of chosen) {
    const key = `${item.pageNumber}::${item.title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  deduped.sort((a, b) => a.pageNumber - b.pageNumber || a.level - b.level);

  let strategy: 'outline' | 'page-chunks' = 'outline';
  let rawRanges: Array<{ title: string; level: number; pageStart: number; pageEnd: number }> = [];

  if (deduped.length >= 2) {
    const trimmed = deduped.slice(0, maxSections);
    for (let i = 0; i < trimmed.length; i++) {
      const cur = trimmed[i]!;
      const next = trimmed[i + 1];
      const pageStart = cur.pageNumber;
      const pageEnd = next ? Math.max(pageStart, next.pageNumber - (next.pageNumber > pageStart ? 1 : 0)) : totalPages;
      rawRanges.push({
        title: cur.title,
        level: cur.level,
        pageStart,
        pageEnd: Math.min(totalPages, pageEnd),
      });
    }
  } else {
    strategy = 'page-chunks';
    let idx = 1;
    for (let p = 1; p <= totalPages && rawRanges.length < maxSections; p += pagesPerChunk) {
      const pageEnd = Math.min(totalPages, p + pagesPerChunk - 1);
      rawRanges.push({
        title: `第 ${String(idx).padStart(2, '0')} 节（第 ${p}–${pageEnd} 页）`,
        level: 0,
        pageStart: p,
        pageEnd,
      });
      idx += 1;
    }
  }

  const count = rawRanges.length;
  const sections: PlannedPdfSection[] = rawRanges.map((r, i) => {
    const frac = count <= 1 ? 0 : i / (count - 1);
    const prio = normalizePriority(startPriority + frac * (endPriority - startPriority));
    const offsetDays = i < immediateCount ? 0 : Math.round((i - immediateCount + 1) * staggerDays);
    const summaryRaw = getSummaryForPage(input.pageSummaries, r.pageStart);
    return {
      index: i,
      title: r.title,
      level: r.level,
      pageStart: r.pageStart,
      pageEnd: r.pageEnd,
      priority: prio,
      staggerOffsetDays: offsetDays,
      dueAt: nowMs + offsetDays * 86_400_000,
      leadSummary: summaryRaw ? cleanExtractedPdfText(summaryRaw) : '',
    };
  });

  return {
    bookTitle: input.bookTitle.trim() || '未命名 PDF 教材',
    totalPages,
    strategy,
    sections,
  };
}

export function renderPdfSectionDocumentMarkdown(input: {
  bookTitle: string;
  pdfAssetPath?: string | null;
  splitPdfAssetPath?: string | null;
  section: PlannedPdfSection;
}): string {
  const { bookTitle, pdfAssetPath, splitPdfAssetPath, section } = input;
  const pageCount = Math.max(1, section.pageEnd - section.pageStart + 1);
  const lines = [
    `# ${section.title}`,
    '',
    `> 教材：《${bookTitle}》 · 原书页码：**第 ${section.pageStart}–${section.pageEnd} 页（共 ${pageCount} 页）** · 初始优先级：**P${section.priority}**`,
  ];
  if (splitPdfAssetPath) {
    lines.push(`> [本章独立切分 PDF（${pageCount} 页，点击秒开）](${splitPdfAssetPath})`);
  }
  if (pdfAssetPath) {
    lines.push(`> [打开完整原书 PDF（原书第 ${section.pageStart} 页）](${pdfAssetPath})`);
  }
  lines.push('');
  if (section.leadSummary) {
    lines.push(
      `## 本节首页自动摘要（p.${section.pageStart}）`,
      '',
      `> ${section.leadSummary.replace(/\n/g, '\n> ')}`,
      '',
    );
  }
  lines.push(
    '## 核心直觉与定理摘录',
    '',
    '- （左侧分屏打开本章独立 PDF，框选公式图/几何图直接贴到这里）',
    '',
    '## 卡壳点与 AI 伴读提问',
    '',
    '- （开启自动跟随后，把光标停在任意卡壳段落或截图上，直接向 Antigravity / agy 提问即可）',
    '',
  );
  return lines.join('\n');
}
