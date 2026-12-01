import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SiYuanMcpBridgeClient } from '../packages/mcp-bridge/dist/index.js';
import { tokenizeLatexForCloze } from '../packages/core/dist/index.js';

// Import plugin repository/api directly via bundled TS or compile check — use ts-free runtime mirror via esbuild output or dynamic import
// Wait: packages/plugin compiles CJS with external 'siyuan', so we verify repository logic cleanly by bundling a tiny node harness or importing siyuan-api + repository!
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function findSiYuanKernel() {
  const candidates = [
    process.env.SIYUAN_KERNEL_PATH,
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'SiYuan', 'resources', 'kernel', 'SiYuan-Kernel.exe')
      : null,
    '/opt/SiYuan/resources/kernel/SiYuan-Kernel',
    '/usr/lib/siyuan/resources/kernel/SiYuan-Kernel',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

async function waitForKernel(baseUrl, token, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/system/version`, {
        method: 'POST',
        headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (r.ok) {
        const j = await r.json();
        if (j.code === 0 && j.data) return j.data;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for SiYuan Kernel at ${baseUrl}`);
}

const kernelPath = findSiYuanKernel();
if (!kernelPath) {
  console.error('SiYuan-Kernel binary not found. Set SIYUAN_KERNEL_PATH or install SiYuan Note first.');
  process.exit(1);
}

const resourcesDir = resolve(dirname(kernelPath), '..');
const workDir = mkdtempSync(join(tmpdir(), 'memoflow-siyuan-real-e2e-'));
const wsDir = join(workDir, 'workspace');
const homeDir = join(workDir, 'home');
mkdirSync(wsDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });

