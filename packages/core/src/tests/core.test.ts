import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildActiveExamPriorityBoosts,
  buildExamDeadlineSchedulePlan,
  buildGentlePostponePlan,
  buildHeatmapSummary,
  buildKnowledgeTree,
  buildPdfChapterPlan,
  buildQueueMixCycle,
  buildSpreadPlan,
  buildWorkloadForecast,
  cleanExtractedPdfText,
  composeUnifiedFlowQueue,
  computeRetentionAnalytics,
  computeSmartTriagePlan,
  computeStudyDayKey,
  createInitialFsrsSnapshot,
  disperseMaterialsHierarchically,
  evaluateExamGoalProgress,
  extractTextClozeGroups,
  getFormulaClozeGroups,
  getImageClozePresentation,
  getReadingIntervalGrowthFactor,
  htmlToCleanMarkdown,
  inspectElementMetrics,
  isLeechNode,
  optimizeFsrsWeightsFromLogs,
  parseAnkiApkg,
  parseAnkiTextExport,
  parseEpubToChapterPlan,
  rateFsrsSnapshot,
  renderFormulaClozeLatex,
  renderPdfSectionDocumentMarkdown,
  renderTextClozeMarkdown,
  replayFsrsTimeline,
  resolveInheritedPriority,
  scheduleReadingAdvance,
  selectMockExamQuestions,
  splitMarkdownIntoSections,
  tokenizeLatexForCloze,
  type ExamGoal,
  type IrNodeRecord,
  type ReviewLogEntry,
} from '../index.js';

function makeNode(overrides: Partial<IrNodeRecord>): IrNodeRecord {
  const id = overrides.blockId ?? 'blk_1';
  return {
    blockId: id,
    rootDocId: overrides.rootDocId ?? 'doc_1',
    notebookId: overrides.notebookId ?? 'nb_1',
    parentBlockId: overrides.parentBlockId ?? null,
    pathNodeIds: overrides.pathNodeIds ?? ['nb_1', 'doc_1', id],
    title: overrides.title ?? id,
    kind: overrides.kind ?? 'topic',
    lifecycle: overrides.lifecycle ?? 'active',
    explicitPriority: overrides.explicitPriority ?? 5,
    effectivePriority: overrides.effectivePriority ?? 5,
    createdAt: overrides.createdAt ?? 1_760_000_000_000,
    dueAt: overrides.dueAt !== undefined ? overrides.dueAt : 1_760_000_000_000,
    postponeUntil: overrides.postponeUntil ?? null,
    intervalMs: overrides.intervalMs ?? 86_400_000,
    reps: overrides.reps ?? 0,
    lapses: overrides.lapses ?? 0,
    lastHandledAt: overrides.lastHandledAt ?? null,
    fsrs: overrides.fsrs ?? null,
    prereqBlockIds: overrides.prereqBlockIds,
  };
}

test('Foliole 0..9 priority inheritance and linear reading growth factor [1.1, 1.5]', () => {
  assert.equal(resolveInheritedPriority([null, undefined, 2, 7]), 2);
  assert.equal(resolveInheritedPriority([0, 5]), 0);
  assert.equal(resolveInheritedPriority([null, null]), 5);

  assert.equal(getReadingIntervalGrowthFactor(1), 1.1);
  assert.equal(getReadingIntervalGrowthFactor(5), 1.3);
  assert.equal(getReadingIntervalGrowthFactor(9), 1.5);
  assert.ok(getReadingIntervalGrowthFactor(0) < 1.1);

  const cycle = buildQueueMixCycle({ reading: 1, fsrs: 5 });
  assert.equal(cycle.length, 6);
  assert.equal(cycle.filter((x) => x === 'reading').length, 1);
  assert.equal(cycle.filter((x) => x === 'fsrs').length, 5);
});

test('Foliole hierarchical dispersion spreads sibling excerpts across books/chapters', () => {
  const ordered = [
    { id: 'a1', dueAt: 100, intervalMs: 86_400_000, priority: 5, pathNodeIds: ['nb1', 'bookA', 'a1'] },
    { id: 'a2', dueAt: 101, intervalMs: 86_400_000, priority: 5, pathNodeIds: ['nb1', 'bookA', 'a2'] },
    { id: 'a3', dueAt: 102, intervalMs: 86_400_000, priority: 5, pathNodeIds: ['nb1', 'bookA', 'a3'] },
    { id: 'b1', dueAt: 103, intervalMs: 86_400_000, priority: 5, pathNodeIds: ['nb2', 'bookB', 'b1'] },
    { id: 'c1', dueAt: 104, intervalMs: 86_400_000, priority: 5, pathNodeIds: ['nb3', 'bookC', 'c1'] },
  ];
  const dispersed = disperseMaterialsHierarchically(ordered);
  // Must not put a1, a2, a3 consecutively when b1 and c1 are in other notebooks
  assert.equal(dispersed[0]!.id, 'a1');
  assert.notEqual(dispersed[1]!.id, 'a2');
  assert.notEqual(dispersed[2]!.id, 'a3');
  assert.equal(dispersed.length, 5);
});

