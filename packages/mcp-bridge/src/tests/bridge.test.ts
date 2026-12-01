import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { SiYuanMcpBridgeClient } from '../siyuan-bridge-client.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test('SiYuanMcpBridgeClient reads active anchor with real PNG image, searches SQL, and proposes idempotent drafts', async () => {
  const files = new Map<string, Buffer>();
  files.set(
    '/data/storage/petal/memoflow-siyuan/active-anchor.json',
    Buffer.from(
      JSON.stringify({
        id: 'anc_1',
        blockId: '20261130190000-abcdefg',
        rootDocId: '20261130180000-doc0001',
        notebookId: '20261130170000-nb00001',
        title: '奇异值分解 SVD',
        selectedText: '任意实矩阵 $A = U \\Sigma V^T$',
        surroundingMarkdown: '奇异值分解把线性变换拆成旋转、缩放、再旋转。\n\n![svd](assets/svd-crop.png)',
        assetImages: ['assets/svd-crop.png'],
        userQuestion: '为什么 Sigma 对角线是非负的？',
        capturedAt: Date.now(),
      }),
      'utf8',
    ),
  );
  files.set('/data/assets/svd-crop.png', TINY_PNG);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    assert.equal(req.headers.authorization, 'Token test_tok_123');
    const url = req.url ?? '';
    const body = await readBody(req);

    if (url === '/api/file/getFile') {
      const { path } = JSON.parse(body.toString('utf8')) as { path: string };
      const buf = files.get(path);
      if (!buf) {
        res.statusCode = 202;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ code: 404, msg: 'not found', data: null }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', path.endsWith('.png') ? 'image/png' : 'application/json');
      res.end(buf);
      return;
    }

    if (url === '/api/file/putFile') {
      const raw = body.toString('utf8');
      const pathMatch = raw.match(/name="path"\r\n\r\n([^\r\n]+)/);
      const fileMatch = raw.match(/filename="data\.json"\r\nContent-Type:[^\r\n]+\r\n\r\n([\s\S]+?)\r\n--/);
      assert.ok(pathMatch && fileMatch, 'Expected multipart path & file');
      files.set(pathMatch[1]!, Buffer.from(fileMatch[1]!, 'utf8'));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 0, msg: '', data: null }));
      return;
    }

    if (url === '/api/query/sql') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          code: 0,
          msg: '',
          data: [
            {
              id: '20261130190000-abcdefg',
              root_id: '20261130180000-doc0001',
              hpath: '/线性代数/SVD',
              type: 'p',
              content: '任意实矩阵 A = U Sigma V^T',
            },
          ],
        }),
      );
      return;
    }

    if (url === '/api/block/appendBlock') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          code: 0,
          msg: '',
          data: [{ doOperations: [{ id: '20261201100000-aiexp01' }] }],
        }),
      );
      return;
    }

    if (url === '/api/attr/setBlockAttrs') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 0, msg: '', data: null }));
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  try {
    const client = new SiYuanMcpBridgeClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: 'test_tok_123',
    });

    const { anchor, images } = await client.getActiveReadingAnchor();
    assert.ok(anchor);
    assert.equal(anchor.title, '奇异值分解 SVD');
    assert.equal(images.length, 1);
    assert.equal(images[0]!.mimeType, 'image/png');
    assert.equal(Buffer.from(images[0]!.base64, 'base64').equals(TINY_PNG), true);

    const hits = await client.searchKnowledge('SVD');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.hpath, '/线性代数/SVD');

    const p1 = await client.proposeDraftCards({
      idempotencyKey: 'batch_svd_001',
      cards: [
        {
          title: 'SVD 几何直觉',
          clozeKind: 'text',
          frontMd: '奇异值分解将任意线性变换拆解为 {{c1::旋转、沿主轴缩放、再旋转}}。',
          backMd: '$U, V$ 为正交矩阵，$\\Sigma$ 对角线为非负奇异值。',
          priority: 2,
          aiNote: '来自伴读讨论',
        },
      ],
    });
    assert.equal(p1.replayed, false);
    assert.equal(p1.createdCount, 1);

    // Idempotent retry MUST NOT duplicate drafts
    const p2 = await client.proposeDraftCards({
      idempotencyKey: 'batch_svd_001',
      cards: [
        {
          title: 'SVD 几何直觉',
          frontMd: 'duplicate attempt',
          backMd: 'dup',
        },
      ],
    });
    assert.equal(p2.replayed, true);
    assert.equal(p2.createdCount, 0);
    assert.deepEqual(p2.draftIds, p1.draftIds);

    const prog = await client.getStudyProgress();
    assert.equal(prog.queueStats.draftsCount, 1);

    const pub = await client.publishAiExplanation({
      title: 'SVD 深度精讲',
      explanationMd: '## 直觉\n矩阵 $A = U \\Sigma V^T$ 把空间做旋转-缩放-再旋转。',
      appendToSiYuanDoc: true,
    });
    assert.ok(pub.explanationId);
    assert.equal(pub.siyuanBlockId, '20261201100000-aiexp01');
    const rawExp = files.get('/data/storage/petal/memoflow-siyuan/explanations.json')?.toString('utf8');
    assert.ok(rawExp && rawExp.includes('SVD 深度精讲'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
