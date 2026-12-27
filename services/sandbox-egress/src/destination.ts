import { isIPv4 } from 'node:net';
import { isPublicIp } from '@kilocode/worker-utils';
import { egressDomainSchema } from '@kilocode/worker-utils/egress-allowlist';

/** MVP uses IPv4 only. Reject every non-public, mapped or malformed address. */
export function isPublicAddress(address: string): boolean {
  return isIPv4(address) && isPublicIp(address);
}

export function connectHostname(authority: string | undefined): string | null {
  if (!authority || authority.length > 260) return null;
  const match = /^([A-Za-z0-9.-]+):443$/.exec(authority);
  return match ? (egressDomainSchema.safeParse(match[1]).data ?? null) : null;
}

export class EgressTransportError extends Error {
  constructor(
    readonly code:
      | 'destination_denied'
      | 'dns_unavailable'
      | 'connection_failed'
      | 'response_too_large'
  ) {
    super(code);
    this.name = 'EgressTransportError';
  }
}
