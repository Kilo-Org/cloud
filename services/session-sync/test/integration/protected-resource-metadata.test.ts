import {
  STS_ISSUERS,
  STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
} from '@kilocode/sts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { describe, expect, it } from 'vitest';

import { app } from '../../src/app';
import { testEnv } from '../helpers';

const METADATA_URL = 'https://session-sync.test/.well-known/oauth-protected-resource';
const INTERNAL_METADATA_URL = `${METADATA_URL}/internal`;

import { sessionSyncTestSecrets } from '../sts-secrets';

describe('protected-resource metadata', () => {
  it('is 404 while the deployment has no UTS feed', async () => {
    const response = await app.request(
      METADATA_URL,
      {},
      { ...testEnv, ENVIRONMENT: 'development', UTS_FEED: undefined }
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('names the resource, the issuer and the exchange scope once UTS is configured', async () => {
    const { feed, issuer } = await createUtsFixture();
    const response = await app.request(
      METADATA_URL,
      {},
      {
        ...testEnv,
        ENVIRONMENT: 'development',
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
      UTS_FEED: feed,
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: STS_ISSUERS.development,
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
      authorization_servers: [STS_ISSUERS.development],
      bearer_methods_supported: ['header'],
      scopes_supported: [
        STS_SESSION_SYNC_INTERNAL_CALL.scope,
        STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
        STS_SESSION_SYNC_SUMMARIES_READ.scope,
        STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
      ],
    });
  });

  it('advertises the UTS user resource and internal STS together', async () => {
    const { feed, issuer } = await createUtsFixture();
    const stsOnly = {
      ...testEnv,
      ENVIRONMENT: 'development',
      UTS_FEED: feed,
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: STS_ISSUERS.development,
      STS_RESOURCE_ORIGIN: 'http://localhost:8817',
    };
    const metadata = await app.request(METADATA_URL, {}, stsOnly);
    expect(metadata.status).toBe(200);
    const document = (await metadata.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(document.authorization_servers).toContain(issuer);
    expect((await app.request(INTERNAL_METADATA_URL, {}, stsOnly)).status).toBe(200);

    const missingOrigin = { ...stsOnly, STS_RESOURCE_ORIGIN: undefined };
    expect((await app.request(INTERNAL_METADATA_URL, {}, missingOrigin)).status).toBe(404);
  });

  it('publishes only the static internal document under the production switches', async () => {
    const response = await app.request(
      'https://session-sync.kiloapps.io/.well-known/oauth-protected-resource/internal',
      {},
      {
        ...testEnv,
        ENVIRONMENT: 'development',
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
    expect(text).not.toContain(sessionSyncTestSecrets.INTERNAL_API_SECRET);
  });
});
