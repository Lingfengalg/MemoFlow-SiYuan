import { isLeechNode, isShortTermLearningCard } from './fsrs.js';
import { computeStudyDayKey } from './heatmap.js';
import { getEffectiveDueAt, type PostponeChange } from './queue.js';
import { isBranchInactive } from './reading.js';
import {
  DEFAULT_UNIFIED_FLOW_RULES,
  type DiveCollection,
  type IrNodeRecord,
  type ReviewLogEntry,
  type UnifiedFlowRules,
} from './types.js';

const DAY_MS = 86_400_000;

export interface WorkloadBucket {
  /** 'overdue' or YYYY-MM-DD study day key */
  dayKey: string;
  label: string;
  /** -1 for overdue, 0 for today, 1..N for upcoming days */
  offsetDays: number;
  readingCount: number;
  fsrsCount: number;
  totalCount: number;
  readingBlockIds: string[];
  fsrsBlockIds: string[];
  isOverloaded: boolean;
}

export interface WorkloadForecast {
  horizonDays: number;
  todayKey: string;
  dailyBudgetTotal: number;
  dailyReadingBudget: number;
  dailyFsrsBudget: number;
  maxCount: number;
  overdueBucket: WorkloadBucket;
  days: WorkloadBucket[];
}

function matchesDive(node: IrNodeRecord, diveSet: ReadonlySet<string> | null): boolean {
  if (!diveSet) return true;
  if (diveSet.has(node.blockId) || diveSet.has(node.rootDocId) || diveSet.has(node.notebookId)) {
    return true;
  }
  return node.pathNodeIds.some((id) => diveSet.has(id));
}

function formatShortMonthDay(dayKey: string, offsetDays: number): string {
  if (offsetDays === -1) return '逾期';
  if (offsetDays === 0) return '今天';
  if (offsetDays === 1) return '明天';
  return dayKey.slice(5); // MM-DD
}

/**
 * SuperMemo-style Workload Forecast:
 * Aggregates active nodes into Overdue + Next N study days (respecting cutoffHour & timezone),
 * separating Reading vs FSRS streams and highlighting days that exceed daily budgets.
 */
export function buildWorkloadForecast(
  nodes: ReadonlyArray<IrNodeRecord>,
  nowMs: number,
  options: {
    horizonDays?: number;
    rules?: Partial<UnifiedFlowRules>;
    diveSourceIds?: ReadonlySet<string> | null;
    inactiveRootIds?: ReadonlySet<string>;
  } = {},
): WorkloadForecast {
  const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(options.rules ?? {}) };
  const horizonDays = Math.max(7, Math.min(60, Math.round(options.horizonDays ?? 14)));
  const inactiveRoots = options.inactiveRootIds ?? new Set<string>();
  const diveSet = options.diveSourceIds && options.diveSourceIds.size > 0 ? options.diveSourceIds : null;

  const todayKey = computeStudyDayKey(nowMs, rules.studyTz, rules.cutoffHour);
  const dayIndexByKey = new Map<string, number>();
  const days: WorkloadBucket[] = [];

  for (let offset = 0; offset < horizonDays; offset++) {
    const sampleMs = nowMs + offset * DAY_MS;
    const key = computeStudyDayKey(sampleMs, rules.studyTz, rules.cutoffHour);
    if (dayIndexByKey.has(key)) continue;
    dayIndexByKey.set(key, days.length);
    days.push({
      dayKey: key,
      label: formatShortMonthDay(key, offset),
      offsetDays: offset,
      readingCount: 0,
      fsrsCount: 0,
      totalCount: 0,
      readingBlockIds: [],
      fsrsBlockIds: [],
      isOverloaded: false,
    });
  }

  const overdueBucket: WorkloadBucket = {
    dayKey: 'overdue',
    label: '已逾期',
    offsetDays: -1,
    readingCount: 0,
    fsrsCount: 0,
    totalCount: 0,
    readingBlockIds: [],
    fsrsBlockIds: [],
    isOverloaded: false,
  };

  for (const node of nodes) {
    if (node.lifecycle !== 'active') continue;
    if (isBranchInactive(node.pathNodeIds, inactiveRoots)) continue;
    if (!matchesDive(node, diveSet)) continue;
    const effDue = getEffectiveDueAt(node);
    if (effDue === null) continue;

    const isReading = node.kind === 'topic' || node.kind === 'excerpt';
    const dueKey = computeStudyDayKey(effDue, rules.studyTz, rules.cutoffHour);

    let bucket: WorkloadBucket | null = null;
    if (dueKey < todayKey) {
      bucket = overdueBucket;
    } else {
      const idx = dayIndexByKey.get(dueKey);
      if (idx !== undefined) bucket = days[idx]!;
    }
    if (!bucket) continue;

    if (isReading) {
      bucket.readingCount += 1;
      bucket.readingBlockIds.push(node.blockId);
    } else {
      bucket.fsrsCount += 1;
      bucket.fsrsBlockIds.push(node.blockId);
    }
    bucket.totalCount += 1;
  }

  const dailyBudgetTotal = rules.dailyReadingBudget + rules.dailyFsrsBudget;
  let maxCount = Math.max(1, dailyBudgetTotal);

  const markOverload = (b: WorkloadBucket) => {
    b.isOverloaded =
      b.readingCount > rules.dailyReadingBudget ||
      b.fsrsCount > rules.dailyFsrsBudget ||
      b.totalCount > dailyBudgetTotal;
    if (b.totalCount > maxCount) maxCount = b.totalCount;
  };
  markOverload(overdueBucket);
  for (const d of days) markOverload(d);

  return {
    horizonDays: days.length,
    todayKey,
    dailyBudgetTotal,
    dailyReadingBudget: rules.dailyReadingBudget,
    dailyFsrsBudget: rules.dailyFsrsBudget,
    maxCount,
    overdueBucket,
    days,
  };
}

