import { existsSync, readFileSync } from 'node:fs';

const USER_AGENT = 'nuvio-cable-tv/1.0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GET a JSON URL, retrying on rate limits, server errors and network failures.
export async function fetchJson(url, { headers = {}, retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      // Trakt's Cloudflare answers 403 to Node's default User-Agent.
      res = await fetch(url, { headers: { 'user-agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      if (attempt >= retries) throw err;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return { data: await res.json(), headers: res.headers };
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1000 * 2 ** attempt;
      await sleep(wait);
      continue;
    }
    const body = await res.text().catch(() => '');
    const err = new Error(`${res.status} ${res.statusText} for ${redact(url)} ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
}

// Hides TMDB's `api_key`, SubDL's `api_key` and YouTube's `key` in error messages.
const redact = (url) => url.replace(/([?&](?:api_)?key=)[^&]+/g, '$1***');

// Deterministic RNG so rebuilding on the same day gives the same lineup.
function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function seededRandom(seed) {
  let a = hashString(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(items, rand) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Today's date (YYYY-MM-DD) in the given timezone.
export const todayIn = (timeZone) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
}

// The date (YYYY-MM-DD) `days` days after `date`.
export function addDays(date, days) {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

// The date (YYYY-MM-DD) of an instant in the given timezone.
export const dateIn = (timeZone, ms) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

// How far the timezone's clock is ahead of UTC at an instant, in ms.
function zoneOffsetMs(timeZone, ms) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// The instant (epoch ms) of midnight at the start of `date` in the timezone.
export function midnightIn(timeZone, date) {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  const first = utcMidnight - zoneOffsetMs(timeZone, utcMidnight);
  // Check again at the result, in case a DST change lies between the two.
  return utcMidnight - zoneOffsetMs(timeZone, first);
}

// Minimal .env loader for local runs (GitHub Actions passes real env vars).
export function loadDotEnv(path = '.env') {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
