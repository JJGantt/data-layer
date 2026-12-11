-- Non-Local Frame: photos of a real Codenames board and its key card (non-local-frame docs/games.md § A real board).
-- A phone of the household setting the board up sends each photo to real-boards/<uuid>.jpg in the frames' bucket and
-- names it in the game's state; the board reader (non-local-frame judge/worker.py, signed in as a frame) reads it
-- back through the frames' read policy (00261, 00305), which already covers this folder.
create policy non_local_frame_real_board_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'non-local-frame'
    and public.is_frame()
    and name ~ '^real-boards/[0-9a-f-]{36}\.jpg$'
  );
