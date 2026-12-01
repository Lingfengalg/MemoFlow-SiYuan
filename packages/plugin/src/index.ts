import {
  Dialog,
  getActiveEditor,
  getFrontend,
  openMobileFileById,
  openTab,
  Plugin,
  showMessage,
  type IProtyle,
} from 'siyuan';
import {
  formatIntervalShort,
  PUSH_QUEUE_PRIORITIES,
  scheduleReadingAdvance,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import 'katex/dist/katex.min.css';
import './ui/styles.css';
import { SiYuanKernelClient } from './siyuan-api.js';
import { MemoFlowRepository } from './repository.js';
import {
  captureAndUploadPdfPageForAi,
  findOpenNativePdfContext,
  resolvePdfAssetForOuterElement,
} from './native-pdf-helper.js';
import { FlowWorkspaceController } from './ui/FlowWorkspace.js';
import { DockPanelController } from './ui/DockPanel.js';
import { openFormulaClozeModal, openImageClozeModal } from './ui/ClozeModal.js';
import {
  extractCleanSelectionText,
  openAiExplanationModal,
  openQuickSelectionToCardDialog,
} from './ui/AiExplanationModal.js';
import { openDeleteNodesDialog } from './ui/DeleteConfirmModal.js';
import { openExternalImportModal } from './ui/ExternalImportModal.js';
import { openPdfAnnotationsModal } from './ui/PdfAnnotationsModal.js';
import { openPdfAutoImportModal } from './ui/PdfAutoImportModal.js';
import { openQuickCardReviewDialog } from './ui/QuickCardReviewModal.js';
import { openSplitMarkdownModal } from './ui/SplitMarkdownModal.js';
import { escapeHtml, splitDisplayTitle } from './ui/render-helpers.js';

const FLOW_TAB_TYPE = 'memoflow_flow_tab';
const DOCK_TYPE = 'memoflow_dock';

const ICON_SVG = `<symbol id="iconMemoFlow" viewBox="0 0 32 32">
  <rect x="4" y="4" width="24" height="24" rx="5" fill="#1b7a43"/>
  <path d="M9 22V10h3.1l3.9 6.6L19.9 10H23v12h-2.8v-7.5L16.9 20h-1.8l-3.3-5.5V22H9z" fill="#f6f7f4"/>
</symbol>`;

export default class MemoFlowSiYuanPlugin extends Plugin {
  private repo!: MemoFlowRepository;
  private isMobile = false;
  private dockController: DockPanelController | null = null;
  private flowControllers = new Set<FlowWorkspaceController>();
  private autoTrackTimer: number | null = null;
  private autoSweepTimer: number | null = null;
  private pdfObserver: MutationObserver | null = null;
  private pdfScanTimer: number | null = null;
  private lastTrackedSignature = '';

  private scheduleAutoTrack = () => {
    if (!this.repo?.state?.automation?.autoTrackAnchor) return;
    if (this.autoTrackTimer !== null) window.clearTimeout(this.autoTrackTimer);
    const delay = Math.max(400, this.repo.state.automation.autoTrackDebounceMs || 900);
    this.autoTrackTimer = window.setTimeout(() => {
      this.autoTrackTimer = null;
      void this.runAutoTrackOnce();
    }, delay);
  };

  private onProtyleActivity = (e?: CustomEvent) => {
    this.scheduleAutoTrack();
    const protyle = (e?.detail as { protyle?: IProtyle } | undefined)?.protyle;
    if (protyle) {
      this.mountNativeReadingBarForProtyle(protyle);
    } else {
      this.syncActiveNativeReadingBar();
    }
    void this.dockController?.render();
  };

  private onDocumentPointerOrKey = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest('.protyle-wysiwyg')) return;
    this.scheduleAutoTrack();
  };

  /**
   * Intercepts clicks on rendered `assets/*.pdf` (and other `assets/*`) links inside MemoFlow panels
   * so they ALWAYS open inside SiYuan's built-in native PDF/asset tab instead of launching an external browser!
   */
  private onDocumentMemoLinkClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const pdfLink = target.closest<HTMLElement>('[data-mf-pdf-asset]');
    if (pdfLink) {
      e.preventDefault();
      e.stopPropagation();
      const assetPath = pdfLink.dataset.mfPdfAsset;
      const page = Math.max(1, Number(pdfLink.dataset.mfPdfPage) || 1);
      if (assetPath) this.openPdfInSiYuan(assetPath, page);
      return;
    }
    const assetLink = target.closest<HTMLElement>('[data-mf-asset-path]');
    if (assetLink) {
      e.preventDefault();
      e.stopPropagation();
      const assetPath = assetLink.dataset.mfAssetPath?.replace(/^\/+/, '');
      if (assetPath && !this.isMobile) {
        openTab({ app: this.app, asset: { path: assetPath }, position: 'right' });
      }
    }
  };

  private async runAutoTrackOnce(): Promise<void> {
    if (!this.repo.state.automation.autoTrackAnchor) return;
    const blockId = this.getCurrentCursorBlockId();
    if (!blockId) return;
    const sel = window.getSelection()?.toString().trim() ?? '';
    const sig = `${blockId}::${sel.slice(0, 120)}`;
    if (sig === this.lastTrackedSignature) return;
    this.lastTrackedSignature = sig;
    try {
      await this.repo.captureReadingAnchor(blockId, { selectedText: sel || undefined });
      await this.dockController?.render();
    } catch {
      // Non-fatal background sync
    }
  }

  private onBlockIconClick = (e: CustomEvent) => {
    const detail = e.detail as {
      menu?: { addItem: (item: Record<string, unknown>) => void };
      blockElements?: HTMLElement[];
    };
    const blockId = detail?.blockElements?.[0]?.dataset?.nodeId;
    if (!blockId || !detail.menu) return;

    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：加入渐进阅读队列',
      click: () => void this.handleEnrollBlock(blockId),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：🤖 AI 深度精讲本页（支持划选制卡）',
      click: () => this.openAiExplainForBlock(blockId, false),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：⚡ 划选不懂部分秒存闪卡',
      click: () => this.handleSelectionToCard(blockId),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：发给 Antigravity 伴读',
      click: () => void this.handleCaptureBlock(blockId),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：公式局部挖空制卡',
      click: async () => {
        const live = await this.repo.getLiveBlockContent(blockId);
        const mathMatch = live.markdown.match(/\$\$([\s\S]+?)\$\$|\$([^\n$]+?)\$/);
        openFormulaClozeModal({
          repo: this.repo,
          sourceBlockId: blockId,
          initialLatex: mathMatch?.[1] || mathMatch?.[2] || undefined,
          onCreated: () => void this.refreshAllViews(),
        });
      },
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：图片/PDF 遮挡制卡',
      click: async () => {
        const live = await this.repo.getLiveBlockContent(blockId);
        openImageClozeModal({
          repo: this.repo,
          sourceBlockId: blockId,
          assetPaths: live.images,
          onCreated: () => void this.refreshAllViews(),
        });
      },
    });
  };

  private onEditorTitleIconClick = (e: CustomEvent) => {
    const detail = e.detail as {
      menu?: { addItem: (item: Record<string, unknown>) => void };
      data?: { rootID?: string };
    };
    const rootId = detail?.data?.rootID;
    if (!rootId || !detail.menu) return;

    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：整篇文档加入渐进阅读 (Topic)',
      click: () => void this.handleEnrollBlock(rootId),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：按标题一键拆分长文入队 (Split)',
      click: () =>
        void openSplitMarkdownModal({
          repo: this.repo,
          sourceBlockId: rootId,
          onSplitDone: ({ diveId }) => {
            void this.refreshAllViews();
            this.openFlowWorkspace({ diveId, view: 'flow' });
          },
        }),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：休眠/恢复此文档分支',
      click: async () => {
        const asleep = await this.repo.toggleInactiveBranch(rootId);
        showMessage(asleep ? '已休眠此文档分支（退出推送流但保留资料）' : '已恢复此文档分支进入渐进推送流');
        await this.refreshAllViews();
      },
    });
  };

  /**
   * Hooks SiYuan's official `open-menu-fileannotationref` event:
   * Right-clicking ANY pasted native PDF annotation ref (`<<assets/xxx.pdf/id "text">>`) inside SiYuan
   * immediately offers 1-click MemoFlow Flashcard / Incremental Excerpt / AI Deep Explanation!
   */
  private onFileAnnotationRefMenu = (e: CustomEvent) => {
    const detail = e.detail as {
      menu?: { addItem: (item: Record<string, unknown>) => void };
      element?: HTMLElement;
      protyle?: IProtyle;
    };
    if (!detail?.menu) return;
    const refEl = detail.element;
    const rawId = refEl?.getAttribute('data-id') || '';
    const refText = refEl?.textContent?.trim() || '';
    const hostBlockId =
      refEl?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId ||
      detail.protyle?.block?.rootID ||
      this.getActiveRootDocId();
    if (!hostBlockId) return;

    const refMd = rawId ? `<<${rawId} "${refText.replace(/"/g, "'") || 'PDF 标注'}">>` : refText;
    const fullText = refText ? `${refText}\n\n来源 PDF 标注：${refMd}` : refMd;
    const pdfAsset = rawId.includes('.pdf/') ? rawId.slice(0, rawId.indexOf('.pdf/') + 4) : null;

    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：⚡ 将此 PDF 标注转为 FSRS 闪卡',
      click: () => {
        const node = this.repo.state.nodes[hostBlockId];
        openQuickSelectionToCardDialog({
          repo: this.repo,
          sourceBlockId: hostBlockId,
          initialSelection: fullText,
          defaultTitle: refText.slice(0, 36) || 'PDF 标注闪卡',
          defaultPriority: node?.effectivePriority ?? 2,
          sourceLabel: '来自思源原生 PDF 标注',
          onCreated: () => void this.refreshAllViews(),
        });
      },
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：✂ 将此 PDF 标注加入渐进摘录',
      click: async () => {
        try {
          await this.repo.extractFromBlock(hostBlockId, fullText, { title: refText.slice(0, 42) || 'PDF 标注摘录' });
          showMessage('已将该 PDF 标注加入渐进阅读队列');
          await this.refreshAllViews();
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
        }
      },
    });
    const rawAnnoId = rawId.includes('.pdf/') ? rawId.slice(rawId.indexOf('.pdf/') + 5) : '';
    const askAiOnPdfRef = async (summarizeCards: boolean) => {
      let page = 1;
      let rect: [number, number, number, number] | null = null;
      if (pdfAsset && rawAnnoId) {
        const annos = await this.repo.api.getFileAnnotations(pdfAsset).catch(() => []);
        const hit = annos.find((a) => a.id === rawAnnoId);
        if (hit) {
          page = hit.page;
          if (hit.isRect && hit.rect) rect = hit.rect;
        }
      }
      let pageImg: string | null = null;
      let cropImg: string | null = null;
      if (pdfAsset) {
        const cap = await captureAndUploadPdfPageForAi(this.repo, {
          pdfAsset,
          pageNumber: page,
          pdfRect: rect,
        }).catch(() => null);
        if (cap) {
          pageImg = cap.fullPageAsset;
          cropImg = cap.cropAsset;
        }
      }
      const cardClause = summarizeCards
        ? '，**同时直接针对我的这个困惑调用 propose_draft_cards 总结提炼 2~4 张高质量原子闪卡送到我的 MemoFlow 草稿箱**'
        : '';
      const q = `请重点详细讲解我在 PDF 第 ${page} 页标注的这部分内容（已附高清页图${cropImg ? '与标注区域特写' : ''}），用通俗直觉+公式拆解帮我彻底理解并调用 publish_ai_explanation 写回思源${cardClause}：\n\n${refText || fullText}`;
      openAiExplanationModal({
        repo: this.repo,
        sourceBlockId: hostBlockId,
        pdfAsset,
        pdfPage: page,
        initialPageImageAsset: pageImg,
        extraImageAssets: cropImg ? [cropImg] : [],
        initialSelectedText: fullText,
        initialQuestion: q,
        autoRequestOnOpen: true,
        onMutated: () => void this.refreshAllViews(),
      });
    };

    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：🤖 让 AI 深度精讲此标注（附高清原图）',
      click: () => void askAiOnPdfRef(false),
    });
    detail.menu.addItem({
      icon: 'iconMemoFlow',
      label: 'MemoFlow：🪄 让 AI 解惑并直接总结成闪卡',
      click: () => void askAiOnPdfRef(true),
    });
  };

  onload(): void {
    const fe = getFrontend();
    this.isMobile = fe === 'mobile' || fe === 'browser-mobile';
    this.addIcons(ICON_SVG);

    const api = new SiYuanKernelClient({ baseUrl: '' });
    this.repo = new MemoFlowRepository(api);

    // 1. Register Desktop Custom Tab for Foliole Unified Flow Workspace
    this.addTab({
      type: FLOW_TAB_TYPE,
      init: (custom) => {
        const ctrl = new FlowWorkspaceController(custom.element as HTMLElement, this.repo, {
          app: this.app,
          onOpenBlock: (id) => this.openBlockInSiYuan(id),
          onOpenPdf: (path, page) => this.openPdfInSiYuan(path, page),
          onStateChanged: () => void this.refreshAllViews(),
        });
        this.flowControllers.add(ctrl);
        const initData = (custom.data ?? {}) as { diveId?: string | null; view?: 'flow' | 'queue' | 'tree' | 'exams' | 'drafts' | 'dives' | 'automation' };
        void ctrl.mount(initData);
        custom.destroy = () => {
          ctrl.destroy();
          this.flowControllers.delete(ctrl);
        };
      },
    });

    // 2. Register Sidebar Dock (works on BOTH Desktop & Android/iOS Mobile!)
    this.addDock({
      type: DOCK_TYPE,
      config: {
        position: 'RightTop',
        size: { width: 290, height: 0 },
        icon: 'iconMemoFlow',
        title: 'MemoFlow',
      },
      data: {},
      init: (dock) => {
        this.dockController = new DockPanelController(dock.element as HTMLElement, this.repo, {
          getActiveDocId: () => this.getActiveRootDocId(),
          onOpenBlockInSiYuan: (id) => this.openBlockInSiYuan(id),
          onOpenPdfInSiYuan: (path, page) => this.openPdfInSiYuan(path, page),
          onOpenNextNatively: (excludeId) => this.openNextQueueItemNatively(excludeId),
          onEnrollActiveDoc: () => this.handleEnrollActiveDoc(),
          onSplitActiveDoc: () => {
            const rootId = this.getActiveRootDocId();
            if (!rootId) {
              showMessage('请先在思源打开一篇文档', 3000, 'error');
              return;
            }
            void openSplitMarkdownModal({
              repo: this.repo,
              sourceBlockId: rootId,
              onSplitDone: () => void this.refreshAllViews(),
            });
          },
          onExtractSelection: () => this.handleExtractActiveSelection(),
          onSelectionToCard: () => this.handleSelectionToCard(),
          onOpenAiExplain: (blockId) => this.openAiExplainForBlock(blockId ?? undefined, false),
          onOpenPdfAnnotations: (blockId, pdfAsset) => this.openPdfAnnotationsForBlock(blockId, pdfAsset),
          onOpenFlow: (opts) => this.openFlowWorkspace(opts),
          onOpenPdfAutoImport: () => this.openPdfAutoImport(),
          onOpenExternalImport: () =>
            void openExternalImportModal({
              repo: this.repo,
              onImported: ({ diveId }) => {
                void this.refreshAllViews();
                this.openFlowWorkspace({ diveId, view: 'flow' });
              },
            }),
          onCaptureCurrentBlock: () => this.handleCaptureActiveBlock(),
          onStateChanged: () => void this.refreshAllViews(),
        });
        void this.dockController.render();
      },
      destroy: () => {
        this.dockController?.destroy();
        this.dockController = null;
      },
    });

    // 3. Top bar button
    this.addTopBar({
      icon: 'iconMemoFlow',
      title: '打开 MemoFlow 渐进学习工作台',
      position: 'right',
      callback: () => this.openFlowWorkspace({ view: 'flow' }),
    });

    // 4. Document breadcrumb quick-enroll button
    if (typeof this.addBreadcrumbButton === 'function') {
      this.addBreadcrumbButton({
        id: 'memoflow-enroll-doc',
        icon: 'iconMemoFlow',
        title: '加入 MemoFlow 渐进阅读队列',
        callback: (_ev, protyle) => {
          const rootId = protyle?.block?.rootID;
          if (rootId) void this.handleEnrollBlock(rootId);
        },
      });
    }

    // 5. Global Commands / Shortcuts
    this.addCommand({
      langKey: 'openFlow',
      hotkey: '⌥⇧M',
      callback: () => this.openFlowWorkspace({ view: 'flow' }),
    });
    this.addCommand({
      langKey: 'enrollReading',
      hotkey: '⌥⇧R',
      callback: () => void this.handleEnrollActiveBlock(),
    });
    this.addCommand({
      langKey: 'extractSelection',
      hotkey: '⌥⇧E',
      callback: () => void this.handleExtractActiveSelection(),
    });
    this.addCommand({
      langKey: 'sendToAi',
      hotkey: '⌥⇧A',
      callback: () => void this.handleCaptureActiveBlock(),
    });
    this.addCommand({
      langKey: 'importPdfAuto',
      hotkey: '⌥⇧P',
      callback: () => this.openPdfAutoImport(),
    });
    this.addCommand({
      langKey: 'nativeAdvanceNext',
      hotkey: '⌥⇧N',
      callback: () => void this.handleNativeAdvanceActiveDoc(),
    });
    this.addCommand({
      langKey: 'nativeSkipNext',
      hotkey: '⌥⇧K',
      callback: () => void this.handleNativeSkipActiveDoc(),
    });
    this.addCommand({
      langKey: 'openAiExplain',
      hotkey: '⌥⇧G',
      callback: () => this.openAiExplainForBlock(undefined, false),
    });
    this.addCommand({
      langKey: 'selectionToCard',
      hotkey: '⌥⇧C',
      callback: () => this.handleSelectionToCard(),
    });

    // 6. Native SiYuan block menu, document title menu, PDF annotation ref menu & zero-click Auto-Track listeners
    this.eventBus.on('click-blockicon', this.onBlockIconClick);
    this.eventBus.on('click-editortitleicon', this.onEditorTitleIconClick);
    this.eventBus.on('open-menu-fileannotationref', this.onFileAnnotationRefMenu);
    this.eventBus.on('open-asset', this.scheduleNativePdfToolbarScan);
    this.eventBus.on('click-pdf', this.scheduleNativePdfToolbarScan);
    this.eventBus.on('switch-protyle', this.onProtyleActivity);
    this.eventBus.on('loaded-protyle-static', this.onProtyleActivity);
    document.addEventListener('pointerup', this.onDocumentPointerOrKey, true);
    document.addEventListener('keyup', this.onDocumentPointerOrKey, true);
    document.addEventListener('click', this.onDocumentMemoLinkClick, true);

    // 6b. Watch SiYuan native PDF viewers (.pdf__outer) and inject 1-click AI Explain & Summarize-to-Cards buttons!
    if (typeof MutationObserver !== 'undefined') {
      this.pdfObserver = new MutationObserver(() => this.scheduleNativePdfToolbarScan());
      this.pdfObserver.observe(document.body, { childList: true, subtree: true });
      this.scheduleNativePdfToolbarScan();
    }

    // 7. Automatic background sweep (auto-enroll watched notebooks + daily auto-postpone)
    window.setTimeout(() => void this.runBackgroundSweep(true), 3000);
    this.autoSweepTimer = window.setInterval(() => void this.runBackgroundSweep(false), 120_000);
  }

  onunload(): void {
    this.eventBus.off('click-blockicon', this.onBlockIconClick);
    this.eventBus.off('click-editortitleicon', this.onEditorTitleIconClick);
    this.eventBus.off('open-menu-fileannotationref', this.onFileAnnotationRefMenu);
    this.eventBus.off('open-asset', this.scheduleNativePdfToolbarScan);
    this.eventBus.off('click-pdf', this.scheduleNativePdfToolbarScan);
    this.eventBus.off('switch-protyle', this.onProtyleActivity);
    this.eventBus.off('loaded-protyle-static', this.onProtyleActivity);
    document.removeEventListener('pointerup', this.onDocumentPointerOrKey, true);
    document.removeEventListener('keyup', this.onDocumentPointerOrKey, true);
    document.removeEventListener('click', this.onDocumentMemoLinkClick, true);
    if (this.autoTrackTimer !== null) window.clearTimeout(this.autoTrackTimer);
    if (this.autoSweepTimer !== null) window.clearInterval(this.autoSweepTimer);
    if (this.pdfScanTimer !== null) window.clearTimeout(this.pdfScanTimer);
    this.pdfObserver?.disconnect();
    this.pdfObserver = null;
    this.dockController?.destroy();
    for (const c of this.flowControllers) c.destroy();
    this.flowControllers.clear();
    document.querySelectorAll('[data-mf-native-bar="1"], [data-mf-pdf-tools="1"], [data-mf-pdf-util-ai="1"]').forEach((el) => el.remove());
  }

  private getActiveRootDocId(): string | null {
    const editor = getActiveEditor(false);
    return editor?.protyle?.block?.rootID || editor?.protyle?.block?.id || null;
  }

  private openPdfInSiYuan(pdfAssetPath: string, page = 1): void {
    const cleanPath = pdfAssetPath.replace(/^\/+/, '');
    if (this.isMobile) {
      window.open(`/${cleanPath}#page=${page}`, '_blank');
      return;
    }
    openTab({
      app: this.app,
      pdf: { path: cleanPath, page: Math.max(1, page) },
      position: 'right',
    });
  }

  private openNextQueueItemNatively(excludeBlockId?: string): void {
    const flow = this.repo.getUnifiedFlow({ mode: 'recommended' });
    const next = flow.queue.find((q) => q.blockId !== excludeBlockId) ?? flow.queue[0];
    if (!next) {
      showMessage('今日队列已全部完成！可在右侧 Dock 点「⏩ 提前多读 +3」或「🔥 今日不限量」继续畅读。');
      return;
    }
    if (next.stream === 'reading') {
      this.openBlockInSiYuan(next.blockId);
    } else {
      openQuickCardReviewDialog({
        repo: this.repo,
        node: next.node,
        onOpenBlockInSiYuan: (id) => this.openBlockInSiYuan(id),
        onRatedAndContinue: () => this.openNextQueueItemNatively(next.blockId),
        onMutated: () => void this.refreshAllViews(),
      });
    }
  }

  private async handleEnrollActiveDoc(): Promise<void> {
    const rootId = this.getActiveRootDocId();
    if (!rootId) {
      showMessage('请先在思源打开一篇文档', 3000, 'error');
      return;
    }
    await this.handleEnrollBlock(rootId);
  }

  private async handleNativeAdvanceActiveDoc(): Promise<void> {
    const rootId = this.getActiveRootDocId();
    const node = rootId ? this.repo.state.nodes[rootId] : null;
    if (!node || node.lifecycle !== 'active') {
      showMessage('当前思源文档不在活跃队列中', 2500);
      return;
    }
    if (this.repo.isSequentialBookNode(node)) {
      const res = await this.repo.completeSequentialChapterAndAdvanceNext(node.blockId);
      showMessage(
        res.nextChapter
          ? `✅ 本节已读完（不再重复推原书）→ 下一节：${splitDisplayTitle(res.nextChapter.title).primary}`
          : '🎉 恭喜！本书所有章节已全部顺序读完！',
      );
      await this.refreshAllViews();
      if (res.nextChapter) {
        this.openBlockInSiYuan(res.nextChapter.blockId);
      } else {
        this.openNextQueueItemNatively(node.blockId);
      }
      return;
    }
    const updated = await this.repo.advanceReading(node.blockId);
    showMessage(`已推进阅读，下次 ${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后重逢`);
    await this.refreshAllViews();
    this.openNextQueueItemNatively(node.blockId);
  }

  private async handleNativeSkipActiveDoc(): Promise<void> {
    const rootId = this.getActiveRootDocId();
    const node = rootId ? this.repo.state.nodes[rootId] : null;
    if (!node || node.lifecycle !== 'active') {
      showMessage('当前思源文档不在活跃队列中', 2500);
      return;
    }
    const isSeq = this.repo.isSequentialBookNode(node);
    const res = await this.repo.skipNodeAndPullNext(node.blockId);
    showMessage(
      res.pulledNode
        ? isSeq
          ? `已跳过此节 → 下一节：${splitDisplayTitle(res.pulledNode.title).primary}`
          : `已跳过今天，提前补位：${splitDisplayTitle(res.pulledNode.title).primary}`
        : isSeq
          ? '已跳过此节（本书已到最后一节）'
          : '已跳过今天（+1 天）',
    );
    await this.refreshAllViews();
    if (res.pulledNode && (res.pulledNode.kind === 'topic' || res.pulledNode.kind === 'excerpt')) {
      this.openBlockInSiYuan(res.pulledNode.blockId);
    } else {
      this.openNextQueueItemNatively(node.blockId);
    }
  }

  private syncActiveNativeReadingBar(): void {
    const editor = getActiveEditor(false);
    if (editor?.protyle) {
      this.mountNativeReadingBarForProtyle(editor.protyle);
    }
  }

  /**
   * Injects a sleek 1-line incremental reading bar inside SiYuan's own native Protyle editor
   * ONLY for enrolled MemoFlow documents, letting users read 100% natively in SiYuan without opening any plugin tab!
   */
  private mountNativeReadingBarForProtyle(protyle: IProtyle): void {
    const hostEl = protyle?.element;
    if (!hostEl) return;
    // Never inject inside MemoFlow's own embedded Protyle preview
    if (hostEl.closest('.mf-protyle-embed')) return;

    const existing = hostEl.querySelector('[data-mf-native-bar="1"]');
    const rootId = protyle.block?.rootID;
    const node = rootId ? this.repo.state.nodes[rootId] : null;

    if (!node || node.lifecycle !== 'active') {
      existing?.remove();
      return;
    }

    const bar = (existing as HTMLDivElement | null) ?? document.createElement('div');
    bar.dataset.mfNativeBar = '1';
    bar.className = 'mf-native-bar';
    const isRead = node.kind === 'topic' || node.kind === 'excerpt';
    const isSeq = this.repo.isSequentialBookNode(node);
    const bookProg = isSeq ? this.repo.getBookProgress(node) : null;
    const nextAdv = isRead && !isSeq ? scheduleReadingAdvance(node, Date.now(), this.repo.state.rules) : null;
    const pdfAsset = node.sourceAnchor?.pdfAsset ?? null;

    const expCount = this.repo.getExplanationsForNode(node.blockId, node.rootDocId).length;
    bar.innerHTML = `
      <span class="mf-badge" style="font-size:11px;" title="${isSeq ? '顺序通读模式：读完本节即结束，不再反复推送原书；只有你记下的摘录和卡片会进入 FSRS 间隔复习' : '渐进阅读模式'}">${
        isSeq && bookProg
          ? `📖 顺序通读 ${bookProg.currentPosition}/${bookProg.totalChapters}`
          : isSeq
            ? '📖 顺序通读'
            : 'MemoFlow 渐进复习'
      }</span>
      <select class="mf-select mf-nb-prio" style="padding:1px 5px;font-size:11px;" title="修改优先级">
        ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${node.effectivePriority === p ? 'selected' : ''}>P${p}</option>`).join('')}
      </select>
      ${
        isSeq
          ? `<button class="mf-btn mf-btn--primary mf-nb-adv" style="padding:2px 9px;font-size:11px;" title="标记本节已读完（不再重复推原书），立刻解锁并跳到下一节" type="button">✅ 读完本节 → 下一节</button>
             <button class="mf-btn mf-nb-reread" style="padding:2px 7px;font-size:11px;" title="仅当这节很难需要几天后再重读整节时点击" type="button">🔁 稍后重读</button>`
          : isRead && nextAdv
            ? `<button class="mf-btn mf-btn--primary mf-nb-adv" style="padding:2px 9px;font-size:11px;" type="button">✅ 推进并跳下一篇 (${formatIntervalShort(nextAdv.intervalMs)})</button>`
            : ''
      }
      <button class="mf-btn mf-nb-skip" style="padding:2px 8px;font-size:11px;" title="${isSeq ? '跳过这一节（例如前言/目录），直接跳到下一节' : '跳过今天，把后续顺延往前补位'}" type="button">${isSeq ? '⏭ 跳过此节' : '⏭ 跳过补位'}</button>
      ${pdfAsset ? `<button class="mf-btn mf-nb-pdf" style="padding:2px 8px;font-size:11px;" type="button">📄 思源原生开 PDF</button><button class="mf-btn mf-nb-pdfanno" style="padding:2px 8px;font-size:11px;" title="一键同步思源原生 PDF 中的高亮与矩形标注入队或转卡" type="button">📌 PDF标注</button>` : ''}
      <button class="mf-btn mf-nb-aiexp" style="padding:2px 8px;font-size:11px;" title="让 AI 对本页做最详细的讲解，并可划选不懂部分一键制卡 (Alt+Shift+G)" type="button">🤖 AI 精讲${expCount > 0 ? ` (${expCount})` : ''}</button>
      <button class="mf-btn mf-nb-selcard" style="padding:2px 8px;font-size:11px;" title="把当前思源文档或 AI 精讲中划选的不懂部分直接存成闪卡 (Alt+Shift+C)" type="button">⚡ 选区转卡</button>
      <button class="mf-btn mf-nb-extract" style="padding:2px 8px;font-size:11px;" type="button">✂ 摘录选区</button>
      ${!isSeq ? `<button class="mf-btn mf-nb-dismiss" style="padding:2px 8px;font-size:11px;" type="button">✔ 消化</button>` : ''}
      <button class="mf-btn mf-btn--danger mf-nb-del" style="padding:2px 8px;font-size:11px;" type="button">🗑 删除</button>
    `;

    if (!existing) {
      const breadcrumb = hostEl.querySelector('.protyle-breadcrumb');
      if (breadcrumb && breadcrumb.parentElement) {
        breadcrumb.insertAdjacentElement('afterend', bar);
      } else {
        hostEl.prepend(bar);
      }
    }

    (bar.querySelector('.mf-nb-prio') as HTMLSelectElement).addEventListener('change', async (e) => {
      const p = Number((e.target as HTMLSelectElement).value) as PushQueuePriority;
      await this.repo.setNodePriority(node.blockId, p);
      showMessage(`已设为 P${p}`);
      await this.refreshAllViews();
    });
    bar.querySelector('.mf-nb-adv')?.addEventListener('click', async () => {
      if (isSeq) {
        const res = await this.repo.completeSequentialChapterAndAdvanceNext(node.blockId);
        showMessage(
          res.nextChapter
            ? `✅ 本节已读完（不再重复推送）→ 下一节：${splitDisplayTitle(res.nextChapter.title).primary}`
            : '🎉 恭喜！本书所有章节已全部顺序读完！',
        );
        await this.refreshAllViews();
        if (res.nextChapter) {
          this.openBlockInSiYuan(res.nextChapter.blockId);
        } else {
          this.openNextQueueItemNatively(node.blockId);
        }
        return;
      }
      const updated = await this.repo.advanceReading(node.blockId);
      showMessage(`已推进！下次 ${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后重逢`);
      await this.refreshAllViews();
      this.openNextQueueItemNatively(node.blockId);
    });
    bar.querySelector('.mf-nb-reread')?.addEventListener('click', async () => {
      const updated = await this.repo.advanceReading(node.blockId);
      showMessage(`已安排稍后重读本节（${formatIntervalShort((updated.dueAt ?? Date.now()) - Date.now())} 后）`);
      await this.refreshAllViews();
      this.openNextQueueItemNatively(node.blockId);
    });
    bar.querySelector('.mf-nb-skip')!.addEventListener('click', async () => {
      const res = await this.repo.skipNodeAndPullNext(node.blockId);
      showMessage(
        res.pulledNode
          ? isSeq
            ? `已跳过此节 → 下一节：${splitDisplayTitle(res.pulledNode.title).primary}`
            : `已跳过今天，提前补位：${splitDisplayTitle(res.pulledNode.title).primary}`
          : isSeq
            ? '已跳过此节（本书已到最后一节）'
            : '已跳过今天（+1 天）',
      );
      await this.refreshAllViews();
      if (res.pulledNode && (res.pulledNode.kind === 'topic' || res.pulledNode.kind === 'excerpt')) {
        this.openBlockInSiYuan(res.pulledNode.blockId);
      } else {
        this.openNextQueueItemNatively(node.blockId);
      }
    });
    bar.querySelector('.mf-nb-pdf')?.addEventListener('click', () => {
      if (pdfAsset) this.openPdfInSiYuan(pdfAsset, node.sourceAnchor?.pdfPage ?? 1);
    });
    bar.querySelector('.mf-nb-pdfanno')?.addEventListener('click', () => {
      this.openPdfAnnotationsForBlock(node.blockId, pdfAsset);
    });
    bar.querySelector('.mf-nb-aiexp')!.addEventListener('click', () => this.openAiExplainForBlock(node.blockId, false));
    bar.querySelector('.mf-nb-selcard')!.addEventListener('click', () => this.handleSelectionToCard(node.blockId));
    bar.querySelector('.mf-nb-extract')!.addEventListener('click', () => void this.handleExtractActiveSelection());
    bar.querySelector('.mf-nb-dismiss')?.addEventListener('click', async () => {
      await this.repo.dismissNode(node.blockId);
      showMessage('已标记消化退出队列');
      await this.refreshAllViews();
      this.openNextQueueItemNatively(node.blockId);
    });
    bar.querySelector('.mf-nb-del')!.addEventListener('click', () => {
      openDeleteNodesDialog({
        repo: this.repo,
        blockIds: [node.blockId],
        label: splitDisplayTitle(node.title).primary,
        onDeleted: () => void this.refreshAllViews(),
      });
    });
  }

  private async runBackgroundSweep(notify: boolean): Promise<void> {
    try {
      const res = await this.repo.runAutomationSweep();
      if (res.autoEnrolledIds.length > 0 || res.autoPostponedCount > 0) {
        await this.refreshAllViews();
        if (notify) {
          const parts: string[] = [];
          if (res.autoEnrolledIds.length > 0) parts.push(`自动入队 ${res.autoEnrolledIds.length} 篇新笔记`);
          if (res.autoPostponedCount > 0) parts.push(`自动温柔顺延 ${res.autoPostponedCount} 条低优先级积压（可撤销）`);
          showMessage(`MemoFlow：${parts.join('，')}`);
        }
      }
    } catch {
      // Non-fatal background sweep
    }
  }

  private openPdfAutoImport(): void {
    void openPdfAutoImportModal({
      repo: this.repo,
      onImported: ({ diveId }) => {
        void this.refreshAllViews();
        this.openFlowWorkspace({ diveId, view: 'flow' });
      },
    });
  }

  private openFlowWorkspace(opts?: { diveId?: string | null; view?: 'flow' | 'queue' | 'tree' | 'exams' | 'drafts' | 'dives' | 'automation' }): void {
    if (this.isMobile) {
      // SiYuan mobile does not support custom tabs; render full-screen responsive Dialog!
      const dialog = new Dialog({
        title: 'MemoFlow 渐进工作台',
        content: '<div id="mf-mobile-flow" style="height:82vh;width:100%;"></div>',
        width: '96vw',
      });
      const el = dialog.element.querySelector('#mf-mobile-flow') as HTMLElement;
      const ctrl = new FlowWorkspaceController(el, this.repo, {
        app: this.app,
        onOpenBlock: (id) => {
          dialog.destroy();
          this.openBlockInSiYuan(id);
        },
        onOpenPdf: (path, page) => {
          dialog.destroy();
          this.openPdfInSiYuan(path, page);
        },
        onStateChanged: () => void this.refreshAllViews(),
      });
      void ctrl.mount(opts);
      return;
    }

    openTab({
      app: this.app,
      custom: {
        id: `${this.name}${FLOW_TAB_TYPE}`,
        icon: 'iconMemoFlow',
        title: 'MemoFlow 渐进工作台',
        data: opts ?? { view: 'flow' },
      },
    });
  }

  private openBlockInSiYuan(blockId: string): void {
    void (async () => {
      const exists = await this.repo.api.getBlockById(blockId).catch(() => null);
      if (!exists) {
        await this.repo.deleteNodes([blockId], { alsoDeleteInSiYuan: false }).catch(() => {});
        showMessage('原思源文档/块已被删除，已自动将该失效条目标记清理出队列');
        await this.refreshAllViews();
        return;
      }
      if (this.isMobile) {
        openMobileFileById(this.app, blockId);
        return;
      }
      openTab({
        app: this.app,
        doc: { id: blockId },
      });
    })();
  }

  private getCurrentCursorBlockId(): string | null {
    const editor = getActiveEditor(false);
    const protyle = editor?.protyle;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      let node: Node | null = sel.anchorNode;
      while (node && node !== document.body) {
        if (node instanceof HTMLElement && node.dataset?.nodeId) {
          return node.dataset.nodeId;
        }
        node = node.parentNode;
      }
    }
    return protyle?.block?.id || protyle?.block?.rootID || null;
  }

  private async handleEnrollBlock(blockId: string): Promise<void> {
    try {
      const node = await this.repo.enrollBlockAsReading(blockId);
      showMessage(`已加入渐进阅读队列：${node.title}（P${node.effectivePriority}）`);
      await this.refreshAllViews();
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  }

  private async handleEnrollActiveBlock(): Promise<void> {
    const id = this.getCurrentCursorBlockId();
    if (!id) {
      showMessage('请先将光标定位到目标思源段落或文档中', 3000, 'error');
      return;
    }
    await this.handleEnrollBlock(id);
  }

  private async handleExtractActiveSelection(): Promise<void> {
    const id = this.getCurrentCursorBlockId();
    const sel = window.getSelection()?.toString().trim() ?? '';
    if (!id || !sel) {
      showMessage('请先在思源文档中划选要摘录的文本', 3000, 'error');
      return;
    }
    try {
      await this.repo.extractFromBlock(id, sel);
      showMessage('已原地生成摘录并加入渐进队列');
      await this.refreshAllViews();
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  }

  private async handleCaptureBlock(blockId: string): Promise<void> {
    try {
      const selectedText = window.getSelection()?.toString().trim() || undefined;
      const anchor = await this.repo.captureReadingAnchor(blockId, { selectedText });
      showMessage(`已同步伴读锚点给 Antigravity（含 ${anchor.assetImages.length} 张插图/裁图）`);
      await this.refreshAllViews();
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  }

  private scheduleNativePdfToolbarScan = () => {
    if (this.pdfScanTimer !== null) return;
    this.pdfScanTimer = window.setTimeout(() => {
      this.pdfScanTimer = null;
      this.injectNativePdfViewerTools();
    }, 220);
  };

  /**
   * Injects 1-click MemoFlow AI buttons DIRECTLY into SiYuan's built-in native PDF viewer toolbar
   * AND into the floating PDF annotation popup (`.pdf__util`), so users reading/annotating in native PDF
   * can ask AI to explain the exact current page OR summarize their confusion straight into FSRS cards!
   */
  private injectNativePdfViewerTools(): void {
    document.querySelectorAll<HTMLElement>('.pdf__outer').forEach((outerEl) => {
      const toolbar = outerEl.querySelector<HTMLElement>('#toolbarViewer');
      if (toolbar && !toolbar.querySelector('[data-mf-pdf-tools="1"]')) {
        const group = document.createElement('div');
        group.dataset.mfPdfTools = '1';
        group.className = 'mf-pdf-native-group';
        group.innerHTML = `
          <button class="mf-pdf-native-btn mf-pdf-native-btn--primary" data-mf-npdf="explain" title="一键捕获当前 PDF 页面（及你刚框选/高亮的标注）发给 AI 做最详细讲解，并支持划选制卡" type="button">🤖 AI精讲此页</button>
          <button class="mf-pdf-native-btn" data-mf-npdf="cards" title="把当前页/刚标的困惑直接发给 AI，讲透并由 AI 总结生成 FSRS 闪卡" type="button">🪄 困惑转AI制卡</button>
          <button class="mf-pdf-native-btn" data-mf-npdf="annos" title="查看并一键同步本 PDF 的所有思源原生高亮/矩形标注" type="button">📌 标注</button>
        `;

        const spacer = toolbar.querySelector('.fn__flex-1');
        if (spacer) {
          toolbar.insertBefore(group, spacer);
        } else {
          toolbar.appendChild(group);
        }

        group.querySelector<HTMLButtonElement>('[data-mf-npdf="explain"]')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void this.handleNativePdfAiAction(outerEl, 'explain', ev.currentTarget as HTMLButtonElement);
        });
        group.querySelector<HTMLButtonElement>('[data-mf-npdf="cards"]')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void this.handleNativePdfAiAction(outerEl, 'cards', ev.currentTarget as HTMLButtonElement);
        });
        group.querySelector<HTMLButtonElement>('[data-mf-npdf="annos"]')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void this.handleNativePdfOpenAnnotations(outerEl);
        });
      }

      // Also add a 1-click "🤖 问AI/总结卡" action directly inside SiYuan's floating PDF annotation popup!
      const utilPopup = outerEl.querySelector<HTMLElement>('.pdf__util');
      if (utilPopup && !utilPopup.querySelector('[data-mf-pdf-util-ai="1"]')) {
        const aiBtn = document.createElement('button');
        aiBtn.type = 'button';
        aiBtn.dataset.mfPdfUtilAi = '1';
        aiBtn.className = 'mf-pdf-native-btn mf-pdf-native-btn--primary';
        aiBtn.style.margin = '4px 6px 2px';
        aiBtn.style.width = 'calc(100% - 12px)';
        aiBtn.style.justifyContent = 'center';
        aiBtn.textContent = '🤖 问AI讲透并总结成卡';
        aiBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          void this.handleNativePdfAiAction(outerEl, 'cards', aiBtn);
        });
        utilPopup.appendChild(aiBtn);
      }
    });
  }

  private async resolveContextForNativePdf(outerEl: HTMLElement): Promise<{
    pdfAsset: string | null;
    sourceBlockId: string | null;
    title: string;
  }> {
    await this.repo.load();
    const pdfAsset = resolvePdfAssetForOuterElement(outerEl) ?? findOpenNativePdfContext()?.pdfAsset ?? null;
    const matchedNode = pdfAsset ? this.repo.findNodeByPdfAsset(pdfAsset) : null;
    const fallbackDocId = this.getActiveRootDocId() || this.getCurrentCursorBlockId();
    const sourceBlockId = matchedNode?.blockId || fallbackDocId || null;
    const title =
      matchedNode?.title ||
      (sourceBlockId ? this.repo.state.nodes[sourceBlockId]?.title : null) ||
      pdfAsset?.split('/').pop()?.replace(/\.pdf$/i, '') ||
      '当前 PDF 页面';
    return { pdfAsset, sourceBlockId, title };
  }

  private async handleNativePdfOpenAnnotations(outerEl: HTMLElement): Promise<void> {
    const { pdfAsset, sourceBlockId } = await this.resolveContextForNativePdf(outerEl);
    if (!sourceBlockId) {
      showMessage('请先在左侧打开一篇思源笔记文档（或通过大 PDF 拆章导入），再同步 PDF 标注', 3500, 'error');
      return;
    }
    this.openPdfAnnotationsForBlock(sourceBlockId, pdfAsset);
  }

  private async handleNativePdfAiAction(
    outerEl: HTMLElement,
    mode: 'explain' | 'cards',
    triggerBtn?: HTMLButtonElement,
  ): Promise<void> {
    const origText = triggerBtn?.textContent ?? '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = '捕获此页…';
    }
    try {
      const { pdfAsset, sourceBlockId, title } = await this.resolveContextForNativePdf(outerEl);
      if (!pdfAsset) {
        showMessage('未能识别当前原生 PDF 路径，请稍候加载完成后重试', 3200, 'error');
        return;
      }
      const targetBlockId = sourceBlockId || this.getActiveRootDocId() || pdfAsset;
      const cap = await captureAndUploadPdfPageForAi(this.repo, {
        pdfAsset,
        nativeOuterEl: outerEl,
      });

      const hasFocus = Boolean(cap.selectedText || cap.cropAsset);
      const cardClause =
        mode === 'cards'
          ? '，**并且请直接针对我在这一页最容易困惑/卡壳的核心点调用 propose_draft_cards 总结提炼 2~5 张高质量原子闪卡（问答卡 / {{c1::...}} 挖空卡 / 公式挖空卡）送到我的 MemoFlow 草稿箱**'
          : '';
      const question = hasFocus
        ? `我在读《${title}》PDF 第 ${cap.pageNumber} 页时对刚标注/选中的这处内容感到困惑（已附${cap.cropAsset ? '标注框高清特写 + ' : ''}完整第 ${cap.pageNumber} 页高清截图）。请先用通俗直觉+公式逐项拆解+具体例子帮我彻底讲透并调用 publish_ai_explanation 写回思源${cardClause}：\n\n${cap.selectedText || '（见附带的高清标注框特写图）'}`
        : `我在思源原生 PDF 里读到《${title}》第 ${cap.pageNumber} 页觉得比较难懂（已附完整第 ${cap.pageNumber} 页高清截图）。请对这一页的全部内容做最详细的逐段逐公式深度精讲并调用 publish_ai_explanation 写回思源${cardClause}。`;

      openAiExplanationModal({
        repo: this.repo,
        sourceBlockId: targetBlockId,
        pdfAsset: cap.pdfAsset,
        pdfPage: cap.pageNumber,
        initialPageImageAsset: cap.fullPageAsset,
        extraImageAssets: cap.cropAsset ? [cap.cropAsset] : [],
        initialSelectedText: cap.selectedText || cap.pageText || `PDF 第 ${cap.pageNumber} 页`,
        initialQuestion: question,
        autoRequestOnOpen: true,
        onMutated: () => void this.refreshAllViews(),
      });
    } catch (err) {
      showMessage(`捕获当前 PDF 页失败：${err instanceof Error ? err.message : String(err)}`, 4000, 'error');
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText;
      }
    }
  }

  private openPdfAnnotationsForBlock(blockId: string, pdfAsset?: string | null): void {
    openPdfAnnotationsModal({
      repo: this.repo,
      sourceBlockId: blockId,
      pdfAsset: pdfAsset ?? this.repo.state.nodes[blockId]?.sourceAnchor?.pdfAsset ?? null,
      onOpenPdf: (path, page) => this.openPdfInSiYuan(path, page),
      onMutated: () => void this.refreshAllViews(),
    });
  }

  private openAiExplainForBlock(blockId?: string, autoRequestOnOpen = false): void {
    const targetId = blockId || this.getActiveRootDocId() || this.getCurrentCursorBlockId();
    if (!targetId) {
      showMessage('请先在思源打开一篇文档或将光标放到目标段落上', 3000, 'error');
      return;
    }
    const node = this.repo.state.nodes[targetId];
    const pdfAsset = node?.sourceAnchor?.pdfAsset ?? null;
    const openNativePdf = pdfAsset ? findOpenNativePdfContext(pdfAsset) : findOpenNativePdfContext();
    openAiExplanationModal({
      repo: this.repo,
      sourceBlockId: targetId,
      pdfAsset: pdfAsset ?? openNativePdf?.pdfAsset ?? null,
      pdfPage: openNativePdf?.currentPage ?? node?.sourceAnchor?.pdfPage ?? null,
      autoRequestOnOpen,
      onMutated: () => void this.refreshAllViews(),
    });
  }

  private handleSelectionToCard(blockIdOverride?: string): void {
    const targetId = blockIdOverride || this.getCurrentCursorBlockId() || this.getActiveRootDocId();
    if (!targetId) {
      showMessage('请先在思源文档中打开页面或选中不懂的文本', 3000, 'error');
      return;
    }
    const sel = extractCleanSelectionText(null) || window.getSelection()?.toString().trim() || '';
    const node = this.repo.state.nodes[targetId];
    openQuickSelectionToCardDialog({
      repo: this.repo,
      sourceBlockId: targetId,
      initialSelection: sel,
      defaultPriority: node?.effectivePriority ?? 2,
      sourceLabel: '来自思源原生阅读',
      onCreated: () => void this.refreshAllViews(),
    });
  }

  private async handleCaptureActiveBlock(): Promise<void> {
    const id = this.getCurrentCursorBlockId();
    if (!id) {
      showMessage('请先在思源文档中将光标放到要伴读的段落上', 3000, 'error');
      return;
    }
    await this.handleCaptureBlock(id);
  }

  private async refreshAllViews(): Promise<void> {
    this.syncActiveNativeReadingBar();
    await this.dockController?.render();
    for (const c of this.flowControllers) {
      await c.render();
    }
  }
}
