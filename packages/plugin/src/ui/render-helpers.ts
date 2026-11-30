import katex from 'katex';
import {
  getImageClozePresentation,
  renderFormulaClozeLatex,
  renderTextClozeMarkdown,
  type FormulaClozeSpec,
  type ImageClozeSpec,
} from '@memoflow-siyuan/core';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderLatexToHtml(latex: string, displayMode = true): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      throwOnError: false,
      strict: false,
    });
  } catch {
    return `<code>${escapeHtml(latex)}</code>`;
  }
}

/**
 * Lightweight, XSS-safe Markdown + KaTeX + SiYuan asset image renderer for Flow reading & cards.
 */
export function renderMemoMarkdownHtml(
  rawMd: string,
  options?: { clozeGroup?: number; revealCloze?: boolean; extractedQuotes?: string[] },
): string {
  let text = options?.clozeGroup
    ? renderTextClozeMarkdown(rawMd, options.clozeGroup, Boolean(options.revealCloze))
    : rawMd;

  // Stash already-safe cloze tags created by renderTextClozeMarkdown
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `@@MF_HTML_${idx}@@`;
  };

  text = text.replace(/<(mark|span) class="mf-cloze-(reveal|blank)">[\s\S]*?<\/\1>/g, (m) => stash(m));

  // Display math $$...$$
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) =>
    stash(`<div class="mf-formula-inline">${renderLatexToHtml(expr.trim(), true)}</div>`),
  );

  // Inline math $...$
  text = text.replace(/\$([^\n$]+?)\$/g, (_m, expr: string) =>
    stash(renderLatexToHtml(expr.trim(), false)),
  );

  // SiYuan asset images ![alt](assets/...)
  text = text.replace(/!\[([^\]]*)\]\((assets\/[^)\s]+)\)/g, (_m, alt: string, path: string) =>
    stash(`<img src="/${escapeHtml(path)}" alt="${escapeHtml(alt)}" loading="lazy" />`),
  );

  // Escape everything else safely
  let html = escapeHtml(text);

  // Highlight previously extracted quotes (SuperMemo anti-duplicate extract cue)
  if (options?.extractedQuotes && options.extractedQuotes.length > 0) {
    const sortedQuotes = [...options.extractedQuotes]
      .map((q) => q.trim())
      .filter((q) => q.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const q of sortedQuotes) {
      const escapedQ = escapeHtml(q);
      if (escapedQ.length < 4 || escapedQ.includes('@@MF_HTML_')) continue;
      const idx = html.indexOf(escapedQ);
      if (idx !== -1) {
        const mark = stash(`<mark class="mf-extracted-mark" title="已摘录/制卡片段（防重复）">${escapedQ}</mark>`);
        html = html.slice(0, idx) + mark + html.slice(idx + escapedQ.length);
      }
    }
  }

  // Basic inline markdown: bold, inline code, SiYuan block ref ((id "label"))
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\(\(([0-9a-zA-Z-]+)\s+&quot;([^&]+)&quot;\)\)/g, '<span class="mf-badge">↗ $2</span>');

  // Restore stashed HTML
  html = html.replace(/@@MF_HTML_(\d+)@@/g, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? '');
  return html;
}

export function renderFormulaClozeHtml(spec: FormulaClozeSpec, group: number, reveal: boolean): string {
  const latex = renderFormulaClozeLatex(spec, group, reveal);
  return renderLatexToHtml(latex, spec.displayMode !== false);
}

export function buildImageOcclusionElement(
  spec: ImageClozeSpec,
  activeGroup: number,
  reveal: boolean,
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'mf-img-occlusion-wrap';
  wrap.style.cursor = 'default';

  const img = document.createElement('img');
  img.src = spec.assetPath.startsWith('/') ? spec.assetPath : `/${spec.assetPath}`;
  img.alt = 'MemoFlow Image Cloze';
  wrap.appendChild(img);

  const masks = getImageClozePresentation(spec, activeGroup, reveal);
  for (const item of masks) {
    const box = document.createElement('div');
    box.className = `mf-mask-box is-${item.state}`;
    box.style.left = `${(item.mask.x * 100).toFixed(2)}%`;
    box.style.top = `${(item.mask.y * 100).toFixed(2)}%`;
    box.style.width = `${(item.mask.w * 100).toFixed(2)}%`;
    box.style.height = `${(item.mask.h * 100).toFixed(2)}%`;
    if (item.state === 'target-hidden') {
      box.textContent = item.mask.label || `c${item.mask.group} ?`;
    } else if (item.state === 'other-hidden') {
      box.textContent = `c${item.mask.group}`;
    }
    wrap.appendChild(box);
  }
  return wrap;
}
