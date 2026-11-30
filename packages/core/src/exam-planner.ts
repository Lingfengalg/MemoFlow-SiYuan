import { computeRetrievability, isLeechNode, isShortTermLearningCard } from './fsrs.js';
import { computeStudyDayKey } from './heatmap.js';
import { normalizePriority } from './priority.js';
import { getEffectiveDueAt, type PostponeChange } from './queue.js';
import { isBranchInactive } from './reading.js';
import {
  DEFAULT_UNIFIED_FLOW_RULES,
  type DiveCollection,
  type ExamGoal,
  type IrNodeRecord,
  type PushQueuePriority,
  type UnifiedFlowRules,
} from './types.js';

const DAY_MS = 86_400_000;

/**
 * Estimates realistic active study duration (seconds) per node for time-budget planning.
 */
export function estimateNodeDurationSec(node: Pick<IrNodeRecord, 'kind' | 'frontMd'>): number {
  if (node.kind === 'item') return 25;
  if (node.kind === 'exercise') return 90;
  if (node.kind === 'excerpt') {
    const chars = node.frontMd?.length ?? 200;
    return Math.max(45, Math.min(240, Math.round(chars / 8)));
  }
  // Topic
  const chars = node.frontMd?.length ?? 600;
  return Math.max(90, Math.min(360, Math.round(chars / 8)));
}

/**
 * Resolves all IrNodeRecords covered by an ExamGoal's sourceIds (which may contain blockIds, docIds, notebookIds, or diveIds).
 */
export function resolveExamGoalNodes(
  goal: ExamGoal,
  allNodes: ReadonlyArray<IrNodeRecord>,
  dives: ReadonlyArray<DiveCollection> = [],
): IrNodeRecord[] {
  const expanded = new Set<string>(goal.sourceIds);
  for (const d of dives) {
    if (expanded.has(d.id)) {
      for (const sid of d.sourceIds) expanded.add(sid);
    }
  }
  if (expanded.size === 0) return [];
  return allNodes.filter((n) => {
    if (n.lifecycle === 'draft') return false;
    if (expanded.has(n.blockId) || expanded.has(n.rootDocId) || expanded.has(n.notebookId)) return true;
    return n.pathNodeIds.some((id) => expanded.has(id));
  });
}

/**
 * Builds a map of blockId -> boosted priority for all active upcoming ExamGoals.
 * Within final 3 days before exam, priority elevates to P0 (absolute top); otherwise goal.targetPriority.
 */
export function buildActiveExamPriorityBoosts(
  goals: ReadonlyArray<ExamGoal>,
  allNodes: ReadonlyArray<IrNodeRecord>,
  dives: ReadonlyArray<DiveCollection>,
  nowMs: number,
): Map<string, { priority: PushQueuePriority; goalId: string; goalName: string; daysLeft: number }> {
  const map = new Map<string, { priority: PushQueuePriority; goalId: string; goalName: string; daysLeft: number }>();
  for (const goal of goals) {
    const daysLeft = Math.ceil((goal.examDateMs - nowMs) / DAY_MS);
    if (daysLeft < 0) continue; // exam already passed
    const effectiveGoalPrio: PushQueuePriority = daysLeft <= 3 ? 0 : normalizePriority(goal.targetPriority);
    const matched = resolveExamGoalNodes(goal, allNodes, dives);
    for (const node of matched) {
      const existing = map.get(node.blockId);
      if (!existing || effectiveGoalPrio < existing.priority || daysLeft < existing.daysLeft) {
        map.set(node.blockId, {
          priority: effectiveGoalPrio,
          goalId: goal.id,
          goalName: goal.name,
          daysLeft,
        });
      }
    }
  }
  return map;
}

export interface SmartTriageResult {
  budgetMinutes: number;
  selectedBlockIds: string[];
  selectedReadingCount: number;
  selectedFsrsCount: number;
  estimatedMinutes: number;
  protectedExamCount: number;
  deferredChanges: PostponeChange[];
  summary: string;
}

