import { createExecutionContext } from 'cloudflare:test';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  RevokeKidAnswerSchema,
  signerOfTokenKid,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import { describe, expect, it, vi } from 'vitest';
import { developmentServiceTokens } from '../../src/dev';
import { getSignerStub } from '../../src/dos/stubs';
import { handleRevokeKid } from '../../src/keys/revoke-kid';
import type { KidRemoval } from '../../src/keys/lifecycle';
import type { FeedEntry } from '../../src/revocation/entries';
import { claims, keySet, resetSigner, utsFeed } from './support';
import { config, env } from './test-env';

/**
 * The emergency signing-key removal (design 5.7): the route's admission, its order (the signer
 * removes first, then the store commits the feed entry), and the outcome a verifier sees. The
 * statements run against Postgres in `test/db/revoke-kid.test.ts`; this file proves the route, the
 * signer object and the feed together.
 */

const SIGNER = 7;
const TOKEN = 'Bearer uts-dev-sts:web:uts:keys.revoke-kid';

async function signToken() {
  const signed = await getSignerStub(env, config, SIGNER).sign(
    claims({ aud: 'kilo-gateway', scope: KILO_GATEWAY_INFERENCE_SCOPE })
  );
  if (signed.status !== 'signed') throw new Error(`signer answered ${signed.status}`);
  return signed;
}

type Recorded = { kid: string; removal: KidRemoval; workload: string };

/** The route over the real signer object, a recording store write and a recording publisher. */
function deps() {
  const recorded: Recorded[] = [];
  const published: FeedEntry[][] = [];
  return {
    recorded,
    published,
    deps: {
      callers: developmentServiceTokens,
      removeKid: (kid: string) => getSignerStub(env, config, SIGNER).removeKid(kid),
      record: async (kid: string, removal: KidRemoval, workload: string) => {
        recorded.push({ kid, removal, workload });
        const entry: FeedEntry = {
          kind: 'kid',
          id: kid,
          revokedBefore: null,
          revokedAt: Date.now(),
          expiresAt: removal.revokeUntil,
        };
        return [entry];
      },
      publish: async (entries: readonly FeedEntry[]) => {
        published.push([...entries]);
        return 'published' as const;
      },
    },
  };
}

const post = (authorization: string | null, body: unknown) =>
  new Request(`${config.endpoints.issuer}/internal/keys/revoke-kid`, {
    method: 'POST',
    headers: authorization === null ? {} : { Authorization: authorization },
    body: JSON.stringify(body),
  });

describe('the emergency key removal route', () => {
  it('answers 401 without a bearer and 403 for another scope, writing nothing', async () => {
    await resetSigner(SIGNER);
    const { recorded, published, deps: route } = deps();
    const signed = await signToken();

    const missing = await handleRevokeKid(post(null, { kid: signed.kid }), route);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'invalid_token' });

    const wrongScope = await handleRevokeKid(
      post('Bearer uts-dev-sts:web:uts:authority.sync', { kid: signed.kid }),
      route
    );
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toEqual({ error: 'insufficient_scope' });

    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
    const keys = await getSignerStub(env, config, SIGNER).publicKeys();
    if (keys.status !== 'ok') throw new Error(`signer answered ${keys.status}`);
    expect(keys.keys.map(key => key.kid)).toContain(signed.kid);
  });

  it('refuses a body that is not one kid, and an unknown kid, without a write', async () => {
    await resetSigner(SIGNER);
    const { recorded, published, deps: route } = deps();
    const signed = await signToken();

    for (const body of [{}, { kid: 'not-a-kid' }, { kid: signed.kid, signer: 3 }]) {
      const response = await handleRevokeKid(post(TOKEN, body), route);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    const unknown = await handleRevokeKid(
      post(TOKEN, { kid: `uts-token-07-${'A'.repeat(43)}` }),
      route
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'unknown_kid' });

    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });

  it('removes the key, records the feed entry and publishes it; the same call again is idempotent', async () => {
    await resetSigner(SIGNER);
    const { recorded, published, deps: route } = deps();
    const signed = await signToken();
    expect(signerOfTokenKid(signed.kid)).toBe(SIGNER);

    const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), route);
    expect(response.status).toBe(200);
    const answer = RevokeKidAnswerSchema.parse(await response.json());
    const [first] = recorded;
    if (first === undefined) throw new Error('the route wrote no revocation');
    expect(answer).toEqual({
      kid: signed.kid,
      signer: SIGNER,
      revokeUntil: first.removal.revokeUntil,
    });
    expect(first.workload).toBe('web');
    const [batch] = published;
    expect(batch).toHaveLength(1);
    expect(batch?.[0]).toMatchObject({
      kind: 'kid',
      id: signed.kid,
      revokedBefore: null,
      expiresAt: answer.revokeUntil,
    });

    // The signer no longer publishes the removed key, so nothing signs under it again.
    const remaining = await getSignerStub(env, config, SIGNER).publicKeys();
    if (remaining.status !== 'ok') throw new Error(`signer answered ${remaining.status}`);
    expect(remaining.keys.map(key => key.kid)).not.toContain(signed.kid);

    // A lost answer is retried safely: the same removal, the same window.
    const repeat = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), route);
    expect(repeat.status).toBe(200);
    expect(RevokeKidAnswerSchema.parse(await repeat.json())).toEqual(answer);
    expect(recorded[1]?.removal.revokeUntil).toBe(answer.revokeUntil);
  });

  it('reports a failure instead of success when the store write throws, after the key is removed', async () => {
    await resetSigner(SIGNER);
    const { published, deps: route } = deps();
    const signed = await signToken();
    const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), {
      ...route,
      record: async () => {
        throw new Error('connection reset');
      },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(published).toEqual([]);
  });

  it('makes a verifier that holds the old key set reject the removed kid within the feed head age', async () => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    // Verifiers hold the key set from before the removal; the feed is what revokes the kid.
    const held = await keySet();
    const feed = await utsFeed();
    const verifier = createVerifier({
      audience: 'kilo-gateway',
      environment: config.environment,
      resourceMetadataUrl: `${config.endpoints.issuer}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: config.endpoints.issuer,
        jwks: async () => ({ body: { keys: [...held.keys, feed.key] }, age: 0, oldestAge: 0 }),
        scopeRegistry: (audience, scope) => {
          const entry = utsScopeEntry(scope);
          return entry === null || entry.audience !== audience ? null : entry;
        },
        revocation: feed.source,
      },
    });
    const route = { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE } as const;
    expect(
      await verifier.verify(`Bearer ${signed.token}`, route, createExecutionContext())
    ).toMatchObject({ ok: true });

    const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), deps().deps);
    expect(response.status).toBe(200);
    const answer = RevokeKidAnswerSchema.parse(await response.json());

    // A head is signed per second, and a head from the second a verifier holds over another list
    // does not replace it (design 5.6), so the next second signs the list the removal names.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      feed.entries = [
        {
          kind: 'kid',
          id: signed.kid,
          revokedBefore: null,
          revokedAt: Date.now(),
          expiresAt: answer.revokeUntil,
        },
      ];
      expect(
        await verifier.verify(`Bearer ${signed.token}`, route, createExecutionContext())
      ).toMatchObject({ ok: false, status: 401, reason: 'revoked_kid' });
    } finally {
      vi.useRealTimers();
    }
  });
});
