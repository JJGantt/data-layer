/**
 * Check that a command row was written by the status hub (status-hub lib/rowsign.js, docs/HUB-INTERNALS.md §
 * Signed command rows). The Supabase service key lets anything holding it insert a row, so a consumer that acts
 * on a row only the hub writes acts only when the row's `token` verifies. The same rules for Python are
 * door/hubsig.py.
 *
 * HUB_PUBLIC_KEY is the public half of HUB_SIGNING_KEY; rotating that secret means replacing it here and there.
 */
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';

export const HUB_PUBLIC_KEY = 'aDWiIQMeNCUiCkqINVpkCum50X5EGY_o3fpWOt5cYDI';
export const MAX_AGE_MS = 60_000;
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

/** The digest a token carries in place of a long field (an SDP offer): sha256, base64url. */
export const digest = (s: string): string => createHash('sha256').update(s).digest('base64url');

/** null when `token` is the hub's for this table and these fields; otherwise why it is not. */
export function verifyHubToken(token: unknown, table: string, fields: string[],
  { publicKey = HUB_PUBLIC_KEY, now = Date.now() }: { publicKey?: string; now?: number } = {}): string | null {
  if (!token) return 'unsigned';
  const parts = String(token).split('.');
  if (parts.length !== fields.length + 5) return 'malformed token';
  const sig = parts.pop()!;
  if (parts[0] !== table || parts[1] !== 'v1') return 'token is for another table';
  if (fields.some((f, i) => parts[2 + i] !== String(f))) return 'token is for another command';
  const at = Number(parts[2 + fields.length]);
  if (!Number.isInteger(at)) return 'malformed token';
  if (Math.abs(now - at) > MAX_AGE_MS) return 'token is stale';
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKey, 'base64url')]), format: 'der', type: 'spki' });
    if (edVerify(null, Buffer.from(parts.join('.')), key, Buffer.from(sig, 'base64url'))) return null;
  } catch { /* a malformed key or signature is a bad signature */ }
  return 'bad signature';
}
