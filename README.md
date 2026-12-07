# Cable TV for Nuvio

A Stremio-compatible addon that adds TV-style movie channels to Nuvio's home screen:
**Favorites** (from your Trakt list), **Action**, **Comedy**, **Thriller**, **Stars** (action movies
with Denzel Washington, Van Damme, Seagal, Tom Cruise, Liam Neeson, Vin Diesel, Jason Statham,
Will Smith, Jackie Chan, Nicolas Cage and Sylvester Stallone),
**Drama** (romance, romantic comedies and emotional family movies), **Animation** (classic family
animation from before 2010: Shrek, Ice Age, Toy Story, The Lion King...) and **Filma Shqiptarë**
(classic Albanian films that play from YouTube).

- Channels play movies back to back on a fixed schedule, like TV. Each daily build (just after
  midnight, Albania time) plans the schedule up to the end of tomorrow; times don't change once
  they're planned, unless you change the channel in `config.js` (see below).
- A **TV guide** (`guide.json`) lists every channel's schedule from the last 7 days to the end of
  tomorrow. The Nuvio Cable app uses it to tune into whatever is on, and for catch-up.
- Each channel's row on Nuvio's home screen shows today's movies in airing order, with their times.
- Only movies with **Albanian subtitles** are included: on OpenSubtitles; on OpenSubtitles.com's own
  API when an `OPENSUBTITLES_API_KEY` secret is set (the Nuvio Cable app downloads those itself); or on
  SubDL when a `SUBDL_API_KEY` secret is set (install a SubDL subtitle addon in Nuvio too).
