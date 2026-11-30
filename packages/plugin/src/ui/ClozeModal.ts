import { Dialog, showMessage } from 'siyuan';
import {
  getFormulaClozeGroups,
  getImageClozeGroups,
  tokenizeLatexForCloze,
  type FormulaClozeRange,
  type FormulaClozeSpec,
  type ImageClozeMask,
  type ImageClozeSpec,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { renderFormulaClozeHtml } from './render-helpers.js';

export function openFormulaClozeModal(options: {
  repo: MemoFlowRepository;
  sourceBlockId: string;
  initialLatex?: string;
  defaultPriority?: PushQueuePriority;
  onCreated?: () => void;
}): void {
  const dialog = new Dialog({
    title: '公式局部挖空制卡（Formula Cloze）',
    content: `<div class="mf-modal" style="padding: 16px; display: flex; flex-direction: column; gap: 12px;">
      <label style="display:flex;flex-direction:column;gap:4px;">
        <span style="font-size:13px;font-weight:600;">卡片标题</span>
        <input id="mf-fc-title" class="mf-input" placeholder="例如：动能与势能公式 / 贝叶斯定理" />
      </label>
      <label style="display:flex;flex-direction:column;gap:4px;">
        <span style="font-size:13px;font-weight:600;">LaTeX 公式原文</span>
        <textarea id="mf-fc-latex" class="mf-textarea" style="min-height:64px;font-family:monospace;"></textarea>
      </label>
      <div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <span style="font-size:13px;font-weight:600;">点击下方公式片段切换遮挡（组 c1 / c2 / c3）</span>
          <select id="mf-fc-group" class="mf-select">
            <option value="1">当前挖空组：c1</option>
            <option value="2">当前挖空组：c2</option>
            <option value="3">当前挖空组：c3</option>
          </select>
        </div>
        <div id="mf-fc-tokens" class="mf-token-strip"></div>
      </div>
      <div>
        <div style="font-size:13px;font-weight:600;margin-bottom:6px;">正面挖空预览</div>
        <div id="mf-fc-preview" class="mf-formula-stage"></div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
        <button id="mf-fc-cancel" class="mf-btn" type="button">取消</button>
        <button id="mf-fc-save" class="mf-btn mf-btn--primary" type="button">生成公式挖空 FSRS 卡</button>
      </div>
    </div>`,
    width: '680px',
  });

  const root = dialog.element;
  const titleInput = root.querySelector('#mf-fc-title') as HTMLInputElement;
  const latexInput = root.querySelector('#mf-fc-latex') as HTMLTextAreaElement;
  const groupSelect = root.querySelector('#mf-fc-group') as HTMLSelectElement;
  const tokensEl = root.querySelector('#mf-fc-tokens') as HTMLDivElement;
  const previewEl = root.querySelector('#mf-fc-preview') as HTMLDivElement;
  const cancelBtn = root.querySelector('#mf-fc-cancel') as HTMLButtonElement;
  const saveBtn = root.querySelector('#mf-fc-save') as HTMLButtonElement;

  const initial = (options.initialLatex || 'E = \\frac{1}{2} m v^2 + m g h').replace(/^\$\$|\$\$$/g, '').trim();
  latexInput.value = initial;
  titleInput.value = `公式挖空：${initial.slice(0, 32)}`;

  let selectedRanges: FormulaClozeRange[] = [];

  const renderAll = () => {
    const latex = latexInput.value.trim();
    const tokens = tokenizeLatexForCloze(latex);
    const activeGroup = Number(groupSelect.value) || 1;
    tokensEl.innerHTML = '';

    for (const tok of tokens) {
      if (!tok.selectable) continue;
      const existingIdx = selectedRanges.findIndex((r) => r.start === tok.start && r.end === tok.end);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `mf-token-chip ${existingIdx !== -1 ? 'is-masked' : ''}`;
      chip.textContent = existingIdx !== -1 ? `[c${selectedRanges[existingIdx]!.group}] ${tok.text}` : tok.text;
      chip.addEventListener('click', () => {
        if (existingIdx !== -1) {
          selectedRanges.splice(existingIdx, 1);
        } else {
          selectedRanges.push({ start: tok.start, end: tok.end, group: activeGroup });
        }
        renderAll();
      });
      tokensEl.appendChild(chip);
    }

    const spec: FormulaClozeSpec = { latex, displayMode: true, ranges: selectedRanges };
    previewEl.innerHTML = renderFormulaClozeHtml(spec, activeGroup, false);
  };

  latexInput.addEventListener('input', () => {
    selectedRanges = [];
    renderAll();
  });
  groupSelect.addEventListener('change', renderAll);
  cancelBtn.addEventListener('click', () => dialog.destroy());

  saveBtn.addEventListener('click', async () => {
    const latex = latexInput.value.trim();
    if (!latex || selectedRanges.length === 0) {
      showMessage('请至少点击选中一个需要挖空的公式片段', 3000, 'error');
      return;
    }
    const spec: FormulaClozeSpec = { latex, displayMode: true, ranges: selectedRanges };
    const groups = getFormulaClozeGroups(spec);
    try {
      for (const g of groups) {
        await options.repo.createClozeCard(options.sourceBlockId, {
          title: groups.length > 1 ? `${titleInput.value.trim()} (c${g})` : titleInput.value.trim(),
          clozeKind: 'formula',
          clozeGroup: g,
          frontMd: `$$${latex}$$`,
          backMd: `完整公式：$$${latex}$$`,
          formulaCloze: spec,
          priority: options.defaultPriority ?? null,
        });
      }
      showMessage(`已生成 ${groups.length} 张公式挖空 FSRS 卡并加入队列`);
      dialog.destroy();
      options.onCreated?.();
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  });

  renderAll();
}

export function openImageClozeModal(options: {
  repo: MemoFlowRepository;
  sourceBlockId: string;
  assetPaths: string[];
  defaultPriority?: PushQueuePriority;
  onCreated?: () => void;
}): void {
  const firstAsset = options.assetPaths[0] ?? '';
  const dialog = new Dialog({
    title: '图片 / PDF 截图遮挡制卡（Image Cloze）',
    content: `<div class="mf-modal" style="padding:16px;display:flex;flex-direction:column;gap:12px;">
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
        <input id="mf-ic-title" class="mf-input" style="flex:1;min-width:180px;" placeholder="卡片标题（例如：红黑树左旋步骤）" value="图片遮挡卡" />
        <input id="mf-ic-asset" class="mf-input" style="flex:1;min-width:200px;" placeholder="assets/xxx.png" value="${firstAsset}" />
        <select id="mf-ic-group" class="mf-select">
          <option value="1">遮挡组 c1</option>
          <option value="2">遮挡组 c2</option>
          <option value="3">遮挡组 c3</option>
        </select>
        <button id="mf-ic-clear" class="mf-btn" type="button">清空选框</button>
      </div>
      <div style="font-size:12px;color:var(--b3-theme-on-surface);">
        在下方图片上按住鼠标左键拖拽，即可画出遮挡矩形；点击已有遮挡框可删除。
      </div>
      <div style="text-align:center;">
        <div id="mf-ic-stage" class="mf-img-occlusion-wrap">
          <img id="mf-ic-img" src="${firstAsset ? `/${firstAsset}` : ''}" alt="请选择思源 assets 图片路径" />
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <label style="font-size:13px;display:flex;align-items:center;gap:6px;">
          <input id="mf-ic-hideall" type="checkbox" checked /> 隐藏全部遮挡，仅测当前组（Hide-All-Guess-One）
        </label>
        <div style="display:flex;gap:8px;">
          <button id="mf-ic-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-ic-save" class="mf-btn mf-btn--primary" type="button">生成图片遮挡 FSRS 卡</button>
        </div>
      </div>
    </div>`,
    width: '740px',
  });

  const root = dialog.element;
  const titleInput = root.querySelector('#mf-ic-title') as HTMLInputElement;
  const assetInput = root.querySelector('#mf-ic-asset') as HTMLInputElement;
  const groupSelect = root.querySelector('#mf-ic-group') as HTMLSelectElement;
  const hideAllChk = root.querySelector('#mf-ic-hideall') as HTMLInputElement;
  const clearBtn = root.querySelector('#mf-ic-clear') as HTMLButtonElement;
  const cancelBtn = root.querySelector('#mf-ic-cancel') as HTMLButtonElement;
  const saveBtn = root.querySelector('#mf-ic-save') as HTMLButtonElement;
  const stage = root.querySelector('#mf-ic-stage') as HTMLDivElement;
  const img = root.querySelector('#mf-ic-img') as HTMLImageElement;

  let masks: ImageClozeMask[] = [];
  let dragStart: { x: number; y: number } | null = null;
  let draftEl: HTMLDivElement | null = null;

  const redrawMasks = () => {
    stage.querySelectorAll('.mf-mask-box').forEach((el) => el.remove());
    for (const m of masks) {
      const box = document.createElement('div');
      box.className = 'mf-mask-box is-target-hidden';
      box.style.left = `${(m.x * 100).toFixed(2)}%`;
      box.style.top = `${(m.y * 100).toFixed(2)}%`;
      box.style.width = `${(m.w * 100).toFixed(2)}%`;
      box.style.height = `${(m.h * 100).toFixed(2)}%`;
      box.style.cursor = 'pointer';
      box.title = '点击移除此遮挡框';
      box.textContent = `c${m.group}`;
      box.addEventListener('click', (ev) => {
        ev.stopPropagation();
        masks = masks.filter((x) => x.id !== m.id);
        redrawMasks();
      });
      stage.appendChild(box);
    }
  };

  assetInput.addEventListener('change', () => {
    const p = assetInput.value.trim();
    img.src = p ? (p.startsWith('/') ? p : `/${p}`) : '';
  });

  stage.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).classList.contains('mf-mask-box')) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    dragStart = {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
    draftEl = document.createElement('div');
    draftEl.className = 'mf-mask-box is-target-revealed';
    stage.appendChild(draftEl);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!dragStart || !draftEl) return;
    const rect = stage.getBoundingClientRect();
    const curX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const curY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const x = Math.min(dragStart.x, curX);
    const y = Math.min(dragStart.y, curY);
    const w = Math.abs(curX - dragStart.x);
    const h = Math.abs(curY - dragStart.y);
    draftEl.style.left = `${(x * 100).toFixed(2)}%`;
    draftEl.style.top = `${(y * 100).toFixed(2)}%`;
    draftEl.style.width = `${(w * 100).toFixed(2)}%`;
    draftEl.style.height = `${(h * 100).toFixed(2)}%`;
  });

  const finishDrag = (e: PointerEvent) => {
    if (!dragStart || !draftEl) return;
    const rect = stage.getBoundingClientRect();
    const curX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const curY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const x = Math.min(dragStart.x, curX);
    const y = Math.min(dragStart.y, curY);
    const w = Math.abs(curX - dragStart.x);
    const h = Math.abs(curY - dragStart.y);
    draftEl.remove();
    draftEl = null;
    dragStart = null;
    if (w >= 0.02 && h >= 0.02) {
      masks.push({
        id: `m_${Date.now().toString(36)}_${masks.length}`,
        x,
        y,
        w,
        h,
        group: Number(groupSelect.value) || 1,
      });
      redrawMasks();
    }
  };
  stage.addEventListener('pointerup', finishDrag);

  clearBtn.addEventListener('click', () => {
    masks = [];
    redrawMasks();
  });
  cancelBtn.addEventListener('click', () => dialog.destroy());

  saveBtn.addEventListener('click', async () => {
    const assetPath = assetInput.value.trim().replace(/^\/+/, '');
    if (!assetPath || masks.length === 0) {
      showMessage('请填好图片资源路径并在图上至少框选一个遮挡区域', 3000, 'error');
      return;
    }
    const spec: ImageClozeSpec = {
      assetPath,
      masks,
      hideAllGuessOne: hideAllChk.checked,
    };
    const groups = getImageClozeGroups(spec);
    try {
      for (const g of groups) {
        await options.repo.createClozeCard(options.sourceBlockId, {
          title: groups.length > 1 ? `${titleInput.value.trim()} (c${g})` : titleInput.value.trim(),
          clozeKind: 'image',
          clozeGroup: g,
          frontMd: `![${titleInput.value.trim()}](${assetPath})`,
          backMd: `查看原图遮挡区域 c${g}`,
          imageCloze: spec,
          priority: options.defaultPriority ?? null,
        });
      }
      showMessage(`已生成 ${groups.length} 张图片遮挡 FSRS 卡并加入队列`);
      dialog.destroy();
      options.onCreated?.();
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  });
}
