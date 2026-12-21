import {
  STS_CANARY_WEB_METADATA_PATH,
  STS_CANARY_WEB_ROUTE_PATH,
  STS_ENVIRONMENTS,
  STS_ISSUERS,
  WEB_CANARY_TOKEN,
  type StsEnvironment,
} from '@kilocode/sts-contracts';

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
  const issuer = stsUrl;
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
    metadataUrl: `${app.origin}${STS_CANARY_WEB_METADATA_PATH}`,
    document: {
      resource: `${app.origin}${STS_CANARY_WEB_ROUTE_PATH}`,
      authorization_servers: [issuer],
      scopes_supported: [WEB_CANARY_TOKEN.scope],
      bearer_methods_supported: ['header'],
    },
  };
}
