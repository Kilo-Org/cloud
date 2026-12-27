import { z } from 'zod';
import { parseIPv6 } from '@kilocode/worker-utils/client-geo';
import { ClientAddressSchema, unmappedAddress } from '../network-address';
import type { NetworkContext } from './store';

/**
 * Where a request came from, as Cloudflare saw it (design 8.2 network fields): the connecting
 * address from `CF-Connecting-IP` only (design 5.12), and the network, country and city from
 * `request.cf`. A value outside its column's shape is left out rather than stored. An
 * IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) counts as the IPv4 address it carries, so it falls
 * in that address's /24, not in one IPv6 /48 that every such address would share.
 */

const CfSchema = z.looseObject({
  asn: z.number().int().positive().optional().catch(undefined),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional()
    .catch(undefined),
  city: z.string().min(1).max(128).optional().catch(undefined),
});

/** At most the 512 characters a session row keeps. */
const MAX_USER_AGENT_LENGTH = 512;

export function requestNetwork(request: Request): NetworkContext {
  const cf = CfSchema.safeParse(request.cf).data;
  const userAgent = request.headers.get('User-Agent');
  return {
    userAgent:
      userAgent === null || userAgent.length === 0
        ? null
        : userAgent.slice(0, MAX_USER_AGENT_LENGTH),
    clientIp: clientAddress(
      ClientAddressSchema.safeParse(request.headers.get('CF-Connecting-IP')).data
    ),
    asn: cf?.asn ?? null,
    country: cf?.country ?? null,
    city: cf?.city ?? null,
  };
}

/** A valid address as stored: an IPv4-mapped IPv6 address becomes its IPv4 address. */
function clientAddress(address: string | undefined): string | null {
  return address === undefined ? null : unmappedAddress(address);
}

/**
 * Who counts as one anonymous writer, as `uts.anonymous_writer` defines it (migration 0008), for
 * an address `requestNetwork` accepted: the exact IPv4 address, so one host cannot use up an
 * office /24, or the IPv6 /48 written as its leading hextets, since one IPv6 subscriber holds a
 * /64 or more and an exact address would bound nothing. Null without an address.
 */
export function anonymousWriter(clientIp: string | null): string | null {
  if (clientIp === null) return null;
  if (!clientIp.includes(':')) return clientIp;
  const hextets = parseIPv6(clientIp);
  if (hextets === null) return clientIp;
  return `${hextets[0].toString(16)}:${hextets[1].toString(16)}:${hextets[2].toString(16)}::/48`;
}
