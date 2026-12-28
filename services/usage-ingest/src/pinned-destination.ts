import { KILO_WEB_ORIGIN } from '@kilocode/worker-utils';

/**
 * The deployed Web app origin per environment, exactly as `wrangler.jsonc` declares it.
 * Both the STS canary and the usage queue writer pin their destinations to this table.
 */
export const CANONICAL_WEB_ORIGINS: Readonly<Record<string, string>> = {
  production: KILO_WEB_ORIGIN,
};

/** Explicit local-development destinations: loopback hosts, never deployed origins. */
const LOOPBACK_HOSTS: Readonly<Record<string, true>> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
};

/**
 * The validated origin of a configured destination URL: it must name exactly `path` on the
 * canonical origin of this environment, or an explicit HTTP loopback destination with a port
 * outside production. Any query, hash, or userinfo refuses the URL. Returns null otherwise, so
 * the caller mints nothing and sends nothing.
 */
export function pinnedOrigin(
  configured: string | undefined,
  path: string,
  canonicalOrigin: string | undefined,
  environment: string | undefined
): string | null {
  if (configured === undefined) return null;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return null;
  }
  if (
    url.pathname !== path ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }
  const loopback =
    environment !== 'production' &&
    url.protocol === 'http:' &&
    url.port !== '' &&
    Object.hasOwn(LOOPBACK_HOSTS, url.hostname);
  return url.origin === canonicalOrigin || loopback ? url.origin : null;
}
