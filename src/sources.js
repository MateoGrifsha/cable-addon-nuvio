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
const GENRE_IDS = Object.fromEntries(Object.entries(GENRES).map(([id, name]) => [name, Number(id)]));

// "28,12" or "28|12" -> [28, 12].
const idList = (value) => String(value ?? '').split(/[,|]/).filter(Boolean).map(Number);

// What a cache entry from before facts were kept (or from Cinemeta) tells:
// genres by English name (config.language 'en-*') and the release year.
function factsFromMeta(movie) {
  const year = String(movie.releaseInfo ?? '').match(/\d{4}/)?.[0];
  return {
    genres: (movie.genres ?? []).map((g) => GENRE_IDS[g === 'Sci-Fi' ? 'Science Fiction' : g]).filter(Boolean),
    released: year ? `${year}-07-01` : null,
  };
}

// Whether a cached movie passes a channel's TMDB discover filters and the
// config's exclusions. Every build checks the whole schedule again, so movies
// planned before a rule was added come off it. Filters the cache can't check
// (with_cast, vote counts) count as passed, and so do unknown facts.
export function fitsRules(hit, params = {}, exclude = {}) {
  if (!hit?.movie) return false;
  const facts = hit.facts ?? factsFromMeta(hit.movie);
  const genres = facts.genres ?? [];

  if (facts.id && exclude.movies?.includes(facts.id)) return false;
  if (facts.collection && exclude.collections?.includes(facts.collection)) return false;
  // "28,12" = all of them, "28|12" = any of them.
  const wanted = idList(params.with_genres);
  if (wanted.length) {
    const any = String(params.with_genres).includes('|');
    if (!(any ? wanted.some((g) => genres.includes(g)) : wanted.every((g) => genres.includes(g)))) return false;
  }
  if (idList(params.without_genres).some((g) => genres.includes(g))) return false;
  if (facts.keywords && idList(params.without_keywords).some((k) => facts.keywords.includes(k))) return false;
  if (facts.released) {
    const { 'primary_release_date.gte': from, 'primary_release_date.lte': to } = params;
    if ((from && facts.released < from) || (to && facts.released > to)) return false;
  }
  if (facts.language && params.with_original_language) {
    if (!String(params.with_original_language).split(/[,|]/).includes(facts.language)) return false;
  }
  if (facts.runtime && facts.runtime < Number(params['with_runtime.gte'] ?? 0)) return false;
  // Age ratings ("G|PG|PG-13") in `certification_country`: like on TMDB, a
  // movie without a rating there doesn't pass.
  if (params.certification && facts.certifications) {
    const allowed = String(params.certification).split('|');
    const rated = facts.certifications[params.certification_country] ?? [];
    if (!rated.some((c) => allowed.includes(c))) return false;
  }
  return true;
}

// Fallback candidates for a discover-based channel when TMDB is down: cached
// movies that pass the channel's filters.
export function cachedCandidates(params, exclude, cache) {
  return Object.entries(cache.movies)
    .filter(([, hit]) => fitsRules(hit, params, exclude))
    .map(([id]) => (/^\d+$/.test(id) ? Number(id) : id));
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
  // Narrow filters have fewer pages than `source.pages`: don't ask for the rest.
  const lastPage = Math.min(...results.map((r) => r.total_pages ?? Infinity));
  for (let p = lastPage + 1; p <= source.pages; p++) used.add(p);
  return [...new Set(results.flatMap((r) => r.results.map((m) => m.id)))];
}