/**
 * Value-Aware Time-Budget Triage & Anti-Overload Auto-Rollover:
 * When the user is short on time or due backlog exceeds daily capacity:
 * 1) Scores every due item by Learning Value / Urgency:
 *    - Active Exam Goal urgency (highest!)
 *    - Priority P0..P9
 *    - FSRS Memory-at-Risk (cards with low stability / fast-dropping R(t) beat ultra-mature S>60d cards)
 *    - Relative overdue pressure
 * 2) Selects the highest-value subset that fits inside BOTH time budget (minutes) & stream budgets.
 * 3) Smoothly rolls over excess lower-urgency items onto future days with lowest projected load,
 *    never piling everything onto tomorrow and never mutating base FSRS dueAt (100% undoable).
 */
export function computeSmartTriagePlan(
  allNodes: ReadonlyArray<IrNodeRecord>,
  nowMs: number,
  options: {
    budgetMinutes?: number;
    rules?: Partial<UnifiedFlowRules>;
    examGoals?: ReadonlyArray<ExamGoal>;
    dives?: ReadonlyArray<DiveCollection>;
    inactiveRootIds?: ReadonlySet<string>;
    spanDays?: number;
    processedReadingToday?: number;
    processedFsrsToday?: number;
  } = {},
): SmartTriageResult {
  const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(options.rules ?? {}) };
  const budgetMinutes = Math.max(5, Math.min(480, Math.round(options.budgetMinutes ?? rules.dailyTimeBudgetMinutes ?? 45)));
  const budgetSec = budgetMinutes * 60;
  const spanDays = Math.max(3, Math.min(21, Math.round(options.spanDays ?? 10)));
  const inactiveRoots = options.inactiveRootIds ?? new Set<string>();
  const examBoosts = buildActiveExamPriorityBoosts(
    options.examGoals ?? [],
    allNodes,
    options.dives ?? [],
    nowMs,
  );

  const dueCandidates: Array<{
    node: IrNodeRecord;
    isReading: boolean;
    isShortTerm: boolean;
    isExam: boolean;
    effPriority: PushQueuePriority;
    durationSec: number;
    urgencyScore: number;
  }> = [];

  for (const node of allNodes) {
    if (node.lifecycle !== 'active') continue;
    if (isBranchInactive(node.pathNodeIds, inactiveRoots)) continue;
    const effDue = getEffectiveDueAt(node);
    if (effDue === null || effDue > nowMs) continue;

    const isReading = node.kind === 'topic' || node.kind === 'excerpt';
    const isShortTerm = !isReading && isShortTermLearningCard(node.fsrs);
    const examInfo = examBoosts.get(node.blockId);
    const effPriority: PushQueuePriority = examInfo
      ? (Math.min(node.effectivePriority, examInfo.priority) as PushQueuePriority)
      : node.effectivePriority;

    const baseInterval = Math.max(rules.readingInitialIntervalMs, node.intervalMs || 0);
    const overduePressure = Math.min(5, Math.max(0, nowMs - effDue) / Math.max(1, baseInterval));

    // Memory-at-Risk: fragile cards (low stability or dropping retrievability) get priority over rock-solid mature cards
    let memoryRiskBonus = 0;
    if (!isReading && node.fsrs) {
      const r = computeRetrievability(node.fsrs, nowMs, rules.fsrsRequestRetention, rules.fsrsCustomWeights);
      if (r !== null) {
        memoryRiskBonus = (1 - r) * 35; // e.g., R=0.70 -> +10.5, R=0.95 -> +1.75
      }
      if (node.fsrs.stability > 0 && node.fsrs.stability < 14) {
        memoryRiskBonus += 8; // fragile newly-consolidated cards suffer more from delay than 90d cards
      } else if (node.fsrs.stability >= 60) {
        memoryRiskBonus -= 6; // very mature cards safely tolerate 1-2d rollover with almost zero forgetting loss
      }
    }

    const examBonus = examInfo ? 120 + Math.max(0, 30 - examInfo.daysLeft) * 2 : 0;
    const shortTermBonus = isShortTerm ? 200 : 0;
    const priorityScore = (9 - effPriority) * 14 + (effPriority === 0 ? 60 : 0);
    const urgencyScore = shortTermBonus + examBonus + priorityScore + overduePressure * 12 + memoryRiskBonus;

    dueCandidates.push({
      node,
      isReading,
      isShortTerm,
      isExam: Boolean(examInfo),
      effPriority,
      durationSec: estimateNodeDurationSec(node),
      urgencyScore,
    });
  }

  // Sort strictly by learning urgency/value descending
  dueCandidates.sort(
    (a, b) =>
      b.urgencyScore - a.urgencyScore ||
      a.effPriority - b.effPriority ||
      a.node.blockId.localeCompare(b.node.blockId),
  );

  const maxReadingLeft = Math.max(0, rules.dailyReadingBudget - (options.processedReadingToday ?? 0));
  const maxFsrsLeft = Math.max(0, rules.dailyFsrsBudget - (options.processedFsrsToday ?? 0));

  const selectedBlockIds: string[] = [];
  let usedSec = 0;
  let selReading = 0;
  let selFsrs = 0;
  let protectedExamCount = 0;
  const overflowNodes: typeof dueCandidates = [];

  for (const cand of dueCandidates) {
    // Always protect short-term learning steps; protect P0/Exam items while budget still has room (or guarantee at least exam P0s)
    const mustKeep = cand.isShortTerm || (cand.isExam && cand.effPriority === 0);
    const streamCapOk = cand.isReading ? selReading < maxReadingLeft : selFsrs < maxFsrsLeft;
    const timeOk = usedSec + cand.durationSec <= budgetSec || selectedBlockIds.length === 0;

    if (mustKeep || (streamCapOk && timeOk)) {
      selectedBlockIds.push(cand.node.blockId);
      usedSec += cand.durationSec;
      if (cand.isReading) selReading += 1;
      else selFsrs += 1;
      if (cand.isExam) protectedExamCount += 1;
    } else {
      overflowNodes.push(cand);
    }
  }

  // Distribute overflow smoothly across future days [1 .. spanDays] respecting future day loads
  const overflowSet = new Set(overflowNodes.map((o) => o.node.blockId));
  const futureSlots: Array<{ offset: number; loadSec: number; count: number; dueMs: number }> = [];
  const keyToSlot = new Map<string, number>();

  for (let offset = 1; offset <= spanDays; offset++) {
    const dueMs = nowMs + offset * DAY_MS;
    const key = computeStudyDayKey(dueMs, rules.studyTz, rules.cutoffHour);
    keyToSlot.set(key, futureSlots.length);
    futureSlots.push({ offset, loadSec: 0, count: 0, dueMs });
  }

  // Pre-seed future day loads from already-scheduled upcoming items
  for (const n of allNodes) {
    if (n.lifecycle !== 'active' || overflowSet.has(n.blockId)) continue;
    const effDue = getEffectiveDueAt(n);
    if (effDue === null || effDue <= nowMs) continue;
    const key = computeStudyDayKey(effDue, rules.studyTz, rules.cutoffHour);
    const slotIdx = keyToSlot.get(key);
    if (slotIdx !== undefined) {
      futureSlots[slotIdx]!.loadSec += estimateNodeDurationSec(n);
      futureSlots[slotIdx]!.count += 1;
    }
  }

  // Higher-urgency overflow items get the earliest under-capacity future day; lower-urgency items land further out
  const deferredChanges: PostponeChange[] = [];
  for (const ov of overflowNodes) {
    // Search window narrows for higher priority so urgent overflow comes back sooner
    const maxWindow = ov.isExam ? Math.min(3, futureSlots.length) : ov.effPriority <= 3 ? Math.min(5, futureSlots.length) : futureSlots.length;
    let bestIdx = 0;
    for (let i = 1; i < maxWindow; i++) {
      if (futureSlots[i]!.loadSec < futureSlots[bestIdx]!.loadSec) {
        bestIdx = i;
      }
    }
    const chosen = futureSlots[bestIdx]!;
    chosen.loadSec += ov.durationSec;
    chosen.count += 1;
    deferredChanges.push({
      blockId: ov.node.blockId,
      title: ov.node.title,
      priority: ov.effPriority,
      previousPostponeUntil: ov.node.postponeUntil,
      newPostponeUntil: chosen.dueMs,
      shiftDays: chosen.offset,
    });
  }

  const estimatedMinutes = Math.max(selectedBlockIds.length > 0 ? 1 : 0, Math.round(usedSec / 60));
  const summary =
    deferredChanges.length === 0
      ? `今日到期共 ${selectedBlockIds.length} 项（预计 ${estimatedMinutes} 分钟），完全在 ${budgetMinutes} 分钟上限内，无需顺延。`
      : `按 ${budgetMinutes} 分钟上限精选出最紧急的 ${selectedBlockIds.length} 项（预计 ${estimatedMinutes} 分钟，含 ${protectedExamCount} 项考试重点），其余 ${deferredChanges.length} 项低紧迫/高稳定材料已平滑顺延至未来 ${spanDays} 天空闲谷值（不改写 FSRS 记忆模型，可一键撤销）。`;

  return {
    budgetMinutes,
    selectedBlockIds,
    selectedReadingCount: selReading,
    selectedFsrsCount: selFsrs,
    estimatedMinutes,
    protectedExamCount,
    deferredChanges,
    summary,
  };
}

