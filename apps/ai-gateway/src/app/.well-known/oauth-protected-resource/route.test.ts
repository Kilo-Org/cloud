import { afterEach, expect, jest, test } from '@jest/globals';
import {
  utsDeploymentEnvironment,
  utsEnvironmentTransport,
  utsEnvironmentTransportFor,
} from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/uts-environment-transport'),
  utsEnvironmentTransport: jest.fn(),
}));

const discovery = {
  KILO_GATEWAY_BEARER_ACCEPT: 'legacy-and-uts-additive',
  KILO_GATEWAY_OAUTH_DISCOVERY: 'true',
};

afterEach(() => jest.restoreAllMocks());

function setTransport(stsUrl: string) {
  const config = utsEnvironmentTransportFor(utsDeploymentEnvironment(), stsUrl);
  jest.mocked(utsEnvironmentTransport).mockReturnValue(config);
}

test.each([
  {
    name: 'production',
    env: { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    stsUrl: 'https://sts.kiloapps.io',
    resource: 'https://ai-gateway.kilo.ai',
    issuer: 'https://uts.kiloapps.io',
  },
  {
    name: 'staging',
    env: { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' },
    stsUrl: 'https://sts-staging.kiloapps.io',
    resource: 'https://staging-ai-gateway.kilo.ai',
    issuer: 'https://uts-staging.kiloapps.io',
  },
  {
    name: 'development',
    env: { NODE_ENV: 'development' as const },
    stsUrl: 'http://localhost:8790',
    resource: 'http://localhost:3010',
    issuer: 'http://localhost:8800',
  },
])('serves canonical OAuth resource metadata in $name', async ({ env, resource, issuer, stsUrl }) => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', ...discovery, ...env });
  setTransport(stsUrl);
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
  { name: 'the STS issuer is wrong for staging', env: {}, stsUrl: 'https://sts.kiloapps.io' },
])('does not advertise OAuth when $name', ({ env, stsUrl }) => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    ...discovery,
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
    ...env,
  });
  setTransport(stsUrl ?? 'https://sts-staging.kiloapps.io');
  expect(GET().status).toBe(404);
});
