/**
 * Keeps outbound requests for addresses that came from somebody else (a scraped
 * page, a query parameter, a redirect) on the public internet. This container
 * also runs services on loopback that trust anyone who can reach them.
 */
import dns from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';
import { SITE_CONNECT_TIMEOUT_MS, shouldForceIpv4 } from './gameapi/net';

const INTERNAL_V4 = new net.BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  INTERNAL_V4.addSubnet(network, prefix, 'ipv4');
}

// Only global unicast is public. 6to4 can wrap a private IPv4 address.
const GLOBAL_V6 = new net.BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const TUNNEL_V6 = new net.BlockList();
TUNNEL_V6.addSubnet('2002::', 16, 'ipv6');

export function isInternalAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return INTERNAL_V4.check(address, 'ipv4');
  if (family === 6) return !GLOBAL_V6.check(address, 'ipv6') || TUNNEL_V6.check(address, 'ipv6');
  return true;
}

/** For a URL's hostname. Does not resolve names; `publicOnlyAgent` covers those. */
export function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) return isInternalAddress(host);
  // Names without a dot are containers and LAN machines.
  return !host.includes('.') || /\.(?:localhost|local|lan|internal|home\.arpa)$/.test(host);
}

const publicOnlyLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    if (!addresses.length || addresses.some(entry => isInternalAddress(entry.address))) {
      return callback(new Error(`${hostname} resolves to an internal address`), '', 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

/**
 * Checks the address actually connected to, so a name cannot pass a check and
 * then resolve to something else. Literal IPs skip DNS: check those with
 * `isInternalHost` first, on every redirect too.
 */
export const publicOnlyAgent = new Agent({
  connect: {
    timeout: SITE_CONNECT_TIMEOUT_MS,
    lookup: publicOnlyLookup,
    ...(shouldForceIpv4() ? { family: 4 } : {}),
  },
  ...(shouldForceIpv4() ? { autoSelectFamily: false } : {}),
});