export interface SpreadPlan {
  protectedCount: number;
  spanDays: number;
  changes: PostponeChange[];
}

/**
 * SuperMemo Spread / Mercy peak smoother:
 * Smoothly distributes a set of blockIds (e.g. an overloaded day or selected batch)
 * across the lowest-load days within [startOffsetDays .. startOffsetDays + spanDays - 1].
 * Never mutates base FSRS dueAt — only adjusts postponeUntil so Undo is 100% lossless.
 */
export function buildSpreadPlan(
  allNodes: ReadonlyArray<IrNodeRecord>,
  targetBlockIds: ReadonlyArray<string>,
  nowMs: number,
  options: {
    spanDays?: number;
    startOffsetDays?: number;
    protectAbsolutePriority?: boolean;
    rules?: Partial<UnifiedFlowRules>;
  } = {},
): SpreadPlan {
  const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(options.rules ?? {}) };
  const spanDays = Math.max(2, Math.min(30, Math.round(options.spanDays ?? 7)));
  const startOffset = Math.max(1, Math.min(14, Math.round(options.startOffsetDays ?? 1)));
  const protectP0 = options.protectAbsolutePriority !== false;

  const targetSet = new Set(targetBlockIds);
  const byId = new Map<string, IrNodeRecord>();
  for (const n of allNodes) byId.set(n.blockId, n);

  // Compute baseline load for each candidate destination day (excluding items being moved)
  const dayLoads: Array<{ offset: number; load: number; dueMs: number }> = [];
  const keyToSlot = new Map<string, number>();
  for (let i = 0; i < spanDays; i++) {
    const offset = startOffset + i;
    const dueMs = nowMs + offset * DAY_MS;
    const key = computeStudyDayKey(dueMs, rules.studyTz, rules.cutoffHour);
    keyToSlot.set(key, i);
    dayLoads.push({ offset, load: 0, dueMs });
  }

  for (const n of allNodes) {
    if (n.lifecycle !== 'active' || targetSet.has(n.blockId)) continue;
    const effDue = getEffectiveDueAt(n);
    if (effDue === null) continue;
    const key = computeStudyDayKey(effDue, rules.studyTz, rules.cutoffHour);
    const slotIdx = keyToSlot.get(key);
    if (slotIdx !== undefined) {
      dayLoads[slotIdx]!.load += 1;
    }
  }

  let protectedCount = 0;
  const movable: IrNodeRecord[] = [];
  for (const id of targetSet) {
    const node = byId.get(id);
    if (!node || node.lifecycle !== 'active') continue;
    if ((protectP0 && node.effectivePriority === 0) || isShortTermLearningCard(node.fsrs)) {
      protectedCount += 1;
      continue;
    }
    movable.push(node);
  }

  // Spread lower-priority items further out, higher-priority items onto earlier light days
  movable.sort((a, b) => a.effectivePriority - b.effectivePriority || a.blockId.localeCompare(b.blockId));

  const changes: PostponeChange[] = [];
  for (const node of movable) {
    // Pick the day with minimum current load (tie-break by earlier day)
    let bestIdx = 0;
    for (let i = 1; i < dayLoads.length; i++) {
      if (dayLoads[i]!.load < dayLoads[bestIdx]!.load) {
        bestIdx = i;
      }
    }
    const chosen = dayLoads[bestIdx]!;
    chosen.load += 1;
    changes.push({
      blockId: node.blockId,
      title: node.title,
      priority: node.effectivePriority,
      previousPostponeUntil: node.postponeUntil,
      newPostponeUntil: chosen.dueMs,
      shiftDays: chosen.offset,
    });
  }

  return { protectedCount, spanDays, changes };
}

