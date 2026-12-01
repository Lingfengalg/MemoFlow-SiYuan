import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { showMessage } from 'siyuan';
import { cleanExtractedPdfText, type IrNodeRecord } from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openAiExplanationModal } from './AiExplanationModal.js';
import { openImageClozeModal } from './ClozeModal.js';

let inlinePdfWorkerReady = false;
function ensureInlinePdfWorker(): void {
  if (inlinePdfWorkerReady) return;
  inlinePdfWorkerReady = true;
  if (typeof window !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = '/plugins/memoflow-siyuan/pdf.worker.min.mjs';
  }
}

export interface InlinePdfStageHandle {
  destroy(): void;
  getCurrentPage(): number;
  getTotalPages(): number;
}

/**
 * Interactive Foliole-grade embedded PDF reader inside Flow Workspace:
 * - High-DPI pdfjs canvas rendering with zoom & page jump
 * - Auto-persists PDF page number & reading progress ratio on turn
 * - Direct drag-to-crop on the PDF page -> uploads crisp PNG to SiYuan -> opens Image Cloze OR syncs to Antigravity AI Anchor!
 * - 1-click Extract current page text into incremental excerpt
 */
export function mountInlinePdfStage(options: {
  container: HTMLElement;
  repo: MemoFlowRepository;
  node: IrNodeRecord;
  pdfAssetPath: string;
  onExtractText: (text: string) => void;
  onMutated: () => void;
}): InlinePdfStageHandle {
  const { container, repo, node, pdfAssetPath } = options;
  ensureInlinePdfWorker();

  let destroyed = false;
  let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
  let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
  let currentPage = Math.max(1, node.sourceAnchor?.pdfPage ?? 1);
  let totalPages = 1;
  let zoom = 0; // auto-fit container width on first render
  let rendering = false;
  let cropRect: { x: number; y: number; w: number; h: number } | null = null;

  const wrap = document.createElement('div');
  wrap.className = 'mf-pdf-stage';
  wrap.innerHTML = `
    <div class="mf-pdf-toolbar">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button id="mf-pdf-prev" class="mf-btn" style="padding:3px 9px;font-size:12px;" type="button">◀ 上一页</button>
        <span class="mf-tabular" style="font-size:12px;">
          第 <input id="mf-pdf-page-in" class="mf-input" style="width:52px;padding:2px 6px;text-align:center;" type="number" min="1" value="${currentPage}" /> / <span id="mf-pdf-total">…</span> 页
        </span>
        <button id="mf-pdf-next" class="mf-btn" style="padding:3px 9px;font-size:12px;" type="button">下一页 ▶</button>
        <button id="mf-pdf-zout" class="mf-btn" style="padding:3px 8px;font-size:12px;" type="button">-</button>
        <span id="mf-pdf-zoom-lbl" class="mf-tabular" style="font-size:12px;min-width:42px;text-align:center;">125%</span>
        <button id="mf-pdf-zin" class="mf-btn" style="padding:3px 8px;font-size:12px;" type="button">+</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button id="mf-pdf-ai-page" class="mf-btn mf-btn--primary" style="padding:3px 9px;font-size:12px;" title="把当前完整 PDF 页面高清截图直传 Antigravity 做最详细讲解，并支持划选不懂部分秒存卡片" type="button">🤖 整页 AI 精讲</button>
        <button id="mf-pdf-extract-pg" class="mf-btn" style="padding:3px 9px;font-size:12px;" type="button">📝 提取文字</button>
        <button id="mf-pdf-crop-cloze" class="mf-btn mf-btn--primary" style="padding:3px 9px;font-size:12px;display:none;" type="button">⚡ 裁图制遮挡卡</button>
        <button id="mf-pdf-crop-ai" class="mf-btn" style="padding:3px 9px;font-size:12px;display:none;" type="button">🤖 裁图发 AI 精讲</button>
        <button id="mf-pdf-crop-clear" class="mf-btn" style="padding:3px 7px;font-size:12px;display:none;" type="button">清框</button>
      </div>
    </div>
    <div style="font-size:11px;color:var(--b3-theme-on-surface);padding:4px 12px;border-bottom:1px solid var(--b3-border-color);background:var(--b3-theme-surface);">
      提示：点右上角<strong>「🤖 整页 AI 精讲」</strong>把整页发给 AI 做最详细讲解并划选不懂处制卡；也可直接在页面上<strong>按住左键拖框</strong>局部裁图制卡。
    </div>
    <div class="mf-pdf-canvas-viewport" id="mf-pdf-vp">
      <div id="mf-pdf-status" style="padding:28px;font-size:13px;color:var(--b3-theme-on-surface);">正在加载 PDF 页面 (${pdfAssetPath})…</div>
      <div class="mf-pdf-canvas-wrap" id="mf-pdf-cwrap" style="display:none;">
        <canvas id="mf-pdf-canvas"></canvas>
        <div id="mf-pdf-crop-box" class="mf-pdf-crop-box" style="display:none;"></div>
      </div>
    </div>
  `;
  container.appendChild(wrap);

  const pageIn = wrap.querySelector('#mf-pdf-page-in') as HTMLInputElement;
  const totalEl = wrap.querySelector('#mf-pdf-total') as HTMLSpanElement;
  const zoomLbl = wrap.querySelector('#mf-pdf-zoom-lbl') as HTMLSpanElement;
  const statusEl = wrap.querySelector('#mf-pdf-status') as HTMLDivElement;
  const cwrap = wrap.querySelector('#mf-pdf-cwrap') as HTMLDivElement;
  const canvas = wrap.querySelector('#mf-pdf-canvas') as HTMLCanvasElement;
  const cropBox = wrap.querySelector('#mf-pdf-crop-box') as HTMLDivElement;
  const btnCropCloze = wrap.querySelector('#mf-pdf-crop-cloze') as HTMLButtonElement;
  const btnCropAi = wrap.querySelector('#mf-pdf-crop-ai') as HTMLButtonElement;
  const btnCropClear = wrap.querySelector('#mf-pdf-crop-clear') as HTMLButtonElement;

  const updateCropUi = () => {
    const has = Boolean(cropRect && cropRect.w > 10 && cropRect.h > 10);
    btnCropCloze.style.display = has ? 'inline-flex' : 'none';
    btnCropAi.style.display = has ? 'inline-flex' : 'none';
    btnCropClear.style.display = has ? 'inline-flex' : 'none';
    if (has && cropRect) {
      cropBox.style.display = 'block';
      cropBox.style.left = `${cropRect.x}px`;
      cropBox.style.top = `${cropRect.y}px`;
      cropBox.style.width = `${cropRect.w}px`;
      cropBox.style.height = `${cropRect.h}px`;
    } else {
      cropBox.style.display = 'none';
    }
  };

  const renderPage = async (pageNum: number, persistProgress: boolean) => {
    if (!pdfDoc || destroyed || rendering) return;
    rendering = true;
    try {
      const clamped = Math.max(1, Math.min(totalPages, Math.round(pageNum)));
      currentPage = clamped;
      pageIn.value = String(clamped);
      cropRect = null;
      updateCropUi();

      const page = await pdfDoc.getPage(clamped);
      if (destroyed) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const vpEl = wrap.querySelector('#mf-pdf-vp') as HTMLDivElement | null;
      const baseVp = page.getViewport({ scale: 1 });
      if (zoom <= 0 && vpEl && vpEl.clientWidth > 160) {
        zoom = Math.max(0.65, Math.min(1.6, Number(((vpEl.clientWidth - 36) / Math.max(1, baseVp.width)).toFixed(2))));
        zoomLbl.textContent = `${Math.round(zoom * 100)}%`;
      } else if (zoom <= 0) {
        zoom = 1.0;
        zoomLbl.textContent = '100%';
      }

      const viewport = page.getViewport({ scale: zoom });
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;

      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
          canvas,
        }).promise;
      }

      statusEl.style.display = 'none';
      cwrap.style.display = 'inline-block';

      if (persistProgress) {
        void repo.savePdfPageProgress(node.blockId, currentPage, totalPages).catch(() => {});
      }
    } catch (err) {
      statusEl.style.display = 'block';
      statusEl.textContent = `渲染第 ${pageNum} 页失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      rendering = false;
    }
  };

  const captureCroppedPngBytes = async (): Promise<Uint8Array> => {
    if (!cropRect) throw new Error('请先在 PDF 页面上拖选一个区域');
    const cssW = canvas.clientWidth || 1;
    const cssH = canvas.clientHeight || 1;
    const scaleX = canvas.width / cssW;
    const scaleY = canvas.height / cssH;

    const sx = Math.max(0, Math.round(cropRect.x * scaleX));
    const sy = Math.max(0, Math.round(cropRect.y * scaleY));
    const sw = Math.max(10, Math.min(canvas.width - sx, Math.round(cropRect.w * scaleX)));
    const sh = Math.max(10, Math.min(canvas.height - sy, Math.round(cropRect.h * scaleY)));

    const outCanvas = document.createElement('canvas');
    outCanvas.width = sw;
    outCanvas.height = sh;
    const ctx = outCanvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布上下文');
    ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);

    const blob = await new Promise<Blob | null>((resolve) => outCanvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('裁图编码 PNG 失败');
    return new Uint8Array(await blob.arrayBuffer());
  };

  const captureFullPagePngBytes = async (): Promise<Uint8Array> => {
    if (!canvas.width || !canvas.height) throw new Error('PDF 页面尚未渲染完成，请稍候片刻');
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('整页导出 PNG 失败');
    return new Uint8Array(await blob.arrayBuffer());
  };

  // Pointer drag selection on PDF canvas
  let dragStart: { x: number; y: number } | null = null;
  cwrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    dragStart = {
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
    };
    cropRect = { x: dragStart.x, y: dragStart.y, w: 0, h: 0 };
    updateCropUi();
  });

  window.addEventListener('pointermove', (e) => {
    if (!dragStart || destroyed) return;
    const rect = canvas.getBoundingClientRect();
    const cx = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const cy = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    cropRect = {
      x: Math.min(dragStart.x, cx),
      y: Math.min(dragStart.y, cy),
      w: Math.abs(cx - dragStart.x),
      h: Math.abs(cy - dragStart.y),
    };
    updateCropUi();
  });

  window.addEventListener('pointerup', () => {
    if (!dragStart) return;
    dragStart = null;
    updateCropUi();
  });

  wrap.querySelector('#mf-pdf-prev')!.addEventListener('click', () => void renderPage(currentPage - 1, true));
  wrap.querySelector('#mf-pdf-next')!.addEventListener('click', () => void renderPage(currentPage + 1, true));
  pageIn.addEventListener('change', () => void renderPage(Number(pageIn.value) || 1, true));
  wrap.querySelector('#mf-pdf-zout')!.addEventListener('click', () => {
    zoom = Math.max(0.75, Number((zoom - 0.2).toFixed(2)));
    zoomLbl.textContent = `${Math.round(zoom * 100)}%`;
    void renderPage(currentPage, false);
  });
  wrap.querySelector('#mf-pdf-zin')!.addEventListener('click', () => {
    zoom = Math.min(2.5, Number((zoom + 0.2).toFixed(2)));
    zoomLbl.textContent = `${Math.round(zoom * 100)}%`;
    void renderPage(currentPage, false);
  });

  btnCropClear.addEventListener('click', () => {
    cropRect = null;
    updateCropUi();
  });

  btnCropCloze.addEventListener('click', async () => {
    try {
      const bytes = await captureCroppedPngBytes();
      const fileName = `mf-pdf-p${currentPage}-${Date.now()}.png`;
      const assetPath = await repo.api.uploadImageAsset(fileName, bytes, 'image/png');
      showMessage(`已将 PDF 第 ${currentPage} 页框选区域上传至 ${assetPath}`);
      openImageClozeModal({
        repo,
        sourceBlockId: node.blockId,
        assetPaths: [assetPath],
        defaultPriority: node.effectivePriority,
        onCreated: () => options.onMutated(),
      });
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  });

  wrap.querySelector('#mf-pdf-ai-page')!.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = '上传整页中...';
    try {
      const bytes = await captureFullPagePngBytes();
      const fileName = `mf-pdf-fullpage-p${currentPage}-${Date.now()}.png`;
      const assetPath = await repo.api.uploadImageAsset(fileName, bytes, 'image/png');
      openAiExplanationModal({
        repo,
        sourceBlockId: node.blockId,
        pdfAsset: pdfAssetPath,
        pdfPage: currentPage,
        initialPageImageAsset: assetPath,
        autoRequestOnOpen: true,
        onMutated: () => options.onMutated(),
      });
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '🤖 整页 AI 精讲';
    }
  });

  btnCropAi.addEventListener('click', async () => {
    try {
      const bytes = await captureCroppedPngBytes();
      const fileName = `mf-pdf-ai-p${currentPage}-${Date.now()}.png`;
      const assetPath = await repo.api.uploadImageAsset(fileName, bytes, 'image/png');
      cropRect = null;
      updateCropUi();
      openAiExplanationModal({
        repo,
        sourceBlockId: node.blockId,
        pdfAsset: pdfAssetPath,
        pdfPage: currentPage,
        initialPageImageAsset: assetPath,
        autoRequestOnOpen: true,
        onMutated: () => options.onMutated(),
      });
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  });

  wrap.querySelector('#mf-pdf-extract-pg')!.addEventListener('click', async () => {
    if (!pdfDoc) return;
    try {
      const page = await pdfDoc.getPage(currentPage);
      const tc = await page.getTextContent();
      const raw = tc.items
        .map((it) => ('str' in it ? String(it.str) : ''))
        .join(' ');
      const cleaned = cleanExtractedPdfText(raw, 2000);
      if (!cleaned) {
        showMessage('当前 PDF 页无可选文字层（可能是扫描图片页，请直接拖框裁图制卡或发 AI 识别）', 4000, 'error');
        return;
      }
      options.onExtractText(`[p.${currentPage}] ${cleaned}`);
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
    }
  });

  // Kick off async PDF load
  void (async () => {
    try {
      const bytes = await repo.api.getFileBinary(pdfAssetPath);
      if (destroyed) return;
      const origin =
        typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
          ? window.location.origin
          : '';
      const pdfjsBase = `${origin}/plugins/memoflow-siyuan/pdfjs/`;
      loadingTask = pdfjsLib.getDocument({
        data: bytes,
        cMapUrl: `${pdfjsBase}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${pdfjsBase}standard_fonts/`,
        wasmUrl: `${pdfjsBase}wasm/`,
        iccUrl: `${pdfjsBase}iccs/`,
        useSystemFonts: true,
      });
      pdfDoc = await loadingTask.promise;
      if (destroyed) {
        await loadingTask.destroy();
        return;
      }
      totalPages = pdfDoc.numPages;
      totalEl.textContent = String(totalPages);
      pageIn.max = String(totalPages);
      await renderPage(currentPage, false);
    } catch (err) {
      if (!destroyed) {
        statusEl.textContent = `无法内嵌加载 PDF (${pdfAssetPath})：${err instanceof Error ? err.message : String(err)}`;
      }
    }
  })();

  return {
    destroy: () => {
      destroyed = true;
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {});
        loadingTask = null;
      }
      pdfDoc = null;
    },
    getCurrentPage: () => currentPage,
    getTotalPages: () => totalPages,
  };
}
