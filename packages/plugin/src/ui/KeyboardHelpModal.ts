import { Dialog } from 'siyuan';

export function openKeyboardHelpModal(): void {
  new Dialog({
    title: 'MemoFlow 极客快捷键速查（SuperMemo 风格）',
    content: `
      <div class="mf-modal" style="padding:16px 20px;">
        <div style="font-size:12px;color:var(--b3-theme-on-surface);margin-bottom:12px;">
          在 MemoFlow 学习工作台聚焦（非输入框状态）时可直接触发，几乎无需摸鼠标：
        </div>
        <div class="mf-kb-grid">
          <div class="mf-kb-row"><kbd>Space</kbd><span>闪卡翻面显示答案</span></div>
          <div class="mf-kb-row"><kbd>1</kbd> / <kbd>2</kbd> / <kbd>3</kbd> / <kbd>4</kbd><span>FSRS 评分：重来 / 困难 / 良好 / 简单</span></div>
          <div class="mf-kb-row"><kbd>Ctrl+Enter</kbd><span>推进当前渐进阅读并排程下次</span></div>
          <div class="mf-kb-row"><kbd>Alt+K</kbd><span>跳过今天，自动把后续顺延项往前补位 (Skip)</span></div>
          <div class="mf-kb-row"><kbd>Alt+Shift+N / K</kbd><span>在思源原生编辑器中直接推进 / 跳过并跳下一篇</span></div>
          <div class="mf-kb-row"><kbd>Alt+Shift+G</kbd><span>打开 AI 逐页深度精讲面板（支持划选制卡）</span></div>
          <div class="mf-kb-row"><kbd>Alt+Shift+C</kbd><span>把思源正文或 AI 精讲中划选的不懂部分秒存闪卡</span></div>
          <div class="mf-kb-row"><kbd>Alt+X</kbd><span>原地摘录当前选中文本 (Extract)</span></div>
          <div class="mf-kb-row"><kbd>Alt+Z</kbd><span>原地生成文本挖空卡 (Cloze)</span></div>
          <div class="mf-kb-row"><kbd>Alt+Q</kbd><span>打开公式局部挖空编辑器</span></div>
          <div class="mf-kb-row"><kbd>Alt+S</kbd><span>一键拆分当前长文 (Split)</span></div>
          <div class="mf-kb-row"><kbd>Alt+B</kbd><span>记住当前阅读位置锚点 (Reading Point)</span></div>
          <div class="mf-kb-row"><kbd>Alt+J</kbd><span>打开元素参数透视与精确改期</span></div>
          <div class="mf-kb-row"><kbd>Alt+P</kbd><span>快速弹窗修改当前项优先级 P0~P9</span></div>
          <div class="mf-kb-row"><kbd>J</kbd> / <kbd>K</kbd><span>在左侧推送队列里切换下一条 / 上一条</span></div>
          <div class="mf-kb-row"><kbd>?</kbd><span>打开/关闭本快捷键速查面板</span></div>
        </div>
      </div>
    `,
    width: '540px',
  });
}
