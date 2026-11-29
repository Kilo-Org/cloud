import { STS_ISSUERS, WEB_CANARY_TOKEN } from '@kilocode/sts-contracts';

/**
 * The STS canary route's own RFC 9728 protected-resource metadata (see `services/usage-ingest`
 * README, "STS canary"). The route's 401 challenge names `STS_CANARY_METADATA_PATH` and the
 * document names `STS_CANARY_ROUTE_PATH` as its resource, so both routes read the paths from here;
 * the `next.config.mjs` rewrite repeats the metadata path as a literal because that config cannot
 * import this module.
 */
export const STS_CANARY_ROUTE_PATH = '/api/internal/sts-canary';
export const STS_CANARY_METADATA_PATH = `/.well-known/oauth-protected-resource${STS_CANARY_ROUTE_PATH}`;

export type StsCanaryProtectedResourceMetadata = {
  resource: string;
  authorization_servers: [string];
  scopes_supported: [string];
  bearer_methods_supported: ['header'];
};

/**
 * The origin of a configured app URL, or null when it is not an absolute HTTP(S) URL (a non-web
 * or opaque scheme cannot name a resource metadata URL).
 */
function originOf(appUrl: string): string | null {
  try {
    const url = new URL(appUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/** The URL a 401 challenge names, from configuration only; null when `appUrl` is unusable. */
export function stsCanaryResourceMetadataUrl(appUrl: string): string | null {
  const origin = originOf(appUrl);
  return origin === null ? null : `${origin}${STS_CANARY_METADATA_PATH}`;
}

/**
 * The document, or null when this deployment cannot describe the resource: an unusable app URL, or
 * an `stsUrl` that is not one of `STS_ISSUERS` (the canary route answers 503 for that same
 * condition). Configuration only; no request data is an input.
 */
export function stsCanaryProtectedResourceMetadata(
  appUrl: string,
  stsUrl: string
): StsCanaryProtectedResourceMetadata | null {
  const origin = originOf(appUrl);
  const issuer = Object.values(STS_ISSUERS).find(issuer => issuer === stsUrl);
  if (origin === null || issuer === undefined) return null;
  return {
    resource: `${origin}${STS_CANARY_ROUTE_PATH}`,
    authorization_servers: [issuer],
    scopes_supported: [WEB_CANARY_TOKEN.scope],
    bearer_methods_supported: ['header'],
  };
}
