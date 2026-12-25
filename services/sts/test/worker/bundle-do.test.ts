import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { base64url } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bundleAuditStream,
  bundleAuditStreamPrefix,
  bundleDeliveredEvent,
  encodeBundleDeliveredSecretAttributes,
  type BundleDeliveredSecretAttributes,
} from '../../src/audit/events';
import {
  AuditLog,
  BUNDLE_DELIVERED_KEY_CHECKPOINT,
  STALE_ALARM_GRACE_MS,
  bundleDeliveredKeyValuesJson,
  projectBundleDeliveredAttributes,
  projectBundleDeliveredKeys,
  scheduleAlarmAt,
} from '../../src/audit/log';
import { computeBundleEtag } from '../../src/bundle/etag';
import {
  ServedEntrySchema,
  acceptFolderRead,
  isSecretEligible,
  resolveWorkloadSecrets,
  type FolderCopy,
} from '../../src/bundle/resolve';
import {
  BUNDLE_OBJECT_DEADLINE_MS,
  RETAINED_LAST_GOOD_MAX_MS,
  STALE_AFTER_MS,
} from '../../src/constants';
import { createEncryptionKey, sealJson } from '../../src/crypto/aes';
import { sha256Base64Url } from '../../src/crypto/hash';
import {
  AuditEventInvalidError,
  AuditEventSchema,
  BUNDLE_MAX_MISSING,
  BUNDLE_MAX_SECRETS,
  BUNDLE_MAX_SECRET_VALUE_BYTES,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import { BundleDO } from '../fixtures/worker';
import { BundleDO as StsBundleDO } from '../../src/dos/BundleDO';
import type { RefresherDO } from '../../src/dos/RefresherDO';
import { getBundleStub, getRefresherStub } from '../../src/dos/stubs';
import { servedPolicies } from '../fixtures/served-policies';
import { loadPolicies } from '../../src/policy/load';
import {
  BundleSecretsSchema,
  WorkloadBundleSchema,
  type BuildBundleRequest,
  type PutBundleResult,
  type RetainedSinceMap,
  type SecretSource,
  type VersionedFillResult,
  type VersionedWorkloadBundle,
  type WorkloadBundle,
} from '../../src/types';
import { installManager, secret, stubOfflineNetwork } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env, workerBindingDigest } from './test-env';

