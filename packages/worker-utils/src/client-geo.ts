import { z } from 'zod';

/**
 * Privacy-safe client context for public security and auth log lines: the connecting network's
 * ASN and country from Cloudflare, and a keyed hash of the client's *network* rather than its
 * address.
 *
 * One request is one address, so a raw address or an unsalted hash of one is only a brute-force
 * lookup away from the person behind it: IPv4 holds 2^32 addresses. This helper reduces the
 * address to its network (the /24 for IPv4, the /48 for IPv6, which is one subscriber) and hashes
 * `UTC day|network` with HMAC-SHA-256 under the service's `CLIENT_GEO_HASH_KEY`. Without that key
 * the hash is omitted: an unkeyed digest of a /24 is enumerable by anyone holding the log, so it
 * protects nothing. Two requests from one network on one day share a hash, a hash cannot name a
 * host, and the day domain separator retires it after a day.
 */

const CfSchema = z.looseObject({ asn: z.unknown(), country: z.unknown() });

/** Cloudflare geo field validation shared by log context, network requests, and notice details. */
export const CfAsnSchema = z.number().int().positive();
export const CfCountrySchema = z.string().regex(/^[A-Z]{2}$/);
export const CfCitySchema = z.string().min(1).max(128);

export type ClientGeoRequest = {
  readonly headers: { get(name: string): string | null };
  readonly cf?: unknown;
};

/** What a receipt or log line may say about where a request came from. */
export type ClientGeoContext = {
  /** Cloudflare's autonomous system number, or null when the edge did not supply a valid one. */
  cfAsn: number | null;
  /** The two-letter ISO country code Cloudflare resolved, or null. */
  cfCountry: string | null;
  /**
   * First 16 hex characters of HMAC-SHA-256(`client-geo:v1|UTC day|client network`), or null
   * without an address or without the service's hash key.
   */
  clientIpHash: string | null;
};

export type ClientGeoOptions = {
  /** Fixes the UTC day in tests; real callers leave it out and the salt is the current day. */
  at?: Date;
  /** The `CLIENT_GEO_HASH_KEY` secret; without it the network hash is omitted. */
  hashKey?: string;
};

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^(${OCTET})\\.(${OCTET})\\.(${OCTET})\\.(${OCTET})$`);
const HASH_HEX_LENGTH = 16;
const HASH_BYTES = HASH_HEX_LENGTH / 2;
const HASH_DOMAIN = 'client-geo:v1';

export async function clientGeoContext(
  request: ClientGeoRequest,
  options: ClientGeoOptions = {}
): Promise<ClientGeoContext> {
  // The two edge fields are parsed independently: a malformed ASN must not discard a valid country.
  const cf = CfSchema.safeParse(request.cf).data;
  const network = networkIdentity(request.headers.get('cf-connecting-ip'));
  const country = cf?.country;
  return {
    cfAsn: CfAsnSchema.safeParse(cf?.asn).data ?? null,
    cfCountry: CfCountrySchema.safeParse(country).data ?? null,
    clientIpHash:
      network === null || options.hashKey === undefined || options.hashKey.length === 0
        ? null
        : await hashClientNetwork(network, options.at ?? new Date(), options.hashKey),
  };
}

/** The network an address belongs to: `a.b.c.0/24` for IPv4, `h1:h2:h3::/48` for IPv6. */
export function networkIdentity(value: string | null): string | null {
  const address = parseClientIp(value);
  if (address === null) return null;
  const ipv4 = parseIPv4(address);
  if (ipv4 !== null) return `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.0/24`;
  const hextets = parseIPv6(address);
  return hextets === null ? null : ipv6Prefix48(hextets);
}

/**
 * A valid client address as stored: canonical IPv4, IPv6 in its original form, or an IPv4-mapped
 * IPv6 address reduced to the IPv4 address it carries. Null for empty or invalid input.
 */
export function parseClientIp(value: string | null | undefined): string | null {
  const address = value?.trim();
  if (address === undefined || address.length === 0) return null;
  if (parseIPv4(address) !== null) return address;
  const hextets = parseIPv6(address);
  if (hextets === null) return null;
  if (hextets.slice(0, 5).every(group => group === 0) && hextets[5] === 0xffff) {
    return `${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.${hextets[7] & 0xff}`;
  }
  return address;
}

/** The IPv6 /48 written as its leading hextets: `h1:h2:h3::/48`. */
export function ipv6Prefix48(hextets: number[]): string {
  return `${hextets[0].toString(16)}:${hextets[1].toString(16)}:${hextets[2].toString(16)}::/48`;
}

/** Canonical dotted decimal: four octets, each 0–255 and without a leading zero. */
function parseIPv4(value: string): number[] | null {
  const match = IPV4.exec(value);
  if (match === null) return null;
  return match.slice(1).map(Number);
}

/** The eight groups of an IPv6 address, or null when the value is not one. */
export function parseIPv6(value: string): number[] | null {
  if (!value.includes(':')) return null;
  const halves = value.split('::');
  if (halves.length > 2) return null;
  // A dotted tail is the last 32 bits, so it may only end the address: the trailing half of a
  // `::` address, or the only half when there is no `::`. `203.0.113.9::` is not an IPv6 address.
  const leading = halves[0] === undefined ? [] : groups(halves[0], halves.length === 1);
  const trailing = halves.length === 2 ? (halves[1] === '' ? [] : groups(halves[1], true)) : [];
  if (leading === null || trailing === null) return null;
  const explicit = halves.length === 2 ? leading.length + trailing.length : leading.length;
  if (halves.length === 2 ? explicit > 7 : explicit !== 8) return null;
  const missing = 8 - leading.length - trailing.length;
  if (halves.length === 2 && missing < 1) return null;
  return [...leading, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...trailing];
}

function groups(part: string, allowDottedTail: boolean): number[] | null {
  if (part === '') return [];
  const tokens = part.split(':');
  const result: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.includes('.')) {
      if (!allowDottedTail || index !== tokens.length - 1) return null;
      const ipv4 = parseIPv4(token);
      if (ipv4 === null) return null;
      result.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
    result.push(Number.parseInt(token, 16));
  }
  return result;
}

async function hashClientNetwork(network: string, at: Date, key: string): Promise<string> {
  const day = at.toISOString().slice(0, 10);
  const secret = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    secret,
    new TextEncoder().encode(`${HASH_DOMAIN}|${day}|${network}`)
  );
  return [...new Uint8Array(signature).slice(0, HASH_BYTES)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}
