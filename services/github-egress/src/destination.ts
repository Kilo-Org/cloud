import { lookup } from 'node:dns/promises';
import { isPublicIp } from '@kilocode/sts-contracts/service-names';

/** Whether the egress may connect to this address: a public unicast IPv4 or IPv6 address. */
export function isPublicAddress(address: string): boolean {
  return isPublicIp(address);
}

export type LookupAddress = { address: string; family: number };

/** The system resolver; the VPC resolver on EC2. */
export type DestinationLookup = (hostname: string) => Promise<readonly LookupAddress[]>;

export type DestinationErrorCode = 'destination_denied' | 'dns_unavailable';

export class DestinationError extends Error {
  constructor(readonly code: DestinationErrorCode) {
    super(code);
    this.name = 'DestinationError';
  }
}

/**
 * Resolves a GitHub host and returns the one address to connect to. Every answer must be public:
 * a private answer means DNS is compromised or misconfigured, so none of it is used. IPv4 is
 * preferred because the egress has no IPv6 route.
 */
export async function resolveDestination(
  hostname: string,
  lookupAddresses: DestinationLookup
): Promise<string> {
  let answers: readonly LookupAddress[];
  try {
    answers = await lookupAddresses(hostname);
  } catch {
    throw new DestinationError('dns_unavailable');
  }
  if (answers.length === 0) throw new DestinationError('dns_unavailable');
  if (answers.some(answer => !isPublicAddress(answer.address)))
    throw new DestinationError('destination_denied');
  return (answers.find(answer => answer.family === 4) ?? answers[0]).address;
}

export const systemLookup: DestinationLookup = async hostname => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map(answer => ({ address: answer.address, family: answer.family }));
};
