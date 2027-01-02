import { createExecutionContext, env, reset, runInDurableObject } from 'cloudflare:test';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeHandleIssueSchema,
  RuntimeHandleVerifySchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_PATH,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_PATH,
} from '@kilocode/uts-contracts';
import { sessionDoName } from '../../src/session-identity.js';
import { SessionSyncAuthorization } from '../../src/session-sync-authorization.js';
import { SESSION_SYNC_LEASE_KEY } from '../../src/session-sync-hosted-lease.js';
import { hostedLeaseTransitionId } from '../../src/session-sync-hosted-lifecycle.js';
import type * as LocalCredentialTransport from '../../src/uts-local-credentials.js';
import { createTestStsDouble } from './helpers/session-sync-double.js';
import { waitFor } from './wait-for.js';
import {
  USER_ID,
  ORG_ID,
  WORKER_URL,
  sessions,
  newSessionId,
  kiloSessionId,
  metadata,
  sealedRuntimeAuthorization,
  createSharedScope,
  currentFence,
} from './helpers/control-plane-scope-handle-test-helpers.js';

const { issueFaults } = vi.hoisted(() => ({
  issueFaults: new Map<string, { status: 'denied' | 'unavailable'; attempts: number }>(),
}));

vi.mock('../../src/uts-local-credentials.js', async importOriginal => {
  const real = await importOriginal<typeof LocalCredentialTransport>();
  const grants = new Map<string, { grantId: string; expiresAt: number }>();
  const requestUtsLocalCredential: typeof real.requestUtsLocalCredential = async (
    _env,
    path,
    _scope,
    body,
    _ctx,
    method
  ) => {
    if (path === UTS_RUNTIME_HANDLE_PATH) {
      const { binding } = RuntimeHandleIssueSchema.parse(body);
      const fault = issueFaults.get(binding.sessionId);
      if (fault && ++fault.attempts === 1) return { status: fault.status };
      const claims = {
        ...binding,
        aud: UTS_RUNTIME_HANDLE_AUDIENCE,
        userId: USER_ID,
        orgId: ORG_ID,
      };
      const header = Buffer.from(
        JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
      ).toString('base64url');
      const credential = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
      return { status: 'ok', body: { credential } };
    }
    if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
      const { credential } = RuntimeHandleVerifySchema.parse(body);
      return { status: 'ok', body: jwt.decode(credential) };
    }
    if (path === UTS_SANDBOX_GRANT_PATH) {
      if (method === 'DELETE') return { status: 'ok', body: {} };
      // The grant is keyed by session so a re-issue keeps its id and expiry: a rotated handle
      // preserves the canonical grant expiry.
      const rawSessionId = (body as { session_id?: unknown }).session_id;
      const key = typeof rawSessionId === 'string' ? rawSessionId : 'scope';
      let grant = grants.get(key);
      if (grant === undefined) {
        grant = {
          grantId: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 7_200,
        };
        grants.set(key, grant);
      }
      return { status: 'ok', body: { grant_id: grant.grantId, expires_at: grant.expiresAt } };
    }
    if (path === UTS_SANDBOX_TOKEN_PATH) {
      const { scope } = body as { scope?: string };
      return {
        status: 'ok',
        body: {
          access_token: 'synthetic-sandbox-grant-token',
          token_type: 'Bearer',
          expires_in: 600,
          audience: 'kilo-gateway',
          scope,
        },
      };
    }
    throw new Error('Unexpected fixture credential route');
  };
  return { ...real, requestUtsLocalCredential };
});

afterEach(async () => {
  await reset();
});

