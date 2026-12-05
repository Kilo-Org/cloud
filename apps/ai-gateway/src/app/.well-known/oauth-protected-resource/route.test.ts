import { afterEach, expect, jest, test } from '@jest/globals';
import {
  KILO_GATEWAY_ENDPOINT_PATHS,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
} from '@kilocode/uts-contracts';

const discovery = {
  KILO_GATEWAY_BEARER_ACCEPT: 'legacy-and-uts-additive',
  KILO_GATEWAY_OAUTH_DISCOVERY: 'true',
};

const environments = [
  {
    name: 'production',
    env: { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    stsUrl: 'https://sts.kiloapps.io',
    origin: 'https://ai-gateway.kilo.ai',
    issuer: 'https://uts.kiloapps.io',
  },
  {
    name: 'staging',
    env: { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' },
    stsUrl: 'https://sts-staging.kiloapps.io',
    origin: 'https://staging-ai-gateway.kilo.ai',
    issuer: 'https://uts-staging.kiloapps.io',
  },
  {
    name: 'development',
    env: { NODE_ENV: 'development' as const },
    stsUrl: 'http://localhost:8790',
    origin: 'http://localhost:3010',
    issuer: 'http://localhost:8800',
  },
] as const;

afterEach(() => jest.restoreAllMocks());

// Load the route inside each isolate so the transport reads that case's STS_URL from scratch.
test.each(environments)(
  'serves canonical OAuth resource metadata in $name',
  async ({ env, origin, issuer, stsUrl }) => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      ...discovery,
      ...env,
      STS_URL: stsUrl,
    });
    await jest.isolateModulesAsync(async () => {
      const { GET } = await import('./route');
      const response = GET(new Request(`${origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}`));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        resource: origin,
        authorization_servers: [issuer],
        scopes_supported: ['kilo-gateway:inference'],
        bearer_methods_supported: ['header'],
      });
    });
  }
);

test.each(environments)(
  'names each registered inference endpoint exactly in $name (RFC 9728 section 3.3)',
  async ({ env, origin, issuer, stsUrl }) => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      ...discovery,
      ...env,
      STS_URL: stsUrl,
    });
    await jest.isolateModulesAsync(async () => {
      const { GET } = await import('./[...resource]/route');
      for (const path of KILO_GATEWAY_ENDPOINT_PATHS) {
        const url = `${origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${path}`;
        const response = GET(new Request(url));
        expect(response.status).toBe(200);
        const document = await response.json();
        // The challenged endpoint URL is the document's resource, byte for byte.
        expect(document.resource).toBe(`${origin}${path}`);
        expect(document).toEqual({
          resource: `${origin}${path}`,
          authorization_servers: [issuer],
          scopes_supported: ['kilo-gateway:inference'],
          bearer_methods_supported: ['header'],
        });
      }
    });
  }
);

test.each(environments)(
  'answers 404 for a path the gateway does not serve in $name',
  async ({ env, origin, stsUrl }) => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      ...discovery,
      ...env,
      STS_URL: stsUrl,
    });
    await jest.isolateModulesAsync(async () => {
      const { GET } = await import('./[...resource]/route');
      for (const path of [
        '/api/v1/systemone',
        '/api/v1/internal/benchmark/case-inference',
        '/api/v1/chat',
        '/api/v1/chat/completions/',
        '/api/v1/chat/completions/extra',
        '/mcp',
        '/',
      ]) {
        const response = GET(
          new Request(`${origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${path}`)
        );
        expect(response.status).toBe(404);
      }
    });
  }
);

test.each([
  { name: 'discovery is unset', env: { KILO_GATEWAY_OAUTH_DISCOVERY: undefined } },
  {
    name: 'the gateway only accepts legacy tokens',
    env: { KILO_GATEWAY_BEARER_ACCEPT: 'legacy-only' },
  },
  { name: 'an unrecognized preview is serving', env: { VERCEL_TARGET_ENV: 'preview' } },
  { name: 'the STS issuer is wrong for staging', env: {}, stsUrl: 'https://sts.kiloapps.io' },
])('does not advertise OAuth when $name', async ({ env, stsUrl }) => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    ...discovery,
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
    ...env,
    STS_URL: stsUrl ?? 'https://sts-staging.kiloapps.io',
  });
  await jest.isolateModulesAsync(async () => {
    const { GET } = await import('./route');
    const { GET: endpoint } = await import('./[...resource]/route');
    const base = `https://staging-ai-gateway.kilo.ai${UTS_PROTECTED_RESOURCE_METADATA_PATH}`;
    expect(GET(new Request(base)).status).toBe(404);
    expect(endpoint(new Request(`${base}/api/v1/chat/completions`)).status).toBe(404);
  });
});
