import { Dialog, Protyle, showMessage, type App } from 'siyuan';
import {
  formatIntervalShort,
  getReadingIntervalGrowthFactor,
  inspectElementMetrics,
  isLeechNode,
  previewFsrsIntervals,
  PUSH_QUEUE_PRIORITIES,
  scheduleReadingAdvance,
  wrapSelectionAsTextCloze,
  type FsrsRatingValue,
  type IrNodeRecord,
  type PushQueuePriority,
  type ReviewSessionMode,
  type UnifiedQueueEntry,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openAiExplanationModal } from './AiExplanationModal.js';
import { openFormulaClozeModal, openImageClozeModal } from './ClozeModal.js';
import { openDeleteDiveDialog, openDeleteNodesDialog } from './DeleteConfirmModal.js';
import { openElementInspectorModal } from './ElementInspectorModal.js';
import { renderExamGoalPanel } from './ExamGoalPanel.js';
import { openExternalImportModal } from './ExternalImportModal.js';
import { mountInlinePdfStage, type InlinePdfStageHandle } from './InlinePdfStage.js';
import { openKeyboardHelpModal } from './KeyboardHelpModal.js';
import { renderKnowledgeTreePanel } from './KnowledgeTreePanel.js';
import { openPdfAnnotationsModal } from './PdfAnnotationsModal.js';
import { openPdfAutoImportModal } from './PdfAutoImportModal.js';
import {
  createInitialScheduleBoardState,
  renderScheduleBoardPanel,
  type ScheduleBoardUiState,
} from './ScheduleBoardPanel.js';
import { openSplitMarkdownModal } from './SplitMarkdownModal.js';
import {
  buildImageOcclusionElement,
  escapeHtml,
  renderFormulaClozeHtml,
  renderMemoMarkdownHtml,
  splitDisplayTitle,
} from './render-helpers.js';

export interface FlowWorkspaceCallbacks {
  app?: App;
  onOpenBlock: (blockId: string) => void;
  onOpenPdf?: (pdfAssetPath: string, page?: number) => void;
  onStateChanged: () => void;
}

export type WorkspaceView = 'flow' | 'queue' | 'tree' | 'exams' | 'drafts' | 'dives' | 'automation';
type FlowQueueFilter = 'normal' | 'final-drill' | 'leech';
type ReadingStageMode = 'prose' | 'pdf' | 'protyle' | 'markdown';

export class FlowWorkspaceController {
  private mode: ReviewSessionMode = 'recommended';
  private queueFilter: FlowQueueFilter = 'normal';
  private readingStageMode: ReadingStageMode = 'prose';
  private mobileRailOpen = false;
  private activeDiveId: string | null = null;
  private activeExamGoalId: string | null = null;
  private sessionTimeBudgetMinutes: number | null = null;
  private view: WorkspaceView = 'flow';
  private selectedBlockId: string | null = null;
  private revealed = false;
  private keyHandler: ((e: KeyboardEvent) => void) | null = null;
  private embeddedProtyle: Protyle | null = null;
  private inlinePdfHandle: InlinePdfStageHandle | null = null;
  private activeReadingScrollEl: HTMLElement | null = null;
  private scheduleUiState: ScheduleBoardUiState = createInitialScheduleBoardState();
  private collapsedTreeIds = new Set<string>();

  constructor(
    private readonly container: HTMLElement,
    private readonly repo: MemoFlowRepository,
    private readonly callbacks: FlowWorkspaceCallbacks,
  ) {}

  public async mount(options?: { diveId?: string | null; view?: WorkspaceView }): Promise<void> {
    if (options?.diveId !== undefined) this.activeDiveId = options.diveId;
    if (options?.view) this.view = options.view;
    await this.repo.load(true);
    await this.repo.refreshDrafts();
    this.bindKeyboard();
    await this.render();
  }

  public destroy(): void {
    this.destroyEmbeddedProtyle();
    if (this.keyHandler) {
      window.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
  }

  private destroyEmbeddedProtyle(): void {
    if (this.embeddedProtyle) {
      try {
        this.embeddedProtyle.destroy();
      } catch {
        // Ignore teardown race
      }
      this.embeddedProtyle = null;
    }
    if (this.inlinePdfHandle) {
      try {
        this.inlinePdfHandle.destroy();
      } catch {
        // Ignore teardown race
      }
      this.inlinePdfHandle = null;
    }
    this.activeReadingScrollEl = null;
  }

  private computeCurrentScrollRatio(): number | undefined {
    const el = this.activeReadingScrollEl;
    if (!el) return undefined;
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 10) return undefined;
    return Math.max(0, Math.min(1, el.scrollTop / maxScroll));
  }

  private getActiveQueueEntries(flow: ReturnType<MemoFlowRepository['getUnifiedFlow']>): UnifiedQueueEntry[] {
    if (this.queueFilter === 'normal') return flow.queue;
    const rawNodes: IrNodeRecord[] =
      this.queueFilter === 'final-drill'
        ? this.repo.getFinalDrillNodes()
        : this.repo.getLeechNodes(this.activeDiveId);
    const nowMs = Date.now();
    return rawNodes.map((node) => ({
      blockId: node.blockId,
      stream: node.kind === 'topic' || node.kind === 'excerpt' ? 'reading' : 'fsrs',
      isAbsolutePriority: node.effectivePriority === 0,
      isShortTermStep: false,
      isLeech: isLeechNode(node, this.repo.state.rules.leechLapseThreshold),
      overduePressure: 0,
      effectiveDueAt: node.dueAt ?? nowMs,
      estimatedSec: node.kind === 'item' ? 25 : 120,
      node,
    }));
  }

