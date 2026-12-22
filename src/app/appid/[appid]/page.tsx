"use client";

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { GameDownloadLinks } from '../../../components/GameDownloadLinks';
import { SteamVerification } from '../../../components/SteamVerification';
import GOGVerification from '../../../components/GOGVerification';
import { SmartVersionVerification } from '../../../components/SmartVersionVerification';
import { NotificationToggle } from '../../../components/NotificationToggle';
import { cleanGameTitle } from '../../../utils/steamApi';
import { ExternalLinkIcon } from '../../../components/ExternalLinkIcon';
import { SteamScreenshotCarousel } from '../../../components/SteamScreenshotCarousel';

interface GameDetailsResponse {
  appid: number;
  name: string;
  type?: string;
  description?: string;
  short_description?: string;
  header_image?: string;
  background?: string;
  developers?: string[];
  publishers?: string[];
  release_date?: {
    date?: string;
    coming_soon?: boolean;
  };
  platforms?: {
    windows?: boolean;
    mac?: boolean;
    linux?: boolean;
  };
  metacritic?: {
    score?: number;
    url?: string;
  };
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
  genres?: Array<{ id: string; description: string }>;
  categories?: Array<{ id: number; description: string }>;
  drm_notice?: string;
  owners?: string;
  userscore?: number;
  positive?: number;
  negative?: number;
  reviews?: {
    label: string;
    positive: number;
    total: number;
    percent: number;
    source: 'steam' | 'steamspy';
  } | null;
  /** Set for games with no Steam app, whose page comes from IGDB. */
  isIgdb?: boolean;
  igdbId?: number;
  igdbUrl?: string;
  /** Steam app IGDB maps this game to, if any. */
  igdbSteamAppId?: number;
  platformNames?: string[];
  igdbRatings?: {
    name: string;
    url?: string;
    userRating?: number;
    userRatingCount?: number;
    criticRating?: number;
    criticRatingCount?: number;
  } | null;
  price_overview?: {
    final_formatted?: string;
    initial_formatted?: string;
    discount_percent?: number;
  };
  isTracked?: boolean;
  trackedGameId?: string;
  gameId?: string;
  title?: string;
  originalTitle?: string;
  source?: string;
  image?: string;
  gameLink?: string;
  steamVerified?: boolean;
  steamAppId?: number;
  steamName?: string;
  gogVerified?: boolean;
  gogProductId?: number;
  gogName?: string;
  gogVersion?: string;
  gogBuildId?: string;
  gogLastChecked?: string;
  buildNumberVerified?: boolean;
  currentBuildNumber?: string;
  versionNumberVerified?: boolean;
  currentVersionNumber?: string;
  lastKnownVersion?: string;
  notificationsEnabled?: boolean;
  dateAdded?: string;
  lastChecked?: string;
  hasNewUpdate?: boolean;
  updateHistory?: Array<{
    version?: string;
    dateFound?: string;
    gameLink?: string;
    isLatest?: boolean;
  }>;  
  dataSource?: string;
  error?: string;
}

interface SourceSearchResult {
  id: string;
  originalId?: number | string;
  title: string;
  originalTitle?: string;
  excerpt?: string;
  description?: string;
  link?: string;
  date?: string;
  source?: string;
  siteType?: string;
  image?: string;
}

