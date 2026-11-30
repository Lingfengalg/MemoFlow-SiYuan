#!/usr/bin/env node
import { runStdioServer } from './server.js';

runStdioServer().catch((err) => {
  console.error('[memoflow-siyuan-mcp] fatal:', err);
  process.exit(1);
});
