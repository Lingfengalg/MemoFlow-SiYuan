import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const outDir = join(pkgRoot, 'dist-plugin');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'skills/memoflow-siyuan-companion'), { recursive: true });
mkdirSync(join(outDir, 'assets'), { recursive: true });

await esbuild.build({
  entryPoints: [join(pkgRoot, 'src/cli.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  outfile: join(outDir, 'mcp-server.mjs'),
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

// Official Antigravity plugin.json (strict allowed top-level fields only)
writeFileSync(
  join(outDir, 'plugin.json'),
  JSON.stringify(
    {
      name: 'memoflow-siyuan',
      displayName: 'MemoFlow 思源免截图伴读',
      description: 'Connect Antigravity to SiYuan Note for zero-screenshot PDF/formula AI companion reading, knowledge search, and idempotent FSRS-6 draft flashcards.',
      version: '0.8.2',
      logo: 'assets/logo.svg',
      repository: 'https://github.com/Lingfengalg/MemoFlow-SiYuan',
      suggestedPrompts: [
        '读取我思源笔记当前正在看的这一页和 PDF 截图，写一份最详细的逐点精讲并直接发回思源',
        '针对我在原生 PDF 里标注或卡壳的困惑，先通俗讲透并写回思源，同时直接帮我总结成 3~5 张原子闪卡',
        '针对我刚才在 AI 讲解里划选的还是不太懂的那一段，用更通俗的例子拆解并总结成卡片',
        '查看我今天在思源里的渐进学习队列进度和洛谷打卡热力图',
      ],
    },
    null,
    2,
  ),
);

// Official Antigravity mcp_config.json using ${PLUGIN_ROOT} and ${PLUGIN_DATA}
writeFileSync(
  join(outDir, 'mcp_config.json'),
  JSON.stringify(
    {
      mcpServers: {
        'memoflow-siyuan': {
          command: 'node',
          args: ['${PLUGIN_ROOT}/mcp-server.mjs', '--data-dir=${PLUGIN_DATA}'],
          tools: {
            configure_siyuan_connection: { eager: true },
            get_reading_anchor: { eager: true },
            publish_ai_explanation: { eager: true },
            propose_draft_cards: { eager: true },
          },
        },
      },
    },
    null,
    2,
  ),
);

writeFileSync(
  join(outDir, 'assets/logo.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <rect x="14" y="14" width="100" height="100" rx="22" fill="#1b7a43"/>
  <path d="M36 90V38h13l15 26 15-26h13v52H80V60L67.5 81h-7L48 60v30H36z" fill="#f6f7f4"/>
</svg>
`,
);

cpSync(
  join(pkgRoot, 'skills/memoflow-siyuan-companion/SKILL.md'),
  join(outDir, 'skills/memoflow-siyuan-companion/SKILL.md'),
);

console.log(`Bundled Antigravity MCP plugin at ${outDir}`);
