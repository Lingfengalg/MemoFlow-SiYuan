import { Dialog, showMessage } from 'siyuan';
import {
  formatIntervalShort,
  type ExamGoal,
  type FsrsRatingValue,
  type IrNodeRecord,
  type MockExamAnswerRecord,
  type MockExamStrategy,
} from '@memoflow-siyuan/core';
import type { MemoFlowRepository } from '../repository.js';
import {
  buildImageOcclusionElement,
  escapeHtml,
  renderFormulaClozeHtml,
  renderMemoMarkdownHtml,
} from './render-helpers.js';

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

/**
 * Timed Closed-Book Mock Exam Modal for an ExamGoal:
 * 1) Configure question count, time limit, sampling strategy & FSRS sync
 * 2) Live countdown exam runner supporting QA, Text Cloze, Formula Cloze, Image Occlusion, and Excerpt recall
 * 3) Instant diagnostic score report + weak-item list + FSRS-6 & Final Drill feedback
 */
export function openMockExamModal(options: {
  repo: MemoFlowRepository;
  goal: ExamGoal;
  initialStrategy?: MockExamStrategy;
  onFocusBlock: (blockId: string) => void;
  onOpenBlockInSiYuan: (blockId: string) => void;
  onFinished: () => void;
}): void {
  const { repo, goal } = options;

  let phase: 'setup' | 'running' | 'report' = 'setup';
  let questions: IrNodeRecord[] = [];
  let currentIdx = 0;
  let revealed = false;
  let startedAt = 0;
  let questionStartedAt = 0;
  let durationLimitSec = 15 * 60;
  let remainingSec = 15 * 60;
  let syncToFsrs = true;
  let answers: MockExamAnswerRecord[] = [];
  let timerId: number | null = null;
  let finalizedSession: Awaited<ReturnType<MemoFlowRepository['recordMockExamSession']>> | null = null;

  const dialog = new Dialog({
    title: `⏱ 限时模拟测试 · ${goal.name.slice(0, 28)}`,
    content: `<div id="mf-mock-root" class="mf-modal" style="padding:16px 20px;max-height:82vh;overflow-y:auto;"></div>`,
    width: '740px',
    destroyCallback: () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    },
  });

  const root = dialog.element.querySelector('#mf-mock-root') as HTMLDivElement;

  const stopTimer = () => {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };

  const finishExam = async () => {
    stopTimer();
    const finishedAt = Date.now();
    // Mark unanswered questions as Again (1) only if user explicitly graded at least 1, else just record graded ones
    const graded = answers;
    finalizedSession = await repo.recordMockExamSession(goal.id, {
      startedAt,
      finishedAt,
      durationLimitSec,
      answers: graded,
      syncToFsrs,
    });
    phase = 'report';
    options.onFinished();
    render();
  };

  const render = () => {
    if (phase === 'setup') {
      const strategyInit = options.initialStrategy ?? 'weakest-on-exam-day';
      root.innerHTML = `
        <div style="font-size:13px;color:var(--b3-theme-on-surface);margin-bottom:14px;">
          按设定的倒计时进行闭卷自测，系统会精准记录每题用时与失分点，交卷后自动生成薄弱诊断报告并反哺 FSRS-6 复习曲线。
        </div>
        <div class="mf-rules-grid" style="margin-bottom:14px;">
          <label class="mf-rule-field">
            <span>本次模考题数</span>
            <select id="mf-mk-count" class="mf-select">
              <option value="5">5 题（快测）</option>
              <option value="10">10 题</option>
              <option value="15" selected>15 题（推荐）</option>
              <option value="20">20 题</option>
              <option value="30">30 题（全真强化）</option>
            </select>
          </label>
          <label class="mf-rule-field">
            <span>考试限时（分钟）</span>
            <select id="mf-mk-mins" class="mf-select">
              <option value="5">5 分钟</option>
              <option value="10">10 分钟</option>
              <option value="15" selected>15 分钟</option>
              <option value="30">30 分钟</option>
              <option value="45">45 分钟</option>
              <option value="60">60 分钟</option>
            </select>
          </label>
          <label class="mf-rule-field">
            <span>抽题策略</span>
            <select id="mf-mk-strat" class="mf-select">
              <option value="weakest-on-exam-day" ${strategyInit === 'weakest-on-exam-day' ? 'selected' : ''}>考试当天最易忘优先（推荐）</option>
              <option value="wrong-only" ${strategyInit === 'wrong-only' ? 'selected' : ''}>只测历史错题与薄弱点</option>
              <option value="random" ${strategyInit === 'random' ? 'selected' : ''}>随机全覆盖抽题</option>
            </select>
          </label>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;font-size:13px;margin-bottom:16px;">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input id="mf-mk-incl-read" type="checkbox" checked />
            闪卡不足时，自动将考纲内的重点摘录/文档纳入「闭卷自述要点检验题」
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input id="mf-mk-sync" type="checkbox" checked />
            交卷后同步更新 FSRS-6 记忆曲线（按本考试 ${Math.round(goal.targetRetention * 100)}% 目标留存率排期，答错题自动进错题回炉）
          </label>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="mf-mk-cancel" class="mf-btn" type="button">取消</button>
          <button id="mf-mk-start" class="mf-btn mf-btn--primary" type="button">开始限时模考</button>
        </div>
      `;

      root.querySelector('#mf-mk-cancel')!.addEventListener('click', () => dialog.destroy());
      root.querySelector('#mf-mk-start')!.addEventListener('click', () => {
        const count = Number((root.querySelector('#mf-mk-count') as HTMLSelectElement).value) || 15;
        const mins = Number((root.querySelector('#mf-mk-mins') as HTMLSelectElement).value) || 15;
        const strategy = (root.querySelector('#mf-mk-strat') as HTMLSelectElement).value as MockExamStrategy;
        const includeReadingPrompts = (root.querySelector('#mf-mk-incl-read') as HTMLInputElement).checked;
        syncToFsrs = (root.querySelector('#mf-mk-sync') as HTMLInputElement).checked;

        questions = repo.selectExamMockQuestions(goal.id, {
          questionCount: count,
          strategy,
          includeReadingPrompts,
        });
        if (questions.length === 0) {
          showMessage('该考试目标下暂无可测试的知识节点，请先拣选考纲资料或制卡！', 4000, 'error');
          return;
        }

        durationLimitSec = mins * 60;
        remainingSec = durationLimitSec;
        currentIdx = 0;
        revealed = false;
        answers = [];
        startedAt = Date.now();
        questionStartedAt = startedAt;
        phase = 'running';

        stopTimer();
        timerId = window.setInterval(() => {
          remainingSec = Math.max(0, remainingSec - 1);
          const clockEl = root.querySelector('#mf-mk-clock');
          if (clockEl) {
            clockEl.textContent = formatClock(remainingSec);
            if (remainingSec <= 120) (clockEl as HTMLElement).style.color = 'var(--mf-danger)';
          }
          if (remainingSec === 0) {
            showMessage('模考时间到！系统已自动交卷生成诊断报告。');
            void finishExam();
          }
        }, 1000);

        render();
      });
      return;
    }

    if (phase === 'running') {
      const q = questions[currentIdx];
      if (!q) {
        void finishExam();
        return;
      }
      const isCard = q.kind === 'item' || q.kind === 'exercise';
      const pct = Math.round(((currentIdx + 1) / questions.length) * 100);

      root.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="mf-badge mf-tabular">第 ${currentIdx + 1} / ${questions.length} 题</span>
            <span class="mf-badge">${isCard ? `闪卡 (${q.clozeKind ?? 'qa'})` : '知识点自述检验'}</span>
            <span class="mf-badge">P${q.effectivePriority}</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            <strong id="mf-mk-clock" class="mf-tabular" style="font-size:16px;${remainingSec <= 120 ? 'color:var(--mf-danger);' : ''}">⏱ ${formatClock(remainingSec)}</strong>
            <button id="mf-mk-submit-early" class="mf-btn mf-btn--danger" style="padding:4px 10px;font-size:12px;" type="button">提前交卷</button>
          </div>
        </div>
        <div class="mf-progress-track" style="margin-bottom:14px;"><div class="mf-progress-fill" style="width:${pct}%;"></div></div>
        <h3 class="mf-card-title" style="font-size:17px;margin-bottom:12px;">${escapeHtml(q.title)}</h3>
        <div id="mf-mk-stage"></div>
        <div id="mf-mk-controls" style="margin-top:14px;"></div>
      `;

      const stage = root.querySelector('#mf-mk-stage') as HTMLDivElement;
      const controls = root.querySelector('#mf-mk-controls') as HTMLDivElement;

      if (isCard) {
        const group = q.clozeGroup ?? 1;
        if (q.clozeKind === 'formula' && q.formulaCloze) {
          const box = document.createElement('div');
          box.className = 'mf-formula-stage';
          box.innerHTML = renderFormulaClozeHtml(q.formulaCloze, group, revealed);
          stage.appendChild(box);
        } else if (q.clozeKind === 'image' && q.imageCloze) {
          const box = document.createElement('div');
          box.style.textAlign = 'center';
          box.appendChild(buildImageOcclusionElement(q.imageCloze, group, revealed));
          stage.appendChild(box);
        } else {
          const box = document.createElement('div');
          box.className = 'mf-prose';
          box.innerHTML = renderMemoMarkdownHtml(q.frontMd || q.title, {
            clozeGroup: q.clozeKind === 'text' ? group : undefined,
            revealCloze: revealed,
          });
          stage.appendChild(box);
        }
        if (revealed && q.backMd) {
          const ans = document.createElement('div');
          ans.className = 'mf-answer-box';
          ans.innerHTML = renderMemoMarkdownHtml(q.backMd);
          stage.appendChild(ans);
        }
      } else {
        // Excerpt / Topic closed-book recall prompt
        const box = document.createElement('div');
        box.className = 'mf-prose';
        box.innerHTML = revealed
          ? renderMemoMarkdownHtml(q.frontMd || '（可点击交卷后查看原思源文档核对完整要点）')
          : `<div style="padding:14px 0;color:var(--b3-theme-on-surface);">请先闭卷口述或默写<strong>「${escapeHtml(q.title)}」</strong>的核心定义、推导步骤与关键结论，再点击下方按钮核对原文要点。</div>`;
        stage.appendChild(box);
      }

      if (!revealed) {
        controls.innerHTML = `<button id="mf-mk-reveal" class="mf-btn mf-btn--primary" style="width:100%;justify-content:center;padding:10px;" type="button">核对参考答案与自评</button>`;
        controls.querySelector('#mf-mk-reveal')!.addEventListener('click', () => {
          revealed = true;
          render();
        });
      } else {
        controls.innerHTML = `
          <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:8px;">请如实自评本次闭卷作答情况（独立答对/秒杀计入得分）：</div>
          <div class="mf-fsrs-grid" style="margin-top:0;">
            <button class="mf-fsrs-btn" data-mrate="1" type="button"><strong>完全不会</strong><span>计错 · 进回炉</span></button>
            <button class="mf-fsrs-btn" data-mrate="2" type="button"><strong>有卡顿/模糊</strong><span>标为薄弱点</span></button>
            <button class="mf-fsrs-btn" data-mrate="3" type="button"><strong>独立答对</strong><span>计分通过</span></button>
            <button class="mf-fsrs-btn" data-mrate="4" type="button"><strong>轻松秒杀</strong><span>计分且拉长</span></button>
          </div>
        `;
        controls.querySelectorAll<HTMLButtonElement>('[data-mrate]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const rating = Number(btn.dataset.mrate) as FsrsRatingValue;
            const now = Date.now();
            answers.push({
              blockId: q.blockId,
              title: q.title,
              rating,
              spentSec: Math.max(1, Math.round((now - questionStartedAt) / 1000)),
            });
            currentIdx += 1;
            revealed = false;
            questionStartedAt = now;
            if (currentIdx >= questions.length) {
              void finishExam();
            } else {
              render();
            }
          });
        });
      }

      root.querySelector('#mf-mk-submit-early')!.addEventListener('click', () => void finishExam());
      return;
    }

    // Phase 3: Diagnostic Score Report
    const sess = finalizedSession;
    if (!sess) return;
    const avgSec = sess.totalQuestions > 0 ? Math.round(sess.elapsedSec / sess.totalQuestions) : 0;
    const weakItems = sess.answers.filter((a) => a.rating <= 2);

    root.innerHTML = `
      <div style="text-align:center;padding:8px 0 16px;">
        <div style="font-size:13px;color:var(--b3-theme-on-surface);">模考诊断成绩单 · ${escapeHtml(goal.name)}</div>
        <div class="mf-tabular" style="font-size:40px;font-weight:800;color:${sess.scorePct >= 80 ? 'var(--mf-accent)' : sess.scorePct >= 60 ? 'var(--mf-warn)' : 'var(--mf-danger)'};line-height:1.2;margin:6px 0;">
          ${sess.scorePct}%
        </div>
        <div style="font-size:13px;color:var(--b3-theme-on-surface);">
          答对 <strong>${sess.correctCount} / ${sess.totalQuestions}</strong> 题 · 实耗 <strong>${formatClock(sess.elapsedSec)}</strong>（均 ${avgSec} 秒/题）
          ${sess.syncedToFsrs ? ' · 已同步反哺 FSRS-6 与错题回炉' : ''}
        </div>
      </div>

      ${
        weakItems.length > 0
          ? `<div class="mf-draft-card">
              <div style="font-weight:650;margin-bottom:8px;color:var(--mf-danger);">本次暴露的薄弱与失分项（共 ${weakItems.length} 题，已自动提权回炉）：</div>
              ${weakItems
                .map(
                  (w) => `
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid var(--b3-border-color);font-size:12px;">
                    <span>${w.rating === 1 ? '❌ 不会' : '⚠ 卡顿'} · <strong>${escapeHtml(w.title)}</strong>（耗时 ${w.spentSec}s）</span>
                    <div style="display:flex;gap:6px;">
                      <button class="mf-btn" data-mk-study="${escapeHtml(w.blockId)}" style="padding:2px 8px;font-size:11px;" type="button">立刻复习</button>
                      <button class="mf-btn" data-mk-open="${escapeHtml(w.blockId)}" style="padding:2px 8px;font-size:11px;" type="button">原块</button>
                    </div>
                  </div>`,
                )
                .join('')}
            </div>`
          : `<div class="mf-draft-card" style="text-align:center;color:var(--mf-accent-ink);font-weight:600;">全部顺利通过！考纲掌握非常扎实，可尝试加大题量或缩短限时继续检验。</div>`
      }

      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
        <button id="mf-mk-close" class="mf-btn mf-btn--primary" type="button">完成并返回考试面板</button>
      </div>
    `;

    root.querySelector('#mf-mk-close')!.addEventListener('click', () => dialog.destroy());
    root.querySelectorAll<HTMLButtonElement>('[data-mk-study]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.dataset.mkStudy!;
        dialog.destroy();
        options.onFocusBlock(id);
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-mk-open]').forEach((b) => {
      b.addEventListener('click', () => options.onOpenBlockInSiYuan(b.dataset.mkOpen!));
    });
  };

  render();
}