test('Unified push queue mixes 1:5 reading:fsrs, honors Priority 0, inactive branches, Dive scope, and gentle postpone', () => {
  const now = Date.UTC(2026, 10, 10, 10, 0, 0);
  const nodes: IrNodeRecord[] = [
    makeNode({ blockId: 'abs_0', kind: 'topic', effectivePriority: 0, dueAt: now - 1000, pathNodeIds: ['nb1', 'doc1', 'abs_0'] }),
    makeNode({ blockId: 'read_1', kind: 'excerpt', effectivePriority: 4, dueAt: now - 86_400_000, pathNodeIds: ['nb1', 'doc1', 'read_1'] }),
    makeNode({ blockId: 'read_inactive', kind: 'topic', effectivePriority: 1, dueAt: now - 86_400_000, pathNodeIds: ['nb_sleep', 'doc_sleep', 'read_inactive'] }),
    makeNode({ blockId: 'card_1', kind: 'item', effectivePriority: 5, dueAt: now - 3_600_000, fsrs: createInitialFsrsSnapshot(now - 86_400_000), pathNodeIds: ['nb1', 'doc1', 'card_1'] }),
    makeNode({ blockId: 'card_2', kind: 'item', effectivePriority: 5, dueAt: now - 3_600_000, fsrs: createInitialFsrsSnapshot(now - 86_400_000), pathNodeIds: ['nb2', 'doc2', 'card_2'] }),
    makeNode({ blockId: 'ex_locked', kind: 'exercise', effectivePriority: 3, dueAt: now - 1000, prereqBlockIds: ['read_1'], fsrs: createInitialFsrsSnapshot(now - 86_400_000), pathNodeIds: ['nb1', 'doc1', 'ex_locked'] }),
  ];

  const q = composeUnifiedFlowQueue({
    nodes,
    nowMs: now,
    mode: 'recommended',
    inactiveRootIds: new Set(['nb_sleep']),
  });

  // Priority 0 first, inactive branch excluded, locked exercise excluded
  assert.equal(q.queue[0]!.blockId, 'abs_0');
  assert.equal(q.queue.some((x) => x.blockId === 'read_inactive'), false);
  assert.equal(q.queue.some((x) => x.blockId === 'ex_locked'), false);
  assert.equal(q.stats.lockedExercisesCount, 1);

  // Dive scope isolates only nb2
  const diveQ = composeUnifiedFlowQueue({
    nodes,
    nowMs: now,
    diveSourceIds: new Set(['nb2']),
  });
  assert.equal(diveQ.isDiveScoped, true);
  assert.deepEqual(diveQ.queue.map((x) => x.blockId), ['card_2']);

  // Gentle postpone protects priority 0..2 and postpones priority 4..5
  const plan = buildGentlePostponePlan(nodes, now);
  assert.ok(plan.protectedCount >= 1);
  assert.equal(plan.changes.some((c) => c.blockId === 'abs_0'), false);
  assert.equal(plan.changes.some((c) => c.blockId === 'card_1'), true);

  // Reading advance multiplies interval cleanly
  const adv = scheduleReadingAdvance(nodes[1]!, now);
  assert.ok(adv.dueAt > now + 86_400_000);
  assert.equal(adv.reps, 1);
});

test('Deterministic FSRS-6 replay converges identically regardless of event order', () => {
  const t0 = Date.UTC(2026, 10, 1, 8, 0, 0);
  const e1 = { id: 'rev_a', reviewedAt: t0 + 10_000, rating: 3 as const };
  const e2 = { id: 'rev_b', reviewedAt: t0 + 10_000, rating: 1 as const };
  const s1 = replayFsrsTimeline(t0, [e1, e2]);
  const s2 = replayFsrsTimeline(t0, [e2, e1]);
  assert.deepEqual(s1, s2);
  const direct = rateFsrsSnapshot(createInitialFsrsSnapshot(t0), 3, t0 + 10_000);
  assert.equal(direct.card.reps, 1);
});

