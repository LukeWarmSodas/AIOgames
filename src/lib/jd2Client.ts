/**
 * Client for the JDownloader instance that runs inside this container.
 *
 * The Python backend downloads, updates and supervises JDownloader.jar (see
 * backend/app/jd2/manager.py); this talks to its local "deprecated" HTTP API on
 * loopback. That API is unauthenticated and unencrypted by design, which is why
 * it is only ever bound to 127.0.0.1. There is no MyJDownloader involvement.
 *
 * Parameters are positional JSON after the `?`, not key=value pairs.
 */

export type Jd2Package = {
  uuid: string;
  name: string;
  status: string;
  bytesLoaded: number;
  bytesTotal: number;
  enabled: boolean;
  running: boolean;
  speed: number;
  eta: number;
  finished: boolean;
};

export type Jd2Link = Jd2Package & {
  url: string;
  packageUUID: string;
};

const REQUEST_TIMEOUT_MS = 20_000;

/** Shown wherever JD2 is needed but the backend has not brought it up. */
export const JD2_UNAVAILABLE_MESSAGE =
  'The built-in JDownloader is not responding. It may still be starting or updating; check its status in Settings.';

// Fixed, not configurable: an old stack.env may still carry JD2_API_URL for a
// separate JDownloader, and this build must never drive that one.
const API_BASE = 'http://127.0.0.1:3128';

export function isJd2StatusConfigured(): boolean {
  return ['1', 'true', 'yes', 'on'].includes((process.env.JD2_LOCAL_ENABLED || '').trim().toLowerCase());
}

async function callJd2<T>(path: string, ...params: unknown[]): Promise<T> {
  const query = params.map(param => encodeURIComponent(JSON.stringify(param))).join('&');
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}${query ? `?${query}` : ''}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(JD2_UNAVAILABLE_MESSAGE);
  }

  const body = await response.json().catch(() => null) as { data?: T; type?: string } | null;
  if (!response.ok || !body || !('data' in body)) {
    throw new Error(`JDownloader rejected ${path}: ${body?.type || `HTTP ${response.status}`}`);
  }
  return body.data as T;
}

export async function queryJd2Downloads(): Promise<{ packages: Jd2Package[]; links: Jd2Link[] }> {
  const fields = {
    name: true,
    status: true,
    bytesLoaded: true,
    bytesTotal: true,
    enabled: true,
    running: true,
    speed: true,
    eta: true,
    finished: true,
  };
  const [packages, links] = await Promise.all([
    callJd2<Jd2Package[] | null>('/downloadsV2/queryPackages', fields),
    callJd2<Jd2Link[] | null>('/downloadsV2/queryLinks', { ...fields, url: true, packageUUID: true }),
  ]);
  return {
    packages: (packages || []).map(item => ({ ...item, uuid: String(item.uuid) })),
    links: (links || []).map(item => ({
      ...item,
      uuid: String(item.uuid),
      packageUUID: String(item.packageUUID),
    })),
  };
}

export async function removeJd2Links(linkIds: string[]): Promise<void> {
  if (!linkIds.length) return;
  await callJd2('/downloadsV2/removeLinks', linkIds.map(Number), []);
}

/**
 * Removes these links from JD2 and deletes their downloaded files. Only for
 * files the app itself rejected (a hoster that served a .torrent).
 */
export async function removeJd2LinksAndFiles(linkIds: string[]): Promise<void> {
  if (!linkIds.length) return;
  await callJd2('/downloadsV2/cleanup', linkIds.map(Number), [], 'DELETE_ALL', 'REMOVE_LINKS_AND_DELETE_FILES', 'SELECTED');
}

/** Takes packages off JD2's download list. The downloaded files stay on disk. */
export async function removeJd2Packages(packageIds: string[]): Promise<void> {
  if (!packageIds.length) return;
  await callJd2('/downloadsV2/removeLinks', [], packageIds.map(Number));
}

export async function addJd2Links(params: {
  links: string[];
  packageName: string;
  destinationFolder?: string;
  autostart?: boolean;
  overwritePackagizerRules?: boolean;
}): Promise<void> {
  if (!params.links.length) return;
  await callJd2('/linkgrabberv2/addLinks', {
    links: params.links.join('\n'),
    packageName: params.packageName,
    destinationFolder: params.destinationFolder,
    autostart: params.autostart,
    overwritePackagizerRules: params.overwritePackagizerRules,
    deepDecrypt: true,
    // Archives are kept whole: the library scanner reads versions from archive
    // names, and an intact zip can later be diffed and streamed per file.
    extractAfterDownload: false,
  });
}
