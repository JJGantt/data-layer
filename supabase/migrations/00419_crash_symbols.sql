-- What turns an app's crash into function, file and line: one table a binary, named by its UUID, written by the ops
-- responder's keep-symbols at each release and never changed (health responder/README.md § Crash reports).
insert into storage.buckets (id, name, public, file_size_limit) values ('crash-symbols', 'crash-symbols', false, 50000000)
on conflict (id) do nothing;
