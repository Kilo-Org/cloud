import { DEFAULT_DO_RETRY_CONFIG, withDORetry } from '@kilocode/worker-utils';
import { getSignerStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';

// Leave room in the 20 s cold-fill budget for the manager login and folder reads (up to 16 s).
const MANAGER_ASSERTION_DEADLINE_MS = 1_500;

export async function signManagerAssertionForFill(env: Env, config: StsConfig): Promise<string> {
  const getStub = () => getSignerStub(env, config);
  const scope = { deadlineAt: Date.now() + MANAGER_ASSERTION_DEADLINE_MS };
  const retry = { ...DEFAULT_DO_RETRY_CONFIG, scope };

  // Old signers ignore the probe argument and return only their public keys. Choose the
  // protocol before dispatching anything that signs; never fall back after a lost reply.
  const version = await withDORetry(
    getStub,
    async stub => {
      const jwks: { managerAssertionVersion?: 1 } & Partial<Disposable> =
        await stub.getJwks('manager-assertion-v1');
      const version = jwks.managerAssertionVersion;
      jwks[Symbol.dispose]?.();
      return version;
    },
    'sts.probeManagerAssertion',
    retry
  );
  if (version === undefined) {
    return await withDORetry(getStub, stub => stub.signManagerToken(), 'sts.signManagerToken', {
      ...retry,
      maxAttempts: 1,
    });
  }
  if (version !== 1) throw new Error('Unsupported manager assertion protocol');

  const identity = { jti: crypto.randomUUID(), issuedAt: Math.floor(Date.now() / 1000) };
  return await withDORetry(
    getStub,
    stub => stub.signManagerAssertion(identity),
    'sts.signManagerAssertion',
    retry
  );
}
