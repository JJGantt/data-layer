#!/usr/bin/env node
/**
 * HTTP API server for data operations, on the Pi (data-http.service).
 * Default port: 27186 (configurable via DATA_HTTP_PORT env var).
 *
 * Every request needs `Authorization: Bearer <DATA_HTTP_TOKEN>`, and every write a JSON body: the port
 * is open on the LAN and the routes write with the service key. The process refuses to start without
 * the token (on the Pi it lives in ~/data-layer/.env, which client.ts loads).
 */

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import * as lists from './lists.js';
import * as health from './health.js';
import * as workouts from './workouts.js';
import * as recipes from './recipes.js';
import * as nutrition from './nutrition.js';
import * as reviews from './reviews.js';
import * as shopping from './shopping.js';
import { ValidationError } from './helpers.js';
import * as tvHome from './tvHome.js';
import * as timerLamp from './timerLamp.js';
import * as homeRequests from './homeRequests.js';
import * as walmartOrder from './walmartOrder.js';
import * as handoffAgent from './handoffAgent.js';

const PORT = Number(process.env.DATA_HTTP_PORT || 27186);
const TOKEN = process.env.DATA_HTTP_TOKEN || '';
if (TOKEN.length < 32) {
  console.error('[data-http] DATA_HTTP_TOKEN is not set (or shorter than 32 characters) — refusing to start.');
  process.exit(1);
}

function authorized(req: http.IncomingMessage): boolean {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const given = Buffer.from(m[1]), want = Buffer.from(TOKEN);
  return given.length === want.length && timingSafeEqual(given, want);
}

