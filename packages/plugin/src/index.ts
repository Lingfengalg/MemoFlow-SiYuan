import {
  Dialog,
  getActiveEditor,
  getFrontend,
  openMobileFileById,
  openTab,
  Plugin,
  showMessage,
} from 'siyuan';
import 'katex/dist/katex.min.css';
import './ui/styles.css';
import { SiYuanKernelClient } from './siyuan-api.js';
import { MemoFlowRepository } from './repository.js';
import { FlowWorkspaceController } from './ui/FlowWorkspace.js';
import { DockPanelController } from './ui/DockPanel.js';
import { openFormulaClozeModal, openImageClozeModal } from './ui/ClozeModal.js';
import { openExternalImportModal } from './ui/ExternalImportModal.js';
import { openPdfAutoImportModal } from './ui/PdfAutoImportModal.js';
import { openSplitMarkdownModal } from './ui/SplitMarkdownModal.js';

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

  private onProtyleActivity = () => {
    this.scheduleAutoTrack();
  };

  private onDocumentPointerOrKey = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest('.protyle-wysiwyg')) return;
    this.scheduleAutoTrack();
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

    // 6. Native SiYuan block menu, document title menu & zero-click Auto-Track listeners
    this.eventBus.on('click-blockicon', this.onBlockIconClick);
    this.eventBus.on('click-editortitleicon', this.onEditorTitleIconClick);
    this.eventBus.on('switch-protyle', this.onProtyleActivity);
    this.eventBus.on('loaded-protyle-static', this.onProtyleActivity);
    document.addEventListener('pointerup', this.onDocumentPointerOrKey, true);
    document.addEventListener('keyup', this.onDocumentPointerOrKey, true);

    // 7. Automatic background sweep (auto-enroll watched notebooks + daily auto-postpone)
    window.setTimeout(() => void this.runBackgroundSweep(true), 3000);
    this.autoSweepTimer = window.setInterval(() => void this.runBackgroundSweep(false), 120_000);
  }

  onunload(): void {
    this.eventBus.off('click-blockicon', this.onBlockIconClick);
    this.eventBus.off('click-editortitleicon', this.onEditorTitleIconClick);
    this.eventBus.off('switch-protyle', this.onProtyleActivity);
    this.eventBus.off('loaded-protyle-static', this.onProtyleActivity);
    document.removeEventListener('pointerup', this.onDocumentPointerOrKey, true);
    document.removeEventListener('keyup', this.onDocumentPointerOrKey, true);
    if (this.autoTrackTimer !== null) window.clearTimeout(this.autoTrackTimer);
    if (this.autoSweepTimer !== null) window.clearInterval(this.autoSweepTimer);
    this.dockController?.destroy();
    for (const c of this.flowControllers) c.destroy();
    this.flowControllers.clear();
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

  private async handleCaptureActiveBlock(): Promise<void> {
    const id = this.getCurrentCursorBlockId();
    if (!id) {
      showMessage('请先在思源文档中将光标放到要伴读的段落上', 3000, 'error');
      return;
    }
    await this.handleCaptureBlock(id);
  }

  private async refreshAllViews(): Promise<void> {
    await this.dockController?.render();
    for (const c of this.flowControllers) {
      await c.render();
    }
  }
}
