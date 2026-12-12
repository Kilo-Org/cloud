import { describe, expect, it, vi } from 'vitest';
import {
  advanceHostedLease,
  hostedLeaseTransitionId,
  hostedPrincipal,
  precreateHostedSession,
} from './session-sync-hosted-lifecycle';

const identity = {
  kiloSessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  userId: 'user-1',
  organizationId: null,
};

function binding() {
  return {
    session: {
      sessionID: identity.kiloSessionId,
      tenant: { type: 'user' as const, id: identity.userId },
      creatorID: identity.userId,
      producerEpoch: 1,
      hostedAllocationID: 'alloc-a',
      sourceID: null,
      retentionPolicy: 'hosted_explicit' as const,
      cloudAgentSessionId: identity.cloudAgentSessionId,
      createdOnPlatform: null,
      title: null,
      deleted: false,
      deletedAt: null,
    },
  };
}

function envWith(
  answer: (url: string, body: unknown) => { status?: number; body?: unknown } | unknown
) {
  const requests: { url: string; body: unknown }[] = [];
  const fetch = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ url, body });
    const answerValue = answer(url, body);
    const envelope =
      typeof answerValue === 'object' && answerValue !== null && 'body' in answerValue
        ? (answerValue as { status?: number; body?: unknown })
        : { body: answerValue };
    return new Response(JSON.stringify(envelope.body), {
      status: envelope.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return {
    requests,
    env: {
      STS: {
        mintTokens: async () => ({
          status: 'ok' as const,
          tokens: [
            {
              status: 'issued' as const,
              audience: 'session-sync',
              scope: 'session-sync:hosted-lifecycle.write',
              token: 'sts-token',
              jti: 'jti',
              expiresAt: Math.floor(Date.now() / 1000) + 600,
            },
          ],
        }),
      },
      SESSION_SYNC: { fetch } as unknown as Fetcher,
    },
  };
}

describe('hosted lease transition id', () => {
  it('is a stable UUID per verified runtime incarnation', async () => {
    const first = await hostedLeaseTransitionId('alloc-a', 'wrapper-1');
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await hostedLeaseTransitionId('alloc-a', 'wrapper-1')).toBe(first);
    expect(await hostedLeaseTransitionId('alloc-a', 'wrapper-2')).not.toBe(first);
    expect(await hostedLeaseTransitionId('alloc-b', 'wrapper-1')).not.toBe(first);
  });
});

describe('hosted session identity', () => {
  it('uses the user as the tenant for a personal session and the organization otherwise', () => {
    expect(hostedPrincipal('user-1', null)).toEqual({
      userID: 'user-1',
      tenant: { type: 'user', id: 'user-1' },
    });
    const organizationId = '22222222-2222-4222-8222-222222222222';
    expect(hostedPrincipal('user-1', organizationId)).toEqual({
      userID: 'user-1',
      tenant: { type: 'organization', id: organizationId },
    });
  });
});

describe('hosted precreate', () => {
  it('sends the identity without an allocation and reports success', async () => {
    const { env, requests } = envWith(() => ({
      created: true,
      adopted: false,
      session: binding().session,
    }));
    await expect(
      precreateHostedSession(env, undefined, {
        ...identity,
        createdOnPlatform: 'cloud-agent',
      })
    ).resolves.toBe('created');
    expect(requests[0]?.url).toContain(`/internal/sessions/${identity.kiloSessionId}/precreate`);
    expect(requests[0]?.body).toMatchObject({
      version: 1,
      cloudAgentSessionId: identity.cloudAgentSessionId,
      createdOnPlatform: 'cloud-agent',
      principal: { userID: 'user-1', tenant: { type: 'user', id: 'user-1' } },
    });
    expect(requests[0]?.body).not.toHaveProperty('allocationID');
  });

  it('keeps a transient STS failure retryable and only a missing binding unconfigured', async () => {
    const { env } = envWith(() => ({}));
    env.STS.mintTokens = async () => ({ status: 'refused', reason: 'unavailable' }) as never;
    await expect(precreateHostedSession(env, undefined, identity)).resolves.toBe('failed');

    await expect(
      precreateHostedSession({ SESSION_SYNC: undefined, STS: undefined }, undefined, identity)
    ).resolves.toBe('unconfigured');
  });

  it('ends a permanent identity refusal instead of retrying it', async () => {
    for (const code of ['source_conflict', 'creator_mismatch', 'session_type_conflict']) {
      const { env } = envWith(() => ({
        status: 409,
        body: { error: { code, message: 'refused' } },
      }));
      await expect(precreateHostedSession(env, undefined, identity)).resolves.toBe('not_hosted');
    }
    // A transient dependency failure keeps the recovery pending.
    const { env } = envWith(() => ({
      status: 503,
      body: { error: { code: 'tenant_unavailable', message: 'later' } },
    }));
    await expect(precreateHostedSession(env, undefined, identity)).resolves.toBe('failed');
  });

  it('reports a tombstone as terminal, not as a transient failure', async () => {
    const { env } = envWith(() => ({
      status: 410,
      body: { error: { code: 'session_deleted', message: 'gone' } },
    }));
    await expect(precreateHostedSession(env, undefined, identity)).resolves.toBe('session_deleted');
  });

  it('reports an exhausted tenant budget as terminal with its own result', async () => {
    const { env } = envWith(() => ({
      status: 413,
      body: {
        error: {
          code: 'tenant_budget_exceeded',
          message: 'The tenant storage budget is exhausted',
          details: { sessions: 10_000 },
        },
      },
    }));
    await expect(precreateHostedSession(env, undefined, identity)).resolves.toBe(
      'hosted_storage_limit'
    );
  });
});

