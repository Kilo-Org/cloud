import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import {
  STS_CANARY_WEB_METADATA_PATH,
  STS_CANARY_WEB_PATH,
  STS_ISSUERS,
  WEB_CANARY_TOKEN,
} from '@kilocode/sts-contracts';
import { resolveStsCanaryDiscovery } from './sts-canary-metadata';

const APP = 'https://app.kilo.test';

describe('sts canary protected resource metadata', () => {
  it('resolves the production challenge and document together', () => {
    const issuer = STS_ISSUERS.production;
    expect(resolveStsCanaryDiscovery(`${APP}/base?ignored=value#fragment`, issuer)).toEqual({
      environment: 'production',
      metadataUrl:
        'https://app.kilo.test/.well-known/oauth-protected-resource/api/internal/sts-canary',
      document: {
        resource: 'https://app.kilo.test/api/internal/sts-canary',
        authorization_servers: [issuer],
        scopes_supported: [WEB_CANARY_TOKEN.scope],
        bearer_methods_supported: ['header'],
      },
    });
  });

  it.each([
    '',
    STS_ISSUERS.development,
    'http://sts.example.test',
    'https://sts.example.test',
    `${STS_ISSUERS.production}/`,
  ])('fails closed for a plaintext or unknown STS issuer (%s)', issuer => {
    expect(resolveStsCanaryDiscovery(APP, issuer)).toBeNull();
  });

  it('keeps the Next rewrite and App Router routes aligned with the canonical paths', () => {
    const nextConfig = readFileSync(resolve(__dirname, '../../next.config.mjs'), 'utf8');
    expect(nextConfig).toContain(`source: '${STS_CANARY_WEB_METADATA_PATH}'`);
    expect(nextConfig).toContain(`destination: '${STS_CANARY_WEB_PATH}/metadata'`);
    expect(existsSync(resolve(__dirname, `../app${STS_CANARY_WEB_PATH}/route.ts`))).toBe(true);
    expect(existsSync(resolve(__dirname, `../app${STS_CANARY_WEB_PATH}/metadata/route.ts`))).toBe(
      true
    );
  });

  it.each([
    'not a url',
    'mailto:canary@example.test',
    'ftp://app.kilo.test',
    'http://app.kilo.test',
  ])('fails closed for an APP_URL without an HTTPS origin (%s)', appUrl => {
    expect(resolveStsCanaryDiscovery(appUrl, STS_ISSUERS.production)).toBeNull();
  });
});
