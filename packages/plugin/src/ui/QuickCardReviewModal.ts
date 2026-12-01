import { Dialog, showMessage } from 'siyuan';
import {
  inspectElementMetrics,
  previewFsrsIntervals,
  type FsrsRatingValue,
  type IrNodeRecord,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openDeleteNodesDialog } from './DeleteConfirmModal.js';
import {
  buildImageOcclusionElement,
  escapeHtml,
  renderFormulaClozeHtml,
  renderMemoMarkdownHtml,
} from './render-helpers.js';

/**
 * Lightweight 1-card FSRS-6 review popup for Native SiYuan Reading Mode:
 * Lets users review due flashcards directly over their SiYuan editor/PDF layout without switching to a full plugin tab.
 */
export function openQuickCardReviewDialog(options: {
  repo: MemoFlowRepository;
  node: IrNodeRecord;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onRatedAndContinue: () => void;
  onMutated: () => void;
}): void {
  const { repo, node } = options;
  let revealed = false;

  const dialog = new Dialog({
    title: `⚡ FSRS-6 快速复习卡 · P${node.effectivePriority}`,
    content: `<div id="mf-qcard-root" class="mf-modal" style="padding:16px 20px;max-height:80vh;overflow-y:auto;"></div>`,
    width: '620px',
  });

  const root = dialog.element.querySelector('#mf-qcard-root') as HTMLDivElement;

  const render = () => {
    const metrics = inspectElementMetrics(node, Date.now(), repo.state.rules);
    const group = node.clozeGroup ?? 1;

    root.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span class="mf-badge">${escapeHtml(metrics.fsrsStateLabel)}</span>
          ${metrics.stabilityDays !== null ? `<span class="mf-badge mf-tabular">S=${metrics.stabilityDays}d · D=${metrics.difficulty}</span>` : ''}
          ${metrics.isLeech ? '<span class="mf-badge mf-badge--abs">顽固卡</span>' : ''}
        </div>
        <div style="display:flex;gap:6px;">
          <button id="mf-qc-open" class="mf-btn" style="padding:3px 8px;font-size:12px;" type="button">打开原块</button>
          <button id="mf-qc-del" class="mf-btn mf-btn--danger" style="padding:3px 8px;font-size:12px;" type="button">🗑 删除</button>
        </div>
      </div>
      <h3 class="mf-card-title" style="font-size:17px;margin-bottom:12px;">${escapeHtml(node.title)}</h3>
      <div id="mf-qc-body"></div>
      <div id="mf-qc-actions" style="margin-top:14px;"></div>
    `;

    const bodyEl = root.querySelector('#mf-qc-body') as HTMLDivElement;
    if (node.clozeKind === 'formula' && node.formulaCloze) {
      const f = document.createElement('div');
      f.className = 'mf-formula-stage';
      f.innerHTML = renderFormulaClozeHtml(node.formulaCloze, group, revealed);
      bodyEl.appendChild(f);
    } else if (node.clozeKind === 'image' && node.imageCloze) {
      const box = document.createElement('div');
      box.style.textAlign = 'center';
      box.appendChild(buildImageOcclusionElement(node.imageCloze, group, revealed));
      bodyEl.appendChild(box);
    } else {
      const prose = document.createElement('div');
      prose.className = 'mf-prose';
      prose.innerHTML = renderMemoMarkdownHtml(node.frontMd || node.title, {
        clozeGroup: node.clozeKind === 'text' ? group : undefined,
        revealCloze: revealed,
      });
      bodyEl.appendChild(prose);
    }

    if (revealed && node.backMd) {
      const ans = document.createElement('div');
      ans.className = 'mf-answer-box';
      ans.innerHTML = renderMemoMarkdownHtml(node.backMd);
      bodyEl.appendChild(ans);
    }

    const actEl = root.querySelector('#mf-qc-actions') as HTMLDivElement;
    if (!revealed) {
      actEl.innerHTML = `
        <div style="display:flex;gap:8px;align-items:center;">
          <button id="mf-qc-reveal" class="mf-btn mf-btn--primary" style="flex:1;justify-content:center;padding:10px;" type="button">显示答案</button>
          <select id="mf-qc-snooze" class="mf-select">
            <option value="">延迟…</option>
            <option value="1">+1天</option>
            <option value="3">+3天</option>
            <option value="7">+7天</option>
          </select>
        </div>
      `;
      actEl.querySelector('#mf-qc-reveal')!.addEventListener('click', () => {
        revealed = true;
        render();
      });
      (actEl.querySelector('#mf-qc-snooze') as HTMLSelectElement).addEventListener('change', async (e) => {
        const d = Number((e.target as HTMLSelectElement).value);
        if (!d) return;
        await repo.snoozeNode(node.blockId, d);
        showMessage(`已推迟 ${d} 天`);
        dialog.destroy();
        options.onMutated();
      });
    } else {
      const previews = previewFsrsIntervals(
        node.fsrs,
        Date.now(),
        repo.state.rules.fsrsRequestRetention,
        repo.state.rules.fsrsCustomWeights,
      );
      const grid = document.createElement('div');
      grid.className = 'mf-fsrs-grid';
      grid.style.marginTop = '0';
      const ratings: Array<{ r: FsrsRatingValue; label: string }> = [
        { r: 1, label: '重来 Again' },
        { r: 2, label: '困难 Hard' },
        { r: 3, label: '良好 Good' },
        { r: 4, label: '简单 Easy' },
      ];
      for (const it of ratings) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mf-fsrs-btn';
        b.innerHTML = `<strong>${it.label}</strong><span class="mf-tabular">${previews[it.r].label}</span>`;
        b.addEventListener('click', async () => {
          await repo.rateFsrsNode(node.blockId, it.r);
          dialog.destroy();
          options.onMutated();
          options.onRatedAndContinue();
        });
        grid.appendChild(b);
      }
      actEl.appendChild(grid);
    }

    root.querySelector('#mf-qc-open')!.addEventListener('click', () => {
      dialog.destroy();
      options.onOpenBlockInSiYuan(node.sourceAnchor?.blockId || node.blockId);
    });
    root.querySelector('#mf-qc-del')!.addEventListener('click', () => {
      dialog.destroy();
      openDeleteNodesDialog({
        repo,
        blockIds: [node.blockId],
        label: node.title,
        onDeleted: options.onMutated,
      });
    });
  };

  render();
}
