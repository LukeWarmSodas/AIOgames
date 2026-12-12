import { AutoDownloadJob } from './models';
import { isTorrentUrl } from './downloadLinks';
import { addJd2Links, isJd2StatusConfigured, JD2_UNAVAILABLE_MESSAGE } from './jd2Client';
import logger from '../utils/logger';

export type AutoDownloadLink = {
  service?: string;
  url: string;
  type?: string;
};

type DispatchParams = {
  userId: string;
  trackedGameId: string;
  gameTitle: string;
  version?: string;
  gameLink: string;
  downloadLinks?: AutoDownloadLink[];
};

/**
 * Same as DispatchParams, but a manual send may target an untracked game and
 * may carry links the user picked themselves.
 */
type ManualDispatchParams = Omit<DispatchParams, 'trackedGameId'> & {
  trackedGameId?: string;
  /** Set when the user chose these links, bypassing host-priority filtering. */
  ignoreHostPriority?: boolean;
};

export type Jd2DispatchOutcome = 'sent' | 'skipped' | 'failed' | 'disabled' | 'duplicate';

export type Jd2DispatchResult = {
  ok: boolean;
  outcome: Jd2DispatchOutcome;
  message: string;
  packageName: string;
  linkCount: number;
  selectedHosts: string[];
  hierarchy: string[];
};

type ExistingAutoDownloadJob = {
  status?: string;
};

// MultiUp first: it mirrors an upload across several hosts and hands JD2 the
// working one, so it survives an individual host being down or rate limiting.
const DEFAULT_HOST_HIERARCHY = ['multiup', 'gofile', 'pixeldrain', 'mediafire', 'datanodes'];

