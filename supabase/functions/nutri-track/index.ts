// See handler.mjs. Secrets: NUTRI_TRACK_SHA256 (digest of the sender's token), OPS_TOKEN / OPS_URLS (shared with workset).
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { forward, responderUrls } from "../workset/ops.mjs";
import { handle } from "./handler.mjs";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const OPS = { urls: responderUrls(Deno.env.get("OPS_URLS")), token: Deno.env.get("OPS_TOKEN") || "" };

async function fail(message: string, context?: Record<string, unknown>) {
  console.error(`[nutri-track] ${message}`);
  const item = { machine: "supabase", service: "nutri-track-function", message: message.slice(0, 300), at: new Date().toISOString(), context };
  if (!(await forward([{ kind: "error", item }], OPS))) console.error("[nutri-track] the ops responder did not take that");
}

Deno.serve((req) => handle(req, {
  accepted: Deno.env.get("NUTRI_TRACK_SHA256"),
  apply: async (changes: unknown[]) => {
    const { data, error } = await db.rpc("nutri_track_apply", { changes });
    if (error) throw new Error(`nutri_track_apply: ${error.message}`);
    return data;
  },
  fail,
}));
