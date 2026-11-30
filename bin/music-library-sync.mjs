#!/usr/bin/env node
// The weekly whole-library re-read for the music queue builder (README § The queue builder), the only
// way a song removed from his library leaves the copy. Run under ops-job:
//   music-library-sync.mjs pi              the Pi's crontab, the primary
//   music-library-sync.mjs mac --fallback  the Mac's launchd job a few hours later: does nothing when a
//                                          sync ran in the last 6.5 days; otherwise runs it and reports
//                                          that the Pi missed it.
import { createRequire } from 'node:module';
import * as musicLibrary from '../dist/musicLibrary.js';
import * as musicQueue from '../dist/musicQueue.js';
const ops = createRequire(import.meta.url)('../ops_report.cjs');

const [machine, flag] = process.argv.slice(2);
if (!machine) { console.error('usage: music-library-sync.mjs <machine> [--fallback]'); process.exit(64); }
const last = await musicLibrary.lastFullSync();
if (flag === '--fallback' && last.at && Date.now() - Date.parse(last.at) < 6.5 * 864e5) {
  console.log(`${new Date().toISOString()} current: synced by ${last.by} at ${last.at}`);
  process.exit(0);
}
console.log(`${new Date().toISOString()} ${await musicLibrary.sync(machine)}`);
console.log(`${new Date().toISOString()} ${await musicQueue.warm()}`);
if (flag === '--fallback') {
  await ops.report(new Error(`music library weekly sync missed by the Pi (last full sync ${last.at ?? 'never'} by ${last.by ?? 'nobody'}); the ${machine} ran it`),
    { machine, service: 'music-library-sync' });
}
process.exit(0);
