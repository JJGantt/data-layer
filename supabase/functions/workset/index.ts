// The Watchset watch app's only way into Supabase. The app holds no Supabase key; anon has no grant on
// anything it touches (00160). Every request carries the device's own token in X-Device-Token,
// checked against the SHA-256 digests in this function's WORKSET_DEVICE_SHA256 secret (auth.mjs), and
// the work is done with the service role.
//
//   POST  /functions/v1/workset/report          {reps, occurred_at, session, algorithm}, with corrected_reps
//                                               and/or deleted when the wrist edited it before it was sent
//         -> 201 [row], the inserted report (what PostgREST's return=representation gives), or 200 [row]
//            when a report with the same occurred_at and reps is already stored (a resend)
//   PATCH /functions/v1/workset/report?id=<id>  {corrected_reps} and/or {deleted}
//         -> 204, or 404 when no report with that id occurred in the last two hours
//   POST  /functions/v1/workset/watcher         -> 200 [{exercise, weight_lbs}], nulls when unarmed
//   POST  /functions/v1/workset/capture?session=<session>   body: text/csv
//         -> storage's status: 200 stored, 409 already stored
//   POST  /functions/v1/workset/log             {lines: [{ev, level, t, build, error, ...}]}
//         -> 204 when every failure among them reached the ops responder, 502 when not (the app keeps
//            them and sends them again), 400 for a body that is not a batch (ops.mjs)
//
// A report becomes a logged set by the workset_report_to_set() trigger, as the exercise armed when the set
// happened (00408), and an amendment edits that set
// by workset_report_amend() (00045), so the function writes only the report columns. Only
// corrected_reps and deleted are amendable, and only on a report from the last two hours. set_id is
// never client-writable: workset_report_amend() acts on whatever set it names.
//
// Every failure here (a thrown error, storage answering 5xx) is reported to the ops responder as
// supabase/workset-function, with the OPS_TOKEN / OPS_URLS function secrets (ops.mjs).
//
// No JWT check (config.toml): the watch holds no Supabase JWT.
import { lateEdit } from "./resent.mjs";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { deviceAuthorised } from "./auth.mjs";
import { batchFailures, forward, ownFailure, responderUrls } from "./ops.mjs";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(SB_URL, SB_KEY, { auth: { persistSession: false } });

const AMEND_WINDOW_MS = 2 * 60 * 60 * 1000;
const BUCKET = "workset-captures";
const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;

const OPS = { urls: responderUrls(Deno.env.get("OPS_URLS")), token: Deno.env.get("OPS_TOKEN") || "" };

