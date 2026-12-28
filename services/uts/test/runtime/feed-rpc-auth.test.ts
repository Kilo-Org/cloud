import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import {
  FEED_DEPLOYMENTS,
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  UTS_FEED_CALL_DEADLINE_HEADROOM_MS,
  UTS_FEED_CALL_DEADLINE_MARGIN_MS,
  UTS_FEED_HEAD_BACKFILL_WAIT_MS,
  UTS_FEED_HEAD_TIMEOUT_MS,
  UTS_FEED_OBJECT_TIMEOUT_MS,
  UTS_RPC_AUTH_BUCKET_MS,
  mintFeedRpcProof,
  type FeedRpcOperation,
} from '@kilocode/uts-contracts';
import type { BundleBinding } from '@kilocode/secrets-client';
import { MIN_STUB_RETRY_TIMEOUT_MS } from '@kilocode/worker-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KEYS_READ_TIMEOUT_MS,
  doRpcSecretSource,
  invalidateDoRpcAuthCache,
} from '../../src/dos/rpc-auth';
import type { Env } from '../../src/env';
import { FEED_RPC_ADMISSION_POLICY_REVISION, planFeedRpcAdmission } from '../../src/feed-rpc-auth';
import {
  FEED_DO_RPC_MINT_TIMEOUT_MS,
  FEED_HEAD_MIN_OBJECT_CALL_RESERVE_MS,
  FEED_HEAD_OBJECT_CALL_DEADLINE_MS,
  FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS,
  FEED_HEAD_TOTAL_CALL_DEADLINE_MS,
  FEED_OBJECT_CALL_DEADLINE_MS,
  FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS,
  FeedReads,
  feedCall,
  invalidateFeedReadsAuthCaches,
} from '../../src/feed/reads';
import { SignerKeys } from '../../src/signer-keys';
import { WidgetGrantReads } from '../../src/widget-grants';
import { config, env } from './test-env';
import type * as FeedRpcAuthModule from '../../src/feed-rpc-auth';
import type * as RpcAuthModule from '../../src/dos/rpc-auth';

const authCalls = vi.hoisted(() => ({ admit: 0, mint: 0 }));
const mintOptions = vi.hoisted(() => ({
  calls: [] as Array<{ nowMs?: number; bundleTimeoutMs?: number } | undefined>,
}));
const authGate = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  admitGate: null as Promise<void> | null,
  mintGate: null as Promise<void> | null,
  onEnter: null as (() => void) | null,
  onMintDone: null as (() => void) | null,
}));

vi.mock('../../src/feed-rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof FeedRpcAuthModule>();
  return {
    ...actual,
    admitFeedRpcCaller: (async (...args: Parameters<typeof actual.admitFeedRpcCaller>) => {
      authCalls.admit += 1;
      authGate.onEnter?.();
      if (authGate.gate !== null) await authGate.gate;
      if (authGate.admitGate !== null) await authGate.admitGate;
      return await actual.admitFeedRpcCaller(...args);
    }) as typeof actual.admitFeedRpcCaller,
  };
});

vi.mock('../../src/dos/rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof RpcAuthModule>();
  return {
    ...actual,
    mintDoRpcAuth: (async (...args: Parameters<typeof actual.mintDoRpcAuth>) => {
      authCalls.mint += 1;
      authGate.onEnter?.();
      if (authGate.gate !== null) await authGate.gate;
      if (authGate.mintGate !== null) await authGate.mintGate;
      mintOptions.calls.push(args[4]);
      const minted = await actual.mintDoRpcAuth(...args);
      authGate.onMintDone?.();
      return minted;
    }) as typeof actual.mintDoRpcAuth,
  };
});

const CURRENT = '0123456789abcdef0123456789abcdef';
const PREVIOUS = 'fedcba9876543210fedcba9876543210';
const CALLER = 'uts-feed-local';
const BUCKET_MS = UTS_RPC_AUTH_BUCKET_MS;
// Freeze near real time so the Durable Object keys and alarms stay near wall time.
const NOW = Date.now();
const signerKeys = { entrypoint: 'SignerKeys', method: 'jwks' } as const;
const head = { entrypoint: 'FeedReads', method: 'head' } as const;
const list = { entrypoint: 'FeedReads', method: 'list' } as const;
const widget = { entrypoint: 'WidgetGrantReads', method: 'status' } as const;
const hash = 'A'.repeat(43);

const rpcCases = [
  {
    operation: signerKeys,
    admittedStatus: 'answered',
    call: (ctx, bindings, auth) => new SignerKeys(ctx, bindings).signerKeys({ feeds: true }, auth),
  },
  {
    operation: head,
    admittedStatus: 'misconfigured',
    call: (ctx, bindings, auth) => new FeedReads(ctx, bindings).head(5, undefined, auth),
  },
  {
    operation: list,
    admittedStatus: 'not_found',
    call: (ctx, bindings, auth) => new FeedReads(ctx, bindings).list(0, hash, auth),
  },
  {
    operation: widget,
    admittedStatus: 'misconfigured',
    call: (ctx, bindings, auth) => new WidgetGrantReads(ctx, bindings).status([], undefined, auth),
  },
] satisfies Array<{
  operation: FeedRpcOperation;
  admittedStatus: string;
  call: (ctx: ExecutionContext, bindings: Env, auth?: unknown) => Promise<unknown>;
}>;

function proof(operation: FeedRpcOperation, key = CURRENT, nowMs?: number) {
  return mintFeedRpcProof(
    key,
    { ...operation, environment: config.environment, caller: CALLER },
    nowMs
  );
}

