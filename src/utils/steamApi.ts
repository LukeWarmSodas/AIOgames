// Steam API utility functions
// Uses the integrated Steam API at /api/steam
// The AI endpoint remains as a separate Cloudflare Worker

interface SteamGameResult {
  appid: string;
  name: string;
  type: 'game' | 'dlc' | 'demo' | 'beta' | 'tool';
  short_description?: string;
  detailed_description?: string;
  header_image?: string;
  website?: string;
  developers?: string[];
  publishers?: string[];
  price_overview?: {
    currency: string;
    initial: number;
    final: number;
    discount_percent: number;
    initial_formatted: string;
    final_formatted: string;
  };
  release_date?: {
    coming_soon: boolean;
    date: string;
  };
  metacritic?: {
    score: number;
    url: string;
  };
  screenshots?: Array<{
    id: number;
    path_thumbnail: string;
    path_full: string;
  }>;
  // SteamSpy data when available
  owners?: string;
  owners_variance?: number;
  players_forever?: number;
  players_forever_variance?: number;
  players_2weeks?: number;
  players_2weeks_variance?: number;
  average_forever?: number;
  average_2weeks?: number;
  median_forever?: number;
  median_2weeks?: number;
  ccu?: number;
  score_rank?: string;
  positive?: number;
  negative?: number;
  userscore?: number;
  tags?: Record<string, number>;
}

interface SteamSearchResponse {
  query: string;
  results: SteamGameResult[];
  total: number;
  source: 'steamspy' | 'steam' | 'hybrid';
  cached: boolean;
}

interface SteamApiError {
  error: string;
  message?: string;
  details?: unknown;
}

// Use local integrated Steam API instead of external worker
// In browser/Next.js context, use relative URL. In Node.js, need absolute URL.
const getDefaultBase = () => {
  if (typeof window !== 'undefined') {
    return '/api/steam';
  }
  const stripSlash = (u: string) => u.replace(/\/$/, '');
  // Server-side: INTERNAL_APP_URL / INTERNAL_API_BASE = same-origin API base without path
  // (e.g. http://127.0.0.1:3000) so Steam search does not rely on hairpin NAT to your public URL.
  const internal =
    process.env.INTERNAL_APP_URL?.trim() ||
    process.env.INTERNAL_API_BASE?.trim();
  if (internal) {
    return `${stripSlash(internal)}/api/steam`;
  }
  if (process.env.VERCEL_URL) {
    // Serverless: there is no local listener to call back into.
    return `https://${process.env.VERCEL_URL}/api/steam`;
  }
  // Prefer loopback over any public URL. This is the process calling its own
  // route, and a public hostname is the wrong way round for that: on a NAS it
  // depends on hairpin NAT, and behind a tunnel or CDN the request leaves the
  // host and re-enters through the edge, where it can be challenged or rate
  // limited. Both present as "Steam suddenly stopped returning anything".
  const port = process.env.PORT || '3000';
  if (!process.env.NEXT_PUBLIC_BASE_PATH) {
    return `http://127.0.0.1:${port}/api/steam`;
  }
  // A basePath deployment cannot be reached at the bare loopback root, so fall
  // back to the configured public origin.
  if (process.env.NEXTAUTH_URL) {
    return `${stripSlash(process.env.NEXTAUTH_URL)}/api/steam`;
  }
  if (process.env.NEXT_PUBLIC_APP_URL) {
    return `${stripSlash(process.env.NEXT_PUBLIC_APP_URL)}/api/steam`;
  }
  return `http://127.0.0.1:${port}/api/steam`;
};

export const STEAM_API_BASE =
  (typeof process !== 'undefined' && (process.env.NEXT_PUBLIC_STEAM_API_BASE || process.env.STEAM_API_BASE)) ||
  getDefaultBase();
const REQUEST_TIMEOUT = 15000; // 15 seconds default for Steam API worker calls
/** Must exceed worst-case `/api/steam` search (upstream retries + SteamSpy fallback). */
const SEARCH_TIMEOUT = 110000;
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days in milliseconds
// Shorter TTL for frequently changing builds from SteamDB via Worker
const BUILDS_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

// In-memory cache for Steam API responses
const steamCache = new Map<string, { data: unknown; timestamp: number; ttl: number }>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** True for timeouts, common network failures, and transient HTTP errors surfaced as messages. */
export function isRetryableSteamTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const m = error.message.toLowerCase();
  return (
    m.includes('timeout') ||
    m.includes('abort') ||
    m.includes('fetch failed') ||
    m.includes('econnreset') ||
    m.includes('etimedout') ||
    m.includes('enetunreach') ||
    m.includes('enotfound') ||
    m.includes('socket') ||
    m.includes('network') ||
    m.includes(' 502') ||
    m.includes(' 503') ||
    m.includes(' 504') ||
    m.includes(' 429') ||
    m.includes('steam api error')
  );
}

/**
 * Generic fetch wrapper with timeout and error handling
 */
async function steamApiFetch(url: string, timeout: number = REQUEST_TIMEOUT): Promise<unknown> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  const requestUrl = normalizeSteamApiRequestUrl(url);

  try {
    const response = await fetch(requestUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'AIOgames-App/1.0',
        'Accept': 'application/json',
      },
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorData: SteamApiError = await response.json().catch(() => ({
        error: 'HTTP Error',
        message: `Status: ${response.status} ${response.statusText}`
      }));
      throw new Error(`Steam API Error: ${errorData.error} - ${errorData.message}`);
    }

    return await response.json();
  } catch (error) {
    clearTimeout(timeoutId);
    
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        throw new Error('Steam API request timeout');
      }
      throw error;
    }
    
    throw new Error('Unknown Steam API error');
  }
}

function normalizeSteamApiRequestUrl(url: string): string {
  if (typeof window !== 'undefined' || !url.startsWith('/')) {
    return url;
  }

  const serverBase = getDefaultBase();
  if (serverBase.startsWith('/')) {
    return url;
  }

  return `${new URL(serverBase).origin}${url}`;
}

/**
 * Check cache for a given key
 */
function getCachedResult(key: string): unknown | null {
  const cached = steamCache.get(key);
  if (cached && Date.now() - cached.timestamp < cached.ttl) {
    return cached.data;
  }
  if (cached) {
    steamCache.delete(key); // Remove expired cache
  }
  return null;
}

/**
 * Store result in cache
 */
function setCacheResult(key: string, data: unknown, ttl: number = CACHE_TTL): void {
  steamCache.set(key, {
    data,
    timestamp: Date.now(),
    ttl
  });
}

// Types for aggregated /appid details from the Worker
export interface SteamDbBuildItem {
  guid: string; // e.g., "build#20193388"
  build_id: string; // e.g., "20193388"
  version?: string | null; // heuristic version extracted by the Worker
  version_scheme?: 'semver' | 'build' | 'date' | 'unknown';
  title?: string;
  url?: string;
  description?: string;
  thumbnail?: string | null;
  published_at?: string; // RFC 822 from RSS
  pub_timestamp?: number | null;
}

export interface SteamAppAggregatedDetails {
  appid: string;
  name?: string;
  sources?: Record<string, unknown> & {
    steamdb?: { rss_url?: string; item_count?: number };
  };
  builds?: SteamDbBuildItem[];
  latest_build?: SteamDbBuildItem | null;
}

/**
 * Fetch aggregated details (including SteamDB builds/versions) for a Steam App ID
 * Uses the integrated Steam API /api/steam endpoint.
 */
