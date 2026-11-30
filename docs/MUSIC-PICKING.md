# Music picking: the design being worked out

Not built yet. The PICKING MUSIC text in the `homepods` tool description (`src/mcp.ts`) predates this and
contradicts it (it skips recent plays and bans each artist's top songs); it is to be replaced, not tuned.

## Decided

- **Instructions live in the database** and are injected into the orchestrator's context, so changing
  them is an edit, not a deploy.
- **Randomness comes from code**, never from the model choosing "at random". The model either hand-picks
  or calls picker tools with parameters that match the shape of the command; it can do both.
- **Fast first song.** The first song starts at once (for a bare "play something", a code-drawn random
  library song); the rest is built while it plays. Music starts when `homepods play` returns, before the
  spoken reply.
- **Within an artist: a weighted draw over the artist's catalog ranked by popularity**, odds shrinking
  gradually down the list (no cutoff): the top is likeliest, any song is possible. The strength of the
  tilt is a parameter.
- **No artificial repetition control.** The weighted randomness spreads plays; hearing a song again is
  fine.
- **Skips lower a song's weight**, gently at first and more with each repeat skip, combined with its rank
  weight. Artist-level weights are possible; whether skips feed them is open.
- **Command shapes** (his phrasing, to be refined):
  - "play something random" / "random stuff from my library": no weighting at all.
  - "play something from my library": weighted, library only.
  - "play something I might like": weighted, only music not in the library.
  - "play something": weighted, a mix of both.
- **Finding music beyond the library** should not lean on Apple Music's similar-artist and
  recommendation lists, which may be shaped by label deals. Prefer independent sources and the model's
  own research.

## Facts measured (2026-11-29)

- `artists/{id}/view/top-songs` pages through an artist's whole catalog in popularity order, with the same
  song repeated across album versions (dedupe by title, keep the best rank). Established artists are
  complete or nearly (Deerhunter 90/90 distinct songs, Modest Mouse 186/189, Radiohead 157/158); a new
  artist can be partial (Sex Week 14 of 22).
- When a queue ends, Apple Music's autoplay continues with similar songs (seen after the 2:20 PM queue
  on 2026-11-29: shower curtain, Prewn, Laveda and others followed it).
- His recently played (`recent`) on 2026-11-29 was mostly the assistant's own picks, autoplay after them,
  and deep cuts, not a loop of Siri hits.
- HomePod plays do not appear to update the Mac Music app's play count (one song checked).

## Open

- The HomePod listener on the Pi: log every track change (who caused it does not matter), how far in it
  was, pauses and volume changes, to derive skips. Untested; pyatv push updates are the mechanism.
- How the artist is chosen, how strong each weight is, and how skips decay.
