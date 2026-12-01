import { showMessage } from 'siyuan';
import {
  PUSH_QUEUE_PRIORITIES,
  type KnowledgeTreeNode,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openDeleteDiveDialog, openDeleteNodesDialog } from './DeleteConfirmModal.js';
import { openElementInspectorModal } from './ElementInspectorModal.js';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderKnowledgeTreePanel(options: {
  container: HTMLElement;
  repo: MemoFlowRepository;
  activeDiveId: string | null;
  collapsedTreeIds: Set<string>;
  onFocusBlock: (blockId: string) => void;
  onEnterDive: (diveId: string) => void;
  onStartSpecialSession: (kind: 'final-drill' | 'leech') => void;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onMutated: () => void;
  onRerender: () => void;
}): void {
  const { container, repo, activeDiveId, collapsedTreeIds } = options;
  const nowMs = Date.now();
  const analytics = repo.getRetentionAnalytics(30, nowMs);
  const tree = repo.getKnowledgeTree({ diveId: activeDiveId, nowMs });
  const finalDrillCount = repo.getFinalDrillNodes().length;
  const inactiveSet = new Set(repo.state.inactiveRootIds);

  // 1. Header & Retention KPI Dashboard
  const header = document.createElement('div');
  header.style.marginBottom = '16px';
  header.innerHTML = `
    <h2 class="mf-card-title" style="margin:0 0 4px;">知识衍生树与记忆留存仪表盘</h2>
    <p style="margin:0;font-size:12px;color:var(--b3-theme-on-surface);">
      对齐 SuperMemo 知识树与 Foliole 血缘导航：查看每本书 → 章节 → 摘录 → 闪卡的消化进度、真实留存率、顽固卡预警与一键分支聚焦。
    </p>
  `;
  container.appendChild(header);

  const totalAll = analytics.totalActiveNodes + analytics.totalDismissedNodes;
  const digestedPct = totalAll > 0 ? Math.round((analytics.totalDismissedNodes / totalAll) * 100) : 0;
  const trueRetStr =
    analytics.trueRetention !== null ? `${Math.round(analytics.trueRetention * 100)}%` : '暂无评分';
  const targetRetPct = Math.round(analytics.targetRetention * 100);

  const kpiGrid = document.createElement('div');
  kpiGrid.className = 'mf-kpi-grid';
  kpiGrid.style.marginBottom = '18px';
  kpiGrid.innerHTML = `
    <div class="mf-kpi-card">
      <div class="mf-kpi-label">30 天真实留存率（目标 ${targetRetPct}%）</div>
      <div class="mf-kpi-val mf-tabular">${trueRetStr}</div>
      <div class="mf-kpi-sub">近 30 天 ${analytics.totalReviews} 次复习 · 重来 ${analytics.againCount} / 困难 ${analytics.hardCount} / 良好 ${analytics.goodCount} / 简单 ${analytics.easyCount}</div>
    </div>
    <div class="mf-kpi-card">
      <div class="mf-kpi-label">知识库整体消化率</div>
      <div class="mf-kpi-val mf-tabular">${digestedPct}%</div>
      <div class="mf-kpi-sub">活跃 ${analytics.totalActiveNodes} 项 · 已消化 ${analytics.totalDismissedNodes} 项</div>
    </div>
    <div class="mf-kpi-card">
      <div class="mf-kpi-label">顽固卡预警 (Leech)</div>
      <div class="mf-kpi-val mf-tabular" style="${analytics.leechCount > 0 ? 'color:var(--mf-danger);' : ''}">${analytics.leechCount} 张</div>
      <div style="margin-top:6px;">
        <button id="mf-kt-leech-go" class="mf-btn ${analytics.leechCount > 0 ? 'mf-btn--danger' : ''}" style="padding:3px 9px;font-size:12px;" type="button" ${analytics.leechCount === 0 ? 'disabled' : ''}>专治顽固卡</button>
      </div>
    </div>
    <div class="mf-kpi-card">
      <div class="mf-kpi-label">今日错题回炉 (Final Drill)</div>
      <div class="mf-kpi-val mf-tabular">${finalDrillCount} 张</div>
      <div style="margin-top:6px;">
        <button id="mf-kt-drill-go" class="mf-btn ${finalDrillCount > 0 ? 'mf-btn--primary' : ''}" style="padding:3px 9px;font-size:12px;" type="button" ${finalDrillCount === 0 ? 'disabled' : ''}>开始错题回炉</button>
      </div>
    </div>
  `;
  container.appendChild(kpiGrid);

  kpiGrid.querySelector('#mf-kt-leech-go')?.addEventListener('click', () => {
    options.onStartSpecialSession('leech');
  });
  kpiGrid.querySelector('#mf-kt-drill-go')?.addEventListener('click', () => {
    options.onStartSpecialSession('final-drill');
  });

  // 2. Dive Progress Strips
  if (analytics.diveProgress.length > 0) {
    const diveSec = document.createElement('div');
    diveSec.style.marginBottom = '18px';
    diveSec.innerHTML = `<h3 style="font-size:14px;font-weight:650;margin:0 0 8px;">Dive 教材 / 专题消化进度</h3>`;
    const grid = document.createElement('div');
    grid.className = 'mf-dive-progress-grid';
    for (const dp of analytics.diveProgress) {
      const pct = Math.round(dp.completionRatio * 100);
      const card = document.createElement('div');
      card.className = 'mf-draft-card';
      card.style.marginBottom = '0';
      card.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
          <strong style="font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(dp.name)}</strong>
          <div style="display:flex;gap:5px;flex-shrink:0;">
            <button class="mf-btn mf-btn--primary mf-dp-enter" style="padding:3px 9px;font-size:12px;" type="button">深潜学习 (${dp.dueToday})</button>
            <button class="mf-btn mf-btn--danger mf-dp-del" style="padding:3px 8px;font-size:12px;" type="button">🗑 删除</button>
          </div>
        </div>
        <div class="mf-progress-track"><div class="mf-progress-fill" style="width:${pct}%;"></div></div>
        <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-top:6px;">
          消化 ${dp.dismissedNodes}/${dp.totalNodes} (${pct}%) · 摘录 ${dp.excerptsCount} · 闪卡 ${dp.cardsCount}${dp.leechCount > 0 ? ` · 顽固 ${dp.leechCount}` : ''}
        </div>
      `;
      card.querySelector('.mf-dp-enter')!.addEventListener('click', () => options.onEnterDive(dp.diveId));
      card.querySelector('.mf-dp-del')!.addEventListener('click', () => {
        openDeleteDiveDialog({
          repo,
          diveId: dp.diveId,
          name: dp.name,
          onDeleted: options.onMutated,
        });
      });
      grid.appendChild(card);
    }
    diveSec.appendChild(grid);
    container.appendChild(diveSec);
  }

  // 3. Interactive Knowledge Tree
  const treeHeading = document.createElement('h3');
  treeHeading.style.cssText = 'font-size:14px;font-weight:650;margin:0 0 10px;';
  treeHeading.textContent = `知识衍生树（共 ${tree.length} 棵根分支）`;
  container.appendChild(treeHeading);

  if (tree.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mf-sched-row';
    empty.textContent = '暂无入队知识节点。在思源任意文档点「加入渐进阅读」或点顶栏「大 PDF 自动拆章」即可自动构树。';
    container.appendChild(empty);
    return;
  }

  const treeRoot = document.createElement('div');
  treeRoot.className = 'mf-tree-root';

  const renderTreeNode = (item: KnowledgeTreeNode, depth: number): HTMLElement => {
    const wrap = document.createElement('div');
    wrap.className = 'mf-tree-node';
    wrap.style.marginLeft = `${depth * 18}px`;

    const hasChildren = item.children.length > 0;
    const isCollapsed = collapsedTreeIds.has(item.id);
    const pct = Math.round(item.stats.digestedRatio * 100);
    const isAsleep = inactiveSet.has(item.id);
    const kindIcon = item.isVirtualGroup
      ? '📚'
      : item.node?.kind === 'topic'
        ? '📄'
        : item.node?.kind === 'excerpt'
          ? '✂'
          : '⚡';

    const row = document.createElement('div');
    row.className = 'mf-tree-row';
    row.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;flex:1;min-width:220px;">
        <button class="mf-tree-toggle" type="button" ${!hasChildren ? 'style="visibility:hidden;"' : ''}>${isCollapsed ? '▸' : '▾'}</button>
        <span>${kindIcon}</span>
        <div style="min-width:0;flex:1;">
          <div style="font-weight:${depth === 0 ? '650' : '500'};display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span>${escapeHtml(item.title)}</span>
            ${item.node ? `<span class="mf-badge ${item.node.effectivePriority === 0 ? 'mf-badge--abs' : ''}">P${item.node.effectivePriority}</span>` : ''}
            ${item.stats.dueToday > 0 ? `<span class="mf-badge">今日到期 ${item.stats.dueToday}</span>` : ''}
            ${item.stats.leechCount > 0 ? `<span class="mf-badge mf-badge--abs">顽固 ${item.stats.leechCount}</span>` : ''}
            ${isAsleep ? `<span class="mf-badge" style="opacity:0.65;">已休眠</span>` : ''}
          </div>
          ${
            hasChildren
              ? `<div style="display:flex;align-items:center;gap:8px;margin-top:3px;font-size:11px;color:var(--b3-theme-on-surface);">
                  <div class="mf-progress-track" style="width:90px;height:5px;"><div class="mf-progress-fill" style="width:${pct}%;"></div></div>
                  <span>共 ${item.stats.totalNodes} 项 · 消化 ${pct}% · 摘录 ${item.stats.excerptsCount} · 闪卡 ${item.stats.cardsCount}</span>
                </div>`
              : `<div style="font-size:11px;color:var(--b3-theme-on-surface);">已推进 ${item.node?.reps ?? 0} 次 · 进度 ${Math.round((item.node?.readingScrollRatio ?? 0) * 100)}%</div>`
          }
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        ${
          hasChildren
            ? `<select class="mf-select mf-t-branch-prio" style="padding:3px 6px;font-size:12px;" title="一键调整整棵分支优先级">
                <option value="">分支改权…</option>
                ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}">分支 P${p}</option>`).join('')}
              </select>
              <button class="mf-btn mf-t-dive" style="padding:3px 8px;font-size:12px;" type="button">分支 Dive</button>
              <button class="mf-btn mf-t-sleep" style="padding:3px 8px;font-size:12px;" type="button">${isAsleep ? '唤醒' : '休眠'}</button>
              <button class="mf-btn mf-btn--danger mf-t-del-branch" style="padding:3px 8px;font-size:12px;" type="button">🗑 删整支</button>`
            : ''
        }
        ${
          item.node
            ? `<button class="mf-btn mf-t-inspect" style="padding:3px 8px;font-size:12px;" type="button">透视</button>
               <button class="mf-btn mf-btn--primary mf-t-learn" style="padding:3px 8px;font-size:12px;" type="button">立刻学</button>
               ${!hasChildren ? `<button class="mf-btn mf-btn--danger mf-t-del-leaf" style="padding:3px 8px;font-size:12px;" type="button">🗑</button>` : ''}`
            : ''
        }
      </div>
    `;

    row.querySelector('.mf-tree-toggle')?.addEventListener('click', () => {
      if (collapsedTreeIds.has(item.id)) collapsedTreeIds.delete(item.id);
      else collapsedTreeIds.add(item.id);
      options.onRerender();
    });

    row.querySelector('.mf-t-branch-prio')?.addEventListener('change', async (e) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val === '') return;
      const n = await repo.setBranchPriority(item.id, Number(val) as PushQueuePriority);
      showMessage(`已将分支内 ${n} 项设为 P${val}`);
      options.onMutated();
    });

    row.querySelector('.mf-t-dive')?.addEventListener('click', async () => {
      const dive = await repo.createDive(`分支：${item.title.slice(0, 24)}`, [item.id], '从知识树一键创建的专题深潜');
      showMessage(`已创建并进入 Dive「${dive.name}」`);
      options.onEnterDive(dive.id);
    });

    row.querySelector('.mf-t-sleep')?.addEventListener('click', async () => {
      const asleep = await repo.toggleInactiveBranch(item.id);
      showMessage(asleep ? '已休眠此分支（退出推送流）' : '已唤醒此分支重新入队');
      options.onMutated();
    });

    row.querySelector('.mf-t-del-branch')?.addEventListener('click', () => {
      openDeleteNodesDialog({
        repo,
        branchRootId: item.id,
        label: item.title,
        onDeleted: () => options.onMutated(),
      });
    });

    row.querySelector('.mf-t-del-leaf')?.addEventListener('click', () => {
      if (!item.node) return;
      openDeleteNodesDialog({
        repo,
        blockIds: [item.node.blockId],
        label: item.node.title,
        onDeleted: () => options.onMutated(),
      });
    });

    row.querySelector('.mf-t-inspect')?.addEventListener('click', () => {
      if (!item.node) return;
      void openElementInspectorModal({
        repo,
        blockId: item.node.blockId,
        onFocusBlock: options.onFocusBlock,
        onOpenBlockInSiYuan: options.onOpenBlockInSiYuan,
        onMutated: options.onMutated,
      });
    });

    row.querySelector('.mf-t-learn')?.addEventListener('click', async () => {
      if (!item.node) return;
      await repo.bringNodeToToday(item.node.blockId);
      options.onFocusBlock(item.node.blockId);
    });

    wrap.appendChild(row);

    if (hasChildren && !isCollapsed) {
      for (const child of item.children) {
        wrap.appendChild(renderTreeNode(child, depth + 1));
      }
    }
    return wrap;
  };

  for (const rootItem of tree) {
    treeRoot.appendChild(renderTreeNode(rootItem, 0));
  }
  container.appendChild(treeRoot);
}
