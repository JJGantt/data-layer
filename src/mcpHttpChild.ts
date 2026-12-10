// The child of the shared HTTP data server (mcpHttp.ts): the MCP sessions themselves, on a private
// unix socket the front proxies to. One child serves every session on the machine; a new build starts
// a new child and this one drains (finishes the calls in flight, then exits).
//
//   node dist/mcpHttpChild.js <socket path>     (started by mcpHttp.js, never by hand)
import http from 'node:http';
import { createServer } from './mcpServer.js';
import { mcpSessions } from './mcpSessions.js';

const sock = process.argv[2];
if (!sock || !process.send) {
  console.error('mcpHttpChild: started without a socket path or an IPC channel; mcpHttp.js starts it');
  process.exit(2);
}

const mcp = mcpSessions(createServer);
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
  mcp.handle(req, res).catch((e) => {
    console.error(`[data-mcp-http] request failed: ${e?.stack || e}`);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: String(e?.message || e) }, id: null }));
  });
});
const sweeper = setInterval(() => mcp.sweep(), 60_000);
sweeper.unref();

server.on('error', (e) => { console.error(`[data-mcp-http] cannot listen on ${sock}: ${e.message}`); process.exit(1); });
server.listen(sock, () => process.send!({ type: 'ready' }));

let draining = false;
async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  server.close();
  await mcp.whenIdle();
  server.closeAllConnections();   // the GET streams: their clients reconnect to the new child
  await mcp.closeAll();
  process.exit(0);
}
process.on('message', (m: any) => { if (m?.type === 'drain') drain(); });
// The front is gone (it crashed or was stopped): nothing will ever reach this child again.
process.on('disconnect', () => drain());
