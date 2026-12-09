-- screen_shares rows carry the hub's signature over their id and offer (status-hub lib/rowsign.js; the Mac's
-- screen agent checks it in src/hubsig.ts before streaming the screen). Unique, so a token is used once.
alter table public.screen_shares add column if not exists token text;
create unique index if not exists screen_shares_token on public.screen_shares (token);
