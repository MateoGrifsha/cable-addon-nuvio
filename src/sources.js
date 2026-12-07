import { spawn } from 'node:child_process';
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

// The released films of a TMDB collection (a series, such as Indiana Jones), for
// hand-picked movies (`picks` in config.js). Cached for 30 days.
export async function collectionParts(collectionId, { cache }) {
  cache.collections ??= {};
  const hit = cache.collections[collectionId];
  if (hit && Date.now() - hit.fetched < 30 * DAY) return hit.ids;
  try {
    const data = await tmdbRequest(`/collection/${collectionId}`);
    const today = new Date().toISOString().slice(0, 10);
    const ids = (data.parts ?? []).filter((p) => p.release_date && p.release_date <= today).map((p) => p.id);
    cache.collections[collectionId] = { fetched: Date.now(), ids };
    return ids;
  } catch (err) {
    if (hit) return hit.ids; // stale beats nothing
    console.warn(`  could not look up collection ${collectionId}: ${err.message}`);
    return [];
  }
}

// Fallback candidates for a discover-based channel when TMDB is down: cached
// movies that pass the channel's filters.
export function cachedCandidates(params, exclude, cache) {
  return Object.entries(cache.movies)
    .filter(([id, hit]) => !isYoutubeId(id) && fitsRules(hit, params, exclude))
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
  // YouTube films are kept up to date by youtubeCandidates.
  if (isYoutubeId(tmdbId)) return hit?.movie ?? null;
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
// days. `key` is the movie's cache key (TMDB id, IMDb id for movies that came
// from Cinemeta, or a YouTube film's id). Returns { logo, backdrops } with
// full image URLs.
export async function getImages(key, movie, { cache }) {
  cache.images ??= {};
  const hit = cache.images[key];
  if (hit && Date.now() - hit.fetched < 30 * DAY) return hit;

  let images;
  try {
    // A YouTube film found on TMDB has its TMDB id in its facts.
    let tmdbId = /^\d+$/.test(String(key)) ? key : (cache.movies[key]?.facts?.id ?? null);
    if (!tmdbId && movie?.id?.startsWith('tt')) {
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

// ---------- YouTube ----------

// Films from YouTube playlists (channels with source type 'youtube') play from
// YouTube in the Nuvio Cable app. Their ids start with this prefix, and this
// addon serves their details and the YouTube stream itself (see build.js).
export const YOUTUBE_PREFIX = 'cabletv-yt-';
export const isYoutubeId = (id) => String(id).startsWith(YOUTUBE_PREFIX);

// How bright a YouTube video is: the average luma (0-255) of the three frames
// YouTube picks from it (a quarter, half and three quarters in). Many old films
// are uploaded far too dark, and the Nuvio Cable app brightens those. Measured
// with ffmpeg (on GitHub's runners), once per video. Null when it can't tell.
let ffmpegMissing = false;
export async function videoBrightness(videoId, { cache }) {
  cache.brightness ??= {};
  if (videoId in cache.brightness) return cache.brightness[videoId];
  if (ffmpegMissing) return null;
  const values = [];
  for (const frame of ['hq1', 'hq2', 'hq3']) {
    try {
      const res = await fetch(`https://i.ytimg.com/vi/${videoId}/${frame}.jpg`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) continue;
      const luma = await averageLuma(Buffer.from(await res.arrayBuffer()));
      if (luma != null) values.push(luma);
    } catch (err) {
      if (err.code === 'ENOENT') {
        ffmpegMissing = true;
        console.warn('  ffmpeg not found: YouTube films are not measured for brightness');
        return null;
      }
    }
  }
  if (!values.length) return null; // try again next build
  cache.brightness[videoId] = Math.round(values.reduce((a, b) => a + b, 0) / values.length);
  return cache.brightness[videoId];
}

// Average luma (0-255) of a JPEG, with ffmpeg's signalstats filter.
function averageLuma(jpeg) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
      '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-',
    ]);
    let out = '';
    ffmpeg.stdout.on('data', (chunk) => (out += chunk));
    ffmpeg.on('error', reject);
    ffmpeg.on('close', () => {
      const match = out.match(/YAVG=([\d.]+)/);
      resolve(match ? Number(match[1]) : null);
    });
    ffmpeg.stdin.on('error', () => {}); // ffmpeg may close its input early
    ffmpeg.stdin.end(jpeg);
  });
}

async function youtubeRequest(path, params) {
  const url = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  url.searchParams.set('key', process.env.YOUTUBE_API_KEY);
  return (await fetchJson(url.toString())).data;
}