describe('wiped handle owner scope fallback', () => {
  it('still binds a surviving sibling to its own verified producer lease', async () => {
    const scope = await createSharedScope(2);
    const [creator, sibling] = scope.members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    const fence = await currentFence(scope.sandbox);
    await runInDurableObject(sibling.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: fence.wrapperInstanceId,
        producerEpoch: 4,
        incarnationSeq: 3,
      });
    });

    // The handle owner chat is deleted and wiped: no metadata, only its scope locator and the
    // accepted handle remain.
    await expect(creator.stub.deleteSession()).resolves.toBe('deleted');

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: sibling.kiloId,
      })
    ).resolves.toMatchObject({
      userID: USER_ID,
      allocationID: fence.allocationId,
      producerEpoch: 4,
    });
  });

  it('denies a surviving sibling whose own lease is from another incarnation', async () => {
    const scope = await createSharedScope(2);
    const [creator, sibling] = scope.members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    const fence = await currentFence(scope.sandbox);
    await runInDurableObject(sibling.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_from_another_incarnation',
        producerEpoch: 4,
        incarnationSeq: 3,
      });
    });
    await expect(creator.stub.deleteSession()).resolves.toBe('deleted');

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: sibling.kiloId,
      })
    ).resolves.toBeNull();
  });
});

describe('skipped restart lease bind recovery', () => {
  it('resolves a stale cached pair through the sandbox and attaches the live epoch', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    // The restart's hello bind was skipped or failed, so the Session DO still caches the wrapper
    // that ran before the restart.
    await runInDurableObject(creator.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_before_restart',
        producerEpoch: 1,
        incarnationSeq: 1,
      });
    });
    // The Sandbox DO knows the live incarnation; its bind commits epoch 5 for it.
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockResolvedValue({
        kind: 'bound',
        allocationID: fence.allocationId,
        wrapperInstanceID: fence.wrapperInstanceId,
        producerEpoch: 5,
      });
    });

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: creator.kiloId,
      })
    ).resolves.toMatchObject({
      userID: USER_ID,
      allocationID: fence.allocationId,
      producerEpoch: 5,
    });
  });

  it('denies an upload whose verified pair the sandbox has already replaced', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    await runInDurableObject(creator.stub, (_instance, state) => {
      state.storage.kv.put(SESSION_SYNC_LEASE_KEY, {
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_before_restart',
        producerEpoch: 1,
        incarnationSeq: 1,
      });
    });
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockResolvedValue({
        kind: 'bound',
        allocationID: fence.allocationId,
        wrapperInstanceID: 'wrapper_after_restart',
        producerEpoch: 5,
      });
    });

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: creator.kiloId,
      })
    ).resolves.toBeNull();
  });
});

describe('explicit Session Sync upload intent', () => {
  it('reads and binds a lease only for the Session Sync upload intent', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    const bind = vi.fn().mockResolvedValue({
      kind: 'bound',
      allocationID: fence.allocationId,
      wrapperInstanceID: fence.wrapperInstanceId,
      producerEpoch: 3,
    });
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockImplementation(bind);
    });

    // Legacy Session Ingest and root export grants never present a Session Sync upload intent.
    const legacy = await creator.stub.resolveRuntimeCredentialProxyGrant(
      creator.handle,
      scope.origin,
      'ingest-binding',
      false
    );
    expect(legacy).not.toBeNull();
    expect(legacy).not.toHaveProperty('hostedProducer');
    expect(bind).not.toHaveBeenCalled();

    const upload = await creator.stub.resolveRuntimeCredentialProxyGrant(
      creator.handle,
      scope.origin,
      'ingest-binding',
      false,
      creator.kiloId,
      'session-sync'
    );
    expect(upload).toMatchObject({
      hostedProducer: { allocationID: fence.allocationId, producerEpoch: 3 },
    });
    expect(bind).toHaveBeenCalledOnce();
  });
});

