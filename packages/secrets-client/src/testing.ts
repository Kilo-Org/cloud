import { SecretUnavailableError } from './errors';
import type { BundleBinding } from './worker';

export const TEST_BUNDLE_ETAG = '"0123456789abcdef"';
export const TEST_STS_BROKER_HMAC_KEY = 'synthetic-sts-worker-test-broker-key';

export interface OkBundleFixture {
  status: 'ok';
  workload: string;
  environment: 'production' | 'development';
  etag: string;
  stale: boolean;
  fetchedAt: string;
  secrets: Record<string, { value: string; version: number }>;
  missing: string[];
}

export function makeOkBundle(
  workload: string,
  secrets: Record<string, string>,
  missing: string[] = [],
  overrides: Partial<Pick<OkBundleFixture, 'environment' | 'etag' | 'stale' | 'fetchedAt'>> = {}
): OkBundleFixture {
  return {
    status: 'ok',
    workload,
    environment: overrides.environment ?? 'production',
    etag: overrides.etag ?? TEST_BUNDLE_ETAG,
    stale: overrides.stale ?? false,
    fetchedAt: overrides.fetchedAt ?? '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

export interface BundleBindingStub {
  binding: BundleBinding & { mintTokens: (...args: unknown[]) => Promise<never> };
  getCalls: () => number;
  getBundle: BundleBinding['getBundle'];
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
export function makeBundleBinding(
  bundleOrReply: OkBundleFixture | BundleBinding['getBundle']
): BundleBindingStub {
  let calls = 0;
  const reply: BundleBinding['getBundle'] =
    typeof bundleOrReply === 'function' ? bundleOrReply : async () => bundleOrReply;
  const getBundle: BundleBinding['getBundle'] = async (...args) => {
    calls += 1;
    return await reply(...args);
  };
  const mintTokens = async (): Promise<never> => {
    throw new Error('mintTokens not mocked in bundle binding stub');
  };
  return {
    binding: { getBundle, mintTokens },
    getCalls: () => calls,
    getBundle,
  };
}

export interface StsSecretReaderContractOptions<Name extends string, Env> {
  workload: string;
  names: readonly Name[];
  readSecret: (env: Env, name: Name) => Promise<string>;
  buildEnv: (sts: BundleBindingStub['binding']) => Env;
  noStsEnv: Env;
  missingName?: Name;
  noStsErrorPattern?: RegExp;
}

/**
 * Verify the four invariant STS bundle contract rules shared by every Worker secret reader:
 * 1. Every declared secret reads from the STS bundle in a single bundle call.
 * 2. A secret listed as missing in the bundle rejects with SecretUnavailableError.
 * 3. A production read without an STS binding fails closed.
 * 4. Repeated reads within one isolate share a single getBundle() call.
 */
export async function assertStsSecretReaderContract<Name extends string, Env>({
  workload,
  names,
  readSecret,
  buildEnv,
  noStsEnv,
  missingName = names[0],
  noStsErrorPattern = /STS service binding is missing/,
}: StsSecretReaderContractOptions<Name, Env>): Promise<void> {
  if (names.length === 0 || !missingName) {
    throw new Error('assertStsSecretReaderContract requires at least one secret name');
  }

  for (const name of names) {
    const sts = makeBundleBinding(makeOkBundle(workload, { [name]: 'bundle-value' }));
    const actual = await readSecret(buildEnv(sts.binding), name);
    if (actual !== 'bundle-value') {
      throw new Error(
        `Expected ${name} to equal "bundle-value", received ${JSON.stringify(actual)}`
      );
    }
    if (sts.getCalls() !== 1) {
      throw new Error(`Expected 1 getBundle call for ${name}, received ${String(sts.getCalls())}`);
    }
  }

  {
    const sts = makeBundleBinding(makeOkBundle(workload, {}, [missingName]));
    let rejected: unknown;
    try {
      await readSecret(buildEnv(sts.binding), missingName);
    } catch (error) {
      rejected = error;
    }
    if (!(rejected instanceof SecretUnavailableError)) {
      throw new Error(
        `Expected missing secret ${missingName} to reject with SecretUnavailableError, received ${String(rejected)}`
      );
    }
  }

  {
    let rejected: unknown;
    try {
      await readSecret(noStsEnv, names[0]);
    } catch (error) {
      rejected = error;
    }
    const message = rejected instanceof Error ? rejected.message : String(rejected);
    if (!rejected || !noStsErrorPattern.test(message)) {
      throw new Error(
        `Expected missing STS binding to reject matching ${String(noStsErrorPattern)}, received ${message}`
      );
    }
  }

  {
    const repeatedName = names[0];
    const sts = makeBundleBinding(makeOkBundle(workload, { [repeatedName]: 'bundle-cached' }));
    const env = buildEnv(sts.binding);
    const first = await readSecret(env, repeatedName);
    const second = await readSecret(env, repeatedName);
    if (first !== 'bundle-cached' || second !== 'bundle-cached') {
      throw new Error(`Expected cached isolate reads to return "bundle-cached"`);
    }
    if (sts.getCalls() !== 1) {
      throw new Error(
        `Expected repeated reads in one isolate to share 1 getBundle call, received ${String(sts.getCalls())}`
      );
    }
  }
}
