#!/usr/bin/env node
import { runStdioServer } from './server.js';

const dataDirArg = process.argv.find((a) => a.startsWith('--data-dir='));
const dataDir = dataDirArg ? dataDirArg.slice('--data-dir='.length) : process.env.MEMOFLOW_SIYUAN_DATA_DIR;

runStdioServer({ dataDir }).catch((err) => {
  console.error('[memoflow-siyuan-mcp] fatal:', err);
  process.exit(1);
});
