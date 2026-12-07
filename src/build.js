// Builds the addon as static files in public/:
//   public/manifest.json
//   public/guide.json                            TV guide: every channel's schedule with start/end times
//   public/catalog/movie/cabletv-<channel>.json  today's movies on a channel, in airing order
//   public/meta/movie/cabletv-yt-<video>.json    a YouTube film's details
//   public/stream/movie/cabletv-yt-<video>.json  a YouTube film's stream (its YouTube id)
// Run once a day (GitHub Actions does this) to extend the schedule.
//
// Each channel plays movies back to back, like TV. The schedule is kept in the
// cache between builds and every build extends it to the end of tomorrow, so
// times don't change once they are in the guide. Except: when a channel's
// settings in config.js change, it's planned again from the next movie on, and
// movies that break its rules come off the schedule (and the guide) entirely.

import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import config from '../config.js';
import {
  cachedCandidates, cinemetaCandidates, collectionParts, fitsRules, getImages, getMovie, hasSubtitles, isYoutubeId, tmdbCandidates,
  traktCandidates, videoBrightness, YOUTUBE_PREFIX, youtubeCandidates,
} from './sources.js';
import { addDays, dateIn, daysBetween, loadDotEnv, midnightIn, seededRandom, shuffle, todayIn } from './util.js';

loadDotEnv();

const OUT = 'public';
const CACHE_FILE = 'cache/state.json';
const BATCH = 5; // movies checked in parallel
const MINUTE = 60_000;

const cache = existsSync(CACHE_FILE)
  ? JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  : {};
cache.movies ??= {};
cache.subtitles ??= {};
cache.history ??= {}; // channel id -> date -> movie ids on that day (repeats and "Previously Shown")
cache.schedule ??= {}; // channel id -> [{ id, start, end }], times in epoch ms
cache.settings ??= {}; // channel id -> the settings its schedule was planned with

// Without a TMDB key, movie lists and details come from Cinemeta instead.
const useTmdb = Boolean(process.env.TMDB_API_KEY);

const now = Date.now();
const tz = config.timezone;
const today = todayIn(tz);
const { language, subtitleLanguages: languages } = config;

// Most movies don't have Albanian subtitles, so genre channels fetch more
// TMDB pages (up to this many rounds of 8 pages) until enough movies are found.
const MAX_ROUNDS = 4;
// Movies picked for one channel in one build, at most.
const MAX_PICKS = 60;

// Films darker than this are brightened by the app (CableBrightness.DARK_BELOW
// there); only used for the build log here. Normal video averages about 80-120.
const DARK_FILM_BELOW = 55;
const brightnessOf = (id) => {
  const videoId = isYoutubeId(id) ? cache.movies[id]?.youtube?.videoId : undefined;
  return videoId ? (cache.brightness?.[videoId] ?? undefined) : undefined;
};

const KEEP_DAYS = Math.max(config.avoidRepeatsDays, config.archive?.archiveDays ?? 0);
const PAGE_SIZE = 100; // archive catalog page size (Nuvio loads more with "skip")

const todayStart = midnightIn(tz, today);
const tomorrowStart = midnightIn(tz, addDays(today, 1));
const horizon = midnightIn(tz, addDays(today, 2)); // the schedule reaches the end of tomorrow
const guideFrom = midnightIn(tz, addDays(today, -(config.guideDays ?? 7)));