// Full movie details (poster, IMDb id, ...), cached for 30 days, with the
// facts `fitsRules` checks (genres, keywords, collection, ...).
export async function getMovie(tmdbId, { language, cache }) {
  const hit = cache.movies[tmdbId];
  const isImdb = String(tmdbId).startsWith('tt');
  const fresh = hit && Date.now() - hit.fetched < 30 * DAY;
  if (isImdb) {
    const movie = fresh ? hit.movie : await cinemetaMovie(tmdbId, { cache });
    // Movies from Cinemeta (keyed by IMDb id) get their facts from TMDB when
    // there's a key, so the channel rules can check them like the others.
    const entry = cache.movies[tmdbId];
    if (movie && entry && !entry.facts && process.env.TMDB_API_KEY) await addTmdbFacts(tmdbId, entry, { language, cache });
    return movie;
  }
  // Entries cached before facts were kept are fetched again.
  if (fresh && (hit.facts || !hit.movie)) return hit.movie;

  let m;
  try {
    m = await tmdbRequest(`/movie/${tmdbId}`, { language, append_to_response: 'external_ids,keywords,release_dates' });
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
  const facts = {
    id: m.id,
    genres: (m.genres ?? []).map((g) => g.id),
    keywords: (m.keywords?.keywords ?? []).map((k) => k.id),
    collection: m.belongs_to_collection?.id ?? null,
    released: m.release_date || null,
    language: m.original_language || null,
    runtime: m.runtime || null,
    // Country -> its age ratings for the movie, e.g. { US: ['PG-13'] }.
    certifications: Object.fromEntries(
      (m.release_dates?.results ?? [])
        .map((r) => [r.iso_3166_1, [...new Set(r.release_dates.map((d) => d.certification).filter(Boolean))]])
        .filter(([, certs]) => certs.length),
    ),
  };
  cache.movies[tmdbId] = { fetched: Date.now(), movie: movie || null, facts };
  return movie || null;
}

// Copies the facts of a movie's TMDB entry onto its entry cached under an
// IMDb id. If TMDB doesn't know the movie or is down, the entry stays without
// facts (the rules then check what its details say) and the next build tries again.
async function addTmdbFacts(imdbId, entry, { language, cache }) {
  try {
    const found = await tmdbRequest(`/find/${imdbId}`, { external_source: 'imdb_id' });
    const tmdbId = found.movie_results?.[0]?.id;
    if (!tmdbId) return;
    await getMovie(tmdbId, { language, cache });
    if (cache.movies[tmdbId]?.facts) entry.facts = cache.movies[tmdbId].facts;
  } catch {
    // Try again next build.
  }
}

// Title logo and extra backdrops for the TV guide, from TMDB, cached for 30
// days. `key` is the movie's cache key (TMDB id, or IMDb id for movies that
// came from Cinemeta). Returns { logo, backdrops } with full image URLs.
export async function getImages(key, movie, { cache }) {
  cache.images ??= {};
  const hit = cache.images[key];
  if (hit && Date.now() - hit.fetched < 30 * DAY) return hit;

  let images;
  try {
    let tmdbId = /^\d+$/.test(String(key)) ? key : null;
    if (!tmdbId && movie?.id) {
      const found = await tmdbRequest(`/find/${movie.id}`, { external_source: 'imdb_id' });
      tmdbId = found.movie_results?.[0]?.id ?? null;
    }
    images = tmdbId
      ? pickImages(await tmdbRequest(`/movie/${tmdbId}/images`, { include_image_language: 'en,null' }), movie)
      : { logo: null, backdrops: [] };
  } catch (err) {
    if (hit) return hit; // stale beats nothing
    throw err;
  }
  cache.images[key] = { fetched: Date.now(), ...images };
  return cache.images[key];
}

// A PNG title logo (English first, then language-neutral) and up to 5
// backdrops (text-free first), leaving out the movie's main background.
function pickImages(data, movie) {
  const byVotes = (a, b) => (b.vote_average ?? 0) - (a.vote_average ?? 0);
  const logos = (data.logos ?? []).filter((l) => l.file_path?.endsWith('.png'));
  const logo =
    [...logos.filter((l) => l.iso_639_1 === 'en').sort(byVotes), ...logos.filter((l) => !l.iso_639_1).sort(byVotes)][0];
  const backdrops = [
    ...(data.backdrops ?? []).filter((b) => !b.iso_639_1).sort(byVotes),
    ...(data.backdrops ?? []).filter((b) => b.iso_639_1).sort(byVotes),
  ]
    .filter((b) => b.file_path && !movie?.background?.endsWith(b.file_path))
    .slice(0, 5)
    .map((b) => `${IMG}/w1280${b.file_path}`);
  return { logo: logo ? `${IMG}/w500${logo.file_path}` : null, backdrops };
}

// ---------- Cinemeta (used instead of TMDB when TMDB_API_KEY isn't set) ----------

// Stremio's public metadata addon: no key needed, movies are keyed by IMDb
// id, and catalog pages already carry full details.
const CINEMETA = 'https://v3-cinemeta.strem.io';
const CINEMETA_PAGE = 50;

function fromCinemeta(m) {
  const id = m.imdb_id || m.id;
  if (!id?.startsWith('tt')) return null;
  return {
    id,
    type: 'movie',
    name: m.name,
    poster: m.poster || undefined,
    background: m.background || undefined,
    description: m.description || undefined,
    releaseInfo: m.releaseInfo || m.year || undefined,
    imdbRating: m.imdbRating || undefined,
    genres: m.genres ?? m.genre,
    runtime: m.runtime || undefined,
  };
}

// Candidate IMDb ids for a discover-style channel, from Cinemeta's popular
// catalog filtered to the channel's first genre. `source.pages` keeps its
// meaning: how deep (in TMDB pages of 20) into the ranking to pick from.
export async function cinemetaCandidates(source, { rand, used, cache, count = 4 }) {
  const genreId = String(source.params?.with_genres ?? '').split(/[,|]/)[0];
  const genre = { 878: 'Sci-Fi' }[genreId] ?? GENRES[genreId];
  const total = Math.ceil((source.pages * 20) / CINEMETA_PAGE);
  const pages = [];
  const remaining = Array.from({ length: total }, (_, i) => i).filter((p) => !used.has(p));
  while (pages.length < count && remaining.length) {
    pages.push(...remaining.splice(Math.floor(rand() * remaining.length), 1));
  }
  pages.forEach((p) => used.add(p));

  const results = await Promise.all(
    pages.map((page) => {
      const extra = [genre && `genre=${encodeURIComponent(genre)}`, page && `skip=${page * CINEMETA_PAGE}`]
        .filter(Boolean)
        .join('&');
      return fetchJson(`${CINEMETA}/catalog/movie/top${extra ? `/${extra}` : ''}.json`).then((r) => r.data.metas ?? []);
    }),
  );
  const ids = [];
  for (const m of results.flat()) {
    const movie = fromCinemeta(m);
    if (!movie) continue;
    cache.movies[movie.id] = { fetched: Date.now(), movie };
    ids.push(movie.id);
  }
  return [...new Set(ids)];
}

async function cinemetaMovie(imdbId, { cache }) {
  const hit = cache.movies[imdbId];
  let meta;
  try {
    ({ meta } = (await fetchJson(`${CINEMETA}/meta/movie/${imdbId}.json`)).data);
  } catch (err) {
    if (hit) return hit.movie;
    throw err;
  }
  const movie = meta ? fromCinemeta(meta) : null;
  cache.movies[imdbId] = { fetched: Date.now(), movie };
  return movie;
}

// ---------- Trakt ----------

// TMDB ids from a public Trakt list. TRAKT_LIST can be "favorites",
// "watchlist", or the slug of a custom list (from its URL).
export async function traktCandidates({ imdb = false } = {}) {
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
    for (const item of data) {
      const id = imdb ? item.movie?.ids?.imdb : item.movie?.ids?.tmdb;
      if (id) ids.push(id);
    }
    const pageCount = Number(h.get('x-pagination-page-count') || 1);
    if (page >= pageCount) break;
  }
  return ids;
}

