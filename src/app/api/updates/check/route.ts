import { NextResponse } from 'next/server';
import connectDB from '../../../../lib/db';
import { TrackedGame } from '../../../../lib/models';
import { getCurrentUser } from '../../../../lib/auth';
import mongoose from 'mongoose';
import { detectSequel } from '../../../../utils/sequelDetection';
import { sendUpdateNotification, createUpdateNotificationData } from '../../../../utils/notifications';
import { cleanGameTitle, decodeHtmlEntities, extractReleaseGroup, is0xdeadcodeRelease, isOnlineFixRelease, resolvePubTimestampFromBuild, resolvePubTimestampFromVersion } from '../../../../utils/steamApi';
import logger from '../../../../utils/logger';
import { getRecentUploads, clearGameApiCache } from '../../../../lib/gameapi';
import { fetchCsrinRecentFromBackend, isPatchRelease, withVersionBearingTitle } from '../../../../lib/csrinBackend';
import { isRepackPost } from '../../../../lib/repackFilter';
import { isOnlineFixPost } from '../../../../lib/onlineFixFilter';
import { syncRssDownloadLinksCache } from '../../../../lib/trackedGameDownloadLinks';
import { dispatchAutoDownloadToJd2 } from '../../../../lib/jd2AutoDownloads';

import { calculateGameSimilarity } from '../../../../utils/titleMatching';

import {
  compareSemanticVersions,
  compareVersions,
  detectVersionScheme,
  enrichVersionInfoWithSteamDb,
  extractVersionInfo,
  fetchDownloadLinks,
  isSameReleaseVersion,
  parsePubTimestamp,
  type EnhancedMatch,
  type GameSearchResult,
} from '../../../../lib/updateVersioning';

