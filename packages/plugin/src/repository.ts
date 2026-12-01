import {
  buildActiveExamPriorityBoosts,
  buildExamDeadlineSchedulePlan,
  buildGentlePostponePlan,
  buildHeatmapSummary,
  buildKnowledgeTree,
  buildSpreadPlan,
  buildWorkloadForecast,
  composeUnifiedFlowQueue,
  computeRetentionAnalytics,
  computeSmartTriagePlan,
  computeStudyDayKey,
  createInitialFsrsSnapshot,
  DEFAULT_ACTIVITY_SCORES,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_UNIFIED_FLOW_RULES,
  evaluateExamGoalProgress,
  inspectElementMetrics,
  isLeechNode,
  normalizePriority,
  optimizeFsrsWeightsFromLogs,
  rateFsrsSnapshot,
  renderPdfSectionDocumentMarkdown,
  resolveExamGoalNodes,
  resolveInheritedPriority,
  resolveNodeSequenceOrder,
  scheduleReadingAdvance,
  scheduleReadingSnooze,
  selectMockExamQuestions,
  splitMarkdownIntoSections,
  type ActivityEvent,
  type ActivityEventType,
  type AiExplanationRecord,
  type AutomationConfig,
  type ClozeKind,
  type ComposedUnifiedQueue,
  type DiveCollection,
  type DraftCardRecord,
  type ElementMetricsReport,
  type EpubChapterPlan,
  type ExamDeadlinePlan,
  type ExamGoal,
  type ExamGoalProgressReport,
  type FormulaClozeSpec,
  type FsrsOptimizationResult,
  type FsrsRatingValue,
  type GentlePostponePlan,
  type HeatmapSummary,
  type ImageClozeSpec,
  type ImportedFlashcard,
  type IrNodeRecord,
  type KnowledgeTreeNode,
  type MarkdownSplitPlan,
  type MockExamAnswerRecord,
  type MockExamSessionRecord,
  type MockExamStrategy,
  type NativePdfAnnotation,
  type NodeKind,
  type PdfChapterPlan,
  type PlannedPdfSection,
  type PostponeChange,
  type PushQueuePriority,
  type ReadingAnchorPayload,
  type ReadingMode,
  type RetentionAnalyticsReport,
  type ReviewLogEntry,
  type ReviewSessionMode,
  type SmartTriageResult,
  type SplitMarkdownOptions,
  type SpreadPlan,
  type UnifiedFlowRules,
  type WorkloadForecast,
} from '@memoflow-siyuan/core';
import {
  extractAssetImagesFromMarkdown,
  extractPdfAssetFromMarkdown,
  SiYuanKernelClient,
  stripKramdownIal,
  type SiYuanSqlBlock,
} from './siyuan-api.js';

export const PETAL_BASE = '/data/storage/petal/memoflow-siyuan';
export const STATE_FILE = `${PETAL_BASE}/state.json`;
export const ACTIVE_ANCHOR_FILE = `${PETAL_BASE}/active-anchor.json`;
export const DRAFTS_FILE = `${PETAL_BASE}/drafts.json`;
export const EXPLANATIONS_FILE = `${PETAL_BASE}/explanations.json`;

export interface PersistedMemoFlowState {
  version: 1;
  rules: UnifiedFlowRules;
  automation: AutomationConfig;
  nodes: Record<string, IrNodeRecord>;
  dives: Record<string, DiveCollection>;
  examGoals: Record<string, ExamGoal>;
  inactiveRootIds: string[];
  activityEvents: ActivityEvent[];
  reviewLogs: ReviewLogEntry[];
  /** Cards rated Again recently for SuperMemo-style Final Drill */
  sessionFailedBlockIds: string[];
  /** Optional same-day temporary extra budget / unlimited study override (auto-resets next study day) */
  todayExtraStudy?: {
    studyDayKey: string;
    extraReading: number;
    extraFsrs: number;
    unlimited: boolean;
  } | null;
  lastPostponeUndo: {
    appliedAt: number;
    changes: Array<{ blockId: string; previousPostponeUntil: number | null }>;
  } | null;
}

