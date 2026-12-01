import { vi } from 'vitest';
import type { SignerDO } from '../../src/dos/SignerDO';
import { env } from './test-env';

type AssertionIdentity = Parameters<SignerDO['signManagerAssertion']>[0];

/** Injects sender-side RPC failures, optionally after the real signer has replied. */
export function failManagerSigning(
  error: Error,
  { failures, timing }: { failures: number; timing: 'before-dispatch' | 'after-signing' }
) {
  const attempts: { stub: DurableObjectStub<SignerDO>; identity: AssertionIdentity }[] = [];
  const signedAssertions: string[] = [];
  const legacySign = vi.fn(() => {
    throw new Error('unexpected legacy manager signer call');
  });
  const namespace = new Proxy(env.STS_SIGNER_DO, {
    get(target, property): unknown {
      if (property !== 'getByName') return Reflect.get(target, property);
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, method): unknown {
            if (method === 'signManagerToken') return legacySign;
            if (method !== 'signManagerAssertion') return Reflect.get(stub, method);
            return async (identity: AssertionIdentity) => {
              attempts.push({ stub, identity });
              const shouldFail = attempts.length <= failures;
              if (shouldFail && timing === 'before-dispatch') throw error;
              const signed = await stub.signManagerAssertion(identity);
              signedAssertions.push(signed);
              if (shouldFail) throw error;
              return signed;
            };
          },
        });
    },
  });
  return { namespace, attempts, signedAssertions, legacySign };
}
