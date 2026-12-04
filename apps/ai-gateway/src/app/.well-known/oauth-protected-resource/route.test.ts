import { afterEach, expect, jest, test } from '@jest/globals';
import { GET } from './route';

const discovery = {
  KILO_GATEWAY_BEARER_ACCEPT: 'legacy-and-uts-additive',
  KILO_GATEWAY_OAUTH_DISCOVERY: 'true',
};

afterEach(() => jest.restoreAllMocks());

test.each([
  {
    name: 'production',
    env: { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    resource: 'https://ai-gateway.kilo.ai',
    issuer: 'https://uts.kiloapps.io',
  },
  {
    name: 'staging',
    env: { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' },
    resource: 'https://staging-ai-gateway.kilo.ai',
    issuer: 'https://uts-staging.kiloapps.io',
  },
  {
    name: 'development',
    env: { NODE_ENV: 'development' as const },
    resource: 'http://localhost:3010',
    issuer: 'http://localhost:8800',
  },
])('serves canonical OAuth resource metadata in $name', async ({ env, resource, issuer }) => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', ...discovery, ...env });
  const response = GET();
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    resource,
    authorization_servers: [issuer],
    scopes_supported: ['kilo-gateway:inference'],
    bearer_methods_supported: ['header'],
  });
});

test.each([
  { name: 'discovery is unset', env: { KILO_GATEWAY_OAUTH_DISCOVERY: undefined } },
  {
    name: 'the gateway only accepts legacy tokens',
    env: { KILO_GATEWAY_BEARER_ACCEPT: 'legacy-only' },
  },
  { name: 'an unrecognized preview is serving', env: { VERCEL_TARGET_ENV: 'preview' } },
])('does not advertise OAuth when $name', ({ env }) => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    ...discovery,
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
    ...env,
  });
  expect(GET().status).toBe(404);
});
