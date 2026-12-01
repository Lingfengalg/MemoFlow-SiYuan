import { Dialog, showMessage } from 'siyuan';
import { formatIntervalShort, PUSH_QUEUE_PRIORITIES, type PushQueuePriority } from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openDeleteNodesDialog } from './DeleteConfirmModal.js';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ratingLabel(r: 1 | 2 | 3 | 4): { text: string; cls: string } {
  switch (r) {
    case 1:
      return { text: '重来', cls: 'mf-rate-pill--again' };
    case 2:
      return { text: '困难', cls: 'mf-rate-pill--hard' };
    case 3:
      return { text: '良好', cls: 'mf-rate-pill--good' };
    case 4:
      return { text: '简单', cls: 'mf-rate-pill--easy' };
  }
}

function toDateInputValue(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export async function openElementInspectorModal(options: {
  repo: MemoFlowRepository;
  blockId: string;
  onFocusBlock: (blockId: string) => void;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onMutated: () => void;
}): Promise<void> {
  const data = await options.repo.getElementInspector(options.blockId);
  if (!data) {
    showMessage('找不到该节点的排程信息', 3000, 'error');
    return;
  }

  const { node, metrics, recentLogs, parentNode, childrenNodes, linkedBlocks } = data;
  const effDue =
    node.dueAt === null
      ? null
      : node.postponeUntil === null
        ? node.dueAt
        : Math.max(node.dueAt, node.postponeUntil);

  const dialog = new Dialog({
    title: `元素参数透视与思源关联 · ${node.title.slice(0, 32)}`,
    content: `
      <div class="mf-modal mf-inspector-modal" style="padding:16px 20px;max-height:78vh;overflow-y:auto;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
          <span class="mf-badge">${escapeHtml(metrics.fsrsStateLabel)}</span>
          <span class="mf-badge ${node.effectivePriority === 0 ? 'mf-badge--abs' : ''}">P${node.effectivePriority}${node.explicitPriority === null ? ' (继承)' : ''}</span>
          ${metrics.isLeech ? '<span class="mf-badge mf-badge--abs">顽固卡 Leech（建议拆卡或回原文重读）</span>' : ''}
          <span style="font-size:12px;color:var(--b3-theme-on-surface);">ID: <code>${escapeHtml(node.blockId)}</code></span>
        </div>

        <div class="mf-kpi-grid" style="margin-bottom:16px;">
          <div class="mf-kpi-card">
            <div class="mf-kpi-label">当前间隔 / 增长倍率</div>
            <div class="mf-kpi-val mf-tabular">${formatIntervalShort(node.intervalMs)} · ${metrics.readingGrowthFactor}x</div>
          </div>
          <div class="mf-kpi-card">
            <div class="mf-kpi-label">相对逾期压力</div>
            <div class="mf-kpi-val mf-tabular">${metrics.overduePressure.toFixed(2)}</div>
          </div>
          <div class="mf-kpi-card">
            <div class="mf-kpi-label">记忆稳定性 S / 难度 D</div>
            <div class="mf-kpi-val mf-tabular">${metrics.stabilityDays !== null ? `${metrics.stabilityDays}d / D=${metrics.difficulty}` : '阅读流'}</div>
          </div>
          <div class="mf-kpi-card">
            <div class="mf-kpi-label">此刻预测提取率 R(t)</div>
            <div class="mf-kpi-val mf-tabular">${metrics.retrievability !== null ? `${Math.round(metrics.retrievability * 100)}%` : `进度 ${Math.round((node.readingScrollRatio ?? 0) * 100)}%`}</div>
          </div>
        </div>

        <div class="mf-draft-card" style="margin-bottom:14px;">
          <div style="font-weight:650;margin-bottom:8px;">精确改期与优先级（SuperMemo Ctrl+J 等价操作）</div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <label style="font-size:12px;display:flex;align-items:center;gap:6px;">
              优先级
              <select id="mf-ins-prio" class="mf-select">
                ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${node.effectivePriority === p ? 'selected' : ''}>P${p}${p === 0 ? ' (绝对置顶)' : ''}</option>`).join('')}
              </select>
            </label>
            <label style="font-size:12px;display:flex;align-items:center;gap:6px;">
              下次日期
              <input id="mf-ins-date" class="mf-input" type="date" value="${toDateInputValue(effDue ?? Date.now())}" />
            </label>
            <button id="mf-ins-save-date" class="mf-btn mf-btn--primary" type="button">应用改期</button>
            <button id="mf-ins-snooze-3" class="mf-btn" type="button">+3天</button>
            <button id="mf-ins-snooze-7" class="mf-btn" type="button">+7天</button>
            <button id="mf-ins-today" class="mf-btn" type="button">提前到今天</button>
          </div>
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-top:8px;">
            已推进/复习 <strong>${node.reps}</strong> 次 · 遗忘 <strong>${node.lapses}</strong> 次 · 下次排期：${effDue ? new Date(effDue).toLocaleString('zh-CN') : '未排期'}
          </div>
          <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--b3-border-color);display:flex;justify-content:flex-end;">
            <button id="mf-ins-delete" class="mf-btn mf-btn--danger" type="button">🗑 删除 / 移出队列…</button>
          </div>
        </div>

        ${
          recentLogs.length > 0
            ? `<div class="mf-draft-card" style="margin-bottom:14px;">
                <div style="font-weight:650;margin-bottom:8px;">最近 FSRS 复习历史（共 ${recentLogs.length} 条）</div>
                <div style="display:flex;flex-wrap:wrap;gap:6px;">
                  ${recentLogs
                    .map((l) => {
                      const rl = ratingLabel(l.rating);
                      return `<span class="mf-rate-pill ${rl.cls}" title="${new Date(l.reviewedAt).toLocaleString('zh-CN')}">${l.studyDayKey.slice(5)} ${rl.text} → ${l.scheduledDaysAfter}d</span>`;
                    })
                    .join('')}
                </div>
              </div>`
            : ''
        }

        <div class="mf-draft-card" style="margin-bottom:14px;">
          <div style="font-weight:650;margin-bottom:8px;">知识血缘（父源节点 & 衍生摘录/闪卡）</div>
          <div style="font-size:12px;margin-bottom:6px;">
            父节点：${
              parentNode
                ? `<button class="mf-link-btn" data-jump-node="${escapeHtml(parentNode.blockId)}" type="button">${escapeHtml(parentNode.title)} (P${parentNode.effectivePriority})</button>`
                : '<span style="color:var(--b3-theme-on-surface);">顶层根节点</span>'
            }
          </div>
          <div style="font-size:12px;">
            衍生子节点（${childrenNodes.length}）：
            ${
              childrenNodes.length === 0
                ? '<span style="color:var(--b3-theme-on-surface);">暂无衍生摘录或闪卡</span>'
                : `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">
                    ${childrenNodes
                      .slice(0, 16)
                      .map(
                        (c) =>
                          `<button class="mf-btn" style="padding:3px 8px;font-size:12px;" data-jump-node="${escapeHtml(c.blockId)}" type="button">${c.kind === 'excerpt' ? '摘' : '卡'} · ${escapeHtml(c.title.slice(0, 22))}</button>`,
                      )
                      .join('')}
                  </div>`
            }
          </div>
        </div>

        <div class="mf-draft-card">
          <div style="font-weight:650;margin-bottom:6px;">思源双链关联概念（Associative / Neural Review）</div>
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:8px;">
            自动检索思源正向引用与反向链接块；若当前概念卡壳，可一键将关联块拉入今日渐进队列。
          </div>
          ${
            linkedBlocks.length === 0
              ? '<div style="font-size:12px;color:var(--b3-theme-on-surface);">当前节点暂无思源双向引用块（在思源用 <code>((</code> 建立双链后会自动出现在这里）。</div>'
              : `<div style="display:flex;flex-direction:column;gap:6px;">
                  ${linkedBlocks
                    .map((b) => {
                      const alreadyIn = Boolean(options.repo.state.nodes[b.id]);
                      const label = (b.content || b.hpath || b.id).slice(0, 56);
                      return `
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;background:var(--b3-theme-background);">
                          <span style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(label)}</span>
                          <div style="display:flex;gap:6px;flex-shrink:0;">
                            <button class="mf-btn" style="padding:3px 8px;font-size:12px;" data-pull-link="${escapeHtml(b.id)}" type="button">${alreadyIn ? '提前到今天' : '拉入队列'}</button>
                            <button class="mf-btn" style="padding:3px 8px;font-size:12px;" data-open-siyuan="${escapeHtml(b.id)}" type="button">打开</button>
                          </div>
                        </div>`;
                    })
                    .join('')}
                </div>`
          }
        </div>
      </div>
    `,
    width: '680px',
  });

  const el = dialog.element;

  (el.querySelector('#mf-ins-prio') as HTMLSelectElement).addEventListener('change', async (e) => {
    const p = Number((e.target as HTMLSelectElement).value) as PushQueuePriority;
    await options.repo.setNodePriority(node.blockId, p);
    showMessage(`已更新为 P${p}`);
    options.onMutated();
  });

  el.querySelector('#mf-ins-save-date')!.addEventListener('click', async () => {
    const val = (el.querySelector('#mf-ins-date') as HTMLInputElement).value;
    if (!val) return;
    const targetMs = new Date(`${val}T09:00:00`).getTime();
    if (!Number.isFinite(targetMs)) return;
    await options.repo.rescheduleNodeToDate(node.blockId, targetMs);
    showMessage(`已重排至 ${val}`);
    dialog.destroy();
    options.onMutated();
  });

  el.querySelector('#mf-ins-snooze-3')!.addEventListener('click', async () => {
    await options.repo.snoozeNode(node.blockId, 3);
    showMessage('已延迟 3 天');
    dialog.destroy();
    options.onMutated();
  });

  el.querySelector('#mf-ins-snooze-7')!.addEventListener('click', async () => {
    await options.repo.snoozeNode(node.blockId, 7);
    showMessage('已延迟 7 天');
    dialog.destroy();
    options.onMutated();
  });

  el.querySelector('#mf-ins-today')!.addEventListener('click', async () => {
    await options.repo.bringNodeToToday(node.blockId);
    showMessage('已提前到今日队列');
    dialog.destroy();
    options.onMutated();
    options.onFocusBlock(node.blockId);
  });

  el.querySelector('#mf-ins-delete')!.addEventListener('click', () => {
    dialog.destroy();
    openDeleteNodesDialog({
      repo: options.repo,
      blockIds: [node.blockId],
      label: node.title,
      onDeleted: () => options.onMutated(),
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-jump-node]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.jumpNode!;
      dialog.destroy();
      options.onFocusBlock(id);
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-pull-link]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.pullLink!;
      if (options.repo.state.nodes[id]) {
        await options.repo.bringNodeToToday(id);
        showMessage('关联块已提前到今日队列');
      } else {
        await options.repo.enrollBlockAsReading(id, { explicitPriority: node.effectivePriority });
        showMessage('关联块已加入今日渐进队列');
      }
      options.onMutated();
    });
  });

  el.querySelectorAll<HTMLButtonElement>('[data-open-siyuan]').forEach((btn) => {
    btn.addEventListener('click', () => {
      options.onOpenBlockInSiYuan(btn.dataset.openSiyuan!);
    });
  });
}