export function createEmptyState(): PersistedMemoFlowState {
  return {
    version: 1,
    rules: { ...DEFAULT_UNIFIED_FLOW_RULES },
    automation: {
      ...DEFAULT_AUTOMATION_CONFIG,
      watchedNotebookIds: [],
      watchedRootDocIds: [],
    },
    nodes: {},
    dives: {},
    examGoals: {},
    inactiveRootIds: [],
    activityEvents: [],
    reviewLogs: [],
    sessionFailedBlockIds: [],
    todayExtraStudy: null,
    lastPostponeUndo: null,
  };
}

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function buildPathIds(notebookId: string, path: string, rootDocId: string, blockId: string): string[] {
  const parts = path
    .replace(/\.sy$/i, '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [notebookId, ...parts];
  if (!out.includes(rootDocId)) out.push(rootDocId);
  if (!out.includes(blockId)) out.push(blockId);
  return out;
}

export class MemoFlowRepository {
  public state: PersistedMemoFlowState = createEmptyState();
  public drafts: DraftCardRecord[] = [];
  public explanations: AiExplanationRecord[] = [];
  public activeAnchor: ReadingAnchorPayload | null = null;
  private loaded = false;

  constructor(public readonly api: SiYuanKernelClient) {}

  public async load(force = false): Promise<void> {
    if (this.loaded && !force) return;
    const [rawState, rawDrafts, rawAnchor, rawExplanations] = await Promise.all([
      this.api.getFileText(STATE_FILE).catch(() => null),
      this.api.getFileText(DRAFTS_FILE).catch(() => null),
      this.api.getFileText(ACTIVE_ANCHOR_FILE).catch(() => null),
      this.api.getFileText(EXPLANATIONS_FILE).catch(() => null),
    ]);

    if (rawState) {
      try {
        const parsed = JSON.parse(rawState) as Partial<PersistedMemoFlowState>;
        this.state = {
          ...createEmptyState(),
          ...parsed,
          rules: { ...DEFAULT_UNIFIED_FLOW_RULES, ...(parsed.rules ?? {}) },
          automation: {
            ...DEFAULT_AUTOMATION_CONFIG,
            ...(parsed.automation ?? {}),
            watchedNotebookIds: Array.isArray(parsed.automation?.watchedNotebookIds)
              ? parsed.automation.watchedNotebookIds
              : [],
            watchedRootDocIds: Array.isArray(parsed.automation?.watchedRootDocIds)
              ? parsed.automation.watchedRootDocIds
              : [],
          },
          nodes: parsed.nodes ?? {},
          dives: parsed.dives ?? {},
          examGoals: parsed.examGoals ?? {},
          inactiveRootIds: Array.isArray(parsed.inactiveRootIds) ? parsed.inactiveRootIds : [],
          activityEvents: Array.isArray(parsed.activityEvents) ? parsed.activityEvents : [],
          reviewLogs: Array.isArray(parsed.reviewLogs) ? parsed.reviewLogs : [],
          sessionFailedBlockIds: Array.isArray(parsed.sessionFailedBlockIds) ? parsed.sessionFailedBlockIds : [],
          todayExtraStudy: parsed.todayExtraStudy ?? null,
          lastPostponeUndo: parsed.lastPostponeUndo ?? null,
        };
      } catch {
        this.state = createEmptyState();
      }
    }

    if (rawDrafts) {
      try {
        const parsed = JSON.parse(rawDrafts) as { drafts?: DraftCardRecord[] } | DraftCardRecord[];
        this.drafts = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.drafts) ? parsed.drafts : [];
      } catch {
        this.drafts = [];
      }
    }

    if (rawAnchor) {
      try {
        this.activeAnchor = JSON.parse(rawAnchor) as ReadingAnchorPayload;
      } catch {
        this.activeAnchor = null;
      }
    }

    if (rawExplanations) {
      try {
        const parsed = JSON.parse(rawExplanations) as { explanations?: AiExplanationRecord[] } | AiExplanationRecord[];
        this.explanations = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.explanations)
            ? parsed.explanations
            : [];
      } catch {
        this.explanations = [];
      }
    }
    this.loaded = true;
  }

  public async saveState(): Promise<void> {
    await this.api.putFileText(STATE_FILE, JSON.stringify(this.state, null, 2));
  }

  public async saveDrafts(): Promise<void> {
    await this.api.putFileText(DRAFTS_FILE, JSON.stringify({ drafts: this.drafts }, null, 2));
  }

  public async saveExplanations(): Promise<void> {
    await this.api.putFileText(EXPLANATIONS_FILE, JSON.stringify({ explanations: this.explanations }, null, 2));
  }

  public async saveAnchor(): Promise<void> {
    await this.api.putFileText(ACTIVE_ANCHOR_FILE, JSON.stringify(this.activeAnchor, null, 2));
  }

  private async syncBlockAttrs(node: IrNodeRecord): Promise<void> {
    try {
      await this.api.setBlockAttrs(node.blockId, {
        'custom-mf-kind': node.kind,
        'custom-mf-lifecycle': node.lifecycle,
        'custom-mf-priority': String(node.effectivePriority),
        'custom-mf-due': node.dueAt ? new Date(node.dueAt).toISOString().slice(0, 10) : '',
      });
    } catch {
      // Non-fatal if block was moved/deleted in SiYuan; state remains safe
    }
  }

  private recordActivity(type: ActivityEventType, blockId?: string | null, scoreOverride?: number, nowMs = Date.now()): void {
    const studyDayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    this.state.activityEvents.push({
      id: makeId('act'),
      studyDayKey,
      type,
      blockId: blockId ?? null,
      score: scoreOverride ?? DEFAULT_ACTIVITY_SCORES[type],
      createdAt: nowMs,
    });
    // Keep last 15,000 events bounded
    if (this.state.activityEvents.length > 15_000) {
      this.state.activityEvents = this.state.activityEvents.slice(-15_000);
    }
  }

  private resolvePriorityForPath(
    explicit: PushQueuePriority | null,
    pathNodeIds: readonly string[],
  ): PushQueuePriority {
    const chain: Array<number | null | undefined> = [explicit];
    for (let i = pathNodeIds.length - 1; i >= 0; i--) {
      const anc = this.state.nodes[pathNodeIds[i]!];
      if (anc && anc.explicitPriority !== null) {
        chain.push(anc.explicitPriority);
      }
    }
    return resolveInheritedPriority(chain, this.state.rules.defaultPriority);
  }

  public async enrollBlockAsReading(
    blockId: string,
    options: { kind?: 'topic' | 'excerpt'; explicitPriority?: PushQueuePriority | null; title?: string } = {},
    nowMs = Date.now(),
  ): Promise<IrNodeRecord> {
    await this.load();
    const blk = await this.api.getBlockById(blockId);
    if (!blk) {
      throw new Error(`找不到思源块 ${blockId}`);
    }
    const existing = this.state.nodes[blockId];
    const pathNodeIds = buildPathIds(blk.box, blk.path, blk.root_id, blk.id);
    const explicitPriority =
      options.explicitPriority !== undefined
        ? options.explicitPriority
        : (existing?.explicitPriority ?? null);
    const effectivePriority = this.resolvePriorityForPath(explicitPriority, pathNodeIds);
    const cleanText = stripKramdownIal(blk.markdown || blk.content || blk.hpath || blockId);
    const title =
      options.title?.trim() ||
      existing?.title ||
      cleanText.split('\n')[0]?.replace(/^#+\s*/, '').slice(0, 80).trim() ||
      blk.hpath.split('/').pop() ||
      blockId;

    const node: IrNodeRecord = {
      blockId: blk.id,
      rootDocId: blk.root_id,
      notebookId: blk.box,
      parentBlockId: blk.parent_id || null,
      pathNodeIds,
      title,
      kind: options.kind ?? existing?.kind ?? 'topic',
      lifecycle: 'active',
      explicitPriority,
      effectivePriority,
      createdAt: existing?.createdAt ?? nowMs,
      dueAt: existing?.dueAt ?? nowMs,
      postponeUntil: null,
      intervalMs: existing?.intervalMs ?? this.state.rules.readingInitialIntervalMs,
      reps: existing?.reps ?? 0,
      lapses: existing?.lapses ?? 0,
      lastHandledAt: existing?.lastHandledAt ?? null,
      readingScrollRatio: existing?.readingScrollRatio ?? 0,
      sourceAnchor: existing?.sourceAnchor ?? {
        notebookId: blk.box,
        docId: blk.root_id,
        blockId: blk.id,
      },
    };

    this.state.nodes[node.blockId] = node;
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  /**
   * Foliole-style in-place Extract:
   * Inserts a real SiYuan quote/excerpt block with ((sourceBlockId)) backlink beneath sourceBlockId,
   * inherits priority from source, and adds the child excerpt to the incremental reading queue.
   */
  public async extractFromBlock(
    sourceBlockId: string,
    selectedText: string,
    options: { title?: string; priority?: PushQueuePriority | null } = {},
    nowMs = Date.now(),
  ): Promise<IrNodeRecord> {
    await this.load();
    const source = await this.api.getBlockById(sourceBlockId);
    if (!source) throw new Error(`源块 ${sourceBlockId} 不存在`);
    const cleanQuote = selectedText.trim();
    if (!cleanQuote) throw new Error('摘录文本不能为空');

    const excerptMd = `> ${cleanQuote.replace(/\n/g, '\n> ')}\n>\n> — 摘录自 ((${source.id} "${(source.content || '原文').slice(0, 24).replace(/"/g, '')}"))`;
    const newBlockId =
      source.type === 'd'
        ? await this.api.appendChildBlock(source.id, excerptMd)
        : await this.api.insertAfterBlock(source.id, excerptMd);

    const parentNode = this.state.nodes[source.id];
    const pathNodeIds = [...buildPathIds(source.box, source.path, source.root_id, source.id), newBlockId];
    const explicitPriority = options.priority ?? null;
    const effectivePriority = this.resolvePriorityForPath(
      explicitPriority ?? parentNode?.effectivePriority ?? null,
      pathNodeIds,
    );

    const node: IrNodeRecord = {
      blockId: newBlockId,
      rootDocId: source.root_id,
      notebookId: source.box,
      parentBlockId: source.id,
      pathNodeIds,
      title: options.title?.trim() || cleanQuote.split('\n')[0]!.slice(0, 72),
      kind: 'excerpt',
      lifecycle: 'active',
      explicitPriority,
      effectivePriority,
      createdAt: nowMs,
      dueAt: nowMs,
      postponeUntil: null,
      intervalMs: this.state.rules.readingInitialIntervalMs,
      reps: 0,
      lapses: 0,
      lastHandledAt: null,
      frontMd: cleanQuote,
      sourceAnchor: {
        notebookId: source.box,
        docId: source.root_id,
        blockId: source.id,
        quote: cleanQuote.slice(0, 200),
      },
    };

    this.state.nodes[node.blockId] = node;
    if (parentNode && cleanQuote.length >= 4) {
      const existing = parentNode.extractedQuotes ?? [];
      const snippet = cleanQuote.slice(0, 160);
      if (!existing.includes(snippet)) {
        parentNode.extractedQuotes = [...existing, snippet].slice(-40);
      }
    }
    this.recordActivity('extract_create', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  /**
   * Creates a QA / Text Cloze / Formula Cloze / Image Occlusion FSRS-6 flashcard
   * backed by a real SiYuan block under sourceBlockId.
   */
  public async createClozeCard(
    sourceBlockId: string,
    input: {
      title: string;
      clozeKind: ClozeKind;
      frontMd: string;
      backMd: string;
      clozeGroup?: number;
      formulaCloze?: FormulaClozeSpec | null;
      imageCloze?: ImageClozeSpec | null;
      priority?: PushQueuePriority | null;
      kind?: 'item' | 'exercise';
      prereqBlockIds?: string[];
    },
    nowMs = Date.now(),
  ): Promise<IrNodeRecord> {
    await this.load();
    const source = await this.api.getBlockById(sourceBlockId);
    if (!source) throw new Error(`源块 ${sourceBlockId} 不存在`);

    const labelMap: Record<ClozeKind, string> = {
      qa: '问答卡',
      text: '文本挖空',
      formula: '公式挖空',
      image: '图片遮挡',
    };
    const mdLines = [
      `**[MemoFlow ${labelMap[input.clozeKind]}]** ${input.title.trim()}`,
      '',
      input.frontMd.trim(),
    ];
    if (input.backMd.trim()) {
      mdLines.push('', `> 答案：${input.backMd.trim().replace(/\n/g, '\n> ')}`);
    }
    mdLines.push('', `来源：((${source.id} "${(source.content || '原节点').slice(0, 24).replace(/"/g, '')}"))`);

    const newBlockId =
      source.type === 'd'
        ? await this.api.appendChildBlock(source.id, mdLines.join('\n'))
        : await this.api.insertAfterBlock(source.id, mdLines.join('\n'));

    const parentNode = this.state.nodes[source.id];
    const pathNodeIds = [...buildPathIds(source.box, source.path, source.root_id, source.id), newBlockId];
    const explicitPriority = input.priority ?? null;
    const effectivePriority = this.resolvePriorityForPath(
      explicitPriority ?? parentNode?.effectivePriority ?? null,
      pathNodeIds,
    );

    const fsrsSnap = createInitialFsrsSnapshot(nowMs);
    const node: IrNodeRecord = {
      blockId: newBlockId,
      rootDocId: source.root_id,
      notebookId: source.box,
      parentBlockId: source.id,
      pathNodeIds,
      title: input.title.trim() || '未命名闪卡',
      kind: input.kind ?? 'item',
      lifecycle: 'active',
      explicitPriority,
      effectivePriority,
      createdAt: nowMs,
      dueAt: nowMs,
      postponeUntil: null,
      intervalMs: this.state.rules.readingInitialIntervalMs,
      reps: 0,
      lapses: 0,
      lastHandledAt: null,
      fsrs: fsrsSnap,
      clozeKind: input.clozeKind,
      clozeGroup: input.clozeGroup ?? 1,
      frontMd: input.frontMd.trim(),
      backMd: input.backMd.trim(),
      formulaCloze: input.formulaCloze ?? null,
      imageCloze: input.imageCloze ?? null,
      prereqBlockIds: input.prereqBlockIds,
      sourceAnchor: {
        notebookId: source.box,
        docId: source.root_id,
        blockId: source.id,
      },
    };

    this.state.nodes[node.blockId] = node;
    if (parentNode && input.backMd.trim().length >= 2) {
      const existing = parentNode.extractedQuotes ?? [];
      const snippet = input.backMd.trim().slice(0, 120);
      if (!existing.includes(snippet)) {
        parentNode.extractedQuotes = [...existing, snippet].slice(-40);
      }
    }
    this.recordActivity('cloze_create', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public isSequentialBookNode(node: IrNodeRecord | null | undefined): boolean {
    return Boolean(node && node.kind === 'topic' && node.readingMode === 'sequential');
  }

  public getBookProgress(node: IrNodeRecord): {
    totalChapters: number;
    completedCount: number;
    currentPosition: number;
    nextChapter: IrNodeRecord | null;
  } | null {
    if (!node.parentBlockId) return null;
    const siblings = Object.values(this.state.nodes)
      .filter((n) => n.parentBlockId === node.parentBlockId && (n.kind === 'topic' || n.readingMode === 'sequential'))
      .sort((a, b) => {
        const sa = resolveNodeSequenceOrder(a) ?? Number.MAX_SAFE_INTEGER;
        const sb = resolveNodeSequenceOrder(b) ?? Number.MAX_SAFE_INTEGER;
        return sa - sb || a.blockId.localeCompare(b.blockId);
      });
    if (siblings.length < 2) return null;
    const completedCount = siblings.filter((s) => s.lifecycle === 'dismissed').length;
    const curIdx = siblings.findIndex((s) => s.blockId === node.blockId);
    const curSeq = resolveNodeSequenceOrder(node) ?? (curIdx >= 0 ? curIdx + 1 : 0);
    const nextChapter =
      siblings.find(
        (s) =>
          s.blockId !== node.blockId &&
          s.lifecycle === 'active' &&
          (resolveNodeSequenceOrder(s) ?? Number.MAX_SAFE_INTEGER) > curSeq,
      ) ??
      siblings.find((s) => s.blockId !== node.blockId && s.lifecycle === 'active') ??
      null;
    return {
      totalChapters: siblings.length,
      completedCount,
      currentPosition: curIdx >= 0 ? curIdx + 1 : curSeq,
      nextChapter,
    };
  }

  /**
   * Completes a sequential textbook chapter (marks it dismissed so the raw book chapter
   * NEVER cycles back to nag you; only your extracted notes, PDF annotations & flashcards repeat!)
   * AND immediately unlocks the very next unread chapter of the same book into today's queue!
   */
  public async completeSequentialChapterAndAdvanceNext(
    blockId: string,
    options: { scrollRatio?: number; nowMs?: number } = {},
  ): Promise<{ completedNode: IrNodeRecord; nextChapter: IrNodeRecord | null }> {
    await this.load();
    const nowMs = options.nowMs ?? Date.now();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);

    const progressBefore = this.getBookProgress(node);
    node.lifecycle = 'dismissed';
    node.reps += 1;
    node.lastHandledAt = nowMs;
    node.postponeUntil = null;
    if (options.scrollRatio !== undefined) node.readingScrollRatio = options.scrollRatio;

    const nextChapter = progressBefore?.nextChapter ?? null;
    if (nextChapter) {
      nextChapter.lifecycle = 'active';
      nextChapter.dueAt = nowMs;
      nextChapter.postponeUntil = null;
      await this.syncBlockAttrs(nextChapter);
      // Ensure reading through multiple textbook chapters in one sitting never hits a daily cap wall
      await this.addTodayExtraStudyBudget({ extraReading: 1, nowMs });
    }

    this.recordActivity('advance_reading', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return { completedNode: node, nextChapter };
  }

  public async setBookReadingMode(blockIdOrParentId: string, mode: ReadingMode): Promise<number> {
    await this.load();
    const node = this.state.nodes[blockIdOrParentId];
    const targetParent = node?.parentBlockId ?? blockIdOrParentId;
    let updated = 0;
    const targets = Object.values(this.state.nodes).filter(
      (n) =>
        (n.parentBlockId === targetParent && n.kind === 'topic') ||
        n.blockId === blockIdOrParentId,
    );
    for (const t of targets) {
      if (t.kind === 'topic') {
        t.readingMode = mode;
        updated += 1;
      }
    }
    if (updated > 0) await this.saveState();
    return updated;
  }

  public async advanceReading(blockId: string, scrollRatio?: number, nowMs = Date.now()): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不在渐进队列中`);
    const adv = scheduleReadingAdvance(node, nowMs, this.state.rules);
    node.intervalMs = adv.intervalMs;
    node.dueAt = adv.dueAt;
    node.postponeUntil = null;
    node.reps = adv.reps;
    node.lastHandledAt = adv.lastHandledAt;
    if (scrollRatio !== undefined) node.readingScrollRatio = scrollRatio;

    this.recordActivity('advance_reading', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public async rateFsrsNode(blockId: string, rating: FsrsRatingValue, nowMs = Date.now()): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`闪卡 ${blockId} 不存在`);
    const stateBefore = node.fsrs?.state ?? 0;
    const res = rateFsrsSnapshot(
      node.fsrs,
      rating,
      nowMs,
      this.state.rules.fsrsRequestRetention,
      this.state.rules.fsrsCustomWeights,
    );
    node.fsrs = res.card;
    node.dueAt = res.dueAt;
    node.postponeUntil = null;
    node.intervalMs = res.intervalMs;
    node.reps = res.card.reps;
    node.lapses = res.card.lapses;
    node.lastHandledAt = nowMs;

    const studyDayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    this.state.reviewLogs.push({
      id: makeId('rev'),
      blockId: node.blockId,
      studyDayKey,
      reviewedAt: nowMs,
      rating,
      stateBefore,
      scheduledDaysAfter: res.card.scheduled_days,
    });
    if (this.state.reviewLogs.length > 5000) {
      this.state.reviewLogs = this.state.reviewLogs.slice(-5000);
    }

    // Track Final Drill queue: Again adds to session failed list; Good/Easy clears it
    if (rating === 1) {
      if (!this.state.sessionFailedBlockIds.includes(blockId)) {
        this.state.sessionFailedBlockIds.push(blockId);
      }
    } else if (rating >= 3) {
      this.state.sessionFailedBlockIds = this.state.sessionFailedBlockIds.filter((id) => id !== blockId);
    }

    this.recordActivity('review_item', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public async snoozeNode(blockId: string, delayDays: number, nowMs = Date.now()): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    const snoozed = scheduleReadingSnooze(delayDays, nowMs);
    if (node.kind === 'topic' || node.kind === 'excerpt') {
      node.dueAt = snoozed.dueAt;
      node.postponeUntil = snoozed.postponeUntil;
    } else {
      node.postponeUntil = snoozed.postponeUntil;
    }
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  /**
   * Skips a node for today (+1 day without mutating FSRS base dueAt or incrementing reps)
   * AND automatically pulls the earliest upcoming/deferred item forward to today to fill its slot!
   */
  public async skipNodeAndPullNext(
    blockId: string,
    options: { diveId?: string | null; examGoalId?: string | null; delayDays?: number; nowMs?: number } = {},
  ): Promise<{ skippedTitle: string; pulledNode: IrNodeRecord | null }> {
    await this.load();
    const nowMs = options.nowMs ?? Date.now();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);

    // Sequential textbook chapter skip (e.g. skipping Preface / TOC):
    // Dismiss this chapter permanently so it doesn't come back tomorrow AND immediately unlock the NEXT chapter!
    if (this.isSequentialBookNode(node)) {
      const progressBefore = this.getBookProgress(node);
      node.lifecycle = 'dismissed';
      node.postponeUntil = null;
      node.lastHandledAt = nowMs;
      const nextChapter = progressBefore?.nextChapter ?? null;
      if (nextChapter) {
        nextChapter.lifecycle = 'active';
        nextChapter.dueAt = nowMs;
        nextChapter.postponeUntil = null;
        await this.syncBlockAttrs(nextChapter);
      }
      await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
      return { skippedTitle: node.title, pulledNode: nextChapter };
    }

    const delayDays = Math.max(1, Math.min(14, options.delayDays ?? 1));
    const snoozed = scheduleReadingSnooze(delayDays, nowMs);
    const undoRecords: Array<{ blockId: string; previousPostponeUntil: number | null }> = [
      { blockId: node.blockId, previousPostponeUntil: node.postponeUntil },
    ];
    node.postponeUntil = snoozed.postponeUntil;

    // Find the earliest upcoming/postponed active item (preferring unread & same book/stream) and pull it forward!
    const inactiveSet = new Set(this.state.inactiveRootIds);
    const allNodes = Object.values(this.state.nodes);
    const allDives = Object.values(this.state.dives);
    let scopeSet: Set<string> | null = null;
    if (options.examGoalId && this.state.examGoals[options.examGoalId]) {
      scopeSet = new Set(resolveExamGoalNodes(this.state.examGoals[options.examGoalId]!, allNodes, allDives).map((n) => n.blockId));
    } else if (options.diveId && this.state.dives[options.diveId]) {
      scopeSet = new Set(this.state.dives[options.diveId]!.sourceIds);
    }

    const matchesScope = (n: IrNodeRecord) =>
      !scopeSet ||
      scopeSet.has(n.blockId) ||
      scopeSet.has(n.rootDocId) ||
      scopeSet.has(n.notebookId) ||
      n.pathNodeIds.some((id) => scopeSet!.has(id));

    const wantReading = node.kind === 'topic' || node.kind === 'excerpt';
    const curSeq = resolveNodeSequenceOrder(node);
    const upcomingCandidates = allNodes
      .filter((n) => {
        if (n.blockId === blockId || n.lifecycle !== 'active') return false;
        if (n.pathNodeIds.some((id) => inactiveSet.has(id))) return false;
        if (!matchesScope(n)) return false;
        // Never immediately re-pull an item that the user JUST handled within the last 6 hours!
        if (n.lastHandledAt && nowMs - n.lastHandledAt < 6 * 3_600_000) return false;
        const effDue =
          n.dueAt === null ? null : n.postponeUntil === null ? n.dueAt : Math.max(n.dueAt, n.postponeUntil);
        return effDue !== null && effDue > nowMs;
      })
      .sort((a, b) => {
        const aSameStream = (a.kind === 'topic' || a.kind === 'excerpt') === wantReading ? 0 : 1;
        const bSameStream = (b.kind === 'topic' || b.kind === 'excerpt') === wantReading ? 0 : 1;
        if (aSameStream !== bSameStream) return aSameStream - bSameStream;
        // Prefer UNREAD items (reps === 0) before already-read items so skipping never loops back!
        const aUnread = a.reps === 0 ? 0 : 1;
        const bUnread = b.reps === 0 ? 0 : 1;
        if (aUnread !== bUnread) return aUnread - bUnread;
        // When skipping inside a sequential book, ALWAYS pull the next chapter AFTER currentSeq!
        if (node.parentBlockId) {
          const aSameBook = a.parentBlockId === node.parentBlockId ? 0 : 1;
          const bSameBook = b.parentBlockId === node.parentBlockId ? 0 : 1;
          if (aSameBook !== bSameBook) return aSameBook - bSameBook;
          if (aSameBook === 0) {
            const aSeq = resolveNodeSequenceOrder(a) ?? Number.MAX_SAFE_INTEGER;
            const bSeq = resolveNodeSequenceOrder(b) ?? Number.MAX_SAFE_INTEGER;
            if (curSeq !== null) {
              const aAfter = aSeq > curSeq ? 0 : 1;
              const bAfter = bSeq > curSeq ? 0 : 1;
              if (aAfter !== bAfter) return aAfter - bAfter;
            }
            if (aSeq !== bSeq) return aSeq - bSeq;
          }
        }
        const aPostponed = a.postponeUntil && a.postponeUntil > nowMs ? 0 : 1;
        const bPostponed = b.postponeUntil && b.postponeUntil > nowMs ? 0 : 1;
        if (aPostponed !== bPostponed) return aPostponed - bPostponed;
        const aEff = Math.max(a.dueAt ?? 0, a.postponeUntil ?? 0);
        const bEff = Math.max(b.dueAt ?? 0, b.postponeUntil ?? 0);
        if (aEff !== bEff) return aEff - bEff;
        const aSeq = resolveNodeSequenceOrder(a) ?? Number.MAX_SAFE_INTEGER;
        const bSeq = resolveNodeSequenceOrder(b) ?? Number.MAX_SAFE_INTEGER;
        if (aSeq !== bSeq) return aSeq - bSeq;
        return a.effectivePriority - b.effectivePriority;
      });

    const pulledNode = upcomingCandidates[0] ?? null;
    if (pulledNode) {
      undoRecords.push({ blockId: pulledNode.blockId, previousPostponeUntil: pulledNode.postponeUntil });
      pulledNode.postponeUntil = null;
      if (pulledNode.dueAt === null || pulledNode.dueAt > nowMs) {
        pulledNode.dueAt = nowMs;
      }
      await this.syncBlockAttrs(pulledNode);
    }

    this.state.lastPostponeUndo = { appliedAt: nowMs, changes: undoRecords };
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return { skippedTitle: node.title, pulledNode };
  }

  /**
   * Pulls the next N earliest upcoming/staggered/postponed items forward to TODAY
   * and lifts today's daily budget accordingly so users can study more whenever they feel energized!
   * Strictly prioritizes UNREAD chapters (`reps === 0`) in sequential order so pulling ahead NEVER
   * loops back to already-finished chapters!
   */
  public async pullUpcomingToToday(
    count: number,
    options: { stream?: 'all' | 'reading' | 'fsrs'; diveId?: string | null; examGoalId?: string | null; nowMs?: number } = {},
  ): Promise<IrNodeRecord[]> {
    await this.load();
    const nowMs = options.nowMs ?? Date.now();
    const wantCount = Math.max(1, Math.min(50, Math.round(count)));
    const inactiveSet = new Set(this.state.inactiveRootIds);
    const allNodes = Object.values(this.state.nodes);
    const allDives = Object.values(this.state.dives);

    let scopeSet: Set<string> | null = null;
    if (options.examGoalId && this.state.examGoals[options.examGoalId]) {
      scopeSet = new Set(resolveExamGoalNodes(this.state.examGoals[options.examGoalId]!, allNodes, allDives).map((n) => n.blockId));
    } else if (options.diveId && this.state.dives[options.diveId]) {
      scopeSet = new Set(this.state.dives[options.diveId]!.sourceIds);
    }
    const matchesScope = (n: IrNodeRecord) =>
      !scopeSet ||
      scopeSet.has(n.blockId) ||
      scopeSet.has(n.rootDocId) ||
      scopeSet.has(n.notebookId) ||
      n.pathNodeIds.some((id) => scopeSet!.has(id));

    const upcoming = allNodes
      .filter((n) => {
        if (n.lifecycle !== 'active') return false;
        if (n.pathNodeIds.some((id) => inactiveSet.has(id))) return false;
        if (!matchesScope(n)) return false;
        const isRead = n.kind === 'topic' || n.kind === 'excerpt';
        if (options.stream === 'reading' && !isRead) return false;
        if (options.stream === 'fsrs' && isRead) return false;
        const effDue =
          n.dueAt === null ? null : n.postponeUntil === null ? n.dueAt : Math.max(n.dueAt, n.postponeUntil);
        return effDue !== null && effDue > nowMs;
      })
      .sort((a, b) => {
        // CRITICAL: Never pull back chapters you JUST read ahead of unread upcoming chapters!
        const aUnread = a.reps === 0 ? 0 : 1;
        const bUnread = b.reps === 0 ? 0 : 1;
        if (aUnread !== bUnread) return aUnread - bUnread;
        if (a.parentBlockId && a.parentBlockId === b.parentBlockId) {
          const aSeq = resolveNodeSequenceOrder(a);
          const bSeq = resolveNodeSequenceOrder(b);
          if (aSeq !== null && bSeq !== null && aSeq !== bSeq) return aSeq - bSeq;
        }
        const aEff = Math.max(a.dueAt ?? 0, a.postponeUntil ?? 0);
        const bEff = Math.max(b.dueAt ?? 0, b.postponeUntil ?? 0);
        if (aEff !== bEff) return aEff - bEff;
        const aSeq = resolveNodeSequenceOrder(a) ?? Number.MAX_SAFE_INTEGER;
        const bSeq = resolveNodeSequenceOrder(b) ?? Number.MAX_SAFE_INTEGER;
        if (aSeq !== bSeq) return aSeq - bSeq;
        return a.effectivePriority - b.effectivePriority;
      });

    const chosen = upcoming.slice(0, wantCount);
    let readAdded = 0;
    let fsrsAdded = 0;
    for (let idx = 0; idx < chosen.length; idx++) {
      const n = chosen[idx]!;
      n.postponeUntil = null;
      n.dueAt = nowMs + idx * 1000;
      if (n.kind === 'topic' || n.kind === 'excerpt') readAdded += 1;
      else fsrsAdded += 1;
      await this.syncBlockAttrs(n);
    }

    if (readAdded > 0 || fsrsAdded > 0) {
      await this.addTodayExtraStudyBudget({ extraReading: readAdded, extraFsrs: fsrsAdded, nowMs });
    }
    await this.saveState();
    return chosen;
  }

  /**
   * Lifts today's daily study budget on demand (e.g. "+5 readings", "+20 cards", or "Unlimited today")
   * without mutating permanent daily budget defaults; resets automatically next 04:00 study day.
   */
  public async addTodayExtraStudyBudget(options: {
    extraReading?: number;
    extraFsrs?: number;
    unlimited?: boolean;
    nowMs?: number;
  }): Promise<{ studyDayKey: string; extraReading: number; extraFsrs: number; unlimited: boolean }> {
    await this.load();
    const nowMs = options.nowMs ?? Date.now();
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    const cur =
      this.state.todayExtraStudy && this.state.todayExtraStudy.studyDayKey === todayKey
        ? this.state.todayExtraStudy
        : { studyDayKey: todayKey, extraReading: 0, extraFsrs: 0, unlimited: false };

    cur.extraReading += Math.max(0, Math.round(options.extraReading ?? 0));
    cur.extraFsrs += Math.max(0, Math.round(options.extraFsrs ?? 0));
    if (options.unlimited !== undefined) cur.unlimited = options.unlimited;
    this.state.todayExtraStudy = cur;
    await this.saveState();
    return cur;
  }

  public getEffectiveRulesForToday(nowMs = Date.now()): UnifiedFlowRules {
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    const bonus =
      this.state.todayExtraStudy && this.state.todayExtraStudy.studyDayKey === todayKey
        ? this.state.todayExtraStudy
        : null;
    if (!bonus) return this.state.rules;
    return {
      ...this.state.rules,
      dailyReadingBudget: bonus.unlimited ? 9999 : this.state.rules.dailyReadingBudget + bonus.extraReading,
      dailyFsrsBudget: bonus.unlimited ? 9999 : this.state.rules.dailyFsrsBudget + bonus.extraFsrs,
    };
  }

  public async rescheduleNodeToDate(blockId: string, targetDueAt: number): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    node.lifecycle = 'active';
    if (node.kind === 'topic' || node.kind === 'excerpt') {
      node.dueAt = targetDueAt;
      node.postponeUntil = null;
    } else {
      node.postponeUntil = targetDueAt;
    }
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public async saveReadingProgress(
    blockId: string,
    scrollRatio: number,
    options: { readingNote?: string; anchorBlockId?: string | null } = {},
  ): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    node.readingScrollRatio = Math.max(0, Math.min(1, Number(scrollRatio.toFixed(4))));
    if (options.readingNote !== undefined) node.readingNote = options.readingNote.trim() || undefined;
    if (options.anchorBlockId !== undefined) node.readingAnchorBlockId = options.anchorBlockId;
    await this.saveState();
    return node;
  }

  public async savePdfPageProgress(blockId: string, pageNumber: number, totalPages?: number): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    const safePage = Math.max(1, Math.round(pageNumber));
    node.sourceAnchor = {
      ...(node.sourceAnchor ?? { notebookId: node.notebookId, docId: node.rootDocId, blockId: node.blockId }),
      pdfPage: safePage,
    };
    if (totalPages && totalPages > 0) {
      node.readingScrollRatio = Math.max(0, Math.min(1, Number((safePage / totalPages).toFixed(4))));
    }
    await this.saveState();
    return node;
  }

  public previewPersonalFsrsOptimization(minTransitions = 20): FsrsOptimizationResult {
    return optimizeFsrsWeightsFromLogs(this.state.reviewLogs, { minTransitions });
  }

  public async applyPersonalFsrsOptimization(minTransitions = 20): Promise<FsrsOptimizationResult> {
    await this.load();
    const res = optimizeFsrsWeightsFromLogs(this.state.reviewLogs, { minTransitions });
    if (res.canOptimize) {
      this.state.rules = { ...this.state.rules, fsrsCustomWeights: res.weights };
      await this.saveState();
    }
    return res;
  }

  public async resetPersonalFsrsWeights(): Promise<void> {
    await this.load();
    this.state.rules = { ...this.state.rules, fsrsCustomWeights: null };
    await this.saveState();
  }

  /**
   * SuperMemo-style Markdown Split:
   * Splits a long SiYuan document into child sub-documents with gradient priority & staggered dates.
   */
  public async splitMarkdownDocument(
    sourceBlockId: string,
    options: Omit<SplitMarkdownOptions, 'sourceTitle'> & {
      createDive?: boolean;
      dismissSource?: boolean;
      onProgress?: (done: number, total: number, title: string) => void;
    } = {},
  ): Promise<{ plan: MarkdownSplitPlan; createdDocIds: string[]; diveId: string | null }> {
    await this.load();
    const live = await this.getLiveBlockContent(sourceBlockId);
    const blk = await this.api.getBlockById(sourceBlockId);
    const parentNode = this.state.nodes[sourceBlockId];
    const notebookId = blk?.box ?? parentNode?.notebookId;
    const rootDocId = blk?.root_id ?? parentNode?.rootDocId ?? sourceBlockId;
    if (!notebookId) throw new Error('无法识别目标笔记本，请先确保该文档存在于思源笔记本中');

    const sourceTitle = parentNode?.title || blk?.hpath?.split('/').pop() || '长文拆分';
    const plan = splitMarkdownIntoSections(live.markdown, { ...options, sourceTitle });
    if (plan.sections.length === 0) {
      throw new Error('文档内容为空，无法拆分');
    }

    const baseHpath = (blk?.hpath || `/${sourceTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 50)}`).replace(/\/+$/, '');
    const nowMs = options.nowMs ?? Date.now();
    const createdDocIds: string[] = [];

    for (let i = 0; i < plan.sections.length; i++) {
      const sec = plan.sections[i]!;
      options.onProgress?.(i + 1, plan.sections.length, sec.title);
      const safeName = `${String(i + 1).padStart(2, '0')}_${sec.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 48)}`;
      const secMd = [
        sec.markdown,
        '',
        `> 拆分自：((${rootDocId} "${sourceTitle.replace(/"/g, '')}")) · 第 ${i + 1}/${plan.sections.length} 节`,
      ].join('\n');
      const secDocId = await this.api.createDocWithMd(notebookId, `${baseHpath}/${safeName}`, secMd);
      createdDocIds.push(secDocId);

      const node: IrNodeRecord = {
        blockId: secDocId,
        rootDocId: secDocId,
        notebookId,
        parentBlockId: rootDocId,
        pathNodeIds: [notebookId, rootDocId, secDocId],
        title: `${sourceTitle} · ${sec.title}`,
        kind: 'excerpt',
        lifecycle: 'active',
        explicitPriority: sec.priority,
        effectivePriority: sec.priority,
        createdAt: nowMs,
        dueAt: sec.dueAt + i * 1000,
        postponeUntil: null,
        intervalMs: this.state.rules.readingInitialIntervalMs,
        reps: 0,
        lapses: 0,
        lastHandledAt: null,
        readingScrollRatio: 0,
        sequenceOrder: i + 1,
        frontMd: sec.markdown,
        sourceAnchor: { notebookId, docId: secDocId, blockId: secDocId },
      };
      this.state.nodes[secDocId] = node;
      await this.syncBlockAttrs(node);
    }

    if (options.dismissSource && parentNode) {
      parentNode.lifecycle = 'dismissed';
      await this.syncBlockAttrs(parentNode);
    }

    let diveId: string | null = null;
    if (options.createDive) {
      const dive = await this.createDive(
        `拆分：${sourceTitle.slice(0, 26)}`,
        [rootDocId, ...createdDocIds],
        `按${plan.strategy === 'heading' ? ` H${plan.headingLevel} 标题` : '字数'}拆分为 ${createdDocIds.length} 节`,
        nowMs,
      );
      diveId = dive.id;
    }

    await this.saveState();
    return { plan, createdDocIds, diveId };
  }

  /**
   * Imports a parsed EPUB book into SiYuan child documents with staggered due dates & automatic Dive.
   */
  public async importEpubBook(input: {
    notebookId: string;
    plan: EpubChapterPlan;
    selectedIndices?: number[];
    createDive?: boolean;
    nowMs?: number;
    onProgress?: (done: number, total: number, title: string) => void;
  }): Promise<{ rootDocId: string; createdDocIds: string[]; diveId: string | null }> {
    await this.load();
    const nowMs = input.nowMs ?? Date.now();
    const chosen = input.selectedIndices ? new Set(input.selectedIndices) : null;
    const chapters = input.plan.chapters.filter((c) => (chosen ? chosen.has(c.index) : true));
    if (chapters.length === 0) throw new Error('请至少选择一个 EPUB 章节导入');

    const safeBook = input.plan.bookTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 56) || 'EPUB书籍';
    const rootMd = [
      `# ${input.plan.bookTitle}`,
      '',
      `> EPUB 自动拆章导入 · 共 ${chapters.length} 章`,
      '',
      ...chapters.map(
        (c, i) => `${i + 1}. **${c.title}**（P${c.priority} · ${c.staggerOffsetDays === 0 ? '今日开始' : `+${c.staggerOffsetDays}天后`} · ${c.charCount} 字）`,
      ),
    ].join('\n');
    const rootDocId = await this.api.createDocWithMd(input.notebookId, `/${safeBook}`, rootMd);
    const createdDocIds: string[] = [];

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i]!;
      input.onProgress?.(i + 1, chapters.length, ch.title);
      const safeSec = `${String(i + 1).padStart(2, '0')}_${ch.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 48)}`;
      const secDocId = await this.api.createDocWithMd(
        input.notebookId,
        `/${safeBook}/${safeSec}`,
        ch.markdown.slice(0, 120_000),
      );
      createdDocIds.push(secDocId);

      const node: IrNodeRecord = {
        blockId: secDocId,
        rootDocId: secDocId,
        notebookId: input.notebookId,
        parentBlockId: rootDocId,
        pathNodeIds: [input.notebookId, rootDocId, secDocId],
        title: `${input.plan.bookTitle} · ${ch.title}`,
        kind: 'topic',
        lifecycle: 'active',
        explicitPriority: ch.priority,
        effectivePriority: ch.priority,
        createdAt: nowMs,
        dueAt: i === 0 ? nowMs : Math.max(ch.dueAt, nowMs + i * 86_400_000) + i * 1000,
        postponeUntil: null,
        intervalMs: this.state.rules.readingInitialIntervalMs,
        reps: 0,
        lapses: 0,
        lastHandledAt: null,
        readingScrollRatio: 0,
        sequenceOrder: i + 1,
        readingMode: 'sequential',
        frontMd: ch.markdown.slice(0, 4000),
        sourceAnchor: { notebookId: input.notebookId, docId: secDocId, blockId: secDocId },
      };
      this.state.nodes[secDocId] = node;
      await this.syncBlockAttrs(node);
    }

    let diveId: string | null = null;
    if (input.createDive !== false) {
      const dive = await this.createDive(
        input.plan.bookTitle,
        [rootDocId, ...createdDocIds],
        `EPUB 自动拆章（共 ${createdDocIds.length} 章）`,
        nowMs,
      );
      diveId = dive.id;
    }

    await this.saveState();
    return { rootDocId, createdDocIds, diveId };
  }

  /**
   * Bulk imports Anki (.apkg / .txt / .tsv / .csv) flashcards into a SiYuan Deck document + FSRS-6 queue.
   */
  public async importAnkiFlashcards(input: {
    notebookId: string;
    deckName: string;
    cards: ImportedFlashcard[];
    priority?: PushQueuePriority;
    staggerPerDay?: number;
    createDive?: boolean;
    nowMs?: number;
    onProgress?: (done: number, total: number) => void;
  }): Promise<{ deckDocId: string; importedIds: string[]; diveId: string | null }> {
    await this.load();
    if (input.cards.length === 0) throw new Error('没有可导入的 Anki 卡片');
    const nowMs = input.nowMs ?? Date.now();
    const prio = normalizePriority(input.priority ?? 4);
    const perDay = Math.max(5, Math.min(200, Math.round(input.staggerPerDay ?? 25)));
    const safeDeck = input.deckName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 56) || 'Anki牌组';

    const deckDocId = await this.api.createDocWithMd(
      input.notebookId,
      `/Anki导入_${safeDeck}`,
      `# ${input.deckName}\n\n> 从 Anki 导入共 **${input.cards.length}** 张卡片（按每天 ${perDay} 张错峰排入 FSRS-6 队列）`,
    );

    const importedIds: string[] = [];
    const maxImport = Math.min(input.cards.length, 500);
    for (let i = 0; i < maxImport; i++) {
      const card = input.cards[i]!;
      input.onProgress?.(i + 1, maxImport);
      const md = [
        `**[Anki ${card.clozeKind === 'text' ? '挖空' : '问答'}]** ${card.title}`,
        '',
        card.frontMd,
        '',
        `> 答案：${card.backMd.replace(/\n/g, '\n> ')}`,
        ...(card.tags.length > 0 ? ['', `标签：${card.tags.map((t) => `#${t}#`).join(' ')}`] : []),
      ].join('\n');

      const blkId = await this.api.appendChildBlock(deckDocId, md);
      const dayOffset = Math.floor(i / perDay);
      const dueAt = nowMs + dayOffset * 86_400_000;
      const fsrsSnap = createInitialFsrsSnapshot(dueAt);
      const node: IrNodeRecord = {
        blockId: blkId,
        rootDocId: deckDocId,
        notebookId: input.notebookId,
        parentBlockId: deckDocId,
        pathNodeIds: [input.notebookId, deckDocId, blkId],
        title: card.title,
        kind: 'item',
        lifecycle: 'active',
        explicitPriority: prio,
        effectivePriority: prio,
        createdAt: nowMs,
        dueAt,
        postponeUntil: null,
        intervalMs: this.state.rules.readingInitialIntervalMs,
        reps: 0,
        lapses: 0,
        lastHandledAt: null,
        fsrs: fsrsSnap,
        clozeKind: card.clozeKind,
        clozeGroup: 1,
        frontMd: card.frontMd,
        backMd: card.backMd,
        sourceAnchor: { notebookId: input.notebookId, docId: deckDocId, blockId: blkId },
      };
      this.state.nodes[blkId] = node;
      importedIds.push(blkId);
    }

    let diveId: string | null = null;
    if (input.createDive !== false) {
      const dive = await this.createDive(
        `Anki: ${input.deckName.slice(0, 26)}`,
        [deckDocId],
        `Anki 导入共 ${importedIds.length} 张 FSRS-6 卡片`,
        nowMs,
      );
      diveId = dive.id;
    }

    await this.saveState();
    return { deckDocId, importedIds, diveId };
  }

  /**
   * Imports pasted Web Article / Markdown text into SiYuan and optionally auto-splits it into sections.
   */
  public async importWebOrMarkdownArticle(input: {
    notebookId: string;
    title: string;
    markdown: string;
    autoSplit?: boolean;
    headingLevel?: 1 | 2 | 3;
    priority?: PushQueuePriority;
    createDive?: boolean;
    nowMs?: number;
  }): Promise<{ rootDocId: string; createdIds: string[]; diveId: string | null }> {
    await this.load();
    const cleanTitle = input.title.trim() || '网页渐进文章';
    const safePath = `/${cleanTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 56)}`;
    const rootDocId = await this.api.createDocWithMd(input.notebookId, safePath, input.markdown);

    if (input.autoSplit) {
      // Wait briefly for SiYuan SQLite indexer so getBlockById sees the new doc
      for (let i = 0; i < 15; i++) {
        if (await this.api.getBlockById(rootDocId)) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const split = await this.splitMarkdownDocument(rootDocId, {
        strategy: 'auto',
        headingLevel: input.headingLevel ?? 2,
        startPriority: input.priority ?? 3,
        endPriority: normalizePriority((input.priority ?? 3) + 3),
        createDive: input.createDive ?? true,
        nowMs: input.nowMs,
      });
      return { rootDocId, createdIds: split.createdDocIds, diveId: split.diveId };
    }

    const node = await this.enrollBlockAsReading(rootDocId, {
      explicitPriority: input.priority ?? 4,
      title: cleanTitle,
    });
    return { rootDocId, createdIds: [node.blockId], diveId: null };
  }

  public async updateBlockMarkdownInline(blockId: string, markdown: string): Promise<void> {
    await this.load();
    await this.api.updateBlockMarkdown(blockId, markdown);
    const node = this.state.nodes[blockId];
    if (node && (node.kind === 'excerpt' || node.kind === 'topic')) {
      node.frontMd = markdown;
      await this.saveState();
    }
  }

  public async batchSetPriority(blockIds: string[], priority: PushQueuePriority): Promise<number> {
    await this.load();
    const p = normalizePriority(priority);
    let count = 0;
    for (const id of blockIds) {
      const node = this.state.nodes[id];
      if (!node) continue;
      node.explicitPriority = p;
      node.effectivePriority = p;
      count += 1;
    }
    for (const other of Object.values(this.state.nodes)) {
      if (other.explicitPriority === null) {
        other.effectivePriority = this.resolvePriorityForPath(null, other.pathNodeIds);
      }
    }
    await this.saveState();
    return count;
  }

  public async setBranchPriority(branchRootId: string, priority: PushQueuePriority): Promise<number> {
    await this.load();
    const matched = Object.values(this.state.nodes)
      .filter((n) => n.blockId === branchRootId || n.parentBlockId === branchRootId || n.pathNodeIds.includes(branchRootId))
      .map((n) => n.blockId);
    return this.batchSetPriority(matched, priority);
  }

  public async batchSnooze(blockIds: string[], delayDays: number, nowMs = Date.now()): Promise<number> {
    await this.load();
    const snoozed = scheduleReadingSnooze(delayDays, nowMs);
    const undoRecords: Array<{ blockId: string; previousPostponeUntil: number | null }> = [];
    for (const id of blockIds) {
      const node = this.state.nodes[id];
      if (!node || node.lifecycle !== 'active') continue;
      undoRecords.push({ blockId: id, previousPostponeUntil: node.postponeUntil });
      node.postponeUntil = snoozed.postponeUntil;
    }
    if (undoRecords.length > 0) {
      this.state.lastPostponeUndo = { appliedAt: nowMs, changes: undoRecords };
    }
    await this.saveState();
    return undoRecords.length;
  }

  public async batchBringToToday(blockIds: string[], nowMs = Date.now()): Promise<number> {
    await this.load();
    let count = 0;
    for (const id of blockIds) {
      const node = this.state.nodes[id];
      if (!node) continue;
      node.lifecycle = 'active';
      node.dueAt = nowMs;
      node.postponeUntil = null;
      count += 1;
    }
    await this.saveState();
    return count;
  }

  public async batchDismiss(blockIds: string[]): Promise<number> {
    await this.load();
    let count = 0;
    for (const id of blockIds) {
      const node = this.state.nodes[id];
      if (!node) continue;
      node.lifecycle = 'dismissed';
      count += 1;
    }
    await this.saveState();
    return count;
  }

  public async batchAddToDive(diveId: string, blockIds: string[], nowMs = Date.now()): Promise<DiveCollection> {
    await this.load();
    const dive = this.state.dives[diveId];
    if (!dive) throw new Error(`Dive ${diveId} 不存在`);
    dive.sourceIds = [...new Set([...dive.sourceIds, ...blockIds.filter(Boolean)])];
    dive.updatedAt = nowMs;
    await this.saveState();
    return dive;
  }

  public previewSpread(blockIds: string[], spanDays = 7, nowMs = Date.now()): SpreadPlan {
    return buildSpreadPlan(Object.values(this.state.nodes), blockIds, nowMs, {
      spanDays,
      rules: this.state.rules,
    });
  }

  public async applySpread(blockIds: string[], spanDays = 7, nowMs = Date.now()): Promise<SpreadPlan> {
    await this.load();
    const plan = this.previewSpread(blockIds, spanDays, nowMs);
    const undoRecords: Array<{ blockId: string; previousPostponeUntil: number | null }> = [];
    for (const c of plan.changes) {
      const node = this.state.nodes[c.blockId];
      if (!node) continue;
      undoRecords.push({ blockId: c.blockId, previousPostponeUntil: node.postponeUntil });
      node.postponeUntil = c.newPostponeUntil;
    }
    if (undoRecords.length > 0) {
      this.state.lastPostponeUndo = { appliedAt: nowMs, changes: undoRecords };
    }
    await this.saveState();
    return plan;
  }

  public getWorkloadForecast(options: { horizonDays?: number; diveId?: string | null; nowMs?: number } = {}): WorkloadForecast {
    const dive = options.diveId ? this.state.dives[options.diveId] : null;
    return buildWorkloadForecast(Object.values(this.state.nodes), options.nowMs ?? Date.now(), {
      horizonDays: options.horizonDays ?? 14,
      rules: this.state.rules,
      diveSourceIds: dive ? new Set(dive.sourceIds) : null,
      inactiveRootIds: new Set(this.state.inactiveRootIds),
    });
  }

  public getKnowledgeTree(options: { diveId?: string | null; nowMs?: number } = {}): KnowledgeTreeNode[] {
    const dive = options.diveId ? this.state.dives[options.diveId] : null;
    return buildKnowledgeTree(Object.values(this.state.nodes), options.nowMs ?? Date.now(), {
      rules: this.state.rules,
      diveSourceIds: dive ? new Set(dive.sourceIds) : null,
      inactiveRootIds: new Set(this.state.inactiveRootIds),
    });
  }

  public getRetentionAnalytics(windowDays = 30, nowMs = Date.now()): RetentionAnalyticsReport {
    return computeRetentionAnalytics(
      Object.values(this.state.nodes),
      this.state.reviewLogs,
      Object.values(this.state.dives),
      nowMs,
      {
        windowDays,
        rules: this.state.rules,
        inactiveRootIds: new Set(this.state.inactiveRootIds),
      },
    );
  }

  public getLeechNodes(diveId?: string | null): IrNodeRecord[] {
    const dive = diveId ? this.state.dives[diveId] : null;
    const diveSet = dive ? new Set(dive.sourceIds) : null;
    const inactiveSet = new Set(this.state.inactiveRootIds);
    return Object.values(this.state.nodes)
      .filter((n) => {
        if (n.lifecycle !== 'active') return false;
        if (n.pathNodeIds.some((id) => inactiveSet.has(id))) return false;
        if (diveSet && !diveSet.has(n.blockId) && !diveSet.has(n.rootDocId) && !diveSet.has(n.notebookId) && !n.pathNodeIds.some((id) => diveSet.has(id))) {
          return false;
        }
        return isLeechNode(n, this.state.rules.leechLapseThreshold);
      })
      .sort((a, b) => b.lapses - a.lapses || a.effectivePriority - b.effectivePriority);
  }

  public getFinalDrillNodes(): IrNodeRecord[] {
    return this.state.sessionFailedBlockIds
      .map((id) => this.state.nodes[id])
      .filter((n): n is IrNodeRecord => Boolean(n && n.lifecycle === 'active'));
  }

  public async clearFinalDrill(): Promise<void> {
    await this.load();
    this.state.sessionFailedBlockIds = [];
    await this.saveState();
  }

  public async getElementInspector(
    blockId: string,
    nowMs = Date.now(),
  ): Promise<{
    node: IrNodeRecord;
    metrics: ElementMetricsReport;
    recentLogs: ReviewLogEntry[];
    parentNode: IrNodeRecord | null;
    childrenNodes: IrNodeRecord[];
    linkedBlocks: SiYuanSqlBlock[];
  } | null> {
    const node = this.state.nodes[blockId];
    if (!node) return null;
    const metrics = inspectElementMetrics(node, nowMs, this.state.rules);
    const recentLogs = this.state.reviewLogs
      .filter((l) => l.blockId === blockId)
      .slice(-12)
      .reverse();
    const parentNode = node.parentBlockId ? (this.state.nodes[node.parentBlockId] ?? null) : null;
    const childrenNodes = Object.values(this.state.nodes).filter((n) => n.parentBlockId === blockId);
    const linkedBlocks = await this.api.getLinkedBlocks(blockId, 12).catch(() => [] as SiYuanSqlBlock[]);
    return { node, metrics, recentLogs, parentNode, childrenNodes, linkedBlocks };
  }

  public async dismissNode(blockId: string): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    node.lifecycle = 'dismissed';
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public async deleteNodes(
    blockIds: string[],
    options: { alsoDeleteInSiYuan?: boolean } = {},
  ): Promise<{ removedFromMemoFlow: number; deletedInSiYuan: number }> {
    await this.load();
    const idSet = new Set(blockIds.filter(Boolean));
    let removedFromMemoFlow = 0;
    let deletedInSiYuan = 0;

    for (const id of idSet) {
      if (this.state.nodes[id]) {
        delete this.state.nodes[id];
        removedFromMemoFlow += 1;
      }
      if (options.alsoDeleteInSiYuan) {
        const ok = await this.api.deleteBlockOrDoc(id);
        if (ok) deletedInSiYuan += 1;
      } else {
        await this.api
          .setBlockAttrs(id, {
            'custom-mf-kind': '',
            'custom-mf-lifecycle': '',
            'custom-mf-priority': '',
            'custom-mf-due': '',
          })
          .catch(() => {});
      }
    }

    this.state.sessionFailedBlockIds = this.state.sessionFailedBlockIds.filter((id) => !idSet.has(id));
    this.state.inactiveRootIds = this.state.inactiveRootIds.filter((id) => !idSet.has(id));
    for (const dive of Object.values(this.state.dives)) {
      dive.sourceIds = dive.sourceIds.filter((sid) => !idSet.has(sid));
    }
    for (const goal of Object.values(this.state.examGoals)) {
      goal.sourceIds = goal.sourceIds.filter((sid) => !idSet.has(sid));
    }
    if (this.state.lastPostponeUndo) {
      this.state.lastPostponeUndo.changes = this.state.lastPostponeUndo.changes.filter((c) => !idSet.has(c.blockId));
      if (this.state.lastPostponeUndo.changes.length === 0) this.state.lastPostponeUndo = null;
    }

    await this.saveState();
    return { removedFromMemoFlow, deletedInSiYuan };
  }

  public async deleteBranch(
    branchRootId: string,
    options: { alsoDeleteInSiYuan?: boolean } = {},
  ): Promise<{ removedFromMemoFlow: number; deletedInSiYuan: number }> {
    await this.load();
    const matched = Object.values(this.state.nodes)
      .filter((n) => n.blockId === branchRootId || n.parentBlockId === branchRootId || n.pathNodeIds.includes(branchRootId))
      .map((n) => n.blockId);
    const idsToRemove = [...new Set([...matched, branchRootId])];
    return this.deleteNodes(idsToRemove, options);
  }

  public async cleanupOrphanNodes(options: { graceMs?: number } = {}): Promise<string[]> {
    await this.load();
    const nowMs = Date.now();
    const graceMs = options.graceMs ?? 0;
    const allIds = Object.keys(this.state.nodes).filter((id) => {
      const node = this.state.nodes[id];
      return node && (graceMs <= 0 || nowMs - node.createdAt > graceMs);
    });
    if (allIds.length === 0) return [];
    const existing = await this.api.findExistingBlockIds(allIds);
    if (existing.size === 0) {
      const probe = await this.api.listNotebooks().catch(() => null);
      if (!probe) return [];
    }
    const candidates = allIds.filter((id) => !existing.has(id));
    if (candidates.length === 0) return [];

    // Double-verify every candidate with a direct LIMIT 1 lookup before removing from MemoFlow state!
    const confirmedOrphans: string[] = [];
    for (const id of candidates) {
      const direct = await this.api.getBlockById(id).catch(() => null);
      if (!direct) confirmedOrphans.push(id);
    }
    if (confirmedOrphans.length === 0) return [];
    await this.deleteNodes(confirmedOrphans, { alsoDeleteInSiYuan: false });
    return confirmedOrphans;
  }

  /**
   * Repairs sequential book chapter ordering (e.g. after importing a multi-chapter textbook or
   * if any chapters were re-enrolled out of order): ensures 1..N `sequenceOrder`, restores
   * monotonically increasing staggered due dates, and reconnects missing chapters to their Dive.
   */
  public async repairBookSequenceOrder(scopeParentId?: string | null, nowMs = Date.now()): Promise<number> {
    await this.load();
    const byParent = new Map<string, IrNodeRecord[]>();
    for (const n of Object.values(this.state.nodes)) {
      if (n.lifecycle !== 'active') continue;
      if (n.kind !== 'topic' && n.kind !== 'excerpt') continue;
      if (!n.parentBlockId) continue;
      if (scopeParentId && n.parentBlockId !== scopeParentId) continue;
      const arr = byParent.get(n.parentBlockId) ?? [];
      arr.push(n);
      byParent.set(n.parentBlockId, arr);
    }

    let repairedCount = 0;
    for (const [parentId, children] of byParent.entries()) {
      if (children.length < 2) continue;

      // Resolve SiYuan hpath numeric prefix (e.g. "01_", "60_") so exact chapter order is known
      const withOrder: Array<{ node: IrNodeRecord; order: number }> = [];
      for (let i = 0; i < children.length; i++) {
        const n = children[i]!;
        let seq = resolveNodeSequenceOrder(n);
        if (seq === null) {
          const blk = await this.api.getBlockById(n.blockId).catch(() => null);
          const leaf = blk?.hpath?.split('/').pop() || blk?.content || '';
          const m = leaf.match(/^(\d{1,4})_/);
          if (m?.[1]) seq = Number(m[1]);
        }
        withOrder.push({ node: n, order: seq ?? 100_000 + i });
      }

      const hasExplicitSeq = withOrder.some((x) => x.order < 100_000);
      if (!hasExplicitSeq) continue;

      withOrder.sort(
        (a, b) =>
          a.order - b.order ||
          a.node.blockId.localeCompare(b.node.blockId),
      );

      // Anchor start date at the earliest unread chapter (today if none earlier)
      const firstUnread = withOrder.find((x) => x.node.reps === 0)?.node ?? withOrder[0]!.node;
      const baseDue = Math.min(firstUnread.dueAt ?? nowMs, nowMs);
      const dayMs = 86_400_000;

      // Ensure Dive referencing this book includes all chapters
      const matchingDive = Object.values(this.state.dives).find((d) => d.sourceIds.includes(parentId));

      let unreadOffset = 0;
      for (let i = 0; i < withOrder.length; i++) {
        const { node, order } = withOrder[i]!;
        const targetSeq = order < 100_000 ? order : i + 1;
        let changed = false;

        if (node.sequenceOrder !== targetSeq) {
          node.sequenceOrder = targetSeq;
          changed = true;
        }
        if (node.kind === 'excerpt' && /^\d{1,4}_/.test(node.title)) {
          node.kind = 'topic';
          changed = true;
        }
        if (node.kind === 'topic' && !node.readingMode) {
          node.readingMode = 'sequential';
          changed = true;
        }
        if (!node.sourceAnchor?.pdfAsset) {
          const live = await this.getLiveBlockContent(node.blockId).catch(() => null);
          if (live?.pdfAsset) {
            node.sourceAnchor = {
              ...(node.sourceAnchor ?? { notebookId: node.notebookId, docId: node.rootDocId, blockId: node.blockId }),
              pdfAsset: live.pdfAsset,
              pdfPage: node.sourceAnchor?.pdfPage ?? 1,
            };
            changed = true;
          }
        }
        if (matchingDive && !matchingDive.sourceIds.includes(node.blockId)) {
          matchingDive.sourceIds.push(node.blockId);
          changed = true;
        }
        // For sequential textbooks, chapters ALREADY read (reps > 0) should be marked completed (dismissed)
        // so they never nag you to re-read Preface/Chapter 1! Only your excerpts & cards repeat!
        if (node.readingMode === 'sequential' && node.reps > 0) {
          node.lifecycle = 'dismissed';
          node.postponeUntil = null;
          changed = true;
        } else if (node.reps === 0) {
          const expectedMinDue = baseDue + unreadOffset * dayMs + unreadOffset * 1000;
          unreadOffset += 1;
          const curDue = node.dueAt ?? nowMs;
          // If this chapter was pushed out of order (earlier than expected or way behind), align it sequentially!
          if (curDue < expectedMinDue - dayMs * 0.5 || curDue > expectedMinDue + dayMs * 1.5) {
            node.dueAt = expectedMinDue;
            node.postponeUntil = null;
            changed = true;
          }
          // Restore gentle priority gradient P2 -> P3 -> P4 -> P5 along chapter progress if corrupted
          const ratio = withOrder.length > 1 ? i / (withOrder.length - 1) : 0;
          const gradPrio = Math.min(5, 2 + Math.floor(ratio * 4)) as PushQueuePriority;
          if (node.explicitPriority === null && node.effectivePriority !== gradPrio) {
            node.explicitPriority = gradPrio;
            node.effectivePriority = gradPrio;
            changed = true;
          }
        }
        if (changed) {
          repairedCount += 1;
          await this.syncBlockAttrs(node);
        }
      }
    }

    if (repairedCount > 0) {
      await this.saveState();
    }
    return repairedCount;
  }

  /**
   * Lists native SiYuan PDF annotations (.pdf.sya) for the PDF attached to `blockId`,
   * tagging which ones have already been imported into MemoFlow so there are zero duplicates.
   */
  public async listNativePdfAnnotations(
    blockId: string,
    pdfAssetOverride?: string | null,
  ): Promise<{ pdfAsset: string | null; annotations: Array<NativePdfAnnotation & { imported: boolean }> }> {
    await this.load();
    const node = this.state.nodes[blockId];
    const live = await this.getLiveBlockContent(blockId).catch(() => null);
    const pdfAsset = pdfAssetOverride ?? node?.sourceAnchor?.pdfAsset ?? live?.pdfAsset ?? null;
    if (!pdfAsset) return { pdfAsset: null, annotations: [] };

    const rawList = await this.api.getFileAnnotations(pdfAsset);
    const existingQuotes = new Set<string>(node?.extractedQuotes ?? []);
    const existingChildren = Object.values(this.state.nodes).filter(
      (n) => n.parentBlockId === blockId || n.rootDocId === (node?.rootDocId ?? blockId),
    );
    const existingTextBlob = [
      live?.markdown ?? '',
      ...existingChildren.map((c) => `${c.frontMd ?? ''}\n${c.backMd ?? ''}`),
    ].join('\n');

    return {
      pdfAsset,
      annotations: rawList.map((a) => ({
        ...a,
        imported: existingQuotes.has(a.id) || existingTextBlob.includes(`${a.pdfAsset}/${a.id}`),
      })),
    };
  }

  /**
   * Imports a native SiYuan PDF annotation (.pdf.sya) as a real anchored SiYuan block with a
   * clickable `<<assets/file.pdf/annoId "label">>` backlink and enrolls it into MemoFlow.
   */
  public async importNativePdfAnnotation(
    sourceBlockId: string,
    annotation: NativePdfAnnotation,
    nowMs = Date.now(),
  ): Promise<IrNodeRecord> {
    await this.load();
    const label = (annotation.content || `PDF 第 ${annotation.page} 页${annotation.isRect ? '矩形框选标注' : '高亮标注'}`)
      .replace(/"/g, "'")
      .slice(0, 48);
    const refLink = `<<${annotation.pdfAsset}/${annotation.id} "${label}">>`;
    const body = annotation.content
      ? `${annotation.content}\n\n来源标注：${refLink}（第 ${annotation.page} 页）`
      : `原生 PDF 矩形标注（第 ${annotation.page} 页）：${refLink}`;

    const excerpt = await this.extractFromBlock(
      sourceBlockId,
      body,
      { title: `PDF p.${annotation.page} · ${label.slice(0, 36)}` },
      nowMs,
    );
    excerpt.sourceAnchor = {
      ...(excerpt.sourceAnchor ?? {}),
      pdfAsset: annotation.pdfAsset,
      pdfPage: annotation.page,
      quote: annotation.content || label,
    };

    const parent = this.state.nodes[sourceBlockId];
    if (parent) {
      const q = parent.extractedQuotes ?? [];
      if (!q.includes(annotation.id)) {
        parent.extractedQuotes = [...q, annotation.id].slice(-80);
      }
    }
    await this.saveState();
    return excerpt;
  }

  public async bringNodeToToday(blockId: string, nowMs = Date.now()): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    node.lifecycle = 'active';
    node.dueAt = nowMs;
    node.postponeUntil = null;
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public getScheduleOverview(options: { mode?: ReviewSessionMode; diveId?: string | null; nowMs?: number } = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const flow = this.getUnifiedFlow({ mode: options.mode, diveId: options.diveId, nowMs });
    const inactiveSet = new Set(this.state.inactiveRootIds);
    const inTodaySet = new Set(flow.queue.map((q) => q.blockId));

    const dive = options.diveId ? this.state.dives[options.diveId] : null;
    const diveSet = dive ? new Set(dive.sourceIds) : null;
    const matchesDive = (n: IrNodeRecord) =>
      !diveSet ||
      diveSet.has(n.blockId) ||
      diveSet.has(n.rootDocId) ||
      diveSet.has(n.notebookId) ||
      n.pathNodeIds.some((id) => diveSet.has(id));

    const upcoming: Array<{ node: IrNodeRecord; effectiveDueAt: number }> = [];
    const archived: Array<{ node: IrNodeRecord; reason: 'dismissed' | 'inactive_branch' }> = [];

    for (const node of Object.values(this.state.nodes)) {
      if (!matchesDive(node)) continue;
      if (node.lifecycle === 'dismissed') {
        archived.push({ node, reason: 'dismissed' });
        continue;
      }
      if (node.pathNodeIds.some((id) => inactiveSet.has(id))) {
        archived.push({ node, reason: 'inactive_branch' });
        continue;
      }
      if (node.lifecycle !== 'active' || inTodaySet.has(node.blockId)) continue;
      const effDue =
        node.dueAt === null
          ? null
          : node.postponeUntil === null
            ? node.dueAt
            : Math.max(node.dueAt, node.postponeUntil);
      if (effDue !== null) {
        upcoming.push({ node, effectiveDueAt: effDue });
      }
    }

    upcoming.sort((a, b) => a.effectiveDueAt - b.effectiveDueAt || a.node.effectivePriority - b.node.effectivePriority);
    archived.sort((a, b) => (b.node.lastHandledAt ?? b.node.createdAt) - (a.node.lastHandledAt ?? a.node.createdAt));

    return { flow, upcoming, archived, inactiveRootIds: [...inactiveSet] };
  }

  public async setNodePriority(blockId: string, priority: PushQueuePriority): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    const p = normalizePriority(priority);
    node.explicitPriority = p;
    node.effectivePriority = p;

    // Recompute inherited priority for descendants without explicit priority
    for (const other of Object.values(this.state.nodes)) {
      if (other.blockId !== blockId && other.explicitPriority === null && other.pathNodeIds.includes(blockId)) {
        other.effectivePriority = this.resolvePriorityForPath(null, other.pathNodeIds);
      }
    }
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public async toggleInactiveBranch(rootId: string): Promise<boolean> {
    await this.load();
    const idx = this.state.inactiveRootIds.indexOf(rootId);
    let nowInactive = false;
    if (idx === -1) {
      this.state.inactiveRootIds.push(rootId);
      nowInactive = true;
    } else {
      this.state.inactiveRootIds.splice(idx, 1);
      nowInactive = false;
    }
    await this.saveState();
    return nowInactive;
  }

  public previewGentlePostpone(nowMs = Date.now()): GentlePostponePlan {
    const allNodes = Object.values(this.state.nodes);
    const examBoosts = buildActiveExamPriorityBoosts(
      Object.values(this.state.examGoals),
      allNodes,
      Object.values(this.state.dives),
      nowMs,
    );
    // Elevate exam goal nodes during postpone planning so active exams are strictly protected!
    const effectiveNodes = allNodes.map((n) => {
      const b = examBoosts.get(n.blockId);
      if (!b || b.priority >= n.effectivePriority) return n;
      return { ...n, effectivePriority: b.priority };
    });
    return buildGentlePostponePlan(effectiveNodes, nowMs);
  }

  public async applyGentlePostpone(nowMs = Date.now()): Promise<{ appliedCount: number; changes: PostponeChange[] }> {
    await this.load();
    const plan = this.previewGentlePostpone(nowMs);
    const undoRecords: Array<{ blockId: string; previousPostponeUntil: number | null }> = [];
    for (const c of plan.changes) {
      const node = this.state.nodes[c.blockId];
      if (!node) continue;
      undoRecords.push({ blockId: c.blockId, previousPostponeUntil: node.postponeUntil });
      node.postponeUntil = c.newPostponeUntil;
    }
    this.state.lastPostponeUndo = { appliedAt: nowMs, changes: undoRecords };
    await this.saveState();
    return { appliedCount: undoRecords.length, changes: plan.changes };
  }

  public async undoLastPostpone(): Promise<number> {
    await this.load();
    const undo = this.state.lastPostponeUndo;
    if (!undo) return 0;
    let restored = 0;
    for (const c of undo.changes) {
      const node = this.state.nodes[c.blockId];
      if (!node) continue;
      node.postponeUntil = c.previousPostponeUntil;
      restored += 1;
    }
    this.state.lastPostponeUndo = null;
    await this.saveState();
    return restored;
  }

  // ==================== Dive Virtual Collections ====================

  public async createDive(name: string, sourceIds: string[], description = '', nowMs = Date.now()): Promise<DiveCollection> {
    await this.load();
    const clean = name.trim();
    if (!clean) throw new Error('Dive 专题名称不能为空');
    const dive: DiveCollection = {
      id: makeId('dive'),
      name: clean,
      description: description.trim(),
      sourceIds: [...new Set(sourceIds.filter(Boolean))],
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    this.state.dives[dive.id] = dive;
    await this.saveState();
    return dive;
  }

  public async updateDiveSources(diveId: string, sourceIds: string[], nowMs = Date.now()): Promise<DiveCollection> {
    await this.load();
    const dive = this.state.dives[diveId];
    if (!dive) throw new Error(`Dive ${diveId} 不存在`);
    dive.sourceIds = [...new Set(sourceIds.filter(Boolean))];
    dive.updatedAt = nowMs;
    await this.saveState();
    return dive;
  }

  public async deleteDive(diveId: string): Promise<void> {
    await this.load();
    delete this.state.dives[diveId];
    await this.saveState();
  }

  // ==================== AI Companion Anchor & Drafts Inbox ====================

  /**
   * Captures current SiYuan block + surrounding paragraphs + any embedded PNG/PDF asset paths
   * and saves it to /data/storage/petal/memoflow-siyuan/active-anchor.json so Antigravity MCP
   * reads full context & real images with ZERO manual screenshots!
   */
  public async captureReadingAnchor(
    blockId: string,
    options: { selectedText?: string; userQuestion?: string } = {},
    nowMs = Date.now(),
  ): Promise<ReadingAnchorPayload> {
    await this.load();
    const blk = await this.api.getBlockById(blockId);
    if (!blk) throw new Error(`找不到块 ${blockId}`);
    const surroundingBlocks = await this.api.getSurroundingBlocks(blk.root_id, blk.id, 3);
    const surroundingMd = surroundingBlocks
      .map((b) => stripKramdownIal(b.markdown || b.content || ''))
      .filter(Boolean)
      .join('\n\n');
    const blockMd = stripKramdownIal(blk.markdown || blk.content || '');
    const images = [
      ...new Set([
        ...extractAssetImagesFromMarkdown(blockMd),
        ...extractAssetImagesFromMarkdown(surroundingMd),
      ]),
    ];
    const pdfAsset = extractPdfAssetFromMarkdown(blockMd) ?? extractPdfAssetFromMarkdown(surroundingMd);

    const anchor: ReadingAnchorPayload = {
      id: makeId('anc'),
      blockId: blk.id,
      rootDocId: blk.root_id,
      notebookId: blk.box,
      title: blk.hpath.split('/').pop() || blockMd.slice(0, 60) || blk.id,
      selectedText: options.selectedText?.trim() || blockMd,
      surroundingMarkdown: surroundingMd,
      assetImages: images,
      pdfAsset,
      pdfPage: null,
      userQuestion: options.userQuestion?.trim() || '',
      capturedAt: nowMs,
    };

    this.activeAnchor = anchor;
    await this.saveAnchor();
    return anchor;
  }

  public findNodeByPdfAsset(pdfAssetPath: string): IrNodeRecord | null {
    const clean = pdfAssetPath.replace(/^\/+/, '');
    if (!clean) return null;
    for (const n of Object.values(this.state.nodes)) {
      const a = n.sourceAnchor?.pdfAsset?.replace(/^\/+/, '');
      if (a && a === clean && n.lifecycle === 'active') return n;
    }
    for (const n of Object.values(this.state.nodes)) {
      const a = n.sourceAnchor?.pdfAsset?.replace(/^\/+/, '');
      if (a && a === clean) return n;
    }
    return null;
  }

  /**
   * Captures the ENTIRE current page (full SiYuan doc Markdown + optional rendered PDF page PNG
   * + optional cropped annotation PNG + embedded images) into active-anchor.json so Antigravity
   * can produce a maximally detailed structured explanation and publish it back via `publish_ai_explanation`.
   */
  public async requestPageDeepExplanation(
    blockId: string,
    options: {
      pageImageAsset?: string | null;
      extraImageAssets?: string[];
      pdfAsset?: string | null;
      pdfPage?: number | null;
      selectedText?: string;
      userQuestion?: string;
      titleOverride?: string;
    } = {},
    nowMs = Date.now(),
  ): Promise<ReadingAnchorPayload> {
    await this.load();
    const blk = await this.api.getBlockById(blockId).catch(() => null);
    const node = this.state.nodes[blockId];
    const live = await this.getLiveBlockContent(blockId).catch(() => ({
      markdown: '',
      images: [] as string[],
      pdfAsset: null as string | null,
      hpath: blockId,
    }));

    const rootDocId = blk?.root_id ?? node?.rootDocId ?? blockId;
    const notebookId = blk?.box ?? node?.notebookId ?? '';
    const title =
      options.titleOverride?.trim() ||
      node?.title ||
      blk?.hpath?.split('/').pop() ||
      live.hpath?.split('/').pop() ||
      blockId;

    const mergedImages = [
      ...new Set(
        [
          ...(options.extraImageAssets ?? []),
          ...(options.pageImageAsset ? [options.pageImageAsset] : []),
          ...live.images,
        ].filter(Boolean),
      ),
    ].slice(0, 4);

    const fullMd = live.markdown.trim();
    const selectedText = options.selectedText?.trim() || fullMd.slice(0, 12000);
    const defaultQuestion = options.pdfPage
      ? `请对《${title}》第 ${options.pdfPage} 页的全部内容做最详细的逐段/逐公式深度精讲（包含核心直觉、符号与公式逐项拆解、几何/物理意义、推导细节和易错点），并在讲解完成后调用 publish_ai_explanation 写回思源，方便我直接划选其中不懂的部分存成卡片。`
      : `请对当前页《${title}》的全部内容做最详细的逐段/逐公式深度精讲（包含核心直觉、符号与公式逐项拆解、推导细节、例子与易错点），并在讲解完成后调用 publish_ai_explanation 写回思源，方便我直接划选其中不懂的部分存成卡片。`;

    const anchor: ReadingAnchorPayload = {
      id: makeId('anc'),
      blockId,
      rootDocId,
      notebookId,
      title,
      selectedText,
      surroundingMarkdown: fullMd.slice(0, 16000),
      assetImages: mergedImages,
      pdfAsset: options.pdfAsset ?? live.pdfAsset ?? node?.sourceAnchor?.pdfAsset ?? null,
      pdfPage: options.pdfPage ?? node?.sourceAnchor?.pdfPage ?? null,
      userQuestion: options.userQuestion?.trim() || defaultQuestion,
      capturedAt: nowMs,
    };

    this.activeAnchor = anchor;
    await this.saveAnchor();
    return anchor;
  }

  public async refreshExplanations(): Promise<AiExplanationRecord[]> {
    const raw = await this.api.getFileText(EXPLANATIONS_FILE).catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { explanations?: AiExplanationRecord[] } | AiExplanationRecord[];
        this.explanations = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.explanations)
            ? parsed.explanations
            : [];
      } catch {
        // keep current
      }
    }
    return this.explanations;
  }

  public getExplanationsForNode(blockId: string, rootDocId?: string | null): AiExplanationRecord[] {
    const node = this.state.nodes[blockId];
    const targetRoot = rootDocId ?? node?.rootDocId ?? blockId;
    return this.explanations
      .filter(
        (e) =>
          e.sourceBlockId === blockId ||
          e.rootDocId === targetRoot ||
          e.sourceBlockId === targetRoot,
      )
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  public async saveManualAiExplanation(input: {
    sourceBlockId: string;
    title?: string;
    explanationMd: string;
    pdfAsset?: string | null;
    pdfPage?: number | null;
    userQuestion?: string;
    appendToSiYuanDoc?: boolean;
  }): Promise<AiExplanationRecord> {
    await this.load();
    await this.refreshExplanations();
    const cleanMd = input.explanationMd.trim();
    if (!cleanMd) throw new Error('讲解内容不能为空');

    const blk = await this.api.getBlockById(input.sourceBlockId).catch(() => null);
    const node = this.state.nodes[input.sourceBlockId];
    const rootDocId = blk?.root_id ?? node?.rootDocId ?? input.sourceBlockId;
    const title = input.title?.trim() || node?.title || blk?.hpath?.split('/').pop() || 'AI 深度精讲';

    let siyuanBlockId: string | null = null;
    if (input.appendToSiYuanDoc !== false && blk) {
      const pageHint = input.pdfPage ? `（p.${input.pdfPage}）` : '';
      const appendMd = [`> **🤖 AI 深度精讲：${title}${pageHint}**`, '', cleanMd].join('\n');
      try {
        siyuanBlockId = await this.api.appendChildBlock(rootDocId, appendMd);
        if (siyuanBlockId) {
          await this.api.setBlockAttrs(siyuanBlockId, { 'custom-mf-ai-note': '1' }).catch(() => {});
        }
      } catch {
        // Still persist in explanations.json
      }
    }

    const record: AiExplanationRecord = {
      id: makeId('exp'),
      sourceBlockId: input.sourceBlockId,
      rootDocId,
      title,
      pdfAsset: input.pdfAsset ?? node?.sourceAnchor?.pdfAsset ?? null,
      pdfPage: input.pdfPage ?? node?.sourceAnchor?.pdfPage ?? null,
      userQuestion: input.userQuestion?.trim() || undefined,
      explanationMd: cleanMd,
      siyuanBlockId,
      createdAt: Date.now(),
    };

    this.explanations.unshift(record);
    if (this.explanations.length > 200) this.explanations = this.explanations.slice(0, 200);
    await this.saveExplanations();
    return record;
  }

  public async deleteAiExplanation(id: string): Promise<void> {
    await this.load();
    await this.refreshExplanations();
    this.explanations = this.explanations.filter((e) => e.id !== id);
    await this.saveExplanations();
  }

  public async refreshDrafts(): Promise<DraftCardRecord[]> {
    const raw = await this.api.getFileText(DRAFTS_FILE).catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { drafts?: DraftCardRecord[] } | DraftCardRecord[];
        this.drafts = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.drafts) ? parsed.drafts : [];
      } catch {
        // keep current
      }
    }
    return this.drafts.filter((d) => d.status === 'pending');
  }

  public async approveDraft(
    draftId: string,
    edits?: { title?: string; frontMd?: string; backMd?: string; priority?: PushQueuePriority },
    nowMs = Date.now(),
  ): Promise<IrNodeRecord> {
    await this.load();
    await this.refreshDrafts();
    const draft = this.drafts.find((d) => d.id === draftId && d.status === 'pending');
    if (!draft) throw new Error(`待审草稿 ${draftId} 不存在或已处理`);

    const node = await this.createClozeCard(
      draft.sourceBlockId || draft.parentDocId,
      {
        title: edits?.title ?? draft.title,
        clozeKind: draft.clozeKind,
        frontMd: edits?.frontMd ?? draft.frontMd,
        backMd: edits?.backMd ?? draft.backMd,
        formulaCloze: draft.formulaCloze ?? null,
        imageCloze: draft.imageCloze ?? null,
        priority: edits?.priority ?? draft.priority,
      },
      nowMs,
    );

    draft.status = 'approved';
    draft.approvedBlockId = node.blockId;
    await this.saveDrafts();
    return node;
  }

  public async discardDraft(draftId: string): Promise<void> {
    await this.refreshDrafts();
    const draft = this.drafts.find((d) => d.id === draftId);
    if (!draft) return;
    draft.status = 'discarded';
    await this.saveDrafts();
  }

  // ==================== Exam Goals, Timed Mock Exams & Smart Time-Budget Triage ====================

  public previewSmartTimeTriage(budgetMinutes?: number, nowMs = Date.now()): SmartTriageResult {
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    let processedReadingToday = 0;
    let processedFsrsToday = 0;
    for (const ev of this.state.activityEvents) {
      if (ev.studyDayKey !== todayKey) continue;
      if (ev.type === 'advance_reading') processedReadingToday += 1;
      if (ev.type === 'review_item') processedFsrsToday += 1;
    }
    return computeSmartTriagePlan(Object.values(this.state.nodes), nowMs, {
      budgetMinutes: budgetMinutes ?? this.state.rules.dailyTimeBudgetMinutes ?? 45,
      rules: this.state.rules,
      examGoals: Object.values(this.state.examGoals),
      dives: Object.values(this.state.dives),
      inactiveRootIds: new Set(this.state.inactiveRootIds),
      processedReadingToday,
      processedFsrsToday,
    });
  }

  public async applySmartTimeTriage(budgetMinutes?: number, nowMs = Date.now()): Promise<SmartTriageResult> {
    await this.load();
    const plan = this.previewSmartTimeTriage(budgetMinutes, nowMs);
    if (plan.deferredChanges.length > 0) {
      const undoRecords: Array<{ blockId: string; previousPostponeUntil: number | null }> = [];
      for (const c of plan.deferredChanges) {
        const node = this.state.nodes[c.blockId];
        if (!node) continue;
        undoRecords.push({ blockId: c.blockId, previousPostponeUntil: node.postponeUntil });
        node.postponeUntil = c.newPostponeUntil;
      }
      this.state.lastPostponeUndo = { appliedAt: nowMs, changes: undoRecords };
      await this.saveState();
    }
    return plan;
  }

  public async createExamGoal(
    input: {
      name: string;
      description?: string;
      examDateMs: number;
      sourceIds: string[];
      targetPriority?: PushQueuePriority;
      targetRetention?: number;
      dailyMinutesBudget?: number;
      bufferDaysBeforeExam?: number;
      applyDeadlineScheduleNow?: boolean;
    },
    nowMs = Date.now(),
  ): Promise<ExamGoal> {
    await this.load();
    const name = input.name.trim();
    if (!name) throw new Error('考试目标名称不能为空');
    const goal: ExamGoal = {
      id: makeId('exam'),
      name,
      description: input.description?.trim() ?? '',
      examDateMs: input.examDateMs,
      targetPriority: normalizePriority(input.targetPriority ?? 1),
      targetRetention: Math.max(0.8, Math.min(0.97, input.targetRetention ?? 0.94)),
      sourceIds: [...new Set(input.sourceIds.filter(Boolean))],
      dailyMinutesBudget: Math.max(10, Math.min(360, Math.round(input.dailyMinutesBudget ?? 45))),
      bufferDaysBeforeExam: Math.max(0, Math.min(7, Math.round(input.bufferDaysBeforeExam ?? 2))),
      createdAt: nowMs,
      updatedAt: nowMs,
      mockSessions: [],
    };
    this.state.examGoals[goal.id] = goal;
    await this.saveState();
    if (input.applyDeadlineScheduleNow !== false && goal.sourceIds.length > 0) {
      await this.applyExamDeadlinePlan(goal.id, nowMs);
    }
    return goal;
  }

  public async updateExamGoal(
    goalId: string,
    patch: Partial<Omit<ExamGoal, 'id' | 'createdAt' | 'mockSessions'>>,
    nowMs = Date.now(),
  ): Promise<ExamGoal> {
    await this.load();
    const goal = this.state.examGoals[goalId];
    if (!goal) throw new Error(`考试目标 ${goalId} 不存在`);
    Object.assign(goal, {
      ...patch,
      ...(patch.sourceIds ? { sourceIds: [...new Set(patch.sourceIds.filter(Boolean))] } : {}),
      ...(patch.targetPriority !== undefined ? { targetPriority: normalizePriority(patch.targetPriority) } : {}),
      updatedAt: nowMs,
    });
    await this.saveState();
    return goal;
  }

  public async deleteExamGoal(goalId: string): Promise<void> {
    await this.load();
    delete this.state.examGoals[goalId];
    await this.saveState();
  }

  public getExamGoalReports(nowMs = Date.now()): ExamGoalProgressReport[] {
    const allNodes = Object.values(this.state.nodes);
    const dives = Object.values(this.state.dives);
    return Object.values(this.state.examGoals)
      .map((goal) => evaluateExamGoalProgress(goal, allNodes, dives, nowMs, this.state.rules))
      .sort((a, b) => a.goal.examDateMs - b.goal.examDateMs);
  }

  public async applyExamDeadlinePlan(goalId: string, nowMs = Date.now()): Promise<ExamDeadlinePlan> {
    await this.load();
    const goal = this.state.examGoals[goalId];
    if (!goal) throw new Error(`考试目标 ${goalId} 不存在`);
    const plan = buildExamDeadlineSchedulePlan(
      goal,
      Object.values(this.state.nodes),
      Object.values(this.state.dives),
      nowMs,
    );
    for (const u of plan.updates) {
      const node = this.state.nodes[u.blockId];
      if (!node) continue;
      node.explicitPriority = u.newPriority;
      node.effectivePriority = u.newPriority;
      node.dueAt = u.newDueAt;
      node.postponeUntil = null;
    }
    await this.saveState();
    return plan;
  }

  public selectExamMockQuestions(
    goalId: string,
    options: { questionCount?: number; strategy?: MockExamStrategy; includeReadingPrompts?: boolean; nowMs?: number } = {},
  ): IrNodeRecord[] {
    const goal = this.state.examGoals[goalId];
    if (!goal) throw new Error(`考试目标 ${goalId} 不存在`);
    return selectMockExamQuestions(
      goal,
      Object.values(this.state.nodes),
      Object.values(this.state.dives),
      options.nowMs ?? Date.now(),
      {
        questionCount: options.questionCount,
        strategy: options.strategy,
        includeReadingPrompts: options.includeReadingPrompts,
        rules: this.state.rules,
      },
    );
  }

  public async recordMockExamSession(
    goalId: string,
    input: {
      startedAt: number;
      finishedAt: number;
      durationLimitSec: number;
      answers: MockExamAnswerRecord[];
      syncToFsrs?: boolean;
    },
  ): Promise<MockExamSessionRecord> {
    await this.load();
    const goal = this.state.examGoals[goalId];
    if (!goal) throw new Error(`考试目标 ${goalId} 不存在`);

    const totalQuestions = input.answers.length;
    const correctCount = input.answers.filter((a) => a.rating >= 3).length;
    const scorePct = totalQuestions > 0 ? Math.round((correctCount / totalQuestions) * 100) : 0;
    const weakBlockIds = input.answers.filter((a) => a.rating <= 2).map((a) => a.blockId);
    const elapsedSec = Math.max(1, Math.round((input.finishedAt - input.startedAt) / 1000));
    const syncToFsrs = input.syncToFsrs !== false;

    const session: MockExamSessionRecord = {
      id: makeId('mock'),
      goalId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationLimitSec: input.durationLimitSec,
      elapsedSec,
      totalQuestions,
      correctCount,
      scorePct,
      weakBlockIds,
      syncedToFsrs: syncToFsrs,
      answers: input.answers,
    };

    goal.mockSessions.push(session);
    if (goal.mockSessions.length > 50) goal.mockSessions = goal.mockSessions.slice(-50);

    if (syncToFsrs) {
      for (const ans of input.answers) {
        const node = this.state.nodes[ans.blockId];
        if (!node) continue;
        if (node.kind === 'item' || node.kind === 'exercise') {
          // Use the exam goal's elevated target retention so exam cards stay sharp!
          const res = rateFsrsSnapshot(
            node.fsrs,
            ans.rating,
            input.finishedAt,
            goal.targetRetention,
            this.state.rules.fsrsCustomWeights,
          );
          const stateBefore = node.fsrs?.state ?? 0;
          node.fsrs = res.card;
          node.dueAt = res.dueAt;
          node.postponeUntil = null;
          node.intervalMs = res.intervalMs;
          node.reps = res.card.reps;
          node.lapses = res.card.lapses;
          node.lastHandledAt = input.finishedAt;

          const dayKey = computeStudyDayKey(input.finishedAt, this.state.rules.studyTz, this.state.rules.cutoffHour);
          this.state.reviewLogs.push({
            id: makeId('rev'),
            blockId: node.blockId,
            studyDayKey: dayKey,
            reviewedAt: input.finishedAt,
            rating: ans.rating,
            stateBefore,
            scheduledDaysAfter: res.card.scheduled_days,
          });
          if (ans.rating <= 2 && !this.state.sessionFailedBlockIds.includes(node.blockId)) {
            this.state.sessionFailedBlockIds.push(node.blockId);
          } else if (ans.rating >= 3) {
            this.state.sessionFailedBlockIds = this.state.sessionFailedBlockIds.filter((id) => id !== node.blockId);
          }
        } else if (ans.rating <= 2) {
          // Weak reading topic/excerpt gets pulled right back to today for re-reading!
          node.dueAt = input.finishedAt;
          node.postponeUntil = null;
          node.effectivePriority = Math.min(node.effectivePriority, goal.targetPriority) as PushQueuePriority;
        }
      }
      if (this.state.reviewLogs.length > 5000) {
        this.state.reviewLogs = this.state.reviewLogs.slice(-5000);
      }
    }

    // Award focus & testing study score on Luogu heatmap
    const score = Math.max(5, Math.min(30, totalQuestions * 2));
    this.recordActivity('focus_chunk', null, score, input.finishedAt);
    await this.saveState();
    return session;
  }

  // ==================== Queue, Heatmap & Focus ====================

  public getUnifiedFlow(
    options: {
      mode?: ReviewSessionMode;
      diveId?: string | null;
      examGoalId?: string | null;
      timeBudgetMinutes?: number | null;
      nowMs?: number;
    } = {},
  ): ComposedUnifiedQueue {
    const nowMs = options.nowMs ?? Date.now();
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    let processedReadingToday = 0;
    let processedFsrsToday = 0;
    for (const ev of this.state.activityEvents) {
      if (ev.studyDayKey !== todayKey) continue;
      if (ev.type === 'advance_reading') processedReadingToday += 1;
      if (ev.type === 'review_item') processedFsrsToday += 1;
    }

    const allNodes = Object.values(this.state.nodes);
    const allDives = Object.values(this.state.dives);
    const examBoosts = buildActiveExamPriorityBoosts(
      Object.values(this.state.examGoals),
      allNodes,
      allDives,
      nowMs,
    );

    let scopeIds: Set<string> | null = null;
    if (options.examGoalId && this.state.examGoals[options.examGoalId]) {
      const matched = resolveExamGoalNodes(this.state.examGoals[options.examGoalId]!, allNodes, allDives);
      scopeIds = new Set(matched.map((n) => n.blockId));
      // Add sentinel so an empty exam goal isolates cleanly instead of falling back to global library
      if (scopeIds.size === 0) scopeIds.add('__empty_exam_scope__');
    } else if (options.diveId && this.state.dives[options.diveId]) {
      scopeIds = new Set(this.state.dives[options.diveId]!.sourceIds);
    }

    const effectiveRules = this.getEffectiveRulesForToday(nowMs);
    const composed = composeUnifiedFlowQueue({
      nodes: allNodes,
      nowMs,
      mode: options.mode ?? 'recommended',
      rules: effectiveRules,
      processedReadingToday,
      processedFsrsToday,
      diveSourceIds: scopeIds,
      inactiveRootIds: new Set(this.state.inactiveRootIds),
      examPriorityBoosts: examBoosts,
      timeBudgetMinutes: options.timeBudgetMinutes ?? null,
    });

    composed.stats.draftsCount = this.drafts.filter((d) => d.status === 'pending').length;
    return composed;
  }

  public getHeatmap(numDays = 98, nowMs = Date.now()): HeatmapSummary {
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    return buildHeatmapSummary({
      events: this.state.activityEvents,
      todayKey,
      numDays,
      dailyTarget: this.state.rules.dailyStreakTarget,
    });
  }

  public async recordFocusChunk(durationSec: number, blockId?: string | null, nowMs = Date.now()): Promise<number> {
    await this.load();
    const score = Math.max(1, Math.round((durationSec / 300) * 5));
    this.recordActivity('focus_chunk', blockId ?? null, score, nowMs);
    await this.saveState();
    return score;
  }

  public async updateRules(patch: Partial<UnifiedFlowRules>): Promise<UnifiedFlowRules> {
    await this.load();
    this.state.rules = { ...this.state.rules, ...patch };
    await this.saveState();
    return this.state.rules;
  }

  public async updateAutomation(patch: Partial<AutomationConfig>): Promise<AutomationConfig> {
    await this.load();
    this.state.automation = {
      ...this.state.automation,
      ...patch,
      watchedNotebookIds:
        patch.watchedNotebookIds !== undefined
          ? [...new Set(patch.watchedNotebookIds.filter(Boolean))]
          : this.state.automation.watchedNotebookIds,
      watchedRootDocIds:
        patch.watchedRootDocIds !== undefined
          ? [...new Set(patch.watchedRootDocIds.filter(Boolean))]
          : this.state.automation.watchedRootDocIds,
    };
    await this.saveState();
    return this.state.automation;
  }

  /**
   * One-click textbook auto-import:
   * Creates root book doc + SiYuan sub-documents per chapter/section with opening-page summaries
   * & PDF jump links, enrolls all sections with gradient priorities & staggered due dates,
   * automatically creates a Dive focus collection, and optionally watches the book for auto-enroll.
   */
  public async autoImportPdfBook(input: {
    notebookId: string;
    pdfAssetPath?: string | null;
    sectionPdfAssetPaths?: Record<number, string>;
    plan: PdfChapterPlan;
    selectedSectionIndices?: number[];
    createDive?: boolean;
    watchBook?: boolean;
    /** Default true: read book linearly front-to-back (finish chapter -> unlock next, repeat only notes & cards!) */
    sequentialMode?: boolean;
    nowMs?: number;
    onProgress?: (done: number, total: number, title: string) => void;
  }): Promise<{
    rootDocId: string;
    createdSectionDocIds: string[];
    diveId: string | null;
  }> {
    await this.load();
    const nowMs = input.nowMs ?? Date.now();
    const chosenIndices = input.selectedSectionIndices
      ? new Set(input.selectedSectionIndices)
      : null;
    const sections: PlannedPdfSection[] = input.plan.sections.filter((s) =>
      chosenIndices ? chosenIndices.has(s.index) : true,
    );
    if (sections.length === 0) {
      throw new Error('请至少保留一个章节用于导入');
    }

    const splitCount = sections.filter((s) => Boolean(input.sectionPdfAssetPaths?.[s.index])).length;
    const safeBookPath = input.plan.bookTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'PDF教材';
    const rootMdLines = [
      `# ${input.plan.bookTitle}`,
      '',
    ];
    if (input.pdfAssetPath) {
      rootMdLines.push(`> 完整原书 PDF：[打开完整 PDF（共 ${input.plan.totalPages} 页）](${input.pdfAssetPath})`);
    }
    if (splitCount > 0) {
      rootMdLines.push(`> 物理切分：已自动切分为 **${splitCount} 个独立章节小 PDF**（每章单独打开秒开、跨端同步更轻快）`);
    }
    rootMdLines.push(
      `> 拆分模式：${input.plan.strategy === 'outline' ? '自动解析 PDF 目录' : '自动分页切片'} · 共 ${sections.length} 个渐进学习小节`,
      '',
      '## 章节学习排程总览',
      '',
      ...sections.map((s, idx) => {
        const sp = input.sectionPdfAssetPaths?.[s.index];
        const pdfLink = sp ? ` · [独立 PDF](${sp})` : '';
        return `${idx + 1}. **${s.title}**（p.${s.pageStart}–${s.pageEnd} · P${s.priority} · ${s.staggerOffsetDays === 0 ? '今日开始' : `+${s.staggerOffsetDays}天后推送`}${pdfLink}）`;
      }),
    );

    const rootDocId = await this.api.createDocWithMd(input.notebookId, `/${safeBookPath}`, rootMdLines.join('\n'));
    const createdSectionDocIds: string[] = [];

    for (let i = 0; i < sections.length; i++) {
      const s = sections[i]!;
      input.onProgress?.(i + 1, sections.length, s.title);
      const splitPdfAssetPath = input.sectionPdfAssetPaths?.[s.index] ?? null;
      const safeSecName = `${String(i + 1).padStart(2, '0')}_${s.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 56)}`;
      const secMd = renderPdfSectionDocumentMarkdown({
        bookTitle: input.plan.bookTitle,
        pdfAssetPath: input.pdfAssetPath ?? null,
        splitPdfAssetPath,
        section: s,
      });
      const secDocId = await this.api.createDocWithMd(
        input.notebookId,
        `/${safeBookPath}/${safeSecName}`,
        secMd,
      );
      createdSectionDocIds.push(secDocId);

      const pathNodeIds = [input.notebookId, rootDocId, secDocId];
      const node: IrNodeRecord = {
        blockId: secDocId,
        rootDocId: secDocId,
        notebookId: input.notebookId,
        parentBlockId: rootDocId,
        pathNodeIds,
        title: `${input.plan.bookTitle} · ${s.title}`,
        kind: 'topic',
        lifecycle: 'active',
        explicitPriority: s.priority,
        effectivePriority: s.priority,
        createdAt: nowMs,
        dueAt:
          input.sequentialMode === false
            ? s.dueAt + i * 1000
            : (i === 0 ? nowMs : Math.max(s.dueAt, nowMs + i * 86_400_000)) + i * 1000,
        postponeUntil: null,
        intervalMs: this.state.rules.readingInitialIntervalMs,
        reps: 0,
        lapses: 0,
        lastHandledAt: null,
        readingScrollRatio: 0,
        sequenceOrder: i + 1,
        readingMode: input.sequentialMode === false ? 'incremental' : 'sequential',
        frontMd: s.leadSummary || undefined,
        sourceAnchor: {
          notebookId: input.notebookId,
          docId: secDocId,
          blockId: secDocId,
          pdfAsset: splitPdfAssetPath ?? input.pdfAssetPath ?? null,
          pdfPage: splitPdfAssetPath ? 1 : s.pageStart,
        },
      };

      this.state.nodes[secDocId] = node;
      await this.syncBlockAttrs(node);
    }

    let diveId: string | null = null;
    if (input.createDive !== false) {
      const dive = await this.createDive(
        input.plan.bookTitle,
        [rootDocId, ...createdSectionDocIds],
        `自动拆分自《${input.plan.bookTitle}》（共 ${sections.length} 节${splitCount > 0 ? `，含 ${splitCount} 个独立章节 PDF` : ''}）`,
        nowMs,
      );
      diveId = dive.id;
    }

    if (input.watchBook !== false) {
      if (!this.state.automation.watchedRootDocIds.includes(rootDocId)) {
        this.state.automation.watchedRootDocIds.push(rootDocId);
      }
    }

    await this.saveState();
    return { rootDocId, createdSectionDocIds, diveId };
  }

  /**
   * Automated background sweep:
   * 1) Auto-enrolls new SiYuan documents & quote/image blocks created inside watched notebooks / watched books.
   * 2) Automatically triggers Gentle Postpone once per 04:00 study day when low-priority overdue backlog
   *    exceeds automation.autoPostponeThreshold (protecting P0..P2 and short-term steps; undoable in 1 click).
   */
  public async runAutomationSweep(nowMs = Date.now()): Promise<{
    autoEnrolledIds: string[];
    autoPostponedCount: number;
  }> {
    await this.load();
    const auto = this.state.automation;
    const autoEnrolledIds: string[] = [];

    // 0. Silently purge orphaned nodes whose underlying SiYuan doc/block was deleted by the user
    await this.cleanupOrphanNodes({ graceMs: 30_000 }).catch(() => []);

    // 1. Auto-enroll new docs inside watched notebooks
    for (const nbId of auto.watchedNotebookIds) {
      const safeNb = nbId.replace(/'/g, "''");
      const rows = await this.api
        .querySql(
          `SELECT id, parent_id, root_id, box, path, hpath, type, content, markdown FROM blocks WHERE box = '${safeNb}' AND type = 'd' ORDER BY created DESC LIMIT 120`,
        )
        .catch(() => []);
      for (const blk of rows) {
        if (this.state.nodes[blk.id]) continue; // Already tracked or dismissed
        const pathNodeIds = buildPathIds(blk.box, blk.path, blk.root_id, blk.id);
        const effPrio = this.resolvePriorityForPath(null, pathNodeIds);
        const finalPrio = effPrio === this.state.rules.defaultPriority ? auto.autoEnrollDefaultPriority : effPrio;
        const node: IrNodeRecord = {
          blockId: blk.id,
          rootDocId: blk.root_id,
          notebookId: blk.box,
          parentBlockId: blk.parent_id || null,
          pathNodeIds,
          title: blk.content?.trim() || blk.hpath.split('/').pop() || blk.id,
          kind: 'topic',
          lifecycle: 'active',
          explicitPriority: null,
          effectivePriority: finalPrio,
          createdAt: nowMs,
          dueAt: nowMs,
          postponeUntil: null,
          intervalMs: this.state.rules.readingInitialIntervalMs,
          reps: 0,
          lapses: 0,
          lastHandledAt: null,
          sourceAnchor: { notebookId: blk.box, docId: blk.root_id, blockId: blk.id },
        };
        this.state.nodes[blk.id] = node;
        await this.syncBlockAttrs(node);
        autoEnrolledIds.push(blk.id);
      }
    }

    // 2. Auto-enroll new child documents created under watched book root docs
    for (const rootId of auto.watchedRootDocIds) {
      const safeRoot = rootId.replace(/'/g, "''");
      const rows = await this.api
        .querySql(
          `SELECT id, parent_id, root_id, box, path, hpath, type, content, markdown FROM blocks WHERE path LIKE '%/${safeRoot}/%' AND type = 'd' ORDER BY created ASC LIMIT 500`,
        )
        .catch(() => []);
      const existingSiblings = Object.values(this.state.nodes).filter((n) => n.parentBlockId === rootId);
      let maxSiblingDue = existingSiblings.reduce((mx, s) => Math.max(mx, s.dueAt ?? 0), 0);

      for (const blk of rows) {
        if (this.state.nodes[blk.id]) continue;
        const pathNodeIds = buildPathIds(blk.box, blk.path, blk.root_id, blk.id);
        const title = blk.content?.trim() || blk.hpath.split('/').pop() || blk.id;
        const seq = resolveNodeSequenceOrder({ title });
        // If this book already has staggered future chapters, place newly discovered chapters AFTER
        // the existing sequence rather than jumping ahead of Chapter 1 into today #1!
        let initialDue = nowMs;
        if (maxSiblingDue > nowMs + 86_400_000) {
          maxSiblingDue += 86_400_000;
          initialDue = maxSiblingDue;
        }
        const node: IrNodeRecord = {
          blockId: blk.id,
          rootDocId: blk.root_id,
          notebookId: blk.box,
          parentBlockId: rootId,
          pathNodeIds,
          title,
          kind: 'excerpt',
          lifecycle: 'active',
          explicitPriority: null,
          effectivePriority: this.resolvePriorityForPath(auto.autoEnrollDefaultPriority, pathNodeIds),
          createdAt: nowMs,
          dueAt: initialDue,
          postponeUntil: null,
          intervalMs: this.state.rules.readingInitialIntervalMs,
          reps: 0,
          lapses: 0,
          lastHandledAt: null,
          ...(seq !== null ? { sequenceOrder: seq } : {}),
          sourceAnchor: { notebookId: blk.box, docId: blk.root_id, blockId: blk.id },
        };
        this.state.nodes[blk.id] = node;
        await this.syncBlockAttrs(node);
        autoEnrolledIds.push(blk.id);
      }
    }

    // 3. Daily automatic Gentle Postpone if low-priority overdue backlog >= threshold
    let autoPostponedCount = 0;
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    if (auto.autoPostponeEnabled && auto.lastAutoPostponeDayKey !== todayKey) {
      const plan = this.previewGentlePostpone(nowMs);
      if (plan.changes.length >= Math.max(1, auto.autoPostponeThreshold)) {
        const applied = await this.applyGentlePostpone(nowMs);
        autoPostponedCount = applied.appliedCount;
        this.state.automation.lastAutoPostponeDayKey = todayKey;
      }
    }

    if (autoEnrolledIds.length > 0 || autoPostponedCount > 0) {
      await this.saveState();
    }

    return { autoEnrolledIds, autoPostponedCount };
  }

  public async getLiveBlockContent(
    blockId: string,
  ): Promise<{ markdown: string; images: string[]; pdfAsset: string | null; hpath: string }> {
    const cached = this.state.nodes[blockId];
    const blk = await this.api.getBlockById(blockId);
    if (!blk) {
      const fallback = cached?.frontMd ?? '';
      return {
        markdown: fallback,
        images: extractAssetImagesFromMarkdown(fallback),
        pdfAsset: cached?.sourceAnchor?.pdfAsset ?? extractPdfAssetFromMarkdown(fallback),
        hpath: cached?.title ?? blockId,
      };
    }

    let md = stripKramdownIal(blk.markdown || blk.content || '');
    if (blk.type === 'd') {
      const exported = await this.api.exportDocMarkdown(blk.id);
      if (exported && exported.content.trim().length > md.length) {
        md = stripKramdownIal(exported.content);
      }
    }

    return {
      markdown: md,
      images: extractAssetImagesFromMarkdown(md),
      pdfAsset: cached?.sourceAnchor?.pdfAsset ?? extractPdfAssetFromMarkdown(md),
      hpath: blk.hpath || blk.content?.slice(0, 40) || blockId,
    };
  }
}