function envFlag(name: string, defaultValue = false): boolean {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function getHostHierarchy(): string[] {
  const raw = process.env.JD2_HOST_PRIORITY || process.env.AUTO_DOWNLOAD_HOST_PRIORITY;
  const values = raw
    ? raw.split(',').map(v => normalizeHostKey(v)).filter(Boolean)
    : DEFAULT_HOST_HIERARCHY;
  return [...new Set(values)];
}

function normalizeHostKey(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function detectHost(link: AutoDownloadLink): string {
  const service = normalizeHostKey(link.service || '');
  const url = normalizeHostKey(link.url || '');

  // Matched on the bare name so multiup.io / .org / .eu all resolve, since
  // normalizeHostKey has already stripped the dots.
  if (service.includes('multiup') || url.includes('multiup')) return 'multiup';
  if (service.includes('gofile') || url.includes('gofileio')) return 'gofile';
  if (service.includes('pixeldrain') || url.includes('pixeldraincom')) return 'pixeldrain';
  if (service.includes('mediafire') || url.includes('mediafirecom')) return 'mediafire';
  if (service.includes('datanodes') || url.includes('datanodes')) return 'datanodes';
  return service || 'unknown';
}

/**
 * JD2 dispatch is for direct hoster links only. Magnets are not usable there,
 * and a .torrent URL would just be fetched as a file. Torrents are not
 * supported by this build, so both are filtered out.
 */
function isDispatchableUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  return !isTorrentUrl(url);
}

export function sortDownloadLinksByJd2Hierarchy(
  links: AutoDownloadLink[],
  hierarchy = getHostHierarchy(),
  options: { ignoreHostPriority?: boolean } = {},
): Array<AutoDownloadLink & { hostKey: string }> {
  const seen = new Set<string>();
  const selected = links
    .map(link => ({ ...link, hostKey: detectHost(link) }))
    .filter(link => {
      const url = String(link.url || '').trim();
      if (!url) return false;
      // Applies to explicit sends too: choosing a magnet does not make JD2 able
      // to act on it, so it is filtered rather than dispatched into a no-op.
      if (!isDispatchableUrl(url)) return false;
      // The hierarchy exists to pick a host on the user's behalf. When they
      // picked the link themselves there is nothing left to choose, so honour
      // it even if the host isn't listed.
      if (!options.ignoreHostPriority && !hierarchy.includes(link.hostKey)) return false;
      const key = url.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  // Unlisted hosts sort last rather than being dropped.
  const rank = (hostKey: string) => {
    const index = hierarchy.indexOf(hostKey);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };

  return selected.sort((a, b) => {
    const hostDelta = rank(a.hostKey) - rank(b.hostKey);
    if (hostDelta !== 0) return hostDelta;
    return a.url.localeCompare(b.url);
  });
}

function sanitizePackagePart(value: string): string {
  return value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function buildPackageName(gameTitle: string, version?: string): string {
  const title = sanitizePackagePart(gameTitle) || 'AIOgames Download';
  // The links endpoint's placeholder for "version unknown"; not worth a name.
  const versionPart = /^latest release$/i.test((version || '').trim()) ? '' : sanitizePackagePart(version || '');
  return versionPart && !title.toLowerCase().includes(versionPart.toLowerCase())
    ? `${title} - ${versionPart}`
    : title;
}

async function sendJd2Links(params: {
  packageName: string;
  links: Array<AutoDownloadLink & { hostKey: string }>;
}): Promise<void> {
  await addJd2Links({
    links: params.links.map(link => link.url),
    packageName: params.packageName,
    destinationFolder: (process.env.JD2_DOWNLOAD_ROOT || process.env.LIBRARY_DOWNLOAD_ROOT || '').trim() || undefined,
    autostart: envFlag('JD2_AUTO_START', true),
    overwritePackagizerRules: envFlag('JD2_OVERWRITE_PACKAGIZER', false),
  });

}

/** True when the scheduled update-check pipeline is allowed to dispatch on its own. */
export function isJd2AutoDispatchEnabled(): boolean {
  return envFlag('JD2_AUTO_DOWNLOADS_ENABLED') || envFlag('AUTO_DOWNLOADS_ENABLED');
}

/**
 * Link selection + JD2 API dispatch, with no database side effects.
 *
 * Shared by the automatic pipeline and the manual "Send to JD2" action so the
 * two can never drift on host priority or package naming.
 */
export async function performJd2Dispatch(
  params: Pick<DispatchParams, 'gameTitle' | 'version' | 'gameLink' | 'downloadLinks'> & {
    ignoreHostPriority?: boolean;
  },
): Promise<Jd2DispatchResult> {
  const hierarchy = getHostHierarchy();
  const sortedLinks = sortDownloadLinksByJd2Hierarchy(params.downloadLinks || [], hierarchy, {
    ignoreHostPriority: params.ignoreHostPriority,
  });
  const packageName = buildPackageName(params.gameTitle, params.version);
  const selectedHosts = [...new Set(sortedLinks.map(link => link.hostKey))];

  const base = { packageName, linkCount: sortedLinks.length, selectedHosts, hierarchy };

  if (!sortedLinks.length) {
    return {
      ...base,
      ok: false,
      outcome: 'skipped',
      message: params.ignoreHostPriority
        ? 'JDownloader cannot take magnet or .torrent links.'
        : `No links from a preferred host (${hierarchy.join(', ')}) were found for this release.`,
    };
  }

  if (!isJd2StatusConfigured()) {
    return {
      ...base,
      ok: false,
      outcome: 'failed',
      message: JD2_UNAVAILABLE_MESSAGE,
    };
  }

  try {
    await sendJd2Links({
      packageName,
      links: sortedLinks,
    });

    return {
      ...base,
      ok: true,
      outcome: 'sent',
      message: `Sent ${sortedLinks.length} link(s) to JDownloader.`,
    };
  } catch (error) {
    return {
      ...base,
      ok: false,
      outcome: 'failed',
      message: error instanceof Error ? error.message : 'Failed to send links to JDownloader.',
    };
  }
}

/** Persist the outcome of a dispatch against its tracked game. */
async function recordAutoDownloadJob(
  params: DispatchParams,
  result: Jd2DispatchResult,
  /**
   * The host JD2 was actually handed links for.
   *
   * This seeds `attemptedHosts`, which is what failover subtracts from the
   * hierarchy to choose a replacement.
   */
  jd2Host?: string,
): Promise<void> {
  const candidateLinks = sortDownloadLinksByJd2Hierarchy(params.downloadLinks || []);
  const currentHost = jd2Host || result.selectedHosts[0] || '';
  await AutoDownloadJob.findOneAndUpdate(
    { trackedGameId: params.trackedGameId, gameLink: params.gameLink },
    {
      $set: {
        userId: params.userId,
        trackedGameId: params.trackedGameId,
        gameTitle: params.gameTitle,
        version: params.version || '',
        gameLink: params.gameLink,
        packageName: result.packageName,
        downloader: 'jd2-api',
        linkCount: result.linkCount,
        selectedHosts: result.selectedHosts,
        hierarchy: result.hierarchy,
        downloadLinks: candidateLinks,
        currentHost,
        attemptedHosts: currentHost ? [currentHost] : [],
        status: result.outcome === 'sent' ? 'sent' : result.outcome === 'skipped' ? 'skipped' : 'failed',
        message: result.message,
        lastStatusAt: new Date(),
        ...(result.outcome === 'sent' ? { lastProgressAt: new Date() } : {}),
        ...(result.outcome === 'sent' ? { sentAt: new Date() } : {}),
      },
    },
    { upsert: true, new: true },
  );
}

/**
 * Automatic dispatch from the update-check pipeline. Gated behind the
 * auto-download env flag and skips releases already dispatched.
 */
export async function dispatchAutoDownloadToJd2(params: DispatchParams): Promise<boolean> {
  if (!isJd2AutoDispatchEnabled()) {
    return false;
  }

  const existing = await AutoDownloadJob.findOne({
    trackedGameId: params.trackedGameId,
    gameLink: params.gameLink,
  }).lean<ExistingAutoDownloadJob | null>();

  if (existing?.status && !['failed', 'skipped'].includes(existing.status)) {
    logger.info(`JD2 auto-download already dispatched for ${params.gameTitle}: ${params.gameLink}`);
    return false;
  }

  const sortedJd2Links = sortDownloadLinksByJd2Hierarchy(params.downloadLinks || []);
  const firstHost = sortedJd2Links[0]?.hostKey;
  const firstHostLinks = firstHost
    ? sortedJd2Links.filter(link => link.hostKey === firstHost)
    : [];

  const result = await performJd2Dispatch({
    ...params,
    downloadLinks: firstHostLinks,
    ignoreHostPriority: true,
  });
  // `firstHost` is the host JD2 was given links for, so it is what failover
  // must treat as already attempted.
  try {
    await recordAutoDownloadJob(params, result, firstHost);
  } catch (error) {
    // The links already reached JD2; losing the record only costs progress tracking.
    logger.error(`Could not record the JD2 job for ${params.gameTitle}:`, error);
  }

  if (result.ok) {
    logger.info(`Sent ${result.linkCount} auto-download link(s) to JD2 for ${params.gameTitle}`);
  } else if (result.outcome === 'skipped') {
    logger.info(`Auto-download skipped for ${params.gameTitle}: ${result.message}`);
  } else {
    logger.error(`Failed to dispatch auto-download for ${params.gameTitle}: ${result.message}`);
  }

  return result.ok;
}

/**
 * Manual dispatch triggered by the user from the UI.
 *
 * Differs from the automatic path in three ways, all deliberate:
 *  - not gated by the auto-download env flag; that flag governs unattended
 *    dispatch, and an explicit click is consent on its own,
 *  - re-sends a release that was already dispatched, because asking again is
 *    the normal way to recover from a download the user cancelled in JD2,
 *  - tolerates an untracked game. The AutoDownloadJob ledger requires a
 *    tracked game, so an untracked send still reaches JD2 but isn't recorded.
 */
export async function dispatchManualDownloadToJd2(
  params: ManualDispatchParams,
): Promise<Jd2DispatchResult> {
  const result = await performJd2Dispatch(params);

  if (params.trackedGameId) {
    try {
      await recordAutoDownloadJob(
        { ...params, trackedGameId: params.trackedGameId },
        result,
      );
    } catch (error) {
      // Bookkeeping must not mask links that were accepted successfully.
      logger.warn(`Could not record manual JD2 job for ${params.gameTitle}:`, error);
    }
  }

  if (result.ok) {
    logger.info(`Manual JD2 send: ${result.linkCount} link(s) for ${params.gameTitle}`);
  } else {
    logger.warn(`Manual JD2 send did not dispatch ${params.gameTitle}: ${result.message}`);
  }

  return result;
}