// A write's body must be JSON, declared and parseable. An unparseable body used to read as `{}`, and a
// form post or text/plain body (what a browser can send cross-origin without a preflight) is refused.
function parseBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        return reject(new ValidationError('body must be application/json'));
      }
      try { resolve(JSON.parse(body)); }
      catch { reject(new ValidationError('body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, data: any, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function notFound(res: http.ServerResponse) {
  json(res, { error: 'not found' }, 404);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const method = req.method || 'GET';
  const path = url.pathname;

  if (!authorized(req)) {
    console.log(`HTTP 401: ${method} ${path} from ${req.socket.remoteAddress}`);
    return json(res, { error: 'unauthorized' }, 401);
  }

  try {
    // ── Walmart cart ──
    //
    // The order route is what the Gmail watcher calls when a Walmart order-confirmation mail
    // arrives. Checkout is the one cart change no session can observe, because none is running when
    // it happens. Recording the order and emptying the cart is a single call so the two cannot drift.
    //
    // Idempotent on the order number, which matters twice over: Pub/Sub redelivers by design, and an
    // order containing alcohol is two separate checkouts and so two confirmation mails.
    if (path === '/data/walmart/cart' && method === 'GET') {
      return json(res, await shopping.getCart());
    }
    if (path === '/data/walmart/cart' && method === 'PUT') {
      const body = await parseBody(req);
      const message = await shopping.setCart(body.items || [], {
        unit_count: body.unit_count, subtotal: body.subtotal, savings: body.savings,
        source: body.source || 'session',
      });
      return json(res, { message, cart: await shopping.getCart() });
    }
    if (path === '/data/walmart/order' && method === 'POST') {
      const body = await parseBody(req);
      if (!body.order_number) return json(res, { error: 'order_number required' }, 400);
      const result = await shopping.recordOrder(body);
      return json(res, result);
    }
    // The watcher's other Walmart mail, "Delivered": what came is then read off the order page (walmartOrder.ts).
    if (path === '/data/walmart/delivered' && method === 'POST') {
      return json(res, await walmartOrder.delivered(await parseBody(req)));
    }

    // ── Lists ──
    //
    // The `:list` path segment is a list ID, not a name (00094). Nothing here creates a list as a
    // side effect of writing to it: POST /data/lists is the only door, and every other route 404s or
    // raises on an id that does not exist.
    if (path === '/data/lists' && method === 'GET') {
      return json(res, { lists: await lists.allLists() });
    }
    if (path === '/data/lists' && method === 'POST') {
      const body = await parseBody(req);
      const created = await lists.createList(body.name, { emoji: body.emoji, default_priority: body.priority, parent_id: body.parent_id });
      return json(res, { list: created });
    }
    const listItemsMatch = path.match(/^\/data\/lists\/([^/]+)\/items$/);
    if (listItemsMatch && method === 'GET') {
      if (!(await lists.allLists()).some((l) => l.id === listItemsMatch[1])) return json(res, { error: 'not found' }, 404);
      const items = await lists.listItems(listItemsMatch[1]);
      return json(res, { items });
    }
    if (listItemsMatch && method === 'POST') {
      const body = await parseBody(req);
      const item = (await lists.addItem(listItemsMatch[1], body.text, { title: body.title, due: body.due, priority: body.priority, repeat_every: body.repeat_every, repeat_until: body.repeat_until }))[0];
      return json(res, { item });
    }
    const completeMatch = path.match(/^\/data\/lists\/([^/]+)\/items\/([^/]+)\/complete$/);
    if (completeMatch && method === 'POST') {
      const body = await parseBody(req);
      const item = await lists.completeItem(completeMatch[1] || null, completeMatch[2], { undo: !!body.undo, at: body.at });
      if (!item) return json(res, { error: 'not found' }, 404);
      return json(res, { item });
    }
    const listItemDeleteMatch = path.match(/^\/data\/lists\/([^/]+)\/items\/([^/]+)$/);
    if (listItemDeleteMatch && method === 'DELETE') {
      const item = await lists.removeItem(listItemDeleteMatch[1] || null, listItemDeleteMatch[2]);
      if (!item) return json(res, { error: 'not found' }, 404);
      return json(res, { item });
    }

    // ── Dated items (what used to be "reminders": now just items that have a due date) ──
    if (path === '/data/due' && method === 'GET') {
      return json(res, { items: await lists.dueItems() });
    }
    const setDueMatch = path.match(/^\/data\/due\/([^/]+)$/);
    if (setDueMatch && (method === 'PATCH' || method === 'PUT')) {
      const body = await parseBody(req);
      const patch: { due?: string | null } = {};
      if ('due' in body) patch.due = body.due ?? null;
      const item = await lists.setDue(body.list ?? null, setDueMatch[1], patch);
      if (!item) return json(res, { error: 'not found' }, 404);
      return json(res, { item });
    }

    // ── Health ──
    if (path === '/data/health/profile' && method === 'GET') {
      const profile = await health.getProfile();
      const weights = await health.recentWeights();
      const targets = await health.recentTargets();
      return json(res, { profile, weights, targets });
    }
    if (path === '/data/health/height' && method === 'PUT') {
      const body = await parseBody(req);
      await health.setHeight(body.height_in);
      return json(res, { ok: true });
    }
    if (path === '/data/health/weight' && method === 'POST') {
      const body = await parseBody(req);
      const entry = await health.logWeight(body.weight_lbs, body.date);
      return json(res, { entry });
    }
    const weightMatch = path.match(/^\/data\/health\/weight\/(\d+)$/);
    if (weightMatch && method === 'PATCH') {
      const body = await parseBody(req);
      const entry = await health.updateWeight(Number(weightMatch[1]), body);
      if (!entry) return json(res, { error: 'not found' }, 404);
      return json(res, { entry });
    }
    if (weightMatch && method === 'DELETE') {
      const entry = await health.removeWeight(Number(weightMatch[1]));
      if (!entry) return json(res, { error: 'not found' }, 404);
      return json(res, { deleted: entry });
    }
    if (path === '/data/health/targets' && method === 'POST') {
      const body = await parseBody(req);
      return json(res, { entry: await health.setTargetOverride(body.calories, body.date) });
    }
    if (path === '/data/health/targets' && method === 'DELETE') {
      const body = await parseBody(req);
      return json(res, await health.clearTargetOverride(body.date));
    }
    if (path === '/data/health/targets' && method === 'GET') {
      const targets = await health.recentTargets();
      return json(res, { targets });
    }

    // ── Workouts (flat timestamped sets) ──
    if (path === '/data/workouts/catalog' && method === 'GET') {
      return json(res, await workouts.getCatalog());
    }
    if (path === '/data/workouts/catalog' && method === 'POST') {
      const body = await parseBody(req);
      return json(res, { exercise: await workouts.upsertCatalogExercise(body.name, body.categories, body.muscles) });
    }
    if (path === '/data/workouts' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 10;
      return json(res, { days: await workouts.listWorkoutDays(limit) });
    }
    if (path === '/data/workouts/day' && method === 'GET') {
      const date = url.searchParams.get('date') || undefined;
      return json(res, await workouts.getDaySets(date));
    }
    if (path === '/data/workouts/volume' && method === 'GET') {
      const days = Number(url.searchParams.get('days')) || 7;
      return json(res, await workouts.getWeeklyVolume(days));
    }
    if (path === '/data/sets' && method === 'POST') {
      const body = await parseBody(req);
      if (!Array.isArray(body.sets) || !body.sets.length) return json(res, { error: 'sets required' }, 400);
      return json(res, { sets: await workouts.logSets(body.sets) });
    }
    const setMatch = path.match(/^\/data\/sets\/(\d+)$/);
    if (setMatch && method === 'PATCH') {
      const body = await parseBody(req);
      const row = await workouts.updateSet(Number(setMatch[1]), body);
      if (!row) return json(res, { error: 'not found' }, 404);
      return json(res, { set: row });
    }
    if (setMatch && method === 'DELETE') {
      const row = await workouts.removeSet(Number(setMatch[1]));
      if (!row) return json(res, { error: 'not found' }, 404);
      return json(res, { deleted: row });
    }
    const exerciseHistoryMatch = path.match(/^\/data\/exercises\/([^/]+)\/history$/);
    if (exerciseHistoryMatch && method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 20;
      const history = await workouts.getExerciseHistory(decodeURIComponent(exerciseHistoryMatch[1]), limit);
      return json(res, { history });
    }

    // ── Recipes ──
    if (path === '/data/recipes' && method === 'GET') {
      const tag = url.searchParams.get('tag') || undefined;
      return json(res, { recipes: await recipes.listRecipes(tag) });
    }
    const recipeMatch = path.match(/^\/data\/recipes\/([^/]+)$/);
    if (recipeMatch && method === 'GET') {
      const r = await recipes.getRecipe(decodeURIComponent(recipeMatch[1]));
      if (!r) return json(res, { error: 'not found' }, 404);
      return json(res, { recipe: r });
    }
    if (recipeMatch && method === 'PUT') {
      const body = await parseBody(req);
      body.name = decodeURIComponent(recipeMatch[1]);
      const result = await recipes.saveRecipe(body);
      return json(res, { recipe: result.recipe, action: result.action, warnings: result.warnings });
    }
    if (recipeMatch && method === 'DELETE') {
      const r = await recipes.deleteRecipe(decodeURIComponent(recipeMatch[1]));
      if (!r) return json(res, { error: 'not found' }, 404);
      return json(res, { deleted: r });
    }

    // ── Nutrition ──
    if (path === '/data/nutrition' && method === 'GET') {
      const date = url.searchParams.get('date') || undefined;
      const entries = await nutrition.getNutrition(date);
      return json(res, { entries });
    }
    if (path === '/data/nutrition' && method === 'POST') {
      const body = await parseBody(req);
      if (!Array.isArray(body.items) || !body.items.length) return json(res, { error: 'items required' }, 400);
      const items = body.items.map((item: any) => ({
        ...item,
        occurred_at: item.occurred_at || body.date || undefined,
      }));
      const entries = await nutrition.logNutrition(items);
      return json(res, { entries });
    }
    const nutritionDeleteMatch = path.match(/^\/data\/nutrition\/([^/]+)$/);
    if (nutritionDeleteMatch && method === 'DELETE') {
      const entry = await nutrition.deleteNutritionEntry(nutritionDeleteMatch[1]);
      if (!entry) return json(res, { error: 'not found' }, 404);
      return json(res, { deleted: entry });
    }

    // ── Reviews ──
    const reviewListMatch = path.match(/^\/data\/reviews\/lists(?:\/([^/]+))?$/);
    if (reviewListMatch && method === 'GET') {
      return json(res, { text: await reviews.buildListReview(reviewListMatch[1]) });
    }
    if (path === '/data/reviews/due' && method === 'GET') {
      return json(res, { text: await reviews.buildDueReview() });
    }

    // Status
    if (path === '/data/status' && method === 'GET') {
      return json(res, { ok: true, version: '2.0.0' });
    }

    notFound(res);
  } catch (err: any) {
    // A bad request is the caller's mistake and is answered, not reported. Anything else is ours.
    if (err instanceof ValidationError) console.log('HTTP 400:', err.message);
    else console.error('HTTP error:', err.message);
    json(res, { error: err.message }, err instanceof ValidationError ? 400 : 500);
  }
});

// The home-network jobs (tvHome.ts, homeRequests.ts), and timers on the floor lamp behind Fly (timerLamp.ts); set only in the Pi's unit. The Mac runs them as the
// fallback from homeAgent.ts instead.
if (process.env.HOME_AGENT === '1') { tvHome.start(); homeRequests.start(); timerLamp.start('pi', 5000); }
// Handoffs on the Pi's automation browser (handoffAgent.ts). The browser is the Pi's, the machine that
// sets HOME_AGENT, so that is where they are answered; HANDOFF_TARGETS overrides it.
const handoffTargets = process.env.HANDOFF_TARGETS ?? (process.env.HOME_AGENT === '1' ? 'pi-browser' : '');
if (handoffTargets) handoffAgent.start(handoffTargets.split(',').map((t) => t.trim()).filter(Boolean));

// Errors and the heartbeat go to the ops responder (health/responder). ops_report.cjs is a copy of its
// reporter (edit it there). Request-driven, so the event loop is the work loop: a beat from a timer on
// it stops when the loop is blocked or the process is gone.
const ops = createRequire(import.meta.url)('../ops_report.cjs');
ops.install({ machine: process.env.OPS_MACHINE || 'pi', service: 'data-http' });
setInterval(() => ops.beat(60), 60e3);
ops.beat(60);

// Loopback by default: its one client (gmail-watcher) runs on the same Pi. DATA_HTTP_HOST widens it.
const HOST = process.env.DATA_HTTP_HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`[data-http] listening on ${HOST}:${PORT}`);
});
