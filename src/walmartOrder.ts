// What a Walmart order delivered, read off its own order page (README § The pantry).
//
// The "Delivered" mail names one item, so it only says WHEN to look. gmail-watcher hands it to `delivered`, on
// whichever machine got the mail; that stores it and asks for a read (`home_requests` kind `walmart_order`), which
// the Pi answers with `receive`: its automation browser is the only scripted one signed in to Walmart. The items
// that arrived go to `walmart_order_items` and date their pantry rows.
//
// It reads after delivery and not at checkout because only then does the page say what came: an item can be
// out of stock, cancelled, or replaced by another product, and none of those was bought.
//
// A read that fails leaves the order with no `page_read_at`, and `catchUp` reads it at the next start of data-http or after the next
// order's read.

import { randomUUID } from 'node:crypto';
import { strictClient as getClient } from './client.js';
import { ValidationError, now, today } from './helpers.js';
import { markBought } from './pantry.js';

const CDP = () => process.env.HANDOFF_CDP || 'http://127.0.0.1:9223';
const READ_MS = 60_000;

export type Received = { item_id: string; name: string; quantity: number };
export type OrderPage = {
  order: string | null;             // the order the page is about; null when it shows none
  url: string; title: string;
  groups: string[];                 // each delivery's status
  items: Received[];                // what arrived
  unknown: string[];                // item groupings this code does not know, left out of `items`
};

/** Runs INSIDE the page, so it may use nothing from this module. */
export function distil(doc: any, href: string): OrderPage {
  const out: OrderPage = { order: null, url: href.split('?')[0], title: String(doc.title || ''), groups: [], items: [], unknown: [] };
  const raw = doc.getElementById('__NEXT_DATA__')?.textContent;
  const order = raw ? JSON.parse(raw).props?.pageProps?.initialData?.data?.order : null;
  if (!order) return out;
  out.order = String(order.id);
  const add = (list: any[]) => {
    for (const i of list || []) {
      const id = i?.productInfo?.usItemId;
      if (!id) { out.unknown.push('an item with no product id'); continue; }
      const had = out.items.find((x) => x.item_id === String(id));
      if (had) had.quantity += Number(i.quantity) || 1;
      else out.items.push({ item_id: String(id), name: String(i.productInfo.name || ''), quantity: Number(i.quantity) || 1 });
    }
  };
  for (const key of Object.keys(order).filter((k) => k.startsWith('groups_'))) {
    for (const g of order[key] || []) {
      const status = String(g.status?.statusType || 'none');
      out.groups.push(status);
      if (status !== 'DELIVERED') continue;
      if (!g.categories?.length) out.unknown.push('a delivery with no item categories');
      for (const c of g.categories || []) {
        if (c.type === 'REGULAR' || c.type === 'WEIGHT_ADJUSTED') add(c.items);
        // The substitution itself is what was ordered and did NOT come; fulfilledItems is what did.
        else if (c.type === 'SUBSTITUTED') for (const s of c.substitutions || []) add(s.fulfilledItems);
        else if (c.type !== 'UNAVAILABLE' && c.type !== 'CANCELED') out.unknown.push(`category ${c.type} (${c.items?.length ?? 0} items)`);
      }
    }
  }
  return out;
}

/** The order's page, read in a tab of its own that is closed however this ends. */
export async function readPage(orderNumber: string, limitMs = READ_MS): Promise<OrderPage> {
  const signal = AbortSignal.timeout(limitMs);
  const r = await fetch(`${CDP()}/json/new?about:blank`, { method: 'PUT', signal });
  if (!r.ok) throw new Error(`the browser at ${CDP()} would not open a tab: HTTP ${r.status}`);
  const tab: any = await r.json();
  let ws: WebSocket | undefined, step = 'connecting to the tab';
  try {
    return await new Promise<OrderPage>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error(`order ${orderNumber}: still ${step} after ${limitMs / 1000}s`)));
      const waiting = new Map<number, { method: string; done: (v: any) => void }>();
      let id = 0;
      const send = (method: string, params = {}) => new Promise<any>((done) => {
        waiting.set(++id, { method, done });
        ws!.send(JSON.stringify({ id, method, params }));
      });
      ws = new WebSocket(tab.webSocketDebuggerUrl);
      ws.onerror = () => reject(new Error(`order ${orderNumber}: lost the browser's socket while ${step}`));
      ws.onclose = () => reject(new Error(`order ${orderNumber}: the tab closed while ${step}`));
      let navigated = false;
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data));
        const w = waiting.get(m.id);
        if (w) {
          waiting.delete(m.id);
          if (m.error) reject(new Error(`order ${orderNumber}: ${w.method} failed: ${m.error.message}`));
          else w.done(m.result);
        } else if (m.method === 'Page.domContentEventFired' && navigated) {
          // The order is in the page's own HTML, so it is there as soon as the document is.
          step = 'reading the page';
          send('Runtime.evaluate', { returnByValue: true, expression: `(${distil.toString()})(document, location.href)` }).then((v) => {
            if (v.exceptionDetails) reject(new Error(`order ${orderNumber}: reading the page threw: ${v.exceptionDetails.exception?.description || v.exceptionDetails.text}`));
            else resolve(v.result.value);
          });
        }
      };
      ws.onopen = async () => {
        await send('Page.enable');
        step = 'loading the page'; navigated = true;
        const nav = await send('Page.navigate', { url: `https://www.walmart.com/orders/${orderNumber.replace(/-/g, '')}` });
        if (nav.errorText) reject(new Error(`order ${orderNumber}: the page did not load: ${nav.errorText}`));
      };
    });
  } finally {
    if (ws) { ws.onclose = null; ws.onerror = null; ws.close(); }
    await fetch(`${CDP()}/json/close/${tab.id}`, { signal: AbortSignal.timeout(5000) })
      .catch((e) => console.error(`[walmart_order] the tab for order ${orderNumber} was left open in the browser: ${e.message}`));
  }
}

