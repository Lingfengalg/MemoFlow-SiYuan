import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card,
  type Grade,
} from 'ts-fsrs';
import type { FsrsCardSnapshot, FsrsRatingValue } from './types.js';

export const LOCKED_FSRS_VERSION = 'ts-fsrs@6.0.1';

const DEFAULT_PARAMS = generatorParameters({
  request_retention: 0.9,
  maximum_interval: 36500,
  enable_fuzz: false,
  enable_short_term: true,
});

const scheduler = fsrs(DEFAULT_PARAMS);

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
): { card: FsrsCardSnapshot; dueAt: number; intervalMs: number } {
  const baseCard = current ? snapshotToCard(current) : createEmptyCard(new Date(nowMs));
  const outcome = scheduler.next(baseCard, new Date(nowMs), ratingToGrade(rating));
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
): number | null {
  if (!snap || snap.state === State.New || snap.reps === 0) return null;
  const r = scheduler.retrievability(snapshotToCard(snap), new Date(nowMs));
  return typeof r === 'number' && Number.isFinite(r) ? r : null;
}

export function isShortTermLearningCard(snap: FsrsCardSnapshot | null | undefined): boolean {
  if (!snap) return false;
  return snap.state === State.Learning || snap.state === State.Relearning;
}

export function previewFsrsIntervals(
  current: FsrsCardSnapshot | null | undefined,
  nowMs: number,
): Record<FsrsRatingValue, { dueAt: number; label: string }> {
  const ratings: FsrsRatingValue[] = [1, 2, 3, 4];
  const out = {} as Record<FsrsRatingValue, { dueAt: number; label: string }>;
  for (const r of ratings) {
    const res = rateFsrsSnapshot(current, r, nowMs);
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
