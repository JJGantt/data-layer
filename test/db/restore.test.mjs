// restore.mjs: a backup loads back exactly, past the triggers, the seeded rows and the identity columns,
// and leaves the sequences usable. The "backup" is this database's own rows, written the way backup.mjs
// writes them (one JSON object per line per table, a manifest, the views included).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withRollback } from './db.mjs';
import { restoreInto } from '../../restore.mjs';

async function dump(c, dir) {
  const rels = (await c.query(`select relname from pg_class where relnamespace = 'public'::regnamespace
    and relkind in ('r', 'v') order by 1`)).rows.map((r) => r.relname);
  const lines = [];
  for (const t of rels) {
    const rows = (await c.query(`select to_jsonb(x) j from public."${t}" x`)).rows.map((r) => JSON.stringify(r.j));
    writeFileSync(path.join(dir, `${t}.jsonl`), rows.join('\n') + (rows.length ? '\n' : ''));
    lines.push(`${t}\t${rows.length}`);
  }
  writeFileSync(path.join(dir, '_manifest.txt'), `supabase backup test\n\n${lines.join('\n')}\n`);
  return rels;
}

test('a backup restores exactly, and new rows can be added afterwards', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'restore-test-'));
  try {
    await withRollback(async (c) => {
      // Rows that a plain load cannot put back: an item (its trigger resolves the list), a weigh-in (identity id).
      await c.query("insert into lists (id, name) values ('l_restore_test', 'restore test') on conflict do nothing");
      await c.query("insert into list_items (id, list_id, text, created, updated) values ('restore-item-1', 'l_restore_test', 'one', '2026-01-01T00:00:00', '2026-01-01T00:00:00')");
      await c.query("insert into weight_log (date, weight_lbs, logged_at) values ('2026-01-01', 180, '2026-01-01T08:00:00')");
      const rels = await dump(c, dir);
      const before = {};
      for (const t of rels) before[t] = (await c.query(`select count(*)::int n from public."${t}"`)).rows[0].n;

      // The database moves on after the backup; the restore must bring back the backup, not a mix.
      await c.query("delete from list_items where id = 'restore-item-1'");
      await c.query("insert into weight_log (date, weight_lbs, logged_at) values ('2026-01-02', 999, '2026-01-02T08:00:00')");

      const r = await restoreInto(c, dir);
      assert.ok(r.skipped.includes('weight_trend'), 'views in the backup are skipped');
      assert.equal(r.tables + r.skipped.length, rels.length);

      for (const t of rels) {
        if (r.skipped.includes(t)) continue;
        assert.equal((await c.query(`select count(*)::int n from public."${t}"`)).rows[0].n, before[t], t);
        await c.query('create temp table _b (j jsonb) on commit drop');
        const file = (await import('node:fs')).readFileSync(path.join(dir, `${t}.jsonl`), 'utf8').split('\n').filter(Boolean);
        if (file.length) await c.query('insert into _b select jsonb_array_elements($1::jsonb)', [`[${file.join(',')}]`]);
        const diff = (await c.query(`select count(*)::int n from (
          (select j from _b except select to_jsonb(x) from public."${t}" x) union all
          (select to_jsonb(x) from public."${t}" x except select j from _b)) d`)).rows[0].n;
        assert.equal(diff, 0, `${t} differs from its backup`);
        await c.query('drop table _b');
      }
      assert.equal((await c.query("select count(*)::int n from weight_log where weight_lbs = 999")).rows[0].n, 0);
      assert.equal((await c.query("select current_setting('session_replication_role') r")).rows[0].r, 'origin', 'triggers are back on');

      // Sequences sit past what was loaded: a new row gets a fresh id and the triggers run again.
      const w = await c.query("insert into weight_log (date, weight_lbs, logged_at) values ('2026-01-03', 181, '2026-01-03T08:00:00') returning id");
      assert.ok(w.rows[0].id > 0);
      await assert.rejects(c.query("insert into list_items (id, list_id, text, created, updated) values ('x', 'l_no_such_list', 't', '2026-01-01T00:00:00', '2026-01-01T00:00:00')"));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a backup holding a table this schema lacks is refused before anything is emptied', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'restore-test-'));
  try {
    writeFileSync(path.join(dir, '_manifest.txt'), 'x\n\nlists\t0\nno_such_table\t1\n');
    writeFileSync(path.join(dir, 'lists.jsonl'), '');
    await withRollback(async (c) => {
      const n = (await c.query('select count(*)::int n from lists')).rows[0].n;
      await assert.rejects(restoreInto(c, dir), /no_such_table/);
      assert.equal((await c.query('select count(*)::int n from lists')).rows[0].n, n);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