beforeEach(async () => {
  stubOfflineNetwork();
  // The refresher goes first: a refresh still running from the last test could otherwise push a
  // bundle, sealed with a key the bundle reset just deleted, into a cleared bundle object.
  await resetRefresherObject(getRefresherStub(env, config));
  for (const workload of ['o11y', 'audit-relay']) {
    await resetBundleObject(getBundleStub(env, config, workload));
  }
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

const O11Y_GRANTS = [
  'O11Y_CF_AE_API_TOKEN',
  'O11Y_SLACK_WEBHOOK_PAGE',
  'O11Y_SLACK_WEBHOOK_TICKET',
  'O11Y_CF_CONTAINERS_API_TOKEN',
];

function auditRows(
  stub: DurableObjectStub<BundleDO>
): Promise<{ count: number; latest: string | null }> {
  return runInDurableObject(stub, (_instance, state) => {
    const count = state.storage.sql
      .exec<{ count: number }>('SELECT count(*) AS count FROM audit_event')
      .one().count;
    const latest = state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
      .toArray()[0];
    return { count, latest: latest?.event ?? null };
  });
}

async function workloadBundle(
  secrets: Record<string, { value?: string; version: number; id?: string }>,
  options?: { stale?: boolean; policyHash?: string; missing?: string[] }
): Promise<WorkloadBundle> {
  const sealed: WorkloadBundle['secrets'] = {};
  for (const [name, entry] of Object.entries(secrets)) {
    sealed[name] = {
      value: entry.value ?? `value-for-${name}`,
      version: entry.version,
      id: entry.id ?? `id-${name}`,
    };
  }
  return {
    workload: 'o11y',
    secrets: sealed,
    missing: options?.missing ?? [],
    fetchedAt: new Date().toISOString(),
    policyHash: options?.policyHash ?? (await servedPolicies.workloadHash('development', 'o11y')),
    stale: options?.stale ?? false,
  };
}

async function read(stub: DurableObjectStub<BundleDO>, ifNoneMatch?: string) {
  return await stub.getBundle(
    'o11y',
    'development',
    ifNoneMatch ? { ifNoneMatch } : {},
    null,
    workerBindingDigest
  );
}

let seedGeneration = 0;

/** Seeds a bundle through the v2 RPC; each seed is a newer generation than the last. */
async function putBundle(
  target: {
    putBundleV2(raw: VersionedWorkloadBundle, retainedSince?: unknown): Promise<PutBundleResult>;
  },
  bundle: WorkloadBundle,
  retainedSince?: RetainedSinceMap
): Promise<PutBundleResult> {
  seedGeneration += 1;
  return await target.putBundleV2({ ...bundle, generation: seedGeneration }, retainedSince);
}

/** True when an `Object.keys` argument looks like a map of sealed bundle secrets. */
function isBundleSecretsMap(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') continue;
    const entry = (value as Record<string, unknown>)[key];
    if (typeof entry === 'object' && entry !== null && 'value' in entry && 'version' in entry) {
      return true;
    }
  }
  return false;
}

/** Counts KV reads of the `retained_since` sidecar on an object's storage. */
function spyRetainedSidecarReads(state: DurableObjectState): { count: () => number } {
  const originalGet = state.storage.kv.get.bind(state.storage.kv);
  let count = 0;
  vi.spyOn(state.storage.kv, 'get').mockImplementation((key: string) => {
    if (key === 'retained_since') count += 1;
    return originalGet(key);
  });
  return { count: () => count };
}

/** Counts `Object.keys` calls whose argument is a map of bundle secrets. */
function spySecretKeyScans(): { count: () => number } {
  const original = Object.keys;
  let count = 0;
  vi.spyOn(Object, 'keys').mockImplementation(value => {
    if (isBundleSecretsMap(value)) count++;
    return original(value);
  });
  return { count: () => count };
}

describe('bundle delivery', () => {
  it('refuses a full delivery at the unrelayed audit backlog ceiling, returning no secrets', async () => {
    StsBundleDO.maxUnrelayedRows = 1;
    try {
      const stub = getBundleStub(env, config, 'o11y');
      await runInDurableObject(stub, async (_instance, state) => {
        const object = new BundleDO(state, env);
        expect(
          await putBundle(object, await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } }))
        ).toMatchObject({ status: 'stored' });
        expect(
          await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
        ).toMatchObject({ status: 'ok' });
        // The first delivery's audit row is unrelayed, so the ceiling is now reached.
        expect(
          await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
        ).toEqual({
          status: 'unavailable',
          reason: 'audit_write_failed',
          retryAfterSeconds: expect.any(Number),
        });
      });
    } finally {
      StsBundleDO.maxUnrelayedRows = 250_000;
    }
  });
  it('refuses a full delivery past the per-minute budget without auditing it, then recovers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const budget = StsBundleDO.maxDeliveriesPerMinute;
    StsBundleDO.maxDeliveriesPerMinute = 1;
    try {
      const stub = getBundleStub(env, config, 'o11y');
      await putBundle(stub, await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } }));
      const first = await read(stub);
      if (first.status !== 'ok') throw new Error('expected a delivery');
      const refused = await read(stub);
      expect(refused).toEqual({
        status: 'unavailable',
        reason: 'internal',
        retryAfterSeconds: expect.any(Number),
      });
      expect((await auditRows(stub)).count).toBe(1);
      // A client that holds the bundle still revalidates.
      expect((await read(stub, first.etag)).status).toBe('not_modified');
      now.mockReturnValue(Date.now() + 60_000);
      expect((await read(stub)).status).toBe('ok');
    } finally {
      StsBundleDO.maxDeliveriesPerMinute = budget;
    }
  });

  it('keeps only alias provenance the current policy approves', async () => {
    const index = loadPolicies({
      'o11y.yaml': `
workload: o11y
environments: [development]
identity: { kind: worker-binding }
secrets: [PLAIN, SHARED, WRONG_TARGET, EXACT]
localOnlySecrets: [PLAIN, SHARED, WRONG_TARGET, EXACT]
environmentGrants:
  development:
    aliases: { PLAIN: CANONICAL, SHARED: CANONICAL, WRONG_TARGET: CANONICAL, EXACT: CANONICAL }
`,
    });
    class StrictBundleDO extends BundleDO {
      static override readonly policies = index;
    }
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new StrictBundleDO(state, env);
      const bundle = await workloadBundle({});
      const fixture = { value: 'fixture', version: 1, id: 'fixture' };
      bundle.secrets = {
        PLAIN: { ...fixture, source: 'own' },
        SHARED: { ...fixture, source: 'shared' },
        WRONG_TARGET: { ...fixture, source: 'own', sharedTarget: 'OTHER' },
        EXACT: { ...fixture, source: 'own', sharedTarget: 'CANONICAL' },
      };
      expect(await putBundle(object, bundle)).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        secrets: { EXACT: { value: 'fixture', version: 1 } },
        missing: ['PLAIN', 'SHARED', 'WRONG_TARGET'],
      });
    });
  });

  it('re-projects an unchanged policy sealed with an older resolver from the same folder', async () => {
    const index = loadPolicies({
      'o11y.yaml': `
workload: o11y
environments: [development]
identity: { kind: worker-binding }
secrets: [PLAIN, SHARED, EXACT]
environmentGrants:
  development:
    aliases: { PLAIN: CANONICAL, SHARED: CANONICAL, EXACT: CANONICAL }
`,
    });
    class AliasFallbackBundleDO extends BundleDO {
      static override readonly policies = index;
    }
    const oldDigest = await sha256Base64Url(
      JSON.stringify({
        bundlePolicyVersion: 1,
        workload: 'o11y',
        secrets: ['EXACT', 'PLAIN', 'SHARED'],
        aliases: ['EXACT:CANONICAL', 'PLAIN:CANONICAL', 'SHARED:CANONICAL'],
      })
    );
    const oldPolicyHash = `/workloads/o11y:${oldDigest}`;
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new AliasFallbackBundleDO(state, env);
      const bundle = await workloadBundle({}, { policyHash: oldPolicyHash });
      const fixture = { value: 'fixture', version: 1, id: 'fixture' };
      bundle.secrets = {
        PLAIN: { ...fixture, source: 'own' },
        SHARED: { ...fixture, source: 'shared' },
        EXACT: { ...fixture, source: 'own', sharedTarget: 'CANONICAL' },
      };
      expect(await putBundle(object, bundle)).toMatchObject({ status: 'stored' });
      const storedEtag = state.storage.sql
        .exec<{ etag: string }>('SELECT etag FROM bundle')
        .one().etag;
      // The policy file never changed, yet the version bump forces projection: an old etag is
      // never a 304, and the cached /shared row for an aliased name never serves.
      const served = await object.getBundle(
        'o11y',
        'development',
        { ifNoneMatch: storedEtag },
        null,
        workerBindingDigest
      );
      expect(served).toMatchObject({
        status: 'ok',
        secrets: {
          PLAIN: { value: 'fixture', version: 1 },
          EXACT: { value: 'fixture', version: 1 },
        },
        missing: ['SHARED'],
      });
      if (served.status !== 'ok') throw new Error('expected a served bundle');
      expect(served.etag).not.toBe(storedEtag);
      expect(served.secrets).not.toHaveProperty('SHARED');
    });
  });

  it('reseals a row written before alias secrets joined the sealed payload', async () => {
    const index = loadPolicies({
      'o11y.yaml': `
workload: o11y
environments: [development]
identity: { kind: worker-binding }
secrets: [O11Y_CF_AE_API_TOKEN, O11Y_KILO_GATEWAY_CLIENT_SECRET]
environmentGrants:
  development:
    aliases: { O11Y_CF_AE_API_TOKEN: CANONICAL }
`,
    });
    class AliasBundleDO extends BundleDO {
      static override readonly policies = index;
    }
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new AliasBundleDO(state, env);
      const bundle = await workloadBundle(
        { O11Y_KILO_GATEWAY_CLIENT_SECRET: { version: 1 } },
        { policyHash: await index.workloadHash('development', 'o11y') }
      );
      bundle.secrets.O11Y_CF_AE_API_TOKEN = {
        value: 'canonical-fixture',
        version: 2,
        id: 'id-canonical',
        sharedTarget: 'CANONICAL',
        source: 'own',
      };
      const keys = { sealKey: createEncryptionKey(), etagKey: createEncryptionKey() };
      const etag = await computeBundleEtag(keys.etagKey, bundle.policyHash, bundle.secrets, []);
      // The pre-upgrade row: full etag, alias omitted from the payload, name in missing.
      const sealed = await sealJson(keys.sealKey, {
        O11Y_KILO_GATEWAY_CLIENT_SECRET: bundle.secrets.O11Y_KILO_GATEWAY_CLIENT_SECRET,
      });
      state.storage.kv.put('bundle-keys', keys);
      state.storage.sql.exec(
        `INSERT INTO bundle (id, workload, environment, etag, policy_hash, fetched_at, stale, missing, iv, ciphertext)
         VALUES (1, ?, 'development', ?, ?, ?, 0, ?, ?, ?)`,
        bundle.workload,
        etag,
        bundle.policyHash,
        bundle.fetchedAt,
        JSON.stringify(['O11Y_CF_AE_API_TOKEN']),
        sealed.iv,
        sealed.ciphertext
      );

      expect(await object.putBundleV2({ ...bundle, generation: 1 })).toMatchObject({
        status: 'stored',
      });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        secrets: { O11Y_CF_AE_API_TOKEN: { value: 'canonical-fixture', version: 2 } },
        missing: [],
      });
    });
  });

  it("records a GitHub caller's workflow file, run id and attempt as flat attributes", async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const run = {
      jobWorkflowRef: 'acme/repo/.github/workflows/release.yml@refs/heads/main',
      runId: '9001',
      runAttempt: '2',
    };
    expect(await stub.getBundle('o11y', 'development', {}, run, workerBindingDigest)).toMatchObject(
      { status: 'ok' }
    );
    const attributes = JSON.parse((await auditRows(stub)).latest ?? '{}').data.attributes;
    expect(attributes).toMatchObject(run);
  });

  it('refuses a malformed run at the RPC boundary and appends no row', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const workflow = 'acme/repo/.github/workflows/release.yml@refs/heads/main';
    for (const run of [
      { jobWorkflowRef: workflow, runId: 'not-a-number' },
      { jobWorkflowRef: 'x'.repeat(600), runId: '9001' },
      { jobWorkflowRef: workflow, runId: '9001', token: 'eyJ.secret' },
    ]) {
      expect(
        await stub.getBundle('o11y', 'development', {}, run, workerBindingDigest)
      ).toMatchObject({
        status: 'unavailable',
        reason: 'internal',
      });
    }
    expect((await auditRows(stub)).count).toBe(0);
  });

  it.each(['', '/ci/o11y:'])(
    'does not serve or revalidate a copy from an unknown or different folder (%j)',
    async source => {
      installManager({ secrets: [], loginStatus: 500 });
      const stub = getBundleStub(env, config, 'o11y');
      const legacyDigest = await sha256Base64Url(
        JSON.stringify({
          bundlePolicyVersion: 2,
          workload: 'o11y',
          secrets: [...O11Y_GRANTS].sort(),
        })
      );
      const stored = await putBundle(
        stub,
        await workloadBundle(
          { O11Y_CF_AE_API_TOKEN: { version: 1, value: 'old-fixture' } },
          { policyHash: `${source}${legacyDigest}` }
        )
      );
      if (stored.status !== 'stored') throw new Error('expected stored');

      expect(await read(stub, stored.etag)).toMatchObject({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
      });
      expect((await auditRows(stub)).count).toBe(0);

      await putBundle(
        stub,
        await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1, value: 'current-fixture' } })
      );
      const refreshed = await read(stub, stored.etag);
      expect(refreshed).toMatchObject({
        status: 'ok',
        secrets: { O11Y_CF_AE_API_TOKEN: { version: 1, value: 'current-fixture' } },
      });
    }
  );

  it('serves the sealed bundle and appends one delivery row in the same call', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(
      stub,
      await workloadBundle({
        O11Y_CF_AE_API_TOKEN: { version: 3 },
        O11Y_SLACK_WEBHOOK_PAGE: { version: 5 },
      })
    );

    const result = await read(stub);
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.stale).toBe(false);
    expect(result.secrets).toEqual({
      O11Y_CF_AE_API_TOKEN: { value: 'value-for-O11Y_CF_AE_API_TOKEN', version: 3 },
      O11Y_SLACK_WEBHOOK_PAGE: { value: 'value-for-O11Y_SLACK_WEBHOOK_PAGE', version: 5 },
    });
    expect(result.etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);

    const rows = await auditRows(stub);
    expect(rows.count).toBe(1);
    expect(rows.latest).toContain('ai.kilo.sts.bundle.delivered');
    expect(rows.latest).not.toContain('value-for-');
    expect(rows.latest).not.toContain('runId');

    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ ciphertext: string; etag: string }>('SELECT ciphertext, etag FROM bundle')
        .one()
    );
    expect(stored.ciphertext).not.toContain('value-for-');
    expect(stored.etag).toBe(result.etag);
  });

  it('does not deliver or revalidate interpolation in a sealed bundle before its first refresh', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const secrets: WorkloadBundle['secrets'] = {
      O11Y_CF_AE_API_TOKEN: { value: 'prefix-${LEGACY}', id: 'legacy-row', version: 2 },
      O11Y_SLACK_WEBHOOK_PAGE: { value: 'plain-fixture', id: 'plain-row', version: 3 },
    };
    const workload = 'o11y';
    const oldDigest = await sha256Base64Url(
      JSON.stringify({ workload, secrets: [...O11Y_GRANTS].sort() })
    );
    const policyHash = `/workloads/o11y:${oldDigest}`;
    const missing = O11Y_GRANTS.filter(name => !Object.hasOwn(secrets, name)).sort();
    const keys = { sealKey: createEncryptionKey(), etagKey: createEncryptionKey() };
    const key = await crypto.subtle.importKey(
      'raw',
      base64url.decode(keys.etagKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const entries = Object.keys(secrets)
      .sort()
      .map(name => {
        const row = secrets[name];
        return [name, row.id, row.version, row.value];
      });
    const digest = await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(JSON.stringify([policyHash, entries, missing]))
    );
    const oldEtag = `"${base64url.encode(new Uint8Array(digest))}"`;
    const sealed = await sealJson(keys.sealKey, secrets);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('bundle-keys', keys);
      state.storage.sql.exec(
        `INSERT INTO bundle (id, workload, environment, etag, policy_hash, fetched_at, stale, missing, iv, ciphertext)
         VALUES (1, ?, 'development', ?, ?, ?, 0, ?, ?, ?)`,
        workload,
        oldEtag,
        policyHash,
        new Date().toISOString(),
        JSON.stringify(missing),
        sealed.iv,
        sealed.ciphertext
      );
    });

    const result = await read(stub, oldEtag);
    if (result.status !== 'ok') throw new Error(`expected a sanitized 200, got ${result.status}`);
    expect(result.etag).not.toBe(oldEtag);
    expect(result.missing).toContain('O11Y_CF_AE_API_TOKEN');
    expect(result.secrets).toEqual({
      O11Y_SLACK_WEBHOOK_PAGE: { value: 'plain-fixture', version: 3 },
    });
    expect(await read(stub)).toEqual(result);
    expect(await read(stub, result.etag)).toMatchObject({
      status: 'not_modified',
      etag: result.etag,
    });
  });

  it('returns 304 for a matching ETag and writes no audit row', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const first = await read(stub);
    if (first.status !== 'ok') throw new Error('expected ok');

    expect(await read(stub, first.etag)).toEqual({
      status: 'not_modified',
      etag: first.etag,
      stale: false,
      fetchedAt: first.fetchedAt,
    });
    await read(stub, first.etag);

    expect((await auditRows(stub)).count).toBe(1);
  });

  it('serves a stale copy with stale:true and clears the flag on the next fresh push', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }, { stale: true })
    );
    const stale = await read(stub);
    if (stale.status !== 'ok') throw new Error('expected ok');
    expect(stale.stale).toBe(true);

    const push = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    expect(push).toMatchObject({ status: 'stored', changed: false });
    const notModified = await read(stub, stale.etag);
    expect(notModified).toMatchObject({ status: 'not_modified', stale: false });
  });

  it('serves a copy older than two refresh intervals as stale, even when no read failed', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const bundle = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    await putBundle(stub, {
      ...bundle,
      fetchedAt: new Date(Date.now() - 9 * 60 * 1000).toISOString(),
    });
    const old = await read(stub);
    if (old.status !== 'ok') throw new Error('expected ok');
    expect(old.stale).toBe(true);
    expect(await read(stub, old.etag)).toMatchObject({ status: 'not_modified', stale: true });

    await putBundle(stub, {
      ...bundle,
      fetchedAt: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
    });
    expect(await read(stub, old.etag)).toMatchObject({ status: 'not_modified', stale: false });
  });

  it('fences a sealing push after a newer generation commits', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const baseline = await workloadBundle({ O11Y_SLACK_WEBHOOK_TICKET: { version: 1 } });
    const older: WorkloadBundle = {
      ...baseline,
      stale: true,
      secrets: {
        O11Y_SLACK_WEBHOOK_TICKET: { id: 'shared', value: 'older', version: 2, source: 'own' },
      },
    };
    const newer: WorkloadBundle = {
      ...older,
      stale: false,
      secrets: {
        O11Y_SLACK_WEBHOOK_TICKET: { id: 'shared', value: 'newer', version: 3, source: 'shared' },
      },
    };
    await runInDurableObject(stub, async (object, state) => {
      expect(await object.putBundleV2({ ...baseline, generation: 1 })).toMatchObject({
        status: 'stored',
      });
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      const seal = vi.spyOn(crypto.subtle, 'encrypt');
      // The delayed push seals while the newer generation commits.
      seal.mockImplementationOnce(async (...args) => {
        expect(await object.putBundleV2({ ...newer, generation: 3 })).toMatchObject({
          status: 'stored',
          changed: true,
        });
        return await encrypt(...args);
      });

      expect(await object.putBundleV2({ ...older, generation: 2 })).toEqual({
        status: 'superseded',
      });
      expect(state.storage.kv.get('bundle-generation')).toBe(3);
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        fetchedAt: newer.fetchedAt,
        stale: false,
        secrets: { O11Y_SLACK_WEBHOOK_TICKET: { value: 'newer', version: 3 } },
      });
    });
  });

  it('rejects an invalid generation before writing the bundle', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const snapshot = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    await runInDurableObject(stub, async (object, state) => {
      for (const generation of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(object.putBundleV2({ ...snapshot, generation })).rejects.toThrow();
      }
      expect(state.storage.kv.get('bundle-generation')).toBeUndefined();
      expect(state.storage.sql.exec('SELECT id FROM bundle').toArray()).toEqual([]);
    });
  });

  it('uses the generation rather than freshness, and keeps a same-ETag push', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const snapshot = await workloadBundle({
      O11Y_CF_AE_API_TOKEN: { value: 'original', version: 1 },
    });
    const earlier = new Date(Date.parse(snapshot.fetchedAt) - 1_000).toISOString();
    expect(await stub.putBundleV2({ ...snapshot, generation: 1 })).toMatchObject({
      status: 'stored',
    });
    expect(await stub.putBundleV2({ ...snapshot, fetchedAt: earlier, generation: 1 })).toEqual({
      status: 'superseded',
    });
    expect(
      await stub.putBundleV2({ ...snapshot, fetchedAt: earlier, generation: 2 })
    ).toMatchObject({ status: 'stored', changed: false });
    expect(
      await stub.putBundleV2({
        ...snapshot,
        fetchedAt: earlier,
        generation: 3,
        stale: true,
        secrets: { O11Y_CF_AE_API_TOKEN: { id: 'ae', value: 'newer', version: 2 } },
      })
    ).toMatchObject({ status: 'stored', changed: true });
    expect(await read(stub)).toMatchObject({
      status: 'ok',
      fetchedAt: earlier,
      stale: true,
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'newer', version: 2 } },
    });
  });

  it('shared folder: a stored group row under a legacy or superseded hash is projected to missing', async () => {
    const policies = loadPolicies({
      'kwf-janitor.yaml': `
workload: kwf-janitor
environments: [development]
identity:
  kind: worker-binding
secrets: [GROUP_SECRET, ALIASED_GROUP, SHARED_SECRET]
sharedFolder: /workloads/kwf
`,
    });
    class GroupProjectionBundleDO extends BundleDO {
      static override readonly policies = policies;
    }
    const stub = getBundleStub(env, config, 'kwf-janitor');
    const cases = [
      // A row sealed before the group marker existed: the untagged legacy prefix matches, but
      // the stored group value cannot be attributed to the current group.
      '/workloads/kwf-janitor:legacy-digest',
      // A group-bearing row for a superseded group hash, carrying alias metadata.
      'group:/workloads/kwf:/workloads/kwf-janitor:older-digest',
    ];
    for (const [index, policyHash] of cases.entries()) {
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec('DELETE FROM bundle');
        const keys = { sealKey: createEncryptionKey(), etagKey: createEncryptionKey() };
        // The second case carries alias metadata, which a group entry may never hold.
        const aliasMetadata = index === 1 ? { sharedTarget: 'CANONICAL' } : {};
        const secrets = {
          GROUP_SECRET: {
            value: 'group-value',
            version: 1,
            id: 'group-1',
            source: 'group' as const,
            ...aliasMetadata,
          },
          ALIASED_GROUP: {
            value: 'aliased-group-value',
            version: 1,
            id: 'group-2',
            source: 'group' as const,
            ...aliasMetadata,
          },
          SHARED_SECRET: {
            value: 'shared-value',
            version: 1,
            id: 'shared-1',
            source: 'shared' as const,
          },
        };
        const etag = await computeBundleEtag(keys.etagKey, policyHash, secrets, []);
        const sealed = await sealJson(keys.sealKey, secrets);
        state.storage.kv.put('bundle-keys', keys);
        state.storage.sql.exec(
          `INSERT INTO bundle (id, workload, environment, etag, policy_hash, fetched_at, stale, missing, iv, ciphertext)
           VALUES (1, ?, 'development', ?, ?, ?, 0, '[]', ?, ?)`,
          'kwf-janitor',
          etag,
          policyHash,
          new Date().toISOString(),
          sealed.iv,
          sealed.ciphertext
        );
        const object = new GroupProjectionBundleDO(state, env);
        const served = await object.getBundle(
          'kwf-janitor',
          'development',
          {},
          null,
          workerBindingDigest
        );
        if (served.status !== 'ok') throw new Error(`expected ok, got ${served.status}`);
        // Projection drops both group rows to missing and keeps the shared one.
        expect(served.secrets).toEqual({
          SHARED_SECRET: { value: 'shared-value', version: 1 },
        });
        expect(served.missing).toEqual(['GROUP_SECRET', 'ALIASED_GROUP']);
        expect(served.etag).not.toBe(etag);
      });
    }
  });

  it('shared folder: serves a legacy warm row, replaces it at the same generation with a tagged group row, and busts the old ETag', async () => {
    const policies = loadPolicies({
      'kwf-janitor.yaml': `
workload: kwf-janitor
environments: [development]
identity:
  kind: worker-binding
secrets: [GROUP_SECRET, SHARED_SECRET]
sharedFolder: /workloads/kwf
`,
    });
    class GroupBundleDO extends BundleDO {
      static override readonly policies = policies;
    }
    const stub = getBundleStub(env, config, 'kwf-janitor');
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DELETE FROM bundle');
      state.storage.sql.exec('DELETE FROM audit_event');
      state.storage.kv.delete('bundle-generation');
    });
    const untagged = await policies.workloadHash('development', 'kwf-janitor');
    const tagged = `group:/workloads/kwf:${untagged}`;
    const legacy: VersionedWorkloadBundle = {
      workload: 'kwf-janitor',
      secrets: {
        GROUP_SECRET: { value: 'shared-value', version: 1, id: 'shared-1', source: 'shared' },
        SHARED_SECRET: { value: 'shared-value', version: 1, id: 'shared-2', source: 'shared' },
      },
      missing: [],
      fetchedAt: new Date().toISOString(),
      policyHash: '/workloads/kwf-janitor:legacy-digest',
      stale: false,
      generation: 5,
    };
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new GroupBundleDO(state, env);
      expect(await object.putBundleV2(legacy)).toMatchObject({ status: 'stored' });
      const storedEtag = state.storage.sql
        .exec<{ etag: string }>('SELECT etag FROM bundle')
        .one().etag;
      // The opt-in serves the legacy warm row (projected), never as a 304 of the old ETag.
      const warm = await object.getBundle(
        'kwf-janitor',
        'development',
        {
          ifNoneMatch: storedEtag,
        },
        null,
        workerBindingDigest
      );
      if (warm.status !== 'ok') throw new Error(`expected ok, got ${warm.status}`);
      expect(warm.secrets.GROUP_SECRET?.value).toBe('shared-value');
      expect(warm.etag).not.toBe(storedEtag);

      const grouped: VersionedWorkloadBundle = {
        ...legacy,
        policyHash: tagged,
        secrets: {
          GROUP_SECRET: { value: 'group-value', version: 2, id: 'group-1', source: 'group' },
          SHARED_SECRET: { value: 'shared-value', version: 1, id: 'shared-2', source: 'shared' },
        },
      };
      // Lower generations stay fenced even for a current-policy rebuild.
      expect(await object.putBundleV2({ ...grouped, generation: 4 })).toEqual({
        status: 'superseded',
      });
      // The same-generation rebuild replaces the legacy row.
      expect(await object.putBundleV2(grouped)).toMatchObject({ status: 'stored' });
      const served = await object.getBundle(
        'kwf-janitor',
        'development',
        {
          ifNoneMatch: warm.etag,
        },
        null,
        workerBindingDigest
      );
      if (served.status !== 'ok') throw new Error(`expected ok, got ${served.status}`);
      expect(served.secrets.GROUP_SECRET?.value).toBe('group-value');
      expect(served.etag).not.toBe(warm.etag);
      // A second same-generation rebuild cannot replace a row already at the current hash.
      expect(
        await object.putBundleV2({
          ...grouped,
          secrets: {
            ...grouped.secrets,
            GROUP_SECRET: { value: 'other', version: 3, id: 'group-2', source: 'group' },
          },
        })
      ).toEqual({ status: 'superseded' });
      // Group payloads without the marker, or with alias metadata, are refused outright.
      expect(await object.putBundleV2({ ...grouped, generation: 6, policyHash: untagged })).toEqual(
        { status: 'mismatch' }
      );
      expect(
        await object.putBundleV2({
          ...grouped,
          generation: 6,
          secrets: {
            ...grouped.secrets,
            GROUP_SECRET: {
              value: 'x',
              version: 1,
              id: 'group-1',
              source: 'group',
              sharedTarget: 'CANONICAL',
            },
          },
        })
      ).toEqual({ status: 'mismatch' });
    });
  });

  it('shared folder: opting out never returns the group value or a 304', async () => {
    const source = (sharedFolder: boolean) => `
workload: kwf-janitor
environments: [development]
identity:
  kind: worker-binding
secrets: [GROUP_SECRET, SHARED_SECRET]
${sharedFolder ? 'sharedFolder: /workloads/kwf\n' : ''}`;
    const groupedPolicies = loadPolicies({ 'kwf-janitor.yaml': source(true) });
    const plainPolicies = loadPolicies({ 'kwf-janitor.yaml': source(false) });
    class GroupedBundleDO extends BundleDO {
      static override readonly policies = groupedPolicies;
    }
    class PlainBundleDO extends BundleDO {
      static override readonly policies = plainPolicies;
    }
    const stub = getBundleStub(env, config, 'kwf-janitor');
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DELETE FROM bundle');
      state.storage.sql.exec('DELETE FROM audit_event');
      state.storage.kv.delete('bundle-generation');
    });
    const tagged = `group:/workloads/kwf:${await groupedPolicies.workloadHash('development', 'kwf-janitor')}`;
    await runInDurableObject(stub, async (_instance, state) => {
      const grouped = new GroupedBundleDO(state, env);
      const bundle: VersionedWorkloadBundle = {
        workload: 'kwf-janitor',
        secrets: {
          GROUP_SECRET: { value: 'group-value', version: 1, id: 'group-1', source: 'group' },
        },
        missing: ['SHARED_SECRET'],
        fetchedAt: new Date().toISOString(),
        policyHash: tagged,
        stale: false,
        generation: 1,
      };
      expect(await grouped.putBundleV2(bundle)).toMatchObject({ status: 'stored' });
      const storedEtag = state.storage.sql
        .exec<{ etag: string }>('SELECT etag FROM bundle')
        .one().etag;
      const plain = new PlainBundleDO(state, env);
      const served = await plain.getBundle(
        'kwf-janitor',
        'development',
        {
          ifNoneMatch: storedEtag,
        },
        null,
        workerBindingDigest
      );
      expect(served).toMatchObject({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
      });
    });
  });

  it('delivers a value replaced under the same version with a new ETag', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'first', version: 3, id: 'id-1' } })
    );
    const before = await read(stub);
    if (before.status !== 'ok') throw new Error('expected ok');

    // Deleted and recreated in the manager: a new id and value, the version starts over.
    const recreated = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'second', version: 3, id: 'id-2' } })
    );
    expect(recreated).toMatchObject({ status: 'stored', changed: true });
    const after = await read(stub, before.etag);
    if (after.status !== 'ok') throw new Error(`expected ok, got ${after.status}`);
    expect(after.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'second', version: 3 });
    expect(after.etag).not.toBe(before.etag);

    // Same id and version, new value: still a change.
    await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'third', version: 3, id: 'id-2' } })
    );
    const third = await read(stub, after.etag);
    if (third.status !== 'ok') throw new Error(`expected ok, got ${third.status}`);
    expect(third.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('third');
  });

  it('cuts a copy built under another policy down to the current grants', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const stored = await putBundle(
      stub,
      await workloadBundle(
        { O11Y_CF_AE_API_TOKEN: { version: 1 }, REMOVED_GRANT_SECRET: { version: 1 } },
        { policyHash: '/workloads/o11y:policy-before-the-deploy' }
      )
    );
    if (stored.status !== 'stored') throw new Error('expected stored');

    const result = await read(stub, stored.etag);
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(Object.keys(result.secrets)).toEqual(['O11Y_CF_AE_API_TOKEN']);
    expect(result.missing).toEqual(O11Y_GRANTS.filter(name => name !== 'O11Y_CF_AE_API_TOKEN'));
    expect(result.etag).not.toBe(stored.etag);
    expect((await auditRows(stub)).latest).not.toContain('REMOVED_GRANT_SECRET');

    expect(await read(stub, result.etag)).toMatchObject({
      status: 'not_modified',
      etag: result.etag,
    });
  });

  it('refuses the read when the audit append fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER audit_append_fails BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'audit store unavailable'); END`
      );
    });

    const result = await read(stub);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP TRIGGER audit_append_fails');
    });

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'audit_write_failed',
      retryAfterSeconds: 30,
    });
  });

  it('denies a workload without a policy and an environment another object serves', async () => {
    const unknown = getBundleStub(env, config, 'not-a-workload');
    expect(await unknown.getBundle('not-a-workload', 'development', {})).toEqual({
      status: 'denied',
      reason: 'unknown_workload',
    });
    expect(await getBundleStub(env, config, 'o11y').getBundle('o11y', 'production', {})).toEqual({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });

  it('refuses a read whose caller policy identity digest is not this object’s policy', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    expect(await stub.getBundle('o11y', 'development', {}, null, 'A'.repeat(43))).toMatchObject({
      status: 'unavailable',
      reason: 'internal',
    });
    // An absent digest still answers (rollout: a draining older isolate sends none).
    expect((await stub.getBundle('o11y', 'development', {})).status).not.toBe('denied');
  });

  it('asks the refresher to confirm its alarm without the read waiting on it', async () => {
    // No push reached this object (the fill path stores without stamping the check), so
    // the read's own periodic check fires. A `putBundleV2` push stamps the check instead;
    // that case is pinned by the touch/push stamp test below.
    installManager({
      secrets: [
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token'),
        secret('/shared', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'gateway-secret'),
      ],
    });
    const stub = getBundleStub(env, config, 'o11y');
    const refresher = getRefresherStub(env, config);
    expect(
      await runInDurableObject(refresher, (_instance, state) => state.storage.getAlarm())
    ).toBeNull();

    expect((await read(stub)).status).toBe('ok');
    // The check runs in the bundle object's background after the read returned; nothing
    // signals its end, so this polls the refresher's alarm for up to a second.
    let alarm: number | null = null;
    for (let attempt = 0; attempt < 40 && alarm === null; attempt += 1) {
      await scheduler.wait(25);
      alarm = await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
        state.storage.getAlarm()
      );
    }
    expect(alarm).not.toBeNull();
  });

  it('stamps the refresher check on push and touch so reads skip the RPC', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const bundle = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    const pushed = await putBundle(stub, bundle);
    if (pushed.status !== 'stored') throw new Error(`expected stored, got ${pushed.status}`);
    let ensureStartedCalls = 0;
    const namespace = new Proxy(env.STS_REFRESHER_DO, {
      get(target, property) {
        if (property !== 'getByName') return Reflect.get(target, property);
        return (name: string) =>
          new Proxy(target.getByName(name), {
            get(inner, method) {
              if (method === 'ensureStarted') {
                return async () => {
                  ensureStartedCalls += 1;
                };
              }
              return Reflect.get(inner, method);
            },
          });
      },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const stale = new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace });
      // A fresh instance has never been stamped: its first read checks once.
      expect(
        (await stale.getBundle('o11y', 'development', {}, null, workerBindingDigest)).status
      ).toBe('ok');
      expect(ensureStartedCalls).toBe(1);
      const fence = state.storage.kv.get<number>('bundle-generation') ?? 0;
      expect(
        await stale.touchBundleV2({
          workload: 'o11y',
          expectedPolicyHash: bundle.policyHash,
          expectedEtag: pushed.etag,
          generation: fence + 1,
          fetchedAt: new Date().toISOString(),
          stale: false,
        })
      ).toEqual({ status: 'ok' });
      // The touch stamped the check: the next read makes no refresher RPC.
      expect(
        (await stale.getBundle('o11y', 'development', {}, null, workerBindingDigest)).status
      ).toBe('ok');
      expect(ensureStartedCalls).toBe(1);
      const pushedInstance = new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace });
      expect(await pushedInstance.putBundleV2({ ...bundle, generation: fence + 2 })).toMatchObject({
        status: 'stored',
      });
      expect(
        (await pushedInstance.getBundle('o11y', 'development', {}, null, workerBindingDigest))
          .status
      ).toBe('ok');
      expect(ensureStartedCalls).toBe(1);
    });
  });

  it('touches only freshness fields on a hit and misses on every fence mismatch', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const bundle = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    const pushed = await putBundle(stub, bundle);
    if (pushed.status !== 'stored') throw new Error(`expected stored, got ${pushed.status}`);
    const rowOf = (target: DurableObjectStub<BundleDO>) =>
      runInDurableObject(target, (_instance, state) =>
        state.storage.sql
          .exec<{ fetched_at: string; stale: number; etag: string; policyHash: string }>(
            'SELECT fetched_at, stale, etag, policy_hash AS policyHash FROM bundle WHERE id = 1'
          )
          .one()
      );
    const before = await rowOf(stub);
    const fence = await runInDurableObject(stub, (_instance, state) =>
      state.storage.kv.get<number>('bundle-generation')
    );
    if (fence === undefined) throw new Error('expected a generation fence');
    const touchedAt = new Date(Date.now() + 60_000).toISOString();
    const base = {
      workload: 'o11y',
      expectedPolicyHash: bundle.policyHash,
      expectedEtag: pushed.etag,
      generation: fence,
      fetchedAt: touchedAt,
      stale: true,
    };
    // Every fence mismatch misses and writes nothing.
    expect(await stub.touchBundleV2({ ...base, expectedEtag: 'other-etag' })).toEqual({
      status: 'miss',
    });
    expect(await stub.touchBundleV2({ ...base, expectedPolicyHash: 'other-hash' })).toEqual({
      status: 'miss',
    });
    expect(await stub.touchBundleV2({ ...base, generation: fence - 1 })).toEqual({
      status: 'miss',
    });
    expect(
      await getBundleStub(env, config, 'audit-relay').touchBundleV2({
        ...base,
        workload: 'audit-relay',
      })
    ).toEqual({ status: 'miss' });
    expect(await rowOf(stub)).toEqual(before);
    // A hit at a newer generation advances the generation fence and updates only fetchedAt and stale.
    const newerGeneration = fence + 10;
    expect(await stub.touchBundleV2({ ...base, generation: newerGeneration })).toEqual({
      status: 'ok',
    });
    expect(await rowOf(stub)).toEqual({
      fetched_at: touchedAt,
      stale: 1,
      etag: before.etag,
      policyHash: before.policyHash,
    });
    // A delayed full push from an older generation (fence < g < newerGeneration) is superseded
    // and cannot overwrite the touched row.
    const delayed = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 2 } });
    expect(await stub.putBundleV2({ ...delayed, generation: fence + 5 })).toEqual({
      status: 'superseded',
    });
    expect(await read(stub)).toMatchObject({
      status: 'ok',
      stale: true,
      fetchedAt: touchedAt,
      etag: before.etag,
    });
  });
});

