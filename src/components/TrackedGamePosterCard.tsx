'use client';

import { useRouter } from 'next/navigation';
import { ImageWithFallback } from '../utils/imageProxy';
import { GameDownloadLinks } from './GameDownloadLinks';
import { ExternalLinkIcon } from './ExternalLinkIcon';

interface UpdateHistoryItem {
  version: string;
  dateFound: string;
  gameLink: string;
  isLatest?: boolean;
}

interface TrackedGamePosterCardProps {
  gameId: string;
  appid?: number;
  gogProductId?: number;
  title: string;
  originalTitle?: string;
  description?: string;
  image: string;
  hasUpdate?: boolean;
  gameLink: string;
  lastKnownVersion?: string;
  currentBuildNumber?: string;
  currentVersionNumber?: string;
  steamVerified?: boolean;
  steamName?: string;
  gogVerified?: boolean;
  buildNumberVerified?: boolean;
  notificationsEnabled?: boolean;
  gogName?: string;
  gogVersion?: string;
  gogBuildId?: string;
  gogLastChecked?: Date;
  gogLatestVersion?: string;
  gogLatestBuildId?: string;
  gogLatestDate?: string;
  steamdbUpdate?: {
    version?: string;
    buildNumber?: string;
    date?: string;
  };
  libraryMatch?: {
    title: string;
    fileName: string;
    relativePath: string;
    fileSizeBytes?: number | null;
  } | null;
  updateHistory?: UpdateHistoryItem[];
  downloadStatus?: {
    status: string;
    message?: string;
    currentHost?: string;
    progressBytes: number;
    totalBytes: number;
    speedBytesPerSecond: number;
    retryCount: number;
  };
  onUntrack: () => void;
  onCheckUpdate: () => void;
  onRefresh?: () => void;
  isCheckingUpdate?: boolean;
  className?: string;
}

