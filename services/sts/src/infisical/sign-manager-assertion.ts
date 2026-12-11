import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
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
  const jti = crypto.randomUUID();
  // A pre-PR2 `SignerDO` validates the payload as a strict `{ jti, issuedAt }`: the refresher's
  // call must stay exactly that during version skew and rollback, so only the minting one names
  // its principal (README "Cloudflare deploy tokens").
  const identity = principal === 'refresher' ? { jti, issuedAt } : { jti, issuedAt, principal };
  const deadlineAt = now + MANAGER_ASSERTION_DEADLINE_MS;
  return withCallScope(
    { deadlineAt },
    async () =>
      await getSignerStub(env, config, {
        retry: stubRetryForDeadline(deadlineAt),
      }).signManagerAssertion(identity)
  );
}
