/**
 * Sign a desk command before inserting it. The session hosts act only on a `desk_commands` row whose token
 * one of the session-starting machines signed; the rules, the token format and the list of signers' public
 * keys are voice-pipeline `orchestrator/src/desksign.js`, which this must match byte for byte (the test
 * checks a known token).
 *
 * This machine's Ed25519 seed is DESK_SIGNING_KEY, or the file ~/.config/desk/signing-key.
 */
import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

export const payloadDigest = (payload: unknown): string =>
  createHash('sha256').update(canonical(payload === undefined ? null : payload)).digest('base64url');

export function signingKey(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  if (env.DESK_SIGNING_KEY) return env.DESK_SIGNING_KEY.trim();
  try { return readFileSync(join(home, '.config/desk/signing-key'), 'utf8').trim(); } catch { return null; }
}

export function signCommand(row: { id: string; kind: string; payload: unknown },
  { key = signingKey(), now = Date.now() }: { key?: string | null; now?: number } = {}): string {
  const seed = Buffer.from(String(key || ''), 'base64url');
  if (seed.length !== 32) throw new Error('no desk signing key (DESK_SIGNING_KEY or ~/.config/desk/signing-key)');
  for (const f of [row.id, row.kind]) if (!/^[A-Za-z0-9_:-]+$/.test(String(f))) throw new Error(`unsignable field ${JSON.stringify(f)}`);
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const body = ['desk_commands', 'v1', row.id, row.kind, payloadDigest(row.payload), String(now), randomBytes(12).toString('base64url')].join('.');
  return `${body}.${sign(null, Buffer.from(body), priv).toString('base64url')}`;
}

/** The row with its token: what every desk_commands insert sends. */
export const signedRow = <T extends { id: string; kind: string; payload: unknown }>(row: T, opts?: { key?: string | null; now?: number }) =>
  ({ ...row, token: signCommand(row, opts) });
