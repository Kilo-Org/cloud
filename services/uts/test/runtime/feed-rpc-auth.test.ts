import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { mintFeedRpcProof, type FeedRpcOperation } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import { FeedReads } from '../../src/feed/reads';
import { SignerKeys } from '../../src/signer-keys';
import { WidgetGrantReads } from '../../src/widget-grants';
import { config, env } from './test-env';

const CURRENT = '0123456789abcdef0123456789abcdef';
const PREVIOUS = 'fedcba9876543210fedcba9876543210';
const CALLER = 'uts-feed-local';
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

function proof(operation: FeedRpcOperation, key = CURRENT) {
  return mintFeedRpcProof(key, { ...operation, environment: config.environment, caller: CALLER });
}

const callerContext = (caller = CALLER) =>
  Object.assign(createExecutionContext(), { props: { caller } });
const configuredEnv = { ...env, UTS_FEED_RPC_HMAC_KEY: CURRENT };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('UTS feed RPC caller admission', () => {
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

  it('admits a legacy sender before and after the receiver key is provisioned', async () => {
    const ctx = callerContext();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await new FeedReads(ctx, env).list(0, hash)).toEqual({ status: 'not_found' });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('legacy_unauthenticated'));
    expect(await new FeedReads(ctx, configuredEnv).list(0, hash)).toEqual({ status: 'not_found' });
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.feed_rpc.legacy_unauthenticated',
        ...list,
        caller: CALLER,
        environment: config.environment,
      })
    );
    await waitOnExecutionContext(ctx);
  });

  it('admits an authenticated sender with a warning if the receiver is rolled back before key provisioning', async () => {
    const ctx = callerContext();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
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

  it('enforces proofs when UTS_FEED_RPC_AUTH_MODE is enforce and fails closed on missing key or invalid mode', async () => {
    const ctx = callerContext();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const enforcedEnv = { ...configuredEnv, UTS_FEED_RPC_AUTH_MODE: 'enforce' };
    expect(await new FeedReads(ctx, enforcedEnv).list(0, hash, await proof(list))).toEqual({
      status: 'not_found',
    });
    expect(await new FeedReads(ctx, enforcedEnv).list(0, hash)).toEqual({ status: 'refused' });
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.feed_rpc.auth_refused',
        ...list,
        caller: CALLER,
        environment: config.environment,
      })
    );
    expect(
      await new FeedReads(ctx, { ...env, UTS_FEED_RPC_AUTH_MODE: 'enforce' }).list(
        0,
        hash,
        await proof(list)
      )
    ).toEqual({ status: 'unavailable' });
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'uts.feed_rpc.key_missing',
        ...list,
        caller: CALLER,
        environment: config.environment,
      })
    );
    for (const badMode of ['', 'invalid']) {
      expect(
        await new FeedReads(ctx, { ...configuredEnv, UTS_FEED_RPC_AUTH_MODE: badMode }).list(
          0,
          hash,
          await proof(list)
        )
      ).toEqual({ status: 'unavailable' });
    }
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({ event: 'uts.feed_rpc.misconfigured_mode' })
    );
    await waitOnExecutionContext(ctx);
  });
});
