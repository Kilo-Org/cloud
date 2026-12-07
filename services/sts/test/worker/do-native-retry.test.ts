import {
  isDurableObjectRetryDeadline,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import { expect, it } from 'vitest';
import type { ManagerJwks } from '../../src/dos/SignerDO';
import { getSignerStub } from '../../src/dos/stubs';
import { plainCopy } from '../../src/rpc';
import { config, env } from './test-env';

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
  if ('timeoutMs' in retry) expect(retry.timeoutMs).toBeGreaterThanOrEqual(500);
  else expect(retry.maxRetries).toBe(0);

  const jwks = await getSignerStub(env, config, { retry }).getJwks();
  expect(jwks.keys).toHaveLength(1);
});

it('rejects a retry budget the platform refuses with a RangeError', () => {
  expect(() => getSignerStub(env, config, { retry: { maxRetries: 11 } })).toThrow(RangeError);
  expect(() => getSignerStub(env, config, { retry: { timeoutMs: 100 } })).toThrow(RangeError);
});

it('rejects at the call deadline and runs the operation once', async () => {
  const gate = Promise.withResolvers<void>();
  const deadlineAt = Date.now() + 150;
  let attempts = 0;
  let pending: Promise<ManagerJwks> | undefined;
  const error = await withCallScope({ deadlineAt }, async () => {
    attempts += 1;
    const issued = getSignerStub(env, config, {
      retry: stubRetryForDeadline(deadlineAt),
    }).getJwks();
    pending = issued;
    await gate.promise;
    return await issued;
  }).catch((failure: unknown) => failure);

  gate.resolve();
  // The one attempt the scope started still lands; consume it so no RPC result dangles.
  if (pending !== undefined) plainCopy(await pending);

  expect(isDurableObjectRetryDeadline(error)).toBe(true);
  expect(attempts).toBe(1);
});
