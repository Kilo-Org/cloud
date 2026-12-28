import {
  BROKER_CALLER_BUCKET_MS,
  mintBrokerCallerProof,
  type BrokerMethod,
  type BundleResult,
  type MintRequest,
} from '@kilocode/sts-contracts';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { SecretsBroker } from '../fixtures/worker';
import { serveBundle } from '../../src/broker';
import { BUNDLE_OBJECT_DEADLINE_MS, BUNDLE_OBJECT_RETRY_AFTER_SECONDS } from '../../src/constants';
import { clearDoCapabilityCache, mintDoCapability } from '../../src/dos/capability-auth';
import type { BundleDO } from '../../src/dos/BundleDO';
import { loadPolicies } from '../../src/policy/load';
import { getBundleStub, getDenialStub } from '../../src/dos/stubs';
import { servedPolicies } from '../fixtures/served-policies';
import { stubOfflineNetwork } from './manager';
import { resetBundleObject, resetDenialObject } from './reset';
import { config, env, fixtureBrokerEnv, fixtureBrokerProof } from './test-env';
import type { Env } from '../../src/env';

const O11Y_BROKER_KEY = 'o11y-broker-key-that-is-long-enough-0123456789';

function callerKeysEnv(keys: Record<string, string>): Env {
  // Copy through descriptors so a non-enumerable binding of the runtime env survives.
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(env)), {
    STS_BROKER_CALLER_HMAC_KEYS: JSON.stringify(keys),
  }) as Env;
}

function toBase64url(bytes: Uint8Array): string {
  const binString = Array.from(bytes, byte => String.fromCodePoint(byte)).join('');
  return btoa(binString).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Pre-bound canonical text, used only to mint proofs for arguments outside the current bounds. */
function unboundedCanonicalArgument(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from(value, unboundedCanonicalArgument).join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const members = Object.entries(value)
        .filter(([, member]) => member !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, member]) => `${JSON.stringify(key)}:${unboundedCanonicalArgument(member)}`);
      return `{${members.join(',')}}`;
    }
  }
  throw new TypeError('a broker RPC argument is not plain data');
}

async function mintUnboundedProof(
  key: string,
  method: BrokerMethod,
  caller: string,
  args: readonly unknown[]
): Promise<string> {
  const encoder = new TextEncoder();
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(unboundedCanonicalArgument(args)))
  );
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-384' },
    false,
    ['sign']
  );
  const bucket = Math.floor(Date.now() / BROKER_CALLER_BUCKET_MS);
  const message = `v3\nSecretsBroker\n${method}\n${config.environment}\n${caller}\n${bucket}\n${toBase64url(digest)}`;
  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message)));
  return `v3.${toBase64url(tag)}`;
}

function argumentBoundViolations(): unknown[] {
  let deeplyNested: unknown = 'leaf';
  for (let depth = 0; depth < 12; depth += 1) deeplyNested = { next: deeplyNested };
  let shared: unknown = { leaf: 'x' };
  for (let level = 0; level < 5; level += 1) {
    shared = { a: shared, b: shared, c: shared };
  }
  const wide: Record<string, undefined> = {};
  for (let index = 0; index < 257; index += 1) wide[`key-${index}`] = undefined;
  return [
    deeplyNested,
    shared,
    new Array(257),
    wide,
    'x'.repeat(20_000),
    { ['k'.repeat(20_000)]: 1 },
    '\n'.repeat(8192),
  ];
}

beforeEach(async () => {
  stubOfflineNetwork();
  await resetBundleObject(getBundleStub(env, config, 'o11y'));
});