// Compile packages/plugin/src/repository.ts into a pure Node ESM module in temp dir so we test the EXACT repository code!
const repoBundlePath = join(workDir, 'repository.mjs');
await esbuild.build({
  entryPoints: [join(repoRoot, 'packages/plugin/src/repository.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  outfile: repoBundlePath,
});
const { MemoFlowRepository } = await import(`file://${repoBundlePath.replace(/\\/g, '/')}`);

const apiBundlePath = join(workDir, 'siyuan-api.mjs');
await esbuild.build({
  entryPoints: [join(repoRoot, 'packages/plugin/src/siyuan-api.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  outfile: apiBundlePath,
});
const { SiYuanKernelClient } = await import(`file://${apiBundlePath.replace(/\\/g, '/')}`);

const pdfParserBundlePath = join(workDir, 'pdf-parser.mjs');
await esbuild.build({
  entryPoints: [join(repoRoot, 'packages/plugin/src/pdf-parser.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  outfile: pdfParserBundlePath,
});
cpSync(
  join(repoRoot, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs'),
  join(workDir, 'pdf.worker.mjs'),
);
const { parsePdfToChapterPlan } = await import(`file://${pdfParserBundlePath.replace(/\\/g, '/')}`);

const pdfSplitterBundlePath = join(workDir, 'pdf-splitter.mjs');
await esbuild.build({
  entryPoints: [join(repoRoot, 'packages/plugin/src/pdf-splitter.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  outfile: pdfSplitterBundlePath,
});
const { PdfPhysicalSplitter, buildSplitPdfFileName } = await import(
  `file://${pdfSplitterBundlePath.replace(/\\/g, '/')}`
);

/** Builds a minimal valid 3-page PDF with real embedded Outlines (bookmarks) and readable text streams */
function buildSampleTextbookPdf() {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj(''); // 1
  const pagesId = addObj(''); // 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 3
  const pageContents = [
    'Chapter 1 Vectors and Linear Combinations: the heart of linear algebra.',
    'Chapter 2 Solving Linear Equations: Gaussian elimination and matrices.',
    'Chapter 3 Eigenvalues and Eigenvectors: Ax equals lambda x.',
  ];
  const pageIds = [];
  for (const txt of pageContents) {
    const stream = `BT /F1 12 Tf 40 720 Td (${txt}) Tj ET`;
    const cId = addObj(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    const pId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${cId} 0 R >>`,
    );
    pageIds.push(pId);
  }
  const outlinesId = addObj('');
  const o1 = addObj('');
  const o2 = addObj('');
  const o3 = addObj('');
  objects[outlinesId - 1] = `<< /Type /Outlines /First ${o1} 0 R /Last ${o3} 0 R /Count 3 >>`;
  objects[o1 - 1] = `<< /Title (Chapter 1 Vectors) /Parent ${outlinesId} 0 R /Next ${o2} 0 R /Dest [${pageIds[0]} 0 R /Fit] >>`;
  objects[o2 - 1] = `<< /Title (Chapter 2 Linear Equations) /Parent ${outlinesId} 0 R /Prev ${o1} 0 R /Next ${o3} 0 R /Dest [${pageIds[1]} 0 R /Fit] >>`;
  objects[o3 - 1] = `<< /Title (Chapter 3 Eigenvalues) /Parent ${outlinesId} 0 R /Prev ${o2} 0 R /Dest [${pageIds[2]} 0 R /Fit] >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlinesId} 0 R >>`;

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'utf8'));
}

const port = await getFreePort();
const token = 'mf_real_e2e_token_2026';
const baseUrl = `http://127.0.0.1:${port}`;

console.log(`Starting REAL SiYuan Kernel: ${kernelPath}`);
console.log(`Workspace: ${wsDir} | URL: ${baseUrl}`);

const proc = spawn(
  kernelPath,
  [
    'serve',
    '--workspace',
    wsDir,
    '--home-dir',
    homeDir,
    '--wd',
    resourcesDir,
    '--port',
    String(port),
    '--fixed-port=false',
    '--accessAuthCode',
    token,
    '--lang',
    'zh-CN',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let stderrTail = '';
proc.stderr.on('data', (d) => {
  stderrTail = (stderrTail + d.toString()).slice(-2000);
});

try {
  const version = await waitForKernel(baseUrl, token);
  console.log(`Connected to real SiYuan Kernel v${version}`);

  // Read the real kernel-generated API token from the isolated test workspace's conf/conf.json
  const confPath = join(wsDir, 'conf', 'conf.json');
  const conf = JSON.parse(readFileSync(confPath, 'utf8'));
  const realApiToken = conf?.api?.token || token;

  const api = new SiYuanKernelClient({ baseUrl, token: realApiToken });
  const repo = new MemoFlowRepository(api);

  // Wait for SiYuan bootProgress to reach 100% before creating documents
  for (let i = 0; i < 40; i++) {
    try {
      const bp = await api.postJson('/api/system/bootProgress', {});
      if (bp && bp.progress >= 100) break;
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 1. Create a real notebook + upload a real PNG asset + create a study document
  const createdNb = await api.postJson('/api/notebook/createNotebook', { name: '高等数学与算法' });
  const notebookId = createdNb.notebook.id;
  assert.ok(notebookId, 'Expected real SiYuan notebook ID');

  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const uploadForm = new FormData();
  uploadForm.append('path', '/data/assets/svd-diagram.png');
  uploadForm.append('isDir', 'false');
  uploadForm.append('modTime', String(Math.floor(Date.now() / 1000)));
  uploadForm.append('file', new Blob([tinyPng], { type: 'image/png' }), 'svd-diagram.png');
  const upResp = await fetch(`${baseUrl}/api/file/putFile`, {
    method: 'POST',
    headers: { Authorization: `Token ${realApiToken}` },
    body: uploadForm,
  });
  assert.equal((await upResp.json()).code, 0);

  let docId = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      docId = await api.postJson('/api/filetree/createDocWithMd', {
        notebook: notebookId,
        path: '/奇异值分解与特征值',
        markdown: [
          '# 奇异值分解 SVD',
          '',
          '任意实矩阵 $A \\in \\mathbb{R}^{m \\times n}$ 都可以分解为 $$A = U \\Sigma V^T$$。',
          '',
          '![SVD几何图](assets/svd-diagram.png)',
        ].join('\n'),
      });
      if (docId) break;
    } catch (e) {
      if (String(e).includes('not ready')) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      throw e;
    }
  }
  assert.ok(docId, 'Expected real SiYuan doc ID');

  // Wait briefly for SiYuan SQLite indexer to index the new doc
  let docBlock = null;
  for (let i = 0; i < 20; i++) {
    docBlock = await api.getBlockById(docId);
    if (docBlock) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(docBlock, 'Real SiYuan SQLite index should contain newly created document');

  // 2. Enroll document into Foliole IR queue (Priority 2) & verify custom-mf-* block attrs written to real SiYuan
  const topicNode = await repo.enrollBlockAsReading(docId, { explicitPriority: 2 });
  assert.equal(topicNode.effectivePriority, 2);
  const attrs = await api.getBlockAttrs(docId);
  assert.equal(attrs['custom-mf-kind'], 'topic');
  assert.equal(attrs['custom-mf-priority'], '2');

  // 3. In-place Foliole Extract -> spawns real child block in SiYuan & inherits P2 automatically
  const excerpt = await repo.extractFromBlock(docId, '任意实矩阵都可以分解为旋转、缩放、再旋转三步。');
  assert.equal(excerpt.kind, 'excerpt');
  assert.equal(excerpt.effectivePriority, 2, 'Child extract must inherit P2 from parent doc');

  // 4. Formula Cloze FSRS-6 card + Image Occlusion FSRS-6 card
  const latex = 'A = U \\Sigma V^T';
  const toks = tokenizeLatexForCloze(latex);
  const sigmaTok = toks.find((t) => t.text === '\\Sigma');
  assert.ok(sigmaTok);
  const formulaCard = await repo.createClozeCard(docId, {
    title: 'SVD 奇异值矩阵位置',
    clozeKind: 'formula',
    frontMd: `$$${latex}$$`,
    backMd: '中间对角矩阵为非负奇异值矩阵 $\\Sigma$',
    formulaCloze: {
      latex,
      displayMode: true,
      ranges: [{ start: sigmaTok.start, end: sigmaTok.end, group: 1, hint: '奇异值' }],
    },
  });
  assert.equal(formulaCard.clozeKind, 'formula');

  const imageCard = await repo.createClozeCard(docId, {
    title: 'SVD 几何图遮挡',
    clozeKind: 'image',
    frontMd: '![SVD](assets/svd-diagram.png)',
    backMd: '主轴缩放方向',
    imageCloze: {
      assetPath: 'assets/svd-diagram.png',
      masks: [{ id: 'm1', x: 0.1, y: 0.1, w: 0.4, h: 0.3, group: 1 }],
    },
  });
  assert.equal(imageCard.clozeKind, 'image');

  // 5. Foliole Unified Push Flow (1:5), Dive Flow, Reading Advance, FSRS-6 Rating, Gentle Postpone + Undo
  const flow = repo.getUnifiedFlow({ mode: 'recommended' });
  assert.equal(flow.queue.length, 4);

  const dive = await repo.createDive('今晚攻坚 SVD', [notebookId]);
  const diveFlow = repo.getUnifiedFlow({ mode: 'recommended', diveId: dive.id });
  assert.equal(diveFlow.isDiveScoped, true);
  assert.equal(diveFlow.queue.length, 4);

  await repo.advanceReading(topicNode.blockId);
  await repo.rateFsrsNode(formulaCard.blockId, 3);
  const hmBefore = repo.getHeatmap(30);
  assert.ok(hmBefore.todayScore >= 14, `Expected >= 14 Luogu score, got ${hmBefore.todayScore}`);

  // 6. Capture AI Companion Anchor in SiYuan -> Read via REAL MCP Bridge (including real PNG bytes!) -> Propose idempotent Draft -> Approve Draft into real SiYuan block!
  const anchor = await repo.captureReadingAnchor(docId, {
    selectedText: '任意实矩阵 $A = U \\Sigma V^T$',
    userQuestion: '为什么奇异值非负？',
  });
  assert.deepEqual(anchor.assetImages, ['assets/svd-diagram.png']);

  const mcpClient = new SiYuanMcpBridgeClient({ baseUrl, token: realApiToken });
  const mcpAnchor = await mcpClient.getActiveReadingAnchor();
  assert.ok(mcpAnchor.anchor);
  assert.equal(mcpAnchor.anchor.userQuestion, '为什么奇异值非负？');
  assert.equal(mcpAnchor.images.length, 1);
  assert.equal(Buffer.from(mcpAnchor.images[0].base64, 'base64').equals(tinyPng), true, 'MCP bridge MUST receive exact PNG bytes from real SiYuan assets!');

  const proposal1 = await mcpClient.proposeDraftCards({
    idempotencyKey: 'real_e2e_svd_01',
    cards: [
      {
        title: '奇异值非负的原因',
        clozeKind: 'qa',
        frontMd: '为什么实矩阵 SVD 中的奇异值 $\\sigma_i$ 一定非负？',
        backMd: '因为 $\\sigma_i = \\sqrt{\\lambda_i(A^T A)}$，而 $A^T A$ 是半正定对称矩阵，其特征值全部 $\\ge 0$。',
        priority: 1,
        aiNote: '来自真实 SiYuan Kernel MCP 联调',
      },
    ],
  });
  assert.equal(proposal1.createdCount, 1);
  const proposal2 = await mcpClient.proposeDraftCards({
    idempotencyKey: 'real_e2e_svd_01',
    cards: [{ title: 'dup', frontMd: 'dup', backMd: 'dup' }],
  });
  assert.equal(proposal2.replayed, true);

  // Plugin refreshes drafts & human approves -> becomes real SiYuan block + active FSRS-6 card!
  const pending = await repo.refreshDrafts();
  assert.equal(pending.length, 1);
  const approvedNode = await repo.approveDraft(pending[0].id);
  assert.equal(approvedNode.kind, 'item');
  assert.equal(approvedNode.effectivePriority, 1);

  const progress = await mcpClient.getStudyProgress();
  assert.equal(progress.queueStats.draftsCount, 0);
  assert.equal(progress.totalTrackedNodes, 5);
  assert.equal(progress.dives.length, 1);

  // 7. v0.2.0 Automation E2E: Real multi-page PDF upload -> outline + first-page text extraction -> autoImportPdfBook -> Auto-Enroll Sweep -> Auto-Postpone Sweep + Undo
  const pdfBytes = buildSampleTextbookPdf();
  const uploadedPdfPath = await api.uploadPdfAsset('LinearAlgebraIntro.pdf', pdfBytes);
  assert.match(uploadedPdfPath, /^assets\/.*\.pdf$/i);

  const fetchedPdfBytes = await api.getFileBinary(uploadedPdfPath);
  const plan = await parsePdfToChapterPlan(fetchedPdfBytes, {
    bookTitle: '线性代数导论',
    startPriority: 2,
    endPriority: 6,
    staggerDaysPerSection: 1,
    immediateDueCount: 1,
    extractSummaries: true,
  });
  assert.equal(plan.strategy, 'outline', 'Should detect real PDF embedded outline bookmarks');
  assert.equal(plan.totalPages, 3);
  assert.equal(plan.sections.length, 3);
  assert.match(plan.sections[0].leadSummary, /Vectors and Linear Combinations/i);
  assert.match(plan.sections[2].leadSummary, /Eigenvalues and Eigenvectors/i);

  // Physically split EVERY chapter into its own standalone PDF and upload ONLY the split PDFs (zero monolith bloat!)
  const splitter = await PdfPhysicalSplitter.fromBytes(fetchedPdfBytes);
  assert.equal(splitter.totalPages, 3);
  const sectionPdfAssetPaths = {};
  for (let i = 0; i < plan.sections.length; i++) {
    const s = plan.sections[i];
    const partBytes = await splitter.extractRange(s.pageStart, s.pageEnd);
    const partName = buildSplitPdfFileName(plan.bookTitle, i, s.title, s.pageStart, s.pageEnd);
    sectionPdfAssetPaths[s.index] = await api.uploadPdfAsset(partName, partBytes);
  }

  // Verify Chapter 2's physically split PDF downloaded back from real SiYuan has EXACTLY 1 page and Chapter 2 text ONLY!
  const ch2SplitBytes = await api.getFileBinary(sectionPdfAssetPaths[1]);
  const ch2Parsed = await parsePdfToChapterPlan(ch2SplitBytes, {
    bookTitle: 'Ch2 Split Verification',
    extractSummaries: true,
  });
  assert.equal(ch2Parsed.totalPages, 1, 'Physically split Chapter 2 PDF must have exactly 1 page');
  assert.match(ch2Parsed.sections[0].leadSummary, /Solving Linear Equations/i);
  assert.doesNotMatch(ch2Parsed.sections[0].leadSummary, /Eigenvalues/i);

  const imported = await repo.autoImportPdfBook({
    notebookId,
    pdfAssetPath: null,
    sectionPdfAssetPaths,
    plan,
    createDive: true,
    watchBook: true,
  });
  assert.equal(imported.createdSectionDocIds.length, 3);
  assert.ok(imported.diveId, 'Auto PDF import must create dedicated book Dive');
  assert.equal(repo.state.nodes[imported.createdSectionDocIds[1]].sourceAnchor.pdfAsset, sectionPdfAssetPaths[1]);
  assert.equal(repo.state.nodes[imported.createdSectionDocIds[1]].sourceAnchor.pdfPage, 1);

  // Auto-Enroll Sweep: watch notebook -> create new user doc -> runAutomationSweep picks it up automatically
  const watchNb = await api.createNotebook('自动入队测试本');
  await repo.updateAutomation({
    watchedNotebookIds: [watchNb.id],
    autoPostponeEnabled: true,
    autoPostponeThreshold: 2,
    lastAutoPostponeDayKey: null,
  });
  const autoDocId = await api.createDocWithMd(watchNb.id, '/自动捕获笔记', '# 投影矩阵直觉\n\n无需手动点入队。');
  // Wait briefly for SQLite indexer
  for (let i = 0; i < 20; i++) {
    if (await api.getBlockById(autoDocId)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  // Make 2 low-priority nodes overdue so Auto-Postpone triggers cleanly
  const pastMs = Date.now() - 3 * 86_400_000;
  for (const secId of imported.createdSectionDocIds.slice(1)) {
    repo.state.nodes[secId].effectivePriority = 6;
    repo.state.nodes[secId].dueAt = pastMs;
  }
  await repo.saveState();

  const sweep = await repo.runAutomationSweep();
  assert.ok(sweep.autoEnrolledIds.includes(autoDocId), 'Auto-Enroll sweep must pick up new doc in watched notebook');
  assert.ok(sweep.autoPostponedCount >= 2, `Expected auto-postpone >= 2 low-priority items, got ${sweep.autoPostponedCount}`);
  const restored = await repo.undoLastPostpone();
  assert.equal(restored, sweep.autoPostponedCount, 'Auto-postpone must remain 1-click undoable');

  // 8. v0.4.0 SuperMemo/Foliole Grade Panel & Engine Verification on real SiYuan:
  //    - Reading Point persistence + Extracted quotes tracking
  //    - Workload Forecast + Spread Peak Smoother + 1-click Undo
  //    - Knowledge Tree + Retention Analytics + Final Drill + Element Inspector (with real SiYuan backlink query!)
  await repo.saveReadingProgress(docId, 0.62, { readingNote: '读到奇异值非负性证明' });
  assert.equal(repo.state.nodes[docId].readingScrollRatio, 0.62);
  assert.ok((repo.state.nodes[docId].extractedQuotes?.length ?? 0) >= 1, 'Parent topic should record extracted quotes');

  await repo.rateFsrsNode(imageCard.blockId, 1); // Again -> triggers Final Drill
  assert.ok(repo.getFinalDrillNodes().some((n) => n.blockId === imageCard.blockId), 'Again rating must enqueue Final Drill');
  const retentionReport = repo.getRetentionAnalytics(30);
  assert.ok(retentionReport.totalReviews >= 2, 'Review logs must be recorded for True Retention analytics');

  const workload = repo.getWorkloadForecast({ horizonDays: 14 });
  assert.equal(workload.days.length, 14);
  const spreadPlan = await repo.applySpread(imported.createdSectionDocIds, 7);
  assert.ok(spreadPlan.changes.length >= 2, 'Spread must distribute multiple chapters');
  const spreadUndone = await repo.undoLastPostpone();
  assert.equal(spreadUndone, spreadPlan.changes.length, 'Spread must be 1-click undoable');

  const kTree = repo.getKnowledgeTree();
  assert.ok(kTree.length >= 1, 'Knowledge tree must construct hierarchy');
  const inspector = await repo.getElementInspector(docId);
  assert.ok(inspector && inspector.childrenNodes.length >= 2, 'Element inspector must expose bloodline children');
  assert.ok(Array.isArray(inspector.linkedBlocks), 'Element inspector must query SiYuan bi-directional links safely');

  // 9. v0.5.0 Markdown Split, Anki Bulk Import, PDF Crop Image Upload & PDF Page Progress on real SiYuan:
  const longDocId = await api.createDocWithMd(
    notebookId,
    '/长文拆分测试',
    '# 动态规划专题\n\n导言介绍。\n\n## 1. 背包问题\n\n0-1 背包状态转移方程。\n\n## 2. 区间 DP\n\n合并石子问题。',
  );
  for (let i = 0; i < 20; i++) {
    if (await api.getBlockById(longDocId)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const splitRes = await repo.splitMarkdownDocument(longDocId, {
    strategy: 'heading',
    headingLevel: 2,
    createDive: true,
    dismissSource: false,
  });
  assert.ok(splitRes.createdDocIds.length >= 2, `Expected >=2 split subdocs, got ${splitRes.createdDocIds.length}`);
  assert.ok(splitRes.diveId, 'Markdown split should create Dive when requested');

  const uploadedImg = await api.uploadImageAsset('mf-crop-test.png', tinyPng, 'image/png');
  assert.match(uploadedImg, /^assets\/.*\.png$/i, 'uploadImageAsset must return SiYuan asset path');
  await repo.savePdfPageProgress(imported.createdSectionDocIds[0], 3, 10);
  assert.equal(repo.state.nodes[imported.createdSectionDocIds[0]].sourceAnchor.pdfPage, 3);

  const ankiImport = await repo.importAnkiFlashcards({
    notebookId,
    deckName: '算法面试速记',
    cards: [
      { title: 'KMP 时间复杂度', clozeKind: 'text', frontMd: 'KMP 匹配复杂度为 {{c1::O(n+m)}}', backMd: '前缀函数', tags: ['string'] },
      { title: '堆排序稳定性', clozeKind: 'qa', frontMd: '堆排序是稳定排序吗？', backMd: '不稳定', tags: ['sort'] },
    ],
    staggerPerDay: 20,
    createDive: true,
  });
  assert.equal(ankiImport.importedIds.length, 2);
  assert.ok(ankiImport.diveId, 'Anki import must create deck Dive');

  // 10. v0.6.0 Exam Goal Deadline Planner, Timed Mock Exam & Smart Time-Budget Triage on real SiYuan:
  const examGoal = await repo.createExamGoal({
    name: '高数与算法期中考试',
    description: 'SVD + 动规 + Anki 核心卡',
    examDateMs: Date.now() + 7 * 86_400_000,
    sourceIds: [docId, ankiImport.deckDocId],
    targetPriority: 1,
    targetRetention: 0.94,
    dailyMinutesBudget: 30,
    bufferDaysBeforeExam: 2,
    applyDeadlineScheduleNow: true,
  });
  const examReports = repo.getExamGoalReports();
  assert.equal(examReports.length, 1);
  assert.ok(examReports[0].totalNodes >= 3, `Expected >=3 exam syllabus nodes, got ${examReports[0].totalNodes}`);

  const mockQuestions = repo.selectExamMockQuestions(examGoal.id, { questionCount: 3, includeReadingPrompts: true });
  assert.ok(mockQuestions.length >= 2, 'Mock exam must select syllabus questions');
  const mockSess = await repo.recordMockExamSession(examGoal.id, {
    startedAt: Date.now() - 120_000,
    finishedAt: Date.now(),
    durationLimitSec: 900,
    answers: mockQuestions.map((q, idx) => ({
      blockId: q.blockId,
      title: q.title,
      rating: idx === 0 ? 1 : 3,
      spentSec: 30,
    })),
    syncToFsrs: true,
  });
  assert.equal(mockSess.totalQuestions, mockQuestions.length);
  assert.equal(mockSess.weakBlockIds.length, 1);

  const triageApplied = await repo.applySmartTimeTriage(5);
  assert.ok(triageApplied.selectedBlockIds.length >= 1, 'Smart triage must select high-value core subset');
  if (triageApplied.deferredChanges.length > 0) {
    const undoneTriage = await repo.undoLastPostpone();
    assert.equal(undoneTriage, triageApplied.deferredChanges.length, 'Smart time triage rollover must be 1-click undoable');
  }

  // 11. v0.6.1 Delete (queue-only & real SiYuan doc delete) + Orphan cleanup verification:
  const delDocId = await api.createDocWithMd(notebookId, '/待删除测试文档', '# 待删除\n\n测试连同思源原文档彻底删除。');
  for (let i = 0; i < 20; i++) {
    if (await api.getBlockById(delDocId)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  await repo.enrollBlockAsReading(delDocId);
  assert.ok(repo.state.nodes[delDocId], 'Temp doc should be enrolled before delete');
  const delRes = await repo.deleteNodes([delDocId], { alsoDeleteInSiYuan: true });
  assert.equal(delRes.removedFromMemoFlow, 1);
  assert.equal(delRes.deletedInSiYuan, 1);
  assert.equal(repo.state.nodes[delDocId], undefined);

  // Simulate user deleting a doc directly inside SiYuan sidebar -> cleanupOrphanNodes must detect & purge it
  const orphanDocId = await api.createDocWithMd(notebookId, '/孤儿测试文档', '# 孤儿测试');
  for (let i = 0; i < 20; i++) {
    if (await api.getBlockById(orphanDocId)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  await repo.enrollBlockAsReading(orphanDocId);
  await api.deleteBlockOrDoc(orphanDocId);
  for (let i = 0; i < 20; i++) {
    if (!(await api.getBlockById(orphanDocId))) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const purgedOrphans = await repo.cleanupOrphanNodes();
  assert.ok(purgedOrphans.includes(orphanDocId), 'cleanupOrphanNodes must purge deleted SiYuan doc');

  // 12. v0.7.0 + v0.9.0 Sequential Book Skip / Complete-to-Next, Pull-Upcoming & Today Unlimited verification:
  const ch1Id = imported.createdSectionDocIds[0];
  const ch2Id = imported.createdSectionDocIds[1];
  const ch3Id = imported.createdSectionDocIds[2];
  assert.equal(repo.state.nodes[ch1Id].readingMode, 'sequential', 'PDF textbooks must default to sequential reading mode');
  repo.state.nodes[ch2Id].dueAt = Date.now() + 2 * 86_400_000;
  repo.state.nodes[ch3Id].dueAt = Date.now() + 5 * 86_400_000;
  await repo.saveState();

  // Skipping Ch 1 (e.g. Preface) in sequential mode dismisses it permanently & unlocks Ch 2 today!
  const skipRes = await repo.skipNodeAndPullNext(ch1Id);
  assert.equal(repo.state.nodes[ch1Id].lifecycle, 'dismissed', 'Skipped sequential chapter must be dismissed (never nags again)');
  assert.equal(skipRes.pulledNode?.blockId, ch2Id, 'Skipping Ch 1 must unlock Ch 2 in exact book order');
  assert.ok((repo.state.nodes[ch2Id].dueAt ?? Infinity) <= Date.now() + 1000, 'Ch 2 must become due today immediately');

  // Completing Ch 2 dismisses Ch 2 & immediately unlocks Ch 3 today — never loops back to Ch 1 or Ch 2!
  const compRes = await repo.completeSequentialChapterAndAdvanceNext(ch2Id);
  assert.equal(repo.state.nodes[ch2Id].lifecycle, 'dismissed', 'Completed sequential chapter must be dismissed');
  assert.equal(compRes.nextChapter?.blockId, ch3Id, 'Completing Ch 2 must unlock Ch 3 immediately');
  assert.ok((repo.state.nodes[ch3Id].dueAt ?? Infinity) <= Date.now() + 1000, 'Ch 3 must become due today immediately');

  const unlim = await repo.addTodayExtraStudyBudget({ unlimited: true });
  assert.equal(unlim.unlimited, true);
  assert.equal(repo.getEffectiveRulesForToday().dailyReadingBudget, 9999);

  // 13. v0.8.0 AI Deep Page Explanation -> MCP publish_ai_explanation -> Highlight-to-Card loop:
  const deepAnchor = await repo.requestPageDeepExplanation(docId, {
    pageImageAsset: 'assets/svd-diagram.png',
    pdfPage: 7,
  });
  assert.equal(deepAnchor.pdfPage, 7);
  assert.ok(deepAnchor.assetImages.includes('assets/svd-diagram.png'));

  const publishedExp = await mcpClient.publishAiExplanation({
    sourceBlockId: docId,
    title: '奇异值分解 SVD 第 7 页精讲',
    pdfPage: 7,
    appendToSiYuanDoc: true,
    explanationMd: [
      '## 1. 核心直觉',
      '矩阵 $A$ 作用于单位球面，先经 $V^T$ 正交旋转，再沿主轴拉伸 $\\sigma_i$ 倍，最后经 $U$ 旋转。',
      '',
      '## 2. 易错点',
      '非方阵没有特征分解，但一定存在奇异值分解 $A = U \\Sigma V^T$。',
    ].join('\n'),
  });
  assert.ok(publishedExp.explanationId, 'MCP publishAiExplanation must return explanationId');
  assert.ok(publishedExp.siyuanBlockId, 'MCP publishAiExplanation must append a real native SiYuan block');

  const refreshedExps = await repo.refreshExplanations();
  const nodeExps = repo.getExplanationsForNode(docId);
  assert.ok(refreshedExps.length >= 1 && nodeExps.length >= 1, 'Repository must receive published AI explanation');
  assert.ok(nodeExps[0].explanationMd.includes('非方阵没有特征分解'));

  // Simulate user highlighting a confusing excerpt from the AI explanation & saving as FSRS-6 card
  const aiExcerptCard = await repo.createClozeCard(docId, {
    title: '非方阵为什么总能做 SVD',
    clozeKind: 'qa',
    frontMd: '请解释：非方阵没有特征分解，为什么一定存在 SVD？',
    backMd: '非方阵没有特征分解，但一定存在奇异值分解 $A = U \\Sigma V^T$。',
    priority: 1,
  });
  assert.equal(aiExcerptCard.effectivePriority, 1);

  // 14. v0.8.1 Regression tests: >64 docs SQL LIMIT fix, strict book sequence repair & native SiYuan PDF .sya annotations!
  // Create 68 real docs (exceeding SiYuan SQL default LIMIT 64) and verify findExistingBlockIds finds ALL 68!
  const bulkIds = [];
  for (let k = 0; k < 68; k++) {
    const id = await api.createDocWithMd(notebookId, `/极限测试68章/${String(k + 1).padStart(2, '0')}_节`, `# 第 ${k + 1} 节`);
    bulkIds.push(id);
  }
  // Wait for SQLite index of last doc
  for (let i = 0; i < 30; i++) {
    if (await api.getBlockById(bulkIds[67])) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const foundSet = await api.findExistingBlockIds(bulkIds);
  assert.equal(foundSet.size, 68, `findExistingBlockIds MUST return all 68 docs without SiYuan LIMIT 64 truncation (got ${foundSet.size})`);

  // Test native SiYuan PDF .sya annotation read & import via official /api/asset/setFileAnnotation & /api/asset/getFileAnnotation!
  const annoPdfAsset = Object.values(sectionPdfAssetPaths)[0];
  assert.ok(annoPdfAsset, 'Expected split PDF asset path');
  const fakeSya = JSON.stringify({
    '20261201105000-pdfan01': {
      color: 'var(--b3-pdf-background1)',
      content: '向量空间的核心公理：对加法和数乘封闭',
      type: 'text',
      pages: [{ index: 0, positions: [[72, 600, 320, 620]] }],
    },
    '20261201105000-pdfan02': {
      color: 'var(--b3-pdf-background2)',
      content: '',
      mode: 'rect',
      pages: [{ index: 0, positions: [[100, 400, 420, 520]] }],
    },
  });
  await api.postJson('/api/asset/setFileAnnotation', {
    path: `${annoPdfAsset}.sya`,
    data: fakeSya,
  });
  const nativeAnnos = await repo.listNativePdfAnnotations(imported.createdSectionDocIds[0], annoPdfAsset);
  assert.equal(nativeAnnos.annotations.length, 2, 'Must parse both text & rect native SiYuan PDF annotations');
  assert.equal(nativeAnnos.annotations[0].imported, false);
  const importedAnnoNode = await repo.importNativePdfAnnotation(
    imported.createdSectionDocIds[0],
    nativeAnnos.annotations[0],
  );
  assert.ok(importedAnnoNode.frontMd.includes(`<<${annoPdfAsset}/20261201105000-pdfan01`), 'Imported excerpt must include clickable native PDF annotation ref');
  const nativeAnnosAfter = await repo.listNativePdfAnnotations(imported.createdSectionDocIds[0], annoPdfAsset);
  assert.equal(nativeAnnosAfter.annotations[0].imported, true, 'Imported annotation must be marked deduplicated');

  // Re-activate chapters temporarily to test repairBookSequenceOrder restores scrambled order cleanly
  repo.state.nodes[ch2Id].lifecycle = 'active';
  repo.state.nodes[ch2Id].reps = 0;
  repo.state.nodes[ch2Id].dueAt = Date.now() + 3 * 86_400_000;
  repo.state.nodes[ch3Id].lifecycle = 'active';
  repo.state.nodes[ch3Id].reps = 0;
  repo.state.nodes[ch3Id].dueAt = Date.now() - 86_400_000;
  await repo.saveState();
  const repairedN = await repo.repairBookSequenceOrder();
  assert.ok(repairedN >= 1, 'repairBookSequenceOrder must fix out-of-order chapters');
  assert.ok(
    repo.state.nodes[ch3Id].dueAt >= repo.state.nodes[ch2Id].dueAt,
    'Chapter 3 dueAt must NOT precede Chapter 2 after sequence repair',
  );

  console.log('\nALL REAL SIYUAN KERNEL v' + version + ' E2E TESTS (INCLUDING v0.9.0 SEQUENTIAL LINEAR BOOK READING) PASSED!', {
    notebookId,
    docId,
    pdfSectionsCreated: imported.createdSectionDocIds.length,
    splitChapterPdfsVerified: Object.keys(sectionPdfAssetPaths).length,
    markdownSplitSubdocs: splitRes.createdDocIds.length,
    ankiCardsImported: ankiImport.importedIds.length,
    examGoalNodes: examReports[0].totalNodes,
    mockExamScorePct: mockSess.scorePct,
    triageSelected: triageApplied.selectedBlockIds.length,
    triageDeferred: triageApplied.deferredChanges.length,
    pdfCropImageUploaded: uploadedImg,
    autoEnrolled: sweep.autoEnrolledIds.length,
    autoPostponedAndUndone: sweep.autoPostponedCount,
    spreadAndUndone: spreadPlan.changes.length,
    knowledgeTreeRoots: kTree.length,
    trueRetentionReviews: retentionReport.totalReviews,
    todayScore: progress.todayScore,
    pngBytesVerified: mcpAnchor.images[0].bytes,
    aiExplanationBlockId: publishedExp.siyuanBlockId,
    aiExcerptCardId: aiExcerptCard.blockId,
    bulk68DocsVerified: foundSet.size,
    nativePdfAnnotationsParsed: nativeAnnos.annotations.length,
    repairedChaptersCount: repairedN,
  });
} catch (err) {
  console.error('REAL SIYUAN E2E FAILED:', err);
  if (stderrTail) console.error('Kernel stderr tail:\n', stderrTail);
  process.exitCode = 1;
} finally {
  proc.kill();
  await new Promise((r) => setTimeout(r, 800));
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows handle release delay
  }
}
