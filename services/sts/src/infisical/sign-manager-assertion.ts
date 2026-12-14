import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { mintDoCapability } from '../dos/capability-auth';
import { getSignerStub } from '../dos/stubs';
import type { Env, ManagerPrincipal, StsConfig } from '../env';

// Leave time in the enclosing request for the manager login and provider operation.
const MANAGER_ASSERTION_DEADLINE_MS = 1_500;

/** Signs a login assertion for one manager identity; the refresher's when `principal` is omitted. */
export function signManagerAssertion(
  env: Env,
  config: StsConfig,
  principal: ManagerPrincipal = 'refresher'
): Promise<string> {
  const now = Date.now();
  const issuedAt = Math.floor(now / 1000);
  const identity = { jti: crypto.randomUUID(), issuedAt, principal };
  const deadlineAt = now + MANAGER_ASSERTION_DEADLINE_MS;
  return withCallScope(
    { deadlineAt },
    async () =>
      await getSignerStub(env, config, {
        retry: stubRetryForDeadline(deadlineAt),
      }).signManagerAssertion(
        identity,
        await mintDoCapability(env, 'SignerDO', 'signManagerAssertion', config.environment)
      )
  );
}