test('Text Cloze, Formula Cloze (LaTeX tokenization & occlusion), and Image Cloze', () => {
  const md = 'Eigenvalue equation is {{c1::Ax = \\lambda x::线性代数}} with {{c2::det(A-\\lambda I)=0}}.';
  assert.deepEqual(extractTextClozeGroups(md), [1, 2]);
  assert.match(renderTextClozeMarkdown(md, 1, false), /\[线性代数\]/);
  assert.match(renderTextClozeMarkdown(md, 1, true), /mf-cloze-reveal/);

  const latex = 'E = \\frac{1}{2} m v^2 + m g h';
  const tokens = tokenizeLatexForCloze(latex);
  const fracTok = tokens.find((t) => t.text === '\\frac{1}{2}');
  assert.ok(fracTok, 'Should keep \\frac{1}{2} intact as one selectable LaTeX token');
  const spec = {
    latex,
    ranges: [{ start: fracTok.start, end: fracTok.end, group: 1, hint: '系数' }],
  };
  assert.deepEqual(getFormulaClozeGroups(spec), [1]);
  assert.match(renderFormulaClozeLatex(spec, 1, false), /\\boxed\{\\text\{ 系数 \}\}/);
  assert.match(renderFormulaClozeLatex(spec, 1, true), /\\underline\{\\frac\{1\}\{2\}\}/);

  const img = getImageClozePresentation(
    {
      assetPath: 'assets/tree.png',
      masks: [
        { id: 'm1', x: 0.1, y: 0.2, w: 0.3, h: 0.2, group: 1 },
        { id: 'm2', x: 0.5, y: 0.5, w: 0.2, h: 0.2, group: 2 },
      ],
      hideAllGuessOne: true,
    },
    1,
    false,
  );
  assert.equal(img[0]!.state, 'target-hidden');
  assert.equal(img[1]!.state, 'other-hidden');
});

test('Luogu 04:00 study-day cutoff and daily advance cap heatmap summary', () => {
  // 2026-11-10 03:59 Asia/Shanghai -> still 2026-11-09!
  const before4am = Date.UTC(2026, 10, 9, 19, 59, 0);
  const at4am = Date.UTC(2026, 10, 9, 20, 0, 0);
  assert.equal(computeStudyDayKey(before4am, 'Asia/Shanghai', 4), '2026-11-09');
  assert.equal(computeStudyDayKey(at4am, 'Asia/Shanghai', 4), '2026-11-10');

  const hm = buildHeatmapSummary({
    todayKey: '2026-11-10',
    dailyTarget: 10,
    events: [
      { id: 'e1', studyDayKey: '2026-11-09', type: 'review_item', score: 12, createdAt: 1 },
      { id: 'e2', studyDayKey: '2026-11-10', type: 'advance_reading', blockId: 'b1', score: 4, createdAt: 2 },
      { id: 'e3', studyDayKey: '2026-11-10', type: 'advance_reading', blockId: 'b1', score: 4, createdAt: 3 },
      { id: 'e4', studyDayKey: '2026-11-10', type: 'advance_reading', blockId: 'b1', score: 4, createdAt: 4 }, // capped (3rd advance on same block)
      { id: 'e5', studyDayKey: '2026-11-10', type: 'review_item', score: 3, createdAt: 5 },
    ],
  });
  assert.equal(hm.todayScore, 11); // 4 + 4 + 3 (3rd advance_reading capped!)
  assert.equal(hm.todayCompleted, true);
  assert.equal(hm.currentStreak, 2);
});

test('PDF auto-chapter planner builds outline ranges, page-chunk fallback, priority gradient, staggered dates, and summaries', () => {
  const now = Date.UTC(2026, 10, 10, 9, 0, 0);
  const plan = buildPdfChapterPlan({
    bookTitle: '线性代数导论',
    totalPages: 420,
    outline: [
      { title: '第 1 章 向量简介', pageNumber: 1, level: 0 },
      { title: '1.1 向量与线性组合', pageNumber: 1, level: 1 },
      { title: '第 2 章 解线性方程组', pageNumber: 35, level: 0 },
      { title: '第 6 章 特征值与特征向量', pageNumber: 280, level: 0 },
    ],
    startPriority: 2,
    endPriority: 7,
    staggerDaysPerSection: 2,
    immediateDueCount: 2,
    nowMs: now,
    pageSummaries: { 1: 'The heart of linear alge-\nbra is in two operations: addition and scalar multiplication.' },
  });
  assert.equal(plan.strategy, 'outline');
  assert.equal(plan.sections.length, 4);
  assert.equal(plan.sections[0]!.priority, 2);
  assert.equal(plan.sections[3]!.priority, 7);
  assert.equal(plan.sections[0]!.staggerOffsetDays, 0);
  assert.equal(plan.sections[1]!.staggerOffsetDays, 0);
  assert.equal(plan.sections[2]!.staggerOffsetDays, 2);
  assert.equal(plan.sections[3]!.pageEnd, 420);
  assert.match(plan.sections[0]!.leadSummary, /linear algebra/);

  const md = renderPdfSectionDocumentMarkdown({
    bookTitle: plan.bookTitle,
    pdfAssetPath: 'assets/strang.pdf',
    section: plan.sections[0]!,
  });
  assert.match(md, /assets\/strang\.pdf/);
  assert.match(md, /本节首页自动摘要/);

  // Fallback page-chunks for flat/scanned PDF without outline
  const flatPlan = buildPdfChapterPlan({
    bookTitle: '扫描版线性代数',
    totalPages: 25,
    outline: [],
    pagesPerChunk: 10,
    nowMs: now,
  });
  assert.equal(flatPlan.strategy, 'page-chunks');
  assert.equal(flatPlan.sections.length, 3);
  assert.equal(flatPlan.sections[0]!.pageStart, 1);
  assert.equal(flatPlan.sections[0]!.pageEnd, 10);
  assert.equal(flatPlan.sections[2]!.pageStart, 21);
  assert.equal(flatPlan.sections[2]!.pageEnd, 25);
  assert.equal(cleanExtractedPdfText('foo-\nbar   baz'), 'foobar baz');
});