export async function getSteamAppDetails(appId: string | number): Promise<SteamAppAggregatedDetails> {
  if (!appId) throw new Error('App ID cannot be empty');

  const normalizedId = String(appId).trim();
  const cacheKey = `appid:${normalizedId}`;
  const cached = getCachedResult(cacheKey);
  if (cached) return cached as SteamAppAggregatedDetails;

  const url = `${STEAM_API_BASE}?action=appid&id=${encodeURIComponent(normalizedId)}`;
  const data = await steamApiFetch(url) as SteamAppAggregatedDetails;

  // Cache with shorter TTL since builds change more often
  setCacheResult(cacheKey, data, BUILDS_CACHE_TTL);
  return data;
}

/** Normalize version strings like "v1.2.3" -> "1.2.3" */
export function normalizeVersionString(version: string): string {
  return String(version).trim().replace(/^v\s*/i, '');
}

/**
 * SteamDB build history, now sourced from the Python backend (steamdb.info
 * PatchnotesRSS via the CF solver) instead of the flaky external Worker. Server-
 * side only — the build resolvers below are all called from API routes, and this
 * uses the internal key against the unpublished backend port.
 */
export async function getSteamDbBuilds(appId: string | number): Promise<SteamDbBuildItem[]> {
  const key = (process.env.INTERNAL_API_SECRET || '').trim();
  const base = (process.env.BACKEND_INTERNAL_URL || 'http://aiogames-backend:8000').replace(/\/+$/, '');
  const id = String(appId ?? '').trim();
  if (!key || !id) return [];
  try {
    const res = await fetch(`${base}/api/steamdb/builds?appid=${encodeURIComponent(id)}`, {
      headers: { 'x-aio-internal-key': key },
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.builds) ? (data.builds as SteamDbBuildItem[]) : [];
  } catch {
    return [];
  }
}

/**
 * Resolve a SteamDB build ID for a given version string using the Worker's aggregated builds
 */
export async function resolveBuildFromVersion(appId: string | number, version: string): Promise<string | null> {
  const normalized = normalizeVersionString(version);
  if (!normalized) return null;

  function getShortVersion(ver: string): string | null {
    // Extract major.minor.patch (e.g., 0.6.7 from 0.6.7.79736)
    const m = ver.match(/\d+\.\d+(?:\.\d+)?/);
    return m ? m[0] : null;
  }

  try {
    const builds = await getSteamDbBuilds(appId);
    // 1) Prefer explicit version field match
    let byField = builds.find(b => (b.version || '').toLowerCase() === normalized.toLowerCase());
    if (byField?.build_id) return byField.build_id;
    // 2) Fallback to title/description contains
    let patterns = [normalized, `v${normalized}`];
    let byText = builds.find(b => {
      const hay = `${b.title || ''} ${b.description || ''}`.toLowerCase();
      return patterns.some(p => hay.includes(p.toLowerCase()));
    });
    if (byText?.build_id) return byText.build_id;

    // 3) Fallback: try with short version (major.minor.patch)
    const shortVersion = getShortVersion(normalized);
    if (shortVersion && shortVersion !== normalized) {
      byField = builds.find(b => (b.version || '').toLowerCase() === shortVersion.toLowerCase());
      if (byField?.build_id) return byField.build_id;
      patterns = [shortVersion, `v${shortVersion}`];
      byText = builds.find(b => {
        const hay = `${b.title || ''} ${b.description || ''}`.toLowerCase();
        return patterns.some(p => hay.includes(p.toLowerCase()));
      });
      if (byText?.build_id) return byText.build_id;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve a version string for a given SteamDB build ID using the Worker's aggregated builds
 */
export async function resolveVersionFromBuild(appId: string | number, buildId: string | number): Promise<string | null> {
  const target = String(buildId).trim();
  if (!target) return null;
  try {
    const builds = await getSteamDbBuilds(appId);
    const found = builds.find(b => String(b.build_id) === target);
    if (!found) return null;
    if (found.version) return normalizeVersionString(found.version);
    // Fallback: try to extract from title/description like "v1.2.3", "1.2.3", "v0.4.4f10"
    const text = `${found.title || ''} ${found.description || ''}`;
    const m = text.match(/v?(\d+\.\d+(?:\.\d+){0,2}(?:[a-z]\d*)?)/i);
    return m ? normalizeVersionString(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Resolve publication timestamp for a SteamDB build ID using aggregated /appid data.
 * Returns epoch milliseconds or null if unavailable.
 */
export async function resolvePubTimestampFromBuild(appId: string | number, buildId: string | number): Promise<number | null> {
  const target = String(buildId).trim();
  if (!target) return null;

  try {
    const builds = await getSteamDbBuilds(appId);
    const found = builds.find(b => String(b.build_id) === target);
    if (!found) return null;

    if (typeof found.pub_timestamp === 'number' && Number.isFinite(found.pub_timestamp)) {
      return found.pub_timestamp;
    }

    if (found.published_at) {
      const parsed = new Date(found.published_at).getTime();
      return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve publication timestamp for a SteamDB version by first resolving build ID.
 */
export async function resolvePubTimestampFromVersion(appId: string | number, version: string): Promise<number | null> {
  const normalized = normalizeVersionString(String(version || ''));
  if (!normalized) return null;

  try {
    const buildId = await resolveBuildFromVersion(appId, normalized);
    if (!buildId) return null;
    return await resolvePubTimestampFromBuild(appId, buildId);
  } catch {
    return null;
  }
}

/**
 * Resolve the latest known publication timestamp for an app from SteamDB build feed.
 */
export async function resolveLatestPubTimestamp(appId: string | number): Promise<number | null> {
  if (!appId) return null;

  try {
    // Builds come back newest-first, so the first item is the latest build.
    const builds = await getSteamDbBuilds(appId);
    for (const build of builds) {
      if (typeof build.pub_timestamp === 'number' && Number.isFinite(build.pub_timestamp)) {
        return build.pub_timestamp;
      }

      if (build.published_at) {
        const parsed = new Date(build.published_at).getTime();
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve version and build from a date-based version string (YYYYMMDD or YYYY-MM-DD)
 * Uses SteamDB API to find the closest update on or before that date
 */
export async function resolveVersionFromDate(appId: string | number, dateVersion: string): Promise<{ version: string | null; build: string | null } | null> {
  try {
    // Import dynamically to avoid circular dependencies
    const { fetchSteamDBUpdates } = await import('./steamdbMonitor');
    
    // Parse the date from various formats
    let targetDate: Date;
    
    // YYYYMMDD format
    if (/^\d{8}$/.test(dateVersion)) {
      const year = parseInt(dateVersion.slice(0, 4), 10);
      const month = parseInt(dateVersion.slice(4, 6), 10) - 1;
      const day = parseInt(dateVersion.slice(6, 8), 10);
      targetDate = new Date(year, month, day);
    }
    // YYYY-MM-DD or YYYY.MM.DD format
    else if (/^\d{4}[-\.]\d{2}[-\.]\d{2}$/.test(dateVersion)) {
      const match = dateVersion.match(/^(\d{4})[-\.](\d{2})[-\.](\d{2})$/);
      if (!match) return null;
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      targetDate = new Date(year, month, day);
    } else {
      return null;
    }
    
    // Fetch SteamDB updates for this app
    const updates = await fetchSteamDBUpdates(String(appId));
    
    if (updates.length === 0) {
      return null;
    }
    
    // Filter updates that were published on or before the target date
    const updatesBeforeDate = updates.filter(u => {
      const updateDate = new Date(u.date);
      return updateDate <= targetDate;
    });
    
    if (updatesBeforeDate.length === 0) {
      return null;
    }
    
    // Sort by date descending and get the most recent one before/on the target date
    updatesBeforeDate.sort((a, b) => {
      const dateA = new Date(a.date);
      const dateB = new Date(b.date);
      return dateB.getTime() - dateA.getTime();
    });
    
    const closestUpdate = updatesBeforeDate[0];
    const version = closestUpdate.version ? normalizeVersionString(closestUpdate.version) : null;
    const build = closestUpdate.changeNumber || null;
    
    return { version, build };
  } catch (error) {
    console.error(`Failed to resolve version from date for appId ${appId}:`, error);
    return null;
  }
}

export interface ComparableVersionDataInput {
  version?: string | null;
  build?: string | null;
  isDateVersion?: boolean;
}

export interface ComparableVersionDataResult {
  version: string;
  build: string;
  resolvedFromDate: boolean;
}

export async function resolveComparableVersionData(
  appId: string | number | null | undefined,
  input: ComparableVersionDataInput
): Promise<ComparableVersionDataResult> {
  let version = input.version ? normalizeVersionString(input.version) : '';
  let build = input.build ? String(input.build).trim() : '';
  let resolvedFromDate = false;

  if (!appId) {
    return { version, build, resolvedFromDate };
  }

  try {
    if (version && input.isDateVersion) {
      const resolved = await resolveVersionFromDate(appId, version);
      if (resolved?.version) {
        version = normalizeVersionString(resolved.version);
        resolvedFromDate = true;
      }
      if (resolved?.build && !build) {
        build = String(resolved.build).trim();
      }
    }

    if (version && !build) {
      const resolvedBuild = await resolveBuildFromVersion(appId, version);
      if (resolvedBuild) {
        build = String(resolvedBuild).trim();
      }
    }

    if (!version && build) {
      const resolvedVersion = await resolveVersionFromBuild(appId, build);
      if (resolvedVersion) {
        version = normalizeVersionString(resolvedVersion);
      }
    }
  } catch {
    // Best-effort enrichment only.
  }

  return { version, build, resolvedFromDate };
}

/**
 * Search for games by name using Steam API Worker
 * @param query - Game name to search for
 * @param limit - Maximum number of results (default: 10)
 * @returns Promise<SteamSearchResponse>
 */
export async function searchSteamGames(query: string, limit: number = 10): Promise<SteamSearchResponse> {
  if (!query.trim()) {
    throw new Error('Search query cannot be empty');
  }

  const cacheKey = `search:${query.toLowerCase().trim()}:${limit}`;
  const cached = getCachedResult(cacheKey);
  if (cached) {
    return { ...(cached as SteamSearchResponse), cached: true };
  }

  try {
    const encodedQuery = encodeURIComponent(query.trim());
    const url = `${STEAM_API_BASE}?action=search&q=${encodedQuery}`;

    const MAX_ATTEMPTS = 3;
    let response: { results?: SteamGameResult[]; total?: number; source?: string } | undefined;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        response = (await steamApiFetch(url, SEARCH_TIMEOUT)) as typeof response;
        break;
      } catch (e) {
        if (attempt === MAX_ATTEMPTS || !isRetryableSteamTransportError(e)) {
          throw e;
        }
        console.warn(`Steam search attempt ${attempt}/${MAX_ATTEMPTS} failed for "${query}", retrying...`, e);
        await sleep(500 * attempt);
      }
    }

    if (!response) {
      throw new Error('Steam search returned no response');
    }
    const result: SteamSearchResponse = {
      query: query.trim(),
      results: response.results || [],
      total: response.total || 0,
      source: (response.source as 'steamspy' | 'steam' | 'hybrid') || 'steam',
      cached: false
    };

    // Cache successful responses
    setCacheResult(cacheKey, result);
    
    return result;
    
  } catch (error) {
    console.error(`Steam API search error for "${query}":`, error);
    throw error;
  }
}

/**
 * Get game details by Steam App ID
 * @param appId - Steam application ID
 * @returns Promise<SteamGameResult>
 */
export async function getSteamGameById(appId: string | number): Promise<SteamGameResult> {
  if (!appId) {
    throw new Error('App ID cannot be empty');
  }

  const cacheKey = `game:${appId}`;
  const cached = getCachedResult(cacheKey);
  if (cached) {
    return cached as SteamGameResult;
  }

  try {
    const url = `${STEAM_API_BASE}/search?q=${appId}`;
    
    const response = await steamApiFetch(url) as {
      results?: SteamGameResult[];
    };
    
    if (!response.results || response.results.length === 0) {
      throw new Error(`Game with App ID ${appId} not found`);
    }

    const game = response.results[0];
    
    // Cache successful responses
    setCacheResult(cacheKey, game);
    
    return game;
    
  } catch (error) {
    console.error(`Steam API get game error for ID "${appId}":`, error);
    throw error;
  }
}

/**
 * Enhanced game matching using Steam API
 * Finds the best matches for a given game title from Steam's database
 * @param gameTitle - Game title to match against
 * @param threshold - Minimum similarity threshold (0-1)
 * @param limit - Maximum number of results to return
 * @returns Promise<Array<SteamGameResult & { similarity: number }>>
 */
export async function findSteamMatches(
  gameTitle: string, 
  threshold: number = 0.6, 
  limit: number = 5
): Promise<Array<SteamGameResult & { similarity: number; confidence: number }>> {
  if (!gameTitle.trim()) {
    throw new Error('Game title cannot be empty');
  }

  try {
    // Search for games
    const searchResponse = await searchSteamGames(gameTitle, limit * 2);
    
    if (searchResponse.results.length === 0) {
      return [];
    }

    // Calculate similarity scores and filter
    const matches = searchResponse.results
      .map(game => ({
        ...game,
        similarity: calculateGameSimilarity(gameTitle, game.name),
        confidence: calculateConfidence(gameTitle, game)
      }))
      .filter(game => game.similarity >= threshold)
      .sort((a, b) => {
        // Sort by confidence first, then similarity
        if (Math.abs(a.confidence - b.confidence) > 0.1) {
          return b.confidence - a.confidence;
        }
        return b.similarity - a.similarity;
      })
      .slice(0, limit);

    // Steam matches found above threshold
    
    return matches;
    
  } catch (error) {
    console.error(`Steam match finding error for "${gameTitle}":`, error);
    return [];
  }
}

const TRAILING_ROMAN_TO_ARABIC: Record<string, string> = {
  i: '1',
  ii: '2',
  iii: '3',
  iv: '4',
  v: '5',
  vi: '6',
  vii: '7',
  viii: '8',
  ix: '9',
  x: '10',
  xi: '11',
  xii: '12',
  xiii: '13',
  xiv: '14',
  xv: '15',
};

const TRAILING_ARABIC_TO_ROMAN: Record<string, string> = Object.fromEntries(
  Object.entries(TRAILING_ROMAN_TO_ARABIC).map(([roman, arabic]) => [arabic, roman])
);

/**
 * Build Steam search query variants for trailing Roman/Arabic sequel numerals.
 * Example: "Schedule I" -> ["Schedule I", "Schedule 1"]
 */
export function buildSteamSearchQueryVariants(query: string): string[] {
  const base = String(query || '').trim();
  if (!base) return [];

  const variants = new Set<string>([base]);
  const lower = base.toLowerCase();

  const trailingRomanMatch = lower.match(/\b(xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)\b\s*$/i);
  if (trailingRomanMatch) {
    const roman = trailingRomanMatch[1].toLowerCase();
    const arabic = TRAILING_ROMAN_TO_ARABIC[roman];
    if (arabic) {
      variants.add(base.replace(/\b(xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)\b\s*$/i, arabic));
    }
  }

  const trailingArabicMatch = lower.match(/\b(1[0-5]|[1-9])\b\s*$/);
  if (trailingArabicMatch) {
    const arabic = trailingArabicMatch[1];
    const roman = TRAILING_ARABIC_TO_ROMAN[arabic];
    if (roman) {
      variants.add(base.replace(/\b(1[0-5]|[1-9])\b\s*$/i, roman));
    }
  }

  return Array.from(variants);
}

/**
 * A release group we don't know by name, e.g. "-KaOs" or "-voices38".
 *
 * Case-sensitive on purpose: capitalisation is all that separates a group from
 * the second half of a hyphenated name. A group has two or more capitals or
 * mixes letters with digits; "Spider-Man" and "Half-Life" do neither. Titles
 * must therefore not be lowercased until after this has run.
 *
 * Mirrored in backend/app/clean_title.py; change both together.
 */
const SCENE_GROUP_SUFFIX =
  /-(?=[A-Za-z0-9]*(?:[A-Z][A-Za-z0-9]*[A-Z]|[A-Za-z]\d|\d[A-Za-z]))[A-Za-z0-9]{3,}(?=\s|$)/g;

/**
 * Public function to clean and normalize game titles
 * @param title - Raw game title to clean
 * @returns Cleaned and normalized title
 */
export function cleanGameTitle(title: string): string {
  return decodeHtmlEntities(title)
    // Remove DODI-style leading post number prefix (e.g. "2276- Sniper Elite 5")
    .replace(/^\d+[-–—]\s*/, '')
    // Remove comprehensive piracy/release tags first - most common scene groups
    .replace(/\b(denuvoless|cracked|repack|fitgirl|dodi|empress|codex|skidrow|plaza|rune|tenoke|p2p)\b/gi, '')
    .replace(/\b(cpy|steampunks|ali213|3dm|reloaded|razor1911|prophet|hoodlum|fairlight)\b/gi, '')
    .replace(/\b(darksiders|masquerade|goldberg|ova\sgames|simplex|darkzer0)\b/gi, '')
    .replace(/\b(chronos|flt|unleashed|deviance|vitality|outlaws|tinyiso)\b/gi, '')
    .replace(/\b(hypervisor)\b/gi, '') // Crack types
    
    // Remove release format indicators
    .replace(/\b(free download|full version|complete edition|full game)\b/gi, '')
    .replace(/\b(portable|standalone|multilanguage|multi\slang|english only)\b/gi, '')
    .replace(/\b(gog\sversion|steam\sversion|epic\sversion|origin\sversion)\b/gi, '')
    .replace(/\b(drm\sfree|no\sdrm|steam\srip|gog\srip)\b/gi, '')
    
    // Remove edition suffixes (e.g. "Fighters Edition", "Deluxe Edition", "Ultimate Edition")
    .replace(/\b(game of the year|goty)\s+edition\b/gi, '')
    .replace(/\b\w+\s+edition\b/gi, '')
    
    // Remove platform indicators and standalone download
    .replace(/\b(pc|mac|linux|windows|macos|android|ios)\b/gi, '')
    .replace(/\bdownload\b/gi, '')
    
    // Remove DLC and content indicators  
    .replace(/\b(all dlc|with dlc|dlc included|\+\s*all\s*dlc|\+\s*dlc|dlc pack)\b/gi, '')
    .replace(/\b(season pass|deluxe content|bonus content|soundtrack included)\b/gi, '')
    .replace(/\b(psn\s*bonus|playstation\s*bonus|steam\s*bonus|epic\s*bonus|gog\s*bonus)\b/gi, '') // Platform bonuses
    .replace(/\b(pre-?order\s*bonus|preorder\s*bonus|pre-?purchase\s*bonus)\b/gi, '') // Pre-order bonuses
    .replace(/\bdlcs?\b/gi, '') // Remove standalone DLC/DLCs tag
    .replace(/\b(expansion pack|expansion|add-on content|add-on|addon|content pack|character pack)\b/gi, "") // Additional content indicators
    
    // Remove installation and format tags
    .replace(/\b(pre-installed|preinstalled|pre\sinstalled)\b/gi, '')
    .replace(/\b(setup|installer|direct\splay|ready\sto\splay)\b/gi, '')
    .replace(/\b(compressed|highly compressed|small size)\b/gi, '')
    .replace(/\b(update \d+|hotfix|patch|day\s?\d+\s?patch)\b/gi, '')
    
    // Remove quality and source indicators
    .replace(/\b(hd|4k|uhd|full\shd|1080p|720p|480p)\b/gi, '')
    .replace(/\b(bluray|blu\sray|dvd\srip|web\srip|cam\srip)\b/gi, '')
    
    // Remove size and format info
    .replace(/\b\d+(\.\d+)?\s?(gb|mb|tb)\b/gi, '') // Remove size info like "5.2 GB"
    .replace(/\b(iso|rar|zip|7z|part\d+)\b/gi, '') // Remove archive formats
    
    // Remove release status and development stage indicators that can mess up matching
    .replace(/\b(early access|early-access)\b/gi, '')
    .replace(/\b(beta|alpha|preview|demo|prototype)\b/gi, '')
    .replace(/\b(early release|early version)\b/gi, '')
    .replace(/\b(closed beta|open beta|public beta)\b/gi, '')
    .replace(/\b(test build|test version|testing)\b/gi, '')
    .replace(/\b(pre-alpha|pre-beta|pre-release)\b/gi, '')
    .replace(/\b(developer build|dev build|internal)\b/gi, '')
    .replace(/\b(work in progress|wip)\b/gi, '')
    .replace(/\b(coming soon|unreleased)\b/gi, '')
    .replace(/\b(steam deck verified|deck verified)\b/gi, '')
    
    // Remove complex version patterns FIRST - more aggressive cleaning
    .replace(/v\d+(\.\d+){3,}(-[A-Z0-9]+)?/gi, '') // v2013.012.003.008.007-P2P or v1.218.0.0
    // Letter+digit suffix (e.g. v0.4.1f12) must be consumed whole to avoid leaving orphan digits
    .replace(/v\d+(?:\.\d+)*(?:\.[a-z]\d*|[a-z]\d*)?(?:-[A-Z0-9]+)?/gi, '') // v1.2.3, v1.2.3c, v1.2.3f12, v1.33.a-CODEX
    .replace(/\bversion\s*\d+(?:\.\d+)*(?:\.[a-z]\d*|[a-z]\d*)?/gi, '') // version 1.2.3, version 1.2.3c, version 1.2.3f12
    .replace(/\bver\.?\s*\d+(?:\.\d+)*(?:\.[a-z]\d*|[a-z]\d*)?/gi, '') // ver 1.2, ver. 1.2.a, ver 1.2.3f12
    .replace(/\bbuild[-\s]*#?\d+/gi, '') // build 20035145, build #123, build-22742632
    .replace(/\bb\d{4,}/gi, '') // b20035145 (build numbers)
    .replace(/\bupdate\s*\d+(\.\d+)*/gi, '') // update 1.5
    .replace(/\brev\s*\d+/gi, '') // rev 123, revision numbers
    .replace(/\brelease\s*\d+/gi, '') // release 1, release 2
    .replace(/\br\d+/gi, '') // r123 (revision format)
    .replace(/\b20\d{2}[-\.]\d{1,2}[-\.]\d{1,2}/gi, '') // Date formats 2024-01-15, 2024.1.15
    .replace(/\b\d{8}/gi, '') // Date formats 20240115
    
    // Remove year tags like (2025), [2024] etc - but preserve years that are part of game names
    .replace(/\(20\d{2}\)/g, '') // (2025)
    .replace(/\[20\d{2}\]/g, '') // [2024]
    
    // Remove bracketed/parenthetical content BEFORE + removal
    // so entries like [v1.0.1/Build-22742632+2 DLCs] are removed as a whole unit
    .replace(/\[[^\]]*\]/g, '')    
    .replace(/\([^)]*\)/g, '')     
    
    // Remove + symbols and surrounding content more aggressively
    .replace(/\s*\+\s*[^+]*$/gi, '') // Remove everything after the first + symbol
    .replace(/\s*\+\s*/g, ' ') // Replace remaining + with spaces
    
    // Remove scene groups. Known ones were stripped by name above, which leaves
    // a bare "-" that the dash normalisation below takes care of.
    .replace(SCENE_GROUP_SUFFIX, '')
    .replace(/\[(CODEX|PLAZA|SKIDROW|EMPRESS|FITGIRL|DODI|RUNE|TENOKE|CPY|ALI213|3DM|RELOADED|RAZOR1911|PROPHET|HOODLUM|FAIRLIGHT|SIMPLEX|DARKZER0|CHRONOS|FLT|UNLEASHED|DEVIANCE|VITALITY|OUTLAWS|TINYISO)\]/gi, '') // Bracketed scene groups
    .replace(/\([A-Z0-9]{3,}\)/gi, '') // Parenthetical scene groups     
    .toLowerCase()
    
    // Remove trademark symbols
    .replace(/[®™©]/g, '')
    
    // Remove orphaned version letters/digits ONLY if they appear to be version suffixes
    // This preserves actual words like "beast" while removing version patterns.
    // Must handle letter+digit combos like "f12" left over from "v0.4.1f12" if the main
    // version regex missed them (shouldn't happen now, but kept as safety net).
    // k and x are excluded: "2K27", "5K" and "2x2" are names, not versions.
    .replace(/\s+v?\d+(\.\d+)*[a-jl-wyz]\d*(?=\s|$)/gi, '') // Remove version patterns ending with letter+optional digits like "v1.2.3f12"
    .replace(/(?<=\s|^)v[a-h]\d*(?=\s|$)/gi, '') // Remove standalone version letters like "va", "vf12" etc
    .replace(/(?<=\d\s+)[a-h]\d*(?=\s|$)/gi, '') // Remove version letter+digits that follow numbers like "1 f12"
    
    // IMPORTANT: Keep "ZERO" as "zero" when it's likely part of a game name
    // Only convert isolated "0" to "zero" when appropriate
    // This preserves "Dragon Ball Sparking ZERO" while handling numbered sequels
    .replace(/\b(dragon\s+ball\s+sparking)\s+0\b/gi, '$1 zero') // Special case for Dragon Ball
    
    // Normalize other number words to numbers for better matching
    .replace(/\bone\b/gi, '1')
    .replace(/\btwo\b/gi, '2')
    .replace(/\bthree\b/gi, '3')
    .replace(/\bfour\b/gi, '4')
    .replace(/\bfive\b/gi, '5')
    .replace(/\bsix\b/gi, '6')
    .replace(/\bseven\b/gi, '7')
    .replace(/\beight\b/gi, '8')
    .replace(/\bnine\b/gi, '9')
    
    // Normalize common variations
    .replace(/\band\b/gi, '&')
    .replace(/\bvs\.?\b/gi, 'vs')
    .replace(/\bof the\b/gi, 'of')
    
    // Normalize apostrophes/quotes and dashes
    .replace(/[\u2018\u2019\u2032'"`]/g, '') // Remove apostrophes/quotes (No Man's -> No Mans)
    .replace(/[-:]/g, ' ')         // Convert dashes/colons to spaces
    
    // Remove special characters and normalize
    .replace(/[^\w\s&]/g, ' ')       
    .replace(/\s+/g, ' ')          
    .trim()
    // Normalize trailing sequel numerals like "Schedule I" -> "schedule 1".
    .replace(/\b(xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)\b(?=\s*$)/i, (match) => {
      const mapped = TRAILING_ROMAN_TO_ARABIC[match.toLowerCase()];
      return mapped || match;
    });
}

/**
 * Detect if a release is from 0xdeadcode (known for online fixes)
 */
export function is0xdeadcodeRelease(title: string): boolean {
  return /\b0xdeadcode\b/i.test(title);
}

/**
 * Detect if a release is an Online-Fix
 */
export function isOnlineFixRelease(title: string): boolean {
  return /\b(online[-\s]?fix|onlinefix)\b/i.test(title) || /online-fix\.me/i.test(title);
}

/**
 * Extract release group from title
 */
export function extractReleaseGroup(title: string): string | null {
  // Check for 0xdeadcode first
  if (is0xdeadcodeRelease(title)) {
    return '0xdeadcode';
  }
  
  // Look for scene groups in various formats
  const scenePatterns = [
    /-([A-Z0-9]{3,})$/i,  // -CODEX, -RUNE, etc at end
    /\[([A-Z0-9]{3,})\]/i, // [CODEX] in brackets
    /\(([A-Z0-9]{3,})\)/i, // (CODEX) in parentheses
  ];
  
  for (const pattern of scenePatterns) {
    const match = title.match(pattern);
    if (match) {
      return match[1].toUpperCase();
    }
  }
  
  return null;
}

/**
 * Calculate game priority based on title characteristics
 * Priority 1 (Highest): DLC, Complete/Ultimate/GOTY editions, Definitive editions (or Repacks if preferRepacks is true)
 * Priority 2 (Standard): Regular base game releases
 * Priority 3 (Lowest): Repacks (FitGirl, DODI, etc.) (or non-repacks if preferRepacks is true)
 * @param title - Game title to analyze
 * @param preferRepacks - If true, repacks get priority 1 and everything else gets priority 3
 */
export function calculateGamePriority(title: string, preferRepacks: boolean = false): number {
  const lowerTitle = title.toLowerCase();
  const isRepack = /\b(repack|fitgirl|dodi)\b/i.test(title);
  
  // If user prefers repacks ONLY
  if (preferRepacks) {
    return isRepack ? 1 : 3; // Repacks = priority 1, everything else = priority 3
  }
  
  // Standard priority logic
  // Priority 3: Repacks (lowest priority)
  if (isRepack) {
    return 3;
  }
  
  // Priority 1: DLC, expansions, and premium editions (highest priority)
  if (/\b(dlc|expansion|add-on|addon|season pass)\b/i.test(lowerTitle)) {
    return 1;
  }
  if (/\b(complete|ultimate|goty|game of the year|definitive|gold|royal|special)\b/i.test(lowerTitle)) {
    return 1;
  }
  if (/\b(deluxe|premium|collectors?|limited|enhanced)\b/i.test(lowerTitle)) {
    return 1;
  }
  
  // Priority 2: Standard/base game (default)
  return 2;
}

/**
 * Enhanced game title cleaning that preserves edition information
 * Use this for better edition distinction while still allowing basic matching
 */
export function cleanGameTitlePreserveEdition(title: string): string {
  return decodeHtmlEntities(title)
    // Remove DODI-style leading post number prefix (e.g. "2276- Sniper Elite 5")
    .replace(/^\d+[-–—]\s*/, '')
    // Remove comprehensive piracy/release tags first - most common scene groups
    .replace(/\b(denuvoless|cracked|repack|fitgirl|dodi|empress|codex|skidrow|plaza|rune|tenoke|p2p)\b/gi, '')
    .replace(/\b(cpy|steampunks|ali213|3dm|reloaded|razor1911|prophet|hoodlum|fairlight)\b/gi, '')
    .replace(/\b(darksiders|masquerade|goldberg|ova\sgames|simplex|darkzer0)\b/gi, '')
    .replace(/\b(chronos|flt|unleashed|deviance|vitality|outlaws|tinyiso)\b/gi, '')
    .replace(/\b(hypervisor)\b/gi, '') // Crack types
    
    // Remove release format indicators
    .replace(/\b(free download|full version|complete edition|full game)\b/gi, '')
    .replace(/\b(portable|standalone|multilanguage|multi\slang|english only)\b/gi, '')
    .replace(/\b(gog\sversion|steam\sversion|epic\sversion|origin\sversion)\b/gi, '')
    .replace(/\b(drm\sfree|no\sdrm|steam\srip|gog\srip)\b/gi, '')
    
    // Remove DLC and content indicators  
    .replace(/\b(all dlc|with dlc|dlc included|\+\s*dlc|dlc pack)\b/gi, '')
    .replace(/\b(season pass|deluxe content|bonus content|soundtrack included)\b/gi, '')
    .replace(/\bdlcs?\b/gi, '') // Remove standalone DLC/DLCs tag
    .replace(/\b(expansion pack|expansion|add-on content|add-on|addon|content pack|character pack)\b/gi, "") // Additional content indicators
    
    // Remove installation and format tags
    .replace(/\b(pre-installed|preinstalled|pre\sinstalled)\b/gi, '')
    .replace(/\b(setup|installer|direct\splay|ready\sto\splay)\b/gi, '')
    .replace(/\b(compressed|highly compressed|small size)\b/gi, '')
    .replace(/\b(update \d+|hotfix|patch|day\s?\d+\s?patch)\b/gi, '')
    
    // Remove quality and source indicators
    .replace(/\b(hd|4k|uhd|full\shd|1080p|720p|480p)\b/gi, '')
    .replace(/\b(bluray|blu\sray|dvd\srip|web\srip|cam\srip)\b/gi, '')
    
    // Remove size and format info
    .replace(/\b\d+(\.\d+)?\s?(gb|mb|tb)\b/gi, '') // Remove size info like "5.2 GB"
    .replace(/\b(iso|rar|zip|7z|part\d+)\b/gi, '') // Remove archive formats
    
    // Remove release status and development stage indicators that can mess up matching
    .replace(/\b(early access|early-access)\b/gi, '')
    .replace(/\b(beta|alpha|preview|demo|prototype)\b/gi, '')
    .replace(/\b(early release|early version)\b/gi, '')
    .replace(/\b(closed beta|open beta|public beta)\b/gi, '')
    .replace(/\b(test build|test version|testing)\b/gi, '')
    .replace(/\b(pre-alpha|pre-beta|pre-release)\b/gi, '')
    .replace(/\b(developer build|dev build|internal)\b/gi, '')
    .replace(/\b(work in progress|wip)\b/gi, '')
    .replace(/\b(coming soon|unreleased)\b/gi, '')
    .replace(/\b(steam deck verified|deck verified)\b/gi, '')
    
    // Remove DLC, add-on content, and bonus material indicators
    .replace(/\b(character pack \d*|dlc pack \d*|expansion pack \d*)\b/gi, '')
    .replace(/\b(pre-purchase bonus|pre-order bonus|bonus content)\b/gi, '')
    .replace(/\b(\+\s*all dlc|\+ dlc|with all dlc)\b/gi, '')
    .replace(/\b(season pass|dlc bundle)\b/gi, '')
    
    // PRESERVE edition information - only remove redundant "edition" word
    .replace(/\s+edition\b/gi, '') // "Deluxe Edition" -> "Deluxe"
    
    // Remove complex version patterns - same as main function
    // Letter+digit suffix (e.g. v0.4.1f12) must be consumed whole to avoid leaving orphan digits
    .replace(/v\d+(\.\d+){3,}-[A-Z0-9]+/gi, '') // v2013.012.003.008.007-P2P
    .replace(/v\d+(\.\d+){1,}-[A-Z0-9]+/gi, '') // v1.2-PLAZA, v1.2.3-CODEX
    .replace(/v\d+(\.\d+){2,}[a-z]?\d*/gi, '') // v1.2.3, v1.2.3f12 (2+ dot segments)
    .replace(/v\d+\.\d+[a-z]?\d*/gi, '') // v1.2, v1.2f12 etc
    .replace(/\bversion\s*\d+(\.\d+)*[a-z]?\d*/gi, '') // version 1.2.3, version 1.2.3f12
    .replace(/\bver\.?\s*\d+(\.\d+)*[a-z]?\d*/gi, '') // ver 1.2, ver 1.2.3f12
    .replace(/\bbuild[-\s]*#?\d+/gi, '') // build 20035145, build-22742632
    .replace(/\bb\d{4,}/gi, '') // b20035145 (build numbers)
    .replace(/\bupdate\s*\d+(\.\d+)*/gi, '') // update 1.5
    
    // Remove orphaned version letters/digits at end of titles
    // (e.g. "Game Title f12" left from "Game Title v1.2.3f12" if version regex missed)
    .replace(/\s+[a-h]\d*$/gi, '') // Remove version letter+optional digits at end
    .replace(/\s+[a-h]\d*\s/gi, ' ') // Remove version letter+optional digits in middle
    
    // Remove year tags like (2025), [2024] etc
    .replace(/\(20\d{2}\)/g, '') // (2025)
    .replace(/\[20\d{2}\]/g, '') // [2024]
    
    // Remove bracketed/parenthetical content BEFORE scene groups and + removal
    .replace(/\[[^\]]*\]/g, '')    
    .replace(/\([^)]*\)/g, '')     
    
    // Remove scene groups
    .replace(SCENE_GROUP_SUFFIX, '')
    .toLowerCase()
    
    // Remove trademark symbols
    .replace(/[®™©]/g, '')
    
    // Keep version indicators as they're crucial for edition tracking
    // Don't remove versions - they help distinguish editions
    
    // IMPORTANT: Keep "ZERO" as "zero" when it's likely part of a game name
    .replace(/\b(dragon\s+ball\s+sparking)\s+0\b/gi, '$1 zero') // Special case for Dragon Ball
    
    // Normalize other number words
    .replace(/\bone\b/gi, '1')
    .replace(/\btwo\b/gi, '2')
    .replace(/\bthree\b/gi, '3')
    .replace(/\bfour\b/gi, '4')
    .replace(/\bfive\b/gi, '5')
    .replace(/\bsix\b/gi, '6')
    .replace(/\bseven\b/gi, '7')
    .replace(/\beight\b/gi, '8')
    .replace(/\bnine\b/gi, '9')
    
    // Normalize roman numerals to numbers
    .replace(/\bii\b/gi, '2')
    .replace(/\biii\b/gi, '3')
    .replace(/\biv\b/gi, '4')
    .replace(/\bv\b(?!\w)/gi, '5')
    .replace(/\bvi\b/gi, '6')
    .replace(/\bvii\b/gi, '7')
    .replace(/\bviii\b/gi, '8')
    .replace(/\bix\b/gi, '9')
    .replace(/\bx\b(?!\w)/gi, '10')
    
    // Normalize common variations
    .replace(/\band\b/gi, '&')
    .replace(/\bvs\.?\b/gi, 'vs')
    .replace(/\bof the\b/gi, 'of')
    
    // Normalize apostrophes and dashes
    .replace(/[\u2018\u2019\u2032'"`]/g, '')
    .replace(/[-:]/g, ' ')
    
    // Remove special characters and normalize
    .replace(/[^\w\s&]/g, ' ')       
    .replace(/\s+/g, ' ')          
    .trim()
    // Normalize trailing sequel numerals like "Schedule I" -> "schedule 1".
    .replace(/\b(xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)\b(?=\s*$)/i, (match) => {
      const mapped = TRAILING_ROMAN_TO_ARABIC[match.toLowerCase()];
      return mapped || match;
    });
}

/**
 * Decode HTML entities to proper characters
 * @param text - Text containing HTML entities
 * @returns Decoded text with proper characters
 */
export function decodeHtmlEntities(text: string): string {
  if (!text) return text;

  // Decoder that handles double-encoded entities (e.g. `&amp;#8211;`) by
  // decoding &amp; FIRST so the inner entity becomes visible, then looping
  // until the output stabilizes. Without this, WordPress titles like
  // "Avatar: Frontiers of Pandora &amp;#8211; Gold Edition" would only get
  // half-decoded and leak literal "8211" into cleaned titles, breaking Steam
  // similarity matching.
  const manualPass = (s: string) =>
    s
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#x([a-fA-F0-9]+);/g, (m, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      })
      .replace(/&#(\d+);/g, (m, dec) => {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      });

  if (typeof document !== 'undefined') {
    // Client-side: textarea-based decoding handles named entities natively,
    // but we still manually loop in case of double-encoding.
    const decode = (s: string) => {
      const textarea = document.createElement('textarea');
      textarea.innerHTML = s;
      return textarea.value;
    };
    let prev = text;
    for (let i = 0; i < 3; i++) {
      const next = decode(prev);
      if (next === prev) return next;
      prev = next;
    }
    return prev;
  }

  let prev = text;
  for (let i = 0; i < 3; i++) {
    const next = manualPass(prev);
    if (next === prev) return next;
    prev = next;
  }
  return prev;
}

/**
 * Calculate similarity between two game titles
 * Enhanced version with improved normalization for number/word variations
 */
export function calculateGameSimilarity(title1: string, title2: string): number {
  const cleanTitle = cleanGameTitle;

  const clean1 = cleanTitle(title1);
  const clean2 = cleanTitle(title2);

  // A title that cleans to nothing would otherwise be a substring of every other.
  if (!clean1 || !clean2) return 0;

  if (clean1 === clean2) return 1.0;
  
  // Enhanced normalization for better matching
  const normalize = (str: string) => {
    return str
      .toLowerCase()
      .replace(/[\u2018\u2019\u2032'"`]/g, '') // Remove apostrophes/quotes: "Marvel's" -> "Marvels"
      .replace(/[-:]/g, ' ')         // Convert dashes/colons to spaces: "Spider-Man" -> "Spider Man"
      .replace(/\s+/g, ' ')          // Normalize whitespace
      .trim();
  };
  
  const norm1 = normalize(clean1);
  const norm2 = normalize(clean2);
  
  // Check normalized versions
  if (norm1 === norm2) return 1.0;
  
  // Exact substring matches (high score)
  if (norm1.includes(norm2) || norm2.includes(norm1)) {
    const shorter = Math.min(norm1.length, norm2.length);
    const longer = Math.max(norm1.length, norm2.length);
    return Math.max(0.85, shorter / longer * 0.95); // Ensure high scores for substring matches
  }
  
  // Word-based similarity with enhanced scoring
  const words1 = norm1.split(/\s+/).filter(word => word.length > 0);
  const words2 = norm2.split(/\s+/).filter(word => word.length > 0);
  
  if (words1.length === 0 || words2.length === 0) return 0;
  
  // Calculate exact word matches
  const exactMatches = words1.filter(word => words2.includes(word));
  
  // Calculate fuzzy matches for common variations
  let fuzzyMatches = 0;
  for (const word1 of words1) {
    for (const word2 of words2) {
      if (!exactMatches.includes(word1) && !exactMatches.includes(word2)) {
        // Check for partial matches on longer words
        if (word1.length >= 4 && word2.length >= 4) {
          if (word1.includes(word2) || word2.includes(word1)) {
            fuzzyMatches += 0.7; // Partial credit for fuzzy matches
            break;
          }
        }
        
        // Special handling for common variations
        if ((word1 === 'marvels' && word2 === 'marvel') || 
            (word1 === 'marvel' && word2 === 'marvels')) {
          fuzzyMatches += 0.9; // High score for possessive variations
          break;
        }
        
        // Handle number/word variations
        const numberWords = {
          '1': 'one', '2': 'two', '3': 'three', '4': 'four', '5': 'five',
          '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine', '10': 'ten'
        };
        
        for (const [num, word] of Object.entries(numberWords)) {
          if ((word1 === num && word2 === word) || (word1 === word && word2 === num)) {
            fuzzyMatches += 0.95; // Very high score for number/word matches
            break;
          }
        }
      }
    }
  }
  
  const totalMatches = exactMatches.length + fuzzyMatches;
  const union = Array.from(new Set([...words1, ...words2]));
  const jaccard = totalMatches / union.length;
  
  // Boost score for games with similar word count
  const wordCountSimilarity = 1 - Math.abs(words1.length - words2.length) / Math.max(words1.length, words2.length);
  
  // Enhanced scoring with higher weight on word matches
  return Math.min(1.0, (jaccard * 0.85) + (wordCountSimilarity * 0.15));
}

/**
 * Calculate confidence score based on various factors
 */
function calculateConfidence(searchTitle: string, steamGame: SteamGameResult): number {
  let confidence = 0.5; // Base confidence
  
  // Boost for exact name match
  if (searchTitle.toLowerCase().trim() === steamGame.name.toLowerCase().trim()) {
    confidence += 0.4;
  }
  
  // Boost for games (vs DLC/demos)
  if (steamGame.type === 'game') {
    confidence += 0.2;
  }
  
  // Boost for games with good metadata
  if (steamGame.developers && steamGame.developers.length > 0) {
    confidence += 0.1;
  }
  
  if (steamGame.release_date && !steamGame.release_date.coming_soon) {
    confidence += 0.1;
  }
  
  // Boost for popular games (if SteamSpy data is available)
  if (steamGame.owners) {
    const ownersNum = parseInt(steamGame.owners.replace(/[^\d]/g, '')) || 0;
    if (ownersNum > 100000) confidence += 0.1;
    if (ownersNum > 1000000) confidence += 0.1;
  }
  
  // Boost for highly rated games
  if (steamGame.userscore && steamGame.userscore > 80) {
    confidence += 0.1;
  }
  
  if (steamGame.metacritic && steamGame.metacritic.score > 70) {
    confidence += 0.1;
  }
  
  return Math.min(confidence, 1.0); // Cap at 1.0
}

/**
 * Extract potential Steam App ID from various sources
 * @param text - Text that might contain a Steam App ID
 * @returns string | null
 */
export function extractSteamAppId(text: string): string | null {
  // Common Steam URL patterns
  const steamUrlPatterns = [
    /store\.steampowered\.com\/app\/(\d+)/i,
    /steamcommunity\.com\/app\/(\d+)/i,
    /steam:\/\/run\/(\d+)/i,
  ];
  
  for (const pattern of steamUrlPatterns) {
    const match = text.match(pattern);
    if (match) {
      return match[1];
    }
  }
  
  // Look for standalone App IDs (6-7 digit numbers)
  const appIdMatch = text.match(/\b(\d{6,7})\b/);
  if (appIdMatch) {
    return appIdMatch[1];
  }
  
  return null;
}

/**
 * Clear the Steam API cache (useful for testing or memory management)
 */
export function clearSteamCache(): void {
  steamCache.clear();
}

/**
 * Get cache statistics
 */
export function getSteamCacheStats(): { size: number; keys: string[] } {
  return {
    size: steamCache.size,
    keys: Array.from(steamCache.keys())
  };
}

/**
 * Detect if two game titles are potentially related (sequel, variant, or expansion)
 * Returns true if one title is a subset of another with extra words
 * Example: "Assetto Corsa" and "Assetto Corsa Evo" would return true
 */
export function areTitlesRelated(title1: string, title2: string): boolean {
  const clean1 = title1.toLowerCase().trim();
  const clean2 = title2.toLowerCase().trim();
  
  // Don't compare identical titles
  if (clean1 === clean2) {
    return false;
  }
  
  const words1 = clean1.split(/\s+/);
  const words2 = clean2.split(/\s+/);
  
  // Both titles must have at least 2 words to be considered related
  // This prevents single-word games like "Dusk" from matching "Before Dusk", "Dusk Chronicles", etc.
  if (words1.length < 2 || words2.length < 2) {
    return false;
  }
  
  // The shorter title must be at least 2 words for subset matching
  const shorter = words1.length <= words2.length ? words1 : words2;
  const longer = words1.length <= words2.length ? words2 : words1;
  
  // Don't trigger if lengths are equal (they'd need to be exactly the same words, already caught above)
  if (shorter.length === longer.length) {
    return false;
  }
  
  // Require the shorter title to match at least 2 words in the longer title
  if (shorter.length < 2) {
    return false;
  }
  
  // Check if one set of words is a subset of the other
  // This handles cases like "Assetto Corsa" vs "Assetto Corsa Evo"
  const isSubset = (shorter: string[], longer: string[]): boolean => {
    // All words from shorter must appear in order in longer
    let longerIndex = 0;
    for (const word of shorter) {
      let found = false;
      for (let i = longerIndex; i < longer.length; i++) {
        if (longer[i] === word) {
          found = true;
          longerIndex = i + 1;
          break;
        }
      }
      if (!found) {
        return false;
      }
    }
    return true;
  };
  
  // Check: shorter must be a subset of longer
  return isSubset(shorter, longer);
}

/**
 * Differentiate between related games using Steam API
 * Returns Steam App IDs and names for both games, or null if they can't be differentiated
 */
export async function differentiateRelatedGames(
  title1: string, 
  title2: string
): Promise<{
  game1: { appId: string; name: string; } | null;
  game2: { appId: string; name: string; } | null;
  areDistinct: boolean;
} | null> {
  try {
    // Search for both games on Steam
    const [results1, results2] = await Promise.all([
      searchSteamGames(title1, 5),
      searchSteamGames(title2, 5)
    ]);
    
    if (results1.results.length === 0 || results2.results.length === 0) {
      return null;
    }
    
    // Get the best matches for each
    const bestMatch1 = results1.results[0];
    const bestMatch2 = results2.results[0];
    
    // Check if they have different Steam App IDs (meaning they are distinct games)
    const areDistinct = bestMatch1.appid !== bestMatch2.appid;
    
    return {
      game1: {
        appId: bestMatch1.appid,
        name: bestMatch1.name
      },
      game2: {
        appId: bestMatch2.appid,
        name: bestMatch2.name
      },
      areDistinct
    };
    
  } catch (error) {
    console.error('Error differentiating related games:', error);
    return null;
  }
}

/**
 * Check if a new game being tracked conflicts with existing tracked games
 * If conflict detected, uses Steam API to differentiate
 */
export async function detectAndResolveGameConflicts(
  newGameTitle: string,
  existingGameTitles: Array<{ title: string; steamAppId?: number; cleanedTitle?: string }>
): Promise<{
  hasConflict: boolean;
  conflictingGame?: { title: string; steamAppId?: number };
  resolvedSteamAppId?: string;
  resolvedSteamName?: string;
  needsSteamVerification: boolean;
}> {
  const cleanNewTitle = cleanGameTitle(newGameTitle);
  
  // Check for related titles among existing games
  for (const existingGame of existingGameTitles) {
    const cleanExistingTitle = existingGame.cleanedTitle || cleanGameTitle(existingGame.title);
    
    // Check if titles are related (one is subset of another)
    if (areTitlesRelated(cleanNewTitle, cleanExistingTitle)) {
      console.log(`🔍 Detected related games: "${newGameTitle}" vs "${existingGame.title}"`);
      
      // If existing game has Steam App ID, differentiate using Steam
      if (existingGame.steamAppId) {
        console.log(`📊 Using Steam to differentiate...`);
        
        const differentiation = await differentiateRelatedGames(newGameTitle, existingGame.title);
        
        if (differentiation && differentiation.areDistinct) {
          console.log(`✅ Games are distinct:`);
          console.log(`  - "${differentiation.game1?.name}" (${differentiation.game1?.appId})`);
          console.log(`  - "${differentiation.game2?.name}" (${differentiation.game2?.appId})`);
          
          // Return the Steam info for the new game
          return {
            hasConflict: false, // Not a conflict, they're distinct games
            needsSteamVerification: false,
            resolvedSteamAppId: differentiation.game1?.appId,
            resolvedSteamName: differentiation.game1?.name
          };
        }
      } else {
        // Existing game doesn't have Steam verification, need it for both
        console.log(`⚠️ Conflict detected but existing game "${existingGame.title}" lacks Steam verification`);
        
        const differentiation = await differentiateRelatedGames(newGameTitle, existingGame.title);
        
        if (differentiation && differentiation.areDistinct) {
          console.log(`✅ Games are distinct (Steam verification recommended for both):`);
          console.log(`  - "${differentiation.game1?.name}" (${differentiation.game1?.appId})`);
          console.log(`  - "${differentiation.game2?.name}" (${differentiation.game2?.appId})`);
          
          return {
            hasConflict: false,
            needsSteamVerification: true,
            conflictingGame: existingGame,
            resolvedSteamAppId: differentiation.game1?.appId,
            resolvedSteamName: differentiation.game1?.name
          };
        } else if (differentiation && !differentiation.areDistinct) {
          // Steam confirmed they're the same game
          return {
            hasConflict: true,
            conflictingGame: existingGame,
            needsSteamVerification: false
          };
        } else {
          // Steam API failed - allow tracking (don't block just because Steam is unavailable)
          console.log(`⚠️ Steam differentiation unavailable, allowing tracking for "${newGameTitle}"`);
          return {
            hasConflict: false,
            needsSteamVerification: true,
            conflictingGame: existingGame
          };
        }
      }
    }
  }
  
  // No conflicts detected
  return {
    hasConflict: false,
    needsSteamVerification: false
  };
}
