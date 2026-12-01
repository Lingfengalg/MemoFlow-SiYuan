import { Dialog, showMessage } from 'siyuan';
import type { AiExplanationRecord, ClozeKind, PushQueuePriority } from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import { openFormulaClozeModal } from './ClozeModal.js';
import { escapeHtml, renderMemoMarkdownHtml } from './render-helpers.js';

/**
 * Extracts clean text + exact LaTeX from a DOM Selection inside a container rendered by KaTeX,
 * preventing KaTeX's duplicated MathML + visual HTML text from polluting flashcards.
 */
export function extractCleanSelectionText(container: HTMLElement | null): string {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return '';
  const range = sel.getRangeAt(0);
  if (container && !container.contains(range.commonAncestorContainer)) {
    return '';
  }

  try {
    const frag = range.cloneContents();
    const wrapper = document.createElement('div');
    wrapper.appendChild(frag);

    // Replace rendered KaTeX nodes with crisp $...$ / $$...$$ LaTeX
    wrapper.querySelectorAll('.katex-display').forEach((el) => {
      const ann = el.querySelector('annotation[encoding="application/x-tex"]');
      const tex = ann?.textContent?.trim();
      if (tex) el.replaceWith(document.createTextNode(`\n$$${tex}$$\n`));
    });
    wrapper.querySelectorAll('.katex').forEach((el) => {
      const ann = el.querySelector('annotation[encoding="application/x-tex"]');
      const tex = ann?.textContent?.trim();
      if (tex) el.replaceWith(document.createTextNode(`$${tex}$`));
    });

    const cleaned = (wrapper.textContent || '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (cleaned) return cleaned;
  } catch {
    // Fallback to raw selection text
  }

  return sel.toString().trim();
}

function extractFirstLatexSnippet(text: string): string {
  const blockMatch = text.match(/\$\$([\s\S]+?)\$\$/);
  if (blockMatch?.[1]) return blockMatch[1].trim();
  const inlineMatch = text.match(/\$([^\n$]+?)\$/);
  if (inlineMatch?.[1]) return inlineMatch[1].trim();
  return text.trim();
}

function suggestTitleFromSelection(text: string): string {
  const clean = text
    .replace(/\$\$/g, '')
    .replace(/\$/g, '')
    .replace(/[#>*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 44) || 'AI 精讲难点闪卡';
}

/**
 * Reusable 1-second card creator from ANY highlighted text (inside AI Explanation OR native SiYuan editor).
 */
export function openQuickSelectionToCardDialog(options: {
  repo: MemoFlowRepository;
  sourceBlockId: string;
  initialSelection?: string;
  defaultTitle?: string;
  defaultPriority?: PushQueuePriority;
  sourceLabel?: string;
  onCreated?: () => void;
}): void {
  const rawSel = (options.initialSelection || '').trim();
  const parentNode = options.repo.state.nodes[options.sourceBlockId];
  const initPriority: PushQueuePriority =
    options.defaultPriority ?? parentNode?.effectivePriority ?? 2;

  const autoTitle = options.defaultTitle?.trim() || suggestTitleFromSelection(rawSel);
  const autoQuestion = rawSel
    ? `请解释/推导这一关键点：${suggestTitleFromSelection(rawSel)}`
    : '';

  const dialog = new Dialog({
    title: options.sourceLabel
      ? `⚡ 选区转闪卡 · ${options.sourceLabel}`
      : '⚡ 划选不懂部分 → 秒存 FSRS-6 记忆卡片',
    content: `<div class="mf-modal" style="padding:16px;display:flex;flex-direction:column;gap:12px;">
      <div class="mf-muted" style="font-size:12px;line-height:1.5;">
        存入思源原文档下并自动加入 FSRS-6 渐进复习流（继承父优先级）。支持 <code>{{c1::关键词}}</code> 挖空和 <code>$LaTeX$</code> 公式。
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button id="mf-qsc-mode-qa" class="mf-btn mf-btn--primary mf-btn--sm" type="button">问答卡（不懂点→精讲答案）</button>
        <button id="mf-qsc-mode-cloze" class="mf-btn mf-btn--sm" type="button">原文挖空卡（{{c1::...}}）</button>
        <button id="mf-qsc-wrap-c1" class="mf-btn mf-btn--sm" type="button" title="先在正面框选关键词，再点此一键挖空">🔲 把正面选中词挖空 {{c1::...}}</button>
        <span style="flex:1;"></span>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;">
          优先级
          <select id="mf-qsc-prio" class="mf-select" style="padding:4px 8px;">
            ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
              .map((p) => `<option value="${p}" ${p === initPriority ? 'selected' : ''}>P${p}</option>`)
              .join('')}
          </select>
        </label>
      </div>

      <label style="display:flex;flex-direction:column;gap:4px;">
        <span style="font-size:12px;font-weight:600;">卡片标题</span>
        <input id="mf-qsc-title" class="mf-input" value="${escapeHtml(autoTitle)}" placeholder="例如：为什么列空间维数等于秩？" />
      </label>

      <label style="display:flex;flex-direction:column;gap:4px;">
        <span style="font-size:12px;font-weight:600;" id="mf-qsc-front-lbl">正面（提问 / 挖空题干）</span>
        <textarea id="mf-qsc-front" class="mf-textarea" style="min-height:84px;" placeholder="写下你不懂的问题，或切到挖空模式框选关键结论...">${escapeHtml(autoQuestion)}</textarea>
      </label>

      <label style="display:flex;flex-direction:column;gap:4px;">
        <span style="font-size:12px;font-weight:600;">背面（AI 精讲原文 / 答案解析）</span>
        <textarea id="mf-qsc-back" class="mf-textarea" style="min-height:110px;" placeholder="AI 讲解中你划选的片段会自动填在这里...">${escapeHtml(rawSel)}</textarea>
      </label>

      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;flex-wrap:wrap;">
        <button id="mf-qsc-to-formula" class="mf-btn mf-btn--sm" type="button">∑ 改用公式局部挖空</button>
        <div style="display:flex;gap:8px;">
          <button id="mf-qsc-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-qsc-save" class="mf-btn mf-btn--primary" type="button">💾 存入思源并加入复习</button>
        </div>
      </div>
    </div>`,
    width: '660px',
  });

  const root = dialog.element;
  const qaBtn = root.querySelector('#mf-qsc-mode-qa') as HTMLButtonElement;
  const clozeBtn = root.querySelector('#mf-qsc-mode-cloze') as HTMLButtonElement;
  const wrapC1Btn = root.querySelector('#mf-qsc-wrap-c1') as HTMLButtonElement;
  const prioSelect = root.querySelector('#mf-qsc-prio') as HTMLSelectElement;
  const titleInput = root.querySelector('#mf-qsc-title') as HTMLInputElement;
  const frontLbl = root.querySelector('#mf-qsc-front-lbl') as HTMLSpanElement;
  const frontInput = root.querySelector('#mf-qsc-front') as HTMLTextAreaElement;
  const backInput = root.querySelector('#mf-qsc-back') as HTMLTextAreaElement;
  const toFormulaBtn = root.querySelector('#mf-qsc-to-formula') as HTMLButtonElement;
  const cancelBtn = root.querySelector('#mf-qsc-cancel') as HTMLButtonElement;
  const saveBtn = root.querySelector('#mf-qsc-save') as HTMLButtonElement;

  let cardMode: ClozeKind = 'qa';

  const applyModeUi = (mode: ClozeKind) => {
    cardMode = mode;
    qaBtn.classList.toggle('mf-btn--primary', mode === 'qa');
    clozeBtn.classList.toggle('mf-btn--primary', mode === 'text');
    frontLbl.textContent =
      mode === 'text'
        ? '正面（含 {{c1::挖空内容}} 的句子 — 框选关键词点上方「挖空」按钮）'
        : '正面（提问 — 复习时先回忆再翻看背面解析）';
  };

  qaBtn.addEventListener('click', () => {
    if (cardMode !== 'qa') {
      if (rawSel && !backInput.value.trim()) backInput.value = rawSel;
      if (rawSel && frontInput.value.trim() === rawSel) {
        frontInput.value = autoQuestion;
      }
    }
    applyModeUi('qa');
  });

  clozeBtn.addEventListener('click', () => {
    if (cardMode !== 'text') {
      if (rawSel) {
        frontInput.value = rawSel;
        backInput.value = '';
      }
    }
    applyModeUi('text');
  });

  wrapC1Btn.addEventListener('click', () => {
    const start = frontInput.selectionStart ?? 0;
    const end = frontInput.selectionEnd ?? 0;
    if (end <= start) {
      showMessage('请先在「正面」输入框中用鼠标选中要挖空的词或短语', 3000, 'info');
      frontInput.focus();
      return;
    }
    const val = frontInput.value;
    const selected = val.slice(start, end);
    const wrapped = `{{c1::${selected}}}`;
    frontInput.value = val.slice(0, start) + wrapped + val.slice(end);
    frontInput.focus();
    frontInput.setSelectionRange(start, start + wrapped.length);
    applyModeUi('text');
  });

  toFormulaBtn.addEventListener('click', () => {
    const latex = extractFirstLatexSnippet(backInput.value || frontInput.value || rawSel);
    dialog.destroy();
    openFormulaClozeModal({
      repo: options.repo,
      sourceBlockId: options.sourceBlockId,
      initialLatex: latex,
      defaultPriority: (Number(prioSelect.value) || initPriority) as PushQueuePriority,
      onCreated: options.onCreated,
    });
  });

  cancelBtn.addEventListener('click', () => dialog.destroy());

  saveBtn.addEventListener('click', async () => {
    const frontMd = frontInput.value.trim();
    const backMd = backInput.value.trim();
    if (!frontMd) {
      showMessage('请填写卡片正面内容', 3000, 'error');
      frontInput.focus();
      return;
    }

    const detectedKind: ClozeKind =
      /\{\{c\d+::[\s\S]+?\}\}/.test(frontMd) ? 'text' : cardMode;

    if (detectedKind === 'text' && !/\{\{c\d+::[\s\S]+?\}\}/.test(frontMd)) {
      showMessage('挖空卡需要至少一个 {{c1::...}} 标记，或切回「问答卡」模式', 3500, 'error');
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = '保存中...';
    try {
      const priority = (Number(prioSelect.value) ?? initPriority) as PushQueuePriority;
      const card = await options.repo.createClozeCard(options.sourceBlockId, {
        title: titleInput.value.trim() || suggestTitleFromSelection(frontMd),
        clozeKind: detectedKind,
        frontMd,
        backMd,
        clozeGroup: 1,
        priority,
      });
      showMessage(`已生成闪卡「${card.title}」（P${card.effectivePriority}），已写入思源并加入复习队列`, 3500, 'info');
      dialog.destroy();
      options.onCreated?.();
    } catch (err) {
      saveBtn.disabled = false;
      saveBtn.textContent = '💾 存入思源并加入复习';
      showMessage(`制卡失败：${err instanceof Error ? err.message : String(err)}`, 4500, 'error');
    }
  });
}

/**
 * Interactive AI Deep Page Explanation Modal:
 * 1) Sends entire current page (full Markdown + optional whole-page PDF canvas PNG) to Antigravity MCP.
 * 2) Auto-polls for Antigravity's `publish_ai_explanation` write-back (or lets user paste external AI text).
 * 3) Lets user highlight ANY confusing passage / formula directly inside the AI explanation and turn it into
 *    a Flashcard, Formula Cloze, Incremental Excerpt, or Follow-Up AI question in 1 click!
 */
export function openAiExplanationModal(options: {
  repo: MemoFlowRepository;
  sourceBlockId: string;
  pdfAsset?: string | null;
  pdfPage?: number | null;
  initialPageImageAsset?: string | null;
  autoRequestOnOpen?: boolean;
  onMutated?: () => void;
}): void {
  const node = options.repo.state.nodes[options.sourceBlockId];
  const title = node?.title || '当前学习页';
  const pdfPage = options.pdfPage ?? node?.sourceAnchor?.pdfPage ?? null;
  const pdfAsset = options.pdfAsset ?? node?.sourceAnchor?.pdfAsset ?? null;

  let activeExpId: string | null = null;
  let lastKnownTopId: string | null = null;
  let isWaitingForAi = false;
  let lastSelectionText = '';
  let pollTimer: number | null = null;
  let showPasteBox = false;
  let showAskInput = false;

  const dialog = new Dialog({
    title: `🤖 AI 逐页深度精讲 · 划选不懂部分秒制卡`,
    content: `<div class="mf-ai-exp-shell">
      <div class="mf-ai-exp-top">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
          <span style="font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:360px;" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          ${pdfPage ? `<span class="mf-badge mf-badge--due">PDF 第 ${pdfPage} 页</span>` : ''}
          ${options.initialPageImageAsset ? `<span class="mf-badge" style="color:var(--mf-accent);border-color:var(--mf-accent);">✓ 已附整页高清截图</span>` : ''}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <button id="mf-aiexp-send" class="mf-btn mf-btn--primary mf-btn--sm" type="button">📤 发整页给 Antigravity 精讲</button>
          <button id="mf-aiexp-toggle-ask" class="mf-btn mf-btn--sm" type="button">✏️ 指定提问</button>
          <button id="mf-aiexp-refresh" class="mf-btn mf-btn--sm" type="button">🔄 刷新接收</button>
          <button id="mf-aiexp-toggle-paste" class="mf-btn mf-btn--sm" type="button">📋 粘贴外部 AI 讲解</button>
        </div>
      </div>

      <div id="mf-aiexp-ask-box" style="display:none;padding:10px 14px;border-bottom:1px solid var(--b3-border-color);background:var(--b3-theme-surface);gap:8px;align-items:center;">
        <input id="mf-aiexp-ask-input" class="mf-input" style="flex:1;" placeholder="可选：补充你的侧重点，例如「用大白话讲清楚为什么秩等于主元个数，并举一个 3x3 例子」" />
        <button id="mf-aiexp-ask-go" class="mf-btn mf-btn--primary mf-btn--sm" type="button">发送并等待精讲</button>
      </div>

      <div id="mf-aiexp-paste-box" style="display:none;padding:12px 14px;border-bottom:1px solid var(--b3-border-color);background:var(--b3-theme-surface);flex-direction:column;gap:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-size:12px;font-weight:600;">粘贴来自任意 AI（ChatGPT / DeepSeek / Antigravity 对话）的精讲 Markdown / LaTeX：</span>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;">
            <input id="mf-aiexp-paste-append" type="checkbox" checked /> 同时写入思源原文档末尾
          </label>
        </div>
        <textarea id="mf-aiexp-paste-text" class="mf-textarea" style="min-height:110px;" placeholder="把 AI 讲解全文粘贴到这里，保存后即可直接用鼠标划选不懂的部分一键制卡..."></textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="mf-aiexp-paste-cancel" class="mf-btn mf-btn--sm" type="button">收起</button>
          <button id="mf-aiexp-paste-save" class="mf-btn mf-btn--primary mf-btn--sm" type="button">保存并开始划选制卡</button>
        </div>
      </div>

      <div id="mf-aiexp-wait-banner" style="display:none;padding:8px 14px;background:rgba(59,130,246,0.1);border-bottom:1px solid var(--b3-border-color);font-size:12px;align-items:center;justify-content:space-between;gap:8px;">
        <span id="mf-aiexp-wait-msg">⏳ 已将本页内容/图像同步到 Antigravity 锚点！请在 Antigravity 对话框发送「精讲当前页」，AI 调用 publish_ai_explanation 后这里会自动刷新。</span>
        <button id="mf-aiexp-copy-prompt" class="mf-btn mf-btn--sm" type="button">📋 复制发给 AI 的指令</button>
      </div>

      <div id="mf-aiexp-tabs" class="mf-ai-exp-tabs"></div>

      <div id="mf-aiexp-body" class="mf-ai-exp-body">
        <div id="mf-aiexp-prose" class="mf-ai-exp-prose"></div>
      </div>

      <div class="mf-ai-sel-bar">
        <div id="mf-aiexp-sel-preview" class="mf-ai-sel-preview">
          💡 用鼠标在上方 AI 讲解中直接划选任何不太懂的段落或公式，即可一键存成卡片或继续追问
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;flex-shrink:0;">
          <button id="mf-aiexp-btn-card" class="mf-btn mf-btn--primary mf-btn--sm" type="button">⚡ 划选存为闪卡</button>
          <button id="mf-aiexp-btn-formula" class="mf-btn mf-btn--sm" type="button">∑ 公式局部挖空</button>
          <button id="mf-aiexp-btn-extract" class="mf-btn mf-btn--sm" type="button">✂ 存为渐进摘录</button>
          <button id="mf-aiexp-btn-followup" class="mf-btn mf-btn--sm" type="button">❓ 没懂？追问 AI</button>
        </div>
      </div>
    </div>`,
    width: 'min(920px, 92vw)',
    height: 'min(84vh, 840px)',
    destroyCallback: () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      document.removeEventListener('selectionchange', onSelectionChange);
    },
  });

  const root = dialog.element;
  const sendBtn = root.querySelector('#mf-aiexp-send') as HTMLButtonElement;
  const toggleAskBtn = root.querySelector('#mf-aiexp-toggle-ask') as HTMLButtonElement;
  const askBox = root.querySelector('#mf-aiexp-ask-box') as HTMLDivElement;
  const askInput = root.querySelector('#mf-aiexp-ask-input') as HTMLInputElement;
  const askGoBtn = root.querySelector('#mf-aiexp-ask-go') as HTMLButtonElement;
  const refreshBtn = root.querySelector('#mf-aiexp-refresh') as HTMLButtonElement;
  const togglePasteBtn = root.querySelector('#mf-aiexp-toggle-paste') as HTMLButtonElement;
  const pasteBox = root.querySelector('#mf-aiexp-paste-box') as HTMLDivElement;
  const pasteText = root.querySelector('#mf-aiexp-paste-text') as HTMLTextAreaElement;
  const pasteAppend = root.querySelector('#mf-aiexp-paste-append') as HTMLInputElement;
  const pasteCancelBtn = root.querySelector('#mf-aiexp-paste-cancel') as HTMLButtonElement;
  const pasteSaveBtn = root.querySelector('#mf-aiexp-paste-save') as HTMLButtonElement;
  const waitBanner = root.querySelector('#mf-aiexp-wait-banner') as HTMLDivElement;
  const waitMsg = root.querySelector('#mf-aiexp-wait-msg') as HTMLSpanElement;
  const copyPromptBtn = root.querySelector('#mf-aiexp-copy-prompt') as HTMLButtonElement;
  const tabsEl = root.querySelector('#mf-aiexp-tabs') as HTMLDivElement;
  const proseEl = root.querySelector('#mf-aiexp-prose') as HTMLDivElement;
  const selPreviewEl = root.querySelector('#mf-aiexp-sel-preview') as HTMLDivElement;
  const cardBtn = root.querySelector('#mf-aiexp-btn-card') as HTMLButtonElement;
  const formulaBtn = root.querySelector('#mf-aiexp-btn-formula') as HTMLButtonElement;
  const extractBtn = root.querySelector('#mf-aiexp-btn-extract') as HTMLButtonElement;
  const followupBtn = root.querySelector('#mf-aiexp-btn-followup') as HTMLButtonElement;

  const updateSelectionUi = () => {
    const fresh = extractCleanSelectionText(proseEl);
    if (fresh) {
      lastSelectionText = fresh;
    }
    if (lastSelectionText) {
      const compact = lastSelectionText.replace(/\s+/g, ' ');
      const short = compact.length > 76 ? `${compact.slice(0, 76)}…` : compact;
      selPreviewEl.innerHTML = `<span class="mf-badge" style="color:var(--mf-accent);border-color:var(--mf-accent);margin-right:6px;">已划选 ${lastSelectionText.length} 字</span><span>${escapeHtml(short)}</span>`;
    } else {
      selPreviewEl.textContent =
        '💡 用鼠标在上方 AI 讲解中直接划选任何不太懂的段落或公式，即可一键存成卡片或继续追问';
    }
  };

  const onSelectionChange = () => {
    const fresh = extractCleanSelectionText(proseEl);
    if (fresh) {
      lastSelectionText = fresh;
      updateSelectionUi();
    }
  };
  document.addEventListener('selectionchange', onSelectionChange);
  proseEl.addEventListener('mouseup', () => updateSelectionUi());
  proseEl.addEventListener('keyup', () => updateSelectionUi());

  const getSelectedOrWarn = (): string | null => {
    const live = extractCleanSelectionText(proseEl);
    const chosen = live || lastSelectionText;
    if (!chosen) {
      showMessage('请先用鼠标在上方 AI 讲解正文中划选你不太懂的段落或公式', 3200, 'info');
      return null;
    }
    return chosen;
  };

  const getNodeExplanations = (): AiExplanationRecord[] =>
    options.repo.getExplanationsForNode(options.sourceBlockId, node?.rootDocId);

  const renderExplanations = () => {
    const list = getNodeExplanations();
    if (list.length === 0) {
      activeExpId = null;
      tabsEl.style.display = 'none';
      proseEl.innerHTML = `<div class="mf-empty" style="padding:36px 20px;">
        <div style="font-size:16px;font-weight:700;margin-bottom:8px;">本页还没有 AI 深度精讲</div>
        <div class="mf-muted" style="max-width:520px;margin:0 auto 14px;line-height:1.7;">
          点击左上角 <strong>「📤 发整页给 Antigravity 精讲」</strong>，然后直接对 Antigravity 说
          <code>帮我最详细地讲解当前页并写回思源</code>；<br/>
          或者点击 <strong>「📋 粘贴外部 AI 讲解」</strong> 把任何 AI 的回答粘贴进来，即可直接划选不懂的部分一键制卡！
        </div>
      </div>`;
      return;
    }

    if (!activeExpId || !list.some((e) => e.id === activeExpId)) {
      activeExpId = list[0]!.id;
    }
    const current = list.find((e) => e.id === activeExpId) ?? list[0]!;
    lastKnownTopId = list[0]!.id;

    tabsEl.style.display = 'flex';
    tabsEl.innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;flex:1;min-width:0;">
        ${list
          .map((e, idx) => {
            const dt = new Date(e.createdAt);
            const ts = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
            const label = e.pdfPage ? `p.${e.pdfPage} · ${ts}` : `精讲 #${list.length - idx} · ${ts}`;
            return `<button class="mf-btn mf-btn--sm ${e.id === current.id ? 'mf-btn--primary' : ''}" data-exp-id="${escapeHtml(e.id)}" type="button">${escapeHtml(label)}</button>`;
          })
          .join('')}
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">
        ${current.siyuanBlockId ? `<span class="mf-badge" style="color:var(--mf-accent);border-color:var(--mf-accent);" title="该精讲已自动追加写入思源原文档末尾">✓ 已同步思源原文档</span>` : ''}
        <button id="mf-aiexp-del-cur" class="mf-btn mf-btn--sm" style="color:#dc2626;" type="button">🗑 删除此篇</button>
      </div>
    `;

    tabsEl.querySelectorAll<HTMLButtonElement>('[data-exp-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeExpId = btn.dataset.expId ?? null;
        lastSelectionText = '';
        updateSelectionUi();
        renderExplanations();
      });
    });

    tabsEl.querySelector('#mf-aiexp-del-cur')?.addEventListener('click', async () => {
      await options.repo.deleteAiExplanation(current.id);
      lastSelectionText = '';
      updateSelectionUi();
      renderExplanations();
      options.onMutated?.();
      showMessage('已删除该条精讲记录', 2200, 'info');
    });

    const headerHtml = current.userQuestion
      ? `<div style="padding:8px 12px;margin-bottom:12px;border-radius:8px;background:var(--b3-theme-surface);border-left:3px solid var(--mf-accent);font-size:12px;">
          <strong>提问焦点：</strong>${escapeHtml(current.userQuestion)}
        </div>`
      : '';

    proseEl.innerHTML = `${headerHtml}${renderMemoMarkdownHtml(current.explanationMd)}`;
  };

  const triggerSendToAntigravity = async (customQuestion?: string, selectedExcerpt?: string) => {
    sendBtn.disabled = true;
    sendBtn.textContent = '同步中...';
    try {
      const anchor = await options.repo.requestPageDeepExplanation(options.sourceBlockId, {
        pageImageAsset: options.initialPageImageAsset ?? null,
        pdfAsset,
        pdfPage,
        selectedText: selectedExcerpt,
        userQuestion: customQuestion,
      });
      isWaitingForAi = true;
      waitBanner.style.display = 'flex';
      waitMsg.textContent = selectedExcerpt
        ? '⏳ 已将你不懂的追问片段发送给 Antigravity！直接对 Antigravity 说「回答我的追问并写回思源」，完成后这里会自动刷新。'
        : `⏳ 已同步整页上下文（含 ${anchor.assetImages.length} 张原图）到 Antigravity！请在 Antigravity 发一句「帮我精讲当前页」，写回后本页自动显示。`;
      showMessage('已同步整页精讲请求给 Antigravity（支持 3 秒自动轮询接收）', 3500, 'info');
    } catch (err) {
      showMessage(`同步失败：${err instanceof Error ? err.message : String(err)}`, 4000, 'error');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = '📤 发整页给 Antigravity 精讲';
    }
  };

  sendBtn.addEventListener('click', () => {
    void triggerSendToAntigravity(askInput.value.trim() || undefined);
  });

  toggleAskBtn.addEventListener('click', () => {
    showAskInput = !showAskInput;
    askBox.style.display = showAskInput ? 'flex' : 'none';
    if (showAskInput) askInput.focus();
  });

  askGoBtn.addEventListener('click', () => {
    void triggerSendToAntigravity(askInput.value.trim() || undefined);
    showAskInput = false;
    askBox.style.display = 'none';
  });

  togglePasteBtn.addEventListener('click', () => {
    showPasteBox = !showPasteBox;
    pasteBox.style.display = showPasteBox ? 'flex' : 'none';
    if (showPasteBox) pasteText.focus();
  });

  pasteCancelBtn.addEventListener('click', () => {
    showPasteBox = false;
    pasteBox.style.display = 'none';
  });

  pasteSaveBtn.addEventListener('click', async () => {
    const md = pasteText.value.trim();
    if (!md) {
      showMessage('请先粘贴 AI 讲解内容', 2600, 'error');
      return;
    }
    pasteSaveBtn.disabled = true;
    try {
      const rec = await options.repo.saveManualAiExplanation({
        sourceBlockId: options.sourceBlockId,
        title,
        explanationMd: md,
        pdfAsset,
        pdfPage,
        appendToSiYuanDoc: pasteAppend.checked,
      });
      pasteText.value = '';
      showPasteBox = false;
      pasteBox.style.display = 'none';
      activeExpId = rec.id;
      isWaitingForAi = false;
      waitBanner.style.display = 'none';
      renderExplanations();
      options.onMutated?.();
      showMessage('已保存 AI 精讲！现在可以直接用鼠标划选不懂的部分一键制卡', 3500, 'info');
    } catch (err) {
      showMessage(`保存失败：${err instanceof Error ? err.message : String(err)}`, 4000, 'error');
    } finally {
      pasteSaveBtn.disabled = false;
    }
  });

  copyPromptBtn.addEventListener('click', async () => {
    const promptText = `请读取我思源 MemoFlow 当前锚点（get_reading_anchor），对我正在看的《${title}》${pdfPage ? `第 ${pdfPage} 页` : ''}做最详细的逐段逐公式深度精讲，并调用 publish_ai_explanation 写回思源，方便我划选不懂的地方制卡。`;
    try {
      await navigator.clipboard.writeText(promptText);
      showMessage('已复制指令！直接粘贴发送给 Antigravity 即可', 2800, 'info');
    } catch {
      showMessage(promptText, 5000, 'info');
    }
  });

  const doRefresh = async (silent = false) => {
    const prevTop = lastKnownTopId;
    await options.repo.refreshExplanations();
    const list = getNodeExplanations();
    const newTop = list[0]?.id ?? null;
    if (newTop && newTop !== prevTop) {
      activeExpId = newTop;
      lastKnownTopId = newTop;
      isWaitingForAi = false;
      waitBanner.style.display = 'none';
      renderExplanations();
      options.onMutated?.();
      showMessage('✨ 已收到 Antigravity 写回的深度精讲！现在可直接划选不懂的部分制卡', 4000, 'info');
    } else if (!silent) {
      renderExplanations();
      showMessage(list.length > 0 ? `已刷新（当前页共 ${list.length} 篇精讲）` : '暂未收到新的 AI 精讲写回', 2400, 'info');
    }
  };

  refreshBtn.addEventListener('click', () => {
    void doRefresh(false);
  });

  cardBtn.addEventListener('click', () => {
    const selected = getSelectedOrWarn();
    if (!selected) return;
    openQuickSelectionToCardDialog({
      repo: options.repo,
      sourceBlockId: options.sourceBlockId,
      initialSelection: selected,
      defaultPriority: node?.effectivePriority ?? 2,
      sourceLabel: '来自 AI 深度精讲',
      onCreated: options.onMutated,
    });
  });

  formulaBtn.addEventListener('click', () => {
    const selected = getSelectedOrWarn();
    if (!selected) return;
    openFormulaClozeModal({
      repo: options.repo,
      sourceBlockId: options.sourceBlockId,
      initialLatex: extractFirstLatexSnippet(selected),
      defaultPriority: node?.effectivePriority ?? 2,
      onCreated: options.onMutated,
    });
  });

  extractBtn.addEventListener('click', async () => {
    const selected = getSelectedOrWarn();
    if (!selected) return;
    try {
      const ex = await options.repo.extractFromBlock(options.sourceBlockId, selected);
      showMessage(`已将划选精讲存为渐进摘录「${ex.title}」（P${ex.effectivePriority}）`, 3200, 'info');
      options.onMutated?.();
    } catch (err) {
      showMessage(`摘录失败：${err instanceof Error ? err.message : String(err)}`, 4000, 'error');
    }
  });

  followupBtn.addEventListener('click', () => {
    const selected = getSelectedOrWarn();
    if (!selected) return;
    const followPrompt = `你刚才讲解里的这段我还是没完全懂，请用更通俗的直觉、具体数字例子和分步推导再拆解一遍，并调用 publish_ai_explanation 写回思源：\n\n${selected}`;
    void triggerSendToAntigravity(followPrompt, selected);
  });

  // Initial load + background poll (3s) so AI write-back pops in automatically without manual reload
  void (async () => {
    await options.repo.refreshExplanations();
    renderExplanations();
    if (options.autoRequestOnOpen) {
      await triggerSendToAntigravity();
    }
  })();

  pollTimer = window.setInterval(() => {
    if (isWaitingForAi || document.visibilityState === 'visible') {
      void doRefresh(true);
    }
  }, 3000);
}
