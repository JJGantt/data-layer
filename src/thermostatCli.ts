/**
 * bin/thermostat: the thermostat from a shell on the machine itself, bypassing home_requests.
 *   status            what it is doing (thermostat.ts `status`)
 *   fabrics           the administrators it has, and how many slots are left
 *   share             open a 15-minute window and print a pairing code for another administrator
 *   commission <code> make THIS machine an administrator, with a code from `share` on another one
 */
import * as t from './thermostat.js';

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'status') console.log(await t.thermostat('status'));
  else if (cmd === 'fabrics') console.log((await t.fabrics()).join('\n'));
  else if (cmd === 'share') { const c = await t.share(); console.log(`manual code ${c.manualPairingCode}\nQR ${c.qrPairingCode}\n(open for 15 minutes)`); }
  else if (cmd === 'commission' && arg) console.log(`commissioned as node ${await t.commission(arg)}`);
  else { console.error('usage: bin/thermostat status | fabrics | share | commission <code>'); process.exitCode = 2; }
} catch (e: any) { console.error(e.message || e); process.exitCode = 1; }
await t.close().catch(() => {});
process.exit();
