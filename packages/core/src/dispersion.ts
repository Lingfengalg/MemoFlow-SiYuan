import { DEFAULT_UNIFIED_FLOW_RULES } from './types.js';

export interface DispersionCandidate {
  id: string;
  dueAt: number | null;
  intervalMs: number;
  priority: number;
  pathNodeIds: readonly string[];
  /** Optional book/parent container ID to preserve strict chapter order within the same book */
  bookGroupId?: string | null;
  /** Optional 1-based sequential chapter/section index inside bookGroupId */
  sequenceOrder?: number | null;
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const cmp = (a[i] ?? '').localeCompare(b[i] ?? '');
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

function sharedPrefixDepth(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  let depth = 0;
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) depth += 1;
    else break;
  }
  return depth;
}

/**
 * Computes Foliole-style relative overdue pressure:
 *   pressure = max(0, nowMs - dueAt) / max(intervalMs, readingInitialIntervalMs)
 * Orders by: lower priority number first (0..9), higher relative overdue pressure first,
 * earlier dueAt first, deterministic path + id tie-breaker.
 */
export function sortByPriorityAndOverduePressure<T extends DispersionCandidate>(
  entries: ReadonlyArray<T>,
  nowMs: number,
  initialIntervalMs: number = DEFAULT_UNIFIED_FLOW_RULES.readingInitialIntervalMs,
): T[] {
  if (entries.length < 2) return [...entries];
  const scored = entries.map((entry) => {
    const effInterval = entry.intervalMs >= initialIntervalMs ? entry.intervalMs : initialIntervalMs;
    const pressure =
      entry.dueAt === null ? 0 : Math.max(0, nowMs - entry.dueAt) / Math.max(1, effInterval);
    return { entry, pressure };
  });

  scored.sort((a, b) => {
    if (a.entry.priority !== b.entry.priority) return a.entry.priority - b.entry.priority;
    // Within the SAME book/split-document, ALWAYS preserve strict front-to-back chapter order!
    if (
      a.entry.bookGroupId &&
      a.entry.bookGroupId === b.entry.bookGroupId &&
      a.entry.sequenceOrder != null &&
      b.entry.sequenceOrder != null &&
      a.entry.sequenceOrder !== b.entry.sequenceOrder
    ) {
      return a.entry.sequenceOrder - b.entry.sequenceOrder;
    }
    const pDiff = b.pressure - a.pressure;
    if (Math.abs(pDiff) > 1e-9) return pDiff;
    const da = a.entry.dueAt ?? 0;
    const db = b.entry.dueAt ?? 0;
    if (da !== db) return da - db;
    if (
      a.entry.sequenceOrder != null &&
      b.entry.sequenceOrder != null &&
      a.entry.sequenceOrder !== b.entry.sequenceOrder
    ) {
      return a.entry.sequenceOrder - b.entry.sequenceOrder;
    }
    const pathCmp = comparePaths(a.entry.pathNodeIds, b.entry.pathNodeIds);
    if (pathCmp !== 0) return pathCmp;
    return a.entry.id.localeCompare(b.entry.id);
  });

  return scored.map((s) => s.entry);
}

/**
 * Foliole-style hierarchical dispersion (interleaving):
 * Within each priority band, greedily picks the next candidate that minimizes shared ancestor depth
 * with the previously emitted material so sibling excerpts from the same chapter/book are spread out
 * rather than clustered back-to-back.
 */
export function disperseMaterialsHierarchically<T extends DispersionCandidate>(
  orderedEntries: ReadonlyArray<T>,
  windowSize: number = 12,
): T[] {
  if (orderedEntries.length <= 2) return [...orderedEntries];

  // Preserve strict priority band boundaries (0 first, then 1, ..., 9)
  const bands = new Map<number, T[]>();
  for (const item of orderedEntries) {
    const list = bands.get(item.priority) ?? [];
    list.push(item);
    bands.set(item.priority, list);
  }

  const out: T[] = [];
  const sortedPriorities = [...bands.keys()].sort((a, b) => a - b);

  for (const prio of sortedPriorities) {
    const pool = [...(bands.get(prio) ?? [])];
    while (pool.length > 0) {
      if (out.length === 0) {
        out.push(pool.shift()!);
        continue;
      }
      const prev = out[out.length - 1]!;
      const limit = Math.min(pool.length, Math.max(2, windowSize));
      let bestIdx = 0;
      let bestDepth = sharedPrefixDepth(prev.pathNodeIds, pool[0]!.pathNodeIds);

      for (let i = 1; i < limit; i++) {
        const d = sharedPrefixDepth(prev.pathNodeIds, pool[i]!.pathNodeIds);
        if (d < bestDepth) {
          bestDepth = d;
          bestIdx = i;
          if (bestDepth === 0) break; // Different top-level notebook/root -> optimal!
        }
      }
      out.push(pool.splice(bestIdx, 1)[0]!);
    }
  }

  return out;
}
