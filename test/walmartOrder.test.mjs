// What a delivered Walmart order does to the pantry: read off a page laid out like Walmart's, through the real
// reader and a stand-in for the browser's DevTools port.
import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import vm from 'node:vm';
import { WebSocketServer } from 'ws';
import { fakeRest } from './fakeRest.mjs';

const db = await fakeRest({ walmart_orders: 'order_number', walmart_order_items: 'item_id' });
const { delivered, receive, catchUp, readPage } = await import('../dist/walmartOrder.js');
const { boughtUnlisted, listPantry } = await import('../dist/pantry.js');
const { today } = await import('../dist/helpers.js');
const ago = (n) => new Date(Date.parse(today()) - n * 86400_000).toISOString().slice(0, 10);

// ── a browser ──
const web = { page: null, open: 0, silent: false };   // `page`: what every address shows
const browser = createServer((req, res) => {
  if (req.url.startsWith('/json/new')) { web.open++; return res.end(JSON.stringify({ id: 't1', webSocketDebuggerUrl: `ws://127.0.0.1:${browser.address().port}/t1` })); }
  if (req.url.startsWith('/json/close')) { web.open--; return res.end('ok'); }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ server: browser });
wss.on('connection', (ws) => ws.on('message', (m) => {
  const { id, method, params } = JSON.parse(m), say = (v) => ws.send(JSON.stringify(v));
  if (method === 'Page.navigate') { web.asked = params.url; say({ id, result: {} }); if (!web.silent) say({ method: 'Page.domContentEventFired' }); return; }
  if (method !== 'Runtime.evaluate') return say({ id, result: {} });
  const { order, title = 'Order details', href = web.asked } = web.page;
  const document = { title, getElementById: () => order && { textContent: JSON.stringify({ props: { pageProps: { initialData: { data: { order } } } } }) } };
  say({ id, result: { result: { value: JSON.parse(JSON.stringify(vm.runInNewContext(params.expression, { document, location: { href } }))) } } });
}));
before(async () => { await new Promise((r) => browser.listen(0, '127.0.0.1', r)); process.env.HANDOFF_CDP = `http://127.0.0.1:${browser.address().port}`; });
after(async () => { wss.clients.forEach((c) => c.terminate()); browser.closeAllConnections(); browser.close(); await db.close(); });

const item = (id, quantity = 1, name = `product ${id}`) => ({ quantity, productInfo: { usItemId: id, name } });
const order = (categories, statusType = 'DELIVERED', id = '2000150100') => ({ id, groups_2101: [{ status: { statusType }, categories }] });
const NO = '2000150-100';
const said = async (f) => { const { error, log } = console, out = []; console.error = (...a) => out.push(a.join(' ')); console.log = () => {};
  try { return [await f(), out.join('\n')]; } finally { console.error = error; console.log = log; } };
const dates = () => Object.fromEntries(db.tables.pantry_items.map((r) => [r.item_id, r.last_bought]));

beforeEach(() => {
  db.log = []; db.refuse = null; web.silent = false; web.open = 0;
  db.tables = {
    walmart_orders: [{ order_number: NO, order_date: ago(1), cart_cleared: true, delivered_at: null, delivery_mails: [], page_read_at: null }],
    pantry_items: ['1', '2', '3', '4', '5'].map((n) => ({ id: Number(n), retailer: 'walmart', item_id: n, last_bought: '2026-01-01', retired_at: null })),
  };
  web.page = { order: order([
    { type: 'REGULAR', items: [item('1', 2), item('90', 1, 'Avocado')] },
    { type: 'WEIGHT_ADJUSTED', items: [item('2', 8)] },
    { type: 'SUBSTITUTED', items: [item('3')], substitutions: [{ ...item('3'), fulfilledItems: [item('4')] }] },
    { type: 'UNAVAILABLE', items: [item('5')] },
  ]) };
});