test('v0.4.0 Workload Forecast, Spread Peak Smoother, Knowledge Tree, Leech & Retention Analytics', () => {
  const now = Date.UTC(2026, 10, 15, 10, 0, 0); // 18:00 Asia/Shanghai
  const DAY = 86_400_000;

  const leechCard = makeNode({
    blockId: 'card_leech',
    parentBlockId: 'ch_1',
    pathNodeIds: ['nb_1', 'book_1', 'ch_1', 'card_leech'],
    kind: 'item',
    effectivePriority: 3,
    dueAt: now - 2 * DAY,
    reps: 6,
    lapses: 4,
    fsrs: {
      ...createInitialFsrsSnapshot(now - 20 * DAY),
      reps: 6,
      lapses: 4,
      state: 2,
      stability: 4.5,
      difficulty: 8.8,
      last_review: new Date(now - 5 * DAY).toISOString(),
    },
  });

  const nodes: IrNodeRecord[] = [
    makeNode({
      blockId: 'ch_1',
      parentBlockId: 'book_1',
      pathNodeIds: ['nb_1', 'book_1', 'ch_1'],
      title: '线性代数 · 第 1 章',
      kind: 'topic',
      effectivePriority: 0,
      dueAt: now,
    }),
    makeNode({
      blockId: 'ex_1',
      parentBlockId: 'ch_1',
      pathNodeIds: ['nb_1', 'book_1', 'ch_1', 'ex_1'],
      title: '矩阵秩的几何意义',
      kind: 'excerpt',
      lifecycle: 'dismissed',
      effectivePriority: 2,
      dueAt: now,
    }),
    leechCard,
    makeNode({
      blockId: 'ch_2',
      parentBlockId: 'book_1',
      pathNodeIds: ['nb_1', 'book_1', 'ch_2'],
      title: '线性代数 · 第 2 章',
      kind: 'topic',
      effectivePriority: 5,
      dueAt: now + 2 * DAY,
    }),
    makeNode({
      blockId: 'ch_3',
      parentBlockId: 'book_1',
      pathNodeIds: ['nb_1', 'book_1', 'ch_3'],
      title: '线性代数 · 第 3 章',
      kind: 'topic',
      effectivePriority: 6,
      dueAt: now + 2 * DAY,
    }),
  ];

  // 1. Leech & Element Metrics Inspector
  assert.equal(isLeechNode(leechCard, 4), true);
  const metrics = inspectElementMetrics(leechCard, now);
  assert.equal(metrics.isLeech, true);
  assert.ok(metrics.overduePressure > 0);
  assert.equal(metrics.stabilityDays, 4.5);
  assert.ok(metrics.retrievability !== null && metrics.retrievability > 0 && metrics.retrievability < 1);

  // 2. Dynamic FSRS target retention yields shorter intervals for higher retention
  const r80 = rateFsrsSnapshot(createInitialFsrsSnapshot(now), 3, now, 0.8);
  const r95 = rateFsrsSnapshot(createInitialFsrsSnapshot(now), 3, now, 0.95);
  assert.ok(r95.dueAt <= r80.dueAt, 'Higher target retention should schedule equal or shorter intervals');

  // 3. Workload Forecast
  const wl = buildWorkloadForecast(nodes, now, { horizonDays: 14, rules: { dailyReadingBudget: 1, dailyFsrsBudget: 1 } });
  assert.equal(wl.overdueBucket.fsrsCount, 1);
  assert.equal(wl.days[0]!.readingCount, 1);
  assert.equal(wl.days[2]!.readingCount, 2);
  assert.equal(wl.days[2]!.isOverloaded, true);

  // 4. Spread Peak Smoother protects P0 and spreads target items across light days
  const spread = buildSpreadPlan(nodes, ['ch_1', 'ch_2', 'ch_3'], now, { spanDays: 5 });
  assert.equal(spread.protectedCount, 1); // ch_1 is P0
  assert.equal(spread.changes.length, 2);
  assert.notEqual(spread.changes[0]!.shiftDays, spread.changes[1]!.shiftDays);

  // 5. Knowledge Tree collapses shared PDF book chapters under inferred virtual book root
  const tree = buildKnowledgeTree(nodes, now);
  assert.equal(tree.length, 1);
  assert.equal(tree[0]!.isVirtualGroup, true);
  assert.equal(tree[0]!.title, '线性代数');
  assert.equal(tree[0]!.stats.totalNodes, 5);
  assert.equal(tree[0]!.stats.dismissedNodes, 1);
  assert.equal(tree[0]!.stats.leechCount, 1);

  // 6. Retention Analytics & Dive progress
  const analytics = computeRetentionAnalytics(
    nodes,
    [
      { id: 'r1', blockId: 'card_leech', studyDayKey: '2026-11-15', reviewedAt: now - 1000, rating: 1, stateBefore: 2, scheduledDaysAfter: 0 },
      { id: 'r2', blockId: 'card_leech', studyDayKey: '2026-11-15', reviewedAt: now - 500, rating: 3, stateBefore: 3, scheduledDaysAfter: 2 },
      { id: 'r3', blockId: 'card_leech', studyDayKey: '2026-11-15', reviewedAt: now - 100, rating: 4, stateBefore: 2, scheduledDaysAfter: 5 },
    ],
    [{ id: 'd1', name: '线代教材', description: '', sourceIds: ['book_1'], createdAt: now, updatedAt: now }],
    now,
  );
  assert.equal(analytics.totalReviews, 3);
  assert.equal(analytics.againCount, 1);
  assert.ok(analytics.trueRetention !== null && Math.abs(analytics.trueRetention - 2 / 3) < 1e-6);
  assert.equal(analytics.diveProgress[0]!.totalNodes, 5);
  assert.equal(analytics.diveProgress[0]!.dismissedNodes, 1);
});

