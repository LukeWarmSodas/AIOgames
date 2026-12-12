'use client';

import { useRouter } from 'next/navigation';
import { ImageWithFallback } from '../utils/imageProxy';
import { GameDownloadLinks } from './GameDownloadLinks';
import { Jd2SendButton } from './Jd2SendButton';
import { ExternalLinkIcon } from './ExternalLinkIcon';

interface GamePosterCardProps {
  postId?: string;
  siteType?: string;
  embeddedDownloadLinks?: Array<{ url: string; label?: string; service?: string }>;
  link?: string;
  sourceLink?: string;
  title: string;
  posterName?: string;
  versionLabel?: string;
  onlineFix?: boolean;
  image: string;
  year?: string;
  badge?: string;
  badgeColor?: 'blue' | 'green' | 'purple' | 'red' | 'yellow';
  hasUpdate?: boolean;
  isTracked?: boolean;
  isTrackedRelease?: boolean;
  hasTrackedVariant?: boolean;
  trackedVersion?: string;
  trackedLabel?: string;
  onTrack?: () => void;
  onUntrack?: () => void;
  className?: string;
  trackButtonText?: string;
}

export function GamePosterCard({
  postId,
  siteType,
  embeddedDownloadLinks,
  link,
  sourceLink,
  title,
  posterName,
  versionLabel,
  onlineFix = false,
  image,
  year,
  badge,
  badgeColor = 'blue',
  hasUpdate = false,
  isTracked = false,
  isTrackedRelease = isTracked,
  hasTrackedVariant = false,
  trackedVersion,
  trackedLabel,
  onTrack,
  onUntrack,
  className = '',
  trackButtonText,
}: GamePosterCardProps) {
  const router = useRouter();

  // Normalise the raw csrin release label ("buildID: 123", "BUILD 123",
  // "build 123") to a consistent "Build 123" for display; leave version strings
  // like "v 1.5" alone.
  const prettyVersion = (versionLabel || '')
    .replace(/^\s*build\s*id\s*:?\s*/i, 'Build ')
    .replace(/^\s*build\s*:?\s*/i, 'Build ')
    .trim();

  const handleOpenLink = () => {
    if (!link) return;

    if (link.startsWith('/')) {
      router.push(link);
      return;
    }

    window.open(link, '_blank', 'noopener,noreferrer');
  };

  const badgeColors = {
    blue: 'bg-blue-600',
    green: 'bg-green-600',
    purple: 'bg-purple-600',
    red: 'bg-red-600',
    yellow: 'bg-yellow-600',
  };

  return (
    <div className={`relative group ${className}`}>
      {/* Poster Image Container */}
      <div 
        className={`relative rounded-lg overflow-hidden bg-gray-800 shadow-lg transition-all duration-300 group-hover:shadow-2xl group-hover:scale-105 h-[350px] sm:h-[420px] ${
          isTracked ? 'ring-2 ring-purple-500/70' : isTrackedRelease ? 'ring-2 ring-green-500/70' : hasTrackedVariant ? 'ring-2 ring-amber-400/70' : ''
        } ${link ? 'cursor-pointer' : ''}`}
        onClick={handleOpenLink}
      >
        {/* Image */}
        <ImageWithFallback
          src={image}
          alt={title}
          width={460}
          height={690}
          responsive
          className="w-full h-full object-cover"
        />
        
        {/* Gradient Overlay */}
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/50 to-transparent opacity-60 group-hover:opacity-80 transition-opacity" />
        
        {/* Top Badges */}
        <div className="absolute top-2 left-2 right-2 flex justify-between items-start z-10">
          <div className="flex items-center gap-1">
            {badge && (
              <span className={`${badgeColors[badgeColor]} text-white text-xs font-bold px-2 py-1 rounded`}>
                {badge}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {isTrackedRelease && (
              <span className={`${isTracked ? 'bg-purple-500/90' : 'bg-green-500/90'} text-white text-xs font-bold px-2 py-1 rounded flex items-center gap-1 shadow-lg`}>
                ✓ {trackedLabel || (trackedVersion ? `Tracking ${trackedVersion}` : 'Tracked')}
              </span>
            )}
            {!isTrackedRelease && hasTrackedVariant && (
              <span className="bg-amber-500/90 text-white text-xs font-bold px-2 py-1 rounded flex items-center gap-1 shadow-lg">
                ↻ {trackedLabel || (trackedVersion ? `Tracking another version (${trackedVersion})` : 'Tracking another version')}
              </span>
            )}
            {hasUpdate && (
              <span className="bg-green-500 text-white text-xs font-bold px-2 py-1 rounded animate-pulse">
                NEW
              </span>
            )}
          </div>
        </div>

        {/* Title Overlay - Always visible at bottom */}
        <div className="absolute bottom-0 left-0 right-0 p-3 z-10 bg-gradient-to-t from-black/90 to-transparent">
          {posterName && (
            <p className="text-gray-300 text-[11px] font-medium mb-0.5 truncate">
              <span className="text-gray-400">by</span> {posterName}
            </p>
          )}
          <h3 className="text-white font-bold text-sm mb-1 line-clamp-2">
            {title}
          </h3>
          <div className="flex flex-wrap items-center gap-1">
            {prettyVersion && (
              <span className="inline-block bg-black/60 text-gray-200 text-[10px] font-mono px-1.5 py-0.5 rounded border border-white/10">
                {prettyVersion}
              </span>
            )}
            {onlineFix && (
              <span className="inline-block bg-cyan-600/90 text-white text-[10px] font-bold px-1.5 py-0.5 rounded" title="Bundles an Online-Fix multiplayer crack">
                Online-Fix
              </span>
            )}
          </div>
          {year && (
            <p className="text-gray-300 text-xs">{year}</p>
          )}
        </div>

        {/* Hover Overlay with Quick Actions - Positioned at bottom */}
        <div className="absolute inset-0 bg-black/95 opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex flex-col justify-end p-4 z-20">
          <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
            <h4 className="text-white font-bold text-base mb-3 line-clamp-3">{title}</h4>
            
            {postId && siteType && (
              <div onClick={(e) => e.stopPropagation()}>
                <GameDownloadLinks
                  postId={postId}
                  siteType={siteType}
                  postUrl={sourceLink || link}
                  embeddedDownloadLinks={embeddedDownloadLinks}
                  gameTitle={title}
                  className="w-full"
                />
              </div>
            )}

            {/* Hands the release straight to JDownloader without tracking it first. */}
            <div onClick={(e) => e.stopPropagation()}>
              <Jd2SendButton
                postId={postId}
                siteType={siteType}
                title={title}
                gameLink={sourceLink || link}
                downloadLinks={embeddedDownloadLinks}
              />
            </div>

            {/* View Original Post */}
            {(sourceLink || link) && (
              <a
                href={sourceLink || link}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="flex items-center justify-center gap-2 w-full px-4 py-2.5 bg-gray-700 hover:bg-gray-600 text-white rounded-lg transition-colors text-sm font-medium"
              >
                <ExternalLinkIcon className="w-3.5 h-3.5" /> View Original Post
              </a>
            )}

            {/* Track/Untrack Button */}
            {(onTrack || onUntrack) && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (isTracked && onUntrack) {
                    onUntrack();
                  } else if (!isTracked && onTrack) {
                    onTrack();
                  }
                }}
                className={`block w-full px-4 py-2.5 ${
                  isTracked 
                    ? 'bg-red-600 hover:bg-red-700' 
                    : 'bg-green-600 hover:bg-green-700'
                } text-white rounded-lg transition-colors text-sm font-medium`}
              >
                {isTracked ? '🗑️ Stop Tracking' : (trackButtonText || '➕ Track Game')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
