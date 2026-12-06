import { describe, expect, it } from 'vitest';
import { KILO_EXTENSION_RELEASE_REDIRECT_URIS } from '@kilocode/uts-contracts';
import { readConfig, type Env } from '../../src/env';
import { FIRST_PARTY_CLIENTS, isRegisteredRedirect } from '../../src/oauth/clients';

/** Only the plain configuration vars are read; the Durable Object bindings are cast away. */
const configOf = (vars: Record<string, string>) => readConfig(vars as unknown as Env);

const production = {
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  PAT_LOOKUP_CONNECTIONS: '10',
  WEBAUTHN_RP_ID: 'kilo.ai',
  WEBAUTHN_ORIGINS: 'https://app.kilo.ai',
};

const staging = { ...production, UTS_ENVIRONMENT: 'staging' };

const development = {
  UTS_ENVIRONMENT: 'development',
  DO_JURISDICTION: 'none',
  WEBAUTHN_RP_ID: 'localhost',
  WEBAUTHN_ORIGINS: 'http://localhost:3000',
};

const extension = FIRST_PARTY_CLIENTS.get('kilo-extension');
if (extension === undefined) throw new Error('the extension client is not registered');
const [chromeCallback, firefoxCallback] = KILO_EXTENSION_RELEASE_REDIRECT_URIS;
if (chromeCallback === undefined || firefoxCallback === undefined) {
  throw new Error('the released callbacks are not pinned');
}

describe('released extension client registration', () => {
  it('serves the pinned release callbacks in production with no switch', () => {
    for (const callback of [chromeCallback, firefoxCallback]) {
      expect(isRegisteredRedirect(extension, callback, configOf(production))).toBe(true);
    }
  });

  it('refuses both release callbacks in staging, which has no extension identity', () => {
    for (const callback of [chromeCallback, firefoxCallback]) {
      expect(isRegisteredRedirect(extension, callback, configOf(staging))).toBe(false);
    }
  });

  it('refuses both release callbacks in development, which serves only its enrolled callback', () => {
    const local = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
    for (const callback of [chromeCallback, firefoxCallback]) {
      expect(isRegisteredRedirect(extension, callback, configOf(development))).toBe(false);
    }
    const enrolled = configOf({ ...development, UTS_EXTENSION_REDIRECT_URIS: local });
    expect(isRegisteredRedirect(extension, local, enrolled)).toBe(true);
    expect(isRegisteredRedirect(extension, chromeCallback, enrolled)).toBe(false);
  });
});