export interface ExamGoalProgressReport {
  goal: ExamGoal;
  daysLeft: number;
  effectiveStudyDays: number;
  totalNodes: number;
  readingTotal: number;
  readingCovered: number;
  cardsTotal: number;
  dueTodayCount: number;
  scheduledAfterExamCount: number;
  leechCount: number;
  /** FSRS-6 predicted average retrievability on the exact exam date (0..1, null if no cards) */
  predictedExamDayRetention: number | null;
  readingCoverageRatio: number;
  /** Combined exam readiness score 0..100 */
  readinessPct: number;
  requiredDailyReading: number;
  requiredDailyCards: number;
  estimatedDailyMinutes: number;
  status: 'completed' | 'on-track' | 'tight' | 'behind';
  statusLabel: string;
}

/**
 * Evaluates live exam readiness, FSRS-6 projected exam-day retention R(examDate),
 * and daily required pace to finish on time before the exam deadline.
 */
export function evaluateExamGoalProgress(
  goal: ExamGoal,
  allNodes: ReadonlyArray<IrNodeRecord>,
  dives: ReadonlyArray<DiveCollection>,
  nowMs: number,
  rules: Partial<UnifiedFlowRules> = DEFAULT_UNIFIED_FLOW_RULES,
): ExamGoalProgressReport {
  const merged = { ...DEFAULT_UNIFIED_FLOW_RULES, ...rules };
  const nodes = resolveExamGoalNodes(goal, allNodes, dives);
  const daysLeft = Math.max(0, Math.ceil((goal.examDateMs - nowMs) / DAY_MS));
  const bufferDays = Math.max(0, Math.min(7, goal.bufferDaysBeforeExam ?? 2));
  const effectiveStudyDays = Math.max(1, daysLeft - bufferDays);
  const targetDeadlineMs = Math.max(nowMs, goal.examDateMs - bufferDays * DAY_MS);

  let readingTotal = 0;
  let readingCovered = 0;
  let cardsTotal = 0;
  let dueTodayCount = 0;
  let scheduledAfterExamCount = 0;
  let leechCount = 0;
  let sumExamR = 0;
  let countExamR = 0;

  for (const n of nodes) {
    const isReading = n.kind === 'topic' || n.kind === 'excerpt';
    const effDue = getEffectiveDueAt(n);
    if (n.lifecycle === 'active' && effDue !== null && effDue <= nowMs) {
      dueTodayCount += 1;
    }
    if (n.lifecycle === 'active' && effDue !== null && effDue > targetDeadlineMs) {
      scheduledAfterExamCount += 1;
    }

    if (isReading) {
      readingTotal += 1;
      if (n.lifecycle === 'dismissed' || n.reps >= 1) readingCovered += 1;
    } else {
      cardsTotal += 1;
      if (isLeechNode(n, merged.leechLapseThreshold)) leechCount += 1;
      const rAtExam = computeRetrievability(
        n.fsrs,
        Math.max(nowMs, goal.examDateMs),
        goal.targetRetention,
        merged.fsrsCustomWeights,
      );
      if (rAtExam !== null) {
        sumExamR += rAtExam;
        countExamR += 1;
      } else {
        // Unreviewed new card has 0% predicted retention until studied
        countExamR += 1;
      }
    }
  }

  const predictedExamDayRetention = countExamR > 0 ? sumExamR / countExamR : null;
  const readingCoverageRatio = readingTotal > 0 ? readingCovered / readingTotal : 1;

  // Weighted readiness score: if both reading & cards exist, 40% reading coverage + 60% exam-day card retention
  let readinessRaw = 0;
  if (nodes.length === 0) {
    readinessRaw = 0;
  } else if (cardsTotal > 0 && readingTotal > 0) {
    readinessRaw = readingCoverageRatio * 0.4 + (predictedExamDayRetention ?? 0) * 0.6;
  } else if (cardsTotal > 0) {
    readinessRaw = predictedExamDayRetention ?? 0;
  } else {
    readinessRaw = readingCoverageRatio;
  }
  const readinessPct = Math.round(readinessRaw * 100);

  const remainingReading = Math.max(0, readingTotal - readingCovered);
  const unreviewedOrWeakCards = nodes.filter((n) => {
    if (n.kind === 'topic' || n.kind === 'excerpt') return false;
    const r = computeRetrievability(n.fsrs, Math.max(nowMs, goal.examDateMs), goal.targetRetention, merged.fsrsCustomWeights);
    return r === null || r < goal.targetRetention;
  }).length;

  const requiredDailyReading = Math.ceil(remainingReading / effectiveStudyDays);
  const requiredDailyCards = Math.ceil((unreviewedOrWeakCards * 1.5) / effectiveStudyDays);
  const estimatedDailyMinutes = Math.max(
    nodes.length > 0 ? 5 : 0,
    Math.round((requiredDailyReading * 150 + requiredDailyCards * 25) / 60),
  );

  let status: ExamGoalProgressReport['status'] = 'on-track';
  let statusLabel = '进度健康';
  if (nodes.length === 0) {
    status = 'tight';
    statusLabel = '尚未拣选考纲资料';
  } else if (readinessPct >= 88 && remainingReading === 0) {
    status = 'completed';
    statusLabel = '备考就绪（建议做限时模考验收）';
  } else if (estimatedDailyMinutes > goal.dailyMinutesBudget * 1.4 || (daysLeft <= 2 && readinessPct < 70)) {
    status = 'behind';
    statusLabel = `进度偏紧（需约 ${estimatedDailyMinutes} 分钟/天，超出设定 ${goal.dailyMinutesBudget} 分钟）`;
  } else if (estimatedDailyMinutes > goal.dailyMinutesBudget || scheduledAfterExamCount > 0) {
    status = 'tight';
    statusLabel =
      scheduledAfterExamCount > 0
        ? `有 ${scheduledAfterExamCount} 项排在考后，建议点「按考期倒排提权」`
        : `需约 ${estimatedDailyMinutes} 分钟/天`;
  }

  return {
    goal,
    daysLeft,
    effectiveStudyDays,
    totalNodes: nodes.length,
    readingTotal,
    readingCovered,
    cardsTotal,
    dueTodayCount,
    scheduledAfterExamCount,
    leechCount,
    predictedExamDayRetention,
    readingCoverageRatio,
    readinessPct,
    requiredDailyReading,
    requiredDailyCards,
    estimatedDailyMinutes,
    status,
    statusLabel,
  };
}

