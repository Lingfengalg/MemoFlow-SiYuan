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

export function splitDisplayTitle(fullTitle: string): { primary: string; secondary: string | null } {
  const idx = fullTitle.lastIndexOf(' · ');
  if (idx > 0 && idx < fullTitle.length - 3) {
    return {
      primary: fullTitle.slice(idx + 3).trim(),
      secondary: fullTitle.slice(0, idx).trim(),
    };
  }
  return { primary: fullTitle, secondary: null };
}

/**
 * Lightweight, XSS-safe Markdown + KaTeX + SiYuan asset renderer for Flow reading & cards.
 */
export function renderMemoMarkdownHtml(
  rawMd: string,
  options?: { clozeGroup?: number; revealCloze?: boolean; extractedQuotes?: string[] },
): string {
  const cleanedRaw = rawMd.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '');
  let text = options?.clozeGroup
    ? renderTextClozeMarkdown(cleanedRaw, options.clozeGroup, Boolean(options.revealCloze))
    : cleanedRaw;

  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `@@MF_HTML_${idx}@@`;
  };

  text = text.replace(/<(mark|span) class="mf-cloze-(reveal|blank)">[\s\S]*?<\/\1>/g, (m) => stash(m));

  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) =>
    stash(`<div class="mf-formula-inline">${renderLatexToHtml(expr.trim(), true)}</div>`),
  );

  text = text.replace(/\$([^\n$]+?)\$/g, (_m, expr: string) =>
    stash(renderLatexToHtml(expr.trim(), false)),
  );

  text = text.replace(/!\[([^\]]*)\]\((assets\/[^)\s]+)\)/g, (_m, alt: string, path: string) =>
    stash(`<img src="/${escapeHtml(path)}" alt="${escapeHtml(alt)}" loading="lazy" />`),
  );

  text = text.replace(/\[([^\]]+)\]\((assets\/[^)\s]+|https?:\/\/[^)\s]+)\)/g, (_m, label: string, href: string) => {
    if (href.startsWith('assets/')) {
      const hashIdx = href.indexOf('#');
      const rawAsset = hashIdx === -1 ? href : href.slice(0, hashIdx);
      const hashPart = hashIdx === -1 ? '' : href.slice(hashIdx + 1);
      const pageMatch = hashPart.match(/page=(\d+)/i);
      const pageNum = pageMatch ? Math.max(1, Number(pageMatch[1])) : 1;
      if (/\.pdf$/i.test(rawAsset)) {
        return stash(
          `<a class="mf-md-link mf-pdf-link" href="javascript:void(0)" data-mf-pdf-asset="${escapeHtml(rawAsset)}" data-mf-pdf-page="${pageNum}">📄 ${escapeHtml(label)}</a>`,
        );
      }
      return stash(
        `<a class="mf-md-link" href="javascript:void(0)" data-mf-asset-path="${escapeHtml(rawAsset)}">${escapeHtml(label)}</a>`,
      );
    }
    return stash(
      `<a class="mf-md-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`,
    );
  });

  let html = escapeHtml(text);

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

  html = html
    .split('\n')
    .map((line) => {
      if (/^###\s+/.test(line)) return `<div class="mf-md-h3">${line.replace(/^###\s+/, '')}</div>`;
      if (/^##\s+/.test(line)) return `<div class="mf-md-h2">${line.replace(/^##\s+/, '')}</div>`;
      if (/^#\s+/.test(line)) return `<div class="mf-md-h1">${line.replace(/^#\s+/, '')}</div>`;
      if (/^&gt;\s?/.test(line)) return `<div class="mf-md-quote">${line.replace(/^&gt;\s?/, '')}</div>`;
      return line;
    })
    .join('\n');

  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\(\(([0-9a-zA-Z-]+)\s+&quot;([^&]+)&quot;\)\)/g, '<span class="mf-badge">↗ $2</span>');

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
