// A report sent again whose first copy is already stored. The wrist may have edited it in between, so what the stored
// row lacks is filled in; an edit it already has came through an amendment and stands.
export function lateEdit(stored, sent) {
  const patch = {};
  if (sent.corrected_reps != null && stored.corrected_reps == null) patch.corrected_reps = sent.corrected_reps;
  if (sent.deleted && !stored.deleted) patch.deleted = true;
  return Object.keys(patch).length ? patch : null;
}
