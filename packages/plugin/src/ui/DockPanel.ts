import { showMessage } from 'siyuan';
import {
  formatIntervalShort,
  PUSH_QUEUE_PRIORITIES,
  scheduleReadingAdvance,
  type IrNodeRecord,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openDeleteNodesDialog } from './DeleteConfirmModal.js';
import { openQuickCardReviewDialog } from './QuickCardReviewModal.js';
import { escapeHtml, splitDisplayTitle } from './render-helpers.js';

export interface DockPanelCallbacks {
  getActiveDocId: () => string | null;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onOpenPdfInSiYuan: (pdfAssetPath: string, page?: number) => void;
  onOpenNextNatively: (excludeBlockId?: string) => void;
  onEnrollActiveDoc: () => Promise<void>;
  onSplitActiveDoc: () => void;
  onExtractSelection: () => Promise<void>;
  onSelectionToCard: () => void;
  onOpenAiExplain: (blockId?: string | null) => void;
  onOpenPdfAnnotations: (blockId: string, pdfAsset?: string | null) => void;
  onOpenFlow: (opts?: { diveId?: string | null; view?: 'flow' | 'queue' | 'tree' | 'exams' | 'drafts' | 'dives' | 'automation' }) => void;
  onOpenPdfAutoImport: () => void;
  onOpenExternalImport: () => void;
  onCaptureCurrentBlock: () => Promise<void>;
  onStateChanged: () => void;
}

export class DockPanelController {
  private focusTimerId: number | null = null;
  private focusRemainingSec = 25 * 60;
  private focusRunning = false;

  constructor(
    private readonly container: HTMLElement,
    private readonly repo: MemoFlowRepository,
    private readonly callbacks: DockPanelCallbacks,
  ) {}

  public destroy(): void {
    if (this.focusTimerId !== null) {
      window.clearInterval(this.focusTimerId);
      this.focusTimerId = null;
    }
  }

