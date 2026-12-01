import { Dialog, showMessage } from 'siyuan';
import type { NativePdfAnnotation } from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { captureAndUploadPdfPageForAi } from '../native-pdf-helper.js';
import { openAiExplanationModal, openQuickSelectionToCardDialog } from './AiExplanationModal.js';
import { escapeHtml } from './render-helpers.js';

export function openPdfAnnotationsModal(options: {
  repo: MemoFlowRepository;
  sourceBlockId: string;
  pdfAsset?: string | null;
  onOpenPdf?: (pdfAsset: string, page?: number) => void;
  onMutated?: () => void;
}): void {
  const node = options.repo.state.nodes[options.sourceBlockId];
  const title = node?.title || '当前文档';

  const dialog = new Dialog({
    title: '📌 思源原生 PDF 标注同步 → 渐进摘录 / 闪卡 / AI 精讲',
    content: `<div class="mf-ai-exp-shell">
      <div class="mf-ai-exp-top">
        <div style="font-size:13px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:380px;" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button id="mf-pa-open-pdf" class="mf-btn mf-btn--sm" type="button">📄 右侧开思源原生 PDF 去标注</button>
          <button id="mf-pa-refresh" class="mf-btn mf-btn--sm" type="button">🔄 刷新读取原生标注</button>
          <button id="mf-pa-import-all" class="mf-btn mf-btn--primary mf-btn--sm" type="button">✨ 导入全部新标注入队</button>
        </div>
      </div>

      <div style="padding:10px 14px;border-bottom:1px solid var(--b3-border-color);background:var(--b3-theme-surface);font-size:12px;line-height:1.6;">
        <strong>在思源原生 PDF 里怎么标注？</strong><br/>
        • <strong>文字高亮</strong>：直接鼠标拖选文字 → 点弹出的颜色块，思源自动保存并复制跳转链接；<br/>
        • <strong>扫描页 / 公式矩形标注</strong>：点原生 PDF 顶部工具栏第 3 个图标（矩形框）或按 <code>Ctrl+D</code> / <code>Alt+D</code> → 框选公式或段落 → 选颜色（思源会自动截图并保存标注）。<br/>
        标完后点右上角 <strong>「🔄 刷新读取原生标注」</strong>，即可一键导入 MemoFlow 队列或直接制卡（保留原生点击跳回原页链接）！
      </div>

      <div id="mf-pa-list" class="mf-ai-exp-body" style="padding:14px 16px;"></div>
    </div>`,
    width: 'min(820px, 90vw)',
    height: 'min(78vh, 740px)',
  });

  const root = dialog.element;
  const openPdfBtn = root.querySelector('#mf-pa-open-pdf') as HTMLButtonElement;
  const refreshBtn = root.querySelector('#mf-pa-refresh') as HTMLButtonElement;
  const importAllBtn = root.querySelector('#mf-pa-import-all') as HTMLButtonElement;
  const listEl = root.querySelector('#mf-pa-list') as HTMLDivElement;

  let currentPdfAsset: string | null = options.pdfAsset ?? node?.sourceAnchor?.pdfAsset ?? null;
  let items: Array<NativePdfAnnotation & { imported: boolean }> = [];

  const renderList = async () => {
    listEl.innerHTML = `<div class="mf-muted" style="padding:20px;text-align:center;">正在读取思源原生 PDF 标注（.pdf.sya）…</div>`;
    const res = await options.repo.listNativePdfAnnotations(options.sourceBlockId, currentPdfAsset);
    currentPdfAsset = res.pdfAsset;
    items = res.annotations;

    if (!currentPdfAsset) {
      listEl.innerHTML = `<div class="mf-empty" style="padding:28px;">当前文档未关联 PDF 资源。请打开由大 PDF 拆章生成的章节文档，或在文档中插入 PDF 链接后再试。</div>`;
      importAllBtn.disabled = true;
      openPdfBtn.disabled = true;
      return;
    }

    openPdfBtn.disabled = false;
    const unimportedCount = items.filter((i) => !i.imported).length;
    importAllBtn.disabled = unimportedCount === 0;
    importAllBtn.textContent = unimportedCount > 0 ? `✨ 导入全部 ${unimportedCount} 条新标注入队` : '✓ 全部标注已同步';

    if (items.length === 0) {
      listEl.innerHTML = `<div class="mf-empty" style="padding:28px;">
        <div style="font-weight:700;margin-bottom:6px;">当前 PDF 还没有原生标注</div>
        <div class="mf-muted">点击上方「📄 右侧开思源原生 PDF 去标注」，在 PDF 上划选文字或按 <code>Ctrl+D</code> / <code>Alt+D</code> 框选公式标注颜色，然后回来点「🔄 刷新读取原生标注」即可！</div>
      </div>`;
      return;
    }

    listEl.innerHTML = items
      .map((a, idx) => {
        const displayText = a.content || `（第 ${a.page} 页矩形框选区域 — 扫描图/公式）`;
        return `
          <div class="mf-draft-card" style="padding:12px 14px;margin-bottom:10px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:${escapeHtml(a.color)};border:1px solid var(--b3-border-color);"></span>
                <span class="mf-badge">p.${a.page}</span>
                <span class="mf-badge">${a.isRect ? '矩形框选' : '高亮文字'}</span>
                ${a.imported ? `<span class="mf-badge" style="color:var(--mf-accent);border-color:var(--mf-accent);">✓ 已入队</span>` : ''}
              </div>
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button class="mf-btn mf-btn--sm" data-pa-jump="${idx}" type="button">↗ 跳回原页</button>
                <button class="mf-btn mf-btn--sm" data-pa-extract="${idx}" type="button">${a.imported ? '再次摘录' : '✂ 摘录'}</button>
                <button class="mf-btn mf-btn--sm" data-pa-card="${idx}" type="button">⚡ 手动制卡</button>
                <button class="mf-btn mf-btn--sm" data-pa-ai="${idx}" type="button">🤖 AI 精讲</button>
                <button class="mf-btn mf-btn--primary mf-btn--sm" data-pa-ai-cards="${idx}" title="把此标注截图+整页发给 AI，讲透并由 AI 直接总结成原子闪卡" type="button">🪄 AI 总结成卡</button>
              </div>
            </div>
            <div style="font-size:13.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;">${escapeHtml(displayText)}</div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll<HTMLButtonElement>('[data-pa-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = items[Number(btn.dataset.paJump)];
        if (a && currentPdfAsset) options.onOpenPdf?.(currentPdfAsset, a.page);
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('[data-pa-extract]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const a = items[Number(btn.dataset.paExtract)];
        if (!a) return;
        try {
          const ex = await options.repo.importNativePdfAnnotation(options.sourceBlockId, a);
          showMessage(`已导入原生 PDF 标注为渐进摘录「${ex.title}」`, 3000, 'info');
          options.onMutated?.();
          await renderList();
        } catch (err) {
          showMessage(`导入失败：${err instanceof Error ? err.message : String(err)}`, 4000, 'error');
        }
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('[data-pa-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = items[Number(btn.dataset.paCard)];
        if (!a) return;
        const label = (a.content || `PDF p.${a.page} 标注`).replace(/"/g, "'").slice(0, 42);
        const ref = `<<${a.pdfAsset}/${a.id} "${label}">>`;
        const initialSel = a.content ? `${a.content}\n\n来源：${ref}（第 ${a.page} 页）` : `原生 PDF 第 ${a.page} 页标注：${ref}`;
        openQuickSelectionToCardDialog({
          repo: options.repo,
          sourceBlockId: options.sourceBlockId,
          initialSelection: initialSel,
          defaultTitle: `PDF p.${a.page} · ${label.slice(0, 32)}`,
          defaultPriority: node?.effectivePriority ?? 2,
          sourceLabel: '来自思源原生 PDF 标注',
          onCreated: () => {
            options.onMutated?.();
            void renderList();
          },
        });
      });
    });

    const triggerAiForAnnotation = async (
      btn: HTMLButtonElement,
      a: NativePdfAnnotation,
      summarizeCards: boolean,
    ) => {
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '截图中…';
      try {
        const cap = await captureAndUploadPdfPageForAi(options.repo, {
          pdfAsset: a.pdfAsset,
          pageNumber: a.page,
          pdfRect: a.isRect ? a.rect ?? null : null,
        });
        const cardClause = summarizeCards
          ? '，**并且直接针对我的这个困惑/难点调用 propose_draft_cards 总结提炼 2~4 张高质量原子闪卡（问答卡 / {{c1::...}} 挖空卡 / 公式挖空卡）送到我的 MemoFlow 草稿箱**'
          : '';
        const focusQ = a.content
          ? `请重点详细讲解我在《${title}》PDF 第 ${a.page} 页高亮标注的这段内容（已附整页高清图${cap.cropAsset ? '与标注区域特写' : ''}），用大白话+公式逐项拆解+具体例子帮我彻底搞懂并调用 publish_ai_explanation 写回思源${cardClause}：\n\n「${a.content}」`
          : `请重点详细讲解我在《${title}》PDF 第 ${a.page} 页用矩形框标注出来的核心区域（第一张图是我的矩形框特写，第二张图是完整第 ${a.page} 页上下文），用大白话+公式逐项拆解+具体例子帮我彻底搞懂并调用 publish_ai_explanation 写回思源${cardClause}。`;
        openAiExplanationModal({
          repo: options.repo,
          sourceBlockId: options.sourceBlockId,
          pdfAsset: a.pdfAsset,
          pdfPage: a.page,
          initialPageImageAsset: cap.fullPageAsset,
          extraImageAssets: cap.cropAsset ? [cap.cropAsset] : [],
          initialSelectedText: a.content || cap.pageText || `PDF 第 ${a.page} 页矩形框选标注`,
          initialQuestion: focusQ,
          autoRequestOnOpen: true,
          onMutated: options.onMutated,
        });
      } catch (err) {
        showMessage(`捕获标注页面失败：${err instanceof Error ? err.message : String(err)}`, 4000, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    };

    listEl.querySelectorAll<HTMLButtonElement>('[data-pa-ai]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = items[Number(btn.dataset.paAi)];
        if (a) void triggerAiForAnnotation(btn, a, false);
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('[data-pa-ai-cards]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = items[Number(btn.dataset.paAiCards)];
        if (a) void triggerAiForAnnotation(btn, a, true);
      });
    });
  };

  openPdfBtn.addEventListener('click', () => {
    if (currentPdfAsset) options.onOpenPdf?.(currentPdfAsset, node?.sourceAnchor?.pdfPage ?? 1);
  });

  refreshBtn.addEventListener('click', () => void renderList());

  importAllBtn.addEventListener('click', async () => {
    const pending = items.filter((a) => !a.imported);
    if (pending.length === 0) return;
    importAllBtn.disabled = true;
    importAllBtn.textContent = '导入中…';
    let ok = 0;
    for (const a of pending) {
      try {
        await options.repo.importNativePdfAnnotation(options.sourceBlockId, a);
        ok += 1;
      } catch {
        // continue remaining
      }
    }
    showMessage(`已批量导入 ${ok} 条思源原生 PDF 标注进入 MemoFlow 渐进阅读队列`, 3500, 'info');
    options.onMutated?.();
    await renderList();
  });

  void renderList();
}
