import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const outDir = join(pkgRoot, 'dist-plugin');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'skills/memoflow-siyuan-companion'), { recursive: true });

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

writeFileSync(
  join(outDir, 'plugin.json'),
  JSON.stringify(
    {
      name: 'memoflow-siyuan-companion',
      version: '0.1.0',
      description: 'Antigravity AI companion MCP bridge for MemoFlow-SiYuan (zero-screenshot PDF/note reading anchor + draft flashcards).',
      mcpServers: {
        memoflow_siyuan: {
          command: 'node',
          args: ['./mcp-server.mjs'],
          env: {
            SIYUAN_API_URL: 'http://127.0.0.1:6806',
          },
        },
      },
    },
    null,
    2,
  ),
);

cpSync(
  join(pkgRoot, 'skills/memoflow-siyuan-companion/SKILL.md'),
  join(outDir, 'skills/memoflow-siyuan-companion/SKILL.md'),
);

console.log(`Bundled Antigravity MCP plugin at ${outDir}`);
