export const PUSH_QUEUE_PRIORITIES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export const REGULAR_PUSH_QUEUE_PRIORITIES = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

export type PushQueuePriority = (typeof PUSH_QUEUE_PRIORITIES)[number];
export type RegularPushQueuePriority = (typeof REGULAR_PUSH_QUEUE_PRIORITIES)[number];

export type NodeKind = 'topic' | 'excerpt' | 'item' | 'exercise';
export type NodeLifecycle = 'active' | 'dismissed' | 'inactive' | 'draft';
export type ReadingMode = 'sequential' | 'incremental';
export type PushQueueStream = 'reading' | 'fsrs';
export type ReviewSessionMode = 'recommended' | 'review-first' | 'reading-only';
export type ClozeKind = 'qa' | 'text' | 'formula' | 'image';
export type FsrsRatingValue = 1 | 2 | 3 | 4;

export interface PushQueueMixRatio {
  reading: number;
  fsrs: number;
}

export interface ReadingIntervalGrowthFactorRange {
  min: number;
  max: number;
}

export interface UnifiedFlowRules {
  defaultPriority: RegularPushQueuePriority;
  queueMixRatio: PushQueueMixRatio;
  readingInitialIntervalMs: number;
  readingIntervalGrowthFactorRange: ReadingIntervalGrowthFactorRange;
  dailyReadingBudget: number;
  dailyFsrsBudget: number;
  studyTz: string;
  cutoffHour: number;
  dailyStreakTarget: number;
  /** FSRS target retention rate (0.75 ~ 0.97, default 0.90) */
  fsrsRequestRetention?: number;
  /** Optional personalized 21-parameter FSRS-6 weights fitted from user reviewLogs */
  fsrsCustomWeights?: number[] | null;
  /** Daily available study time target in minutes for smart time-budget triage (default 45m) */
  dailyTimeBudgetMinutes?: number;
  /** Lapses threshold to flag an item as a Leech (default 4) */
  leechLapseThreshold?: number;
}

export interface FsrsCardSnapshot {
  due: string;
  stability: number;
  difficulty: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: number; // 0=New, 1=Learning, 2=Review, 3=Relearning
  last_review?: string;
}

export interface FormulaClozeRange {
  start: number;
  end: number;
  group: number;
  hint?: string;
}

export interface FormulaClozeSpec {
  latex: string;
  displayMode?: boolean;
  ranges: FormulaClozeRange[];
}

export interface ImageClozeMask {
  id: string;
  /** Normalized 0..1 coordinates relative to image dimensions */
  x: number;
  y: number;
  w: number;
  h: number;
  group: number;
  label?: string;
}

export interface ImageClozeSpec {
  assetPath: string;
  masks: ImageClozeMask[];
  hideAllGuessOne?: boolean;
}

export interface SourceAnchorRef {
  notebookId?: string;
  docId?: string;
  blockId?: string;
  pdfAsset?: string | null;
  pdfPage?: number | null;
  quote?: string;
}

export interface IrNodeRecord {
  blockId: string;
  rootDocId: string;
  notebookId: string;
  parentBlockId: string | null;
  /** Hierarchical path from notebook -> doc -> ancestors -> blockId for dispersion */
  pathNodeIds: string[];
  title: string;
  kind: NodeKind;
  lifecycle: NodeLifecycle;
  /** Null means inherit from parent chain */
  explicitPriority: PushQueuePriority | null;
  /** Resolved effective priority (0 = absolute top, 1..9 regular) */
  effectivePriority: PushQueuePriority;
  createdAt: number;
  dueAt: number | null;
  postponeUntil: number | null;
  intervalMs: number;
  reps: number;
  lapses: number;
  lastHandledAt: number | null;
  /** Optional reading progress bookmark inside a long Topic */
  readingScrollRatio?: number;
  readingAnchorBlockId?: string | null;
  /** Optional quick bookmark note for resuming reading */
  readingNote?: string;
  /** Optional 1-based chapter/section order inside a sequential book or split document */
  sequenceOrder?: number;
  /**
   * 'sequential': linear textbook chapter — read front-to-back once (finish -> dismiss & unlock next chapter;
   *   only your extracted excerpts, annotations & flashcards enter spaced repetition!).
   * 'incremental': classic SuperMemo/Foliole topic that cycles back repeatedly.
   */
  readingMode?: ReadingMode;
  /** Exact quotes already extracted/clozed from this Topic so prose can highlight them (anti-duplicate IR) */
  extractedQuotes?: string[];
  /** FSRS card snapshot (for item / exercise) */
  fsrs?: FsrsCardSnapshot | null;
  /** Card rendering details */
  clozeKind?: ClozeKind;
  clozeGroup?: number;
  frontMd?: string;
  backMd?: string;
  formulaCloze?: FormulaClozeSpec | null;
  imageCloze?: ImageClozeSpec | null;
  /** Prerequisite topic/excerpt blockIds that should be digested/reviewed before exercise unlocks */
  prereqBlockIds?: string[];
  sourceAnchor?: SourceAnchorRef | null;
}

