import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
  computeStudyDayKey,
  createInitialFsrsSnapshot,
  disperseMaterialsHierarchically,
  extractTextClozeGroups,
  getFormulaClozeGroups,
  getImageClozePresentation,
  getReadingIntervalGrowthFactor,
  inspectElementMetrics,
  isLeechNode,
  rateFsrsSnapshot,
  renderFormulaClozeLatex,
  renderPdfSectionDocumentMarkdown,
  renderTextClozeMarkdown,
  replayFsrsTimeline,
  resolveInheritedPriority,
  scheduleReadingAdvance,
  tokenizeLatexForCloze,
  type IrNodeRecord,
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
