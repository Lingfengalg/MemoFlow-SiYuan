import { Dialog, showMessage } from 'siyuan';
import {
  PUSH_QUEUE_PRIORITIES,
  type ExamGoal,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openMockExamModal } from './MockExamModal.js';
import { escapeHtml } from './render-helpers.js';

function toDateInputVal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function openExamGoalEditorModal(options: {
  repo: MemoFlowRepository;
  existing?: ExamGoal;
  onSaved: () => void;
}): Promise<void> {
  const { repo, existing } = options;
  const notebooks = await repo.api.listNotebooks().catch(() => []);
  const dives = Object.values(repo.state.dives);
  const allNodes = Object.values(repo.state.nodes).filter((n) => n.lifecycle !== 'draft');
  const selectedSources = new Set<string>(existing?.sourceIds ?? []);
  const defaultExamMs = existing?.examDateMs ?? Date.now() + 14 * 86_400_000;

  const dialog = new Dialog({
    title: existing ? `编辑考试目标 · ${existing.name}` : '新建考试冲刺目标（拣选考纲知识 + 倒排优先级）',
    content: `
      <div class="mf-modal" style="padding:16px 20px;max-height:82vh;overflow-y:auto;">
        <div class="mf-rules-grid" style="margin-bottom:12px;">
          <label class="mf-rule-field">
            <span>考试 / 目标名称</span>
            <input id="mf-eg-name" class="mf-input" placeholder="例如：408 数据结构冲刺 / 线代期中考试" value="${escapeHtml(existing?.name ?? '')}" />
          </label>
          <label class="mf-rule-field">
            <span>考试截止日期（目标完成日）</span>
            <input id="mf-eg-date" class="mf-input" type="date" value="${toDateInputVal(defaultExamMs)}" />
          </label>
          <label class="mf-rule-field">
            <span>冲刺优先级（临考前 3 天自动升 P0）</span>
            <select id="mf-eg-prio" class="mf-select">
              ${PUSH_QUEUE_PRIORITIES.slice(0, 5)
                .map(
                  (p) =>
                    `<option value="${p}" ${(existing?.targetPriority ?? 1) === p ? 'selected' : ''}>P${p}${p === 0 ? ' (绝对置顶)' : p === 1 ? ' (推荐高优)' : ''}</option>`,
                )
                .join('')}
            </select>
          </label>
          <label class="mf-rule-field">
            <span>考试目标留存率 (0.85~0.97)</span>
            <input id="mf-eg-ret" class="mf-input" type="number" step="0.01" min="0.80" max="0.97" value="${(existing?.targetRetention ?? 0.94).toFixed(2)}" />
          </label>
          <label class="mf-rule-field">
            <span>每日愿投入时间（分钟）</span>
            <input id="mf-eg-mins" class="mf-input" type="number" min="10" max="300" value="${existing?.dailyMinutesBudget ?? 45}" />
          </label>
          <label class="mf-rule-field">
            <span>考前模考缓冲期（天）</span>
            <input id="mf-eg-buf" class="mf-input" type="number" min="0" max="7" value="${existing?.bufferDaysBeforeExam ?? 2}" />
          </label>
        </div>

        <label class="mf-rule-field" style="margin-bottom:12px;">
          <span>目标说明 / 考试范围备注（可选）</span>
          <input id="mf-eg-desc" class="mf-input" placeholder="例如：覆盖 1~6 章核心定理 + 历年真题错题" value="${escapeHtml(existing?.description ?? '')}" />
        </label>

        <div class="mf-draft-card" style="margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong>拣选考纲知识范围（可自由组合 Dive 教材 / 笔记本 / 具体文档与卡片）</strong>
            <span id="mf-eg-sel-count" class="mf-badge mf-tabular">已勾选 ${selectedSources.size} 项</span>
          </div>

          ${
            dives.length > 0
              ? `<div style="font-size:12px;font-weight:600;margin-bottom:4px;">按 Dive 教材 / 专题勾选：</div>
                 <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
                   ${dives
                     .map(
                       (d) =>
                         `<label style="display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:6px;border:1px solid var(--b3-border-color);font-size:12px;cursor:pointer;">
                           <input type="checkbox" class="mf-eg-src" value="${escapeHtml(d.id)}" ${selectedSources.has(d.id) ? 'checked' : ''} />
                           📚 ${escapeHtml(d.name)}
                         </label>`,
                     )
                     .join('')}
                 </div>`
              : ''
          }

          ${
            notebooks.length > 0
              ? `<div style="font-size:12px;font-weight:600;margin-bottom:4px;">按思源笔记本整本勾选：</div>
                 <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
                   ${notebooks
                     .map(
                       (nb) =>
                         `<label style="display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:6px;border:1px solid var(--b3-border-color);font-size:12px;cursor:pointer;">
                           <input type="checkbox" class="mf-eg-src" value="${escapeHtml(nb.id)}" ${selectedSources.has(nb.id) ? 'checked' : ''} />
                           📓 ${escapeHtml(nb.name)}
                         </label>`,
                     )
                     .join('')}
                 </div>`
              : ''
          }

          <div style="font-size:12px;font-weight:600;margin-bottom:6px;">精细拣选单篇文档 / 摘录 / 闪卡（共 ${allNodes.length} 项）：</div>
          <input id="mf-eg-node-search" class="mf-input" style="width:100%;margin-bottom:8px;" placeholder="输入关键词过滤要拣选的章节、知识点或卡片…" />
          <div id="mf-eg-node-list" style="max-height:190px;overflow-y:auto;border:1px solid var(--b3-border-color);border-radius:7px;padding:6px;background:var(--b3-theme-background);"></div>
        </div>

        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;margin-bottom:14px;cursor:pointer;">
          <input id="mf-eg-apply-now" type="checkbox" checked />
          保存后立即按考试截止日期倒排：自动提权考纲知识，并把排在考后的内容拉回考前窗口
        </label>

        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="mf-eg-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-eg-save" class="mf-btn mf-btn--primary" type="button">${existing ? '保存考试目标' : '创建考试目标并生成冲刺计划'}</button>
        </div>
      </div>
    `,
    width: '720px',
  });

  const el = dialog.element;
  const countEl = el.querySelector('#mf-eg-sel-count') as HTMLSpanElement;
  const listEl = el.querySelector('#mf-eg-node-list') as HTMLDivElement;
  const searchIn = el.querySelector('#mf-eg-node-search') as HTMLInputElement;

  const updateCount = () => {
    countEl.textContent = `已勾选 ${selectedSources.size} 项`;
  };

  el.querySelectorAll<HTMLInputElement>('.mf-eg-src').forEach((chk) => {
    chk.addEventListener('change', () => {
      if (chk.checked) selectedSources.add(chk.value);
      else selectedSources.delete(chk.value);
      updateCount();
    });
  });

  const renderNodesList = () => {
    const kw = searchIn.value.trim().toLowerCase();
    const matched = allNodes.filter((n) => !kw || n.title.toLowerCase().includes(kw) || (n.frontMd ?? '').toLowerCase().includes(kw));
    if (matched.length === 0) {
      listEl.innerHTML = `<div style="padding:10px;font-size:12px;color:var(--b3-theme-on-surface);">无匹配节点</div>`;
      return;
    }
    listEl.innerHTML = matched
      .slice(0, 80)
      .map((n) => {
        const icon = n.kind === 'topic' ? '📄' : n.kind === 'excerpt' ? '✂' : '⚡';
        return `
          <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px;font-size:12px;cursor:pointer;border-bottom:1px solid var(--b3-border-color);">
            <span><input type="checkbox" class="mf-eg-node-chk" value="${escapeHtml(n.blockId)}" ${selectedSources.has(n.blockId) ? 'checked' : ''} /> ${icon} ${escapeHtml(n.title)}</span>
            <span class="mf-tabular" style="color:var(--b3-theme-on-surface);">P${n.effectivePriority}</span>
          </label>`;
      })
      .join('');
    listEl.querySelectorAll<HTMLInputElement>('.mf-eg-node-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (chk.checked) selectedSources.add(chk.value);
        else selectedSources.delete(chk.value);
        updateCount();
      });
    });
  };
  searchIn.addEventListener('input', renderNodesList);
  renderNodesList();

  el.querySelector('#mf-eg-cancel')!.addEventListener('click', () => dialog.destroy());
  el.querySelector('#mf-eg-save')!.addEventListener('click', async () => {
    const name = (el.querySelector('#mf-eg-name') as HTMLInputElement).value.trim();
    const dateStr = (el.querySelector('#mf-eg-date') as HTMLInputElement).value;
    if (!name) {
      showMessage('请填写考试或目标名称', 3000, 'error');
      return;
    }
    if (selectedSources.size === 0) {
      showMessage('请至少勾选一项考纲资料（教材 / 笔记本 / 文档 / 卡片）', 3000, 'error');
      return;
    }
    const examDateMs = new Date(`${dateStr}T09:00:00`).getTime();
    if (!Number.isFinite(examDateMs)) {
      showMessage('请选择有效的考试日期', 3000, 'error');
      return;
    }
    const targetPriority = Number((el.querySelector('#mf-eg-prio') as HTMLSelectElement).value) as PushQueuePriority;
    const targetRetention = Math.max(0.8, Math.min(0.97, Number((el.querySelector('#mf-eg-ret') as HTMLInputElement).value) || 0.94));
    const dailyMinutesBudget = Math.max(10, Number((el.querySelector('#mf-eg-mins') as HTMLInputElement).value) || 45);
    const bufferDaysBeforeExam = Math.max(0, Math.min(7, Number((el.querySelector('#mf-eg-buf') as HTMLInputElement).value) || 2));
    const description = (el.querySelector('#mf-eg-desc') as HTMLInputElement).value.trim();
    const applyNow = (el.querySelector('#mf-eg-apply-now') as HTMLInputElement).checked;

    if (existing) {
      await repo.updateExamGoal(existing.id, {
        name,
        description,
        examDateMs,
        sourceIds: [...selectedSources],
        targetPriority,
        targetRetention,
        dailyMinutesBudget,
        bufferDaysBeforeExam,
      });
      if (applyNow) await repo.applyExamDeadlinePlan(existing.id);
      showMessage(`已更新考试目标「${name}」`);
    } else {
      await repo.createExamGoal({
        name,
        description,
        examDateMs,
        sourceIds: [...selectedSources],
        targetPriority,
        targetRetention,
        dailyMinutesBudget,
        bufferDaysBeforeExam,
        applyDeadlineScheduleNow: applyNow,
      });
      showMessage(`已创建考试目标「${name}」并自动按考期提权倒排！`);
    }

    dialog.destroy();
    options.onSaved();
  });
}