  private bindKeyboard(): void {
    if (this.keyHandler) window.removeEventListener('keydown', this.keyHandler);
    this.keyHandler = (e: KeyboardEvent) => {
      if (!this.container.isConnected || this.view !== 'flow') return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        openKeyboardHelpModal();
        return;
      }

      const flow = this.repo.getUnifiedFlow({
        mode: this.mode,
        diveId: this.activeDiveId,
        examGoalId: this.activeExamGoalId,
        timeBudgetMinutes: this.sessionTimeBudgetMinutes,
      });
      const activeQueue = this.getActiveQueueEntries(flow);
      const curIdx = this.selectedBlockId
        ? activeQueue.findIndex((x) => x.blockId === this.selectedBlockId)
        : 0;
      const safeIdx = curIdx >= 0 ? curIdx : 0;
      const head = activeQueue[safeIdx];
      if (!head) return;

      // J / K queue navigation
      if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'j' || e.key === 'J')) {
        if (activeQueue.length > 1) {
          e.preventDefault();
          const next = activeQueue[(safeIdx + 1) % activeQueue.length]!;
          this.selectedBlockId = next.blockId;
          this.revealed = false;
          void this.render();
        }
        return;
      }
      if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'k' || e.key === 'K')) {
        if (activeQueue.length > 1) {
          e.preventDefault();
          const prev = activeQueue[(safeIdx - 1 + activeQueue.length) % activeQueue.length]!;
          this.selectedBlockId = prev.blockId;
          this.revealed = false;
          void this.render();
        }
        return;
      }

      // SuperMemo Alt+ shortcuts (universal across reading & cards)
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === 'j') {
          e.preventDefault();
          void openElementInspectorModal({
            repo: this.repo,
            blockId: head.blockId,
            onFocusBlock: (id) => {
              this.selectedBlockId = id;
              this.revealed = false;
              void this.render();
            },
            onOpenBlockInSiYuan: (id) => this.callbacks.onOpenBlock(id),
            onMutated: () => {
              this.callbacks.onStateChanged();
              void this.render();
            },
          });
          return;
        }
        if (k === 'p') {
          e.preventDefault();
          this.openQuickPriorityDialog(head.node);
          return;
        }
        if (k === 'k') {
          e.preventDefault();
          void this.handleSkipNode(head.blockId);
          return;
        }
        if (head.stream === 'reading') {
          if (k === 'x') {
            e.preventDefault();
            (this.container.querySelector('#mf-act-extract') as HTMLButtonElement | null)?.click();
            return;
          }
          if (k === 'z') {
            e.preventDefault();
            (this.container.querySelector('#mf-act-text-cloze') as HTMLButtonElement | null)?.click();
            return;
          }
          if (k === 'q') {
            e.preventDefault();
            (this.container.querySelector('#mf-act-formula-cloze') as HTMLButtonElement | null)?.click();
            return;
          }
          if (k === 's') {
            e.preventDefault();
            (this.container.querySelector('#mf-act-split') as HTMLButtonElement | null)?.click();
            return;
          }
          if (k === 'b') {
            e.preventDefault();
            (this.container.querySelector('#mf-save-bookmark') as HTMLButtonElement | null)?.click();
            return;
          }
        }
      }

      if (head.stream === 'fsrs') {
        if (e.code === 'Space' && !this.revealed) {
          e.preventDefault();
          this.revealed = true;
          void this.render();
        } else if (this.revealed && ['1', '2', '3', '4'].includes(e.key)) {
          e.preventDefault();
          void this.handleRate(head.blockId, Number(e.key) as FsrsRatingValue);
        }
      } else if (head.stream === 'reading' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void this.handleAdvanceReading(head.blockId);
      }
    };
    window.addEventListener('keydown', this.keyHandler);
  }

  private openQuickPriorityDialog(node: IrNodeRecord): void {
    const dialog = new Dialog({
      title: `快速设置优先级 (Alt+P) · ${node.title.slice(0, 24)}`,
      content: `
        <div class="mf-modal" style="padding:16px 20px;">
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:10px;">
            P0 为绝对置顶，P1~P9 决定排序与阅读间隔倍率 [1.1x~1.5x]：
          </div>
          <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:8px;">
            ${PUSH_QUEUE_PRIORITIES.map(
              (p) =>
                `<button class="mf-btn ${node.effectivePriority === p ? 'mf-btn--primary' : ''}" data-qp="${p}" style="justify-content:center;" type="button">P${p}${p === 0 ? ' 顶' : ''}</button>`,
            ).join('')}
          </div>
        </div>
      `,
      width: '400px',
    });
    dialog.element.querySelectorAll<HTMLButtonElement>('[data-qp]').forEach((b) => {
      b.addEventListener('click', async () => {
        const p = Number(b.dataset.qp) as PushQueuePriority;
        await this.repo.setNodePriority(node.blockId, p);
        showMessage(`已设为 P${p}`);
        dialog.destroy();
        this.callbacks.onStateChanged();
        await this.render();
      });
    });
  }

  private async handleAdvanceReading(blockId: string): Promise<void> {
    const ratio = this.computeCurrentScrollRatio();
    const node = this.repo.state.nodes[blockId];
    if (this.repo.isSequentialBookNode(node)) {
      const res = await this.repo.completeSequentialChapterAndAdvanceNext(blockId, { scrollRatio: ratio });
      this.revealed = false;
      this.selectedBlockId = res.nextChapter ? res.nextChapter.blockId : null;
      showMessage(
        res.nextChapter
          ? `✅ 本节已读完（不再重复推原书）→ 下一节：${splitDisplayTitle(res.nextChapter.title).primary}`
          : '🎉 恭喜！本书所有章节已全部顺序读完！',
      );
      this.callbacks.onStateChanged();
      await this.render();
      return;
    }
    const updated = await this.repo.advanceReading(blockId, ratio);
    this.revealed = false;
    if (this.selectedBlockId === blockId) this.selectedBlockId = null;
    showMessage(`已推进阅读，下次重逢：${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后`);
    this.callbacks.onStateChanged();
    await this.render();
  }

  private async handleSkipNode(blockId: string): Promise<void> {
    const isSeq = this.repo.isSequentialBookNode(this.repo.state.nodes[blockId]);
    const res = await this.repo.skipNodeAndPullNext(blockId, {
      diveId: this.activeDiveId,
      examGoalId: this.activeExamGoalId,
    });
    this.revealed = false;
    this.selectedBlockId = res.pulledNode ? res.pulledNode.blockId : null;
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
    await this.render();
  }

  private async handleRate(blockId: string, rating: FsrsRatingValue): Promise<void> {
    await this.repo.rateFsrsNode(blockId, rating);
    this.revealed = false;
    if (this.selectedBlockId === blockId) this.selectedBlockId = null;
    this.callbacks.onStateChanged();
    await this.render();
  }

  public async render(): Promise<void> {
    this.destroyEmbeddedProtyle();
    const flow = this.repo.getUnifiedFlow({
      mode: this.mode,
      diveId: this.activeDiveId,
      examGoalId: this.activeExamGoalId,
      timeBudgetMinutes: this.sessionTimeBudgetMinutes,
    });
    const pendingDrafts = this.repo.drafts.filter((d) => d.status === 'pending');
    const dives = Object.values(this.repo.state.dives);
    const exams = Object.values(this.repo.state.examGoals);
    const activeScopeValue = this.activeExamGoalId
      ? `exam:${this.activeExamGoalId}`
      : this.activeDiveId
        ? `dive:${this.activeDiveId}`
        : '';

    this.container.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'mf-root';

    // Header
    const header = document.createElement('div');
    header.className = 'mf-header';
    header.innerHTML = `
      <div class="mf-brand">
        <span>MemoFlow</span>
        <div class="mf-segmented" role="tablist">
          <button class="mf-seg-btn ${this.view === 'flow' && this.mode === 'recommended' ? 'is-active' : ''}" data-mode="recommended">推荐混合 ${this.repo.state.rules.queueMixRatio.reading}:${this.repo.state.rules.queueMixRatio.fsrs}</button>
          <button class="mf-seg-btn ${this.view === 'flow' && this.mode === 'review-first' ? 'is-active' : ''}" data-mode="review-first">先清闪卡</button>
          <button class="mf-seg-btn ${this.view === 'flow' && this.mode === 'reading-only' ? 'is-active' : ''}" data-mode="reading-only">纯渐进阅读</button>
        </div>
      </div>
      <div class="mf-toolbar-right">
        <select class="mf-select" id="mf-dive-select" title="选择考试冲刺或 Dive 专题范围">
          <option value="">全部资料库</option>
          ${exams
            .map(
              (ex) =>
                `<option value="exam:${escapeHtml(ex.id)}" ${activeScopeValue === `exam:${ex.id}` ? 'selected' : ''}>🎯 考试: ${escapeHtml(ex.name)}</option>`,
            )
            .join('')}
          ${dives
            .map(
              (d) =>
                `<option value="dive:${escapeHtml(d.id)}" ${activeScopeValue === `dive:${d.id}` ? 'selected' : ''}>📚 Dive: ${escapeHtml(d.name)}</option>`,
            )
            .join('')}
        </select>
        <button class="mf-btn ${this.view === 'exams' ? 'mf-btn--primary' : ''}" id="mf-btn-exams" type="button">🎯 考试目标 (${exams.length})</button>
        <button class="mf-btn ${this.view === 'queue' ? 'mf-btn--primary' : ''}" id="mf-btn-queue" type="button">队列与排程 (${flow.queue.length})</button>
        <button class="mf-btn ${this.view === 'tree' ? 'mf-btn--primary' : ''}" id="mf-btn-tree" type="button">知识树与统计</button>
        <button class="mf-btn mf-btn--primary" id="mf-btn-pdf-auto" type="button">大 PDF 拆章</button>
        <button class="mf-btn" id="mf-btn-ext-import" type="button">EPUB/Anki/网页导入</button>
        <button class="mf-btn ${this.view === 'dives' ? 'mf-btn--primary' : ''}" id="mf-btn-dives" type="button">Dive (${dives.length})</button>
        <button class="mf-btn ${this.view === 'drafts' ? 'mf-btn--primary' : ''}" id="mf-btn-drafts" type="button">AI 草稿 (${pendingDrafts.length})</button>
        <button class="mf-btn ${this.view === 'automation' ? 'mf-btn--primary' : ''}" id="mf-btn-auto" type="button">自动化</button>
        <button class="mf-btn" id="mf-btn-postpone" type="button">⚖ 控量顺延</button>
        <button class="mf-btn" id="mf-btn-kb" title="SuperMemo 极客快捷键速查 (?)" type="button">⌨</button>
        ${this.view === 'flow' ? `<button class="mf-btn mf-mobile-queue-toggle" id="mf-btn-mob-rail" type="button">☰ 队列 (${flow.queue.length})</button>` : ''}
      </div>
    `;
    root.appendChild(header);

    header.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.mode = btn.dataset.mode as ReviewSessionMode;
        this.queueFilter = 'normal';
        this.view = 'flow';
        this.revealed = false;
        void this.render();
      });
    });

    (header.querySelector('#mf-dive-select') as HTMLSelectElement).addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val.startsWith('exam:')) {
        this.activeExamGoalId = val.slice(5);
        this.activeDiveId = null;
      } else if (val.startsWith('dive:')) {
        this.activeDiveId = val.slice(5);
        this.activeExamGoalId = null;
      } else {
        this.activeDiveId = null;
        this.activeExamGoalId = null;
      }
      this.view = 'flow';
      this.revealed = false;
      void this.render();
    });

    header.querySelector('#mf-btn-exams')!.addEventListener('click', () => {
      this.view = this.view === 'exams' ? 'flow' : 'exams';
      void this.render();
    });

    header.querySelector('#mf-btn-queue')!.addEventListener('click', () => {
      this.view = this.view === 'queue' ? 'flow' : 'queue';
      void this.render();
    });

    header.querySelector('#mf-btn-tree')!.addEventListener('click', () => {
      this.view = this.view === 'tree' ? 'flow' : 'tree';
      void this.render();
    });

    header.querySelector('#mf-btn-pdf-auto')!.addEventListener('click', () => {
      void openPdfAutoImportModal({
        repo: this.repo,
        onImported: ({ diveId }) => {
          if (diveId) this.activeDiveId = diveId;
          this.view = 'flow';
          this.callbacks.onStateChanged();
          void this.render();
        },
      });
    });

    header.querySelector('#mf-btn-ext-import')!.addEventListener('click', () => {
      void openExternalImportModal({
        repo: this.repo,
        onImported: ({ diveId }) => {
          if (diveId) this.activeDiveId = diveId;
          this.view = 'flow';
          this.callbacks.onStateChanged();
          void this.render();
        },
      });
    });

    header.querySelector('#mf-btn-kb')!.addEventListener('click', () => openKeyboardHelpModal());

    header.querySelector('#mf-btn-mob-rail')?.addEventListener('click', () => {
      this.mobileRailOpen = !this.mobileRailOpen;
      void this.render();
    });

    header.querySelector('#mf-btn-dives')!.addEventListener('click', () => {
      this.view = this.view === 'dives' ? 'flow' : 'dives';
      void this.render();
    });

    header.querySelector('#mf-btn-drafts')!.addEventListener('click', async () => {
      await this.repo.refreshDrafts();
      this.view = this.view === 'drafts' ? 'flow' : 'drafts';
      void this.render();
    });

    header.querySelector('#mf-btn-auto')!.addEventListener('click', () => {
      this.view = this.view === 'automation' ? 'flow' : 'automation';
      void this.render();
    });

    header.querySelector('#mf-btn-postpone')!.addEventListener('click', () => this.openPostponeDialog());

    const stage = document.createElement('div');
    stage.className = 'mf-stage';
    root.appendChild(stage);
    this.container.appendChild(root);

    if (this.view === 'flow') {
      // Left persistent Queue Order sidebar + Right active study area
      const rail = this.buildQueueOrderRail(flow);
      stage.appendChild(rail);
    }

    const scroll = document.createElement('div');
    scroll.className = 'mf-stage-scroll';
    const inner = document.createElement('div');
    inner.className =
      this.view === 'queue' || this.view === 'tree' || this.view === 'exams'
        ? 'mf-container mf-container--wide'
        : 'mf-container';
    scroll.appendChild(inner);
    stage.appendChild(scroll);

    if (this.view === 'exams') {
      renderExamGoalPanel({
        container: inner,
        repo: this.repo,
        onEnterExamSprint: (goalId) => {
          this.activeExamGoalId = goalId;
          this.activeDiveId = null;
          this.queueFilter = 'normal';
          this.selectedBlockId = null;
          this.view = 'flow';
          this.revealed = false;
          void this.render();
        },
        onFocusBlock: (blockId) => {
          this.selectedBlockId = blockId;
          this.queueFilter = 'normal';
          this.view = 'flow';
          this.revealed = false;
          void this.render();
        },
        onOpenBlockInSiYuan: (id) => this.callbacks.onOpenBlock(id),
        onMutated: () => {
          this.callbacks.onStateChanged();
          void this.render();
        },
      });
      return;
    }

    if (this.view === 'queue') {
      renderScheduleBoardPanel({
        container: inner,
        repo: this.repo,
        mode: this.mode,
        activeDiveId: this.activeDiveId,
        uiState: this.scheduleUiState,
        onFocusBlock: (blockId) => {
          this.selectedBlockId = blockId;
          this.queueFilter = 'normal';
          this.view = 'flow';
          this.revealed = false;
          void this.render();
        },
        onOpenBlockInSiYuan: (id) => this.callbacks.onOpenBlock(id),
        onMutated: () => {
          this.callbacks.onStateChanged();
          void this.render();
        },
        onRerender: () => void this.render(),
      });
      return;
    }
    if (this.view === 'tree') {
      renderKnowledgeTreePanel({
        container: inner,
        repo: this.repo,
        activeDiveId: this.activeDiveId,
        collapsedTreeIds: this.collapsedTreeIds,
        onFocusBlock: (blockId) => {
          this.selectedBlockId = blockId;
          this.queueFilter = 'normal';
          this.view = 'flow';
          this.revealed = false;
          void this.render();
        },
        onEnterDive: (diveId) => {
          this.activeDiveId = diveId;
          this.queueFilter = 'normal';
          this.view = 'flow';
          this.revealed = false;
          void this.render();
        },
        onStartSpecialSession: (kind) => {
          this.queueFilter = kind;
          this.selectedBlockId = null;
          this.view = 'flow';
          this.revealed = false;
          void this.render();
        },
        onOpenBlockInSiYuan: (id) => this.callbacks.onOpenBlock(id),
        onMutated: () => {
          this.callbacks.onStateChanged();
          void this.render();
        },
        onRerender: () => void this.render(),
      });
      return;
    }
    if (this.view === 'drafts') {
      this.renderDraftsView(inner, pendingDrafts);
      return;
    }
    if (this.view === 'dives') {
      await this.renderDivesView(inner);
      return;
    }
    if (this.view === 'automation') {
      await this.renderAutomationView(inner);
      return;
    }

    await this.renderFlowStage(inner, flow, scroll);
  }

  private buildQueueOrderRail(flow: ReturnType<MemoFlowRepository['getUnifiedFlow']>): HTMLElement {
    const overview = this.repo.getScheduleOverview({ mode: this.mode, diveId: this.activeDiveId });
    const activeQueue = this.getActiveQueueEntries(flow);
    const drillCount = this.repo.getFinalDrillNodes().length;
    const leechCount = this.repo.getLeechNodes(this.activeDiveId).length;
    const activeHead =
      (this.selectedBlockId ? activeQueue.find((q) => q.blockId === this.selectedBlockId) : null) ??
      activeQueue[0];

    const rail = document.createElement('aside');
    rail.className = `mf-queue-rail ${this.mobileRailOpen ? 'is-mobile-open' : ''}`;
    rail.innerHTML = `
      <div class="mf-queue-rail-head">
        <span>推送 (${activeQueue.length} · ~${flow.estimatedMinutes}m)</span>
        <button id="mf-rail-all" class="mf-btn" style="padding:3px 7px;font-size:11px;" type="button">排程 (${overview.upcoming.length})</button>
      </div>
      <div style="padding:6px 8px;border-bottom:1px solid var(--b3-border-color);display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;">
        <span style="color:var(--b3-theme-on-surface);">⏱ 限时</span>
        <select id="mf-rail-time-cap" class="mf-select" style="flex:1;padding:2px 6px;font-size:11px;" title="时间不够时自动截取高优核心子集">
          <option value="" ${this.sessionTimeBudgetMinutes === null ? 'selected' : ''}>全部预算</option>
          <option value="15" ${this.sessionTimeBudgetMinutes === 15 ? 'selected' : ''}>今天 15 分钟</option>
          <option value="30" ${this.sessionTimeBudgetMinutes === 30 ? 'selected' : ''}>今天 30 分钟</option>
          <option value="45" ${this.sessionTimeBudgetMinutes === 45 ? 'selected' : ''}>今天 45 分钟</option>
          <option value="60" ${this.sessionTimeBudgetMinutes === 60 ? 'selected' : ''}>今天 60 分钟</option>
        </select>
        ${
          flow.trimmedByTimeCount > 0
            ? `<button id="mf-rail-defer-trim" class="mf-btn" style="padding:2px 6px;font-size:11px;" type="button" title="把超出时间上限的 ${flow.trimmedByTimeCount} 项低紧迫内容顺延到未来空闲日">顺延余${flow.trimmedByTimeCount}项</button>`
            : ''
        }
      </div>
      <div class="mf-rail-tabs">
        <button class="mf-rail-tab ${this.queueFilter === 'normal' ? 'is-active' : ''}" data-qfilter="normal" type="button">今日 (${flow.queue.length})</button>
        <button class="mf-rail-tab ${this.queueFilter === 'final-drill' ? 'is-active' : ''}" data-qfilter="final-drill" type="button">回炉 (${drillCount})</button>
        <button class="mf-rail-tab ${this.queueFilter === 'leech' ? 'is-active' : ''}" data-qfilter="leech" type="button">顽固 (${leechCount})</button>
      </div>
      <div class="mf-queue-rail-list" id="mf-rail-list"></div>
      <div class="mf-queue-rail-foot">
        <button id="mf-rail-pull3" class="mf-btn" style="flex:1;justify-content:center;padding:4px 6px;font-size:11px;" title="按章节顺序提前拉取后续 3 项到今天" type="button">⏩ 多读 +3</button>
        <button id="mf-rail-unlim" class="mf-btn ${this.repo.state.todayExtraStudy?.unlimited ? 'mf-btn--primary' : ''}" style="padding:4px 6px;font-size:11px;" title="打破每日数量限制，今天不限量畅学" type="button">🔥 不限量</button>
        <button id="mf-rail-fix-order" class="mf-btn" style="padding:4px 6px;font-size:11px;" title="强制按教材 01→02→03 章节顺序校准排程" type="button">🔢 校序</button>
      </div>
    `;
    rail.querySelector('#mf-rail-all')!.addEventListener('click', () => {
      this.view = 'queue';
      void this.render();
    });
    rail.querySelector('#mf-rail-pull3')!.addEventListener('click', async () => {
      const pulled = await this.repo.pullUpcomingToToday(3, {
        diveId: this.activeDiveId,
        examGoalId: this.activeExamGoalId,
      });
      if (pulled.length === 0) {
        showMessage('后续排程暂无更多可提前拉取的项目');
        return;
      }
      this.selectedBlockId = pulled[0]!.blockId;
      showMessage(`已提前拉取 ${pulled.length} 项到今日队列！`);
      this.callbacks.onStateChanged();
      await this.render();
    });
    rail.querySelector('#mf-rail-unlim')!.addEventListener('click', async () => {
      const next = !this.repo.state.todayExtraStudy?.unlimited;
      await this.repo.addTodayExtraStudyBudget({ unlimited: next });
      showMessage(next ? '已开启「今日不限量畅学」（明天自动恢复）' : '已恢复今日日常预算');
      this.callbacks.onStateChanged();
      await this.render();
    });
    rail.querySelector('#mf-rail-fix-order')!.addEventListener('click', async () => {
      const fixed = await this.repo.repairBookSequenceOrder();
      this.selectedBlockId = null;
      showMessage(fixed > 0 ? `已按教材章节顺序校准 ${fixed} 个小节的排程！` : '当前所有教材章节顺序已完全正确');
      this.callbacks.onStateChanged();
      await this.render();
    });
    (rail.querySelector('#mf-rail-time-cap') as HTMLSelectElement).addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      this.sessionTimeBudgetMinutes = val ? Number(val) : null;
      this.selectedBlockId = null;
      void this.render();
    });
    rail.querySelector('#mf-rail-defer-trim')?.addEventListener('click', async () => {
      const mins = this.sessionTimeBudgetMinutes ?? this.repo.state.rules.dailyTimeBudgetMinutes ?? 30;
      const res = await this.repo.applySmartTimeTriage(mins);
      showMessage(res.summary, 5000);
      this.callbacks.onStateChanged();
      await this.render();
    });
    rail.querySelectorAll<HTMLButtonElement>('[data-qfilter]').forEach((tab) => {
      tab.addEventListener('click', () => {
        this.queueFilter = tab.dataset.qfilter as FlowQueueFilter;
        this.selectedBlockId = null;
        this.revealed = false;
        void this.render();
      });
    });

    const listEl = rail.querySelector('#mf-rail-list') as HTMLDivElement;
    if (activeQueue.length === 0) {
      const hint =
        this.queueFilter === 'final-drill'
          ? '今天暂无评过「重来」的错题卡，记忆很稳！'
          : this.queueFilter === 'leech'
            ? '当前没有达到遗忘阈值的顽固卡。'
            : `今日队列已清空；未来已排程 <strong>${overview.upcoming.length}</strong> 条，可点右上角「排程/负荷」查看未来负荷图或提前学习。`;
      listEl.innerHTML = `<div style="padding:16px 10px;font-size:12px;color:var(--b3-theme-on-surface);">${hint}</div>`;
      return rail;
    }

    activeQueue.forEach((entry, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isCur = activeHead?.blockId === entry.blockId;
      btn.className = `mf-q-row ${isCur ? 'is-current' : ''}`;
      const streamTag = entry.stream === 'reading' ? (entry.node.kind === 'excerpt' ? '摘录' : '阅读') : '闪卡';
      const reasonTag = entry.isShortTermStep
        ? '短期步'
        : entry.isAbsolutePriority
          ? 'P0置顶'
          : `P${entry.node.effectivePriority}`;
      const progressTag =
        entry.stream === 'reading' && (entry.node.readingScrollRatio ?? 0) > 0.02
          ? `<span>${Math.round((entry.node.readingScrollRatio ?? 0) * 100)}%</span>`
          : '';
      const disp = splitDisplayTitle(entry.node.title);
      btn.innerHTML = `
        <span class="mf-q-idx mf-tabular">#${idx + 1}</span>
        <div style="flex:1;min-width:0;">
          <div class="mf-q-title" title="${escapeHtml(entry.node.title)}">${escapeHtml(disp.primary)}</div>
          ${disp.secondary ? `<div class="mf-q-book">${escapeHtml(disp.secondary)}</div>` : ''}
          <div class="mf-q-sub">
            <span>${streamTag}</span>
            <span style="${entry.isAbsolutePriority ? 'color:var(--mf-danger);font-weight:700;' : ''}">${reasonTag}</span>
            ${entry.examTag ? `<span style="color:var(--mf-accent-ink);font-weight:700;">🎯${escapeHtml(entry.examTag.goalName.slice(0, 8))}·${entry.examTag.daysLeft}d</span>` : ''}
            ${entry.isLeech ? '<span style="color:var(--mf-danger);font-weight:700;">顽固</span>' : ''}
            ${progressTag}
            ${entry.node.reps > 0 ? `<span>第${entry.node.reps + 1}次</span>` : '<span>新</span>'}
          </div>
        </div>
        <span class="mf-q-del-btn" title="删除 / 移出队列">×</span>
      `;
      btn.querySelector('.mf-q-del-btn')!.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openDeleteNodesDialog({
          repo: this.repo,
          blockIds: [entry.blockId],
          label: disp.primary,
          onDeleted: () => {
            if (this.selectedBlockId === entry.blockId) this.selectedBlockId = null;
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });
      btn.addEventListener('click', () => {
        this.selectedBlockId = entry.blockId;
        this.mobileRailOpen = false;
        this.revealed = false;
        void this.render();
      });
      listEl.appendChild(btn);
    });
    return rail;
  }

  private async renderFlowStage(
    container: HTMLElement,
    flow: ReturnType<MemoFlowRepository['getUnifiedFlow']>,
    stageScrollEl: HTMLElement,
  ): Promise<void> {
    const activeQueue = this.getActiveQueueEntries(flow);
    const head =
      (this.selectedBlockId ? activeQueue.find((q) => q.blockId === this.selectedBlockId) : null) ??
      activeQueue[0];
    if (!head) {
      const overview = this.repo.getScheduleOverview({ mode: this.mode, diveId: this.activeDiveId });
      container.innerHTML = `
        <div style="text-align:center;padding:44px 16px;">
          <h2 class="mf-card-title">今日计划已全部清空</h2>
          <p style="color:var(--b3-theme-on-surface);margin-bottom:16px;">
            ${
              flow.waitingShortTermCount > 0 && flow.nextShortTermDueAt
                ? `还有 ${flow.waitingShortTermCount} 张短期学习卡将在 ${formatIntervalShort(flow.nextShortTermDueAt - Date.now())} 后到期。`
                : `后续已排程还有 <strong>${overview.upcoming.length}</strong> 项；今天精力充沛想多读点儿，随时可打破限制提前拉取！`
            }
          </p>
          <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
            <button id="mf-empty-pull3" class="mf-btn mf-btn--primary" type="button">⏩ 提前多读后续 +3 项</button>
            <button id="mf-empty-pull10" class="mf-btn" type="button">⏩ 提前多读 +10 项</button>
            <button id="mf-empty-unlim" class="mf-btn" type="button">🔥 开启今日不限量畅学</button>
          </div>
          <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
            <span class="mf-badge mf-tabular">阅读待推进 ${flow.stats.readingDue}</span>
            <span class="mf-badge mf-tabular">闪卡待复习 ${flow.stats.fsrsDue}</span>
            <span class="mf-badge mf-tabular">待审 AI 草稿 ${flow.stats.draftsCount}</span>
          </div>
        </div>
      `;
      container.querySelector('#mf-empty-pull3')!.addEventListener('click', async () => {
        const pulled = await this.repo.pullUpcomingToToday(3, { diveId: this.activeDiveId, examGoalId: this.activeExamGoalId });
        showMessage(pulled.length > 0 ? `已提前拉取 ${pulled.length} 项到今天！` : '后续暂无更多排程项');
        if (pulled[0]) this.selectedBlockId = pulled[0].blockId;
        this.callbacks.onStateChanged();
        await this.render();
      });
      container.querySelector('#mf-empty-pull10')!.addEventListener('click', async () => {
        const pulled = await this.repo.pullUpcomingToToday(10, { diveId: this.activeDiveId, examGoalId: this.activeExamGoalId });
        showMessage(pulled.length > 0 ? `已提前拉取 ${pulled.length} 项到今天！` : '后续暂无更多排程项');
        if (pulled[0]) this.selectedBlockId = pulled[0].blockId;
        this.callbacks.onStateChanged();
        await this.render();
      });
      container.querySelector('#mf-empty-unlim')!.addEventListener('click', async () => {
        await this.repo.addTodayExtraStudyBudget({ unlimited: true });
        showMessage('已开启「今日不限量畅学」');
        this.callbacks.onStateChanged();
        await this.render();
      });
      return;
    }

    const node = head.node;
    const isReading = head.stream === 'reading';

    // Top metadata & Priority 0..9 quick strip
    const metaRow = document.createElement('div');
    metaRow.className = 'mf-meta-row';
    const leftMeta = document.createElement('div');
    leftMeta.style.display = 'flex';
    leftMeta.style.alignItems = 'center';
    leftMeta.style.gap = '8px';
    leftMeta.style.flexWrap = 'wrap';

    const streamBadge = document.createElement('span');
    streamBadge.className = `mf-badge ${head.isAbsolutePriority ? 'mf-badge--abs' : ''}`;
    streamBadge.textContent = isReading
      ? node.kind === 'excerpt'
        ? `渐进摘录 · 剩余 ${flow.queue.length}`
        : `渐进阅读 · 剩余 ${flow.queue.length}`
      : `FSRS-6 复习 (${node.clozeKind ?? 'qa'}) · 剩余 ${flow.queue.length}`;
    leftMeta.appendChild(streamBadge);

    const metrics = inspectElementMetrics(node, Date.now(), this.repo.state.rules);
    if (head.examTag) {
      const exEl = document.createElement('span');
      exEl.className = 'mf-badge';
      exEl.textContent = `🎯 考试重点：${head.examTag.goalName}（剩 ${head.examTag.daysLeft} 天）`;
      leftMeta.appendChild(exEl);
    }
    if (head.isAbsolutePriority) {
      const p0 = document.createElement('span');
      p0.className = 'mf-badge mf-badge--abs';
      p0.textContent = 'P0 绝对置顶';
      leftMeta.appendChild(p0);
    }
    if (metrics.isLeech) {
      const leechEl = document.createElement('span');
      leechEl.className = 'mf-badge mf-badge--abs';
      leechEl.textContent = `顽固卡 Leech (忘${node.lapses}次)`;
      leftMeta.appendChild(leechEl);
    }
    if (!isReading && metrics.stabilityDays !== null) {
      const statChip = document.createElement('span');
      statChip.className = 'mf-badge mf-tabular';
      statChip.textContent = `S=${metrics.stabilityDays}d · D=${metrics.difficulty} · R=${metrics.retrievability !== null ? `${Math.round(metrics.retrievability * 100)}%` : '新'}`;
      leftMeta.appendChild(statChip);
    }
    const inspectQuickBtn = document.createElement('button');
    inspectQuickBtn.type = 'button';
    inspectQuickBtn.className = 'mf-btn';
    inspectQuickBtn.style.cssText = 'padding:2px 8px;font-size:12px;';
    inspectQuickBtn.textContent = '🔍 参数透视 & 双链';
    inspectQuickBtn.addEventListener('click', () => {
      void openElementInspectorModal({
        repo: this.repo,
        blockId: node.blockId,
        onFocusBlock: (id) => {
          this.selectedBlockId = id;
          this.revealed = false;
          void this.render();
        },
        onOpenBlockInSiYuan: (id) => this.callbacks.onOpenBlock(id),
        onMutated: () => {
          this.callbacks.onStateChanged();
          void this.render();
        },
      });
    });
    leftMeta.appendChild(inspectQuickBtn);

    const prioStrip = document.createElement('div');
    prioStrip.className = 'mf-prio-strip';
    prioStrip.title = '优先级 0(绝对置顶) ~ 9(低优先，间隔倍率自动拉长)';
    for (const p of PUSH_QUEUE_PRIORITIES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `mf-prio-btn ${p === 0 ? 'is-p0' : ''} ${node.effectivePriority === p ? 'is-active' : ''}`;
      b.textContent = String(p);
      b.addEventListener('click', async () => {
        await this.repo.setNodePriority(node.blockId, p);
        showMessage(`已更新优先级为 P${p}（阅读间隔倍率 ${getReadingIntervalGrowthFactor(p)}x）`);
        await this.render();
      });
      prioStrip.appendChild(b);
    }
    metaRow.appendChild(leftMeta);
    metaRow.appendChild(prioStrip);
    container.appendChild(metaRow);

    const titleEl = document.createElement('h2');
    titleEl.className = 'mf-card-title';
    titleEl.textContent = node.title;
    container.appendChild(titleEl);

    if (isReading) {
      const live = await this.repo.getLiveBlockContent(node.blockId);

      // Reading mode switch & Reading Point bookmark bar
      const readSubBar = document.createElement('div');
      readSubBar.className = 'mf-read-subbar';
      const savedPct = Math.round((node.readingScrollRatio ?? 0) * 100);
      const hasPdf = Boolean(live.pdfAsset);
      const activeMode: ReadingStageMode =
        this.readingStageMode === 'pdf' && !hasPdf ? 'prose' : this.readingStageMode;
      readSubBar.innerHTML = `
        <div class="mf-segmented">
          <button class="mf-seg-btn ${activeMode === 'prose' ? 'is-active' : ''}" data-rmode="prose" type="button">纯净渐进阅读</button>
          ${
            hasPdf
              ? `<button class="mf-seg-btn ${activeMode === 'pdf' ? 'is-active' : ''}" data-rmode="pdf" type="button">📄 内嵌 PDF (p.${node.sourceAnchor?.pdfPage ?? 1})</button>`
              : ''
          }
          <button class="mf-seg-btn ${activeMode === 'protyle' ? 'is-active' : ''}" data-rmode="protyle" type="button">思源原地编辑 (Protyle)</button>
          <button class="mf-seg-btn ${activeMode === 'markdown' ? 'is-active' : ''}" data-rmode="markdown" type="button">Markdown 快改</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;">
          <span class="mf-badge mf-tabular" id="mf-read-progress-pill">阅读锚点 ${savedPct}%</span>
          ${node.extractedQuotes?.length ? `<span class="mf-badge" title="正文已用淡色标出你摘录/制卡过的片段">已摘录 ${node.extractedQuotes.length} 处</span>` : ''}
          <button class="mf-btn" id="mf-save-bookmark" style="padding:3px 9px;font-size:12px;" type="button">🔖 记住位置 (Alt+B)</button>
        </div>
      `;
      container.appendChild(readSubBar);

      if (node.readingNote) {
        const noteBanner = document.createElement('div');
        noteBanner.className = 'mf-reading-note-banner';
        noteBanner.innerHTML = `<strong>上次阅读书签：</strong>${escapeHtml(node.readingNote)}`;
        container.appendChild(noteBanner);
      }

      readSubBar.querySelectorAll<HTMLButtonElement>('[data-rmode]').forEach((b) => {
        b.addEventListener('click', () => {
          this.readingStageMode = b.dataset.rmode as ReadingStageMode;
          void this.render();
        });
      });

      if (activeMode === 'pdf' && live.pdfAsset) {
        const pdfHost = document.createElement('div');
        container.appendChild(pdfHost);
        this.inlinePdfHandle = mountInlinePdfStage({
          container: pdfHost,
          repo: this.repo,
          node,
          pdfAssetPath: live.pdfAsset,
          onExtractText: (txt) => this.openQuickExtractDialog(node.blockId, txt, node.effectivePriority),
          onMutated: () => {
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      } else if (activeMode === 'protyle' && this.callbacks.app) {
        const protyleHost = document.createElement('div');
        protyleHost.className = 'mf-protyle-embed';
        container.appendChild(protyleHost);
        try {
          this.embeddedProtyle = new Protyle(this.callbacks.app, protyleHost, {
            blockId: node.blockId,
            action: ['cb-get-all'],
            render: {
              breadcrumb: true,
              gutter: true,
              title: false,
              scroll: true,
            },
            after: (p) => {
              const scroller = p.protyle?.contentElement as HTMLElement | undefined;
              if (scroller) {
                this.activeReadingScrollEl = scroller;
                if ((node.readingScrollRatio ?? 0) > 0.02) {
                  window.setTimeout(() => {
                    const max = scroller.scrollHeight - scroller.clientHeight;
                    if (max > 10) scroller.scrollTop = Math.round(max * (node.readingScrollRatio ?? 0));
                  }, 160);
                }
              }
            },
          });
        } catch {
          protyleHost.innerHTML = `<div style="padding:14px;font-size:13px;color:var(--b3-theme-on-surface);">嵌入式 Protyle 未能挂载，可切换「Markdown 快改」或点「打开原思源块」。</div>`;
        }
      } else if (activeMode === 'markdown') {
        const editorWrap = document.createElement('div');
        editorWrap.className = 'mf-draft-card';
        editorWrap.innerHTML = `
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:6px;">原地精简废话或补充批注，保存后直接写回思源原块：</div>
          <textarea id="mf-inline-md-area" class="mf-textarea" style="min-height:240px;font-family:ui-monospace,Consolas,monospace;">${escapeHtml(live.markdown)}</textarea>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
            <button id="mf-inline-md-save" class="mf-btn mf-btn--primary" type="button">保存回思源原块</button>
          </div>
        `;
        container.appendChild(editorWrap);
        editorWrap.querySelector('#mf-inline-md-save')!.addEventListener('click', async () => {
          const val = (editorWrap.querySelector('#mf-inline-md-area') as HTMLTextAreaElement).value;
          await this.repo.updateBlockMarkdownInline(node.blockId, val);
          showMessage('已原地保存回思源块');
          this.readingStageMode = 'prose';
          void this.render();
        });
      } else {
        const prose = document.createElement('div');
        prose.className = 'mf-prose';
        prose.innerHTML = renderMemoMarkdownHtml(
          live.markdown || '（该思源块正文为空，可切换上方「思源原地编辑 (Protyle)」或点下方「打开原思源块」）',
          { extractedQuotes: node.extractedQuotes },
        );
        container.appendChild(prose);
        this.activeReadingScrollEl = stageScrollEl;
        if ((node.readingScrollRatio ?? 0) > 0.02) {
          window.requestAnimationFrame(() => {
            const max = stageScrollEl.scrollHeight - stageScrollEl.clientHeight;
            if (max > 10) stageScrollEl.scrollTop = Math.round(max * (node.readingScrollRatio ?? 0));
          });
        }
      }

      readSubBar.querySelector('#mf-save-bookmark')!.addEventListener('click', async () => {
        const ratio = this.computeCurrentScrollRatio() ?? node.readingScrollRatio ?? 0;
        const notePrompt = new Dialog({
          title: '保存阅读进度锚点（SuperMemo Ctrl+F7）',
          content: `
            <div class="mf-modal" style="padding:16px 20px;">
              <div style="font-size:13px;margin-bottom:8px;">当前滚动位置：<strong>${Math.round(ratio * 100)}%</strong></div>
              <label style="display:block;font-size:12px;margin-bottom:4px;">可选书签备注（下次推给你时置顶提示）：</label>
              <input id="mf-bm-note" class="mf-input" style="width:100%;" placeholder="例如：读到定理 3.2 证明第 2 步，下次推导例题" value="${escapeHtml(node.readingNote ?? '')}" />
              <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
                <button id="mf-bm-cancel" class="mf-btn" type="button">取消</button>
                <button id="mf-bm-ok" class="mf-btn mf-btn--primary" type="button">保存阅读锚点</button>
              </div>
            </div>
          `,
          width: '440px',
        });
        notePrompt.element.querySelector('#mf-bm-cancel')!.addEventListener('click', () => notePrompt.destroy());
        notePrompt.element.querySelector('#mf-bm-ok')!.addEventListener('click', async () => {
          const noteVal = (notePrompt.element.querySelector('#mf-bm-note') as HTMLInputElement).value;
          await this.repo.saveReadingProgress(node.blockId, ratio, { readingNote: noteVal });
          showMessage(`已记住阅读锚点（${Math.round(ratio * 100)}%）`);
          notePrompt.destroy();
          this.callbacks.onStateChanged();
          await this.render();
        });
      });

      const nextPreview = scheduleReadingAdvance(node, Date.now(), this.repo.state.rules);
      const isSeq = this.repo.isSequentialBookNode(node);
      const bookProg = isSeq ? this.repo.getBookProgress(node) : null;
      const bar = document.createElement('div');
      bar.className = 'mf-action-bar';
      bar.innerHTML = `
        <button class="mf-btn mf-btn--primary" id="mf-act-next" type="button">
          ${
            isSeq
              ? `✅ 读完本节 → 下一节${bookProg ? ` (${bookProg.currentPosition}/${bookProg.totalChapters})` : ''}`
              : `推进并排程下次 (${formatIntervalShort(nextPreview.intervalMs)} · ${nextPreview.growthFactor}x)`
          }
        </button>
        ${
          isSeq
            ? `<button class="mf-btn" id="mf-act-reread" title="仅当这节很难，想几天后再重读整节时点击" type="button">🔁 稍后重读 (${formatIntervalShort(nextPreview.intervalMs)})</button>`
            : ''
        }
        <button class="mf-btn" id="mf-act-skip" title="${isSeq ? '跳过此节（如序言/目录），直接解锁下一节 (Alt+K)' : '今天跳过，自动把后续顺延/排程项往前补位 (Alt+K)'}" type="button">${isSeq ? '⏭ 跳过此节 (Alt+K)' : '⏭ 跳过补位 (Alt+K)'}</button>
        ${
          node.kind === 'topic'
            ? `<button class="mf-btn" id="mf-act-mode-toggle" title="切换本书阅读模式：顺序通读（读完不重复，仅复习摘录与闪卡） vs 渐进重读" type="button">${isSeq ? '📖 顺序通读中' : '🔁 渐进重读中'}</button>`
            : ''
        }
        <select class="mf-select" id="mf-act-snooze" title="快捷推迟 (SuperMemo Ctrl+J)">
          <option value="">快捷延迟…</option>
          <option value="1">延迟 +1天</option>
          <option value="3">延迟 +3天</option>
          <option value="7">延迟 +7天</option>
          <option value="14">延迟 +14天</option>
        </select>
        <button class="mf-btn" id="mf-act-extract" type="button">原地摘录 (Alt+X)</button>
        <button class="mf-btn" id="mf-act-split" type="button">✂ 拆分长文 (Alt+S)</button>
        <button class="mf-btn" id="mf-act-text-cloze" type="button">文本挖空 (Alt+Z)</button>
        <button class="mf-btn" id="mf-act-formula-cloze" type="button">公式挖空 (Alt+Q)</button>
        <button class="mf-btn" id="mf-act-image-cloze" type="button">图片遮挡</button>
        <button class="mf-btn mf-btn--primary" id="mf-act-ai-explain" title="发送整页给 AI 做最详细的讲解，并支持划选不懂部分秒制闪卡" type="button">🤖 AI 深度精讲${(() => {
          const c = this.repo.getExplanationsForNode(node.blockId, node.rootDocId).length;
          return c > 0 ? ` (${c})` : '';
        })()}</button>
        <button class="mf-btn" id="mf-act-ai" type="button">同步伴读锚点</button>
        <button class="mf-btn" id="mf-act-jump" type="button">在思源原生阅读</button>
        ${live.pdfAsset && this.callbacks.onOpenPdf ? `<button class="mf-btn" id="mf-act-native-pdf" type="button">📄 思源原生开 PDF</button><button class="mf-btn" id="mf-act-pdf-annos" title="一键同步思源原生 PDF 高亮/矩形标注入队或转卡" type="button">📌 同步原生PDF标注</button>` : ''}
        ${!isSeq ? `<button class="mf-btn" id="mf-act-dismiss" type="button">标记已消化 (Dismiss)</button>` : ''}
        <button class="mf-btn" id="mf-act-sleep" type="button">休眠此文档分支</button>
        <button class="mf-btn mf-btn--danger" id="mf-act-delete" type="button">🗑 删除</button>
      `;
      container.appendChild(bar);

      const getSelectedOrFull = (): string => {
        const sel = window.getSelection()?.toString().trim();
        return sel || live.markdown;
      };

      bar.querySelector('#mf-act-next')!.addEventListener('click', () => void this.handleAdvanceReading(node.blockId));
      bar.querySelector('#mf-act-reread')?.addEventListener('click', async () => {
        const ratio = this.computeCurrentScrollRatio();
        const updated = await this.repo.advanceReading(node.blockId, ratio);
        this.revealed = false;
        if (this.selectedBlockId === node.blockId) this.selectedBlockId = null;
        showMessage(`已安排稍后重读本节（${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后）`);
        this.callbacks.onStateChanged();
        await this.render();
      });
      bar.querySelector('#mf-act-mode-toggle')?.addEventListener('click', async () => {
        const nextMode = isSeq ? 'incremental' : 'sequential';
        const cnt = await this.repo.setBookReadingMode(node.blockId, nextMode);
        showMessage(
          nextMode === 'sequential'
            ? `已将本书 ${cnt} 节切为「📖 顺序通读」（从前往后读完即过，仅复习你记下的摘录和闪卡）`
            : `已将本书 ${cnt} 节切为「🔁 渐进重读」（会按周期反复推送原书章节）`,
        );
        this.callbacks.onStateChanged();
        await this.render();
      });
      bar.querySelector('#mf-act-skip')!.addEventListener('click', () => void this.handleSkipNode(node.blockId));
      bar.querySelector('#mf-act-native-pdf')?.addEventListener('click', () => {
        if (live.pdfAsset) this.callbacks.onOpenPdf?.(live.pdfAsset, node.sourceAnchor?.pdfPage ?? 1);
      });
      bar.querySelector('#mf-act-pdf-annos')?.addEventListener('click', () => {
        openPdfAnnotationsModal({
          repo: this.repo,
          sourceBlockId: node.blockId,
          pdfAsset: live.pdfAsset,
          onOpenPdf: (path, page) => this.callbacks.onOpenPdf?.(path, page),
          onMutated: () => {
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });

      (bar.querySelector('#mf-act-snooze') as HTMLSelectElement).addEventListener('change', async (e) => {
        const val = Number((e.target as HTMLSelectElement).value);
        if (!val) return;
        await this.repo.snoozeNode(node.blockId, val);
        if (this.selectedBlockId === node.blockId) this.selectedBlockId = null;
        showMessage(`已将此材料推迟 ${val} 天`);
        this.callbacks.onStateChanged();
        await this.render();
      });

      bar.querySelector('#mf-act-extract')!.addEventListener('click', () => {
        const quote = getSelectedOrFull();
        this.openQuickExtractDialog(node.blockId, quote, node.effectivePriority);
      });

      bar.querySelector('#mf-act-split')!.addEventListener('click', () => {
        void openSplitMarkdownModal({
          repo: this.repo,
          sourceBlockId: node.blockId,
          onSplitDone: ({ diveId }) => {
            if (diveId) this.activeDiveId = diveId;
            this.selectedBlockId = null;
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });

      bar.querySelector('#mf-act-text-cloze')!.addEventListener('click', () => {
        this.openQuickTextClozeDialog(node.blockId, live.markdown, window.getSelection()?.toString().trim() || '', node.effectivePriority);
      });

      bar.querySelector('#mf-act-formula-cloze')!.addEventListener('click', () => {
        const mathMatch = live.markdown.match(/\$\$([\s\S]+?)\$\$|\$([^\n$]+?)\$/);
        openFormulaClozeModal({
          repo: this.repo,
          sourceBlockId: node.blockId,
          initialLatex: mathMatch?.[1] || mathMatch?.[2] || undefined,
          defaultPriority: node.effectivePriority,
          onCreated: () => {
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });

      bar.querySelector('#mf-act-image-cloze')!.addEventListener('click', () => {
        openImageClozeModal({
          repo: this.repo,
          sourceBlockId: node.blockId,
          assetPaths: live.images,
          defaultPriority: node.effectivePriority,
          onCreated: () => {
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });

      bar.querySelector('#mf-act-ai-explain')!.addEventListener('click', () => {
        openAiExplanationModal({
          repo: this.repo,
          sourceBlockId: node.blockId,
          pdfAsset: live.pdfAsset ?? node.sourceAnchor?.pdfAsset ?? null,
          pdfPage: node.sourceAnchor?.pdfPage ?? null,
          autoRequestOnOpen: false,
          onMutated: () => {
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });

      bar.querySelector('#mf-act-ai')!.addEventListener('click', async () => {
        const anchor = await this.repo.captureReadingAnchor(node.blockId, {
          selectedText: getSelectedOrFull(),
        });
        showMessage(`已同步给 Antigravity 伴读（含 ${anchor.assetImages.length} 张插图/裁图）`);
        this.callbacks.onStateChanged();
      });

      bar.querySelector('#mf-act-jump')!.addEventListener('click', () => this.callbacks.onOpenBlock(node.blockId));

      bar.querySelector('#mf-act-dismiss')?.addEventListener('click', async () => {
        await this.repo.dismissNode(node.blockId);
        showMessage('已标记消化退出队列（思源原笔记与子摘录完整保留）');
        this.callbacks.onStateChanged();
        await this.render();
      });

      bar.querySelector('#mf-act-sleep')!.addEventListener('click', async () => {
        await this.repo.toggleInactiveBranch(node.rootDocId);
        showMessage('已将整篇文档分支设为休眠（不删除任何资料）');
        this.callbacks.onStateChanged();
        await this.render();
      });

      bar.querySelector('#mf-act-delete')!.addEventListener('click', () => {
        openDeleteNodesDialog({
          repo: this.repo,
          blockIds: [node.blockId],
          label: splitDisplayTitle(node.title).primary,
          onDeleted: () => {
            if (this.selectedBlockId === node.blockId) this.selectedBlockId = null;
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });
    } else {
      // FSRS Card rendering (QA / Text Cloze / Formula Cloze / Image Occlusion)
      const group = node.clozeGroup ?? 1;
      if (node.clozeKind === 'formula' && node.formulaCloze) {
        const fStage = document.createElement('div');
        fStage.className = 'mf-formula-stage';
        fStage.innerHTML = renderFormulaClozeHtml(node.formulaCloze, group, this.revealed);
        container.appendChild(fStage);
      } else if (node.clozeKind === 'image' && node.imageCloze) {
        const imgBox = document.createElement('div');
        imgBox.style.textAlign = 'center';
        imgBox.appendChild(buildImageOcclusionElement(node.imageCloze, group, this.revealed));
        container.appendChild(imgBox);
      } else {
        const front = document.createElement('div');
        front.className = 'mf-prose';
        front.innerHTML = renderMemoMarkdownHtml(node.frontMd || node.title, {
          clozeGroup: node.clozeKind === 'text' ? group : undefined,
          revealCloze: this.revealed,
        });
        container.appendChild(front);
      }

      if (this.revealed && node.backMd) {
        const ans = document.createElement('div');
        ans.className = 'mf-answer-box';
        ans.innerHTML = renderMemoMarkdownHtml(node.backMd);
        container.appendChild(ans);
      }

      if (!this.revealed) {
        const revealBar = document.createElement('div');
        revealBar.className = 'mf-action-bar';
        revealBar.innerHTML = `
          <button class="mf-btn mf-btn--primary" id="mf-reveal-btn" type="button">显示答案 (Space)</button>
          <button class="mf-btn" id="mf-card-skip" title="今天跳过，自动拉取后续补位 (Alt+K)" type="button">⏭ 跳过补位</button>
          <select class="mf-select" id="mf-card-snooze" title="快捷推迟 (SuperMemo Ctrl+J)">
            <option value="">快捷延迟…</option>
            <option value="1">延迟 +1天</option>
            <option value="3">延迟 +3天</option>
            <option value="7">延迟 +7天</option>
          </select>
          <button class="mf-btn" id="mf-card-ai" type="button">发给 AI 讲解</button>
          <button class="mf-btn" id="mf-card-jump" type="button">打开原思源块</button>
          <button class="mf-btn mf-btn--danger" id="mf-card-delete" type="button">🗑 删除</button>
        `;
        container.appendChild(revealBar);
        revealBar.querySelector('#mf-reveal-btn')!.addEventListener('click', () => {
          this.revealed = true;
          void this.render();
        });
        revealBar.querySelector('#mf-card-skip')!.addEventListener('click', () => void this.handleSkipNode(node.blockId));
        (revealBar.querySelector('#mf-card-snooze') as HTMLSelectElement).addEventListener('change', async (e) => {
          const days = Number((e.target as HTMLSelectElement).value);
          if (!days) return;
          await this.repo.snoozeNode(node.blockId, days);
          if (this.selectedBlockId === node.blockId) this.selectedBlockId = null;
          showMessage(`已将该卡片推迟 ${days} 天（不改写底层记忆模型）`);
          this.callbacks.onStateChanged();
          await this.render();
        });
        revealBar.querySelector('#mf-card-ai')!.addEventListener('click', () => {
          openAiExplanationModal({
            repo: this.repo,
            sourceBlockId: node.sourceAnchor?.blockId || node.blockId,
            pdfAsset: node.sourceAnchor?.pdfAsset ?? null,
            pdfPage: node.sourceAnchor?.pdfPage ?? null,
            autoRequestOnOpen: true,
            onMutated: () => {
              this.callbacks.onStateChanged();
              void this.render();
            },
          });
        });
        revealBar.querySelector('#mf-card-jump')!.addEventListener('click', () =>
          this.callbacks.onOpenBlock(node.sourceAnchor?.blockId || node.blockId),
        );
        revealBar.querySelector('#mf-card-delete')!.addEventListener('click', () => {
          openDeleteNodesDialog({
            repo: this.repo,
            blockIds: [node.blockId],
            label: node.title,
            onDeleted: () => {
              if (this.selectedBlockId === node.blockId) this.selectedBlockId = null;
              this.revealed = false;
              this.callbacks.onStateChanged();
              void this.render();
            },
          });
        });
      } else {
        const previews = previewFsrsIntervals(
          node.fsrs,
          Date.now(),
          this.repo.state.rules.fsrsRequestRetention,
          this.repo.state.rules.fsrsCustomWeights,
        );
        const grid = document.createElement('div');
        grid.className = 'mf-fsrs-grid';
        const labels: Array<{ rating: FsrsRatingValue; title: string; key: string }> = [
          { rating: 1, title: '重来 Again', key: '1' },
          { rating: 2, title: '困难 Hard', key: '2' },
          { rating: 3, title: '良好 Good', key: '3' },
          { rating: 4, title: '简单 Easy', key: '4' },
        ];
        for (const item of labels) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'mf-fsrs-btn';
          btn.innerHTML = `<strong>[${item.key}] ${item.title}</strong><span class="mf-tabular">${previews[item.rating].label}</span>`;
          btn.addEventListener('click', () => void this.handleRate(node.blockId, item.rating));
          grid.appendChild(btn);
        }
        container.appendChild(grid);
      }
    }
  }

  private renderDraftsView(
    container: HTMLElement,
    drafts: MemoFlowRepository['drafts'],
  ): void {
    const heading = document.createElement('h2');
    heading.className = 'mf-card-title';
    heading.textContent = `AI 伴读待审闪卡草稿（${drafts.length}）`;
    container.appendChild(heading);

    if (drafts.length === 0) {
      const p = document.createElement('p');
      p.style.color = 'var(--b3-theme-on-surface)';
      p.textContent = '暂无待审草稿。在阅读笔记或 PDF 时点击「发给 AI 伴读」，让 Antigravity 讲解并提议制卡后，草稿会出现在这里等待你的最终审核。';
      container.appendChild(p);
      return;
    }

    for (const d of drafts) {
      const card = document.createElement('div');
      card.className = 'mf-draft-card';
      card.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong>${escapeHtml(d.title)}</strong>
          <span class="mf-badge">${escapeHtml(d.clozeKind)} · P${d.priority}</span>
        </div>
        <div class="mf-prose" style="margin-bottom:8px;">${renderMemoMarkdownHtml(d.frontMd)}</div>
        ${d.backMd ? `<div class="mf-answer-box" style="margin-top:0;margin-bottom:10px;">${renderMemoMarkdownHtml(d.backMd)}</div>` : ''}
        ${d.aiNote ? `<div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:10px;">AI 备注：${escapeHtml(d.aiNote)}</div>` : ''}
        <div style="display:flex;gap:8px;">
          <button class="mf-btn mf-btn--primary" data-approve="${escapeHtml(d.id)}" type="button">批准并写入思源 + FSRS 队列</button>
          <button class="mf-btn mf-btn--danger" data-discard="${escapeHtml(d.id)}" type="button">丢弃草稿</button>
        </div>
      `;
      card.querySelector('[data-approve]')!.addEventListener('click', async () => {
        await this.repo.approveDraft(d.id);
        showMessage(`草稿「${d.title}」已写入思源并加入 FSRS-6 复习队列`);
        this.callbacks.onStateChanged();
        await this.render();
      });
      card.querySelector('[data-discard]')!.addEventListener('click', async () => {
        await this.repo.discardDraft(d.id);
        showMessage('已丢弃草稿');
        this.callbacks.onStateChanged();
        await this.render();
      });
      container.appendChild(card);
    }
  }

  private async renderDivesView(container: HTMLElement): Promise<void> {
    const heading = document.createElement('h2');
    heading.className = 'mf-card-title';
    heading.textContent = 'Dive 专题深潜（虚拟合集，不移动原笔记）';
    container.appendChild(heading);

    const notebooks = await this.repo.api.listNotebooks().catch(() => []);
    const form = document.createElement('div');
    form.className = 'mf-draft-card';
    form.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:8px;">
        <input id="mf-new-dive-name" class="mf-input" placeholder="新 Dive 专题名（例如：今晚攻坚 · 奇异值分解）" />
        <select id="mf-new-dive-nb" class="mf-select" multiple size="4">
          ${notebooks.map((n) => `<option value="${escapeHtml(n.id)}">笔记本：${escapeHtml(n.name)}</option>`).join('')}
        </select>
        <input id="mf-new-dive-extra" class="mf-input" placeholder="可选：额外包含的思源文档/块 ID（逗号分隔）" />
        <div>
          <button id="mf-create-dive-btn" class="mf-btn mf-btn--primary" type="button">创建 Dive 专题</button>
        </div>
      </div>
    `;
    container.appendChild(form);

    form.querySelector('#mf-create-dive-btn')!.addEventListener('click', async () => {
      const name = (form.querySelector('#mf-new-dive-name') as HTMLInputElement).value.trim();
      const nbSel = form.querySelector('#mf-new-dive-nb') as HTMLSelectElement;
      const extra = (form.querySelector('#mf-new-dive-extra') as HTMLInputElement).value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const selectedNbs = [...nbSel.selectedOptions].map((o) => o.value);
      const sources = [...selectedNbs, ...extra];
      if (!name || sources.length === 0) {
        showMessage('请填写专题名并至少选择一个笔记本或文档 ID', 3000, 'error');
        return;
      }
      const dive = await this.repo.createDive(name, sources);
      this.activeDiveId = dive.id;
      this.view = 'flow';
      showMessage(`已创建 Dive「${dive.name}」并切换为专题深潜流`);
      await this.render();
    });

    for (const d of Object.values(this.repo.state.dives)) {
      const item = document.createElement('div');
      item.className = 'mf-dive-item';
      item.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div>
            <strong>${escapeHtml(d.name)}</strong>
            <div style="font-size:12px;color:var(--b3-theme-on-surface);">包含 ${d.sourceIds.length} 个来源节点</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="mf-btn mf-btn--primary" data-enter-dive="${escapeHtml(d.id)}" type="button">进入 Dive Flow</button>
            <button class="mf-btn mf-btn--danger" data-del-dive="${escapeHtml(d.id)}" type="button">删除</button>
          </div>
        </div>
      `;
      item.querySelector('[data-enter-dive]')!.addEventListener('click', () => {
        this.activeDiveId = d.id;
        this.view = 'flow';
        void this.render();
      });
      item.querySelector('[data-del-dive]')!.addEventListener('click', () => {
        openDeleteDiveDialog({
          repo: this.repo,
          diveId: d.id,
          name: d.name,
          onDeleted: () => {
            if (this.activeDiveId === d.id) this.activeDiveId = null;
            this.callbacks.onStateChanged();
            void this.render();
          },
        });
      });
      container.appendChild(item);
    }
  }

  private async renderAutomationView(container: HTMLElement): Promise<void> {
    const auto = this.repo.state.automation;
    const notebooks = await this.repo.api.listNotebooks().catch(() => []);

    const heading = document.createElement('h2');
    heading.className = 'mf-card-title';
    heading.textContent = '全自动化渐进学习设置';
    container.appendChild(heading);

    const card = document.createElement('div');
    card.className = 'mf-draft-card';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.gap = '14px';
    card.innerHTML = `
      <label style="display:flex;justify-content:space-between;align-items:center;gap:12px;cursor:pointer;">
        <div>
          <strong>AI 伴读零点击自动跟随（Auto-Track）</strong>
          <div style="font-size:12px;color:var(--b3-theme-on-surface);">在思源里点击段落、划选文字或贴入 PDF 截图后，自动防抖同步给 Antigravity，不用再按快捷键。</div>
        </div>
        <input id="mf-auto-track" type="checkbox" ${auto.autoTrackAnchor ? 'checked' : ''} />
      </label>

      <div style="border-top:1px solid var(--b3-border-color);padding-top:12px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input id="mf-auto-postpone" type="checkbox" ${auto.autoPostponeEnabled ? 'checked' : ''} />
          <div>
            <strong>断签积压每日自动防崩盘顺延（保护 P0~P2，可随时撤销）</strong>
            <div style="font-size:12px;color:var(--b3-theme-on-surface);">低优先级逾期项达到阈值时，每天自动顺延一次，不改写 FSRS 基础记忆模型。</div>
          </div>
        </label>
        <label style="font-size:12px;display:flex;align-items:center;gap:6px;">
          触发阈值
          <input id="mf-auto-threshold" type="number" min="5" max="200" value="${auto.autoPostponeThreshold}" class="mf-input" style="width:72px;" />
          条
        </label>
      </div>

      <div style="border-top:1px solid var(--b3-border-color);padding-top:12px;">
        <strong>自动监控入队的笔记本（新笔记自动进渐进流）</strong>
        <div style="font-size:12px;color:var(--b3-theme-on-surface);margin:4px 0 8px;">勾选后，你在这些笔记本里新建的任何文档都会自动按继承优先级加入渐进队列（已 Dismiss 的不会重复入队）。</div>
        <div id="mf-auto-nbs" style="display:flex;flex-wrap:wrap;gap:10px;">
          ${notebooks
            .map(
              (n) => `
              <label style="display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border:1px solid var(--b3-border-color);border-radius:7px;font-size:13px;cursor:pointer;">
                <input type="checkbox" data-watch-nb="${escapeHtml(n.id)}" ${auto.watchedNotebookIds.includes(n.id) ? 'checked' : ''} />
                ${escapeHtml(n.name)}
              </label>
            `,
            )
            .join('')}
        </div>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;border-top:1px solid var(--b3-border-color);padding-top:12px;">
        <button id="mf-auto-save" class="mf-btn mf-btn--primary" type="button">保存自动化配置</button>
        <button id="mf-auto-sweep" class="mf-btn" type="button">立即执行一次自动巡检</button>
      </div>
    `;
    container.appendChild(card);

    card.querySelector('#mf-auto-save')!.addEventListener('click', async () => {
      const watchedNbs = [...card.querySelectorAll<HTMLInputElement>('input[data-watch-nb]:checked')].map(
        (el) => el.dataset.watchNb!,
      );
      await this.repo.updateAutomation({
        autoTrackAnchor: (card.querySelector('#mf-auto-track') as HTMLInputElement).checked,
        autoPostponeEnabled: (card.querySelector('#mf-auto-postpone') as HTMLInputElement).checked,
        autoPostponeThreshold: Math.max(5, Number((card.querySelector('#mf-auto-threshold') as HTMLInputElement).value) || 25),
        watchedNotebookIds: watchedNbs,
      });
      showMessage('自动化配置已保存');
      this.callbacks.onStateChanged();
    });

    card.querySelector('#mf-auto-sweep')!.addEventListener('click', async () => {
      const res = await this.repo.runAutomationSweep();
      showMessage(`自动巡检完成：新入队 ${res.autoEnrolledIds.length} 条，自动顺延 ${res.autoPostponedCount} 条`);
      this.callbacks.onStateChanged();
      await this.render();
    });
  }

  private openQuickExtractDialog(sourceBlockId: string, initialText: string, priority: PushQueuePriority): void {
    const dialog = new Dialog({
      title: '原地摘录为渐进子节点（Extract）',
      content: `<div style="padding:16px;display:flex;flex-direction:column;gap:10px;">
        <input id="mf-ex-title" class="mf-input" placeholder="摘录标题（可选）" />
        <textarea id="mf-ex-text" class="mf-textarea"></textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="mf-ex-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-ex-ok" class="mf-btn mf-btn--primary" type="button">写入思源并入队 (继承 P${priority})</button>
        </div>
      </div>`,
      width: '560px',
    });
    const textEl = dialog.element.querySelector('#mf-ex-text') as HTMLTextAreaElement;
    const titleEl = dialog.element.querySelector('#mf-ex-title') as HTMLInputElement;
    textEl.value = initialText;
    dialog.element.querySelector('#mf-ex-cancel')!.addEventListener('click', () => dialog.destroy());
    dialog.element.querySelector('#mf-ex-ok')!.addEventListener('click', async () => {
      try {
        await this.repo.extractFromBlock(sourceBlockId, textEl.value, { title: titleEl.value });
        showMessage('已生成原地摘录并加入渐进队列');
        dialog.destroy();
        this.callbacks.onStateChanged();
        await this.render();
      } catch (err) {
        showMessage(err instanceof Error ? err.message : String(err), 3000, 'error');
      }
    });
  }

  private openQuickTextClozeDialog(
    sourceBlockId: string,
    fullMarkdown: string,
    selectedText: string,
    priority: PushQueuePriority,
  ): void {
    const initialFront =
      selectedText && fullMarkdown.includes(selectedText)
        ? wrapSelectionAsTextCloze(
            fullMarkdown,
            fullMarkdown.indexOf(selectedText),
            fullMarkdown.indexOf(selectedText) + selectedText.length,
            1,
          )
        : fullMarkdown;

    const dialog = new Dialog({
      title: '文本挖空制卡（Text Cloze）',
      content: `<div style="padding:16px;display:flex;flex-direction:column;gap:10px;">
        <input id="mf-tc-title" class="mf-input" placeholder="卡片标题" value="${escapeHtml(selectedText.slice(0, 32) || '文本挖空卡')}" />
        <div style="font-size:12px;color:var(--b3-theme-on-surface);">语法：使用 {{c1::答案}} 或 {{c1::答案::提示}} 标记挖空</div>
        <textarea id="mf-tc-front" class="mf-textarea"></textarea>
        <textarea id="mf-tc-back" class="mf-textarea" style="min-height:54px;" placeholder="补充解析（可选）"></textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="mf-tc-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-tc-ok" class="mf-btn mf-btn--primary" type="button">创建挖空 FSRS 卡</button>
        </div>
      </div>`,
      width: '600px',
    });
    const titleEl = dialog.element.querySelector('#mf-tc-title') as HTMLInputElement;
    const frontEl = dialog.element.querySelector('#mf-tc-front') as HTMLTextAreaElement;
    const backEl = dialog.element.querySelector('#mf-tc-back') as HTMLTextAreaElement;
    frontEl.value = initialFront;

    dialog.element.querySelector('#mf-tc-cancel')!.addEventListener('click', () => dialog.destroy());
    dialog.element.querySelector('#mf-tc-ok')!.addEventListener('click', async () => {
      try {
        await this.repo.createClozeCard(sourceBlockId, {
          title: titleEl.value,
          clozeKind: frontEl.value.includes('{{c') ? 'text' : 'qa',
          frontMd: frontEl.value,
          backMd: backEl.value,
          priority,
        });
        showMessage('已创建 FSRS-6 卡片并写入思源');
        dialog.destroy();
        this.callbacks.onStateChanged();
        await this.render();
      } catch (err) {
        showMessage(err instanceof Error ? err.message : String(err), 3000, 'error');
      }
    });
  }

  private openPostponeDialog(): void {
    let selectedMinutes = this.sessionTimeBudgetMinutes ?? this.repo.state.rules.dailyTimeBudgetMinutes ?? 30;
    const canUndo = Boolean(this.repo.state.lastPostponeUndo);

    const dialog = new Dialog({
      title: '⚖ 智能时间封顶与价值顺延（不求全员复习，死保高优与考试）',
      content: `<div id="mf-pp-root" style="padding:16px;display:flex;flex-direction:column;gap:12px;"></div>`,
      width: '580px',
    });

    const root = dialog.element.querySelector('#mf-pp-root') as HTMLDivElement;

    const renderModal = () => {
      const plan = this.repo.previewSmartTimeTriage(selectedMinutes);
      root.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;">
          <strong>今天我最多能抽出：</strong>
          ${[15, 20, 30, 45, 60, 90]
            .map(
              (m) =>
                `<button class="mf-btn ${m === selectedMinutes ? 'mf-btn--primary' : ''}" data-pp-min="${m}" style="padding:4px 10px;font-size:12px;" type="button">${m} 分钟</button>`,
            )
            .join('')}
        </div>
        <p style="margin:0;font-size:13px;line-height:1.6;">
          ${escapeHtml(plan.summary)}
        </p>
        <div style="font-size:12px;color:var(--b3-theme-on-surface);">
          排序原则：① 短期学习步 & 活跃考试目标最优先 → ② 高优先级 P0~P2 → ③ 低稳定度高遗忘风险卡优先于成熟老卡（高稳定老卡晚 1~2 天几乎不掉留存）→ ④ 溢出项平滑填入未来负荷最低的空闲天，绝不堆爆明天。
        </div>
        <div style="max-height:200px;overflow-y:auto;font-size:12px;border:1px solid var(--b3-border-color);border-radius:8px;padding:8px;">
          ${
            plan.deferredChanges.length === 0
              ? '今日内容完全在你的可用时间预算内，无需顺延！'
              : plan.deferredChanges
                  .slice(0, 30)
                  .map((c) => `<div style="padding:2px 0;">P${c.priority} · ${escapeHtml(c.title)} → 谷值顺延 <strong>+${c.shiftDays} 天</strong></div>`)
                  .join('')
          }
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <div>
            ${canUndo ? '<button id="mf-pp-undo" class="mf-btn mf-btn--danger" type="button">撤销上次顺延</button>' : ''}
          </div>
          <div style="display:flex;gap:8px;">
            <button id="mf-pp-cancel" class="mf-btn" type="button">关闭</button>
            <button id="mf-pp-apply" class="mf-btn mf-btn--primary" type="button" ${plan.deferredChanges.length === 0 ? 'disabled' : ''}>应用智能控量顺延 (${plan.deferredChanges.length})</button>
          </div>
        </div>
      `;

      root.querySelectorAll<HTMLButtonElement>('[data-pp-min]').forEach((b) => {
        b.addEventListener('click', () => {
          selectedMinutes = Number(b.dataset.ppMin);
          renderModal();
        });
      });

      root.querySelector('#mf-pp-cancel')!.addEventListener('click', () => dialog.destroy());
      root.querySelector('#mf-pp-apply')!.addEventListener('click', async () => {
        await this.repo.updateRules({ dailyTimeBudgetMinutes: selectedMinutes });
        const res = await this.repo.applySmartTimeTriage(selectedMinutes);
        showMessage(res.summary, 5000);
        dialog.destroy();
        this.callbacks.onStateChanged();
        await this.render();
      });
      root.querySelector('#mf-pp-undo')?.addEventListener('click', async () => {
        const restored = await this.repo.undoLastPostpone();
        showMessage(`已无损撤销顺延，恢复 ${restored} 条节点到期日`);
        dialog.destroy();
        this.callbacks.onStateChanged();
        await this.render();
      });
    };

    renderModal();
  }
}