export interface KnowledgeTreeBranchStats {
  totalNodes: number;
  activeNodes: number;
  dismissedNodes: number;
  dueToday: number;
  excerptsCount: number;
  cardsCount: number;
  leechCount: number;
  digestedRatio: number;
}

export interface KnowledgeTreeNode {
  id: string;
  title: string;
  isVirtualGroup: boolean;
  node: IrNodeRecord | null;
  children: KnowledgeTreeNode[];
  stats: KnowledgeTreeBranchStats;
}

/**
 * SuperMemo Knowledge Tree / Foliole Bloodline Forest:
 * Reconstructs Book/Root -> Chapter/Topic -> Excerpt -> Cloze Card hierarchy
 * with live branch progress & leech counts.
 */
export function buildKnowledgeTree(
  nodes: ReadonlyArray<IrNodeRecord>,
  nowMs: number,
  options: {
    rules?: Partial<UnifiedFlowRules>;
    inactiveRootIds?: ReadonlySet<string>;
    diveSourceIds?: ReadonlySet<string> | null;
  } = {},
): KnowledgeTreeNode[] {
  const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(options.rules ?? {}) };
  const inactiveRoots = options.inactiveRootIds ?? new Set<string>();
  const diveSet = options.diveSourceIds && options.diveSourceIds.size > 0 ? options.diveSourceIds : null;

  const filtered = nodes.filter((n) => matchesDive(n, diveSet));
  const nodeMap = new Map<string, IrNodeRecord>();
  for (const n of filtered) nodeMap.set(n.blockId, n);

  const treeMap = new Map<string, KnowledgeTreeNode>();
  const makeEmptyStats = (): KnowledgeTreeBranchStats => ({
    totalNodes: 0,
    activeNodes: 0,
    dismissedNodes: 0,
    dueToday: 0,
    excerptsCount: 0,
    cardsCount: 0,
    leechCount: 0,
    digestedRatio: 0,
  });

  for (const n of filtered) {
    treeMap.set(n.blockId, {
      id: n.blockId,
      title: n.title,
      isVirtualGroup: false,
      node: n,
      children: [],
      stats: makeEmptyStats(),
    });
  }

  const roots: KnowledgeTreeNode[] = [];
  const virtualGroups = new Map<string, KnowledgeTreeNode>();

  const getOrCreateVirtualGroup = (groupId: string, sampleChild: IrNodeRecord): KnowledgeTreeNode => {
    let grp = virtualGroups.get(groupId);
    if (!grp) {
      // Infer book title from "BookTitle · Chapter" pattern if present
      const dotIdx = sampleChild.title.indexOf(' · ');
      const inferredTitle = dotIdx > 0 ? sampleChild.title.slice(0, dotIdx) : `合集 / 根文档 (${groupId.slice(0, 8)})`;
      grp = {
        id: groupId,
        title: inferredTitle,
        isVirtualGroup: true,
        node: null,
        children: [],
        stats: makeEmptyStats(),
      };
      virtualGroups.set(groupId, grp);
      roots.push(grp);
    }
    return grp;
  };

  for (const n of filtered) {
    const entry = treeMap.get(n.blockId)!;
    // Find nearest enrolled ancestor in parentBlockId or pathNodeIds
    let parentId: string | null = null;
    if (n.parentBlockId && n.parentBlockId !== n.blockId && treeMap.has(n.parentBlockId)) {
      parentId = n.parentBlockId;
    } else {
      for (let i = n.pathNodeIds.length - 2; i >= 0; i--) {
        const cand = n.pathNodeIds[i]!;
        if (cand !== n.blockId && treeMap.has(cand)) {
          parentId = cand;
          break;
        }
      }
    }

    if (parentId) {
      treeMap.get(parentId)!.children.push(entry);
    } else if (n.parentBlockId && n.parentBlockId !== n.blockId && n.parentBlockId !== n.notebookId) {
      // Group sibling chapters (e.g. PDF book chapters sharing an un-enrolled rootDocId)
      const grp = getOrCreateVirtualGroup(n.parentBlockId, n);
      grp.children.push(entry);
    } else {
      roots.push(entry);
    }
  }

  // Collapse single-child virtual groups so standalone notes don't get unnecessary wrappers
  const collapsedRoots: KnowledgeTreeNode[] = [];
  for (const r of roots) {
    if (r.isVirtualGroup && r.children.length === 1) {
      collapsedRoots.push(r.children[0]!);
    } else {
      collapsedRoots.push(r);
    }
  }

  const aggregate = (cur: KnowledgeTreeNode): KnowledgeTreeBranchStats => {
    const st = makeEmptyStats();
    if (cur.node) {
      const n = cur.node;
      st.totalNodes += 1;
      const isInactive = isBranchInactive(n.pathNodeIds, inactiveRoots);
      if (n.lifecycle === 'dismissed') {
        st.dismissedNodes += 1;
      } else if (n.lifecycle === 'active' && !isInactive) {
        st.activeNodes += 1;
        const effDue = getEffectiveDueAt(n);
        if (effDue !== null && effDue <= nowMs) st.dueToday += 1;
      }
      if (n.kind === 'excerpt') st.excerptsCount += 1;
      if (n.kind === 'item' || n.kind === 'exercise') st.cardsCount += 1;
      if (isLeechNode(n, rules.leechLapseThreshold)) st.leechCount += 1;
    }

    cur.children.sort((a, b) => {
      const pa = a.node?.effectivePriority ?? 5;
      const pb = b.node?.effectivePriority ?? 5;
      if (pa !== pb) return pa - pb;
      return a.title.localeCompare(b.title);
    });

    for (const child of cur.children) {
      const cs = aggregate(child);
      st.totalNodes += cs.totalNodes;
      st.activeNodes += cs.activeNodes;
      st.dismissedNodes += cs.dismissedNodes;
      st.dueToday += cs.dueToday;
      st.excerptsCount += cs.excerptsCount;
      st.cardsCount += cs.cardsCount;
      st.leechCount += cs.leechCount;
    }

    st.digestedRatio = st.totalNodes > 0 ? st.dismissedNodes / st.totalNodes : 0;
    cur.stats = st;
    return st;
  };

  for (const r of collapsedRoots) aggregate(r);
  collapsedRoots.sort((a, b) => b.stats.dueToday - a.stats.dueToday || b.stats.totalNodes - a.stats.totalNodes);
  return collapsedRoots;
}