describe('reading a delivered order', () => {
  test('dates what arrived, a substitute included, and not what was replaced or unavailable', async () => {
    await said(() => receive(NO));
    assert.equal(web.asked, 'https://www.walmart.com/orders/2000150100');
    assert.deepEqual(dates(), { 1: ago(1), 2: ago(1), 3: '2026-01-01', 4: ago(1), 5: '2026-01-01' });
    assert.deepEqual(db.tables.walmart_order_items.map((i) => [i.item_id, i.quantity]), [['1', 2], ['90', 1], ['2', 8], ['4', 1]]);
    assert.ok(db.tables.walmart_orders[0].page_read_at);
    assert.equal(web.open, 0, 'its tab is closed');
  });
  test('a second read of the same order replaces the first', async () => {
    await said(() => receive(NO));
    web.page = { order: order([{ type: 'REGULAR', items: [item('1')] }]) };
    await said(() => receive(NO));
    assert.deepEqual(db.tables.walmart_order_items.map((i) => i.item_id), ['1']);
  });
  test('a cancelled order buys nothing and is not owed another read', async () => {
    web.page = { order: order([{ type: 'CANCELED', items: [item('1')] }], 'CANCELED') };
    await said(() => receive(NO));
    assert.equal(dates()['1'], '2026-01-01');
    assert.ok(db.tables.walmart_orders[0].page_read_at);
  });
  test('an item grouping it does not know is reported by name, and the rest still counts', async () => {
    web.page.order.groups_2101[0].categories.push({ type: 'DONATED', items: [item('5')] });
    const [, out] = await said(() => receive(NO));
    assert.match(out, /2000150-100.*DONATED/);
    assert.equal(dates()['5'], '2026-01-01');
    assert.equal(dates()['1'], ago(1));
  });
  for (const [what, page, why] of [
    ['a sign-in page', { title: 'Login', href: 'https://www.walmart.com/account/login?vid=x' }, /signed out/],
    ['a human check', { title: 'Robot or human?', href: 'https://www.walmart.com/blocked?url=x' }, /human check/],
    ['another order', { order: order([], 'DELIVERED', '999') }, /instead of the order/],
    ['an order still on its way', { order: order([{ type: 'REGULAR', items: [item('1')] }], 'PREPARING') }, /PREPARING/],
    ['a delivery with no items', { order: order([{ type: 'REGULAR', items: [] }]) }, /no items/],
  ]) test(`${what} fails saying so, changes nothing and stays owed`, async () => {
    web.page = page;
    await assert.rejects(said(() => receive(NO)), why);
    assert.equal(db.tables.walmart_orders[0].page_read_at, null);
    assert.equal(dates()['1'], '2026-01-01');
    assert.equal(web.open, 0);
  });
  test('a page that never loads ends at the deadline with its tab closed', async () => {
    web.silent = true;
    await assert.rejects(readPage(NO, 200), /still loading the page after 0.2s/);
    assert.equal(web.open, 0);
  });
});

describe('a "Delivered" mail', () => {
  test('asks for one read, and the same mail again asks for none', async () => {
    assert.deepEqual(await delivered({ order_number: `#${NO}`, gmail_id: 'm1' }), { requested: true });
    assert.deepEqual(await delivered({ order_number: NO, gmail_id: 'm1' }), { requested: false });
    assert.deepEqual(db.tables.home_requests.map((r) => [r.kind, r.args]), [['walmart_order', { order_number: NO }]]);
  });
  test('the second part of a split order is read again', async () => {
    await delivered({ order_number: NO, gmail_id: 'm1' });
    db.tables.walmart_orders[0].page_read_at = 'read';
    await delivered({ order_number: NO, gmail_id: 'm2' });
    assert.equal(db.tables.home_requests.length, 2);
    assert.equal(db.tables.walmart_orders[0].page_read_at, null);
  });
  test('a request that could not be stored is made when the mail comes again', async () => {
    db.refuse = (m, t) => (t === 'home_requests' ? 'down' : null);
    await assert.rejects(delivered({ order_number: NO, gmail_id: 'm1' }), /down/);
    db.refuse = null;
    assert.deepEqual(await delivered({ order_number: NO, gmail_id: 'm1' }), { requested: true });
  });
  test('for an order never recorded is reported, and the order is recorded with its cart still to clear', async () => {
    db.tables.walmart_orders = [];
    const [, out] = await said(() => delivered({ order_number: NO, order_date: ago(0), gmail_id: 'm1' }));
    assert.match(out, /confirmation was never recorded/);
    assert.equal(db.tables.walmart_orders[0].cart_cleared, false);
  });
  test('with no order number is refused', async () => {
    await assert.rejects(delivered({ order_number: 'abc' }), { name: 'ValidationError' });
  });
});

describe('orders still owed a read', () => {
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  const owed = (more) => Object.assign(db.tables.walmart_orders[0], more);
  test('one whose read failed is read, and reported', async () => {
    owed({ delivered_at: at(3600e3) });
    const [n, out] = await said(() => catchUp());
    assert.equal(n, 1); assert.match(out, /read late.*2000150-100/);
    assert.equal(dates()['1'], ago(1));
  });
  test('one that should have come by now with no mail is read too', async () => {
    owed({ order_date: ago(7) });
    const [n, out] = await said(() => catchUp());
    assert.equal(n, 1); assert.match(out, /no "Delivered" mail/);
  });
  test('one just delivered, one still on its way and one already read are left alone', async () => {
    for (const more of [{ delivered_at: at(1000) }, { delivered_at: null, order_date: ago(2) }, { delivered_at: at(3600e3), page_read_at: at(0) }]) {
      owed(more);
      assert.equal((await said(() => catchUp()))[0], 0, JSON.stringify(more));
    }
  });
});

test('the pantry shows lately delivered products no listed row stands for, each once at its newest date', async () => {
  db.tables.pantry_items[1].retired_at = '2026-11-26';
  db.tables.walmart_order_items = [
    { order_number: 'a', item_id: '1', name: 'listed', bought: ago(3) }, { order_number: 'a', item_id: '2', name: 'taken off the list', bought: ago(3) },
    { order_number: 'a', item_id: '90', name: 'Avocado', bought: ago(9) }, { order_number: 'b', item_id: '90', name: 'Avocado', bought: ago(2) },
    { order_number: 'c', item_id: '91', name: 'old', bought: ago(90) },
  ];
  assert.deepEqual((await boughtUnlisted(await listPantry())).map((r) => [r.item_id, r.bought]), [['90', ago(2)], ['2', ago(3)]]);
});
