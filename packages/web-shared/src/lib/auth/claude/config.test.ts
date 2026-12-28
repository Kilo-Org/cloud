import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  UTS_ANTHROPIC_AUTHORIZATION_ENDPOINT,
  UTS_ANTHROPIC_ISSUER,
  UTS_ANTHROPIC_TOKEN_ENDPOINT,
  UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
} from '@kilocode/uts-contracts';
import type * as ClaudeConfigModule from './config';

const ENV_KEYS = ['CLAUDE_OIDC_ISSUER', 'CLAUDE_AUTH_BASE_URL', 'CLAUDE_API_BASE_URL'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function importConfig() {
  let config: typeof ClaudeConfigModule | undefined;
  await jest.isolateModulesAsync(async () => {
    config = await import('./config');
  });
  if (!config) throw new Error('config did not load');
  return config;
}

describe('Claude OAuth config', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(restoreEnv);

  test('uses the canonical RFC 7523 client assertion type', async () => {
    const { CLAUDE_CLIENT_ASSERTION_TYPE } = await importConfig();
    expect(CLAUDE_CLIENT_ASSERTION_TYPE).toBe(UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER);
    expect(CLAUDE_CLIENT_ASSERTION_TYPE).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    );
  });

  test('derives default Anthropic endpoints from the shared contracts', async () => {
    const config = await importConfig();
    expect(config.CLAUDE_OIDC_ISSUER).toBe(UTS_ANTHROPIC_ISSUER);
    expect(config.CLAUDE_DISCOVERY_URL).toBe(
      `${UTS_ANTHROPIC_ISSUER}/.well-known/openid-configuration`
    );
    expect(config.CLAUDE_AUTH_BASE_URL).toBe(new URL(UTS_ANTHROPIC_AUTHORIZATION_ENDPOINT).origin);
    expect(config.CLAUDE_AUTHORIZE_URL).toBe(UTS_ANTHROPIC_AUTHORIZATION_ENDPOINT);
    expect(config.CLAUDE_TOKEN_URL).toBe(UTS_ANTHROPIC_TOKEN_ENDPOINT);
    expect(config.CLAUDE_API_BASE_URL).toBe('https://api.anthropic.com');
  });

  test('keeps environment overrides and strips trailing slashes', async () => {
    process.env.CLAUDE_OIDC_ISSUER = 'https://issuer.test/';
    process.env.CLAUDE_AUTH_BASE_URL = 'https://auth.test///';
    process.env.CLAUDE_API_BASE_URL = 'https://api.test/';
    const config = await importConfig();
    expect(config.CLAUDE_OIDC_ISSUER).toBe('https://issuer.test');
    expect(config.CLAUDE_DISCOVERY_URL).toBe(
      'https://issuer.test/.well-known/openid-configuration'
    );
    expect(config.CLAUDE_AUTH_BASE_URL).toBe('https://auth.test');
    expect(config.CLAUDE_AUTHORIZE_URL).toBe(
      `https://auth.test${new URL(UTS_ANTHROPIC_AUTHORIZATION_ENDPOINT).pathname}`
    );
    expect(config.CLAUDE_TOKEN_URL).toBe(
      `https://auth.test${new URL(UTS_ANTHROPIC_TOKEN_ENDPOINT).pathname}`
    );
    expect(config.CLAUDE_API_BASE_URL).toBe('https://api.test');
  });

  test('derives the client assertion type from the shared contract constant', async () => {
    const probe = 'urn:example:client-assertion-type:probe';
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@kilocode/uts-contracts', () => {
        const actual = jest.requireActual<Record<string, unknown>>('@kilocode/uts-contracts');
        return { ...actual, UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER: probe };
      });
      const config = await import('./config');
      expect(config.CLAUDE_CLIENT_ASSERTION_TYPE).toBe(probe);
    });
  });
});
