import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const pluginDist = join(repoRoot, 'packages/plugin/dist');

if (!existsSync(join(pluginDist, 'plugin.json')) || !existsSync(join(pluginDist, 'index.js'))) {
  console.error('Plugin dist not built yet. Run `npm run build:plugin` first.');
  process.exit(1);
}

function discoverWorkspaces() {
  const candidates = [];
  if (process.env.SIYUAN_WORKSPACE) candidates.push(process.env.SIYUAN_WORKSPACE);
  if (process.argv[2]) candidates.push(process.argv[2]);

  const home = homedir();
  const wsConf = join(home, '.config', 'siyuan', 'workspace.json');
  if (existsSync(wsConf)) {
    try {
      const list = JSON.parse(readFileSync(wsConf, 'utf8'));
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
          else if (item?.path) candidates.push(item.path);
        }
      }
    } catch {
      // ignore malformed workspace.json
    }
  }

  candidates.push(join(home, 'SiYuan'), join(home, 'Documents', 'SiYuan'));

  const unique = [];
  for (const c of candidates) {
    const abs = resolve(c);
    if (!unique.includes(abs) && existsSync(join(abs, 'data'))) {
      unique.push(abs);
    }
  }
  return unique;
}

let targets = discoverWorkspaces();
if (targets.length === 0) {
  const fallback = resolve(process.env.SIYUAN_WORKSPACE || join(homedir(), 'SiYuan'));
  mkdirSync(join(fallback, 'data', 'plugins'), { recursive: true });
  targets = [fallback];
}

for (const ws of targets) {
  const dest = join(ws, 'data', 'plugins', 'memoflow-siyuan');
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(pluginDist, dest, { recursive: true });
  console.log(`Installed memoflow-siyuan plugin to: ${dest}`);
}