describe('secret eligibility consolidation', () => {
  it('applies one predicate across local-only, alias, group, target, interpolation, and legacy rules', () => {
    const own = { value: 'plain', source: 'own' as const };
    expect(isSecretEligible({ ...own, value: 'prefix-${CANONICAL}' }, {})).toBe(false);
    expect(isSecretEligible(own, { localOnly: true })).toBe(true);
    expect(isSecretEligible({ ...own, source: 'shared' }, { localOnly: true })).toBe(false);
    expect(
      isSecretEligible(
        { ...own, sharedTarget: 'CANONICAL' },
        { localOnly: true, approvedAlias: 'CANONICAL' }
      )
    ).toBe(true);
    expect(
      isSecretEligible(
        { ...own, sharedTarget: 'OTHER' },
        { localOnly: true, approvedAlias: 'CANONICAL' }
      )
    ).toBe(false);
    expect(isSecretEligible(own, { localOnly: true, approvedAlias: 'CANONICAL' })).toBe(false);
    expect(isSecretEligible({ ...own, source: 'shared' }, { approvedAlias: 'CANONICAL' })).toBe(
      false
    );
    expect(
      isSecretEligible({ ...own, sharedTarget: 'CANONICAL' }, { approvedAlias: 'CANONICAL' })
    ).toBe(true);
    expect(
      isSecretEligible(
        { ...own, sharedTarget: 'CANONICAL', aliasTarget: 'OTHER' },
        { approvedAlias: 'CANONICAL' }
      )
    ).toBe(false);
    expect(
      isSecretEligible(
        { ...own, sharedTarget: 'OTHER', aliasTarget: 'CANONICAL' },
        { approvedAlias: 'CANONICAL' }
      )
    ).toBe(false);
    expect(
      isSecretEligible(
        { ...own, sharedTarget: 'CANONICAL', aliasTarget: 'CANONICAL' },
        { approvedAlias: 'CANONICAL' }
      )
    ).toBe(true);
    expect(isSecretEligible({ ...own, source: 'group' }, {})).toBe(false);
    expect(isSecretEligible({ ...own, source: 'group' }, { groupAllowed: true })).toBe(true);
    expect(
      isSecretEligible(
        { ...own, source: 'group', sharedTarget: 'CANONICAL' },
        { groupAllowed: true }
      )
    ).toBe(false);
    expect(
      isSecretEligible(
        { ...own, source: 'group', aliasTarget: 'CANONICAL' },
        { groupAllowed: true }
      )
    ).toBe(false);
    expect(isSecretEligible({ value: 'legacy' }, {})).toBe(true);
    expect(isSecretEligible({ value: 'legacy' }, { localOnly: true })).toBe(false);
    expect(isSecretEligible({ value: 'legacy' }, { approvedAlias: 'CANONICAL' })).toBe(false);
  });

  it('resolver applies the same eligibility rules as stored-bundle narrowing', () => {
    const ownPath = '/workloads/o11y';
    const own: FolderCopy = {
      entries: [
        { path: ownPath, name: 'LOCAL_PLAIN', id: '1', version: 1, value: 'local-plain' },
        {
          path: ownPath,
          name: 'LOCAL_ALIAS_EXACT',
          id: '2',
          version: 1,
          value: 'local-exact',
          sharedTarget: 'CANONICAL',
        },
        { path: ownPath, name: 'LOCAL_ALIAS_PLAIN', id: '3', version: 1, value: 'local-plain' },
        {
          path: ownPath,
          name: 'ALIAS_EXACT',
          id: '4',
          version: 1,
          value: 'alias-exact',
          sharedTarget: 'CANONICAL',
        },
        {
          path: ownPath,
          name: 'ALIAS_WRONG',
          id: '5',
          version: 1,
          value: 'alias-wrong',
          sharedTarget: 'OTHER',
        },
        { path: ownPath, name: 'INTERPOLATED', id: '6', version: 1, value: 'prefix-${OTHER}' },
      ],
      refused: [],
    };
    const shared: FolderCopy = {
      entries: [
        { path: '/shared', name: 'ALIAS_SHARED', id: '7', version: 1, value: 'alias-shared' },
        { path: '/shared', name: 'PLAIN_SHARED', id: '8', version: 1, value: 'plain-shared' },
        {
          path: '/shared',
          name: 'LOCAL_SHARED_ONLY',
          id: '9',
          version: 1,
          value: 'local-shared',
        },
      ],
      refused: [],
    };
    const aliases = {
      LOCAL_ALIAS_EXACT: 'CANONICAL',
      LOCAL_ALIAS_PLAIN: 'CANONICAL',
      ALIAS_EXACT: 'CANONICAL',
      ALIAS_WRONG: 'CANONICAL',
      ALIAS_SHARED: 'CANONICAL',
    };
    const localOnly = [
      'LOCAL_PLAIN',
      'LOCAL_ALIAS_EXACT',
      'LOCAL_ALIAS_PLAIN',
      'LOCAL_SHARED_ONLY',
    ];
    const names = [
      'LOCAL_PLAIN',
      'LOCAL_ALIAS_EXACT',
      'LOCAL_ALIAS_PLAIN',
      'ALIAS_EXACT',
      'ALIAS_WRONG',
      'INTERPOLATED',
      'ALIAS_SHARED',
      'PLAIN_SHARED',
      'LOCAL_SHARED_ONLY',
    ];
    const resolved = resolveWorkloadSecrets(ownPath, names, own, shared, aliases, localOnly);
    expect(Object.keys(resolved.secrets).sort()).toEqual([
      'ALIAS_EXACT',
      'LOCAL_ALIAS_EXACT',
      'LOCAL_PLAIN',
      'PLAIN_SHARED',
    ]);
    expect(resolved.secrets.ALIAS_EXACT).toMatchObject({
      source: 'own',
      sharedTarget: 'CANONICAL',
    });
    expect(resolved.secrets.PLAIN_SHARED?.source).toBe('shared');
    expect(resolved.missing).toEqual([
      'LOCAL_ALIAS_PLAIN',
      'ALIAS_WRONG',
      'INTERPOLATED',
      'ALIAS_SHARED',
      'LOCAL_SHARED_ONLY',
    ]);
  });

  it('stored-bundle narrowing rejects every ineligible candidate and keeps legacy entries', async () => {
    const index = loadPolicies({
      'o11y.yaml': `
workload: o11y
environments: [development]
identity: { kind: worker-binding }
secrets:
  - LOCAL_PLAIN
  - LOCAL_SHARED
  - LOCAL_ALIAS_EXACT
  - LOCAL_ALIAS_WRONG
  - LOCAL_ALIAS_PLAIN
  - ALIAS_OWN
  - ALIAS_SHARED
  - DUAL_BAD_SHARED
  - DUAL_BAD_ALIAS
  - DUAL_GOOD
  - INTERPOLATED
  - LEGACY
localOnlySecrets:
  - LOCAL_PLAIN
  - LOCAL_SHARED
  - LOCAL_ALIAS_EXACT
  - LOCAL_ALIAS_WRONG
  - LOCAL_ALIAS_PLAIN
environmentGrants:
  development:
    aliases:
      LOCAL_ALIAS_EXACT: CANONICAL
      LOCAL_ALIAS_WRONG: CANONICAL
      LOCAL_ALIAS_PLAIN: CANONICAL
      ALIAS_OWN: CANONICAL
      ALIAS_SHARED: CANONICAL
      DUAL_BAD_SHARED: CANONICAL
      DUAL_BAD_ALIAS: CANONICAL
      DUAL_GOOD: CANONICAL
`,
    });
    class EligibilityBundleDO extends BundleDO {
      static override readonly policies = index;
    }
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new EligibilityBundleDO(state, env);
      const bundle = await workloadBundle({}, { policyHash: '/workloads/o11y:older-digest' });
      const fixture = { value: 'fixture', version: 1, id: 'fixture' };
      bundle.secrets = {
        LOCAL_PLAIN: { ...fixture, value: 'local-plain', source: 'own' },
        LOCAL_SHARED: { ...fixture, value: 'local-shared', source: 'shared' },
        LOCAL_ALIAS_EXACT: {
          ...fixture,
          value: 'local-alias-exact',
          source: 'own',
          sharedTarget: 'CANONICAL',
        },
        LOCAL_ALIAS_WRONG: {
          ...fixture,
          value: 'local-alias-wrong',
          source: 'own',
          sharedTarget: 'OTHER',
        },
        LOCAL_ALIAS_PLAIN: { ...fixture, value: 'local-alias-plain', source: 'own' },
        ALIAS_OWN: { ...fixture, value: 'alias-own', source: 'own' },
        ALIAS_SHARED: { ...fixture, value: 'alias-shared', source: 'shared' },
        DUAL_BAD_SHARED: {
          ...fixture,
          value: 'dual-bad-shared',
          source: 'own',
          sharedTarget: 'OTHER',
          aliasTarget: 'CANONICAL',
        },
        DUAL_BAD_ALIAS: {
          ...fixture,
          value: 'dual-bad-alias',
          source: 'own',
          sharedTarget: 'CANONICAL',
          aliasTarget: 'OTHER',
        },
        DUAL_GOOD: {
          ...fixture,
          value: 'dual-good',
          source: 'own',
          sharedTarget: 'CANONICAL',
          aliasTarget: 'CANONICAL',
        },
        INTERPOLATED: { ...fixture, value: 'prefix-${OTHER}', source: 'own' },
        LEGACY: { ...fixture, value: 'legacy' },
      };
      expect(await putBundle(object, bundle)).toMatchObject({ status: 'stored' });
      const served = await object.getBundle('o11y', 'development', {}, null, workerBindingDigest);
      if (served.status !== 'ok') throw new Error(`expected ok, got ${served.status}`);
      expect(Object.keys(served.secrets).sort()).toEqual([
        'ALIAS_OWN',
        'DUAL_GOOD',
        'LEGACY',
        'LOCAL_ALIAS_EXACT',
        'LOCAL_PLAIN',
      ]);
      expect(served.missing).toEqual([
        'LOCAL_SHARED',
        'LOCAL_ALIAS_WRONG',
        'LOCAL_ALIAS_PLAIN',
        'ALIAS_SHARED',
        'DUAL_BAD_SHARED',
        'DUAL_BAD_ALIAS',
        'INTERPOLATED',
      ]);
    });
  });
});

