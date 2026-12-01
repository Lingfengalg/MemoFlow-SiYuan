import type { NativePdfAnnotation } from '@memoflow-siyuan/core';

export interface SiYuanNotebook {
  id: string;
  name: string;
  closed: boolean;
}

export interface SiYuanSqlBlock {
  id: string;
  parent_id: string;
  root_id: string;
  box: string;
  path: string;
  hpath: string;
  name: string;
  alias: string;
  type: string;
  subtype: string;
  content: string;
  markdown: string;
  fcontent?: string;
  ial?: string;
  created?: string;
  updated?: string;
}

export interface SiYuanApiTransport {
  postJson<T = unknown>(endpoint: string, payload?: Record<string, unknown>): Promise<T>;
  getFileText(path: string): Promise<string | null>;
  putFileText(path: string, content: string): Promise<void>;
}

interface KernelEnvelope<T> {
  code: number;
  msg: string;
  data: T;
}

/**
 * Works both inside SiYuan's frontend WebView (baseUrl = '') and from Node.js / MCP bridge
 * against a live SiYuan kernel (e.g. http://127.0.0.1:6806 + Authorization: Token <token>).
 */
export class SiYuanKernelClient implements SiYuanApiTransport {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(options: { baseUrl?: string; token?: string } = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.token = options.token ?? '';
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.token ? { Authorization: `Token ${this.token}` } : {}),
      ...extra,
    };
  }

  public async postJson<T = unknown>(
    endpoint: string,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      throw new Error(`SiYuan API ${endpoint} HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as KernelEnvelope<T>;
    if (json.code !== 0) {
      throw new Error(`SiYuan API ${endpoint} failed (${json.code}): ${json.msg}`);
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
    // SiYuan returns JSON { code: 404, msg: ... } with HTTP 200/202 when file doesn't exist
    if (text.startsWith('{"code":404') || text.startsWith('{"code": 404')) {
      return null;
    }
    return text;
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
    if (!resp.ok) {
      throw new Error(`SiYuan putFile(${path}) HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as KernelEnvelope<unknown>;
    if (json.code !== 0) {
      throw new Error(`SiYuan putFile(${path}) failed (${json.code}): ${json.msg}`);
    }
  }

  public async getFileBinary(path: string): Promise<Uint8Array> {
    const normalized = path.startsWith('/data/') ? path : `/data/${path.replace(/^\/+/, '')}`;
    const resp = await fetch(`${this.baseUrl}/api/file/getFile`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: normalized }),
    });
    if (!resp.ok || resp.status === 202) {
      throw new Error(`无法读取思源文件 ${normalized} (HTTP ${resp.status})`);
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength < 5) {
      throw new Error(`思源文件 ${normalized} 为空或不存在`);
    }
    return buf;
  }

  public async uploadPdfAsset(fileName: string, bytes: Uint8Array): Promise<string> {
    const safeName = fileName.replace(/[\\/:*?"<>|]/g, '_');
    const finalName = safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const form = new FormData();
    form.append('assetsDirPath', '/assets/');
    form.append('file[]', new Blob([copy.buffer], { type: 'application/pdf' }), finalName);
    const resp = await fetch(`${this.baseUrl}/api/asset/upload`, {
      method: 'POST',
      headers: this.headers(),
      body: form,
    });
    if (!resp.ok) throw new Error(`上传 PDF 失败 HTTP ${resp.status}`);
    const json = (await resp.json()) as KernelEnvelope<{ succMap?: Record<string, string>; errFiles?: string[] }>;
    if (json.code !== 0) throw new Error(`上传 PDF 失败 (${json.code}): ${json.msg}`);
    const succ = json.data?.succMap ?? {};
    const uploadedPath = Object.values(succ)[0];
    if (!uploadedPath) throw new Error('思源未返回上传后的 PDF 资源路径');
    return uploadedPath.replace(/^\/+/, '');
  }

  public async uploadImageAsset(fileName: string, bytes: Uint8Array, mimeType = 'image/png'): Promise<string> {
    const safeName = fileName.replace(/[\\/:*?"<>|]/g, '_');
    const finalName = /\.(png|jpe?g|webp)$/i.test(safeName) ? safeName : `${safeName}.png`;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const form = new FormData();
    form.append('assetsDirPath', '/assets/');
    form.append('file[]', new Blob([copy.buffer], { type: mimeType }), finalName);
    const resp = await fetch(`${this.baseUrl}/api/asset/upload`, {
      method: 'POST',
      headers: this.headers(),
      body: form,
    });
    if (!resp.ok) throw new Error(`上传图片失败 HTTP ${resp.status}`);
    const json = (await resp.json()) as KernelEnvelope<{ succMap?: Record<string, string>; errFiles?: string[] }>;
    if (json.code !== 0) throw new Error(`上传图片失败 (${json.code}): ${json.msg}`);
    const succ = json.data?.succMap ?? {};
    const uploadedPath = Object.values(succ)[0];
    if (!uploadedPath) throw new Error('思源未返回上传后的图片路径');
    return uploadedPath.replace(/^\/+/, '');
  }

  public async exportDocMarkdown(docId: string): Promise<{ hPath: string; content: string } | null> {
    try {
      const data = await this.postJson<{ hPath?: string; content?: string }>('/api/export/exportMdContent', {
        id: docId,
      });
      if (!data || typeof data.content !== 'string') return null;
      const cleaned = data.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
      return { hPath: data.hPath ?? '', content: cleaned };
    } catch {
      return null;
    }
  }

  public async deleteBlockOrDoc(blockId: string): Promise<boolean> {
    const blk = await this.getBlockById(blockId).catch(() => null);
    if (!blk) return false;
    try {
      if (blk.type === 'd') {
        await this.postJson('/api/filetree/removeDocByID', { id: blockId });
      } else {
        await this.postJson('/api/block/deleteBlock', { id: blockId });
      }
      return true;
    } catch {
      return false;
    }
  }

  public async findExistingBlockIds(blockIds: string[]): Promise<Set<string>> {
    const existing = new Set<string>();
    const unique = [...new Set(blockIds.filter(Boolean))];
    // CRITICAL: SiYuan /api/query/sql silently appends LIMIT 64 if no LIMIT is specified!
    // Always keep chunkSize <= 48 AND specify an explicit LIMIT so >64-chapter books are NEVER truncated!
    const chunkSize = 48;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const slice = unique.slice(i, i + chunkSize);
      const inClause = slice.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
      const rows = await this.querySql(
        `SELECT id FROM blocks WHERE id IN (${inClause}) LIMIT ${slice.length + 10}`,
      ).catch(() => []);
      for (const r of rows) {
        if (r?.id) existing.add(r.id);
      }
    }
    return existing;
  }

  /**
   * Reads native SiYuan PDF annotations stored in `/data/assets/<file>.pdf.sya`
   * via SiYuan's official `/api/asset/getFileAnnotation` endpoint.
   */
  public async getFileAnnotations(pdfAssetPath: string): Promise<NativePdfAnnotation[]> {
    const cleanPdf = pdfAssetPath.replace(/^\/+/, '');
    if (!cleanPdf) return [];
    const syaPath = cleanPdf.endsWith('.sya') ? cleanPdf : `${cleanPdf}.sya`;
    try {
      const resp = await fetch(`${this.baseUrl}/api/asset/getFileAnnotation`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: syaPath }),
      });
      if (!resp.ok) return [];
      const json = (await resp.json()) as { code: number; data?: { data?: string } | null };
      if (json.code !== 0 || !json.data?.data) return [];
      const rawMap = JSON.parse(json.data.data) as Record<
        string,
        {
          color?: string;
          content?: string;
          type?: string;
          mode?: string;
          pages?: Array<{ index?: number; positions?: Array<number[]> }>;
        }
      >;
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return [];

      const out: NativePdfAnnotation[] = [];
      for (const [id, entry] of Object.entries(rawMap)) {
        if (!entry || typeof entry !== 'object') continue;
        const firstPage = Array.isArray(entry.pages) ? entry.pages[0] : undefined;
        const page = typeof firstPage?.index === 'number' ? firstPage.index + 1 : 1;
        const pos = Array.isArray(firstPage?.positions) ? firstPage!.positions![0] : undefined;
        const rect: [number, number, number, number] | null =
          Array.isArray(pos) && pos.length >= 4
            ? [Number(pos[0]) || 0, Number(pos[1]) || 0, Number(pos[2]) || 0, Number(pos[3]) || 0]
            : null;
        const isRect =
          entry.mode === 'rect' ||
          entry.type === 'rect' ||
          entry.type === 'border' ||
          (Array.isArray(firstPage?.positions) && firstPage!.positions!.length === 1 && !(entry.content || '').trim());
        out.push({
          id,
          pdfAsset: cleanPdf,
          page,
          content: (entry.content || '').trim(),
          color: entry.color || 'var(--b3-pdf-background1)',
          isRect,
          rect,
        });
      }
      out.sort((a, b) => a.page - b.page || a.id.localeCompare(b.id));
      return out;
    } catch {
      return [];
    }
  }

  public async listPdfAssets(): Promise<string[]> {
    try {
      const entries = await this.postJson<Array<{ name: string; isDir: boolean }> | null>('/api/file/readDir', {
        path: '/data/assets',
      });
      return (entries ?? [])
        .filter((e) => !e.isDir && e.name.toLowerCase().endsWith('.pdf'))
        .map((e) => `assets/${e.name}`)
        .sort();
    } catch {
      return [];
    }
  }

  public async createNotebook(name: string): Promise<SiYuanNotebook> {
    const data = await this.postJson<{ notebook: SiYuanNotebook }>('/api/notebook/createNotebook', { name });
    return data.notebook;
  }

  public async createDocWithMd(notebookId: string, path: string, markdown: string): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const docId = await this.postJson<string>('/api/filetree/createDocWithMd', {
          notebook: notebookId,
          path,
          markdown,
        });
        if (docId) return docId;
      } catch (err) {
        if (String(err).includes('not ready')) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        throw err;
      }
    }
    throw new Error(`创建思源文档失败（${path}）：文档索引未就绪`);
  }

  public async listNotebooks(): Promise<SiYuanNotebook[]> {
    const data = await this.postJson<{ notebooks: SiYuanNotebook[] }>('/api/notebook/lsNotebooks', {});
    return (data?.notebooks ?? []).filter((n) => !n.closed);
  }

  public async querySql(stmt: string): Promise<SiYuanSqlBlock[]> {
    const rows = await this.postJson<SiYuanSqlBlock[] | null>('/api/query/sql', { stmt });
    return Array.isArray(rows) ? rows : [];
  }

  public async getBlockById(blockId: string): Promise<SiYuanSqlBlock | null> {
    const safeId = blockId.replace(/'/g, "''");
    const rows = await this.querySql(`SELECT * FROM blocks WHERE id = '${safeId}' LIMIT 1`);
    return rows[0] ?? null;
  }

  public async getBlockKramdown(blockId: string): Promise<string> {
    const data = await this.postJson<{ id: string; kramdown: string }>('/api/block/getBlockKramdown', {
      id: blockId,
    });
    return data?.kramdown ?? '';
  }

  public async getBlockAttrs(blockId: string): Promise<Record<string, string>> {
    const data = await this.postJson<Record<string, string> | null>('/api/attr/getBlockAttrs', {
      id: blockId,
    });
    return data ?? {};
  }

  public async setBlockAttrs(blockId: string, attrs: Record<string, string>): Promise<void> {
    await this.postJson('/api/attr/setBlockAttrs', { id: blockId, attrs });
  }

  public async appendChildBlock(parentId: string, markdown: string): Promise<string> {
    const ops = await this.postJson<
      Array<{ doOperations?: Array<{ id?: string }> }>
    >('/api/block/appendBlock', {
      dataType: 'markdown',
      data: markdown,
      parentID: parentId,
    });
    const createdId = ops?.[0]?.doOperations?.[0]?.id;
    if (!createdId) {
      throw new Error('SiYuan appendBlock did not return created block ID');
    }
    return createdId;
  }

  public async insertAfterBlock(previousId: string, markdown: string): Promise<string> {
    const ops = await this.postJson<
      Array<{ doOperations?: Array<{ id?: string }> }>
    >('/api/block/insertBlock', {
      dataType: 'markdown',
      data: markdown,
      previousID: previousId,
    });
    const createdId = ops?.[0]?.doOperations?.[0]?.id;
    if (!createdId) {
      throw new Error('SiYuan insertBlock did not return created block ID');
    }
    return createdId;
  }

  public async updateBlockMarkdown(blockId: string, markdown: string): Promise<void> {
    await this.postJson('/api/block/updateBlock', {
      dataType: 'markdown',
      data: markdown,
      id: blockId,
    });
  }

  /**
   * Queries SiYuan native bi-directional links (backlinks + forward references) for a block/document.
   * Powers SiYuan-native associative review (Neural Review equivalent).
   */
  public async getLinkedBlocks(blockId: string, limit = 16): Promise<SiYuanSqlBlock[]> {
    const safeId = blockId.replace(/'/g, "''");
    const [backlinks, forward] = await Promise.all([
      this.querySql(
        `SELECT DISTINCT b.id, b.parent_id, b.root_id, b.box, b.path, b.hpath, b.type, b.subtype, b.content, b.markdown FROM blocks b INNER JOIN refs r ON b.id = r.block_id WHERE r.def_block_id = '${safeId}' OR r.def_block_root_id = '${safeId}' LIMIT ${limit}`,
      ).catch(() => [] as SiYuanSqlBlock[]),
      this.querySql(
        `SELECT DISTINCT b.id, b.parent_id, b.root_id, b.box, b.path, b.hpath, b.type, b.subtype, b.content, b.markdown FROM blocks b INNER JOIN refs r ON b.id = r.def_block_id WHERE r.block_id = '${safeId}' OR r.root_id = '${safeId}' LIMIT ${limit}`,
      ).catch(() => [] as SiYuanSqlBlock[]),
    ]);
    const seen = new Set<string>([blockId]);
    const out: SiYuanSqlBlock[] = [];
    for (const row of [...forward, ...backlinks]) {
      if (!row?.id || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out.slice(0, limit);
  }

  public async getSurroundingBlocks(rootDocId: string, targetBlockId: string, windowSize = 3): Promise<SiYuanSqlBlock[]> {
    const safeDoc = rootDocId.replace(/'/g, "''");
    const rows = await this.querySql(
      `SELECT id, parent_id, root_id, box, path, hpath, type, subtype, content, markdown FROM blocks WHERE root_id = '${safeDoc}' AND type != 'd' ORDER BY sort ASC LIMIT 200`,
    );
    const idx = rows.findIndex((r) => r.id === targetBlockId);
    if (idx === -1) return rows.slice(0, windowSize * 2 + 1);
    const start = Math.max(0, idx - windowSize);
    const end = Math.min(rows.length, idx + windowSize + 1);
    return rows.slice(start, end);
  }
}

const IMAGE_ASSET_RE = /!\[[^\]]*\]\((assets\/[^)\s]+)\)/g;
const PDF_REF_RE = /\((assets\/[^)\s]+\.pdf)\)/i;

export function extractAssetImagesFromMarkdown(markdown: string): string[] {
  const found = new Set<string>();
  for (const m of markdown.matchAll(IMAGE_ASSET_RE)) {
    if (m[1]) found.add(m[1]);
  }
  return [...found];
}

export function extractPdfAssetFromMarkdown(markdown: string): string | null {
  const m = PDF_REF_RE.exec(markdown);
  return m?.[1] ?? null;
}

/**
 * Strips SiYuan Kramdown inline attribute lists like {: id="..." updated="..."} for clean reading.
 */
export function stripKramdownIal(kramdown: string): string {
  return kramdown
    .replace(/\{:\s*[^}]+\}/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
