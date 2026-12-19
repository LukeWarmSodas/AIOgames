/**
 * DataNodes page links -> direct file links, right before they go to JD2.
 *
 * DataNodes puts its files behind button clicks and a Cloudflare check, which
 * JD2 can only pass with a person solving a captcha. The Python backend drives
 * a stealth browser through those steps (backend/app/datanodes.py) and returns
 * the direct link, which is tied to this machine and expires, so it is fetched
 * at send time and never stored.
 *
 * When the check won't pass on its own, the backend keeps the page open and the
 * user is told (Telegram + a banner in AIOgames) to tick the box at /datanodes.
 * Sending never waits for that: the link is held back here, and a background
 * waiter adds it to the same JD2 package once solved. If nobody solves it in
 * time, the original link is sent so JD2's own captcha handling and the
 * monitor's failover take over, as before this resolver existed.
 */

import logger from '../utils/logger';

const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || 'http://aiogames-backend:8000').replace(/\/+$/, '');
const INTERNAL_KEY = process.env.INTERNAL_API_SECRET || '';

type SessionStatus = 'starting' | 'auto' | 'needs_user' | 'resolved' | 'failed';
type Session = { id: string; status: SessionStatus; directUrl?: string; proxyPath?: string; error?: string; expiresAt?: number | null };

export type DatanodesResolution<T> = {
  /** Links to send to JD2 now (DataNodes ones swapped for direct links where resolved). */
  ready: T[];
  /** DataNodes links still being resolved or waiting on the user; sent later by `sendWhenSolved`. */
  held: Array<{ link: T; sessionId: string; title: string }>;
};

/** Package names with a DataNodes check still open, plus a grace period after sending. */
const awaiting = new Map<string, number>();
const GRACE_MS = 3 * 60_000;

/**
 * JD2 downloads through the backend: Cloudflare in front of DataNodes' file
 * servers blocks JD2's Java connections but not the backend's. JD2 runs in
 * this container, so the loopback backend address works for it.
 */
function relayUrl(proxyPath: string): string {
  return `${BACKEND_URL}${proxyPath}`;
}

export function isDatanodesLink(url: string): boolean {
  return /^https?:\/\/(?:www\.)?datanodes\.to\/[a-z0-9]{8,}/i.test(String(url || '').trim());
}

function resolverEnabled(): boolean {
  return !['0', 'false', 'no', 'off'].includes((process.env.DATANODES_RESOLVER || '').trim().toLowerCase());
}

/** True while a package's DataNodes link is waiting for the user (the monitor must not treat it as missing). */
export function isAwaitingDatanodes(packageName: string): boolean {
  const until = awaiting.get(packageName);
  if (until === undefined) return false;
  if (until !== Infinity && Date.now() > until) {
    awaiting.delete(packageName);
    return false;
  }
  return true;
}

async function backend<T>(path: string, init: RequestInit & { timeoutMs: number }): Promise<T> {
  const response = await fetch(`${BACKEND_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'x-aio-internal-key': INTERNAL_KEY, ...(init.headers || {}) },
    cache: 'no-store',
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`);
  return body as T;
}

async function startSession(url: string, title: string): Promise<Session | null> {
  try {
    // The backend waits for its own attempt (~75 s plus queueing behind others).
    return await backend<Session>('/api/datanodes/sessions', {
      method: 'POST',
      body: JSON.stringify({ url, title }),
      timeoutMs: 330_000,
    });
  } catch (error) {
    logger.warn(`DataNodes resolve failed for ${url}:`, error);
    return null;
  }
}

/**
 * Resolve every DataNodes link in `links`. Others pass through untouched.
 * Unresolvable links go through unchanged; ones needing the user are held.
 */
