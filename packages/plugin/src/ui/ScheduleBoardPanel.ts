import { showMessage } from 'siyuan';
import {
  formatIntervalShort,
  getReadingIntervalGrowthFactor,
  inspectElementMetrics,
  isLeechNode,
  PUSH_QUEUE_PRIORITIES,
  type IrNodeRecord,
  type PushQueuePriority,
  type ReviewSessionMode,
  type WorkloadBucket,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openDeleteNodesDialog } from './DeleteConfirmModal.js';
import { openElementInspectorModal } from './ElementInspectorModal.js';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDueDate(ms: number, nowMs: number): string {
  const diffMs = ms - nowMs;
  const d = new Date(ms);
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (diffMs < -3600_000) {
    return `逾期 ${formatIntervalShort(-diffMs)} · ${dateStr}`;
  }
  if (diffMs <= 60_000) return `今日到期 · ${dateStr}`;
  return `${formatIntervalShort(diffMs)}后 · ${dateStr}`;
}

export interface ScheduleBoardUiState {
  horizonDays: 14 | 30;
  selectedDayKey: string | null;
  searchQuery: string;
  typeFilter: 'all' | 'topic' | 'excerpt' | 'card';
  prioFilter: 'all' | 'p0' | 'high' | 'mid' | 'low';
  scopeFilter: 'all' | 'today' | 'overdue' | 'upcoming' | 'leech' | 'archived';
  showRulesDrawer: boolean;
  selectedBlockIds: Set<string>;
}

export function createInitialScheduleBoardState(): ScheduleBoardUiState {
  return {
    horizonDays: 14,
    selectedDayKey: null,
    searchQuery: '',
    typeFilter: 'all',
    prioFilter: 'all',
    scopeFilter: 'all',
    showRulesDrawer: false,
    selectedBlockIds: new Set<string>(),
  };
}

interface UnifiedRowItem {
  node: IrNodeRecord;
  queuePos: number | null;
  isShortTerm: boolean;
  isAbsolute: boolean;
  isLeech: boolean;
  effectiveDueAt: number | null;
  bucketType: 'today' | 'upcoming' | 'archived';
  archiveReason?: 'dismissed' | 'inactive_branch';
  overdueMs: number;
}

