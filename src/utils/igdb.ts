// IGDB (Internet Game Database) integration
// For finding unreleased and upcoming games that aren't on piracy sites yet

interface IGDBGame {
  id: number;
  name: string;
  summary?: string;
  cover?: {
    id: number;
    url: string;
  };
  first_release_date?: number;
  release_dates?: Array<{
    id: number;
    date: number;
    platform: number;
    region: number;
  }>;
  genres?: Array<{
    id: number;
    name: string;
  }>;
  platforms?: Array<{
    id: number;
    name: string;
  }>;
  url?: string;
}

interface IGDBSearchResult {
  id: string;
  title: string;
  description: string;
  image?: string;
  releaseDate?: string;
  genres?: string[];
  platforms?: string[];
  url?: string;
}

export type { IGDBSearchResult };

const IGDB_CLIENT_ID = process.env.IGDB_CLIENT_ID;
const IGDB_ACCESS_TOKEN = process.env.IGDB_ACCESS_TOKEN;

let cachedToken: { value: string; expiresAt: number } | null = null;

async function getIGDBToken(): Promise<string> {
  if (IGDB_ACCESS_TOKEN) {
    return IGDB_ACCESS_TOKEN;
  }
  if (cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.value;
  }

  // If no stored token, get a new one using Client Credentials flow
  const clientId = IGDB_CLIENT_ID;
  const clientSecret = process.env.IGDB_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error('IGDB credentials not configured. Please set IGDB_CLIENT_ID and IGDB_CLIENT_SECRET environment variables.');
  }

  const tokenResponse = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }),
  });

  if (!tokenResponse.ok) {
    throw new Error('Failed to get IGDB access token');
  }

  const tokenData = await tokenResponse.json();
  // Twitch app tokens last ~60 days; reuse until a minute before expiry
  // instead of minting a new one on every IGDB call.
  cachedToken = {
    value: tokenData.access_token,
    expiresAt: Date.now() + Math.max(60, Number(tokenData.expires_in) || 3600) * 1000 - 60_000,
  };
  return tokenData.access_token;
}

export interface IGDBRatings {
  name: string;
  url?: string;
  /** IGDB user rating, 0-100. */
  userRating?: number;
  userRatingCount?: number;
  /** Critic (aggregated) rating, 0-100. */
  criticRating?: number;
  criticRatingCount?: number;
}

const RATINGS_TTL_MS = 24 * 60 * 60 * 1000;
const ratingsCache = new Map<string, { at: number; value: IGDBRatings | null }>();

/**
 * IGDB's user and critic ratings for a Steam app, looked up through IGDB's
 * Steam external-game mapping (exact, no title guessing). Cached 24 h.
 */
