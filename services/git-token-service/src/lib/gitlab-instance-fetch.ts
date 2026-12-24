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
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return isPublicIpv4(hostname);
  const name = hostname.replace(/\.$/, '');
  return (
    name.includes('.') &&
    !PRIVATE_NAME_SUFFIXES.some(suffix => name === suffix || name.endsWith(`.${suffix}`))
  );
}

function isPublicIpv4(address: string): boolean {
  const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}
