// What the handoff agent does to the app a handoff names: starts it once, never again after it quits, and
// never passes this process's keys to an app it starts (src/handoffAgent.ts appRaiser, src/appEnv.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appRaiser } from '../dist/handoffAgent.js';
import { appEnv } from '../dist/appEnv.js';

test('the first raise of a handoff may start its app, running or not', async () => {
  const raise = appRaiser(async () => false);
  assert.equal(await raise('h1', 'Installer'), 'raise');
});

test('an app that quit during its handoff is left quit; one still running is raised', async () => {
  let up = true;
  const raise = appRaiser(async () => up);
  await raise('h1', 'Installer');
  assert.equal(await raise('h1', 'Installer'), 'raise');
  up = false;
  assert.equal(await raise('h1', 'Installer'), 'quit');
  up = true;   // it opened itself again
  assert.equal(await raise('h1', 'Installer'), 'raise');
});

test('another handoff naming the same app starts it afresh', async () => {
  const raise = appRaiser(async () => false);
  await raise('h1', 'Installer');
  assert.equal(await raise('h2', 'Installer'), 'raise');
});

test('not being able to tell whether it runs raises it as before', async () => {
  const raise = appRaiser(async () => null);
  await raise('h1', 'SecurityAgent');
  assert.equal(await raise('h1', 'SecurityAgent'), 'raise');
});

test('what is remembered is bounded, oldest forgotten first', async () => {
  const raise = appRaiser(async () => false, 2);
  for (const id of ['h1', 'h2', 'h3']) await raise(id, 'Installer');
  assert.equal(await raise('h3', 'Installer'), 'quit');
  assert.equal(await raise('h1', 'Installer'), 'raise');
});

test('an app started from here gets no key, known or new', () => {
  const env = appEnv({ PATH: '/usr/bin', HOME: '/Users/x', SUPABASE_KEY: 's', ICLOUD_APP_PASSWORD: 'p', SOME_NEW_TOKEN: 't' });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/Users/x' });
});
