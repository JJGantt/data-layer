// gmail-watcher's marker per mail (migration 00407): one claim per mail, whichever table a watcher marks, and settings
// untouched by it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRollback } from './db.mjs';

const claim = async (c, table, key) =>
  (await c.query(`insert into ${table} (key, value) values ($1, 'x') on conflict (key) do nothing returning key`, [key])).rowCount;

test('a mail is claimed once in mail_marks', () => withRollback(async (c) => {
  assert.equal(await claim(c, 'mail_marks', 'triage_mail_a'), 1);
  assert.equal(await claim(c, 'mail_marks', 'triage_mail_a'), 0);
}));

test('a watcher on the old code and one on the new never both claim a mail', () => withRollback(async (c) => {
  assert.equal(await claim(c, 'app_settings', 'mail_watch_msg_a'), 1);
  assert.equal(await claim(c, 'mail_marks', 'mail_watch_msg_a'), 0);
  assert.equal(await claim(c, 'mail_marks', 'mail_watch_msg_b'), 1);
  assert.equal(await claim(c, 'app_settings', 'mail_watch_msg_b'), 0);
}));

test('settings and mail watches are not marks', () => withRollback(async (c) => {
  await claim(c, 'mail_marks', 'mail_watch_thread:t1');
  assert.equal(await claim(c, 'app_settings', 'mail_watch_thread:t1'), 1);
  assert.equal(await claim(c, 'app_settings', 'some_setting'), 1);
}));

test('no client role can read a mark', () => withRollback(async (c) => {
  for (const role of ['anon', 'authenticated']) {
    const { rows } = await c.query("select has_table_privilege($1, 'public.mail_marks', 'SELECT') ok", [role]);
    assert.equal(rows[0].ok, false);
  }
}));
