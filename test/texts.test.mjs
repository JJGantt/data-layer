// The texts tool: what it shows of a conversation, whom it will send to, and that a send ends in one known way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { address, conversations, line, literal, run, send, sendText } from '../dist/texts.js';

const row = (o) => ({ thread: '+15550001', thread_name: 'Ann', is_group: false, handle: '+15550001', sender_name: 'Ann',
  is_from_me: false, body: 'hi', attachments: [], reaction: null, service: 'iMessage', sent_at: '2026-12-26T18:00:00Z', ...o });

test('a message says when in Eastern time, who and what', () => {
  assert.match(line(row()), /Dec 26, 1:00.PM  Ann: hi/);
  assert.match(line(row({ is_from_me: true, handle: null, sender_name: null })), /Jared: hi/);
  assert.match(line(row({ sender_name: null })), /\+15550001: hi/);
  assert.match(line(row({ body: '\uFFFC', attachments: [{ type: 'image/jpeg', name: 'a' }] })), /Ann: \[image\/jpeg\]$/);
  assert.match(line(row({ reaction: 'loved', body: 'Loved “x”' })), /\(reaction\) Loved/);
});

test('each conversation appears once, under its latest message, with the thread to ask for', () => {
  const out = conversations([row({ body: 'new' }), row({ thread: 'chat9', thread_name: 'Surfers', is_group: true }), row({ body: 'old' })], 10);
  assert.equal(out.length, 2);
  assert.match(out[0], /Ann {2}thread: \+15550001\n.*new/);
  assert.match(out[1], /Surfers \(group\)/);
});

test('a send goes to a number or an email, never a name', () => {
  assert.equal(address('(904) 555-0100'), '+19045550100');
  assert.equal(address('+1 904 555 0100'), '+19045550100');
  assert.equal(address('a@b.co'), 'a@b.co');
  for (const bad of ['Bobby', '', undefined, '555', 'chat81956748488973819']) assert.throws(() => address(bad), { name: 'ValidationError' });
});

test('a search matches its words literally', () => assert.equal(literal('50%_a\\'), '%50\\%\\_a\\\\%'));

test('an op missing what it needs is refused', async () => {
  const sb = { from: () => ({ select: () => ({ order: () => ({}) }) }) };
  for (const [op, a] of [['thread', {}], ['search', {}], ['send', { to: 'a@b.co' }], ['send', { text: 'x', to: 'Bobby' }]]) {
    await assert.rejects(run(op, a, sb), { name: 'ValidationError' }, op);
  }
});

test('only a sent or delivered text is called sent', () => {
  for (const s of ['sent', 'delivered']) assert.match(sendText({ status: s }), /^Sent/);
  for (const s of ['failed', 'expired']) assert.match(sendText({ status: s }), /^NOT sent/);
  assert.match(sendText({ status: 'unconfirmed' }), /Do not send it again/);
});

// A stub of the calls `send` makes. `onQueue(row, tell)` plays the rented Mac.
function fake(onQueue = () => {}) {
  const rows = []; let tell;
  const q = (get) => ({ eq: () => q(get), is: (_, v) => q(() => get().filter((r) => (r.claimed_by ?? null) === v)), select: () => q(get),
    maybeSingle: async () => ({ data: rows[0] }), then: (ok) => ok({ data: get() }) });
  return { rows, removeChannel() { this.closed = true; },
    channel: () => ({ on(_, __, f) { tell = f; return this; }, subscribe(f) { setImmediate(() => f('SUBSCRIBED')); return this; } }),
    from: () => ({
      insert: async (r) => { rows.push(r); setImmediate(() => onQueue(r, (u) => tell({ new: Object.assign(r, u) }))); return {}; },
      update: (p) => ({ eq: () => ({ is: () => ({ select: async () => { const hit = rows.filter((r) => !r.claimed_by); hit.forEach((r) => Object.assign(r, p)); return { data: hit }; } }) }) }),
      select: () => q(() => rows) }) };
}

test('a send waits past the claim for the end, and queues once', async () => {
  const sb = fake((r, tell) => { tell({ claimed_by: 'm', status: 'sending' }); tell({ status: 'delivered', finished_at: 'x' }); });
  assert.equal(await send('a@b.co', 'hi', sb), 'Sent (delivered).');
  assert.equal(sb.rows.length, 1);
  assert.ok(sb.closed);
});

test('a send nothing took is withdrawn, so it cannot go out later', async () => {
  const sb = fake();
  assert.match(await send('a@b.co', 'hi', sb, 30), /^NOT sent/);
  assert.equal(sb.rows[0].status, 'expired');
  assert.ok(sb.rows[0].claimed_by);
});

test('a send taken and never finished is not called sent or failed', async () => {
  const sb = fake((r, tell) => tell({ claimed_by: 'm', status: 'sending' }));
  assert.match(await send('a@b.co', 'hi', sb, 30), /may or may not have gone/);
});