describe('identity exchange and named upload intent', () => {
  it('keeps identity exchange independent of the lease and binds only a named upload', async () => {
    const scope = await createSharedScope(1);
    const [creator] = scope.members;
    if (!creator) throw new Error('Expected one scope member');
    const fence = await currentFence(scope.sandbox);
    const bind = vi.fn().mockResolvedValue({
      kind: 'bound',
      allocationID: fence.allocationId,
      wrapperInstanceID: fence.wrapperInstanceId,
      producerEpoch: 2,
    });
    await runInDurableObject(scope.sandbox, instance => {
      vi.spyOn(
        Object.getPrototypeOf(instance),
        'ensureSessionSyncLeaseForSession'
      ).mockImplementation(bind);
    });

    const service = new SessionSyncAuthorization(createExecutionContext(), env as never);

    // An identity exchange names no transcript. It must succeed without asking the sandbox for
    // a lease, even when that dependency is unavailable.
    await expect(
      service.authorizeUpload({ handle: creator.handle, originProof: scope.origin })
    ).resolves.toMatchObject({ userID: USER_ID });
    expect(bind).not.toHaveBeenCalled();

    // A named upload asks the sandbox and carries the committed producer.
    await expect(
      service.authorizeUpload({
        handle: creator.handle,
        originProof: scope.origin,
        sessionID: creator.kiloId,
      })
    ).resolves.toMatchObject({
      userID: USER_ID,
      allocationID: fence.allocationId,
      producerEpoch: 2,
    });
    expect(bind).toHaveBeenCalledOnce();
  });
});

