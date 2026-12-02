// Builds the addon as static files in public/:
//   public/manifest.json
//   public/catalog/movie/cabletv-<channel>.json
// Run once a day (GitHub Actions does this) to get new lineups.

import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import config from '../config.js';
import { cachedCandidates, cinemetaCandidates, getMovie, hasSubtitles, tmdbCandidates, traktCandidates } from './sources.js';
import { daysBetween, loadDotEnv, seededRandom, shuffle, todayIn } from './util.js';

loadDotEnv();

const OUT = 'public';
const CACHE_FILE = 'cache/state.json';
const BATCH = 5; // movies checked in parallel

const cache = existsSync(CACHE_FILE)
  ? JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  : {};
cache.movies ??= {};
cache.subtitles ??= {};
cache.history ??= {};

// Without a TMDB key, movie lists and details come from Cinemeta instead.
const useTmdb = Boolean(process.env.TMDB_API_KEY);

const today = todayIn(config.timezone);
const { language, subtitleLanguages: languages, moviesPerChannel } = config;

// Most movies don't have Albanian subtitles, so genre channels fetch more
// TMDB pages (up to this many rounds of 8 pages) until the lineup is full.
const MAX_ROUNDS = 4;

const KEEP_DAYS = Math.max(config.avoidRepeatsDays, config.archive?.archiveDays ?? 0);
const PAGE_SIZE = 100; // archive catalog page size (Nuvio loads more with "skip")

async function buildChannel(channel) {
  const rand = seededRandom(`${today}:${channel.id}`);
  const isTrakt = channel.source.type === 'trakt';
  const usedPages = new Set();

  const history = cache.history[channel.id] ?? {};

  // If TMDB or Trakt is down, fall back (once) to cached movies: the last
  // known Trakt list, or cached movies of the channel's genres, plus
  // everything this channel showed in the past.
  let usedFallback = false;
  async function nextCandidates() {
    try {
      if (!isTrakt) {
        return useTmdb
          ? await tmdbCandidates(channel.source, { language, rand, used: usedPages })
          : await cinemetaCandidates(channel.source, { rand, used: usedPages, cache });
      }
      const ids = await traktCandidates({ imdb: !useTmdb });
      if (ids) cache.traktList = ids;
      return ids;
    } catch (err) {
      if (usedFallback) return [];
      usedFallback = true;
      console.warn(`  ${channel.name}: could not get new candidates (${err.message}), using cached movies`);
      const pool = isTrakt ? (cache.traktList ?? []) : cachedCandidates(channel.source, cache);
      return [...new Set([...pool, ...Object.values(history).flat()])];
    }
  }

  // Movies shown on this channel recently are only used if nothing else fits.
  const recent = new Set(
    Object.entries(history)
      .filter(([date]) => date !== today && daysBetween(date, today) <= config.avoidRepeatsDays)
      .flatMap(([, ids]) => ids),
  );

  const picked = [];
  const seen = new Set();
  const deferred = [];
  let checked = 0;

  async function check(ids) {
    for (let i = 0; i < ids.length && picked.length < moviesPerChannel; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      const results = await Promise.all(
        batch.map(async (tmdbId) => {
          try {
            const movie = await getMovie(tmdbId, { language, cache });
            if (!movie) return null;
            return (await hasSubtitles(movie.id, { languages, cache })) ? { tmdbId, movie } : null;
          } catch (err) {
            console.warn(`  could not check movie ${tmdbId}: ${err.message}`);
            return null;
          }
        }),
      );
      checked += batch.length;
      for (const r of results) if (r && picked.length < moviesPerChannel) picked.push(r);
    }
  }

  for (let round = 0; round < (isTrakt ? 1 : MAX_ROUNDS) && picked.length < moviesPerChannel; round++) {
    const candidates = await nextCandidates();
    if (!candidates) {
      console.warn(`- ${channel.name}: skipped (TRAKT_CLIENT_ID / TRAKT_USERNAME not set)`);
      return null;
    }
    const fresh = shuffle(candidates.filter((id) => !seen.has(id)), rand);
    if (!fresh.length) break;
    fresh.forEach((id) => seen.add(id));
    deferred.push(...fresh.filter((id) => recent.has(id)));
    await check(fresh.filter((id) => !recent.has(id)));
  }
  // Still short? Fall back to recently shown movies.
  await check(deferred);

  // Remember today's lineup, drop entries too old to matter.
  cache.history[channel.id] = Object.fromEntries(
    Object.entries(history).filter(([date]) => daysBetween(date, today) <= KEEP_DAYS),
  );
  cache.history[channel.id][today] = picked.map((p) => p.tmdbId);

  console.log(`- ${channel.name}: ${picked.length} movies (checked ${checked} of ${seen.size} candidates)`);
  return picked.map((p) => p.movie);
}

console.log(`Building lineups for ${today}${useTmdb ? '' : ' (no TMDB_API_KEY: using Cinemeta)'}`);
const lineups = [];
for (const channel of config.channels) {
  const metas = await buildChannel(channel);
  if (metas) lineups.push({ channel, metas });
}

// Nothing at all (e.g. TMDB down and no cache yet)? Fail without touching
// public/, so the previous deployment stays up.
if (!lineups.some((l) => l.metas.length)) {
  console.error('Every channel came out empty; keeping the previous build.');
  process.exit(1);
}

const catalogs = [];
rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/catalog/movie`, { recursive: true });

for (const { channel, metas } of lineups) {
  const id = `cabletv-${channel.id}`;
  catalogs.push({ type: 'movie', id, name: channel.name });
  writeFileSync(`${OUT}/catalog/movie/${id}.json`, JSON.stringify({ metas }));
}

const archive = buildArchive();
if (archive) catalogs.push(archive);

// Movies from past days' lineups (not today's), newest first, each listed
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
  resources: ['catalog'],
  types: ['movie'],
  catalogs,
};
writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 2));
writeFileSync(
  `${OUT}/index.html`,
  `<!doctype html><meta charset="utf-8"><title>${config.addon.name}</title>` +
    `<p>${config.addon.name} addon. Add <code>manifest.json</code> from this address in Nuvio. Last updated ${today}.</p>`,
);

mkdirSync('cache', { recursive: true });
writeFileSync(CACHE_FILE, JSON.stringify(cache));
console.log(`Done. ${catalogs.length} channels written to ${OUT}/`);
