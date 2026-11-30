// A stand-in data MCP server for mcpSupervisor.test.mjs: answers initialize, `who` (its pid and how many
// initializes it saw), `slow` (after FAKE_SLOW_MS) and `die` (exits without answering).
import readline from 'node:readline';
let inits = 0, initialized = 0;
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') { inits++; out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }); }
  else if (m.method === 'notifications/initialized') initialized++;
  else if (m.method === 'who') out({ jsonrpc: '2.0', id: m.id, result: { pid: process.pid, inits, initialized } });
  else if (m.method === 'slow') setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { pid: process.pid } }), Number(process.env.FAKE_SLOW_MS || 300));
  else if (m.method === 'die') process.exit(3);
});
