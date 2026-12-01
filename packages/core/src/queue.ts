import {
  disperseMaterialsHierarchically,
  sortByPriorityAndOverduePressure,
  type DispersionCandidate,
} from './dispersion.js';
import { isLeechNode, isShortTermLearningCard } from './fsrs.js';
import { buildQueueMixCycle, isAbsolutePriority } from './priority.js';
import { isBranchInactive } from './reading.js';
import {
  DEFAULT_UNIFIED_FLOW_RULES,
  type IrNodeRecord,
  type PushQueuePriority,
  type PushQueueStream,
  type ReviewSessionMode,
  type UnifiedFlowRules,
} from './types.js';

function estimateItemSec(node: Pick<IrNodeRecord, 'kind' | 'frontMd'>): number {
  if (node.kind === 'item') return 25;
  if (node.kind === 'exercise') return 90;
  const chars = node.frontMd?.length ?? (node.kind === 'excerpt' ? 200 : 600);
  return node.kind === 'excerpt'
    ? Math.max(45, Math.min(240, Math.round(chars / 8)))
    : Math.max(90, Math.min(360, Math.round(chars / 8)));
}

export interface ExamPriorityBoostInfo {
  priority: PushQueuePriority;
  goalId: string;
  goalName: string;
  daysLeft: number;
}

export interface ComposeUnifiedQueueInput {
  nodes: ReadonlyArray<IrNodeRecord>;
  nowMs: number;
  mode?: ReviewSessionMode;
  rules?: Partial<UnifiedFlowRules>;
  processedReadingToday?: number;
  processedFsrsToday?: number;
  /** Optional Dive scope: only include materials whose path or id intersects these IDs */
  diveSourceIds?: ReadonlySet<string> | null;
  /** Optional root block/doc IDs whose entire subtrees are marked inactive */
  inactiveRootIds?: ReadonlySet<string>;
  /** Optional active Exam Goal priority boosts */
  examPriorityBoosts?: ReadonlyMap<string, ExamPriorityBoostInfo>;
  /** Optional session time cap in minutes (e.g. "I only have 20 min today") */
  timeBudgetMinutes?: number | null;
}

export interface UnifiedQueueEntry {
  blockId: string;
  stream: PushQueueStream;
  isAbsolutePriority: boolean;
  isShortTermStep: boolean;
  isLeech: boolean;
  overduePressure: number;
  effectiveDueAt: number;
  estimatedSec: number;
  examTag?: ExamPriorityBoostInfo;
  node: IrNodeRecord;
}

export interface ComposedUnifiedQueue {
  mode: ReviewSessionMode;
  isDiveScoped: boolean;
  queue: UnifiedQueueEntry[];
  estimatedMinutes: number;
  trimmedByTimeCount: number;
  waitingShortTermCount: number;
  nextShortTermDueAt: number | null;
  stats: {
    readingDue: number;
    fsrsDue: number;
    readingRemainingBudget: number;
    fsrsRemainingBudget: number;
    absolutePriorityDue: number;
    leechCount: number;
    draftsCount: number;
    lockedExercisesCount: number;
  };
}

export function getEffectiveDueAt(node: Pick<IrNodeRecord, 'dueAt' | 'postponeUntil'>): number | null {
  if (node.dueAt === null) return null;
  if (node.postponeUntil === null) return node.dueAt;
  return Math.max(node.dueAt, node.postponeUntil);
}

/**
 * Resolves a node's 1-based chapter/section order inside a sequential book
 * (explicit sequenceOrder first, falling back to leading "01_" / "12_" title prefixes).
 */
