/**
 * `value` when it is exactly a canonical `https:` origin: scheme, host and optional port, with no
 * credentials, path, query, fragment, uppercase hostname, or default port. `null` otherwise.
 */
export function parseCanonicalSecureProxyOrigin(value: string | undefined): string | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value ? value : null;
}

/**
 * Whether `proxyUrl` parses as a URL whose origin is exactly the canonical `expectedOrigin`. An
 * unset, invalid, or non-canonical expected origin matches nothing.
 */
export function matchesCanonicalSecureProxyOrigin(
  expectedOrigin: string | undefined,
  proxyUrl: string
): boolean {
  const expected = parseCanonicalSecureProxyOrigin(expectedOrigin);
  if (expected === null || !URL.canParse(proxyUrl)) return false;
  return new URL(proxyUrl).origin === expected;
}
