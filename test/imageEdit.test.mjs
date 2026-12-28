// The image model behind the hub's /image-edit page: what is asked of it, how a run is read, and what a request does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ie from '../dist/imageEdit.js';
import { forMac } from '../dist/homeRequests.js';
import { ValidationError } from '../dist/helpers.js';

const ID = '11111111-2222-3333-4444-555555555555';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ie-test-'));

/** A stand-in for codex: a script that runs `body` with $CODEX_HOME set. */
function fakeCodex(body) {
  const f = path.join(tmp(), 'codex');
  fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return f;
}

test('the Mac alone answers an image edit', () => assert.equal(forMac({ kind: 'image_edit', args: {} }), true));

test('his words reach the model first and unchanged', () => {
  const p = ie.imagePrompt('  make the "door" red\nand shiny ');
  assert.ok(p.startsWith('make the "door" red\nand shiny\n\n'));
  assert.ok(ie.wrapper(p).includes(`<<<IMAGE_PROMPT\n${p}\nIMAGE_PROMPT>>>`));
});

test('the plan limit is read with the time it comes back, and a refusal as a refusal', () => {
  const at = ie.noEdit('x "usage_limit_reached", "resets_at": 1798384620 }');
  assert.deepEqual([at.code, at.resetsAt], ['limit', 1798384620000]);
  const now = new Date(2026, 11, 27, 18, 0);
  assert.equal(ie.noEdit("You've hit your usage limit. Upgrade or try again at 9:46 PM.", now).resetsAt, new Date(2026, 11, 27, 21, 46).getTime());
  assert.equal(ie.noEdit("You've hit your usage limit. Upgrade or try again at 5:46 PM.", now).resetsAt, new Date(2026, 11, 28, 17, 46).getTime());
  assert.equal(ie.noEdit("You've hit your usage limit. try again at Dec 29th, 2026 4:49 PM.", now).resetsAt, new Date(2026, 11, 29, 16, 49).getTime());
  assert.equal(ie.noEdit('error: moderation_blocked').code, 'refused');
  assert.equal(ie.noEdit('all good'), null);
});

// As Codex 0.166 logged a real one, 2026-12-17.
const REFUSED = (stage, cats, message = 'Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID 1.') =>
  'ERROR codex_core::tools::router: error=image generation failed: http 400 Bad Request: Some('
  + JSON.stringify(JSON.stringify({ error: { message, type: 'image_generation_user_error', param: null, code: 'moderation_blocked',
    moderation_details: { moderation_stage: stage, categories: cats } } }, null, 2)) + ')\ncodex\nImage generation was rejected by the safety system.';

test('a refusal carries what was blocked and the category, and words only when they say more than the stock sentence', () => {
  assert.deepEqual(ie.noEdit(REFUSED('input', ['other'])).why, { stage: 'input', categories: ['other'] });
  assert.deepEqual(ie.noEdit(REFUSED('output', ['sexual', 'violence'])).why, { stage: 'output', categories: ['sexual', 'violence'] });
  assert.deepEqual(ie.noEdit(REFUSED('input', [], 'No logos.')).why, { stage: 'input', said: 'No logos.' });
  assert.deepEqual(ie.noEdit('moderation_blocked').why, {});
});

test('when Codex answers in words instead of a picture, the words are kept, without its log', async () => {
  const home = path.join(tmp(), 'home');
  await assert.rejects(ie.generate(Buffer.from('in'), 'x', { home, codex: fakeCodex('echo noise >&2; echo "I can not make that."') }),
    (e) => !e.code && e.why.said === 'I can not make that.');
  await assert.rejects(ie.generate(Buffer.from('in'), 'x', { home, codex: fakeCodex('echo crash; exit 3') }), (e) => !e.why.said);
});

test('a run gives back the picture made and leaves nothing behind but the login', async () => {
  const home = path.join(tmp(), 'home');
  const codex = fakeCodex('mkdir -p "$CODEX_HOME/generated_images/s1" "$CODEX_HOME/sessions"; printf PIC > "$CODEX_HOME/generated_images/s1/a.png"; echo x > "$CODEX_HOME/history.sqlite"');
  assert.equal((await ie.generate(Buffer.from('in'), 'x', { home, codex })).toString(), 'PIC');
  assert.deepEqual(fs.readdirSync(home).sort(), ['auth.json', 'auth.json.lock']);
});

test('a run with no picture says why, and one that hangs is stopped', async () => {
  const home = path.join(tmp(), 'home');
  await assert.rejects(ie.generate(Buffer.from('in'), 'x', { home, codex: fakeCodex('echo moderation_blocked') }), (e) => e.code === 'refused');
  await assert.rejects(ie.generate(Buffer.from('in'), 'x', { home, codex: fakeCodex('echo broken; exit 3') }), /no picture \(exit 3\).*broken/s);
  const t = Date.now();
  await assert.rejects(ie.generate(Buffer.from('in'), 'x', { home, codex: fakeCodex('sleep 30'), timeoutMs: 200 }), /longer than/);
  assert.ok(Date.now() - t < 5000);
});

test('a login Codex refreshed in its own home goes back to the machine, and the link is made again', () => {
  const home = tmp(), user = tmp();
  fs.writeFileSync(path.join(user, 'auth.json'), 'old');
  fs.utimesSync(path.join(user, 'auth.json'), 1, 1);
  fs.writeFileSync(path.join(home, 'auth.json'), 'new');
  ie.prepareHome(home, user);
  assert.equal(fs.readFileSync(path.join(user, 'auth.json'), 'utf8'), 'new');
  assert.equal(fs.readlinkSync(path.join(home, 'auth.json')), path.join(user, 'auth.json'));
});

