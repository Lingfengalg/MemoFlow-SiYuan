import type { ActivityEvent } from './types.js';

export interface HeatmapDayCell {
  dayKey: string;
  score: number;
  level: 0 | 1 | 2 | 3 | 4;
  eventsCount: number;
}

export interface HeatmapSummary {
  todayKey: string;
  dailyTarget: number;
  todayScore: number;
  todayCompleted: boolean;
  todayRemaining: number;
  currentStreak: number;
  longestStreak: number;
  days: HeatmapDayCell[];
}

export function mapScoreToLuoguLevel(score: number): 0 | 1 | 2 | 3 | 4 {
  if (score <= 0) return 0;
  if (score < 10) return 1;
  if (score < 25) return 2;
  if (score < 50) return 3;
  return 4;
}

/**
 * Computes YYYY-MM-DD study day key with Luogu-style 04:00 cutoff in the specified timezone.
 * Timestamps before cutoffHour belong to the previous calendar day.
 */
export function computeStudyDayKey(
  utcMs: number,
  timeZone: string = 'Asia/Shanghai',
  cutoffHour: number = 4,
): string {
  const shifted = new Date(utcMs - cutoffHour * 3_600_000);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(shifted);
}

function addDaysToKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  const yy = String(dt.getUTCFullYear()).padStart(4, '0');
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function buildHeatmapSummary(input: {
  events: ReadonlyArray<ActivityEvent>;
  todayKey: string;
  numDays?: number;
  dailyTarget?: number;
}): HeatmapSummary {
  const numDays = Math.max(7, Math.min(365, input.numDays ?? 140));
  const dailyTarget = Math.max(1, input.dailyTarget ?? 20);

  // Deduplicate by id and cap advance_reading per (blockId, studyDayKey) to max 2/day
  const seenIds = new Set<string>();
  const advanceCounts = new Map<string, number>();
  const dayScores = new Map<string, { score: number; count: number }>();

  const ordered = [...input.events].sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );

  for (const ev of ordered) {
    if (seenIds.has(ev.id)) continue;
    seenIds.add(ev.id);
    if (ev.type === 'advance_reading' && ev.blockId) {
      const capKey = `${ev.studyDayKey}::${ev.blockId}`;
      const used = advanceCounts.get(capKey) ?? 0;
      if (used >= 2) continue;
      advanceCounts.set(capKey, used + 1);
    }
    const prev = dayScores.get(ev.studyDayKey) ?? { score: 0, count: 0 };
    prev.score += Math.max(0, ev.score);
    prev.count += 1;
    dayScores.set(ev.studyDayKey, prev);
  }

  const days: HeatmapDayCell[] = [];
  for (let offset = -(numDays - 1); offset <= 0; offset++) {
    const key = addDaysToKey(input.todayKey, offset);
    const agg = dayScores.get(key) ?? { score: 0, count: 0 };
    days.push({
      dayKey: key,
      score: agg.score,
      level: mapScoreToLuoguLevel(agg.score),
      eventsCount: agg.count,
    });
  }

  // Current streak: count backwards from today (or yesterday if today hasn't reached target yet)
  const completedSet = new Set<string>();
  for (const [k, v] of dayScores.entries()) {
    if (v.score >= dailyTarget) completedSet.add(k);
  }

  let currentStreak = 0;
  let cursor = completedSet.has(input.todayKey) ? input.todayKey : addDaysToKey(input.todayKey, -1);
  while (completedSet.has(cursor)) {
    currentStreak += 1;
    cursor = addDaysToKey(cursor, -1);
  }

  // Longest streak across all recorded days
  const allCompleted = [...completedSet].sort();
  let longestStreak = 0;
  let run = 0;
  let prevDay: string | null = null;
  for (const k of allCompleted) {
    if (prevDay && addDaysToKey(prevDay, 1) === k) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longestStreak) longestStreak = run;
    prevDay = k;
  }

  const todayScore = dayScores.get(input.todayKey)?.score ?? 0;
  return {
    todayKey: input.todayKey,
    dailyTarget,
    todayScore,
    todayCompleted: todayScore >= dailyTarget,
    todayRemaining: Math.max(0, dailyTarget - todayScore),
    currentStreak,
    longestStreak,
    days,
  };
}