async function buildTestZip(files: Array<{ name: string; data: Uint8Array; deflate?: boolean }>): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    let payload = f.data;
    let method = 0;
    if (f.deflate) {
      method = 8;
      const cs = new CompressionStream('deflate-raw');
      const w = cs.writable.getWriter();
      const copy = new Uint8Array(f.data.byteLength);
      copy.set(f.data);
      void w.write(copy);
      void w.close();
      const r = cs.readable.getReader();
      const chunks: Uint8Array[] = [];
      let tot = 0;
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          tot += value.byteLength;
        }
      }
      payload = new Uint8Array(tot);
      let p = 0;
      for (const c of chunks) {
        payload.set(c, p);
        p += c.byteLength;
      }
    }

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, f.data.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, f.data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, payload);
    cdParts.push(cdh);
    offset += lfh.byteLength + payload.byteLength;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const all = [...localParts, ...cdParts, eocd];
  const totalLen = all.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of all) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

test('v0.5.0 Markdown Split preserves code fences and HTML-to-Markdown cleans MathJax', () => {
  const md = [
    '# 总纲',
    '',
    '引言段落。',
    '',
    '## 第一节 快速排序',
    '',
    '```python',
    '## 这不是标题，在代码块内部',
    'def qsort(a): return a',
    '```',
    '',
    '## 第二节 归并排序',
    '',
    '稳定排序 $O(n \\log n)$。',
  ].join('\n');

  const plan = splitMarkdownIntoSections(md, { sourceTitle: '算法导论', headingLevel: 2, immediateDueCount: 1, staggerDaysPerSection: 2 });
  assert.equal(plan.strategy, 'heading');
  assert.equal(plan.sections.length, 3);
  assert.match(plan.sections[1]!.markdown, /这不是标题/);
  assert.equal(plan.sections[0]!.staggerOffsetDays, 0);
  assert.equal(plan.sections[1]!.staggerOffsetDays, 2);
  assert.equal(plan.sections[2]!.staggerOffsetDays, 4);

  const cleaned = htmlToCleanMarkdown(
    '<script>alert(1)</script><h2>特征值</h2><p>满足 \\(Ax = \\lambda x\\) 且 <strong>唯一</strong>。</p>',
  );
  assert.doesNotMatch(cleaned, /alert/);
  assert.match(cleaned, /## 特征值/);
  assert.match(cleaned, /\$Ax = \\lambda x\$/);
  assert.match(cleaned, /\*\*唯一\*\*/);
});

test('v0.5.0 Personal FSRS-6 Weight Optimizer improves or matches LogLoss on review history', () => {
  const t0 = Date.UTC(2026, 9, 1, 9, 0, 0);
  const DAY = 86_400_000;
  const logs: ReviewLogEntry[] = [];
  // Generate 12 cards x 3 reviews = 24 valid post-first transitions where user forgets quickly
  for (let c = 0; c < 12; c++) {
    const id = `card_${c}`;
    logs.push({ id: `${id}_1`, blockId: id, studyDayKey: '2026-10-01', reviewedAt: t0 + c * 1000, rating: 3, stateBefore: 0, scheduledDaysAfter: 2 });
    logs.push({ id: `${id}_2`, blockId: id, studyDayKey: '2026-10-03', reviewedAt: t0 + 2 * DAY + c * 1000, rating: c % 2 === 0 ? 1 : 3, stateBefore: 2, scheduledDaysAfter: 1 });
    logs.push({ id: `${id}_3`, blockId: id, studyDayKey: '2026-10-05', reviewedAt: t0 + 4 * DAY + c * 1000, rating: c % 3 === 0 ? 1 : 3, stateBefore: 2, scheduledDaysAfter: 3 });
  }

  const res = optimizeFsrsWeightsFromLogs(logs, { minTransitions: 20 });
  assert.equal(res.canOptimize, true);
  assert.equal(res.weights.length, 21);
  assert.ok(res.baselineLogLoss !== null && res.optimizedLogLoss !== null);
  assert.ok(res.optimizedLogLoss <= res.baselineLogLoss + 1e-6);

  // Verify rateFsrsSnapshot works with custom weights
  const rated = rateFsrsSnapshot(createInitialFsrsSnapshot(t0), 3, t0, 0.9, res.weights);
  assert.equal(rated.card.reps, 1);
});

test('v0.5.0 Zero-Dependency EPUB Chapter Parser and Pure-TS Real SQLite Anki .apkg + TXT Importer', async () => {
  const enc = new TextEncoder();

  // 1. Real deflated EPUB archive
  const epubBytes = await buildTestZip([
    {
      name: 'META-INF/container.xml',
      data: enc.encode(`<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`),
    },
    {
      name: 'OEBPS/content.opf',
      deflate: true,
      data: enc.encode(`
        <package><metadata><dc:title>深入理解计算机系统</dc:title></metadata>
        <manifest>
          <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
          <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>
      `),
    },
    {
      name: 'OEBPS/toc.ncx',
      deflate: true,
      data: enc.encode(`
        <ncx><navMap>
          <navPoint id="n1"><navLabel><text>第 1 章 计算机系统漫游</text></navLabel><content src="ch1.xhtml"/></navPoint>
          <navPoint id="n2"><navLabel><text>第 2 章 信息的表示和处理</text></navLabel><content src="ch2.xhtml"/></navPoint>
        </navMap></ncx>
      `),
    },
    {
      name: 'OEBPS/ch1.xhtml',
      deflate: true,
      data: enc.encode(`<html><body><h1>Chapter 1</h1><p>信息就是位加上下文。Hello World 程序的生命周期非常精彩，值得深入学习。</p></body></html>`),
    },
    {
      name: 'OEBPS/ch2.xhtml',
      deflate: true,
      data: enc.encode(`<html><body><h1>Chapter 2</h1><p>现代计算机存储和处理的信息以二值信号表示，补码运算支撑整数计算。</p></body></html>`),
    },
  ]);

  const epubPlan = await parseEpubToChapterPlan(epubBytes);
  assert.equal(epubPlan.bookTitle, '深入理解计算机系统');
  assert.equal(epubPlan.chapters.length, 2);
  assert.equal(epubPlan.chapters[0]!.title, '第 1 章 计算机系统漫游');
  assert.match(epubPlan.chapters[1]!.markdown, /补码运算/);

  // 2. Real SQLite3 Anki collection.anki2 (including a >5000-byte record forcing REAL SQLite overflow pages!)
  const tmpDir = mkdtempSync(join(tmpdir(), 'mf-anki-test-'));
  try {
    const dbPath = join(tmpDir, 'collection.anki2');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE col (id integer primary key, decks text);
      CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld text, csum integer, flags integer, data text);
    `);
    db.prepare(`INSERT INTO col (id, decks) VALUES (1, ?)`).run(
      JSON.stringify({ '1': { name: 'Default' }, '2': { name: '考研数据结构精选题' } }),
    );
    const ins = db.prepare(`INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?, 'g', 1, 1, 0, ?, ?, 's', 0, 0, '')`);
    ins.run(1, ' ds sort ', '快速排序的平均时间复杂度是 {{c1::O(n log n)}}，最坏是 {{c2::O(n^2)}}。\x1f分治思想');
    const hugeDetail = '红黑树性质详解：' + '节点非红即黑且黑高相等。'.repeat(260);
    ins.run(2, ' tree rbt ', `红黑树的核心定义是什么？\\(h \\le 2\\log_2(n+1)\\)\x1f${hugeDetail}`);
    db.close();

    const dbBytes = new Uint8Array(readFileSync(dbPath));
    const apkgBytes = await buildTestZip([{ name: 'collection.anki2', data: dbBytes, deflate: true }]);
    const parsedApkg = await parseAnkiApkg(apkgBytes);

    assert.equal(parsedApkg.deckName, '考研数据结构精选题');
    assert.equal(parsedApkg.cards.length, 2);
    assert.equal(parsedApkg.cards[0]!.clozeKind, 'text');
    assert.deepEqual(parsedApkg.cards[0]!.tags, ['ds', 'sort']);
    assert.equal(parsedApkg.cards[1]!.clozeKind, 'qa');
    assert.match(parsedApkg.cards[1]!.frontMd, /\$h \\le 2\\log_2\(n\+1\)\$/);
    assert.ok(parsedApkg.cards[1]!.backMd.length > 2000, 'Must accurately reconstruct SQLite overflow-page payload');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Anki text export (.txt / .tsv)
  const txtCards = parseAnkiTextExport(
    `#separator:tab\n#html:true\n什么是 <b>Dijkstra</b> 算法？\t单源最短路径贪心算法\tgraph algo\n最小生成树算法包括 {{c1::Prim}} 和 {{c2::Kruskal}}\t图论\tgraph`,
  );
  assert.equal(txtCards.length, 2);
  assert.equal(txtCards[0]!.clozeKind, 'qa');
  assert.match(txtCards[0]!.frontMd, /\*\*Dijkstra\*\*/);
  assert.equal(txtCards[1]!.clozeKind, 'text');
});

