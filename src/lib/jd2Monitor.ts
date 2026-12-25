import connectDB from './db';
import { AutoDownloadJob } from './models';
import { isJd2StatusConfigured, queryJd2Downloads, removeJd2Links, removeJd2LinksAndFiles, removeJd2Packages, type Jd2Link, type Jd2Package } from './jd2Client';
import { nextJd2Attempt, partNumber, performJd2Dispatch, type AutoDownloadLink } from './jd2AutoDownloads';
import { getLocalProfile } from './localProfile';
import { isAwaitingDatanodes } from './datanodesResolver';
import { runLibraryScan } from './libraryScanner';
import { moveFinishedRepack } from './repackReleases';
import logger from '../utils/logger';

type MonitoredJob = {
  _id: unknown;
  gameTitle: string;
  version?: string;
  gameLink: string;
  packageName: string;
  currentHost?: string;
  attemptedHosts?: string[];
  attemptedUrls?: string[];
  captchaSince?: Date;
  hierarchy?: string[];
  downloadLinks?: Array<AutoDownloadLink & { hostKey?: string }>;
  jdPackageId?: string;
  jdLinkIds?: string[];
  progressBytes?: number;
  totalBytes?: number;
  lastProgressAt?: Date;
  sentAt?: Date;
  retryCount?: number;
};

type DownloadState = 'waiting' | 'downloading' | 'stalled' | 'captcha' | 'offline' | 'error' | 'completed';

