import { describe, expect, it } from '@jest/globals';
import { STS_ISSUERS, WEB_CANARY_TOKEN } from '@kilocode/sts-contracts';
import {
  STS_CANARY_METADATA_PATH,
  stsCanaryProtectedResourceMetadata,
  stsCanaryResourceMetadataUrl,
} from './sts-canary-metadata';

// The canary's RFC 9728 document is per-resource, not the app's root document: it must name only
// the canary route, only this deployment's STS issuer, and only the canary scope. Configuration is
// the only input; anything unusable answers null, which the routes turn into 503.

const APP = 'https://app.kilo.test';

describe('sts canary protected resource metadata', () => {
  it('describes only the canary route at the configured origin', () => {
    expect(stsCanaryProtectedResourceMetadata(APP, STS_ISSUERS.production)).toEqual({
      resource: 'https://app.kilo.test/api/internal/sts-canary',
      authorization_servers: ['https://sts.kiloapps.io'],
      scopes_supported: [WEB_CANARY_TOKEN.scope],
      bearer_methods_supported: ['header'],
    });
  });

  it('names the challenge at the same path the document is served from', () => {
    expect(STS_CANARY_METADATA_PATH).toBe(
      '/.well-known/oauth-protected-resource/api/internal/sts-canary'
    );
    expect(stsCanaryResourceMetadataUrl(APP)).toBe(
      `https://app.kilo.test${STS_CANARY_METADATA_PATH}`
    );
  });

  it('fails closed for an STS URL that is not one of STS_ISSUERS', () => {
    expect(stsCanaryProtectedResourceMetadata(APP, 'https://sts.example.test')).toBeNull();
    expect(stsCanaryProtectedResourceMetadata(APP, `${STS_ISSUERS.production}/`)).toBeNull();
    expect(stsCanaryProtectedResourceMetadata(APP, '')).toBeNull();
  });

  it('fails closed when the app URL is not a usable HTTP(S) origin', () => {
    expect(stsCanaryProtectedResourceMetadata('not a url', STS_ISSUERS.staging)).toBeNull();
    expect(stsCanaryResourceMetadataUrl('not a url')).toBeNull();
    expect(stsCanaryResourceMetadataUrl('mailto:canary@example.test')).toBeNull();
    expect(
      stsCanaryProtectedResourceMetadata('ftp://app.kilo.test', STS_ISSUERS.staging)
    ).toBeNull();
    expect(stsCanaryResourceMetadataUrl('ftp://app.kilo.test')).toBeNull();
  });
});
