import { beforeEach, describe, expect, it } from 'vitest';
import {
  resourceOriginOf,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import { createPatString } from '@kilocode/verify';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { Env } from '../types.js';
import { authenticateV1 } from './auth.js';
import { V1Failure } from './errors.js';

const ASKED = { incompleteSigners: true };

const fixture = await createUtsFixture('development');
const asked: { method: 'bootstrap' | 'jwks'; options: unknown }[] = [];

/** The feed Worker reports incomplete signers only when the caller asks for them. */
function withIncompleteSigners(
  answer: unknown,
  options: { incompleteSigners?: boolean } | undefined
): unknown {
  return options?.incompleteSigners === true
    ? { ...(answer as Record<string, unknown>), incompleteSigners: [1] }
    : answer;
}

const feed: FeedReaderBinding = {
  head: () => fixture.feed.head(),
  list: listHash => fixture.feed.list(listHash),
  bootstrap: async options => {
    asked.push({ method: 'bootstrap', options });
    return withIncompleteSigners(await fixture.feed.bootstrap(), options);
  },
  jwks: async options => {
    asked.push({ method: 'jwks', options });
    return withIncompleteSigners(await fixture.feed.jwks(), options);
  },
};

const env = { ENVIRONMENT: 'development', UTS_FEED: feed } as unknown as Env;

beforeEach(() => {
  asked.length = 0;
});

describe('the /v1 UTS trust sources', () => {
  it('asks the feed binding for the incomplete signers on the PAT path', async () => {
    const request = new Request('https://example.test/v1/me', {
      headers: {
        authorization: `Bearer ${createPatString()}`,
        'cf-connecting-ip': '203.0.113.7',
      },
    });

    // The lookup port has no STS binding in this fixture, so the request stops at a retryable 503.
    await expect(authenticateV1(env, request, 'GET /v1/me')).rejects.toMatchObject({
      status: 503,
      code: 'authentication_unavailable',
    });
    expect(asked.some(call => call.method === 'bootstrap')).toBe(true);
    for (const call of asked) expect(call.options).toEqual(ASKED);
  });

  it('preserves the gate insufficient_scope challenge with scope and resource metadata', async () => {
    const token = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.read',
    });
    const request = new Request('https://example.test/v1/sandboxes', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    const failure = await authenticateV1(env, request, 'POST /v1/sandboxes').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(V1Failure);
    if (!(failure instanceof V1Failure)) return;
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('insufficient_scope');
    const resourceOrigin = resourceOriginOf(fixture.environment, 'cloud-agent-next');
    expect(resourceOrigin).not.toBeNull();
    expect(failure.response().headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="cloud-agent-next:sandboxes.v1.use", resource_metadata="${resourceOrigin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`
    );
  });

  it('answers a retryable 503, not 401, for an incomplete signer of an unknown kid', async () => {
    const token = await fixture.mintWithUnknownKey({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sandboxes.v1.config',
    });
    const request = new Request('https://example.test/v1/me', {
      headers: { authorization: `Bearer ${token}` },
    });

    const failure = await authenticateV1(env, request, 'GET /v1/me').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(V1Failure);
    if (!(failure instanceof V1Failure)) return;
    expect(failure.status).toBe(503);
    expect(failure.code).toBe('authentication_unavailable');
    expect(failure.options.retryable).toBe(true);
    expect(asked.some(call => call.method === 'jwks')).toBe(true);
    for (const call of asked) expect(call.options).toEqual(ASKED);
  });

  it('preserves the gate invalid_token challenge on explicit 401 refusals', async () => {
    const legacy = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.e30.c2ln`;
    const resourceOrigin = resourceOriginOf(fixture.environment, 'cloud-agent-next');
    expect(resourceOrigin).not.toBeNull();
    const expectedChallenge = `Bearer error="invalid_token", resource_metadata="${resourceOrigin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}"`;
    const cases = [
      {
        name: 'organization bot key',
        authorization: `Bearer kilo_bot_${'a'.repeat(49)}`,
        message: 'Organization bot keys are not accepted by the sandbox API',
      },
      {
        name: 'legacy token',
        authorization: `Bearer ${legacy}`,
        message: 'Only UTS access tokens and personal access tokens are accepted',
      },
      {
        name: 'PAT without a client address',
        authorization: `Bearer ${createPatString()}`,
        message: 'The request has no client address',
      },
      {
        name: 'malformed authorization',
        authorization: 'Basic not-a-bearer',
        message: 'The credential is malformed',
      },
    ];

    for (const testCase of cases) {
      const request = new Request('https://example.test/v1/me', {
        headers: { authorization: testCase.authorization },
      });
      const failure = await authenticateV1(env, request, 'GET /v1/me').catch(
        (error: unknown) => error
      );
      expect(failure, testCase.name).toBeInstanceOf(V1Failure);
      if (!(failure instanceof V1Failure)) continue;
      expect(failure.status, testCase.name).toBe(401);
      expect(failure.code, testCase.name).toBe('unauthorized');
      expect(failure.message, testCase.name).toBe(testCase.message);
      expect(failure.response().headers.get('www-authenticate'), testCase.name).toBe(
        expectedChallenge
      );
    }
  });
});
