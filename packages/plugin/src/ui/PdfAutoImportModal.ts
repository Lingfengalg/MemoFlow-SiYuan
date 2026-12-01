import { Dialog, showMessage } from 'siyuan';
import {
  normalizePriority,
  type PdfChapterPlan,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { parsePdfToChapterPlan } from '../pdf-parser.js';
import { buildSplitPdfFileName, PdfPhysicalSplitter } from '../pdf-splitter.js';
import { escapeHtml } from './render-helpers.js';

export async function openPdfAutoImportModal(options: {
  repo: MemoFlowRepository;
  onImported: (result: { rootDocId: string; diveId: string | null; count: number }) => void;
}): Promise<void> {
  const [notebooks, existingPdfs] = await Promise.all([
    options.repo.api.listNotebooks().catch(() => []),
    options.repo.api.listPdfAssets().catch(() => []),
  ]);

  const dialog = new Dialog({
    title: '大 PDF 一键自动拆章 + 首页摘要 + 错峰入队',
    content: `<div class="mf-modal" style="padding:16px;display:flex;flex-direction:column;gap:12px;max-height:82vh;overflow-y:auto;">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span style="font-size:13px;font-weight:600;">1. 选择本地大 PDF（自动上传思源）</span>
          <input id="mf-pdf-file" type="file" accept=".pdf,application/pdf" class="mf-input" />
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span style="font-size:13px;font-weight:600;">或选思源 assets 中已有 PDF</span>
          <select id="mf-pdf-existing" class="mf-select">
            <option value="">— 选择已有 PDF 资源 —</option>
            ${existingPdfs.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('')}
          </select>
        </label>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span style="font-size:13px;font-weight:600;">2. 书名 / 专题名</span>
          <input id="mf-pdf-title" class="mf-input" placeholder="例如：线性代数导论 (Strang)" />
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span style="font-size:13px;font-weight:600;">存放笔记本</span>
          <select id="mf-pdf-nb" class="mf-select">
            <option value="__new__">+ 自动以书名新建独立笔记本</option>
            ${notebooks.map((n) => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.name)}</option>`).join('')}
          </select>
        </label>
      </div>

      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;font-size:12px;">
        <label style="display:flex;flex-direction:column;gap:3px;">
          <span>首章优先级</span>
          <input id="mf-pdf-pstart" type="number" min="0" max="9" value="2" class="mf-input" />
        </label>
        <label style="display:flex;flex-direction:column;gap:3px;">
          <span>末章优先级</span>
          <input id="mf-pdf-pend" type="number" min="0" max="9" value="7" class="mf-input" />
        </label>
        <label style="display:flex;flex-direction:column;gap:3px;">
          <span>错峰天数/节</span>
          <input id="mf-pdf-stagger" type="number" min="0" max="14" value="1" class="mf-input" />
        </label>
        <label style="display:flex;flex-direction:column;gap:3px;">
          <span>无目录每节页数</span>
          <input id="mf-pdf-chunk" type="number" min="3" max="40" value="10" class="mf-input" />
        </label>
      </div>

      <div style="display:flex;flex-wrap:wrap;gap:14px;font-size:13px;">
        <label style="display:flex;align-items:center;gap:5px;"><input id="mf-pdf-seq" type="checkbox" checked /> <strong>📖 教材顺序通读模式（从前往后读完即过，不重复推原书，仅反复复习摘录与闪卡）</strong></label>
        <label style="display:flex;align-items:center;gap:5px;"><input id="mf-pdf-split" type="checkbox" checked /> <strong>物理切分每章为独立小 PDF（大书秒开、同步快）</strong></label>
        <label style="display:flex;align-items:center;gap:5px;"><input id="mf-pdf-keepfull" type="checkbox" /> 同时上传完整大 PDF 原文件（取消可省几百 MB 重复体积）</label>
        <label style="display:flex;align-items:center;gap:5px;"><input id="mf-pdf-summary" type="checkbox" checked /> 自动提取每章首页文本摘要</label>
        <label style="display:flex;align-items:center;gap:5px;"><input id="mf-pdf-dive" type="checkbox" checked /> 自动创建本书 Dive 深潜专题</label>
        <label style="display:flex;align-items:center;gap:5px;"><input id="mf-pdf-watch" type="checkbox" checked /> 自动监控本书新增笔记入队</label>
      </div>

      <div style="display:flex;align-items:center;gap:10px;">
        <button id="mf-pdf-parse" class="mf-btn mf-btn--primary" type="button">解析 PDF 目录与章节摘要</button>
        <span id="mf-pdf-status" style="font-size:12px;color:var(--b3-theme-on-surface);"></span>
      </div>

      <div id="mf-pdf-preview" style="display:none;border:1px solid var(--b3-border-color);border-radius:8px;padding:10px;max-height:260px;overflow-y:auto;"></div>

      <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px;">
        <button id="mf-pdf-cancel" class="mf-btn" type="button">取消</button>
        <button id="mf-pdf-commit" class="mf-btn mf-btn--primary" type="button" disabled>一键批量生成思源章节并错峰入队</button>
      </div>
    </div>`,
    width: '760px',
  });

  const root = dialog.element;
  const fileInput = root.querySelector('#mf-pdf-file') as HTMLInputElement;
  const existingSelect = root.querySelector('#mf-pdf-existing') as HTMLSelectElement;
  const titleInput = root.querySelector('#mf-pdf-title') as HTMLInputElement;
  const nbSelect = root.querySelector('#mf-pdf-nb') as HTMLSelectElement;
  const pStartInput = root.querySelector('#mf-pdf-pstart') as HTMLInputElement;
  const pEndInput = root.querySelector('#mf-pdf-pend') as HTMLInputElement;
  const staggerInput = root.querySelector('#mf-pdf-stagger') as HTMLInputElement;
  const chunkInput = root.querySelector('#mf-pdf-chunk') as HTMLInputElement;
  const seqChk = root.querySelector('#mf-pdf-seq') as HTMLInputElement;
  const splitChk = root.querySelector('#mf-pdf-split') as HTMLInputElement;
  const keepFullChk = root.querySelector('#mf-pdf-keepfull') as HTMLInputElement;
  const summaryChk = root.querySelector('#mf-pdf-summary') as HTMLInputElement;
  const diveChk = root.querySelector('#mf-pdf-dive') as HTMLInputElement;
  const watchChk = root.querySelector('#mf-pdf-watch') as HTMLInputElement;
  const parseBtn = root.querySelector('#mf-pdf-parse') as HTMLButtonElement;
  const statusEl = root.querySelector('#mf-pdf-status') as HTMLSpanElement;
  const previewEl = root.querySelector('#mf-pdf-preview') as HTMLDivElement;
  const cancelBtn = root.querySelector('#mf-pdf-cancel') as HTMLButtonElement;
  const commitBtn = root.querySelector('#mf-pdf-commit') as HTMLButtonElement;

  let parsedPlan: PdfChapterPlan | null = null;
  let resolvedPdfAssetPath = '';
  let sourcePdfBytes: Uint8Array | null = null;
  let isLocalFile = false;
  let uploadedFileName = '';

  fileInput.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    existingSelect.value = '';
    uploadedFileName = f.name;
    sourcePdfBytes = new Uint8Array(await f.arrayBuffer());
    isLocalFile = true;
    resolvedPdfAssetPath = '';
    if (!titleInput.value.trim()) {
      titleInput.value = f.name
        .replace(/\.pdf$/i, '')
        .replace(/\s*\([^)]*(?:z-lib|1lib|anna|libgen)[^)]*\)/gi, '')
        .trim();
    }
    statusEl.textContent = `已选择本地 PDF：${f.name}（${(f.size / 1024 / 1024).toFixed(1)} MB）`;
  });

  existingSelect.addEventListener('change', () => {
    if (!existingSelect.value) return;
    sourcePdfBytes = null;
    isLocalFile = false;
    resolvedPdfAssetPath = existingSelect.value;
    if (!titleInput.value.trim()) {
      const base = existingSelect.value.split('/').pop()?.replace(/\.pdf$/i, '') ?? '';
      titleInput.value = base.replace(/-\d{14}-[a-z0-9]{7}$/i, '') || base;
    }
  });

  parseBtn.addEventListener('click', async () => {
    parseBtn.disabled = true;
    commitBtn.disabled = true;
    try {
      let bytes: Uint8Array;
      if (sourcePdfBytes && isLocalFile) {
        bytes = sourcePdfBytes;
      } else if (existingSelect.value) {
        statusEl.textContent = '正在从思源读取 PDF 文件...';
        bytes = await options.repo.api.getFileBinary(existingSelect.value);
        sourcePdfBytes = bytes;
      } else {
        showMessage('请先选择一个本地 PDF 或思源已有 PDF', 3000, 'error');
        return;
      }

      const bookTitle = titleInput.value.trim() || 'PDF 教材';
      parsedPlan = await parsePdfToChapterPlan(bytes, {
        bookTitle,
        startPriority: normalizePriority(Number(pStartInput.value)) as PushQueuePriority,
        endPriority: normalizePriority(Number(pEndInput.value)) as PushQueuePriority,
        staggerDaysPerSection: Number(staggerInput.value) || 0,
        pagesPerChunk: Number(chunkInput.value) || 10,
        extractSummaries: summaryChk.checked,
        onProgress: (stage, done, total) => {
          statusEl.textContent = `${stage} (${done}/${total})`;
        },
      });

      statusEl.textContent = `解析完成：共 ${parsedPlan.totalPages} 页，按${parsedPlan.strategy === 'outline' ? '目录书签' : '自动分页'}拆出 ${parsedPlan.sections.length} 节`;
      previewEl.style.display = 'block';
      previewEl.innerHTML = parsedPlan.sections
        .map(
          (s) => `
          <label style="display:flex;align-items:flex-start;gap:8px;padding:6px 4px;border-bottom:1px solid var(--b3-border-color);font-size:12px;">
            <input type="checkbox" data-sec-idx="${s.index}" checked style="margin-top:3px;" />
            <div style="flex:1;">
              <div><strong>${escapeHtml(s.title)}</strong> <span class="mf-badge">p.${s.pageStart}–${s.pageEnd}</span> <span class="mf-badge">P${s.priority}</span> <span>${s.staggerOffsetDays === 0 ? '今日推' : `+${s.staggerOffsetDays}天`}</span></div>
              ${s.leadSummary ? `<div style="color:var(--b3-theme-on-surface);margin-top:3px;">${escapeHtml(s.leadSummary.slice(0, 140))}</div>` : ''}
            </div>
          </label>
        `,
        )
        .join('');
      commitBtn.disabled = false;
    } catch (err) {
      statusEl.textContent = `解析失败：${err instanceof Error ? err.message : String(err)}`;
      showMessage(statusEl.textContent, 4500, 'error');
    } finally {
      parseBtn.disabled = false;
    }
  });

  commitBtn.addEventListener('click', async () => {
    if (!parsedPlan) return;
    commitBtn.disabled = true;
    parseBtn.disabled = true;
    try {
      const checkedIndices = [...previewEl.querySelectorAll<HTMLInputElement>('input[data-sec-idx]:checked')].map(
        (el) => Number(el.dataset.secIdx),
      );
      if (checkedIndices.length === 0) {
        showMessage('请至少勾选一个章节', 3000, 'error');
        commitBtn.disabled = false;
        parseBtn.disabled = false;
        return;
      }

      const checkedSet = new Set(checkedIndices);
      const selectedSections = parsedPlan.sections.filter((s) => checkedSet.has(s.index));

      // 1. Optional physical PDF splitting per chapter/section!
      const sectionPdfAssetPaths: Record<number, string> = {};
      if (splitChk.checked && sourcePdfBytes) {
        statusEl.textContent = '正在加载 PDF 物理切分引擎...';
        const splitter = await PdfPhysicalSplitter.fromBytes(sourcePdfBytes);
        for (let i = 0; i < selectedSections.length; i++) {
          const sec = selectedSections[i]!;
          statusEl.textContent = `正在物理切分并上传小 PDF (${i + 1}/${selectedSections.length})：${sec.title} (p.${sec.pageStart}-${sec.pageEnd})...`;
          const partBytes = await splitter.extractRange(sec.pageStart, sec.pageEnd);
          const partFileName = buildSplitPdfFileName(
            parsedPlan.bookTitle,
            i,
            sec.title,
            sec.pageStart,
            sec.pageEnd,
          );
          sectionPdfAssetPaths[sec.index] = await options.repo.api.uploadPdfAsset(partFileName, partBytes);
        }
      }

      // 2. Upload full monolith PDF ONLY if user didn't split OR explicitly checked keepFull
      let pdfPath: string | null = resolvedPdfAssetPath || null;
      if (isLocalFile && sourcePdfBytes && (!splitChk.checked || keepFullChk.checked)) {
        statusEl.textContent = '正在上传完整原书 PDF 到思源 assets 目录...';
        pdfPath = await options.repo.api.uploadPdfAsset(uploadedFileName || `${parsedPlan.bookTitle}.pdf`, sourcePdfBytes);
      }

      let notebookId = nbSelect.value;
      if (notebookId === '__new__' || !notebookId) {
        statusEl.textContent = `正在创建笔记本「${parsedPlan.bookTitle}」...`;
        const nb = await options.repo.api.createNotebook(parsedPlan.bookTitle);
        notebookId = nb.id;
      }

      const res = await options.repo.autoImportPdfBook({
        notebookId,
        pdfAssetPath: pdfPath,
        sectionPdfAssetPaths: splitChk.checked ? sectionPdfAssetPaths : undefined,
        plan: parsedPlan,
        selectedSectionIndices: checkedIndices,
        createDive: diveChk.checked,
        watchBook: watchChk.checked,
        sequentialMode: seqChk.checked,
        onProgress: (done, total, t) => {
          statusEl.textContent = `正在生成思源小节 (${done}/${total})：${t}`;
        },
      });

      showMessage(
        `全自动导入完成！已生成 ${res.createdSectionDocIds.length} 篇章节${splitChk.checked ? '（每章均已物理切分为独立小 PDF）' : ''}并创建 Dive 专题`,
      );
      dialog.destroy();
      options.onImported({
        rootDocId: res.rootDocId,
        diveId: res.diveId,
        count: res.createdSectionDocIds.length,
      });
    } catch (err) {
      statusEl.textContent = `导入失败：${err instanceof Error ? err.message : String(err)}`;
      showMessage(statusEl.textContent, 4500, 'error');
      commitBtn.disabled = false;
      parseBtn.disabled = false;
    }
  });

  cancelBtn.addEventListener('click', () => dialog.destroy());
}