export async function POST(request: Request) {
  const startTime = Date.now();
  logger.info('Starting update check using recent feed');
  
  try {
    // Check if this is an internal scheduler call
    const headers = request.headers;
    const schedulerUserId = headers.get('User-Id');
    
    let user: { id: string; email: string; name: string } | null = null;
    
    if (schedulerUserId) {
      // Internal call from scheduler - use provided user ID
      user = { id: schedulerUserId, email: '', name: 'Scheduler' };
  logger.debug(`Scheduled update check for user: ${schedulerUserId}`);
    } else {
      // Regular API call - get current user
      user = await getCurrentUser();
      if (!user) {
        return NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401 }
        );
      }
  logger.debug(`Manual update check for user: ${user.id}`);
    }

    await connectDB();

    // Get the full user object with preferences for AI detection settings
    const { User } = await import('../../../../lib/models');
    const fullUser = await User.findById(user.id);
    if (!fullUser) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    // Get AI detection preferences
    const aiPreferences = fullUser.preferences?.aiDetection || {
      enabled: true,
      autoApprovalThreshold: 0.8,
      fallbackToRegex: true,
      debugLogging: false
    };

    // Get sequel detection preferences
    const sequelPreferences = fullUser.preferences?.sequelDetection || {
      enabled: true,
      sensitivity: 'moderate',
      notifyImmediately: true
    };

    // Get release group preferences
    const releaseGroupPreferences = fullUser.preferences?.releaseGroups || {
      prioritize0xdeadcode: false,
      prefer0xdeadcodeForOnlineFixes: true,
      avoidRepacks: false,
      avoidOnlineFixes: false
    };

    logger.debug(`AI Detection preferences: enabled=${aiPreferences.enabled}, threshold=${aiPreferences.autoApprovalThreshold}`);
    logger.debug(`Sequel Detection preferences: enabled=${sequelPreferences.enabled}, sensitivity=${sequelPreferences.sensitivity}`);
    logger.debug(`Release Group preferences: prioritize0xdeadcode=${releaseGroupPreferences.prioritize0xdeadcode}, prefer0xdeadcodeForOnlineFixes=${releaseGroupPreferences.prefer0xdeadcodeForOnlineFixes}, avoidRepacks=${releaseGroupPreferences.avoidRepacks}, avoidOnlineFixes=${releaseGroupPreferences.avoidOnlineFixes}`);

    // Get all active tracked games for this user
    const trackedGames = await TrackedGame.find({ 
      userId: user.id,
      isActive: true 
    });
    
  logger.info(`Found ${trackedGames.length} games to check for user ${user.id}`);
    
    if (trackedGames.length === 0) {
      return NextResponse.json({ 
        message: 'No games to check',
        checked: 0,
        updatesFound: 0,
        sequelsFound: 0
      });
    }

    // First clear the cache to get fresh results
  logger.debug('Clearing game API cache before fetch');
    clearGameApiCache();
    logger.debug('Cache cleared successfully');

    // Fetch recent games from the API (same as homepage)
  logger.info('Fetching recent games from feed');
    let recentGames: GameSearchResult[] = [];
    
    try {
      const recentData = await getRecentUploads();
      recentGames = recentData.results || [];

      // cs.rin.ru recent releases come from the Python backend (the Node csrin
      // parser never worked live). Fold each candidate's release label into its
      // title so version detection reads it; the repack/online-fix filters below
      // then apply uniformly (isOnlineFixPost honours the csrinOnlineFix flag).
      try {
        const csrinRecent = await fetchCsrinRecentFromBackend();
        if (csrinRecent.length) {
          recentGames.push(...csrinRecent.map(p => withVersionBearingTitle(p) as unknown as GameSearchResult));
          logger.info(`Added ${csrinRecent.length} cs.rin.ru recent release(s) to the candidate pool`);
        }
      } catch (csrinErr) {
        logger.warn('cs.rin.ru recent fetch failed:', csrinErr);
      }

      // Filter out repacks if user preference is set. Catches both
      // title-based ("...repack...") and source-based (DODI / FitGirl)
      // repacks - previously only the title check ran so a FitGirl post
      // for "Cyberpunk 2077" still passed through.
      if (releaseGroupPreferences.avoidRepacks) {
        const originalCount = recentGames.length;
        recentGames = recentGames.filter(
          (game: GameSearchResult) => !isRepackPost(game, true),
        );
        const filtered = originalCount - recentGames.length;
        if (filtered > 0) {
          logger.info(`Filtered out ${filtered} repack(s) based on user preference`);
        }
      }

      if (releaseGroupPreferences.avoidOnlineFixes) {
        const originalCount = recentGames.length;
        recentGames = recentGames.filter(
          (game: GameSearchResult) => !isOnlineFixPost(game, true),
        );
        const filtered = originalCount - recentGames.length;
        if (filtered > 0) {
          logger.info(`Filtered out ${filtered} online-fix release(s) based on user preference`);
        }
      }
        
      logger.info(`Retrieved ${recentGames.length} recent games from feed`);
    } catch (fetchError) {
  logger.error('Failed to fetch recent games:', fetchError);
      return NextResponse.json({
        error: 'Failed to fetch recent games from API',
        checked: 0,
        updatesFound: 0,
        sequelsFound: 0,
        errors: 1
      });
    }

    let updatesFound = 0;
    let sequelsFound = 0;
    let errors = 0;

    // Check each tracked game against the recent feed
    for (const game of trackedGames) {
      const gameStartTime = Date.now();
  logger.debug(`Checking: ${game.title}`);

      try {
        // A patch we skipped earlier may since have been edited into the full
        // release under the same link. The matcher below ignores the tracked
        // link, so look it up here and send it once it is no longer a patch.
        if (game.patchSkippedLink) {
          const edited = recentGames.find(p => p.link === game.patchSkippedLink);
          if (edited && !isPatchRelease(edited) && Array.isArray(edited.downloadLinks) && edited.downloadLinks.length > 0) {
            logger.info(`Skipped patch for ${game.title} is now a full release; sending it to JDownloader`);
            await TrackedGame.updateOne({ _id: game._id }, { $set: { patchSkippedLink: null, patchSkippedVersion: null } });
            try {
              await dispatchAutoDownloadToJd2({
                userId: game.userId.toString(),
                trackedGameId: String(game._id),
                gameTitle: game.title,
                version: game.patchSkippedVersion || decodeHtmlEntities(edited.title),
                gameLink: edited.link,
                downloadLinks: edited.downloadLinks,
              });
            } catch (autoDownloadError) {
              logger.error(`Auto-download dispatch failed for ${game.title}:`, autoDownloadError);
            }
          } else if (game.gameLink !== game.patchSkippedLink) {
            // A newer post replaced it; that one goes through the normal path.
            await TrackedGame.updateOne({ _id: game._id }, { $set: { patchSkippedLink: null, patchSkippedVersion: null } });
          }
        }

        // --- Robust filter gate matching ---
        // 1. Cleaned name
        // 2. Steam enhanced name (if available)
        // 3. Original title
        const cleanTitle = cleanGameTitle(game.title);
        const steamName = game.steamName ? game.steamName.trim() : null;
        const originalTitle = game.originalTitle ? game.originalTitle.trim() : null;

        // Find all potential matches for each gate
        const gates = [
          { label: 'cleaned', value: cleanTitle },
          ...(steamName ? [{ label: 'steam', value: steamName }] : []),
          ...(originalTitle ? [{ label: 'original', value: originalTitle }] : [])
        ];

        const potentialMatches: EnhancedMatch[] = [];
        let bestMatch: GameSearchResult | null = null;
        let bestSimilarity = 0;
        let bestGate = '';

        // First look for direct matches
        const gateChecks = gates;
        for (const gate of gateChecks) {
          for (const recentGame of recentGames) {
            // Skip if this is the exact same post we're already tracking
            if (recentGame.link === game.gameLink) {
              continue;
            }
            
            const decodedTitle = decodeHtmlEntities(recentGame.title);
            const similarity = calculateGameSimilarity(gate.value, decodedTitle);
            if (similarity >= 0.8) {
              // If 100% similarity, the title is identical to what we're tracking.
              // Only consider it if it has a version/build/update pattern that differs.
              if (similarity === 1.0) {
                const hasVersionPattern = /\b(v?\d+\.\d+|build\s*\d+|update\s*\d+|patch\s*\d+|\d{4}[-.]\d{2}[-.]\d{2})\b/i.test(decodedTitle);
                const hasUpdateKeywords = /\b(update|patch|hotfix|fixed|repack|latest|improved|enhanced)\b/i.test(decodedTitle);
                if (!hasVersionPattern && !hasUpdateKeywords) {
                  logger.debug(`⏩ Skipping 100% similarity match with no version/update pattern: "${decodedTitle}"`);
                  continue;
                }
              }
              
              const versionInfo = extractVersionInfo(decodedTitle);
              potentialMatches.push({ game: recentGame, similarity, versionInfo, gate: gate.label });
            }
          }
          // If we found matches in this gate, stop and use only these
          if (potentialMatches.length > 0) {
            bestGate = gate.label;
            break;
          }
        }

        // Only check for sequels if we found NO direct matches AND sequel detection is enabled
        if (potentialMatches.length === 0 && sequelPreferences.enabled) {
          logger.debug(`No direct matches found for "${game.title}", checking for sequels (enabled: ${sequelPreferences.enabled})`);
          
          // Adjust similarity threshold based on user sensitivity
          let minSimilarity = 0.5;
          let maxSimilarity = 0.8;
          
          switch (sequelPreferences.sensitivity) {
            case 'strict':
              minSimilarity = 0.65;
              maxSimilarity = 0.8;
              break;
            case 'moderate':
              minSimilarity = 0.5;
              maxSimilarity = 0.8;
              break;
            case 'loose':
              minSimilarity = 0.4;
              maxSimilarity = 0.85;
              break;
          }
          
          logger.debug(`Checking for sequels with ${sequelPreferences.sensitivity} sensitivity (similarity: ${minSimilarity}-${maxSimilarity})`);
          
          for (const gate of gateChecks) {
            for (const recentGame of recentGames) {
              const decodedTitle = decodeHtmlEntities(recentGame.title);
              const similarity = calculateGameSimilarity(gate.value, decodedTitle);
              
              // Check for sequels with user-defined sensitivity only when no direct matches found
              if (similarity >= minSimilarity && similarity < maxSimilarity && gate.label === 'cleaned') {
                const sequelResult = detectSequel(game.title, decodedTitle);
                if (sequelResult && sequelResult.isSequel) {
                  const cleanedSequelTitle = cleanGameTitle(decodedTitle);
                  
                  // Check if this sequel is already being tracked by this user
                  const existingTrackedSequel = await TrackedGame.findOne({
                    userId: game.userId,
                    isActive: true,
                    $or: [
                      { title: cleanedSequelTitle },
                      { originalTitle: decodedTitle },
                      { gameLink: recentGame.link }
                    ]
                  });
                  
                  if (existingTrackedSequel) {
                    // Sequel is already tracked - treat this as a potential update to the existing sequel
                    logger.info(`Found potential update for existing sequel ${existingTrackedSequel.title}: ${decodedTitle}`);
                    
                    // Check if this is actually a newer version of the tracked sequel
                    const existingVersionInfo = extractVersionInfo(existingTrackedSequel.originalTitle || existingTrackedSequel.title);
                    const newVersionInfo = extractVersionInfo(decodedTitle);
                    const comparison = compareVersions(existingVersionInfo, newVersionInfo);
                    
                    if (comparison.isNewer) {
                      // Update the existing sequel with the new version
                      const versionString = newVersionInfo.fullVersionString || newVersionInfo.version || 'Unknown Version';
                      const hasEmbeddedSequelLinks =
                        Array.isArray(recentGame.downloadLinks) && recentGame.downloadLinks.length > 0;
                      
                      await TrackedGame.findByIdAndUpdate(existingTrackedSequel._id, {
                        title: cleanedSequelTitle,
                        originalTitle: decodedTitle,
                        lastKnownVersion: versionString,
                        lastVersionDate: recentGame.date || new Date().toISOString(),
                        lastPubTimestamp: parsePubTimestamp(recentGame.date) || Date.now(),
                        lastChecked: new Date(),
                        dateAdded: new Date(), // Move game to top when sequel update is detected
                        gameLink: recentGame.link,
                        hasNewUpdate: true,
                        newUpdateSeen: false,
                        $push: {
                          updateHistory: {
                            version: versionString,
                            changeType: 'sequel_update',
                            significance: comparison.significance,
                            dateFound: new Date(),
                            gameLink: recentGame.link,
                            downloadLinks: recentGame.downloadLinks || []
                          }
                        }
                      });

                      if (
                        Array.isArray(recentGame.downloadLinks) &&
                        recentGame.downloadLinks.length > 0
                      ) {
                        await TrackedGame.updateOne(
                          { _id: existingTrackedSequel._id },
                          {
                            $set: {
                              rssCachedDownloadLinks: recentGame.downloadLinks,
                              rssDownloadLinksFetchedAt: new Date()
                            }
                          }
                        );
                      }
                      
                      let sequelRssFromNotificationFetch = false;

                      // Send notification for the sequel update if immediate notifications are enabled
                      if (sequelPreferences.notifyImmediately) {
                        try {
                          // Fetch download links for the sequel
                          const downloadLinks = await fetchDownloadLinks(recentGame);
                          if (downloadLinks.length > 0) {
                            sequelRssFromNotificationFetch = true;
                            await TrackedGame.updateOne(
                              { _id: existingTrackedSequel._id },
                              {
                                $set: {
                                  rssCachedDownloadLinks: downloadLinks,
                                  rssDownloadLinksFetchedAt: new Date()
                                }
                              }
                            );
                          }
                          
                          const notificationData = createUpdateNotificationData({
                            gameTitle: cleanedSequelTitle,
                            version: versionString,
                            gameLink: recentGame.link,
                            imageUrl: recentGame.image ?? undefined,
                            updateType: 'update',
                            downloadLinks: downloadLinks,
                            trackedGameId: String(existingTrackedSequel._id),
                          });
                          await sendUpdateNotification(game.userId.toString(), notificationData);
                          logger.info(`Sequel update notification sent: ${cleanedSequelTitle} -> ${versionString}`);
                        } catch (notificationError) {
                          logger.error('Failed to send sequel update notification:', notificationError);
                        }
                      } else {
                        logger.info(`Sequel update found but immediate notifications disabled: ${cleanedSequelTitle} -> ${versionString}`);
                      }

                      if (!hasEmbeddedSequelLinks && !sequelRssFromNotificationFetch) {
                        void syncRssDownloadLinksCache(String(existingTrackedSequel._id)).catch(() => {});
                      }
                      
                      updatesFound++;
                    }
                  } else {
                    // Sequel is not tracked - create a new tracked game for it
                    logger.info(`Creating new tracked game for sequel: ${game.title} -> ${cleanedSequelTitle}`);
                    
                    const versionInfo = extractVersionInfo(decodedTitle);
                    const versionString = versionInfo.fullVersionString || versionInfo.version || 'Initial Version';
                    
                    const newSequelGame = new TrackedGame({
                      userId: game.userId,
                      gameId: recentGame.id || `sequel-${Date.now()}`,
                      title: cleanedSequelTitle,
                      originalTitle: decodedTitle,
                      source: recentGame.source || 'Auto-detected Sequel',
                      image: recentGame.image || '',
                      description: recentGame.description || `Sequel to ${game.title}`,
                      gameLink: recentGame.link,
                      lastKnownVersion: versionString,
                      lastVersionDate: recentGame.date || new Date().toISOString(),
                      lastPubTimestamp: parsePubTimestamp(recentGame.date) || Date.now(),
                      dateAdded: new Date(),
                      lastChecked: new Date(),
                      notificationsEnabled: true,
                      checkFrequency: 'daily',
                      isActive: true,
                      hasNewUpdate: false,
                      newUpdateSeen: true, // Mark as seen since it's auto-detected
                      sequelSource: {
                        originalGameId: game._id,
                        originalGameTitle: game.title,
                        detectionMethod: 'automatic',
                        similarity: similarity,
                        sequelType: sequelResult.sequelType
                      }
                    });
                    
                    await newSequelGame.save();

                    void syncRssDownloadLinksCache(String(newSequelGame._id)).catch(() => {});
                    
                    // Send notification for the new sequel if immediate notifications are enabled
                    if (sequelPreferences.notifyImmediately) {
                      try {
                        const notificationData = createUpdateNotificationData({
                          gameTitle: `${game.title} (Sequel: ${cleanedSequelTitle})`,
                          version: versionString,
                          gameLink: recentGame.link,
                          imageUrl: recentGame.image ?? undefined,
                          updateType: 'sequel',
                          trackedGameId: String(newSequelGame._id),
                        });
                        await sendUpdateNotification(game.userId.toString(), notificationData);
                        logger.info(`New sequel tracking notification sent: ${cleanedSequelTitle}`);
                      } catch (notificationError) {
                        logger.error('Failed to send new sequel notification:', notificationError);
                      }
                    } else {
                      logger.info(`New sequel detected but immediate notifications disabled: ${cleanedSequelTitle}`);
                    }
                    
                    sequelsFound++;
                  }
                }
              }
            }
          }
        } else if (potentialMatches.length === 0 && !sequelPreferences.enabled) {
          logger.debug(`No direct matches found for "${game.title}" and sequel detection is disabled`);
        }

        // Now select the best match with AI-enhanced detection
        logger.debug(`Found ${potentialMatches.length} potential matches for "${game.title}" (gate: ${bestGate})`);
        
        let selectedMatch: EnhancedMatch | null = null;

        if (potentialMatches.length > 0) {
          const sortedMatches: EnhancedMatch[] = [...potentialMatches];
          const hasVerifiedVersion = game.versionNumberVerified && game.currentVersionNumber;
          const hasVerifiedBuild = game.buildNumberVerified && game.currentBuildNumber;
          logger.debug(`Game verification status: Version=${hasVerifiedVersion ? game.currentVersionNumber : 'No'}, Build=${hasVerifiedBuild ? game.currentBuildNumber : 'No'}`);
          
          // Score all matches with regex-based detection
          for (const match of sortedMatches) {
            let regexScore = match.similarity;
            
            const updateKeywords = [
              'update', 'patch', 'hotfix', 'build', 'version', 'v\\d', 'rev', 'fixed',
              'bugfix', 'new version', 'latest', 'improved', 'enhanced', 'repack',
              'director.*cut', 'goty', 'complete.*edition', 'final.*cut'
            ];
            
            const versionPatterns = [
              /v\d+\.\d+\.\d+/i, /\d+\.\d+\.\d+/, /build\s*\d+/i, /patch\s*\d+/i,
              /update\s*\d+/i, /rev\s*\d+/i, /r\d+/i, /v\d{8}/i, /\d{4}[-\.]\d{2}[-\.]\d{2}/
            ];
            
            const titleLower = match.game.title.toLowerCase();
            const gameTitle = game.title.toLowerCase();
            
            for (const keyword of updateKeywords) {
              const regex = new RegExp(keyword, 'i');
              if (regex.test(titleLower) && !regex.test(gameTitle)) {
                regexScore += 0.1;
              }
            }
            
            for (const pattern of versionPatterns) {
              if (pattern.test(match.game.title)) {
                regexScore += 0.15;
              }
            }
            
            match.enhancedScore = Math.min(regexScore, 1.0);
          }

          // Sort by enhanced scores
          sortedMatches.sort((a, b) => {
            // First priority: 0xdeadcode releases if user prefers them
            if (releaseGroupPreferences.prioritize0xdeadcode) {
              const aIs0xdeadcode = is0xdeadcodeRelease(a.game.title);
              const bIs0xdeadcode = is0xdeadcodeRelease(b.game.title);
              
              if (aIs0xdeadcode && !bIs0xdeadcode) return -1;
              if (!aIs0xdeadcode && bIs0xdeadcode) return 1;
            }
            
            const aScore = a.enhancedScore || a.similarity;
            const bScore = b.enhancedScore || b.similarity;
            
            // Primary sort by enhanced score
            if (Math.abs(bScore - aScore) > 0.05) return bScore - aScore;
            
            // Secondary sort by verification-specific criteria
            if (hasVerifiedVersion && hasVerifiedBuild) {
              const vCmp = compareSemanticVersions(b.versionInfo.version || '0', a.versionInfo.version || '0');
              if (vCmp !== 0) return vCmp;
              const aBuild = parseInt(a.versionInfo.build || '0');
              const bBuild = parseInt(b.versionInfo.build || '0');
              return bBuild - aBuild;
            } else if (hasVerifiedVersion) {
              return compareSemanticVersions(b.versionInfo.version || '0', a.versionInfo.version || '0');
            } else if (hasVerifiedBuild) {
              const aBuild = parseInt(a.versionInfo.build || '0');
              const bBuild = parseInt(b.versionInfo.build || '0');
              return bBuild - aBuild;
            }
            
            // Tertiary sort by original similarity
            return b.similarity - a.similarity;
          });

          bestMatch = sortedMatches[0]?.game || null;
          bestSimilarity = sortedMatches[0]?.similarity || 0;
          selectedMatch = sortedMatches[0] || null;
          
          if (bestMatch) {
            logger.debug(`Selected best match: "${bestMatch.title}" (similarity: ${bestSimilarity.toFixed(2)}, enhanced: ${(selectedMatch?.enhancedScore || 0).toFixed(2)}, gate: ${bestGate})`);
          }
        }
        
        // Process the selected best match
        if (bestMatch) {
          const decodedTitle = decodeHtmlEntities(bestMatch.title);
          
          // Get verification status for this game
          const hasVerifiedVersion = game.versionNumberVerified && game.currentVersionNumber;
          const hasVerifiedBuild = game.buildNumberVerified && game.currentBuildNumber;
          
          // Get current version info based on verification status
          let currentVersionInfo = null;
          
          if (hasVerifiedVersion && game.currentVersionNumber) {
            logger.debug(`Using verified version number: ${game.currentVersionNumber}`);
            currentVersionInfo = extractVersionInfo(game.currentVersionNumber);
          } else if (hasVerifiedBuild && game.currentBuildNumber) {
            logger.debug(`Using verified build number: ${game.currentBuildNumber}`);
            currentVersionInfo = { 
              version: '', 
              build: game.currentBuildNumber, 
              releaseType: '', 
              updateType: '', 
              baseTitle: '', 
              fullVersionString: '', 
              confidence: 1.0, 
              needsUserConfirmation: false,
              isDateVersion: false,
              versionDate: undefined,
              hasRegularVersion: false
            };
          } else {
            // Fall back to extracting from titles
            const titleSources = [
              game.originalTitle,
              game.lastKnownVersion,
              game.title
            ].filter(Boolean);

            for (const sourceTitle of titleSources) {
              const info = extractVersionInfo(sourceTitle);
              if (info.version || info.build) {
                currentVersionInfo = info;
                break;
              }
            }
            
            if (!currentVersionInfo) {
              currentVersionInfo = extractVersionInfo(game.title);
            }
          }

          let newVersionInfo = extractVersionInfo(decodedTitle);

          if (game.steamAppId) {
            try {
              currentVersionInfo = await enrichVersionInfoWithSteamDb(game.steamAppId, currentVersionInfo);
              newVersionInfo = await enrichVersionInfoWithSteamDb(game.steamAppId, newVersionInfo);
            } catch (e) {
              logger.debug('SteamDB enrichment skipped:', e instanceof Error ? e.message : 'unknown');
            }
          }
          
          // Enhanced comparison that respects verification preferences
          let isActuallyNewer = false;
          let comparisonReason = '';
          let comparison: { isNewer: boolean; changeType: string; significance: number; shouldWaitForRegular?: boolean; suspiciousVersion?: { isSuspicious: boolean; reason?: string }; skipDueToHierarchy?: boolean } | undefined;
          const currentScheme = detectVersionScheme(currentVersionInfo);
          const newScheme = detectVersionScheme(newVersionInfo);
          const schemesMismatchOrUnknown = currentScheme !== newScheme || currentScheme === 'unknown' || newScheme === 'unknown';
          let currentPubTimestamp = typeof game.lastPubTimestamp === 'number' ? game.lastPubTimestamp : 0;

          if (game.steamAppId && (game.currentBuildNumber || currentVersionInfo.build)) {
            const currentBuildForTimestamp = game.currentBuildNumber || currentVersionInfo.build;
            if (currentBuildForTimestamp) {
              const resolvedCurrentPubTs = await resolvePubTimestampFromBuild(game.steamAppId, currentBuildForTimestamp);
              if (typeof resolvedCurrentPubTs === 'number' && resolvedCurrentPubTs > 0) {
                currentPubTimestamp = resolvedCurrentPubTs;
              }
            }
          }

          if (currentPubTimestamp <= 0 && game.steamAppId && (game.currentVersionNumber || currentVersionInfo.version)) {
            const currentVersionForTimestamp = game.currentVersionNumber || currentVersionInfo.version;
            if (currentVersionForTimestamp) {
              const resolvedCurrentPubTsFromVersion = await resolvePubTimestampFromVersion(game.steamAppId, currentVersionForTimestamp);
              if (typeof resolvedCurrentPubTsFromVersion === 'number' && resolvedCurrentPubTsFromVersion > 0) {
                currentPubTimestamp = resolvedCurrentPubTsFromVersion;
              }
            }
          }

          if (currentPubTimestamp <= 0) {
            currentPubTimestamp = parsePubTimestamp(game.lastVersionDate);
          }
          let newPubTimestamp = parsePubTimestamp(bestMatch.date);

          if (newPubTimestamp <= 0 && game.steamAppId && newVersionInfo.build) {
            const resolvedPubTs = await resolvePubTimestampFromBuild(game.steamAppId, newVersionInfo.build);
            if (typeof resolvedPubTs === 'number' && resolvedPubTs > 0) {
              newPubTimestamp = resolvedPubTs;
              logger.debug(`🕒 Resolved missing pub timestamp from SteamDB build ${newVersionInfo.build}: ${newPubTimestamp}`);
            }
          }

          if (newPubTimestamp <= 0 && game.steamAppId && newVersionInfo.version) {
            const resolvedPubTsFromVersion = await resolvePubTimestampFromVersion(game.steamAppId, newVersionInfo.version);
            if (typeof resolvedPubTsFromVersion === 'number' && resolvedPubTsFromVersion > 0) {
              newPubTimestamp = resolvedPubTsFromVersion;
              logger.debug(`🕒 Resolved missing pub timestamp from SteamDB version ${newVersionInfo.version}: ${newPubTimestamp}`);
            }
          }

          const canFallbackToPubTimestamp = currentPubTimestamp > 0 && newPubTimestamp > 0;
          const pubTimestampDelta = canFallbackToPubTimestamp ? (newPubTimestamp - currentPubTimestamp) : 0;
          const shouldUseStringFallback = !canFallbackToPubTimestamp || pubTimestampDelta === 0;
          
          // More flexible update detection - don't require version if we have other indicators
          const hasVersionInfo = newVersionInfo.version || newVersionInfo.build;
          const hasUpdateKeywords = /\b(update|patch|hotfix|new|latest|improved|fixed|enhanced)\b/i.test(decodedTitle);
          const isDifferentReleaseGroup = extractReleaseGroup(decodedTitle) !== extractReleaseGroup(game.title);
          const is0xdeadcodeUpdate = is0xdeadcodeRelease(decodedTitle);
          
          if (!hasVersionInfo && !hasUpdateKeywords && !isDifferentReleaseGroup && !is0xdeadcodeUpdate) {
            logger.debug(`Skipping post "${decodedTitle}" - no version info or update indicators`);
            continue;
          }
          
          if (canFallbackToPubTimestamp && pubTimestampDelta !== 0) {
            isActuallyNewer = pubTimestampDelta > 0;
            comparisonReason = pubTimestampDelta > 0
              ? `Publication timestamp precedence: ${currentPubTimestamp} → ${newPubTimestamp}`
              : `Publication timestamp precedence (older): ${currentPubTimestamp} → ${newPubTimestamp}`;
            logger.debug(`🕒 Using publication timestamp precedence for update decision: ${comparisonReason}`);
          }

          // Only use string/version comparison if pubdate could not decide.
          if (shouldUseStringFallback) {
            // Special handling for 0xdeadcode releases (online fixes)
            if (is0xdeadcodeUpdate && releaseGroupPreferences.prefer0xdeadcodeForOnlineFixes) {
              isActuallyNewer = true;
              comparisonReason = '0xdeadcode online fix release (user prefers 0xdeadcode)';
              logger.info(`0xdeadcode release detected with user preference: ${decodedTitle}`);
            } else if (is0xdeadcodeUpdate) {
              isActuallyNewer = true;
              comparisonReason = '0xdeadcode online fix release';
              logger.info(`0xdeadcode release detected: ${decodedTitle}`);
            } else if ((hasVerifiedVersion || hasVerifiedBuild) && hasVersionInfo) {
            const hasComparableVersion = !!(newVersionInfo.version && currentVersionInfo.version);
            const currentBuild = parseInt(currentVersionInfo.build || '0');
            const newBuild = parseInt(newVersionInfo.build || '0');
            const canCompareBuilds = !isNaN(currentBuild) && !isNaN(newBuild) && currentBuild > 0 && newBuild > 0;

            if (!schemesMismatchOrUnknown) {
              const versionCmp = hasComparableVersion
                ? compareSemanticVersions(newVersionInfo.version, currentVersionInfo.version)
                : 0;

              if ((hasComparableVersion && versionCmp > 0) ||
                  (hasComparableVersion && canCompareBuilds && versionCmp === 0 && newBuild > currentBuild) ||
                  (!hasComparableVersion && canCompareBuilds && newBuild > currentBuild)) {
                isActuallyNewer = true;
                comparisonReason = `Version/Build: ${currentVersionInfo.version || '0'}/${currentVersionInfo.build || '0'} → ${newVersionInfo.version || '0'}/${newVersionInfo.build || '0'}`;
              }
            } else if (canFallbackToPubTimestamp && newPubTimestamp > currentPubTimestamp) {
              isActuallyNewer = true;
              comparisonReason = `Publication timestamp fallback: ${currentPubTimestamp} → ${newPubTimestamp} (scheme mismatch ${currentScheme} vs ${newScheme})`;
            }
          } else if (hasVerifiedVersion) {
            // Only compare versions
            if (!schemesMismatchOrUnknown) {
              const versionCmp = compareSemanticVersions(newVersionInfo.version || '0', currentVersionInfo.version || game.currentVersionNumber || '0');

              if (versionCmp > 0) {
                isActuallyNewer = true;
                comparisonReason = `Version: ${currentVersionInfo.version || game.currentVersionNumber || '0'} → ${newVersionInfo.version || '0'}`;
              }
            } else if (canFallbackToPubTimestamp && newPubTimestamp > currentPubTimestamp) {
              isActuallyNewer = true;
              comparisonReason = `Publication timestamp fallback: ${currentPubTimestamp} → ${newPubTimestamp} (scheme mismatch ${currentScheme} vs ${newScheme})`;
            }
            } else if (hasVerifiedBuild) {
              // Compare builds, but also check versions if available
              const currentBuild = parseInt(game.currentBuildNumber || '0');
              const newBuild = parseInt(newVersionInfo.build || '0');
              
              if (newBuild > currentBuild) {
                isActuallyNewer = true;
                comparisonReason = `Build: ${currentBuild} → ${newBuild}`;
              } else if (newVersionInfo.version && currentVersionInfo.version && !schemesMismatchOrUnknown) {
                // Fall back to version comparison if builds can't determine
                const versionCmp = compareSemanticVersions(newVersionInfo.version, currentVersionInfo.version);
                if (versionCmp > 0) {
                  isActuallyNewer = true;
                  comparisonReason = `Version (build unavailable): ${currentVersionInfo.version} → ${newVersionInfo.version}`;
                }
              } else if (canFallbackToPubTimestamp && newPubTimestamp > currentPubTimestamp) {
                isActuallyNewer = true;
                comparisonReason = `Publication timestamp fallback: ${currentPubTimestamp} → ${newPubTimestamp}`;
              }
            } else {
              // Enhanced comparison with date-version awareness and release hierarchy
              if (hasVersionInfo) {
                comparison = compareVersions(currentVersionInfo, newVersionInfo);
              
                // Check if update should be skipped due to release hierarchy
                if (comparison.skipDueToHierarchy) {
                  logger.info(`⏭️ Skipping update due to release hierarchy: ${decodedTitle}`);
                  continue; // Skip this update entirely
                }
              
                // Handle date-version preference logic
                if (comparison.shouldWaitForRegular) {
                  logger.info(`Date-based version found but waiting for regular version: ${decodedTitle} (found ${newVersionInfo.version})`);
                  continue; // Skip this update for now, wait for a regular version
                }
              
                // Check if this is a date-based version that we should wait for
                if (newVersionInfo.isDateVersion && newVersionInfo.versionDate) {
                  const daysSinceVersion = Math.floor((Date.now() - newVersionInfo.versionDate.getTime()) / (1000 * 60 * 60 * 24));
                
                  // If it's a very recent date version (< 2 days), check if there are newer posts with regular versions
                  if (daysSinceVersion < 2) {
                    // Look for newer posts in the recent games list that might have regular versions
                    const newerPostsWithRegularVersions = recentGames.filter(recentGame => {
                      if (!recentGame.date) return false;
                      const postDate = new Date(recentGame.date);
                      const gamePostDate = bestMatch.date ? new Date(bestMatch.date) : new Date();
                    
                      // Check if this post is newer than our current candidate
                      if (postDate <= gamePostDate) return false;
                    
                      // Check if this newer post has a regular version and similar title
                      const newerTitle = decodeHtmlEntities(recentGame.title);
                      const similarity = calculateGameSimilarity(cleanTitle, newerTitle);
                      if (similarity < 0.8) return false;
                    
                      const newerVersionInfo = extractVersionInfo(newerTitle);
                      return newerVersionInfo.hasRegularVersion;
                    });
                  
                    if (newerPostsWithRegularVersions.length > 0) {
                      logger.info(`Found newer post with regular version, skipping date version: ${decodedTitle}`);
                      continue; // Skip the date version since we have a newer regular version
                    }
                  }
                }
              
                // Handle date-to-regular transitions that need verification
                if (comparison.changeType === 'date_to_regular_needs_verification') {
                  // Current game has date version, new post has regular version
                  // We need to verify if the regular version is actually newer by checking post dates
                  if (canFallbackToPubTimestamp) {
                    if (newPubTimestamp > currentPubTimestamp) {
                      isActuallyNewer = true;
                      comparisonReason = `Regular version from newer post timestamp: ${currentPubTimestamp} → ${newPubTimestamp} (${currentVersionInfo.version} → ${newVersionInfo.version})`;
                      logger.info(`Date-to-regular version update verified by post date: ${decodedTitle}`);
                    } else {
                      // Post date is older or same, so the regular version might be older
                      logger.info(`Regular version from older post timestamp, skipping: ${decodedTitle} (${newPubTimestamp} <= ${currentPubTimestamp})`);
                      // Continue to check if we can verify via SteamDB
                    }
                  } else {
                    // No post dates available, fall back to treating it as potentially newer
                    // but with lower confidence (requires user confirmation)
                    isActuallyNewer = true;
                    comparisonReason = `Regular version found (date verification unavailable): ${currentVersionInfo.version} → ${newVersionInfo.version}`;
                    logger.info(`Date-to-regular version update (unverified): ${decodedTitle}`);
                  }
                }
              
                // If we have a date-based version that's older than 2 days, check post dates as fallback
                else if (newVersionInfo.isDateVersion && !comparison.isNewer) {
                  // Fallback to post date comparison for date-based versions
                  if (canFallbackToPubTimestamp && newPubTimestamp > currentPubTimestamp) {
                    isActuallyNewer = true;
                    comparisonReason = `Newer post timestamp: ${currentPubTimestamp} → ${newPubTimestamp} (date-based version)`;
                    logger.info(`Date-based version update by post date: ${decodedTitle}`);
                  }
                } else if (schemesMismatchOrUnknown) {
                  // Schemes are incompatible — skip string comparison and rely solely on pub_timestamp
                  if (canFallbackToPubTimestamp && newPubTimestamp > currentPubTimestamp) {
                    isActuallyNewer = true;
                    comparisonReason = `Publication timestamp fallback: ${currentPubTimestamp} → ${newPubTimestamp} (scheme mismatch ${currentScheme} vs ${newScheme})`;
                  }
                } else {
                  isActuallyNewer = comparison.isNewer && comparison.significance >= 1;
                  comparisonReason = `Enhanced comparison: ${comparison.changeType} (significance: ${comparison.significance})`;
                }
              } else if (hasUpdateKeywords || isDifferentReleaseGroup) {
                // Accept updates based on keywords or different release groups
                isActuallyNewer = true;
                comparisonReason = hasUpdateKeywords ? 'Update keywords detected' : 'Different release group';
              }
            }
          }
          
          // Check if it's different content (different link) or actually newer
          const isDifferentLink = game.gameLink !== bestMatch.link;
          
          // Only treat a different link as an update if the version is actually newer
          // This prevents the same version from another site being flagged as an update,
          // except when user prefers Online-Fix/0xdeadcode and the new post is one of those.
          const trackedReleaseInfo = {
            ...currentVersionInfo,
            version: game.currentVersionNumber || currentVersionInfo.version,
            build: game.currentBuildNumber || currentVersionInfo.build,
          };
          let isVersionSame = isSameReleaseVersion(trackedReleaseInfo, newVersionInfo);

          // --- Online-Fix/0xdeadcode preference override ---
          const userPrefersOnlineFix = fullUser?.preferences?.releaseGroups?.prefer0xdeadcodeForOnlineFixes;
          const isNewOnlineFix = isOnlineFixRelease(decodedTitle) || is0xdeadcodeRelease(decodedTitle);
          if (
            isVersionSame &&
            isDifferentLink &&
            userPrefersOnlineFix &&
            isNewOnlineFix
          ) {
            logger.info('User prefers Online-Fix/0xdeadcode: overriding isVersionSame to allow update');
            isVersionSame = false;
          }

          if (isVersionSame) {
            isActuallyNewer = false;
            comparison = {
              ...(comparison || { isNewer: false, changeType: 'same_release', significance: 0 }),
              isNewer: false,
              changeType: 'same_release',
              significance: 0,
            };
            comparisonReason = 'Candidate matches the currently tracked version/build';
          }

          logger.debug(`Update analysis: Different link=${isDifferentLink}, Newer=${isActuallyNewer}, VersionSame=${isVersionSame}, Reason=${comparisonReason}`);

          if (isActuallyNewer || (isDifferentLink && !isVersionSame)) {
            logger.info(`Update found: ${decodedTitle} (different link: ${isDifferentLink}, newer: ${isActuallyNewer})`);
            
            // Check if we already have this update (use fresh DB query to avoid race conditions)
            const freshGame = await TrackedGame.findById(game._id).lean() as {
              updateHistory?: Array<{ version?: string; build?: string; gameLink: string; notificationSent?: boolean }>;
            } | null;

            const candidateBuild = String(newVersionInfo.build || '').trim();
            const candidateDetectedVersion = String(newVersionInfo.fullVersionString || newVersionInfo.version || '').trim().toLowerCase();

            const isSameSignature = (entryBuild?: string, entryVersion?: string) => {
              const normalizedBuild = String(entryBuild || '').trim();
              const normalizedVersion = String(entryVersion || '').trim().toLowerCase();

              if (candidateBuild && normalizedBuild) {
                return candidateBuild === normalizedBuild;
              }

              if (candidateDetectedVersion && normalizedVersion) {
                return normalizedVersion.includes(candidateDetectedVersion) || candidateDetectedVersion.includes(normalizedVersion);
              }

              return !candidateBuild && !candidateDetectedVersion;
            };

            const existingUpdate = freshGame?.updateHistory?.find((update) =>
              update.gameLink === bestMatch.link && isSameSignature(update.build, update.version)
            );
            
            // If update exists and notification was already sent, skip it
            if (existingUpdate && existingUpdate.notificationSent) {
              logger.info(`Skipping update that already had notification sent: ${bestMatch.link}`);
            } else if (existingUpdate) {
              logger.info(`Skipping duplicate update (already in updateHistory): ${bestMatch.link}`);
            } else {
              // Create version string
              let versionString = decodedTitle;
              if (newVersionInfo.version) {
                versionString = `v${newVersionInfo.version}`;
                if (newVersionInfo.build) versionString += ` Build ${newVersionInfo.build}`;
                if (newVersionInfo.releaseType) versionString += ` ${newVersionInfo.releaseType}`;
              }
              
              // Check for suspicious version patterns - block auto-approval if suspicious
              const hasSuspiciousVersion = comparison?.suspiciousVersion?.isSuspicious || false;

              // Auto-approve if:
              // - We have verified info and it's clearly higher
              // - Similarity is 100% and significant
              // - Publication timestamp precedence confirms newer
              // - Version/build comparison is clearly newer
              // Suspicious versions are never auto-approved.
              const pubTimestampConfirmed =
                comparisonReason.startsWith('Publication timestamp precedence') ||
                comparisonReason.startsWith('Publication timestamp fallback') ||
                comparisonReason.startsWith('Newer post timestamp');

              const shouldAutoApprove = !hasSuspiciousVersion && (
                ((hasVerifiedVersion || hasVerifiedBuild) && isActuallyNewer && bestSimilarity >= 0.85) ||
                (bestSimilarity === 1.0 && isActuallyNewer) ||
                (pubTimestampConfirmed && isActuallyNewer && bestSimilarity >= 0.8) ||
                // Trust the version/build comparison directly when it has high enough significance
                // (e.g. build number higher, suffix patch like v0.4.3f → v0.4.3g, minor/major bump)
                (comparison?.isNewer && !comparison?.suspiciousVersion?.isSuspicious &&
                  (comparison?.significance ?? 0) >= 2 && isActuallyNewer && bestSimilarity >= 0.85)
              );

              // Detect if this is an Online-Fix release
              const isOnlineFix = isOnlineFixRelease(decodedTitle);
              if (isOnlineFix) {
                logger.info(`🌐 Detected Online-Fix release: ${decodedTitle}`);
              }

              if (shouldAutoApprove) {
                const hasEmbeddedLinks =
                  Array.isArray(bestMatch.downloadLinks) && bestMatch.downloadLinks.length > 0;
                // Auto-approve high confidence updates
                const approvedUpdate = {
                  version: versionString,
                  build: newVersionInfo.build || '',
                  releaseType: newVersionInfo.releaseType || '',
                  updateType: newVersionInfo.updateType || '',
                  changeType: 'auto_approved',
                  significance: 5,
                  dateFound: new Date(),
                  gameLink: bestMatch.link,
                  siteType: bestMatch.siteType,
                  originalId: bestMatch.originalId ? String(bestMatch.originalId) : undefined,
                  previousVersion: game.lastKnownVersion || game.title,
                  downloadLinks: bestMatch.downloadLinks || [],
                  autoApproved: true,
                  verificationReason: comparisonReason,
                  isOnlineFix: isOnlineFix,
                };

                const updateFields: Record<string, unknown> = {
                  $push: { updateHistory: approvedUpdate },
                  lastKnownVersion: versionString,
                  lastVersionDate: bestMatch.date || new Date().toISOString(),
                  lastPubTimestamp: parsePubTimestamp(bestMatch.date) || Date.now(),
                  lastChecked: new Date(),
                  dateAdded: new Date(), // Move game to top when auto-approved update is detected
                  gameLink: bestMatch.link,
                  title: cleanGameTitle(decodedTitle), // Clean the title before saving
                  originalTitle: bestMatch.title, // Update original title to the new post title
                  // Update source info so download links fetch from the correct site
                  ...(bestMatch.id && { gameId: bestMatch.id }),
                  ...(bestMatch.source && { source: bestMatch.source }),
                  hasNewUpdate: true,
                  newUpdateSeen: false,
                  latestApprovedUpdate: {
                    version: versionString,
                    dateFound: bestMatch.date || new Date().toISOString(),
                    gameLink: bestMatch.link,
                    siteType: bestMatch.siteType,
                    originalId: bestMatch.originalId ? String(bestMatch.originalId) : undefined,
                    downloadLinks: bestMatch.downloadLinks || []
                  },
                  ...(hasEmbeddedLinks
                    ? {
                        rssCachedDownloadLinks: bestMatch.downloadLinks,
                        rssDownloadLinksFetchedAt: new Date()
                      }
                    : {})
                };

                // Update version or build numbers based on what was detected
                if (newVersionInfo.version) {
                  updateFields.currentVersionNumber = newVersionInfo.version;
                  updateFields.versionNumberVerified = true;
                  updateFields.versionNumberSource = 'automatic';
                  updateFields.versionNumberLastUpdated = new Date();
                  logger.info(`Updated version number to: ${newVersionInfo.version}`);
                }
                
                if (newVersionInfo.build) {
                  updateFields.currentBuildNumber = newVersionInfo.build;
                  updateFields.buildNumberVerified = true;
                  // Distinguish SteamDB-enriched builds from title-extracted builds
                  const titleExtracted = extractVersionInfo(decodedTitle);
                  updateFields.buildNumberSource = (titleExtracted.build === newVersionInfo.build) ? 'automatic' : 'steamdb_auto';
                  updateFields.buildNumberLastUpdated = new Date();
                  logger.info(`Updated build number to: ${newVersionInfo.build}`);
                } else if (newVersionInfo.version) {
                  // New update has version but no build - clear stale build data
                  updateFields.currentBuildNumber = '';
                  updateFields.buildNumberVerified = false;
                  updateFields.buildNumberSource = '';
                  logger.info(`Cleared stale build number (new update has version only: ${newVersionInfo.version})`);
                }

                // Atomic conditional update to prevent duplicate auto-approvals
                const hasCandidateSignature = !!(candidateBuild || candidateDetectedVersion);

                const autoApproveWriteResult = await TrackedGame.findOneAndUpdate(
                  hasCandidateSignature
                    ? { _id: game._id }
                    : {
                        _id: game._id,
                        'updateHistory.gameLink': { $ne: bestMatch.link }
                      },
                  updateFields,
                  { new: true }
                );

                if (!autoApproveWriteResult) {
                  logger.info(`Skipping duplicate auto-approval (atomic check): ${bestMatch.link}`);
                  continue;
                }

                logger.info(`Auto-approved update for ${game.title}: ${versionString}`);
                updatesFound++;
                
                let rssFilledFromNotificationFetch = false;
                let fullDownloadLinks = bestMatch.downloadLinks || [];

                if (fullDownloadLinks.length === 0) {
                  fullDownloadLinks = await fetchDownloadLinks(bestMatch);
                  if (fullDownloadLinks.length > 0) {
                    rssFilledFromNotificationFetch = true;
                    await TrackedGame.updateOne(
                      { _id: game._id },
                      {
                        $set: {
                          rssCachedDownloadLinks: fullDownloadLinks,
                          rssDownloadLinksFetchedAt: new Date()
                        }
                      }
                    );
                  }
                }

                if (isPatchRelease(bestMatch)) {
                  logger.info(`Not auto-downloading ${game.title} ${versionString}: it is a patch that needs the previous version`);
                  await TrackedGame.updateOne(
                    { _id: game._id },
                    { $set: { patchSkippedLink: bestMatch.link, patchSkippedVersion: versionString } },
                  );
                } else {
                  try {
                    await dispatchAutoDownloadToJd2({
                      userId: game.userId.toString(),
                      trackedGameId: String(game._id),
                      gameTitle: game.title,
                      version: versionString,
                      gameLink: bestMatch.link,
                      downloadLinks: fullDownloadLinks,
                    });
                  } catch (autoDownloadError) {
                    logger.error(`Auto-download dispatch failed for ${game.title}:`, autoDownloadError);
                  }
                }

                // Send notification only if enabled for this game
                if (game.notificationsEnabled) {
                  try {
                    const notificationData = createUpdateNotificationData({
                      gameTitle: game.title,
                      version: versionString,
                      gameLink: bestMatch.link,
                      imageUrl: bestMatch.image ?? undefined,
                      updateType: 'update',
                      downloadLinks: fullDownloadLinks,
                      manualLinks: bestMatch.csrinManualLinks,
                      trackedGameId: String(game._id),
                    });
                    
                    await sendUpdateNotification(game.userId.toString(), notificationData);
                    
                    // Mark notification as sent
                    await TrackedGame.updateOne(
                      { _id: game._id, 'updateHistory.gameLink': bestMatch.link },
                      { $set: { 'updateHistory.$.notificationSent': true } }
                    );
                    
                    logger.info(`Update notification sent for ${game.title}`);
                  } catch (notificationError) {
                    logger.error('Failed to send update notification:', notificationError);
                  }
                } else {
                  logger.info(`Update found for ${game.title} but notifications are disabled`);
                }

                if (!hasEmbeddedLinks && !rssFilledFromNotificationFetch) {
                  void syncRssDownloadLinksCache(String(game._id)).catch(() => {});
                }
              } else {
                logger.debug(`⏩ Skipping update that did not meet auto-approval criteria: "${decodedTitle}" | ${comparisonReason}`);
              }
            }
          }
        }
        
        // Update last checked for all games
        await TrackedGame.findByIdAndUpdate(game._id, {
          lastChecked: new Date()
        });
        
        const gameEndTime = Date.now();
  logger.debug(`Completed ${game.title} in ${gameEndTime - gameStartTime}ms`);

      } catch (error) {
        const gameEndTime = Date.now();
  logger.error(`Error checking ${game.title} after ${gameEndTime - gameStartTime}ms:`, error);
        errors++;
        
        // Update last checked even on error
        await TrackedGame.findByIdAndUpdate(game._id, {
          lastChecked: new Date()
        });
      }
    }

    const endTime = Date.now();
    const totalMs = endTime - startTime;
  logger.info(`Update check completed in ${totalMs}ms: ${updatesFound} updates, ${sequelsFound} sequels, ${errors} errors`);

    return NextResponse.json({
      message: `Update check completed in ${totalMs}ms using recent feed`,
      checked: trackedGames.length,
      updatesFound,
      sequelsFound,
      errors,
      totalTimeMs: totalMs,
      method: 'recent_feed',
      recentGamesProcessed: recentGames.length
    });

  } catch (error) {
  logger.error('Update check error:', error);
    return NextResponse.json(
      {
        error: error instanceof Error
          ? `Failed to check for updates: ${error.message}`
          : 'Failed to check for updates'
      },
      { status: 500 }
    );
  }
}

