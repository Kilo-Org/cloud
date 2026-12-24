/**
 * Wire paths shared by the web STS canary route, its RFC 9728 §3.1 protected-resource metadata,
 * the Next.js rewrite that serves that metadata, and the usage-ingest worker's pinned destination.
 * Plain ESM with a sibling `.d.mts` so both TypeScript consumers and `next.config.mjs` can import
 * this one source of truth.
 */
export const STS_PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** The web app's STS canary route. */
export const STS_CANARY_WEB_ROUTE_PATH = '/api/internal/sts-canary';

/** RFC 9728 §3.1 metadata path for the web canary route. */
export const STS_CANARY_WEB_METADATA_PATH = `${STS_PROTECTED_RESOURCE_METADATA_PATH}${STS_CANARY_WEB_ROUTE_PATH}`;

/** Next.js route that answers the web canary's protected-resource metadata document. */
export const STS_CANARY_WEB_METADATA_DESTINATION_PATH = `${STS_CANARY_WEB_ROUTE_PATH}/metadata`;