// Logged first, so the function's own log has it whether or not the responder takes it.
async function fail(message: string, context?: Record<string, unknown>) {
  console.error(`[workset] ${message}`);
  if (!(await forward([ownFailure(message, context)], OPS))) console.error("[workset] the ops responder did not take that");
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const isInt = (v: unknown) => Number.isInteger(v);
const optText = (v: unknown) => v === undefined || v === null || typeof v === "string";

async function withEdit(row: Record<string, unknown>, sent: Record<string, unknown>) {
  const patch = lateEdit(row, sent);
  if (!patch) return row;
  const { data, error } = await db.from("workset_reports").update(patch).eq("id", row.id).select();
  if (error) throw new Error(`edit of resent report ${row.id}: ${error.message}`);
  return data[0] ?? row;
}

async function fileReport(req: Request): Promise<Response> {
  const b = await req.json().catch(() => null);
  if (!b || !isInt(b.reps) || b.reps <= 0 || typeof b.occurred_at !== "string"
      || !Number.isFinite(Date.parse(b.occurred_at)) || !optText(b.session) || !optText(b.algorithm)
      || !(b.corrected_reps == null || (isInt(b.corrected_reps) && b.corrected_reps > 0))
      || !(b.deleted == null || typeof b.deleted === "boolean")) {
    return json({ error: "bad report" }, 400);
  }
  // The app resends a report whose answer it never got (its queue), so one already stored for the same
  // moment and count is answered with that row rather than stored twice, with any edit made since put on it.
  const stored = () => db.from("workset_reports").select()
    .eq("occurred_at", b.occurred_at).eq("reps", b.reps).limit(1);
  const prior = await stored();
  if (prior.error) throw new Error(`lookup: ${prior.error.message}`);
  if (prior.data.length) return json([await withEdit(prior.data[0], b)], 200);
  const { data, error } = await db.from("workset_reports")
    .insert({ reps: b.reps, occurred_at: b.occurred_at, session: b.session ?? null, algorithm: b.algorithm ?? null,
              corrected_reps: b.corrected_reps ?? null, deleted: b.deleted ?? false })
    .select();
  // The other copy of a resend was stored between the lookup and the insert (workset_reports_once, 00408).
  if (error?.code === "23505") {
    const twin = await stored();
    if (twin.error) throw new Error(`lookup: ${twin.error.message}`);
    if (twin.data.length) return json([await withEdit(twin.data[0], b)], 200);
  }
  if (error) throw new Error(`insert: ${error.message}`);
  return json(data, 201);
}

async function amendReport(req: Request, q: URLSearchParams): Promise<Response> {
  const id = Number(q.get("id"));
  const b = await req.json().catch(() => null);
  if (!isInt(id) || id <= 0 || !b || typeof b !== "object") return json({ error: "bad amendment" }, 400);
  const patch: Record<string, unknown> = {};
  for (const k of Object.keys(b)) {
    if (k === "corrected_reps" && isInt(b[k]) && b[k] > 0) patch[k] = b[k];
    else if (k === "deleted" && typeof b[k] === "boolean") patch[k] = b[k];
    else return json({ error: `cannot amend ${k}` }, 400);
  }
  if (!Object.keys(patch).length) return json({ error: "bad amendment" }, 400);
  const since = new Date(Date.now() - AMEND_WINDOW_MS).toISOString();
  const { data, error } = await db.from("workset_reports").update(patch)
    .eq("id", id).gt("occurred_at", since).select("id");
  if (error) throw new Error(`amend ${id}: ${error.message}`);
  return data && data.length ? new Response(null, { status: 204 }) : json({ error: "no recent report" }, 404);
}

async function log(req: Request): Promise<Response> {
  const failures = batchFailures(await req.json().catch(() => null));
  if (!failures) return json({ error: "bad batch" }, 400);
  if (await forward(failures, OPS)) return new Response(null, { status: 204 });
  console.error(`[workset] ${failures.length} app failure(s) not taken by the ops responder; the app keeps them`);
  return json({ error: "responder unreachable" }, 502);
}

async function watcher(): Promise<Response> {
  const { data, error } = await db.rpc("workset_watcher");
  if (error) throw new Error(`workset_watcher: ${error.message}`);
  return json(data);
}

async function capture(req: Request, q: URLSearchParams): Promise<Response> {
  const session = q.get("session") || "";
  if (!SESSION_RE.test(session)) return json({ error: "bad session" }, 400);
  const path = `workset/sensor_capture/${session}/motion.csv`;
  // Raw storage call rather than supabase-js so the bucket's own answer (size and type limits, an
  // existing object) reaches the watch unchanged. Never upsert: a recording is never overwritten.
  const r = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: "POST",
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "text/csv", "x-upsert": "false" },
    body: req.body,
  });
  const text = await r.text();
  // Storage reports an existing object either as HTTP 409 or as a 400 whose body says 409.
  let status = r.status;
  try { if (JSON.parse(text).statusCode === "409") status = 409; } catch { /* not JSON */ }
  // Storage's own failure is reported here and answered as this function's 500, which the app does not
  // report again (ops.mjs).
  if (status >= 500) {
    await fail(`capture ${session}: storage ${r.status} ${text.slice(0, 200)}`);
    status = 500;
  }
  return new Response(text, { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  try {
    if (!(await deviceAuthorised(req.headers.get("x-device-token") || "", Deno.env.get("WORKSET_DEVICE_SHA256") || ""))) {
      return json({ error: "unauthorized" }, 401);
    }
    const url = new URL(req.url);
    const route = url.pathname.split("/").filter(Boolean).pop();
    const q = url.searchParams;
    if (route === "report" && req.method === "POST") return await fileReport(req);
    if (route === "report" && req.method === "PATCH") return await amendReport(req, q);
    if (route === "watcher" && req.method === "POST") return await watcher();
    if (route === "capture" && req.method === "POST") return await capture(req, q);
    if (route === "log" && req.method === "POST") return await log(req);
    return json({ error: "not found" }, 404);
  } catch (e) {
    await fail(`failed: ${e instanceof Error ? e.message : e}`, { path: new URL(req.url).pathname, method: req.method });
    return json({ error: "server error" }, 500);
  }
});