// Get update check status/history
export async function GET() {
  try {
    const user = await getCurrentUser();
      let fullUser = null as null | {
        preferences?: {
          releaseGroups?: {
            prefer0xdeadcodeForOnlineFixes?: boolean;
          }
        }
      };
      if (user && user.id) {
        // Fetch full user doc for preferences
        try {
          fullUser = await mongoose.model('User').findById(user.id).lean() as {
            preferences?: {
              releaseGroups?: {
                prefer0xdeadcodeForOnlineFixes?: boolean;
              }
            }
          };
        } catch (e) {
          logger.warn('Could not fetch full user doc for preferences:', e);
        }
      }
              const _userPrefersOnlineFix = fullUser?.preferences?.releaseGroups?.prefer0xdeadcodeForOnlineFixes;
    if (!user) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    await connectDB();

    const totalTracked = await TrackedGame.countDocuments({ 
      userId: user.id,
      isActive: true 
    });
    const recentUpdates = await TrackedGame.find({
      userId: user.id,
      'updateHistory.0': { $exists: true }
    })
    .sort({ 'updateHistory.dateFound': -1 })
    .limit(10)
    .select('title updateHistory');

    const lastChecked = await TrackedGame.findOne({
      userId: user.id,
      lastChecked: { $exists: true }
    })
    .sort({ lastChecked: -1 })
    .select('lastChecked');

    return NextResponse.json({
      totalTracked,
      lastGlobalCheck: lastChecked?.lastChecked,
      recentUpdates: recentUpdates.map((game: { title: string; updateHistory: { version: string; dateFound: string }[] }) => {
        const sorted = [...game.updateHistory].sort((a, b) => new Date(b.dateFound || 0).getTime() - new Date(a.dateFound || 0).getTime());
        return {
          title: game.title,
          latestUpdate: sorted[0]
        };
      })
    });

  } catch (error) {
  logger.error('Get update status error:', error);
    return NextResponse.json(
      { error: 'Failed to get update status' },
      { status: 500 }
    );
  }
}
