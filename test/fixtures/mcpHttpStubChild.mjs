// A stand-in for dist/mcpHttpChild.js in test/mcpHttp.test.mjs: the real session handling (mcpSessions)
// with a two-tool server, `who` (this child's pid and the caller's session id) and `slow` (answers after
// SLOW_MS), so a test can tell children apart and hold a call open across a reload.
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { mcpSessions } from '../../dist/mcpSessions.js';
import { callerSessionId } from '../../dist/caller.js';

function createServer() {
  const s = new Server({ name: 'stub', version: '1' }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: 'who', inputSchema: { type: 'object' } }, { name: 'slow', inputSchema: { type: 'object' } }] }));
  s.setRequestHandler(CallToolRequestSchema, async (r) => {
    if (r.params.name === 'slow') await new Promise((ok) => setTimeout(ok, Number(process.env.SLOW_MS || 1500)));
    return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, caller: callerSessionId() }) }] };
  });
  return s;
}

const mcp = mcpSessions(createServer);
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') return res.writeHead(200).end('ok');
  mcp.handle(req, res);
});
server.listen(process.argv[2], () => process.send({ type: 'ready' }));
process.on('message', async (m) => {
  if (m?.type !== 'drain') return;
  server.close();
  await mcp.whenIdle();
  server.closeAllConnections();
  await mcp.closeAll();
  process.exit(0);
});