test('v0.6.0 Smart Time-Budget Triage, Exam Goal Deadline Planner, Exam-Day R(t) & Mock Exam Selector', () => {
  const now = Date.UTC(2026, 10, 20, 9, 0, 0);
  const DAY = 86_400_000;

  const examGoal: ExamGoal = {
    id: 'exam_408',
    name: '408 期末考',
    description: '数据结构核心冲刺',
    examDateMs: now + 7 * DAY,
    targetPriority: 1,
    targetRetention: 0.94,
    sourceIds: ['nb_exam'],
    dailyMinutesBudget: 30,
    bufferDaysBeforeExam: 2,
    createdAt: now,
    updatedAt: now,
    mockSessions: [],
  };

  const nodes: IrNodeRecord[] = [
    // Exam syllabus items (1 reading + 1 fragile card + 1 card currently scheduled AFTER exam!)
    makeNode({
      blockId: 'ex_read_1',
      notebookId: 'nb_exam',
      pathNodeIds: ['nb_exam', 'doc_ex', 'ex_read_1'],
      kind: 'topic',
      effectivePriority: 5,
      dueAt: now - DAY,
    }),
    makeNode({
      blockId: 'ex_card_fragile',
      notebookId: 'nb_exam',
      pathNodeIds: ['nb_exam', 'doc_ex', 'ex_card_fragile'],
      kind: 'item',
      effectivePriority: 4,
      dueAt: now - DAY,
      reps: 2,
      fsrs: {
        ...createInitialFsrsSnapshot(now - 5 * DAY),
        reps: 2,
        state: 2,
        stability: 3.0,
        difficulty: 6.5,
        last_review: new Date(now - 4 * DAY).toISOString(),
      },
    }),
    makeNode({
      blockId: 'ex_card_post_exam',
      notebookId: 'nb_exam',
      pathNodeIds: ['nb_exam', 'doc_ex', 'ex_card_post_exam'],
      kind: 'item',
      effectivePriority: 5,
      dueAt: now + 20 * DAY, // scheduled AFTER exam!
      reps: 1,
      fsrs: {
        ...createInitialFsrsSnapshot(now - 2 * DAY),
        reps: 1,
        state: 2,
        stability: 2.5,
        difficulty: 5.0,
        last_review: new Date(now - 1 * DAY).toISOString(),
      },
    }),
  ];

  // Add 15 casual non-exam low-priority readings/mature cards so 10-minute budget overflows
  for (let i = 0; i < 15; i++) {
    nodes.push(
      makeNode({
        blockId: `casual_${i}`,
        notebookId: 'nb_casual',
        pathNodeIds: ['nb_casual', `doc_c_${i}`, `casual_${i}`],
        kind: i % 2 === 0 ? 'topic' : 'item',
        effectivePriority: 6,
        dueAt: now - DAY,
        reps: 5,
        fsrs:
          i % 2 === 1
            ? {
                ...createInitialFsrsSnapshot(now - 100 * DAY),
                reps: 5,
                state: 2,
                stability: 90,
                difficulty: 4.0,
                last_review: new Date(now - 80 * DAY).toISOString(),
              }
            : null,
      }),
    );
  }

  // 1. Smart Time-Budget Triage (10-minute tight day!)
  const triage = computeSmartTriagePlan(nodes, now, {
    budgetMinutes: 10,
    examGoals: [examGoal],
    spanDays: 7,
  });
  assert.ok(triage.selectedBlockIds.includes('ex_read_1'), 'Exam reading must stay in tight 10m budget');
  assert.ok(triage.selectedBlockIds.includes('ex_card_fragile'), 'Exam fragile card must stay in tight 10m budget');
  assert.ok(triage.deferredChanges.length >= 5, 'Excess casual items must smoothly roll over');
  assert.equal(
    triage.deferredChanges.some((c) => c.blockId === 'ex_card_fragile'),
    false,
    'Exam item must NOT be deferred before casual items',
  );
  // Overflow should spread across multiple future days, not dump all onto day +1
  const uniqueDays = new Set(triage.deferredChanges.map((c) => c.shiftDays));
  assert.ok(uniqueDays.size >= 2, 'Deferred overflow must spread across multiple light future days');

  // 2. Exam Goal Progress & Exam-Day Retrievability
  const progress = evaluateExamGoalProgress(examGoal, nodes, [], now);
  assert.equal(progress.totalNodes, 3);
  assert.equal(progress.scheduledAfterExamCount, 1);
  assert.ok(progress.predictedExamDayRetention !== null && progress.predictedExamDayRetention > 0 && progress.predictedExamDayRetention < 1);

  // 3. Backward Deadline Scheduler pulls post-exam card strictly before exam - bufferDays & elevates priority
  const deadlinePlan = buildExamDeadlineSchedulePlan(examGoal, nodes, [], now);
  assert.equal(deadlinePlan.pulledForwardCount, 1);
  const pulled = deadlinePlan.updates.find((u) => u.blockId === 'ex_card_post_exam');
  assert.ok(pulled && pulled.newDueAt <= now + 5 * DAY && pulled.newPriority === 1);

  // 4. Queue Exam Boost + Time-Budget Cap
  const boosts = buildActiveExamPriorityBoosts([examGoal], nodes, [], now);
  const cappedQ = composeUnifiedFlowQueue({
    nodes,
    nowMs: now,
    examPriorityBoosts: boosts,
    timeBudgetMinutes: 5,
  });
  assert.ok(cappedQ.trimmedByTimeCount > 0, '5m session cap must trim overflow items');
  assert.ok(cappedQ.queue.some((e) => e.examTag?.goalId === 'exam_408'), 'Exam boosted items must appear in top slice');

  // 5. Mock Exam Question Selection prioritizes weakest on exam day
  const mockQs = selectMockExamQuestions(examGoal, nodes, [], now, { questionCount: 2 });
  assert.equal(mockQs.length, 2);
  assert.ok(mockQs.every((q) => q.notebookId === 'nb_exam'));
});