// ---------- Subtitles ----------

// Whether a movie has subtitles in one of `languages` (ISO 639-2 codes): on
// OpenSubtitles, through the same Stremio addon Nuvio uses; or else on
// OpenSubtitles.com's own API when OPENSUBTITLES_API_KEY is set; or else on
// SubDL when SUBDL_API_KEY is set. Each source's answer is cached on its own:
// positive results for 60 days, negative ones for 14 (subtitles get added
// over time).
export async function hasSubtitles(imdbId, { languages, cache }) {
  const langs = languages.join(',');
  if (await cachedCheck(cache, `${imdbId}:${langs}`, () => openSubtitlesHas(imdbId, languages))) return true;
  if (
    process.env.OPENSUBTITLES_API_KEY &&
    (await cachedCheck(cache, `oscom:${imdbId}:${langs}`, () => openSubtitlesComHas(imdbId, languages)))
  ) {
    return true;
  }
  if (!process.env.SUBDL_API_KEY) return false;
  return cachedCheck(cache, `subdl:${imdbId}:${langs}`, () => subdlHas(imdbId, languages));
}

// `check` answers true or false, or null when it can't tell right now (then
// nothing is cached). A failed check falls back to the cached answer, if any.
async function cachedCheck(cache, key, check) {
  const hit = cache.subtitles[key];
  if (hit && Date.now() - hit.checked < (hit.has ? 60 : 14) * DAY) return hit.has;
  let has;
  try {
    has = await check();
  } catch (err) {
    if (hit) return hit.has; // stale beats nothing
    throw err;
  }
  if (has === null) return hit?.has ?? false;
  cache.subtitles[key] = { checked: Date.now(), has };
  return has;
}