describe('retained last-good stamping and stale marking', () => {
  const PATH = '/workloads/o11y';
  const READ = [
    {
      path: PATH,
      name: 'FROM_SHARED',
      value: '${prod.shared.CANONICAL}',
      id: 'ref-1',
      version: 7,
    },
  ];
  const ALIASES = new Map([[PATH, { FROM_SHARED: 'CANONICAL' }]]);
  const PREVIOUS: FolderCopy = {
    entries: [
      {
        path: PATH,
        name: 'FROM_SHARED',
        value: 'old-value',
        id: 'id-old',
        version: 3,
        sharedTarget: 'CANONICAL',
      },
    ],
    refused: [],
  };
  const entryOf = (copy: FolderCopy) => copy.entries.find(entry => entry.name === 'FROM_SHARED');

  const KEY = `${PATH}\nFROM_SHARED`;

  it('stamps the sidecar on first retention, preserves it, and clears it on a fresh canonical hit', () => {
    // The canonical key is deleted: the last-good value is retained and stamped at once.
    // The stamp lives only in the returned sidecar map; the sealed entry carries no stamp,
    // so a snapshot written now still opens under the pre-tracking strict schema.
    const first = acceptFolderRead(READ, PREVIOUS, 'prod', new Map(), ALIASES, 1_000);
    expect(first.retainedSince).toEqual({ [KEY]: 1_000 });
    expect(entryOf(first.copy)).toMatchObject({ value: 'old-value' });
    expect('retainedSince' in entryOf(first.copy)!).toBe(false);
    expect(() => ServedEntrySchema.parse(entryOf(first.copy))).not.toThrow();
    expect(first.copy.refused).toEqual([{ path: PATH, name: 'FROM_SHARED', version: 7 }]);

    // Still absent on a later read: the original retention time stands, never re-stamped.
    const second = acceptFolderRead(
      READ,
      first.copy,
      'prod',
      new Map(),
      ALIASES,
      9_999,
      first.retainedSince
    );
    expect(second.retainedSince).toEqual({ [KEY]: 1_000 });
    expect(entryOf(second.copy)).toMatchObject({ value: 'old-value' });
    // The stamp resolves beside the bundle secret by name (BundleDO's stale input), never on it.
    const resolved = resolveWorkloadSecrets(
      PATH,
      ['FROM_SHARED'],
      second.copy,
      { entries: [], refused: [] },
      { FROM_SHARED: 'CANONICAL' },
      undefined,
      undefined,
      undefined,
      second.retainedSince
    );
    expect(resolved.secrets['FROM_SHARED']).toEqual({
      value: 'old-value',
      version: 3,
      id: 'id-old',
      source: 'own',
      sharedTarget: 'CANONICAL',
    });
    expect(resolved.retainedSince).toEqual({ FROM_SHARED: 1_000 });

    // Canonical returns with new content: fresh row, sidecar stamp cleared.
    const canonical = {
      path: '/shared',
      name: 'CANONICAL',
      value: 'new-value',
      id: 'id-new',
      version: 4,
    };
    const fresh = acceptFolderRead(
      READ,
      second.copy,
      'prod',
      new Map([[canonical.name, canonical]]),
      ALIASES,
      20_000,
      second.retainedSince
    );
    expect(entryOf(fresh.copy)).toMatchObject({ value: 'new-value' });
    expect(fresh.retainedSince).toEqual({});

    // Canonical returns with the retained row's exact content: still a fresh hit, stamp cleared.
    const same = { ...canonical, value: 'old-value', id: 'id-old', version: 3 };
    const back = acceptFolderRead(
      READ,
      second.copy,
      'prod',
      new Map([[same.name, same]]),
      ALIASES,
      20_000,
      second.retainedSince
    );
    expect(entryOf(back.copy)).toMatchObject({ value: 'old-value' });
    expect(back.retainedSince).toEqual({});
  });

  it('keeps a retained value at cap - 1ms and drops it, unstamped, at cap + 1ms', () => {
    const first = acceptFolderRead(READ, PREVIOUS, 'prod', new Map(), ALIASES, 1_000);
    expect(first.retainedSince).toEqual({ [KEY]: 1_000 });

    const underCap = acceptFolderRead(
      READ,
      first.copy,
      'prod',
      new Map(),
      ALIASES,
      1_000 + RETAINED_LAST_GOOD_MAX_MS - 1,
      first.retainedSince
    );
    expect(entryOf(underCap.copy)).toMatchObject({ value: 'old-value' });
    expect(underCap.retainedSince).toEqual({ [KEY]: 1_000 });
    expect(underCap.copy.refused).toEqual([{ path: PATH, name: 'FROM_SHARED', version: 7 }]);
    expect(underCap.newlyRefused).toEqual([]);

    const overCap = acceptFolderRead(
      READ,
      underCap.copy,
      'prod',
      new Map(),
      ALIASES,
      1_000 + RETAINED_LAST_GOOD_MAX_MS + 1,
      underCap.retainedSince
    );
    expect(entryOf(overCap.copy)).toBeUndefined();
    expect(overCap.retainedSince).toEqual({});
    expect(overCap.copy.refused).toEqual([{ path: PATH, name: 'FROM_SHARED', version: 7 }]);
    expect(overCap.newlyRefused).toEqual([]);
  });

  it('seals bundle secrets with no retention key, so an older binary can open them', async () => {
    const bundle = await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } });
    const parsed = BundleSecretsSchema.parse(bundle.secrets);
    expect(Object.keys(parsed['O11Y_SLACK_WEBHOOK_PAGE']!).sort()).toEqual([
      'id',
      'value',
      'version',
    ]);
    expect(() =>
      BundleSecretsSchema.parse({
        O11Y_SLACK_WEBHOOK_PAGE: { value: 'v', version: 1, id: 'id-1', retainedSince: 1 },
      })
    ).toThrow();
  });

  it('enforces the shared sts-contracts bounds on bundle secrets and missing names', () => {
    const base = { value: 'v', version: 1, id: 'id-1' };
    expect(() =>
      BundleSecretsSchema.parse({
        A: { ...base, value: 'x'.repeat(BUNDLE_MAX_SECRET_VALUE_BYTES + 1) },
      })
    ).toThrow();
    expect(() => BundleSecretsSchema.parse({ A: base })).not.toThrow();
    const tooMany = Object.fromEntries(
      Array.from({ length: BUNDLE_MAX_SECRETS + 1 }, (_, i) => [`SECRET_${i}`, base])
    );
    expect(() => BundleSecretsSchema.parse(tooMany)).toThrow();
    const missing = Array.from({ length: BUNDLE_MAX_MISSING + 1 }, (_, i) => `SECRET_${i}`);
    const baseBundle = {
      workload: 'o11y',
      secrets: {},
      fetchedAt: new Date().toISOString(),
      policyHash: 'policy-hash',
      stale: false,
    };
    expect(() => WorkloadBundleSchema.parse({ ...baseBundle, missing })).toThrow();
    expect(
      WorkloadBundleSchema.parse({
        ...baseBundle,
        missing: missing.slice(0, BUNDLE_MAX_MISSING),
      }).missing
    ).toHaveLength(BUNDLE_MAX_MISSING);
  });

  it('serializes bundle secret ETag fields byte-compatibly and covers every field', async () => {
    const etagKey = createEncryptionKey();
    const key = await crypto.subtle.importKey(
      'raw',
      base64url.decode(etagKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const base = {
      value: 'v',
      version: 1,
      id: 'id-1',
      source: 'own' as const,
      sharedTarget: 'CANONICAL',
      aliasTarget: 'ALIAS',
    };
    const secrets = { O11Y_SLACK_WEBHOOK_PAGE: base };
    const material = JSON.stringify([
      'policy',
      [['O11Y_SLACK_WEBHOOK_PAGE', 'id-1', 1, 'v', 'own', 'CANONICAL', 'ALIAS']],
      [],
    ]);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(material));
    const expected = `"${base64url.encode(new Uint8Array(mac))}"`;
    const actual = await computeBundleEtag(etagKey, 'policy', secrets, []);
    expect(actual).toBe(expected);
    const mutations = [
      { id: 'id-2' },
      { version: 2 },
      { value: 'w' },
      { source: 'shared' as const },
      { sharedTarget: 'OTHER' },
      { aliasTarget: 'OTHER_ALIAS' },
    ];
    for (const mutation of mutations) {
      const mutated = { O11Y_SLACK_WEBHOOK_PAGE: { ...base, ...mutation } };
      expect(await computeBundleEtag(etagKey, 'policy', mutated, [])).not.toBe(actual);
    }
  });

  it('serves a freshly retained value unstale', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
      });
      expect(
        await putBundle(object, bundle, { O11Y_SLACK_WEBHOOK_PAGE: Date.now() })
      ).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        stale: false,
        secrets: {
          O11Y_SLACK_WEBHOOK_PAGE: { value: 'value-for-O11Y_SLACK_WEBHOOK_PAGE', version: 1 },
        },
      });
    });
  });

  it('serves a value retained past STALE_AFTER_MS stale, but still serves it', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
      });
      expect(
        await putBundle(object, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: Date.now() - STALE_AFTER_MS - 1,
        })
      ).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        stale: true,
        secrets: {
          O11Y_SLACK_WEBHOOK_PAGE: { value: 'value-for-O11Y_SLACK_WEBHOOK_PAGE', version: 1 },
        },
      });
      // The canonical value returns: the next push clears the sidecar stamp and the
      // same secret serves unstale again.
      expect(await putBundle(object, bundle, {})).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({ status: 'ok', stale: false });
    });
  });

  it('serves a value retained past the 24h cap missing, stale, under a fresh etag', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
        O11Y_CF_AE_API_TOKEN: { version: 2 },
      });
      expect(
        await putBundle(object, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: Date.now() - RETAINED_LAST_GOOD_MAX_MS - 1,
        })
      ).toMatchObject({ status: 'stored' });
      const storedEtag = state.storage.sql
        .exec<{ etag: string }>('SELECT etag FROM bundle')
        .one().etag;
      const result = await object.getBundle('o11y', 'development', {}, null, workerBindingDigest);
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
      expect(result.stale).toBe(true);
      expect(result.etag).not.toBe(storedEtag);
      expect(result.secrets).toEqual({
        O11Y_CF_AE_API_TOKEN: { value: 'value-for-O11Y_CF_AE_API_TOKEN', version: 2 },
      });
      expect(result.secrets).not.toHaveProperty('O11Y_SLACK_WEBHOOK_PAGE');
      expect(result.missing).toContain('O11Y_SLACK_WEBHOOK_PAGE');
    });
  });

  it('serves unstale when the retained_since sidecar is malformed', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
      });
      expect(
        await putBundle(object, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: Date.now() - RETAINED_LAST_GOOD_MAX_MS - 1,
        })
      ).toMatchObject({ status: 'stored' });
      state.storage.kv.put('retained_since', { O11Y_SLACK_WEBHOOK_PAGE: 'not-a-stamp' });
      // A fresh instance proves cold-start parsing of the mutated sidecar, independent of the
      // writer's in-memory cache.
      const reader = new BundleDO(state, env);
      expect(
        await reader.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        stale: false,
        secrets: {
          O11Y_SLACK_WEBHOOK_PAGE: { value: 'value-for-O11Y_SLACK_WEBHOOK_PAGE', version: 1 },
        },
      });
    });
  });

  it.each(['absent', 'empty', 'malformed'] as const)(
    'skips opening and scanning secrets on a fresh conditional read with a %s retained_since sidecar',
    async sidecar => {
      const stub = getBundleStub(env, config, 'o11y');
      await runInDurableObject(stub, async (_instance, state) => {
        const object = new BundleDO(state, env);
        const bundle = await workloadBundle({
          O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
          O11Y_CF_AE_API_TOKEN: { version: 1 },
        });
        if (sidecar === 'empty') {
          expect(await putBundle(object, bundle, {})).toMatchObject({ status: 'stored' });
        } else if (sidecar === 'malformed') {
          expect(
            await putBundle(object, bundle, { O11Y_SLACK_WEBHOOK_PAGE: Date.now() })
          ).toMatchObject({ status: 'stored' });
          state.storage.kv.put('retained_since', { O11Y_SLACK_WEBHOOK_PAGE: 'not-a-stamp' });
        } else {
          expect(await putBundle(object, bundle)).toMatchObject({ status: 'stored' });
        }
        const etag = state.storage.sql.exec<{ etag: string }>('SELECT etag FROM bundle').one().etag;
        // Throttle the revalidation sample so the read reaches only the staleness check.
        state.storage.kv.put(`revalidation-audit:${etag}`, Date.now());
        // The malformed sidecar was injected directly, so a fresh instance must parse it.
        const reader = sidecar === 'malformed' ? new BundleDO(state, env) : object;
        const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
        const scans = spySecretKeyScans();
        expect(
          await reader.getBundle(
            'o11y',
            'development',
            { ifNoneMatch: etag },
            null,
            workerBindingDigest
          )
        ).toMatchObject({ status: 'not_modified', stale: false });
        expect(decrypt).not.toHaveBeenCalled();
        expect(scans.count()).toBe(0);
      });
    }
  );

  it('reads the retained_since sidecar from KV only once across warm reads', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const writer = new BundleDO(state, env);
      const bundle = await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } });
      expect(
        await putBundle(writer, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: Date.now() - STALE_AFTER_MS - 1_000,
        })
      ).toMatchObject({ status: 'stored' });
      const etag = state.storage.sql.exec<{ etag: string }>('SELECT etag FROM bundle').one().etag;
      state.storage.kv.put(`revalidation-audit:${etag}`, Date.now());
      const reader = new BundleDO(state, env);
      const reads = spyRetainedSidecarReads(state);
      const conditional = () =>
        reader.getBundle('o11y', 'development', { ifNoneMatch: etag }, null, workerBindingDigest);
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: true });
      expect(reads.count()).toBe(1);
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: true });
      expect(reads.count()).toBe(1);
    });
  });

  it.each(['absent', 'empty', 'malformed'] as const)(
    'caches an %s retained_since sidecar as absent after the first cold read',
    async sidecar => {
      const stub = getBundleStub(env, config, 'o11y');
      await runInDurableObject(stub, async (_instance, state) => {
        const writer = new BundleDO(state, env);
        const bundle = await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } });
        expect(await putBundle(writer, bundle)).toMatchObject({ status: 'stored' });
        if (sidecar === 'empty') {
          state.storage.kv.put('retained_since', {});
        } else if (sidecar === 'malformed') {
          state.storage.kv.put('retained_since', { O11Y_SLACK_WEBHOOK_PAGE: 'not-a-stamp' });
        }
        const reader = new BundleDO(state, env);
        const reads = spyRetainedSidecarReads(state);
        const readOnce = () =>
          reader.getBundle('o11y', 'development', {}, null, workerBindingDigest);
        expect(await readOnce()).toMatchObject({ status: 'ok', stale: false });
        expect(reads.count()).toBe(1);
        expect(await readOnce()).toMatchObject({ status: 'ok', stale: false });
        expect(reads.count()).toBe(1);
      });
    }
  );

  it('updates, preserves, and clears the cached retained_since sidecar on committed writes', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } });
      const staleStamp = Date.now() - STALE_AFTER_MS - 1_000;
      expect(
        await object.putBundleV2(
          { ...bundle, generation: 1 },
          { O11Y_SLACK_WEBHOOK_PAGE: staleStamp }
        )
      ).toMatchObject({ status: 'stored' });
      const etag = state.storage.sql.exec<{ etag: string }>('SELECT etag FROM bundle').one().etag;
      const reads = spyRetainedSidecarReads(state);
      const conditional = () =>
        object.getBundle('o11y', 'development', { ifNoneMatch: etag }, null, workerBindingDigest);
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: true });
      expect(reads.count()).toBe(0);

      // Omitting retainedSince preserves both the KV sidecar and the cache.
      expect(await object.putBundleV2({ ...bundle, generation: 2 })).toMatchObject({
        status: 'stored',
      });
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: true });
      expect(reads.count()).toBe(0);

      // An empty map clears both.
      expect(await object.putBundleV2({ ...bundle, generation: 3 }, {})).toMatchObject({
        status: 'stored',
      });
      expect([...state.storage.kv.list({ prefix: 'retained_since' })]).toEqual([]);
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: false });
      expect(reads.count()).toBe(0);

      const base = {
        workload: 'o11y',
        expectedPolicyHash: bundle.policyHash,
        expectedEtag: etag,
        fetchedAt: new Date().toISOString(),
        stale: false,
      };
      expect(
        await object.touchBundleV2(
          { ...base, generation: 4 },
          { O11Y_SLACK_WEBHOOK_PAGE: staleStamp }
        )
      ).toEqual({ status: 'ok' });
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: true });
      expect(reads.count()).toBe(0);

      expect(await object.touchBundleV2({ ...base, generation: 5 })).toEqual({ status: 'ok' });
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: true });
      expect(reads.count()).toBe(0);

      expect(await object.touchBundleV2({ ...base, generation: 6 }, {})).toEqual({ status: 'ok' });
      expect([...state.storage.kv.list({ prefix: 'retained_since' })]).toEqual([]);
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: false });
      expect(reads.count()).toBe(0);
    });
  });

  it('isolates the cached retained_since sidecar from rolled-back, superseded, and missed writes', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } });
      const freshStamp = Date.now();
      const staleStamp = Date.now() - STALE_AFTER_MS - 1_000;
      expect(
        await object.putBundleV2(
          { ...bundle, generation: 1 },
          { O11Y_SLACK_WEBHOOK_PAGE: freshStamp }
        )
      ).toMatchObject({ status: 'stored' });
      const etag = state.storage.sql.exec<{ etag: string }>('SELECT etag FROM bundle').one().etag;
      const reads = spyRetainedSidecarReads(state);
      const conditional = () =>
        object.getBundle('o11y', 'development', { ifNoneMatch: etag }, null, workerBindingDigest);
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: false });
      expect(reads.count()).toBe(0);

      // A superseded push cannot replace the sidecar or its cache.
      expect(
        await object.putBundleV2(
          { ...bundle, generation: 0 },
          { O11Y_SLACK_WEBHOOK_PAGE: staleStamp }
        )
      ).toEqual({ status: 'superseded' });
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: false });
      expect(reads.count()).toBe(0);

      // A missed touch cannot replace the sidecar or its cache.
      expect(
        await object.touchBundleV2(
          {
            workload: 'o11y',
            expectedPolicyHash: bundle.policyHash,
            expectedEtag: 'other-etag',
            generation: 2,
            fetchedAt: new Date().toISOString(),
            stale: false,
          },
          { O11Y_SLACK_WEBHOOK_PAGE: staleStamp }
        )
      ).toEqual({ status: 'miss' });
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: false });
      expect(reads.count()).toBe(0);

      // A rolled-back transaction cannot publish the sidecar to the cache.
      const originalPut = state.storage.kv.put.bind(state.storage.kv);
      const putSpy = vi.spyOn(state.storage.kv, 'put').mockImplementation((key, value) => {
        if (key === 'retained_since') throw new Error('kv unavailable');
        return originalPut(key, value);
      });
      try {
        await expect(
          object.putBundleV2({ ...bundle, generation: 2 }, { O11Y_SLACK_WEBHOOK_PAGE: staleStamp })
        ).rejects.toThrow('kv unavailable');
      } finally {
        putSpy.mockRestore();
      }
      expect(await conditional()).toMatchObject({ status: 'not_modified', stale: false });
      expect(reads.count()).toBe(0);
    });
  });

  it('marks a stored bundle stale without scanning all of its secret names', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
        O11Y_CF_AE_API_TOKEN: { version: 1 },
        O11Y_SLACK_WEBHOOK_TICKET: { version: 1 },
      });
      expect(
        await putBundle(object, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: Date.now() - STALE_AFTER_MS - 1_000,
        })
      ).toMatchObject({ status: 'stored' });
      const first = await object.getBundle('o11y', 'development', {}, null, workerBindingDigest);
      if (first.status !== 'ok') throw new Error(`expected ok, got ${first.status}`);
      expect(first.stale).toBe(true);
      // The first delivery warmed the opened-bundle cache and the revalidation throttle,
      // so the conditional read reaches the staleness check without decrypting again.
      const scans = spySecretKeyScans();
      expect(
        await object.getBundle(
          'o11y',
          'development',
          { ifNoneMatch: first.etag },
          null,
          workerBindingDigest
        )
      ).toMatchObject({ status: 'not_modified', stale: true });
      expect(scans.count()).toBe(0);
    });
  });

  it('marks a narrowed bundle stale from its missing list without rescanning served secrets', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle(
        { O11Y_CF_AE_API_TOKEN: { version: 1 }, REMOVED_GRANT_SECRET: { version: 1 } },
        { policyHash: '/workloads/o11y:policy-before-the-deploy' }
      );
      expect(
        await putBundle(object, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: Date.now() - STALE_AFTER_MS - 1_000,
        })
      ).toMatchObject({ status: 'stored' });
      const first = await object.getBundle('o11y', 'development', {}, null, workerBindingDigest);
      if (first.status !== 'ok') throw new Error(`expected ok, got ${first.status}`);
      expect(first.stale).toBe(true);
      const scans = spySecretKeyScans();
      expect(
        await object.getBundle(
          'o11y',
          'development',
          { ifNoneMatch: first.etag },
          null,
          workerBindingDigest
        )
      ).toMatchObject({ status: 'not_modified', stale: true });
      // Only the narrowed ETag computation scans the served secrets; the staleness check
      // reads the retention stamps and the missing list instead.
      expect(scans.count()).toBe(1);
    });
  });

  it('ignores retained_since own keys that match Object.prototype properties', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
        O11Y_CF_AE_API_TOKEN: { version: 1 },
      });
      const stale = Date.now() - STALE_AFTER_MS - 1_000;
      const retainedSince = Object.fromEntries([
        ['toString', stale],
        ['constructor', stale],
        ['hasOwnProperty', stale],
      ]) as RetainedSinceMap;
      expect(await putBundle(object, bundle, retainedSince)).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        stale: false,
        secrets: {
          O11Y_SLACK_WEBHOOK_PAGE: { value: 'value-for-O11Y_SLACK_WEBHOOK_PAGE', version: 1 },
          O11Y_CF_AE_API_TOKEN: { value: 'value-for-O11Y_CF_AE_API_TOKEN', version: 1 },
        },
      });
    });
  });

  it('treats a retained stamp exactly STALE_AFTER_MS old as fresh and one millisecond older as stale', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle({
        O11Y_SLACK_WEBHOOK_PAGE: { version: 1 },
      });
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      expect(
        await putBundle(object, bundle, { O11Y_SLACK_WEBHOOK_PAGE: now - STALE_AFTER_MS })
      ).toMatchObject({ status: 'stored' });
      const etag = state.storage.sql.exec<{ etag: string }>('SELECT etag FROM bundle').one().etag;
      // Throttle the revalidation sample so the conditional read stops at the staleness check.
      state.storage.kv.put(`revalidation-audit:${etag}`, now);
      const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
      expect(
        await object.getBundle(
          'o11y',
          'development',
          { ifNoneMatch: etag },
          null,
          workerBindingDigest
        )
      ).toMatchObject({ status: 'not_modified', stale: false });
      // Exactly at the boundary the stored bundle does not even open for the check.
      expect(decrypt).not.toHaveBeenCalled();
      expect(
        await putBundle(object, bundle, { O11Y_SLACK_WEBHOOK_PAGE: now - STALE_AFTER_MS - 1 })
      ).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle(
          'o11y',
          'development',
          { ifNoneMatch: etag },
          null,
          workerBindingDigest
        )
      ).toMatchObject({ status: 'not_modified', stale: true });
      expect(decrypt).toHaveBeenCalledTimes(1);
    });
  });

  it('treats a narrowed retained stamp exactly STALE_AFTER_MS old as fresh', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new BundleDO(state, env);
      const bundle = await workloadBundle(
        { O11Y_CF_AE_API_TOKEN: { version: 1 }, REMOVED_GRANT_SECRET: { version: 1 } },
        { policyHash: '/workloads/o11y:policy-before-the-deploy' }
      );
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      expect(
        await putBundle(object, bundle, {
          O11Y_SLACK_WEBHOOK_PAGE: now - STALE_AFTER_MS,
        })
      ).toMatchObject({ status: 'stored' });
      expect(
        await object.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({ status: 'ok', stale: false });
    });
  });
});

describe('empty bundle objects', () => {
  it('asks the refresher for an empty bundle and serves what it returns', async () => {
    installManager({
      secrets: [
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token'),
        secret('/shared', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'gateway-secret'),
      ],
    });
    const result = await read(getBundleStub(env, config, 'o11y'));
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    expect(result.secrets).toEqual({
      O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 },
    });
    // The retired grant is not delivered even though the manager still returns it.
    expect(result.secrets).not.toHaveProperty('O11Y_KILO_GATEWAY_CLIENT_SECRET');
    expect(result.missing).toEqual([
      'O11Y_SLACK_WEBHOOK_PAGE',
      'O11Y_SLACK_WEBHOOK_TICKET',
      'O11Y_CF_CONTAINERS_API_TOKEN',
    ]);
  });

  it('refills a legacy bundle at the same snapshot generation', async () => {
    const manager = installManager({
      secrets: [secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'current-fixture')],
    });
    const generation = await runInDurableObject(getRefresherStub(env, config), async refresher => {
      const snapshot = await refresher.buildBundleV2({ workload: 'o11y', fillId: 1 });
      if (snapshot.status !== 'built') throw new Error('expected cached snapshot');
      return snapshot.bundle.generation;
    });
    const stub = getBundleStub(env, config, 'o11y');
    const old = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    const legacy = { ...old, policyHash: 'unprefixed-policy-hash', generation };
    expect(await stub.putBundleV2(legacy)).toMatchObject({ status: 'stored' });
    expect(await stub.putBundleV2({ ...old, generation: generation - 1 })).toEqual({
      status: 'superseded',
    });
    expect(await stub.putBundleV2(legacy)).toEqual({ status: 'superseded' });

    expect(await read(stub)).toMatchObject({
      status: 'ok',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'current-fixture', version: 1 } },
    });
    expect(manager.reads.map(entry => entry.folder).sort()).toEqual(['/shared', '/workloads']);
    expect(await stub.putBundleV2({ ...old, generation })).toEqual({ status: 'superseded' });
  });

  it.each(['before dispatch', 'after commit', 'missing v2 method'] as const)(
    'does not replay a failed v2 fill: %s',
    async failure => {
      const manager = installManager({
        secrets: [secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token')],
      });
      const attempts: Array<{
        stub: DurableObjectStub<RefresherDO>;
        request: BuildBundleRequest;
      }> = [];
      let fault: typeof failure | null = failure;
      const namespace = new Proxy(env.STS_REFRESHER_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return (name: string) =>
            new Proxy(target.getByName(name), {
              get(stub, method) {
                if (method === 'ensureStarted') return async () => {};
                if (method !== 'buildBundleV2') return Reflect.get(stub, method);
                return async (request: BuildBundleRequest) => {
                  attempts.push({ stub, request });
                  if (fault === null) return await stub.buildBundleV2(request);
                  const injected = fault;
                  fault = null;
                  if (injected === 'before dispatch') {
                    throw Object.assign(new Error('fill failed before dispatch'), {
                      retryable: true,
                    });
                  }
                  if (injected === 'missing v2 method') {
                    throw new TypeError('The RPC receiver does not implement "buildBundleV2".');
                  }
                  const result = await stub.buildBundleV2(request);
                  (result as Partial<Disposable>)[Symbol.dispose]?.();
                  throw Object.assign(new Error('fill reply lost'), { retryable: true });
                };
              },
            });
        },
      });
      const stub = getBundleStub(env, config, 'o11y');
      const startedAt = Date.now();
      const legacyGeneration = failure === 'before dispatch' ? 1 : undefined;
      if (legacyGeneration !== undefined) {
        const legacy = await workloadBundle({}, { policyHash: 'unprefixed-policy-hash' });
        await stub.putBundleV2({ ...legacy, generation: legacyGeneration });
      }
      const previousFillId = startedAt + 60_000;
      await runInDurableObject(stub, (_object, state) =>
        state.storage.kv.put('bundle-fill-id', previousFillId)
      );

      // One application attempt: the runtime owns retrying, and a fresh application retry would
      // carry a new request identity. The failure reaches the read, which holds no usable copy.
      const first = await runInDurableObject(stub, (_object, state) =>
        new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace }).getBundle(
          'o11y',
          'development',
          {},
          null,
          workerBindingDigest
        )
      );
      expect(first).toEqual({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 1,
      });
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.request).toEqual({ workload: 'o11y', fillId: previousFillId + 1 });
      expect(Date.now() - startedAt).toBeLessThan(BUNDLE_OBJECT_DEADLINE_MS);
      expect(
        await runInDurableObject(stub, (_object, state) =>
          state.storage.kv.get('bundle-generation')
        )
      ).toBe(legacyGeneration);
      expect((await auditRows(stub)).count).toBe(0);

      // The next read is a new logical fill with its own id, and it builds the bundle.
      expect(
        await runInDurableObject(stub, (_object, state) =>
          new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace }).getBundle(
            'o11y',
            'development',
            {},
            null,
            workerBindingDigest
          )
        )
      ).toMatchObject({
        status: 'ok',
        stale: false,
        secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
      });
      expect(attempts).toHaveLength(2);
      expect(attempts[1]?.request.fillId).toBeGreaterThan(attempts[0]?.request.fillId ?? 0);
      expect(manager.loginBodies).toHaveLength(1);
      expect(manager.reads.map(entry => entry.folder).sort()).toEqual(['/shared', '/workloads']);
      expect((await auditRows(stub)).count).toBe(1);
    }
  );

  it('does not replay a claimed cold fill whose reply was lost', async () => {
    const manager = installManager({
      secrets: [secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token')],
    });
    const attempts: BuildBundleRequest[] = [];
    const namespace = new Proxy(env.STS_REFRESHER_DO, {
      get(target, property) {
        if (property !== 'getByName') return Reflect.get(target, property);
        return (name: string) => {
          const stub = target.getByName(name);
          return {
            ensureStarted: async () => {},
            async buildBundleV2(request: BuildBundleRequest): Promise<VersionedFillResult> {
              attempts.push(request);
              if (attempts.length === 1) {
                let interrupted = false;
                await expect(
                  runInDurableObject(stub, (receiver, state) => {
                    const sync = state.storage.sync.bind(state.storage);
                    vi.spyOn(state.storage, 'sync').mockImplementationOnce(async () => {
                      await sync();
                      interrupted = true;
                      state.abort('test restart after durable fill claim');
                    });
                    return receiver.buildBundleV2(request);
                  })
                ).rejects.toThrow();
                expect(interrupted).toBe(true);
                throw Object.assign(new Error('fill transport interrupted'), { retryable: true });
              }
              return await stub.buildBundleV2(request);
            },
          };
        };
      },
    });

    const bundle = getBundleStub(env, config, 'o11y');

    // The one attempt committed the claim, then its reply was lost; the read holds nothing.
    expect(
      await runInDurableObject(bundle, (_instance, state) =>
        new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace }).getBundle(
          'o11y',
          'development',
          {},
          null,
          workerBindingDigest
        )
      )
    ).toEqual({
      status: 'unavailable',
      reason: 'manager_unreachable_no_copy',
      retryAfterSeconds: 1,
    });
    expect(attempts).toHaveLength(1);
    expect(manager.loginBodies).toHaveLength(0);
    expect(manager.reads).toHaveLength(0);
    expect(
      await runInDurableObject(getRefresherStub(env, config), (_instance, state) => ({
        claim: state.storage.kv.get('manager-fill:o11y'),
        folders: state.storage.sql.exec('SELECT folder FROM manager_folder').toArray(),
      }))
    ).toEqual({ claim: attempts[0]?.fillId, folders: [] });

    // A later read is a new fill with its own id: it claims anew and reads the manager once.
    expect(
      await runInDurableObject(bundle, (_instance, state) =>
        new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace }).getBundle(
          'o11y',
          'development',
          {},
          null,
          workerBindingDigest
        )
      )
    ).toMatchObject({
      status: 'ok',
      stale: false,
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.fillId).toBeGreaterThan(attempts[0]?.fillId ?? 0);
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads.map(entry => entry.folder).sort()).toEqual(['/shared', '/workloads']);
  });

  it.each([
    { fill: 'unavailable', value: 'push', version: 2, source: 'own' },
    { fill: 1, value: 'push', version: 2, source: 'own' },
    { fill: 3, value: 'fill', version: 3, source: 'shared' },
  ] as const)('serves the winning equal-time revision when the fill result is $fill', async row => {
    const stub = getBundleStub(env, config, 'o11y');
    const snapshot = await workloadBundle({});
    await runInDurableObject(stub, async (receiver, state) => {
      const namespace = new Proxy(env.STS_REFRESHER_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return () => ({
            ensureStarted: async () => {},
            async buildBundleV2(): Promise<VersionedFillResult> {
              expect(
                await receiver.putBundleV2({
                  ...snapshot,
                  generation: 2,
                  secrets: {
                    O11Y_CF_AE_API_TOKEN: { id: 'ae', value: 'push', version: 2, source: 'own' },
                  },
                })
              ).toMatchObject({ status: 'stored' });
              if (typeof row.fill !== 'number') return { status: row.fill };
              return {
                status: 'built',
                bundle: {
                  ...snapshot,
                  generation: row.fill,
                  secrets: {
                    O11Y_CF_AE_API_TOKEN: {
                      id: 'ae',
                      value: 'fill',
                      version: row.fill,
                      source: 'shared',
                    },
                  },
                },
              };
            },
          });
        },
      });
      const bundle = new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace });
      expect(
        await bundle.getBundle('o11y', 'development', {}, null, workerBindingDigest)
      ).toMatchObject({
        status: 'ok',
        fetchedAt: snapshot.fetchedAt,
        secrets: { O11Y_CF_AE_API_TOKEN: { value: row.value, version: row.version } },
      });
      expect(state.storage.kv.get('bundle-generation')).toBe(row.version);
    });
    const { count, latest } = await auditRows(stub);
    expect(count).toBe(1);
    expect(JSON.parse(latest ?? '{}')).toMatchObject({
      data: { attributes: { sources: [row.source] } },
    });
  });

  it('merges concurrent fills into one login and one read pair', async () => {
    const manager = installManager({
      secrets: [
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token'),
        secret('/workloads/audit-relay', 'AUDIT_RELAY_AXIOM_TOKEN', 'axiom-token'),
      ],
      latencyMs: 50,
    });
    const o11y = getBundleStub(env, config, 'o11y');
    const auditRelay = getBundleStub(env, config, 'audit-relay');
    const reads = [
      ...Array.from({ length: 4 }, () => read(o11y)),
      ...Array.from({ length: 2 }, () =>
        auditRelay.getBundle('audit-relay', 'development', {}, null, workerBindingDigest)
      ),
    ];
    const results = await Promise.all(reads);

    expect(results.map(result => result.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads.map(entry => entry.folder).sort()).toEqual(['/shared', '/workloads']);
  });

  it('refuses a read with no copy when the manager is unreachable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installManager({ secrets: [], loginStatus: 500 });
    expect(await read(getBundleStub(env, config, 'o11y'))).toEqual({
      status: 'unavailable',
      reason: 'manager_unreachable_no_copy',
      retryAfterSeconds: 60,
    });
  });

  it('refreshes an aged-out zero-secret bundle on demand so skipped background pushes never freeze freshness', async () => {
    const emptyPolicies = loadPolicies({
      'o11y.yaml': `
workload: o11y
environments: [development]
identity:
  kind: worker-binding
secrets: []
`,
    });
    const policyHash = await emptyPolicies.workloadHash('development', 'o11y');
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const freshFetchedAt = new Date().toISOString();
    let fillCalls = 0;

    await runInDurableObject(getBundleStub(env, config, 'o11y'), async (_instance, state) => {
      class EmptyBundleDO extends BundleDO {
        static override readonly policies = emptyPolicies;
      }
      const namespace = new Proxy(env.STS_REFRESHER_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return () => ({
            ensureStarted: async () => {},
            async buildBundleV2(): Promise<VersionedFillResult> {
              fillCalls += 1;
              return {
                status: 'built',
                bundle: {
                  workload: 'o11y',
                  policyHash,
                  fetchedAt: freshFetchedAt,
                  stale: false,
                  generation: fillCalls + 1,
                  secrets: {},
                  missing: [],
                },
              };
            },
          });
        },
      });
      const bundle = new EmptyBundleDO(state, { ...env, STS_REFRESHER_DO: namespace });
      expect(
        await bundle.putBundleV2({
          workload: 'o11y',
          policyHash,
          fetchedAt: twentyFiveHoursAgo,
          stale: false,
          generation: 1,
          secrets: {},
          missing: [],
        })
      ).toMatchObject({ status: 'stored' });

      const refreshed = await bundle.getBundle(
        'o11y',
        'development',
        {},
        null,
        workerBindingDigest
      );
      expect(refreshed).toMatchObject({
        status: 'ok',
        stale: false,
        fetchedAt: freshFetchedAt,
        secrets: {},
        missing: [],
      });
      expect(fillCalls).toBe(1);
    });
  });

  it('fails closed without advancing watermark when relaying a pre-existing malformed stored row', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
        JSON.stringify({ specversion: '1.0', type: 'invalid-legacy-shape' }),
        Date.now()
      );
    });
    const sendSpy = vi.spyOn(env.AUDIT_QUEUE, 'send');
    await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      await expect(log.relay('sts:development:bundle:o11y')).rejects.toThrow();
      const watermark = state.storage.sql
        .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark WHERE id = 1')
        .toArray()[0]?.relayed_seq;
      expect(watermark ?? 0).toBe(0);
    });
    expect(sendSpy).not.toHaveBeenCalled();
  });
});

