import type { SignerDO } from '../../src/dos/SignerDO';
import { env } from './test-env';

/** Inject infrastructure flags on the caller side of RPC; later attempts use the real signer. */
export function failManagerSigning(error: Error, failures: number) {
  const attempts: DurableObjectStub<SignerDO>[] = [];
  const namespace = new Proxy(env.STS_SIGNER_DO, {
    get(target, property): unknown {
      if (property !== 'getByName') return Reflect.get(target, property);
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, method): unknown {
            if (method !== 'signManagerToken') return Reflect.get(stub, method);
            return async () => {
              attempts.push(stub);
              if (attempts.length <= failures) throw error;
              return await stub.signManagerToken();
            };
          },
        });
    },
  });
  return { namespace, attempts };
}
