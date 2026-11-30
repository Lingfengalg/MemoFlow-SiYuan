import { normalizePriority } from './priority.js';
import { decodeHtmlEntities, htmlToCleanMarkdown } from './splitter.js';
import type { ClozeKind, PushQueuePriority } from './types.js';

const DAY_MS = 86_400_000;
const utf8 = new TextDecoder('utf-8');

// ==================== 1. Zero-Dependency ZIP Reader (Web Streams deflate-raw) ====================

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  void writer.write(copy);
  void writer.close();

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Pure TypeScript ZIP reader supporting Stored (0) and Deflate (8) entries.
 * Works natively in Electron/SiYuan WebView and Node 24 with zero native/WASM dependencies.
 */
export async function readZipEntries(zipBytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const len = zipBytes.byteLength;
  if (len < 22) throw new Error('ZIP 文件过小或已损坏');

  // Locate End of Central Directory (signature 0x06054b50)
  const searchStart = Math.max(0, len - 65_557);
  let eocdOffset = -1;
  for (let i = len - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('无效的 ZIP 归档（找不到中央目录结束标志）');

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries = new Map<string, Uint8Array>();

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= len; i++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);

    const rawName = zipBytes.subarray(ptr + 46, ptr + 46 + nameLen);
    const fileName = utf8.decode(rawName);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    if (localHeaderOffset + 30 > len || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      continue;
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compData = zipBytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries.set(fileName, compData.slice());
    } else if (method === 8) {
      entries.set(fileName, await inflateRawBytes(compData));
    }
  }
  return entries;
}

// ==================== 2. EPUB Auto-Chapter Importer ====================

export interface PlannedEpubChapter {
  index: number;
  title: string;
  markdown: string;
  charCount: number;
  priority: PushQueuePriority;
  staggerOffsetDays: number;
  dueAt: number;
}

export interface EpubChapterPlan {
  bookTitle: string;
  chapters: PlannedEpubChapter[];
}

function resolveRelativeZipPath(baseDir: string, href: string): string {
  const cleanHref = decodeURIComponent(href.split('#')[0]!).replace(/^\.\//, '');
  if (!baseDir) return cleanHref;
  const parts = `${baseDir}/${cleanHref}`.split('/');
  const resolved: string[] = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') resolved.pop();
    else resolved.push(p);
  }
  return resolved.join('/');
}

