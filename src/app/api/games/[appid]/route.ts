import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '../../../../lib/auth';
import { TrackedGame } from '../../../../lib/models';
import connectDB from '../../../../lib/db';
import { getIGDBGamePage, getIGDBRatingsBySteamAppId, resolveIGDBImage } from '../../../../utils/igdb';
import { getSteamAppDetails } from '../../../../utils/steamApi';

interface SteamSpyData {
  appid: number;
  name: string;
  developer?: string;
  publisher?: string;
  score_rank?: string;
  positive?: number;
  negative?: number;
  userscore?: number;
  owners?: string;
  average_forever?: number;
  average_2weeks?: number;
  median_forever?: number;
  median_2weeks?: number;
  price?: string;
  initialprice?: string;
  discount?: string;
  ccu?: number;
  languages?: string;
  genre?: string;
  tags?: Record<string, number>;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface SteamGameDetails {
  [appid: string]: {
    success: boolean;
    data?: {
      type: string;
      name: string;
      steam_appid: number;
      required_age: number;
      is_free: boolean;
      detailed_description: string;
      about_the_game: string;
      short_description: string;
      header_image: string;
      background: string;
      background_raw: string;
      screenshots?: Array<{
        id: number;
        path_thumbnail: string;
        path_full: string;
      }>;
      movies?: Array<{
        id: number;
        name: string;
        thumbnail: string;
        webm?: { 480?: string; max?: string };
        mp4?: { 480?: string; max?: string };
        hls_h264?: string;
        dash_h264?: string;
        dash_av1?: string;
      }>;
      developers?: string[];
      publishers?: string[];
      release_date: {
        coming_soon: boolean;
        date: string;
      };
      platforms: {
        windows: boolean;
        mac: boolean;
        linux: boolean;
      };
      metacritic?: {
        score: number;
        url: string;
      };
      categories?: Array<{ id: number; description: string }>;
      genres?: Array<{ id: string; description: string }>;
      price_overview?: {
        currency: string;
        initial: number;
        final: number;
        discount_percent: number;
        initial_formatted: string;
        final_formatted: string;
      };
    };
  };
}

interface SteamReviewSummary {
  /** Steam's own label, e.g. "Very Positive". */
  label: string;
  positive: number;
  total: number;
  /** 0-100, rounded. */
  percent: number;
  source: 'steam' | 'steamspy';
}

const REVIEW_TTL_MS = 6 * 60 * 60 * 1000;
const reviewCache = new Map<string, { at: number; value: SteamReviewSummary | null }>();

/**
 * Steam's all-time user review summary (all languages), the numbers shown on
 * the store page. Uses the store browse API: the old /appreviews JSON endpoint
 * now just redirects to the store front. Cached for 6 h; null when unavailable.
 */
async function fetchSteamReviews(appid: string): Promise<SteamReviewSummary | null> {
  const cached = reviewCache.get(appid);
  if (cached && Date.now() - cached.at < REVIEW_TTL_MS) return cached.value;
  let value: SteamReviewSummary | null = null;
  try {
    const input = JSON.stringify({
      ids: [{ appid: Number(appid) }],
      context: { language: 'english', country_code: 'US' },
      data_request: { include_reviews: true },
    });
    const res = await fetch(
      `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(input)}`,
      { cache: 'no-store', signal: AbortSignal.timeout(8000) },
    );
    if (res.ok) {
      const data = await res.json();
      const summary = data?.response?.store_items?.[0]?.reviews?.summary_filtered;
      const total = Number(summary?.review_count) || 0;
      if (total > 0) {
        const percent = Math.round(Number(summary.percent_positive) || 0);
        value = {
          label: String(summary.review_score_label || ''),
          positive: Math.round((total * percent) / 100),
          total,
          percent,
          source: 'steam',
        };
      }
    }
  } catch { /* Steam unreachable: fall back to SteamSpy */ }
  // A miss (Steam down, or no reviews yet) is retried after 15 min, not 6 h.
  reviewCache.set(appid, { at: value ? Date.now() : Date.now() - REVIEW_TTL_MS + 15 * 60 * 1000, value });
  if (reviewCache.size > 2000) reviewCache.delete(reviewCache.keys().next().value as string);
  return value;
}

/** SteamSpy's counts as a fallback, labelled with Steam's own thresholds. */
function reviewsFromSteamSpy(spy: SteamSpyData | null): SteamReviewSummary | null {
  const positive = spy?.positive || 0;
  const total = positive + (spy?.negative || 0);
  if (!total) return null;
  const percent = Math.round((positive / total) * 100);
  const label =
    total < 10 ? `${total} user review${total === 1 ? '' : 's'}`
    : percent >= 95 && total >= 500 ? 'Overwhelmingly Positive'
    : percent >= 80 ? (total >= 50 ? 'Very Positive' : 'Positive')
    : percent >= 70 ? 'Mostly Positive'
    : percent >= 40 ? 'Mixed'
    : percent >= 20 ? 'Mostly Negative'
    : total >= 500 ? 'Overwhelmingly Negative' : (total >= 50 ? 'Very Negative' : 'Negative');
  return { label, positive, total, percent, source: 'steamspy' };
}

function detectImageSource(url: string | null): 'steamapi' | 'igdb' | 'rawg' | 'none' {
  if (!url) return 'none';
  const u = url.toLowerCase();
  if (u.includes('images.igdb.com')) return 'igdb';
  if (u.includes('media.rawg.io')) return 'rawg';
  return 'steamapi';
}

/** The page payload for an IGDB-only game, shaped like the Steam one. */
async function buildIgdbResponse(igdbId: number): Promise<[Record<string, unknown>, { status: number }?]> {
  const page = await getIGDBGamePage(igdbId);
  if (!page) return [{ error: 'Game not found on IGDB' }, { status: 404 }];
  const response: Record<string, unknown> = {
    appid: 0,
    igdbId: page.id,
    isIgdb: true,
    igdbUrl: page.url,
    // When IGDB knows a Steam app, the page offers a link to its Steam page.
    igdbSteamAppId: page.steamAppId,
    name: page.name,
    type: 'game',
    description: '',
    short_description: page.summary || page.storyline || '',
    header_image: page.cover || '',
    background: page.background || '',
    screenshots: page.screenshots,
    movies: [],
    developers: page.developers,
    publishers: page.publishers,
    release_date: page.releaseDate ? { coming_soon: false, date: page.releaseDate } : undefined,
    genres: page.genres.map((name, i) => ({ id: String(i), description: name })),
    platformNames: page.platforms,
    igdbRatings: page.ratings,
    reviews: null,
    isTracked: false,
    dataSource: 'igdb',
    imageSource: 'igdb',
  };

  const user = await getCurrentUser();
  if (user) {
    try {
      await connectDB();
      const trackedGame = await TrackedGame.findOne({
        userId: user.id,
        gameId: `igdb:${page.id}`,
        isActive: { $ne: false },
      });
      if (trackedGame) {
        response.isTracked = true;
        response.trackedGameId = trackedGame._id.toString();
        response.gameId = trackedGame.gameId;
        response.title = trackedGame.title;
        response.originalTitle = trackedGame.originalTitle;
        response.source = trackedGame.source;
        response.gameLink = trackedGame.gameLink;
        response.lastKnownVersion = trackedGame.lastKnownVersion;
        response.hasNewUpdate = trackedGame.hasNewUpdate || false;
        response.notificationsEnabled = trackedGame.notificationsEnabled;
        response.dateAdded = trackedGame.dateAdded;
        response.lastChecked = trackedGame.lastChecked;
      }
    } catch { /* page still renders without tracking state */ }
  }
  return [response];
}

// GET: Get detailed game information by Steam App ID.
// Source priority:
// 1) SteamSpy (primary game metadata)
// 2) Steam Store API (fallback/extended metadata)
// 3) IGDB image
// 4) RAWG image fallback (inside resolveIGDBImage)
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ appid: string }> }
) {
  try {
    const { appid } = await params;

    // Games with no Steam app (recomps, console-only...) get a page from IGDB.
    const igdbMatch = /^igdb-(\d+)$/.exec(appid || '');
    if (igdbMatch) {
      return NextResponse.json(...(await buildIgdbResponse(Number(igdbMatch[1]))));
    }

    if (!appid || !/^\d+$/.test(appid)) {
      return NextResponse.json(
        { error: 'Valid Steam App ID is required' },
        { status: 400 }
      );
    }

    const [steamDetails, steamReviews, igdbRatings] = await Promise.all([
      getSteamAppDetails(appid).catch(() => null),
      fetchSteamReviews(appid),
      getIGDBRatingsBySteamAppId(appid).catch(() => null),
    ]);
    const steamSpyData = (steamDetails?.sources?.steamspy || null) as SteamSpyData | null;
    const steamStoreData = (steamDetails?.sources?.steam || null) as {
      type?: string;
      name?: string;
      detailed_description?: string;
      about_the_game?: string;
      short_description?: string;
      header_image?: string;
      background?: string;
      background_raw?: string;
      screenshots?: Array<{ id: number; path_thumbnail: string; path_full: string }>;
      movies?: Array<{
        id: number;
        name: string;
        thumbnail: string;
        webm?: { 480?: string; max?: string };
        mp4?: { 480?: string; max?: string };
        hls_h264?: string;
        dash_h264?: string;
        dash_av1?: string;
      }>;
      developers?: string[];
      publishers?: string[];
      release_date?: {
        coming_soon: boolean;
        date: string;
      };
      platforms?: {
        windows: boolean;
        mac: boolean;
        linux: boolean;
      };
      metacritic?: {
        score: number;
        url: string;
      };
      categories?: Array<{ id: number; description: string }>;
      genres?: Array<{ id: string; description: string }>;
      price_overview?: {
        currency: string;
        initial: number;
        final: number;
        discount_percent: number;
        initial_formatted: string;
        final_formatted: string;
      };
      drm_notice?: string;
    } | null;

    // If we have neither source, return error
    // If we have neither Steam source, try DB + IGDB fallback
    if (!steamSpyData && !steamStoreData) {
      // Check if we have this game tracked in our DB
      let trackedGame = null;
      try {
        await connectDB();
        trackedGame = await TrackedGame.findOne({
          steamAppId: parseInt(appid),
          isActive: { $ne: false },
        });
      } catch { /* continue */ }

      if (!trackedGame) {
        return NextResponse.json(
          { error: 'Game not found or unavailable from all sources' },
          { status: 404 }
        );
      }

      // Build a minimal response from tracked data + IGDB
      const igdbImage = await resolveIGDBImage(trackedGame.steamName || trackedGame.title || '');
      const response: Record<string, unknown> = {
        appid: parseInt(appid),
        name: trackedGame.steamName || trackedGame.title || 'Unknown',
        type: 'game',
        description: '',
        short_description: '',
        header_image: igdbImage || trackedGame.image || '',
        background: '',
        screenshots: [],
        movies: [],
        developers: [],
        publishers: [],
        isTracked: false,
        dataSource: 'db+igdb',
        reviews: steamReviews,
        igdbRatings,
      };

      // Check if the requesting user owns this tracked game
      const user = await getCurrentUser();
      if (user && trackedGame.userId?.toString() === user.id) {
        response.isTracked = true;
        response.trackedGameId = trackedGame._id.toString();
        response.gameId = trackedGame.gameId;
        response.title = trackedGame.title;
        response.originalTitle = trackedGame.originalTitle;
        response.source = trackedGame.source;
        response.image = trackedGame.image;
        response.gameLink = trackedGame.gameLink;
        response.lastKnownVersion = trackedGame.lastKnownVersion;
        response.hasNewUpdate = trackedGame.hasNewUpdate || false;
        response.steamVerified = trackedGame.steamVerified;
        response.steamAppId = trackedGame.steamAppId;
        response.steamName = trackedGame.steamName;
      }

      return NextResponse.json(response);
    }

    // 3/4) Image fallback chain: steamapi header -> igdb -> rawg.
    const bestTitleForImage =
      steamSpyData?.name ||
      steamStoreData?.name ||
      '';
    const igdbOrRawgImage = bestTitleForImage
      ? await resolveIGDBImage(bestTitleForImage)
      : null;
    const selectedHeaderImage =
      steamStoreData?.header_image ||
      igdbOrRawgImage ||
      `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`;
    const imageSource = detectImageSource(selectedHeaderImage);

    // Build response prioritizing sources in explicit order.
    const response: Record<string, unknown> = {
      appid: parseInt(appid),
      name: steamSpyData?.name || steamStoreData?.name || 'Unknown',
      type: steamStoreData?.type || 'game',
      description: steamStoreData?.detailed_description || steamStoreData?.about_the_game || '',
      short_description: steamStoreData?.short_description || steamSpyData?.name || '',
      header_image: selectedHeaderImage,
      background: steamStoreData?.background || steamStoreData?.background_raw || `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/page_bg_generated_v6b.jpg`,
      screenshots: steamStoreData?.screenshots || [],
      movies: steamStoreData?.movies || [],
      developers: (steamSpyData?.developer ? [steamSpyData.developer] : steamStoreData?.developers) || [],
      publishers: (steamSpyData?.publisher ? [steamSpyData.publisher] : steamStoreData?.publishers) || [],
      release_date: steamStoreData?.release_date,
      platforms: steamStoreData?.platforms,
      metacritic: steamStoreData?.metacritic,
      reviews: steamReviews || reviewsFromSteamSpy(steamSpyData),
      igdbRatings,
      categories: steamStoreData?.categories,
      genres: steamStoreData?.genres,
      price_overview: steamStoreData?.price_overview,
      drm_notice: steamStoreData?.drm_notice || '',
      isTracked: false,
      dataSource: steamSpyData ? 'steamspy' : (steamStoreData ? 'steamapi' : 'unknown'),
      imageSource,
      sourceOrder: ['steamspy', 'steamapi', 'igdb', 'rawg'],
      sourceAvailability: {
        steamspy: !!steamSpyData,
        steamapi: !!steamStoreData,
        steamdb: !!steamDetails?.sources?.steamdb,
        igdb: imageSource === 'igdb',
        rawg: imageSource === 'rawg',
      },
      sources: {
        steamspy: steamSpyData ? {
          name: steamSpyData.name,
          developer: steamSpyData.developer,
          publisher: steamSpyData.publisher,
          owners: steamSpyData.owners,
          userscore: steamSpyData.userscore,
          positive: steamSpyData.positive,
          negative: steamSpyData.negative,
        } : null,
        steamapi: steamStoreData ? {
          name: steamStoreData.name,
          type: steamStoreData.type,
          release_date: steamStoreData.release_date,
          header_image: steamStoreData.header_image,
          has_screenshots: Array.isArray(steamStoreData.screenshots) && steamStoreData.screenshots.length > 0,
        } : null,
      },
    };

    // Add SteamSpy-specific data
    if (steamSpyData) {
      response.owners = steamSpyData.owners;
      response.positive = steamSpyData.positive;
      response.negative = steamSpyData.negative;
      response.userscore = steamSpyData.userscore;
      response.tags = steamSpyData.tags;
    }

    // Check if user is authenticated and tracking this game
    const user = await getCurrentUser();
    if (user) {
      try {
        await connectDB();
        
        const trackedGame = await TrackedGame.findOne({
          userId: user.id,
          steamAppId: parseInt(appid),
          isActive: { $ne: false },
        });

        if (trackedGame) {
          response.isTracked = true;
          response.trackedGameId = trackedGame._id.toString();
          response.gameId = trackedGame.gameId;
          response.title = trackedGame.title;
          response.originalTitle = trackedGame.originalTitle;
          response.source = trackedGame.source;
          response.image = trackedGame.image;
          response.gameLink = trackedGame.gameLink;
          response.lastKnownVersion = trackedGame.lastKnownVersion;
          response.hasNewUpdate = trackedGame.hasNewUpdate || false;
          response.steamVerified = trackedGame.steamVerified;
          response.steamAppId = trackedGame.steamAppId;
          response.steamName = trackedGame.steamName;
          response.gogVerified = trackedGame.gogVerified;
          response.gogProductId = trackedGame.gogProductId;
          response.gogName = trackedGame.gogName;
          response.gogVersion = trackedGame.gogVersion;
          response.gogBuildId = trackedGame.gogBuildId;
          response.gogLastChecked = trackedGame.gogLastChecked;
          response.buildNumberVerified = trackedGame.buildNumberVerified;
          response.currentBuildNumber = trackedGame.currentBuildNumber;
          response.versionNumberVerified = trackedGame.versionNumberVerified;
          response.currentVersionNumber = trackedGame.currentVersionNumber;
          response.notificationsEnabled = trackedGame.notificationsEnabled;
          response.dateAdded = trackedGame.dateAdded;
          response.lastChecked = trackedGame.lastChecked;
          
          // Include recent update history
          if (trackedGame.updateHistory && trackedGame.updateHistory.length > 0) {
            response.updateHistory = trackedGame.updateHistory
              .slice(-10) // Last 10 updates
              .reverse()
              .map((update: {version?: string; dateFound?: Date; gameLink?: string; isLatest?: boolean}) => ({
                version: update.version,
                dateFound: update.dateFound,
                gameLink: update.gameLink,
                isLatest: update.isLatest,
              }));
          }
        }
      } catch (dbError) {
        console.error('Error checking tracked game status:', dbError);
        // Continue without tracked data
      }
    }

    return NextResponse.json(response);

  } catch (error) {
    console.error('Error fetching game details:', error);
    return NextResponse.json(
      { error: 'Failed to fetch game details' },
      { status: 500 }
    );
  }
}
