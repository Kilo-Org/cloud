import { describe, expect, it } from 'vitest';
import { SecretUnavailableError } from '../src/errors';
import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_BUNDLE_ETAG,
} from '../src/testing';

const DEMO_REQUEST = {};
const DEMO_PROOF = 'proof-stub';

describe('secrets-client testing helpers', () => {
  it('builds ok bundles and counts getBundle invocations', async () => {
    const bundle = makeOkBundle('demo', { API_KEY: 'secret-1' }, ['MISSING_KEY']);
    expect(bundle.status).toBe('ok');
    expect(bundle.etag).toBe(TEST_BUNDLE_ETAG);
    expect(bundle.secrets.API_KEY).toEqual({ value: 'secret-1', version: 1 });
    expect(bundle.missing).toEqual(['MISSING_KEY']);

    const stub = makeBundleBinding(bundle);
    expect(stub.getCalls()).toBe(0);
    await stub.binding.getBundle(DEMO_REQUEST, DEMO_PROOF);
    expect(stub.getCalls()).toBe(1);
  });

  it('passes for a conformant cached fail-closed reader and fails on contract violations', async () => {
    type Name = 'A' | 'B';
    type Env = { STS?: ReturnType<typeof makeBundleBinding>['binding'] };
    const cache = new WeakMap<object, Promise<ReturnType<typeof makeOkBundle>>>();

    const readSecret = async (env: Env, name: Name): Promise<string> => {
      if (!env.STS) throw new Error('STS service binding is missing');
      let pending = cache.get(env.STS);
      if (!pending) {
        pending = env.STS.getBundle(DEMO_REQUEST, DEMO_PROOF) as Promise<
          ReturnType<typeof makeOkBundle>
        >;
        cache.set(env.STS, pending);
      }
      const bundle = await pending;
      const entry = bundle.secrets[name];
      if (!entry) throw new SecretUnavailableError('missing');
      return entry.value;
    };

    await expect(
      assertStsSecretReaderContract<Name, Env>({
        workload: 'demo',
        names: ['A', 'B'],
        readSecret,
        buildEnv: sts => ({ STS: sts }),
        noStsEnv: {},
      })
    ).resolves.toBeUndefined();

    await expect(
      assertStsSecretReaderContract<Name, Env>({
        workload: 'demo',
        names: ['A'],
        readSecret: async (env, name) => {
          if (!env.STS) throw new Error('STS service binding is missing');
          const bundle = (await env.STS.getBundle(DEMO_REQUEST, DEMO_PROOF)) as ReturnType<
            typeof makeOkBundle
          >;
          const entry = bundle.secrets[name];
          if (!entry) throw new SecretUnavailableError('missing');
          return entry.value;
        },
        buildEnv: sts => ({ STS: sts }),
        noStsEnv: {},
      })
    ).rejects.toThrow(/share 1 getBundle call/);

    // Wrong value returned must fail
    await expect(
      assertStsSecretReaderContract<Name, Env>({
        workload: 'demo',
        names: ['A'],
        readSecret: async () => 'wrong-value',
        buildEnv: sts => ({ STS: sts }),
        noStsEnv: {},
      })
    ).rejects.toThrow(/Expected A to equal "bundle-value"/);

    // Missing name throwing plain Error instead of SecretUnavailableError must fail
    await expect(
      assertStsSecretReaderContract<Name, Env>({
        workload: 'demo',
        names: ['A'],
        readSecret: async (env, name) => {
          if (!env.STS) throw new Error('STS service binding is missing');
          const bundle = (await env.STS.getBundle(DEMO_REQUEST, DEMO_PROOF)) as ReturnType<
            typeof makeOkBundle
          >;
          const entry = bundle.secrets[name];
          if (!entry) throw new Error('plain missing error');
          return entry.value;
        },
        buildEnv: sts => ({ STS: sts }),
        noStsEnv: {},
      })
    ).rejects.toThrow(/reject with SecretUnavailableError/);

    // Silent fallback when STS binding is missing must fail closed
    await expect(
      assertStsSecretReaderContract<Name, Env>({
        workload: 'demo',
        names: ['A'],
        readSecret: async (env, name) => {
          if (!env.STS) return 'leaked-fallback';
          const bundle = (await env.STS.getBundle(DEMO_REQUEST, DEMO_PROOF)) as ReturnType<
            typeof makeOkBundle
          >;
          const entry = bundle.secrets[name];
          if (!entry) throw new SecretUnavailableError('missing');
          return entry.value;
        },
        buildEnv: sts => ({ STS: sts }),
        noStsEnv: {},
      })
    ).rejects.toThrow(/Expected missing STS binding to reject/);
  });
});
