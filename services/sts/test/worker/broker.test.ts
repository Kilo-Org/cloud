import type { BundleRequest, BundleResult } from '@kilocode/sts-contracts';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { SecretsBroker } from '../fixtures/worker';
import { BUNDLE_OBJECT_DEADLINE_MS, BUNDLE_OBJECT_RETRY_AFTER_SECONDS } from '../../src/constants';
import type { BundleDO } from '../../src/dos/BundleDO';
import { getBundleStub, getDenialStub } from '../../src/dos/stubs';
import { servedPolicies } from '../fixtures/served-policies';
import { stubOfflineNetwork } from './manager';
import { resetBundleObject, resetDenialObject } from './reset';
import { config, env } from './test-env';

beforeEach(async () => {
  stubOfflineNetwork();
  await resetBundleObject(getBundleStub(env, config, 'o11y'));
});

afterEach(() => {
  vi.useRealTimers();
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

/** Puts a stand-in for the o11y bundle object whose `getBundle` answers with `answer`. */
function standInBundleObject(answer: () => Promise<BundleResult>): void {
  const namespace = env.STS_BUNDLE_DO;
  const getByName = namespace.getByName.bind(namespace);
  vi.spyOn(namespace, 'getByName').mockImplementation(
    name =>
      ({ id: getByName(name).id, getBundle: answer }) as unknown as DurableObjectStub<BundleDO>
  );
}

const OK_BUNDLE: BundleResult = {
  status: 'ok',
  workload: 'o11y',
  environment: 'development',
  etag: '"etag-for-the-stand-in"',
  stale: false,
  fetchedAt: new Date(0).toISOString(),
  secrets: {},
  missing: [],
};

/** The ExecutionContext a SecretsBroker binding with `props: { caller }` gives the entrypoint. */
function bindingContext(caller: string): ExecutionContext {
  const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
    props: { caller },
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  };
  return ctx as ExecutionContext;
}

describe('SecretsBroker', () => {
  it('answers a plain copy and disposes the bundle object result', async () => {
    await getBundleStub(env, config, 'o11y').putBundleV2({
      workload: 'o11y',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 7, id: 'id-ae' } },
      missing: [],
      fetchedAt: new Date().toISOString(),
      policyHash: await servedPolicies.workloadHash('development', 'o11y'),
      stale: false,
      generation: 1,
    });

    // Wraps the real stub so the test sees the real RPC result and its workerd disposer.
    const disposals: Array<Mock<() => void>> = [];
    const namespace = env.STS_BUNDLE_DO;
    const getByName = namespace.getByName.bind(namespace);
    vi.spyOn(namespace, 'getByName').mockImplementation(name => {
      const real = getByName(name);
      const wrapper = {
        id: real.id,
        getBundle: async (workload: string, environment: string, request: BundleRequest) => {
          const result = await real.getBundle(workload, environment, request);
          const dispose = vi.fn(result[Symbol.dispose].bind(result));
          Object.defineProperty(result, Symbol.dispose, { value: dispose, enumerable: false });
          disposals.push(dispose);
          return result;
        },
      };
      return wrapper as unknown as DurableObjectStub<BundleDO>;
    });

    const broker = new SecretsBroker(bindingContext('o11y'), env);
    const result = await broker.getBundle({});

    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'ae-token', version: 7 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Symbol.dispose in result).toBe(false);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toHaveBeenCalledTimes(1);
  });

  it('answers unavailable at the deadline when the bundle object never answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = Promise.withResolvers<BundleResult>();
    standInBundleObject(() => pending.promise);
    vi.useFakeTimers();

    const answer = new SecretsBroker(bindingContext('o11y'), env).getBundle({});
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(BUNDLE_OBJECT_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await answer).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });

    // A result that still arrives while the context lives is disposed.
    const dispose = vi.fn();
    pending.resolve(Object.defineProperty({ ...OK_BUNDLE }, Symbol.dispose, { value: dispose }));
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
  });

  it('logs the hop channel, elapsed time and one bounded error line', async () => {
    standInBundleObject(() => {
      throw Object.assign(new Error('rpc failed\n with internal detail'), { name: 'RpcError' });
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await new SecretsBroker(bindingContext('o11y'), env).getBundle({});

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });
    expect(errors).toHaveBeenCalledWith('sts: bundle object call failed', {
      workload: 'o11y',
      channel: 'worker_rpc',
      reason: 'RpcError',
      detail: 'rpc failed with internal detail',
      elapsedMs: expect.any(Number),
    });
  });

  it('refuses malformed Worker RPC input before the bundle hop', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');

    // A Worker binding's request crosses RPC unchecked: the entry point parses it itself.
    const result = await new SecretsBroker(bindingContext('o11y'), env).getBundle({
      ifNoneMatch: 'not-an-etag',
    });
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });
    expect(getByName).not.toHaveBeenCalled();
    expect(warns).toHaveBeenCalledWith('sts: bundle request refused: it is not a bundle request', {
      caller: 'o11y',
    });
    expect(errors).not.toHaveBeenCalledWith('sts: bundle object call failed', expect.anything());
  });

  it('denies and audits an unauthorized caller before reading its malformed body', async () => {
    clearDenialBuffers();
    await resetDenialObject(getDenialStub(env, config));
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');
    const hops: Promise<unknown>[] = [];
    const ctx = {
      props: { caller: 'not-a-workload' },
      waitUntil: (hop: Promise<unknown>) => hops.push(hop),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;

    // The policy refusal comes first, so the malformed body is never read and still costs no hop.
    const result = await new SecretsBroker(ctx, env).getBundle({ ifNoneMatch: 'not-an-etag' });
    await Promise.all(hops);

    expect(result).toEqual({ status: 'denied', reason: 'unknown_workload' });
    expect(getByName).not.toHaveBeenCalled();
    expect(warns).not.toHaveBeenCalledWith(
      'sts: bundle request refused: it is not a bundle request',
      expect.anything()
    );
    const rows = await runInDurableObject(getDenialStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ denial: string }>('SELECT denial FROM denial_window')
        .toArray()
        .map(row => JSON.parse(row.denial))
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        channel: 'worker-binding',
        reason: 'unknown_workload',
        actor: 'not-a-workload',
        claims: {},
      })
    );
  });

  it('clears the deadline timer when the bundle object answers in time', async () => {
    standInBundleObject(async () => OK_BUNDLE);
    vi.useFakeTimers();
    const answer = await new SecretsBroker(bindingContext('o11y'), env).getBundle({});
    expect(answer).toEqual(OK_BUNDLE);
    expect(vi.getTimerCount()).toBe(0);
  });
});