export function renderExamGoalPanel(options: {
  container: HTMLElement;
  repo: MemoFlowRepository;
  onEnterExamSprint: (goalId: string) => void;
  onFocusBlock: (blockId: string) => void;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onMutated: () => void;
}): void {
  const { container, repo } = options;
  const nowMs = Date.now();
  const reports = repo.getExamGoalReports(nowMs);
  const defaultBudget = repo.state.rules.dailyTimeBudgetMinutes ?? 45;
  const triagePreview = repo.previewSmartTimeTriage(defaultBudget, nowMs);

  // Header
  const top = document.createElement('div');
  top.className = 'mf-sched-topbar';
  top.innerHTML = `
    <div>
      <h2 class="mf-card-title" style="margin:0 0 4px;">🎯 考试冲刺目标、限时模考与智能控量顺延</h2>
      <div style="font-size:12px;color:var(--b3-theme-on-surface);">
        拣选备考知识点设定截止日期与高优先级，FSRS-6 实时预测<strong>考试当天留存率 R(t_exam)</strong>，随时进行<strong>限时闭卷模考</strong>验收；时间不够时自动死保考试重点、平滑顺延普通杂项。
      </div>
    </div>
    <button id="mf-eg-new-btn" class="mf-btn mf-btn--primary" type="button">+ 新建考试目标</button>
  `;
  container.appendChild(top);

  top.querySelector('#mf-eg-new-btn')!.addEventListener('click', () => {
    void openExamGoalEditorModal({ repo, onSaved: options.onMutated });
  });

  // 1. Smart Time-Budget Overload Triage Card
  const triageCard = document.createElement('div');
  triageCard.className = 'mf-workload-card';
  triageCard.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
      <div style="flex:1;min-width:260px;">
        <div style="font-weight:650;font-size:14px;margin-bottom:4px;">⚖ 今日时间不够？按「学习价值 / 遗忘风险 / 考试优先级」智能封顶顺延</div>
        <div style="font-size:12px;color:var(--b3-theme-on-surface);line-height:1.55;">
          ${escapeHtml(triagePreview.summary)}
        </div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <span style="font-size:12px;color:var(--b3-theme-on-surface);">今天只有：</span>
        ${[15, 30, 45, 60]
          .map(
            (m) =>
              `<button class="mf-btn ${m === defaultBudget ? 'mf-btn--primary' : ''}" data-triage-min="${m}" style="padding:4px 10px;font-size:12px;" type="button">${m} 分钟</button>`,
          )
          .join('')}
        ${
          repo.state.lastPostponeUndo
            ? `<button id="mf-eg-undo" class="mf-btn mf-btn--danger" style="padding:4px 10px;font-size:12px;" type="button">撤销顺延</button>`
            : ''
        }
      </div>
    </div>
  `;
  container.appendChild(triageCard);

  triageCard.querySelectorAll<HTMLButtonElement>('[data-triage-min]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mins = Number(btn.dataset.triageMin);
      await repo.updateRules({ dailyTimeBudgetMinutes: mins });
      const res = await repo.applySmartTimeTriage(mins);
      showMessage(res.summary, 5000);
      options.onMutated();
    });
  });

  triageCard.querySelector('#mf-eg-undo')?.addEventListener('click', async () => {
    const n = await repo.undoLastPostpone();
    showMessage(`已无损撤销 ${n} 条顺延`);
    options.onMutated();
  });

  // 2. Exam Goals Cards
  if (reports.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mf-draft-card';
    empty.style.cssText = 'text-align:center;padding:34px 20px;';
    empty.innerHTML = `
      <div style="font-size:15px;font-weight:650;margin-bottom:6px;">还没有设定考试冲刺目标</div>
      <div style="font-size:13px;color:var(--b3-theme-on-surface);margin-bottom:14px;">
        点右上角「+ 新建考试目标」，把某次考试需要掌握的教材章节、笔记或闪卡拣选出来，设定截止日期与高优先级，系统就会倒排复习节奏并提供限时模考！
      </div>
      <button id="mf-eg-empty-new" class="mf-btn mf-btn--primary" type="button">+ 立即创建第一个考试目标</button>
    `;
    empty.querySelector('#mf-eg-empty-new')!.addEventListener('click', () => {
      void openExamGoalEditorModal({ repo, onSaved: options.onMutated });
    });
    container.appendChild(empty);
    return;
  }

  for (const rep of reports) {
    const g = rep.goal;
    const examDateStr = toDateInputVal(g.examDateMs);
    const predRetStr =
      rep.predictedExamDayRetention !== null ? `${Math.round(rep.predictedExamDayRetention * 100)}%` : '暂无闪卡';
    const statusCls =
      rep.status === 'behind' ? 'mf-badge--abs' : rep.status === 'completed' ? '' : '';

    const card = document.createElement('div');
    card.className = 'mf-draft-card';
    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px;">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong style="font-size:16px;">🎯 ${escapeHtml(g.name)}</strong>
            <span class="mf-badge ${rep.daysLeft <= 3 ? 'mf-badge--abs' : ''}">距考试 ${rep.daysLeft} 天（${examDateStr}）</span>
            <span class="mf-badge">优先级 P${rep.daysLeft <= 3 ? 0 : g.targetPriority}</span>
            <span class="mf-badge ${statusCls}">${escapeHtml(rep.statusLabel)}</span>
          </div>
          ${g.description ? `<div style="font-size:12px;color:var(--b3-theme-on-surface);margin-top:4px;">${escapeHtml(g.description)}</div>` : ''}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="mf-btn mf-btn--primary mf-eg-sprint" type="button">🎯 进入冲刺流 (${rep.dueTodayCount})</button>
          <button class="mf-btn mf-eg-mock" type="button">⏱ 限时模考</button>
          <button class="mf-btn mf-eg-plan" type="button">📅 按考期倒排提权</button>
          <button class="mf-btn mf-eg-edit" type="button">✏ 改考纲</button>
          <button class="mf-btn mf-btn--danger mf-eg-del" type="button">删除</button>
        </div>
      </div>

      <div class="mf-progress-track" style="height:8px;margin-bottom:12px;">
        <div class="mf-progress-fill" style="width:${rep.readinessPct}%;"></div>
      </div>

      <div class="mf-kpi-grid" style="margin-bottom:10px;">
        <div class="mf-kpi-card">
          <div class="mf-kpi-label">综合备考就绪度</div>
          <div class="mf-kpi-val mf-tabular">${rep.readinessPct}%</div>
          <div class="mf-kpi-sub">考纲共 ${rep.totalNodes} 项（顽固卡 ${rep.leechCount}）</div>
        </div>
        <div class="mf-kpi-card">
          <div class="mf-kpi-label">考试当天预测留存率 R(考日)</div>
          <div class="mf-kpi-val mf-tabular">${predRetStr}</div>
          <div class="mf-kpi-sub">目标 ${Math.round(g.targetRetention * 100)}% · 共 ${rep.cardsTotal} 张闪卡</div>
        </div>
        <div class="mf-kpi-card">
          <div class="mf-kpi-label">阅读材料覆盖进度</div>
          <div class="mf-kpi-val mf-tabular">${rep.readingCovered}/${rep.readingTotal}</div>
          <div class="mf-kpi-sub">${Math.round(rep.readingCoverageRatio * 100)}% 已首轮推进或消化</div>
        </div>
        <div class="mf-kpi-card">
          <div class="mf-kpi-label">按期完成所需每日节奏</div>
          <div class="mf-kpi-val mf-tabular">≈ ${rep.estimatedDailyMinutes} 分钟/天</div>
          <div class="mf-kpi-sub">读 ${rep.requiredDailyReading} 篇 + 刷 ${rep.requiredDailyCards} 卡（有效 ${rep.effectiveStudyDays} 天）</div>
        </div>
      </div>

      ${
        g.mockSessions.length > 0
          ? `<div style="border-top:1px solid var(--b3-border-color);padding-top:10px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
              <div style="font-size:12px;">
                <strong>历次模考记录：</strong>
                ${g.mockSessions
                  .slice(-6)
                  .map(
                    (s, idx) =>
                      `<span class="mf-rate-pill ${s.scorePct >= 80 ? 'mf-rate-pill--good' : s.scorePct >= 60 ? 'mf-rate-pill--hard' : 'mf-rate-pill--again'}" style="margin-right:4px;">#${idx + 1} ${s.scorePct}% (${Math.round(s.elapsedSec / 60)}m)</span>`,
                  )
                  .join('')}
              </div>
              <button class="mf-btn mf-eg-mock-weak" style="padding:3px 9px;font-size:12px;" type="button">只测薄弱与错题</button>
            </div>`
          : ''
      }
    `;

    card.querySelector('.mf-eg-sprint')!.addEventListener('click', () => options.onEnterExamSprint(g.id));
    card.querySelector('.mf-eg-mock')!.addEventListener('click', () =>
      openMockExamModal({
        repo,
        goal: g,
        onFocusBlock: options.onFocusBlock,
        onOpenBlockInSiYuan: options.onOpenBlockInSiYuan,
        onFinished: options.onMutated,
      }),
    );
    card.querySelector('.mf-eg-mock-weak')?.addEventListener('click', () =>
      openMockExamModal({
        repo,
        goal: g,
        initialStrategy: 'wrong-only',
        onFocusBlock: options.onFocusBlock,
        onOpenBlockInSiYuan: options.onOpenBlockInSiYuan,
        onFinished: options.onMutated,
      }),
    );
    card.querySelector('.mf-eg-plan')!.addEventListener('click', async () => {
      const plan = await repo.applyExamDeadlinePlan(g.id);
      showMessage(`已按考期倒排：提权 ${plan.elevatedCount} 项，并将 ${plan.pulledForwardCount} 项从考后拉回考前窗口！`);
      options.onMutated();
    });
    card.querySelector('.mf-eg-edit')!.addEventListener('click', () => {
      void openExamGoalEditorModal({ repo, existing: g, onSaved: options.onMutated });
    });
    card.querySelector('.mf-eg-del')!.addEventListener('click', async () => {
      await repo.deleteExamGoal(g.id);
      showMessage(`已删除考试目标「${g.name}」（原笔记与卡片完整保留）`);
      options.onMutated();
    });

    container.appendChild(card);
  }
}