- Action, Comedy, Thriller, Stars and Drama mix release years: 60% from 2010–2021, 25% from before
  2010 and 15% from 2022 on. No superhero or animated movies on them, no romantic comedies on
  Comedy (they're on Drama), and nothing rated R in the US on Comedy and Drama.
- Never on any channel: overly sexual movies (by TMDB keywords such as "sex comedy" or "erotic
  thriller"), the Mad Max series, and series and single movies you block (`exclude` in `config.js`:
  The Hunger Games, Tron, Planet of the Apes, The Hobbit, The Lord of the Rings, Ghostbusters,
  Tom Clancy films, the Matrix sequels and more).
- Hand-picked movies (`picks` in `config.js`) make up part of each day on Action (Spider-Man, Bond,
  Indiana Jones...), Stars (Mission: Impossible, Top Gun, Rush Hour, Rocky, Rambo...), Comedy (Jim
  Carrey, Adam Sandler, Robin Williams...) and Drama (Tom Hanks...). They skip the channel's genre and
  year filters, but still need Albanian subtitles and pass the exclusions and age ratings above.
- Movies aren't repeated on a channel for 14 days, or on two channels within 3 days of each other
  (if there are enough others); a channel short of movies repeats those shown longest ago first.
- A **Previously Shown** row lists everything from the last 30 days' lineups, newest first.
  Each movie says where and when it was on (e.g. "Shown on Action · 2 Dec"), and you can
  filter the row by channel in Nuvio's Discover/See All view. It starts filling the day after
  the first build.
- Playback uses your existing Nuvio plugins/addons. This addon only provides the lineups, except
  on YouTube channels (below).
- **Filma Shqiptarë** plays the films in a YouTube playlist (`config.js` has its link). Each build
  reads the playlist again, so films you add show up on the schedule within a day or two, and
  films taken down come off it. Details come from TMDB when the film is there, else from the
  video. These films aren't checked for subtitles: they're in Albanian. This addon serves their
  stream itself (the YouTube video), and the Nuvio Cable app plays it on the box.
  Many old films are uploaded far too dark: each build measures every film's brightness from
  YouTube's own frames (with ffmpeg), and the app brightens the dark ones while they play.

It runs for free on GitHub: a scheduled GitHub Action builds the lineups daily and publishes
them to GitHub Pages as static files, so there's no server to keep running.

## What you need

1. **TMDB API key**: free at <https://www.themoviedb.org/settings/api>.
2. **Trakt Client ID**: create an app at <https://trakt.tv/oauth/applications/new>
   (any name; use `urn:ietf:wg:oauth:2.0:oob` as the redirect URI). Your Trakt profile must be **public**.
3. Movies you favorite on Trakt (or put on your watchlist or a custom list) go to the Favorites channel.
4. **YouTube API key** (for Filma Shqiptarë; without it that channel is skipped): at
   <https://console.cloud.google.com/>, create a project, enable **YouTube Data API v3**, then
   **Credentials → Create credentials → API key**. Limit the key to that API. Reading the playlist
   uses a handful of the 10,000 free units a day.

## Deploy on GitHub

1. Create a new **public** GitHub repository and push this folder to it.
2. In the repo, go to **Settings → Secrets and variables → Actions**:
   - **Secrets** tab: add `TMDB_API_KEY`, `TRAKT_CLIENT_ID` and `YOUTUBE_API_KEY`.
   - **Variables** tab: add `TRAKT_USERNAME`. Optionally add `TRAKT_LIST`:
     `favorites` (default), `watchlist`, or the slug of a custom list (the last part of its URL).
3. **Settings → Pages → Source**: choose **GitHub Actions**.
4. **Actions** tab → **Update channels** → **Run workflow**.
5. When it finishes, add this URL in Nuvio (Settings → Addons):

   ```
   https://<your-github-username>.github.io/<repo-name>/manifest.json
   ```

6. In Nuvio, install the **OpenSubtitles** addon too and set Albanian as a subtitle language.
   That's what actually shows the subtitles while you watch.

> GitHub pauses scheduled workflows in repos with no activity for 60 days. If the lineups stop
> changing, GitHub will email you. Re-enable the workflow in the Actions tab.
>
> Past lineups are kept in the GitHub Actions cache. If the workflow doesn't run for over a week,
> GitHub may delete that cache, and the Previously Shown row starts over.

## Try it locally first (optional)

Requires Node 20+.

```sh
cp .env.example .env   # fill in your keys
npm run build          # builds the lineups into public/
npm run serve          # prints a URL to add in Nuvio (same Wi-Fi)
```

## Changing channels

Edit `config.js`. Each TMDB channel uses [discover filters](https://developer.themoviedb.org/reference/discover-movie),
for example a horror channel:

```js
{ id: 'horror', name: 'Horror', source: { type: 'tmdb', pages: 30,
  params: { with_genres: '27', sort_by: 'popularity.desc', 'vote_count.gte': 300 } } },
```

Genre ids: Action 28, Adventure 12, Animation 16, Comedy 35, Crime 80, Drama 18, Family 10751,
Fantasy 14, Horror 27, Romance 10749, Sci-Fi 878, Thriller 53, War 10752.

Albanian subtitles are rare (about 1 in 6 popular movies has them), so very narrow channels may
end up with fewer than 20 movies. Animation has about 55, so its movies come back every few days.

To show a movie or series more often on a channel, add its TMDB id to that channel's `picks.movies`
or `picks.collections`; `picks.share` is how much of each day they may fill.

To keep a movie or a whole series off every channel, add its TMDB id to `exclude.movies` or
`exclude.collections` (the number in its themoviedb.org address); for a kind of movie, add a TMDB
keyword id to `exclude.keywords`.

A YouTube channel takes playlists by id (the part after `list=` in the playlist's link):

```js
{ id: 'shqip', name: 'Cable · Filma Shqiptarë', source: { type: 'youtube',
  playlists: ['PLFvKP78VY67g'], minMinutes: 40, originalLanguage: 'sq', tmdb: {}, skip: [] } },
```

Videos shorter than `minMinutes`, age-restricted ones and ones blocked in `country` are left out,
and a film uploaded twice is shown once (the HD upload, if there is one). The build finds each film on
TMDB by its title. For a film it finds wrong or not at all, map the video id to the right TMDB id in
`tmdb` (or to `null` to use the video's own details), and put videos to leave out in `skip`.

When you change a channel, the next build (pushing to GitHub starts one) plans it again from the
next movie on, and takes movies that break its new rules out of the guide and Previously Shown,
past days included.

## Files

- `config.js`: channels and settings
- `src/build.js`: extends the schedules and builds `public/manifest.json`, `public/guide.json`,
  one catalog file per channel, and the YouTube films' details and streams
- `src/sources.js`: TMDB, Trakt, YouTube and subtitle lookups
- `src/serve.js`: local test server
- `.github/workflows/update-channels.yml`: daily build and deploy
