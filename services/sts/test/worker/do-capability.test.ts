import { createHmac } from 'node:crypto';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DO_CAPABILITY_BUCKET_MS,
  clearDoCapabilityCache,
  mintDoCapability,
  mintDoCapabilityV2,
  verifyDoCapability,
  type DoCapabilityEnv,
} from '../../src/dos/capability-auth';
import type { DeployTokenMintRequest } from '../../src/dos/DeployTokenDO';
import {
  bundleObjectName,
  getBundleStub,
  getDenialStub,
  getDeployTokenStub,
  getRefresherStub,
  getSecretCrudStub,
  getTokenKeySetStub,
  getTokenSignerStub,
  secretCrudObjectName,
  tokenSignerObjectName,
} from '../../src/dos/stubs';
import { TokenSignerDO, type TokenSignRequest } from '../../src/dos/TokenSignerDO';
import { policyIndex } from '../../src/policy';
import type { PolicyIndex } from '../../src/policy/load';
import type { Policy } from '../../src/policy/schema';
import type { VersionedWorkloadBundle } from '../../src/types';
import { servedPolicies } from '../fixtures/served-policies';
import { stubOfflineNetwork } from './manager';
import {
  resetBundleObject,
  resetDenialObject,
  resetDeployTokenObject,
  resetRefresherObject,
  resetSecretCrudObject,
  resetTokenKeySetObject,
  resetTokenSignerObject,
} from './reset';
import { config, env, workerBindingDigest } from './test-env';

const configured = {
  STS_DO_CAPABILITY_KEY: 'current-key-that-is-long-enough-0123456789abcd',
  STS_DO_CAPABILITY_KEY_PREVIOUS: 'previous-key-that-is-long-enough-0123456789abc',
};

function configureCapability(instance: object): void {
  Object.defineProperty(instance, 'env', { value: { ...env, ...configured } });
}

const ATTACKER_ENV: DoCapabilityEnv = {
  STS_DO_CAPABILITY_KEY: 'attacker-held-key-that-is-long-enough-0123456789',
};
const PREVIOUS_ONLY_ENV: DoCapabilityEnv = {
  STS_DO_CAPABILITY_KEY: configured.STS_DO_CAPABILITY_KEY_PREVIOUS,
};

async function forged(doClass: string, method: string, objectName: string): Promise<string> {
  const token = await mintDoCapability(ATTACKER_ENV, doClass, method, objectName);
  if (token === undefined) throw new Error('attacker token did not mint');
  return token;
}