test('v0.8.1 Strict sequential book chapter ordering never jumps ahead to later chapters', () => {
  const now = Date.UTC(2026, 11, 1, 10, 0, 0);
  // Deliberately pass chapters in scrambled order with reversed random IDs & later chapter slightly more overdue
  const bookRoot = 'book_linalg_root';
  const mkChapter = (id: string, seq: number, title: string, dueOffsetMs: number): IrNodeRecord => ({
    blockId: id,
    rootDocId: id,
    notebookId: 'nb_math',
    parentBlockId: bookRoot,
    pathNodeIds: ['nb_math', bookRoot, id],
    title,
    kind: 'topic',
    lifecycle: 'active',
    explicitPriority: 2,
    effectivePriority: 2,
    createdAt: now - 100_000,
    dueAt: now + dueOffsetMs,
    postponeUntil: null,
    intervalMs: 86_400_000,
    reps: 0,
    lapses: 0,
    lastHandledAt: null,
    sequenceOrder: seq,
  });

  const nodes: IrNodeRecord[] = [
    mkChapter('aaa_ch11', 60, '60_11.2 范数与条件数', -60_000),
    mkChapter('zzz_ch01', 1, '线性代数 · 01_出版说明', -10_000),
    mkChapter('mmm_ch03', 3, '线性代数 · 03_第5版前言', -20_000),
    mkChapter('bbb_ch02', 2, '线性代数 · 02_致中文版读者', -30_000),
  ];

  const q = composeUnifiedFlowQueue({ nodes, nowMs: now, mode: 'reading-only' });
  assert.deepEqual(
    q.queue.map((e) => e.blockId),
    ['zzz_ch01', 'bbb_ch02', 'mmm_ch03', 'aaa_ch11'],
    'Chapters within the SAME book must strictly follow 1 -> 2 -> 3 -> 60 order',
  );
});