afterEach(() => {
  vi.useRealTimers();
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

/** Puts a stand-in for the o11y bundle object whose `getBundle` answers with `answer`. */
function standInBundleObject(answer: () => Promise<BundleResult>): void {
  const namespace = env.STS_BUNDLE_DO;
  const getByName = namespace.getByName.bind(namespace);
  vi.spyOn(namespace, 'getByName').mockImplementation(
    name =>
      ({ id: getByName(name).id, getBundle: answer }) as unknown as DurableObjectStub<BundleDO>
  );
}

const OK_BUNDLE: BundleResult = {
  status: 'ok',
  workload: 'o11y',
  environment: 'development',
  etag: '"etag-for-the-stand-in"',
  stale: false,
  fetchedAt: new Date(0).toISOString(),
  secrets: {},
  missing: [],
};

/** The ExecutionContext a SecretsBroker binding with `props: { caller }` gives the entrypoint. */
function bindingContext(caller: string): ExecutionContext {
  const ctx: Pick<ExecutionContext, 'props' | 'waitUntil' | 'passThroughOnException'> = {
    props: { caller },
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  };
  return ctx as ExecutionContext;
}

const bundleBrokerEnv = fixtureBrokerEnv('o11y', 'not-a-workload');
const bundleProof = () => fixtureBrokerProof('getBundle', 'o11y');

describe('hop parallelization', () => {
  it('starts capability minting while the policy identity digest is still pending', async () => {
    const capabilityKey = 'parallel-capability-key-that-is-long-enough-0123456789';
    const hopEnv = Object.assign(
      Object.defineProperties({}, Object.getOwnPropertyDescriptors(env)),
      { STS_DO_CAPABILITY_KEY: capabilityKey }
    ) as Env;
    const policies = loadPolicies({
      'hop-parallel.yaml': `
workload: hop-parallel
environments: [development]
identity:
  kind: worker-binding
secrets: []
`,
    });
    await mintDoCapability(hopEnv, 'BundleDO', 'getBundle', 'development:hop-parallel');
    clearDoCapabilityCache();
    standInBundleObject(async () => OK_BUNDLE);

    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    const originalSign = crypto.subtle.sign.bind(crypto.subtle);
    const digestGate = Promise.withResolvers<void>();
    let gatedDigest = false;
    let digestReleased = false;
    let signedBeforeDigestReleased = false;
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      if (!gatedDigest) {
        gatedDigest = true;
        await digestGate.promise;
      }
      return await originalDigest(algorithm, data);
    });
    vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
      if (!digestReleased) signedBeforeDigestReleased = true;
      return await originalSign(...args);
    });

    const serving = serveBundle(
      hopEnv,
      config,
      'hop-parallel',
      {},
      { channel: 'worker_rpc', policies }
    );
    for (let spins = 0; spins < 50 && !signedBeforeDigestReleased; spins += 1) {
      await Promise.resolve();
    }
    digestReleased = true;
    digestGate.resolve();
    await expect(serving).resolves.toEqual(OK_BUNDLE);
    clearDoCapabilityCache();
    expect(signedBeforeDigestReleased).toBe(true);
  });
});