export function resolveNodeSequenceOrder(node: Pick<IrNodeRecord, 'sequenceOrder' | 'title'>): number | null {
  if (typeof node.sequenceOrder === 'number' && Number.isFinite(node.sequenceOrder)) {
    return node.sequenceOrder;
  }
  const m = node.title.match(/(?:^|·\s*)(\d{1,4})_/);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function matchesDiveScope(node: IrNodeRecord, diveSourceIds: ReadonlySet<string>): boolean {
  if (diveSourceIds.has(node.blockId)) return true;
  if (diveSourceIds.has(node.rootDocId)) return true;
  if (diveSourceIds.has(node.notebookId)) return true;
  for (const id of node.pathNodeIds) {
    if (diveSourceIds.has(id)) return true;
  }
  return false;
}

function isExerciseUnlocked(node: IrNodeRecord, allNodesMap: ReadonlyMap<string, IrNodeRecord>): boolean {
  if (node.kind !== 'exercise' || !node.prereqBlockIds || node.prereqBlockIds.length === 0) {
    return true;
  }
  for (const pid of node.prereqBlockIds) {
    const prereq = allNodesMap.get(pid);
    if (!prereq) continue; // deleted prerequisite does not permanently lock exercise
    if (prereq.lifecycle === 'active' && prereq.reps === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Foliole-grade Unified Push Queue assembler:
 * - Filters inactive branches & dismissed/draft nodes
 * - Supports optional Dive focus scope
 * - Separates absolute priority (0) items, short-term learning steps, reading stream, and FSRS stream
 * - Applies relative overdue pressure sorting + hierarchical dispersion within each stream
 * - Interleaves reading & FSRS using the configured mix cycle (default 1:5) under daily anti-crash budgets
 */
export function composeUnifiedFlowQueue(input: ComposeUnifiedQueueInput): ComposedUnifiedQueue {
  const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(input.rules ?? {}) };
  const mode: ReviewSessionMode = input.mode ?? 'recommended';
  const inactiveRoots = input.inactiveRootIds ?? new Set<string>();
  const diveScope = input.diveSourceIds && input.diveSourceIds.size > 0 ? input.diveSourceIds : null;

  const allNodesMap = new Map<string, IrNodeRecord>();
  for (const n of input.nodes) allNodesMap.set(n.blockId, n);

  let draftsCount = 0;
  let lockedExercisesCount = 0;
  let waitingShortTermCount = 0;
  let nextShortTermDueAt: number | null = null;

  type Wrapped = DispersionCandidate & {
    priority: PushQueuePriority;
    node: IrNodeRecord;
    stream: PushQueueStream;
    isShortTerm: boolean;
    effectiveDueAt: number;
    examTag?: ExamPriorityBoostInfo;
  };

  const readingDueRaw: Wrapped[] = [];
  const fsrsDueRaw: Wrapped[] = [];
  const shortTermDueNow: Wrapped[] = [];

  for (const node of input.nodes) {
    if (node.lifecycle === 'draft') {
      draftsCount += 1;
      continue;
    }
    if (node.lifecycle !== 'active') continue;
    if (isBranchInactive(node.pathNodeIds, inactiveRoots)) continue;
    if (diveScope && !matchesDiveScope(node, diveScope)) continue;

    if (!isExerciseUnlocked(node, allNodesMap)) {
      lockedExercisesCount += 1;
      continue;
    }

    const effDue = getEffectiveDueAt(node);
    const stream: PushQueueStream = node.kind === 'topic' || node.kind === 'excerpt' ? 'reading' : 'fsrs';
    const shortTerm = stream === 'fsrs' && isShortTermLearningCard(node.fsrs);

    if (effDue === null) continue;
    if (effDue > input.nowMs) {
      if (shortTerm && effDue - input.nowMs <= 12 * 60 * 60 * 1000) {
        waitingShortTermCount += 1;
        if (nextShortTermDueAt === null || effDue < nextShortTermDueAt) {
          nextShortTermDueAt = effDue;
        }
      }
      continue;
    }

    const examTag = input.examPriorityBoosts?.get(node.blockId);
    const boostedPriority = (
      examTag ? Math.min(node.effectivePriority, examTag.priority) : node.effectivePriority
    ) as PushQueuePriority;

    const wrapped: Wrapped = {
      id: node.blockId,
      dueAt: effDue,
      effectiveDueAt: effDue,
      intervalMs: node.intervalMs,
      priority: boostedPriority,
      pathNodeIds: node.pathNodeIds,
      bookGroupId: node.parentBlockId ?? null,
      sequenceOrder: resolveNodeSequenceOrder(node),
      node,
      stream,
      isShortTerm: shortTerm,
      examTag,
    };

    if (shortTerm) {
      shortTermDueNow.push(wrapped);
    } else if (stream === 'reading') {
      readingDueRaw.push(wrapped);
    } else {
      fsrsDueRaw.push(wrapped);
    }
  }

  const readingDispersed = disperseMaterialsHierarchically(
    sortByPriorityAndOverduePressure(readingDueRaw, input.nowMs, rules.readingInitialIntervalMs),
  );
  const fsrsDispersed = disperseMaterialsHierarchically(
    sortByPriorityAndOverduePressure(fsrsDueRaw, input.nowMs, rules.readingInitialIntervalMs),
  );
  const shortTermSorted = sortByPriorityAndOverduePressure(
    shortTermDueNow,
    input.nowMs,
    rules.readingInitialIntervalMs,
  );

  // Dive scope lifts daily caps so focused deep-dive study never hits an artificial wall
  const readingBudgetLeft = diveScope
    ? Number.MAX_SAFE_INTEGER
    : Math.max(0, rules.dailyReadingBudget - (input.processedReadingToday ?? 0));
  const fsrsBudgetLeft = diveScope
    ? Number.MAX_SAFE_INTEGER
    : Math.max(0, rules.dailyFsrsBudget - (input.processedFsrsToday ?? 0));

  // Absolute priority (0) and due short-term learning steps always bypass daily caps
  const absReading = readingDispersed.filter((x) => isAbsolutePriority(x.priority));
  const regReading = readingDispersed
    .filter((x) => !isAbsolutePriority(x.priority))
    .slice(0, readingBudgetLeft);

  const absFsrs = fsrsDispersed.filter((x) => isAbsolutePriority(x.priority));
  const regFsrs = fsrsDispersed
    .filter((x) => !isAbsolutePriority(x.priority))
    .slice(0, fsrsBudgetLeft);

  const toEntry = (w: Wrapped): UnifiedQueueEntry => {
    const baseInterval = Math.max(rules.readingInitialIntervalMs, w.node.intervalMs || 0);
    const pressure = Math.max(0, input.nowMs - w.effectiveDueAt) / Math.max(1, baseInterval);
    return {
      blockId: w.node.blockId,
      stream: w.stream,
      isAbsolutePriority: isAbsolutePriority(w.priority),
      isShortTermStep: w.isShortTerm,
      isLeech: isLeechNode(w.node, rules.leechLapseThreshold),
      overduePressure: Number(pressure.toFixed(3)),
      effectiveDueAt: w.effectiveDueAt,
      estimatedSec: estimateItemSec(w.node),
      ...(w.examTag ? { examTag: w.examTag } : {}),
      node: w.node,
    };
  };

  const readingPool = [...absReading, ...regReading];
  const fsrsPool = [...shortTermSorted, ...absFsrs, ...regFsrs];
  const queue: UnifiedQueueEntry[] = [];

  if (mode === 'reading-only') {
    for (const r of readingPool) queue.push(toEntry(r));
  } else if (mode === 'review-first') {
    for (const f of fsrsPool) queue.push(toEntry(f));
    for (const r of readingPool) queue.push(toEntry(r));
  } else {
    // Recommended unified push flow:
    // 1) Short-term learning steps due right now come first
    for (const st of shortTermSorted) queue.push(toEntry(st));

    // 2) Absolute priority (0) items come next (interleaved reading + fsrs)
    const rAbs = [...absReading];
    const fAbs = [...absFsrs];
    while (rAbs.length > 0 || fAbs.length > 0) {
      if (fAbs.length > 0) queue.push(toEntry(fAbs.shift()!));
      if (rAbs.length > 0) queue.push(toEntry(rAbs.shift()!));
    }

    // 3) Regular items interleaved by Foliole's queueMixRatio (default 1 reading : 5 fsrs)
    const cycle = buildQueueMixCycle(rules.queueMixRatio);
    const rReg = [...regReading];
    const fReg = [...regFsrs];
    let idx = 0;
    while (rReg.length > 0 || fReg.length > 0) {
      const want = cycle[idx % cycle.length]!;
      idx += 1;
      if (want === 'reading') {
        if (rReg.length > 0) queue.push(toEntry(rReg.shift()!));
        else if (fReg.length > 0) queue.push(toEntry(fReg.shift()!));
      } else {
        if (fReg.length > 0) queue.push(toEntry(fReg.shift()!));
        else if (rReg.length > 0) queue.push(toEntry(rReg.shift()!));
      }
    }
  }

  // Apply optional session time-budget cap (e.g. "I only have 20 min today")
  let finalQueue = queue;
  let trimmedByTimeCount = 0;
  const budgetMin = input.timeBudgetMinutes;
  if (typeof budgetMin === 'number' && Number.isFinite(budgetMin) && budgetMin > 0) {
    const limitSec = budgetMin * 60;
    const kept: UnifiedQueueEntry[] = [];
    let usedSec = 0;
    for (const entry of queue) {
      if (entry.isShortTermStep || kept.length === 0 || usedSec + entry.estimatedSec <= limitSec) {
        kept.push(entry);
        usedSec += entry.estimatedSec;
      } else {
        trimmedByTimeCount += 1;
      }
    }
    finalQueue = kept;
  }

  const totalSec = finalQueue.reduce((s, e) => s + e.estimatedSec, 0);
  const estimatedMinutes = finalQueue.length > 0 ? Math.max(1, Math.round(totalSec / 60)) : 0;

  const leechCount = input.nodes.filter(
    (n) =>
      n.lifecycle === 'active' &&
      !isBranchInactive(n.pathNodeIds, inactiveRoots) &&
      (!diveScope || matchesDiveScope(n, diveScope)) &&
      isLeechNode(n, rules.leechLapseThreshold),
  ).length;

  return {
    mode,
    isDiveScoped: Boolean(diveScope),
    queue: finalQueue,
    estimatedMinutes,
    trimmedByTimeCount,
    waitingShortTermCount,
    nextShortTermDueAt,
    stats: {
      readingDue: readingDueRaw.length,
      fsrsDue: fsrsDueRaw.length + shortTermDueNow.length,
      readingRemainingBudget: diveScope ? readingDueRaw.length : readingBudgetLeft,
      fsrsRemainingBudget: diveScope ? fsrsDueRaw.length : fsrsBudgetLeft,
      absolutePriorityDue: absReading.length + absFsrs.length,
      leechCount,
      draftsCount,
      lockedExercisesCount,
    },
  };
}

export interface PostponeChange {
  blockId: string;
  title: string;
  priority: number;
  previousPostponeUntil: number | null;
  newPostponeUntil: number;
  shiftDays: number;
}

export interface GentlePostponePlan {
  protectedCount: number;
  changes: PostponeChange[];
}

/**
 * Anti-crash gentle postpone:
 * Protects Priority 0..2 high-priority items and Learning/Relearning short-term cards;
 * postpones overdue lower-priority (3..9) backlog proportionally without mutating base FSRS dueAt.
 */
export function buildGentlePostponePlan(
  nodes: ReadonlyArray<IrNodeRecord>,
  nowMs: number,
  options: { maxShiftDays?: number; protectUpToPriority?: number } = {},
): GentlePostponePlan {
  const maxShiftDays = Math.max(1, Math.min(30, options.maxShiftDays ?? 7));
  const protectUpTo = options.protectUpToPriority ?? 2;
  let protectedCount = 0;
  const changes: PostponeChange[] = [];

  for (const node of nodes) {
    if (node.lifecycle !== 'active') continue;
    const effDue = getEffectiveDueAt(node);
    if (effDue === null || effDue > nowMs) continue;

    if (node.effectivePriority <= protectUpTo || isShortTermLearningCard(node.fsrs)) {
      protectedCount += 1;
      continue;
    }

    // Priority 3 -> +1d, ..., Priority 9 -> +maxShiftDays
    const frac = (node.effectivePriority - protectUpTo) / Math.max(1, 9 - protectUpTo);
    const shiftDays = Math.max(1, Math.round(1 + frac * (maxShiftDays - 1)));
    changes.push({
      blockId: node.blockId,
      title: node.title,
      priority: node.effectivePriority,
      previousPostponeUntil: node.postponeUntil,
      newPostponeUntil: nowMs + shiftDays * 86_400_000,
      shiftDays,
    });
  }

  changes.sort((a, b) => b.priority - a.priority || a.blockId.localeCompare(b.blockId));
  return { protectedCount, changes };
}
