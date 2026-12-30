// onInserts after Supabase restarts its Realtime server: the channel rejoins, is told it is subscribed, and has its
// subscription deleted. It must join once more and hear again (src/realtime.ts RENEW_MS). The real client, against a
// stand-in server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';

const web = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(q.method === 'PATCH' ? '[{"id":"x"}]' : '[]'); });
const server = new WebSocketServer({ server: web });
await new Promise((r) => web.listen(0, r));
process.env.SUPABASE_URL = `http://127.0.0.1:${web.address().port}`;
process.env.SUPABASE_KEY = 'k';
const { onInserts } = await import('../dist/realtime.js');

const joined = new Map();
let nextId = 1, joins = 0;
server.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const [joinRef, ref, topic, event, payload] = Array.isArray(m) ? m : [m.join_ref, m.ref, m.topic, m.event, m.payload];
    const send = (ev, body, r = null) => ws.send(JSON.stringify(Array.isArray(m) ? [joinRef, r, topic, ev, body]
      : { join_ref: joinRef, ref: r, topic, event: ev, payload: body }));
    let response = {};
    if (event === 'phx_join') {
      const changes = payload.config.postgres_changes.map((c) => ({ ...c, id: nextId++ }));
      joined.set(topic, { send, joinRef, ids: changes.map((c) => c.id) });
      joins += 1;
      response = { postgres_changes: changes };
    } else if (event === 'phx_leave' && joined.get(topic)?.joinRef === joinRef) joined.delete(topic);
    send('phx_reply', { status: 'ok', response }, ref);
  });
});
const insertRow = (id) => { for (const { send, ids } of joined.values()) send('postgres_changes', { ids, data: { type: 'INSERT',
  schema: 'public', table: 'tv_commands', commit_timestamp: new Date().toISOString(), columns: [{ name: 'id', type: 'text' }], record: { id }, errors: null } }); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a subscription wiped just after a drop is made again, once', async () => {
  const got = [];
  onInserts('tv_commands', async (row) => { got.push(row.id); }, 0, () => true, 1500);
  await wait(2200);
  assert.equal(joins, 1);              // a first join is not renewed: nothing was dropped
  insertRow('before');
  await wait(200);
  joined.clear();
  for (const ws of server.clients) ws.terminate();
  await wait(2400);                    // rejoined by now, and not renewed yet
  assert.ok(joined.size, 'did not rejoin');
  joined.clear();                      // the restarted server deletes what joined while it was starting
  insertRow('lost');
  await wait(3000);
  insertRow('after');
  await wait(200);
  assert.deepEqual(got, ['before', 'after']);
  const settled = joins;
  await wait(2000);
  assert.equal(joins, settled);        // renewed once, not every renewMs
});

test.after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200));
