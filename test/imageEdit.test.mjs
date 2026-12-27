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