const callerContext = (caller = CALLER) =>
  Object.assign(createExecutionContext(), { props: { caller } });
const configuredEnv = { ...env, UTS_FEED_RPC_HMAC_KEY: CURRENT };

const resetAuthState = () => {
  invalidateFeedReadsAuthCaches();
  invalidateDoRpcAuthCache();
  authCalls.admit = 0;
  authCalls.mint = 0;
  mintOptions.calls.length = 0;
  authGate.gate = null;
  authGate.admitGate = null;
  authGate.mintGate = null;
  authGate.onEnter = null;
  authGate.onMintDone = null;
};

beforeEach(resetAuthState);

afterEach(() => {
  vi.restoreAllMocks();
  resetAuthState();
});

describe('UTS feed RPC caller admission', () => {
  const listCall = (
    ctx: ExecutionContext,
    options: {
      bindings?: Env;
      feed?: unknown;
      feedAuth?: unknown;
      caller?: string;
      call?: () => Promise<unknown>;
    } = {}
  ) =>
    feedCall(
      options.bindings ?? configuredEnv,
      config,
      ctx,
      { caller: options.caller ?? CALLER },
      options.feed ?? 0,
      FeedReadsListSchema,
      'uts.feed_reads.list',
      'list',
      options.call ?? ((async () => ({ status: 'not_found' as const })) as never),
      options.feedAuth
    );

  it('reuses cached proof admission and DO tokens, and clears both on explicit invalidation', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const ctx = createExecutionContext();
    const presented = await proof(list, CURRENT, NOW);
    expect(await listCall(ctx, { feedAuth: presented })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 1, mint: 1 });
    expect(await listCall(ctx, { feedAuth: presented })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 1, mint: 1 });
    invalidateFeedReadsAuthCaches();
    expect(await listCall(ctx, { feedAuth: presented })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 2, mint: 2 });
    await waitOnExecutionContext(ctx);
  });

  it('expires cached feed admissions and DO tokens at the 30-second bucket boundary', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const ctx = createExecutionContext();
    const firstProof = await proof(list, CURRENT, NOW);
    expect(await listCall(ctx, { feedAuth: firstProof })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 1, mint: 1 });
    expect(await listCall(ctx, { feedAuth: firstProof })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 1, mint: 1 });

    // The same proof stays inside the ±1 bucket tolerance, so only cache expiry forces rework.
    now.mockReturnValue(NOW + BUCKET_MS);
    expect(await listCall(ctx, { feedAuth: firstProof })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 2, mint: 2 });
    await waitOnExecutionContext(ctx);
  });

  it('keys cached admissions by proof and key set, and DO tokens by secret source', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const ctx = createExecutionContext();
    const rotating = { ...configuredEnv, UTS_FEED_RPC_HMAC_KEY_PREVIOUS: PREVIOUS };
    const currentProof = await proof(list, CURRENT, NOW);
    expect(await listCall(ctx, { bindings: rotating, feedAuth: currentProof })).toEqual({
      status: 'not_found',
    });
    expect(authCalls).toEqual({ admit: 1, mint: 1 });

    // A different proof is a new admission, while the DO token is still keyed by target and
    // secret source, so it is reused.
    const previousProof = await proof(list, PREVIOUS, NOW);
    expect(await listCall(ctx, { bindings: rotating, feedAuth: previousProof })).toEqual({
      status: 'not_found',
    });
    expect(authCalls).toEqual({ admit: 2, mint: 1 });

    // Changing the DO RPC secret source (local bundle to direct Worker secret) re-mints.
    const direct = { ...rotating, UTS_DO_RPC_HMAC_KEY: CURRENT };
    expect(await listCall(ctx, { bindings: direct, feedAuth: previousProof })).toEqual({
      status: 'not_found',
    });
    expect(authCalls).toEqual({ admit: 2, mint: 2 });

    // Rotating the active feed key set invalidates the cached admission, not the DO token.
    const rotated = { ...configuredEnv, UTS_FEED_RPC_HMAC_KEY: PREVIOUS };
    expect(await listCall(ctx, { bindings: rotated, feedAuth: previousProof })).toEqual({
      status: 'not_found',
    });
    expect(authCalls).toEqual({ admit: 3, mint: 2 });
    await waitOnExecutionContext(ctx);
  });

  it('never serves a cached admission once configured keys become malformed', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = createExecutionContext();
    const presented = await proof(list, CURRENT, NOW);
    expect(await listCall(ctx, { feedAuth: presented })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 1, mint: 1 });

    const malformed = { ...configuredEnv, UTS_FEED_RPC_HMAC_KEY_PREVIOUS: 'short' };
    expect(await listCall(ctx, { bindings: malformed, feedAuth: presented })).toEqual({
      status: 'unavailable',
    });
    expect(authCalls).toEqual({ admit: 2, mint: 1 });
    await waitOnExecutionContext(ctx);
  });

  it('shares one admission plan for cache inputs, speculative minting and fail-closed keys', () => {
    const operation: FeedRpcOperation = { entrypoint: 'FeedReads', method: 'list' };
    const planned = planFeedRpcAdmission(
      configuredEnv,
      config,
      { caller: CALLER },
      operation,
      'presented-proof'
    );
    expect(planned).toMatchObject({
      status: 'verify_proof',
      outcome: null,
      speculativeMint: true,
    });
    if (planned.status !== 'verify_proof') throw new Error('expected a proof verification plan');
    expect(planned.cacheKeyParts).toEqual([
      config.environment,
      CALLER,
      'FeedReads',
      'list',
      FEED_RPC_ADMISSION_POLICY_REVISION,
      CURRENT,
      'presented-proof',
    ]);

    expect(
      planFeedRpcAdmission(configuredEnv, config, { caller: 'other' }, operation, 'proof')
    ).toMatchObject({
      status: 'caller_refused',
      caller: 'other',
      outcome: 'refused',
      cacheKeyParts: null,
      speculativeMint: false,
    });
    expect(
      planFeedRpcAdmission(configuredEnv, config, { caller: CALLER }, operation, undefined)
    ).toMatchObject({
      status: 'proof_missing',
      outcome: 'refused',
      cacheKeyParts: null,
      speculativeMint: false,
    });
    expect(
      planFeedRpcAdmission(
        { ...configuredEnv, UTS_FEED_RPC_HMAC_KEY_PREVIOUS: 'short' },
        config,
        { caller: CALLER },
        operation,
        'proof'
      )
    ).toMatchObject({
      status: 'misconfigured',
      outcome: 'unavailable',
      cacheKeyParts: null,
      speculativeMint: false,
    });
    expect(
      planFeedRpcAdmission(
        { ...env, UTS_FEED_RPC_HMAC_KEY: undefined },
        config,
        { caller: CALLER },
        operation,
        undefined
      )
    ).toMatchObject({
      status: 'absent_admitted',
      outcome: 'admitted',
      cacheKeyParts: null,
      speculativeMint: true,
    });
    expect(
      planFeedRpcAdmission(
        { ...env, UTS_FEED_RPC_HMAC_KEY: undefined },
        { environment: 'production' },
        { caller: FEED_DEPLOYMENTS.production },
        operation,
        'proof'
      )
    ).toMatchObject({
      status: 'absent_unavailable',
      outcome: 'unavailable',
      cacheKeyParts: null,
      speculativeMint: false,
    });
  });

  it('derives the DO token cache identity from the verifier secret-source resolver', () => {
    const stsA = {} as BundleBinding;
    const stsB = {} as BundleBinding;
    const direct = doRpcSecretSource({ UTS_DO_RPC_HMAC_KEY: CURRENT, STS: stsA });
    expect(direct).toBe(doRpcSecretSource({ UTS_DO_RPC_HMAC_KEY: CURRENT, STS: stsA }));
    expect(direct).not.toBe(
      doRpcSecretSource({
        UTS_DO_RPC_HMAC_KEY: CURRENT,
        UTS_DO_RPC_HMAC_KEY_PREVIOUS: PREVIOUS,
        STS: stsA,
      })
    );
    expect(direct).not.toBe(doRpcSecretSource({ UTS_DO_RPC_HMAC_KEY: PREVIOUS, STS: stsA }));
    const stsIdentity = doRpcSecretSource({ STS: stsA });
    expect(stsIdentity).toBe(doRpcSecretSource({ STS: stsA }));
    expect(stsIdentity).not.toBe(doRpcSecretSource({ STS: stsB }));
    expect(stsIdentity).not.toBe(direct);
    // Blank direct secrets fall through to the same STS source on every path.
    expect(doRpcSecretSource({ UTS_DO_RPC_HMAC_KEY: '   ', STS: stsA })).toBe(stsIdentity);
    const local = doRpcSecretSource({ UTS_LOCAL_SECRETS: '{"key":"a"}' });
    expect(local).toBe(doRpcSecretSource({ UTS_LOCAL_SECRETS: '{"key":"a"}' }));
    expect(local).not.toBe(doRpcSecretSource({ UTS_LOCAL_SECRETS: '{"key":"b"}' }));
    expect(local).not.toBe(stsIdentity);
  });

  it('does not repopulate auth caches from work in flight across invalidation', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const ctx = createExecutionContext();
    const presented = await proof(list, CURRENT, NOW);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    authGate.gate = gate.promise;
    authGate.onEnter = () => {
      if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
    };
    try {
      const inFlight = listCall(ctx, { feedAuth: presented });
      await entered.promise;
      invalidateFeedReadsAuthCaches();
      gate.resolve();
      expect(await inFlight).toEqual({ status: 'not_found' });
    } finally {
      gate.resolve();
      authGate.gate = null;
      authGate.onEnter = null;
    }

    expect(await listCall(ctx, { feedAuth: presented })).toEqual({ status: 'not_found' });
    expect(authCalls).toEqual({ admit: 2, mint: 2 });
    await waitOnExecutionContext(ctx);
  });

  it('does not speculatively mint DO tokens for wrong, missing, or malformed feed requests', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ctx = createExecutionContext();
    const validProof = await proof(list);
    expect(await listCall(ctx, { feedAuth: validProof, caller: 'another-worker' })).toEqual({
      status: 'refused',
    });
    expect(await listCall(ctx, { feedAuth: validProof, feed: 5 })).toEqual({
      status: 'misconfigured',
    });
    expect(await listCall(ctx, { feedAuth: undefined })).toEqual({ status: 'refused' });
    expect(await listCall(ctx, { feedAuth: '' })).toEqual({ status: 'refused' });
    expect(
      await listCall(ctx, { feedAuth: validProof, feed: 5, caller: 'another-worker' })
    ).toEqual({ status: 'refused' });
    expect(authCalls.mint).toBe(0);
  });

  it.each(rpcCases)(
    'verifies presented proof for $operation.entrypoint.$operation.method without legacy fallback',
    async ({ operation, admittedStatus, call }) => {
      const ctx = callerContext();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      expect(await call(ctx, configuredEnv, await proof(operation))).toMatchObject({
        status: admittedStatus,
      });
      const wrongProof = await proof(operation, PREVIOUS);
      expect(await call(ctx, configuredEnv, wrongProof)).toEqual({ status: 'refused' });
      expect(await call(ctx, configuredEnv, null)).toEqual({ status: 'refused' });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts.feed_rpc.auth_refused',
          ...operation,
          caller: CALLER,
          environment: config.environment,
        })
      );
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(wrongProof));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('legacy_unauthenticated'));
      await waitOnExecutionContext(ctx);
    }
  );

  it('refuses proofs for another entrypoint or another method', async () => {
    const ctx = callerContext();
    const reads = new FeedReads(ctx, configuredEnv);
    expect(await reads.list(0, hash, await proof(head))).toEqual({ status: 'refused' });
    expect(await reads.list(0, hash, await proof(signerKeys))).toEqual({ status: 'refused' });
    await waitOnExecutionContext(ctx);
  });

  it('still requires the right binding caller, even during key rotation', async () => {
    const rotating = { ...configuredEnv, UTS_FEED_RPC_HMAC_KEY_PREVIOUS: PREVIOUS };
    const rotatedProof = await proof(list, PREVIOUS);
    const ctx = callerContext();
    const wrongCtx = callerContext('another-worker');
    expect(await new FeedReads(ctx, rotating).list(0, hash, rotatedProof)).toEqual({
      status: 'not_found',
    });
    expect(await new FeedReads(wrongCtx, rotating).list(0, hash, rotatedProof)).toEqual({
      status: 'refused',
    });
    await waitOnExecutionContext(ctx);
    await waitOnExecutionContext(wrongCtx);
  });

  it.each(rpcCases)(
    'unavailable for $operation.entrypoint.$operation.method when a receiver key is malformed',
    async ({ operation, call }) => {
      const ctx = callerContext();
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const badValue = 'fixture-bad-key';
      const bad = { ...configuredEnv, UTS_FEED_RPC_HMAC_KEY_PREVIOUS: badValue };
      const expected =
        operation.entrypoint === 'SignerKeys'
          ? {
              status: 'answered',
              answer: {
                signers: Array.from({ length: 16 }, (_, signer) => ({
                  signer,
                  status: 'unavailable',
                })),
                feeds: Array.from({ length: 2 }, (_, feed) => ({
                  feed,
                  status: 'unavailable',
                })),
              },
            }
          : { status: 'unavailable' };
      expect(await call(ctx, bad, await proof(operation))).toEqual(expected);
      expect(await call(ctx, bad, undefined)).toEqual(expected);
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'uts.feed_rpc.misconfigured_key',
          name: 'UTS_FEED_RPC_HMAC_KEY_PREVIOUS',
          length: badValue.length,
        })
      );
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining(badValue));
      await waitOnExecutionContext(ctx);
    }
  );

  it('enforces proofs whenever UTS_FEED_RPC_HMAC_KEY is configured and refuses omitted proofs', async () => {
    const ctx = callerContext();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await new FeedReads(ctx, configuredEnv).list(0, hash, await proof(list))).toEqual({
      status: 'not_found',
    });
    expect(await new FeedReads(ctx, configuredEnv).list(0, hash)).toEqual({ status: 'refused' });
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.feed_rpc.auth_refused',
        ...list,
        caller: CALLER,
        environment: config.environment,
      })
    );
    await waitOnExecutionContext(ctx);
  });

  it('admits unconfigured non-production callers and warns if a proof is presented without a key', async () => {
    const ctx = callerContext();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await new FeedReads(ctx, env).list(0, hash)).toEqual({ status: 'not_found' });
    expect(await new FeedReads(ctx, env).list(0, hash, await proof(list))).toEqual({
      status: 'not_found',
    });
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.feed_rpc.proof_ignored_unconfigured',
        ...list,
        caller: CALLER,
        environment: config.environment,
      })
    );
    await waitOnExecutionContext(ctx);
  });

  describe('feed read call budgets', () => {
    const listHash = 'A'.repeat(43);
    const headAnswer = (nowMs: number) => ({
      status: 'ok' as const,
      head: 'head',
      listHash,
      issuedAt: Math.floor(nowMs / 1000),
    });
    type RetryCapture = {
      retry?: { timeoutMs?: number; maxRetries?: number };
    };
    const captureNamespace = (captured: Array<RetryCapture | undefined>) =>
      new Proxy(env.UTS_FEED_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
            captured.push({ retry: options?.retry });
            return target.getByName(name, options);
          };
        },
      });
    const headCall = (
      ctx: ExecutionContext,
      options: {
        bindings?: Env;
        feedAuth?: unknown;
        call?: () => Promise<unknown>;
      } = {}
    ) =>
      feedCall(
        options.bindings ?? configuredEnv,
        config,
        ctx,
        { caller: CALLER },
        0,
        FeedReadsHeadSchema,
        'uts.feed_reads.head',
        'head',
        options.call ?? (async () => headAnswer(Date.now())),
        options.feedAuth
      );

    it('charges admission and mint to the head budget and gives the object only the remainder', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      authGate.gate = gate.promise;
      authGate.onEnter = () => {
        if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
      };
      const captured: Array<RetryCapture | undefined> = [];
      const answer = headAnswer(NOW + 400);
      const pending = headCall(ctx, {
        bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
        feedAuth: presented,
        call: async () => answer,
      });
      try {
        await entered.promise;
        expect(authCalls).toEqual({ admit: 1, mint: 1 });
        clock.mockReturnValue(NOW + 400);
        gate.resolve();
        await expect(pending).resolves.toEqual(answer);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.retry).toEqual({ timeoutMs: 850 });
        await waitOnExecutionContext(ctx);
      } finally {
        gate.resolve();
        authGate.gate = null;
        authGate.onEnter = null;
      }
    });

    it('disables native retries under 500 ms remaining but accepts a fast first answer', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      authGate.gate = gate.promise;
      authGate.onEnter = () => {
        if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
      };
      const captured: Array<RetryCapture | undefined> = [];
      const answer = headAnswer(NOW + 900);
      const pending = headCall(ctx, {
        bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
        feedAuth: presented,
        call: async () => answer,
      });
      try {
        await entered.promise;
        expect(authCalls).toEqual({ admit: 1, mint: 1 });
        clock.mockReturnValue(NOW + 900);
        gate.resolve();
        await expect(pending).resolves.toEqual(answer);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.retry).toEqual({ maxRetries: 0 });
        await waitOnExecutionContext(ctx);
      } finally {
        gate.resolve();
        authGate.gate = null;
        authGate.onEnter = null;
      }
    });

    it('returns unavailable with no object call when preparation outlasts the head budget', async () => {
      vi.useFakeTimers({ now: NOW });
      const ctx = createExecutionContext();
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const presented = await proof(head, CURRENT, NOW);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const minted = Promise.withResolvers<void>();
      authGate.gate = gate.promise;
      authGate.onEnter = () => {
        if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
      };
      authGate.onMintDone = () => minted.resolve();
      const captured: Array<RetryCapture | undefined> = [];
      const call = vi.fn(async () => headAnswer(NOW));
      const pending = headCall(ctx, {
        bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
        feedAuth: presented,
        call,
      });
      try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(FEED_HEAD_TOTAL_CALL_DEADLINE_MS);
        await expect(pending).resolves.toEqual({ status: 'unavailable' });
        expect(call).not.toHaveBeenCalled();
        expect(captured).toHaveLength(0);
        gate.resolve();
        await minted.promise;
        await vi.advanceTimersByTimeAsync(10);
        expect(call).not.toHaveBeenCalled();
        expect(captured).toHaveLength(0);
        expect(error).toHaveBeenCalledWith(expect.stringContaining('uts.feed_reads.head_failed'));
      } finally {
        gate.resolve();
        authGate.gate = null;
        authGate.onEnter = null;
        authGate.onMintDone = null;
        vi.useRealTimers();
        await waitOnExecutionContext(ctx);
      }
    });

    it('bounds the DO RPC token bundle timeout to the remaining call deadline', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const ctx = createExecutionContext();
      const presentedHead = await proof(head, CURRENT, NOW);
      const presentedList = await proof(list, CURRENT, NOW);
      const listAnswer = { status: 'not_found' as const };
      expect(await headCall(ctx, { feedAuth: presentedHead })).toMatchObject({ status: 'ok' });
      expect(mintOptions.calls.at(-1)).toEqual({
        nowMs: NOW,
        bundleTimeoutMs: FEED_DO_RPC_MINT_TIMEOUT_MS,
      });

      clock.mockReturnValueOnce(NOW).mockReturnValue(NOW + 200);
      expect(
        await feedCall(
          configuredEnv,
          config,
          ctx,
          { caller: CALLER },
          0,
          FeedReadsListSchema,
          'uts.feed_reads.list',
          'list',
          async () => listAnswer,
          presentedList
        )
      ).toEqual(listAnswer);
      expect(mintOptions.calls.at(-1)).toEqual({
        nowMs: NOW,
        bundleTimeoutMs:
          FEED_OBJECT_CALL_DEADLINE_MS - 200 - FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS,
      });
      await waitOnExecutionContext(ctx);
    });

    it('reserves head object startup budget when bounding an uncached head mint', async () => {
      const clock = vi.spyOn(Date, 'now');
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      clock.mockReturnValueOnce(NOW).mockReturnValue(NOW + 500);
      const call = vi.fn(async () => headAnswer(NOW + 500));
      await expect(headCall(ctx, { feedAuth: presented, call })).resolves.toMatchObject({
        status: 'ok',
      });
      expect(mintOptions.calls.at(-1)).toEqual({
        nowMs: NOW,
        bundleTimeoutMs:
          FEED_HEAD_TOTAL_CALL_DEADLINE_MS - 500 - FEED_HEAD_MIN_OBJECT_CALL_RESERVE_MS,
      });
      expect(call).toHaveBeenCalledTimes(1);
      await waitOnExecutionContext(ctx);
    });

    it('returns unavailable without minting a head token when the head reserve lacks transit and auth headroom', async () => {
      const clock = vi.spyOn(Date, 'now');
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      clock.mockReturnValueOnce(NOW).mockReturnValue(NOW + 600);
      const call = vi.fn(async () => headAnswer(NOW));
      await expect(headCall(ctx, { feedAuth: presented, call })).resolves.toEqual({
        status: 'unavailable',
      });
      expect(authCalls.mint).toBe(0);
      expect(mintOptions.calls).toHaveLength(0);
      expect(call).not.toHaveBeenCalled();
      await waitOnExecutionContext(ctx);
    });

    it('returns unavailable without minting a head token when only the object reserve remains', async () => {
      const clock = vi.spyOn(Date, 'now');
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      clock
        .mockReturnValueOnce(NOW)
        .mockReturnValue(
          NOW + FEED_HEAD_TOTAL_CALL_DEADLINE_MS - FEED_HEAD_MIN_OBJECT_CALL_RESERVE_MS
        );
      const call = vi.fn(async () => headAnswer(NOW));
      await expect(headCall(ctx, { feedAuth: presented, call })).resolves.toEqual({
        status: 'unavailable',
      });
      expect(authCalls.mint).toBe(0);
      expect(mintOptions.calls).toHaveLength(0);
      expect(call).not.toHaveBeenCalled();
      await waitOnExecutionContext(ctx);
    });

    it('returns unavailable without minting when the deadline is exhausted before a token mint', async () => {
      const clock = vi.spyOn(Date, 'now');
      const ctx = createExecutionContext();
      const presented = await proof(list, CURRENT, NOW);
      clock.mockReturnValueOnce(NOW).mockReturnValue(NOW + 950);
      const call = vi.fn(async () => ({ status: 'not_found' as const }));
      expect(
        await feedCall(
          configuredEnv,
          config,
          ctx,
          { caller: CALLER },
          0,
          FeedReadsListSchema,
          'uts.feed_reads.list',
          'list',
          call,
          presented
        )
      ).toEqual({ status: 'unavailable' });
      expect(authCalls.mint).toBe(0);
      expect(mintOptions.calls).toHaveLength(0);
      expect(call).not.toHaveBeenCalled();
      await waitOnExecutionContext(ctx);
    });

    it('reserves return headroom on a fast-prep head call object budget', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      const captured = [] as Parameters<typeof captureNamespace>[0];
      const answer = headAnswer(NOW);
      const result = await headCall(ctx, {
        bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
        feedAuth: presented,
        call: async () => answer,
      });
      expect(result).toEqual(answer);
      expect(captured).toHaveLength(1);
      expect(Object.values(captured[0] ?? {})).toEqual([{ timeoutMs: 1250 }]);
      await waitOnExecutionContext(ctx);
    });

    it('keeps the head object deadline anchored to the call budget if the clock moves backwards after preparation', async () => {
      const backstepMs = 200;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const ctx = createExecutionContext();
      const presented = await proof(head, CURRENT, NOW);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      authGate.gate = gate.promise;
      authGate.onEnter = () => {
        if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
      };
      const answer = headAnswer(NOW - backstepMs);
      let observedDeadlineAt: number | undefined;
      const pending = feedCall(
        configuredEnv,
        config,
        ctx,
        { caller: CALLER },
        0,
        FeedReadsHeadSchema,
        'uts.feed_reads.head',
        'head',
        async (_stub, _auth, deadlineAt) => {
          observedDeadlineAt = deadlineAt;
          return answer;
        },
        presented
      );
      try {
        await entered.promise;
        expect(authCalls).toEqual({ admit: 1, mint: 1 });
        clock.mockReturnValue(NOW - backstepMs);
        gate.resolve();
        await expect(pending).resolves.toEqual(answer);
        expect(observedDeadlineAt).toBe(NOW + FEED_HEAD_TOTAL_CALL_DEADLINE_MS);
        await waitOnExecutionContext(ctx);
      } finally {
        gate.resolve();
        authGate.gate = null;
        authGate.onEnter = null;
      }
    });

    it('returns an admission refusal without waiting for the eligible speculative mint', async () => {
      const ctx = createExecutionContext();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const wrongProof = await proof(head, PREVIOUS);
      const admissionGate = Promise.withResolvers<void>();
      const mintGate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const minted = Promise.withResolvers<void>();
      authGate.admitGate = admissionGate.promise;
      authGate.mintGate = mintGate.promise;
      authGate.onEnter = () => {
        if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
      };
      authGate.onMintDone = () => minted.resolve();
      const captured: Array<RetryCapture | undefined> = [];
      const call = vi.fn(async () => headAnswer(Date.now()));
      const pending = headCall(ctx, {
        bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
        feedAuth: wrongProof,
        call,
      });
      try {
        await entered.promise;
        expect(authCalls).toEqual({ admit: 1, mint: 1 });
        admissionGate.resolve();
        await expect(pending).resolves.toEqual({ status: 'refused' });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('uts.feed_rpc.auth_refused'));
        expect(call).not.toHaveBeenCalled();
        expect(captured).toHaveLength(0);
      } finally {
        admissionGate.resolve();
        mintGate.resolve();
        authGate.admitGate = null;
        authGate.mintGate = null;
        authGate.onEnter = null;
        await minted.promise;
        authGate.onMintDone = null;
        await waitOnExecutionContext(ctx);
      }
    });

    it.each([false, true])(
      'forwards a head object deadline with return headroom (list=%s)',
      async withList => {
        vi.spyOn(Date, 'now').mockReturnValue(NOW);
        const ctx = callerContext();
        const presented = await proof(head, CURRENT, NOW);
        const seen: Array<{
          auth?: string;
          options?: { deadlineAt?: number; list?: boolean };
        }> = [];
        const answer = headAnswer(NOW);
        const stub = {
          head: async (options?: { deadlineAt?: number; list?: boolean }, auth?: string) => {
            seen.push({ auth, options });
            return answer;
          },
        };
        const bindings: Env = {
          ...configuredEnv,
          UTS_FEED_DO: { getByName: () => stub } as unknown as Env['UTS_FEED_DO'],
        };
        const reads = new FeedReads(ctx, bindings);
        const result = await reads.head(0, withList ? { list: true } : undefined, presented);
        expect(result).toEqual(answer);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.auth).toBeDefined();
        expect(seen[0]?.options).toEqual({
          ...(withList ? { list: true } : {}),
          deadlineAt: NOW + FEED_HEAD_TOTAL_CALL_DEADLINE_MS - FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS,
        });
        await waitOnExecutionContext(ctx);
      }
    );

    describe('list and lists call budget', () => {
      type CapturedOptions = Parameters<typeof captureNamespace>[0][number];
      const operationFor = (method: 'list' | 'lists'): FeedRpcOperation => ({
        entrypoint: 'FeedReads',
        method,
      });
      const answerFor = (method: 'list' | 'lists') =>
        method === 'list'
          ? { status: 'not_found' as const }
          : { status: 'ok' as const, lists: [{ status: 'not_found' as const }] };
      const listCall = (
        method: 'list' | 'lists',
        ctx: ExecutionContext,
        options: {
          bindings?: Env;
          feedAuth?: unknown;
          call?: () => Promise<unknown>;
        } = {}
      ) =>
        feedCall(
          options.bindings ?? configuredEnv,
          config,
          ctx,
          { caller: CALLER },
          0,
          method === 'list' ? FeedReadsListSchema : FeedReadsListsSchema,
          `uts.feed_reads.${method}`,
          method,
          options.call ?? (async () => answerFor(method)),
          options.feedAuth
        );

      it.each(['list', 'lists'] as const)(
        'lets a %s read complete between 800 ms and 950 ms',
        async method => {
          vi.useFakeTimers({ now: NOW });
          const ctx = createExecutionContext();
          try {
            const presented = await proof(operationFor(method), CURRENT, NOW);
            const answer = answerFor(method);
            const callGate = Promise.withResolvers<unknown>();
            const started = Promise.withResolvers<void>();
            const call = vi.fn(() => {
              started.resolve();
              return callGate.promise;
            });
            const pending = listCall(method, ctx, { feedAuth: presented, call });
            await started.promise;
            await vi.advanceTimersByTimeAsync(850);
            callGate.resolve(answer);
            await expect(pending).resolves.toEqual(answer);
          } finally {
            vi.useRealTimers();
            await waitOnExecutionContext(ctx);
          }
        }
      );

      it.each([
        { method: 'list' as const, elapsed: 350, expected: { timeoutMs: 500 } },
        { method: 'list' as const, elapsed: 400, expected: { maxRetries: 0 } },
        { method: 'list' as const, elapsed: 500, expected: { maxRetries: 0 } },
        { method: 'lists' as const, elapsed: 350, expected: { timeoutMs: 500 } },
        { method: 'lists' as const, elapsed: 400, expected: { maxRetries: 0 } },
        { method: 'lists' as const, elapsed: 500, expected: { maxRetries: 0 } },
      ])(
        'charges admission and mint to the $method budget ($elapsed ms elapsed)',
        async ({ method, elapsed, expected }) => {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
          const ctx = createExecutionContext();
          const presented = await proof(operationFor(method), CURRENT, NOW);
          const gate = Promise.withResolvers<void>();
          const entered = Promise.withResolvers<void>();
          authGate.gate = gate.promise;
          authGate.onEnter = () => {
            if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
          };
          const captured: CapturedOptions[] = [];
          const answer = answerFor(method);
          const pending = listCall(method, ctx, {
            bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
            feedAuth: presented,
            call: async () => answer,
          });
          try {
            await entered.promise;
            expect(authCalls).toEqual({ admit: 1, mint: 1 });
            clock.mockReturnValue(NOW + elapsed);
            gate.resolve();
            await expect(pending).resolves.toEqual(answer);
            expect(captured).toHaveLength(1);
            expect(Object.values(captured[0] ?? {})).toEqual([expected]);
          } finally {
            gate.resolve();
            authGate.gate = null;
            authGate.onEnter = null;
            await waitOnExecutionContext(ctx);
          }
        }
      );

      it.each(['list', 'lists'] as const)(
        'caps an uncached %s mint to the object reserve and keeps native retries enabled',
        async method => {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
          const ctx = createExecutionContext();
          const presented = await proof(operationFor(method), CURRENT, NOW);
          const gate = Promise.withResolvers<void>();
          const entered = Promise.withResolvers<void>();
          authGate.gate = gate.promise;
          authGate.onEnter = () => {
            if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
          };
          const captured: CapturedOptions[] = [];
          const answer = answerFor(method);
          const pending = listCall(method, ctx, {
            bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
            feedAuth: presented,
            call: async () => answer,
          });
          try {
            await entered.promise;
            expect(authCalls).toEqual({ admit: 1, mint: 1 });
            clock.mockReturnValue(
              NOW + FEED_OBJECT_CALL_DEADLINE_MS - FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS
            );
            gate.resolve();
            await expect(pending).resolves.toEqual(answer);
            expect(mintOptions.calls.at(-1)).toEqual({
              nowMs: NOW,
              bundleTimeoutMs:
                FEED_OBJECT_CALL_DEADLINE_MS - FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS,
            });
            expect(captured).toHaveLength(1);
            expect(captured[0]?.retry).toEqual({
              timeoutMs: FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS - UTS_FEED_CALL_DEADLINE_MARGIN_MS,
            });
            expect(FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS).toBeGreaterThan(500);
            expect(FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS).toBeLessThan(
              FEED_OBJECT_CALL_DEADLINE_MS
            );
          } finally {
            gate.resolve();
            authGate.gate = null;
            authGate.onEnter = null;
            await waitOnExecutionContext(ctx);
          }
        }
      );

      it.each(['list', 'lists'] as const)(
        'forwards the caller %s deadline with return headroom to the feed object',
        async method => {
          vi.spyOn(Date, 'now').mockReturnValue(NOW);
          const ctx = callerContext();
          const presented = await proof(operationFor(method), CURRENT, NOW);
          const seen: Array<{ auth?: string; deadlineAt?: number }> = [];
          const answer = answerFor(method);
          const stub = {
            list: async (_hash: unknown, auth?: string, deadlineAt?: number) => {
              seen.push({ auth, deadlineAt });
              return answer;
            },
            lists: async (_hashes: unknown, auth?: string, deadlineAt?: number) => {
              seen.push({ auth, deadlineAt });
              return answer;
            },
          };
          const bindings: Env = {
            ...configuredEnv,
            UTS_FEED_DO: { getByName: () => stub } as unknown as Env['UTS_FEED_DO'],
          };
          const reads = new FeedReads(ctx, bindings);
          const result =
            method === 'list'
              ? await reads.list(0, hash, presented)
              : await reads.lists(0, [hash], presented);
          expect(result).toEqual(answer);
          expect(seen).toHaveLength(1);
          expect(seen[0]?.auth).toBeDefined();
          expect(seen[0]?.deadlineAt).toBe(
            NOW + FEED_OBJECT_CALL_DEADLINE_MS - UTS_FEED_CALL_DEADLINE_MARGIN_MS
          );
          await waitOnExecutionContext(ctx);
        }
      );

      it.each(['list', 'lists'] as const)(
        'returns unavailable without minting a %s token when only the object reserve remains',
        async method => {
          const clock = vi.spyOn(Date, 'now');
          const ctx = createExecutionContext();
          const presented = await proof(operationFor(method), CURRENT, NOW);
          clock
            .mockReturnValueOnce(NOW)
            .mockReturnValue(
              NOW + FEED_OBJECT_CALL_DEADLINE_MS - FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS
            );
          const captured: CapturedOptions[] = [];
          const call = vi.fn(async () => answerFor(method));
          await expect(
            listCall(method, ctx, {
              bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
              feedAuth: presented,
              call,
            })
          ).resolves.toEqual({ status: 'unavailable' });
          expect(authCalls.mint).toBe(0);
          expect(mintOptions.calls).toHaveLength(0);
          expect(call).not.toHaveBeenCalled();
          expect(captured).toHaveLength(0);
          await waitOnExecutionContext(ctx);
        }
      );

      it.each(['list', 'lists'] as const)(
        'returns unavailable with no object call when %s preparation outlasts 950 ms',
        async method => {
          vi.useFakeTimers({ now: NOW });
          const ctx = createExecutionContext();
          const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
          const presented = await proof(operationFor(method), CURRENT, NOW);
          const gate = Promise.withResolvers<void>();
          const entered = Promise.withResolvers<void>();
          const minted = Promise.withResolvers<void>();
          authGate.gate = gate.promise;
          authGate.onEnter = () => {
            if (authCalls.admit === 1 && authCalls.mint === 1) entered.resolve();
          };
          authGate.onMintDone = () => minted.resolve();
          const captured: CapturedOptions[] = [];
          const call = vi.fn(async () => answerFor(method));
          const pending = listCall(method, ctx, {
            bindings: { ...configuredEnv, UTS_FEED_DO: captureNamespace(captured) },
            feedAuth: presented,
            call,
          });
          try {
            await entered.promise;
            await vi.advanceTimersByTimeAsync(950);
            await expect(pending).resolves.toEqual({ status: 'unavailable' });
            expect(call).not.toHaveBeenCalled();
            expect(captured).toHaveLength(0);
            gate.resolve();
            await minted.promise;
            await vi.advanceTimersByTimeAsync(10);
            expect(call).not.toHaveBeenCalled();
            expect(captured).toHaveLength(0);
            expect(error).toHaveBeenCalledWith(
              expect.stringContaining(`uts.feed_reads.${method}_failed`)
            );
          } finally {
            gate.resolve();
            authGate.gate = null;
            authGate.onEnter = null;
            authGate.onMintDone = null;
            await pending;
            vi.useRealTimers();
            await waitOnExecutionContext(ctx);
          }
        }
      );
    });
  });

  it('fails closed in production when UTS_FEED_RPC_HMAC_KEY is absent', async () => {
    const ctx = callerContext('uts-feed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const prodEnv = {
      ...env,
      UTS_ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      WEBAUTHN_RP_ID: 'app.kilo.ai',
      WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io',
    };
    expect(await new FeedReads(ctx, prodEnv).list(0, hash, await proof(list))).toEqual({
      status: 'unavailable',
    });
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.feed_rpc.key_missing',
        ...list,
        caller: 'uts-feed',
        environment: 'production',
      })
    );
    await waitOnExecutionContext(ctx);
  });
});