async function openSubtitlesHas(imdbId, languages) {
  const { data } = await fetchJson(`https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`);
  return (data.subtitles || []).some((s) => languages.includes(s.lang));
}

// SubDL (subdl.com, which kept Subscene's archive) has many Albanian
// subtitles that OpenSubtitles lacks. Its language codes for ours:
const SUBDL_LANGUAGES = { alb: 'SQ', sqi: 'SQ', eng: 'EN', ita: 'IT' };
// SubDL doesn't publish a rate limit and refuses bursts, so it's asked one
// movie at a time with a pause in between.
const SUBDL_GAP_MS = 500;
let subdlQueue = Promise.resolve();
// Set once SubDL looks down or refuses the key: the rest of the build skips it.
let subdlDown = null;

async function subdlHas(imdbId, languages) {
  const codes = [...new Set(languages.map((l) => SUBDL_LANGUAGES[l]).filter(Boolean))];
  if (!codes.length || subdlDown) return null;
  const url = new URL('https://api.subdl.com/api/v1/subtitles');
  url.searchParams.set('api_key', process.env.SUBDL_API_KEY);
  url.searchParams.set('imdb_id', imdbId);
  url.searchParams.set('type', 'movie');
  url.searchParams.set('languages', codes.join(','));
  const ask = subdlQueue.then(async () => {
    if (subdlDown) return null;
    try {
      const { data } = await fetchJson(url.toString(), { retries: 4 });
      if (data.status) return (data.subtitles || []).length > 0;
      if (/can't find/i.test(data.error ?? '')) return false; // not in SubDL's catalog
      throw new Error(data.error || data.message || 'unknown error');
    } catch (err) {
      subdlDown = err.message;
      console.warn(`  SubDL unavailable, using OpenSubtitles only for the rest of this build: ${err.message}`);
      return null;
    }
  });
  subdlQueue = ask.then(() => new Promise((r) => setTimeout(r, SUBDL_GAP_MS)));
  return ask;
}

// OpenSubtitles.com's own API lists many more Albanian subtitles than the
// Stremio OpenSubtitles addon. Searching is free; the Nuvio Cable app downloads
// them with its own account (CableOpenSubtitles). Machine translations don't
// count, as the app doesn't use them either. Its language codes for ours:
const OSCOM_LANGUAGES = { alb: 'sq', sqi: 'sq', eng: 'en', ita: 'it' };
// The API allows 5 requests a second.
const OSCOM_GAP_MS = 300;
let oscomQueue = Promise.resolve();
// Set once OpenSubtitles.com looks down: the rest of the build skips it.
let oscomDown = null;

async function openSubtitlesComHas(imdbId, languages) {
  const codes = [...new Set(languages.map((l) => OSCOM_LANGUAGES[l]).filter(Boolean))].sort();
  const number = Number(String(imdbId).replace(/^tt/, ''));
  if (!codes.length || !number || oscomDown) return null;
  // Parameters in alphabetical order, as the API asks.
  const url = `https://api.opensubtitles.com/api/v1/subtitles?imdb_id=${number}&languages=${codes.join(',')}`;
  const headers = { 'api-key': process.env.OPENSUBTITLES_API_KEY, 'user-agent': 'NuvioCable v1.0' };
  const ask = oscomQueue.then(async () => {
    if (oscomDown) return null;
    try {
      const { data } = await fetchJson(url, { headers, retries: 4 });
      return (data.data || []).some((s) => !s.attributes?.ai_translated && !s.attributes?.machine_translated);
    } catch (err) {
      oscomDown = err.message;
      console.warn(`  OpenSubtitles.com unavailable, skipping it for the rest of this build: ${err.message}`);
      return null;
    }
  });
  oscomQueue = ask.then(() => new Promise((r) => setTimeout(r, OSCOM_GAP_MS)));
  return ask;
}
