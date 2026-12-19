import { NextResponse } from 'next/server';
import { selfUrl } from '../../../../lib/selfUrl';
import logger from '../../../../utils/logger';
import { clearGameApiCache } from '../../../../lib/gameapi';

// Allow up to 2 minutes for cache warming (scraping multiple sites is slow)
export const maxDuration = 120;

// Import the cache clearing function
async function clearLocalCache() {
  try {
    // Clear the in-memory cache in the recent games endpoint
    const response = await fetch(`${selfUrl()}/api/cache/clear`, {
      method: 'POST'
    });
    return response.ok;
  } catch (error) {
    logger.warn('⚠️ Could not clear local cache:', error instanceof Error ? error.message : 'Unknown error');
    return false;
  }
}

// GET: Trigger cache warming
export async function GET() {
  try {
    const startTime = Date.now();
    logger.info('🔥 Cache warming started');
    
    // Clear local Next.js cache first
    await clearLocalCache();
    
    // Clear GameAPI in-memory search cache
    clearGameApiCache();
    logger.info('🗑️ GameAPI cache cleared successfully');

    // Warm the in-memory cache by hitting /api/games/recent directly
    // This populates the actual cache that serves homepage requests
    try {
      const internalBaseUrl = process.env.NODE_ENV === 'production'
        ? process.env.NEXT_PUBLIC_APP_URL || 'http://127.0.0.1:3000'
        : `http://127.0.0.1:${process.env.PORT || 3000}`;
      
      // 2-minute timeout — scraping multiple sites via FlareSolverr can be slow
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120_000);
      
      const recentResponse = await fetch(`${internalBaseUrl}/api/games/recent`, {
        cache: 'no-store',
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (recentResponse.ok) {
        const recentData = await recentResponse.json();
        const gameCount = Array.isArray(recentData) ? recentData.length : 0;
        
        const endTime = Date.now();
        const duration = endTime - startTime;
        
        logger.info(`🔥✅ Cache warmed successfully: ${gameCount} games loaded in ${duration}ms`);
        
        return NextResponse.json({
          success: true,
          message: 'Cache warmed successfully',
          gameCount,
          duration: `${duration}ms`,
          timestamp: new Date().toISOString()
        });
      } else {
        throw new Error(`Recent API failed: ${recentResponse.status}`);
      }
    } catch (fetchError) {
      logger.error('❌ Cache warming failed:', fetchError);
      return NextResponse.json({
        success: false,
        error: 'Failed to warm cache',
        details: fetchError instanceof Error ? fetchError.message : 'Unknown error'
      }, { status: 500 });
    }

  } catch (error) {
    logger.error('❌ Cache warming error:', error);
    return NextResponse.json({
      success: false,
      error: 'Cache warming failed',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}

// POST: Same as GET for consistency
export async function POST() {
  return GET();
}