export interface ExamDeadlinePlan {
  elevatedCount: number;
  pulledForwardCount: number;
  updates: Array<{
    blockId: string;
    newPriority: PushQueuePriority;
    newDueAt: number;
  }>;
}

/**
 * Backward Deadline Scheduler for an ExamGoal:
 * 1) Elevates all active exam syllabus materials to goal.targetPriority (or P0 in final 3 days).
 * 2) Pulls any items scheduled AFTER (examDate - bufferDays) smoothly into [now .. examDate - bufferDays]
 *    so the entire syllabus is guaranteed to be reviewed before the exam with balanced daily load.
 */
export function buildExamDeadlineSchedulePlan(
  goal: ExamGoal,
  allNodes: ReadonlyArray<IrNodeRecord>,
  dives: ReadonlyArray<DiveCollection>,
  nowMs: number,
): ExamDeadlinePlan {
  const nodes = resolveExamGoalNodes(goal, allNodes, dives).filter((n) => n.lifecycle === 'active');
  const daysLeft = Math.max(0, Math.ceil((goal.examDateMs - nowMs) / DAY_MS));
  const bufferDays = Math.max(0, Math.min(7, goal.bufferDaysBeforeExam ?? 2));
  const windowDays = Math.max(1, daysLeft - bufferDays);
  const cutoffMs = nowMs + windowDays * DAY_MS;
  const targetPrio: PushQueuePriority = daysLeft <= 3 ? 0 : normalizePriority(goal.targetPriority);

  const needPull = nodes.filter((n) => {
    const eff = getEffectiveDueAt(n);
    return eff === null || eff > cutoffMs;
  });

  // Sort pulled nodes so Reading Topics come slightly earlier than their derived cards
  needPull.sort((a, b) => {
    const ra = a.kind === 'topic' || a.kind === 'excerpt' ? 0 : 1;
    const rb = b.kind === 'topic' || b.kind === 'excerpt' ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return a.effectivePriority - b.effectivePriority || a.blockId.localeCompare(b.blockId);
  });

  const pulledDueMap = new Map<string, number>();
  needPull.forEach((n, idx) => {
    const daySlot = windowDays <= 1 ? 0 : Math.floor((idx / Math.max(1, needPull.length)) * windowDays);
    pulledDueMap.set(n.blockId, nowMs + daySlot * DAY_MS);
  });

  const updates: ExamDeadlinePlan['updates'] = [];
  let elevatedCount = 0;
  let pulledForwardCount = 0;

  for (const n of nodes) {
    const pulledDue = pulledDueMap.get(n.blockId);
    const needElevate = n.effectivePriority > targetPrio;
    if (!needElevate && pulledDue === undefined) continue;
    if (needElevate) elevatedCount += 1;
    if (pulledDue !== undefined) pulledForwardCount += 1;
    updates.push({
      blockId: n.blockId,
      newPriority: needElevate ? targetPrio : n.effectivePriority,
      newDueAt: pulledDue ?? n.dueAt ?? nowMs,
    });
  }

  return { elevatedCount, pulledForwardCount, updates };
}

