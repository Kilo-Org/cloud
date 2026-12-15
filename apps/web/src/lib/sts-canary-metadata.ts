import {
  STS_ENVIRONMENTS,
  STS_ISSUERS,
  WEB_CANARY_TOKEN,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { PREVIOUS_PRODUCTION_STS_ISSUER } from '@kilocode/web-shared/lib/sts-deployment';

const STS_CANARY_ROUTE_PATH = '/api/internal/sts-canary';
/** The Next rewrite repeats this RFC 9728 §3.1 path because it cannot import this module. */
const STS_CANARY_METADATA_PATH = `/.well-known/oauth-protected-resource${STS_CANARY_ROUTE_PATH}`;

type StsCanaryDiscovery = {
  environment: StsEnvironment;
  metadataUrl: string;
  document: {
    resource: string;
    authorization_servers: [string];
    scopes_supported: [string];
    bearer_methods_supported: ['header'];
  };
};

/**
 * Resolve the challenge and document together from configuration only. RFC 9728 §§1.2 and 7.1
 * require HTTPS for the resource and its metadata, and RFC 8414 §2 excludes the plaintext STS issuer.
 */
export function resolveStsCanaryDiscovery(
  appUrl: string,
  stsUrl: string
): StsCanaryDiscovery | null {
  // Vercel rolling-release overlap (step 3): a pre-flip production `STS_URL` maps to the
  // current primary, so discovery resolves and names the new issuer instead of failing closed.
  const issuer = stsUrl === PREVIOUS_PRODUCTION_STS_ISSUER ? STS_ISSUERS.production : stsUrl;
  const environment = STS_ENVIRONMENTS.find(name => STS_ISSUERS[name] === issuer);
  if (environment === undefined || !issuer.startsWith('https://')) return null;

  let app: URL;
  try {
    app = new URL(appUrl);
  } catch {
    return null;
  }
  if (app.protocol !== 'https:') return null;

  return {
    environment,
    metadataUrl: `${app.origin}${STS_CANARY_METADATA_PATH}`,
    document: {
      resource: `${app.origin}${STS_CANARY_ROUTE_PATH}`,
      authorization_servers: [issuer],
      scopes_supported: [WEB_CANARY_TOKEN.scope],
      bearer_methods_supported: ['header'],
    },
  };
}
