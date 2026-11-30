import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card,
  type Grade,
} from 'ts-fsrs';
import { getReadingIntervalGrowthFactor } from './priority.js';
import {
  DEFAULT_UNIFIED_FLOW_RULES,
  type FsrsCardSnapshot,
  type FsrsRatingValue,
  type IrNodeRecord,
  type UnifiedFlowRules,
} from './types.js';

export const LOCKED_FSRS_VERSION = 'ts-fsrs@6.0.1';
export const DEFAULT_FSRS6_WEIGHTS: readonly number[] = Object.freeze([...generatorParameters().w]);

const schedulerCache = new Map<string, ReturnType<typeof fsrs>>();

export function normalizeFsrsRetention(retention?: number): number {
  if (typeof retention !== 'number' || !Number.isFinite(retention)) return 0.9;
  return Math.max(0.75, Math.min(0.97, Math.round(retention * 100) / 100));
}

export function normalizeFsrsWeights(weights?: readonly number[] | null): number[] | undefined {
  if (!Array.isArray(weights) || weights.length !== DEFAULT_FSRS6_WEIGHTS.length) return undefined;
  const clean: number[] = [];
  for (const val of weights) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    clean.push(Number(val.toFixed(4)));
  }
  return clean;
}

function getScheduler(requestRetention?: number, customWeights?: readonly number[] | null): ReturnType<typeof fsrs> {
  const r = normalizeFsrsRetention(requestRetention);
  const w = normalizeFsrsWeights(customWeights);
  const key = `${Math.round(r * 100)}|${w ? w.join(',') : 'default'}`;
  let inst = schedulerCache.get(key);
  if (!inst) {
    inst = fsrs(
      generatorParameters({
        request_retention: r,
        maximum_interval: 36500,
        enable_fuzz: false,
        enable_short_term: true,
        ...(w ? { w } : {}),
      }),
    );
    if (schedulerCache.size > 32) schedulerCache.clear();
    schedulerCache.set(key, inst);
  }
  return inst;
}

function cardToSnapshot(card: Card): FsrsCardSnapshot {
  return {
    due: card.due.toISOString(),
    stability: Number(card.stability),
    difficulty: Number(card.difficulty),
    scheduled_days: Number(card.scheduled_days),
    learning_steps: Number(card.learning_steps ?? 0),
    reps: Number(card.reps),
    lapses: Number(card.lapses),
    state: Number(card.state),
    ...(card.last_review ? { last_review: card.last_review.toISOString() } : {}),
  };
}

function snapshotToCard(snap: FsrsCardSnapshot): Card {
  return {
    due: new Date(snap.due),
    stability: snap.stability,
    difficulty: snap.difficulty,
    scheduled_days: snap.scheduled_days,
    learning_steps: snap.learning_steps ?? 0,
    reps: snap.reps,
    lapses: snap.lapses,
    state: snap.state as State,
    last_review: snap.last_review ? new Date(snap.last_review) : undefined,
  };
}

function ratingToGrade(rating: FsrsRatingValue): Grade {
  switch (rating) {
    case 1:
      return Rating.Again;
    case 2:
      return Rating.Hard;
    case 3:
      return Rating.Good;
    case 4:
      return Rating.Easy;
  }
}

export function createInitialFsrsSnapshot(nowMs: number): FsrsCardSnapshot {
  return cardToSnapshot(createEmptyCard(new Date(nowMs)));
}

export function rateFsrsSnapshot(
  current: FsrsCardSnapshot | null | undefined,
  rating: FsrsRatingValue,
  nowMs: number,
  requestRetention?: number,
  customWeights?: readonly number[] | null,
): { card: FsrsCardSnapshot; dueAt: number; intervalMs: number } {
  const baseCard = current ? snapshotToCard(current) : createEmptyCard(new Date(nowMs));
  const outcome = getScheduler(requestRetention, customWeights).next(baseCard, new Date(nowMs), ratingToGrade(rating));
  const nextSnap = cardToSnapshot(outcome.card);
  const dueAt = outcome.card.due.getTime();
  const intervalMs = Math.max(60_000, dueAt - nowMs);
  return { card: nextSnap, dueAt, intervalMs };
}

export interface FsrsReplayEvent {
  id: string;
  reviewedAt: number;
  rating: FsrsRatingValue;
}

/**
 * Deterministic timeline replay: sorts review events by (reviewedAt ASC, id ASC)
 * and replays from an empty FSRS-6 card with fuzz disabled so multi-device merges converge bit-for-bit.
 */
export function replayFsrsTimeline(
  createdAtMs: number,
  events: ReadonlyArray<FsrsReplayEvent>,
): FsrsCardSnapshot {
  const ordered = [...events].sort((a, b) => a.reviewedAt - b.reviewedAt || a.id.localeCompare(b.id));
  let snap = createInitialFsrsSnapshot(createdAtMs);
  for (const ev of ordered) {
    snap = rateFsrsSnapshot(snap, ev.rating, ev.reviewedAt).card;
  }
  return snap;
}

