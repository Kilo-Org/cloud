import { isIP } from 'net';

/**
 * Reduce a forwarded address to a bare IPv4/IPv6 literal: drop an IPv6 bracket,
 * a trailing port, and reject a scoped IPv6 address or anything that is not an
 * address. This is the single parser shared by usage metadata and bouncer paths.
 */
export function bareIpLiteral(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  const ipv4WithPort = /^([^:]+):\d+$/.exec(value);
  const candidate = bracketed?.[1] ?? ipv4WithPort?.[1] ?? value;
  // A scope id passes `isIP`, and bouncer's typia format rejects it. Drop it rather
  // than send a value that fails the whole event.
  if (candidate.includes('%')) {
    return undefined;
  }
  return isIP(candidate) ? candidate : undefined;
}