// "125 min", "2h 5min" or 125 -> minutes (0 if unknown).
function runtimeMinutes(runtime) {
  if (typeof runtime === 'number') return runtime;
  const text = String(runtime ?? '');
  const h = text.match(/(\d+)\s*h/i);
  const m = text.match(/(\d+)\s*m/i);
  if (h || m) return (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
  return Number.parseInt(text, 10) || 0;
}

// A movie's slot on the schedule: its runtime rounded up to `slotMinutes`.
function slotMinutes(movie) {
  const runtime = runtimeMinutes(movie?.runtime);
  const minutes = runtime >= 40 ? runtime : (config.defaultRuntimeMinutes ?? 110);
  const step = config.slotMinutes ?? 5;
  return Math.ceil(minutes / step) * step;
}

const clock = (ms) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
const shortName = (name) => name.replace(/^Cable\s*·\s*/, '');

// Kept off every channel (see config.exclude).
const exclude = config.exclude ?? {};

// The TMDB discover filters a channel's movies must pass: its own, `extra`
// (an era's dates), and the config's excluded keywords. Excluded collections
// and movies can't be filtered on TMDB; `fitsRules` checks those after.
function channelParams(channel, extra = {}) {
  const params = { ...channel.source.params, ...extra };
  const keywords = [params.without_keywords, ...(exclude.keywords ?? [])].filter(Boolean).join('|');
  if (keywords) params.without_keywords = keywords;
  return params;
}

const eraParams = (era) =>
  Object.fromEntries(
    Object.entries({ 'primary_release_date.gte': era.from, 'primary_release_date.lte': era.to }).filter(([, v]) => v),
  );

const sumMinutes = (picked) => picked.reduce((n, p) => n + slotMinutes(p.movie), 0);

// Each YouTube channel's films, read from its playlists once per build. Null
// when YouTube couldn't be reached (the films it listed last time are used).
const youtubeLists = {};
async function youtubeList(channel) {
  if (!(channel.id in youtubeLists)) {
    let ids = null;
    try {
      ids = await youtubeCandidates(channel.source, { language, country: config.country, cache });
      if (ids) (cache.youtubeLists ??= {})[channel.id] = ids;
    } catch (err) {
      console.warn(`  ${channel.name}: could not read the YouTube playlists (${err.message})`);
    }
    youtubeLists[channel.id] = ids;
  }
  return youtubeLists[channel.id];
}

// Picks movies for a channel until they fill `minutesNeeded` minutes. Its
// hand-picked movies (`picks`) come first, up to their share of the time. With
// `eras`, each era fills its share of the rest, and if one runs short of
// movies, movies from any year make up the rest. Returns [{ tmdbId, movie }]
// in a random order, or null if the channel can't be built.
async function planMovies(channel, minutesNeeded) {
  const taken = new Set();
  const picked = [];
  const picks = await pickIds(channel);
  if (picks.length) {
    const minutes = Math.ceil(minutesNeeded * (channel.source.picks.share ?? 0.25));
    const got = await pickMovies(channel, pickParams(channel), minutes, { taken, label: 'hand-picked', seed: 'picks', ids: picks });
    picked.push(...(got ?? []));
  }
  const rest = Math.max(0, minutesNeeded - sumMinutes(picked));

  const eras = channel.source.eras ?? [];
  if (!eras.length) {
    const got = await pickMovies(channel, channelParams(channel), rest, { taken });
    if (!got) return null;
    // A short list (a Trakt list of a few movies): with `fill: 'picks'`, the
    // other channels' hand-picked movies fill the rest of the time, instead of
    // the list's few movies going round all day.
    const short = rest - sumMinutes(got);
    if (channel.source.fill === 'picks' && short > 0) {
      const all = [...new Set((await Promise.all(config.channels.map(pickIds))).flat())];
      const more = await pickMovies(channel, pickParams(channel), short, { taken, label: 'hand-picked fill', seed: 'fill', ids: all });
      picked.push(...(more ?? []));
    }
    return picked.length ? shuffle([...picked, ...got], seededRandom(`${today}:${channel.id}:order`)) : got;
  }
  for (const [i, era] of eras.entries()) {
    const minutes = Math.ceil(rest * era.share);
    const got = await pickMovies(channel, channelParams(channel, eraParams(era)), minutes, { taken, label: era.name, seed: i });
    if (!got) return null;
    picked.push(...got);
  }
  const short = minutesNeeded - sumMinutes(picked);
  if (short > 0) {
    picked.push(...((await pickMovies(channel, channelParams(channel), short, { taken, label: 'any year', seed: 'fill' })) ?? []));
  }
  return shuffle(picked, seededRandom(`${today}:${channel.id}:order`));
}

// Picks movies passing `params` until they fill `minutesNeeded` minutes,
// leaving out (and adding to) `taken`. With `ids`, from those (hand-picked
// movies) instead of the channel's source. Returns [{ tmdbId, movie }], or
// null if the channel can't be built.
async function pickMovies(channel, params, minutesNeeded, { taken = new Set(), label, seed, ids: fixedIds } = {}) {
  const rand = seededRandom(`${today}:${channel.id}${seed === undefined ? '' : `:${seed}`}`);
  const type = fixedIds ? 'picks' : channel.source.type;
  // Trakt and YouTube channels, and hand-picked movies, get their whole list at once.
  const isList = type === 'trakt' || type === 'youtube' || type === 'picks';
  const source = { ...channel.source, params };
  const usedPages = new Set();

  const history = cache.history[channel.id] ?? {};

  // If TMDB, Trakt or YouTube is down, fall back (once) to cached movies: the
  // last known Trakt or YouTube list, or cached movies of the channel's
  // genres, plus everything this channel showed in the past.
  let usedFallback = false;
  async function nextCandidates() {
    if (fixedIds) return fixedIds;
    try {
      if (type === 'youtube') {
        if (!process.env.YOUTUBE_API_KEY) return null;
        const ids = await youtubeList(channel);
        if (!ids) throw new Error('YouTube unavailable');
        return ids;
      }
      if (type !== 'trakt') {
        return useTmdb
          ? await tmdbCandidates(source, { language, rand, used: usedPages })
          : await cinemetaCandidates(source, { rand, used: usedPages, cache });
      }
      const ids = await traktCandidates({ imdb: !useTmdb });
      if (ids) cache.traktList = ids;
      return ids;
    } catch (err) {
      if (usedFallback) return [];
      usedFallback = true;
      console.warn(`  ${channel.name}: could not get new candidates (${err.message}), using cached movies`);
      const pool =
        type === 'trakt' ? (cache.traktList ?? [])
        : type === 'youtube' ? (cache.youtubeLists?.[channel.id] ?? [])
        : cachedCandidates(params, exclude, cache);
      return [...new Set([...pool, ...Object.values(history).flat()])];
    }
  }

  // Movies on this channel recently, on another channel in the last few days, or
  // already planned for today and tomorrow anywhere, are only used if nothing
  // else fits.
  const lastShown = recentShows(channel.id);
  const recent = new Set(lastShown.keys());

  const picked = [];
  let pickedMinutes = 0;
  const full = () => pickedMinutes >= minutesNeeded || picked.length >= MAX_PICKS;
  const seen = new Set();
  const deferred = [];
  let checked = 0;

  async function check(ids) {
    for (let i = 0; i < ids.length && !full(); i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      const results = await Promise.all(
        batch.map(async (tmdbId) => {
          try {
            const movie = await getMovie(tmdbId, { language, cache });
            if (!movie || !fitsRules(cache.movies[tmdbId], params, exclude)) return null;
            // YouTube films aren't checked for subtitles: they're in their
            // playlist's language (Albanian on the Albanian films channel).
            if (type === 'youtube') return { tmdbId, movie };
            return (await hasSubtitles(movie.id, { languages, cache })) ? { tmdbId, movie } : null;
          } catch (err) {
            console.warn(`  could not check movie ${tmdbId}: ${err.message}`);
            return null;
          }
        }),
      );
      checked += batch.length;
      for (const r of results) {
        if (!r || full()) continue;
        picked.push(r);
        taken.add(r.tmdbId);
        pickedMinutes += slotMinutes(r.movie);
      }
    }
  }

  for (let round = 0; round < (isList ? 1 : MAX_ROUNDS) && !full(); round++) {
    const candidates = await nextCandidates();
    if (!candidates) {
      const needs = type === 'youtube' ? 'YOUTUBE_API_KEY' : 'TRAKT_CLIENT_ID / TRAKT_USERNAME';
      console.warn(`- ${channel.name}: skipped (${needs} not set)`);
      return null;
    }
    const fresh = shuffle(candidates.filter((id) => !seen.has(id) && !taken.has(id)), rand);
    if (!fresh.length) break;
    fresh.forEach((id) => seen.add(id));
    deferred.push(...fresh.filter((id) => recent.has(id)));
    await check(fresh.filter((id) => !recent.has(id)));
  }
  // Still short? Fall back to recently shown movies, those shown longest ago
  // first, so a short list goes round before anything repeats.
  const oldestFirst = (a, b) => (lastShown.get(a) ?? '').localeCompare(lastShown.get(b) ?? '');
  await check(deferred.filter((id) => !taken.has(id)).sort(oldestFirst));

  const name = label ? `${channel.name}, ${label}` : channel.name;
  console.log(`  ${name}: picked ${picked.length} movies (checked ${checked} of ${seen.size} candidates)`);
  return picked;
}

// When each movie was last on, or is planned to be: on [channelId] within
// avoidRepeatsDays, on every other channel within avoidRepeatsAcrossChannelsDays
// (so one movie isn't on two channels the same few days). Movie id -> date.
function recentShows(channelId) {
  const last = new Map();
  for (const [id, days] of Object.entries(cache.history)) {
    const window = id === channelId ? config.avoidRepeatsDays : (config.avoidRepeatsAcrossChannelsDays ?? 0);
    for (const [date, ids] of Object.entries(days)) {
      if (daysBetween(date, today) > window) continue;
      for (const movie of ids) if (!(last.get(movie) >= date)) last.set(movie, date);
    }
  }
  return last;
}

// A channel's hand-picked movies (TMDB ids): its `picks.movies`, and the
// released films of its `picks.collections`.
async function pickIds(channel) {
  const picks = channel.source.picks;
  if (!picks || !useTmdb) return [];
  const ids = [...(picks.movies ?? [])];
  for (const id of picks.collections ?? []) ids.push(...(await collectionParts(id, { cache })));
  return [...new Set(ids)];
}

// What hand-picked movies must pass: everything in `exclude`, no animation,
// and the channel's age rating (Comedy, Drama). Not the channel's genres,
// years or other filters: they were picked by name.
function pickParams(channel) {
  const { certification, certification_country } = channel.source.params ?? {};
  const params = { without_genres: '16' };
  if (exclude.keywords?.length) params.without_keywords = exclude.keywords.join('|');
  if (certification) Object.assign(params, { certification, certification_country });
  return params;
}

// Rule checks need each movie's facts (genres, keywords, collection) from
// TMDB. Movies cached before facts were kept are fetched again, and so are
// movies from Cinemeta (keyed by IMDb id); if that fails, the checks use
// what the cached details say.
async function loadFacts(ids) {
  const missing = [...new Set(ids)].filter(
    (id) => cache.movies[id]?.movie && !cache.movies[id].facts && /^(tt)?\d+$/.test(id),
  );
  for (let i = 0; i < missing.length; i += BATCH * 2) {
    await Promise.all(missing.slice(i, i + BATCH * 2).map((id) => getMovie(id, { language, cache }).catch(() => null)));
  }
}

// Extends a channel's schedule to the end of tomorrow. Returns the schedule,
// or null if the channel can't be built.
async function scheduleChannel(channel) {
  const history = cache.history[channel.id] ?? {};
  if (!cache.schedule[channel.id]) {
    // First build with a schedule: the old daily lineup for today was never
    // on air as listed, so it shouldn't count as shown.
    for (const date of Object.keys(history)) if (daysBetween(date, today) <= 0) delete history[date];
  }
  const planned = (cache.schedule[channel.id] ?? []).filter((p) => p.end > guideFrom);
  // A YouTube channel's playlists are read first, so films no longer in them
  // come off the schedule.
  if (channel.source.type === 'youtube' && process.env.YOUTUBE_API_KEY) await youtubeList(channel);
  const schedule = await applyRules(channel, planned, history);

  // Continue where the schedule ends. After a long break without builds,
  // start again at today's midnight.
  let cursor = Math.max(schedule.at(-1)?.end ?? todayStart, todayStart);
  const minutesNeeded = Math.ceil((horizon - cursor) / MINUTE);
  let added = 0;
  if (minutesNeeded > 0) {
    const picked = await planMovies(channel, minutesNeeded);
    if (!picked) return null;
    // Too few movies for the time to fill (e.g. a short Trakt list)? They repeat.
    for (let i = 0; picked.length && cursor < horizon; i++) {
      const { tmdbId, movie } = picked[i % picked.length];
      const end = cursor + slotMinutes(movie) * MINUTE;
      schedule.push({ id: tmdbId, start: cursor, end });
      const day = (history[dateIn(tz, cursor)] ??= []);
      if (!day.includes(tmdbId)) day.push(tmdbId);
      cursor = end;
      added++;
    }
  }

  // Drop history too old to matter (future dates stay).
  cache.history[channel.id] = Object.fromEntries(
    Object.entries(history).filter(([date]) => daysBetween(date, today) <= KEEP_DAYS),
  );
  cache.schedule[channel.id] = schedule;

  const onToday = schedule.filter((p) => p.start < tomorrowStart && p.end > todayStart).length;
  const until = schedule.length ? `${dateIn(tz, schedule.at(-1).end)} ${clock(schedule.at(-1).end)}` : 'nothing';
  console.log(`- ${channel.name}: ${added} new on the schedule, ${onToday} today, planned until ${until}`);
  return schedule;
}

// Checks a channel's planned schedule against its current rules, and keeps
// `history` (edited in place) in step. Returns the schedule to extend:
// - movies that break the rules come off, past ones too (leaving a gap in
//   the catch-up guide), and the schedule is planned again from the first
//   one that is on air or still to come;
// - if the channel's settings changed since it was planned, it's planned
//   again from the next movie, so the changes show up right away;
// - on a YouTube channel, films no longer in its playlists (or that can't
//   play any more) come off like rule breakers, when the playlists could be read.
async function applyRules(channel, planned, history) {
  const params = channelParams(channel);
  const listed = channel.source.type === 'youtube' && youtubeLists[channel.id];
  const available = listed ? new Set(listed) : null;
  // Hand-picked movies pass with the picks' own rules (see pickParams).
  const picks = new Set(await pickIds(channel));
  const pickRules = pickParams(channel);
  const fits = (id) =>
    fitsRules(cache.movies[id], params, exclude) || (picks.has(id) && fitsRules(cache.movies[id], pickRules, exclude));
  const ok = (id) => fits(id) && (!available || available.has(id));
  await loadFacts([...planned.map((p) => p.id), ...Object.values(history).flat()]);

  const settings = JSON.stringify({ source: channel.source, exclude });
  // (Schedules from before settings were kept count as changed.)
  const changed = cache.settings[channel.id] !== settings;
  cache.settings[channel.id] = settings;

  let cut = changed ? planned.findIndex((p) => p.start > now) : -1;
  const broken = planned.findIndex((p) => p.end > now && !ok(p.id));
  if (broken >= 0 && (cut < 0 || broken < cut)) cut = broken;
  if (cut < 0) cut = planned.length;
  const schedule = planned.slice(0, cut).filter((p) => ok(p.id));

  // History follows: rule breakers come off every day, and from the first
  // day planned again it lists what's still on the schedule.
  const replanFrom = planned[cut] && dateIn(tz, planned[cut].start);
  for (const [date, ids] of Object.entries(history)) {
    history[date] =
      replanFrom && date >= replanFrom
        ? [...new Set(schedule.filter((p) => dateIn(tz, p.start) === date).map((p) => p.id))]
        : ids.filter(ok);
  }

  const gone = planned.slice(0, cut).length - schedule.length;
  const replanned = planned.length - cut;
  if (gone || replanned) {
    const why =
      changed && cut !== broken ? 'settings changed'
      : available ? 'rules changed or films gone from YouTube'
      : 'rules changed';
    console.log(`  ${channel.name}: ${why}; ${gone} past movies dropped, ${replanned} planned again`);
  }
  return schedule;
}

console.log(`Building schedules for ${today}${useTmdb ? '' : ' (no TMDB_API_KEY: using Cinemeta)'}`);
const subtitleSources = [
  'OpenSubtitles',
  process.env.OPENSUBTITLES_API_KEY && 'OpenSubtitles.com',
  process.env.SUBDL_API_KEY && 'SubDL',
].filter(Boolean);
console.log(`Subtitles checked on ${subtitleSources.join(', ')}`);
const lineups = [];
for (const channel of config.channels) {
  const schedule = await scheduleChannel(channel);
  if (schedule) lineups.push({ channel, schedule });
}

// Nothing on air from now on (e.g. TMDB down and no cache yet)? Fail without
// touching public/, so the previous deployment stays up.
if (!lineups.some((l) => l.schedule.some((p) => p.end > now))) {
  console.error('Every channel came out empty; keeping the previous build.');
  process.exit(1);
}

const catalogs = [];
rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/catalog/movie`, { recursive: true });

// Today's movies on each channel, in airing order, for Nuvio's home rows.
for (const { channel, schedule } of lineups) {
  const id = `cabletv-${channel.id}`;
  const metas = schedule
    .filter((p) => p.start < tomorrowStart && p.end > todayStart)
    .map((p) => {
      const movie = cache.movies[p.id]?.movie;
      if (!movie) return null;
      const slot = `${shortName(channel.name)} · ${clock(p.start)}–${clock(p.end)}`;
      return { ...movie, description: [slot, movie.description].filter(Boolean).join('\n\n') };
    })
    .filter(Boolean);
  catalogs.push({ type: 'movie', id, name: channel.name });
  writeFileSync(`${OUT}/catalog/movie/${id}.json`, JSON.stringify({ metas }));
}

const archive = buildArchive();
if (archive) catalogs.push(archive);

await loadGuideImages();
await measureYoutubeFilms();
writeGuide();
const youtubeFilms = writeYoutubeFiles();

// YouTube films: Nuvio asks this addon for their details and stream (see the
// manifest's idPrefixes), here as static files: every film in a playlist now,
// on a schedule, or in the history. Returns how many there are.
function writeYoutubeFiles() {
  const ids = [
    ...new Set([
      ...Object.values(youtubeLists).flatMap((list) => list ?? []),
      ...lineups.flatMap(({ schedule }) => schedule.map((p) => p.id)),
      ...Object.values(cache.history).flatMap((days) => Object.values(days).flat()),
    ]),
  ].filter((id) => isYoutubeId(id) && cache.movies[id]?.movie);
  if (!ids.length) return 0;
  mkdirSync(`${OUT}/meta/movie`, { recursive: true });
  mkdirSync(`${OUT}/stream/movie`, { recursive: true });
  for (const id of ids) {
    const { movie, youtube } = cache.movies[id];
    writeFileSync(`${OUT}/meta/movie/${id}.json`, JSON.stringify({ meta: movie }));
    const stream = { name: 'YouTube', title: movie.name, ytId: youtube.videoId };
    writeFileSync(`${OUT}/stream/movie/${id}.json`, JSON.stringify({ streams: [stream] }));
  }
  console.log(`- YouTube: details and streams for ${ids.length} films`);
  return ids.length;
}

// Title logos and extra backdrops for the guide's movies (TMDB only). The app
// uses them while a channel loads; without them it still works.
async function loadGuideImages() {
  if (!useTmdb) return;
  const keys = [...new Set(lineups.flatMap(({ schedule }) => schedule.filter((p) => p.end > guideFrom).map((p) => p.id)))];
  let failed = 0;
  for (let i = 0; i < keys.length; i += BATCH) {
    await Promise.all(
      keys.slice(i, i + BATCH).map((key) =>
        getImages(key, cache.movies[key]?.movie, { cache }).catch(() => failed++),
      ),
    );
  }
  const withLogo = keys.filter((key) => cache.images?.[key]?.logo).length;
  console.log(`- Guide images: ${keys.length} movies, ${withLogo} with a title logo${failed ? `, ${failed} failed` : ''}`);
}

// How bright the guide's YouTube films are (see videoBrightness): the app
// brightens the dark ones. Each film is measured once.
async function measureYoutubeFilms() {
  const ids = [...new Set(lineups.flatMap(({ schedule }) => schedule.filter((p) => p.end > guideFrom).map((p) => p.id)))]
    .filter((id) => isYoutubeId(id) && cache.movies[id]?.youtube?.videoId);
  if (!ids.length) return;
  const values = [];
  for (const id of ids) {
    const value = await videoBrightness(cache.movies[id].youtube.videoId, { cache });
    if (value != null) values.push(value);
  }
  const dark = values.filter((v) => v < DARK_FILM_BELOW).length;
  console.log(`- YouTube brightness: ${values.length} of ${ids.length} films measured, ${dark} dark`);
}

// The TV guide the Nuvio Cable app reads: every channel's schedule from
// `guideDays` ago to the end of tomorrow, with the movie details it shows.
function writeGuide() {
  const entry = (p) => {
    const m = cache.movies[p.id]?.movie;
    if (!m) return null;
    const images = cache.images?.[p.id];
    return {
      id: m.id,
      name: m.name,
      poster: m.poster,
      background: m.background,
      description: m.description,
      releaseInfo: m.releaseInfo,
      imdbRating: m.imdbRating,
      genres: m.genres,
      runtime: runtimeMinutes(m.runtime) || undefined,
      // Optional: title logo (PNG, w500) and up to 5 more backdrops (w1280).
      logo: images?.logo || undefined,
      backdrops: images?.backdrops?.length ? images.backdrops : undefined,
      // Optional, YouTube films only: the average luma (0-255) of YouTube's frames
      // from the video. The app brightens films darker than DARK_FILM_BELOW.
      brightness: brightnessOf(p.id),
      start: p.start,
      end: p.end,
    };
  };
  const guide = {
    version: 1,
    generated: now,
    timezone: tz,
    channels: lineups.map(({ channel, schedule }) => ({
      id: channel.id,
      name: shortName(channel.name),
      programs: schedule.filter((p) => p.end > guideFrom).map(entry).filter(Boolean),
    })),
  };
  writeFileSync(`${OUT}/guide.json`, JSON.stringify(guide));
  const programs = guide.channels.reduce((n, c) => n + c.programs.length, 0);
  console.log(`- TV guide: ${guide.channels.length} channels, ${programs} programs`);
}

// Movies from past days (not today's), newest first, each listed
// once. Written as static files for every channel filter and page:
//   cabletv-archive.json, cabletv-archive/skip=100.json,
//   cabletv-archive/genre=Action.json, cabletv-archive/genre=Action&skip=100.json
function buildArchive() {
  const { name, archiveDays } = config.archive ?? {};
  if (!archiveDays) return null;

  const formatDate = (date) =>
    new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

  const entries = [];
  config.channels.forEach((channel, order) => {
    for (const [date, ids] of Object.entries(cache.history[channel.id] ?? {})) {
      const age = daysBetween(date, today);
      if (age <= 0 || age > archiveDays) continue;
      ids.forEach((tmdbId, position) => {
        const movie = cache.movies[tmdbId]?.movie;
        if (movie) entries.push({ movie, date, channel: channel.name, order, position });
      });
    }
  });
  entries.sort((a, b) => b.date.localeCompare(a.date) || a.order - b.order || a.position - b.position);
  if (!entries.length) {
    console.log(`- ${name}: empty (fills up from tomorrow)`);
    return null;
  }

  const toMeta = (e) => ({
    ...e.movie,
    description: [`Shown on ${e.channel} · ${formatDate(e.date)}`, e.movie.description].filter(Boolean).join('\n\n'),
  });
  const unique = (list) => {
    const seen = new Set();
    return list.filter((e) => !seen.has(e.movie.id) && seen.add(e.movie.id));
  };

  const id = 'cabletv-archive';
  const dir = `${OUT}/catalog/movie/${id}`;
  mkdirSync(dir, { recursive: true });
  const writePages = (list, genre) => {
    const metas = unique(list).map(toMeta);
    for (let skip = 0; skip === 0 || skip < metas.length; skip += PAGE_SIZE) {
      const page = JSON.stringify({ metas: metas.slice(skip, skip + PAGE_SIZE) });
      const extra = [genre && `genre=${genre}`, skip && `skip=${skip}`].filter(Boolean).join('&');
      writeFileSync(extra ? `${dir}/${extra}.json` : `${dir}.json`, page);
    }
    return metas.length;
  };

  const total = writePages(entries);
  const channelNames = [...new Set(entries.map((e) => e.channel))];
  for (const channel of channelNames) writePages(entries.filter((e) => e.channel === channel), channel);

  console.log(`- ${name}: ${total} movies from the last ${archiveDays} days`);
  return {
    type: 'movie',
    id,
    name,
    extra: [{ name: 'genre', options: channelNames, isRequired: false }, { name: 'skip' }],
    extraSupported: ['genre', 'skip'],
  };
}

const manifest = {
  ...config.addon,
  resources: [
    'catalog',
    // Details and streams of the YouTube films (see writeYoutubeFiles).
    ...(youtubeFilms ? ['meta', 'stream'].map((name) => ({ name, types: ['movie'], idPrefixes: [YOUTUBE_PREFIX] })) : []),
  ],
  types: ['movie'],
  catalogs,
};
writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2));
writeFileSync(
  `${OUT}/index.html`,
  `<!doctype html><meta charset="utf-8"><title>${config.addon.name}</title>` +
    `<p>${config.addon.name} addon. Add <code>manifest.json</code> from this address in Nuvio. ` +
    `TV guide: <code>guide.json</code>. Last updated ${today}.</p>`,
);

mkdirSync('cache', { recursive: true });
writeFileSync(CACHE_FILE, JSON.stringify(cache));
console.log(`Done. ${catalogs.length} catalogs written to ${OUT}/`);
