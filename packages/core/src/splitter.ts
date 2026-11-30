import { normalizePriority } from './priority.js';
import type { PushQueuePriority } from './types.js';

const DAY_MS = 86_400_000;

export interface PlannedMarkdownSection {
  index: number;
  title: string;
  markdown: string;
  charCount: number;
  priority: PushQueuePriority;
  staggerOffsetDays: number;
  dueAt: number;
}

export interface MarkdownSplitPlan {
  sourceTitle: string;
  strategy: 'heading' | 'chars';
  headingLevel: number;
  sections: PlannedMarkdownSection[];
}

export interface SplitMarkdownOptions {
  sourceTitle: string;
  strategy?: 'auto' | 'heading' | 'chars';
  /** Heading level to split on when strategy is heading (1, 2, or 3; default 2) */
  headingLevel?: 1 | 2 | 3;
  /** Target characters per chunk when splitting flat long text (default 1800) */
  charsPerChunk?: number;
  startPriority?: PushQueuePriority;
  endPriority?: PushQueuePriority;
  staggerDaysPerSection?: number;
  immediateDueCount?: number;
  nowMs?: number;
}

function assignScheduleToRawSections(
  sourceTitle: string,
  strategy: 'heading' | 'chars',
  headingLevel: number,
  rawSections: Array<{ title: string; markdown: string }>,
  options: SplitMarkdownOptions,
): MarkdownSplitPlan {
  const nowMs = options.nowMs ?? Date.now();
  const startP = normalizePriority(options.startPriority ?? 3);
  const endP = normalizePriority(options.endPriority ?? 7);
  const staggerDays = Math.max(0, Math.min(14, Math.round(options.staggerDaysPerSection ?? 1)));
  const immediateCount = Math.max(1, Math.min(10, Math.round(options.immediateDueCount ?? 2)));
  const total = Math.max(1, rawSections.length);

  const sections: PlannedMarkdownSection[] = rawSections.map((raw, idx) => {
    const ratio = total <= 1 ? 0 : idx / (total - 1);
    const priority = normalizePriority(Math.round(startP + ratio * (endP - startP)));
    const staggerOffsetDays = idx < immediateCount ? 0 : (idx - immediateCount + 1) * staggerDays;
    return {
      index: idx,
      title: raw.title.trim() || `${sourceTitle} · 第 ${idx + 1} 节`,
      markdown: raw.markdown.trim(),
      charCount: raw.markdown.trim().length,
      priority,
      staggerOffsetDays,
      dueAt: nowMs + staggerOffsetDays * DAY_MS,
    };
  });

  return {
    sourceTitle: sourceTitle.trim() || '长文拆分',
    strategy,
    headingLevel,
    sections,
  };
}

function stripLeadingFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '');
}

function splitByHeadings(markdown: string, level: 1 | 2 | 3): Array<{ title: string; markdown: string }> {
  const lines = stripLeadingFrontmatter(markdown).replace(/\r\n/g, '\n').split('\n');
  const headingRe = new RegExp(`^#{1,${level}}\\s+(.+?)\\s*#*$`);
  let inFence = false;
  let fenceChar = '';

  const raw: Array<{ title: string; lines: string[] }> = [];
  let currentTitle = '导言 / 开头摘要';
  let currentLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed.slice(0, 3);
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      currentLines.push(line);
      continue;
    }

    if (!inFence) {
      const m = headingRe.exec(line);
      if (m) {
        const body = currentLines.join('\n').trim();
        // Only emit previous section if it has meaningful body beyond a lone heading line
        const nonHeadingContent = currentLines.filter((l) => l.trim() && !headingRe.test(l)).join('').trim();
        if (body.length > 0 && nonHeadingContent.length > 0) {
          raw.push({ title: currentTitle, lines: currentLines });
        }
        currentTitle = m[1]!.replace(/[*_`~]/g, '').trim();
        currentLines = [line];
        continue;
      }
    }
    currentLines.push(line);
  }

  const tailBody = currentLines.join('\n').trim();
  if (tailBody.length > 0) {
    raw.push({ title: currentTitle, lines: currentLines });
  }

  return raw
    .map((r) => ({ title: r.title, markdown: r.lines.join('\n').trim() }))
    .filter((r) => r.markdown.length > 0);
}

function splitByParagraphChunks(
  markdown: string,
  sourceTitle: string,
  charsPerChunk: number,
): Array<{ title: string; markdown: string }> {
  const target = Math.max(300, Math.min(12_000, Math.round(charsPerChunk)));
  const blocks = markdown
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length === 0) return [];

  const chunks: Array<{ title: string; markdown: string }> = [];
  let buf: string[] = [];
  let len = 0;

  const flush = () => {
    if (buf.length === 0) return;
    const text = buf.join('\n\n');
    const firstLine = buf[0]!.replace(/^#+\s+/, '').replace(/[*_`[\]()]/g, '').trim();
    const idx = chunks.length + 1;
    chunks.push({
      title: firstLine.length >= 4 ? `第 ${idx} 段 · ${firstLine.slice(0, 28)}` : `${sourceTitle} · 第 ${idx} 节`,
      markdown: text,
    });
    buf = [];
    len = 0;
  };

  for (const blk of blocks) {
    if (len > 0 && len + blk.length > target) {
      flush();
    }
    buf.push(blk);
    len += blk.length + 2;
  }
  flush();
  return chunks;
}

