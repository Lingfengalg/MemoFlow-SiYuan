import type { FormulaClozeRange, FormulaClozeSpec, ImageClozeMask, ImageClozeSpec } from './types.js';

// ==================== 1. Text Cloze ({{c1::answer::hint}}) ====================

const CLOZE_RE = /\{\{c(\d+)::([^}:]+)(?:::([^}]+))?\}\}/g;

export interface ParsedTextCloze {
  group: number;
  answer: string;
  hint: string | null;
  raw: string;
}

export function extractTextClozeGroups(markdown: string): number[] {
  const groups = new Set<number>();
  for (const m of markdown.matchAll(CLOZE_RE)) {
    groups.add(Number(m[1]));
  }
  return [...groups].sort((a, b) => a - b);
}

export function parseTextClozes(markdown: string): ParsedTextCloze[] {
  const out: ParsedTextCloze[] = [];
  for (const m of markdown.matchAll(CLOZE_RE)) {
    out.push({
      group: Number(m[1]),
      answer: m[2] ?? '',
      hint: m[3] ?? null,
      raw: m[0],
    });
  }
  return out;
}

export function renderTextClozeMarkdown(
  markdown: string,
  activeGroup: number,
  reveal: boolean,
): string {
  return markdown.replace(CLOZE_RE, (_full, gStr: string, answer: string, hint?: string) => {
    const g = Number(gStr);
    if (g !== activeGroup) {
      return answer;
    }
    if (reveal) {
      return `<mark class="mf-cloze-reveal">${escapeHtml(answer)}</mark>`;
    }
    const placeholder = hint?.trim() ? `[${escapeHtml(hint.trim())}]` : '[ ... ]';
    return `<span class="mf-cloze-blank">${placeholder}</span>`;
  });
}

export function wrapSelectionAsTextCloze(
  text: string,
  start: number,
  end: number,
  group: number = 1,
  hint?: string,
): string {
  const s = Math.max(0, Math.min(start, text.length));
  const e = Math.max(s, Math.min(end, text.length));
  const selected = text.slice(s, e);
  if (!selected.trim()) return text;
  const suffix = hint?.trim() ? `::${hint.trim()}` : '';
  return `${text.slice(0, s)}{{c${Math.max(1, Math.round(group))}::${selected}${suffix}}}${text.slice(e)}`;
}

// ==================== 2. Formula Cloze (Foliole-style LaTeX occlusion) ====================

export interface LatexToken {
  text: string;
  start: number;
  end: number;
  selectable: boolean;
}

/**
 * Splits a LaTeX expression into clickable, semantically meaningful tokens
 * (\frac{...}{...}, \command, superscript/subscript groups, symbols, numbers)
 * so users can tap sub-expressions to mask them cleanly without breaking LaTeX syntax.
 */
