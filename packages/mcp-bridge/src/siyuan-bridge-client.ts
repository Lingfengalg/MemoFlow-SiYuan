import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildHeatmapSummary,
  composeUnifiedFlowQueue,
  computeStudyDayKey,
  DEFAULT_UNIFIED_FLOW_RULES,
  normalizePriority,
  type AiExplanationRecord,
  type ClozeKind,
  type DraftCardRecord,
  type FormulaClozeSpec,
  type IrNodeRecord,
  type PushQueuePriority,
  type ReadingAnchorPayload,
  type UnifiedFlowRules,
} from '@memoflow-siyuan/core';

const PETAL_BASE = '/data/storage/petal/memoflow-siyuan';
const STATE_FILE = `${PETAL_BASE}/state.json`;
const ACTIVE_ANCHOR_FILE = `${PETAL_BASE}/active-anchor.json`;
const DRAFTS_FILE = `${PETAL_BASE}/drafts.json`;
const EXPLANATIONS_FILE = `${PETAL_BASE}/explanations.json`;

interface PersistedStateShape {
  rules?: Partial<UnifiedFlowRules>;
  nodes?: Record<string, IrNodeRecord>;
  dives?: Record<string, { id: string; name: string; sourceIds: string[] }>;
  inactiveRootIds?: string[];
  activityEvents?: Array<{
    id: string;
    studyDayKey: string;
    type: 'review_item' | 'advance_reading' | 'extract_create' | 'cloze_create' | 'focus_chunk';
    blockId?: string | null;
    score: number;
    createdAt: number;
  }>;
}

export interface SiYuanBridgeOptions {
  baseUrl?: string;
  token?: string;
  dataDir?: string;
}

