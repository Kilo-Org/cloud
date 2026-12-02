import { STS_ISSUERS, STS_SESSION_SYNC_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { describe, expect, it } from 'vitest';

import { app } from '../../src/app';
import { testEnv } from '../helpers';

const METADATA_URL = 'https://session-sync.test/.well-known/oauth-protected-resource';
const INTERNAL_METADATA_URL = `${METADATA_URL}/internal`;

describe('protected-resource metadata', () => {
  it('is 404 in the default legacy-only mode', async () => {
    const { feed } = await createUtsFixture();
    const response = await app.request(
      METADATA_URL,
      {},
      { ...testEnv, ENVIRONMENT: 'development', USER_BEARER_ACCEPT: undefined, UTS_FEED: feed }
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('names the resource, the issuer and the exchange scope once UTS is on', async () => {
    const { feed, issuer } = await createUtsFixture();
    const response = await app.request(
      METADATA_URL,
      {},
      {
        ...testEnv,
        ENVIRONMENT: 'development',
        USER_BEARER_ACCEPT: 'legacy-and-uts',
        UTS_FEED: feed,
      }
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      resource: 'http://localhost:8817',
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['session-sync:grants.exchange'],
    });
  });

  it('keeps the UTS document at the root and the internal STS one at /internal, both on', async () => {
    const { feed, issuer } = await createUtsFixture();
    const bothOn = {
      ...testEnv,
      ENVIRONMENT: 'development',
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      UTS_FEED: feed,
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'staging',
      STS_RESOURCE_ORIGIN: 'http://localhost:8817',
    };

    const root = await app.request(METADATA_URL, {}, bothOn);
    expect(root.status).toBe(200);
    await expect(root.json()).resolves.toEqual({
      resource: 'http://localhost:8817',
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['session-sync:grants.exchange'],
    });

    const internal = await app.request(INTERNAL_METADATA_URL, {}, bothOn);
    expect(internal.status).toBe(200);
    await expect(internal.json()).resolves.toEqual({
      resource: 'http://localhost:8817/internal',
      authorization_servers: [STS_ISSUERS.staging],
      bearer_methods_supported: ['header'],
      scopes_supported: [STS_SESSION_SYNC_INTERNAL_CALL.scope],
    });
  });

  it('serves each document only while its own switch admits its tokens', async () => {
    const { feed } = await createUtsFixture();
    const stsOnly = {
      ...testEnv,
      ENVIRONMENT: 'development',
      USER_BEARER_ACCEPT: undefined,
      UTS_FEED: feed,
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'staging',
      STS_RESOURCE_ORIGIN: 'http://localhost:8817',
    };
    expect((await app.request(METADATA_URL, {}, stsOnly)).status).toBe(404);
    expect((await app.request(INTERNAL_METADATA_URL, {}, stsOnly)).status).toBe(200);

    const defaults = { ...stsOnly, INTERNAL_CREDENTIAL_ACCEPT: undefined };
    expect((await app.request(INTERNAL_METADATA_URL, {}, defaults)).status).toBe(404);
  });

  it('publishes only the static internal document under the production switches', async () => {
    const legacy = testEnv.INTERNAL_API_SECRET_PROD;
    if (legacy === undefined) {
      throw new Error('INTERNAL_API_SECRET_PROD is not configured for tests');
    }
    const secret = typeof legacy === 'string' ? legacy : await legacy.get();
    const response = await app.request(
      'https://session-sync.kiloapps.io/.well-known/oauth-protected-resource/internal',
      {},
      {
        ...testEnv,
        ENVIRONMENT: 'development',
        USER_BEARER_ACCEPT: undefined,
        INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
        STS_ENVIRONMENT: 'production',
        STS_RESOURCE_ORIGIN: 'https://session-sync.kiloapps.io',
      }
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Object.keys(JSON.parse(text) as Record<string, unknown>).sort()).toEqual([
      'authorization_servers',
      'bearer_methods_supported',
      'resource',
      'scopes_supported',
    ]);
    expect(text).not.toContain(secret);
  });
});