describe('capability verdicts', () => {
  it('binds both wire versions to the target, key and bucket', async () => {
    const now = 7 * DO_CAPABILITY_BUCKET_MS;
    const args = ['BundleDO', 'get', 'bundle'] as const;
    const expected = (version: string, hash: string) =>
      createHmac(hash, configured.STS_DO_CAPABILITY_KEY)
        .update(`sts-do-${version}\nBundleDO\nget\nbundle\n7`)
        .digest('base64url');
    const v1 = expected('v1', 'sha256');
    const v2 = await mintDoCapability(configured, ...args, now);
    if (!v2) throw new Error('Missing capability');
    expect(v2).toBe(await mintDoCapabilityV2(configured, ...args, now));
    expect(v2).toBe(`v2.${expected('v2', 'sha384')}`);
    for (const proof of [v1, v2]) {
      expect((await verifyDoCapability(configured, ...args, proof, now)).mode).toBe('verified');
      expect((await verifyDoCapability(ATTACKER_ENV, ...args, proof, now)).mode).toBe('refused');
      const changed = await verifyDoCapability(configured, 'BundleDO', 'get', 'other', proof, now);
      expect(changed.mode).toBe('refused');
    }
    for (const proof of [
      v1.slice(1),
      `v2.${v1}`,
      v2.slice(3),
      v2.slice(0, -1),
      `v1.${v2.slice(3)}`,
    ]) {
      expect((await verifyDoCapability(configured, ...args, proof, now)).mode).toBe('refused');
    }
  });

  const now = 1_700_000_100_000;

  it.each(['http://localhost:8825', 'http://localhost:8825///', 'https://sts.sts-test.invalid'])(
    'allows absent capability keys for %s in development',
    async issuer => {
      const unkeyed = { STS_ENVIRONMENT: 'development', STS_ISSUER: issuer };
      await expect(
        mintDoCapability(unkeyed, 'BundleDO', 'getBundle', 'development:o11y', now)
      ).resolves.toBeUndefined();
      await expect(
        verifyDoCapability(unkeyed, 'BundleDO', 'getBundle', 'development:o11y', undefined, now)
      ).resolves.toEqual({ mode: 'legacy', reason: 'unconfigured' });
    }
  );

  it.each([
    {},
    { STS_ENVIRONMENT: 'production', STS_ISSUER: 'https://sts.kilo-sts.dev' },
    { STS_ENVIRONMENT: 'production', STS_ISSUER: 'http://localhost:8825' },
    { STS_ENVIRONMENT: 'development', STS_ISSUER: 'https://sts.example.test' },
  ])('refuses absent capability keys outside local/test development: %j', async unkeyed => {
    await expect(
      mintDoCapability(unkeyed, 'BundleDO', 'getBundle', 'production:o11y', now)
    ).rejects.toThrow('missing');
    await expect(
      verifyDoCapability(unkeyed, 'BundleDO', 'getBundle', 'production:o11y', undefined, now)
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('refuses an absent token when either key is configured', async () => {
    for (const keys of [configured, PREVIOUS_ONLY_ENV]) {
      await expect(
        verifyDoCapability(keys, 'DeployTokenDO', 'mint', 'production', undefined, now)
      ).resolves.toEqual({ mode: 'refused' });
    }
  });

  it('fails closed on a malformed current or previous key', async () => {
    for (const malformed of [
      { STS_DO_CAPABILITY_KEY: '' },
      { STS_DO_CAPABILITY_KEY: 'too-short' },
      { STS_DO_CAPABILITY_KEY: 'x'.repeat(513) },
      {
        STS_DO_CAPABILITY_KEY: configured.STS_DO_CAPABILITY_KEY,
        STS_DO_CAPABILITY_KEY_PREVIOUS: 'too-short',
      },
    ] as const) {
      await expect(
        mintDoCapability(malformed, 'DeployTokenDO', 'mint', 'production', now)
      ).rejects.toThrow('malformed');
      await expect(
        verifyDoCapability(malformed, 'DeployTokenDO', 'mint', 'production', undefined, now)
      ).resolves.toEqual({ mode: 'refused' });
    }
    // Even a token minted under the good current key must not verify while the
    // configured previous key is malformed: mis-provisioning never downgrades to legacy.
    const good = await mintDoCapability(configured, 'DeployTokenDO', 'mint', 'production', now);
    await expect(
      verifyDoCapability(
        {
          STS_DO_CAPABILITY_KEY: configured.STS_DO_CAPABILITY_KEY,
          STS_DO_CAPABILITY_KEY_PREVIOUS: 'bad',
        },
        'DeployTokenDO',
        'mint',
        'production',
        good,
        now
      )
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('refuses forged and malformed tokens', async () => {
    const good = await mintDoCapability(configured, 'DeployTokenDO', 'mint', 'production', now);
    await expect(
      verifyDoCapability(configured, 'DeployTokenDO', 'mint', 'production', good, now)
    ).resolves.toEqual({ mode: 'verified' });
    const bad = await mintDoCapability(ATTACKER_ENV, 'DeployTokenDO', 'mint', 'production', now);
    await expect(
      verifyDoCapability(configured, 'DeployTokenDO', 'mint', 'production', bad, now)
    ).resolves.toEqual({ mode: 'refused' });
    await expect(
      verifyDoCapability(configured, 'DeployTokenDO', 'mint', 'production', 'not-a-token', now)
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('binds class, method and object name, and only the neighbouring buckets', async () => {
    const token = await mintDoCapability(
      configured,
      'BundleDO',
      'getBundle',
      'production:o11y',
      now
    );
    for (const [doClass, method, objectName] of [
      ['DeployTokenDO', 'mint', 'production'],
      ['BundleDO', 'putBundleV2', 'production:o11y'],
      ['BundleDO', 'getBundle', 'production:other'],
    ] as const) {
      await expect(
        verifyDoCapability(configured, doClass, method, objectName, token, now)
      ).resolves.toEqual({
        mode: 'refused',
      });
    }
    await expect(
      verifyDoCapability(
        configured,
        'BundleDO',
        'getBundle',
        'production:o11y',
        token,
        now + DO_CAPABILITY_BUCKET_MS
      )
    ).resolves.toEqual({ mode: 'verified' });
    await expect(
      verifyDoCapability(
        configured,
        'BundleDO',
        'getBundle',
        'production:o11y',
        token,
        now + 2 * DO_CAPABILITY_BUCKET_MS
      )
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('verifies a token minted under the previous key during rotation', async () => {
    const token = await mintDoCapability(
      { STS_DO_CAPABILITY_KEY: configured.STS_DO_CAPABILITY_KEY_PREVIOUS },
      'TokenSignerDO',
      'mint',
      'production:0',
      now
    );
    await expect(
      verifyDoCapability(configured, 'TokenSignerDO', 'mint', 'production:0', token, now)
    ).resolves.toEqual({ mode: 'verified' });
  });

  describe('capability MAC cache', () => {
    const args = ['BundleDO', 'getBundle', 'production:o11y'] as const;

    beforeEach(() => {
      clearDoCapabilityCache();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      clearDoCapabilityCache();
    });

    it('reuses cached MACs across mint and verify within a bucket', async () => {
      const sign = vi.spyOn(crypto.subtle, 'sign');
      const token = await mintDoCapability(configured, ...args, now);
      expect(sign).toHaveBeenCalledTimes(1);
      await expect(mintDoCapability(configured, ...args, now)).resolves.toBe(token);
      expect(sign).toHaveBeenCalledTimes(1);
      await expect(verifyDoCapability(configured, ...args, token, now)).resolves.toEqual({
        mode: 'verified',
      });
      expect(sign).toHaveBeenCalledTimes(1);
      await expect(
        verifyDoCapability(configured, ...args, token, now + DO_CAPABILITY_BUCKET_MS)
      ).resolves.toEqual({ mode: 'verified' });
      expect(sign).toHaveBeenCalledTimes(2);
    });

    it('checks the current bucket before neighbouring buckets', async () => {
      const token = await mintDoCapability(configured, ...args, now);
      clearDoCapabilityCache();
      const sign = vi.spyOn(crypto.subtle, 'sign');
      await expect(verifyDoCapability(configured, ...args, token, now)).resolves.toEqual({
        mode: 'verified',
      });
      expect(sign).toHaveBeenCalledTimes(1);
    });

    it('expires cached MACs after three bucket widths', async () => {
      let clock = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const sign = vi.spyOn(crypto.subtle, 'sign');
      await mintDoCapability(configured, ...args, now);
      await mintDoCapability(configured, ...args, now);
      expect(sign).toHaveBeenCalledTimes(1);
      clock += 3 * DO_CAPABILITY_BUCKET_MS;
      await mintDoCapability(configured, ...args, now);
      expect(sign).toHaveBeenCalledTimes(2);
    });

    it('bounds cache capacity by evicting the oldest entries', async () => {
      const sign = vi.spyOn(crypto.subtle, 'sign');
      for (let index = 0; index < 300; index += 1) {
        await mintDoCapability(configured, 'BundleDO', 'getBundle', `bounded:${index}`, now);
      }
      expect(sign).toHaveBeenCalledTimes(300);
      sign.mockClear();
      await mintDoCapability(configured, 'BundleDO', 'getBundle', 'bounded:0', now);
      expect(sign).toHaveBeenCalledTimes(1);
      await mintDoCapability(configured, 'BundleDO', 'getBundle', 'bounded:299', now);
      expect(sign).toHaveBeenCalledTimes(1);
    });

    it('can be cleared explicitly', async () => {
      const sign = vi.spyOn(crypto.subtle, 'sign');
      await mintDoCapability(configured, ...args, now);
      await mintDoCapability(configured, ...args, now);
      expect(sign).toHaveBeenCalledTimes(1);
      clearDoCapabilityCache();
      await mintDoCapability(configured, ...args, now);
      expect(sign).toHaveBeenCalledTimes(2);
    });

    const uncachedVerification = (env: DoCapabilityEnv) =>
      verifyDoCapability(env, 'BundleDO', 'getBundle', 'production:o11y', undefined, now);

    // Reading the key fields from `env` is a structural work counter: a cache hit only derives the
    // config cache key (one read per key field), while a miss parses the keys again.
    function countedEnv(base: DoCapabilityEnv, reads: { count: number }): DoCapabilityEnv {
      const env: DoCapabilityEnv = {};
      for (const field of [
        'STS_DO_CAPABILITY_KEY',
        'STS_DO_CAPABILITY_KEY_PREVIOUS',
        'STS_ENVIRONMENT',
        'STS_ISSUER',
      ] as const) {
        Object.defineProperty(env, field, {
          enumerable: true,
          get() {
            reads.count += 1;
            return base[field];
          },
        });
      }
      return env;
    }

    it('reuses parsed key configuration across mint and verify calls', async () => {
      const reads = { count: 0 };
      const env = countedEnv(configured, reads);
      await expect(uncachedVerification(env)).resolves.toEqual({ mode: 'refused' });
      expect(reads.count).toBe(4);
      const token = await mintDoCapability(env, ...args, now);
      expect(reads.count).toBe(6);
      await expect(verifyDoCapability(env, ...args, token, now)).resolves.toEqual({
        mode: 'verified',
      });
      expect(reads.count).toBe(8);
    });

    it('re-parses immediately when keys rotate or become malformed', async () => {
      const reads = { count: 0 };
      await uncachedVerification(countedEnv(configured, reads));
      expect(reads.count).toBe(4);
      const rotated = {
        STS_DO_CAPABILITY_KEY: 'rotated-key-that-is-long-enough-0123456789abcd',
        STS_DO_CAPABILITY_KEY_PREVIOUS: configured.STS_DO_CAPABILITY_KEY,
      };
      await uncachedVerification(countedEnv(rotated, reads));
      expect(reads.count).toBe(8);
      const malformed = { ...configured, STS_DO_CAPABILITY_KEY_PREVIOUS: 'too-short' };
      await expect(uncachedVerification(countedEnv(malformed, reads))).resolves.toEqual({
        mode: 'refused',
      });
      expect(reads.count).toBe(12);
      await uncachedVerification(countedEnv(configured, reads));
      expect(reads.count).toBe(14);
    });

    it('expires cached key configuration after three bucket widths', async () => {
      let clock = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const reads = { count: 0 };
      const env = countedEnv(configured, reads);
      await uncachedVerification(env);
      expect(reads.count).toBe(4);
      clock += 3 * DO_CAPABILITY_BUCKET_MS;
      await uncachedVerification(env);
      expect(reads.count).toBe(8);
    });

    it('bounds cached key configuration by evicting the oldest entries', async () => {
      const reads = { count: 0 };
      const configFor = (index: number): DoCapabilityEnv =>
        countedEnv(
          {
            STS_DO_CAPABILITY_KEY: `current-key-${String(index).padStart(2, '0')}-long-enough-0123456789`,
          },
          reads
        );
      for (let index = 0; index < 16; index += 1) {
        await uncachedVerification(configFor(index));
      }
      expect(reads.count).toBe(64);
      await uncachedVerification(configFor(0));
      expect(reads.count).toBe(66);
      await uncachedVerification(configFor(16));
      expect(reads.count).toBe(70);
      await uncachedVerification(configFor(0));
      expect(reads.count).toBe(74);
    });

    it('clears cached key configuration explicitly', async () => {
      const reads = { count: 0 };
      const env = countedEnv(configured, reads);
      await uncachedVerification(env);
      expect(reads.count).toBe(4);
      clearDoCapabilityCache();
      await uncachedVerification(env);
      expect(reads.count).toBe(8);
    });
  });
});

describe('token signer capability gate', () => {
  const signer = () => getTokenSignerStub(env, config, 0);
  const signerName = tokenSignerObjectName(config, 0);

  function signRequest(): TokenSignRequest {
    return {
      environment: config.environment,
      workload: 'probe',
      identity: 'worker-binding',
      attestationExp: null,
      request: { tokens: [{ audience: 'aud-1', scope: 'aud-1:read' }] },
    };
  }

  function auditRowCount(): Promise<number> {
    return runInDurableObject(
      signer(),
      (_instance, state) =>
        state.storage.sql.exec<{ count: number }>('SELECT count(*) AS count FROM audit_event').one()
          .count
    );
  }

  beforeEach(async () => {
    stubOfflineNetwork();
    await resetTokenSignerObject(signer());
    await runInDurableObject(signer(), configureCapability);
    TokenSignerDO.scopeRegistryOverride = { 'aud-1': { scopes: ['aud-1:read'] } };
    const probePolicy: Policy = {
      workload: 'probe',
      environments: ['development', 'production'],
      identity: { kind: 'worker-binding' },
      secrets: [],
      audiences: ['aud-1'],
      scopes: ['aud-1:read'],
      localOnlySecrets: [],
      sharedFolder: undefined,
      dynamic: [],
      environmentGrants: {},
    };
    TokenSignerDO.policyIndexOverride = {
      get: (_env: string, workload: string) => (workload === 'probe' ? probePolicy : null),
      forIdentity: () => [],
      snapshot: () => [],
      all: () => [probePolicy],
    } as unknown as PolicyIndex;
  });

  afterEach(() => {
    TokenSignerDO.policyIndexOverride = null;
    TokenSignerDO.scopeRegistryOverride = null;
    vi.restoreAllMocks();
  });

  it('refuses a missing capability and signs with the current and previous keys', async () => {
    await expect(signer().mint(signRequest())).resolves.toEqual({ status: 'unavailable' });
    await expect(auditRowCount()).resolves.toBe(0);
    const valid = await mintDoCapability(configured, 'TokenSignerDO', 'mint', signerName);
    await expect(signer().mint(signRequest(), valid)).resolves.toMatchObject({ status: 'signed' });
    const previous = await mintDoCapability(PREVIOUS_ONLY_ENV, 'TokenSignerDO', 'mint', signerName);
    await expect(signer().mint(signRequest(), previous)).resolves.toMatchObject({
      status: 'signed',
    });
  });

  it('refuses a forged capability before signing or auditing anything', async () => {
    await expect(
      signer().mint(signRequest(), await forged('TokenSignerDO', 'mint', signerName))
    ).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(auditRowCount()).resolves.toBe(0);
  });

  it('refuses a capability minted for another object and method (cross-DO replay)', async () => {
    const bundleToken = await mintDoCapability(
      configured,
      'BundleDO',
      'getBundle',
      bundleObjectName(config.environment, 'o11y')
    );
    await expect(signer().mint(signRequest(), bundleToken)).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(auditRowCount()).resolves.toBe(0);
  });
});

describe('bundle capability gate', () => {
  const stub = () => getBundleStub(env, config, 'o11y');
  const objectName = bundleObjectName(config.environment, 'o11y');

  async function bundle(generation: number): Promise<VersionedWorkloadBundle> {
    return {
      workload: 'o11y',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'capability-probe', version: 1, id: 'id-1' } },
      missing: [],
      fetchedAt: new Date().toISOString(),
      policyHash: await servedPolicies.workloadHash('development', 'o11y'),
      stale: false,
      generation,
    };
  }

  function bundleRowCount(): Promise<number> {
    return runInDurableObject(
      stub(),
      (_instance, state) =>
        state.storage.sql.exec<{ count: number }>('SELECT count(*) AS count FROM bundle').one()
          .count
    );
  }

  beforeEach(async () => {
    stubOfflineNetwork();
    await resetRefresherObject(getRefresherStub(env, config));
    await resetBundleObject(stub());
    await runInDurableObject(stub(), configureCapability);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a forged put with zero state mutation, then serves the valid put', async () => {
    await expect(
      stub().putBundleV2(
        await bundle(1),
        undefined,
        await forged('BundleDO', 'putBundleV2', objectName)
      )
    ).resolves.toEqual({ status: 'mismatch' });
    await expect(bundleRowCount()).resolves.toBe(0);

    const validPut = await mintDoCapability(configured, 'BundleDO', 'putBundleV2', objectName);
    await expect(stub().putBundleV2(await bundle(1), undefined, validPut)).resolves.toMatchObject({
      status: 'stored',
    });
    await expect(bundleRowCount()).resolves.toBe(1);
  });

  it('refuses a forged read and serves a valid one', async () => {
    const validPut = await mintDoCapability(configured, 'BundleDO', 'putBundleV2', objectName);
    await stub().putBundleV2(await bundle(1), undefined, validPut);
    await expect(
      stub().getBundle(
        'o11y',
        'development',
        {},
        null,
        workerBindingDigest,
        await forged('BundleDO', 'getBundle', objectName)
      )
    ).resolves.toMatchObject({ status: 'unavailable', reason: 'internal' });
    const validGet = await mintDoCapability(configured, 'BundleDO', 'getBundle', objectName);
    await expect(
      stub().getBundle('o11y', 'development', {}, null, workerBindingDigest, validGet)
    ).resolves.toMatchObject({
      status: 'ok',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'capability-probe' } },
    });
  });

  it('refuses workload substitution: a token for another workload never opens this object', async () => {
    // The object verifies against its own name (`ctx.id.name`), not the workload the
    // caller claims, so even a genuine token minted for another workload's object is
    // refused here on every BundleDO method — and so is naming that workload at all.
    const otherName = bundleObjectName(config.environment, 'uts');
    await expect(
      stub().getBundle(
        'uts',
        'development',
        {},
        null,
        workerBindingDigest,
        await mintDoCapability(configured, 'BundleDO', 'getBundle', otherName)
      )
    ).resolves.toMatchObject({ status: 'unavailable', reason: 'internal' });
    await expect(
      stub().putBundleV2(
        { ...(await bundle(1)), workload: 'uts' },
        undefined,
        await mintDoCapability(configured, 'BundleDO', 'putBundleV2', otherName)
      )
    ).resolves.toEqual({ status: 'mismatch' });
    await expect(
      stub().touchBundleV2(
        {
          workload: 'uts',
          expectedPolicyHash: 'hash',
          expectedEtag: 'etag',
          generation: 1,
          fetchedAt: new Date().toISOString(),
          stale: false,
        },
        undefined,
        await mintDoCapability(configured, 'BundleDO', 'touchBundleV2', otherName)
      )
    ).resolves.toEqual({ status: 'miss' });
    await expect(bundleRowCount()).resolves.toBe(0);
  });
});

describe('throwing capability refusals', () => {
  beforeEach(async () => {
    stubOfflineNetwork();
    await resetDenialObject(getDenialStub(env, config));
    await resetTokenKeySetObject(getTokenKeySetStub(env, config));
    await runInDurableObject(getDenialStub(env, config), configureCapability);
    await runInDurableObject(getTokenKeySetStub(env, config), configureCapability);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DenialDO.record refuses forged tokens explicitly so the buffer retries instead of dropping the batch', async () => {
    const sample = [
      {
        denial: {
          channel: 'http' as const,
          actor: 'test-actor',
          claims: {},
          reason: 'unknown_workload' as const,
        },
        count: 1,
        overflow: false,
        minute: new Date().toISOString().slice(0, 16),
      },
    ];
    await expect(
      getDenialStub(env, config).record(
        sample,
        await forged('DenialDO', 'record', config.environment)
      )
    ).resolves.toEqual({ ok: false, reason: 'capability_refused' });
    const valid = await mintDoCapability(configured, 'DenialDO', 'record', config.environment);
    await expect(getDenialStub(env, config).record(sample, valid)).resolves.toEqual({ ok: true });
  });

  it('TokenKeySetDO.invalidate refuses forged tokens explicitly so the signer logs and retries', async () => {
    await expect(
      getTokenKeySetStub(env, config).invalidate(
        0,
        await forged('TokenKeySetDO', 'invalidate', config.environment)
      )
    ).resolves.toEqual({ ok: false, reason: 'capability_refused' });
    const valid = await mintDoCapability(
      configured,
      'TokenKeySetDO',
      'invalidate',
      config.environment
    );
    await expect(getTokenKeySetStub(env, config).invalidate(0, valid)).resolves.toEqual({
      ok: true,
    });
  });
});

describe('secret-crud capability gate', () => {
  const stub = () => getSecretCrudStub(env, config);
  const objectName = secretCrudObjectName(config);

  beforeEach(async () => {
    stubOfflineNetwork();
    await resetSecretCrudObject(stub());
    await runInDurableObject(stub(), configureCapability);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a forged submit with zero ledger rows and accepts a valid one', async () => {
    const params = {
      id: crypto.randomUUID(),
      operation: 'update' as const,
      folder: '/workloads/fly-app',
      key: 'CAPABILITY_KEY',
      reasonCode: 'key_rotation' as const,
      ticketRef: 'PR#1',
      requesterSub: 'requester',
      now: Date.now(),
    };
    await expect(
      stub().submit(params, await forged('SecretCrudDO', 'submit', objectName))
    ).resolves.toEqual({ ok: false, reason: 'not_configured' });
    const rows = await runInDurableObject(
      stub(),
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>('SELECT count(*) AS count FROM secret_change_requests')
          .one().count
    );
    expect(rows).toBe(0);

    const valid = await mintDoCapability(configured, 'SecretCrudDO', 'submit', objectName);
    await expect(stub().submit(params, valid)).resolves.toMatchObject({ ok: true });
    const listValid = await mintDoCapability(configured, 'SecretCrudDO', 'list', objectName);
    await expect(
      stub().list({ staffSub: 'requester', now: Date.now(), limit: 10 }, listValid)
    ).resolves.toMatchObject({ requests: [expect.objectContaining({ id: params.id })] });
    await expect(
      stub().list(
        { staffSub: 'requester', now: Date.now(), limit: 10 },
        await forged('SecretCrudDO', 'list', objectName)
      )
    ).resolves.toEqual({ reason: 'not_configured' });
  });
});

describe('deploy-token capability gate', () => {
  const stub = () => getDeployTokenStub(env, config);

  beforeEach(async () => {
    stubOfflineNetwork();
    await resetDeployTokenObject(stub());
    await runInDurableObject(stub(), configureCapability);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a forged mint before the policy check and any token row', async () => {
    const grant = policyIndex.get('production', 'ci-deploy-cloud')?.dynamic[0];
    if (grant === undefined || grant.grant !== 'cloudflare-deploy')
      throw new Error('no shipped grant');
    const request: DeployTokenMintRequest = {
      environment: 'development',
      caller: {
        workload: 'ci-deploy-unknown',
        identity: 'github',
        channel: 'http',
        run: {
          jobWorkflowRef: 'acme/bouncer/.github/workflows/deploy.yml@refs/heads/main',
          runId: '1',
        },
      },
      grant,
      requestedAt: Date.now(),
    };
    // Forged: refused at the capability gate, before the compiled-grant check runs at all.
    await expect(
      stub().mint(request, await forged('DeployTokenDO', 'mint', config.environment))
    ).resolves.toMatchObject({
      status: 'unavailable',
    });
    const rows = await runInDurableObject(
      stub(),
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>('SELECT count(*) AS count FROM deploy_token')
          .one().count
    );
    expect(rows).toBe(0);
    // Valid: passes the gate and reaches the object's own grant check.
    const valid = await mintDoCapability(configured, 'DeployTokenDO', 'mint', config.environment);
    await expect(stub().mint(request, valid)).resolves.toEqual({
      status: 'refused',
      reason: 'grant_not_allowed',
    });
  });
});