function bucket(files) {
  return { storage: { from: (b) => (assert.equal(b, 'image-edits'), {
    download: async (n) => (n in files ? { data: new Blob([files[n]]) } : { error: { message: 'not found' } }),
    upload: async (n, bytes) => { files[n] = bytes; return {}; },
  }) } };
}

test('a request reads its part, stores the edit beside it, and runs one at a time', async () => {
  const files = { [`${ID}-in.jpg`]: 'part' };
  let running = 0, most = 0;
  const make = async (bytes, words) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return Buffer.from(`${bytes}:${words}`);
  };
  const ask = (prompt) => ie.local({ input: `${ID}-in.jpg`, prompt }, make, bucket(files));
  assert.deepEqual(await Promise.all([ask('a'), ask('b')]), [`${ID}-out.png`, `${ID}-out.png`]);
  assert.equal(most, 1);
  assert.equal(files[`${ID}-out.png`].toString(), 'part:b');
  await assert.rejects(ie.local({ input: '../x', prompt: 'a' }, make, bucket(files)), ValidationError);
  await assert.rejects(ask(' '), ValidationError);
  assert.equal(await ask('c'), `${ID}-out.png`, 'a refused request does not block the next');
});

/** The start of a JPEG of w x h: an APP0 block, then the frame header. */
const jpeg = (w, h) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0, 0]);
const LIMIT = async () => { throw new ie.NoEdit('limit', 'image limit reached', 1000); };
const keyFile = path.join(tmp(), 'key');
fs.writeFileSync(keyFile, 'sk-test\n');
const api = (status, body, seen = {}) => ({ keyFile, fetchImpl: async (url, init) => (Object.assign(seen, { url, init }), new Response(JSON.stringify(body), { status })) });

test('the plan makes the edit while it can, and the API only once the plan is used up', async () => {
  const paid = [];
  const byApi = async (b, w) => { paid.push(w); return Buffer.from('API'); };
  assert.equal(String(await ie.edit(jpeg(8, 8), 'a', async () => Buffer.from('PLAN'), byApi)), 'PLAN');
  await assert.rejects(ie.edit(jpeg(8, 8), 'b', async () => { throw new ie.NoEdit('refused', 'no'); }, byApi), (e) => e.code === 'refused');
  await assert.rejects(ie.edit(jpeg(8, 8), 'c', async () => { throw new Error('codex broke'); }, byApi), /codex broke/);
  assert.deepEqual(paid, [], 'nothing was paid for');
  assert.equal(String(await ie.edit(jpeg(8, 8), 'd', LIMIT, byApi)), 'API');
  assert.deepEqual(paid, ['d']);
});

test('the API is sent the part, his words and a size of its shape, and its picture comes back', async () => {
  const seen = {};
  const out = await ie.viaApi(jpeg(1536, 1188), 'a red door', api(200, { data: [{ b64_json: Buffer.from('PIC').toString('base64') }] }, seen));
  assert.equal(String(out), 'PIC');
  const f = seen.init.body;
  assert.equal(seen.init.headers.Authorization, 'Bearer sk-test');
  assert.ok(f.get('prompt').startsWith('a red door\n\n'));
  assert.deepEqual(Buffer.from(await f.get('image').arrayBuffer()), jpeg(1536, 1188));
  assert.equal(f.get('size'), ie.apiSize(1536, 1188));
});

test('every shape of part gets a size the API takes', () => {
  for (const [w, h] of [[1536, 1188], [1536, 530], [530, 1536], [1536, 1536], [1536, 400]]) {
    const [a, b] = ie.apiSize(w, h).split('x').map(Number);
    assert.ok(a % 16 === 0 && b % 16 === 0 && a / b <= 3 && b / a <= 3 && a * b >= 655360 && a * b <= 8294400, `${w}x${h} -> ${a}x${b}`);
    if (w / h < 2.95 && h / w < 2.95) assert.ok(Math.abs(a / b / (w / h) - 1) < 0.025, `${w}x${h} -> ${a}x${b}`);
  }
});

test('with the plan used up, no credits and a broken API both leave the limit and its time; a refusal is a refusal', async (t) => {
  const said = t.mock.method(console, 'error', () => {});
  const run = (status, body) => ie.edit(jpeg(800, 800), 'x', LIMIT, (b, w) => ie.viaApi(b, w, api(status, body)));
  await assert.rejects(run(429, { error: { type: 'insufficient_quota', code: 'credit_balance_exhausted' } }),
    (e) => e.code === 'limit' && e.resetsAt === 1000 && e.why.said === 'No API credits');
  assert.equal(said.mock.callCount(), 0, 'shown on the page, so not a fault');
  await assert.rejects(run(400, { error: { message: 'Your request was rejected by the safety system.', code: 'moderation_blocked', moderation_details: { moderation_stage: 'input', categories: ['other'] } } }),
    (e) => e.code === 'refused' && e.why.stage === 'input' && e.why.categories[0] === 'other');
  assert.equal(said.mock.callCount(), 0);
  await assert.rejects(run(500, { error: { message: 'oops' } }), (e) => e.code === 'limit' && e.resetsAt === 1000 && !e.why.said);
  assert.match(said.mock.calls[0].arguments[0], /API fallback failed.*500.*oops/);
});
