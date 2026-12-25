'use client';

import { useState, useCallback, useEffect, useMemo, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { GamePosterCard } from '../components/GamePosterCard';
import { AddCustomGame } from '../components/AddCustomGame';
import { useNotification } from '../contexts/NotificationContext';
import { useConfirm } from '../contexts/ConfirmContext';
import { SITES } from '../lib/sites';
import { cleanGameTitle } from '../utils/steamApi';
import { getProxiedImageUrl } from '../utils/imageProxy';
import { PageLayoutSettings } from '../components/PageLayoutSettings';
import { usePersistedHomepagePreferences } from '../hooks/usePersistedPagePreferences';
import {
  buildHomeFeedKey,
  clearHomeFeedCache,
  readHomeFeed,
  saveHomeFeedScroll,
  writeHomeFeed,
} from '../utils/homeFeedCache';
import { buildCustomGridStyle } from '../utils/pagePreferences';
import { analyzeGameTitle, normalizeBuildNumber, normalizeVersionNumber } from '../utils/versionDetection';

type TrackedGameInfo = {
  trackedId: string;
  gameId: string;
  version: string;
  build: string;
  priority: number;
  fullTitle: string;
};

type TrackState = {
  isExactTracked: boolean;
  isTrackedRelease: boolean;
  hasTrackedVariant: boolean;
  trackedVersion?: string;
  trackedLabel?: string;
};

type Game = {
  id: string;
  originalId?: string | number; // Optional since some APIs might not include it
  title: string;
  originalTitle?: string; // Raw post title for advanced view
  description: string;
  source: string;
  siteType: string;
  link: string;
  image: string;
  date?: string;
  appid?: number | string;
  appId?: number | string;
  steamAppId?: number | string;
  steam_appid?: number | string;
  downloadLinks?: Array<{ url: string; label?: string; service?: string }>;
  csrinUploader?: string | null; // Forum 22: uploader named in the link line (the author is the bot)
  csrinAuthor?: string; // author of the release post — the actual uploader (shown)
  csrinOriginalPoster?: string; // thread starter; fallback only
  csrinReleaseLabel?: string; // per-post build/version label (e.g. "Build 12345")
  csrinOnlineFix?: boolean; // release bundles an Online-Fix / OFME / 0xdeadcode crack
};

type DisplayGame = Game & {
  displayKey: string;
  postCount: number;
};

function DashboardInner() {
  const [searchQuery, setSearchQuery] = useState('');
  // Multi-select site filter. Empty array = "All Sites" (default behavior:
  // server includes every site except DEFAULT_EXCLUDED_FROM_ALL, currently
  // just csrin). Specific entries narrow the search to exactly those sites
  // (and let users opt-in to csrin by selecting it explicitly).
  const [selectedSites, setSelectedSites] = useState<string[]>([]);
  // Sites whose server-side prerequisites aren't met (e.g. csrin without
  // CSRIN_USERNAME / CSRIN_PASSWORD). Populated from /api/sites on mount;
  // hidden from the chip list and stripped from selectedSites so users
  // can't pick a source that would always return empty.
  const [disabledSites, setDisabledSites] = useState<string[]>([]);
  const visibleSites = useMemo(
    () => SITES.filter(s => !disabledSites.includes(s.value)),
    [disabledSites],
  );
  const [games, setGames] = useState<Game[]>([]);
  // cs.rin.ru uploader sub-filter (lowercased names). Client-side over the
  // loaded feed; empty = everyone. Kept across reloads.
  const [selectedPosters, setSelectedPosters] = useState<string[]>([]);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('homeCsrinPosters') || '[]');
      if (Array.isArray(saved)) setSelectedPosters(saved.filter((p): p is string => typeof p === 'string'));
    } catch { /* ignore a bad saved value */ }
  }, []);
  /** Toggle one uploader in the filter; null clears it (everyone). */
  const togglePoster = useCallback((name: string | null) => {
    setSelectedPosters(prev => {
      const next = name === null ? [] : prev.includes(name) ? prev.filter(p => p !== name) : [...prev, name];
      try { localStorage.setItem('homeCsrinPosters', JSON.stringify(next)); } catch { /* storage full/blocked */ }
      return next;
    });
  }, []);
  const [posterMenuOpen, setPosterMenuOpen] = useState(false);
  const posterMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!posterMenuOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!posterMenuRef.current?.contains(e.target as Node)) setPosterMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPosterMenuOpen(false); };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [posterMenuOpen]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trackedGames, setTrackedGames] = useState<Set<string>>(new Set());
  const [trackedGamesById, setTrackedGamesById] = useState<Map<string, TrackedGameInfo>>(new Map());
  const [trackedTitles, setTrackedTitles] = useState<Map<string, TrackedGameInfo[]>>(new Map());
  const { status } = useSession();
  const notify = useNotification();
  const { confirm } = useConfirm();
  const router = useRouter();
  const searchParams = useSearchParams();
  /** Offset to restore once a cached feed has painted; null when not restoring. */
  const pendingScrollRef = useRef<number | null>(null);
  const [refineText, setRefineText] = useState('');
  // Mirrors of the filter/refine state, read by the stable loadRecentGames.
  const selectedSitesRef = useRef<string[]>(selectedSites);
  const refineTextRef = useRef<string>(refineText);
  selectedSitesRef.current = selectedSites;
  refineTextRef.current = refineText;
  const [showRefine, setShowRefine] = useState(false);
  const homepagePrefs = usePersistedHomepagePreferences(status === 'authenticated');
  const {
    layoutMode,
    setLayoutMode,
    customCols,
    setCustomCols,
    customRows,
    setCustomRows,
    showLayoutDropdown,
    setShowLayoutDropdown,
    showRecentGames,
    setRecentGamesVisible,
    showAllGames,
    setShowAllGames,
  } = homepagePrefs;

  // When set, the user's selected site filters all returned zero results
  // and the server auto-widened to the default set. We surface a banner
  // listing the sites that came up empty so the user understands why
  // they're seeing other sources.
  const [fallbackFromSites, setFallbackFromSites] = useState<string[] | null>(null);

  // The user's Online-Fix preference (from /api/user/me → preferences.
  // releaseGroups). csrin flags Online-Fix/OFME/0xdeadcode releases, so we can
  // honour "avoid online fixes" (hide them) or "prefer" (pick the Online-Fix
  // variant when a game has both). Anonymous visitors get the neutral default.
  const [releaseGroupPrefs, setReleaseGroupPrefs] = useState<{ avoidOnlineFixes: boolean; preferOnlineFixes: boolean }>({
    avoidOnlineFixes: false,
    preferOnlineFixes: false,
  });
  useEffect(() => {
    if (status !== 'authenticated') {
      setReleaseGroupPrefs({ avoidOnlineFixes: false, preferOnlineFixes: false });
      return;
    }
    let cancelled = false;
    fetch('/api/user/me')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (cancelled || !data) return;
        const rg = data.preferences?.releaseGroups || {};
        setReleaseGroupPrefs({
          avoidOnlineFixes: Boolean(rg.avoidOnlineFixes),
          preferOnlineFixes: Boolean(rg.prioritize0xdeadcode || rg.prefer0xdeadcodeForOnlineFixes),
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [status]);

  const customGridStyle = buildCustomGridStyle(layoutMode, customCols, customRows);
  const defaultGridClass =
    layoutMode === 'grid' && customCols === 'auto'
      ? 'grid grid-cols-2 md:grid-cols-5 gap-4 sm:gap-6'
      : layoutMode === 'grid'
        ? 'grid gap-4 sm:gap-6'
        : 'flex flex-row gap-4 sm:gap-6 overflow-x-auto pb-4 snap-x snap-mandatory';

  // Single AbortController tied to this component's lifetime. We abort it on
  // unmount so pending fetches (e.g. the up-to-120s /api/games/recent scrape)
  // don't keep hogging browser HTTP connection slots after the user has
  // navigated to another page. We deliberately do NOT abort between sibling
  // operations on this page — otherwise the URL-sync effect or a status
  // change could kill a search mid-flight.
  const fetchAbortRef = useRef<AbortController | null>(null);

  const getFetchSignal = useCallback(() => {
    if (!fetchAbortRef.current) {
      fetchAbortRef.current = new AbortController();
    }
    return fetchAbortRef.current.signal;
  }, []);

  useEffect(() => {
    if (!fetchAbortRef.current) fetchAbortRef.current = new AbortController();
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, []);

  // Warm the browser cache for every game's poster so that by the time a
  // verified card mounts its image is already cached. We throttle to a small
  // concurrency and delay the start, because otherwise these many
  // /api/proxy-image requests (some slow FlareSolverr-backed CF lookups) would
  // saturate the browser's per-origin HTTP/1.1 connection limit and starve the
  // /api/steam verification calls that gate which cards actually render.
  const prefetchedImageUrlsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!games.length || typeof window === 'undefined') return;

    const urls: string[] = [];
    for (const g of games) {
      if (!g.image) continue;
      const url = getProxiedImageUrl(g.image);
      if (prefetchedImageUrlsRef.current.has(url)) continue;
      prefetchedImageUrlsRef.current.add(url);
      urls.push(url);
    }
    if (!urls.length) return;

    let cancelled = false;

    const loadOne = (url: string) => new Promise<void>((resolve) => {
      const img = new window.Image();
      img.decoding = 'async';
      // Low fetchpriority so browsers (that honour it) let verification
      // requests jump the queue.
      (img as HTMLImageElement & { fetchPriority?: string }).fetchPriority = 'low';
      img.onload = () => resolve();
      img.onerror = () => resolve();
      img.src = url;
    });

    const run = async () => {
      // Give verification ~400ms to fire first requests before we start
      // competing for connection slots.
      await new Promise(r => setTimeout(r, 400));
      if (cancelled) return;

      const CONCURRENCY = 2;
      let cursor = 0;
      const worker = async () => {
        while (!cancelled) {
          const i = cursor++;
          if (i >= urls.length) return;
          await loadOne(urls[i]);
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    };
    run();

    return () => { cancelled = true; };
  }, [games]);

  // Function to update URL parameters. `sites` is an array; empty = no
  // filter (equivalent to "All Sites" default behavior).
  const updateURL = useCallback((search?: string, sites?: string[], refine?: string) => {
    const params = new URLSearchParams();

    if (search && search.trim()) {
      params.set('search', search.trim());
    }

    if (sites && sites.length > 0) {
      params.set('site', sites.join(','));
    }

    if (refine && refine.trim()) {
      params.set('refine', refine.trim());
    }

    const newURL = params.toString() ? `/?${params.toString()}` : '/';
    router.replace(newURL, { scroll: false });
  }, [router]);

  // Load initial values from URL
  useEffect(() => {
    const urlSearch = searchParams.get('search') || '';
    const urlSiteRaw = (searchParams.get('site') || '').trim();
    const urlSites = urlSiteRaw && urlSiteRaw.toLowerCase() !== 'all'
      ? Array.from(new Set(
          urlSiteRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
        ))
      : [];
    const urlRefine = searchParams.get('refine') || '';

    setSearchQuery(urlSearch);
    setSelectedSites(urlSites);
    setRefineText(urlRefine);
    
    // If there's a search query in the URL, perform the search after state is set
    if (urlSearch.trim()) {
      // Use a minimal delay to ensure state updates are complete
      const timer = setTimeout(() => {
        const performInitialSearch = async () => {
          const signal = getFetchSignal();
          setLoading(true);
          setError(null);
          try {
            const params = new URLSearchParams({ search: urlSearch });
            if (urlSites.length > 0) {
              params.set('site', urlSites.join(','));
            }
            if (urlRefine.trim()) {
              params.set('refine', urlRefine);
            }
            const response = await fetch(`/api/games/search?${params}`, { cache: 'no-store', signal });
            if (!response.ok) {
              throw new Error('Failed to search games');
            }
            const data = await response.json();
            if (signal.aborted) return;
            const resultsArr: Game[] = Array.isArray(data) ? data : (data?.results ?? []);
            setGames(resultsArr);
            setFallbackFromSites(
              Array.isArray(data?.fallbackFromSites) && data.fallbackFromSites.length > 0
                ? data.fallbackFromSites
                : null,
            );
            setShowRefine(true);
            setRecentGamesVisible(true);
          } catch (err) {
            if ((err as { name?: string })?.name === 'AbortError') return;
            setError(err instanceof Error ? err.message : 'Failed to search games');
            setGames([]);
          } finally {
            if (!signal.aborted) setLoading(false);
          }
        };
        performInitialSearch();
      }, 50);

      return () => clearTimeout(timer);
    }
  }, [searchParams, getFetchSignal, setRecentGamesVisible]);

  // Load tracked games from localStorage or API
  const loadTrackedGames = useCallback(async () => {
    if (status === 'authenticated') {
      try {
        const response = await fetch('/api/tracking');
        if (response.ok) {
          const data = await response.json();
          const trackedGameIds = new Set<string>(data.games.map((game: { gameId: string }) => String(game.gameId)));
          setTrackedGames(trackedGameIds);
          const idMap = new Map<string, TrackedGameInfo>();
          
          // Store cleaned titles -> array of tracked game info for cross-version matching with priority
          const titleMap = new Map<string, TrackedGameInfo[]>();
          for (const game of data.games) {
            const cleaned = cleanGameTitle(game.title || game.originalTitle || '');
            if (cleaned) {
              const trackedAnalysis = analyzeGameTitle(
                [game.originalTitle, game.title, game.lastKnownVersion].filter(Boolean).join(' '),
              );
              const info: TrackedGameInfo = {
                trackedId: game._id,
                gameId: game.gameId,
                version: game.currentVersionNumber || trackedAnalysis.detectedVersion || '',
                build: game.currentBuildNumber || trackedAnalysis.detectedBuild || '',
                priority: game.priority || 2,
                fullTitle: game.originalTitle || game.title || ''
              };
              idMap.set(String(game.gameId), info);
              
              if (!titleMap.has(cleaned)) {
                titleMap.set(cleaned, []);
              }
              titleMap.get(cleaned)!.push(info);
            }
          }
          setTrackedGamesById(idMap);
          setTrackedTitles(titleMap);
        }
      } catch (error) {
        console.error('Failed to load tracked games:', error);
      }
    }
  }, [status]);

  // Load recent games (default view). No client cache — always ask the server,
  // which serves from its own in-memory cache or re-scrapes as needed.
  //
  // Enrichment (IGDB images + Steam AppID resolution) happens in the
  // background on the server, both on-demand from this request and on a
  // 25-minute cadence driven by the scheduler (see `src/lib/scheduler.ts`
  // `warmCache`). We deliberately do NOT poll the endpoint here — the old
  // 2s poll loop kept racing against search/filter state changes and
  // clobbering the grid with fresh recent-uploads data. The user sees fully
  // enriched data on the next navigation / manual Refresh click.
  const loadRecentGames = useCallback(async (forceRefresh = false) => {
    // Read the current filter/refine through refs rather than closing over the
    // state values. This keeps loadRecentGames stable across filter changes:
    // the initial-load effect below depends on its identity, and if a filter
    // change recreated it, that effect would re-fire an unfiltered recent load
    // that clobbers whatever the just-clicked filter had fetched (the filter's
    // own handler owns the filtered fetch).
    const cacheKey = buildHomeFeedKey('', selectedSitesRef.current, refineTextRef.current);

    // Coming back from a game page: render the previous feed straight away
    // rather than blanking the grid for the length of a scrape. The scroll
    // restore below depends on the cards existing, so this has to happen
    // before any await.
    if (!forceRefresh) {
      const cached = readHomeFeed<Game>(cacheKey);
      if (cached) {
        setGames(cached.games);
        pendingScrollRef.current = cached.scrollY;
        setLoading(false);
        return;
      }
    }

    const signal = getFetchSignal();
    setLoading(true);
    setError(null);

    try {
      const params = new URLSearchParams();
      if (forceRefresh) params.set('refresh', 'true');
      const response = await fetch(`/api/games/recent?${params}`, { cache: 'no-store', signal });
      if (!response.ok) {
        throw new Error('Failed to fetch recent games');
      }
      const data = await response.json();
      if (signal.aborted) return;
      setGames(data);
      writeHomeFeed(cacheKey, data);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Failed to fetch recent games');
      setGames([]);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [getFetchSignal]);

  // Search games handler
  const searchGames = useCallback(async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!searchQuery.trim()) {
      setFallbackFromSites(null);
      setRecentGamesVisible(false);
      updateURL(); // Clear URL parameters
      loadRecentGames();
      return;
    }

    // Update URL with current search parameters
    updateURL(searchQuery, selectedSites, refineText);

    const signal = getFetchSignal();
    setLoading(true);
    setError(null);
    setFallbackFromSites(null);
    try {
      const params = new URLSearchParams({ search: searchQuery });
      if (selectedSites.length > 0) {
        params.set('site', selectedSites.join(','));
      }
      if (refineText.trim()) {
        params.set('refine', refineText);
      }
      const response = await fetch(`/api/games/search?${params}`, { cache: 'no-store', signal });
      if (!response.ok) {
        throw new Error('Failed to search games');
      }
      const data = await response.json();
      if (signal.aborted) return;
      // API now returns { results, fallbackFromSites? } instead of a raw
      // array. fallbackFromSites lists the sites the user picked when none
      // of them returned anything and we auto-widened to the default set.
      const resultsArr: Game[] = Array.isArray(data) ? data : (data?.results ?? []);
      setGames(resultsArr);
      writeHomeFeed(buildHomeFeedKey(searchQuery, selectedSites, refineText), resultsArr);
      setFallbackFromSites(
        Array.isArray(data?.fallbackFromSites) && data.fallbackFromSites.length > 0
          ? data.fallbackFromSites
          : null,
      );
      setShowRefine(true);
      setRecentGamesVisible(true);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Failed to search games');
      setGames([]);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [searchQuery, selectedSites, refineText, loadRecentGames, updateURL, getFetchSignal, setRecentGamesVisible]);

  useEffect(() => {
    loadRecentGames();
  }, [loadRecentGames]);

  // Record where the user is, so returning from a game page lands in the same
  // place. Throttled through rAF because scroll fires far more often than
  // sessionStorage should be written.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const key = buildHomeFeedKey(searchQuery, selectedSites, refineText);
    let frame = 0;

    const persist = () => {
      frame = 0;
      saveHomeFeedScroll(key, window.scrollY);
    };
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(persist);
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
      // Catch the final position, including when navigating away mid-scroll.
      saveHomeFeedScroll(key, window.scrollY);
    };
  }, [searchQuery, selectedSites, refineText]);

  // Restore after the restored cards exist; scrolling before they render would
  // hit a short page and be clamped to the top.
  useEffect(() => {
    const target = pendingScrollRef.current;
    if (target === null || games.length === 0) return;
    pendingScrollRef.current = null;
    if (target <= 0) return;

    // A single frame is not enough: the grid grows for a while after the games
    // are set as cards mount and their (deferred) posters load, so an early
    // scrollTo lands against a still-short page and is clamped near the top.
    // Re-apply the target until the page is tall enough to honour it, capped in
    // time, and abandon the moment the user scrolls so we never fight them.
    let cancelled = false;
    let elapsed = 0;
    const DEADLINE_MS = 3000;
    const STEP_MS = 80;

    const stop = () => {
      cancelled = true;
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchmove', stop);
      window.removeEventListener('keydown', stop);
    };

    // Passive listeners: any genuine scroll intent hands control back to the user.
    window.addEventListener('wheel', stop, { passive: true });
    window.addEventListener('touchmove', stop, { passive: true });
    window.addEventListener('keydown', stop);

    const step = () => {
      if (cancelled) return;
      window.scrollTo(0, target);
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      const settled = maxScroll >= target - 2 && Math.abs(window.scrollY - target) <= 2;
      if (settled || elapsed >= DEADLINE_MS) {
        stop();
        return;
      }
      elapsed += STEP_MS;
      window.setTimeout(step, STEP_MS);
    };
    step();

    return stop;
  }, [games]);

  // Load tracked games when authentication status changes
  useEffect(() => {
    loadTrackedGames();
  }, [loadTrackedGames]);

  // Discover which sites are unusable on this server (missing env vars,
  // etc) so we can hide them from the filter chips. Strips any disabled
  // entries from selectedSites in case a stale URL or saved state still
  // references them.
  useEffect(() => {
    fetch('/api/sites')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        const list = Array.isArray(data?.disabledSites) ? data.disabledSites as string[] : [];
        setDisabledSites(list);
        if (list.length > 0) {
          setSelectedSites(prev => {
            const cleaned = prev.filter(s => !list.includes(s));
            return cleaned.length === prev.length ? prev : cleaned;
          });
        }
      })
      .catch(() => {}); // Non-fatal - filter list just won't be trimmed
  }, []);

    const getTrackState = useCallback((game: Game): TrackState => {
      const cleaned = cleanGameTitle(game.title);
      const exactTracked = trackedGamesById.get(game.id);
      
      // Exact ID match
      if (trackedGames.has(game.id) && exactTracked) {
        return {
          isExactTracked: true,
          isTrackedRelease: true,
          hasTrackedVariant: false,
          trackedVersion: exactTracked.version || undefined,
          trackedLabel: exactTracked.version ? `Tracking ${exactTracked.version}` : 'Tracked'
        };
      }
      
      if (!cleaned) {
        return { isExactTracked: false, isTrackedRelease: false, hasTrackedVariant: false };
      }
      
      const exactMatches = trackedTitles.get(cleaned);
      if (exactMatches && exactMatches.length > 0) {
        const sorted = [...exactMatches].sort((a, b) => a.priority - b.priority);
        const best = sorted[0];
        const candidateAnalysis = analyzeGameTitle(game.originalTitle || game.title);
        const candidateVersion = candidateAnalysis.detectedVersion
          ? normalizeVersionNumber(candidateAnalysis.detectedVersion)
          : '';
        const candidateBuild = candidateAnalysis.detectedBuild
          ? normalizeBuildNumber(candidateAnalysis.detectedBuild)
          : '';
        const matchingRelease = sorted.find((tracked) => {
          const trackedVersion = tracked.version ? normalizeVersionNumber(tracked.version) : '';
          const trackedBuild = tracked.build ? normalizeBuildNumber(tracked.build) : '';
          return Boolean(
            (candidateVersion && trackedVersion && candidateVersion === trackedVersion) ||
            (candidateBuild && trackedBuild && candidateBuild === trackedBuild)
          );
        });

        if (matchingRelease) {
          const versionMatches = Boolean(
            candidateVersion &&
            matchingRelease.version &&
            candidateVersion === normalizeVersionNumber(matchingRelease.version)
          );
          const matchedValue = versionMatches ? matchingRelease.version : matchingRelease.build;
          return {
            isExactTracked: false,
            isTrackedRelease: true,
            hasTrackedVariant: false,
            trackedVersion: matchedValue || undefined,
            trackedLabel: versionMatches
              ? `Tracking version ${matchingRelease.version}`
              : `Tracking build ${matchingRelease.build}`
          };
        }

        return {
          isExactTracked: false,
          isTrackedRelease: false,
          hasTrackedVariant: true,
          trackedVersion: best.version || undefined,
          trackedLabel: best.version ? `Tracking another version (${best.version})` : 'Tracking another version'
        };
      }
      
      return { isExactTracked: false, isTrackedRelease: false, hasTrackedVariant: false };
    }, [trackedGames, trackedGamesById, trackedTitles]);

    const extractAppId = useCallback((game: Game): string | null => {
      const candidates = [game.appid, game.appId, game.steamAppId, game.steam_appid];
      for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue;
        const value = String(candidate).trim();
        if (/^\d+$/.test(value)) return value;
      }
      return null;
    }, []);

    const displayGames = useMemo(() => {
      const refinedGames = games.filter((game) => {
        // Honour "avoid online fixes": drop csrin Online-Fix releases entirely.
        if (releaseGroupPrefs.avoidOnlineFixes && game.siteType === 'csrin' && game.csrinOnlineFix) {
          return false;
        }
        // Poster sub-filter: only cs.rin.ru posts by the picked uploaders. It
        // lives under the CS.RIN site chip, so it only applies while that's on.
        if (selectedSites.includes('csrin') && selectedPosters.length > 0) {
          const poster = (game.csrinUploader || game.csrinAuthor || game.csrinOriginalPoster || '').toLowerCase();
          if (game.siteType !== 'csrin' || !selectedPosters.includes(poster)) return false;
        }
        if (refineText.trim()) {
          const searchText = refineText.toLowerCase();
          return game.title.toLowerCase().includes(searchText) ||
                 game.description.toLowerCase().includes(searchText);
        }
        return true;
      });

      const grouped = new Map<string, DisplayGame>();
      const isRecentUploads = !searchQuery.trim();
      const shouldDedupeRecentUploads = isRecentUploads && !showAllGames;

      for (const game of refinedGames) {
        const appId = extractAppId(game);
        const cleanedTitle = cleanGameTitle(game.originalTitle || game.title || '').toLowerCase();
        const groupKey = shouldDedupeRecentUploads
          ? (appId ? `appid:${appId}` : `title:${cleanedTitle || game.id}`)
          : game.id;

        const existing = grouped.get(groupKey);

        if (!shouldDedupeRecentUploads || !existing) {
          grouped.set(groupKey, { ...game, displayKey: groupKey, postCount: 1 });
          continue;
        }

        const candidateDate = game.date ? new Date(game.date).getTime() : 0;
        const existingDate = existing?.date ? new Date(existing.date).getTime() : 0;
        const candidateHasImage = Boolean(game.image);
        const existingHasImage = Boolean(existing?.image);

        const PREFERRED_SOURCES = ['skidrowreloaded', 'skidrow'];
        const candidatePreferred = PREFERRED_SOURCES.some(s => (game.source || '').toLowerCase().includes(s) || (game.siteType || '').toLowerCase().includes(s));
        const existingPreferred = existing ? PREFERRED_SOURCES.some(s => (existing.source || '').toLowerCase().includes(s) || (existing.siteType || '').toLowerCase().includes(s)) : false;

        // When the same game has both a plain and an Online-Fix csrin variant,
        // the user's setting picks which one represents it (only matters when
        // neither side is a preferred skidrow source — that still wins first).
        const candidateOF = game.siteType === 'csrin' && Boolean(game.csrinOnlineFix);
        const existingOF = existing.siteType === 'csrin' && Boolean(existing.csrinOnlineFix);

        let shouldReplace: boolean;
        if (candidatePreferred !== existingPreferred) {
          // Preferred source (skidrow) always wins over non-preferred.
          shouldReplace = candidatePreferred;
        } else if (candidateOF !== existingOF) {
          // Same source tier, one Online-Fix and one not: honour the preference.
          shouldReplace = releaseGroupPrefs.preferOnlineFixes ? candidateOF : !candidateOF;
        } else {
          // Otherwise newer date wins; a tie breaks toward the one with an image.
          shouldReplace =
            (candidateDate > existingDate) ||
            (candidateDate === existingDate && candidateHasImage && !existingHasImage);
        }

        if (shouldReplace) {
          grouped.set(groupKey, {
            ...game,
            displayKey: groupKey,
            postCount: existing.postCount + 1,
          });
        } else {
          grouped.set(groupKey, {
            ...existing,
            postCount: existing.postCount + 1,
          });
        }
      }

      return Array.from(grouped.values()).sort((a, b) => {
        const dateA = a.date ? new Date(a.date).getTime() : 0;
        const dateB = b.date ? new Date(b.date).getTime() : 0;
        return dateB - dateA;
      });
    }, [games, refineText, extractAppId, searchQuery, showAllGames, releaseGroupPrefs, selectedPosters, selectedSites]);

    // Uploaders present in the loaded cs.rin.ru posts, busiest first. Picked
    // posters stay listed even when the current feed has none of theirs.
    const posterOptions = useMemo(() => {
      const counts = new Map<string, { label: string; count: number }>();
      for (const game of games) {
        if (game.siteType !== 'csrin') continue;
        const label = (game.csrinUploader || game.csrinAuthor || game.csrinOriginalPoster || '').trim();
        if (!label) continue;
        const key = label.toLowerCase();
        const entry = counts.get(key) || { label, count: 0 };
        entry.count += 1;
        counts.set(key, entry);
      }
      for (const key of selectedPosters) {
        if (!counts.has(key)) counts.set(key, { label: key, count: 0 });
      }
      return Array.from(counts.entries())
        .map(([key, v]) => ({ key, ...v }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    }, [games, selectedPosters]);

    // Track/untrack handlers
    const handleTrackGame = useCallback(async (game: Game, forceReplace = false) => {
      if (status !== 'authenticated') {
        router.push('/auth/signin');
        return;
      }

      // csrin cards carry a clean game title with the build/version held
      // separately (csrinReleaseLabel), so the tracker's title-based version
      // detection sees no version and records "unknown". Fold the normalised
      // label back into the title for csrin so analyzeGameTitle can read it;
      // cleanedTitle stays clean for matching and steamAppId drives Steam verify.
      const csrinLabel = (game.csrinReleaseLabel || '')
        .replace(/^\s*build\s*id\s*:?\s*/i, 'Build ')
        .replace(/^\s*build\s*:?\s*/i, 'Build ')
        .trim();
      const baseTitle = game.originalTitle || game.title;
      const trackingTitle = game.siteType === 'csrin' && csrinLabel
        ? `${game.title} ${csrinLabel}`
        : baseTitle;

      try {
        const response = await fetch('/api/tracking', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            gameId: game.id,
            title: trackingTitle, // csrin: clean name + version so the tracker reads a version
            originalTitle: trackingTitle, // Ensure we always have original title
            cleanedTitle: game.title, // Pass the cleaned title separately
            steamAppId: extractAppId(game) || undefined,
            source: game.source,
            image: game.image,
            description: game.description,
            gameLink: game.link,
            forceReplace,
          }),
        });

        if (response.ok) {
          const data = await response.json();
          await loadTrackedGames();
          notify?.showSuccess(data.message || 'Game added to tracking!');
        } else if (response.status === 409) {
          const error = await response.json();
          if (error.confirmationRequired) {
            const confirmed = await confirm(
              'Replace Tracked Game?',
              `${error.reason || 'A tracked version already exists.'}\n\nCurrent: ${error.existingGame?.title || 'Unknown'} (${error.existingGame?.version || 'Unknown'})\nSelected: ${error.replacement?.title || game.title} (${error.replacement?.version || 'Unknown'})`,
              { confirmText: 'Replace', cancelText: 'Cancel', type: 'warning' }
            );

            if (!confirmed) {
              return;
            }

            await handleTrackGame(game, true);
            return;
          }

          notify?.showError(error.error || 'Failed to track game');
        } else {
          const error = await response.json();
          notify?.showError(error.error || 'Failed to track game');
        }
      } catch (error) {
        console.error('Track game error:', error);
        notify?.showError('Failed to track game');
      }
    }, [status, router, notify, confirm, loadTrackedGames, extractAppId]);

    const handleUntrackGame = useCallback(async (game: Game) => {
      try {
        const response = await fetch(`/api/tracking?gameId=${encodeURIComponent(game.id)}`, {
          method: 'DELETE',
        });

        if (response.ok) {
          await loadTrackedGames();
          notify?.showInfo('Game removed from tracking.');
        } else {
          const error = await response.json();
          notify?.showError(error.error || 'Failed to untrack game');
        }
      } catch (error) {
        console.error('Untrack game error:', error);
        notify?.showError('Failed to untrack game');
      }
    }, [notify, loadTrackedGames]);

    return (
      <div className="container mx-auto px-2 sm:px-4 py-4 sm:py-8">
        {/* Page Header */}
        <div className="text-center mb-4 sm:mb-6">
          <h1 className="text-xl sm:text-2xl md:text-3xl font-bold text-gray-900 dark:text-white">Game Discovery</h1>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">Search and discover games{status === 'authenticated' ? ' to track' : ''}</p>
          {status !== 'authenticated' && (
            <p className="text-xs text-blue-600 dark:text-blue-400 mt-2">
              <a href="/auth/signin" className="hover:underline">Sign in</a> to track games and receive update notifications
            </p>
          )}
        </div>
        {/* Add Custom Game Button - Only show for authenticated users */}
        {status === 'authenticated' && (
          <div className="mb-4">
            <AddCustomGame onGameAdded={loadTrackedGames} />
          </div>
        )}
        {/* Mobile-optimized Search */}
        <form onSubmit={searchGames} className="mb-4 sm:mb-6">
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search for games..."
                className="w-full px-3 py-2 pr-10 text-sm border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setRefineText('');
                    setSelectedSites([]);
                    setShowRefine(false);
                    loadRecentGames();
                    router.replace('/');
                  }}
                  className="absolute right-2 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
                >
                  ✕
                </button>
              )}
            </div>
            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors text-sm font-medium"
            >
              {loading ? 'Searching...' : 'Search'}
            </button>
          </div>
          {/* Refine Search Bar - only show after search results are loaded */}
          {showRefine && (
            <div className="flex justify-center mt-3 mb-2">
              <input
                type="text"
                className="w-full sm:w-1/2 px-4 py-2 border border-blue-400 dark:border-blue-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white dark:bg-gray-800 text-gray-900 dark:text-white shadow-sm transition-all"
                placeholder="🔎 Refine results (keyword)"
                value={refineText}
                onChange={e => setRefineText(e.target.value)}
                style={{maxWidth: '500px'}}
              />
            </div>
          )}
        </form>
        <PageLayoutSettings
          variant="homepage"
          layoutMode={layoutMode}
          setLayoutMode={setLayoutMode}
          customCols={customCols}
          setCustomCols={setCustomCols}
          customRows={customRows}
          setCustomRows={setCustomRows}
          showLayoutDropdown={showLayoutDropdown}
          setShowLayoutDropdown={setShowLayoutDropdown}
        />
        {/* Site Filter - multi-select chips. "All Sites" = empty selection
            (server falls back to its default-excluded list). Other chips
            toggle individually; pick any combination. */}
        <div className="mb-4 sm:mb-6">
          <div className="flex items-center justify-between mb-2">
            <label className="block text-sm text-gray-700 dark:text-gray-300">Filter by Site</label>
            {(searchQuery || selectedSites.length > 0) && (
              <div className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                {searchQuery && (
                  <span className="px-2 py-1 bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 rounded-full">
                    Search: &ldquo;{searchQuery}&rdquo;
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex-1 overflow-x-auto pb-1 scrollbar-thin">
              <div className="flex gap-1.5 min-w-max">
                {[{ value: 'all', label: 'All Sites' }, ...visibleSites].map(site => {
                  const isAll = site.value === 'all';
                  const isActive = isAll
                    ? selectedSites.length === 0
                    : selectedSites.includes(site.value);
                  return (
                    <button
                      key={site.value}
                      onClick={() => {
                        // Compute the new selection. "All Sites" is the
                        // clear-all action; individual chips toggle.
                        const next = isAll
                          ? []
                          : selectedSites.includes(site.value)
                            ? selectedSites.filter(s => s !== site.value)
                            : [...selectedSites, site.value];
                        setSelectedSites(next);
                        updateURL(searchQuery, next, refineText);

                        // Auto-apply against the just-computed `next` array
                        // (state update is async; we can't read selectedSites
                        // here yet).
                        if (searchQuery.trim()) {
                          const params = new URLSearchParams({ search: searchQuery });
                          if (next.length > 0) params.set('site', next.join(','));
                          if (refineText.trim()) params.set('refine', refineText);
                          setLoading(true);
                          setError(null);
                          setFallbackFromSites(null);
                          const signal = getFetchSignal();
                          fetch(`/api/games/search?${params}`, { cache: 'no-store', signal })
                            .then(r => r.ok ? r.json() : Promise.reject(new Error('Failed')))
                            .then(data => {
                              if (signal.aborted) return;
                              const resultsArr: Game[] = Array.isArray(data) ? data : (data?.results ?? []);
                              setGames(resultsArr);
                              setFallbackFromSites(
                                Array.isArray(data?.fallbackFromSites) && data.fallbackFromSites.length > 0
                                  ? data.fallbackFromSites
                                  : null,
                              );
                              setShowRefine(true);
                            })
                            .catch(err => {
                              if (err?.name === 'AbortError') return;
                              setError(err.message); setGames([]);
                            })
                            .finally(() => { if (!signal.aborted) setLoading(false); });
                        } else {
                          const signal = getFetchSignal();
                          setLoading(true);
                          setError(null);
                          const params = new URLSearchParams();
                          if (next.length > 0) params.set('site', next.join(','));
                          fetch(`/api/games/recent?${params}`, { cache: 'no-store', signal })
                            .then(r => r.ok ? r.json() : Promise.reject(new Error('Failed')))
                            .then(data => { if (!signal.aborted) setGames(data); })
                            .catch(err => {
                              if (err?.name === 'AbortError') return;
                              setError(err.message); setGames([]);
                            })
                            .finally(() => { if (!signal.aborted) setLoading(false); });
                        }
                      }}
                      className={`px-3 py-1.5 text-sm font-medium rounded-full whitespace-nowrap transition-all duration-150 border ${
                        isActive
                          ? 'bg-blue-600 text-white border-blue-600 shadow-sm'
                          : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-700 hover:border-gray-400 dark:hover:border-gray-500'
                      }`}
                    >
                      {site.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {(searchQuery || selectedSites.length > 0 || refineText) && (
              <button
                onClick={(e) => {
                  e.preventDefault();
                  setSearchQuery('');
                  setSelectedSites([]);
                  togglePoster(null);
                  setRefineText('');
                  setShowRefine(false);
                  loadRecentGames();
                  router.replace('/');
                }}
                className="shrink-0 px-3 py-1.5 text-sm font-medium text-gray-500 dark:text-gray-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                title="Clear all filters"
              >
                ✕ Clear
              </button>
            )}
          </div>
          {/* cs.rin.ru poster sub-filter: a multi-select dropdown under the
              site chips, shown only while CS.RIN is one of the selected sites. */}
          {selectedSites.includes('csrin') && posterOptions.length > 0 && (
            <div className="mt-3 flex items-center gap-2">
              <span className="text-sm text-gray-700 dark:text-gray-300">CS.RIN poster</span>
              <div ref={posterMenuRef} className="relative">
                <button
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={posterMenuOpen}
                  onClick={() => setPosterMenuOpen(open => !open)}
                  className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-purple-500 ${
                    selectedPosters.length > 0 ? 'border-purple-500' : 'border-gray-300 dark:border-gray-600'
                  }`}
                >
                  <span className="max-w-[16rem] truncate">
                    {selectedPosters.length === 0
                      ? 'All posters'
                      : selectedPosters
                          .map(key => posterOptions.find(p => p.key === key)?.label || key)
                          .join(', ')}
                  </span>
                  <svg className={`w-3.5 h-3.5 transition-transform ${posterMenuOpen ? 'rotate-180' : ''}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.06l3.71-3.83a.75.75 0 111.08 1.04l-4.25 4.39a.75.75 0 01-1.08 0L5.21 8.27a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                  </svg>
                </button>
                {posterMenuOpen && (
                  <div
                    role="listbox"
                    aria-multiselectable="true"
                    className="absolute left-0 z-30 mt-1 w-64 max-h-72 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 py-1 shadow-lg"
                  >
                    <button
                      type="button"
                      onClick={() => togglePoster(null)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                    >
                      <input type="checkbox" readOnly tabIndex={-1} checked={selectedPosters.length === 0} className="accent-purple-600" />
                      All posters
                    </button>
                    <div className="my-1 border-t border-gray-200 dark:border-gray-700" />
                    {posterOptions.map(p => (
                      <button
                        key={p.key}
                        type="button"
                        role="option"
                        aria-selected={selectedPosters.includes(p.key)}
                        onClick={() => togglePoster(p.key)}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                      >
                        <input type="checkbox" readOnly tabIndex={-1} checked={selectedPosters.includes(p.key)} className="accent-purple-600" />
                        <span className="flex-1 truncate">{p.label}</span>
                        <span className="text-xs text-gray-400">{p.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {selectedPosters.length > 0 && (
                <button
                  type="button"
                  onClick={() => togglePoster(null)}
                  className="text-xs text-gray-500 dark:text-gray-400 hover:text-red-500"
                  title="Show all posters"
                >
                  ✕
                </button>
              )}
            </div>
          )}
        </div>
        {/* Error */}
        {error && (
          <div className="mb-4 p-3 bg-red-100 dark:bg-red-900 border border-red-400 dark:border-red-600 text-red-700 dark:text-red-300 rounded text-sm">
            {error}
          </div>
        )}
        
        {/* Fallback-from-sites warning: shown when the user's selected site
            filters all returned 0 results and the server auto-widened to
            the default set. Lists each site that came up empty. */}
        {fallbackFromSites && fallbackFromSites.length > 0 && games.length > 0 && (
          <div className="mb-3 p-2 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-700 text-amber-800 dark:text-amber-200 rounded text-xs flex items-center gap-2">
            <span>⚠️</span>
            <span>
              <strong>
                {fallbackFromSites
                  .map(s => SITES.find(x => x.value === s)?.label || s)
                  .join(', ')}
              </strong>
              {fallbackFromSites.length === 1 ? ' returned ' : ' all returned '}
              {'no results for '}
              <strong>&ldquo;{searchQuery}&rdquo;</strong>
              {'. Showing results from all sites instead.'}
            </span>
          </div>
        )}

        {/* Cache Status Indicator + Result Count */}
        {games.length > 0 && (
          <div className="mb-3 p-2 bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-700 text-blue-700 dark:text-blue-300 rounded text-xs flex items-center justify-between">
            <span>
              🎮 {searchQuery
                ? `${displayGames.length} results for "${searchQuery}"`
                : showAllGames
                  ? `${displayGames.length} games`
                  : `${displayGames.filter(g => extractAppId(g)).length} verified games`
              }
            </span>
            <div className="flex items-center gap-3">
              {!searchQuery && (
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <span className="text-xs text-blue-600 dark:text-blue-400 font-medium">Show Unverified Results</span>
                  <button
                    role="switch"
                    aria-checked={showAllGames}
                    onClick={() => setShowAllGames(prev => !prev)}
                    className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1 dark:focus:ring-offset-gray-900 ${
                      showAllGames
                        ? 'bg-blue-500'
                        : 'bg-gray-300 dark:bg-gray-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                        showAllGames ? 'translate-x-[18px]' : 'translate-x-[3px]'
                      }`}
                    />
                  </button>
                </label>
              )}
              {!searchQuery && (
                <button
                  onClick={() => { clearHomeFeedCache(); loadRecentGames(true); }}
                  disabled={loading}
                  className="text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-200 font-medium disabled:opacity-50"
                >
                  {loading ? '⏳ Refreshing...' : '🔄 Refresh'}
                </button>
              )}
            </div>
          </div>
        )}
        
        {/* Show Recent Uploads Button - only show if we have recent games but they're hidden */}
        {!showRecentGames && games.length > 0 && searchQuery === '' && (
          <div className="text-center mb-6">
            <button
              onClick={() => setRecentGamesVisible(true)}
              className="px-6 py-3 bg-gradient-to-r from-blue-500 to-cyan-500 text-white rounded-lg hover:from-blue-600 hover:to-cyan-600 transition-all duration-200 font-medium shadow-lg hover:shadow-xl transform hover:scale-105"
            >
              Show Recent Uploads
            </button>
          </div>
        )}

        {/* Mobile-optimized Games Grid */}
        {layoutMode === 'horizontal' && (showRecentGames || searchQuery !== '') && displayGames.length > 0 && (
          <div className="mb-4 text-center">
            <div className="inline-flex items-center gap-2 px-4 py-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg text-sm text-blue-700 dark:text-blue-300">
              <span>⬅️</span>
              <span>Scroll horizontally to browse games</span>
              <span>➡️</span>
            </div>
          </div>
        )}

        {(showRecentGames || searchQuery !== '') && (() => {
          // Spinner is purely tied to the in-flight fetch. Enrichment (IGDB
          // images + Steam AppID resolution) runs in the background on the
          // server and is kept warm on a 25-minute cadence by the scheduler
          // — there's no longer a client-side poll clobbering the grid, so
          // whatever results we have are the source of truth until the user
          // navigates or clicks Refresh.
          const showSpinner = loading;
          return (
          <div
            className={defaultGridClass}
            style={layoutMode === 'grid' ? customGridStyle : undefined}
          >
            {showSpinner ? (
              <div className="col-span-full flex flex-col items-center justify-center py-12 space-y-4">
                <div className="relative">
                  <div className="animate-spin rounded-full h-16 w-16 border-4 border-gray-200 dark:border-gray-700 border-t-blue-500 dark:border-t-blue-400"></div>
                  <div className="absolute inset-0 flex items-center justify-center">
                    <span className="text-2xl">🔍</span>
                  </div>
                </div>
                <p className="text-gray-600 dark:text-gray-400 font-medium">
                  {searchQuery
                    ? `Searching for "${searchQuery}"...`
                    : 'Loading games...'}
                </p>
                <p className="text-sm text-gray-500 dark:text-gray-500">
                  Please wait while we fetch the results
                </p>
              </div>
            ) : displayGames.length === 0 ? (
              <div className="col-span-full flex flex-col items-center gap-3 py-8 text-center text-gray-500 dark:text-gray-400">
                <p>{error ? 'Failed to load games' : 'No games found'}</p>
                <button
                  type="button"
                  onClick={() => {
                    if (searchQuery.trim()) {
                      searchGames();
                    } else {
                      clearHomeFeedCache();
                      loadRecentGames(true);
                    }
                  }}
                  disabled={loading}
                  className="btn-glass min-h-[44px] text-sm disabled:opacity-50"
                >
                  Refresh
                </button>
              </div>
            ) : (
              displayGames
                .filter((game: DisplayGame) => {
                  if (searchQuery.trim()) return true;
                  if (showAllGames) return true;
                  return extractAppId(game) !== null;
                })
                .map((game: DisplayGame) => {
                  const trackState = getTrackState(game);
                  const resolvedAppId = extractAppId(game) || undefined;
                  // No Steam app ID (recomps, console ports...): look the game up on IGDB
                  // for a page, falling back to the source post when IGDB has no match.
                  const cardLink = resolvedAppId
                    ? `/appid/${resolvedAppId}`
                    : `/igdb?${new URLSearchParams({ title: game.originalTitle || game.title, src: game.link })}`;
                  return (
                    <GamePosterCard
                      key={game.displayKey}
                      postId={game.originalId?.toString()}
                      siteType={game.siteType}
                      embeddedDownloadLinks={game.downloadLinks}
                      link={cardLink}
                      sourceLink={game.link}
                      title={game.originalTitle || game.title}
                      posterName={game.csrinUploader || game.csrinAuthor || game.csrinOriginalPoster}
                      versionLabel={game.csrinReleaseLabel}
                      onlineFix={game.siteType === 'csrin' && Boolean(game.csrinOnlineFix)}
                      image={game.image}
                      badge={game.source}
                      badgeColor={trackState.isExactTracked ? 'purple' : trackState.isTrackedRelease ? 'green' : trackState.hasTrackedVariant ? 'yellow' : 'blue'}
                      hasUpdate={false}
                      isTracked={trackState.isExactTracked}
                      isTrackedRelease={trackState.isTrackedRelease}
                      hasTrackedVariant={trackState.hasTrackedVariant}
                      trackedVersion={trackState.trackedVersion}
                      trackedLabel={trackState.trackedLabel}
                      onTrack={status === 'authenticated' && !trackState.isTrackedRelease ? () => handleTrackGame(game) : undefined}
                      onUntrack={status === 'authenticated' && trackState.isExactTracked ? () => handleUntrackGame(game) : undefined}
                      trackButtonText={trackState.hasTrackedVariant ? '↻ Track This Version' : '➕ Track Game'}
                      className={layoutMode === 'horizontal' ? 'min-w-[160px] snap-start shrink-0' : ''}
                    />
                  );
                })
            )}
          </div>
          );
        })()}
      </div>
    );
  }

export default function Page() {
  return (
    <Suspense>
      <DashboardInner />
    </Suspense>
  );
}
