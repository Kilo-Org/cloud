import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import {
  FeedReadsListSchema,
  mintFeedRpcProof,
  type FeedRpcOperation,
} from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateDoRpcAuthCache } from '../../src/dos/rpc-auth';
import type { Env } from '../../src/env';
import { FeedReads, feedCall, invalidateFeedReadsAuthCaches } from '../../src/feed/reads';
import { SignerKeys } from '../../src/signer-keys';
import { WidgetGrantReads } from '../../src/widget-grants';
import { config, env } from './test-env';
import type * as FeedRpcAuthModule from '../../src/feed-rpc-auth';
import type * as RpcAuthModule from '../../src/dos/rpc-auth';

const authCalls = vi.hoisted(() => ({ admit: 0, mint: 0 }));
const authGate = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  onEnter: null as (() => void) | null,
}));

vi.mock('../../src/feed-rpc-auth', async importOriginal => {
  const actual = await importOriginal<typeof FeedRpcAuthModule>();
  return {
    ...actual,
    admitFeedRpcCaller: (async (...args: Parameters<typeof actual.admitFeedRpcCaller>) => {
      authCalls.admit += 1;
      authGate.onEnter?.();
      if (authGate.gate !== null) await authGate.gate;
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
      return await actual.mintDoRpcAuth(...args);
    }) as typeof actual.mintDoRpcAuth,
  };
});

const CURRENT = '0123456789abcdef0123456789abcdef';
const PREVIOUS = 'fedcba9876543210fedcba9876543210';
const CALLER = 'uts-feed-local';
const BUCKET_MS = 30_000;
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
  authGate.gate = null;
  authGate.onEnter = null;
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