export function tokenizeLatexForCloze(latex: string): LatexToken[] {
  const tokens: LatexToken[] = [];
  let i = 0;

  const consumeBalancedBraces = (pos: number): number => {
    if (latex[pos] !== '{') return pos;
    let depth = 0;
    let j = pos;
    while (j < latex.length) {
      if (latex[j] === '\\' && j + 1 < latex.length) {
        j += 2;
        continue;
      }
      if (latex[j] === '{') depth += 1;
      else if (latex[j] === '}') {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
      j += 1;
    }
    return latex.length;
  };

  while (i < latex.length) {
    if (/\s/.test(latex[i]!)) {
      const start = i;
      while (i < latex.length && /\s/.test(latex[i]!)) i += 1;
      tokens.push({ text: latex.slice(start, i), start, end: i, selectable: false });
      continue;
    }

    if (latex[i] === '\\') {
      const start = i;
      i += 1;
      if (i < latex.length && /[a-zA-Z]/.test(latex[i]!)) {
        while (i < latex.length && /[a-zA-Z]/.test(latex[i]!)) i += 1;
        const cmd = latex.slice(start, i);
        // Attach arguments for common structured commands (\frac, \sqrt, \vec, \hat, \text, \mathbf, etc.)
        if (cmd === '\\frac' || cmd === '\\dfrac' || cmd === '\\tfrac' || cmd === '\\binom') {
          let p = i;
          while (p < latex.length && /\s/.test(latex[p]!)) p += 1;
          if (latex[p] === '{') p = consumeBalancedBraces(p);
          while (p < latex.length && /\s/.test(latex[p]!)) p += 1;
          if (latex[p] === '{') p = consumeBalancedBraces(p);
          i = p;
        } else if (
          cmd === '\\sqrt' ||
          cmd === '\\vec' ||
          cmd === '\\hat' ||
          cmd === '\\bar' ||
          cmd === '\\tilde' ||
          cmd === '\\mathbf' ||
          cmd === '\\mathrm' ||
          cmd === '\\mathcal' ||
          cmd === '\\text'
        ) {
          let p = i;
          if (cmd === '\\sqrt' && latex[p] === '[') {
            const closeBracket = latex.indexOf(']', p);
            if (closeBracket !== -1) p = closeBracket + 1;
          }
          if (latex[p] === '{') p = consumeBalancedBraces(p);
          i = p;
        }
      } else if (i < latex.length) {
        i += 1;
      }
      tokens.push({ text: latex.slice(start, i), start, end: i, selectable: true });
      continue;
    }

    if (latex[i] === '{') {
      const start = i;
      i = consumeBalancedBraces(i);
      tokens.push({ text: latex.slice(start, i), start, end: i, selectable: true });
      continue;
    }

    if (/[A-Za-z0-9]/.test(latex[i]!)) {
      const start = i;
      while (i < latex.length && /[A-Za-z0-9.]/.test(latex[i]!)) i += 1;
      // Include immediate simple subscript/superscript like x_i or n^2
      if ((latex[i] === '_' || latex[i] === '^') && i + 1 < latex.length) {
        i += 1;
        if (latex[i] === '{') i = consumeBalancedBraces(i);
        else i += 1;
      }
      tokens.push({ text: latex.slice(start, i), start, end: i, selectable: true });
      continue;
    }

    const start = i;
    i += 1;
    tokens.push({ text: latex.slice(start, i), start, end: i, selectable: true });
  }

  return tokens;
}

export function normalizeFormulaClozeRanges(
  latex: string,
  ranges: ReadonlyArray<FormulaClozeRange>,
): FormulaClozeRange[] {
  const valid = ranges
    .map((r) => ({
      start: Math.max(0, Math.min(Math.round(r.start), latex.length)),
      end: Math.max(0, Math.min(Math.round(r.end), latex.length)),
      group: Math.max(1, Math.round(r.group)),
      ...(r.hint ? { hint: r.hint } : {}),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  // Drop overlapping spans deterministically
  const nonOverlapping: FormulaClozeRange[] = [];
  for (const r of valid) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (prev && r.start < prev.end) continue;
    nonOverlapping.push(r);
  }
  return nonOverlapping;
}

export function getFormulaClozeGroups(spec: FormulaClozeSpec): number[] {
  const groups = new Set<number>();
  for (const r of normalizeFormulaClozeRanges(spec.latex, spec.ranges)) {
    groups.add(r.group);
  }
  return [...groups].sort((a, b) => a - b);
}

/**
 * Renders valid KaTeX LaTeX with active cloze ranges masked (front) or highlighted (back).
 */
export function renderFormulaClozeLatex(
  spec: FormulaClozeSpec,
  activeGroup: number,
  reveal: boolean,
): string {
  const ranges = normalizeFormulaClozeRanges(spec.latex, spec.ranges);
  if (ranges.length === 0) return spec.latex;

  let out = '';
  let cursor = 0;
  for (const r of ranges) {
    out += spec.latex.slice(cursor, r.start);
    const segment = spec.latex.slice(r.start, r.end);
    if (r.group !== activeGroup) {
      out += segment;
    } else if (reveal) {
      out += `{\\color{#1b7a43}{\\underline{${segment}}}}`;
    } else {
      const hintSafe = r.hint ? r.hint.replace(/[{}]/g, '') : '?';
      out += `{\\color{#1b7a43}{\\boxed{\\text{ ${hintSafe} }}}}`;
    }
    cursor = r.end;
  }
  out += spec.latex.slice(cursor);
  return out;
}

// ==================== 3. Image Cloze (Foliole-style Image/PDF Occlusion) ====================

export function normalizeImageClozeMasks(masks: ReadonlyArray<ImageClozeMask>): ImageClozeMask[] {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  return masks
    .map((m) => {
      const x = clamp01(m.x);
      const y = clamp01(m.y);
      const w = Math.max(0.01, Math.min(1 - x, clamp01(m.w)));
      const h = Math.max(0.01, Math.min(1 - y, clamp01(m.h)));
      return {
        id: m.id,
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        w: Number(w.toFixed(4)),
        h: Number(h.toFixed(4)),
        group: Math.max(1, Math.round(m.group)),
        ...(m.label ? { label: m.label } : {}),
      };
    })
    .filter((m) => m.w > 0 && m.h > 0);
}

export function getImageClozeGroups(spec: ImageClozeSpec): number[] {
  const groups = new Set<number>();
  for (const m of normalizeImageClozeMasks(spec.masks)) {
    groups.add(m.group);
  }
  return [...groups].sort((a, b) => a - b);
}

export interface RenderedImageMask {
  mask: ImageClozeMask;
  state: 'target-hidden' | 'target-revealed' | 'other-hidden' | 'other-clear';
}

export function getImageClozePresentation(
  spec: ImageClozeSpec,
  activeGroup: number,
  reveal: boolean,
): RenderedImageMask[] {
  const hideOthers = spec.hideAllGuessOne !== false;
  return normalizeImageClozeMasks(spec.masks).map((mask) => {
    const isTarget = mask.group === activeGroup;
    if (isTarget) {
      return { mask, state: reveal ? 'target-revealed' : 'target-hidden' };
    }
    return { mask, state: hideOthers && !reveal ? 'other-hidden' : 'other-clear' };
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