  public async render(): Promise<void> {
    await this.repo.load();
    const flow = this.repo.getUnifiedFlow({ mode: 'recommended' });
    const overview = this.repo.getScheduleOverview({ mode: 'recommended' });
    const hm = this.repo.getHeatmap(98);
    const analytics = this.repo.getRetentionAnalytics(30);
    const examReports = this.repo.getExamGoalReports();
    const drillCount = this.repo.getFinalDrillNodes().length;
    const anchor = this.repo.activeAnchor;

    const activeDocId = this.callbacks.getActiveDocId();
    const activeNode: IrNodeRecord | null = activeDocId ? (this.repo.state.nodes[activeDocId] ?? null) : null;
    const isUnlimitedToday = Boolean(
      this.repo.state.todayExtraStudy?.unlimited &&
        this.repo.state.todayExtraStudy.studyDayKey === hm.todayKey,
    );

    const mm = String(Math.floor(this.focusRemainingSec / 60)).padStart(2, '0');
    const ss = String(this.focusRemainingSec % 60).padStart(2, '0');
    const retStr = analytics.trueRetention !== null ? `${Math.round(analytics.trueRetention * 100)}%` : '--';

    // Build Native SiYuan Active Document Controller HTML
    let activeCardHtml = '';
    if (activeNode && activeNode.lifecycle === 'active') {
      const disp = splitDisplayTitle(activeNode.title);
      const isRead = activeNode.kind === 'topic' || activeNode.kind === 'excerpt';
      const isSeq = this.repo.isSequentialBookNode(activeNode);
      const bookProg = isSeq ? this.repo.getBookProgress(activeNode) : null;
      const nextAdv = isRead && !isSeq ? scheduleReadingAdvance(activeNode, Date.now(), this.repo.state.rules) : null;
      const pdfAsset = activeNode.sourceAnchor?.pdfAsset ?? null;
      const expCount = this.repo.getExplanationsForNode(activeNode.blockId, activeNode.rootDocId).length;
      activeCardHtml = `
        <div class="mf-dock-section">
          <div class="mf-dock-title">
            <span>${isSeq && bookProg ? `📖 顺序通读 · 第 ${bookProg.currentPosition}/${bookProg.totalChapters} 节` : isSeq ? '📖 顺序通读（读完不重复）' : '📖 当前思源原生阅读'}</span>
            <select id="mf-dn-prio" class="mf-select" style="padding:1px 5px;font-size:11px;" title="修改优先级">
              ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${activeNode.effectivePriority === p ? 'selected' : ''}>P${p}</option>`).join('')}
            </select>
          </div>
          <div style="font-weight:650;font-size:13px;line-height:1.35;margin-bottom:4px;">${escapeHtml(disp.primary)}</div>
          ${disp.secondary ? `<div style="font-size:11px;color:var(--b3-theme-on-surface);margin-bottom:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(disp.secondary)}</div>` : ''}
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:6px;">
            ${
              isSeq
                ? `<button id="mf-dn-adv" class="mf-btn mf-btn--primary" style="flex:1;justify-content:center;padding:5px 8px;font-size:12px;" title="标记本节读完（不再反复推送），直接解锁并打开下一节" type="button">✅ 读完本节 → 下一节</button>`
                : isRead && nextAdv
                  ? `<button id="mf-dn-adv" class="mf-btn mf-btn--primary" style="flex:1;justify-content:center;padding:5px 8px;font-size:12px;" type="button">✅ 推进并下一篇 (${formatIntervalShort(nextAdv.intervalMs)})</button>`
                  : `<button id="mf-dn-review-card" class="mf-btn mf-btn--primary" style="flex:1;justify-content:center;padding:5px 8px;font-size:12px;" type="button">⚡ 立刻复习此卡</button>`
            }
            <button id="mf-dn-skip" class="mf-btn" style="padding:5px 8px;font-size:12px;" title="${isSeq ? '跳过本节，直接前往下一节' : '今天跳过，自动把后续顺延往前补位'}" type="button">⏭ 跳过</button>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:5px;">
            <button id="mf-dn-aiexp" class="mf-btn" style="flex:1;justify-content:center;padding:4px 7px;font-size:11px;" title="让 AI 详细精讲本页，划选不懂部分一键制卡" type="button">🤖 AI 精讲${expCount > 0 ? ` (${expCount})` : ''}</button>
            <button id="mf-dn-selcard" class="mf-btn" style="flex:1;justify-content:center;padding:4px 7px;font-size:11px;" title="把当前在思源里划选的不懂部分直接存为闪卡" type="button">⚡ 选区转卡</button>
          </div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;">
            ${pdfAsset ? `<button id="mf-dn-pdf" class="mf-btn" style="padding:3px 7px;font-size:11px;" type="button">📄 原生PDF</button><button id="mf-dn-pdfanno" class="mf-btn" style="padding:3px 7px;font-size:11px;" title="一键导入思源原生 PDF 标注" type="button">📌 标注</button>` : ''}
            <button id="mf-dn-extract" class="mf-btn" style="padding:3px 7px;font-size:11px;" type="button">✂ 摘录选区</button>
            ${isSeq ? `<button id="mf-dn-reread" class="mf-btn" style="padding:3px 7px;font-size:11px;" title="仅当这节很难，想几天后再重读整节时点击" type="button">🔁 重读</button>` : `<button id="mf-dn-dismiss" class="mf-btn" style="padding:3px 7px;font-size:11px;" type="button">✔ 消化</button>`}
            <button id="mf-dn-del" class="mf-btn mf-btn--danger" style="padding:3px 7px;font-size:11px;" type="button">🗑</button>
          </div>
        </div>
      `;
    } else if (activeDocId) {
      activeCardHtml = `
        <div class="mf-dock-section">
          <div class="mf-dock-title"><span>📖 原生思源文档</span></div>
          <div style="display:flex;gap:6px;margin-bottom:5px;">
            <button id="mf-dn-enroll" class="mf-btn mf-btn--primary" style="flex:1;justify-content:center;font-size:12px;" type="button">➕ 加入渐进队列</button>
            <button id="mf-dn-split" class="mf-btn" style="font-size:12px;" type="button">✂ 拆节</button>
          </div>
          <div style="display:flex;gap:6px;">
            <button id="mf-dn-aiexp" class="mf-btn" style="flex:1;justify-content:center;font-size:11px;padding:4px 6px;" type="button">🤖 AI 深度精讲</button>
            <button id="mf-dn-selcard" class="mf-btn" style="flex:1;justify-content:center;font-size:11px;padding:4px 6px;" type="button">⚡ 选区转卡</button>
          </div>
        </div>
      `;
    }

    this.container.innerHTML = `
      <div class="mf-dock">
        ${activeCardHtml}