describe('bundle audit relay', () => {
  it('appends delivery and revalidation audit rows to the canonical bundle stream', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const streams: string[] = [];
    const originalAppend = AuditLog.prototype.appendBundleDelivery;
    const appendSpy = vi
      .spyOn(AuditLog.prototype, 'appendBundleDelivery')
      .mockImplementation(function (
        this: AuditLog,
        stream: string,
        event: AuditEvent,
        options?: Parameters<AuditLog['appendBundleDelivery']>[2]
      ) {
        streams.push(stream);
        return originalAppend.call(this, stream, event, options);
      });
    const relaySpy = vi.spyOn(AuditLog.prototype, 'relay');
    try {
      expect((await read(stub)).status).toBe('ok');
      expect(streams).toEqual([bundleAuditStream('development', 'o11y')]);
      expect(bundleAuditStreamPrefix('development')).toBe('sts:development:bundle:');

      streams.length = 0;
      await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 2 } }));
      const first = await putBundle(
        stub,
        await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 3 } })
      );
      if (first.status !== 'stored') throw new Error('expected stored bundle');
      expect((await read(stub, first.etag)).status).toBe('not_modified');
      expect(streams).toEqual([bundleAuditStream('development', 'o11y')]);

      await runDurableObjectAlarm(stub);
      expect(relaySpy).toHaveBeenCalledWith(bundleAuditStream('development', 'o11y'), {
        maxBatches: expect.any(Number),
      });
    } finally {
      appendSpy.mockRestore();
      relaySpy.mockRestore();
    }
  });

  it('emits one throttled revalidation row for a bundle that only ever 304s', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const pushed = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    if (pushed.status !== 'stored') throw new Error('expected stored bundle');

    expect((await read(stub, pushed.etag)).status).toBe('not_modified');
    // The first 304 with no delivery row in the last day writes one, so the delete gate can
    // see this reader; the next 304 inside the throttle window writes none.
    expect((await auditRows(stub)).count).toBe(1);
    expect((await read(stub, pushed.etag)).status).toBe('not_modified');
    expect((await auditRows(stub)).count).toBe(1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await auditRows(stub)).count).toBe(1);
  });

  it('refuses a due 304 whose revalidation sample cannot be written, then retries it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = getBundleStub(env, config, 'o11y');
    const pushed = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    if (pushed.status !== 'stored') throw new Error('expected stored bundle');
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER audit_append_fails BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'audit store unavailable'); END`
      );
    });
    expect(await read(stub, pushed.etag)).toEqual({
      status: 'unavailable',
      reason: 'audit_write_failed',
      retryAfterSeconds: 30,
    });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP TRIGGER audit_append_fails');
    });
    expect((await read(stub, pushed.etag)).status).toBe('not_modified');
    expect((await auditRows(stub)).count).toBe(1);
  });

  it('does not advance the revalidation throttle when a delivery rolls back in its commit callback', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = getBundleStub(env, config, 'o11y');
    const pushed = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    if (pushed.status !== 'stored') throw new Error('expected stored bundle');
    // Fail the delivery's revalidation-stamp KV write inside appendBundleDelivery's
    // transaction, after its audit row and index rows were written: the whole append
    // rolls back, so neither throttle marker may advance.
    await runInDurableObject(stub, async (instance, state) => {
      const originalPut = state.storage.kv.put.bind(state.storage.kv);
      const putSpy = vi.spyOn(state.storage.kv, 'put').mockImplementation((key, value) => {
        if (key === `revalidation-audit:${pushed.etag}`) throw new Error('kv unavailable');
        return originalPut(key, value);
      });
      try {
        expect(
          await instance.getBundle('o11y', 'development', {}, null, workerBindingDigest)
        ).toMatchObject({
          status: 'unavailable',
          reason: 'audit_write_failed',
        });
      } finally {
        putSpy.mockRestore();
      }
    });
    expect((await auditRows(stub)).count).toBe(0);
    // The next 304 still owes its revalidation row instead of returning throttled.
    expect((await read(stub, pushed.etag)).status).toBe('not_modified');
    expect((await auditRows(stub)).count).toBe(1);
  });

  it('keeps serving the previously committed row when a bundle write rolls back', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const first = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    if (first.status !== 'stored') throw new Error('expected stored bundle');
    expect((await read(stub, first.etag)).status).toBe('not_modified');
    const second = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 2 } });
    // Fail after #writeBundle's transaction callback finishes, rolling back the whole SQLite
    // transaction: any in-callback cache mutation would poison `#cachedRow`, whereas post-commit
    // publication keeps serving the previously committed row.
    await runInDurableObject(stub, async (instance, state) => {
      const originalTx = state.storage.transactionSync.bind(state.storage);
      const txSpy = vi
        .spyOn(state.storage, 'transactionSync')
        .mockImplementation(<T>(callback: () => T): T =>
          originalTx(() => {
            callback();
            throw new Error('commit failed');
          })
        );
      try {
        await expect(
          instance.putBundleV2({ ...second, generation: Date.now() + 10_000 })
        ).rejects.toThrow('commit failed');
      } finally {
        txSpy.mockRestore();
      }
    });
    const served = await read(stub);
    expect(served).toMatchObject({
      status: 'ok',
      etag: first.etag,
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'value-for-O11Y_CF_AE_API_TOKEN', version: 1 } },
    });
    // One revalidation row from the 304 plus this full delivery; the failed write added none.
    expect((await auditRows(stub)).count).toBe(2);
  });

  it('retires the previous ETag revalidation marker when a new bundle version is stored', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const first = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    if (first.status !== 'stored') throw new Error('expected stored bundle');
    expect((await read(stub, first.etag)).status).toBe('not_modified');
    const markers = () =>
      runInDurableObject(stub, (_instance, state) =>
        [...state.storage.kv.list({ prefix: 'revalidation-audit:' })].map(([key]) => key).sort()
      );
    expect(await markers()).toEqual([`revalidation-audit:${first.etag}`]);
    const second = await putBundle(
      stub,
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 2 } })
    );
    if (second.status !== 'stored') throw new Error('expected stored bundle');
    expect(second.etag).not.toBe(first.etag);
    expect(await markers()).toEqual([]);
  });

  it('ignores an early alarm() call and coalesces concurrent ones into one relay', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const relay = vi.spyOn(AuditLog.prototype, 'relay');
      const armed = Date.now() + 30_000;
      await state.storage.setAlarm(armed);
      await instance.alarm();
      expect(relay).not.toHaveBeenCalled();
      expect(await state.storage.getAlarm()).toBe(armed);

      await state.storage.deleteAlarm();
      await Promise.all([instance.alarm(), instance.alarm(), instance.alarm()]);
      expect(relay).toHaveBeenCalledTimes(1);
    });
  });

  it('does not overwrite an earlier alarm scheduled during audit relay', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      const earlier = Date.now() + 10_000;
      vi.spyOn(AuditLog.prototype, 'relay').mockImplementationOnce(async () => {
        await state.storage.setAlarm(earlier);
        throw new Error('queue down');
      });
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBe(earlier);
    });
  });

  it('relays committed rows, advances the watermark, and keeps them for retention', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    await read(stub);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        state.storage.sql
          .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark')
          .one().relayed_seq
      ).toBe(2);
      expect(
        state.storage.sql.exec<{ count: number }>('SELECT count(*) AS count FROM audit_event').one()
          .count
      ).toBe(2);
    });
  });

  it('deletes relayed rows past seven days, at most once per interval', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const oldEvent = JSON.stringify({
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: 'kilo:sts:development',
      type: 'ai.kilo.sts.bundle.delivered',
      time: new Date(eightDaysAgo).toISOString(),
      datacontenttype: 'application/json',
      data: {
        classUid: 6003,
        activityId: 2,
        outcome: 'success',
        actor: { kind: 'workload', id: 'o11y' },
        attributes: {},
      },
    });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
        oldEvent,
        eightDaysAgo
      );
    });
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const first = await read(stub);
    if (first.status !== 'ok') throw new Error('expected ok');
    await read(stub, first.etag);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterFirst = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq')
        .toArray()
        .map(row => row.seq)
    );
    expect(afterFirst).toEqual([2]);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec('UPDATE audit_event SET created_at = ?', eightDaysAgo);
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterSecond = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql.exec<{ count: number }>('SELECT count(*) AS count FROM audit_event').one()
          .count
    );
    expect(afterSecond).toBe(1);
  });
});