export async function getIGDBRatingsBySteamAppId(appid: string | number): Promise<IGDBRatings | null> {
  const key = String(appid).trim();
  if (!/^\d+$/.test(key) || !IGDB_CLIENT_ID) return null;
  const cached = ratingsCache.get(key);
  if (cached && Date.now() - cached.at < RATINGS_TTL_MS) return cached.value;

  let value: IGDBRatings | null = null;
  try {
    const token = await getIGDBToken();
    const response = await fetch('https://api.igdb.com/v4/external_games', {
      method: 'POST',
      headers: { 'Client-ID': IGDB_CLIENT_ID, 'Authorization': `Bearer ${token}`, 'Content-Type': 'text/plain' },
      // external_game_source 1 = Steam (the older `category` field is deprecated).
      body: `fields game.name,game.url,game.rating,game.rating_count,game.aggregated_rating,game.aggregated_rating_count; where uid = "${key}" & external_game_source = 1; limit 5;`,
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401) cachedToken = null; // expired: mint a new one next time
    if (!response.ok) return null; // transient: don't cache the miss
    const rows: Array<{ game?: { name?: string; url?: string; rating?: number; rating_count?: number; aggregated_rating?: number; aggregated_rating_count?: number } }> = await response.json();
    // Prefer the mapped game that actually has ratings.
    const game = rows.map(r => r.game).find(g => g && (g.rating || g.aggregated_rating)) || rows[0]?.game;
    if (game && (game.rating || game.aggregated_rating)) {
      value = {
        name: game.name || '',
        url: game.url,
        userRating: game.rating ? Math.round(game.rating) : undefined,
        userRatingCount: game.rating_count,
        criticRating: game.aggregated_rating ? Math.round(game.aggregated_rating) : undefined,
        criticRatingCount: game.aggregated_rating_count,
      };
    }
  } catch {
    return null;
  }
  ratingsCache.set(key, { at: Date.now(), value });
  if (ratingsCache.size > 2000) ratingsCache.delete(ratingsCache.keys().next().value as string);
  return value;
}

export async function searchIGDB(query: string): Promise<IGDBSearchResult[]> {
  try {
    const accessToken = await getIGDBToken();
    const clientId = IGDB_CLIENT_ID;

    if (!clientId) {
      throw new Error('IGDB_CLIENT_ID not configured');
    }

    console.log(`[IGDB] Searching for: "${query}"`);

    // Try multiple search approaches for better results
    const searchApproaches = [
      // Approach 1: Basic search with minimal filters
      {
        name: 'basic_search',
        query: `search "${query}"; fields name,summary,cover.url,first_release_date,release_dates.date,release_dates.platform,genres.name,platforms.name,url; limit 10;`
      },
      // Approach 2: Name-based wildcard search (most flexible)
      {
        name: 'wildcard_search',
        query: `fields name,summary,cover.url,first_release_date,release_dates.date,release_dates.platform,genres.name,platforms.name,url; where name ~ *"${query}"*; limit 10;`
      },
      // Approach 3: Exact name search 
      {
        name: 'exact_search',
        query: `fields name,summary,cover.url,first_release_date,release_dates.date,release_dates.platform,genres.name,platforms.name,url; where name = "${query}"; limit 10;`
      },
      // Approach 4: Search with category filter (main games only)
      {
        name: 'category_filtered',
        query: `search "${query}"; fields name,summary,cover.url,first_release_date,release_dates.date,release_dates.platform,genres.name,platforms.name,url; where category = 0; limit 10;`
      }
    ];

    // eslint-disable-next-line prefer-const
    let allResults: IGDBGame[] = [];

    for (const approach of searchApproaches) {
      try {
        console.log(`[IGDB] Trying ${approach.name} approach...`);
        
        const response = await fetch('https://api.igdb.com/v4/games', {
          method: 'POST',
          headers: {
            'Client-ID': clientId,
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'text/plain',
          },
          body: approach.query,
        });

        if (!response.ok) {
          console.log(`[IGDB] ${approach.name} failed: ${response.status} ${response.statusText}`);
          continue;
        }

        const games: IGDBGame[] = await response.json();
        console.log(`[IGDB] ${approach.name} returned ${games.length} results`);
        
        if (games.length > 0) {
          // Add unique games to results (avoid duplicates)
          const newGames = games.filter(game => 
            !allResults.some(existing => existing.id === game.id)
          );
          allResults.push(...newGames);
          
          // If we found results with the basic or category search, use those primarily
          if (approach.name === 'basic_search' || approach.name === 'category_filtered') {
            break;
          }
        }
      } catch (err) {
        console.log(`[IGDB] ${approach.name} error:`, err);
        continue;
      }
    }

    console.log(`[IGDB] Total unique results found: ${allResults.length}`);

    const results = allResults.map(game => ({
      id: `igdb_${game.id}`,
      title: game.name,
      description: game.summary || 'No description available',
      image: game.cover?.url ? `https:${game.cover.url.replace('t_thumb', 't_cover_big')}` : undefined,
      releaseDate: game.first_release_date ? new Date(game.first_release_date * 1000).toISOString() : undefined,
      genres: game.genres?.map(g => g.name) || [],
      platforms: game.platforms?.map(p => p.name) || [],
      url: game.url
    }));

    // Log the results for debugging
    results.forEach((game, index) => {
      console.log(`[IGDB] Result ${index + 1}: "${game.title}" (ID: ${game.id})`);
    });

    return results;

  } catch (error) {
    console.error('IGDB search error:', error);
    return [];
  }
}

export async function getIGDBGameDetails(igdbId: number): Promise<IGDBSearchResult | null> {
  try {
    const accessToken = await getIGDBToken();
    const clientId = IGDB_CLIENT_ID;

    if (!clientId) {
      throw new Error('IGDB_CLIENT_ID not configured');
    }

    const response = await fetch('https://api.igdb.com/v4/games', {
      method: 'POST',
      headers: {
        'Client-ID': clientId,
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'text/plain',
      },
      body: `
        where id = ${igdbId};
        fields name,summary,cover.url,first_release_date,release_dates.date,release_dates.platform,genres.name,platforms.name,url;
        limit 1;
      `,
    });

    if (!response.ok) {
      throw new Error(`IGDB API error: ${response.status} ${response.statusText}`);
    }

    const games: IGDBGame[] = await response.json();
    
    if (games.length === 0) {
      return null;
    }

    const game = games[0];
    return {
      id: `igdb_${game.id}`,
      title: game.name,
      description: game.summary || 'No description available',
      image: game.cover?.url ? `https:${game.cover.url.replace('t_thumb', 't_cover_big')}` : undefined,
      releaseDate: game.first_release_date ? new Date(game.first_release_date * 1000).toISOString() : undefined,
      genres: game.genres?.map(g => g.name) || [],
      platforms: game.platforms?.map(p => p.name) || [],
      url: game.url
    };

  } catch (error) {
    console.error('IGDB game details error:', error);
    return null;
  }
}

// Lightweight image-only cache: title → cover URL (or null if we've tried
// recently and got nothing). Entries with a `url` live for the source's long
// TTL; null entries live for a short TTL so a transient IGDB/RAWG failure
// doesn't lock the title out until the whole recent-uploads cache expires.
const gameImageCache = new Map<string, { url: string | null; timestamp: number }>();
const IGDB_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours for IGDB results
const RAWG_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 1 week for RAWG results (20k req/month limit)
const IMAGE_MISS_TTL = 10 * 60 * 1000; // 10 minutes for null entries — retry periodically

const RAWG_API_KEY = process.env.RAWG_API_KEY;

/**
 * Try RAWG.io as a fallback image source.
 * Results cached for 1 week to conserve the 20k monthly request limit.
 */
async function resolveRAWGImage(title: string): Promise<string | null> {
  if (!RAWG_API_KEY) {
    console.warn('[RAWG] RAWG_API_KEY not configured, skipping fallback');
    return null;
  }

  console.log(`[RAWG] Trying fallback for "${title}"...`);
  try {
    const response = await fetch(
      `https://api.rawg.io/api/games?key=${RAWG_API_KEY}&search=${encodeURIComponent(title)}&page_size=3`,
      { signal: AbortSignal.timeout(8000) }
    );

    if (!response.ok) {
      console.warn(`[RAWG] Search failed for "${title}": ${response.status}`);
      return null;
    }

    const data: { results: { name: string; background_image: string | null }[] } = await response.json();
    const withImage = data.results?.find(g => g.background_image);
    if (withImage?.background_image) {
      console.log(`[RAWG] Resolved image for "${title}": ${withImage.name}`);
      return withImage.background_image;
    }
    return null;
  } catch (err) {
    console.warn(`[RAWG] Error for "${title}":`, err);
    return null;
  }
}

/**
 * Forget every cached image miss (null entries). Successful image hits stay
 * in cache. Used by the /api/games/recent reverify path to force another
 * IGDB/RAWG attempt for titles whose previous lookups returned nothing.
 */
export function clearNegativeImageCache(): number {
  let removed = 0;
  for (const [key, entry] of gameImageCache) {
    if (!entry.url) {
      gameImageCache.delete(key);
      removed++;
    }
  }
  return removed;
}

/**
 * Resolve a game image — tries IGDB first, then RAWG as fallback. Successful
 * lookups are cached for the provider's long TTL; misses are cached briefly
 * (IMAGE_MISS_TTL) so we don't retry every second but still give titles a
 * chance to resolve when the next enrichment pass runs a few minutes later.
 */
export async function resolveIGDBImage(title: string): Promise<string | null> {
  const cacheKey = title.toLowerCase().trim();
  if (!cacheKey) return null;

  const cached = gameImageCache.get(cacheKey);
  if (cached) {
    const ttl = !cached.url
      ? IMAGE_MISS_TTL
      : cached.url.includes('rawg.io')
        ? RAWG_CACHE_TTL
        : IGDB_CACHE_TTL;
    if ((Date.now() - cached.timestamp) < ttl) {
      return cached.url;
    }
  }

  // --- Try IGDB first ---
  const accessToken = await getIGDBToken();
  const clientId = IGDB_CLIENT_ID;

  if (clientId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch('https://api.igdb.com/v4/games', {
          method: 'POST',
          headers: {
            'Client-ID': clientId,
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'text/plain',
          },
          body: `search "${title}"; fields name,cover.url; limit 5;`,
        });

        if (response.status === 429) {
          const wait = Math.pow(2, attempt + 1) * 1000;
          console.warn(`[IGDB] Rate limited for "${title}", waiting ${wait}ms (attempt ${attempt + 1}/3)`);
          await new Promise(r => setTimeout(r, wait));
          continue;
        }

        if (!response.ok) {
          console.warn(`[IGDB] Image resolve failed for "${title}": ${response.status}`);
          break; // Fall through to RAWG
        }

        const games: { id: number; name: string; cover?: { url: string } }[] = await response.json();
        const withCover = games.find(g => g.cover?.url);
        const imageUrl = withCover?.cover?.url
          ? `https:${withCover.cover.url.replace('t_thumb', 't_cover_big')}`
          : null;

        if (imageUrl) {
          console.log(`[IGDB] Resolved image for "${title}": ${withCover?.name}`);
          gameImageCache.set(cacheKey, { url: imageUrl, timestamp: Date.now() });
          return imageUrl;
        }
        console.log(`[IGDB] No cover found for "${title}", falling back to RAWG`);
        break; // No cover found on IGDB, fall through to RAWG
      } catch (err) {
        if (attempt === 2) {
          console.warn(`[IGDB] Image resolve error for "${title}" after 3 attempts:`, err);
          break; // Fall through to RAWG
        }
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  // --- Fallback to RAWG ---
  const rawgImage = await resolveRAWGImage(title);
  if (rawgImage) {
    gameImageCache.set(cacheKey, { url: rawgImage, timestamp: Date.now() });
    return rawgImage;
  }

  // Remember the miss briefly so we don't stampede the same APIs on every
  // refresh; the next enrichment pass will re-attempt once IMAGE_MISS_TTL
  // elapses.
  gameImageCache.set(cacheKey, { url: null, timestamp: Date.now() });
  return null;
}
// ── IGDB-backed game pages (games with no Steam app, e.g. recomps) ────────

async function igdbPost<T>(endpoint: string, body: string): Promise<T | null> {
  if (!IGDB_CLIENT_ID) return null;
  try {
    const token = await getIGDBToken();
    const response = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
      method: 'POST',
      headers: { 'Client-ID': IGDB_CLIENT_ID, 'Authorization': `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body,
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 401) cachedToken = null;
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

/** IGDB image URL at a given size (`t_cover_big`, `t_screenshot_big`, `t_1080p`...). */
function igdbImage(url: string | undefined, size: string): string | undefined {
  if (!url) return undefined;
  const full = url.startsWith('//') ? `https:${url}` : url;
  return full.replace(/t_[a-z0-9_]+/, size);
}

export interface IGDBGamePage {
  id: number;
  name: string;
  slug?: string;
  url?: string;
  summary?: string;
  storyline?: string;
  cover?: string;
  background?: string;
  screenshots: Array<{ id: number; path_thumbnail: string; path_full: string }>;
  genres: string[];
  platforms: string[];
  developers: string[];
  publishers: string[];
  releaseDate?: string;
  /** Steam app ID when IGDB maps this game to Steam. */
  steamAppId?: number;
  ratings: IGDBRatings | null;
}

const GAME_PAGE_FIELDS = [
  'name', 'slug', 'url', 'summary', 'storyline', 'first_release_date',
  'cover.url', 'screenshots.id', 'screenshots.url', 'artworks.url',
  'genres.name', 'platforms.name',
  'involved_companies.company.name', 'involved_companies.developer', 'involved_companies.publisher',
  'rating', 'rating_count', 'aggregated_rating', 'aggregated_rating_count',
  'external_games.uid', 'external_games.external_game_source',
].join(',');

interface RawIGDBGame {
  id: number;
  name: string;
  slug?: string;
  url?: string;
  summary?: string;
  storyline?: string;
  first_release_date?: number;
  cover?: { url?: string };
  screenshots?: Array<{ id: number; url?: string }>;
  artworks?: Array<{ url?: string }>;
  genres?: Array<{ name?: string }>;
  platforms?: Array<{ name?: string }>;
  involved_companies?: Array<{ company?: { name?: string }; developer?: boolean; publisher?: boolean }>;
  rating?: number;
  rating_count?: number;
  aggregated_rating?: number;
  aggregated_rating_count?: number;
  external_games?: Array<{ uid?: string; external_game_source?: number }>;
}

function toGamePage(g: RawIGDBGame): IGDBGamePage {
  const names = (list?: Array<{ name?: string }>) => (list || []).map(x => x.name || '').filter(Boolean);
  const companies = (role: 'developer' | 'publisher') =>
    (g.involved_companies || []).filter(c => c[role]).map(c => c.company?.name || '').filter(Boolean);
  const steam = (g.external_games || []).find(e => e.external_game_source === 1 && /^\d+$/.test(e.uid || ''));
  const shots = (g.screenshots || []).filter(s => s.url);
  return {
    id: g.id,
    name: g.name,
    slug: g.slug,
    url: g.url,
    summary: g.summary,
    storyline: g.storyline,
    cover: igdbImage(g.cover?.url, 't_cover_big'),
    background: igdbImage(g.artworks?.[0]?.url || shots[0]?.url, 't_1080p'),
    screenshots: shots.map(s => ({
      id: s.id,
      path_thumbnail: igdbImage(s.url, 't_screenshot_med') || '',
      path_full: igdbImage(s.url, 't_1080p') || '',
    })),
    genres: names(g.genres),
    platforms: names(g.platforms),
    developers: companies('developer'),
    publishers: companies('publisher'),
    releaseDate: g.first_release_date
      ? new Date(g.first_release_date * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      : undefined,
    steamAppId: steam ? Number(steam.uid) : undefined,
    ratings: g.rating || g.aggregated_rating ? {
      name: g.name,
      url: g.url,
      userRating: g.rating ? Math.round(g.rating) : undefined,
      userRatingCount: g.rating_count,
      criticRating: g.aggregated_rating ? Math.round(g.aggregated_rating) : undefined,
      criticRatingCount: g.aggregated_rating_count,
    } : null,
  };
}

const pageCache = new Map<string, { at: number; value: IGDBGamePage | null }>();

/** Everything the game page needs for one IGDB game. Cached 24 h. */
export async function getIGDBGamePage(id: number): Promise<IGDBGamePage | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const key = `id:${id}`;
  const cached = pageCache.get(key);
  if (cached && Date.now() - cached.at < RATINGS_TTL_MS) return cached.value;
  const rows = await igdbPost<RawIGDBGame[]>('games', `fields ${GAME_PAGE_FIELDS}; where id = ${id}; limit 1;`);
  if (rows === null) return null; // transient: don't cache
  const value = rows[0] ? toGamePage(rows[0]) : null;
  pageCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * The IGDB game a release title refers to, or null when nothing matches
 * closely enough. Picks the best-named result, not just IGDB's first hit,
 * so "Mario Kart World" doesn't land on a different Mario Kart.
 */
export async function findIGDBGameByTitle(
  title: string,
  similarity: (a: string, b: string) => number,
): Promise<{ id: number; steamAppId?: number } | null> {
  const query = title.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!query) return null;
  const key = `t:${query.toLowerCase()}`;
  const cached = pageCache.get(key);
  if (cached && Date.now() - cached.at < RATINGS_TTL_MS) {
    return cached.value ? { id: cached.value.id, steamAppId: cached.value.steamAppId } : null;
  }
  const rows = await igdbPost<RawIGDBGame[]>(
    'games',
    `search "${query}"; fields ${GAME_PAGE_FIELDS}; limit 10;`,
  );
  if (rows === null) return null;
  let best: { game: RawIGDBGame; score: number } | null = null;
  for (const game of rows) {
    const score = similarity(query, game.name || '');
    if (!best || score > best.score) best = { game, score };
  }
  const value = best && best.score >= 0.85 ? toGamePage(best.game) : null;
  pageCache.set(key, { at: Date.now(), value });
  if (value) pageCache.set(`id:${value.id}`, { at: Date.now(), value });
  return value ? { id: value.id, steamAppId: value.steamAppId } : null;
}
