import { NextRequest, NextResponse } from 'next/server';

/**
 * Proxy to the Python backend for the endpoints that have been ported.
 *
 * NAS build: there are no accounts and no sessions. The backend runs with
 * SINGLE_USER=true and resolves the one shared library profile itself, so only
 * the internal key is attached here. Client-supplied x-aio-* headers are always
 * stripped so a browser cannot impersonate another profile.
 */
type PortedRule = { prefix: string; methods: string[] | '*' };

const PORTED_RULES: PortedRule[] = [
  { prefix: '/api/backend', methods: '*' },
  { prefix: '/api/tracking', methods: ['GET'] },
  { prefix: '/api/jd2', methods: '*' },
  { prefix: '/api/datanodes', methods: '*' },
];

const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const INTERNAL_KEY = process.env.INTERNAL_API_SECRET || '';

function isPorted(pathname: string, method: string): boolean {
  return PORTED_RULES.some(rule => {
    // /api/tracking is a collection endpoint; its sub-routes are still Next's.
    const pathMatches = rule.prefix === '/api/tracking'
      ? pathname === rule.prefix
      : pathname === rule.prefix || pathname.startsWith(`${rule.prefix}/`);
    return pathMatches && (rule.methods === '*' || rule.methods.includes(method));
  });
}

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (isPorted(pathname, request.method)) {
    const headers = new Headers(request.headers);
    for (const key of [...headers.keys()]) {
      if (key.toLowerCase().startsWith('x-aio-')) headers.delete(key);
    }
    headers.set('x-aio-internal-key', INTERNAL_KEY);
    return NextResponse.rewrite(`${BACKEND_URL}${pathname}${search}`, { request: { headers } });
  }

  // Sign-in pages do not exist in the single-profile build.
  if (pathname.startsWith('/auth/')) {
    return NextResponse.redirect(new URL('/', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|public/).*)'],
};
