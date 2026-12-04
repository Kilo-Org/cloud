import { describe, expect, it } from '@jest/globals';
import { STS_ISSUERS, WEB_CANARY_TOKEN } from '@kilocode/sts-contracts';
import { resolveStsCanaryDiscovery } from './sts-canary-metadata';

const APP = 'https://app.kilo.test';

describe('sts canary protected resource metadata', () => {
  it.each(['production', 'staging'] as const)(
    'resolves the scoped challenge and document together for %s',
    environment => {
      const issuer = STS_ISSUERS[environment];
      expect(resolveStsCanaryDiscovery(`${APP}/base?ignored=value#fragment`, issuer)).toEqual({
        environment,
        metadataUrl:
          'https://app.kilo.test/.well-known/oauth-protected-resource/api/internal/sts-canary',
        document: {
          resource: 'https://app.kilo.test/api/internal/sts-canary',
          authorization_servers: [issuer],
          scopes_supported: [WEB_CANARY_TOKEN.scope],
          bearer_methods_supported: ['header'],
        },
      });
    }
  );

  it.each([
    '',
    'http://sts.example.test',
    'https://sts.example.test',
    `${STS_ISSUERS.production}/`,
  ])('fails closed for a plaintext or unknown STS issuer (%s)', issuer => {
    expect(resolveStsCanaryDiscovery(APP, issuer)).toBeNull();
  });

  it.each([
    'not a url',
    'mailto:canary@example.test',
    'ftp://app.kilo.test',
    'http://app.kilo.test',
  ])('fails closed for an APP_URL without an HTTPS origin (%s)', appUrl => {
    expect(resolveStsCanaryDiscovery(appUrl, STS_ISSUERS.staging)).toBeNull();
  });
});