export function computeRetrievability(
  snap: FsrsCardSnapshot | null | undefined,
  nowMs: number,
  requestRetention?: number,
  customWeights?: readonly number[] | null,
): number | null {
  if (!snap || snap.state === State.New || snap.reps === 0 || !snap.last_review) return null;
  try {
    const r = getScheduler(requestRetention, customWeights).retrievability(snapshotToCard(snap), new Date(nowMs));
    return typeof r === 'number' && Number.isFinite(r) ? r : null;
  } catch {
    return null;
  }
}

export function isShortTermLearningCard(snap: FsrsCardSnapshot | null | undefined): boolean {
  if (!snap) return false;
  return snap.state === State.Learning || snap.state === State.Relearning;
}

export function isLeechNode(
  node: Pick<IrNodeRecord, 'kind' | 'lapses' | 'reps' | 'fsrs'>,
  threshold = DEFAULT_UNIFIED_FLOW_RULES.leechLapseThreshold ?? 4,
): boolean {
  if (node.kind !== 'item' && node.kind !== 'exercise') return false;
  const lapses = Math.max(node.lapses ?? 0, node.fsrs?.lapses ?? 0);
  if (lapses >= Math.max(2, threshold)) return true;
  if ((node.reps ?? 0) >= 5 && (node.fsrs?.difficulty ?? 0) >= 8.5) return true;
  return false;
}

export interface ElementMetricsReport {
  fsrsStateLabel: string;
  retrievability: number | null;
  stabilityDays: number | null;
  difficulty: number | null;
  scheduledDays: number | null;
  isLeech: boolean;
  overdueMs: number;
  overduePressure: number;
  readingGrowthFactor: number;
}

export function formatFsrsStateLabel(state: number | undefined): string {
  switch (state) {
    case State.New:
      return '新卡 (New)';
    case State.Learning:
      return '短期学习 (Learning)';
    case State.Review:
      return '长期复习 (Review)';
    case State.Relearning:
      return '遗忘重学 (Relearning)';
    default:
      return '渐进阅读';
  }
}

export function inspectElementMetrics(
  node: IrNodeRecord,
  nowMs: number,
  rules: Partial<UnifiedFlowRules> = DEFAULT_UNIFIED_FLOW_RULES,
): ElementMetricsReport {
  const merged = { ...DEFAULT_UNIFIED_FLOW_RULES, ...rules };
  const effDue =
    node.dueAt === null
      ? null
      : node.postponeUntil === null
        ? node.dueAt
        : Math.max(node.dueAt, node.postponeUntil);
  const overdueMs = effDue === null ? 0 : Math.max(0, nowMs - effDue);
  const baseInterval = Math.max(merged.readingInitialIntervalMs, node.intervalMs || 0);
  const overduePressure = effDue === null ? 0 : overdueMs / Math.max(1, baseInterval);
  const isCard = node.kind === 'item' || node.kind === 'exercise';
  const r = isCard
    ? computeRetrievability(node.fsrs, nowMs, merged.fsrsRequestRetention, merged.fsrsCustomWeights)
    : null;

  return {
    fsrsStateLabel: isCard ? formatFsrsStateLabel(node.fsrs?.state) : node.kind === 'excerpt' ? '渐进摘录' : '渐进原文',
    retrievability: r,
    stabilityDays: isCard && node.fsrs ? Number(node.fsrs.stability.toFixed(2)) : null,
    difficulty: isCard && node.fsrs ? Number(node.fsrs.difficulty.toFixed(2)) : null,
    scheduledDays: isCard && node.fsrs ? node.fsrs.scheduled_days : null,
    isLeech: isLeechNode(node, merged.leechLapseThreshold),
    overdueMs,
    overduePressure: Number(overduePressure.toFixed(3)),
    readingGrowthFactor: getReadingIntervalGrowthFactor(
      node.effectivePriority,
      merged.readingIntervalGrowthFactorRange,
    ),
  };
}

export function previewFsrsIntervals(
  current: FsrsCardSnapshot | null | undefined,
  nowMs: number,
  requestRetention?: number,
  customWeights?: readonly number[] | null,
): Record<FsrsRatingValue, { dueAt: number; label: string }> {
  const ratings: FsrsRatingValue[] = [1, 2, 3, 4];
  const out = {} as Record<FsrsRatingValue, { dueAt: number; label: string }>;
  for (const r of ratings) {
    const res = rateFsrsSnapshot(current, r, nowMs, requestRetention, customWeights);
    out[r] = { dueAt: res.dueAt, label: formatIntervalShort(res.dueAt - nowMs) };
  }
  return out;
}

export function formatIntervalShort(deltaMs: number): string {
  const mins = Math.max(1, Math.round(deltaMs / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(deltaMs / 86_400_000);
  if (days < 30) return `${days}d`;
  const months = Number((days / 30).toFixed(1));
  if (months < 12) return `${months}mo`;
  return `${Number((days / 365).toFixed(1))}y`;
}