function envFlag(name: string, defaultValue = false): boolean {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function envMinutes(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Statuses where the host refuses this connection outright (Cloudflare block,
 * premium-only file). Every link on that host would fail the same way, so
 * failover skips the rest of them. Download limits (gofile's monthly cap) are
 * left out on purpose: JD2 gets past those through a proxy, so the download
 * just waits and carries on.
 */
function hostBlockedReason(statusText: string): boolean {
  return /premium only|only for premium|premium account|blocked by cloudflare|site-protection|ip (?:is )?blocked|ip address (?:is )?blocked|banned/i.test(statusText);
}

function saysDone(status?: string): boolean {
  return /\b(finished|complete|completed|downloaded)\b/i.test(status || '');
}

export function classifyDownload(pkg: Jd2Package, links: Jd2Link[], stalled: boolean): DownloadState {
  const statusText = [pkg.status, ...links.map(link => link.status)].join(' ').toLowerCase();
  const loadedBytes = Math.max(Number(pkg.bytesLoaded || 0), links.reduce((sum, link) => sum + Number(link.bytesLoaded || 0), 0));
  const totalBytes = Math.max(Number(pkg.bytesTotal || 0), links.reduce((sum, link) => sum + Number(link.bytesTotal || 0), 0));
  if (
    pkg.finished
    || (links.length > 0 && links.every(link => link.finished))
    || saysDone(pkg.status)
    || (links.length > 0 && links.every(link => saysDone(link.status)))
  ) return 'completed';
  // All bytes are in, but JD2 may still be checking the file, which keeps its
  // .part name until then. That can take long on a busy disk, so it must not
  // count as done (nothing to move or scan yet) nor as stalled.
  if (totalBytes > 0 && loadedBytes >= totalBytes) {
    const busy = pkg.running || links.some(link => link.running)
      || /\b(?:crc|md5|sha\d*|hash)\b.*\brunning\b|checking|verifying/.test(statusText);
    return busy ? 'downloading' : 'completed';
  }
  if (/captcha|recaptcha|hcaptcha|cutcaptcha/.test(statusText)) return 'captcha';
  if (hostBlockedReason(statusText)) return 'error';
  if (/offline|file not found|not found|does not exist|404/.test(statusText)) return 'offline';
  if (/too many retries|plugin defect|invalid destination|disk full|no account|account is missing|fatal|failed|error/.test(statusText)) return 'error';
  if (pkg.running || pkg.speed > 0 || links.some(link => link.running || link.speed > 0)) return 'downloading';
  if (stalled) return 'stalled';
  return 'waiting';
}

/** Whether JD2 is actively downloading something other than this package. */
function jd2IsBusyElsewhere(packages: Jd2Package[], allLinks: Jd2Link[], packageId: string): boolean {
  return packages.some(other => String(other.uuid) !== packageId && (other.running || Number(other.speed || 0) > 0))
    || allLinks.some(link => String(link.packageUUID) !== packageId && (link.running || Number(link.speed || 0) > 0));
}

function packageLinks(allLinks: Jd2Link[], packageId: string): Jd2Link[] {
  return allLinks.filter(link => String(link.packageUUID) === packageId);
}

type JobLink = AutoDownloadLink & { hostKey: string };

function jobLinks(job: MonitoredJob): JobLink[] {
  // Stored already sorted by host priority, in the order the post lists them.
  return (job.downloadLinks || []).map(link => ({ ...link, hostKey: link.hostKey || '' }));
}

/** Host of the link group JD2 is working on now. */
function currentHostKey(job: MonitoredJob): string | undefined {
  const tried = attemptedUrls(job);
  const last = tried[tried.length - 1];
  return jobLinks(job).find(link => link.url === last)?.hostKey || job.currentHost || undefined;
}

/** URLs already handed to JD2. Jobs from before per-link failover only recorded hosts. */
function attemptedUrls(job: MonitoredJob): string[] {
  if (job.attemptedUrls?.length) return job.attemptedUrls;
  const hosts = new Set([...(job.attemptedHosts || []), job.currentHost || ''].filter(Boolean));
  return jobLinks(job).filter(link => hosts.has(link.hostKey)).map(link => link.url);
}

async function dispatchLinks(job: MonitoredJob, links: JobLink[], reason: string): Promise<boolean> {
  if (!links.length) return false;
  const host = links[0].hostKey;
  const position = jobLinks(job).findIndex(link => link.url === links[0].url) + 1;

  const result = await performJd2Dispatch({
    gameTitle: job.gameTitle,
    version: job.version,
    gameLink: job.gameLink,
    downloadLinks: links,
    ignoreHostPriority: true,
  });

  await AutoDownloadJob.updateOne(
    { _id: job._id },
    {
      $set: {
        status: result.ok ? 'retrying' : 'error',
        currentHost: host,
        selectedHosts: result.selectedHosts,
        message: result.ok ? `${reason} Trying link ${position} (${host}).` : result.message,
        sentAt: new Date(),
        lastStatusAt: new Date(),
        lastProgressAt: new Date(),
        jdPackageId: '',
        jdLinkIds: [],
        progressBytes: 0,
        speedBytesPerSecond: 0,
      },
      $addToSet: { attemptedHosts: host, attemptedUrls: { $each: links.map(link => link.url) } },
      $inc: { retryCount: 1 },
    },
  );
  return result.ok;
}

/** Re-send the links JD2 was last given, e.g. when it never created the package. */
async function resendCurrent(job: MonitoredJob, reason: string): Promise<boolean> {
  const tried = attemptedUrls(job);
  const last = tried[tried.length - 1];
  const links = jobLinks(job);
  const lastLink = links.find(link => link.url === last);
  if (!lastLink) return false;
  // The last attempt was one mirror, or every part of one multi-part archive.
  const lastGroup = partNumber(lastLink) === null
    ? [lastLink]
    : links.filter(link => link.hostKey === lastLink.hostKey && partNumber(link) !== null && tried.includes(link.url));
  return dispatchLinks(job, lastGroup, reason);
}

async function failOver(job: MonitoredJob, links: Jd2Link[], reason: string, skipHost?: string): Promise<void> {
  // A host-wide block fails every link on that host, so count them all as tried.
  const skipped = skipHost ? jobLinks(job).filter(link => link.hostKey === skipHost).map(link => link.url) : [];
  const next = nextJd2Attempt(jobLinks(job), [...attemptedUrls(job), ...skipped]);

  if (!next.length) {
    await AutoDownloadJob.updateOne(
      { _id: job._id },
      { $set: { status: 'failed', message: `${reason} No other links remain.`, lastStatusAt: new Date() } },
    );
    return;
  }

  const linkIds = links.map(link => String(link.uuid)).filter(Boolean);
  try {
    await removeJd2Links(linkIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await AutoDownloadJob.updateOne(
      { _id: job._id },
      { $set: { status: 'error', message: `${reason} Could not remove the failed JD2 links: ${message}`, lastStatusAt: new Date() } },
    );
    return;
  }

  await dispatchLinks(job, next, reason);
}

export async function monitorJd2Downloads(): Promise<void> {
  if (!isJd2StatusConfigured()) return;
  await connectDB();

  const jobs = await AutoDownloadJob.find({
    downloader: { $in: ['jd2-api', 'jd2-folderwatch', 'mixed'] },
    status: { $in: ['queued', 'sent', 'waiting', 'downloading', 'stalled', 'captcha', 'offline', 'error', 'retrying'] },
  }).lean<MonitoredJob[]>();

  const { packages, links } = await queryJd2Downloads();
  if (!jobs.length) {
    await clearFinishedPackages(packages, new Set());
    return;
  }
  const now = Date.now();
  const stallMs = envMinutes('JD2_STALL_MINUTES', 15) * 60_000;
  const missingMs = envMinutes('JD2_MISSING_JOB_MINUTES', 10) * 60_000;
  // Nobody watches a NAS for captchas; this is long enough to solve one from
  // the MyJDownloader app when wanted.
  const captchaMs = envMinutes('JD2_CAPTCHA_FALLBACK_MINUTES', 5) * 60_000;
  const finishedJobPackages = new Set<string>();

  for (const job of jobs) {
    try {
      const candidates = packages.filter(pkg =>
        (job.jdPackageId && String(pkg.uuid) === String(job.jdPackageId)) ||
        (!job.jdPackageId && pkg.name === job.packageName)
      );
      const completedCandidate = candidates.find(candidate =>
        classifyDownload(candidate, packageLinks(links, String(candidate.uuid)), false) === 'completed'
      );
      const pkg = (job.jdPackageId ? candidates.find(candidate => String(candidate.uuid) === String(job.jdPackageId)) : null)
        || completedCandidate
        || candidates.find(candidate => candidate.running)
        || candidates.find(candidate => !candidate.finished)
        || candidates[0];

      if (!pkg) {
        const wasObservedDownloading = Boolean(job.jdPackageId) && Number(job.progressBytes || 0) > 0;
        if (envFlag('JD2_REMOVES_FINISHED') && wasObservedDownloading) {
          const profile = await getLocalProfile();
          await runLibraryScan(profile.id).catch(error => {
            logger.warn(`Post-removal library scan failed for ${job.gameTitle}:`, error);
          });

          const refreshed = await AutoDownloadJob.findById(job._id)
            .select('status')
            .lean<{ status?: string } | null>();
          if (refreshed?.status !== 'completed') {
            await AutoDownloadJob.updateOne(
              { _id: job._id },
              {
                $set: {
                  status: 'completed',
                  message: 'JD2 removed the observed package after download; completion inferred from JD2 auto-remove settings.',
                  speedBytesPerSecond: 0,
                  etaSeconds: 0,
                  lastStatusAt: new Date(),
                },
              },
            );
          }
          continue;
        }

        if (isAwaitingDatanodes(job.packageName)) {
          // The link is held until the user solves DataNodes' check; keep the
          // missing-package timer from starting until it has actually been sent.
          await AutoDownloadJob.updateOne(
            { _id: job._id },
            { $set: { status: 'captcha', message: 'Waiting for the file link. If the page needs you, use the pop-up window or /datanodes.', sentAt: new Date(), lastStatusAt: new Date() } },
          );
          continue;
        }

        const sentAt = new Date(job.sentAt || 0).getTime();
        if (sentAt > 0 && now - sentAt >= missingMs) {
          if ((job.retryCount || 0) < 1 && attemptedUrls(job).length) {
            await resendCurrent(job, 'JD2 did not create the API job.');
          } else {
            await AutoDownloadJob.updateOne(
              { _id: job._id },
              { $set: { status: 'error', message: 'JD2 did not create the API job.', lastStatusAt: new Date() } },
            );
          }
        }
        continue;
      }

      const packageId = String(pkg.uuid);
      const currentLinks = packageLinks(links, packageId);

      // A hoster link can turn out to serve a .torrent, which JD2 just saves as a
      // file. It finishes in seconds, so check before anything counts it done.
      const torrentFiles = currentLinks.filter(link => /\.torrent$/i.test(String(link.name || '').trim()));
      if (torrentFiles.length) {
        const names = torrentFiles.map(link => link.name).join(', ');
        try {
          await removeJd2LinksAndFiles(torrentFiles.map(link => String(link.uuid)));
        } catch (error) {
          logger.warn(`Could not delete .torrent file(s) ${names} from JD2:`, error);
        }
        await failOver(job, currentLinks.filter(link => !torrentFiles.includes(link)), `The link gave a .torrent file (${names}), not the game.`);
        finishedJobPackages.add(packageId); // handled; keep the sweep off it
        continue;
      }
      const progressBytes = Math.max(Number(pkg.bytesLoaded || 0), currentLinks.reduce((sum, link) => sum + Number(link.bytesLoaded || 0), 0));
      const totalBytes = Math.max(Number(pkg.bytesTotal || 0), currentLinks.reduce((sum, link) => sum + Number(link.bytesTotal || 0), 0));
      const lastProgressAt = new Date(job.lastProgressAt || job.sentAt || 0).getTime();
      const madeProgress = progressBytes > Number(job.progressBytes || 0);
      const unfinished = !pkg.finished && (currentLinks.length === 0 || currentLinks.some(link => !link.finished));
      // JD2 runs only a few downloads at once. A package waiting for its turn
      // makes no progress but is not stuck, so its stall timer does not run.
      // Only a package that is plain waiting counts; one stuck on a captcha or
      // an error must keep its timer running so it can fail over.
      // A download limit (gofile's monthly cap) is waited out through JD2's
      // proxy, so it doesn't count as stalled either.
      const plainWaiting = unfinished && classifyDownload(pkg, currentLinks, false) === 'waiting';
      const waitingOnLimit = plainWaiting
        && /limit exceeded|download limit|traffic limit|quota/i.test([pkg.status, ...currentLinks.map(link => link.status)].join(' '));
      const queuedBehindOthers = plainWaiting
        && (waitingOnLimit || jd2IsBusyElsewhere(packages, links, packageId));
      const stalled = unfinished && !queuedBehindOthers && !madeProgress
        && lastProgressAt > 0 && now - lastProgressAt >= stallMs;
      const state = classifyDownload(pkg, currentLinks, stalled);
      const statusText = [pkg.status, ...currentLinks.map(link => link.status)].filter(Boolean).join(' | ');

      await AutoDownloadJob.updateOne(
        { _id: job._id },
        {
          $set: {
            status: state,
            jdPackageId: packageId,
            jdLinkIds: currentLinks.map(link => String(link.uuid)),
            progressBytes,
            totalBytes,
            speedBytesPerSecond: Math.max(Number(pkg.speed || 0), ...currentLinks.map(link => Number(link.speed || 0))),
            etaSeconds: Number(pkg.eta || 0),
            message: statusText || state,
            lastStatusAt: new Date(),
            ...(madeProgress || queuedBehindOthers ? { lastProgressAt: new Date() } : {}),
            ...(state === 'captcha' && !job.captchaSince ? { captchaSince: new Date() } : {}),
          },
          ...(state !== 'captcha' && job.captchaSince ? { $unset: { captchaSince: 1 } } : {}),
        },
      );

      if (['offline', 'error', 'stalled'].includes(state)) {
        const blocked = hostBlockedReason(statusText);
        const host = currentHostKey(job);
        await failOver(
          job,
          currentLinks,
          blocked
            ? `${host || 'The host'} is refusing downloads${statusText ? `: ${statusText}` : ''}.`
            : `JD2 reported ${state}${statusText ? `: ${statusText}` : ''}.`,
          blocked ? host : undefined,
        );
      } else if (state === 'captcha' && envFlag('JD2_FALLBACK_ON_CAPTCHA', true)) {
        const since = new Date(job.captchaSince || 0).getTime();
        if (since > 0 && now - since >= captchaMs) {
          await failOver(job, currentLinks, `JD2 waited ${Math.round(captchaMs / 60_000)} min for a captcha.`);
        }
      } else if (state === 'completed') {
        // Before the scan, so the library records where the file ends up.
        await moveFinishedRepack(currentLinks.map(link => ({ name: String(link.name || ''), size: Number(link.bytesTotal || 0) })));
        const profile = await getLocalProfile();
        await runLibraryScan(profile.id).catch(error => {
          logger.warn(`Post-download library scan failed for ${job.gameTitle}:`, error);
        });
        if (clearFinishedEnabled()) {
          await removeJd2Packages([packageId]);
          finishedJobPackages.add(packageId);
          await AutoDownloadJob.updateOne(
            { _id: job._id },
            { $set: { message: 'Finished. Removed from the JD2 download list; the files are kept.' } },
          );
        }
      }
    } catch (error) {
      logger.error(`JD2 monitor failed for ${job.gameTitle}:`, error);
    }
  }

  // Packages still tracked by a job that hasn't finished are left alone.
  const activePackages = new Set(
    jobs.map(job => String(job.jdPackageId || '')).filter(id => id && !finishedJobPackages.has(id)),
  );
  await clearFinishedPackages(packages.filter(pkg => !finishedJobPackages.has(String(pkg.uuid))), activePackages);
}

function clearFinishedEnabled(): boolean {
  return (process.env.JD2_CLEAR_FINISHED || 'true').trim().toLowerCase() !== 'false';
}

/**
 * Takes packages JD2 itself reports as finished off its download list so it
 * doesn't fill up with completed downloads. Only the list entry goes; the
 * files stay (archives are not extracted, so nothing is still working on them).
 */
async function clearFinishedPackages(packages: Jd2Package[], activePackages: Set<string>): Promise<void> {
  if (!clearFinishedEnabled()) return;
  const finished = packages
    .filter(pkg => pkg.finished === true && !activePackages.has(String(pkg.uuid)))
    .map(pkg => String(pkg.uuid));
  if (!finished.length) return;
  try {
    await removeJd2Packages(finished);
    logger.info(`Removed ${finished.length} finished package(s) from the JD2 download list.`);
  } catch (error) {
    logger.warn('Could not remove finished packages from JD2:', error);
  }
}
