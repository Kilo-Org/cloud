import { DEFAULT_DO_RETRY_CONFIG, withDORetry } from '@kilocode/worker-utils';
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
  const identity = { jti: crypto.randomUUID(), issuedAt: Math.floor(now / 1000), principal };
  return withDORetry(
    () => getSignerStub(env, config),
    stub => stub.signManagerAssertion(identity),
    'sts.signManagerAssertion',
    { ...DEFAULT_DO_RETRY_CONFIG, scope: { deadlineAt: now + MANAGER_ASSERTION_DEADLINE_MS } }
  );
}