function guessImageMime(assetPath: string): string {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

export class SiYuanMcpBridgeClient {
  public baseUrl: string;
  private token: string;
  private readonly configFilePath: string | null;

  constructor(options: SiYuanBridgeOptions = {}) {
    this.configFilePath = options.dataDir ? join(options.dataDir, 'connection.json') : null;
    const saved = this.loadSavedConfig();
    this.baseUrl = (options.baseUrl ?? process.env.SIYUAN_API_URL ?? saved?.apiUrl ?? 'http://127.0.0.1:6806').replace(/\/+$/, '');
    this.token = options.token ?? process.env.SIYUAN_API_TOKEN ?? saved?.apiToken ?? '';
  }

  private loadSavedConfig(): { apiUrl?: string; apiToken?: string } | null {
    if (!this.configFilePath || !existsSync(this.configFilePath)) return null;
    try {
      return JSON.parse(readFileSync(this.configFilePath, 'utf8')) as { apiUrl?: string; apiToken?: string };
    } catch {
      return null;
    }
  }

  public async configureConnection(apiUrl: string, apiToken: string): Promise<{ ok: true; apiUrl: string; version: string }> {
    const cleanUrl = apiUrl.trim().replace(/\/+$/, '');
    const cleanToken = apiToken.trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      throw new Error('apiUrl 必须以 http:// 或 https:// 开头，例如 http://127.0.0.1:6806');
    }
    const resp = await fetch(`${cleanUrl}/api/system/version`, {
      method: 'POST',
      headers: {
        ...(cleanToken ? { Authorization: `Token ${cleanToken}` } : {}),
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    if (!resp.ok) {
      throw new Error(`无法连接到思源 ${cleanUrl} (HTTP ${resp.status})，请检查思源是否已运行、端口与 Token 是否正确`);
    }
    const json = (await resp.json()) as { code: number; msg: string; data: string };
    if (json.code !== 0) {
      throw new Error(`思源接口鉴权失败 (${json.code}): ${json.msg}`);
    }
    // Also verify authenticated endpoint (/api/notebook/lsNotebooks)
    const nbResp = await fetch(`${cleanUrl}/api/notebook/lsNotebooks`, {
      method: 'POST',
      headers: {
        ...(cleanToken ? { Authorization: `Token ${cleanToken}` } : {}),
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    if (nbResp.status === 401) {
      throw new Error('API Token 校验失败（HTTP 401），请从思源「设置 → 关于 → API token」重新复制。');
    }

    this.baseUrl = cleanUrl;
    this.token = cleanToken;
    if (this.configFilePath) {
      mkdirSync(dirname(this.configFilePath), { recursive: true });
      writeFileSync(
        this.configFilePath,
        JSON.stringify({ apiUrl: cleanUrl, apiToken: cleanToken, updatedAt: Date.now() }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );
    }
    return { ok: true, apiUrl: cleanUrl, version: String(json.data ?? 'unknown') };
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.token ? { Authorization: `Token ${this.token}` } : {}),
      ...extra,
    };
  }

  private async postJson<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(`SiYuan ${endpoint} HTTP ${resp.status} (请确认思源笔记已启动且 SIYUAN_API_TOKEN 正确)`);
    }
    const json = (await resp.json()) as { code: number; msg: string; data: T };
    if (json.code !== 0) {
      throw new Error(`SiYuan ${endpoint} error (${json.code}): ${json.msg}`);
    }
    return json.data;
  }

  public async getFileText(path: string): Promise<string | null> {
    const resp = await fetch(`${this.baseUrl}/api/file/getFile`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path }),
    });
    if (resp.status === 404 || resp.status === 202) return null;
    const text = await resp.text();
    if (text.startsWith('{"code":404') || text.startsWith('{"code": 404')) return null;
    return text;
  }

  public async getFileBase64(path: string): Promise<{ base64: string; mimeType: string; bytes: number } | null> {
    const normalized = path.startsWith('/data/') ? path : `/data/${path.replace(/^\/+/, '')}`;
    const resp = await fetch(`${this.baseUrl}/api/file/getFile`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: normalized }),
    });
    if (!resp.ok || resp.status === 202) return null;
    const ct = resp.headers.get('content-type') ?? '';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (ct.includes('application/json') && buf.toString('utf8', 0, 20).includes('"code":404')) {
      return null;
    }
    // Cap individual image size at 8MB to stay well within MCP message limits
    if (buf.byteLength === 0 || buf.byteLength > 8 * 1024 * 1024) return null;
    return {
      base64: buf.toString('base64'),
      mimeType: guessImageMime(normalized),
      bytes: buf.byteLength,
    };
  }

  public async putFileText(path: string, content: string): Promise<void> {
    const form = new FormData();
    form.append('path', path);
    form.append('isDir', 'false');
    form.append('modTime', String(Math.floor(Date.now() / 1000)));
    form.append('file', new Blob([content], { type: 'application/json; charset=utf-8' }), 'data.json');
    const resp = await fetch(`${this.baseUrl}/api/file/putFile`, {
      method: 'POST',
      headers: this.headers(),
      body: form,
    });
    if (!resp.ok) throw new Error(`SiYuan putFile(${path}) HTTP ${resp.status}`);
    const json = (await resp.json()) as { code: number; msg: string };
    if (json.code !== 0) throw new Error(`SiYuan putFile(${path}) failed (${json.code}): ${json.msg}`);
  }

  public async getActiveReadingAnchor(): Promise<{
    anchor: ReadingAnchorPayload | null;
    images: Array<{ assetPath: string; base64: string; mimeType: string; bytes: number }>;
  }> {
    const raw = await this.getFileText(ACTIVE_ANCHOR_FILE);
    if (!raw) return { anchor: null, images: [] };
    const anchor = JSON.parse(raw) as ReadingAnchorPayload | null;
    if (!anchor) return { anchor: null, images: [] };

    const images: Array<{ assetPath: string; base64: string; mimeType: string; bytes: number }> = [];
    for (const assetPath of (anchor.assetImages ?? []).slice(0, 4)) {
      const loaded = await this.getFileBase64(assetPath);
      if (loaded) images.push({ assetPath, ...loaded });
    }
    return { anchor, images };
  }

  public async searchKnowledge(query: string, limit = 15): Promise<
    Array<{ id: string; rootId: string; hpath: string; type: string; content: string }>
  > {
    const clean = query.trim().replace(/'/g, "''");
    if (!clean) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));
    const rows = await this.postJson<
      Array<{ id: string; root_id: string; hpath: string; type: string; content: string }> | null
    >('/api/query/sql', {
      stmt: `SELECT id, root_id, hpath, type, content FROM blocks WHERE content LIKE '%${clean}%' OR markdown LIKE '%${clean}%' ORDER BY updated DESC LIMIT ${safeLimit}`,
    });
    return (rows ?? []).map((r) => ({
      id: r.id,
      rootId: r.root_id,
      hpath: r.hpath,
      type: r.type,
      content: (r.content ?? '').slice(0, 320),
    }));
  }

  public async proposeDraftCards(input: {
    idempotencyKey: string;
    sourceBlockId?: string;
    cards: Array<{
      title: string;
      clozeKind?: ClozeKind;
      frontMd: string;
      backMd: string;
      formulaCloze?: FormulaClozeSpec | null;
      priority?: number;
      aiNote?: string;
    }>;
  }): Promise<{ createdCount: number; replayed: boolean; draftIds: string[] }> {
    const raw = await this.getFileText(DRAFTS_FILE);
    let drafts: DraftCardRecord[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { drafts?: DraftCardRecord[] } | DraftCardRecord[];
        drafts = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.drafts) ? parsed.drafts : [];
      } catch {
        drafts = [];
      }
    }

    const existing = drafts.filter((d) => d.idempotencyKey === input.idempotencyKey);
    if (existing.length > 0) {
      return {
        createdCount: 0,
        replayed: true,
        draftIds: existing.map((d) => d.id),
      };
    }

    const anchorWrap = await this.getActiveReadingAnchor();
    const anchor = anchorWrap.anchor;
    const sourceBlockId = input.sourceBlockId || anchor?.blockId || '';
    const parentDocId = anchor?.rootDocId || sourceBlockId;
    const notebookId = anchor?.notebookId || '';
    if (!sourceBlockId) {
      throw new Error('缺少 sourceBlockId 且思源内尚无已捕获的伴读锚点，请先在思源中捕获伴读锚点或显式传入 sourceBlockId');
    }

    const now = Date.now();
    const createdIds: string[] = [];
    for (let i = 0; i < input.cards.length; i++) {
      const c = input.cards[i]!;
      const id = `drf_${now.toString(36)}_${i}_${Math.random().toString(36).slice(2, 7)}`;
      const rec: DraftCardRecord = {
        id,
        idempotencyKey: input.idempotencyKey,
        sourceBlockId,
        parentDocId,
        notebookId,
        title: c.title.trim(),
        clozeKind: c.clozeKind ?? (c.formulaCloze ? 'formula' : c.frontMd.includes('{{c') ? 'text' : 'qa'),
        frontMd: c.frontMd.trim(),
        backMd: c.backMd.trim(),
        formulaCloze: c.formulaCloze ?? null,
        imageCloze: null,
        priority: normalizePriority(c.priority ?? 5) as PushQueuePriority,
        aiNote: c.aiNote?.trim(),
        createdAt: now,
        status: 'pending',
      };
      drafts.push(rec);
      createdIds.push(id);
    }

    await this.putFileText(DRAFTS_FILE, JSON.stringify({ drafts }, null, 2));
    return { createdCount: createdIds.length, replayed: false, draftIds: createdIds };
  }

  /**
   * Publishes a detailed AI page/section explanation back to BOTH:
   * 1) /data/storage/petal/memoflow-siyuan/explanations.json (for interactive highlight-to-card study)
   * 2) Optionally directly appended as a native SiYuan block inside the user's document so they can
   *    read and highlight confusing parts directly inside SiYuan's native editor!
   */
  public async publishAiExplanation(input: {
    sourceBlockId?: string;
    title: string;
    explanationMd: string;
    pdfPage?: number | null;
    userQuestion?: string;
    appendToSiYuanDoc?: boolean;
  }): Promise<{ explanationId: string; sourceBlockId: string; siyuanBlockId: string | null }> {
    const active = await this.getActiveReadingAnchor().catch(() => ({ anchor: null, images: [] }));
    const sourceBlockId = input.sourceBlockId || active.anchor?.blockId || '';
    const rootDocId = active.anchor?.rootDocId || sourceBlockId;
    const pdfAsset = active.anchor?.pdfAsset ?? null;
    const pdfPage = input.pdfPage ?? active.anchor?.pdfPage ?? null;
    const cleanTitle = input.title.trim() || `AI 深度精讲：${active.anchor?.title || '当前页'}`;
    const cleanMd = input.explanationMd.trim();
    if (!cleanMd) throw new Error('explanationMd 不能为空');

    let siyuanBlockId: string | null = null;
    if (input.appendToSiYuanDoc !== false && (rootDocId || sourceBlockId)) {
      const targetParent = rootDocId || sourceBlockId;
      const pageHint = pdfPage ? `（p.${pdfPage}）` : '';
      const appendMd = [
        `> **🤖 AI 深度精讲：${cleanTitle}${pageHint}**`,
        '',
        cleanMd,
      ].join('\n');
      try {
        const ops = await this.postJson<Array<{ doOperations?: Array<{ id?: string }> }>>('/api/block/appendBlock', {
          dataType: 'markdown',
          data: appendMd,
          parentID: targetParent,
        });
        siyuanBlockId = ops?.[0]?.doOperations?.[0]?.id ?? null;
        if (siyuanBlockId) {
          await this.postJson('/api/attr/setBlockAttrs', {
            id: siyuanBlockId,
            attrs: { 'custom-mf-ai-note': '1' },
          }).catch(() => {});
        }
      } catch {
        // Still persist to explanations.json even if doc append wasn't possible
      }
    }

    const raw = await this.getFileText(EXPLANATIONS_FILE);
    let explanations: AiExplanationRecord[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { explanations?: AiExplanationRecord[] } | AiExplanationRecord[];
        explanations = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.explanations)
            ? parsed.explanations
            : [];
      } catch {
        explanations = [];
      }
    }

    const record: AiExplanationRecord = {
      id: `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      sourceBlockId: sourceBlockId || rootDocId,
      rootDocId,
      title: cleanTitle,
      pdfAsset,
      pdfPage,
      userQuestion: input.userQuestion?.trim() || active.anchor?.userQuestion || undefined,
      explanationMd: cleanMd,
      siyuanBlockId,
      createdAt: Date.now(),
    };

    explanations.unshift(record);
    if (explanations.length > 200) explanations = explanations.slice(0, 200);
    await this.putFileText(EXPLANATIONS_FILE, JSON.stringify({ explanations }, null, 2));

    return {
      explanationId: record.id,
      sourceBlockId: record.sourceBlockId,
      siyuanBlockId,
    };
  }

  public async getStudyProgress(nowMs = Date.now()) {
    const [rawState, rawDrafts] = await Promise.all([
      this.getFileText(STATE_FILE),
      this.getFileText(DRAFTS_FILE),
    ]);
    const st: PersistedStateShape = rawState ? (JSON.parse(rawState) as PersistedStateShape) : {};
    const rules: UnifiedFlowRules = { ...DEFAULT_UNIFIED_FLOW_RULES, ...(st.rules ?? {}) };
    const nodes = Object.values(st.nodes ?? {});
    const events = st.activityEvents ?? [];
    const todayKey = computeStudyDayKey(nowMs, rules.studyTz, rules.cutoffHour);

    let processedReadingToday = 0;
    let processedFsrsToday = 0;
    for (const ev of events) {
      if (ev.studyDayKey !== todayKey) continue;
      if (ev.type === 'advance_reading') processedReadingToday += 1;
      if (ev.type === 'review_item') processedFsrsToday += 1;
    }

    const queue = composeUnifiedFlowQueue({
      nodes,
      nowMs,
      mode: 'recommended',
      rules,
      processedReadingToday,
      processedFsrsToday,
      inactiveRootIds: new Set(st.inactiveRootIds ?? []),
    });

    const hm = buildHeatmapSummary({
      events,
      todayKey,
      numDays: 30,
      dailyTarget: rules.dailyStreakTarget,
    });

    let pendingDrafts = 0;
    if (rawDrafts) {
      try {
        const parsed = JSON.parse(rawDrafts) as { drafts?: DraftCardRecord[] };
        pendingDrafts = (parsed.drafts ?? []).filter((d) => d.status === 'pending').length;
      } catch {
        // ignore
      }
    }

    return {
      studyDayKey: todayKey,
      todayScore: hm.todayScore,
      dailyTarget: hm.dailyTarget,
      currentStreak: hm.currentStreak,
      longestStreak: hm.longestStreak,
      queueStats: { ...queue.stats, draftsCount: pendingDrafts },
      totalTrackedNodes: nodes.length,
      dives: Object.values(st.dives ?? {}).map((d) => ({
        id: d.id,
        name: d.name,
        sourcesCount: d.sourceIds.length,
      })),
    };
  }
}