/**
 * SuperMemo-style Markdown Split:
 * Splits a long Markdown document by heading level (preserving code fences!)
 * or paragraph character chunks, assigning staggered due dates and priority gradients.
 */
export function splitMarkdownIntoSections(
  markdown: string,
  options: SplitMarkdownOptions,
): MarkdownSplitPlan {
  const level = options.headingLevel ?? 2;
  const strategyPref = options.strategy ?? 'auto';
  const charsPerChunk = options.charsPerChunk ?? 1800;

  if (strategyPref === 'heading' || strategyPref === 'auto') {
    const byHeadings = splitByHeadings(markdown, level);
    if (byHeadings.length >= 2 || strategyPref === 'heading') {
      return assignScheduleToRawSections(options.sourceTitle, 'heading', level, byHeadings, options);
    }
  }

  const byChars = splitByParagraphChunks(markdown, options.sourceTitle, charsPerChunk);
  return assignScheduleToRawSections(options.sourceTitle, 'chars', level, byChars, options);
}

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
  '&ldquo;': '“',
  '&rdquo;': '”',
});

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp|mdash|ndash|hellip|ldquo|rdquo);/g, (m) => HTML_ENTITY_MAP[m] ?? m)
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

/**
 * Cleanly converts HTML / XHTML (from Web Clipper paste, EPUB chapters, or Anki fields)
 * into readable Markdown while preserving structure and converting MathJax delimiters.
 */
export function htmlToCleanMarkdown(rawHtml: string): string {
  let s = rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  // Convert Anki / MathJax delimiters to standard Markdown LaTeX
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (_m, expr: string) => `\n$$${expr.trim()}$$\n`);
  s = s.replace(/\\\(([\s\S]+?)\\\)/g, (_m, expr: string) => `$${expr.trim()}$`);

  // Headings
  for (let lvl = 1; lvl <= 6; lvl++) {
    const hashes = '#'.repeat(lvl);
    s = s.replace(new RegExp(`<h${lvl}[^>]*>([\\s\\S]*?)<\\/h${lvl}>`, 'gi'), (_m, inner: string) => {
      return `\n\n${hashes} ${inner.replace(/<[^>]+>/g, '').trim()}\n\n`;
    });
  }

  // Code blocks & inline code
  s = s.replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, code: string) => {
    return `\n\n\`\`\`\n${decodeHtmlEntities(code).trim()}\n\`\`\`\n\n`;
  });
  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, code: string) => `\`${code.replace(/<[^>]+>/g, '')}\``);

  // Emphasis & links
  s = s.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  s = s.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');
  s = s.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, txt: string) => {
    const cleanTxt = txt.replace(/<[^>]+>/g, '').trim();
    if (!cleanTxt || href.startsWith('#') || href.startsWith('javascript:')) return cleanTxt;
    return `[${cleanTxt}](${href})`;
  });

  // Lists & quotes
  s = s.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, q: string) => {
    const lines = q.replace(/<[^>]+>/g, '').trim().split('\n');
    return `\n\n${lines.map((l) => `> ${l.trim()}`).join('\n')}\n\n`;
  });
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, li: string) => `\n- ${li.replace(/<[^>]+>/g, '').trim()}`);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|tr|ul|ol)>/gi, '\n\n');

  // Strip remaining tags & decode entities
  s = decodeHtmlEntities(s.replace(/<[^>]+>/g, ''));
  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
