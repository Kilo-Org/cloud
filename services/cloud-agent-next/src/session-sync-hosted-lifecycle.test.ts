import type { MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  advanceHostedLease,
  hostedLeaseTransitionId,
  hostedPrincipal,
  precreateHostedSession,
  updateHostedSessionMetadata,
} from './session-sync-hosted-lifecycle';

afterEach(() => {
  vi.useRealTimers();
});

type LeaseAdvanceOutcome = Awaited<ReturnType<typeof advanceHostedLease>>;
type FaultMode = '429' | '502' | 'timeout' | 'truncated-sse' | 'crash';

/** A real event-loop turn even while fake timers are installed. */
const realSetTimeout = globalThis.setTimeout;

async function flushAsync(): Promise<void> {
  await new Promise<void>(resolve => realSetTimeout(() => resolve(), 0));
}

async function flushUntil(predicate: () => boolean, turns = 100, stepMs = 10): Promise<void> {
  for (let index = 0; index < turns && !predicate(); index += 1) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await flushAsync();
  }
}

type Pumped<T> = { settled: true; value: T } | { settled: false };

/** Lets a promise settle while pumping zero-time fake timers and real event-loop turns. */
async function pumpFakeClock<T>(promise: Promise<T>): Promise<Pumped<T>> {
  let state: Pumped<T> = { settled: false };
  void promise.then(
    value => {
      state = { settled: true, value };
    },
    () => {
      state = { settled: false };
    }
  );
  for (let attempt = 0; attempt < 100 && !state.settled; attempt += 1) {
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
  }
  return state;
}

