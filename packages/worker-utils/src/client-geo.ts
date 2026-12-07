import { z } from 'zod';
import { sha256Hex } from './sha256';

/**
 * Privacy-safe client context for public security and auth log lines: the connecting network's
 * ASN and country from Cloudflare, and a hash of the client's *network* rather than its address.
 *
 * One request is one address, so a raw address or an unsalted hash of one is only a brute-force
 * lookup away from the person behind it: IPv4 holds 2^32 addresses. This helper therefore reduces
 * the address to its network (the /24 for IPv4, the /48 for IPv6, which is one subscriber), then
 * hashes `UTC day|network`. Two requests from the same network on one day share a hash, a hash
 * cannot name a host, and the day salt retires a hash after a day.
 */

const CfSchema = z.looseObject({
  asn: z.number().int().positive().optional(),
  country: z.string().optional(),
});

export type ClientGeoRequest = {
  readonly headers: { get(name: string): string | null };
  readonly cf?: unknown;
};

/** What a receipt or log line may say about where a request came from. */
export type ClientGeoContext = {
  /** Cloudflare's autonomous system number, or null when the edge did not supply one. */
  cfAsn: number | null;
  /** The two-letter ISO country code Cloudflare resolved, or null. */
  cfCountry: string | null;
  /** First 16 hex characters of SHA-256(`UTC day|client network`), or null without an address. */
  clientIpHash: string | null;
};

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const COUNTRY = /^[A-Z]{2}$/;
const HASH_HEX_LENGTH = 16;

/**
 * `at` fixes the day salt in tests. Real callers leave it out: the salt is the current UTC day, so
 * one network's hash changes at midnight UTC and never outlives the log retention it joins.
 */
export async function clientGeoContext(
  request: ClientGeoRequest,
  options: { at?: Date } = {}
): Promise<ClientGeoContext> {
  const cf = CfSchema.safeParse(request.cf).data;
  const country = cf?.country;
  const network = networkIdentity(request.headers.get('cf-connecting-ip'));
  return {
    cfAsn: cf?.asn ?? null,
    cfCountry: country !== undefined && COUNTRY.test(country) ? country : null,
    clientIpHash: network === null ? null : await hashNetwork(network, options.at ?? new Date()),
  };
}

/** The network an address belongs to: `a.b.c.0/24` for IPv4, `h1:h2:h3::/48` for IPv6. */
function networkIdentity(value: string | null): string | null {
  const address = value?.trim();
  if (address === undefined || address.length === 0) return null;
  const ipv4 = parseIPv4(address);
  if (ipv4 !== null) return `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.0/24`;
  const hextets = parseIPv6(address);
  if (hextets === null) return null;
  // An IPv4-mapped address is the IPv4 address it carries, and belongs to that address's /24.
  if (hextets.slice(0, 5).every(group => group === 0) && hextets[5] === 0xffff) {
    return `${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.0/24`;
  }
  return `${hextets[0].toString(16)}:${hextets[1].toString(16)}:${hextets[2].toString(16)}::/48`;
}

function parseIPv4(value: string): number[] | null {
  const match = IPV4.exec(value);
  if (match === null) return null;
  const octets = match.slice(1).map(Number);
  return octets.every(octet => octet <= 255) ? octets : null;
}

/** The eight groups of an IPv6 address, or null when the value is not one. */
function parseIPv6(value: string): number[] | null {
  if (!value.includes(':')) return null;
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const leading = halves[0] === undefined ? [] : groups(halves[0]);
  const trailing = halves.length === 2 ? (halves[1] === '' ? [] : groups(halves[1])) : [];
  if (leading === null || trailing === null) return null;
  const explicit = halves.length === 2 ? leading.length + trailing.length : leading.length;
  if (halves.length === 2 ? explicit > 7 : explicit !== 8) return null;
  const missing = 8 - leading.length - trailing.length;
  if (halves.length === 2 && missing < 1) return null;
  return [...leading, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...trailing];
}

function groups(part: string): number[] | null {
  if (part === '') return [];
  const groups: number[] = [];
  for (const group of part.split(':')) {
    if (group.includes('.')) {
      const ipv4 = parseIPv4(group);
      if (ipv4 === null) return null;
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
}

async function hashNetwork(network: string, at: Date): Promise<string> {
  const day = at.toISOString().slice(0, 10);
  return (await sha256Hex(`${day}|${network}`)).slice(0, HASH_HEX_LENGTH);
}