describe('SecretsBroker', () => {
  it('answers a plain copy and disposes the bundle object result', async () => {
    await getBundleStub(env, config, 'o11y').putBundleV2({
      workload: 'o11y',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 7, id: 'id-ae' } },
      missing: [],
      fetchedAt: new Date().toISOString(),
      policyHash: await servedPolicies.workloadHash('development', 'o11y'),
      stale: false,
      generation: 1,
    });

    // Wraps the real stub so the test sees the real RPC result and its workerd disposer.
    const disposals: Array<Mock<() => void>> = [];
    const namespace = env.STS_BUNDLE_DO;
    const getByName = namespace.getByName.bind(namespace);
    vi.spyOn(namespace, 'getByName').mockImplementation(name => {
      const real = getByName(name);
      const wrapper = {
        id: real.id,
        getBundle: async (...args: Parameters<typeof real.getBundle>) => {
          const result = await real.getBundle(...args);
          const dispose = vi.fn(result[Symbol.dispose].bind(result));
          Object.defineProperty(result, Symbol.dispose, { value: dispose, enumerable: false });
          disposals.push(dispose);
          return result;
        },
      };
      return wrapper as unknown as DurableObjectStub<BundleDO>;
    });

    const broker = new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv);
    const result = await broker.getBundle({}, await bundleProof());

    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'ae-token', version: 7 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Symbol.dispose in result).toBe(false);
    expect(disposals).toHaveLength(1);
    expect(disposals[0]).toHaveBeenCalledTimes(1);
  });

  it('answers unavailable at the deadline when the bundle object never answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = Promise.withResolvers<BundleResult>();
    const started = Promise.withResolvers<void>();
    standInBundleObject(() => {
      started.resolve();
      return pending.promise;
    });
    vi.useFakeTimers();

    const answer = new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv).getBundle(
      {},
      await bundleProof()
    );
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await started.promise;
    await vi.advanceTimersByTimeAsync(BUNDLE_OBJECT_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await answer).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });

    // A result that still arrives while the context lives is disposed.
    const dispose = vi.fn();
    pending.resolve(Object.defineProperty({ ...OK_BUNDLE }, Symbol.dispose, { value: dispose }));
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
  });

  it('logs the hop channel, elapsed time and one bounded error line', async () => {
    standInBundleObject(() => {
      throw Object.assign(new Error('rpc failed\n with internal detail'), { name: 'RpcError' });
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv).getBundle(
      {},
      await bundleProof()
    );

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });
    expect(errors).toHaveBeenCalledWith('sts: bundle object call failed', {
      workload: 'o11y',
      channel: 'worker_rpc',
      reason: 'RpcError',
      detail: 'rpc failed with internal detail',
      elapsedMs: expect.any(Number),
    });
  });

  it('hints a 5 second retry when an unconditional read loses its bundle object connection', async () => {
    let hops = 0;
    standInBundleObject(() => {
      hops++;
      throw new Error('Network connection lost.');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv).getBundle(
      {},
      await bundleProof()
    );

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: 5,
    });
    // One hop only: a delivery can already have committed its audit row, so the broker
    // must not retry inline and audit the same read twice.
    expect(hops).toBe(1);
  });

  it('keeps the 30 second hint for a conditional revalidation that loses its connection', async () => {
    standInBundleObject(() => {
      throw new Error('Network connection lost.');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // A caller sending ifNoneMatch still holds a bundle, so it is not cold and keeps 30 s.
    const result = await new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv).getBundle(
      { ifNoneMatch: '"0123456789abcdef"' },
      await bundleProof()
    );

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });
  });

  it('refuses malformed Worker RPC input before the bundle hop', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');

    // A Worker binding's request crosses RPC unchecked: the entry point parses it itself.
    const result = await new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv).getBundle(
      { ifNoneMatch: 'not-an-etag' },
      await bundleProof()
    );
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    });
    expect(getByName).not.toHaveBeenCalled();
    expect(warns).toHaveBeenCalledWith('sts: bundle request refused: it is not a bundle request', {
      caller: 'o11y',
    });
    expect(errors).not.toHaveBeenCalledWith('sts: bundle object call failed', expect.anything());
  });

  it('denies and audits an unauthorized caller before reading its malformed body', async () => {
    clearDenialBuffers();
    await resetDenialObject(getDenialStub(env, config));
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');
    const hops: Promise<unknown>[] = [];
    const ctx = {
      props: { caller: 'not-a-workload' },
      waitUntil: (hop: Promise<unknown>) => hops.push(hop),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;

    // The policy refusal comes first, so the malformed body is never read and still costs no hop.
    const result = await new SecretsBroker(ctx, bundleBrokerEnv).getBundle(
      { ifNoneMatch: 'not-an-etag' },
      await fixtureBrokerProof('getBundle', 'not-a-workload')
    );
    await Promise.all(hops);

    expect(result).toEqual({ status: 'denied', reason: 'unknown_workload' });
    expect(getByName).not.toHaveBeenCalled();
    expect(warns).not.toHaveBeenCalledWith(
      'sts: bundle request refused: it is not a bundle request',
      expect.anything()
    );
    const rows = await runInDurableObject(getDenialStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ denial: string }>('SELECT denial FROM denial_window')
        .toArray()
        .map(row => JSON.parse(row.denial))
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        channel: 'worker-binding',
        reason: 'unknown_workload',
        actor: 'not-a-workload',
        claims: {},
      })
    );
  });

  it('clears the deadline timer when the bundle object answers in time', async () => {
    standInBundleObject(async () => OK_BUNDLE);
    vi.useFakeTimers();
    const answer = await new SecretsBroker(bindingContext('o11y'), bundleBrokerEnv).getBundle(
      {},
      await bundleProof()
    );
    expect(answer).toEqual(OK_BUNDLE);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('SecretsBroker caller proof', () => {
  it('refuses a forged proof before the bundle hop and audits the denial', async () => {
    clearDenialBuffers();
    await resetDenialObject(getDenialStub(env, config));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');
    const hops: Promise<unknown>[] = [];
    const ctx = {
      props: { caller: 'o11y' },
      waitUntil: (hop: Promise<unknown>) => hops.push(hop),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;
    const forged = await mintBrokerCallerProof(
      'attacker-held-key-that-is-long-enough-0123456',
      'getBundle',
      'development',
      'o11y'
    );

    const result = await new SecretsBroker(ctx, callerKeysEnv({ o11y: O11Y_BROKER_KEY })).getBundle(
      {},
      forged
    );
    await Promise.all(hops);

    expect(result).toEqual({ status: 'denied', reason: 'identity_rejected' });
    expect(getByName).not.toHaveBeenCalled();
    const rows = await runInDurableObject(getDenialStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ denial: string }>('SELECT denial FROM denial_window')
        .toArray()
        .map(row => JSON.parse(row.denial))
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: 'bundle',
        channel: 'worker-binding',
        reason: 'identity_rejected',
        actor: 'o11y',
        claims: {},
      })
    );
  });

  it('admits a valid proof to the bundle hop', async () => {
    standInBundleObject(async () => OK_BUNDLE);
    const brokerCallerEnv = callerKeysEnv({ o11y: O11Y_BROKER_KEY });
    const proof = await mintBrokerCallerProof(O11Y_BROKER_KEY, 'getBundle', 'development', 'o11y');
    await expect(
      new SecretsBroker(bindingContext('o11y'), brokerCallerEnv).getBundle({}, proof)
    ).resolves.toEqual(OK_BUNDLE);
  });

  it('admits an argument-bound proof only with the arguments it was minted for', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    standInBundleObject(async () => OK_BUNDLE);
    const request = { ifNoneMatch: '"0123456789abcdef"' };
    const proof = await mintBrokerCallerProof(
      O11Y_BROKER_KEY,
      'getBundle',
      'development',
      'o11y',
      Date.now(),
      [request]
    );
    const broker = () =>
      new SecretsBroker(bindingContext('o11y'), callerKeysEnv({ o11y: O11Y_BROKER_KEY }));
    await expect(broker().getBundle({}, proof)).resolves.toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
    await expect(broker().getBundle(request, proof)).resolves.toEqual(OK_BUNDLE);
  });

  it('refuses an unsigned call with configured keys before the bundle hop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');
    const brokerCallerEnv = callerKeysEnv({ o11y: O11Y_BROKER_KEY });
    await expect(
      new SecretsBroker(bindingContext('o11y'), brokerCallerEnv).getBundle({})
    ).resolves.toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
    expect(getByName).not.toHaveBeenCalled();
  });

  it('refuses a forged mint proof as identity_rejected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forged = await mintBrokerCallerProof(
      'attacker-held-key-that-is-long-enough-0123456',
      'mintTokens',
      'development',
      'usage-ingest'
    );
    const result = await new SecretsBroker(
      bindingContext('usage-ingest'),
      callerKeysEnv({ 'usage-ingest': O11Y_BROKER_KEY })
    ).mintTokens({ tokens: [{ audience: 'web', scope: 'web:sts.canary' }] }, forged);
    expect(result).toEqual({ status: 'identity_rejected' });
  });

  it('refuses mint and challenge proofs bound to different RPC arguments', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const brokerCallerEnv = callerKeysEnv({
      'usage-ingest': O11Y_BROKER_KEY,
      uts: O11Y_BROKER_KEY,
    });
    const mintRequest = { tokens: [{ audience: 'web', scope: 'web:sts.canary' }] };
    const mintProof = await mintBrokerCallerProof(
      O11Y_BROKER_KEY,
      'mintTokens',
      'development',
      'usage-ingest',
      Date.now(),
      [mintRequest]
    );
    await expect(
      new SecretsBroker(bindingContext('usage-ingest'), brokerCallerEnv).mintTokens(
        { tokens: [] },
        mintProof
      )
    ).resolves.toEqual({ status: 'identity_rejected' });

    const challenge = {
      requestId: '00000000-0000-4000-8000-000000000001',
      nonceHash: 'a'.repeat(64),
    };
    const challengeProof = await mintBrokerCallerProof(
      O11Y_BROKER_KEY,
      'secretCrudChallenge',
      'development',
      'uts',
      Date.now(),
      [challenge, { includeContext: true }]
    );
    const getByName = vi.spyOn(env.STS_SECRET_CRUD_DO, 'getByName');
    await expect(
      new SecretsBroker(bindingContext('uts'), brokerCallerEnv).secretCrudChallenge(
        challenge,
        { includeContext: false },
        challengeProof
      )
    ).resolves.toBeNull();
    expect(getByName).not.toHaveBeenCalled();
  });

  it('refuses arguments outside canonical bounds before the bundle hop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_BUNDLE_DO, 'getByName');
    const brokerEnv = callerKeysEnv({ o11y: O11Y_BROKER_KEY });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const request of [...argumentBoundViolations(), cyclic]) {
      const proof =
        request === cyclic
          ? `v3.${'A'.repeat(64)}`
          : await mintUnboundedProof(O11Y_BROKER_KEY, 'getBundle', 'o11y', [request]);
      await expect(
        new SecretsBroker(bindingContext('o11y'), brokerEnv).getBundle(request, proof)
      ).resolves.toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
    expect(getByName).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith('sts: broker caller proof verified', expect.anything());
  });

  it('refuses arguments outside canonical bounds before the token signer hop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_TOKEN_SIGNER_DO, 'getByName');
    const brokerEnv = callerKeysEnv({ 'usage-ingest': O11Y_BROKER_KEY });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const request of [...argumentBoundViolations(), cyclic]) {
      const proof =
        request === cyclic
          ? `v3.${'A'.repeat(64)}`
          : await mintUnboundedProof(O11Y_BROKER_KEY, 'mintTokens', 'usage-ingest', [request]);
      await expect(
        new SecretsBroker(bindingContext('usage-ingest'), brokerEnv).mintTokens(
          request as MintRequest,
          proof
        )
      ).resolves.toEqual({ status: 'identity_rejected' });
    }
    expect(getByName).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith('sts: broker caller proof verified', expect.anything());
  });

  it('refuses arguments outside canonical bounds before the challenge ledger hop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_SECRET_CRUD_DO, 'getByName');
    const brokerEnv = callerKeysEnv({ uts: O11Y_BROKER_KEY });
    const options = { includeContext: true };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const request of [...argumentBoundViolations(), cyclic]) {
      const args = [request, options];
      const proof =
        request === cyclic
          ? `v3.${'A'.repeat(64)}`
          : await mintUnboundedProof(O11Y_BROKER_KEY, 'secretCrudChallenge', 'uts', args);
      await expect(
        new SecretsBroker(bindingContext('uts'), brokerEnv).secretCrudChallenge(
          request,
          options,
          proof
        )
      ).resolves.toBeNull();
    }
    expect(getByName).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith('sts: broker caller proof verified', expect.anything());
  });

  it('answers null for a forged challenge proof without a ledger hop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getByName = vi.spyOn(env.STS_SECRET_CRUD_DO, 'getByName');
    const forged = await mintBrokerCallerProof(
      'attacker-held-key-that-is-long-enough-0123456',
      'secretCrudChallenge',
      'development',
      'uts'
    );
    const result = await new SecretsBroker(
      bindingContext('uts'),
      callerKeysEnv({ uts: O11Y_BROKER_KEY })
    ).secretCrudChallenge(
      { requestId: '00000000-0000-4000-8000-000000000000', nonceHash: 'a'.repeat(64) },
      { includeContext: true },
      forged
    );
    expect(result).toBeNull();
    expect(getByName).not.toHaveBeenCalled();
  });
});
