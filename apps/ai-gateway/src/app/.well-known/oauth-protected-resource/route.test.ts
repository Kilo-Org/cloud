import { afterEach, expect, jest, test } from '@jest/globals';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  KILO_GATEWAY_ENDPOINT_PATHS,
  KILO_GATEWAY_PROFILE_PATH,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
} from '@kilocode/uts-contracts';

const environments = [
  {
    name: 'production',
    env: { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    stsUrl: 'https://sts.kilo-sts.dev',
    origin: 'https://ai-gateway.kilo.ai',
    issuer: 'https://uts.kiloapps.io',
  },
  {
    name: 'development',
    env: { NODE_ENV: 'development' as const },
    stsUrl: LOCAL_STS_ISSUER,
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
        scopes_supported: ['kilo-gateway:inference', 'kilo-gateway:profile.read'],
        bearer_methods_supported: ['header'],
        resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
      });
    });
  }
);

test.each(environments)(
  'names each registered inference endpoint exactly in $name (RFC 9728 section 3.3)',
  async ({ env, origin, issuer, stsUrl }) => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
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
          resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
        });
      }

      const profileUrl = `${origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${KILO_GATEWAY_PROFILE_PATH}`;
      const profileResponse = GET(new Request(profileUrl));
      expect(profileResponse.status).toBe(200);
      await expect(profileResponse.json()).resolves.toEqual({
        resource: `${origin}${KILO_GATEWAY_PROFILE_PATH}`,
        authorization_servers: [issuer],
        scopes_supported: ['kilo-gateway:profile.read'],
        bearer_methods_supported: ['header'],
        resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
      });
    });
  }
);

test.each(environments)(
  'answers 404 for a path the gateway does not serve in $name',
  async ({ env, origin, stsUrl }) => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      ...env,
      STS_URL: stsUrl,
    });
    await jest.isolateModulesAsync(async () => {
      const { GET } = await import('./[...resource]/route');
      for (const path of [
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
  {
    name: 'a preview target is serving',
    env: { VERCEL_TARGET_ENV: 'preview' },
    origin: 'https://ai-gateway.kilo.ai',
  },
  {
    name: 'a retired staging target is serving with its former issuer and origin',
    env: { VERCEL_TARGET_ENV: 'staging' },
    stsUrl: 'https://sts-staging.kiloapps.io',
    origin: 'https://staging-ai-gateway.kilo.ai',
  },
  {
    name: 'the STS issuer is wrong for production',
    env: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    stsUrl: 'https://sts.example.test',
    origin: 'https://ai-gateway.kilo.ai',
  },
])('does not advertise OAuth when $name', async ({ env, stsUrl, origin }) => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    ...env,
    STS_URL: stsUrl ?? 'https://sts.kilo-sts.dev',
  });
  await jest.isolateModulesAsync(async () => {
    const { GET } = await import('./route');
    const { GET: endpoint } = await import('./[...resource]/route');
    const base = `${origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}`;
    expect(GET(new Request(base)).status).toBe(404);
    expect(endpoint(new Request(`${base}/api/v1/chat/completions`)).status).toBe(404);
  });
});
