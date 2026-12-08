#!/usr/bin/env node
// The data MCP, as every client starts it: a supervisor (mcpSupervisor.ts) that runs the real server,
// mcpServer.ts, and loads each new build into a running session. Keep this file and the supervisor small;
// they are the only code a long-lived session never reloads.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { supervise } from './mcpSupervisor.js';

const ops = createRequire(import.meta.url)('../ops_report.cjs');
ops.install({
  machine: process.env.OPS_MACHINE || (process.env.FLY_APP_NAME ? 'fly' : process.platform === 'darwin' ? 'mac' : 'pi'),
  service: 'data-mcp',
});

const here = path.dirname(fileURLToPath(import.meta.url));
const s = supervise({ server: process.env.DATA_MCP_SERVER || path.join(here, 'mcpServer.js'), input: process.stdin, output: process.stdout, onGone: () => process.exit(0) });
process.stdin.on('end', () => { s.close(); process.exit(0); });
