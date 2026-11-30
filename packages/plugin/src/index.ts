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
          onOpenBlock: (id) => this.openBlockInSiYuan(id),
          onStateChanged: () => void this.refreshAllViews(),
        });
        this.flowControllers.add(ctrl);
        const initData = (custom.data ?? {}) as { diveId?: string | null; view?: 'flow' | 'drafts' | 'dives' };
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

    // 6. Native SiYuan block menu & document title menu integration
    this.eventBus.on('click-blockicon', this.onBlockIconClick);
    this.eventBus.on('click-editortitleicon', this.onEditorTitleIconClick);
  }

  onunload(): void {
    this.eventBus.off('click-blockicon', this.onBlockIconClick);
    this.eventBus.off('click-editortitleicon', this.onEditorTitleIconClick);
    this.dockController?.destroy();
    for (const c of this.flowControllers) c.destroy();
    this.flowControllers.clear();
  }

  private openFlowWorkspace(opts?: { diveId?: string | null; view?: 'flow' | 'drafts' | 'dives' }): void {
    if (this.isMobile) {
      // SiYuan mobile does not support custom tabs; render full-screen responsive Dialog!
      const dialog = new Dialog({
        title: 'MemoFlow 渐进工作台',
        content: '<div id="mf-mobile-flow" style="height:82vh;width:100%;"></div>',
        width: '96vw',
      });
      const el = dialog.element.querySelector('#mf-mobile-flow') as HTMLElement;
      const ctrl = new FlowWorkspaceController(el, this.repo, {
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
    if (this.isMobile) {
      openMobileFileById(this.app, blockId);
      return;
    }
    openTab({
      app: this.app,
      doc: { id: blockId },
    });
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