function seededFaultOrder(seed: number): FaultMode[] {
  const modes: FaultMode[] = ['429', '502', 'timeout', 'truncated-sse', 'crash'];
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  for (let index = modes.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    const current = modes[index];
    const swap = modes[swapIndex];
    if (current === undefined || swap === undefined) continue;
    modes[index] = swap;
    modes[swapIndex] = current;
  }
  return modes;
}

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
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: {
        mintTokens: async (): Promise<MintResult> => ({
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
    env.STS.mintTokens = async () => ({ status: 'unavailable', retryAfterSeconds: 1 });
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
    expect(requests[0]?.body).toMatchObject({
      expectedEpoch: 0,
      transitionId: '33333333-3333-5333-8333-333333333333',
      nextAllocationID: 'alloc-a',
    });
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
    expect(requests[0]?.body).toMatchObject({
      expectedEpoch: 0,
      transitionId: '33333333-3333-5333-8333-333333333333',
      nextAllocationID: 'alloc-a',
    });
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

describe('hosted lease deadline and fault resilience', () => {
  it('shares one deadline across sequential epoch-conflict reconciliation sub-calls', async () => {
    vi.useFakeTimers();
    let stalledSignal: AbortSignal | undefined;
    let releaseStalled: ((response: Response) => void) | undefined;
    const requests: string[] = [];
    try {
      const { env } = envWith(() => ({}));
      env.SESSION_SYNC = {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          requests.push(url);
          if (url.endsWith('/advance-lease')) {
            return Response.json(
              { error: { code: 'epoch_conflict', message: 'moved' } },
              { status: 409 }
            );
          }
          if (url.endsWith('/precreate')) {
            stalledSignal = init?.signal ?? undefined;
            return await new Promise<Response>(resolve => {
              releaseStalled = resolve;
              init?.signal?.addEventListener(
                'abort',
                () =>
                  resolve(
                    Response.json(
                      { error: { code: 'aborted', message: 'aborted' } },
                      { status: 499 }
                    )
                  ),
                { once: true }
              );
            });
          }
          return new Response('unexpected', { status: 500 });
        }) as unknown as typeof fetch,
      } as unknown as Fetcher;

      let settled = false;
      let result: LeaseAdvanceOutcome | undefined;
      const startedAt = Date.now();
      const pending = advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 1,
        transitionId: '00000000-0000-0000-0000-000000000000',
        timeoutMs: 100,
      }).then(value => {
        settled = true;
        result = value;
      });

      await flushUntil(() => requests.length >= 2);
      expect(requests.map(url => url.split('/').at(-1))).toEqual(['advance-lease', 'precreate']);
      expect(stalledSignal).toBeDefined();
      const remainingBeforeDeadline = 100 - (Date.now() - startedAt);
      expect(remainingBeforeDeadline).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(remainingBeforeDeadline - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushAsync();
      const settledAtDeadline = settled;
      if (!settled) {
        releaseStalled?.(
          Response.json({ created: false, adopted: false, session: binding().session })
        );
        await vi.advanceTimersByTimeAsync(0);
        await flushAsync();
      }
      await pending;
      expect(settledAtDeadline).toBe(true);
      expect(result).toEqual({ ok: false, kind: 'unavailable', code: 'timeout' });
      expect(stalledSignal?.aborted).toBe(true);
      expect(requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts in-flight work and cancels its request when the caller signal aborts', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    let release: ((response: Response) => void) | undefined;
    try {
      const { env } = envWith(() => ({}));
      env.SESSION_SYNC = {
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          requestSignal = init?.signal ?? undefined;
          return await new Promise<Response>(resolve => {
            release = resolve;
            init?.signal?.addEventListener(
              'abort',
              () =>
                resolve(
                  Response.json({ error: { code: 'aborted', message: 'aborted' } }, { status: 499 })
                ),
              { once: true }
            );
          });
        }) as unknown as typeof fetch,
      } as unknown as Fetcher;

      const controller = new AbortController();
      let settled = false;
      let result: LeaseAdvanceOutcome | undefined;
      const pending = advanceHostedLease(env, undefined, {
        ...identity,
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: 1,
        transitionId: '00000000-0000-0000-0000-000000000000',
        timeoutMs: 5_000,
        signal: controller.signal,
      }).then(value => {
        settled = true;
        result = value;
      });

      await flushUntil(() => requestSignal !== undefined);
      expect(requestSignal?.aborted).toBe(false);
      controller.abort();
      await flushAsync();
      const settledAfterAbort = settled;
      if (!settled) {
        release?.(Response.json({ producerEpoch: 1, allocationID: 'alloc-a' }));
        await flushAsync();
      }
      await pending;
      expect(settledAfterAbort).toBe(true);
      expect(result).toEqual({ ok: false, kind: 'unavailable', code: 'timeout' });
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates an immediate sub-call rejection instead of reporting a timeout', async () => {
    const { env, requests } = envWith(() => ({}));
    await expect(
      advanceHostedLease(env, undefined, {
        ...identity,
        organizationId: 'not-a-uuid',
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        expectedEpoch: null,
        transitionId: '00000000-0000-0000-0000-000000000000',
        timeoutMs: 5_000,
      })
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  it('bounds a stalled STS token read with the metadata timeout', async () => {
    vi.useFakeTimers();
    try {
      const { env, requests } = envWith(() => ({ session: binding().session }));
      env.STS.mintTokens = () => new Promise<MintResult>(() => {});
      const startedAt = Date.now();
      let settled = false;
      let result: boolean | undefined;
      const pending = updateHostedSessionMetadata(env, undefined, {
        ...identity,
        status: 'idle',
        timeoutMs: 100,
      }).then(value => {
        settled = true;
        result = value;
      });

      await vi.advanceTimersByTimeAsync(99);
      await flushAsync();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushAsync();
      const settledAtDeadline = settled;
      await pending;
      expect(settledAtDeadline).toBe(true);
      expect(result).toBe(false);
      expect(Date.now() - startedAt).toBe(100);
      expect(requests).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives a seeded local stub injecting 429/502/timeout/truncated-SSE/crash and concurrent RPCs', async () => {
    vi.useFakeTimers();
    let nextFault: FaultMode | 'ok' | 'concurrent' = 'ok';
    let releaseStalled: ((response: Response) => void) | undefined;
    const concurrentGate = Promise.withResolvers<void>();
    const requests: Array<{ url: string; signal: AbortSignal | undefined }> = [];
    try {
      const order = seededFaultOrder(0x51edf00d);
      expect(new Set(order)).toEqual(new Set(['429', '502', 'timeout', 'truncated-sse', 'crash']));
      const { env } = envWith(() => ({}));
      env.SESSION_SYNC = {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          requests.push({ url, signal: init?.signal ?? undefined });
          switch (nextFault) {
            case '429':
              return Response.json(
                { error: { code: 'rate_limited', message: 'slow down' } },
                { status: 429 }
              );
            case '502':
              return Response.json(
                { error: { code: 'bad_gateway', message: 'down' } },
                { status: 502 }
              );
            case 'truncated-sse': {
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('data: {"producerEpoch":'));
                  controller.close();
                },
              });
              return new Response(body, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              });
            }
            case 'crash':
              throw new Error('local stub crashed');
            case 'timeout':
              return await new Promise<Response>((resolve, reject) => {
                releaseStalled = resolve;
                const signal = init?.signal;
                if (signal?.aborted) {
                  reject(signal.reason ?? new Error('aborted'));
                  return;
                }
                signal?.addEventListener(
                  'abort',
                  () => reject(signal.reason ?? new Error('aborted')),
                  { once: true }
                );
              });
            case 'concurrent':
              await concurrentGate.promise;
              return Response.json({ producerEpoch: 4, allocationID: 'alloc-a' });
            default:
              return Response.json({ producerEpoch: 2, allocationID: 'alloc-a' });
          }
        }) as unknown as typeof fetch,
      } as unknown as Fetcher;

      const call = () =>
        advanceHostedLease(env, undefined, {
          ...identity,
          allocationID: 'alloc-a',
          wrapperInstanceID: 'wrapper-1',
          expectedEpoch: 1,
          transitionId: '00000000-0000-0000-0000-000000000000',
          timeoutMs: 40,
        });
      const expectedFault = (mode: FaultMode): LeaseAdvanceOutcome => {
        if (mode === '429') {
          return { ok: false, kind: 'unavailable', code: '429:rate_limited' };
        }
        if (mode === '502') {
          return { ok: false, kind: 'unavailable', code: '502:bad_gateway' };
        }
        if (mode === 'truncated-sse') {
          return { ok: false, kind: 'unavailable', code: '200:invalid_response' };
        }
        if (mode === 'crash') {
          return { ok: false, kind: 'unavailable', code: 'transport_error' };
        }
        return { ok: false, kind: 'unavailable', code: 'timeout' };
      };

      for (const mode of order) {
        nextFault = mode;
        const before = requests.length;
        if (mode !== 'timeout') {
          const outcome = await pumpFakeClock(call());
          expect(outcome.settled).toBe(true);
          if (outcome.settled) expect(outcome.value).toEqual(expectedFault(mode));
          expect(requests.length).toBe(before + 1);
          continue;
        }
        let settled = false;
        let result: LeaseAdvanceOutcome | undefined;
        const startedAt = Date.now();
        void call().then(value => {
          settled = true;
          result = value;
        });
        await flushUntil(() => requests.length >= before + 1, 100, 1);
        const remainingBeforeDeadline = 40 - (Date.now() - startedAt);
        expect(remainingBeforeDeadline).toBeGreaterThan(1);
        await vi.advanceTimersByTimeAsync(remainingBeforeDeadline - 1);
        const early = settled;
        await vi.advanceTimersByTimeAsync(1);
        await flushAsync();
        const atDeadline = settled;
        if (!settled) {
          releaseStalled?.(Response.json({ producerEpoch: 1, allocationID: 'alloc-a' }));
          await vi.advanceTimersByTimeAsync(0);
          await flushAsync();
        }
        expect(early).toBe(false);
        expect(atDeadline).toBe(true);
        expect(result).toEqual(expectedFault('timeout'));
        expect(requests.at(-1)?.signal?.aborted).toBe(true);
        releaseStalled = undefined;
      }

      nextFault = 'concurrent';
      const beforeConcurrent = requests.length;
      const concurrent = [call(), call(), call(), call()];
      await flushUntil(() => requests.length >= beforeConcurrent + 4);
      expect(requests.length).toBe(beforeConcurrent + 4);
      concurrentGate.resolve();
      const concurrentOutcome = await pumpFakeClock(Promise.all(concurrent));
      expect(concurrentOutcome.settled).toBe(true);
      if (concurrentOutcome.settled) {
        expect(concurrentOutcome.value).toEqual(
          Array.from({ length: 4 }, () => ({ ok: true, producerEpoch: 4 }))
        );
      }
      const concurrentSignals = requests.slice(beforeConcurrent).map(request => request.signal);
      expect(concurrentSignals.every(signal => signal instanceof AbortSignal)).toBe(true);
      expect(new Set(concurrentSignals).size).toBe(4);

      nextFault = 'ok';
      const beforeRecovery = requests.length;
      const recoveryOutcome = await pumpFakeClock(call());
      expect(recoveryOutcome.settled).toBe(true);
      if (recoveryOutcome.settled) {
        expect(recoveryOutcome.value).toEqual({ ok: true, producerEpoch: 2 });
      }
      expect(requests.length).toBe(beforeRecovery + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
