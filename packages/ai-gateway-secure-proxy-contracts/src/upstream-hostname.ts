/**
 * The one hostname normalization shared by the AI gateway URL policy, the
 * gateway's pinned connection lookup, and the secure-proxy relay. DNS names
 * are case-insensitive and a trailing dot names the same host.
 */
export function normalizeUpstreamHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}
