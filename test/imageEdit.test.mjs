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

test('the prompt reaches the tool unchanged, with every picture and which one is edited', () => {
  const p = 'make the "door" red\nand shiny';
  assert.ok(ie.wrapper(p).includes(`<<<IMAGE_PROMPT\n${p}\nIMAGE_PROMPT>>>`));
  assert.match(ie.wrapper(p), /num_last_images_to_include set to 1, so the attached image is the one edited/);
  assert.match(ie.wrapper(p, 2), /num_last_images_to_include set to 3, so the first attached image is the one edited and the 2 after it are seen/);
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
  await assert.rejects(ie.generate([Buffer.from('in')], 'x', { home, codex: fakeCodex('echo noise >&2; echo "I can not make that."') }),
    (e) => !e.code && e.why.said === 'I can not make that.');
  await assert.rejects(ie.generate([Buffer.from('in')], 'x', { home, codex: fakeCodex('echo crash; exit 3') }), (e) => !e.why.said);
});

test('a run gives back the picture made and leaves nothing behind but the login', async () => {
  const home = path.join(tmp(), 'home');
  const codex = fakeCodex('mkdir -p "$CODEX_HOME/generated_images/s1" "$CODEX_HOME/sessions"; printf PIC > "$CODEX_HOME/generated_images/s1/a.png"; echo x > "$CODEX_HOME/history.sqlite"');
  assert.equal((await ie.generate([Buffer.from('in')], 'x', { home, codex })).toString(), 'PIC');
  assert.deepEqual(fs.readdirSync(home).sort(), ['auth.json', 'auth.json.lock']);
});

test('a run with no picture says why, and one that hangs is stopped', async () => {
  const home = path.join(tmp(), 'home');
  await assert.rejects(ie.generate([Buffer.from('in')], 'x', { home, codex: fakeCodex('echo moderation_blocked') }), (e) => e.code === 'refused');
  await assert.rejects(ie.generate([Buffer.from('in')], 'x', { home, codex: fakeCodex('echo broken; exit 3') }), /no picture \(exit 3\).*broken/s);
  const t = Date.now();
  await assert.rejects(ie.generate([Buffer.from('in')], 'x', { home, codex: fakeCodex('sleep 30'), timeoutMs: 200 }), /longer than/);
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
    download: async (n) => (n in files ? { data: new Blob([files[n]]) } : { error: { message: 'not found', status: 404 } }),
    upload: async (n, bytes) => { files[n] = bytes; return {}; },
  }) } };
}

test('a request reads its part, stores the edit beside it, and runs one at a time', async () => {
  const files = { [`${ID}-in.jpg`]: 'part' };
  let running = 0, most = 0;
  const make = async (pictures, words) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return Buffer.from(`${pictures.join('+')}:${words}`);
  };
  const ask = (prompt) => ie.local({ input: `${ID}-in.jpg`, prompt }, make, bucket(files));
  assert.deepEqual(await Promise.all([ask('a'), ask('b')]), [`${ID}-out.png`, `${ID}-out.png`]);
  assert.equal(most, 1);
  assert.equal(files[`${ID}-out.png`].toString(), 'part:b');
  await assert.rejects(ie.local({ input: '../x', prompt: 'a' }, make, bucket(files)), ValidationError);
  await assert.rejects(ask(' '), ValidationError);
  assert.equal(await ask('c'), `${ID}-out.png`, 'a refused request does not block the next');
});

test('a dropped connection does not lose the edit: the read and the store are tried again, the model run once', async () => {
  const net = { message: 'fetch failed', originalError: { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } } };
  const files = { [`${ID}-in.jpg`]: 'part' };
  const real = bucket(files).storage.from('image-edits');
  const drops = (down, up) => ({ storage: { from: () => ({
    download: async (n) => (down-- > 0 ? { data: null, error: net } : real.download(n)),
    upload: async (n, bytes) => (up-- > 0 ? { data: null, error: net } : real.upload(n, bytes)),
  }) } });
  let runs = 0;
  const make = async (pictures) => { runs++; return Buffer.from(`${pictures.join('+')}:edited`); };
  const ask = (sb) => ie.local({ input: `${ID}-in.jpg`, prompt: 'x' }, make, sb, [0, 0]);
  const warns = [], realWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    assert.equal(await ask(drops(1, 2)), `${ID}-out.png`);
    assert.equal(files[`${ID}-out.png`].toString(), 'part:edited');
    assert.equal(runs, 1);
    assert.equal(warns.length, 2);
    assert.match(warns[0], /reading .*-in\.jpg failed \(fetch failed: UND_ERR_SOCKET other side closed, after \d+ ms\); read on try 2/);
    assert.match(warns[1], /storing .*-out\.png failed \(fetch failed: UND_ERR_SOCKET .*sending 11 bytes\); stored on try 3/);
    // One that lasts fails with the socket's own error, which is what reaches the responder.
    await assert.rejects(ask(drops(0, 3)), /could not store the image: fetch failed: UND_ERR_SOCKET other side closed, .*sending 11 bytes \(after 3 tries\)/);
    await assert.rejects(ask(drops(3, 0)), /could not read .*-in\.jpg: fetch failed: UND_ERR_SOCKET/);
    assert.equal(runs, 2, 'nothing is made from a picture that could not be read');
  } finally { console.warn = realWarn; }
});

test('references go with the part, in order, and only by a reference\'s name', async () => {
  const files = { [`${ID}-in.jpg`]: 'part', [`${ID}-ref1.jpg`]: 'one', [`${ID}-ref3.jpg`]: 'three' };
  const make = async (pictures) => Buffer.from(pictures.join('+'));
  const ask = (refs) => ie.local({ input: `${ID}-in.jpg`, refs, prompt: 'x' }, make, bucket(files));
  await ask([`${ID}-ref1.jpg`, `${ID}-ref3.jpg`]);
  assert.equal(files[`${ID}-out.png`].toString(), 'part+one+three');
  await assert.rejects(ask(['../secret']), ValidationError);
  await assert.rejects(ask([`${ID}-ref2.jpg`]), /ref2.*not found/);
});

test('codex is given every picture after the prompt, the part first', async () => {
  const home = path.join(tmp(), 'home');
  const codex = fakeCodex('while [ "$1" != "-i" ]; do shift; done; shift; mkdir -p "$CODEX_HOME/generated_images/s"; cat "$@" > "$CODEX_HOME/generated_images/s/a.png"');
  assert.equal((await ie.generate(['a', 'b', 'c'].map((x) => Buffer.from(x)), 'x', { home, codex })).toString(), 'abc');
});