export type MockExamStrategy = 'weakest-on-exam-day' | 'random' | 'wrong-only';

/**
 * Selects questions for a Timed Mock Exam from an ExamGoal's scope.
 * Prioritizes flashcards (items/exercises), and can include key excerpts/topics as recall prompts if needed.
 */
export function selectMockExamQuestions(
  goal: ExamGoal,
  allNodes: ReadonlyArray<IrNodeRecord>,
  dives: ReadonlyArray<DiveCollection>,
  nowMs: number,
  options: {
    questionCount?: number;
    strategy?: MockExamStrategy;
    includeReadingPrompts?: boolean;
    rules?: Partial<UnifiedFlowRules>;
  } = {},
): IrNodeRecord[] {
  const merged = { ...DEFAULT_UNIFIED_FLOW_RULES, ...options.rules };
  const limit = Math.max(1, Math.min(100, Math.round(options.questionCount ?? 15)));
  const strategy = options.strategy ?? 'weakest-on-exam-day';
  const scopeNodes = resolveExamGoalNodes(goal, allNodes, dives).filter((n) => n.lifecycle === 'active');

  const cards = scopeNodes.filter((n) => n.kind === 'item' || n.kind === 'exercise');
  const readings = scopeNodes.filter((n) => n.kind === 'excerpt' || n.kind === 'topic');
  let pool =
    cards.length >= limit || !options.includeReadingPrompts
      ? cards.length > 0
        ? [...cards]
        : [...readings]
      : [...cards, ...readings];

  if (strategy === 'wrong-only') {
    const weakSet = new Set<string>();
    for (const sess of goal.mockSessions) {
      for (const wid of sess.weakBlockIds) weakSet.add(wid);
    }
    const filtered = pool.filter((n) => n.lapses > 0 || weakSet.has(n.blockId));
    if (filtered.length > 0) pool = filtered;
  }

  if (strategy === 'random') {
    // Deterministic-friendly Fisher-Yates shuffle
    const arr = [...pool];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j]!, arr[i]!];
    }
    return arr.slice(0, limit);
  }

  // Default: weakest predicted retrievability on exam date first (cards never reviewed -> R=0 first!)
  const examMs = Math.max(nowMs, goal.examDateMs);
  const scored = pool.map((n) => {
    const isCard = n.kind === 'item' || n.kind === 'exercise';
    const r = isCard
      ? (computeRetrievability(n.fsrs, examMs, goal.targetRetention, merged.fsrsCustomWeights) ?? 0)
      : n.reps === 0
        ? 0.1
        : Math.min(0.9, 0.35 + n.reps * 0.15);
    return { node: n, risk: 1 - r + n.lapses * 0.15 + (9 - n.effectivePriority) * 0.02 };
  });

  scored.sort((a, b) => b.risk - a.risk || a.node.blockId.localeCompare(b.node.blockId));
  return scored.slice(0, limit).map((s) => s.node);
}
