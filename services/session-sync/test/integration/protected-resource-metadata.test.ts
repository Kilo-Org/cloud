import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { describe, expect, it } from 'vitest';

import { app } from '../../src/app';
import { testEnv } from '../helpers';

const METADATA_URL = 'https://session-sync.test/.well-known/oauth-protected-resource';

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
});