export async function resolveDatanodesLinks<T extends { url: string }>(
  links: T[],
  context: { packageName: string; title: string },
): Promise<DatanodesResolution<T>> {
  const result: DatanodesResolution<T> = { ready: [], held: [] };
  if (!resolverEnabled()) {
    result.ready = links;
    return result;
  }
  // One at a time: the backend runs a single automatic browser anyway.
  for (const link of links) {
    if (!isDatanodesLink(link.url)) {
      result.ready.push(link);
      continue;
    }
    const session = await startSession(link.url, context.title);
    if (session?.status === 'resolved' && session.proxyPath) {
      result.ready.push({ ...link, url: relayUrl(session.proxyPath) });
    } else if (session && session.status !== 'failed' && session.status !== 'resolved') {
      // Needs the user, or the browser is slow to start on a busy NAS.
      result.held.push({ link, sessionId: session.id, title: context.title });
    } else {
      if (session?.error) logger.warn(`DataNodes: ${session.error} (${link.url})`);
      result.ready.push(link);
    }
  }
  if (result.held.length) {
    awaiting.set(context.packageName, Infinity);
  }
  return result;
}

/**
 * Background: wait for the user to solve each held check, then hand the result
 * (or the original link, if nobody did) to `send`. Never throws.
 */
export function sendWhenSolved<T extends { url: string }>(
  held: DatanodesResolution<T>['held'],
  packageName: string,
  send: (links: T[]) => Promise<void>,
): void {
  if (!held.length) return;
  void (async () => {
    // Together, not in turn, so every check that needs the user is announced.
    const out = await Promise.all(held.map(({ link, sessionId, title }) => waitForUser(link, sessionId, title)));
    try {
      await send(out);
    } catch (error) {
      logger.warn(`Sending solved DataNodes links for ${packageName} to JD2 failed:`, error);
    } finally {
      awaiting.set(packageName, Date.now() + GRACE_MS);
    }
  })();
}

async function waitForUser<T extends { url: string }>(link: T, sessionId: string, title: string): Promise<T> {
  let notified = false;
  let polled = false; // the first poll returns at once, in case it already needs the user
  // The backend gives up on its own after DATANODES_MANUAL_MINUTES; this is a backstop.
  const deadline = Date.now() + 40 * 60_000;
  while (Date.now() < deadline) {
    try {
      const session = await backend<Session>(`/api/datanodes/sessions/${encodeURIComponent(sessionId)}?wait=${polled ? 55 : 0}`, {
        method: 'GET',
        timeoutMs: 70_000,
      });
      if (session.status === 'resolved' && session.proxyPath) return { ...link, url: relayUrl(session.proxyPath) };
      polled = true;
      if (session.status === 'needs_user' && !notified) {
        notified = true;
        void notifyUser(title);
      }
      if (session.status === 'failed') {
        logger.info(`DataNodes check not solved (${session.error || 'failed'}); sending the original link.`);
        return link;
      }
    } catch (error) {
      // 404 = the backend restarted and lost the session.
      if (error instanceof Error && /no longer exists|HTTP 404/.test(error.message)) return link;
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
  }
  return link;
}

async function notifyUser(title: string): Promise<void> {
  try {
    const [{ getLocalProfile }, { User }, { getTelegramConfig, sendTelegramMessage }] = await Promise.all([
      import('./localProfile'),
      import('./models'),
      import('../utils/telegram'),
    ]);
    const profile = await getLocalProfile();
    const user = await User.findById(profile.id).lean();
    const config = user ? getTelegramConfig(user as Parameters<typeof getTelegramConfig>[0]) : null;
    if (!config) return;
    const base = (process.env.NEXTAUTH_URL || '').replace(/\/+$/, '');
    const minutes = Number(process.env.DATANODES_MANUAL_MINUTES || 15);
    const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await sendTelegramMessage(config, {
      text:
        `🧩 <b>DataNodes check needed</b>\n${escape(title)}\n\n` +
        `Cloudflare wants a human for the DataNodes link. ` +
        `Tick the box within ${minutes} min, or JD2 gets the plain link and AIOgames moves on to the next one.` +
        (base ? `\n\n<a href="${base}/datanodes">Solve it in AIOgames</a>` : ''),
    });
  } catch (error) {
    logger.warn('DataNodes check notification failed:', error);
  }
}