function parseXmlAttr(tag: string, attrName: string): string | null {
  const m = new RegExp(`\\b${attrName}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag);
  return m?.[1] ?? null;
}

/**
 * Pure-TS EPUB 2/3 auto-chapter parser:
 * Reads container.xml -> content.opf -> spine + manifest + toc labels -> clean Markdown chapters
 * with staggered due dates and priority gradient.
 */
export async function parseEpubToChapterPlan(
  epubBytes: Uint8Array,
  options: {
    fallbackTitle?: string;
    startPriority?: PushQueuePriority;
    endPriority?: PushQueuePriority;
    staggerDaysPerChapter?: number;
    immediateDueCount?: number;
    nowMs?: number;
  } = {},
): Promise<EpubChapterPlan> {
  const zip = await readZipEntries(epubBytes);
  const containerRaw = zip.get('META-INF/container.xml');
  if (!containerRaw) {
    throw new Error('无效的 EPUB 文件（缺少 META-INF/container.xml）');
  }
  const containerXml = utf8.decode(containerRaw);
  const rootfileMatch = /<rootfile[^>]+full-path=["']([^"']+)["']/i.exec(containerXml);
  const opfPath = rootfileMatch?.[1];
  if (!opfPath || !zip.has(opfPath)) {
    throw new Error('无法定位 EPUB 的 content.opf 清单文件');
  }

  const opfXml = utf8.decode(zip.get(opfPath)!);
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

  const titleMatch = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opfXml);
  const bookTitle =
    decodeHtmlEntities((titleMatch?.[1] ?? '').replace(/<[^>]+>/g, '').trim()) ||
    options.fallbackTitle?.replace(/\.epub$/i, '') ||
    'EPUB 电子书';

  // Manifest id -> { href, mediaType }
  const manifest = new Map<string, { href: string; mediaType: string }>();
  for (const m of opfXml.matchAll(/<item\b[^>]*>/gi)) {
    const tag = m[0]!;
    const id = parseXmlAttr(tag, 'id');
    const href = parseXmlAttr(tag, 'href');
    const mediaType = parseXmlAttr(tag, 'media-type') ?? '';
    if (id && href) manifest.set(id, { href, mediaType });
  }

  // Optional NCX title map (href -> navLabel)
  const tocTitles = new Map<string, string>();
  for (const [, item] of manifest.entries()) {
    if (item.mediaType.includes('dtbncx') || item.href.toLowerCase().endsWith('.ncx')) {
      const ncxPath = resolveRelativeZipPath(opfDir, item.href);
      const ncxBytes = zip.get(ncxPath);
      if (!ncxBytes) continue;
      const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/')) : '';
      const ncxXml = utf8.decode(ncxBytes);
      for (const navM of ncxXml.matchAll(/<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src=["']([^"']+)["']/gi)) {
        const label = decodeHtmlEntities(navM[1]!.replace(/<[^>]+>/g, '').trim());
        const src = resolveRelativeZipPath(ncxDir, navM[2]!);
        if (label && src && !tocTitles.has(src)) tocTitles.set(src, label);
      }
    }
  }

  // Spine order
  const spineIds: string[] = [];
  for (const m of opfXml.matchAll(/<itemref\b[^>]*>/gi)) {
    const idref = parseXmlAttr(m[0]!, 'idref');
    if (idref) spineIds.push(idref);
  }

  const rawChapters: Array<{ title: string; markdown: string }> = [];
  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) continue;
    if (!item.mediaType.includes('html') && !/\.(x?html?|htm)$/i.test(item.href)) continue;
    const fullPath = resolveRelativeZipPath(opfDir, item.href);
    const bytes = zip.get(fullPath);
    if (!bytes) continue;

    const rawHtml = utf8.decode(bytes);
    const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(rawHtml);
    const md = htmlToCleanMarkdown(bodyMatch ? bodyMatch[1]! : rawHtml);
    if (md.length < 30) continue; // skip blank cover/spacer pages

    const h1Match = /^#{1,3}\s+(.+)$/m.exec(md);
    const htmlTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
    const chapterTitle =
      tocTitles.get(fullPath) ||
      h1Match?.[1]?.trim() ||
      decodeHtmlEntities((htmlTitleMatch?.[1] ?? '').trim()) ||
      `第 ${rawChapters.length + 1} 章`;

    rawChapters.push({ title: chapterTitle.slice(0, 80), markdown: md });
  }

  if (rawChapters.length === 0) {
    throw new Error('未能从该 EPUB 中提取到可读章节文本（可能为纯图片扫描型 EPUB）');
  }

  const nowMs = options.nowMs ?? Date.now();
  const startP = normalizePriority(options.startPriority ?? 2);
  const endP = normalizePriority(options.endPriority ?? 7);
  const staggerDays = Math.max(0, Math.min(14, Math.round(options.staggerDaysPerChapter ?? 1)));
  const immediateCount = Math.max(1, Math.min(10, Math.round(options.immediateDueCount ?? 2)));
  const total = Math.max(1, rawChapters.length);

  const chapters: PlannedEpubChapter[] = rawChapters.map((ch, idx) => {
    const ratio = total <= 1 ? 0 : idx / (total - 1);
    const priority = normalizePriority(Math.round(startP + ratio * (endP - startP)));
    const staggerOffsetDays = idx < immediateCount ? 0 : (idx - immediateCount + 1) * staggerDays;
    return {
      index: idx,
      title: ch.title,
      markdown: ch.markdown,
      charCount: ch.markdown.length,
      priority,
      staggerOffsetDays,
      dueAt: nowMs + staggerOffsetDays * DAY_MS,
    };
  });

  return { bookTitle, chapters };
}

// ==================== 3. Pure-TS Read-Only SQLite3 B-Tree Reader (for Anki .apkg!) ====================

function readSqliteVarint(buf: Uint8Array, offset: number): { value: number; bytesRead: number } {
  let val = 0;
  for (let i = 0; i < 8; i++) {
    const b = buf[offset + i] ?? 0;
    val = val * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) return { value: val, bytesRead: i + 1 };
  }
  const b8 = buf[offset + 8] ?? 0;
  val = val * 256 + b8;
  return { value: val, bytesRead: 9 };
}

function readBigEndianSignedInt(buf: Uint8Array, offset: number, byteLen: number): number {
  let val = 0;
  for (let i = 0; i < byteLen; i++) {
    val = val * 256 + (buf[offset + i] ?? 0);
  }
  const signBit = Math.pow(2, byteLen * 8 - 1);
  if (val >= signBit) val -= signBit * 2;
  return val;
}

type SqliteColumnVal = string | number | null | Uint8Array;

function decodeSqliteRecord(payload: Uint8Array): SqliteColumnVal[] {
  const hdrSize = readSqliteVarint(payload, 0);
  const serialTypes: number[] = [];
  let hPos = hdrSize.bytesRead;
  while (hPos < hdrSize.value && hPos < payload.byteLength) {
    const st = readSqliteVarint(payload, hPos);
    serialTypes.push(st.value);
    hPos += st.bytesRead;
  }

  let dPos = hdrSize.value;
  const cols: SqliteColumnVal[] = [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

  for (const st of serialTypes) {
    if (st === 0) {
      cols.push(null);
    } else if (st === 1) {
      cols.push(readBigEndianSignedInt(payload, dPos, 1));
      dPos += 1;
    } else if (st === 2) {
      cols.push(readBigEndianSignedInt(payload, dPos, 2));
      dPos += 2;
    } else if (st === 3) {
      cols.push(readBigEndianSignedInt(payload, dPos, 3));
      dPos += 3;
    } else if (st === 4) {
      cols.push(readBigEndianSignedInt(payload, dPos, 4));
      dPos += 4;
    } else if (st === 5) {
      cols.push(readBigEndianSignedInt(payload, dPos, 6));
      dPos += 6;
    } else if (st === 6) {
      cols.push(readBigEndianSignedInt(payload, dPos, 8));
      dPos += 8;
    } else if (st === 7) {
      cols.push(dPos + 8 <= payload.byteLength ? view.getFloat64(dPos, false) : 0);
      dPos += 8;
    } else if (st === 8) {
      cols.push(0);
    } else if (st === 9) {
      cols.push(1);
    } else if (st >= 12 && st % 2 === 0) {
      const n = (st - 12) / 2;
      cols.push(payload.subarray(dPos, dPos + n));
      dPos += n;
    } else if (st >= 13 && st % 2 === 1) {
      const n = (st - 13) / 2;
      cols.push(utf8.decode(payload.subarray(dPos, dPos + n)));
      dPos += n;
    } else {
      cols.push(null);
    }
  }
  return cols;
}

/**
 * Pure-TS read-only SQLite3 table B-tree scanner (handles multi-page interior nodes & overflow chains).
 * Enables zero-WASM native Anki .apkg import directly inside SiYuan Electron & Browser!
 */
export function readSqliteTableRows(dbBytes: Uint8Array, tableName: string): { columns: string[]; rows: SqliteColumnVal[][] } {
  const magic = utf8.decode(dbBytes.subarray(0, 16));
  if (magic !== 'SQLite format 3\0') {
    throw new Error('不是有效的 SQLite3 数据库文件');
  }
  const view = new DataView(dbBytes.buffer, dbBytes.byteOffset, dbBytes.byteLength);
  let pageSize = view.getUint16(16, false);
  if (pageSize === 1) pageSize = 65_536;
  const reservedSpace = dbBytes[20] ?? 0;
  const usableSize = pageSize - reservedSpace;

  const getPageSlice = (pageNum: number): Uint8Array => {
    const start = (pageNum - 1) * pageSize;
    return dbBytes.subarray(start, start + usableSize);
  };

  const readCellPayload = (page: Uint8Array, payloadStart: number, totalSize: number): Uint8Array => {
    const x = usableSize - 35;
    if (totalSize <= x) {
      return page.subarray(payloadStart, payloadStart + totalSize);
    }
    const m = Math.floor(((usableSize - 12) * 32) / 255) - 23;
    const k = m + ((totalSize - m) % (usableSize - 4));
    const localSize = k <= x ? k : m;

    const out = new Uint8Array(totalSize);
    out.set(page.subarray(payloadStart, payloadStart + localSize), 0);
    let written = localSize;
    const pView = new DataView(page.buffer, page.byteOffset, page.byteLength);
    let nextOverflowPage = pView.getUint32(payloadStart + localSize, false);

    let guard = 0;
    while (written < totalSize && nextOverflowPage > 0 && guard < 10_000) {
      guard += 1;
      const ovPage = getPageSlice(nextOverflowPage);
      const ovView = new DataView(ovPage.buffer, ovPage.byteOffset, ovPage.byteLength);
      nextOverflowPage = ovView.getUint32(0, false);
      const take = Math.min(totalSize - written, usableSize - 4);
      out.set(ovPage.subarray(4, 4 + take), written);
      written += take;
    }
    return out;
  };

  const scanTableBtree = (rootPageNum: number): SqliteColumnVal[][] => {
    const results: SqliteColumnVal[][] = [];
    const visited = new Set<number>();

    const walk = (pageNum: number) => {
      if (pageNum < 1 || visited.has(pageNum)) return;
      visited.add(pageNum);

      const page = getPageSlice(pageNum);
      const hdrOff = pageNum === 1 ? 100 : 0;
      const pageType = page[hdrOff]!;
      const pView = new DataView(page.buffer, page.byteOffset, page.byteLength);
      const cellCount = pView.getUint16(hdrOff + 3, false);

      if (pageType === 0x05) {
        // Interior Table B-Tree page
        const rightMostChild = pView.getUint32(hdrOff + 8, false);
        const ptrArrayOff = hdrOff + 12;
        for (let i = 0; i < cellCount; i++) {
          const cellOff = pView.getUint16(ptrArrayOff + i * 2, false);
          const leftChild = pView.getUint32(cellOff, false);
          walk(leftChild);
        }
        walk(rightMostChild);
      } else if (pageType === 0x0d) {
        // Leaf Table B-Tree page
        const ptrArrayOff = hdrOff + 8;
        for (let i = 0; i < cellCount; i++) {
          const cellOff = pView.getUint16(ptrArrayOff + i * 2, false);
          const vPayload = readSqliteVarint(page, cellOff);
          const vRowId = readSqliteVarint(page, cellOff + vPayload.bytesRead);
          const payloadStart = cellOff + vPayload.bytesRead + vRowId.bytesRead;
          const payload = readCellPayload(page, payloadStart, vPayload.value);
          results.push(decodeSqliteRecord(payload));
        }
      }
    };

    walk(rootPageNum);
    return results;
  };

  // Scan sqlite_master (page 1) to locate target table rootpage & DDL column order
  const masterRows = scanTableBtree(1);
  let targetRootPage = -1;
  let ddl = '';
  for (const row of masterRows) {
    if (row[0] === 'table' && String(row[1] ?? '').toLowerCase() === tableName.toLowerCase()) {
      targetRootPage = Number(row[3] ?? -1);
      ddl = String(row[4] ?? '');
      break;
    }
  }
  if (targetRootPage < 1) {
    throw new Error(`SQLite 数据库中找不到表 "${tableName}"`);
  }

  // Extract column names from CREATE TABLE ddl
  const columns: string[] = [];
  const parenMatch = /\(([\s\S]+)\)/.exec(ddl);
  if (parenMatch) {
    for (const part of parenMatch[1]!.split(',')) {
      const colName = part.trim().split(/\s+/)[0]?.replace(/["'`[\]]/g, '');
      if (colName && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)$/i.test(colName)) {
        columns.push(colName.toLowerCase());
      }
    }
  }

  return {
    columns,
    rows: scanTableBtree(targetRootPage),
  };
}

