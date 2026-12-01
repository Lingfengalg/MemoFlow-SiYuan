import { Dialog, showMessage } from 'siyuan';
import type { MemoFlowRepository } from '../repository.js';
import { escapeHtml } from './render-helpers.js';

/**
 * Safe 2-mode delete dialog:
 * 1) Remove from MemoFlow queue/schedule ONLY (keeps SiYuan notes/docs intact!)
 * 2) Permanently delete BOTH from MemoFlow AND from SiYuan Note (/api/filetree/removeDocByID or deleteBlock)
 */
export function openDeleteNodesDialog(options: {
  repo: MemoFlowRepository;
  blockIds?: string[];
  branchRootId?: string;
  label: string;
  onDeleted: () => void;
}): void {
  const countText = options.branchRootId
    ? `整棵分支「${options.label}」及其全部子章节/摘录/闪卡`
    : options.blockIds && options.blockIds.length > 1
      ? `所选的 ${options.blockIds.length} 项内容`
      : `「${options.label}」`;

  const dialog = new Dialog({
    title: '🗑 删除 / 移出渐进队列',
    content: `
      <div class="mf-modal" style="padding:16px 20px;">
        <div style="font-size:14px;margin-bottom:10px;">
          请选择如何处理 <strong>${escapeHtml(countText)}</strong>：
        </div>
        <div style="font-size:12px;color:var(--b3-theme-on-surface);line-height:1.6;margin-bottom:16px;">
          • <strong>仅移出 MemoFlow 队列</strong>：立刻从推送队列、排程、知识树和 Dive 中移除，<strong>完整保留你的思源笔记原文档</strong>。<br/>
          • <strong>连同思源原文档一起彻底删除</strong>：同时把思源笔记里对应的章节文档或卡片块一并删掉（适合清理多余的前言/版权页或废卡）。
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
          <button id="mf-del-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-del-queue-only" class="mf-btn mf-btn--primary" type="button">仅移出 MemoFlow 队列</button>
          <button id="mf-del-both" class="mf-btn mf-btn--danger" type="button">连同思源原文档彻底删除</button>
        </div>
      </div>
    `,
    width: '520px',
  });

  const el = dialog.element;
  el.querySelector('#mf-del-cancel')!.addEventListener('click', () => dialog.destroy());

  const runDelete = async (alsoDeleteInSiYuan: boolean) => {
    const res = options.branchRootId
      ? await options.repo.deleteBranch(options.branchRootId, { alsoDeleteInSiYuan })
      : await options.repo.deleteNodes(options.blockIds ?? [], { alsoDeleteInSiYuan });
    showMessage(
      alsoDeleteInSiYuan
        ? `已移出 ${res.removedFromMemoFlow} 项，并同步删除 ${res.deletedInSiYuan} 个思源文档/块`
        : `已从 MemoFlow 移出 ${res.removedFromMemoFlow} 项（思源原笔记已保留）`,
    );
    dialog.destroy();
    options.onDeleted();
  };

  el.querySelector('#mf-del-queue-only')!.addEventListener('click', () => void runDelete(false));
  el.querySelector('#mf-del-both')!.addEventListener('click', () => void runDelete(true));
}
