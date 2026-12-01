/**
 * bin/meross-login: sign in to the meross cloud once and save what the thermostat's cloud route needs
 * (merossCloud.ts) to data-layer/.env on this machine. The password is read from the terminal without
 * echo, used for this one sign-in and never stored; nothing secret is printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import * as cloud from './merossCloud.js';

function ask(q: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) (rl as any)._writeToOutput = (s: string) => { if (s.includes(q)) process.stdout.write(s); };
  return new Promise((resolve) => rl.question(q, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); }));
}

const email = (await ask('meross email [jaredgantt@gmail.com]: ')) || 'jaredgantt@gmail.com';
let creds: cloud.Creds | undefined;
while (!creds) {
  const password = await ask('meross password: ', true);
  try { creds = await cloud.signIn(email, password); }
  catch (e: any) {
    console.log(String(e.message));
    if (e.body?.apiStatus === 1004) continue;   // wrong password: ask again
    const code = await ask('If meross sent a verification code, enter it (blank to stop): ');
    if (!code) process.exit(1);
    creds = await cloud.signIn(email, password, code);
  }
}
const devs = await cloud.devices(creds);
const th = devs.filter((d) => /^mts3/i.test(d.deviceType));
if (th.length !== 1) { console.log(`expected one MTS300 on the account, found: ${devs.map((d) => `${d.devName} (${d.deviceType})`).join(', ') || 'no devices'}`); process.exit(1); }
const values: Record<string, string> = {
  MEROSS_USERID: creds.userid, MEROSS_KEY: creds.key,
  MEROSS_MQTT_DOMAIN: creds.mqttDomain || 'mqtt-us.meross.com', MEROSS_THERMOSTAT_UUID: th[0].uuid,
};
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
for (const [k, v] of Object.entries(values)) {
  const line = `${k}=${v}`;
  text = new RegExp(`^${k}=.*$`, 'm').test(text) ? text.replace(new RegExp(`^${k}=.*$`, 'm'), line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
}
fs.writeFileSync(file, text, { mode: 0o600 });
console.log(`Signed in. Saved the meross cloud settings for "${th[0].devName}" to ${file}. You can close this window.`);