// ==================== 4. Anki (.apkg + .txt / .tsv / .csv) Flashcard Importer ====================

export interface ImportedFlashcard {
  title: string;
  clozeKind: ClozeKind;
  frontMd: string;
  backMd: string;
  tags: string[];
}

const ANKI_CLOZE_RE = /\{\{c(\d+)::([\s\S]+?)(?:::([\s\S]*?))?\}\}/;

function buildFlashcardFromFields(rawFields: string[], tags: string[]): ImportedFlashcard | null {
  const fields = rawFields.map((f) => htmlToCleanMarkdown(f)).filter((f) => f.length > 0);
  if (fields.length === 0) return null;

  const first = fields[0]!;
  const rest = fields.slice(1).join('\n\n').trim();
  const isCloze = ANKI_CLOZE_RE.test(first);

  const plainTitle = first
    .replace(/\{\{c\d+::([\s\S]+?)(?:::[\s\S]*?)?\}\}/g, '$1')
    .replace(/[#*`$]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);

  return {
    title: plainTitle || 'Anki 导入卡片',
    clozeKind: isCloze ? 'text' : 'qa',
    frontMd: first,
    backMd: rest || (isCloze ? '（挖空自检）' : '（无背面内容）'),
    tags,
  };
}

/**
 * Parses an Anki .apkg binary package (collection.anki21 / collection.anki2) into MemoFlow flashcards.
 */
export async function parseAnkiApkg(apkgBytes: Uint8Array): Promise<{
  deckName: string;
  cards: ImportedFlashcard[];
}> {
  const zip = await readZipEntries(apkgBytes);
  const dbBytes = zip.get('collection.anki21') ?? zip.get('collection.anki2');
  if (!dbBytes) {
    if (zip.has('collection.anki21b')) {
      throw new Error(
        '该 .apkg 使用了 Anki 23+ Zstandard 压缩格式 (collection.anki21b)。请在 Anki 导出时勾选「支持旧版 Anki / Support older Anki versions」或导出为纯文本 (.txt) 后导入！',
      );
    }
    throw new Error('无效的 .apkg 文件（未找到 collection.anki2 或 collection.anki21）');
  }

  let deckName = 'Anki 导入牌组';
  try {
    const colTbl = readSqliteTableRows(dbBytes, 'col');
    const decksColIdx = colTbl.columns.indexOf('decks');
    const decksJsonStr = decksColIdx >= 0 ? String(colTbl.rows[0]?.[decksColIdx] ?? '') : '';
    if (decksJsonStr.startsWith('{')) {
      const decksObj = JSON.parse(decksJsonStr) as Record<string, { name?: string }>;
      const names = Object.values(decksObj)
        .map((d) => d?.name?.trim())
        .filter((n): n is string => Boolean(n && n !== 'Default' && n !== '默认'));
      if (names[0]) deckName = names[0];
    }
  } catch {
    // Fallback deck name is fine
  }

  const notesTbl = readSqliteTableRows(dbBytes, 'notes');
  const fldsIdx = notesTbl.columns.includes('flds') ? notesTbl.columns.indexOf('flds') : 6;
  const tagsIdx = notesTbl.columns.includes('tags') ? notesTbl.columns.indexOf('tags') : 5;

  const cards: ImportedFlashcard[] = [];
  for (const row of notesTbl.rows) {
    const rawFlds = String(row[fldsIdx] ?? '');
    if (!rawFlds.trim()) continue;
    const rawTags = String(row[tagsIdx] ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const card = buildFlashcardFromFields(rawFlds.split('\x1f'), rawTags);
    if (card) cards.push(card);
  }
  return { deckName, cards };
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  if (delimiter === '\t') return line.split('\t');
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Parses Anki exported plain text (.txt / .tsv / .csv) supporting #separator headers,
 * Basic Front/Back cards, and {{c1::...}} Cloze cards.
 */
export function parseAnkiTextExport(text: string): ImportedFlashcard[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  let delimiter = '\t';
  const cards: ImportedFlashcard[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const sepMatch = /^#separator:(.+)$/i.exec(line);
      if (sepMatch) {
        const s = sepMatch[1]!.trim().toLowerCase();
        if (s === 'tab') delimiter = '\t';
        else if (s === 'comma') delimiter = ',';
        else if (s === 'semicolon') delimiter = ';';
        else if (s === 'pipe') delimiter = '|';
        else if (s.length === 1) delimiter = s;
      }
      continue;
    }

    const effectiveDelim = line.includes(delimiter) ? delimiter : line.includes('\t') ? '\t' : ',';
    const cols = splitDelimitedLine(line, effectiveDelim);
    if (cols.length === 0) continue;

    // If 3+ cols and last column looks like space-separated tags (no punctuation/spaces if short), treat last as tags when front isn't cloze
    let fieldCols = cols;
    let tags: string[] = [];
    if (cols.length >= 3 && !cols[cols.length - 1]!.includes('\n') && cols[cols.length - 1]!.trim().length <= 60) {
      const last = cols[cols.length - 1]!.trim();
      if (last && !/[。，；！？]/.test(last)) {
        tags = last.split(/\s+/).filter(Boolean);
        fieldCols = cols.slice(0, -1);
      }
    }

    const card = buildFlashcardFromFields(fieldCols, tags);
    if (card) cards.push(card);
  }
  return cards;
}