describe('hosted lease advance', () => {
  it('advances from the persisted epoch and reports the committed one', async () => {
    const { env, requests } = envWith(() => ({ producerEpoch: 3, allocationID: 'alloc-a' }));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 2,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: true, producerEpoch: 3 });
    expect(requests[0]?.body).toMatchObject({
      expectedEpoch: 2,
      nextAllocationID: 'alloc-a',
      transitionId: '33333333-3333-5333-8333-333333333333',
    });
  });

  it('recovers a missing hosted row at epoch 1 through its deterministic transition', async () => {
    // A stateful Session Sync fake: precreate creates the identity at epoch 0, and an advance
    // replays its own committed transition instead of incrementing again.
    const state = { exists: false, producerEpoch: 0, transitionId: null as string | null };
    const { env, requests } = envWith((url, body) => {
      if (url.endsWith('/advance-lease')) {
        const request = body as { expectedEpoch: number; transitionId: string };
        if (state.transitionId === request.transitionId) {
          return { body: { producerEpoch: state.producerEpoch, allocationID: 'alloc-a' } };
        }
        if (!state.exists) {
          return {
            status: 404,
            body: { error: { code: 'session_not_found', message: 'missing' } },
          };
        }
        if (request.expectedEpoch !== state.producerEpoch) {
          return { status: 409, body: { error: { code: 'epoch_conflict', message: 'moved' } } };
        }
        state.producerEpoch += 1;
        state.transitionId = request.transitionId;
        return { body: { producerEpoch: state.producerEpoch, allocationID: 'alloc-a' } };
      }
      // Every precreate is a pure identity create: no allocation is named.
      expect(body).not.toHaveProperty('allocationID');
      const created = !state.exists;
      state.exists = true;
      return {
        body: {
          created,
          adopted: false,
          session: { ...binding().session, producerEpoch: state.producerEpoch },
        },
      };
    });

    const call = () =>
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: null,
        transitionId: '33333333-3333-5333-8333-333333333333',
      });
    await expect(call()).resolves.toEqual({ ok: true, producerEpoch: 1 });
    // A retry of the same recovered call replays the committed transition and stays at epoch 1.
    await expect(call()).resolves.toEqual({ ok: true, producerEpoch: 1 });
    expect(state.producerEpoch).toBe(1);
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual([
      'precreate',
      'advance-lease',
      'precreate',
      'advance-lease',
    ]);
  });

  it('recovers the committed binding before its first advance when no local epoch exists', async () => {
    const { env, requests } = envWith((url, body) => {
      if (url.endsWith('/precreate')) {
        expect(body).not.toHaveProperty('allocationID');
        return {
          body: {
            created: true,
            adopted: false,
            session: { ...binding().session, producerEpoch: 0 },
          },
        };
      }
      return { producerEpoch: 1, allocationID: 'alloc-a' };
    });
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: null,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: true, producerEpoch: 1 });
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual([
      'precreate',
      'advance-lease',
    ]);
  });

  it('reconciles the committed epoch once after a stale local epoch', async () => {
    let advances = 0;
    const { env } = envWith((url, body) => {
      if (url.endsWith('/advance-lease')) {
        advances += 1;
        if ((body as { expectedEpoch: number }).expectedEpoch === 1) {
          return { status: 409, body: { error: { code: 'epoch_conflict', message: 'moved' } } };
        }
        return { body: { producerEpoch: 5, allocationID: 'alloc-a' } };
      }
      return {
        body: {
          created: false,
          adopted: false,
          session: { ...binding().session, producerEpoch: 4 },
        },
      };
    });
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-2',
        expectedEpoch: 1,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: true, producerEpoch: 5 });
    expect(advances).toBe(2);
  });

  it('reports a refusal instead of advancing a local session', async () => {
    const { env } = envWith(() => ({
      status: 409,
      body: { error: { code: 'session_type_conflict', message: 'not hosted' } },
    }));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 0,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({
      ok: false,
      kind: 'not_hosted',
      code: '409:session_type_conflict',
    });
  });

  it('reports a transient advance failure as unavailable so the caller can retry', async () => {
    const { env } = envWith(() => ({
      status: 503,
      body: { error: { code: 'service_unavailable', message: 'try later' } },
    }));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 2,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({
      ok: false,
      kind: 'unavailable',
      code: '503:service_unavailable',
    });
  });

  it('reports an exhausted tenant budget as a terminal refusal, not a retry', async () => {
    // The persisted epoch is unknown, so the binding read runs precreate. Its refusal is the
    // decision both the alarm and every later upload must stop on.
    const { env, requests } = envWith(url =>
      url.endsWith('/precreate')
        ? {
            status: 413,
            body: {
              error: { code: 'tenant_budget_exceeded', message: 'budget exhausted' },
            },
          }
        : { producerEpoch: 0, allocationID: 'alloc-a' }
    );
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: null,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: false, kind: 'refused', code: 'tenant_budget_exceeded' });
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual(['precreate']);
  });

  it('reports a budget refusal from the create-time recovery as terminal', async () => {
    // The create-time precreate never reached Session Sync; its advance answers session_not_found,
    // and the recovery precreate is refused by the tenant budget.
    const { env, requests } = envWith(url =>
      url.endsWith('/advance-lease')
        ? { status: 404, body: { error: { code: 'session_not_found', message: 'missing' } } }
        : {
            status: 413,
            body: { error: { code: 'tenant_budget_exceeded', message: 'budget exhausted' } },
          }
    );
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 0,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: false, kind: 'refused', code: 'tenant_budget_exceeded' });
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual([
      'advance-lease',
      'precreate',
    ]);
  });

  it('probes for a backfilled row without re-running the refused precreate', async () => {
    const { env, requests } = envWith(() => ({
      status: 404,
      body: { error: { code: 'session_not_found', message: 'missing' } },
    }));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: null,
        recoverMissing: false,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: false, kind: 'not_hosted', code: '404:session_not_found' });
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual(['advance-lease']);
  });

  it('binds a confirmed hosted row during a refusal probe', async () => {
    const { env, requests } = envWith(() => ({ producerEpoch: 1, allocationID: 'alloc-a' }));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: null,
        recoverMissing: false,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: true, producerEpoch: 1 });
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual(['advance-lease']);
  });

  it('reconciles a reported committed epoch without reading the binding', async () => {
    let advances = 0;
    const { env, requests } = envWith((url, body) => {
      if (!url.endsWith('/advance-lease')) {
        throw new Error('The conflict path must not read or create the binding');
      }
      advances += 1;
      if ((body as { expectedEpoch: number }).expectedEpoch === 1) {
        return {
          status: 409,
          body: {
            error: { code: 'epoch_conflict', message: 'moved', details: { epoch: 4 } },
          },
        };
      }
      return { body: { producerEpoch: 5, allocationID: 'alloc-a' } };
    });
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-2',
        expectedEpoch: 1,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: true, producerEpoch: 5 });
    expect(advances).toBe(2);
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual([
      'advance-lease',
      'advance-lease',
    ]);
  });

  it('does not create a row for a refused session when a conflict reports no epoch', async () => {
    const { env, requests } = envWith(() => ({
      status: 409,
      body: { error: { code: 'epoch_conflict', message: 'moved' } },
    }));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 0,
        recoverMissing: false,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: false, kind: 'not_hosted', code: '409:epoch_conflict' });
    expect(requests.map(request => request.url.split('/').at(-1))).toEqual(['advance-lease']);
  });

  it('fails closed when the deployment binds no Session Sync service', async () => {
    await expect(
      advanceHostedLease({}, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 0,
        transitionId: '33333333-3333-5333-8333-333333333333',
      })
    ).resolves.toEqual({ ok: false, kind: 'unavailable', code: 'binding_missing' });
  });
});