function stripHtmlTags(value: string): string {
  return value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

export default function AppIdDetailPage() {
  const { status } = useSession();
  const params = useParams<{ appid: string }>();
  const rawAppId = params?.appid;
  const appid = Array.isArray(rawAppId) ? rawAppId[0] : rawAppId;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [game, setGame] = useState<GameDetailsResponse | null>(null);
  const [resultsLoading, setResultsLoading] = useState(false);
  const [resultsError, setResultsError] = useState('');
  const [resultsQuery, setResultsQuery] = useState('');
  const [gameResults, setGameResults] = useState<SourceSearchResult[]>([]);
  const [trackingLoading, setTrackingLoading] = useState(false);
  const [trackingError, setTrackingError] = useState('');
  const [untrackingLoading, setUntrackingLoading] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [markingLatest, setMarkingLatest] = useState<string | null>(null);
  const [markLatestError, setMarkLatestError] = useState('');
  const [markLatestSuccess, setMarkLatestSuccess] = useState('');
  const [steamLatest, setSteamLatest] = useState<{ version?: string; build?: string; link?: string }>({});
  const [gogLatest, setGogLatest] = useState<{ version?: string; buildId?: string; date?: string }>({});

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    const loadGame = async () => {
      if (!appid) {
        setError('Missing app ID.');
        setLoading(false);
        return;
      }

      setLoading(true);
      setError('');

      try {
        const response = await fetch(`/api/games/${appid}`, { signal });
        const data: GameDetailsResponse = await response.json();

        if (!response.ok) {
          throw new Error(data.error || 'Failed to load game details.');
        }

        if (signal.aborted) return;
        setGame(data);
      } catch (err) {
        if (signal.aborted || (err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load game details.');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };

    loadGame();

    return () => {
      controller.abort();
    };
  }, [appid]);

  const summary = useMemo(() => {
    if (!game?.short_description && !game?.description) return '';
    return stripHtmlTags(game.short_description || game.description || '');
  }, [game]);

  const developerText = game?.developers?.length ? game.developers.join(', ') : 'Unknown';
  const publisherText = game?.publishers?.length ? game.publishers.join(', ') : 'Unknown';
  const genreText = game?.genres?.length ? game.genres.map(g => g.description).join(', ') : 'Unknown';

  const loadGameByAppId = async () => {
    if (!appid) return;

    const response = await fetch(`/api/games/${appid}`);
    const data: GameDetailsResponse = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Failed to load game details.');
    }
    setGame(data);
  };

  const handleVerificationUpdate = (_trackedId: string, verified: boolean, steamAppId?: number, steamName?: string) => {
    setGame(prev => prev ? {
      ...prev,
      steamVerified: verified,
      steamAppId: steamAppId || prev.steamAppId,
      steamName: steamName || prev.steamName,
    } : prev);
  };

  const handleUntrackGame = async () => {
    if (!game?.isTracked) return;

    const confirmed = window.confirm(`Stop tracking "${game.name}"?`);
    if (!confirmed) return;

    setUntrackingLoading(true);
    setTrackingError('');

    try {
      const trackedGameId = game.gameId || String(game.appid);
      const response = await fetch(`/api/tracking?gameId=${encodeURIComponent(trackedGameId)}`, {
        method: 'DELETE',
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error || 'Failed to untrack game.');
      }

      setGame(prev => prev ? {
        ...prev,
        isTracked: false,
        trackedGameId: undefined,
      } : prev);
    } catch (err) {
      setTrackingError(err instanceof Error ? err.message : 'Failed to untrack game.');
    } finally {
      setUntrackingLoading(false);
    }
  };

  const handleMarkAsLatest = async (result: SourceSearchResult) => {
    if (!game?.trackedGameId) return;

    const version = result.originalTitle || result.title || '';
    if (!version.trim()) return;

    const confirmed = window.confirm(`Mark "${version}" as the latest version for "${game.name}"?\n\nThis will update lastKnownVersion and add it to the update history.`);
    if (!confirmed) return;

    setMarkingLatest(result.id);
    setMarkLatestError('');
    setMarkLatestSuccess('');

    try {
      const response = await fetch(`/api/tracking/${game.trackedGameId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version,
          gameLink: result.link || '',
          title: version,
          source: result.source || '',
          siteType: result.siteType || '',
          originalId: result.originalId ? String(result.originalId) : '',
          image: result.image || '',
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error || 'Failed to mark as latest.');
      }

      setMarkLatestSuccess(`Marked "${version}" as latest.`);
      await loadGameByAppId();
    } catch (err) {
      setMarkLatestError(err instanceof Error ? err.message : 'Failed to mark as latest.');
    } finally {
      setMarkingLatest(null);
    }
  };

  const handleSingleGameUpdate = async () => {
    if (!game?.trackedGameId) return;

    setCheckingUpdates(true);
    setTrackingError('');

    try {
      const response = await fetch('/api/updates/check-single', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ gameId: game.trackedGameId }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error || 'Failed to check updates.');
      }

      await loadGameByAppId();
    } catch (err) {
      setTrackingError(err instanceof Error ? err.message : 'Failed to check updates.');
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleTrackGame = async () => {
    if (!game?.appid && !game?.igdbId) return;

    if (status === 'unauthenticated') {
      window.location.href = `/auth/signin?callbackUrl=/appid/${appid}`;
      return;
    }

    setTrackingLoading(true);
    setTrackingError('');

    try {
      const displayTitle = game.name?.trim();
      if (!displayTitle) {
        throw new Error('Game name is missing; cannot track yet.');
      }

      const response = await fetch('/api/tracking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(game.isIgdb
            ? {
                gameId: `igdb:${game.igdbId}`,
                source: 'IGDB',
                gameLink: game.igdbUrl || `https://www.igdb.com/games/${game.igdbId}`,
              }
            : {
                gameId: `steam:${game.appid}`,
                steamAppId: game.appid,
                source: 'Steam',
                gameLink: `https://store.steampowered.com/app/${game.appid}`,
              }),
          title: displayTitle,
          originalTitle: displayTitle,
          cleanedTitle: cleanGameTitle(displayTitle),
          image: game.header_image || '',
          description: summary || game.short_description || game.description || '',
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || 'Failed to track game.');
      }

      await loadGameByAppId();
    } catch (err) {
      setTrackingError(err instanceof Error ? err.message : 'Failed to track game.');
    } finally {
      setTrackingLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    const loadResults = async () => {
      const query = game?.name?.trim();
      if (!query) {
        if (!signal.aborted) {
          setGameResults([]);
          setResultsQuery('');
        }
        return;
      }

      if (!signal.aborted) {
        setResultsLoading(true);
        setResultsError('');
        setResultsQuery(query);
      }

      try {
        const response = await fetch(`/api/games/search?search=${encodeURIComponent(query)}&nocache=1`, { signal });
        const data = await response.json();

        if (!response.ok) {
          throw new Error(data?.error || 'Failed to load source results.');
        }

        const results: SourceSearchResult[] = Array.isArray(data)
          ? data
          : Array.isArray(data?.results)
            ? data.results
            : [];
        const normalizedQuery = query.toLowerCase();
        const ranked = [...results]
          .sort((a, b) => {
            const aTitle = (a.originalTitle || a.title || '').toLowerCase();
            const bTitle = (b.originalTitle || b.title || '').toLowerCase();
            const aStarts = aTitle.startsWith(normalizedQuery) ? 1 : 0;
            const bStarts = bTitle.startsWith(normalizedQuery) ? 1 : 0;
            if (aStarts !== bStarts) return bStarts - aStarts;

            const aContains = aTitle.includes(normalizedQuery) ? 1 : 0;
            const bContains = bTitle.includes(normalizedQuery) ? 1 : 0;
            if (aContains !== bContains) return bContains - aContains;

            const aDate = a.date ? new Date(a.date).getTime() : 0;
            const bDate = b.date ? new Date(b.date).getTime() : 0;
            return bDate - aDate;
          })
          .slice(0, 18);

        if (!signal.aborted) {
          setGameResults(ranked);
        }
      } catch (err) {
        if (signal.aborted || (err as { name?: string })?.name === 'AbortError') return;
        setResultsError(err instanceof Error ? err.message : 'Failed to load source results.');
        setGameResults([]);
      } finally {
        if (!signal.aborted) setResultsLoading(false);
      }
    };

    loadResults();

    return () => {
      controller.abort();
    };
  }, [game?.name]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    const loadLatestVerificationData = async () => {
      if (!game?.isTracked) return;

      if (game.steamAppId && (game.steamVerified || game.gogVerified)) {
        try {
          const steamResponse = await fetch(`/api/steamdb?action=updates&appId=${game.steamAppId}&limit=1`, { signal });
          if (steamResponse.ok && !signal.aborted) {
            const steamData = await steamResponse.json();
            const latest = steamData?.data?.updates?.[0];
            if (latest && !signal.aborted) {
              setSteamLatest({
                version: latest.version,
                build: latest.changeNumber,
                link: latest.link,
              });
            }
          }
        } catch {
          // ignore
        }
      }

      if (game.gogVerified && game.gogProductId && game.gogProductId !== -1) {
        try {
          const gogResponse = await fetch(`/api/gogdb?action=version&productId=${game.gogProductId}&os=windows`, {
            cache: 'default',
            next: { revalidate: 3600 },
            signal,
          });
          if (gogResponse.ok && !signal.aborted) {
            const gogData = await gogResponse.json();
            if (gogData?.success && (gogData?.version || gogData?.buildId) && !signal.aborted) {
              setGogLatest({
                version: gogData.version,
                buildId: gogData.buildId,
                date: gogData.date,
              });
            }
          }
        } catch {
          // ignore
        }
      }
    };

    loadLatestVerificationData();

    return () => {
      controller.abort();
    };
  }, [game?.isTracked, game?.steamAppId, game?.steamVerified, game?.gogVerified, game?.gogProductId]);

  const installedVersion = formatVersion(game?.currentVersionNumber, game?.currentBuildNumber);
  const latestVersion = formatVersion(
    steamLatest.version || gogLatest.version,
    steamLatest.build || gogLatest.buildId,
  );
  const installedBuild = game?.currentVersionNumber && game?.currentBuildNumber ? `Build ${game.currentBuildNumber}` : '';
  const latestBuildId = steamLatest.build || gogLatest.buildId;
  const latestBuild = (steamLatest.version || gogLatest.version) && latestBuildId ? `Build ${latestBuildId}` : '';
  const latestFound = game?.updateHistory?.find(item => item.dateFound)?.dateFound;
  const latestSourceName = steamLatest.version || steamLatest.build ? 'Steam' : gogLatest.version || gogLatest.buildId ? 'GOG' : '';
  const displayName = game ? (game.steamVerified && game.steamName ? game.steamName : game.name) : '';

  return (
    <div className="min-h-screen">
      <div className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 lg:px-8">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/tracking"
            className="inline-flex min-h-[44px] items-center gap-1 text-sm font-semibold text-primary-600 dark:text-primary-300 hover:text-primary-700 dark:hover:text-primary-200"
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
            Library
          </Link>

          <div className="flex flex-wrap items-center gap-2">
            {game?.gameLink && (
              <a
                href={game.gameLink}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-glass !py-2 !px-3 !text-sm inline-flex items-center gap-1.5"
              >
                <ExternalLinkIcon className="w-3.5 h-3.5" /> Open Source Page
              </a>
            )}
            {game && !game.isTracked && (
              <button
                type="button"
                onClick={handleTrackGame}
                disabled={trackingLoading || untrackingLoading}
                className="btn-primary !py-2 !px-3 !text-sm inline-flex items-center disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {trackingLoading ? 'Tracking...' : 'Track Game'}
              </button>
            )}

            {game?.isTracked && (
              <button
                type="button"
                onClick={handleUntrackGame}
                disabled={untrackingLoading || trackingLoading}
                className="inline-flex items-center rounded-xl border border-red-500/40 bg-transparent px-3 py-2 text-sm font-semibold text-red-600 dark:text-red-300 hover:bg-red-500/10 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {untrackingLoading ? 'Removing...' : 'Untrack'}
              </button>
            )}
          </div>
        </div>

        {trackingError && (
          <div className="mb-4 rounded-xl border border-red-200 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 p-4 text-sm text-red-700 dark:text-red-200">
            {trackingError}
          </div>
        )}

        {loading && (
          <div className="game-card p-8 text-center text-slate-600 dark:text-slate-300">
            Loading game details...
          </div>
        )}

        {!loading && error && (
          <div className="game-card !border-red-300 dark:!border-red-500/40 p-6 text-red-700 dark:text-red-200">
            {error}
          </div>
        )}

        {!loading && !error && game && (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start">
            {/* Main column */}
            <div className="flex flex-col gap-5 min-w-0">
              {/* Hero */}
              <section className="relative overflow-hidden rounded-2xl border border-slate-200 dark:border-white/10 bg-slate-800 min-h-[170px] sm:min-h-[220px] flex flex-col justify-end">
                {(game.isIgdb ? game.background || game.header_image : game.header_image) && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={game.isIgdb ? game.background || game.header_image : game.header_image}
                    alt=""
                    aria-hidden="true"
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-slate-950/95 via-slate-950/50 to-transparent" />
                <div className="relative p-4 sm:p-6 flex flex-col gap-1">
                  <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">{displayName}</h1>
                  <p className="text-sm text-slate-200">
                    {game.isTracked && game.dateAdded ? `Tracked since ${new Date(game.dateAdded).toLocaleDateString()} · ` : ''}
                    {game.isIgdb ? `No Steam app · IGDB #${game.igdbId}` : `AppID ${game.appid}`}
                  </p>
                </div>
              </section>

              {/* Badges */}
              <div className="flex flex-wrap gap-2">
                {game.isIgdb && (
                  <a
                    href={game.igdbUrl || `https://www.igdb.com/games/${game.igdbId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-full border border-violet-400/40 bg-violet-50 dark:bg-violet-900/30 px-3 py-1 text-xs font-semibold text-violet-700 dark:text-violet-300 hover:opacity-90"
                  >
                    From IGDB
                  </a>
                )}
                {game.isIgdb && game.igdbSteamAppId ? (
                  <a
                    href={`/appid/${game.igdbSteamAppId}`}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 dark:border-slate-600 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:opacity-90"
                  >
                    Open Steam page
                  </a>
                ) : null}
                {game.steamVerified && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-success-600/40 bg-success-50 dark:bg-success-900/30 px-3 py-1 text-xs font-semibold text-success-700 dark:text-success-300">
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
                    Steam verified
                  </span>
                )}
                {game.gogVerified && game.gogProductId !== -1 && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-success-600/40 bg-success-50 dark:bg-success-900/30 px-3 py-1 text-xs font-semibold text-success-700 dark:text-success-300">
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
                    GOG verified
                  </span>
                )}
                {game.isTracked && (
                  <span className="rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-600 dark:text-slate-300">Tracked</span>
                )}
                {game.buildNumberVerified && (
                  <span className="rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-600 dark:text-slate-300">Build tracking on</span>
                )}
              </div>

              {/* Big status box */}
              {game.isTracked && game.trackedGameId && (
                <section
                  className={`rounded-2xl border p-4 sm:p-5 flex flex-col gap-4 bg-white dark:bg-slate-800 ${
                    game.hasNewUpdate ? 'border-warning-500/70' : 'border-success-600/50'
                  }`}
                  aria-label="Update status"
                >
                  <div className={`flex items-center gap-2 text-base font-bold ${game.hasNewUpdate ? 'text-warning-600 dark:text-warning-300' : 'text-success-700 dark:text-success-300'}`}>
                    <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${game.hasNewUpdate ? 'bg-warning-400' : 'bg-success-500'}`} />
                    {game.hasNewUpdate ? 'Update available' : 'Up to date'}
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <span className="text-xs text-slate-500 dark:text-slate-400">Installed</span>
                      <span className="text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-slate-100 truncate">{installedVersion || 'Unknown'}</span>
                      {installedBuild && <span className="text-xs text-slate-500 dark:text-slate-400">{installedBuild}</span>}
                    </div>
                    <div className="flex flex-col gap-0.5 min-w-0">
                      <span className="text-xs text-slate-500 dark:text-slate-400">Latest</span>
                      <span className={`text-xl sm:text-2xl font-extrabold truncate ${game.hasNewUpdate ? 'text-warning-600 dark:text-warning-300' : 'text-slate-900 dark:text-slate-100'}`}>
                        {latestVersion || installedVersion || 'Unknown'}
                      </span>
                      {latestBuild && <span className="text-xs text-slate-500 dark:text-slate-400">{latestBuild}</span>}
                    </div>
                  </div>

                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {game.hasNewUpdate && latestFound
                      ? `Found ${new Date(latestFound).toLocaleString()}${latestSourceName ? ` from ${latestSourceName} data` : ''}.`
                      : game.lastChecked
                        ? `Last checked ${new Date(game.lastChecked).toLocaleString()}.`
                        : 'Not checked yet.'}
                  </p>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleSingleGameUpdate}
                      disabled={checkingUpdates}
                      className="btn-primary flex-1 min-h-[44px] disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {checkingUpdates ? 'Checking...' : 'Check now'}
                    </button>
                    <GameDownloadLinks gameId={game.trackedGameId} className="w-44" />
                  </div>
                </section>
              )}

              {/* Version history */}
              <section className="game-card p-4 sm:p-5">
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Version history</h2>
                <div className="mt-3 flex flex-col">
                  {!game.updateHistory?.length && (
                    <p className="text-sm text-slate-500 dark:text-slate-400">No history yet.</p>
                  )}
                  {game.updateHistory?.slice(0, 10).map((item, idx) => {
                    const isTop = idx === 0;
                    const tag = item.isLatest || isTop
                      ? (game.hasNewUpdate ? 'Latest' : 'Latest · installed')
                      : '';
                    return (
                      <div key={`${item.version || 'v'}-${idx}`} className="flex gap-3">
                        <div className="flex flex-col items-center pt-1.5">
                          <span
                            aria-hidden="true"
                            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                              isTop ? (game.hasNewUpdate ? 'bg-warning-400' : 'bg-success-500') : 'bg-slate-400 dark:bg-slate-600'
                            }`}
                          />
                          {idx < Math.min(game.updateHistory?.length ?? 0, 10) - 1 && (
                            <span aria-hidden="true" className="w-px flex-1 bg-slate-200 dark:bg-slate-700 mt-1" />
                          )}
                        </div>
                        <div className="flex-1 min-w-0 pb-4 flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-bold text-slate-900 dark:text-slate-100">{item.version || 'Unknown version'}</p>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                              {item.dateFound ? new Date(item.dateFound).toLocaleDateString() : 'Unknown date'}
                              {tag && <span className={isTop && game.hasNewUpdate ? ' text-warning-600 dark:text-warning-300' : ' text-success-700 dark:text-success-300'}>{` · ${tag}`}</span>}
                            </p>
                          </div>
                          {item.gameLink && (
                            <a
                              href={item.gameLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs text-slate-600 dark:text-slate-300 hover:border-primary-300 dark:hover:border-primary-500/40"
                            >
                              Open Source
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* About */}
              <section className="game-card p-4 sm:p-5 flex flex-col gap-4">
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">About</h2>
                {summary && <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">{summary}</p>}
                {(game.metacritic?.score || game.igdbRatings || game.reviews) && (
                  <div className="grid gap-2 grid-cols-1 sm:grid-cols-3">
                    {/* Metacritic: critic score, coloured by Metacritic's own bands. */}
                    {game.metacritic?.score ? (() => {
                      const s = game.metacritic.score;
                      const tone = s >= 75 ? 'bg-emerald-600' : s >= 50 ? 'bg-amber-500' : 'bg-rose-600';
                      return (
                        <a
                          href={game.metacritic.url || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 hover:border-slate-300 dark:hover:border-slate-500"
                        >
                          <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-lg font-bold text-white ${tone}`}>{s}</span>
                          <span className="min-w-0">
                            <span className="block text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">Metacritic</span>
                            <span className="block text-sm font-semibold text-slate-800 dark:text-slate-100">Critic score</span>
                          </span>
                        </a>
                      );
                    })() : null}

                    {/* IGDB: user rating, with the critic aggregate underneath. */}
                    {game.igdbRatings && (() => {
                      const r = game.igdbRatings;
                      const main = r.userRating ?? r.criticRating ?? 0;
                      const tone = main >= 75 ? 'bg-violet-600' : main >= 50 ? 'bg-amber-500' : 'bg-rose-600';
                      return (
                        <a
                          href={r.url || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 hover:border-slate-300 dark:hover:border-slate-500"
                        >
                          <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-lg font-bold text-white ${tone}`}>{main}</span>
                          <span className="min-w-0">
                            <span className="block text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">IGDB</span>
                            <span className="block text-sm font-semibold text-slate-800 dark:text-slate-100">
                              {r.userRating != null ? 'User rating' : 'Critic rating'}
                            </span>
                            <span className="block text-xs text-slate-500 dark:text-slate-400">
                              {r.userRating != null && r.userRatingCount ? `${r.userRatingCount.toLocaleString()} ratings` : ''}
                              {r.userRating != null && r.criticRating != null ? ` · critics ${r.criticRating}` : ''}
                            </span>
                          </span>
                        </a>
                      );
                    })()}

                    {/* Steam: the store's own review label; SteamSpy estimate as fallback. */}
                    {game.reviews && (() => {
                      const r = game.reviews;
                      const tone = r.percent >= 70
                        ? 'border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-200'
                        : r.percent >= 40
                          ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200'
                          : 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200';
                      return (
                        <a
                          href={`https://store.steampowered.com/app/${game.appid}/#app_reviews_hash`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={r.source === 'steamspy' ? 'Estimated from SteamSpy (Steam reviews were unavailable)' : 'Steam user reviews, all languages'}
                          className={`rounded-xl border px-3 py-2 ${tone} hover:opacity-90`}
                        >
                          <div className="text-[11px] uppercase tracking-wide opacity-70">{r.source === 'steamspy' ? 'Steam (SteamSpy est.)' : 'Steam reviews'}</div>
                          <div className="text-sm font-semibold">{r.label || `${r.percent}% positive`}</div>
                          <div className="text-xs opacity-80">{r.percent}% of {r.total.toLocaleString()} positive</div>
                        </a>
                      );
                    })()}
                  </div>
                )}
                <dl className="grid gap-3 grid-cols-2 sm:grid-cols-3">
                  <div className="min-w-0">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Developers</dt>
                    <dd className="mt-0.5 text-sm text-slate-800 dark:text-slate-100">{developerText}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Publishers</dt>
                    <dd className="mt-0.5 text-sm text-slate-800 dark:text-slate-100">{publisherText}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Genres</dt>
                    <dd className="mt-0.5 text-sm text-slate-800 dark:text-slate-100">{genreText}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Release date</dt>
                    <dd className="mt-0.5 text-sm text-slate-800 dark:text-slate-100">{game.release_date?.date || 'Unknown'}</dd>
                  </div>
                  {game.isIgdb && (
                    <div className="min-w-0 col-span-2">
                      <dt className="text-xs text-slate-500 dark:text-slate-400">Platforms</dt>
                      <dd className="mt-0.5 text-sm text-slate-800 dark:text-slate-100">{game.platformNames?.length ? game.platformNames.join(', ') : 'Unknown'}</dd>
                    </div>
                  )}
                  {!game.isIgdb && (
                  <div className="min-w-0 col-span-2">
                    <dt className="text-xs text-slate-500 dark:text-slate-400">DRM</dt>
                    <dd className="mt-0.5 text-sm text-slate-800 dark:text-slate-100" dangerouslySetInnerHTML={{ __html: (game.drm_notice || 'None listed').replace(/<(?!br\s*\/?>)[^>]+>/gi, '') }} />
                  </div>
                  )}
                </dl>
                {game.screenshots && game.screenshots.length > 0 && (
                  <SteamScreenshotCarousel
                    screenshots={game.screenshots}
                    movies={game.movies}
                    gameName={game.name}
                  />
                )}
              </section>
              <section className="game-card p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Results</h2>
                  <span className="rounded-lg bg-slate-100 dark:bg-slate-900/60 px-2 py-1 text-xs text-slate-600 dark:text-slate-300">
                    Query: {resultsQuery || game.name}
                  </span>
                </div>

                <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
                  Live source-post results for this game.
                </p>

                {markLatestError && (
                  <div className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
                    {markLatestError}
                  </div>
                )}
                {markLatestSuccess && (
                  <div className="mt-3 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-200">
                    {markLatestSuccess}
                  </div>
                )}

                {resultsLoading && (
                  <div className="mt-4 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50 dark:bg-slate-900/50 p-4 text-sm text-slate-300">
                    Loading source results...
                  </div>
                )}

                {!resultsLoading && resultsError && (
                  <div className="mt-4 rounded-md border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
                    {resultsError}
                  </div>
                )}

                {!resultsLoading && !resultsError && gameResults.length === 0 && (
                  <div className="mt-4 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50 dark:bg-slate-900/50 p-4 text-sm text-slate-400">
                    No source posts found for this title.
                  </div>
                )}

                {!resultsLoading && !resultsError && gameResults.length > 0 && (
                  <div className="mt-4 space-y-3">
                    {gameResults.map((result) => (
                      <div key={result.id} className="rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50 dark:bg-slate-900/50 p-3">
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-start gap-3">
                              {result.image && (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={result.image}
                                  alt={result.originalTitle || result.title}
                                  className="h-20 w-14 shrink-0 rounded object-cover"
                                />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="mb-2 flex flex-wrap items-center gap-2">
                                  <span className="rounded-full bg-slate-200 dark:bg-slate-800 px-2 py-0.5 text-xs text-slate-600 dark:text-slate-300">{result.source || 'Unknown source'}</span>
                                  <span className="rounded-full bg-slate-200 dark:bg-slate-800 px-2 py-0.5 text-xs text-slate-600 dark:text-slate-300">{result.siteType || 'unknown'}</span>
                                </div>
                                <h3 className="line-clamp-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                                  {result.originalTitle || result.title}
                                </h3>
                                <p className="mt-1 text-xs text-slate-400">
                                  {result.date ? new Date(result.date).toLocaleString() : 'Unknown date'}
                                </p>
                              </div>
                            </div>
                          </div>

                          <div className="flex w-full shrink-0 flex-col gap-2 sm:w-44">
                            {result.link && (
                              <a
                                href={result.link}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block w-full rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-center text-xs text-slate-700 dark:text-slate-100 hover:border-primary-300 dark:hover:border-primary-500/40"
                              >
                                Open Source Post
                              </a>
                            )}

                            {result.originalId && result.siteType && (
                              <GameDownloadLinks
                                postId={String(result.originalId)}
                                siteType={result.siteType}
                                gameTitle={result.originalTitle || result.title}
                                className="w-full"
                              />
                            )}

                            {game.isTracked && game.trackedGameId && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleMarkAsLatest(result)}
                                  disabled={markingLatest === result.id}
                                  className="block w-full rounded-lg border border-emerald-600/60 px-3 py-1.5 text-center text-xs text-emerald-300 hover:bg-emerald-900/40 disabled:opacity-60"
                                >
                                  {markingLatest === result.id ? 'Saving...' : 'Mark as Latest'}
                                </button>
                                <button
                                  type="button"
                                  onClick={handleSingleGameUpdate}
                                  disabled={checkingUpdates}
                                  className="block w-full rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-center text-xs text-slate-700 dark:text-slate-100 hover:border-primary-300 dark:hover:border-primary-500/40 disabled:opacity-60"
                                >
                                  {checkingUpdates ? 'Checking...' : 'Check Updates'}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {/* Side column: source matching and alerts */}
            <aside className="flex flex-col gap-5 min-w-0">
              {game.isTracked && game.trackedGameId && (
                <section className="game-card p-4 sm:p-5 flex flex-col gap-3">
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Sources and alerts</h2>
                  <div className="rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50 dark:bg-slate-900/50 px-3 py-2.5">
                    <p className="text-xs text-slate-500 dark:text-slate-400 mb-0.5">Currently tracked as</p>
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">{game.originalTitle || game.title || game.name}</p>
                  </div>

                  <SteamVerification
                    gameId={game.trackedGameId}
                    gameTitle={game.title || game.name}
                    steamName={game.steamName}
                    steamVerified={game.steamVerified}
                    steamLatestVersion={steamLatest.version}
                    steamLatestBuild={steamLatest.build}
                    steamLatestLink={steamLatest.link}
                    onVerificationUpdate={handleVerificationUpdate}
                  />

                  <GOGVerification
                    gameId={game.trackedGameId}
                    gameTitle={game.title || game.name}
                    currentGogId={game.gogProductId}
                    currentGogName={game.gogName}
                    isVerified={game.gogVerified}
                    gogLatestVersion={gogLatest.version}
                    gogLatestBuildId={gogLatest.buildId}
                    gogLatestDate={gogLatest.date}
                    trackedVersion={game.currentVersionNumber}
                    trackedBuildId={game.currentBuildNumber}
                    onVerificationComplete={loadGameByAppId}
                  />

                  <SmartVersionVerification
                    gameId={game.gameId || String(game.appid)}
                    gameTitle={game.title || game.name}
                    originalTitle={game.originalTitle || game.title || game.name}
                    steamAppId={game.steamAppId}
                    currentBuildNumber={game.currentBuildNumber}
                    buildNumberVerified={game.buildNumberVerified || false}
                    currentVersionNumber={game.currentVersionNumber}
                    versionNumberVerified={game.versionNumberVerified || false}
                    onVerified={loadGameByAppId}
                  />

                  <div className="rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50 dark:bg-slate-900/50 p-3">
                    <NotificationToggle
                      gameId={game.trackedGameId}
                      currentEnabled={game.notificationsEnabled ?? true}
                      onToggleChanged={loadGameByAppId}
                    />
                  </div>
                </section>
              )}

            </aside>
          </div>
        )}
      </div>
    </div>
  );
}

/** "1.4.2" -> "v1.4.2", falling back to "Build 18234" when there is no version. */
function formatVersion(version?: string, build?: string): string {
  const v = String(version || '').trim();
  if (v) return /^v/i.test(v) ? v : `v${v}`;
  const b = String(build || '').trim();
  return b ? `Build ${b}` : '';
}
