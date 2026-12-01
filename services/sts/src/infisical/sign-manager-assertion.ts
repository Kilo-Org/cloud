import { DEFAULT_DO_RETRY_CONFIG, withDORetry } from '@kilocode/worker-utils';
import { getSignerStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';

// Leave time in the enclosing request for the manager login and provider operation.
const MANAGER_ASSERTION_DEADLINE_MS = 1_500;

export function signManagerAssertion(env: Env, config: StsConfig): Promise<string> {
  const now = Date.now();
  const identity = { jti: crypto.randomUUID(), issuedAt: Math.floor(now / 1000) };
  return withDORetry(
    () => getSignerStub(env, config),
    stub => stub.signManagerAssertion(identity),
    'sts.signManagerAssertion',
    { ...DEFAULT_DO_RETRY_CONFIG, scope: { deadlineAt: now + MANAGER_ASSERTION_DEADLINE_MS } }
  );
}
