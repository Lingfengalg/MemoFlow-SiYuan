import {
  DEFAULT_UNIFIED_FLOW_RULES,
  type PushQueueMixRatio,
  type PushQueuePriority,
  type PushQueueStream,
  type ReadingIntervalGrowthFactorRange,
  type RegularPushQueuePriority,
} from './types.js';

export function isAbsolutePriority(priority: PushQueuePriority): boolean {
  return priority === 0;
}

export function normalizePriority(
  value: unknown,
  fallback: PushQueuePriority = DEFAULT_UNIFIED_FLOW_RULES.defaultPriority,
): PushQueuePriority {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.round(value);
  if (rounded <= 0) return 0;
  if (rounded >= 9) return 9;
  return rounded as PushQueuePriority;
}

export function normalizeRegularPriority(
  value: unknown,
  fallback: RegularPushQueuePriority = DEFAULT_UNIFIED_FLOW_RULES.defaultPriority,
): RegularPushQueuePriority {
  const p = normalizePriority(value, fallback);
  return p === 0 ? fallback : (p as RegularPushQueuePriority);
}

/**
 * Resolves effective priority along [self, parent, ..., doc, notebook] chain.
 * Matches Foliole's inherited priority semantics so child extracts inherit parent priority automatically.
 */
export function resolveInheritedPriority(
  priorityChain: ReadonlyArray<number | null | undefined>,
  fallback: PushQueuePriority = DEFAULT_UNIFIED_FLOW_RULES.defaultPriority,
): PushQueuePriority {
  for (const candidate of priorityChain) {
    if (candidate !== null && candidate !== undefined && Number.isFinite(candidate)) {
      return normalizePriority(candidate, fallback);
    }
  }
  return fallback;
}

/**
 * Maps priority (0..9) -> reading interval growth factor.
 * Priority 0 (Absolute): tighter 1.08x follow-up.
 * Priority 1..9: linear interpolation across [min, max] (default 1.10x .. 1.50x), matching Foliole.
 */
export function getReadingIntervalGrowthFactor(
  priority: PushQueuePriority,
  range: ReadingIntervalGrowthFactorRange = DEFAULT_UNIFIED_FLOW_RULES.readingIntervalGrowthFactorRange,
): number {
  const min = Number.isFinite(range.min) && range.min >= 1.01 ? range.min : 1.1;
  const max = Number.isFinite(range.max) && range.max >= min ? range.max : Math.max(min, 1.5);
  if (priority === 0) {
    return Number(Math.max(1.05, min - 0.02).toFixed(2));
  }
  const mapped = min + ((priority - 1) * (max - min)) / 8;
  return Number(mapped.toFixed(2));
}

/**
 * Builds an alternating mix cycle from { reading, fsrs } ratio (default 1:5).
 * Example: { reading: 1, fsrs: 5 } -> ['reading', 'fsrs', 'fsrs', 'fsrs', 'fsrs', 'fsrs'].
 */
export function buildQueueMixCycle(
  ratio: PushQueueMixRatio = DEFAULT_UNIFIED_FLOW_RULES.queueMixRatio,
): PushQueueStream[] {
  const reading = Math.max(0, Math.min(20, Math.round(ratio.reading)));
  const fsrs = Math.max(0, Math.min(50, Math.round(ratio.fsrs)));
  if (reading === 0 && fsrs === 0) return ['reading', 'fsrs'];
  if (reading === 0) return ['fsrs'];
  if (fsrs === 0) return ['reading'];

  // Evenly distribute reading slots across the cycle using Bresenham-style pacing
  const total = reading + fsrs;
  const cycle: PushQueueStream[] = [];
  let readingEmitted = 0;
  for (let i = 0; i < total; i++) {
    const targetReading = Math.floor(((i + 1) * reading) / total);
    if (i === 0 || targetReading > readingEmitted) {
      if (readingEmitted < reading) {
        cycle.push('reading');
        readingEmitted += 1;
        continue;
      }
    }
    cycle.push('fsrs');
  }
  return cycle;
}
