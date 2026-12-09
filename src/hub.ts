/**
 * Calling the status hub from the data server. The token is the hub's kiosk token: `HUB_TOKEN` in the
 * environment (the voice worker passes it), else the `HUB_TOKEN=` line of status-hub's gitignored .env beside
 * this checkout, which is where `status-hub/bin/hub` reads it on the Mac and the Pi.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const hubUrl = (): string => (process.env.HUB_URL || 'https://jared-status-hub.fly.dev').replace(/\/+$/, '');

export function hubToken(): string {
  if (process.env.HUB_TOKEN) return process.env.HUB_TOKEN;
  for (const f of [path.join(homedir(), 'repos/status-hub/.env')]) {
    try {
      const m = /^HUB_TOKEN=(.*)$/m.exec(readFileSync(f, 'utf8'));
      if (m && m[1].trim()) return m[1].trim().replace(/^"|"$/g, '');
    } catch { /* not on this machine: the next place, then the error below */ }
  }
  throw new Error('no hub token: HUB_TOKEN is not set and status-hub/.env has none, so the data server cannot reach the hub');
}
