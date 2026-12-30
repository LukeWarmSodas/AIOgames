/**
 * Box art utilities for Steam games
 */

import logger from './logger';

/**
 * Get Steam header image URL
 * Uses shared.fastly.steamstatic.com for reliable CDN delivery
 */
export function getSteamBoxArt(appId: string | number): string {
  return `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`;
}

/**
 * Update game image with appropriate box art based on verification status
 * Priority: Existing image > Steam box art
 */
export async function updateGameBoxArt(
  game: { 
    image?: string; 
    steamVerified?: boolean; 
    steamAppId?: string | number;
  }
): Promise<string | null> {
  // If game already has an image, don't override it
  if (game.image) {
    return game.image;
  }

  // Try Steam box art (if Steam verified)
  if (game.steamVerified && game.steamAppId) {
    const steamBoxArt = getSteamBoxArt(game.steamAppId);
    logger.info(`🎮 Using Steam box art for verified game (App ID: ${game.steamAppId})`);
    return steamBoxArt;
  }

  return null;
}
