import { isPublicIp } from '@kilocode/worker-utils/egress-allowlist';

/**
 * The one request path to a user-configured GitLab instance. The instance URL was checked when it
 * was saved, but the stored value is trusted with a client secret or an access token on every later
 * request, so its host is checked again here. A Worker cannot pin the address a name resolves to;
 * its outbound network reaches public addresses only, so this refuses the hosts that can never name
 * a public instance.
 */
export async function fetchGitLabInstance(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !isPublicHost(parsed.hostname)) {
    throw new Error('GitLab instance host is not public');
  }
  return fetchImpl(url, { ...init, redirect: 'manual' });
}

const PRIVATE_NAME_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa'];

/** `hostname` is a WHATWG URL host, so every IPv4 spelling is already dotted decimal. */
function isPublicHost(hostname: string): boolean {
  // The URL parser brackets IPv6. No GitLab instance is addressed by an IPv6 literal.
  if (hostname.startsWith('[')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return isPublicIp(hostname);
  const name = hostname.replace(/\.$/, '');
  return (
    name.includes('.') &&
    !PRIVATE_NAME_SUFFIXES.some(suffix => name === suffix || name.endsWith(`.${suffix}`))
  );
}