describe('hosted precreate recovery', () => {
  it('recovers a failed sibling precreate on a settled registration replay', async () => {
    const scope = await createSharedScope(1);
    const siblingId = newSessionId();
    const siblingKiloId = kiloSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, siblingId));
    const precreateCalls: unknown[] = [];
    const auth = await sealedRuntimeAuthorization(siblingId);
    const input = {
      metadata: metadata({
        sessionId: siblingId,
        kiloSessionIdValue: siblingKiloId,
        sandboxId: scope.sandboxId,
        kiloToken: auth.token,
        worktreeId: scope.worktreeId,
      }),
      runtimeAuthorizationSeal: auth.seal,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };

    const first = await runInDurableObject(stub, async (instance, state) => {
      instance.env.WORKER_URL = WORKER_URL;
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async (
        _env: unknown,
        _ctx: unknown,
        request: unknown
      ) => {
        precreateCalls.push(request);
        return 'failed';
      };
      const registered = await instance.registerSessionFromMetadata(input);
      // The alarm is the public recovery path. The first pass keeps the pending flag.
      state.storage.kv.put('hosted_precreate_retry_at', 0);
      await instance.alarm();
      return {
        registered,
        pending: state.storage.kv.get('hosted_precreate_pending'),
      };
    });
    expect(first.registered).toEqual({ success: true });
    expect(first.pending).toBe(true);

    // The settled sibling replay runs through the shared registration step, which retries the
    // precreate with the same identity; no separate sibling handler is involved.
    const replay = await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async (
        _env: unknown,
        _ctx: unknown,
        request: unknown
      ) => {
        precreateCalls.push(request);
        return 'created';
      };
      const registered = await instance.registerSessionFromMetadata(input);
      state.storage.kv.put('hosted_precreate_retry_at', 0);
      await instance.alarm();
      return {
        registered,
        pending: state.storage.kv.get('hosted_precreate_pending'),
      };
    });
    expect(replay.registered).toEqual({ success: true });
    expect(replay.pending).toBeUndefined();
    expect(precreateCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of precreateCalls) {
      expect(call).toMatchObject({
        kiloSessionId: siblingKiloId,
        cloudAgentSessionId: siblingId,
        userId: USER_ID,
        organizationId: ORG_ID,
      });
    }
  });

  async function hostedRootFixture() {
    const scope = await createSharedScope(1);
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const auth = await sealedRuntimeAuthorization(sessionId);
    const input = {
      metadata: metadata({
        sessionId,
        kiloSessionIdValue: kiloId,
        sandboxId: scope.sandboxId,
        kiloToken: auth.token,
        worktreeId: scope.worktreeId,
      }),
      runtimeAuthorizationSeal: auth.seal,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    return { kiloId, stub, input };
  }

  it('stops after one budget refusal, then probes without precreate and binds a backfilled row', async () => {
    const { kiloId, stub, input } = await hostedRootFixture();
    const calls: string[] = [];
    const advanceBodies: unknown[] = [];
    const expectedTransitionId = await hostedLeaseTransitionId('alloc-a', 'wrapper-1');
    let hostedRow: { producerEpoch: number } | null = null;

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      instance.env.WORKER_URL = WORKER_URL;
      instance.env.SESSION_SYNC = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          calls.push(url.pathname);
          if (url.pathname.endsWith('/precreate')) {
            return Response.json(
              {
                error: {
                  code: 'tenant_budget_exceeded',
                  message: 'The tenant storage budget is exhausted',
                },
              },
              { status: 413 }
            );
          }
          if (url.pathname.endsWith('/advance-lease')) {
            const body = (await request.json()) as {
              expectedEpoch?: number;
            };
            advanceBodies.push(body);
            if (hostedRow === null)
              return Response.json(
                { error: { code: 'session_not_found', message: 'missing' } },
                { status: 404 }
              );
            // Model Session Sync's compare-and-set: the row is created at epoch 0, so the probe
            // commits epoch 1 only when it names exactly the stored epoch.
            if (body.expectedEpoch !== hostedRow.producerEpoch)
              return Response.json(
                { error: { code: 'epoch_conflict', message: 'moved' } },
                { status: 409 }
              );
            hostedRow = { producerEpoch: hostedRow.producerEpoch + 1 };
            return Response.json({
              producerEpoch: hostedRow.producerEpoch,
              allocationID: 'alloc-a',
            });
          }
          return new Response('route not modeled', { status: 501 });
        },
      } as unknown as Fetcher;
      instance.env.STS = createTestStsDouble();

      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
      const registered = await instance.registerSessionFromMetadata(input);
      const beforeRefusal = (await instance.getSessionMetadataSummary()).hostedStorageLimit;
      state.storage.kv.put('hosted_precreate_retry_at', 0);
      await instance.alarm();
      const afterRefusal = {
        registered,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
        precreates: calls.filter(path => path.endsWith('/precreate')).length,
        summary: (await instance.getSessionMetadataSummary()).hostedStorageLimit,
      };

      // The upload path probes an absent row and omits the producer; it never re-runs precreate.
      const first = await instance.ensureHostedLease({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        incarnationSeq: 1,
      });
      const afterProbe = {
        first,
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
        precreates: calls.filter(path => path.endsWith('/precreate')).length,
      };

      // A backfill creates the hosted row at epoch 0: the next upload binds it without another
      // precreate.
      hostedRow = { producerEpoch: 0 };
      const second = await instance.ensureHostedLease({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        incarnationSeq: 1,
      });
      const read = await instance.readHostedProducer({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
      });
      return {
        beforeRefusal,
        afterRefusal,
        afterProbe,
        second,
        read,
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
        summary: (await instance.getSessionMetadataSummary()).hostedStorageLimit,
        precreates: calls.filter(path => path.endsWith('/precreate')).length,
      };
    });

    expect(outcome.beforeRefusal).toBe(false);
    expect(outcome.afterRefusal.registered).toEqual({ success: true });
    expect(outcome.afterRefusal.pending).toBeUndefined();
    expect(outcome.afterRefusal.refusal).toBe('tenant_budget_exceeded');
    expect(outcome.afterRefusal.precreates).toBe(1);
    expect(outcome.afterRefusal.summary).toBe(true);
    expect(calls[0]).toContain(`/internal/sessions/${kiloId}/precreate`);
    expect(outcome.afterProbe.first).toEqual({ kind: 'not_hosted' });
    expect(outcome.afterProbe.refusal).toBe('tenant_budget_exceeded');
    expect(outcome.afterProbe.precreates).toBe(1);
    expect(outcome.second).toEqual({ kind: 'bound', producerEpoch: 1 });
    expect(outcome.read).toEqual({ kind: 'bound', producerEpoch: 1 });
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.summary).toBe(false);
    expect(outcome.precreates).toBe(1);
    expect(advanceBodies).toHaveLength(2);
    for (const body of advanceBodies) {
      expect(body).toMatchObject({
        expectedEpoch: 0,
        transitionId: expectedTransitionId,
      });
    }
  });

  it('makes one attempt when a lease bind overlaps the registration precreate', async () => {
    const { stub, input } = await hostedRootFixture();
    let releasePrecreate!: () => void;
    const heldPrecreate = new Promise<void>(resolve => {
      releasePrecreate = resolve;
    });
    let signalPrecreate!: () => void;
    const precreateStarted = new Promise<void>(resolve => {
      signalPrecreate = resolve;
    });
    let precreates = 0;

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      instance.env.WORKER_URL = WORKER_URL;
      instance.env.SESSION_SYNC = {
        fetch: async (request: RequestInfo | URL) => {
          const url = new URL(request instanceof Request ? request.url : String(request));
          if (url.pathname.endsWith('/precreate')) {
            precreates += 1;
            signalPrecreate();
            await heldPrecreate;
            return Response.json(
              {
                error: {
                  code: 'tenant_budget_exceeded',
                  message: 'The tenant storage budget is exhausted',
                },
              },
              { status: 413 }
            );
          }
          if (url.pathname.endsWith('/advance-lease')) {
            return Response.json(
              { error: { code: 'session_not_found', message: 'missing' } },
              { status: 404 }
            );
          }
          return new Response('route not modeled', { status: 501 });
        },
      } as unknown as Fetcher;
      instance.env.STS = createTestStsDouble();

      state.storage.kv.put('hosted_precreate_retry_at', 0);
      const registered = await instance.registerSessionFromMetadata(input);
      await precreateStarted;
      // The bind first announces a precreate recovery and then queues behind the in-flight
      // creation. Signal on the second serialized call, which is the bind itself, so the release
      // below cannot race the queue.
      let signalBindQueued!: () => void;
      const bindQueued = new Promise<void>(resolve => {
        signalBindQueued = resolve;
      });
      const creationHost = instance as unknown as {
        runHostedCreation: (work: () => Promise<unknown>) => Promise<unknown>;
      };
      const runHostedCreation = creationHost.runHostedCreation.bind(instance);
      let creationCalls = 0;
      creationHost.runHostedCreation = work => {
        creationCalls += 1;
        if (creationCalls === 2) signalBindQueued();
        return runHostedCreation(work);
      };
      // The sandbox hello starts a bind while the registration's precreate is still in flight.
      const binding = instance.ensureHostedLease({
        allocationID: 'alloc-a',
        wrapperInstanceID: 'wrapper-1',
        incarnationSeq: 1,
      });
      const settledBinding = binding.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error })
      );
      await bindQueued;
      releasePrecreate();
      const settled = await settledBinding;
      if (!settled.ok) throw settled.error;
      const bind = settled.value;
      return {
        registered,
        bind,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        refusal: state.storage.kv.get('session_sync_hosted_refusal'),
      };
    });

    expect(outcome.registered).toEqual({ success: true });
    expect(outcome.bind).toEqual({ kind: 'not_hosted' });
    expect(outcome.pending).toBeUndefined();
    expect(outcome.refusal).toBe('tenant_budget_exceeded');
    expect(precreates).toBe(1);
  });

  it('keeps the 5s recovery deadline on registration and clears every key after precreate succeeds', async () => {
    const { stub, input } = await hostedRootFixture();
    const { promise: heldPrecreate, resolve: releasePrecreate } = Promise.withResolvers<void>();
    const { promise: precreateStarted, resolve: signalPrecreate } = Promise.withResolvers<void>();

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        signalPrecreate();
        await heldPrecreate;
        return 'created';
      };
      const before = Date.now();
      const registered = await instance.registerSessionFromMetadata(input);
      await precreateStarted;
      const inFlight = {
        alarmAt: await state.storage.getAlarm(),
        recoveryAt: state.storage.kv.get<number>('hosted_precreate_recovery_at'),
        pending: state.storage.kv.get('hosted_precreate_pending'),
        retryAt: state.storage.kv.get('hosted_precreate_retry_at'),
      };
      releasePrecreate();
      await waitFor(() => expect(state.storage.kv.get('hosted_precreate_pending')).toBeUndefined());
      return {
        registered,
        before,
        inFlight,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        retryAt: state.storage.kv.get('hosted_precreate_retry_at'),
        recoveryAt: state.storage.kv.get('hosted_precreate_recovery_at'),
      };
    });

    expect(outcome.registered).toEqual({ success: true });
    expect(outcome.inFlight.pending).toBe(true);
    expect(outcome.inFlight.retryAt).toBeUndefined();
    expect(outcome.inFlight.recoveryAt).toBeGreaterThanOrEqual(outcome.before + 4_500);
    expect(outcome.inFlight.alarmAt).toBe(outcome.inFlight.recoveryAt);
    expect(outcome.pending).toBeUndefined();
    expect(outcome.retryAt).toBeUndefined();
    expect(outcome.recoveryAt).toBeUndefined();
  });

  it('does not stall an early alarm behind a held precreate and runs once the recovery deadline is due', async () => {
    const { stub, input } = await hostedRootFixture();
    const { promise: heldPrecreate, resolve: releasePrecreate } = Promise.withResolvers<void>();
    const { promise: precreateStarted, resolve: signalPrecreate } = Promise.withResolvers<void>();

    const early = await runInDurableObject(stub, async (instance, state) => {
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        signalPrecreate();
        await heldPrecreate;
        return 'created';
      };
      const registered = await instance.registerSessionFromMetadata(input);
      await precreateStarted;
      const recoveryAt = state.storage.kv.get<number>('hosted_precreate_recovery_at');
      // Resolves while the eager attempt is still held: the alarm must not queue behind it.
      await instance.alarm();
      const alarmAt = await state.storage.getAlarm();
      releasePrecreate();
      await waitFor(() => expect(state.storage.kv.get('hosted_precreate_pending')).toBeUndefined());
      return { registered, alarmAt, recoveryAt };
    });

    expect(early.registered).toEqual({ success: true });
    expect(early.alarmAt).toBe(early.recoveryAt);

    const { stub: dueStub, input: dueInput } = await hostedRootFixture();
    const due = await runInDurableObject(dueStub, async (instance, state) => {
      const calls: string[] = [];
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        calls.push('precreate');
        return 'created';
      };
      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
      const registered = await instance.registerSessionFromMetadata(dueInput);
      const pendingAfterRegistration = state.storage.kv.get('hosted_precreate_pending');
      state.storage.kv.delete('hosted_precreate_retry_at');
      state.storage.kv.put('hosted_precreate_recovery_at', Date.now() - 1);
      await instance.alarm();
      return {
        registered,
        pendingAfterRegistration,
        calls,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        recoveryAt: state.storage.kv.get('hosted_precreate_recovery_at'),
      };
    });

    expect(due.registered).toEqual({ success: true });
    expect(due.pendingAfterRegistration).toBe(true);
    expect(due.calls).toEqual(['precreate']);
    expect(due.pending).toBeUndefined();
    expect(due.recoveryAt).toBeUndefined();
  });

  it('recovers a legacy pending registration with no recovery deadline', async () => {
    const { stub, input } = await hostedRootFixture();
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const calls: string[] = [];
      (instance as unknown as { hostedPrecreate: unknown }).hostedPrecreate = async () => {
        calls.push('precreate');
        return 'created';
      };
      state.storage.kv.put('hosted_precreate_retry_at', Date.now() + 3_600_000);
      const registered = await instance.registerSessionFromMetadata(input);
      // A pre-deploy pending row carries neither a retry nor a recovery deadline.
      state.storage.kv.delete('hosted_precreate_retry_at');
      state.storage.kv.delete('hosted_precreate_recovery_at');
      await instance.alarm();
      return {
        registered,
        calls,
        pending: state.storage.kv.get('hosted_precreate_pending'),
        recoveryAt: state.storage.kv.get('hosted_precreate_recovery_at'),
      };
    });

    expect(outcome.registered).toEqual({ success: true });
    expect(outcome.calls).toEqual(['precreate']);
    expect(outcome.pending).toBeUndefined();
    expect(outcome.recoveryAt).toBeUndefined();
  });
});
