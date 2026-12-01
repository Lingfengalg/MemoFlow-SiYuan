import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SiYuanMcpBridgeClient, type SiYuanBridgeOptions } from './siyuan-bridge-client.js';

export function createMemoFlowSiYuanMcpServer(options: SiYuanBridgeOptions = {}) {
  const client = new SiYuanMcpBridgeClient(options);
  const server = new McpServer({
    name: 'memoflow-siyuan',
    version: '0.8.0',
  });

  server.tool(
    'configure_siyuan_connection',
    'Connect and verify Antigravity to the user\'s local or remote SiYuan Note kernel (saves connection URL and API Token locally and verifies connectivity immediately).',
    {
      apiUrl: z
        .string()
        .default('http://127.0.0.1:6806')
        .describe('SiYuan Note Kernel URL, e.g. http://127.0.0.1:6806 (local or SSH tunnel) or https://your-siyuan-domain'),
      apiToken: z
        .string()
        .min(1)
        .describe('SiYuan API Token copied from SiYuan Settings -> About -> API token'),
    },
    async ({ apiUrl, apiToken }) => {
      const res = await client.configureConnection(apiUrl, apiToken);
      return {
        content: [
          {
            type: 'text' as const,
            text: `已成功连接到思源笔记 v${res.version}（${res.apiUrl}）！后续可直接调用 get_reading_anchor 免截图伴读，或调用 propose_draft_cards 推送待审闪卡。`,
          },
        ],
      };
    },
  );

  server.tool(
    'get_reading_anchor',
    'Read the user\'s current SiYuan Note reading block, surrounding context, user question, and any embedded PNG/PDF crop images directly (no manual screenshots needed).',
    {},
    async () => {
      const { anchor, images } = await client.getActiveReadingAnchor();
      if (!anchor) {
        return {
          content: [
            {
              type: 'text' as const,
              text: '当前思源笔记中尚未捕获伴读锚点。请提醒用户在思源文档中点击 MemoFlow「捕获当前块发给 Antigravity」（或快捷键 Alt+Shift+A）。',
            },
          ],
        };
      }

      const summary = [
        `# 当前思源伴读锚点：${anchor.title}`,
        `- Block ID: \`${anchor.blockId}\``,
        `- Root Doc ID: \`${anchor.rootDocId}\``,
        anchor.pdfAsset ? `- 关联 PDF: \`${anchor.pdfAsset}\`` : null,
        anchor.userQuestion ? `- 用户提问：${anchor.userQuestion}` : null,
        '',
        '## 选中 / 当前段落',
        anchor.selectedText,
        '',
        '## 上下文段落',
        anchor.surroundingMarkdown,
      ]
        .filter((line) => line !== null)
        .join('\n');

      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text: summary }];

      for (const img of images) {
        content.push({
          type: 'image',
          data: img.base64,
          mimeType: img.mimeType,
        });
      }

      return { content };
    },
  );

  server.tool(
    'search_siyuan_knowledge',
    'Search the user\'s local SiYuan Note SQLite knowledge base by keyword to check prior notes or concepts before explaining or proposing cards.',
    {
      query: z.string().min(1).describe('Keyword or phrase to search in SiYuan Note blocks'),
      limit: z.number().int().min(1).max(30).optional().describe('Maximum results to return (default 15)'),
    },
    async ({ query, limit }) => {
      const hits = await client.searchKnowledge(query, limit ?? 15);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ query, count: hits.length, hits }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'propose_draft_cards',
    'Submit AI-suggested flashcards (QA, Text Cloze with {{c1::...}}, or Formula Cloze) into the user\'s MemoFlow-SiYuan Drafts Inbox for human review. Idempotent by idempotencyKey; NEVER directly inserts into active FSRS queue without approval.',
    {
      idempotencyKey: z.string().min(4).describe('Unique idempotency key for this proposal batch'),
      sourceBlockId: z.string().optional().describe('Optional SiYuan source block ID (defaults to active reading anchor)'),
      cards: z
        .array(
          z.object({
            title: z.string().min(1),
            clozeKind: z.enum(['qa', 'text', 'formula']).optional(),
            frontMd: z.string().min(1),
            backMd: z.string(),
            formulaCloze: z
              .object({
                latex: z.string(),
                displayMode: z.boolean().optional(),
                ranges: z.array(
                  z.object({
                    start: z.number().int().nonnegative(),
                    end: z.number().int().positive(),
                    group: z.number().int().positive(),
                    hint: z.string().optional(),
                  }),
                ),
              })
              .nullable()
              .optional(),
            priority: z.number().int().min(0).max(9).optional(),
            aiNote: z.string().optional(),
          }),
        )
        .min(1)
        .max(10),
    },
    async ({ idempotencyKey, sourceBlockId, cards }) => {
      const res = await client.proposeDraftCards({ idempotencyKey, sourceBlockId, cards });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(res, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'publish_ai_explanation',
    'Publish a thorough, structured AI deep explanation (Markdown + LaTeX) for the user\'s current SiYuan page/PDF back into SiYuan Note AND MemoFlow\'s interactive AI Explanation panel, so the user can highlight any confusing part of the explanation and turn it into an FSRS-6 flashcard or excerpt in 1 click.',
    {
      title: z.string().min(1).describe('Clear title of this page/concept deep explanation'),
      explanationMd: z
        .string()
        .min(10)
        .describe('Detailed, structured Markdown + LaTeX explanation (intuition, step-by-step formula breakdown, examples, pitfalls)'),
      sourceBlockId: z.string().optional().describe('Optional SiYuan block/doc ID (defaults to active reading anchor)'),
      pdfPage: z.number().int().positive().optional().describe('Optional PDF page number being explained'),
      userQuestion: z.string().optional().describe('Optional specific user question or follow-up excerpt being answered'),
      appendToSiYuanDoc: z
        .boolean()
        .optional()
        .default(true)
        .describe('Whether to also append the explanation natively into the SiYuan document (default true)'),
    },
    async ({ title, explanationMd, sourceBlockId, pdfPage, userQuestion, appendToSiYuanDoc }) => {
      const res = await client.publishAiExplanation({
        title,
        explanationMd,
        sourceBlockId,
        pdfPage,
        userQuestion,
        appendToSiYuanDoc,
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: `已将超详细精讲《${title}》写回思源笔记与 MemoFlow「🤖 AI 精讲」面板（explanationId=${res.explanationId}${res.siyuanBlockId ? `, siyuanBlockId=${res.siyuanBlockId}` : ''}）。用户现在可以直接在精讲里划选任何没听懂的部分，一键存为 FSRS-6 闪卡/公式挖空卡，或继续追问！`,
          },
        ],
      };
    },
  );

  server.tool(
    'get_study_progress',
    'Inspect the user\'s current Foliole unified flow queue counts, Dive collections, and Luogu 04:00 daily heatmap progress.',
    {},
    async () => {
      const progress = await client.getStudyProgress();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(progress, null, 2),
          },
        ],
      };
    },
  );

  return { server, client };
}

export async function runStdioServer(options: SiYuanBridgeOptions = {}): Promise<void> {
  const { server } = createMemoFlowSiYuanMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