export interface DiveProgressSummary {
  diveId: string;
  name: string;
  totalNodes: number;
  dismissedNodes: number;
  dueToday: number;
  excerptsCount: number;
  cardsCount: number;
  leechCount: number;
  completionRatio: number;
}

export interface RetentionAnalyticsReport {
  windowDays: number;
  totalReviews: number;
  passedReviews: number;
  againCount: number;
  hardCount: number;
  goodCount: number;
  easyCount: number;
  /** (Hard + Good + Easy) / Total reviews in window, null if no reviews */
  trueRetention: number | null;
  targetRetention: number;
  leechCount: number;
  totalActiveNodes: number;
  totalDismissedNodes: number;
  diveProgress: DiveProgressSummary[];
}

export function computeRetentionAnalytics(
  nodes: ReadonlyArray<IrNodeRecord>,
  reviewLogs: ReadonlyArray<ReviewLogEntry>,
  dives: ReadonlyArray<DiveCollection>,
  nowMs: number,
  options: {
    windowDays?: number;
    rules?: Partial<UnifiedFlowRules>;
    inactiveRootIds?: ReadonlySet<string>;
  } = {},
): RetentionAnalyticsReport {
  const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(options.rules ?? {}) };
  const windowDays = Math.max(7, Math.min(365, options.windowDays ?? 30));
  const cutoffMs = nowMs - windowDays * DAY_MS;
  const inactiveRoots = options.inactiveRootIds ?? new Set<string>();

  let againCount = 0;
  let hardCount = 0;
  let goodCount = 0;
  let easyCount = 0;
  for (const log of reviewLogs) {
    if (log.reviewedAt < cutoffMs) continue;
    if (log.rating === 1) againCount += 1;
    else if (log.rating === 2) hardCount += 1;
    else if (log.rating === 3) goodCount += 1;
    else if (log.rating === 4) easyCount += 1;
  }

  const totalReviews = againCount + hardCount + goodCount + easyCount;
  const passedReviews = hardCount + goodCount + easyCount;
  const trueRetention = totalReviews > 0 ? passedReviews / totalReviews : null;

  let leechCount = 0;
  let totalActiveNodes = 0;
  let totalDismissedNodes = 0;
  for (const n of nodes) {
    if (n.lifecycle === 'dismissed') totalDismissedNodes += 1;
    else if (n.lifecycle === 'active' && !isBranchInactive(n.pathNodeIds, inactiveRoots)) {
      totalActiveNodes += 1;
      if (isLeechNode(n, rules.leechLapseThreshold)) leechCount += 1;
    }
  }

  const diveProgress: DiveProgressSummary[] = dives.map((dive) => {
    const diveSet = new Set(dive.sourceIds);
    let total = 0;
    let dismissed = 0;
    let dueToday = 0;
    let excerpts = 0;
    let cards = 0;
    let leeches = 0;
    for (const n of nodes) {
      if (!matchesDive(n, diveSet)) continue;
      total += 1;
      if (n.lifecycle === 'dismissed') dismissed += 1;
      else if (n.lifecycle === 'active' && !isBranchInactive(n.pathNodeIds, inactiveRoots)) {
        const effDue = getEffectiveDueAt(n);
        if (effDue !== null && effDue <= nowMs) dueToday += 1;
      }
      if (n.kind === 'excerpt') excerpts += 1;
      if (n.kind === 'item' || n.kind === 'exercise') cards += 1;
      if (isLeechNode(n, rules.leechLapseThreshold)) leeches += 1;
    }
    return {
      diveId: dive.id,
      name: dive.name,
      totalNodes: total,
      dismissedNodes: dismissed,
      dueToday,
      excerptsCount: excerpts,
      cardsCount: cards,
      leechCount: leeches,
      completionRatio: total > 0 ? dismissed / total : 0,
    };
  });

  return {
    windowDays,
    totalReviews,
    passedReviews,
    againCount,
    hardCount,
    goodCount,
    easyCount,
    trueRetention,
    targetRetention: rules.fsrsRequestRetention ?? 0.9,
    leechCount,
    totalActiveNodes,
    totalDismissedNodes,
    diveProgress,
  };
}
