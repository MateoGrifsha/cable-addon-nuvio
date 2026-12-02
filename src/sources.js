import { fetchJson } from './util.js';

const DAY = 86_400_000;
const IMG = 'https://image.tmdb.org/t/p';

// ---------- TMDB ----------

function tmdbRequest(path, params = {}) {
  const key = process.env.TMDB_API_KEY;
  if (!key) throw new Error('TMDB_API_KEY is not set');
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  // Accept either the short v3 API key or the long "API Read Access Token".
  const headers = { accept: 'application/json' };
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  return fetchJson(url.toString(), { headers }).then((r) => r.data);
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

  const m = await tmdbRequest(`/movie/${tmdbId}`, { language, append_to_response: 'external_ids' });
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

  const { data } = await fetchJson(`https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`);
  const has = (data.subtitles || []).some((s) => languages.includes(s.lang));
  cache.subtitles[key] = { checked: Date.now(), has };
  return has;
}
