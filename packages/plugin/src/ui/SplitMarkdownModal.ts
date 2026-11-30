import { Dialog, showMessage } from 'siyuan';
import {
  PUSH_QUEUE_PRIORITIES,
  splitMarkdownIntoSections,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { escapeHtml } from './render-helpers.js';

export async function openSplitMarkdownModal(options: {
  repo: MemoFlowRepository;
  sourceBlockId: string;
  onSplitDone: (res: { diveId: string | null; count: number }) => void;
}): Promise<void> {
  const live = await options.repo.getLiveBlockContent(options.sourceBlockId);
  const node = options.repo.state.nodes[options.sourceBlockId];
  const sourceTitle = node?.title || live.hpath.split('/').pop() || '长文拆分';

  if (!live.markdown.trim()) {
    showMessage('当前文档正文为空，无法拆分', 3000, 'error');
    return;
  }

  const dialog = new Dialog({
    title: `一键拆分长文入队 (SuperMemo Split) · ${sourceTitle.slice(0, 28)}`,
    content: `
      <div class="mf-modal" style="padding:16px 20px;max-height:78vh;overflow-y:auto;">
        <div class="mf-rules-grid" style="margin-bottom:12px;">
          <label class="mf-rule-field">
            <span>拆分方式</span>
            <select id="mf-sp-strategy" class="mf-select">
              <option value="heading" selected>按 Markdown 标题拆分</option>
              <option value="chars">按字数切片（适合无标题长文）</option>
            </select>
          </label>
          <label class="mf-rule-field">
            <span>标题层级（H1~H3）</span>
            <select id="mf-sp-level" class="mf-select">
              <option value="1">H1 (#)</option>
              <option value="2" selected>H2 (##)</option>
              <option value="3">H3 (###)</option>
            </select>
          </label>
          <label class="mf-rule-field">
            <span>每节目标字数（切片模式）</span>
            <input id="mf-sp-chars" class="mf-input" type="number" min="400" max="8000" step="200" value="1800" />
          </label>
          <label class="mf-rule-field">
            <span>起始 → 末尾梯度优先级</span>
            <div style="display:flex;gap:6px;">
              <select id="mf-sp-pstart" class="mf-select" style="flex:1;">
                ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${p === 3 ? 'selected' : ''}>P${p}</option>`).join('')}
              </select>
              <select id="mf-sp-pend" class="mf-select" style="flex:1;">
                ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${p === 7 ? 'selected' : ''}>P${p}</option>`).join('')}
              </select>
            </div>
          </label>
          <label class="mf-rule-field">
            <span>今日先推前几节</span>
            <input id="mf-sp-imm" class="mf-input" type="number" min="1" max="10" value="2" />
          </label>
          <label class="mf-rule-field">
            <span>后续每节错峰间隔 (天)</span>
            <input id="mf-sp-stagger" class="mf-input" type="number" min="0" max="14" value="1" />
          </label>
        </div>

        <div style="display:flex;gap:16px;flex-wrap:wrap;font-size:12px;margin-bottom:12px;">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input id="mf-sp-dive" type="checkbox" checked />
            自动创建专属 Dive 专题
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input id="mf-sp-dismiss" type="checkbox" checked />
            拆分后将原总文标为已消化（不删原笔记）
          </label>
        </div>

        <div id="mf-sp-preview" style="max-height:260px;overflow-y:auto;border:1px solid var(--b3-border-color);border-radius:8px;padding:10px;background:var(--b3-theme-surface);margin-bottom:14px;"></div>

        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="mf-sp-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-sp-run" class="mf-btn mf-btn--primary" type="button">确认拆分为思源子文档并错峰入队</button>
        </div>
      </div>
    `,
    width: '680px',
  });

  const el = dialog.element;
  const strategyEl = el.querySelector('#mf-sp-strategy') as HTMLSelectElement;
  const levelEl = el.querySelector('#mf-sp-level') as HTMLSelectElement;
  const charsEl = el.querySelector('#mf-sp-chars') as HTMLInputElement;
  const pStartEl = el.querySelector('#mf-sp-pstart') as HTMLSelectElement;
  const pEndEl = el.querySelector('#mf-sp-pend') as HTMLSelectElement;
  const immEl = el.querySelector('#mf-sp-imm') as HTMLInputElement;
  const staggerEl = el.querySelector('#mf-sp-stagger') as HTMLInputElement;
  const previewEl = el.querySelector('#mf-sp-preview') as HTMLDivElement;

  const getOpts = () => ({
    strategy: strategyEl.value as 'heading' | 'chars',
    headingLevel: Number(levelEl.value) as 1 | 2 | 3,
    charsPerChunk: Math.max(400, Number(charsEl.value) || 1800),
    startPriority: Number(pStartEl.value) as PushQueuePriority,
    endPriority: Number(pEndEl.value) as PushQueuePriority,
    immediateDueCount: Math.max(1, Number(immEl.value) || 2),
    staggerDaysPerSection: Math.max(0, Number(staggerEl.value) || 1),
  });

  const refreshPreview = () => {
    const plan = splitMarkdownIntoSections(live.markdown, { ...getOpts(), sourceTitle });
    previewEl.innerHTML = `
      <div style="font-size:12px;font-weight:650;margin-bottom:8px;">
        预览：将拆分为 <strong>${plan.sections.length}</strong> 个子文档（策略：${plan.strategy === 'heading' ? `H${plan.headingLevel} 标题` : '按段落字数切片'}）
      </div>
      ${plan.sections
        .map(
          (s, i) => `
          <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;padding:4px 0;border-bottom:1px solid var(--b3-border-color);">
            <span><strong>#${i + 1}</strong> ${escapeHtml(s.title)}</span>
            <span class="mf-tabular" style="color:var(--b3-theme-on-surface);flex-shrink:0;">${s.charCount}字 · P${s.priority} · ${s.staggerOffsetDays === 0 ? '今日' : `+${s.staggerOffsetDays}天`}</span>
          </div>`,
        )
        .join('')}
    `;
  };

  [strategyEl, levelEl, charsEl, pStartEl, pEndEl, immEl, staggerEl].forEach((ctrl) => {
    ctrl.addEventListener('change', refreshPreview);
  });
  refreshPreview();

  el.querySelector('#mf-sp-cancel')!.addEventListener('click', () => dialog.destroy());
  el.querySelector('#mf-sp-run')!.addEventListener('click', async () => {
    const runBtn = el.querySelector('#mf-sp-run') as HTMLButtonElement;
    runBtn.disabled = true;
    runBtn.textContent = '正在创建思源子文档…';
    try {
      const res = await options.repo.splitMarkdownDocument(options.sourceBlockId, {
        ...getOpts(),
        createDive: (el.querySelector('#mf-sp-dive') as HTMLInputElement).checked,
        dismissSource: (el.querySelector('#mf-sp-dismiss') as HTMLInputElement).checked,
        onProgress: (done, total) => {
          runBtn.textContent = `拆分写入中 (${done}/${total})…`;
        },
      });
      showMessage(`已成功拆分为 ${res.createdDocIds.length} 个思源渐进子文档！`);
      dialog.destroy();
      options.onSplitDone({ diveId: res.diveId, count: res.createdDocIds.length });
    } catch (err) {
      runBtn.disabled = false;
      runBtn.textContent = '确认拆分为思源子文档并错峰入队';
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  });
}
