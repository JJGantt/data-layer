// A watch report sent again after its first copy was stored (supabase/functions/workset/resent.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lateEdit } from '../supabase/functions/workset/resent.mjs';

const stored = { corrected_reps: null, deleted: false };

test('a plain resend changes nothing', () => {
  assert.equal(lateEdit(stored, { reps: 8 }), null);
  assert.equal(lateEdit(stored, { reps: 8, corrected_reps: null, deleted: false }), null);
});

test('an edit made on the wrist before the resend is kept', () => {
  assert.deepEqual(lateEdit(stored, { reps: 8, corrected_reps: 10 }), { corrected_reps: 10 });
  assert.deepEqual(lateEdit(stored, { reps: 8, deleted: true }), { deleted: true });
});

test('an edit the stored report already has is not undone by an older copy', () => {
  assert.equal(lateEdit({ corrected_reps: 12, deleted: true }, { reps: 8, corrected_reps: 10, deleted: false }), null);
});
