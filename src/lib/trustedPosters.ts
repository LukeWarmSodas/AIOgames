/**
 * Runtime source of truth for cs.rin.ru poster reputation.
 *
 * Two lists drive how forum posts are ranked: trusted uploaders float to the
 * top of the candidate pool, untrusted ones sink to the bottom. Both used to
 * live only in env vars (CSRIN_RELIABLE_POSTERS / CSRIN_UNTRUSTED_POSTERS), so
 * a change meant editing the environment and restarting. They are now stored in
 * the AppSetting collection and editable from the admin UI, with the env vars
 * kept as an always-applied, non-removable baseline.
 *
 * The scraping layer (lib/gameapi/helpers.js) stays database-free and exposes
 * only synchronous setters. This module owns the database read and pushes the
 * merged lists in, refreshing at most once per REFRESH_TTL_MS.
 */

import connectDB from './db';
import { AppSetting } from './models';
import { setCsrinReliablePosters, setCsrinUntrustedPosters } from './gameapi/helpers.js';

export const TRUSTED_POSTERS_KEY = 'csrinReliablePosters';
export const UNTRUSTED_POSTERS_KEY = 'csrinUntrustedPosters';
/** cs.rin.ru user IDs followed as direct-link uploaders. Read by the Python backend. */
export const DIRECT_AUTHORS_KEY = 'csrinDirectAuthors';
/** Must match the backend's built-in CSRIN_CSF_AUTHOR_IDS default. */
const DEFAULT_DIRECT_AUTHORS = '1883392,3910470';
const REFRESH_TTL_MS = 60 * 1000;

export type PosterKind = 'trusted' | 'untrusted' | 'direct';

const CONFIG: Record<PosterKind, { storageKey: string; envVar: string; envDefault?: string }> = {
  trusted: { storageKey: TRUSTED_POSTERS_KEY, envVar: 'CSRIN_RELIABLE_POSTERS' },
  untrusted: { storageKey: UNTRUSTED_POSTERS_KEY, envVar: 'CSRIN_UNTRUSTED_POSTERS' },
  // Only the backend scrapes uploader pages, so nothing is applied here.
  direct: { storageKey: DIRECT_AUTHORS_KEY, envVar: 'CSRIN_CSF_AUTHOR_IDS', envDefault: DEFAULT_DIRECT_AUTHORS },
};

/**
 * A cs.rin.ru user ID from whatever was pasted: a bare ID, a profile link
 * (`u=123`) or an author search link (`author_id=123`). Null if none.
 */
export function parseCsrinAuthorId(input: string): string | null {
  const text = input.trim();
  if (/^\d+$/.test(text)) return text;
  const match = text.match(/[?&](?:author_id|u)=(\d+)/i);
  return match ? match[1] : null;
}

let lastRefreshedAt = 0;
let refreshInFlight: Promise<void> | null = null;

function dedupeCaseInsensitive(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** Names hard-coded via the env var for this kind. Always applied, non-removable. */
export function getEnvPosters(kind: PosterKind): string[] {
  const { envVar, envDefault } = CONFIG[kind];
  return dedupeCaseInsensitive((process.env[envVar] || envDefault || '').split(','));
}

/** The names stored in the database (i.e. added through the admin UI). */
export async function getStoredPosters(kind: PosterKind): Promise<string[]> {
  await connectDB();
  const doc = await AppSetting.findOne({ key: CONFIG[kind].storageKey }).lean<{ value?: unknown } | null>();
  const value = doc?.value;
  if (!Array.isArray(value)) return [];
  return dedupeCaseInsensitive(value.map(v => String(v || '')));
}

/** Env baseline plus stored names, deduped — the effective list for this kind. */
export async function getEffectivePosters(kind: PosterKind): Promise<string[]> {
  const stored = await getStoredPosters(kind);
  return dedupeCaseInsensitive([...getEnvPosters(kind), ...stored]);
}

/** Replaces the stored list for one kind, then re-applies both to the scraper. */
export async function saveStoredPosters(kind: PosterKind, names: string[]): Promise<string[]> {
  await connectDB();
  const cleaned = dedupeCaseInsensitive(names);
  await AppSetting.updateOne(
    { key: CONFIG[kind].storageKey },
    { $set: { value: cleaned } },
    { upsert: true },
  );
  await refreshTrustedPostersCache(true);
  return cleaned;
}

/**
 * Pushes both effective lists into the scraper, at most once per TTL. Safe to
 * call before every search: concurrent callers share one in-flight refresh, and
 * a database failure leaves whatever sets are already loaded in place.
 */
export async function refreshTrustedPostersCache(force = false): Promise<void> {
  if (!force && Date.now() - lastRefreshedAt < REFRESH_TTL_MS) return;
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const [trusted, untrusted] = await Promise.all([
        getEffectivePosters('trusted'),
        getEffectivePosters('untrusted'),
      ]);
      setCsrinReliablePosters(trusted);
      setCsrinUntrustedPosters(untrusted);
      lastRefreshedAt = Date.now();
    } catch (error) {
      console.warn('Could not refresh cs.rin.ru poster reputation:', error);
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}
