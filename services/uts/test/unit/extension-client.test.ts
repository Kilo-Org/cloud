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
  it('registers the released extension client in every environment', () => {
    expect(configOf(production).extensionReleaseClient).toBe(true);
    expect(configOf(staging).extensionReleaseClient).toBe(true);
    expect(configOf(development).extensionReleaseClient).toBe(true);
  });
});