export function TrackedGamePosterCard(props: TrackedGamePosterCardProps) {
  const {
    gameId,
    appid,
    title,
    image,
    hasUpdate = false,
    gameLink,
    steamVerified,
    steamName,
    currentVersionNumber,
    currentBuildNumber,
    steamdbUpdate,
    gogLatestVersion,
    gogLatestBuildId,
    libraryMatch,
    downloadStatus,
    onUntrack,
    onCheckUpdate,
    isCheckingUpdate = false,
    className = '',
  } = props;
  const router = useRouter();
  const statusColors: Record<string, string> = {
    completed: 'bg-emerald-500',
    downloading: 'bg-blue-500',
    waiting: 'bg-slate-500',
    sent: 'bg-slate-500',
    queued: 'bg-slate-500',
    retrying: 'bg-cyan-500',
    captcha: 'bg-amber-500',
    stalled: 'bg-orange-500',
    offline: 'bg-red-500',
    error: 'bg-red-500',
    failed: 'bg-red-600',
  };
  const downloadPercent = downloadStatus?.totalBytes
    ? Math.min(100, Math.round((downloadStatus.progressBytes / downloadStatus.totalBytes) * 100))
    : 0;

  const displayTitle = steamVerified && steamName ? steamName : title;
  const installed = formatVersion(currentVersionNumber, currentBuildNumber);
  const latest = formatVersion(
    steamdbUpdate?.version || gogLatestVersion,
    steamdbUpdate?.buildNumber || gogLatestBuildId,
  );
  const versionLine = hasUpdate && latest && latest !== installed
    ? `${installed || 'Installed'} → ${latest}`
    : installed || latest || '';

  const handleOpenDetails = () => {
    if (appid) {
      router.push(`/appid/${appid}`);
      return;
    }

    router.push(`/unverified/${gameId}`);
  };

  // Collapsed view (poster card)
  return (
    <div className={`group self-start flex flex-col gap-2 ${className}`}>
      {/* Cover */}
      <div
        className="relative rounded-2xl overflow-hidden bg-slate-800 border border-slate-200 dark:border-white/10 aspect-[4/5] cursor-pointer transition-colors duration-200 group-hover:border-primary-400/60"
        onClick={handleOpenDetails}
      >
        <ImageWithFallback
          src={image}
          alt={title}
          width={460}
          height={690}
          responsive
          deferUntilVisible
          className="w-full h-full object-cover"
        />

        {/* Soft fade so the pills stay readable on bright covers */}
        <div className="absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/50 to-transparent pointer-events-none" />

        {/* Status pills - top left */}
        <div className="absolute top-2 left-2 right-20 flex flex-wrap items-start gap-1 z-30">
          {hasUpdate && (
            <span className="status-pill bg-warning-400 text-stone-900">Update</span>
          )}
          {isCheckingUpdate && (
            <span className="status-pill bg-slate-700 text-slate-100">Checking</span>
          )}
          {libraryMatch && (
            <span className="status-pill bg-success-700 text-success-50">On NAS</span>
          )}
          {!appid && (
            <span className="status-pill bg-slate-900/80 text-warning-300 border border-warning-400/50">No AppID</span>
          )}
          {downloadStatus && (
            <span
              className={`status-pill ${statusColors[downloadStatus.status] || 'bg-slate-500'} text-white max-w-full truncate`}
              title={downloadStatus.message || downloadStatus.status}
            >
              JD2 {downloadStatus.status.toUpperCase()}
              {downloadStatus.currentHost ? ` - ${downloadStatus.currentHost}` : ''}
              {downloadStatus.status === 'downloading' && downloadPercent > 0 ? ` ${downloadPercent}%` : ''}
            </span>
          )}
        </div>

        {/* Actions - top right */}
        <div className="absolute top-2 right-2 flex items-center gap-1.5 z-30">
          <button
            onClick={(e) => {
              e.stopPropagation();
              onCheckUpdate();
            }}
            disabled={isCheckingUpdate}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-slate-900/75 hover:bg-primary-500 text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            title="Check for updates"
            aria-label="Check for updates"
          >
            {isCheckingUpdate ? (
              <div className="animate-spin rounded-full h-4 w-4 border-2 border-white border-t-transparent" />
            ) : (
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            )}
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onUntrack();
            }}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-slate-900/75 hover:bg-red-600 text-white transition-colors"
            title="Stop tracking this game"
            aria-label="Stop tracking this game"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
          </button>
        </div>

        {/* Hover Overlay with Quick Actions */}
        <div className="absolute inset-0 bg-slate-950/95 opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex flex-col justify-end p-4 z-20">
          <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
            <h4 className="text-white font-bold text-base mb-3 line-clamp-3">{displayTitle}</h4>

            <a
              href={gameLink}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="block w-full px-3 py-2 bg-primary-500 hover:bg-primary-600 text-white rounded-xl transition-colors text-sm font-medium flex items-center justify-center gap-1"
              title="Open game page"
            >
              <ExternalLinkIcon className="w-3 h-3" /> Open Source Page
            </a>

            <div onClick={(e) => e.stopPropagation()}>
              <GameDownloadLinks 
                gameId={gameId}
                gameTitle={title}
                className="w-full"
              />
            </div>

            {libraryMatch && (
              <div className="rounded-xl border border-emerald-400/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100">
                <div className="font-semibold text-emerald-200">Available locally</div>
                <div className="mt-1 break-all">{libraryMatch.relativePath}</div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Title and version under the cover */}
      <button
        type="button"
        onClick={handleOpenDetails}
        className="text-left px-0.5 flex flex-col gap-0.5"
      >
        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 line-clamp-2">{displayTitle}</span>
        {versionLine && (
          <span className={`text-xs ${hasUpdate ? 'text-warning-600 dark:text-warning-300' : 'text-slate-500 dark:text-slate-400'}`}>
            {versionLine}
          </span>
        )}
      </button>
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
