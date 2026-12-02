import { fetchJson } from './util.js';

const DAY = 86_400_000;
const IMG = 'https://image.tmdb.org/t/p';

// ---------- TMDB ----------

// Set once TMDB looks down (network error, timeout, 5xx, rate limit after
// retries). From then on requests fail immediately and callers use cached
// data, instead of every request waiting through its own retries.
let tmdbDown = null;

// Whether an error means the service is unavailable, rather than a bad request.
const isOutage = (err) => !err.status || err.status === 429 || err.status >= 500;

async function tmdbRequest(path, params = {}) {
  if (tmdbDown) throw new Error(`TMDB unavailable (${tmdbDown})`);
  const key = process.env.TMDB_API_KEY;
  if (!key) throw new Error('TMDB_API_KEY is not set');
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  // Accept either the short v3 API key or the long "API Read Access Token".
  const headers = { accept: 'application/json' };
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  try {
    return (await fetchJson(url.toString(), { headers })).data;
  } catch (err) {
    if (isOutage(err) && !tmdbDown) {
      tmdbDown = err.message;
      console.warn(`  TMDB looks down, using cached data for the rest of this build: ${err.message}`);
    }
    throw err;
  }
}

// TMDB movie genre ids -> names (names match the cached movies' `genres`).
const GENRES = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary',
  18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History', 27: 'Horror', 10402: 'Music',
  9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction', 10770: 'TV Movie', 53: 'Thriller',
  10752: 'War', 37: 'Western',
};

// Fallback candidates for a discover-based channel when TMDB is down: cached
// movies matching the channel's `with_genres` ("28,12" = all of, "28|12" =
// any of). Only works for English genre names (config.language 'en-*').
export function cachedCandidates(source, cache) {
  const spec = String(source.params?.with_genres ?? '');
  const any = spec.includes('|');
  const wanted = spec.split(/[,|]/).filter(Boolean).map((id) => GENRES[id]).filter(Boolean);
  return Object.entries(cache.movies)
    .filter(([, hit]) => {
      if (!hit.movie) return false;
      if (!wanted.length) return true;
      const genres = hit.movie.genres ?? [];
      return any ? wanted.some((g) => genres.includes(g)) : wanted.every((g) => genres.includes(g));
    })
    .map(([id]) => Number(id));
}

// Candidate TMDB ids for a discover-based channel: `count` random pages from
// the top `source.pages` pages of results, skipping pages in `used`.
export async function tmdbCandidates(source, { language, rand, used, count = 8 }) {
  const pages = [];
  const remaining = Array.from({ length: source.pages }, (_, i) => i + 1).filter((p) => !used.has(p));
  while (pages.length < count && remaining.length) {
    pages.push(...remaining.splice(Math.floor(rand() * remaining.length), 1));
  }
  pages.forEach((p) => used.add(p));

  const results = await Promise.all(
    pages.map((page) =>
      tmdbRequest('/discover/movie', { include_adult: 'false', language, ...source.params, page }),
    ),
  );
  return [...new Set(results.flatMap((r) => r.results.map((m) => m.id)))];
}

// Full movie details (poster, IMDb id, ...), cached for 30 days.
export async function getMovie(tmdbId, { language, cache }) {
  const hit = cache.movies[tmdbId];
  if (hit && Date.now() - hit.fetched < 30 * DAY) return hit.movie;

  let m;
  try {
    m = await tmdbRequest(`/movie/${tmdbId}`, { language, append_to_response: 'external_ids' });
  } catch (err) {
    if (hit) return hit.movie; // stale beats nothing
    throw err;
  }
  const imdbId = m.imdb_id || m.external_ids?.imdb_id || null;
  const movie = imdbId && {
    id: imdbId,
    type: 'movie',
    name: m.title,
    poster: m.poster_path ? `${IMG}/w500${m.poster_path}` : undefined,
    background: m.backdrop_path ? `${IMG}/original${m.backdrop_path}` : undefined,
    description: m.overview || undefined,
    releaseInfo: m.release_date?.slice(0, 4) || undefined,
    imdbRating: m.vote_average ? m.vote_average.toFixed(1) : undefined,
    genres: m.genres?.map((g) => g.name),
    runtime: m.runtime ? `${m.runtime} min` : undefined,
  };
  cache.movies[tmdbId] = { fetched: Date.now(), movie: movie || null };
  return movie || null;
}

// ---------- Trakt ----------

// TMDB ids from a public Trakt list. TRAKT_LIST can be "favorites",
// "watchlist", or the slug of a custom list (from its URL).
export async function traktCandidates() {
  const clientId = process.env.TRAKT_CLIENT_ID;
  const user = process.env.TRAKT_USERNAME;
  const list = process.env.TRAKT_LIST || 'favorites';
  if (!clientId || !user) return null;

  const path =
    list === 'favorites' ? `/users/${user}/favorites/movies`
    : list === 'watchlist' ? `/users/${user}/watchlist/movies`
    : `/users/${user}/lists/${list}/items/movies`;

  const headers = { 'content-type': 'application/json', 'trakt-api-version': '2', 'trakt-api-key': clientId };
  const ids = [];
  for (let page = 1; ; page++) {
    const { data, headers: h } = await fetchJson(`https://api.trakt.tv${path}?page=${page}&limit=100`, { headers });
    for (const item of data) if (item.movie?.ids?.tmdb) ids.push(item.movie.ids.tmdb);
    const pageCount = Number(h.get('x-pagination-page-count') || 1);
    if (page >= pageCount) break;
  }
  return ids;
}

// ---------- Subtitles ----------

// Whether OpenSubtitles (via the same Stremio addon Nuvio uses) has
// subtitles in one of `languages`. Positive results are cached for 60 days,
// negative ones for 14 (subtitles get added over time).
export async function hasSubtitles(imdbId, { languages, cache }) {
  const key = `${imdbId}:${languages.join(',')}`;
  const hit = cache.subtitles[key];
  if (hit && Date.now() - hit.checked < (hit.has ? 60 : 14) * DAY) return hit.has;

  let data;
  try {
    ({ data } = await fetchJson(`https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`));
  } catch (err) {
    if (hit) return hit.has; // stale beats nothing
    throw err;
  }
  const has = (data.subtitles || []).some((s) => languages.includes(s.lang));
  cache.subtitles[key] = { checked: Date.now(), has };
  return has;
}