export function renderScheduleBoardPanel(options: {
  container: HTMLElement;
  repo: MemoFlowRepository;
  mode: ReviewSessionMode;
  activeDiveId: string | null;
  uiState: ScheduleBoardUiState;
  onFocusBlock: (blockId: string) => void;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onMutated: () => void;
  onRerender: () => void;
}): void {
  const { container, repo, mode, activeDiveId, uiState } = options;
  const nowMs = Date.now();
  const overview = repo.getScheduleOverview({ mode, diveId: activeDiveId, nowMs });
  const forecast = repo.getWorkloadForecast({ horizonDays: uiState.horizonDays, diveId: activeDiveId, nowMs });
  const rules = repo.state.rules;
  const dives = Object.values(repo.state.dives);

  // Header + Rules toggle + Undo banner
  const topBar = document.createElement('div');
  topBar.className = 'mf-sched-topbar';
  topBar.innerHTML = `
    <div>
      <h2 class="mf-card-title" style="margin:0 0 4px;">队列与排程总台（Workload + Element Browser）</h2>
      <div style="font-size:12px;color:var(--b3-theme-on-surface);">
        排序流：<strong>① 短期学习步</strong> → <strong>② P0 绝对置顶</strong> → <strong>③ 优先级 + 相对逾期压力 + 层次打散</strong> → <strong>④ 混合节拍 ${rules.queueMixRatio.reading}:${rules.queueMixRatio.fsrs}</strong>（FSRS 目标保留率 ${Math.round((rules.fsrsRequestRetention ?? 0.9) * 100)}%）
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      ${
        repo.state.lastPostponeUndo
          ? `<button id="mf-sched-undo" class="mf-btn mf-btn--danger" type="button">撤销上次顺延/打散 (${repo.state.lastPostponeUndo.changes.length})</button>`
          : ''
      }
      <button id="mf-sched-cleanup" class="mf-btn" title="自动扫描并清理思源里已经删除的文档/块残留" type="button">🧹 清理孤儿项</button>
      <button id="mf-sched-toggle-rules" class="mf-btn ${uiState.showRulesDrawer ? 'mf-btn--primary' : ''}" type="button">⚙ 调度规则调参</button>
    </div>
  `;
  container.appendChild(topBar);

  topBar.querySelector('#mf-sched-cleanup')!.addEventListener('click', async () => {
    const removed = await repo.cleanupOrphanNodes();
    showMessage(
      removed.length > 0
        ? `已清理 ${removed.length} 条失效孤儿项（对应思源文档已不存在）`
        : '所有排程节点对应的思源文档均完好无损，无需清理。',
    );
    if (removed.length > 0) options.onMutated();
  });

  topBar.querySelector('#mf-sched-toggle-rules')!.addEventListener('click', () => {
    uiState.showRulesDrawer = !uiState.showRulesDrawer;
    options.onRerender();
  });

  topBar.querySelector('#mf-sched-undo')?.addEventListener('click', async () => {
    const n = await repo.undoLastPostpone();
    showMessage(`已无损撤销 ${n} 条排期顺延`);
    options.onMutated();
  });

  // 1. Collapsible Rules Tuning Drawer
  if (uiState.showRulesDrawer) {
    const drawer = document.createElement('div');
    drawer.className = 'mf-draft-card';
    drawer.style.marginBottom = '16px';
    drawer.innerHTML = `
      <div style="font-weight:650;margin-bottom:10px;">调度规则可视化配置（实时重算队列与负荷预测）</div>
      <div class="mf-rules-grid">
        <label class="mf-rule-field">
          <span>每日阅读预算（篇/天）</span>
          <input id="mf-r-read-budget" class="mf-input" type="number" min="1" max="200" value="${rules.dailyReadingBudget}" />
        </label>
        <label class="mf-rule-field">
          <span>每日闪卡预算（张/天）</span>
          <input id="mf-r-fsrs-budget" class="mf-input" type="number" min="1" max="500" value="${rules.dailyFsrsBudget}" />
        </label>
        <label class="mf-rule-field">
          <span>混合比 · 阅读份数</span>
          <input id="mf-r-mix-r" class="mf-input" type="number" min="1" max="10" value="${rules.queueMixRatio.reading}" />
        </label>
        <label class="mf-rule-field">
          <span>混合比 · 闪卡份数</span>
          <input id="mf-r-mix-f" class="mf-input" type="number" min="1" max="20" value="${rules.queueMixRatio.fsrs}" />
        </label>
        <label class="mf-rule-field">
          <span>阅读最小增长倍率 (P0/P1)</span>
          <input id="mf-r-grow-min" class="mf-input" type="number" step="0.05" min="1.05" max="2.0" value="${rules.readingIntervalGrowthFactorRange.min}" />
        </label>
        <label class="mf-rule-field">
          <span>阅读最大增长倍率 (P9)</span>
          <input id="mf-r-grow-max" class="mf-input" type="number" step="0.05" min="1.15" max="3.0" value="${rules.readingIntervalGrowthFactorRange.max}" />
        </label>
        <label class="mf-rule-field">
          <span>FSRS 目标保留率 (0.75~0.97)</span>
          <input id="mf-r-ret" class="mf-input" type="number" step="0.01" min="0.75" max="0.97" value="${(rules.fsrsRequestRetention ?? 0.9).toFixed(2)}" />
        </label>
        <label class="mf-rule-field">
          <span>顽固卡 Leech 遗忘阈值</span>
          <input id="mf-r-leech" class="mf-input" type="number" min="2" max="15" value="${rules.leechLapseThreshold ?? 4}" />
        </label>
        <label class="mf-rule-field">
          <span>每日可用学习时间上限（分钟）</span>
          <input id="mf-r-time-budget" class="mf-input" type="number" min="10" max="360" value="${rules.dailyTimeBudgetMinutes ?? 45}" />
        </label>
        <label class="mf-rule-field">
          <span>学习日切分时刻 (小时)</span>
          <input id="mf-r-cutoff" class="mf-input" type="number" min="0" max="8" value="${rules.cutoffHour}" />
        </label>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
        <button id="mf-r-save" class="mf-btn mf-btn--primary" type="button">保存并重算队列</button>
      </div>
      <div style="border-top:1px solid var(--b3-border-color);margin-top:14px;padding-top:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <div>
            <strong>🧠 FSRS-6 个人记忆权重优化器（Anki FSRS Optimizer 等价算法）</strong>
            <div id="mf-fsrs-opt-msg" style="font-size:12px;color:var(--b3-theme-on-surface);margin-top:2px;">
              ${
                rules.fsrsCustomWeights?.length === 21
                  ? `当前已启用<strong>专属拟合权重</strong>（21 参数，基于你的真实复习轨迹优化）。`
                  : `当前使用官方 FSRS-6 通用权重（已累计 ${repo.state.reviewLogs.length} 条复习日志，满 20 条跨次复习即可拟合个人曲线）。`
              }
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button id="mf-fsrs-opt-run" class="mf-btn mf-btn--primary" type="button">拟合我的专属权重</button>
            ${
              rules.fsrsCustomWeights?.length === 21
                ? `<button id="mf-fsrs-opt-reset" class="mf-btn" type="button">恢复默认权重</button>`
                : ''
            }
          </div>
        </div>
      </div>
    `;
    container.appendChild(drawer);

    drawer.querySelector('#mf-fsrs-opt-run')!.addEventListener('click', async () => {
      const res = await repo.applyPersonalFsrsOptimization(20);
      const msgEl = drawer.querySelector('#mf-fsrs-opt-msg');
      if (msgEl) msgEl.textContent = res.summary;
      showMessage(res.summary, 5000);
      if (res.canOptimize) options.onMutated();
    });

    drawer.querySelector('#mf-fsrs-opt-reset')?.addEventListener('click', async () => {
      await repo.resetPersonalFsrsWeights();
      showMessage('已恢复官方 FSRS-6 默认权重');
      options.onMutated();
    });

    drawer.querySelector('#mf-r-save')!.addEventListener('click', async () => {
      const dailyReadingBudget = Math.max(1, Number((drawer.querySelector('#mf-r-read-budget') as HTMLInputElement).value) || 12);
      const dailyFsrsBudget = Math.max(1, Number((drawer.querySelector('#mf-r-fsrs-budget') as HTMLInputElement).value) || 40);
      const mixR = Math.max(1, Number((drawer.querySelector('#mf-r-mix-r') as HTMLInputElement).value) || 1);
      const mixF = Math.max(1, Number((drawer.querySelector('#mf-r-mix-f') as HTMLInputElement).value) || 5);
      const gMin = Math.max(1.05, Number((drawer.querySelector('#mf-r-grow-min') as HTMLInputElement).value) || 1.1);
      const gMax = Math.max(gMin + 0.05, Number((drawer.querySelector('#mf-r-grow-max') as HTMLInputElement).value) || 1.5);
      const fsrsRequestRetention = Math.max(
        0.75,
        Math.min(0.97, Number((drawer.querySelector('#mf-r-ret') as HTMLInputElement).value) || 0.9),
      );
      const leechLapseThreshold = Math.max(2, Number((drawer.querySelector('#mf-r-leech') as HTMLInputElement).value) || 4);
      const dailyTimeBudgetMinutes = Math.max(10, Number((drawer.querySelector('#mf-r-time-budget') as HTMLInputElement).value) || 45);
      const cutoffHour = Math.max(0, Math.min(8, Number((drawer.querySelector('#mf-r-cutoff') as HTMLInputElement).value) || 4));

      await repo.updateRules({
        dailyReadingBudget,
        dailyFsrsBudget,
        queueMixRatio: { reading: mixR, fsrs: mixF },
        readingIntervalGrowthFactorRange: { min: gMin, max: gMax },
        fsrsRequestRetention,
        dailyTimeBudgetMinutes,
        leechLapseThreshold,
        cutoffHour,
      });
      showMessage('已保存调度规则并重新计算排程与负荷');
      options.onMutated();
    });
  }

  // 2. SuperMemo Workload Forecast Bar Chart
  const workloadBox = document.createElement('div');
  workloadBox.className = 'mf-workload-card';
  const buckets: WorkloadBucket[] = [forecast.overdueBucket, ...forecast.days];
  const budgetPct = Math.min(100, Math.round((forecast.dailyBudgetTotal / Math.max(1, forecast.maxCount)) * 100));

  const selectedBucket = uiState.selectedDayKey
    ? buckets.find((b) => b.dayKey === uiState.selectedDayKey) ?? null
    : null;

  workloadBox.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
      <div>
        <strong style="font-size:14px;">未来负荷预测（Workload）</strong>
        <span style="font-size:12px;color:var(--b3-theme-on-surface);margin-left:8px;">
          <span class="mf-dot mf-dot--read"></span>阅读/摘录
          <span class="mf-dot mf-dot--fsrs" style="margin-left:8px;"></span>FSRS 闪卡
          <span style="margin-left:8px;">红线 = 每日预算 (${forecast.dailyBudgetTotal})</span>
        </span>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
        ${
          selectedBucket
            ? `<span class="mf-badge">已筛：${escapeHtml(selectedBucket.label)} (${selectedBucket.totalCount} 项)</span>
               <button id="mf-wl-clear-day" class="mf-btn" style="padding:3px 8px;font-size:12px;" type="button">看全部天</button>
               ${
                 selectedBucket.totalCount > 1
                   ? `<button id="mf-wl-spread-day" class="mf-btn mf-btn--primary" style="padding:3px 9px;font-size:12px;" type="button">一键均衡打散此日 (7天)</button>`
                   : ''
               }`
            : ''
        }
        <div class="mf-segmented">
          <button class="mf-seg-btn ${uiState.horizonDays === 14 ? 'is-active' : ''}" data-horizon="14" type="button">14天</button>
          <button class="mf-seg-btn ${uiState.horizonDays === 30 ? 'is-active' : ''}" data-horizon="30" type="button">30天</button>
        </div>
      </div>
    </div>
    <div class="mf-wl-chart-wrap">
      <div class="mf-wl-budget-line" style="bottom:${budgetPct}%;" title="每日预算总上限：${forecast.dailyBudgetTotal}"></div>
      <div class="mf-wl-bars" id="mf-wl-bars"></div>
    </div>
  `;
  container.appendChild(workloadBox);

  workloadBox.querySelectorAll<HTMLButtonElement>('[data-horizon]').forEach((b) => {
    b.addEventListener('click', () => {
      uiState.horizonDays = Number(b.dataset.horizon) === 30 ? 30 : 14;
      options.onRerender();
    });
  });

  workloadBox.querySelector('#mf-wl-clear-day')?.addEventListener('click', () => {
    uiState.selectedDayKey = null;
    options.onRerender();
  });

  workloadBox.querySelector('#mf-wl-spread-day')?.addEventListener('click', async () => {
    if (!selectedBucket) return;
    const ids = [...selectedBucket.readingBlockIds, ...selectedBucket.fsrsBlockIds];
    const plan = await repo.applySpread(ids, 7);
    showMessage(`已将 ${plan.changes.length} 项平滑打散到未来 ${plan.spanDays} 天（保护 ${plan.protectedCount} 项 P0/短期步，可一键撤销）`);
    uiState.selectedDayKey = null;
    options.onMutated();
  });

  const barsEl = workloadBox.querySelector('#mf-wl-bars') as HTMLDivElement;
  for (const b of buckets) {
    const col = document.createElement('button');
    col.type = 'button';
    const isSel = uiState.selectedDayKey === b.dayKey;
    col.className = `mf-wl-col ${isSel ? 'is-selected' : ''} ${b.isOverloaded ? 'is-overloaded' : ''} ${b.dayKey === 'overdue' ? 'is-overdue' : ''}`;
    col.title = `${b.label} (${b.dayKey})：阅读 ${b.readingCount} + 闪卡 ${b.fsrsCount} = 共 ${b.totalCount} 项${b.isOverloaded ? '（超出每日预算！）' : ''}`;
    const readH = Math.round((b.readingCount / Math.max(1, forecast.maxCount)) * 100);
    const fsrsH = Math.round((b.fsrsCount / Math.max(1, forecast.maxCount)) * 100);
    col.innerHTML = `
      <span class="mf-wl-num mf-tabular">${b.totalCount > 0 ? b.totalCount : ''}</span>
      <div class="mf-wl-stack">
        <div class="mf-wl-seg mf-wl-seg--fsrs" style="height:${fsrsH}%;"></div>
        <div class="mf-wl-seg mf-wl-seg--read" style="height:${readH}%;"></div>
      </div>
      <span class="mf-wl-lbl">${escapeHtml(b.label)}</span>
    `;
    col.addEventListener('click', () => {
      uiState.selectedDayKey = isSel ? null : b.dayKey;
      options.onRerender();
    });
    barsEl.appendChild(col);
  }

  // 3. Build unified dataset for Element Browser filtering
  const allRows: UnifiedRowItem[] = [];
  const todayOrderMap = new Map<string, number>();
  overview.flow.queue.forEach((entry, idx) => {
    todayOrderMap.set(entry.blockId, idx + 1);
    allRows.push({
      node: entry.node,
      queuePos: idx + 1,
      isShortTerm: entry.isShortTermStep,
      isAbsolute: entry.isAbsolutePriority,
      isLeech: entry.isLeech,
      effectiveDueAt: entry.effectiveDueAt,
      bucketType: 'today',
      overdueMs: Math.max(0, nowMs - entry.effectiveDueAt),
    });
  });
  for (const u of overview.upcoming) {
    allRows.push({
      node: u.node,
      queuePos: null,
      isShortTerm: false,
      isAbsolute: u.node.effectivePriority === 0,
      isLeech: isLeechNode(u.node, rules.leechLapseThreshold),
      effectiveDueAt: u.effectiveDueAt,
      bucketType: 'upcoming',
      overdueMs: Math.max(0, nowMs - u.effectiveDueAt),
    });
  }
  for (const a of overview.archived) {
    allRows.push({
      node: a.node,
      queuePos: null,
      isShortTerm: false,
      isAbsolute: a.node.effectivePriority === 0,
      isLeech: isLeechNode(a.node, rules.leechLapseThreshold),
      effectiveDueAt: a.node.dueAt,
      bucketType: 'archived',
      archiveReason: a.reason,
      overdueMs: 0,
    });
  }

  // Day filter set if a Workload column is selected
  const selectedDayBlockSet = selectedBucket
    ? new Set([...selectedBucket.readingBlockIds, ...selectedBucket.fsrsBlockIds])
    : null;

  const q = uiState.searchQuery.trim().toLowerCase();
  const filteredRows = allRows.filter((item) => {
    const n = item.node;
    if (selectedDayBlockSet && !selectedDayBlockSet.has(n.blockId)) return false;
    if (q) {
      const hay = `${n.title} ${n.frontMd ?? ''} ${n.blockId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (uiState.typeFilter === 'topic' && n.kind !== 'topic') return false;
    if (uiState.typeFilter === 'excerpt' && n.kind !== 'excerpt') return false;
    if (uiState.typeFilter === 'card' && n.kind !== 'item' && n.kind !== 'exercise') return false;

    if (uiState.prioFilter === 'p0' && n.effectivePriority !== 0) return false;
    if (uiState.prioFilter === 'high' && (n.effectivePriority < 1 || n.effectivePriority > 3)) return false;
    if (uiState.prioFilter === 'mid' && (n.effectivePriority < 4 || n.effectivePriority > 6)) return false;
    if (uiState.prioFilter === 'low' && n.effectivePriority < 7) return false;

    if (uiState.scopeFilter === 'today' && item.bucketType !== 'today') return false;
    if (uiState.scopeFilter === 'overdue' && !(item.bucketType === 'today' && item.overdueMs > 3600_000)) return false;
    if (uiState.scopeFilter === 'upcoming' && item.bucketType !== 'upcoming') return false;
    if (uiState.scopeFilter === 'leech' && !item.isLeech) return false;
    if (uiState.scopeFilter === 'archived' && item.bucketType !== 'archived') return false;
    return true;
  });

  // 4. Filter & Search Toolbar
  const filterBar = document.createElement('div');
  filterBar.className = 'mf-filter-bar';
  filterBar.innerHTML = `
    <input id="mf-f-search" class="mf-input" style="flex:1;min-width:170px;" type="search" placeholder="搜索标题、正文关键词或块 ID…" value="${escapeHtml(uiState.searchQuery)}" />
    <select id="mf-f-scope" class="mf-select">
      <option value="all" ${uiState.scopeFilter === 'all' ? 'selected' : ''}>全部状态 (${allRows.length})</option>
      <option value="today" ${uiState.scopeFilter === 'today' ? 'selected' : ''}>今日待学 (${overview.flow.queue.length})</option>
      <option value="overdue" ${uiState.scopeFilter === 'overdue' ? 'selected' : ''}>已逾期</option>
      <option value="upcoming" ${uiState.scopeFilter === 'upcoming' ? 'selected' : ''}>后续错峰 (${overview.upcoming.length})</option>
      <option value="leech" ${uiState.scopeFilter === 'leech' ? 'selected' : ''}>顽固卡 Leech (${overview.flow.stats.leechCount})</option>
      <option value="archived" ${uiState.scopeFilter === 'archived' ? 'selected' : ''}>已消化/休眠 (${overview.archived.length})</option>
    </select>
    <select id="mf-f-type" class="mf-select">
      <option value="all" ${uiState.typeFilter === 'all' ? 'selected' : ''}>全部类型</option>
      <option value="topic" ${uiState.typeFilter === 'topic' ? 'selected' : ''}>渐进阅读 (Topic)</option>
      <option value="excerpt" ${uiState.typeFilter === 'excerpt' ? 'selected' : ''}>渐进摘录 (Excerpt)</option>
      <option value="card" ${uiState.typeFilter === 'card' ? 'selected' : ''}>FSRS 闪卡</option>
    </select>
    <select id="mf-f-prio" class="mf-select">
      <option value="all" ${uiState.prioFilter === 'all' ? 'selected' : ''}>全部优先级</option>
      <option value="p0" ${uiState.prioFilter === 'p0' ? 'selected' : ''}>P0 绝对置顶</option>
      <option value="high" ${uiState.prioFilter === 'high' ? 'selected' : ''}>高优 P1~P3</option>
      <option value="mid" ${uiState.prioFilter === 'mid' ? 'selected' : ''}>常规 P4~P6</option>
      <option value="low" ${uiState.prioFilter === 'low' ? 'selected' : ''}>低优 P7~P9</option>
    </select>
    <label style="font-size:12px;display:inline-flex;align-items:center;gap:5px;cursor:pointer;padding:0 4px;">
      <input id="mf-f-select-all" type="checkbox" ${filteredRows.length > 0 && filteredRows.every((r) => uiState.selectedBlockIds.has(r.node.blockId)) ? 'checked' : ''} />
      全选 (${filteredRows.length})
    </label>
  `;
  container.appendChild(filterBar);

  let searchTimer: number | null = null;
  const searchInput = filterBar.querySelector('#mf-f-search') as HTMLInputElement;
  searchInput.addEventListener('input', () => {
    uiState.searchQuery = searchInput.value;
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      options.onRerender();
    }, 180);
  });

  (filterBar.querySelector('#mf-f-scope') as HTMLSelectElement).addEventListener('change', (e) => {
    uiState.scopeFilter = (e.target as HTMLSelectElement).value as ScheduleBoardUiState['scopeFilter'];
    options.onRerender();
  });
  (filterBar.querySelector('#mf-f-type') as HTMLSelectElement).addEventListener('change', (e) => {
    uiState.typeFilter = (e.target as HTMLSelectElement).value as ScheduleBoardUiState['typeFilter'];
    options.onRerender();
  });
  (filterBar.querySelector('#mf-f-prio') as HTMLSelectElement).addEventListener('change', (e) => {
    uiState.prioFilter = (e.target as HTMLSelectElement).value as ScheduleBoardUiState['prioFilter'];
    options.onRerender();
  });

  (filterBar.querySelector('#mf-f-select-all') as HTMLInputElement).addEventListener('change', (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    if (checked) {
      for (const r of filteredRows) uiState.selectedBlockIds.add(r.node.blockId);
    } else {
      for (const r of filteredRows) uiState.selectedBlockIds.delete(r.node.blockId);
    }
    options.onRerender();
  });

  // 5. Batch Operations Bar (SuperMemo Subset Operations)
  const selectedIds = [...uiState.selectedBlockIds].filter((id) => Boolean(repo.state.nodes[id]));
  if (selectedIds.length > 0) {
    const batchBar = document.createElement('div');
    batchBar.className = 'mf-batch-bar';
    batchBar.innerHTML = `
      <strong>已选 ${selectedIds.length} 项</strong>
      <select id="mf-b-prio" class="mf-select">
        <option value="">批量改优先级…</option>
        ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}">设为 P${p}${p === 0 ? ' (置顶)' : ''}</option>`).join('')}
      </select>
      <button id="mf-b-today" class="mf-btn" type="button">批量提前到今天</button>
      <button id="mf-b-s3" class="mf-btn" type="button">批量推迟 +3天</button>
      <button id="mf-b-s7" class="mf-btn" type="button">批量推迟 +7天</button>
      <button id="mf-b-spread" class="mf-btn mf-btn--primary" type="button">均衡打散 (7天)</button>
      ${
        dives.length > 0
          ? `<select id="mf-b-dive" class="mf-select">
              <option value="">加入 Dive 专题…</option>
              ${dives.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join('')}
            </select>`
          : ''
      }
      <button id="mf-b-dismiss" class="mf-btn" type="button">批量归档</button>
      <button id="mf-b-delete" class="mf-btn mf-btn--danger" type="button">🗑 批量删除…</button>
      <button id="mf-b-clear" class="mf-btn" type="button">清空勾选</button>
    `;
    container.appendChild(batchBar);

    (batchBar.querySelector('#mf-b-prio') as HTMLSelectElement).addEventListener('change', async (e) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val === '') return;
      const n = await repo.batchSetPriority(selectedIds, Number(val) as PushQueuePriority);
      showMessage(`已将 ${n} 项批量设为 P${val}`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-today')!.addEventListener('click', async () => {
      const n = await repo.batchBringToToday(selectedIds);
      showMessage(`已将 ${n} 项批量提前到今日队列`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-s3')!.addEventListener('click', async () => {
      const n = await repo.batchSnooze(selectedIds, 3);
      showMessage(`已将 ${n} 项推迟 3 天（可一键撤销）`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-s7')!.addEventListener('click', async () => {
      const n = await repo.batchSnooze(selectedIds, 7);
      showMessage(`已将 ${n} 项推迟 7 天（可一键撤销）`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-spread')!.addEventListener('click', async () => {
      const plan = await repo.applySpread(selectedIds, 7);
      showMessage(`已均衡打散 ${plan.changes.length} 项到未来 7 天（可一键撤销）`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-dive')?.addEventListener('change', async (e) => {
      const diveId = (e.target as HTMLSelectElement).value;
      if (!diveId) return;
      await repo.batchAddToDive(diveId, selectedIds);
      showMessage(`已将 ${selectedIds.length} 项加入所选 Dive 专题`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-dismiss')!.addEventListener('click', async () => {
      const n = await repo.batchDismiss(selectedIds);
      showMessage(`已归档 ${n} 项`);
      uiState.selectedBlockIds.clear();
      options.onMutated();
    });
    batchBar.querySelector('#mf-b-delete')!.addEventListener('click', () => {
      openDeleteNodesDialog({
        repo,
        blockIds: selectedIds,
        label: `所选 ${selectedIds.length} 项`,
        onDeleted: () => {
          uiState.selectedBlockIds.clear();
          options.onMutated();
        },
      });
    });
    batchBar.querySelector('#mf-b-clear')!.addEventListener('click', () => {
      uiState.selectedBlockIds.clear();
      options.onRerender();
    });
  }

  // 6. Filtered Element List
  if (filteredRows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mf-sched-row';
    empty.textContent = '当前筛选条件下暂无匹配项；可以清空关键词或日期筛选，或点顶栏「大 PDF 自动拆章」导入教材。';
    container.appendChild(empty);
    return;
  }

  const listWrap = document.createElement('div');
  const maxShow = 120;
  for (const item of filteredRows.slice(0, maxShow)) {
    const n = item.node;
    const m = inspectElementMetrics(n, nowMs, rules);
    const isReading = n.kind === 'topic' || n.kind === 'excerpt';
    const kindLabel = isReading ? (n.kind === 'excerpt' ? '渐进摘录' : '渐进阅读') : `FSRS 闪卡 (${n.clozeKind ?? 'qa'})`;
    const telemetry = isReading
      ? `倍率 ${getReadingIntervalGrowthFactor(n.effectivePriority, rules.readingIntervalGrowthFactorRange)}x · 进度 ${Math.round((n.readingScrollRatio ?? 0) * 100)}%`
      : m.stabilityDays !== null
        ? `S=${m.stabilityDays}d · D=${m.difficulty} · R=${m.retrievability !== null ? `${Math.round(m.retrievability * 100)}%` : '新'}`
        : '新闪卡';

    const posBadge =
      item.queuePos !== null
        ? `<strong class="mf-tabular" style="min-width:30px;color:var(--mf-accent-ink);">#${item.queuePos}</strong>`
        : item.bucketType === 'archived'
          ? `<span class="mf-badge" style="opacity:0.7;">${item.archiveReason === 'inactive_branch' ? '休眠' : '已消化'}</span>`
          : `<span class="mf-badge">排程中</span>`;

    const row = document.createElement('div');
    row.className = `mf-sched-row ${uiState.selectedBlockIds.has(n.blockId) ? 'is-checked' : ''}`;
    row.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:240px;">
        <input class="mf-row-chk" type="checkbox" ${uiState.selectedBlockIds.has(n.blockId) ? 'checked' : ''} />
        ${posBadge}
        <div style="min-width:0;flex:1;">
          <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span>${escapeHtml(n.title)}</span>
            ${item.isShortTerm ? '<span class="mf-badge mf-badge--abs">短期步</span>' : ''}
            ${item.isAbsolute ? '<span class="mf-badge mf-badge--abs">P0置顶</span>' : ''}
            ${item.isLeech ? '<span class="mf-badge mf-badge--abs">顽固卡</span>' : ''}
          </div>
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-top:2px;">
            ${kindLabel} · ${telemetry} · 已学 ${n.reps} 次${n.lapses > 0 ? ` · 忘 ${n.lapses} 次` : ''}${item.effectiveDueAt ? ` · ${formatDueDate(item.effectiveDueAt, nowMs)}` : ''}
          </div>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <select class="mf-select mf-row-prio" title="原地修改优先级并实时重排" style="padding:4px 6px;font-size:12px;">
          ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${n.effectivePriority === p ? 'selected' : ''}>P${p}</option>`).join('')}
        </select>
        ${
          item.bucketType !== 'archived'
            ? `<select class="mf-select mf-row-snooze" title="快捷推迟 (SuperMemo Ctrl+J)" style="padding:4px 6px;font-size:12px;">
                <option value="">改期…</option>
                <option value="0">提前到今天</option>
                <option value="1">推迟 +1天</option>
                <option value="3">推迟 +3天</option>
                <option value="7">推迟 +7天</option>
                <option value="14">推迟 +14天</option>
              </select>`
            : `<button class="mf-btn mf-row-restore" style="padding:4px 9px;font-size:12px;" type="button">恢复入队</button>`
        }
        <button class="mf-btn mf-row-inspect" style="padding:4px 9px;font-size:12px;" type="button">透视</button>
        ${
          item.bucketType === 'today'
            ? `<button class="mf-btn mf-btn--primary mf-row-go" style="padding:4px 9px;font-size:12px;" type="button">立刻学</button>`
            : ''
        }
        <button class="mf-btn mf-row-open" style="padding:4px 9px;font-size:12px;" type="button">原块</button>
        <button class="mf-btn mf-btn--danger mf-row-del" style="padding:4px 9px;font-size:12px;" type="button">删除</button>
      </div>
    `;

    (row.querySelector('.mf-row-chk') as HTMLInputElement).addEventListener('change', (e) => {
      if ((e.target as HTMLInputElement).checked) uiState.selectedBlockIds.add(n.blockId);
      else uiState.selectedBlockIds.delete(n.blockId);
      options.onRerender();
    });

    (row.querySelector('.mf-row-prio') as HTMLSelectElement).addEventListener('change', async (e) => {
      const p = Number((e.target as HTMLSelectElement).value) as PushQueuePriority;
      await repo.setNodePriority(n.blockId, p);
      showMessage(`已将「${n.title.slice(0, 16)}」调为 P${p}`);
      options.onMutated();
    });

    row.querySelector('.mf-row-snooze')?.addEventListener('change', async (e) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val === '') return;
      const days = Number(val);
      if (days === 0) {
        await repo.bringNodeToToday(n.blockId);
        showMessage(`已将「${n.title.slice(0, 16)}」提前到今天`);
      } else {
        await repo.snoozeNode(n.blockId, days);
        showMessage(`已将「${n.title.slice(0, 16)}」推迟 ${days} 天`);
      }
      options.onMutated();
    });

    row.querySelector('.mf-row-restore')?.addEventListener('click', async () => {
      await repo.bringNodeToToday(n.blockId);
      showMessage(`已恢复「${n.title.slice(0, 16)}」到今日队列`);
      options.onMutated();
    });

    row.querySelector('.mf-row-inspect')!.addEventListener('click', () => {
      void openElementInspectorModal({
        repo,
        blockId: n.blockId,
        onFocusBlock: options.onFocusBlock,
        onOpenBlockInSiYuan: options.onOpenBlockInSiYuan,
        onMutated: options.onMutated,
      });
    });

    row.querySelector('.mf-row-go')?.addEventListener('click', () => {
      options.onFocusBlock(n.blockId);
    });

    row.querySelector('.mf-row-open')!.addEventListener('click', () => {
      options.onOpenBlockInSiYuan(n.blockId);
    });

    row.querySelector('.mf-row-del')!.addEventListener('click', () => {
      openDeleteNodesDialog({
        repo,
        blockIds: [n.blockId],
        label: n.title,
        onDeleted: () => {
          uiState.selectedBlockIds.delete(n.blockId);
          options.onMutated();
        },
      });
    });

    listWrap.appendChild(row);
  }

  if (filteredRows.length > maxShow) {
    const more = document.createElement('div');
    more.style.cssText = 'font-size:12px;color:var(--b3-theme-on-surface);padding:8px 4px;text-align:center;';
    more.textContent = `当前匹配 ${filteredRows.length} 条，已展示前 ${maxShow} 条；可用上方搜索框或点击负荷图某天精确缩小范围。`;
    listWrap.appendChild(more);
  }
  container.appendChild(listWrap);
}
