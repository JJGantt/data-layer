# Music picking: the design being worked out

Built: `play_music` (`src/musicQueue.ts`, README § The queue builder) and the HomePod listener (README § The
HomePod listener), which records every play, skip and volume change. Not built: instructions loaded from
the database.

## Decided

- **Instructions live in the database** and are injected into the orchestrator's context, so changing
  them is an edit, not a deploy.
- **Randomness comes from code**, never from the model choosing "at random". The model either hand-picks
  or calls picker tools with parameters that match the shape of the command; it can do both.
- **Fast first song.** The first song starts at once; the rest is built while it plays. Not built: the
  only way to extend a playing queue is `InsertIntoPlaybackQueue`, which leaves the HomePod refusing every
  later new queue until it is restarted (README § The HomePods).
- **Within an artist: a weighted draw over the artist's catalog ranked by popularity**, odds shrinking
  gradually down the list (no cutoff): the top is likeliest, any song is possible. The strength of the
  tilt is a parameter.
- **No artificial repetition control.** The weighted randomness spreads plays; hearing a song again is
  fine.
- **Skips are the only penalty**, building up: one barely matters, about ten make a song very unlikely
  (`exp(-(skips/skip_scale)^2)`, `skip_scale` 5). Nothing is penalised for having been played, and a
  popular song is never penalised or banned: popularity is a moderate boost
  (`(1 + rank/rank_scale)^-rank_exponent`, 10 and 0.7: the top song is about 5x the 100th).
- **Favorites** are his Apple Music Favorite Songs only (not the Spotify playlists).
- **Queue length 50.** When it ends, Apple's autoplay taking over is fine.
- **A song asked for**: it plays first, its artist comes back about every fourth song (20%), and of the
  rest 70% is from his library and 30% is not, all weighted by similarity to that artist.
- **An artist asked for**: only that artist. **"X and stuff like it"**: half X.
- **Favorites count double.**
- **Live versions** only of songs he has in his library; a live recording of a song he does not know is
  left out (title or album marks it live). His own library songs are always eligible.
- **Representation**: an artist's weight in library draws is the square root of its song count, with
  favorites counted `favorite_multiplier` times.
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

- Requests by mood or genre ("something upbeat") have no mode yet.
- Similarity is artist to artist; Last.fm `track.getSimilar` could weigh by the requested song itself.

- How the artist is chosen, how strong each weight is, and how skips decay.
