import { NextRequest, NextResponse } from 'next/server';
import { getOrFetchImage, isCfProtectedUrl, isFetchableImageUrl } from '../../../utils/imageCache';

// All the heavy lifting (Cloudflare cookie handling, retry-on-challenge,
// in-memory byte cache) lives in `utils/imageCache.ts` so it can be shared
// between this route and the background enrichment pass that warms the cache
// right after a scrape. By the time the browser asks for an image, it's
// usually already a memory hit here.

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const imageUrl = searchParams.get('url');

    if (!imageUrl) {
      return new NextResponse('Missing image URL parameter', { status: 400 });
    }

    let validUrl: URL;
    try {
      validUrl = new URL(imageUrl);
    } catch {
      return new NextResponse('Invalid image URL', { status: 400 });
    }

    if (!isFetchableImageUrl(validUrl)) {
      return new NextResponse('Only public HTTPS addresses are allowed', { status: 403 });
    }

    const cached = await getOrFetchImage(imageUrl);

    if (!cached) {
      return new NextResponse('Failed to fetch image', { status: 502 });
    }

    const cacheAgeSec = Math.floor((Date.now() - cached.timestamp) / 1000);
    // CF-protected posters are extremely expensive to refetch (FlareSolverr
    // + Cloudflare clearance), so tell the browser to hold them for a week.
    // Other CDN images (Steam CDN, IGDB, RAWG) get a shorter 6-hour TTL.
    const isCfImage = isCfProtectedUrl(imageUrl);
    const cacheControl = isCfImage
      ? 'public, max-age=604800, s-maxage=604800, immutable'
      : 'public, max-age=21600, s-maxage=86400, immutable';

    return new NextResponse(cached.buffer, {
      status: 200,
      headers: {
        'Content-Type': cached.contentType,
        'Cache-Control': cacheControl,
        // These bytes come from other sites; never let them act as a page here.
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Image-Cache': cacheAgeSec < 2 ? 'MISS' : 'HIT',
        'X-Image-Cache-Age': cacheAgeSec.toString(),
        'X-Image-Source': isCfImage ? 'cf' : 'cdn',
      },
    });
  } catch (error) {
    console.error('Image proxy error:', error);
    return new NextResponse('Image proxy error', { status: 500 });
  }
}
