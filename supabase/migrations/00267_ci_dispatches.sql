-- DEBOUNCED CI RUNS (status-hub docs/CI.md).
--
-- For a repo the hub runs CI for itself (status-hub lib/ci.js DEBOUNCED), pushes are not tested one by
-- one: once the default branch has gone 10 minutes without a push (or the oldest untested push is an
-- hour old), the hub starts one run of the newest commit through GitHub's workflow_dispatch API. One row
-- per decision. The hub's timers are in memory; on start it re-arms from the pushes in ci_pushes newer
-- than the repo's last row here that is not a failure. Service-role only.
create table if not exists ci_dispatches (
  id bigserial primary key,
  repo text not null,                 -- owner/name on GitHub
  sha text,                           -- the newest pushed commit the decision covered
  at timestamptz not null default now(),
  outcome text not null               -- dispatched | skipped:<why> | failed:<error>
);
alter table ci_dispatches enable row level security;
create index if not exists ci_dispatches_repo_at on ci_dispatches (repo, at desc);
