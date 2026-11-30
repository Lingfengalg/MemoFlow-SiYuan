import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

  console.log('\nALL REAL SIYUAN KERNEL v' + version + ' E2E TESTS PASSED!', {
    notebookId,
    docId,
    trackedNodes: progress.totalTrackedNodes,
    todayScore: progress.todayScore,
    pngBytesVerified: mcpAnchor.images[0].bytes,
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