        <div class="mf-dock-section">
          <div class="mf-dock-title">
            <span>今日推送 · 点击直接在思源阅读</span>
            <span class="mf-tabular">~${flow.estimatedMinutes}m · 留存 ${retStr}</span>
          </div>
          <div class="mf-metrics-row mf-tabular">
            <div class="mf-metric">
              <strong>${flow.stats.readingDue}</strong>
              <span>待读切片</span>
            </div>
            <div class="mf-metric">
              <strong>${flow.stats.fsrsDue}</strong>
              <span>到期闪卡</span>
            </div>
            <div class="mf-metric">
              <strong>${overview.upcoming.length}</strong>
              <span>后续排程</span>
            </div>
          </div>
          ${
            examReports.length > 0
              ? `<div style="margin-bottom:6px;padding:5px 8px;border-radius:7px;background:var(--mf-accent-tint);border:1px solid var(--mf-accent);font-size:12px;">
                  <strong>🎯 ${escapeHtml(examReports[0]!.goal.name)}</strong> · 剩 <strong>${examReports[0]!.daysLeft}</strong> 天 · 就绪 <strong>${examReports[0]!.readinessPct}%</strong>
                </div>`
              : ''
          }
          ${
            analytics.leechCount > 0 || drillCount > 0
              ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;">
                  ${analytics.leechCount > 0 ? `<span class="mf-badge mf-badge--abs">顽固卡 ${analytics.leechCount}</span>` : ''}
                  ${drillCount > 0 ? `<span class="mf-badge">错题回炉 ${drillCount}</span>` : ''}
                </div>`
              : ''
          }

          <div class="mf-dock-q-list" id="mf-dock-q-list">
            ${
              flow.queue.length === 0
                ? `<div style="padding:10px 6px;font-size:12px;color:var(--b3-theme-on-surface);text-align:center;">今日队列已清空（后续还有 ${overview.upcoming.length} 项），想多读可点下方提前拉取！</div>`
                : flow.queue
                    .slice(0, 25)
                    .map((q, i) => {
                      const d = splitDisplayTitle(q.node.title);
                      const hasPdf = Boolean(q.node.sourceAnchor?.pdfAsset);
                      const isCur = activeDocId === q.blockId;
                      return `
                        <div class="mf-dock-q-item ${isCur ? 'is-current' : ''}" data-dq-id="${escapeHtml(q.blockId)}" data-dq-stream="${q.stream}">
                          <span class="mf-tabular" style="font-size:11px;font-weight:700;color:var(--mf-accent-ink);min-width:20px;">#${i + 1}</span>
                          <div style="flex:1;min-width:0;">
                            <div style="font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(q.node.title)}">${escapeHtml(d.primary)}</div>
                            <div style="font-size:10px;color:var(--b3-theme-on-surface);">${q.stream === 'reading' ? '读' : '⚡卡'} · P${q.node.effectivePriority}${q.examTag ? ` · 🎯${escapeHtml(q.examTag.goalName.slice(0, 6))}` : ''}</div>
                          </div>
                          ${hasPdf ? `<button class="mf-dock-mini-btn" data-dq-pdf="${escapeHtml(q.node.sourceAnchor!.pdfAsset!)}" data-dq-pg="${q.node.sourceAnchor?.pdfPage ?? 1}" title="直接在思源原生 PDF 打开" type="button">📄</button>` : ''}
                          <button class="mf-dock-mini-btn mf-dock-mini-btn--del" data-dq-del="${escapeHtml(q.blockId)}" title="删除/移出" type="button">×</button>
                        </div>`;
                    })
                    .join('')
            }
          </div>

          <div style="display:flex;gap:5px;margin-top:6px;margin-bottom:8px;">
            <button id="mf-dock-pull3" class="mf-btn" style="flex:1;justify-content:center;padding:4px 6px;font-size:11px;" title="按章节顺序提前拉取后续 3 项到今天读" type="button">⏩ 提前多读 +3</button>
            <button id="mf-dock-unlimited" class="mf-btn ${isUnlimitedToday ? 'mf-btn--primary' : ''}" style="padding:4px 7px;font-size:11px;" title="打破每日数量限制，今天想读多少读多少（明天自动恢复）" type="button">${isUnlimitedToday ? '🔥 不限量' : '🔥 不限量'}</button>
            <button id="mf-dock-fix-order" class="mf-btn" style="padding:4px 7px;font-size:11px;" title="强制按教材 01→02→03 章节顺序校准排程" type="button">🔢 校序</button>
          </div>

          <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:4px;margin-bottom:6px;">
            <button id="mf-dock-exams" class="mf-btn" style="justify-content:center;padding:4px 2px;font-size:11px;" type="button">🎯考试</button>
            <button id="mf-dock-queue" class="mf-btn" style="justify-content:center;padding:4px 2px;font-size:11px;" type="button">排程</button>
            <button id="mf-dock-tree" class="mf-btn" style="justify-content:center;padding:4px 2px;font-size:11px;" type="button">知识树</button>
            <button id="mf-dock-open" class="mf-btn" style="justify-content:center;padding:4px 2px;font-size:11px;" type="button">工作台</button>
          </div>
          <div style="display:flex;gap:6px;">
            <button id="mf-dock-pdf-auto" class="mf-btn" style="flex:1;justify-content:center;font-size:11px;padding:4px 6px;" type="button">大 PDF 拆章</button>
            <button id="mf-dock-ext-import" class="mf-btn" style="flex:1;justify-content:center;font-size:11px;padding:4px 6px;" type="button">EPUB/Anki</button>
          </div>
        </div>

        <div class="mf-dock-section">
          <div class="mf-dock-title">
            <span>洛谷 04:00 打卡热力图</span>
            <span class="mf-tabular" style="color:var(--mf-accent-ink);">${hm.todayScore}/${hm.dailyTarget} · 连击 ${hm.currentStreak}天</span>
          </div>
          <div class="mf-heatmap-grid">
            ${hm.days
              .map(
                (d) =>
                  `<div class="mf-hm-cell mf-hm-l${d.level}" title="${d.dayKey}: ${d.score} 分（${d.eventsCount} 次学习）"></div>`,
              )
              .join('')}
          </div>
        </div>

        <div class="mf-dock-section">
          <div class="mf-dock-title">
            <span>专注计时（计入打卡分）</span>
            <strong class="mf-tabular" id="mf-focus-clock">${mm}:${ss}</strong>
          </div>
          <div style="display:flex;gap:6px;">
            <button id="mf-focus-toggle" class="mf-btn" style="flex:1;justify-content:center;" type="button">
              ${this.focusRunning ? '暂停计时' : '开始 25m 专注'}
            </button>
            <button id="mf-focus-record" class="mf-btn" type="button">结算</button>
          </div>
        </div>

        <div>
          <div class="mf-dock-title">
            <span>Antigravity 免截图伴读</span>
            <label style="font-size:11px;font-weight:500;display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
              <input id="mf-dock-autotrack" type="checkbox" ${this.repo.state.automation.autoTrackAnchor ? 'checked' : ''} />
              自动跟随
            </label>
          </div>
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:8px;">
            ${
              anchor
                ? `已同步：<strong>${escapeHtml(anchor.title)}</strong>（${anchor.assetImages.length} 张插图/裁图）`
                : '开启「自动跟随」后，在思源看书时无需点击，光标与截图自动实时同步给 AI。'
            }
          </div>
          <div style="display:flex;gap:6px;">
            <button id="mf-dock-anchor" class="mf-btn" style="flex:1;justify-content:center;" type="button">立即同步当前块</button>
            <button id="mf-dock-auto-cfg" class="mf-btn" type="button">自动化</button>
          </div>
        </div>
      </div>
    `;

    // Bind Active Native SiYuan Document actions
    if (activeNode && activeNode.lifecycle === 'active') {
      this.container.querySelector<HTMLSelectElement>('#mf-dn-prio')?.addEventListener('change', async (e) => {
        const p = Number((e.target as HTMLSelectElement).value) as PushQueuePriority;
        await this.repo.setNodePriority(activeNode.blockId, p);
        showMessage(`已设为 P${p}`);
        this.callbacks.onStateChanged();
      });
      this.container.querySelector('#mf-dn-adv')?.addEventListener('click', async () => {
        if (this.repo.isSequentialBookNode(activeNode)) {
          const res = await this.repo.completeSequentialChapterAndAdvanceNext(activeNode.blockId);
          showMessage(
            res.nextChapter
              ? `✅ 本节已读完（不再重复推原书）→ 下一节：${splitDisplayTitle(res.nextChapter.title).primary}`
              : '🎉 恭喜！本书所有章节已全部顺序读完！',
          );
          this.callbacks.onStateChanged();
          if (res.nextChapter) {
            this.callbacks.onOpenBlockInSiYuan(res.nextChapter.blockId);
          } else {
            this.callbacks.onOpenNextNatively(activeNode.blockId);
          }
          return;
        }
        const updated = await this.repo.advanceReading(activeNode.blockId);
        showMessage(`已推进！下次 ${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后重逢`);
        this.callbacks.onStateChanged();
        this.callbacks.onOpenNextNatively(activeNode.blockId);
      });
      this.container.querySelector('#mf-dn-reread')?.addEventListener('click', async () => {
        const updated = await this.repo.advanceReading(activeNode.blockId);
        showMessage(`已安排稍后重读本节（${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后）`);
        this.callbacks.onStateChanged();
        this.callbacks.onOpenNextNatively(activeNode.blockId);
      });
      this.container.querySelector('#mf-dn-review-card')?.addEventListener('click', () => {
        openQuickCardReviewDialog({
          repo: this.repo,
          node: activeNode,
          onOpenBlockInSiYuan: this.callbacks.onOpenBlockInSiYuan,
          onRatedAndContinue: () => this.callbacks.onOpenNextNatively(activeNode.blockId),
          onMutated: () => this.callbacks.onStateChanged(),
        });
      });
      this.container.querySelector('#mf-dn-skip')?.addEventListener('click', async () => {
        const isSeq = this.repo.isSequentialBookNode(activeNode);
        const res = await this.repo.skipNodeAndPullNext(activeNode.blockId);
        showMessage(
          res.pulledNode
            ? isSeq
              ? `已跳过此节 → 下一节：${splitDisplayTitle(res.pulledNode.title).primary}`
              : `已跳过今天，并提前补位：${splitDisplayTitle(res.pulledNode.title).primary}`
            : isSeq
              ? '已跳过此节（本书已到最后一节）'
              : '已跳过今天（+1 天，可撤销）',
        );
        this.callbacks.onStateChanged();
        if (res.pulledNode && (res.pulledNode.kind === 'topic' || res.pulledNode.kind === 'excerpt')) {
          this.callbacks.onOpenBlockInSiYuan(res.pulledNode.blockId);
        } else {
          this.callbacks.onOpenNextNatively(activeNode.blockId);
        }
      });
      this.container.querySelector('#mf-dn-pdf')?.addEventListener('click', () => {
        if (activeNode.sourceAnchor?.pdfAsset) {
          this.callbacks.onOpenPdfInSiYuan(activeNode.sourceAnchor.pdfAsset, activeNode.sourceAnchor.pdfPage ?? 1);
        }
      });
      this.container.querySelector('#mf-dn-pdfanno')?.addEventListener('click', () => {
        this.callbacks.onOpenPdfAnnotations(activeNode.blockId, activeNode.sourceAnchor?.pdfAsset ?? null);
      });
      this.container.querySelector('#mf-dn-aiexp')?.addEventListener('click', () => this.callbacks.onOpenAiExplain(activeNode.blockId));
      this.container.querySelector('#mf-dn-selcard')?.addEventListener('click', () => this.callbacks.onSelectionToCard());
      this.container.querySelector('#mf-dn-extract')?.addEventListener('click', () => void this.callbacks.onExtractSelection());
      this.container.querySelector('#mf-dn-dismiss')?.addEventListener('click', async () => {
        await this.repo.dismissNode(activeNode.blockId);
        showMessage('已标记消化退出队列');
        this.callbacks.onStateChanged();
        this.callbacks.onOpenNextNatively(activeNode.blockId);
      });
      this.container.querySelector('#mf-dn-del')?.addEventListener('click', () => {
        openDeleteNodesDialog({
          repo: this.repo,
          blockIds: [activeNode.blockId],
          label: splitDisplayTitle(activeNode.title).primary,
          onDeleted: () => this.callbacks.onStateChanged(),
        });
      });
    } else if (activeDocId) {
      this.container.querySelector('#mf-dn-enroll')?.addEventListener('click', () => void this.callbacks.onEnrollActiveDoc());
      this.container.querySelector('#mf-dn-split')?.addEventListener('click', () => this.callbacks.onSplitActiveDoc());
      this.container.querySelector('#mf-dn-aiexp')?.addEventListener('click', () => this.callbacks.onOpenAiExplain(activeDocId));
      this.container.querySelector('#mf-dn-selcard')?.addEventListener('click', () => this.callbacks.onSelectionToCard());
    }

    // Bind clickable queue items -> DIRECT native SiYuan reading (or quick card popup!)
    this.container.querySelectorAll<HTMLElement>('[data-dq-id]').forEach((rowEl) => {
      rowEl.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        const id = rowEl.dataset.dqId!;
        const stream = rowEl.dataset.dqStream;
        const node = this.repo.state.nodes[id];
        if (!node) return;
        if (stream === 'reading') {
          this.callbacks.onOpenBlockInSiYuan(id);
        } else {
          openQuickCardReviewDialog({
            repo: this.repo,
            node,
            onOpenBlockInSiYuan: this.callbacks.onOpenBlockInSiYuan,
            onRatedAndContinue: () => this.callbacks.onOpenNextNatively(id),
            onMutated: () => this.callbacks.onStateChanged(),
          });
        }
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-dq-pdf]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onOpenPdfInSiYuan(btn.dataset.dqPdf!, Number(btn.dataset.dqPg) || 1);
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-dq-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.dqDel!;
        const node = this.repo.state.nodes[id];
        openDeleteNodesDialog({
          repo: this.repo,
          blockIds: [id],
          label: node ? splitDisplayTitle(node.title).primary : id,
          onDeleted: () => this.callbacks.onStateChanged(),
        });
      });
    });

    this.container.querySelector('#mf-dock-pull3')!.addEventListener('click', async () => {
      const pulled = await this.repo.pullUpcomingToToday(3);
      if (pulled.length === 0) {
        showMessage('后续排程中暂无更多可提前拉取的项');
        return;
      }
      showMessage(`已提前拉取 ${pulled.length} 项到今天学习！`);
      this.callbacks.onStateChanged();
      const first = pulled[0]!;
      if (first.kind === 'topic' || first.kind === 'excerpt') {
        this.callbacks.onOpenBlockInSiYuan(first.blockId);
      }
    });

    this.container.querySelector('#mf-dock-unlimited')!.addEventListener('click', async () => {
      const next = !isUnlimitedToday;
      await this.repo.addTodayExtraStudyBudget({ unlimited: next });
      showMessage(next ? '已开启「今日不限量畅学」（明天 04:00 自动恢复日常预算）' : '已恢复今日正常预算');
      this.callbacks.onStateChanged();
    });

    this.container.querySelector('#mf-dock-fix-order')?.addEventListener('click', async () => {
      const fixed = await this.repo.repairBookSequenceOrder();
      showMessage(fixed > 0 ? `已按书本章节顺序校准 ${fixed} 个小节的排程！` : '当前所有教材章节顺序已完全正确');
      this.callbacks.onStateChanged();
    });

    this.container.querySelector('#mf-dock-open')!.addEventListener('click', () => this.callbacks.onOpenFlow({ view: 'flow' }));
    this.container.querySelector('#mf-dock-exams')!.addEventListener('click', () => this.callbacks.onOpenFlow({ view: 'exams' }));
    this.container.querySelector('#mf-dock-queue')!.addEventListener('click', () => this.callbacks.onOpenFlow({ view: 'queue' }));
    this.container.querySelector('#mf-dock-tree')!.addEventListener('click', () => this.callbacks.onOpenFlow({ view: 'tree' }));
    this.container.querySelector('#mf-dock-pdf-auto')!.addEventListener('click', () => this.callbacks.onOpenPdfAutoImport());
    this.container.querySelector('#mf-dock-ext-import')!.addEventListener('click', () => this.callbacks.onOpenExternalImport());
    this.container.querySelector('#mf-dock-anchor')!.addEventListener('click', () => void this.callbacks.onCaptureCurrentBlock());
    this.container.querySelector('#mf-dock-auto-cfg')!.addEventListener('click', () => this.callbacks.onOpenFlow({ view: 'automation' }));
    this.container.querySelector('#mf-dock-autotrack')!.addEventListener('change', async (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      await this.repo.updateAutomation({ autoTrackAnchor: checked });
      showMessage(checked ? '已开启 AI 伴读自动跟随（看书免点捕获）' : '已暂停 AI 伴读自动跟随');
    });

    this.container.querySelector('#mf-focus-toggle')!.addEventListener('click', () => {
      if (this.focusRunning) {
        if (this.focusTimerId !== null) window.clearInterval(this.focusTimerId);
        this.focusTimerId = null;
        this.focusRunning = false;
      } else {
        this.focusRunning = true;
        this.focusTimerId = window.setInterval(() => {
          this.focusRemainingSec = Math.max(0, this.focusRemainingSec - 1);
          const clock = this.container.querySelector('#mf-focus-clock');
          if (clock) {
            const m = String(Math.floor(this.focusRemainingSec / 60)).padStart(2, '0');
            const s = String(this.focusRemainingSec % 60).padStart(2, '0');
            clock.textContent = `${m}:${s}`;
          }
          if (this.focusRemainingSec === 0) {
            if (this.focusTimerId !== null) window.clearInterval(this.focusTimerId);
            this.focusTimerId = null;
            this.focusRunning = false;
            this.focusRemainingSec = 25 * 60;
            void this.repo.recordFocusChunk(25 * 60).then((sc) => {
              showMessage(`完成 25 分钟专注！获得 +${sc} 洛谷打卡分`);
              void this.render();
            });
          }
        }, 1000);
      }
      void this.render();
    });

    this.container.querySelector('#mf-focus-record')!.addEventListener('click', async () => {
      const elapsed = 25 * 60 - this.focusRemainingSec;
      if (elapsed < 60) {
        showMessage('至少专注 1 分钟后再结算打卡分');
        return;
      }
      if (this.focusTimerId !== null) window.clearInterval(this.focusTimerId);
      this.focusTimerId = null;
      this.focusRunning = false;
      this.focusRemainingSec = 25 * 60;
      const sc = await this.repo.recordFocusChunk(elapsed);
      showMessage(`已结算 ${Math.round(elapsed / 60)} 分钟专注，获得 +${sc} 打卡分`);
      await this.render();
    });
  }
}