describe('FeedReads timing budgets', () => {
  it('derives every deadline, mint cap and object reserve from the canonical timing constants', () => {
    expect(FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS).toBe(UTS_FEED_CALL_DEADLINE_MARGIN_MS);
    expect(FEED_HEAD_TOTAL_CALL_DEADLINE_MS).toBe(
      UTS_FEED_HEAD_TIMEOUT_MS - UTS_FEED_CALL_DEADLINE_HEADROOM_MS
    );
    expect(FEED_HEAD_OBJECT_CALL_DEADLINE_MS).toBe(FEED_HEAD_TOTAL_CALL_DEADLINE_MS);
    expect(FEED_OBJECT_CALL_DEADLINE_MS).toBe(
      UTS_FEED_OBJECT_TIMEOUT_MS - UTS_FEED_CALL_DEADLINE_HEADROOM_MS
    );
    expect(FEED_DO_RPC_MINT_TIMEOUT_MS).toBe(KEYS_READ_TIMEOUT_MS);
    expect(FEED_HEAD_MIN_OBJECT_CALL_RESERVE_MS).toBe(
      UTS_FEED_HEAD_BACKFILL_WAIT_MS +
        UTS_FEED_CALL_DEADLINE_MARGIN_MS +
        FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS
    );
    expect(FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS).toBe(
      MIN_STUB_RETRY_TIMEOUT_MS + UTS_FEED_CALL_DEADLINE_MARGIN_MS
    );
  });
});
