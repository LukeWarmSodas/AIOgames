import { AutoDownloadJob } from './models';
import { isTorrentUrl } from './downloadLinks';
import { addJd2Links, isJd2StatusConfigured, JD2_UNAVAILABLE_MESSAGE } from './jd2Client';
import logger from '../utils/logger';
import { resolveDatanodesLinks, sendWhenSolved } from './datanodesResolver';
import { getDownloadRoot, getRepackRoot, isRepackRelease } from './repackReleases';
import { isInternalHost } from './netGuard';

export type AutoDownloadLink = {
  service?: string;
  url: string;
  type?: string;
  /** Real file name, when the host's page gave one and the URL doesn't. */
  fileName?: string;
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
  /**
   * The post's other links, in post order, when the user sent one by hand.
   * Recorded on the job so failover can move on to them if the pick fails.
   */
  fallbackLinks?: AutoDownloadLink[];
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
const DEFAULT_HOST_HIERARCHY = ['multiup', 'gofile', 'pixeldrain', 'mediafire', 'buzzheavier', 'vikingfile', 'datanodes'];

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
  if (service.includes('buzzheavier') || url.includes('buzzheaviercom')) return 'buzzheavier';
  if (service.includes('vikingfile') || url.includes('vikingfilecom')) return 'vikingfile';
  if (service.includes('datanodes') || url.includes('datanodes')) return 'datanodes';
  return service || 'unknown';
}

/**
 * JD2 dispatch is for direct hoster links only. Magnets are not usable there,
 * and a .torrent URL would just be fetched as a file. Torrents are not
 * supported by this build, so both are filtered out.
 *
 * Links come from other people's posts, so one that points at this machine or
 * the LAN is dropped, as is one holding whitespace: JD2 reads that as several.
 */
function isDispatchableUrl(url: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(url)) return false;
  try {
    if (isInternalHost(new URL(url).hostname)) return false;
  } catch {
    return false;
  }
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

  // Array.sort is stable, so links on the same host keep the order the post
  // lists them in: the uploader's first mirror is tried first.
  return selected.sort((a, b) => rank(a.hostKey) - rank(b.hostKey));
}

/** "part1", "Part 2", ".part03.rar": pieces of one archive, not mirrors. */
export function partNumber(link: AutoDownloadLink): number | null {
  const match = `${link.service || ''} ${link.url}`.match(/\bpart\s*0*(\d{1,3})\b|\.part0*(\d{1,3})\b/i);
  return match ? Number(match[1] || match[2]) : null;
}

/**
 * The next link(s) to hand JD2, from a list already sorted by
 * sortDownloadLinksByJd2Hierarchy: the first one not yet tried.
 *
 * Several links on one host are usually mirrors of the same file, so they are
 * tried one at a time. A multi-part archive is the exception: its parts are
 * all needed, so they are sent together.
 */
