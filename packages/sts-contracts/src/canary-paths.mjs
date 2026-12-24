/**
 * The web app's STS canary route and its RFC 9728 §3.1 protected-resource metadata path.
 * Plain ESM so Node and the Next.js config can import these without a TypeScript loader.
 */
export const STS_CANARY_WEB_ROUTE_PATH = '/api/internal/sts-canary';
export const STS_CANARY_WEB_METADATA_PATH = `/.well-known/oauth-protected-resource${STS_CANARY_WEB_ROUTE_PATH}`;
