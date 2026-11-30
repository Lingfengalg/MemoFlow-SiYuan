import { showMessage } from 'siyuan';
import type { MemoFlowRepository } from '../repository.js';
import { escapeHtml } from './render-helpers.js';

export interface DockPanelCallbacks {
  onOpenFlow: (opts?: { diveId?: string | null; view?: 'flow' | 'queue' | 'tree' | 'exams' | 'drafts' | 'dives' | 'automation' }) => void;
  onOpenPdfAutoImport: () => void;
  onOpenExternalImport: () => void;
  onCaptureCurrentBlock: () => Promise<void>;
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
    const hm = this.repo.getHeatmap(98);
    const analytics = this.repo.getRetentionAnalytics(30);
    const examReports = this.repo.getExamGoalReports();
    const drillCount = this.repo.getFinalDrillNodes().length;
    const anchor = this.repo.activeAnchor;

    const mm = String(Math.floor(this.focusRemainingSec / 60)).padStart(2, '0');
    const ss = String(this.focusRemainingSec % 60).padStart(2, '0');
    const retStr = analytics.trueRetention !== null ? `${Math.round(analytics.trueRetention * 100)}%` : '--';

    this.container.innerHTML = `
      <div class="mf-dock">
        <div class="mf-dock-section">
          <div class="mf-dock-title">
            <span>今日渐进流</span>
            <span class="mf-tabular">P0: ${flow.stats.absolutePriorityDue} · 留存 ${retStr}</span>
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
              <strong>${flow.stats.draftsCount}</strong>
              <span>AI 草稿</span>
            </div>
          </div>
          ${
            analytics.leechCount > 0 || drillCount > 0
              ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
                  ${analytics.leechCount > 0 ? `<span class="mf-badge mf-badge--abs">顽固卡 ${analytics.leechCount}</span>` : ''}
                  ${drillCount > 0 ? `<span class="mf-badge">错题回炉 ${drillCount}</span>` : ''}
                </div>`
              : ''
          }
          ${
            examReports.length > 0
              ? `<div style="margin-bottom:8px;padding:6px 8px;border-radius:7px;background:var(--mf-accent-tint);border:1px solid var(--mf-accent);font-size:12px;">
                  <strong>🎯 ${escapeHtml(examReports[0]!.goal.name)}</strong> · 剩 <strong>${examReports[0]!.daysLeft}</strong> 天 · 就绪 <strong>${examReports[0]!.readinessPct}%</strong>
                </div>`
              : ''
          }
          <div style="display:flex;gap:6px;margin-bottom:6px;">
            <button id="mf-dock-open" class="mf-btn mf-btn--primary" style="flex:1;justify-content:center;" type="button">工作台</button>
            <button id="mf-dock-exams" class="mf-btn" type="button">🎯考试</button>
            <button id="mf-dock-queue" class="mf-btn" type="button">排程</button>
            <button id="mf-dock-tree" class="mf-btn" type="button">树</button>
          </div>
          ${
            flow.queue.length > 0
              ? `<div style="margin-bottom:8px;padding:6px 8px;border-radius:7px;background:var(--b3-theme-surface);border:1px solid var(--b3-border-color);font-size:12px;">
                  <div style="font-weight:600;margin-bottom:4px;color:var(--b3-theme-on-surface);">接下来推送顺序：</div>
                  ${flow.queue
                    .slice(0, 3)
                    .map(
                      (q, i) =>
                        `<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:2px 0;"><strong>#${i + 1}</strong> [${q.stream === 'reading' ? '读' : '卡'} P${q.node.effectivePriority}] ${escapeHtml(q.node.title)}</div>`,
                    )
                    .join('')}
                </div>`
              : ''
          }
          <div style="display:flex;gap:6px;">
            <button id="mf-dock-pdf-auto" class="mf-btn" style="flex:1;justify-content:center;font-size:12px;" type="button">大 PDF 拆章</button>
            <button id="mf-dock-ext-import" class="mf-btn" style="flex:1;justify-content:center;font-size:12px;" type="button">EPUB/Anki</button>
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
