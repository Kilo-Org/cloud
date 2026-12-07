import { stubRetryForDeadline } from '@kilocode/worker-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { revokeThroughObject } from '../../src/ci-serve';
import { getSignerStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The signer's `getJwks` is the one method STS marks with `retryable()`: it reads an immutable
 * in-memory value, so a redelivered call answers the same key set and writes nothing.
 */
it('answers the same manager JWKS on every read', async () => {
  const first = await getSignerStub(env, config).getJwks();
  const second = await getSignerStub(env, config).getJwks();
  const third = await getSignerStub(env, config).getJwks();

  expect(first.keys).toHaveLength(1);
  expect(second).toEqual(first);
  expect(third).toEqual(first);
});

it('accepts the retry budget a call deadline allows', async () => {
  const retry = stubRetryForDeadline(Date.now() + 5_000);
  expect('timeoutMs' in retry).toBe(true);

  const jwks = await getSignerStub(env, config, { retry }).getJwks();
  expect(jwks.keys).toHaveLength(1);
});

it('returns no answer when a scoped object call misses its deadline', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  let passed: DurableObjectNamespaceGetDurableObjectOptions | undefined;
  const result = await revokeThroughObject({
    getStub: options => {
      passed = options;
      return {
        revoke: (): Promise<{ status: string }> =>
          new Promise<{ status: string }>(() => undefined),
      };
    },
    revoke: async stub => await stub.revoke(),
    label: 'test',
    workload: 'o11y',
    deadlineMs: 100,
  });

  expect(result).toBeNull();
  expect(passed?.retry).toEqual({ maxRetries: 0 });
  expect(errors).toHaveBeenCalledWith(
    'sts: test object revoke call failed',
    expect.objectContaining({ outcome: 'deadline', reason: 'none' })
  );
});