describe('secret-crud producer stamps', () => {
  const HOUR_MS = 60 * 60 * 1000;

  function seedWatermark(stub: DurableObjectStub<BundleDO>, relayedSeq: number) {
    return runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'INSERT INTO audit_watermark (id, relayed_seq) VALUES (1, ?)',
        relayedSeq
      );
    });
  }

  it('leaves the stamp null for a pre-rollout producer whose rows all pruned', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await seedWatermark(stub, 50);
    const tail = await stub.secretCrudDeliveryTail('ANY_KEY', 0);
    expect(tail.producerHighSeq).toBe(50);
    expect(tail.unrelayedCount).toBe(0);
    // No retained row to backfill from: the gate's shared deploy-time clock decides.
    expect(tail.producerLastEventAt).toBeNull();
  });

  it('backfills producer_last_event_at from the newest retained audit row', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await seedWatermark(stub, 50);
    const lastDeliveryAt = Date.now() - 721 * HOUR_MS;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
        JSON.stringify({ type: 'test.event', data: { attributes: {} } }),
        lastDeliveryAt
      );
    });
    const tail = await stub.secretCrudDeliveryTail('ANY_KEY', 0);
    expect(tail.producerHighSeq).toBe(50);
    expect(tail.producerLastEventAt).toBe(lastDeliveryAt);
    // The backfill persists: even with the row gone the stamp survives.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DELETE FROM audit_event');
    });
    const again = await stub.secretCrudDeliveryTail('ANY_KEY', 0);
    expect(again.producerLastEventAt).toBe(lastDeliveryAt);
  });

  it('a fresh delivery stamps producer_last_event_at', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } }));
    const before = Date.now();
    expect(await read(stub)).toMatchObject({ status: 'ok' });
    const tail = await stub.secretCrudDeliveryTail('ANY_KEY', 0);
    expect(tail.producerLastEventAt).toBeGreaterThanOrEqual(before);
  });

  it('counts only own-provenance entries for an own-folder tail, legacy rows included', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      const insert = (attributes: Record<string, unknown>) =>
        state.storage.sql.exec(
          'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
          JSON.stringify({ type: 'ai.kilo.sts.bundle.delivered', data: { attributes } }),
          now
        );
      insert({
        secrets: ['ALIASED_KEY:1', 'OWN_KEY:1', 'LEGACY_KEY:1'],
        sources: ['ref:/shared/SHARED_KEY', 'own'],
      });
      insert({ secrets: ['NOPROV_KEY:1'] });
      insert({ secrets: ['FALLBACK_KEY:1'], sources: ['shared'] });
      insert({ secrets: ['GROUP_KEY:1'], sources: ['group'] });
    });
    // The ref-sourced entry is this folder's local alias row being read, so it counts for
    // an own-folder tail; only the direct shared fallback (source 'shared') is excluded.
    expect((await stub.secretCrudDeliveryTail('ALIASED_KEY', 0, true)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('FALLBACK_KEY', 0, true)).deliveriesNamingKey).toBe(
      0
    );
    expect((await stub.secretCrudDeliveryTail('FALLBACK_KEY', 0, false)).deliveriesNamingKey).toBe(
      1
    );
    // A group delivery is not own-folder evidence either, but the broad tier still counts it.
    expect((await stub.secretCrudDeliveryTail('GROUP_KEY', 0, true)).deliveriesNamingKey).toBe(0);
    expect((await stub.secretCrudDeliveryTail('GROUP_KEY', 0, false)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('OWN_KEY', 0, true)).deliveriesNamingKey).toBe(1);
    // Short or missing provenance counts (fail closed) for an own-folder target.
    expect((await stub.secretCrudDeliveryTail('LEGACY_KEY', 0, true)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('NOPROV_KEY', 0, true)).deliveriesNamingKey).toBe(1);
  });

  describe('deliveryTail raw event parsing', () => {
    const DELIVERED = 'ai.kilo.sts.bundle.delivered';

    function seedRows(stub: DurableObjectStub<BundleDO>, rows: readonly string[]) {
      return runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec('DELETE FROM audit_event');
        const now = Date.now();
        for (const raw of rows) {
          state.storage.sql.exec(
            'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
            raw,
            now
          );
        }
      });
    }

    it('performs no JSON parsing when the fallback scan hits the row cap', async () => {
      const stub = getBundleStub(env, config, 'o11y');
      const delivery = JSON.stringify({
        type: DELIVERED,
        data: { attributes: { secrets: ['CAP_KEY:1'] } },
      });
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
           INSERT INTO audit_event (event, created_at)
           SELECT ?, ? FROM n`,
          delivery,
          Date.now()
        );
      });
      const parse = vi.spyOn(JSON, 'parse');
      try {
        const tail = await runInDurableObject(stub, instance =>
          instance.secretCrudDeliveryTail('CAP_KEY', 0)
        );
        expect(tail.scannedAll).toBe(false);
        expect(tail.deliveriesNamingKey).toBe(0);
        expect(parse).not.toHaveBeenCalledWith(delivery);
      } finally {
        parse.mockRestore();
      }
    });

    it('parses only rows that may name a delivery event and still rejects false positives', async () => {
      const stub = getBundleStub(env, config, 'o11y');
      const rawRows = [
        JSON.stringify({ type: 'ai.kilo.sts.other', data: { attributes: { note: DELIVERED } } }),
        JSON.stringify({ type: 'ai.kilo.sts.other', data: { attributes: {} } }),
        `{"type":"\\u0061${DELIVERED.slice(1)}","data":{"attributes":{"secrets":["ESC_KEY:1"]}}}`,
        JSON.stringify({ type: DELIVERED, data: { attributes: { secrets: ['PLAIN_KEY:1'] } } }),
      ];
      await seedRows(stub, rawRows);
      const parse = vi.spyOn(JSON, 'parse');
      try {
        const tail = await runInDurableObject(stub, instance =>
          instance.secretCrudDeliveryTail('PLAIN_KEY', 0)
        );
        expect(tail.scannedAll).toBe(true);
        // The attribute mention, the unicode-escaped type, and the plain delivery row parse;
        // the well-framed non-delivery row with neither is skipped.
        const seededParses = parse.mock.calls.filter(
          ([value]) => typeof value === 'string' && rawRows.includes(value)
        );
        expect(seededParses).toHaveLength(3);
        expect(tail.deliveriesNamingKey).toBe(1);

        const escaped = await runInDurableObject(stub, instance =>
          instance.secretCrudDeliveryTail('ESC_KEY', 0)
        );
        expect(escaped.scannedAll).toBe(true);
        expect(escaped.deliveriesNamingKey).toBe(1);
      } finally {
        parse.mockRestore();
      }
    });

    it('fails closed on truncated, non-object and corrupt raw event rows', async () => {
      for (const corrupt of [
        '{"type":"ai.kilo.sts.bundle.delivered"',
        '[1,2,3]',
        'null',
        '{bad}',
      ]) {
        const stub = getBundleStub(env, config, 'o11y');
        await seedRows(stub, [
          JSON.stringify({ type: 'ai.kilo.sts.other', data: { attributes: {} } }),
          corrupt,
        ]);
        const tail = await runInDurableObject(stub, instance =>
          instance.secretCrudDeliveryTail('ANY_KEY', 0)
        );
        expect(tail.scannedAll, corrupt).toBe(false);
      }
    });
  });
});

describe('bundle delivered key index (B2-M01)', () => {
  const CHECKPOINT_KEY = 'bundle-delivered-key-index-v1-through-seq';

  function seedWatermark(stub: DurableObjectStub<BundleDO>, relayedSeq: number) {
    return runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO audit_watermark (id, relayed_seq) VALUES (1, ?)',
        relayedSeq
      );
    });
  }

  function seedDeliveries(
    stub: DurableObjectStub<BundleDO>,
    rows: Array<{ attributes: Record<string, unknown>; createdAt: number }>
  ) {
    return runInDurableObject(stub, (_instance, state) => {
      for (const row of rows) {
        state.storage.sql.exec(
          'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
          JSON.stringify({
            type: 'ai.kilo.sts.bundle.delivered',
            data: { attributes: row.attributes },
          }),
          row.createdAt
        );
      }
      return state.storage.sql
        .exec<{ count: number }>('SELECT count(*) AS count FROM bundle_delivered_key')
        .one().count;
    });
  }

  async function restart(stub: DurableObjectStub<BundleDO>): Promise<DurableObjectStub<BundleDO>> {
    await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    return getBundleStub(env, config, 'o11y');
  }

  function indexRows(stub: DurableObjectStub<BundleDO>) {
    return runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ seq: number; key: string; own_folder: number }>(
          'SELECT seq, key, own_folder FROM bundle_delivered_key ORDER BY seq, key'
        )
        .toArray()
    );
  }

  function checkpoint(stub: DurableObjectStub<BundleDO>) {
    return runInDurableObject(
      stub,
      (_instance, state) => state.storage.kv.get<number>(CHECKPOINT_KEY) ?? null
    );
  }

  const deliveredJson = (secrets: string[], sources: string[]) =>
    JSON.stringify({
      type: 'ai.kilo.sts.bundle.delivered',
      data: { attributes: { secrets, sources } },
    });

  const reconstruct = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  const rawDeliveredEvent = (
    attributes: Record<string, string | number | boolean | string[]>,
    id: string
  ): AuditEvent =>
    reconstruct(
      AuditEventSchema.parse({
        specversion: '1.0',
        id,
        source: 'kilo:sts:development',
        type: 'ai.kilo.sts.bundle.delivered',
        time: '2026-01-01T00:00:00.000Z',
        datacontenttype: 'application/json',
        data: {
          classUid: 6003,
          activityId: 2,
          outcome: 'success',
          actor: { kind: 'workload', id: 'o11y' },
          attributes,
        },
      })
    );

  const deliveryAuditCounts = (stub: DurableObjectStub<BundleDO>) =>
    runInDurableObject(stub, (_instance, state) => ({
      auditEvents: state.storage.sql
        .exec<{ count: number }>('SELECT count(*) AS count FROM audit_event')
        .one().count,
      indexRows: state.storage.sql
        .exec<{ count: number }>('SELECT count(*) AS count FROM bundle_delivered_key')
        .one().count,
      checkpoint: state.storage.kv.get<number>(CHECKPOINT_KEY) ?? null,
    }));

  function measureReads<T>(state: DurableObjectState, fn: () => T): { value: T; rowsRead: number } {
    const seen: Array<() => number> = [];
    const origExec = state.storage.sql.exec.bind(state.storage.sql);
    const execSpy = vi.spyOn(state.storage.sql, 'exec').mockImplementation(((
      query: string,
      ...bindings: unknown[]
    ) => {
      const cursor = origExec(query, ...bindings);
      seen.push(() => cursor.rowsRead);
      return cursor;
    }) as typeof state.storage.sql.exec);
    try {
      const value = fn();
      return { value, rowsRead: seen.reduce((sum, rowsRead) => sum + rowsRead(), 0) };
    } finally {
      execSpy.mockRestore();
    }
  }

  it('binds a 95-name delivery as a scalar json_each object and indexes it identically live and on backfill', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const names = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix}_${String(i).padStart(2, '0')}`);
    const secrets: Array<{
      name: string;
      version: number;
      source?: SecretSource;
      sharedTarget?: string;
    }> = [
      ...names('OWN', 60).map(name => ({ name, version: 1, source: 'own' as const })),
      ...names('SHARED', 15).map(name => ({ name, version: 1, source: 'shared' as const })),
      ...names('GROUP', 10).map(name => ({ name, version: 1, source: 'group' as const })),
      ...names('ALIAS', 5).map((name, i) => ({
        name,
        version: 1,
        source: 'own' as const,
        sharedTarget: `REF_TARGET_0${i}`,
      })),
      // Collisions: duplicate names merge with own-folder winning, and a name that is
      // also a ref target stays shared-only when every contribution is shared.
      { name: 'SHARED_00', version: 2, source: 'own' as const },
      { name: 'OWN_00', version: 2, source: 'shared' as const },
      { name: 'REF_TARGET_00', version: 1, source: 'shared' as const },
      { name: '__proto__', version: 1, source: 'own' as const },
      { name: 'constructor', version: 1, source: 'shared' as const },
    ];
    expect(secrets).toHaveLength(95);
    const missing = ['MISSING_00', 'MISSING_01', 'MISSING_02'];

    const live = await runInDurableObject(stub, async (_instance, state) => {
      const event = bundleDeliveredEvent({
        environment: config.environment,
        workload: 'o11y',
        etag: 'wide-etag',
        stale: false,
        secrets,
        missing,
        run: null,
      });
      const encodedSecrets = encodeBundleDeliveredSecretAttributes(secrets);
      const encodedEvent = bundleDeliveredEvent({
        environment: config.environment,
        workload: 'o11y',
        etag: 'wide-etag',
        stale: false,
        encodedSecrets,
        missing,
        run: null,
      });
      const projected = projectBundleDeliveredKeys(event);
      const projectedFromSecrets = projectBundleDeliveredAttributes(encodedSecrets);
      const valuesJson = bundleDeliveredKeyValuesJson(projected);
      // Native scalar expansion: for an object binding `json_each` exposes each member
      // name as `key` and its 0 | 1 flag as `atom` (no array indexes, no nested arrays).
      const expanded = state.storage.sql
        .exec<{ key: string; atom: number }>('SELECT key, atom FROM json_each(?)', valuesJson)
        .toArray();
      const emptyJson = bundleDeliveredKeyValuesJson([]);
      const emptyExpanded = state.storage.sql
        .exec<{ key: string; atom: number }>('SELECT key, atom FROM json_each(?)', emptyJson)
        .toArray();
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      // One raw-secrets delivery and one pre-encoded delivery of the same attributes.
      await log.appendBundleDelivery('sts:staging:bundle:o11y', event);
      await log.appendBundleDelivery('sts:staging:bundle:o11y', encodedEvent);
      return {
        projected,
        projectedFromSecrets,
        expanded,
        emptyJson,
        emptyExpanded,
        attributes: event.data.attributes,
        encodedAttributes: encodedEvent.data.attributes,
      };
    });

    expect(live.projectedFromSecrets).toEqual(live.projected);
    expect(live.encodedAttributes).toEqual(live.attributes);
    const byKey = new Map(live.projected.map(row => [row.key, row.ownFolder]));
    expect(byKey.size).toBe(97);
    expect(byKey.get('OWN_00')).toBe(1);
    expect(byKey.get('OWN_59')).toBe(1);
    expect(byKey.get('SHARED_00')).toBe(1);
    expect(byKey.get('SHARED_01')).toBe(0);
    expect(byKey.get('GROUP_00')).toBe(0);
    expect(byKey.get('ALIAS_00')).toBe(1);
    expect(byKey.get('REF_TARGET_00')).toBe(0);
    expect(byKey.get('REF_TARGET_04')).toBe(0);
    expect(byKey.get('__proto__')).toBe(1);
    expect(byKey.get('constructor')).toBe(0);
    for (const name of missing) expect(byKey.has(name)).toBe(false);

    const sortRows = <T extends { key: string }>(rows: T[]): T[] =>
      [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    expect(sortRows(live.expanded)).toEqual(
      sortRows(live.projected.map(row => ({ key: row.key, atom: row.ownFolder })))
    );
    expect(live.emptyJson).toBe('{}');
    expect(live.emptyExpanded).toEqual([]);

    const expectedRows = (seqs: number[]) =>
      seqs.flatMap(seq =>
        live.projected.map(row => ({ seq, key: row.key, own_folder: row.ownFolder }))
      );
    const sortIndexRows = (rows: Array<{ seq: number; key: string; own_folder: number }>) =>
      [...rows].sort((a, b) => a.seq - b.seq || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    expect(sortIndexRows(await indexRows(stub))).toEqual(sortIndexRows(expectedRows([1, 2])));
    expect((await stub.secretCrudDeliveryTail('SHARED_01', 0)).deliveriesNamingKey).toBe(2);
    expect((await stub.secretCrudDeliveryTail('SHARED_01', 0, true)).deliveriesNamingKey).toBe(0);
    expect((await stub.secretCrudDeliveryTail('GROUP_09', 0, true)).deliveriesNamingKey).toBe(0);
    expect((await stub.secretCrudDeliveryTail('OWN_59', 0, true)).deliveriesNamingKey).toBe(2);
    expect((await stub.secretCrudDeliveryTail('__proto__', 0, true)).deliveriesNamingKey).toBe(2);
    expect((await stub.secretCrudDeliveryTail('REF_TARGET_04', 0)).deliveriesNamingKey).toBe(2);
    expect((await stub.secretCrudDeliveryTail('MISSING_00', 0)).deliveriesNamingKey).toBe(0);

    // A third copy lands as an unindexed legacy row; restart + bounded backfill must
    // reproduce the identical projection from the stored event alone.
    await seedDeliveries(stub, [{ attributes: live.attributes, createdAt: Date.now() }]);
    stub = await restart(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(sortIndexRows(await indexRows(stub))).toEqual(sortIndexRows(expectedRows([1, 2, 3])));
    expect((await stub.secretCrudDeliveryTail('SHARED_01', 0)).deliveriesNamingKey).toBe(3);
    expect((await stub.secretCrudDeliveryTail('SHARED_01', 0, true)).deliveriesNamingKey).toBe(0);
    expect((await stub.secretCrudDeliveryTail('constructor', 0)).deliveriesNamingKey).toBe(3);
  });

  it('counts a same-event name+ref duplicate once with own-folder merged', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const indexedBefore = await seedDeliveries(stub, [
      {
        attributes: { secrets: ['SHARED_KEY:1'], sources: ['ref:/shared/SHARED_KEY'] },
        createdAt: Date.now(),
      },
    ]);
    expect(indexedBefore).toBe(0);
    stub = await restart(stub);
    // Startup only detects the gap and arms the alarm; the slice runs there.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.secretCrudDeliveryTail('SHARED_KEY', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('SHARED_KEY', 0, true)).deliveriesNamingKey).toBe(1);
    expect(await indexRows(stub)).toEqual([{ seq: 1, key: 'SHARED_KEY', own_folder: 1 }]);
  });

  it('projects ref targets in sources past the secret list and rejects an empty target', () => {
    const delivered = (attributes: Record<string, unknown>) =>
      ({ type: 'ai.kilo.sts.bundle.delivered', data: { attributes } }) as AuditEvent;
    expect(
      projectBundleDeliveredKeys(
        delivered({ secrets: ['OWN_KEY:1'], sources: ['own', 'ref:/shared/EXTRA_REF'] })
      )
    ).toEqual([
      { key: 'OWN_KEY', ownFolder: 1 },
      { key: 'EXTRA_REF', ownFolder: 0 },
    ]);
    expect(() =>
      projectBundleDeliveredKeys(delivered({ secrets: [], sources: ['ref:/shared/'] }))
    ).toThrow('malformed bundle.delivered audit attributes');
  });

  it('treats the cutoff strictly: a row exactly at sinceMs does not count', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    await seedWatermark(stub, 10);
    const cutoff = Date.now();
    await seedDeliveries(stub, [
      { attributes: { secrets: ['AT_CUTOFF_KEY:1'], sources: ['own'] }, createdAt: cutoff },
      {
        attributes: { secrets: ['AFTER_CUTOFF_KEY:1'], sources: ['own'] },
        createdAt: cutoff + 1,
      },
    ]);
    stub = await restart(stub);
    const at = await stub.secretCrudDeliveryTail('AT_CUTOFF_KEY', cutoff);
    expect(at.deliveriesNamingKey).toBe(0);
    expect(at.scannedAll).toBe(true);
    const after = await stub.secretCrudDeliveryTail('AFTER_CUTOFF_KEY', cutoff);
    expect(after.deliveriesNamingKey).toBe(1);
    expect(after.scannedAll).toBe(true);
  });

  it('matches keys exactly, not by prefix', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    await seedDeliveries(stub, [
      {
        attributes: { secrets: ['FOO:1', 'FOOBAR:1'], sources: ['own', 'own'] },
        createdAt: Date.now(),
      },
    ]);
    stub = await restart(stub);
    expect((await stub.secretCrudDeliveryTail('FOO', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('FOOBAR', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('FO', 0)).deliveriesNamingKey).toBe(0);
  });

  it('reports scannedAll false on a clock-regression hole inside the scanned range', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    await seedWatermark(stub, 10);
    const cutoff = Date.now();
    await seedDeliveries(stub, [
      {
        attributes: { secrets: ['VISIBLE_KEY:1'], sources: ['own'] },
        createdAt: cutoff + 10,
      },
      {
        attributes: { secrets: ['HOLE_KEY:1'], sources: ['own'] },
        createdAt: cutoff - 10,
      },
      {
        attributes: { secrets: ['VISIBLE_KEY:1'], sources: ['own'] },
        createdAt: cutoff + 20,
      },
    ]);
    stub = await restart(stub);
    const hole = await stub.secretCrudDeliveryTail('HOLE_KEY', cutoff);
    expect(hole.deliveriesNamingKey).toBe(0);
    expect(hole.scannedAll).toBe(false);
    const visible = await stub.secretCrudDeliveryTail('VISIBLE_KEY', cutoff);
    expect(visible.deliveriesNamingKey).toBe(2);
    expect(visible.scannedAll).toBe(false);
  });

  it('bounds the indexed delivery-tail count to the active sequence range', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const cutoff = Date.now();
    await seedDeliveries(
      stub,
      Array.from({ length: 300 }, () => ({
        attributes: { secrets: ['HISTORY_KEY:1'], sources: ['own'] },
        createdAt: cutoff - 10_000,
      }))
    );
    await seedDeliveries(stub, [
      { attributes: { secrets: ['HISTORY_KEY:1'], sources: ['own'] }, createdAt: cutoff + 10 },
      { attributes: { secrets: ['HISTORY_KEY:1'], sources: ['shared'] }, createdAt: cutoff + 10 },
      { attributes: { secrets: ['HISTORY_KEY:1'], sources: ['own'] }, createdAt: cutoff - 10 },
      { attributes: { secrets: ['HISTORY_KEY:1'], sources: ['own'] }, createdAt: cutoff + 20 },
    ]);
    stub = await restart(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await seedWatermark(stub, 304);
    const results = await runInDurableObject(stub, (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const countCursors: Array<{ rowsRead: number }> = [];
      const origExec = state.storage.sql.exec.bind(state.storage.sql);
      const execSpy = vi.spyOn(state.storage.sql, 'exec').mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        const cursor = origExec(query, ...bindings);
        if (query.includes('bundle_delivered_key') && query.includes('count(')) {
          countCursors.push(cursor);
        }
        return cursor;
      }) as typeof state.storage.sql.exec);
      try {
        const all = log.deliveryTailIndexed('HISTORY_KEY', cutoff);
        const own = log.deliveryTailIndexed('HISTORY_KEY', cutoff, true);
        return {
          all,
          own,
          countCursors: countCursors.map(cursor => cursor.rowsRead),
        };
      } finally {
        execSpy.mockRestore();
      }
    });
    // Active seqs 301, 302, 304 match; the clock-regression hole at 303 is excluded but fails closed.
    expect(results.all).toMatchObject({
      deliveriesNamingKey: 3,
      scannedAll: false,
      scannedFromSeq: 301,
      scannedMaxSeq: 304,
    });
    expect(results.own).toMatchObject({
      deliveriesNamingKey: 2,
      scannedAll: false,
      scannedFromSeq: 301,
      scannedMaxSeq: 304,
    });
    expect(results.countCursors).toHaveLength(2);
    // Bounded to the 4-row active sequence range instead of scanning all 304 retained rows.
    for (const rowsRead of results.countCursors) {
      expect(rowsRead).toBeLessThan(50);
    }
  });

  it('persists the delivered-key checkpoint and serves the indexed tail from the log storage', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const results = await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const event = bundleDeliveredEvent({
        environment: config.environment,
        workload: 'o11y',
        etag: 'storage-etag',
        stale: false,
        secrets: [{ name: 'STORAGE_KEY', version: 1, source: 'own' }],
        missing: [],
        run: null,
      });
      const seq = await log.appendBundleDelivery('sts:staging:bundle:o11y', event);
      return {
        seq,
        storedCheckpoint: state.storage.kv.get<number>(BUNDLE_DELIVERED_KEY_CHECKPOINT),
        tail: log.deliveryTailIndexed('STORAGE_KEY', Date.now() - 60_000),
      };
    });
    expect(results.seq).toBe(1);
    expect(results.storedCheckpoint).toBe(1);
    expect(results.tail).toMatchObject({
      deliveriesNamingKey: 1,
      scannedAll: true,
      producerHighSeq: 1,
    });
  });

  it('adds the created_at index and bounds delivery-tail and lastEventAt reads over retained history', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const cutoff = Date.now();
    const old = cutoff - 100_000;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
         INSERT INTO audit_event (event, created_at)
         SELECT ?, ? FROM n`,
        deliveredJson(['HISTORY_KEY:1'], ['own']),
        old
      );
      for (const [createdAt, source] of [
        [cutoff + 10, 'own'],
        [cutoff + 20, 'shared'],
        [cutoff + 30, 'own'],
      ] as const) {
        state.storage.sql.exec(
          'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
          deliveredJson(['TAIL_KEY:1'], [source]),
          createdAt
        );
      }
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO audit_watermark (id, relayed_seq) VALUES (1, 1203)'
      );
    });
    const results = await runInDurableObject(stub, (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      expect(log.backfillDeliveredKeys(2_000, 10_000).done).toBe(true);
      const indexNames = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'audit_event_created_at'"
        )
        .toArray();
      const indexed = measureReads(state, () => log.deliveryTailIndexed('TAIL_KEY', cutoff));
      const fallback = measureReads(state, () => log.deliveryTail('TAIL_KEY', cutoff));
      const lastEvent = measureReads(state, () => log.lastEventAt());
      const emptyIndexed = measureReads(state, () =>
        log.deliveryTailIndexed('TAIL_KEY', cutoff + 100)
      );
      const emptyFallback = measureReads(state, () => log.deliveryTail('TAIL_KEY', cutoff + 100));
      const emptyLastEvent = measureReads(state, () => log.lastEventAt());
      // An older sequence with the newest timestamp must still win the covering-index seek.
      state.storage.sql.exec('UPDATE audit_event SET created_at = ? WHERE seq = 1', cutoff + 40);
      const outOfOrderLastEvent = measureReads(state, () => log.lastEventAt());
      return {
        indexNames,
        indexed,
        fallback,
        lastEvent,
        emptyIndexed,
        emptyFallback,
        emptyLastEvent,
        outOfOrderLastEvent,
      };
    });
    expect(results.indexNames).toEqual([{ name: 'audit_event_created_at' }]);
    const expectedTail = {
      deliveriesNamingKey: 3,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 1203,
      scannedFromSeq: 1201,
      scannedMaxSeq: 1203,
    };
    expect(results.indexed.value).toEqual(expectedTail);
    expect(results.fallback.value).toEqual(expectedTail);
    expect(results.indexed.rowsRead).toBeLessThan(60);
    expect(results.fallback.rowsRead).toBeLessThan(60);
    expect(results.lastEvent.value).toBe(cutoff + 30);
    expect(results.lastEvent.rowsRead).toBeLessThanOrEqual(4);
    const expectedEmpty = {
      deliveriesNamingKey: 0,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 1203,
      scannedFromSeq: 1204,
      scannedMaxSeq: 1203,
    };
    expect(results.emptyIndexed.value).toEqual(expectedEmpty);
    expect(results.emptyFallback.value).toEqual(expectedEmpty);
    expect(results.emptyIndexed.rowsRead).toBeLessThan(40);
    expect(results.emptyFallback.rowsRead).toBeLessThan(40);
    expect(results.emptyLastEvent.value).toBe(cutoff + 30);
    expect(results.emptyLastEvent.rowsRead).toBeLessThanOrEqual(4);
    expect(results.outOfOrderLastEvent.value).toBe(cutoff + 40);
    expect(results.outOfOrderLastEvent.rowsRead).toBeLessThanOrEqual(4);
  });

  it('reads the watermark and newest sequence once on fallback and cold indexed tails', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const cutoff = Date.now();
    await seedDeliveries(
      stub,
      [cutoff + 10, cutoff + 20, cutoff + 30].map(createdAt => ({
        attributes: { secrets: ['TAIL_KEY:1'], sources: ['own'] },
        createdAt,
      }))
    );
    await seedWatermark(stub, 3);
    const results = await runInDurableObject(stub, (_instance, state) => {
      const backfilled = new AuditLog(state.storage, env.AUDIT_QUEUE);
      expect(backfilled.backfillDeliveredKeys(1_000, 10_000).done).toBe(true);

      const countHeadReads = <T>(
        fn: (log: AuditLog) => T
      ): { value: T; watermark: number; newest: number } => {
        const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
        let watermarkReads = 0;
        let newestReads = 0;
        const origExec = state.storage.sql.exec.bind(state.storage.sql);
        const execSpy = vi.spyOn(state.storage.sql, 'exec').mockImplementation(((
          query: string,
          ...bindings: unknown[]
        ) => {
          if (/audit_watermark/i.test(query)) watermarkReads += 1;
          if (
            /audit_event/i.test(query) &&
            /order by .*seq.*desc/i.test(query) &&
            /limit/i.test(query)
          ) {
            newestReads += 1;
          }
          return origExec(query, ...bindings);
        }) as typeof state.storage.sql.exec);
        try {
          return { value: fn(log), watermark: watermarkReads, newest: newestReads };
        } finally {
          execSpy.mockRestore();
        }
      };

      const indexed = countHeadReads(log => log.deliveryTailIndexed('TAIL_KEY', cutoff));
      state.storage.kv.put(CHECKPOINT_KEY, 0);
      const fallback = countHeadReads(log => log.deliveryTailIndexed('TAIL_KEY', cutoff));
      return { indexed, fallback };
    });
    const expected = {
      deliveriesNamingKey: 3,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 3,
      scannedFromSeq: 1,
      scannedMaxSeq: 3,
    };
    expect(results.indexed.value).toEqual(expected);
    expect(results.indexed.watermark).toBe(1);
    expect(results.indexed.newest).toBe(1);
    expect(results.fallback.value).toEqual(expected);
    expect(results.fallback.watermark).toBe(1);
    expect(results.fallback.newest).toBe(1);
  });

  it('keeps clock-regression holes and unrelayed-only tails bounded to the active window', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const cutoff = Date.now();
    const old = cutoff - 100_000;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 800)
         INSERT INTO audit_event (event, created_at)
         SELECT ?, ? FROM n`,
        deliveredJson(['HISTORY_KEY:1'], ['own']),
        old
      );
      for (const [createdAt, secret] of [
        [cutoff + 10, 'TAIL_KEY:1'],
        [cutoff - 10, 'TAIL_KEY:1'],
        [cutoff + 20, 'TAIL_KEY:1'],
      ] as const) {
        state.storage.sql.exec(
          'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
          deliveredJson([secret], ['own']),
          createdAt
        );
      }
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO audit_watermark (id, relayed_seq) VALUES (1, 803)'
      );
    });
    const results = await runInDurableObject(stub, (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      expect(log.backfillDeliveredKeys(1_000, 10_000).done).toBe(true);
      const holeIndexed = measureReads(state, () => log.deliveryTailIndexed('TAIL_KEY', cutoff));
      const holeFallback = measureReads(state, () => log.deliveryTail('TAIL_KEY', cutoff));
      state.storage.sql.exec('UPDATE audit_watermark SET relayed_seq = 798 WHERE id = 1');
      const unrelayedIndexed = measureReads(state, () =>
        log.deliveryTailIndexed('TAIL_KEY', cutoff + 100)
      );
      const unrelayedFallback = measureReads(state, () =>
        log.deliveryTail('TAIL_KEY', cutoff + 100)
      );
      return { holeIndexed, holeFallback, unrelayedIndexed, unrelayedFallback };
    });
    const expectedHole = {
      deliveriesNamingKey: 2,
      unrelayedCount: 0,
      scannedAll: false,
      producerHighSeq: 803,
      scannedFromSeq: 801,
      scannedMaxSeq: 803,
    };
    expect(results.holeIndexed.value).toEqual(expectedHole);
    expect(results.holeFallback.value).toEqual(expectedHole);
    expect(results.holeIndexed.rowsRead).toBeLessThan(60);
    expect(results.holeFallback.rowsRead).toBeLessThan(60);
    const expectedUnrelayed = {
      deliveriesNamingKey: 3,
      unrelayedCount: 5,
      scannedAll: true,
      producerHighSeq: 803,
      scannedFromSeq: 799,
      scannedMaxSeq: 803,
    };
    expect(results.unrelayedIndexed.value).toEqual(expectedUnrelayed);
    expect(results.unrelayedFallback.value).toEqual(expectedUnrelayed);
    expect(results.unrelayedIndexed.rowsRead).toBeLessThan(60);
    expect(results.unrelayedFallback.rowsRead).toBeLessThan(60);
  });

  it('rolls back the audit row, index rows and checkpoint when the index write fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_SLACK_WEBHOOK_PAGE: { version: 1 } }));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER delivered_key_insert_fails BEFORE INSERT ON bundle_delivered_key BEGIN SELECT RAISE(ABORT, 'index unavailable'); END`
      );
    });
    try {
      expect(await read(stub)).toMatchObject({
        status: 'unavailable',
        reason: 'audit_write_failed',
      });
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER delivered_key_insert_fails');
      });
    }
    expect((await auditRows(stub)).count).toBe(0);
    expect(await indexRows(stub)).toEqual([]);
    expect(await checkpoint(stub)).toBe(0);
    expect((await read(stub)).status).toBe('ok');
    expect((await auditRows(stub)).count).toBe(1);
    expect(await checkpoint(stub)).toBe(1);
  });

  it('catches up raw rows appended past the checkpoint on restart (rollback/redeploy)', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    const indexedBefore = await seedDeliveries(
      stub,
      [0, 1, 2].map(() => ({
        attributes: { secrets: ['CATCHUP_KEY:1'], sources: ['own'] },
        createdAt: now,
      }))
    );
    expect(indexedBefore).toBe(0);
    stub = await restart(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const tail = await stub.secretCrudDeliveryTail('CATCHUP_KEY', 0);
    expect(tail.deliveriesNamingKey).toBe(3);
    expect(tail.scannedAll).toBe(true);
    expect(tail.producerHighSeq).toBe(3);
    expect(await checkpoint(stub)).toBe(3);
    expect(await indexRows(stub)).toHaveLength(3);
  });

  it('cascades index rows on watermark-guarded prune and preserves unrelayed hits', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    await seedWatermark(stub, 1);
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    await seedDeliveries(stub, [
      { attributes: { secrets: ['PRUNED_KEY:1'], sources: ['own'] }, createdAt: eightDaysAgo },
      { attributes: { secrets: ['UNRELAYED_KEY:1'], sources: ['own'] }, createdAt: Date.now() },
    ]);
    stub = await restart(stub);
    // Nothing is indexed on the cold-start path; the alarm slice indexes both rows.
    expect(await indexRows(stub)).toHaveLength(0);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(
        state.storage.sql
          .exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq')
          .toArray()
      ).toEqual([{ seq: 2 }]);
    });
    expect(await indexRows(stub)).toEqual([{ seq: 2, key: 'UNRELAYED_KEY', own_folder: 1 }]);
    expect((await stub.secretCrudDeliveryTail('UNRELAYED_KEY', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('PRUNED_KEY', 0)).deliveriesNamingKey).toBe(0);
    // Empty-range indexed tail (sinceMs past every retained row, watermark >= high seq) answers cleanly.
    await seedWatermark(stub, 2);
    const emptyTail = await stub.secretCrudDeliveryTail('UNRELAYED_KEY', Date.now() + 60_000);
    expect(emptyTail).toMatchObject({
      deliveriesNamingKey: 0,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 2,
    });
  });
  it('fails closed on a malformed delivery row, rolls back the slice without advancing checkpoint, and backs off alarm retry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    await seedDeliveries(stub, [
      { attributes: { secrets: ['GOOD_KEY:1'], sources: ['own'] }, createdAt: now },
      { attributes: { secrets: 'not-an-array' }, createdAt: now },
    ]);
    await seedWatermark(stub, 2);
    stub = await restart(stub);
    expect(await checkpoint(stub)).toBe(0);
    expect(await indexRows(stub)).toEqual([]);
    const tail = await stub.secretCrudDeliveryTail('MISSING_KEY', 0);
    expect(tail.scannedAll).toBe(false);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      const before = Date.now();
      await instance.alarm();
      const scheduled = await state.storage.getAlarm();
      expect(scheduled).not.toBeNull();
      expect(scheduled! - before).toBeGreaterThanOrEqual(55_000);
    });
  });

  it('fails closed when a delivery row records a mismatched secretCount', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let stub = getBundleStub(env, config, 'o11y');
    await seedDeliveries(stub, [
      {
        attributes: { secretCount: 2, secrets: ['ONLY_ONE:1'], sources: ['own'] },
        createdAt: Date.now(),
      },
    ]);
    stub = await restart(stub);
    expect(await checkpoint(stub)).toBe(0);
    const tail = await stub.secretCrudDeliveryTail('MISSING_KEY', 0);
    expect(tail.scannedAll).toBe(false);
  });

  it('does not advance checkpoint past an unindexed gap on live delivery and catches up cleanly on backfill', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    // Seed a raw unindexed delivery row (simulating a pre-index rollback row), leaving checkpoint at 0.
    await seedDeliveries(stub, [
      { attributes: { secrets: ['GAP_KEY:1'], sources: ['own'] }, createdAt: Date.now() },
    ]);
    expect(await checkpoint(stub)).toBe(0);
    expect((await read(stub)).status).toBe('ok');
    // Live delivery writes its own index row at seq 2 without skipping seq 1 in the checkpoint.
    expect(await checkpoint(stub)).toBe(0);
    expect(await indexRows(stub)).toEqual([{ seq: 2, key: 'O11Y_CF_AE_API_TOKEN', own_folder: 1 }]);
    // Backfill indexes seq 1 (idempotently skipping seq 2) and advances checkpoint to 2,
    // on the deferred alarm slice rather than inside the cold start.
    const fresh = await restart(stub);
    expect(await checkpoint(fresh)).toBe(0);
    expect(await runDurableObjectAlarm(fresh)).toBe(true);
    expect(await checkpoint(fresh)).toBe(2);
    expect((await fresh.secretCrudDeliveryTail('GAP_KEY', 0)).deliveriesNamingKey).toBe(1);
    expect(
      (await fresh.secretCrudDeliveryTail('O11Y_CF_AE_API_TOKEN', 0)).deliveriesNamingKey
    ).toBe(1);
  });

  it('does not bypass relay retry backoff while backfill alarms run every second', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    // An unindexed gap row puts the restarted instance into the pending state the
    // alarm gate keys on; startup arms the relay fence, which this test clears so the
    // first manual alarm is the one that earns the relay backoff.
    await seedDeliveries(stub, [
      { attributes: { secrets: ['GAP_KEY:1'], sources: ['own'] }, createdAt: Date.now() },
    ]);
    stub = await restart(stub);
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.delete('audit-relay-next-at');
      const relaySpy = vi
        .spyOn(AuditLog.prototype, 'relay')
        .mockRejectedValueOnce(new Error('down'));
      const backfillSpy = vi
        .spyOn(AuditLog.prototype, 'backfillDeliveredKeys')
        .mockReturnValue({ done: false, checkpoint: 0, indexedKeys: 0 });
      try {
        await state.storage.deleteAlarm();
        // First alarm attempts relay, fails, records 60s relay backoff, and schedules 1s backfill.
        await instance.alarm();
        expect(relaySpy).toHaveBeenCalledTimes(1);
        const nextAlarm = await state.storage.getAlarm();
        expect(nextAlarm).not.toBeNull();
        expect(nextAlarm! - Date.now()).toBeLessThan(5_000);
        // Immediate backfill alarm must NOT invoke relay again while relay backoff is active.
        await state.storage.deleteAlarm();
        await instance.alarm();
        expect(relaySpy).toHaveBeenCalledTimes(1);
      } finally {
        relaySpy.mockRestore();
        backfillSpy.mockRestore();
      }
    });
  });

  it('does not store the 6-hour audit prune deadline as a relay fence and preserves the 30s initial relay delay during backfill', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    // Simulate an already-relayed log (unrelayedCount === 0) with backfill still pending on restart.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put('delivered-key-backfill-pending', true);
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO audit_watermark (id, relayed_seq) VALUES (1, 1)'
      );
    });
    stub = await restart(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const relaySpy = vi.spyOn(AuditLog.prototype, 'relay').mockResolvedValue(1);
      const backfillSpy = vi
        .spyOn(AuditLog.prototype, 'backfillDeliveredKeys')
        .mockReturnValue({ done: false, checkpoint: 0, indexedKeys: 0 });
      try {
        await state.storage.deleteAlarm();
        await instance.alarm();
        expect(state.storage.kv.get<number>('audit-relay-next-at')).toBeUndefined();
        expect(state.storage.kv.get<boolean>('delivered-key-backfill-pending')).toBe(true);
      } finally {
        relaySpy.mockRestore();
        backfillSpy.mockRestore();
      }
    });
    // A fresh delivery while backfill is pending sets a ~30s initial relay fence (never 6h) so the
    // next 1s backfill wake does not bypass RELAY_DELAY_MS.
    const beforeRead = Date.now();
    await read(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const fence = state.storage.kv.get<number>('audit-relay-next-at');
      expect(fence).toBeDefined();
      expect(fence! - beforeRead).toBeGreaterThanOrEqual(25_000);
      expect(fence! - beforeRead).toBeLessThan(60_000);
      const relaySpy = vi.spyOn(AuditLog.prototype, 'relay');
      try {
        await state.storage.deleteAlarm();
        await instance.alarm();
        expect(relaySpy).not.toHaveBeenCalled();
        // Once the 30s relay delay expires, the next alarm relays the fresh row immediately.
        state.storage.kv.put('audit-relay-next-at', Date.now() - 1);
      } finally {
        relaySpy.mockRestore();
      }
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        state.storage.sql
          .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark')
          .one().relayed_seq
      ).toBe(2);
    });
  });

  it('bounds delivered-key backfill by projected key count across multiple alarms', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    // 70 deliveries x 100 secrets = 7,000 index rows: exceeds both startup (1,000) and one alarm (5,000).
    const heavySecrets = Array.from({ length: 100 }, (_, i) => `HEAVY_KEY_${i}:1`);
    const heavySources = Array.from({ length: 100 }, () => 'own');
    await seedDeliveries(
      stub,
      Array.from({ length: 70 }, () => ({
        attributes: { secrets: heavySecrets, sources: heavySources },
        createdAt: now,
      }))
    );
    stub = await restart(stub);
    // Startup runs no slice: it only detects the gap and arms the 1s alarm.
    expect(await checkpoint(stub)).toBe(0);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // First alarm caps at 5,000 keys (50 deliveries -> seq 50) and re-arms for the tail.
    expect(await checkpoint(stub)).toBe(50);
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.kv.get<boolean>('delivered-key-backfill-pending')).toBe(true);
    });
    // Second alarm finishes the remaining 10 deliveries (seq 70) and clears pending flag.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await checkpoint(stub)).toBe(70);
    const tail = await stub.secretCrudDeliveryTail('HEAVY_KEY_0', 0);
    expect(tail.scannedAll).toBe(true);
    expect(tail.deliveriesNamingKey).toBe(70);
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.kv.get<boolean>('delivered-key-backfill-pending')).toBeUndefined();
    });
  });

  it('makes forward progress on a single delivery exceeding the per-slice key budget', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    // Row 1 has 6,000 secrets (> the 5,000 alarm cap); row 2 has 1 secret.
    await seedDeliveries(stub, [
      {
        attributes: {
          secrets: Array.from({ length: 6_000 }, (_, i) => `GIANT_${i}:1`),
          sources: Array.from({ length: 6_000 }, () => 'own'),
        },
        createdAt: now,
      },
      { attributes: { secrets: ['TAIL_KEY:1'], sources: ['own'] }, createdAt: now },
    ]);
    stub = await restart(stub);
    // The first alarm indexes row 1 completely despite the cap (one row always progresses)
    // and defers row 2; the next alarm takes the tail.
    expect(await checkpoint(stub)).toBe(0);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await checkpoint(stub)).toBe(1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await checkpoint(stub)).toBe(2);
    expect((await stub.secretCrudDeliveryTail('GIANT_0', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('GIANT_5999', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('TAIL_KEY', 0)).deliveriesNamingKey).toBe(1);
  });

  it('checks the next row projection before inserting so multi-key deliveries do not overshoot the budget', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    // 5 deliveries x 256 keys = 1,280 keys, all inside one alarm slice's 5,000-key budget:
    // the projection check only defers a row that would push a slice over its budget.
    const batchSecrets = Array.from({ length: 256 }, (_, i) => `BATCH_KEY_${i}:1`);
    const batchSources = Array.from({ length: 256 }, () => 'own');
    await seedDeliveries(
      stub,
      Array.from({ length: 5 }, () => ({
        attributes: { secrets: batchSecrets, sources: batchSources },
        createdAt: now,
      }))
    );
    stub = await restart(stub);
    expect(await checkpoint(stub)).toBe(0);
    expect(await indexRows(stub)).toHaveLength(0);
    // One alarm slice fits all five rows (1,280 keys under the 5,000 cap).
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await checkpoint(stub)).toBe(5);
    expect(await indexRows(stub)).toHaveLength(1_280);
  });

  it('skips live-indexed suffix (including zero-key deliveries) in O(1) without scanning live rows', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    const liveSecretNames = Array.from({ length: 20 }, (_, i) => `LIVE_KEY_${i}`);
    await seedDeliveries(stub, [
      {
        attributes: {
          secrets: liveSecretNames.map(name => `${name}:1`),
          sources: liveSecretNames.map(() => 'own'),
        },
        createdAt: now,
      },
    ]);
    // Append 505 real live deliveries (255 multi-key + 250 zero-key), exceeding both the 500-row
    // slice cap and the 1,000-key startup budget.
    await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const populated = bundleDeliveredEvent({
        environment: config.environment,
        workload: 'o11y',
        etag: 'test-etag',
        stale: false,
        secrets: liveSecretNames.map(name => ({ name, version: 1, source: 'own' as const })),
        missing: [],
        run: null,
      });
      const empty = bundleDeliveredEvent({
        environment: config.environment,
        workload: 'o11y',
        etag: 'empty-etag',
        stale: false,
        secrets: [],
        missing: [],
        run: null,
      });
      for (let i = 0; i < 255; i += 1) {
        await log.appendBundleDelivery('sts:staging:bundle:o11y', populated);
      }
      for (let i = 0; i < 250; i += 1) {
        await log.appendBundleDelivery('sts:staging:bundle:o11y', empty);
      }
      // Verify directly via SQLite's cursor.rowsRead that backfillDeliveredKeys scans only the
      // 1 legacy row (seq 1) rather than walking the 505 live-indexed suffix rows.
      const scanCursors: Array<{ rowsRead: number }> = [];
      const origExec = state.storage.sql.exec.bind(state.storage.sql);
      const execSpy = vi.spyOn(state.storage.sql, 'exec').mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        const cursor = origExec(query, ...bindings);
        if (query.startsWith('SELECT seq, event FROM audit_event')) {
          scanCursors.push(cursor);
        }
        return cursor;
      }) as typeof state.storage.sql.exec);
      try {
        const res = log.backfillDeliveredKeys(500, 1_000);
        expect(res).toEqual({ done: true, checkpoint: 506, indexedKeys: 20 });
        expect(scanCursors).toHaveLength(1);
        // 1 legacy row + 1 B-tree range-termination probe at seq 2 (never walking the 505 live rows).
        expect(scanCursors[0].rowsRead).toBeLessThanOrEqual(2);
      } finally {
        execSpy.mockRestore();
      }
    });
    const lastKeyTail = await stub.secretCrudDeliveryTail('LIVE_KEY_19', 0);
    expect(lastKeyTail.scannedAll).toBe(true);
    expect(lastKeyTail.deliveriesNamingKey).toBe(256);
  });

  it('catches rollback-era unindexed rows appended past the live-indexed suffix', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    const now = Date.now();
    // Seq 1: legacy unindexed row.
    await seedDeliveries(stub, [
      { attributes: { secrets: ['LEGACY_KEY:1'], sources: ['own'] }, createdAt: now },
    ]);
    // Seqs 2..11: live-indexed suffix [2, 11].
    await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const event = bundleDeliveredEvent({
        environment: config.environment,
        workload: 'o11y',
        etag: 'test-etag',
        stale: false,
        secrets: [{ name: 'LIVE_KEY', version: 1, source: 'own' }],
        missing: [],
        run: null,
      });
      for (let i = 0; i < 10; i += 1) {
        await log.appendBundleDelivery('sts:staging:bundle:o11y', event);
      }
    });
    // Seq 12: simulated rollback writer inserts an unindexed row past suffix.end (11).
    await seedDeliveries(stub, [
      { attributes: { secrets: ['ROLLBACK_KEY:1'], sources: ['own'] }, createdAt: now },
    ]);
    // The first alarm slice indexes seq 1, jumps to suffix.end (11), and sees high (12)
    // > 11 so leaves backfill pending for the next alarm.
    stub = await restart(stub);
    expect(await checkpoint(stub)).toBe(0);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await checkpoint(stub)).toBe(11);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await checkpoint(stub)).toBe(12);
    expect((await stub.secretCrudDeliveryTail('LEGACY_KEY', 0)).deliveriesNamingKey).toBe(1);
    expect((await stub.secretCrudDeliveryTail('LIVE_KEY', 0)).deliveriesNamingKey).toBe(10);
    expect((await stub.secretCrudDeliveryTail('ROLLBACK_KEY', 0)).deliveriesNamingKey).toBe(1);
  });

  it('runs no backfill slice on an alarm when no backfill is pending', async () => {
    let stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    // The live delivery indexed itself: checkpoint caught up, so the restarted
    // instance owes no backfill and its alarms must not pay for a slice.
    stub = await restart(stub);
    expect(await checkpoint(stub)).toBe(1);
    await runInDurableObject(stub, async (instance, state) => {
      const backfill = vi.spyOn(AuditLog.prototype, 'backfillDeliveredKeys');
      try {
        await state.storage.deleteAlarm();
        await instance.alarm();
        expect(backfill).not.toHaveBeenCalled();
        expect(state.storage.kv.get<boolean>('delivered-key-backfill-pending')).toBeUndefined();
      } finally {
        backfill.mockRestore();
      }
    });
  });

  it('indexes a reconstructed delivery event through the fallback projection path', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const secrets: Array<{
      name: string;
      version: number;
      source?: SecretSource;
      sharedTarget?: string;
    }> = [
      { name: 'OWN_RECONSTRUCTED', version: 1, source: 'own' },
      { name: 'SHARED_RECONSTRUCTED', version: 1, source: 'shared' },
      { name: 'GROUP_RECONSTRUCTED', version: 1, source: 'group' },
      { name: 'ALIAS_RECONSTRUCTED', version: 1, source: 'own', sharedTarget: 'REF_RECONSTRUCTED' },
      { name: 'OWN_RECONSTRUCTED', version: 2, source: 'shared' },
      { name: '__proto__', version: 1, source: 'own' },
      { name: 'constructor', version: 1, source: 'shared' },
    ];
    const event = bundleDeliveredEvent({
      environment: config.environment,
      workload: 'o11y',
      etag: 'reconstructed-etag',
      stale: false,
      secrets,
      missing: [],
      run: null,
    });
    const reconstructed = reconstruct(event);
    const tail = await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const seq = await log.appendBundleDelivery('sts:staging:bundle:o11y', reconstructed);
      return {
        seq,
        checkpoint: state.storage.kv.get<number>(CHECKPOINT_KEY) ?? null,
        keys: log.deliveryTailIndexed('OWN_RECONSTRUCTED', 0),
        ownOnlyOwn: log.deliveryTailIndexed('OWN_RECONSTRUCTED', 0, true),
        shared: log.deliveryTailIndexed('SHARED_RECONSTRUCTED', 0),
        sharedOwnOnly: log.deliveryTailIndexed('SHARED_RECONSTRUCTED', 0, true),
        groupOwnOnly: log.deliveryTailIndexed('GROUP_RECONSTRUCTED', 0, true),
        group: log.deliveryTailIndexed('GROUP_RECONSTRUCTED', 0),
        ref: log.deliveryTailIndexed('REF_RECONSTRUCTED', 0),
        refOwnOnly: log.deliveryTailIndexed('REF_RECONSTRUCTED', 0, true),
        proto: log.deliveryTailIndexed('__proto__', 0, true),
        ctor: log.deliveryTailIndexed('constructor', 0),
      };
    });
    expect(tail.seq).toBe(1);
    expect(tail.checkpoint).toBe(1);
    expect(tail.keys).toMatchObject({ deliveriesNamingKey: 1, scannedAll: true });
    expect(tail.ownOnlyOwn.deliveriesNamingKey).toBe(1);
    expect(tail.shared.deliveriesNamingKey).toBe(1);
    expect(tail.sharedOwnOnly.deliveriesNamingKey).toBe(0);
    expect(tail.group.deliveriesNamingKey).toBe(1);
    expect(tail.groupOwnOnly.deliveriesNamingKey).toBe(0);
    expect(tail.ref.deliveriesNamingKey).toBe(1);
    expect(tail.refOwnOnly.deliveriesNamingKey).toBe(0);
    expect(tail.proto.deliveriesNamingKey).toBe(1);
    expect(tail.ctor.deliveriesNamingKey).toBe(1);
    expect(await indexRows(stub)).toEqual(
      [
        { seq: 1, key: 'OWN_RECONSTRUCTED', own_folder: 1 },
        { seq: 1, key: 'SHARED_RECONSTRUCTED', own_folder: 0 },
        { seq: 1, key: 'GROUP_RECONSTRUCTED', own_folder: 0 },
        { seq: 1, key: 'ALIAS_RECONSTRUCTED', own_folder: 1 },
        { seq: 1, key: 'REF_RECONSTRUCTED', own_folder: 0 },
        { seq: 1, key: '__proto__', own_folder: 1 },
        { seq: 1, key: 'constructor', own_folder: 0 },
      ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    );
    expect((await stub.secretCrudDeliveryTail('OWN_RECONSTRUCTED', 0)).deliveriesNamingKey).toBe(1);
    expect(
      (await stub.secretCrudDeliveryTail('OWN_RECONSTRUCTED', 0, true)).deliveriesNamingKey
    ).toBe(1);
    expect(
      (await stub.secretCrudDeliveryTail('GROUP_RECONSTRUCTED', 0, true)).deliveriesNamingKey
    ).toBe(0);
    expect(
      (await stub.secretCrudDeliveryTail('REF_RECONSTRUCTED', 0, true)).deliveriesNamingKey
    ).toBe(0);
  });

  it('rejects malformed reconstructed delivery attributes before writing audit or index rows', async () => {
    const cases: Array<{
      id: string;
      attributes: Record<string, string | number | boolean | string[]>;
    }> = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        attributes: { secretCount: 1, secrets: ['NO_VERSION_SEPARATOR'], sources: ['own'] },
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        attributes: { secretCount: 2, secrets: ['MISMATCH_KEY:1'], sources: ['own'] },
      },
      {
        id: '00000000-0000-4000-8000-000000000003',
        attributes: { secretCount: 0, secrets: [], sources: ['ref:/shared/'] },
      },
    ];
    for (const testCase of cases) {
      const stub = getBundleStub(env, config, 'o11y');
      const before = await deliveryAuditCounts(stub);
      expect(before).toEqual({ auditEvents: 0, indexRows: 0, checkpoint: 0 });
      const event = rawDeliveredEvent(testCase.attributes, testCase.id);
      await expect(
        runInDurableObject(stub, (_instance, state) =>
          new AuditLog(state.storage, env.AUDIT_QUEUE).appendBundleDelivery(
            'sts:staging:bundle:o11y',
            event
          )
        )
      ).rejects.toThrow('malformed bundle.delivered audit attributes');
      expect(await deliveryAuditCounts(stub)).toEqual(before);
    }
  });

  it('rejects a schema-invalid reconstructed event with AuditEventInvalidError and changes no rows', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const before = await deliveryAuditCounts(stub);
    const event = rawDeliveredEvent(
      { secretCount: 1, secrets: ['SCHEMA_KEY:1'], sources: ['own'] },
      '00000000-0000-4000-8000-000000000004'
    );
    const invalid = { ...event, datacontenttype: 'text/plain' } as unknown as AuditEvent;
    await expect(
      runInDurableObject(stub, (_instance, state) =>
        new AuditLog(state.storage, env.AUDIT_QUEUE).appendBundleDelivery(
          'sts:staging:bundle:o11y',
          invalid
        )
      )
    ).rejects.toBeInstanceOf(AuditEventInvalidError);
    expect(await deliveryAuditCounts(stub)).toEqual(before);
  });

  it('rejects malformed pre-encoded delivery attributes without writing rows or caching failures', async () => {
    const cases: Array<{ label: string; encodedSecrets: BundleDeliveredSecretAttributes }> = [
      {
        label: 'missing-version-separator',
        encodedSecrets: {
          secretCount: 1,
          secrets: ['NO_VERSION_SEPARATOR'],
          sources: ['own'],
        },
      },
      {
        label: 'empty-secret-name',
        encodedSecrets: { secretCount: 1, secrets: [':1'], sources: ['own'] },
      },
      {
        label: 'secret-count-mismatch',
        encodedSecrets: { secretCount: 2, secrets: ['MISMATCH_KEY:1'], sources: ['own'] },
      },
      {
        label: 'empty-ref-target',
        encodedSecrets: { secretCount: 0, secrets: [], sources: ['ref:/shared/'] },
      },
    ];
    const stub = getBundleStub(env, config, 'o11y');
    const stream = 'sts:staging:bundle:o11y';
    await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const onCommit = vi.fn();
      const validEvent = (etag: string, name: string) =>
        bundleDeliveredEvent({
          environment: config.environment,
          workload: 'o11y',
          etag,
          stale: false,
          secrets: [{ name, version: 1, source: 'own' }],
          missing: [],
          run: null,
        });

      expect(
        await log.appendBundleDelivery(stream, validEvent('before', 'BEFORE_KEY'), { onCommit })
      ).toBe(1);
      expect(onCommit).toHaveBeenCalledTimes(1);
      onCommit.mockClear();

      for (const testCase of cases) {
        const malformedEvent = bundleDeliveredEvent({
          environment: config.environment,
          workload: 'o11y',
          etag: testCase.label,
          stale: false,
          encodedSecrets: testCase.encodedSecrets,
          missing: [],
          run: null,
        });
        // Repeat with the same encodedSecrets object: a failed projection must not be cached.
        await expect(
          log.appendBundleDelivery(stream, malformedEvent, { onCommit })
        ).rejects.toThrow('malformed bundle.delivered audit attributes');
        await expect(
          log.appendBundleDelivery(stream, malformedEvent, { onCommit })
        ).rejects.toThrow('malformed bundle.delivered audit attributes');
      }
      expect(onCommit).not.toHaveBeenCalled();

      const countRows = (table: string) =>
        state.storage.sql.exec<{ count: number }>(`SELECT count(*) AS count FROM ${table}`).one()
          .count;
      expect(countRows('audit_event')).toBe(1);
      expect(countRows('bundle_delivered_key')).toBe(1);
      expect(state.storage.kv.get<number>(CHECKPOINT_KEY)).toBe(1);

      expect(
        await log.appendBundleDelivery(stream, validEvent('after', 'AFTER_KEY'), { onCommit })
      ).toBe(2);
      expect(onCommit).toHaveBeenCalledWith(2, expect.any(Number));
      expect(state.storage.kv.get<number>(CHECKPOINT_KEY)).toBe(2);
    });
    expect(await deliveryAuditCounts(stub)).toEqual({
      auditEvents: 2,
      indexRows: 2,
      checkpoint: 2,
    });
    expect(await indexRows(stub)).toEqual([
      { seq: 1, key: 'BEFORE_KEY', own_folder: 1 },
      { seq: 2, key: 'AFTER_KEY', own_folder: 1 },
    ]);
  });

  it('commits reconstructed zero-key and non-delivery events without writing index rows', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const emptyDelivery = rawDeliveredEvent(
      { secretCount: 0, secrets: [], sources: [] },
      '00000000-0000-4000-8000-000000000005'
    );
    const nonDelivery = reconstruct(
      AuditEventSchema.parse({
        specversion: '1.0',
        id: '00000000-0000-4000-8000-000000000006',
        source: 'kilo:sts:development',
        type: 'ai.kilo.sts.bundle.denied',
        time: '2026-01-01T00:00:00.000Z',
        datacontenttype: 'application/json',
        data: {
          classUid: 6003,
          activityId: 2,
          outcome: 'denied',
          actor: { kind: 'workload', id: 'o11y' },
          attributes: { workload: 'o11y' },
        },
      })
    );
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const log = new AuditLog(state.storage, env.AUDIT_QUEUE);
      const first = await log.appendBundleDelivery('sts:staging:bundle:o11y', emptyDelivery);
      const second = await log.appendBundleDelivery('sts:staging:bundle:o11y', nonDelivery);
      return {
        first,
        second,
        checkpoint: state.storage.kv.get<number>(CHECKPOINT_KEY) ?? null,
      };
    });
    expect(result).toEqual({ first: 1, second: 2, checkpoint: 2 });
    expect(await deliveryAuditCounts(stub)).toEqual({
      auditEvents: 2,
      indexRows: 0,
      checkpoint: 2,
    });
  });

  it('overwrites a stale past alarm in scheduleAlarmAt while preserving a recently due alarm', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      const target = Date.now() + 30_000;
      const recentPast = Date.now() - 1_000;
      const getAlarmSpy = vi.spyOn(state.storage, 'getAlarm').mockResolvedValueOnce(recentPast);
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm').mockResolvedValue(undefined);
      try {
        expect(await scheduleAlarmAt(state.storage, target)).toBe(recentPast);
        expect(setAlarmSpy).not.toHaveBeenCalled();

        const stalePast = Date.now() - STALE_ALARM_GRACE_MS - 1_000;
        getAlarmSpy.mockResolvedValueOnce(stalePast);
        expect(await scheduleAlarmAt(state.storage, target)).toBe(target);
        expect(setAlarmSpy).toHaveBeenCalledTimes(1);
        expect(setAlarmSpy).toHaveBeenCalledWith(target);
      } finally {
        getAlarmSpy.mockRestore();
        setAlarmSpy.mockRestore();
      }
    });
  });

  it('re-arms the relay alarm at the audit backlog ceiling when a stale past alarm sits in storage and clears on alarm', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    StsBundleDO.maxUnrelayedRows = 2;
    try {
      const stub = getBundleStub(env, config, 'o11y');
      await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
      expect((await read(stub)).status).toBe('ok');
      expect((await read(stub)).status).toBe('ok');
      // Simulate an abandoned past alarm left in storage after retry exhaustion.
      await runInDurableObject(stub, async (instance, state) => {
        const stalePast = Date.now() - STALE_ALARM_GRACE_MS - 60_000;
        const getAlarmSpy = vi.spyOn(state.storage, 'getAlarm').mockResolvedValueOnce(stalePast);
        const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
        try {
          const refused = await instance.getBundle(
            'o11y',
            'development',
            {},
            null,
            workerBindingDigest
          );
          expect(refused).toEqual({
            status: 'unavailable',
            reason: 'audit_write_failed',
            retryAfterSeconds: expect.any(Number),
          });
          // `waitUntil(#scheduleRelay(true))` runs asynchronously; wait for it to overwrite the stale alarm.
          await vi.waitFor(() => {
            expect(setAlarmSpy).toHaveBeenCalledTimes(1);
          });
          expect(Number(setAlarmSpy.mock.calls[0]?.[0])).toBeGreaterThan(Date.now() - 1_000);
        } finally {
          getAlarmSpy.mockRestore();
          setAlarmSpy.mockRestore();
        }
      });
      // Once the alarm runs, the backlog relays and deliveries succeed again.
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await read(stub)).status).toBe('ok');
    } finally {
      StsBundleDO.maxUnrelayedRows = 250_000;
    }
  });

  it('revalidates cold-isolate rows once across oversized batch splits and honors maxBatches', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await runInDurableObject(stub, async (_instance, state) => {
      // Seed 60 rows (~21 KB each, >1 MiB combined) so `relayAudit` must binary-split the batch.
      const wideSecrets = Array.from({ length: 100 }, (_, k) => `KEY_${k}_${'x'.repeat(200)}:1`);
      const now = Date.now();
      for (let i = 0; i < 60; i += 1) {
        const event = JSON.stringify({
          specversion: '1.0',
          id: crypto.randomUUID(),
          source: 'kilo:sts:development',
          type: 'ai.kilo.sts.bundle.delivered',
          time: new Date(now + i).toISOString(),
          datacontenttype: 'application/json',
          data: {
            classUid: 6003,
            activityId: 2,
            outcome: 'success',
            actor: { kind: 'workload', id: 'o11y' },
            attributes: { secrets: wideSecrets },
          },
        });
        state.storage.sql.exec(
          'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
          event,
          now + i
        );
      }
      const parseSpy = vi.spyOn(AuditEventSchema, 'parse');
      const sent: Uint8Array[] = [];
      const queue = {
        send: async (body: unknown) => {
          sent.push(body as Uint8Array);
        },
      } as unknown as Queue;
      try {
        const log = new AuditLog(state.storage, queue);
        const count = await log.relay('sts:development:bundle:o11y', { maxBatches: 1 });
        expect(count).toBe(60);
        // Binary splitting sent multiple queue messages, yet every row was schema-parsed exactly once.
        expect(sent.length).toBeGreaterThan(1);
        expect(parseSpy).toHaveBeenCalledTimes(60);

        // Seed 505 small rows and verify `maxBatches: 1` caps the run to one 500-row batch.
        for (let i = 0; i < 505; i += 1) {
          const small = JSON.stringify({
            specversion: '1.0',
            id: crypto.randomUUID(),
            source: 'kilo:sts:development',
            type: 'ai.kilo.sts.bundle.delivered',
            time: new Date(now + 100 + i).toISOString(),
            datacontenttype: 'application/json',
            data: {
              classUid: 6003,
              activityId: 2,
              outcome: 'success',
              actor: { kind: 'workload', id: 'o11y' },
              attributes: {},
            },
          });
          state.storage.sql.exec(
            'INSERT INTO audit_event (event, created_at) VALUES (?, ?)',
            small,
            now + 100 + i
          );
        }
        expect(await log.relay('sts:development:bundle:o11y', { maxBatches: 1 })).toBe(500);
        expect(log.unrelayedCount()).toBe(5);
      } finally {
        parseSpy.mockRestore();
      }
    });
  });

  it('keeps 30s relay pacing for non-capped leftovers and uses 5s drain pacing only on capped runs', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    await read(stub);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      const relaySpy = vi.spyOn(AuditLog.prototype, 'relay').mockResolvedValueOnce(1);
      try {
        // Non-capped run with an unrelayed row still present keeps the 30s RELAY_DELAY_MS cadence.
        const beforeUncapped = Date.now();
        await instance.alarm();
        const uncappedAlarm = await state.storage.getAlarm();
        expect(uncappedAlarm).not.toBeNull();
        expect(uncappedAlarm! - beforeUncapped).toBeGreaterThanOrEqual(25_000);

        // A capped run (2,000 rows relayed) with unrelayed rows remaining paces at 5s.
        await state.storage.deleteAlarm();
        relaySpy.mockResolvedValueOnce(2_000);
        const beforeCapped = Date.now();
        await instance.alarm();
        const cappedAlarm = await state.storage.getAlarm();
        expect(cappedAlarm).not.toBeNull();
        expect(cappedAlarm! - beforeCapped).toBeLessThan(10_000);
      } finally {
        relaySpy.mockRestore();
      }
    });
  });

  it('respects an active relay backoff fence when refusing at the audit backlog ceiling', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    StsBundleDO.maxUnrelayedRows = 1;
    try {
      const stub = getBundleStub(env, config, 'o11y');
      await putBundle(stub, await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
      expect((await read(stub)).status).toBe('ok');
      await runInDurableObject(stub, async (instance, state) => {
        const fence = Date.now() + 45_000;
        await state.storage.setAlarm(fence);
        state.storage.kv.put('audit-relay-next-at', fence);
        const pending: Promise<unknown>[] = [];
        const origWaitUntil = state.waitUntil.bind(state);
        const waitUntilSpy = vi.spyOn(state, 'waitUntil').mockImplementation(promise => {
          pending.push(promise);
          origWaitUntil(promise);
        });
        const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
        try {
          expect(
            await instance.getBundle('o11y', 'development', {}, null, workerBindingDigest)
          ).toEqual({
            status: 'unavailable',
            reason: 'audit_write_failed',
            retryAfterSeconds: expect.any(Number),
          });
          expect(pending.length).toBeGreaterThan(0);
          await Promise.all(pending);
          expect(setAlarmSpy).not.toHaveBeenCalled();
          expect(await state.storage.getAlarm()).toBe(fence);
        } finally {
          setAlarmSpy.mockRestore();
          waitUntilSpy.mockRestore();
        }
      });
    } finally {
      StsBundleDO.maxUnrelayedRows = 250_000;
    }
  });
});
