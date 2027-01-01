import { createExecutionContext, runInDurableObject } from 'cloudflare:test';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  RevokeKidAnswerSchema,
  UTS_STAFF_AUTHORIZATION_HEADER,
  signerOfOidcKid,
  signerOfTokenKid,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { developmentServiceTokens } from '../../src/dev';
import type { UtsKeySetDO } from '../../src/dos/UtsKeySetDO';
import { getKeySetShardStub, getSignerStub } from '../../src/dos/stubs';
import { handleRevokeKid } from '../../src/keys/revoke-kid';
import {
  OIDC_ES384_STATE_KEY,
  OidcEs384StateSchema,
  type KidRemoval,
} from '../../src/keys/lifecycle';
import { KID_REVOCATION_MIN_LIFETIME_MS } from '../../src/keys/revoke-store';
import type { StaffCheck } from '../../src/operator/staff';
import type { FeedEntry } from '../../src/revocation/entries';
import {
  evictOidcKidFromShards,
  invalidateSignerKeysAuthCaches,
  SIGNER_KEYS_COPY_MS,
} from '../../src/signer-keys';
import {
  claims,
  keySet,
  resetKeySetShards,
  resetSigner,
  restartSigner,
  utsFeed,
  fixtureRpcAuth,
} from './support';
import { config, env } from './test-env';

/**
 * The emergency signing-key removal (design 5.7): the route's two admissions (the web STS caller
 * and the approving staff token), its order (the signer removes first, then the store commits the
 * feed entry, then the feed confirms it), and the outcome a verifier sees. The statements run
 * against Postgres in `test/db/revoke-kid.test.ts`.
 */

beforeEach(() => {
  invalidateSignerKeysAuthCaches();
});

afterEach(() => {
  invalidateSignerKeysAuthCaches();
});

const SIGNER = 7;
const TOKEN = 'Bearer uts-dev-sts:web:uts:keys.revoke-kid';
const STAFF = { accountId: 'staff-1', sessionId: 'staff-session-1' };

async function signToken() {
  const signed = await getSignerStub(env, config, SIGNER).sign(
    claims({ aud: 'kilo-gateway', scope: KILO_GATEWAY_INFERENCE_SCOPE }),
    fixtureRpcAuth('signer', 'sign', SIGNER)
  );
  if (signed.status !== 'signed') throw new Error(`signer answered ${signed.status}`);
  return signed;
}

type Recorded = {
  kid: string;
  removal: KidRemoval;
  staff: { accountId: string; sessionId: string };
};

/** The route over the real signer object, a recording store write and a recording publisher. */
function deps(
  overrides: {
    kid?: string;
    staff?: () => Promise<StaffCheck>;
    published?: 'published' | 'unpublished';
  } = {}
) {
  const recorded: Recorded[] = [];
  const published: FeedEntry[][] = [];
  return {
    recorded,
    published,
    deps: {
      callers: developmentServiceTokens,
      staff:
        overrides.staff ??
        (async () => ({
          status: 'ok' as const,
          ...STAFF,
          ...(overrides.kid === undefined
            ? {}
            : { decisionBinding: { action: 'revoke_kid' as const, kid: overrides.kid } }),
        })),
      removeKid: (kid: string) =>
        getSignerStub(env, config, SIGNER).removeKid(
          kid,
          fixtureRpcAuth('signer', 'removeKid', SIGNER)
        ),
      evictOidcKid: (kid: string) =>
        evictOidcKidFromShards(env, config, createExecutionContext(), kid),
      record: async (kid: string, removal: KidRemoval, staff: typeof STAFF) => {
        recorded.push({ kid, removal, staff });
        const entry: FeedEntry = {
          kind: 'kid',
          id: kid,
          revokedBefore: null,
          revokedAt: Date.now(),
          expiresAt: Math.max(
            removal.revokeUntil,
            removal.removedAt + KID_REVOCATION_MIN_LIFETIME_MS
          ),
        };
        return [entry];
      },
      publish: async (entries: readonly FeedEntry[]) => {
        published.push([...entries]);
        return overrides.published ?? ('published' as const);
      },
    },
  };
}

