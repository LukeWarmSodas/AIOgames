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

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Optional: the only names this app answers to, e.g. "nas.lan:3001,games.example.com". */
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || '')
  .split(',')
  .map(host => host.trim().toLowerCase())
  .filter(Boolean);
/** The healthcheck, and this app calling its own API. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

function isAllowedHost(host: string): boolean {
  if (!ALLOWED_HOSTS.length || LOOPBACK_HOST.test(host)) return true;
  return ALLOWED_HOSTS.includes(host) || ALLOWED_HOSTS.includes(host.replace(/:\d+$/, ''));
}

/**
 * True when a browser says the request was started by a page of another site.
 * There is no login here, so without this any page open on the network could
 * change things. Requests that carry neither header (scheduler, scripts) pass.
 */
function isFromAnotherSite(request: NextRequest): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite) return fetchSite !== 'same-origin' && fetchSite !== 'none';

  // Browsers leave Sec-Fetch-Site out on plain http, which is how a NAS is opened.
  const origin = request.headers.get('origin');
  if (!origin) return false;
  let source: URL;
  try {
    source = new URL(origin);
  } catch {
    return true; // "null": a sandboxed frame or a local file
  }
  return !['host', 'x-forwarded-host'].some(name => {
    const host = (request.headers.get(name) || '').split(',')[0].trim().toLowerCase();
    // Some reverse proxies pass the name on without its port.
    return host !== '' && (host === source.host || host === source.hostname);
  });
}

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (!isAllowedHost((request.headers.get('host') || '').toLowerCase())) {
    return NextResponse.json({ error: 'Unknown host. Add it to ALLOWED_HOSTS.' }, { status: 403 });
  }
  if (!SAFE_METHODS.has(request.method) && isFromAnotherSite(request)) {
    return NextResponse.json({ error: 'Cross-site request refused.' }, { status: 403 });
  }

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
