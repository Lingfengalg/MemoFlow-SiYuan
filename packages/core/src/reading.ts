import { getReadingIntervalGrowthFactor } from './priority.js';
import {
  DEFAULT_UNIFIED_FLOW_RULES,
  type IrNodeRecord,
  type UnifiedFlowRules,
} from './types.js';

const MIN_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12h floor
const MAX_INTERVAL_MS = 365 * 24 * 60 * 60 * 1000; // 1y ceiling for reading topics

export interface ReadingAdvanceResult {
  intervalMs: number;
  growthFactor: number;
  dueAt: number;
  reps: number;
  lastHandledAt: number;
}

/**
 * Advances a reading Topic or Excerpt in Foliole incremental reading style:
 * - First pass uses readingInitialIntervalMs (default 24h) scaled softly by priority.
 * - Subsequent passes multiply previous interval by priority-mapped growth factor [1.1, 1.5].
 */
export function scheduleReadingAdvance(
  node: Pick<IrNodeRecord, 'effectivePriority' | 'intervalMs' | 'reps'>,
  nowMs: number,
  rules: Pick<UnifiedFlowRules, 'readingInitialIntervalMs' | 'readingIntervalGrowthFactorRange'> = DEFAULT_UNIFIED_FLOW_RULES,
): ReadingAdvanceResult {
  const growthFactor = getReadingIntervalGrowthFactor(
    node.effectivePriority,
    rules.readingIntervalGrowthFactorRange,
  );
  const initialMs = Math.max(MIN_INTERVAL_MS, rules.readingInitialIntervalMs);
  const baseMs = node.reps <= 0 || node.intervalMs <= 0 ? initialMs : Math.max(initialMs, node.intervalMs);
  const rawNext = node.reps <= 0 ? Math.round(baseMs * growthFactor) : Math.round(baseMs * growthFactor);
  const intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, rawNext));
  return {
    intervalMs,
    growthFactor,
    dueAt: nowMs + intervalMs,
    reps: node.reps + 1,
    lastHandledAt: nowMs,
  };
}

export function scheduleReadingSnooze(
  delayDays: number,
  nowMs: number,
): { dueAt: number; postponeUntil: number } {
  const clampedDays = Math.max(1, Math.min(90, Math.round(delayDays)));
  const target = nowMs + clampedDays * 86_400_000;
  return { dueAt: target, postponeUntil: target };
}

export function isBranchInactive(
  pathNodeIds: ReadonlyArray<string>,
  inactiveRootIds: ReadonlySet<string>,
): boolean {
  for (const id of pathNodeIds) {
    if (inactiveRootIds.has(id)) return true;
  }
  return false;
}
