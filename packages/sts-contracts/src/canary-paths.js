/**
 * Canonical paths of the web STS canary route and its RFC 9728 protected-resource metadata.
 *
 * Plain ESM so both TypeScript modules (through `@kilocode/sts-contracts`) and
 * `apps/web/next.config.mjs` import the same definition: changing the route path updates the
 * advertised metadata path and the Next.js rewrite together.
 */
export const STS_CANARY_WEB_ROUTE_PATH = '/api/internal/sts-canary';

/** RFC 9728 §3.1 metadata path advertised for `STS_CANARY_WEB_ROUTE_PATH`. */
export const STS_CANARY_WEB_METADATA_PATH = `/.well-known/oauth-protected-resource${STS_CANARY_WEB_ROUTE_PATH}`;

/** Next.js rewrite destination serving that metadata document. */
export const STS_CANARY_WEB_METADATA_DESTINATION = `${STS_CANARY_WEB_ROUTE_PATH}/metadata`;
