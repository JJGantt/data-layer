// Signed voice requests: the voice worker acts only on a voice_requests row one of the voice writers signed
// (voice-pipeline shared/voicesign.py, which verifies them, and holds this function's public key as
// `voice-fallback`). The seed is this function's own secret, VOICE_SIGNING_KEY.
//
// A token is `voice_requests.v1.<id>.<digest>.<epoch ms>.<nonce>.<signature>`, the digest sha256 of the
// covered fields in canonical JSON. Plain WebCrypto, so the same file runs in the function and in Node's tests.
const COVERED = ['transcript', 'alt_transcript', 'source', 'always_on', 'about_id', 'attachments', 'route'];
const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export const b64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

function covered(row) {
  const out = {};
  for (const k of COVERED) out[k] = row[k] ?? null;
  out.always_on = !!out.always_on;
  if (out.attachments == null) out.attachments = [];
  return out;
}

export async function voiceDigest(row) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(covered(row))));
  return b64u(new Uint8Array(d));
}

/** `row` with every covered field written out and its token. Throws without a 32-byte seed. */
export async function signVoiceRequest(row, seed, now = Date.now()) {
  const raw = seed ? unb64u(seed) : new Uint8Array();
  if (raw.length !== 32) throw new Error('VOICE_SIGNING_KEY is not set on the function');
  const der = new Uint8Array(PKCS8_ED25519.length + 32);
  der.set(PKCS8_ED25519);
  der.set(raw, PKCS8_ED25519.length);
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
  const full = { ...row, ...covered(row) };
  if (!(Array.isArray(row.attachments) && row.attachments.length)) delete full.attachments;
  const body = ['voice_requests', 'v1', full.id, await voiceDigest(full), String(now),
    b64u(crypto.getRandomValues(new Uint8Array(12)))].join('.');
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(body)));
  return { ...full, token: `${body}.${b64u(sig)}` };
}