const post = (authorization: string | null, body: unknown, staff = 'Bearer staff-token') =>
  new Request(`${config.endpoints.issuer}/internal/keys/revoke-kid`, {
    method: 'POST',
    headers: {
      ...(authorization === null ? {} : { Authorization: authorization }),
      ...(staff === '' ? {} : { [UTS_STAFF_AUTHORIZATION_HEADER]: staff }),
    },
    body: JSON.stringify(body),
  });

describe('the emergency key removal route', () => {
  it('refuses a missing or foreign STS caller before it reads a staff token', async () => {
    await resetSigner(SIGNER);
    const { recorded, published, deps: route } = deps();
    const signed = await signToken();
    let staffCalls = 0;
    const counting = {
      ...route,
      staff: async () => {
        staffCalls += 1;
        return { status: 'ok' as const, ...STAFF };
      },
    };

    const missing = await handleRevokeKid(post(null, { kid: signed.kid }), counting);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'invalid_token' });

    const wrongScope = await handleRevokeKid(
      post('Bearer uts-dev-sts:web:uts:authority.sync', { kid: signed.kid }),
      counting
    );
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toEqual({ error: 'insufficient_scope' });

    expect(staffCalls).toBe(0);
    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });

  it.each([
    [
      'missing',
      '',
      401,
      'staff_token_required',
      'Bearer realm="uts"',
      { status: 'missing' as const },
    ],
    [
      'invalid',
      'Bearer forged',
      401,
      'invalid_staff_token',
      'Bearer realm="uts", error="invalid_token"',
      { status: 'invalid' as const },
    ],
    [
      'not_staff',
      'Bearer staff-token',
      403,
      'staff_required',
      null,
      { status: 'not_staff' as const },
    ],
    [
      'step_up_required',
      'Bearer staff-token',
      403,
      'step_up_required',
      null,
      {
        status: 'step_up_required' as const,
      },
    ],
    [
      'unavailable',
      'Bearer staff-token',
      503,
      'temporarily_unavailable',
      null,
      {
        status: 'unavailable' as const,
      },
    ],
  ] as const)(
    'refuses a staff token that is %s, writing nothing',
    async (_name, staffHeader, expectedStatus, expectedError, expectedChallenge, check) => {
      await resetSigner(SIGNER);
      const signed = await signToken();
      const { recorded, published, deps: route } = deps({ staff: async () => check });
      const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }, staffHeader), route);
      expect(response.status).toBe(expectedStatus);
      expect(await response.json()).toEqual({ error: expectedError });
      expect(response.headers.get('WWW-Authenticate')).toBe(expectedChallenge);
      if (expectedStatus === 503) expect(response.headers.get('Retry-After')).toBe('5');
      expect(recorded).toEqual([]);
      expect(published).toEqual([]);
    }
  );

  it('refuses a body that is not one kid, and an unknown kid, without a write', async () => {
    await resetSigner(SIGNER);
    const { recorded, published, deps: route } = deps();
    const signed = await signToken();

    for (const body of [{}, { kid: 'not-a-kid' }, { kid: signed.kid, signer: 3 }]) {
      const response = await handleRevokeKid(post(TOKEN, body), route);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    const unknownKid = `uts-token-07-${'A'.repeat(43)}`;
    const unknown = await handleRevokeKid(post(TOKEN, { kid: unknownKid }), {
      ...route,
      staff: async () => ({
        status: 'ok' as const,
        ...STAFF,
        decisionBinding: { action: 'revoke_kid' as const, kid: unknownKid },
      }),
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'unknown_kid' });

    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });

  it('removes the key, records the feed entry and publishes it; a repeat is idempotent', async () => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    const { recorded, published, deps: route } = deps({ kid: signed.kid });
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
    expect(first.staff).toEqual(STAFF);
    const [batch] = published;
    expect(batch).toHaveLength(1);
    expect(batch?.[0]).toMatchObject({ kind: 'kid', id: signed.kid, revokedBefore: null });
    if (batch?.[0] === undefined) throw new Error('nothing published');
    // The tombstone outlives the 24-hour verifier key-set hold, not just the token lifetime.
    expect(batch[0].expiresAt).toBeGreaterThanOrEqual(
      first.removal.removedAt + KID_REVOCATION_MIN_LIFETIME_MS
    );
    const keys = await getSignerStub(env, config, SIGNER).publicKeys(
      fixtureRpcAuth('signer', 'publicKeys', SIGNER)
    );
    if (keys.status !== 'ok') throw new Error(`signer answered ${keys.status}`);
    expect(keys.keys.map(key => key.kid)).not.toContain(signed.kid);

    const repeat = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), route);
    expect(repeat.status).toBe(200);
    expect(RevokeKidAnswerSchema.parse(await repeat.json())).toEqual(answer);
  });

  it('removes an ES384 OIDC key the same way, keeps its receipt out of signer-state, and leaves the token keys alone', async () => {
    await resetSigner(SIGNER);
    const stub = () => getSignerStub(env, config, SIGNER);
    const publishedKids = async () => {
      const keys = await stub().publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER), {
        oidcAlgs: true,
      });
      if (keys.status !== 'ok') throw new Error(`signer answered ${keys.status}`);
      return keys.keys.map(key => key.kid);
    };
    const stored = () =>
      runInDurableObject(stub(), async (_instance, state) => ({
        token: await state.storage.get('signer-state'),
        oidc: OidcEs384StateSchema.parse(await state.storage.get(OIDC_ES384_STATE_KEY)),
      }));
    const tokenKidsBefore = (await publishedKids()).filter(kid => signerOfTokenKid(kid) !== null);
    const before = await stored();
    const kid = before.oidc.current.kid;
    const { recorded, published, deps: route } = deps({ kid });
    expect(signerOfOidcKid(kid)).toBe(SIGNER);

    const response = await handleRevokeKid(post(TOKEN, { kid }), route);
    expect(response.status).toBe(200);
    const answer = RevokeKidAnswerSchema.parse(await response.json());
    expect(answer).toMatchObject({ kid, signer: SIGNER });
    expect(recorded.map(row => row.kid)).toEqual([kid]);
    expect(published).toEqual([[expect.objectContaining({ kind: 'kid', id: kid })]]);

    // The published next key signs at once, and a new next key follows it.
    const after = await stored();
    expect(after.oidc.current.kid).toBe(before.oidc.next.kid);
    expect(await publishedKids()).toEqual([
      ...tokenKidsBefore,
      after.oidc.current.kid,
      after.oidc.next.kid,
    ]);
    expect(after.oidc.removed).toEqual([recorded[0]?.removal]);
    expect(after.token).toEqual(before.token);

    // A retry, also after a restart, answers the stored receipt and changes nothing.
    await restartSigner(SIGNER);
    const repeat = await handleRevokeKid(post(TOKEN, { kid }), route);
    expect(repeat.status).toBe(200);
    expect(RevokeKidAnswerSchema.parse(await repeat.json())).toEqual(answer);
    expect(await stored()).toEqual(after);

    const unknownOidcKid = `uts-oidc-07-${'A'.repeat(43)}`;
    const unknown = await handleRevokeKid(post(TOKEN, { kid: unknownOidcKid }), {
      ...route,
      staff: async () => ({
        status: 'ok' as const,
        ...STAFF,
        decisionBinding: { action: 'revoke_kid' as const, kid: unknownOidcKid },
      }),
    });
    expect(unknown.status).toBe(404);
    expect(published).toHaveLength(2);
  });

  it('never publishes a removed OIDC key again from held storage while its signer fails', async () => {
    await resetSigner(SIGNER);
    await resetKeySetShards();
    const SHARD = 0;
    const shard = () => getKeySetShardStub(env, config, SHARD);
    const heldKey = `held-oidc-keys:${SIGNER}`;
    const storedHeld = () =>
      runInDurableObject(shard(), async (_instance, state) =>
        JSON.stringify(await state.storage.get(heldKey))
      );
    let ahead = 0;
    /** The signer's entry of a new read, past the shard's copy, and whether it is a held one. */
    const freshRead = () =>
      runInDurableObject(shard(), async (instance: UtsKeySetDO) => {
        ahead += SIGNER_KEYS_COPY_MS + 1_000;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ahead);
        try {
          const read = await instance.signerKeys({ oidcAlgs: true });
          if (read.status !== 'ok') throw new Error(`shard answered ${read.status}`);
          const entry = read.answer.signers[SIGNER];
          if (entry?.status !== 'ok') throw new Error('the shard has no keys for the signer');
          return {
            kids: entry.keys.map(key => key.kid),
            held: read.answer.heldSigners?.includes(SIGNER) ?? false,
            evicted: read.answer.evictedOidcKids,
          };
        } finally {
          clock.mockRestore();
        }
      });
    const { current, next } = await runInDurableObject(
      getSignerStub(env, config, SIGNER),
      async (instance, state) => {
        await instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER));
        return OidcEs384StateSchema.parse(await state.storage.get(OIDC_ES384_STATE_KEY));
      }
    );

    try {
      expect((await freshRead()).kids).toContain(current.kid);
      await vi.waitFor(async () => expect(await storedHeld()).toContain(current.kid));

      const response = await handleRevokeKid(
        post(TOKEN, { kid: current.kid }),
        deps({ kid: current.kid }).deps
      );
      expect(response.status).toBe(200);
      expect(await storedHeld()).not.toContain(current.kid);

      // The signer now refuses to load, so the shard stands in its held keys.
      await runInDurableObject(getSignerStub(env, config, SIGNER), (_instance, state) =>
        state.storage.put('signer-state', { broken: true })
      );
      await restartSigner(SIGNER);
      const warm = await freshRead();
      expect(warm.held).toBe(true);
      expect(warm.evicted).toContain(current.kid);
      expect(warm.kids).toContain(next.kid);
      expect(warm.kids).not.toContain(current.kid);

      await resetKeySetShards();
      const restarted = await freshRead();
      expect(restarted.held).toBe(true);
      expect(restarted.evicted).toContain(current.kid);
      expect(restarted.kids).toContain(next.kid);
      expect(restarted.kids).not.toContain(current.kid);
    } finally {
      await resetSigner(SIGNER);
      // Its held keys carry read times ahead of the clock, which would outrank later reads.
      await runInDurableObject(shard(), (_instance, state) => state.storage.deleteAll());
      await resetKeySetShards();
    }
  });

  it('answers 503 when a key-set shard did not drop a removed OIDC key, after the record and the publish', async () => {
    await resetSigner(SIGNER);
    const { current } = await runInDurableObject(
      getSignerStub(env, config, SIGNER),
      async (instance, state) => {
        await instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER));
        return OidcEs384StateSchema.parse(await state.storage.get(OIDC_ES384_STATE_KEY));
      }
    );
    const { recorded, published, deps: route } = deps({ kid: current.kid });
    let doneBeforeEviction: number[] = [];
    const failed = await handleRevokeKid(post(TOKEN, { kid: current.kid }), {
      ...route,
      evictOidcKid: async () => {
        // A shard that hangs here can no longer hold back the audit row or the feed entry.
        doneBeforeEviction = [recorded.length, published.length];
        throw new Error('shard 3: unavailable');
      },
    });
    expect(doneBeforeEviction).toEqual([1, 1]);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('Retry-After')).toBe('5');
    expect(recorded.map(row => row.kid)).toEqual([current.kid]);
    expect(published).toHaveLength(1);

    const retried = await handleRevokeKid(post(TOKEN, { kid: current.kid }), route);
    expect(retried.status).toBe(200);
  });

  it.each([
    ['the signer call throws', null],
    ['no feed object confirmed the publish', 'unpublished'],
  ] as const)('answers 503, not success, when %s', async (_name, published) => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    const { deps: route } = deps(
      published === null
        ? { kid: signed.kid }
        : { kid: signed.kid, published: published as 'unpublished' }
    );
    const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), {
      ...route,
      ...(published === null
        ? {
            removeKid: async () => {
              throw new Error('signer transport failed');
            },
          }
        : {}),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  it('reports a failure instead of success when the store write throws, after the key is removed', async () => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    const { published, deps: route } = deps({ kid: signed.kid });
    const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), {
      ...route,
      record: async () => {
        throw new Error('connection reset');
      },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(published).toEqual([]);
  });

  it('still evicts a removed OIDC key from key-set shards when the store write throws', async () => {
    await resetSigner(SIGNER);
    const { current } = await runInDurableObject(
      getSignerStub(env, config, SIGNER),
      async (instance, state) => {
        await instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER));
        return OidcEs384StateSchema.parse(await state.storage.get(OIDC_ES384_STATE_KEY));
      }
    );
    const { deps: route } = deps({ kid: current.kid });
    const evicted: string[] = [];
    const response = await handleRevokeKid(post(TOKEN, { kid: current.kid }), {
      ...route,
      record: async () => {
        throw new Error('connection reset');
      },
      evictOidcKid: async kid => {
        evicted.push(kid);
      },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(evicted).toEqual([current.kid]);
  });

  it('makes a verifier that holds the old key set reject the removed kid', async () => {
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

    const response = await handleRevokeKid(
      post(TOKEN, { kid: signed.kid }),
      deps({ kid: signed.kid }).deps
    );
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

  it('reads the whole body before it checks the staff token, so a stalled body cannot outlive it', async () => {
    await resetSigner(SIGNER);
    const { deps: route, recorded } = deps();
    const signed = await signToken();
    const order: string[] = [];
    // The body's first chunk is queued; the stream asks for more only once the handler has taken
    // it and waits on the rest, which is when a staff check made first would already have run.
    const waiting = Promise.withResolvers<void>();
    let open!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        open = controller;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ kid: signed.kid })));
      },
      pull() {
        waiting.resolve();
      },
    });
    const answered = handleRevokeKid(
      new Request(`${config.endpoints.issuer}/internal/keys/revoke-kid`, {
        method: 'POST',
        headers: { Authorization: TOKEN, [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer staff-token' },
        body,
      }),
      {
        ...route,
        staff: async () => {
          order.push('staff');
          return {
            status: 'ok' as const,
            ...STAFF,
            decisionBinding: { action: 'revoke_kid' as const, kid: signed.kid },
          };
        },
      }
    );
    await waiting.promise;
    order.push('body');
    open.close();
    expect((await answered).status).toBe(200);
    expect(order).toEqual(['body', 'staff']);
    expect(recorded.map(row => row.kid)).toEqual([signed.kid]);
  });

  it('removes only the kid a bound staff token names and stays idempotent without an unbound warning', async () => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const {
        recorded,
        published,
        deps: route,
      } = deps({
        staff: async () => ({
          status: 'ok' as const,
          ...STAFF,
          decisionBinding: { action: 'revoke_kid' as const, kid: signed.kid },
        }),
      });

      const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), route);
      expect(response.status).toBe(200);
      const answer = RevokeKidAnswerSchema.parse(await response.json());
      const repeat = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), route);
      expect(repeat.status).toBe(200);
      expect(RevokeKidAnswerSchema.parse(await repeat.json())).toEqual(answer);
      expect(recorded.map(row => row.kid)).toEqual([signed.kid, signed.kid]);
      expect(published).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a staff token bound to another kid or action before removing, recording or publishing', async () => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    const decisions = [
      { action: 'revoke_kid' as const, kid: `uts-token-07-${'B'.repeat(43)}` },
      { action: 'recovery_clear' as const, subject: 'user-1', operation_id: 'op-1' },
      {
        action: 'secret_crud_approve' as const,
        request_id: '00000000-0000-4000-8000-000000000009',
        nonce: 'n'.repeat(32),
      },
    ];
    for (const decisionBinding of decisions) {
      let removeCalls = 0;
      const {
        recorded,
        published,
        deps: route,
      } = deps({
        staff: async () => ({ status: 'ok' as const, ...STAFF, decisionBinding }),
      });
      const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), {
        ...route,
        removeKid: async () => {
          removeCalls += 1;
          throw new Error('the signer must not be called for a mismatched binding');
        },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'decision_binding_mismatch' });
      expect(removeCalls).toBe(0);
      expect(recorded).toEqual([]);
      expect(published).toEqual([]);
    }
  });

  it('refuses an unbound staff token with 403 before removing, recording or publishing', async () => {
    await resetSigner(SIGNER);
    const signed = await signToken();
    let removeCalls = 0;
    const { recorded, published, deps: route } = deps();
    const response = await handleRevokeKid(post(TOKEN, { kid: signed.kid }), {
      ...route,
      removeKid: async () => {
        removeCalls += 1;
        throw new Error('the signer must not be called for an unbound token');
      },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'decision_binding_mismatch' });
    expect(removeCalls).toBe(0);
    expect(recorded).toEqual([]);
    expect(published).toEqual([]);
  });
});