// The films in a channel's playlists that play in `country`, as movie ids in
// playlist order, with their details in cache.movies. A film uploaded twice is
// listed once (the HD upload, if one is). Null when YOUTUBE_API_KEY isn't set.
// Costs 2 units of the API's free 10,000 a day per 50 videos.
export async function youtubeCandidates(source, { language, country, cache }) {
  if (!process.env.YOUTUBE_API_KEY) return null;
  const videoIds = [];
  for (const playlistId of source.playlists ?? []) {
    let pageToken;
    do {
      const page = await youtubeRequest('playlistItems', { part: 'contentDetails', playlistId, maxResults: 50, pageToken });
      videoIds.push(...(page.items ?? []).map((item) => item.contentDetails?.videoId).filter(Boolean));
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  const wanted = [...new Set(videoIds)].filter((id) => !source.skip?.includes(id));

  // Deleted and private videos don't come back here.
  const videos = new Map();
  for (let i = 0; i < wanted.length; i += 50) {
    const ids = wanted.slice(i, i + 50).join(',');
    const page = await youtubeRequest('videos', { part: 'snippet,contentDetails,status', id: ids, maxResults: 50 });
    for (const video of page.items ?? []) videos.set(video.id, video);
  }

  const ids = [];
  const byFilm = new Map(); // TMDB id -> its place in `ids`
  for (const videoId of wanted) {
    const video = videos.get(videoId);
    if (!video || !playsIn(video, country) || videoMinutes(video) < (source.minMinutes ?? 40)) continue;
    const id = await youtubeMovie(video, { source, language, cache });
    const film = cache.movies[id].facts.id;
    if (!film) ids.push(id);
    else if (!byFilm.has(film)) byFilm.set(film, ids.push(id) - 1);
    else if (isHd(video) && !cache.movies[ids[byFilm.get(film)]].youtube.hd) ids[byFilm.get(film)] = id;
  }
  return ids;
}

// Whether the app can play a video in `country` (ISO 3166 code).
function playsIn(video, country) {
  const { status = {}, contentDetails = {}, snippet = {} } = video;
  if (status.privacyStatus === 'private' || (status.uploadStatus && status.uploadStatus !== 'processed')) return false;
  if (snippet.liveBroadcastContent && snippet.liveBroadcastContent !== 'none') return false;
  // Age-restricted videos only play for signed-in YouTube accounts; the app has none.
  if (contentDetails.contentRating?.ytRating === 'ytAgeRestricted') return false;
  const region = contentDetails.regionRestriction;
  if (country && region) {
    if (region.blocked?.includes(country)) return false;
    if (region.allowed && !region.allowed.includes(country)) return false;
  }
  return true;
}

const isHd = (video) => video.contentDetails?.definition === 'hd';

// "PT1H32M10S" -> 93 (minutes, rounded up).
function videoMinutes(video) {
  const m = String(video.contentDetails?.duration ?? '').match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  const n = (i) => Number(m[i] ?? 0);
  return Math.ceil(n(1) * 1440 + n(2) * 60 + n(3) + n(4) / 60);
}

// A video as a movie in cache.movies, kept for 30 days (or until its title or
// its `tmdb` setting changes); returns its id. Details come from TMDB when the
// film is found there, else from the video. The runtime is always the video's.
async function youtubeMovie(video, { source, language, cache }) {
  const id = YOUTUBE_PREFIX + video.id;
  const minutes = videoMinutes(video);
  const hd = isHd(video);
  const setting = source.tmdb?.[video.id]; // a TMDB id, null for none, undefined to search
  const key = JSON.stringify([video.snippet?.title, setting === undefined ? 'search' : setting, source.originalLanguage]);
  const hit = cache.movies[id];
  if (hit?.movie && hit.youtube?.key === key && Date.now() - hit.fetched < 30 * DAY) {
    hit.youtube.hd = hd;
    hit.movie.runtime = `${minutes} min`;
    hit.facts.runtime = minutes;
    return id;
  }

  const fromVideo = videoDetails(video);
  let film = null;
  let fetched = Date.now();
  if (process.env.TMDB_API_KEY && setting !== null) {
    try {
      const tmdbId = setting ?? (await findOnTmdb(fromVideo, { language, originalLanguage: source.originalLanguage }));
      if (tmdbId) film = await tmdbRequest(`/movie/${tmdbId}`, { language, append_to_response: 'keywords' });
    } catch (err) {
      console.warn(`  could not look up "${video.snippet?.title}" on TMDB: ${err.message}`);
      fetched = 0; // look again next build
    }
  }

  const year = film?.release_date?.slice(0, 4) || fromVideo.year;
  const genres = film ? film.genres.map((g) => g.name) : fromVideo.genres;
  const { en, sq } = fromVideo.stories;
  const story = String(language).startsWith('sq') ? sq || en : en || sq;
  const filmName = film && (film.original_language === source.originalLanguage ? film.original_title : film.title);
  const movie = {
    id,
    type: 'movie',
    name: filmName || fromVideo.names[0] || video.snippet?.title,
    poster: film?.poster_path ? `${IMG}/w500${film.poster_path}` : fromVideo.thumbnail,
    background: film?.backdrop_path ? `${IMG}/original${film.backdrop_path}` : fromVideo.thumbnail,
    description: film?.overview || story || undefined,
    releaseInfo: year || undefined,
    imdbRating: film?.vote_average ? film.vote_average.toFixed(1) : undefined,
    genres: genres.length ? genres : undefined,
    runtime: `${minutes} min`,
  };
  const facts = {
    id: film?.id ?? null,
    genres: film ? film.genres.map((g) => g.id) : genres.map((g) => GENRE_IDS[g]).filter(Boolean),
    keywords: film ? (film.keywords?.keywords ?? []).map((k) => k.id) : undefined,
    collection: film?.belongs_to_collection?.id ?? null,
    released: film?.release_date || (year ? `${year}-07-01` : null),
    language: film?.original_language || video.snippet?.defaultAudioLanguage?.slice(0, 2) || null,
    runtime: minutes,
  };
  cache.movies[id] = { fetched, movie, facts, youtube: { videoId: video.id, key, hd } };
  return id;
}

// Words in video titles that tell the genre, as in "(Full War Movie)".
const TITLE_GENRES = {
  action: 'Action', adventure: 'Adventure', comedy: 'Comedy', crime: 'Crime', drama: 'Drama',
  history: 'History', love: 'Romance', romance: 'Romance', thriller: 'Thriller', war: 'War',
};
// Words in video titles that aren't part of the film's name.
const TITLE_NOISE =
  /\b(full|movies?|films?|shqiptare?|albanian|old|classics?|vintage|remastered|restored|original|version|with|english|french|subtitles?|subt|year|hd)\b/gi;

// What a video's title and description tell about the film. Titles look like
// 'Kapedani / The Capitain 1972  (Full Comedy Movie)' or 'Nje vonesë e Vogël
// "A short delay" 1982', and descriptions may tell the story after "ENG-"
// (in English) and "ALB-" (in Albanian).
function videoDetails(video) {
  const { title = '', description = '', thumbnails = {} } = video.snippet ?? {};
  const year = title.match(/\b(19[3-9]\d|20[0-4]\d)\b/)?.[1] ?? null;
  const quoted = [...title.matchAll(/["“”]\s*([^"“”]+?)\s*["“”]/g)].map((m) => m[1]);
  const parts = title
    .replace(/\([^)]*\)/g, ' ')
    .replace(/["“”][^"“”]*["“”]/g, ' / ')
    .split(/\s*[/|]\s*|\s+-\s*|\s*-\s+/);
  const cleanName = (part) =>
    part
      .replace(/\bfull\b.*?\bmovie\b/gi, ' ')
      .replace(/\b(19|20)\d\d\b/g, ' ')
      .replace(TITLE_NOISE, ' ')
      .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const names = [...new Set([...parts, ...quoted].map(cleanName))].filter((n) => n.replace(/[^\p{L}]/gu, '').length >= 3);
  const genres = [...new Set((title.toLowerCase().match(/[a-z]+/g) ?? []).map((w) => TITLE_GENRES[w]).filter(Boolean))];
  const thumbnail = (thumbnails.maxres ?? thumbnails.standard ?? thumbnails.high ?? thumbnails.medium)?.url;
  return { year, names, genres, thumbnail, stories: { en: storyAfter(description, 'ENG'), sq: storyAfter(description, 'ALB') } };
}

// The paragraph after "ENG-" or "ALB-" at the start of a line.
function storyAfter(description, tag) {
  const start = new RegExp(`(?:^|\\n)[ \\t]*${tag}[ \\t]*[-–:][ \\t]*`).exec(description);
  if (!start) return null;
  const rest = description.slice(start.index + start[0].length);
  const end = rest.search(/\n[ \t]*\n|\n[ \t]*(?:ENG|ALB)[ \t]*[-–:]/);
  return (end < 0 ? rest : rest.slice(0, end)).replace(/\s+/g, ' ').trim() || null;
}

// The TMDB id of the film a video is, from the names in its title: a film in
// `originalLanguage` (when set) from the title's year, give or take one, whose
// title has at least half the name's words. If none is found, a title with a
// typo gets one more chance: a name's first word alone, for a film from
// exactly that year.
async function findOnTmdb({ names, year }, { language, originalLanguage }) {
  const tries = names.flatMap((name) => (year ? [{ query: name, year }, { query: name }] : [{ query: name }]));
  if (year) {
    for (const name of names) {
      const word = name.split(' ')[0];
      if (word.length >= 5 && word !== name) tries.push({ query: word, year, exact: true });
    }
  }
  for (const { query, year: searchYear, exact } of tries) {
    const { results = [] } = await tmdbRequest('/search/movie', {
      query, language, include_adult: 'false', ...(searchYear && { year: searchYear }),
    });
    const film = results.find((m) => {
      if (originalLanguage && m.original_language !== originalLanguage) return false;
      const filmYear = Number(m.release_date?.slice(0, 4));
      if (exact) return filmYear === Number(year);
      if (year && filmYear && Math.abs(filmYear - Number(year)) > 1) return false;
      return sharesWords(query, [m.title, m.original_title]);
    });
    if (film) return film.id;
  }
  return null;
}

// "Lulëkuqet mbi mure" -> ['lulekuqet', 'mbi', 'mure'].
const words = (text) =>
  String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function sharesWords(name, titles) {
  const wanted = words(name);
  const have = new Set(titles.flatMap(words));
  return wanted.filter((w) => have.has(w)).length * 2 >= wanted.length;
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
