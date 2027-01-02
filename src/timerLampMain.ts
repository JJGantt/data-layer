/** Timers on the floor lamp, as the process Fly runs (voice-pipeline fly-worker/entrypoint.sh), behind the Pi and the Mac. */
import { createRequire } from 'node:module';
import { start } from './timerLamp.js';

// ops_report.cjs is a copy of the ops responder's reporter (edit it there). The beat rides the event loop.
const ops = createRequire(import.meta.url)('../ops_report.cjs');
ops.install({ machine: process.env.OPS_MACHINE || 'fly', service: 'timer-lamp' });
setInterval(() => ops.beat(60), 60e3);
ops.beat(60);
start('fly', 10_000);
