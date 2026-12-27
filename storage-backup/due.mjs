// Is today's cloud copy still to be made? `node due.mjs <HH:MM>` (UTC, when a day's copy falls due) says which run was the
// last good one, and exits 0 when none has begun since the latest such time, 3 when one has.
import { cloudStore } from './cloud.mjs';

const [, h, m] = process.argv[2]?.match(/^(\d\d):(\d\d)$/) || [];
if (!h) { console.error('usage: due.mjs <HH:MM>'); process.exit(2); }
const now = new Date(process.env.STORAGE_BACKUP_NOW || Date.now());
const slot = new Date(now); slot.setUTCHours(Number(h), Number(m), 0, 0);
if (slot > now) slot.setUTCDate(slot.getUTCDate() - 1);
const last = await cloudStore().lastGoodRun();
console.log(last ? `the last good cloud copy began ${last.at.toISOString()} on ${last.machine}` : 'there is no good cloud copy yet');
process.exitCode = last && last.at >= slot ? 3 : 0;