const orderNo = (v: unknown): string => {
  const n = String(v ?? '').replace(/^#/, '').trim();
  if (!/^\d[\d-]{6,}$/.test(n)) throw new ValidationError(`not a Walmart order number: ${JSON.stringify(v)}`);
  return n;
};

/** A "Delivered" mail came: note it on the order and ask the Pi to read the page. The same mail again does nothing. */
export async function delivered(o: { order_number: string; order_date?: string | null; gmail_id?: string | null }): Promise<{ requested: boolean }> {
  const c = getClient(), order_number = orderNo(o.order_number);
  const { data: had } = await c.from('walmart_orders').select('order_number,delivery_mails').eq('order_number', order_number).maybeSingle();
  const mails: string[] = (had as any)?.delivery_mails ?? [];
  if (o.gmail_id && mails.includes(o.gmail_id)) return { requested: false };
  const owed = { delivered_at: new Date().toISOString(), page_read_at: null };
  if (had) await c.from('walmart_orders').update(owed).eq('order_number', order_number);
  else {
    console.error(`[walmart_order] order ${order_number} was delivered but its confirmation was never recorded, so the saved cart may still hold it`);
    await c.from('walmart_orders').insert({ order_number, order_date: o.order_date ?? null, cart_cleared: false, detected_at: now(), ...owed });
  }
  await c.from('home_requests').insert({ id: randomUUID(), kind: 'walmart_order', args: { order_number } });
  // Last, so a failure above leaves the mail to be handled again.
  if (o.gmail_id) await c.from('walmart_orders').update({ delivery_mails: [...mails, o.gmail_id] }).eq('order_number', order_number);
  return { requested: true };
}

/** Read the order's page and store what arrived. */
export async function receive(number: string, read: typeof readPage = readPage): Promise<string> {
  const c = getClient(), order_number = orderNo(number);
  const { data: row } = await c.from('walmart_orders').select('order_number,order_date').eq('order_number', order_number).maybeSingle();
  if (!row) throw new Error(`order ${order_number} is not recorded`);
  const startedAt = new Date().toISOString();
  const page = await read(order_number);
  if (page.order !== order_number.replace(/-/g, '')) {
    throw new Error(`order ${order_number}: the browser showed "${page.title}" at ${page.url} instead of the order` +
      `${/login|signin/i.test(page.url) ? ': it is signed out of Walmart' : /robot|blocked/i.test(`${page.title} ${page.url}`) ? ': Walmart is asking for a human check' : ''}`);
  }
  const over = page.groups.length > 0 && page.groups.every((g) => g === 'CANCELED');
  if (!over && !page.groups.includes('DELIVERED')) throw new Error(`order ${order_number}: nothing on its page is delivered (${page.groups.join(', ') || 'no deliveries listed'})`);
  if (page.unknown.length) console.error(`[walmart_order] order ${order_number}: left out what this code does not know: ${page.unknown.join('; ')}`);
  if (!over && !page.items.length) throw new Error(`order ${order_number}: its page says delivered but lists no items`);

  const bought = (row as any).order_date ?? today();
  await c.from('walmart_order_items').delete().eq('order_number', order_number);
  if (page.items.length) await c.from('walmart_order_items').insert(page.items.map((i) => ({ order_number, ...i, bought })));
  await markBought('walmart', page.items.map((i) => i.item_id), bought);
  await c.from('walmart_orders').update({ page_read_at: startedAt }).eq('order_number', order_number);
  const text = over ? `order ${order_number} was cancelled: nothing bought` : `order ${order_number}: ${page.items.length} products arrived, dated ${bought}`;
  console.log(`[walmart_order] ${text}`);
  return text;
}

const LATE_MS = 5 * 60_000;       // longer than any read takes, so one still running is not read twice
const NO_MAIL_DAYS = 5;
const GIVE_UP_DAYS = 30;
const day = (ago: number) => new Date(Date.parse(today()) - ago * 86400_000).toISOString().slice(0, 10);

/** Read the orders still owed a read: one whose read failed or that no machine took, and one that should have come
 *  by now with no "Delivered" mail. Each one found is reported, since its own read should have done it. */
export async function catchUp(read: typeof readPage = readPage): Promise<number> {
  const unread = () => getClient().from('walmart_orders').select('order_number,delivered_at').is('page_read_at', null).gte('order_date', day(GIVE_UP_DAYS));
  const { data: late } = await unread().lt('delivered_at', new Date(Date.now() - LATE_MS).toISOString());
  const { data: silent } = await unread().is('delivered_at', null).lt('order_date', day(NO_MAIL_DAYS));
  let n = 0;
  for (const o of [...(late || []), ...(silent || [])] as any[]) {
    try {
      const text = await receive(o.order_number, read);
      n++;
      console.error(`[walmart_order] read late: ${text} (${o.delivered_at ? `its mail came ${o.delivered_at} and the read then did not finish` : 'no "Delivered" mail was ever handled'})`);
    } catch (e: any) { console.error(`[walmart_order] catching up failed: ${e.message || e}`); }
  }
  return n;
}