export interface DiveCollection {
  id: string;
  name: string;
  description: string;
  /** Block IDs, Doc IDs, or Notebook IDs included in this Dive */
  sourceIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface MockExamAnswerRecord {
  blockId: string;
  title: string;
  rating: FsrsRatingValue;
  spentSec: number;
}

export interface MockExamSessionRecord {
  id: string;
  goalId: string;
  startedAt: number;
  finishedAt: number;
  durationLimitSec: number;
  elapsedSec: number;
  totalQuestions: number;
  correctCount: number;
  scorePct: number;
  weakBlockIds: string[];
  syncedToFsrs: boolean;
  answers: MockExamAnswerRecord[];
}

export interface ExamGoal {
  id: string;
  name: string;
  description: string;
  /** Target exam timestamp (UTC ms) */
  examDateMs: number;
  /** Priority assigned to goal materials (default 1; auto-protected from defer) */
  targetPriority: PushQueuePriority;
  /** Elevated target retention for exam materials (default 0.94) */
  targetRetention: number;
  /** Selected Notebook IDs, Dive IDs, Doc IDs, or Block IDs included in the exam syllabus */
  sourceIds: string[];
  /** Daily minutes dedicated to this exam */
  dailyMinutesBudget: number;
  /** Buffer days reserved before exam date for final mock tests & review (default 2) */
  bufferDaysBeforeExam: number;
  createdAt: number;
  updatedAt: number;
  mockSessions: MockExamSessionRecord[];
}

export interface ReadingAnchorPayload {
  id: string;
  blockId: string;
  rootDocId: string;
  notebookId: string;
  title: string;
  selectedText: string;
  surroundingMarkdown: string;
  /** Relative SiYuan asset paths like assets/formula-xxx.png */
  assetImages: string[];
  pdfAsset?: string | null;
  pdfPage?: number | null;
  userQuestion: string;
  capturedAt: number;
}

export interface DraftCardRecord {
  id: string;
  idempotencyKey: string;
  sourceBlockId: string;
  parentDocId: string;
  notebookId: string;
  title: string;
  clozeKind: ClozeKind;
  frontMd: string;
  backMd: string;
  formulaCloze?: FormulaClozeSpec | null;
  imageCloze?: ImageClozeSpec | null;
  priority: PushQueuePriority;
  aiNote?: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'discarded';
  approvedBlockId?: string | null;
}

export interface AiExplanationRecord {
  id: string;
  sourceBlockId: string;
  rootDocId: string;
  title: string;
  pdfAsset?: string | null;
  pdfPage?: number | null;
  userQuestion?: string;
  explanationMd: string;
  siyuanBlockId?: string | null;
  createdAt: number;
}

export interface NativePdfAnnotation {
  id: string;
  pdfAsset: string;
  /** 1-based PDF page number */
  page: number;
  content: string;
  color: string;
  isRect: boolean;
  rect?: [number, number, number, number] | null;
}

export type ActivityEventType =
  | 'review_item'
  | 'advance_reading'
  | 'extract_create'
  | 'cloze_create'
  | 'focus_chunk';

export interface ActivityEvent {
  id: string;
  studyDayKey: string;
  type: ActivityEventType;
  blockId?: string | null;
  score: number;
  createdAt: number;
}

export interface ReviewLogEntry {
  id: string;
  blockId: string;
  studyDayKey: string;
  reviewedAt: number;
  rating: FsrsRatingValue;
  stateBefore: number;
  scheduledDaysAfter: number;
}

export const DEFAULT_ACTIVITY_SCORES: Readonly<Record<ActivityEventType, number>> = Object.freeze({
  review_item: 3,
  advance_reading: 4,
  extract_create: 3,
  cloze_create: 4,
  focus_chunk: 5,
});

export interface AutomationConfig {
  /** Automatically sync active SiYuan block/selection/images to Antigravity MCP anchor */
  autoTrackAnchor: boolean;
  /** Debounce delay for auto-tracking anchor in ms */
  autoTrackDebounceMs: number;
  /** Notebook IDs whose new documents/excerpts are automatically enrolled into MemoFlow */
  watchedNotebookIds: string[];
  /** Specific root document IDs whose new sub-documents/blocks are automatically enrolled */
  watchedRootDocIds: string[];
  /** Default priority for auto-enrolled notes when no parent priority exists */
  autoEnrollDefaultPriority: PushQueuePriority;
  /** Automatically run gentle postpone once per study day when low-priority backlog exceeds threshold */
  autoPostponeEnabled: boolean;
  autoPostponeThreshold: number;
  lastAutoPostponeDayKey: string | null;
}

export const DEFAULT_AUTOMATION_CONFIG: Readonly<AutomationConfig> = Object.freeze({
  autoTrackAnchor: true,
  autoTrackDebounceMs: 900,
  watchedNotebookIds: [],
  watchedRootDocIds: [],
  autoEnrollDefaultPriority: 4,
  autoPostponeEnabled: true,
  autoPostponeThreshold: 25,
  lastAutoPostponeDayKey: null,
});

export const DEFAULT_UNIFIED_FLOW_RULES: Readonly<UnifiedFlowRules> = Object.freeze({
  defaultPriority: 5,
  queueMixRatio: Object.freeze({ reading: 1, fsrs: 5 }),
  readingInitialIntervalMs: 24 * 60 * 60 * 1000,
  readingIntervalGrowthFactorRange: Object.freeze({ min: 1.1, max: 1.5 }),
  dailyReadingBudget: 12,
  dailyFsrsBudget: 40,
  studyTz: 'Asia/Shanghai',
  cutoffHour: 4,
  dailyStreakTarget: 20,
  fsrsRequestRetention: 0.9,
  fsrsCustomWeights: null,
  dailyTimeBudgetMinutes: 45,
  leechLapseThreshold: 4,
});
