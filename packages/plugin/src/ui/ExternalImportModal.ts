import { Dialog, showMessage } from 'siyuan';
import {
  htmlToCleanMarkdown,
  parseAnkiApkg,
  parseAnkiTextExport,
  parseEpubToChapterPlan,
  PUSH_QUEUE_PRIORITIES,
  type EpubChapterPlan,
  type ImportedFlashcard,
  type PushQueuePriority,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { escapeHtml } from './render-helpers.js';

type ImportTab = 'epub' | 'anki' | 'web';

export async function openExternalImportModal(options: {
  repo: MemoFlowRepository;
  initialTab?: ImportTab;
  onImported: (res: { diveId?: string | null }) => void;
}): Promise<void> {
  const notebooks = await options.repo.api.listNotebooks().catch(() => []);
  if (notebooks.length === 0) {
    showMessage('请先在思源中至少打开一个笔记本', 3000, 'error');
    return;
  }

  let activeTab: ImportTab = options.initialTab ?? 'epub';
  let parsedEpub: EpubChapterPlan | null = null;
  let parsedAnki: { deckName: string; cards: ImportedFlashcard[] } | null = null;

  const dialog = new Dialog({
    title: '外部生态导入中心（EPUB 拆章 / Anki .apkg·TXT / 网页长文）',
    content: `<div id="mf-ext-root" class="mf-modal" style="padding:16px 20px;max-height:80vh;overflow-y:auto;"></div>`,
    width: '720px',
  });

  const root = dialog.element.querySelector('#mf-ext-root') as HTMLDivElement;

  const render = () => {
    const nbSelectHtml = `
      <label class="mf-rule-field" style="margin-bottom:12px;">
        <span>目标思源笔记本</span>
        <select id="mf-ext-nb" class="mf-select">
          ${notebooks.map((nb) => `<option value="${escapeHtml(nb.id)}">${escapeHtml(nb.name)}</option>`).join('')}
        </select>
      </label>
    `;

    root.innerHTML = `
      <div class="mf-segmented" style="margin-bottom:14px;">
        <button class="mf-seg-btn ${activeTab === 'epub' ? 'is-active' : ''}" data-itab="epub" type="button">📚 EPUB 电子书拆章</button>
        <button class="mf-seg-btn ${activeTab === 'anki' ? 'is-active' : ''}" data-itab="anki" type="button">⚡ Anki 牌组 (.apkg / .txt)</button>
        <button class="mf-seg-btn ${activeTab === 'web' ? 'is-active' : ''}" data-itab="web" type="button">🌐 网页 / 长文导入拆节</button>
      </div>
      ${nbSelectHtml}
      <div id="mf-ext-body"></div>
    `;

    root.querySelectorAll<HTMLButtonElement>('[data-itab]').forEach((b) => {
      b.addEventListener('click', () => {
        activeTab = b.dataset.itab as ImportTab;
        render();
      });
    });

    const body = root.querySelector('#mf-ext-body') as HTMLDivElement;
    const getNotebookId = () => (root.querySelector('#mf-ext-nb') as HTMLSelectElement).value;

    if (activeTab === 'epub') {
      body.innerHTML = `
        <div class="mf-draft-card">
          <div style="font-weight:650;margin-bottom:6px;">选择本地 .epub 电子书（纯本地解析，不上传任何第三方）</div>
          <input id="mf-epub-file" type="file" accept=".epub" style="margin-bottom:10px;" />
          <div id="mf-epub-status" style="font-size:12px;color:var(--b3-theme-on-surface);">
            ${parsedEpub ? `已解析《${escapeHtml(parsedEpub.bookTitle)}》：共 <strong>${parsedEpub.chapters.length}</strong> 章` : '支持标准 EPUB 2/3 电子书，自动提取目录章节转 Markdown、错峰排期并建 Dive 专题。'}
          </div>
          ${
            parsedEpub
              ? `<div style="max-height:220px;overflow-y:auto;margin-top:10px;border-top:1px solid var(--b3-border-color);padding-top:8px;">
                  ${parsedEpub.chapters
                    .map(
                      (c, i) => `
                      <label style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;padding:3px 0;cursor:pointer;">
                        <span><input type="checkbox" class="mf-epub-chk" value="${c.index}" checked /> <strong>#${i + 1}</strong> ${escapeHtml(c.title)}</span>
                        <span class="mf-tabular" style="color:var(--b3-theme-on-surface);">${c.charCount}字 · P${c.priority} · ${c.staggerOffsetDays === 0 ? '今日' : `+${c.staggerOffsetDays}天`}</span>
                      </label>`,
                    )
                    .join('')}
                </div>
                <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                  <button id="mf-epub-go" class="mf-btn mf-btn--primary" type="button">一键拆章导入思源并建 Dive</button>
                </div>`
              : ''
          }
        </div>
      `;

      (body.querySelector('#mf-epub-file') as HTMLInputElement).addEventListener('change', async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const st = body.querySelector('#mf-epub-status') as HTMLDivElement;
        st.textContent = `正在解析 EPUB：${file.name}…`;
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          parsedEpub = await parseEpubToChapterPlan(bytes, { fallbackTitle: file.name });
          render();
        } catch (err) {
          st.textContent = `解析失败：${err instanceof Error ? err.message : String(err)}`;
        }
      });

      body.querySelector('#mf-epub-go')?.addEventListener('click', async () => {
        if (!parsedEpub) return;
        const btn = body.querySelector('#mf-epub-go') as HTMLButtonElement;
        const selectedIndices = [...body.querySelectorAll<HTMLInputElement>('.mf-epub-chk:checked')].map((i) =>
          Number(i.value),
        );
        btn.disabled = true;
        btn.textContent = '正在写入思源章节…';
        try {
          const res = await options.repo.importEpubBook({
            notebookId: getNotebookId(),
            plan: parsedEpub,
            selectedIndices,
            createDive: true,
            onProgress: (done, total) => {
              btn.textContent = `导入章节 (${done}/${total})…`;
            },
          });
          showMessage(`已成功导入《${parsedEpub.bookTitle}》共 ${res.createdDocIds.length} 章！`);
          dialog.destroy();
          options.onImported({ diveId: res.diveId });
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '一键拆章导入思源并建 Dive';
          showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
        }
      });
      return;
    }

    if (activeTab === 'anki') {
      body.innerHTML = `
        <div class="mf-draft-card">
          <div style="font-weight:650;margin-bottom:6px;">导入 Anki 牌组（支持 .apkg 安装包 或 Anki 导出的 .txt / .tsv / .csv）</div>
          <input id="mf-anki-file" type="file" accept=".apkg,.txt,.tsv,.csv" style="margin-bottom:10px;" />
          <div id="mf-anki-status" style="font-size:12px;color:var(--b3-theme-on-surface);">
            ${parsedAnki ? `已解析牌组「${escapeHtml(parsedAnki.deckName)}」：共 <strong>${parsedAnki.cards.length}</strong> 张卡片（自动识别 <code>{{c1::...}}</code> 挖空与问答卡，自动转换 MathJax 公式）` : '纯本地解析，无需 WASM；自动识别 Anki 挖空与公式并按每日新卡限额错峰排入 FSRS-6 队列。'}
          </div>
          ${
            parsedAnki
              ? `<div class="mf-rules-grid" style="margin-top:10px;">
                  <label class="mf-rule-field">
                    <span>牌组名称</span>
                    <input id="mf-anki-name" class="mf-input" value="${escapeHtml(parsedAnki.deckName)}" />
                  </label>
                  <label class="mf-rule-field">
                    <span>每日错峰投放（张/天）</span>
                    <input id="mf-anki-perday" class="mf-input" type="number" min="5" max="200" value="25" />
                  </label>
                  <label class="mf-rule-field">
                    <span>默认优先级</span>
                    <select id="mf-anki-prio" class="mf-select">
                      ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${p === 4 ? 'selected' : ''}>P${p}</option>`).join('')}
                    </select>
                  </label>
                </div>
                <div style="margin-top:10px;border-top:1px solid var(--b3-border-color);padding-top:8px;font-size:12px;">
                  <div style="font-weight:600;margin-bottom:4px;">前 5 张预览（单次最多导入 500 张）：</div>
                  ${parsedAnki.cards
                    .slice(0, 5)
                    .map(
                      (c, i) =>
                        `<div style="padding:3px 0;color:var(--b3-theme-on-surface);">#${i + 1} [${c.clozeKind === 'text' ? '挖空' : '问答'}] ${escapeHtml(c.title)}</div>`,
                    )
                    .join('')}
                </div>
                <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                  <button id="mf-anki-go" class="mf-btn mf-btn--primary" type="button">确认导入思源并排入 FSRS-6 队列</button>
                </div>`
              : ''
          }
        </div>
      `;

      (body.querySelector('#mf-anki-file') as HTMLInputElement).addEventListener('change', async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const st = body.querySelector('#mf-anki-status') as HTMLDivElement;
        st.textContent = `正在解析 ${file.name}…`;
        try {
          if (file.name.toLowerCase().endsWith('.apkg')) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            parsedAnki = await parseAnkiApkg(bytes);
          } else {
            const text = await file.text();
            const cards = parseAnkiTextExport(text);
            parsedAnki = { deckName: file.name.replace(/\.(txt|tsv|csv)$/i, ''), cards };
          }
          render();
        } catch (err) {
          st.textContent = `解析失败：${err instanceof Error ? err.message : String(err)}`;
        }
      });

      body.querySelector('#mf-anki-go')?.addEventListener('click', async () => {
        if (!parsedAnki) return;
        const btn = body.querySelector('#mf-anki-go') as HTMLButtonElement;
        const deckName = (body.querySelector('#mf-anki-name') as HTMLInputElement).value.trim() || parsedAnki.deckName;
        const staggerPerDay = Math.max(5, Number((body.querySelector('#mf-anki-perday') as HTMLInputElement).value) || 25);
        const priority = Number((body.querySelector('#mf-anki-prio') as HTMLSelectElement).value) as PushQueuePriority;
        btn.disabled = true;
        btn.textContent = '正在写入思源块…';
        try {
          const res = await options.repo.importAnkiFlashcards({
            notebookId: getNotebookId(),
            deckName,
            cards: parsedAnki.cards,
            priority,
            staggerPerDay,
            createDive: true,
            onProgress: (done, total) => {
              btn.textContent = `导入卡片 (${done}/${total})…`;
            },
          });
          showMessage(`已成功导入 Anki 牌组「${deckName}」共 ${res.importedIds.length} 张 FSRS-6 闪卡！`);
          dialog.destroy();
          options.onImported({ diveId: res.diveId });
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '确认导入思源并排入 FSRS-6 队列';
          showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
        }
      });
      return;
    }

    // Tab 3: Web HTML / Markdown article import & auto-split
    body.innerHTML = `
      <div class="mf-draft-card">
        <label class="mf-rule-field" style="margin-bottom:10px;">
          <span>文章标题</span>
          <input id="mf-web-title" class="mf-input" placeholder="例如：Deep Learning Chapter 4 — Numerical Computation" />
        </label>
        <label class="mf-rule-field" style="margin-bottom:10px;">
          <span>粘贴网页 HTML 源码或长 Markdown 正文（自动清洗 HTML 标签与 MathJax 公式）</span>
          <textarea id="mf-web-body" class="mf-textarea" style="min-height:180px;" placeholder="直接粘贴网页文章内容、HTML 或 Markdown…"></textarea>
        </label>
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12px;margin-bottom:12px;">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input id="mf-web-split" type="checkbox" checked />
            自动按 H2 标题 / 段落拆分为多个渐进切片并错峰入队
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;">
            优先级
            <select id="mf-web-prio" class="mf-select" style="padding:3px 6px;">
              ${PUSH_QUEUE_PRIORITIES.map((p) => `<option value="${p}" ${p === 3 ? 'selected' : ''}>P${p}</option>`).join('')}
            </select>
          </label>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button id="mf-web-go" class="mf-btn mf-btn--primary" type="button">导入思源并加入渐进阅读队列</button>
        </div>
      </div>
    `;

    body.querySelector('#mf-web-go')!.addEventListener('click', async () => {
      const title = (body.querySelector('#mf-web-title') as HTMLInputElement).value.trim() || '网页渐进文章';
      const raw = (body.querySelector('#mf-web-body') as HTMLTextAreaElement).value.trim();
      if (!raw) {
        showMessage('请先粘贴文章正文', 3000, 'error');
        return;
      }
      const looksHtml = /<(p|div|h[1-6]|article|section|br)\b/i.test(raw);
      const md = looksHtml ? htmlToCleanMarkdown(raw) : raw;
      const autoSplit = (body.querySelector('#mf-web-split') as HTMLInputElement).checked;
      const priority = Number((body.querySelector('#mf-web-prio') as HTMLSelectElement).value) as PushQueuePriority;

      const btn = body.querySelector('#mf-web-go') as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = '正在导入思源…';
      try {
        const res = await options.repo.importWebOrMarkdownArticle({
          notebookId: getNotebookId(),
          title,
          markdown: md,
          autoSplit,
          priority,
          createDive: autoSplit,
        });
        showMessage(`已导入《${title}》（生成 ${res.createdIds.length} 个渐进学习节点）！`);
        dialog.destroy();
        options.onImported({ diveId: res.diveId });
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '导入思源并加入渐进阅读队列';
        showMessage(err instanceof Error ? err.message : String(err), 4000, 'error');
      }
    });
  };

  render();
}