export function nextJd2Attempt<T extends AutoDownloadLink & { hostKey: string }>(
  sortedLinks: T[],
  attemptedUrls: Iterable<string> = [],
): T[] {
  // Exact match: file-host IDs such as gofile's are case-sensitive.
  const attempted = new Set(attemptedUrls);
  const next = sortedLinks.find(link => !attempted.has(link.url));
  if (!next) return [];
  if (partNumber(next) === null) return [next];
  return sortedLinks.filter(link =>
    link.hostKey === next.hostKey
    && partNumber(link) !== null
    && !attempted.has(link.url));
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
  /** Titles and links that can name the release group. */
  releaseNames: Array<string | undefined>;
}): Promise<void> {
  // Links are checked too: a DataNodes link carries the real file name.
  const repackRoot = isRepackRelease([...params.releaseNames, ...params.links.flatMap(link => [link.url, link.fileName])])
    ? await getRepackRoot()
    : null;
  await addJd2Links({
    links: params.links.map(link => link.url),
    packageName: params.packageName,
    destinationFolder: repackRoot || getDownloadRoot(),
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

  const releaseNames = [params.gameTitle, params.version, ...sortedLinks.map(link => link.url)];

  try {
    // DataNodes needs clicks and a Cloudflare check before it gives a file, so
    // JD2 gets the direct link instead (jobs keep the original URLs). A check
    // that needs the user is held back and sent once they solve it.
    const resolution = await resolveDatanodesLinks(sortedLinks, { packageName, title: params.gameTitle });
    if (resolution.ready.length) {
      await sendJd2Links({ packageName, links: resolution.ready, releaseNames });
    }
    sendWhenSolved(
      resolution.held,
      packageName,
      links => sendJd2Links({ packageName, links, releaseNames }),
      async reason => {
        // 'failed' is not monitored, so the page doesn't reopen by itself.
        await AutoDownloadJob.updateMany(
          { packageName, status: { $in: ['sent', 'captcha', 'retrying'] } },
          { $set: { status: 'failed', message: `Nothing sent to JD2. ${reason}`, lastStatusAt: new Date() } },
        );
      },
    );

    const waiting = resolution.held.length
      ? ` Resolving ${resolution.held.length} link(s) in the background; they go to JDownloader when ready. If a check needs you, solve it at /datanodes.`
      : '';
    return {
      ...base,
      ok: true,
      outcome: 'sent',
      message: resolution.ready.length
        ? `Sent ${resolution.ready.length} link(s) to JDownloader.${waiting}`
        : waiting.trim(),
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

/**
 * Persist the outcome of a dispatch. Keyed by tracked game and post, or by the
 * post alone (trackedGameId null) for an untracked game.
 */
async function recordAutoDownloadJob(
  params: Omit<DispatchParams, 'trackedGameId'> & { trackedGameId?: string },
  result: Jd2DispatchResult,
  /**
   * The links JD2 was actually handed. They seed `attemptedUrls`, so failover
   * moves on to the next link in the list.
   */
  sentLinks: Array<AutoDownloadLink & { hostKey: string }> = [],
): Promise<void> {
  const candidateLinks = sortDownloadLinksByJd2Hierarchy(params.downloadLinks || []);
  const currentHost = sentLinks[0]?.hostKey || result.selectedHosts[0] || '';
  await AutoDownloadJob.findOneAndUpdate(
    { trackedGameId: params.trackedGameId || null, gameLink: params.gameLink },
    {
      $set: {
        userId: params.userId,
        trackedGameId: params.trackedGameId || null,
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
        attemptedUrls: sentLinks.map(link => link.url),
        status: result.outcome === 'sent' ? 'sent' : result.outcome === 'skipped' ? 'skipped' : 'failed',
        message: result.message,
        lastStatusAt: new Date(),
        ...(result.outcome === 'sent' ? { lastProgressAt: new Date() } : {}),
        ...(result.outcome === 'sent' ? { sentAt: new Date() } : {}),
        // A resend is a fresh JD2 package: forget the old one, or the monitor
        // reads its disappearance as "finished and auto-removed".
        ...(result.outcome === 'sent'
          ? { jdPackageId: '', jdLinkIds: [], progressBytes: 0, totalBytes: 0, speedBytesPerSecond: 0, etaSeconds: 0, retryCount: 0 }
          : {}),
      },
      ...(result.outcome === 'sent' ? { $unset: { captchaSince: 1 } } : {}),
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

  const firstAttempt = nextJd2Attempt(sortDownloadLinksByJd2Hierarchy(params.downloadLinks || []));

  const result = await performJd2Dispatch({
    ...params,
    downloadLinks: firstAttempt,
    ignoreHostPriority: true,
  });
  // Failover resumes from the link after these.
  try {
    await recordAutoDownloadJob(params, result, firstAttempt);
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
 *  - tolerates an untracked game. Its job is filed under the post alone
 *    (trackedGameId null), so it is still monitored and can fail over.
 */
export async function dispatchManualDownloadToJd2(
  params: ManualDispatchParams,
): Promise<Jd2DispatchResult> {
  const result = await performJd2Dispatch(params);

  // Untracked games are recorded too, by post, so their downloads get the
  // same monitoring and failover.
  if (params.trackedGameId || params.gameLink) {
    // A hand-picked link counts as tried; the rest of the post is what
    // failover works through next.
    const picked = params.ignoreHostPriority && params.fallbackLinks?.length
      ? sortDownloadLinksByJd2Hierarchy(params.downloadLinks || [], getHostHierarchy(), { ignoreHostPriority: true })
      : [];
    try {
      await recordAutoDownloadJob(
        {
          ...params,
          downloadLinks: picked.length
            ? [...(params.downloadLinks || []), ...(params.fallbackLinks || [])]
            : params.downloadLinks,
        },
        result,
        picked,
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
