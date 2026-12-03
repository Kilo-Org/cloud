import { describe, expect, it } from 'vitest';
import { readConfig, type Env } from '../../src/env';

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

describe('released extension client registration', () => {
  it('is off unless the environment sets the switch', () => {
    expect(configOf(production).extensionReleaseClient).toBe(false);
    expect(configOf(staging).extensionReleaseClient).toBe(false);
    expect(configOf(development).extensionReleaseClient).toBe(false);
  });

  it('is on in production when configured', () => {
    const enabled = configOf({ ...production, UTS_EXTENSION_RELEASE_CLIENT: 'on' });
    expect(enabled.extensionReleaseClient).toBe(true);
  });

  it('refuses the switch outside production, where no separate identity exists', () => {
    for (const vars of [
      { ...staging, UTS_EXTENSION_RELEASE_CLIENT: 'on' },
      { ...development, UTS_EXTENSION_RELEASE_CLIENT: 'on' },
    ]) {
      expect(() => configOf(vars)).toThrow(
        /only production registers the released browser extension client/u
      );
    }
  });
});
