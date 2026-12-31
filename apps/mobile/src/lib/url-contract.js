/** URL scheme and production-host contract for mobile config values.
 *  Plain .js because the Expo config loader cannot consume workspace TS
 *  (same reason env-keys.js and sentry-dsn.js exist). Metro and vitest
 *  import .js fine, so the same file serves the config boundary
 *  (app.config.ts), the runtime boundary (config.ts), and the unit tests. */

import { KILO_WEB_HOST } from '../../../../packages/app-shared/src/universal-links/mobile-contract.js';

/** Config key → allowed URL schemes. URL keys only — appsFlyerDevKey,
 *  appsFlyerAppId, and posthogApiKey are not URLs and get no scheme check. */
export const URL_SCHEMES = {
  apiBaseUrl: ['https:'],
  webBaseUrl: ['https:'],
  notificationsUrl: ['https:'],
  cloudAgentWsUrl: ['wss:'],
  sessionIngestWsUrl: ['wss:'],
  // The event-service client accepts both https: and wss:
  // (packages/event-service/src/client.ts:38-49).
  eventServiceUrl: ['https:', 'wss:'],
  // Optional: client-observed latency ingest. The committed production default
  // is LATENCY_INGEST_URL_DEFAULT below; an explicit value overrides it.
  latencyIngestUrl: ['https:'],
  // Optional: the Kilo MCP server the chat reaches with the signed-in
  // session's own token (lib/chat/kilo-mcp.ts). An explicit value overrides
  // the committed production default in lib/config.ts.
  kiloMcpUrl: ['https:'],
};

/** Production web host shared by the allowlist, the Expo config's iOS and
 *  Android link claims, the session handoff origin, and the config assertion
 *  script. Canonical value lives in @kilocode/app-shared/universal-links. */
export const APP_HOST = KILO_WEB_HOST;

/** Production host allowlist, seeded from the committed mobile production
 *  defaults: the apps/mobile/.env URL values (api.kilo.ai, app.kilo.ai,
 *  cloud-agent-next.kilosessions.ai, ingest.kilosessions.ai,
 *  events.kiloapps.io, notifications.kiloapps.io), the latency ingest
 *  default committed in LATENCY_INGEST_URL_DEFAULT below, and the Kilo MCP
 *  default committed in lib/config.ts (KILO_MCP_PUBLIC_ORIGIN).
 *  url-contract.test.ts asserts the committed .env values, the latency
 *  default, and the MCP default through assertProductionHost directly;
 *  config.test.ts's production-resolution case also imports config.ts, so its
 *  module-load assertProductionHost is the runtime check. Preflight is the
 *  release safety net: the preflight runs assertProductionHost against the
 *  real production values, so an incomplete allowlist fails before any build,
 *  never at runtime in a store build. */
export const PRODUCTION_HOSTS = [
  'api.kilo.ai',
  APP_HOST,
  'cloud-agent-next.kilosessions.ai',
  'events.kiloapps.io',
  'ingest.kilosessions.ai',
  'latency.kiloapps.io',
  'mcp.kiloapps.io',
  'notifications.kiloapps.io',
];

/** Committed production default for the optional latency ingest endpoint. It
 *  is a public host, so it lives in code like the Sentry DSN (sentry-dsn.js),
 *  never in the gitignored apps/mobile/.env: a committed .env path is
 *  credential-shaped to the release gate. The optional LATENCY_INGEST_URL
 *  key overrides it; config.ts is the only consumer. */
export const LATENCY_INGEST_URL_DEFAULT = 'https://latency.kiloapps.io';

/** Config keys whose env name ends in _URL but carry no scheme or
 *  production-host check. Every entry needs a reason here; an empty list
 *  today means every URL-valued key is registered in URL_SCHEMES. The
 *  coverage test (url-contract.test.ts) refuses an unregistered URL-valued
 *  env key unless it appears in this list. */
export const URL_KEY_EXEMPTIONS = [];

/** Parse a URL value, throwing a clear error for a missing or malformed URL.
 *  @param {string} name
 *  @param {string | undefined} value
 *  @returns {URL}
 */
function parseUrl(name, value) {
  if (!value) {
    throw new Error(`Missing URL for ${name}`);
  }
  try {
    return new URL(value);
  } catch {
    throw new Error(`Invalid URL for ${name}: ${value}`);
  }
}

/** Throws unless the URL scheme is in `schemes`. `allowInsecure` additionally
 *  permits http: and ws: for local development.
 *  @param {string} name
 *  @param {string | undefined} value
 *  @param {string[]} schemes
 *  @param {{ allowInsecure?: boolean }} [options]
 */
// oxlint-disable-next-line max-params -- the options object carries the allowInsecure flag per the URL contract
export function assertUrlScheme(name, value, schemes, { allowInsecure = false } = {}) {
  const parsed = parseUrl(name, value);
  const allowed = allowInsecure ? [...schemes, 'http:', 'ws:'] : schemes;
  if (!allowed.includes(parsed.protocol)) {
    throw new Error(
      `Invalid scheme for ${name}: expected ${schemes.join(' or ')}, got ${parsed.protocol}`
    );
  }
}

/** Throws when the URL host is outside the allowlist.
 *  @param {string} name
 *  @param {string | undefined} url
 *  @param {string[]} allowedHosts
 */
export function assertProductionHost(name, url, allowedHosts) {
  const parsed = parseUrl(name, url);
  if (!allowedHosts.includes(parsed.hostname)) {
    throw new Error(
      `Production host for ${name} (${parsed.hostname}) is outside the allowlist: ${allowedHosts.join(', ')}`
    );
  }
}
