import {
  buildGentlePostponePlan,
  buildHeatmapSummary,
  composeUnifiedFlowQueue,
  computeStudyDayKey,
  createInitialFsrsSnapshot,
  DEFAULT_ACTIVITY_SCORES,
  DEFAULT_UNIFIED_FLOW_RULES,
  normalizePriority,
  rateFsrsSnapshot,
  resolveInheritedPriority,
  scheduleReadingAdvance,
  type ActivityEvent,
  type ActivityEventType,
  type ClozeKind,
  type ComposedUnifiedQueue,
  type DiveCollection,
  type DraftCardRecord,
  type FormulaClozeSpec,
  type FsrsRatingValue,
  type GentlePostponePlan,
  type HeatmapSummary,
  type ImageClozeSpec,
  type IrNodeRecord,
  type NodeKind,
  type PostponeChange,
  type PushQueuePriority,
  type ReadingAnchorPayload,
  type ReviewSessionMode,
  type UnifiedFlowRules,
} from '@memoflow-siyuan/core';
import {
  extractAssetImagesFromMarkdown,
  extractPdfAssetFromMarkdown,
  SiYuanKernelClient,
  stripKramdownIal,
} from './siyuan-api.js';

export const PETAL_BASE = '/data/storage/petal/memoflow-siyuan';
export const STATE_FILE = `${PETAL_BASE}/state.json`;
export const ACTIVE_ANCHOR_FILE = `${PETAL_BASE}/active-anchor.json`;
export const DRAFTS_FILE = `${PETAL_BASE}/drafts.json`;

export interface PersistedMemoFlowState {
  version: 1;
  rules: UnifiedFlowRules;
  nodes: Record<string, IrNodeRecord>;
  dives: Record<string, DiveCollection>;
  inactiveRootIds: string[];
  activityEvents: ActivityEvent[];
  lastPostponeUndo: {
    appliedAt: number;
    changes: Array<{ blockId: string; previousPostponeUntil: number | null }>;
  } | null;
}

export function createEmptyState(): PersistedMemoFlowState {
  return {
    version: 1,
    rules: { ...DEFAULT_UNIFIED_FLOW_RULES },
    nodes: {},
    dives: {},
    inactiveRootIds: [],
    activityEvents: [],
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
  public activeAnchor: ReadingAnchorPayload | null = null;
  private loaded = false;

  constructor(public readonly api: SiYuanKernelClient) {}

  public async load(force = false): Promise<void> {
    if (this.loaded && !force) return;
    const [rawState, rawDrafts, rawAnchor] = await Promise.all([
      this.api.getFileText(STATE_FILE).catch(() => null),
      this.api.getFileText(DRAFTS_FILE).catch(() => null),
      this.api.getFileText(ACTIVE_ANCHOR_FILE).catch(() => null),
    ]);

    if (rawState) {
      try {
        const parsed = JSON.parse(rawState) as Partial<PersistedMemoFlowState>;
        this.state = {
          ...createEmptyState(),
          ...parsed,
          rules: { ...DEFAULT_UNIFIED_FLOW_RULES, ...(parsed.rules ?? {}) },
          nodes: parsed.nodes ?? {},
          dives: parsed.dives ?? {},
          inactiveRootIds: Array.isArray(parsed.inactiveRootIds) ? parsed.inactiveRootIds : [],
          activityEvents: Array.isArray(parsed.activityEvents) ? parsed.activityEvents : [],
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
    this.loaded = true;
  }

  public async saveState(): Promise<void> {
    await this.api.putFileText(STATE_FILE, JSON.stringify(this.state, null, 2));
  }

  public async saveDrafts(): Promise<void> {
    await this.api.putFileText(DRAFTS_FILE, JSON.stringify({ drafts: this.drafts }, null, 2));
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
    this.recordActivity('cloze_create', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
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
    const res = rateFsrsSnapshot(node.fsrs, rating, nowMs);
    node.fsrs = res.card;
    node.dueAt = res.dueAt;
    node.postponeUntil = null;
    node.intervalMs = res.intervalMs;
    node.reps = res.card.reps;
    node.lapses = res.card.lapses;
    node.lastHandledAt = nowMs;

    this.recordActivity('review_item', node.blockId, undefined, nowMs);
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
  }

  public async dismissNode(blockId: string): Promise<IrNodeRecord> {
    await this.load();
    const node = this.state.nodes[blockId];
    if (!node) throw new Error(`节点 ${blockId} 不存在`);
    node.lifecycle = 'dismissed';
    await Promise.all([this.saveState(), this.syncBlockAttrs(node)]);
    return node;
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
    return buildGentlePostponePlan(Object.values(this.state.nodes), nowMs);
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

  // ==================== Queue, Heatmap & Focus ====================

  public getUnifiedFlow(options: { mode?: ReviewSessionMode; diveId?: string | null; nowMs?: number } = {}): ComposedUnifiedQueue {
    const nowMs = options.nowMs ?? Date.now();
    const todayKey = computeStudyDayKey(nowMs, this.state.rules.studyTz, this.state.rules.cutoffHour);
    let processedReadingToday = 0;
    let processedFsrsToday = 0;
    for (const ev of this.state.activityEvents) {
      if (ev.studyDayKey !== todayKey) continue;
      if (ev.type === 'advance_reading') processedReadingToday += 1;
      if (ev.type === 'review_item') processedFsrsToday += 1;
    }

    const dive = options.diveId ? this.state.dives[options.diveId] : null;
    const diveSourceIds = dive ? new Set(dive.sourceIds) : null;

    const composed = composeUnifiedFlowQueue({
      nodes: Object.values(this.state.nodes),
      nowMs,
      mode: options.mode ?? 'recommended',
      rules: this.state.rules,
      processedReadingToday,
      processedFsrsToday,
      diveSourceIds,
      inactiveRootIds: new Set(this.state.inactiveRootIds),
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

  public async getLiveBlockContent(blockId: string): Promise<{ markdown: string; images: string[]; hpath: string }> {
    const blk = await this.api.getBlockById(blockId);
    if (!blk) {
      const cached = this.state.nodes[blockId];
      const fallback = cached?.frontMd ?? '';
      return { markdown: fallback, images: extractAssetImagesFromMarkdown(fallback), hpath: cached?.title ?? blockId };
    }
    const md = stripKramdownIal(blk.markdown || blk.content || '');
    return {
      markdown: md,
      images: extractAssetImagesFromMarkdown(md),
      hpath: blk.hpath || blk.content?.slice(0, 40) || blockId,
    };
  }
}
