import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { base64url } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit/log';
import { computeBundleEtag } from '../../src/bundle/etag';
import { BUNDLE_OBJECT_DEADLINE_MS } from '../../src/constants';
import { createEncryptionKey, openJson, sealJson } from '../../src/crypto/aes';
import { sha256Base64Url } from '../../src/crypto/hash';
import { BundleDO } from '../../src/dos/BundleDO';
import type { RefresherDO } from '../../src/dos/RefresherDO';
import { getBundleStub, getRefresherStub } from '../../src/dos/stubs';
import { workloadPolicyHash } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import {
  legacyBundle,
  type BuildBundleRequest,
  type VersionedFillResult,
  type WorkloadBundle,
} from '../../src/types';
import {
  compatPolicies,
  LegacyBundleReceiverDO,
  PinnedLegacyBundleSecretsSchema,
} from '../fixtures/legacy-bundle';
import { installManager, secret, stubOfflineNetwork } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env } from './test-env';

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
    policyHash: options?.policyHash ?? (await workloadPolicyHash('staging', 'o11y')),
    stale: options?.stale ?? false,
  };
}

async function read(stub: DurableObjectStub<BundleDO>, ifNoneMatch?: string) {
  return await stub.getBundle('o11y', 'staging', ifNoneMatch ? { ifNoneMatch } : {});
}

describe('bundle delivery', () => {
  it('serves each Vercel target its own bundle and ETag', async () => {
    const index = loadPolicies({
      'fixture-web.yaml': `
workload: fixture-web
environments: [staging]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [preview, { customEnvironmentId: env_Stage1 }]
secrets: []
environmentGrants:
  preview:
    secrets: [APP_PREVIEW_KEY, PREVIEW_MISSING_KEY]
  custom:env_Stage1:
    secrets: [APP_STAGE_KEY, STAGE_MISSING_KEY]
`,
    });
    class TargetBundleDO extends BundleDO {
      static override readonly policies = index;
    }
    const stub = getBundleStub(env, config, 'fixture-web');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new TargetBundleDO(state, env);
      const bundle = {
        ...(await workloadBundle({
          APP_STAGE_KEY: { version: 1 },
          APP_PREVIEW_KEY: { version: 2 },
        })),
        workload: 'fixture-web',
        policyHash: await index.workloadHash('staging', 'fixture-web'),
        missing: ['STAGE_MISSING_KEY', 'PREVIEW_MISSING_KEY'],
      };
      await object.putBundle(bundle);
      const custom = await object.getBundle(
        'fixture-web',
        'staging',
        {},
        null,
        'custom:env_Stage1'
      );
      if (custom.status !== 'ok') throw new Error(`expected custom bundle, got ${custom.status}`);
      expect(Object.keys(custom.secrets)).toEqual(['APP_STAGE_KEY']);
      expect(custom.missing).toEqual(['STAGE_MISSING_KEY']);
      const preview = await object.getBundle(
        'fixture-web',
        'staging',
        { ifNoneMatch: custom.etag },
        null,
        'preview'
      );
      if (preview.status !== 'ok')
        throw new Error(`expected preview bundle, got ${preview.status}`);
      expect(Object.keys(preview.secrets)).toEqual(['APP_PREVIEW_KEY']);
      expect(preview.missing).toEqual(['PREVIEW_MISSING_KEY']);
      expect(preview.etag).not.toEqual(custom.etag);

      const refreshedAt = new Date(Date.parse(bundle.fetchedAt) + 1_000).toISOString();
      expect(
        await object.putBundle({ ...bundle, fetchedAt: refreshedAt, stale: true })
      ).toMatchObject({ status: 'stored', changed: false });
      const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
      const sign = vi.spyOn(crypto.subtle, 'sign');
      for (const [target, etag] of [
        ['preview', preview.etag],
        ['custom:env_Stage1', custom.etag],
      ] as const) {
        expect(
          await object.getBundle('fixture-web', 'staging', { ifNoneMatch: etag }, null, target)
        ).toEqual({ status: 'not_modified', etag, stale: true, fetchedAt: refreshedAt });
      }
      expect({ decrypts: decrypt.mock.calls.length, hmacs: sign.mock.calls.length }).toEqual({
        decrypts: 0,
        hmacs: 0,
      });

      await object.putBundle({
        ...bundle,
        fetchedAt: refreshedAt,
        secrets: {
          ...bundle.secrets,
          APP_PREVIEW_KEY: { value: 'rotated-fixture-value', version: 2, id: 'id-APP_PREVIEW_KEY' },
        },
      });
      const updated = await object.getBundle(
        'fixture-web',
        'staging',
        { ifNoneMatch: preview.etag },
        null,
        'preview'
      );
      if (updated.status !== 'ok')
        throw new Error(`expected updated bundle, got ${updated.status}`);
      expect(updated.etag).not.toBe(preview.etag);
      expect(updated).toMatchObject({
        secrets: { APP_PREVIEW_KEY: { value: 'rotated-fixture-value', version: 2 } },
      });
      expect(await object.getBundle('fixture-web', 'staging', {}, null)).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
    });
  });

  it('requires exact local alias provenance from an older snapshot', async () => {
    const index = loadPolicies({
      'o11y.yaml': `
workload: o11y
environments: [staging]
identity: { kind: worker-binding }
secrets: [PLAIN, SHARED, WRONG_TARGET, EXACT]
localOnlySecrets: [PLAIN, SHARED, WRONG_TARGET, EXACT]
environmentGrants:
  staging:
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
      const previous = legacyBundle(bundle);
      expect(await object.putBundle(previous.bundle, previous.provenance)).toMatchObject({
        status: 'stored',
      });
      expect(await object.getBundle('o11y', 'staging', {})).toMatchObject({
        status: 'ok',
        secrets: { EXACT: { value: 'fixture', version: 1 } },
        missing: ['PLAIN', 'SHARED', 'WRONG_TARGET'],
      });
    });
  });

  it('normalizes a deployed inline alias at the same ETag and never restores it onto a rollback row', async () => {
    const index = loadPolicies({
      'fixture-alias.yaml': `
workload: fixture-alias
environments: [staging]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [preview, { customEnvironmentId: env_Stage1 }]
secrets: []
environmentGrants:
  preview:
    secrets: [APP_KEY]
    aliases: { APP_KEY: CANONICAL }
  custom:env_Stage1:
    secrets: [APP_KEY]
`,
    });
    class TargetBundleDO extends BundleDO {
      static override readonly policies = index;
    }
    const stub = getBundleStub(env, config, 'fixture-alias');
    await runInDurableObject(stub, async (_instance, state) => {
      const object = new TargetBundleDO(state, env);
      const bundle: WorkloadBundle = {
        workload: 'fixture-alias',
        secrets: {
          APP_KEY: {
            value: 'canonical-fixture',
            version: 2,
            id: 'canonical-id',
            sharedTarget: 'CANONICAL',
          },
        },
        missing: [],
        fetchedAt: new Date().toISOString(),
        policyHash: await index.workloadHash('staging', 'fixture-alias'),
        stale: false,
      };
      const keys = { sealKey: createEncryptionKey(), etagKey: createEncryptionKey() };
      const etag = await computeBundleEtag(keys.etagKey, bundle.policyHash, bundle.secrets, []);
      const inline = await sealJson(keys.sealKey, bundle.secrets);
      state.storage.kv.put('bundle-keys', keys);
      state.storage.sql.exec(
        `INSERT INTO bundle (id, workload, environment, etag, policy_hash, fetched_at, stale, missing, iv, ciphertext)
         VALUES (1, ?, 'staging', ?, ?, ?, 0, '[]', ?, ?)`,
        bundle.workload,
        etag,
        bundle.policyHash,
        bundle.fetchedAt,
        inline.iv,
        inline.ciphertext
      );
      const preview = await object.getBundle('fixture-alias', 'staging', {}, null, 'preview');
      if (preview.status !== 'ok') throw new Error('expected the approved preview bundle');
      expect(preview.secrets).toEqual({ APP_KEY: { value: 'canonical-fixture', version: 2 } });
      const custom = await object.getBundle(
        'fixture-alias',
        'staging',
        { ifNoneMatch: preview.etag },
        null,
        'custom:env_Stage1'
      );
      expect(custom).toMatchObject({ status: 'ok', secrets: {}, missing: ['APP_KEY'] });

      const legacy = legacyBundle(bundle);
      expect(await object.putBundle(legacy.bundle, legacy.provenance)).toEqual({
        status: 'stored',
        changed: false,
        etag,
      });
      const row = state.storage.sql
        .exec<{ iv: string; ciphertext: string }>('SELECT iv, ciphertext FROM bundle')
        .one();
      expect(row.iv).not.toBe(inline.iv);
      expect(PinnedLegacyBundleSecretsSchema.parse(await openJson(keys.sealKey, row))).toEqual({});
      const sidecar = state.storage.kv.get('bundle-provenance-v1');
      expect(sidecar).toMatchObject({ rowIv: row.iv, ciphertext: expect.any(String) });
      expect(JSON.stringify(sidecar)).not.toContain('canonical-fixture');
      expect(
        await object.getBundle(
          'fixture-alias',
          'staging',
          { ifNoneMatch: preview.etag },
          null,
          'preview'
        )
      ).toMatchObject({ status: 'not_modified', etag: preview.etag });
      expect(await object.getBundle('fixture-alias', 'staging', {}, null, 'preview')).toEqual(
        preview
      );

      const rollback = new LegacyBundleReceiverDO(state, env);
      expect(await rollback.readBundle('fixture-alias')).toMatchObject({
        secrets: {},
        missing: ['APP_KEY'],
      });
      expect(await rollback.putBundle(legacy.bundle)).toMatchObject({ changed: true });
      expect(state.storage.kv.get('bundle-provenance-v1')).toEqual(sidecar);
      expect(
        await object.getBundle(
          'fixture-alias',
          'staging',
          { ifNoneMatch: preview.etag },
          null,
          'preview'
        )
      ).toMatchObject({ status: 'ok', secrets: {}, missing: ['APP_KEY'] });
    });
  });

  it("records a GitHub caller's workflow file, run id and attempt as flat attributes", async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const run = {
      jobWorkflowRef: 'acme/repo/.github/workflows/release.yml@refs/heads/main',
      runId: '9001',
      runAttempt: '2',
    };
    expect(await stub.getBundle('o11y', 'staging', {}, run)).toMatchObject({ status: 'ok' });
    const attributes = JSON.parse((await auditRows(stub)).latest ?? '{}').data.attributes;
    expect(attributes).toMatchObject(run);
  });

  it('refuses a malformed run at the RPC boundary and appends no row', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const workflow = 'acme/repo/.github/workflows/release.yml@refs/heads/main';
    for (const run of [
      { jobWorkflowRef: workflow, runId: 'not-a-number' },
      { jobWorkflowRef: 'x'.repeat(600), runId: '9001' },
      { jobWorkflowRef: workflow, runId: '9001', token: 'eyJ.secret' },
    ]) {
      expect(await stub.getBundle('o11y', 'staging', {}, run)).toMatchObject({
        status: 'unavailable',
        reason: 'internal',
      });
    }
    expect((await auditRows(stub)).count).toBe(0);
  });

  it('serves the sealed bundle and appends one delivery row in the same call', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(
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
    const policyHash = await sha256Base64Url(
      JSON.stringify({ workload, secrets: [...O11Y_GRANTS].sort() })
    );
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
         VALUES (1, ?, 'staging', ?, ?, ?, 0, ?, ?, ?)`,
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

  it('returns 304 for a matching ETag, writes no audit row, and counts the revalidation', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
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
    const counted = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>('SELECT sum(count) AS count FROM delivery_counter')
          .one().count
    );
    expect(counted).toBe(2);
  });

  it('serves a stale copy with stale:true and clears the flag on the next fresh push', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }, { stale: true })
    );
    const stale = await read(stub);
    if (stale.status !== 'ok') throw new Error('expected ok');
    expect(stale.stale).toBe(true);

    const push = await stub.putBundle(
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    expect(push).toMatchObject({ status: 'stored', changed: false });
    const notModified = await read(stub, stale.etag);
    expect(notModified).toMatchObject({ status: 'not_modified', stale: false });
  });

  it('serves a copy older than two refresh intervals as stale, even when no read failed', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const bundle = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    await stub.putBundle({
      ...bundle,
      fetchedAt: new Date(Date.now() - 9 * 60 * 1000).toISOString(),
    });
    const old = await read(stub);
    if (old.status !== 'ok') throw new Error('expected ok');
    expect(old.stale).toBe(true);
    expect(await read(stub, old.etag)).toMatchObject({ status: 'not_modified', stale: true });

    await stub.putBundle({
      ...bundle,
      fetchedAt: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
    });
    expect(await read(stub, old.etag)).toMatchObject({ status: 'not_modified', stale: false });
  });

  it.each([
    { delayed: 'v2', arriving: 'v2' },
    { delayed: 'v2', arriving: 'compat' },
    { delayed: 'compat', arriving: 'v2' },
    { delayed: 'v2', arriving: 'legacy' },
    { delayed: 'legacy', arriving: 'v2' },
    { delayed: 'legacy', arriving: 'legacy' },
  ] as const)('fences a sealing $delayed push after a newer $arriving push commits', async race => {
    const stub = getBundleStub(env, config, 'o11y');
    const baseline = await workloadBundle({ O11Y_SLACK_WEBHOOK_TICKET: { version: 1 } });
    const older: WorkloadBundle = {
      ...baseline,
      stale: true,
      secrets: {
        O11Y_SLACK_WEBHOOK_TICKET: { id: 'shared', value: 'older', version: 2, source: 'own' },
      },
    };
    const sameTimestamp = race.delayed !== 'legacy' && race.arriving !== 'legacy';
    const newer: WorkloadBundle = {
      ...older,
      fetchedAt: sameTimestamp
        ? older.fetchedAt
        : new Date(Date.parse(older.fetchedAt) + 1).toISOString(),
      stale: false,
      secrets: {
        O11Y_SLACK_WEBHOOK_TICKET: { id: 'shared', value: 'newer', version: 3, source: 'shared' },
      },
    };
    await runInDurableObject(stub, async (object, state) => {
      expect(await object.putBundleV2({ ...baseline, generation: 1 })).toMatchObject({
        status: 'stored',
      });
      const push = (protocol: typeof race.delayed, bundle: WorkloadBundle, generation: number) => {
        if (protocol === 'legacy') return object.putBundle(legacyBundle(bundle).bundle);
        const versioned = { ...bundle, generation };
        if (protocol === 'v2') return object.putBundleV2(versioned);
        const { bundle: snapshot, provenance } = legacyBundle(versioned);
        return object.putBundle(snapshot, provenance, generation);
      };
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      const seal = vi.spyOn(crypto.subtle, 'encrypt');
      // When the sender has provenance, race during sidecar sealing, after the row was sealed.
      if (race.delayed !== 'legacy') seal.mockImplementationOnce(encrypt);
      seal.mockImplementationOnce(async (...args) => {
        const result = await push(race.arriving, newer, 3);
        expect(result).toMatchObject({ status: 'stored', changed: true });
        return await encrypt(...args);
      });

      const delayed = await push(race.delayed, older, 2);
      expect(delayed).toEqual({ status: 'superseded' });
      expect(state.storage.kv.get('bundle-generation')).toBe(race.arriving === 'legacy' ? 1 : 3);
      expect(state.storage.kv.get('bundle-last-write-legacy')).toBe(
        race.arriving === 'legacy' ? true : undefined
      );
      const sidecar = state.storage.kv.get('bundle-provenance-v1');
      if (race.arriving === 'legacy') {
        expect(sidecar).toBeUndefined();
      } else {
        const { iv } = state.storage.sql.exec<{ iv: string }>('SELECT iv FROM bundle').one();
        expect(sidecar).toMatchObject({ rowIv: iv });
      }
      expect(await object.getBundle('o11y', 'staging', {})).toMatchObject({
        status: 'ok',
        fetchedAt: newer.fetchedAt,
        stale: false,
        secrets: { O11Y_SLACK_WEBHOOK_TICKET: { value: 'newer', version: 3 } },
      });
    });
  });

  it('rejects invalid compatibility generations before writing the bundle', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const snapshot = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } });
    await runInDurableObject(stub, async (object, state) => {
      for (const generation of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(object.putBundle(snapshot, undefined, generation)).rejects.toThrow();
      }
      expect(state.storage.kv.get('bundle-generation')).toBeUndefined();
      expect(state.storage.sql.exec('SELECT id FROM bundle').toArray()).toEqual([]);
    });
  });

  it('uses v2 generation rather than freshness after v2 becomes the current writer again', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const snapshot = await workloadBundle({
      O11Y_CF_AE_API_TOKEN: { value: 'original', version: 1 },
    });
    const earlier = new Date(Date.parse(snapshot.fetchedAt) - 1_000).toISOString();
    expect(await stub.putBundle(snapshot)).toMatchObject({ status: 'stored' });
    expect(await stub.putBundleV2({ ...snapshot, fetchedAt: earlier, generation: 1 })).toEqual({
      status: 'superseded',
    });

    expect(await stub.putBundleV2({ ...snapshot, generation: 1 })).toMatchObject({
      status: 'stored',
    });
    expect(await stub.putBundle(snapshot)).toMatchObject({ status: 'stored', changed: false });
    expect(await stub.putBundleV2({ ...snapshot, fetchedAt: earlier, generation: 2 })).toEqual({
      status: 'superseded',
    });

    expect(await stub.putBundleV2({ ...snapshot, generation: 2 })).toMatchObject({
      status: 'stored',
    });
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

  it('accepts an old sender’s generation-less push without clearing the v2 fence', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const old = await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'legacy', version: 2 } });
    const fenced = {
      ...(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'fenced', version: 1 } })),
      generation: 3,
    };
    expect(await stub.putBundleV2(fenced)).toMatchObject({ status: 'stored' });
    // Same freshness timestamp is legal, e.g. a failed refresh or a stale /ci copy.
    expect(await stub.putBundle({ ...old, fetchedAt: fenced.fetchedAt })).toMatchObject({
      status: 'stored',
      changed: true,
    });
    expect(await stub.putBundleV2(fenced)).toEqual({ status: 'superseded' });
    expect(await read(stub)).toMatchObject({
      status: 'ok',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'legacy', version: 2 } },
    });
  });

  it('delivers a value replaced under the same version with a new ETag', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'first', version: 3, id: 'id-1' } })
    );
    const before = await read(stub);
    if (before.status !== 'ok') throw new Error('expected ok');

    // Deleted and recreated in the manager: a new id and value, the version starts over.
    const recreated = await stub.putBundle(
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'second', version: 3, id: 'id-2' } })
    );
    expect(recreated).toMatchObject({ status: 'stored', changed: true });
    const after = await read(stub, before.etag);
    if (after.status !== 'ok') throw new Error(`expected ok, got ${after.status}`);
    expect(after.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'second', version: 3 });
    expect(after.etag).not.toBe(before.etag);

    // Same id and version, new value: still a change.
    await stub.putBundle(
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { value: 'third', version: 3, id: 'id-2' } })
    );
    const third = await read(stub, after.etag);
    if (third.status !== 'ok') throw new Error(`expected ok, got ${third.status}`);
    expect(third.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('third');
  });

  it('cuts a copy built under another policy down to the current grants', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const stored = await stub.putBundle(
      await workloadBundle(
        { O11Y_CF_AE_API_TOKEN: { version: 1 }, REMOVED_GRANT_SECRET: { version: 1 } },
        { policyHash: 'policy-before-the-deploy' }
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
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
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
    expect(await unknown.getBundle('not-a-workload', 'staging', {})).toEqual({
      status: 'denied',
      reason: 'unknown_workload',
    });
    expect(await getBundleStub(env, config, 'o11y').getBundle('o11y', 'production', {})).toEqual({
      status: 'denied',
      reason: 'environment_mismatch',
    });
  });

  it('asks the refresher to confirm its alarm without the read waiting on it', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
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
});

describe('empty bundle objects', () => {
  it('serves a pinned old replica on cold fill and push without exposing alias-only values', async () => {
    const compatEnv = { ...env, STS_REFRESHER_DO: env.COMPAT_REFRESHER_DO };
    const replicas = env.LEGACY_PUSH_BUNDLE_DO;
    const oldId = replicas.idFromName('staging:o11y');
    await resetRefresherObject(getRefresherStub(compatEnv, config));
    await resetBundleObject(replicas.get(oldId));
    const manager = installManager({
      secrets: [
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', '${staging.shared.CANONICAL}'),
        secret('/workloads/o11y', 'O11Y_SLACK_WEBHOOK_PAGE', 'plain-fixture'),
        secret('/shared', 'CANONICAL', 'alias-only-fixture'),
      ],
    });
    const safeSecrets = {
      O11Y_SLACK_WEBHOOK_PAGE: { value: 'plain-fixture', version: 1 },
    };

    const oldSecrets = {
      O11Y_SLACK_WEBHOOK_PAGE: {
        ...safeSecrets.O11Y_SLACK_WEBHOOK_PAGE,
        id: 'id:/workloads/o11y/O11Y_SLACK_WEBHOOK_PAGE',
      },
    };
    expect(await replicas.get(oldId).readBundle('o11y')).toEqual({
      secrets: oldSecrets,
      etag: expect.any(String),
      missing: ['O11Y_CF_AE_API_TOKEN'],
    });
    expect(manager.loginBodies).toHaveLength(1);

    await resetBundleObject(replicas.get(oldId));
    await env.COMPAT_REFRESHER_DO.getByName(config.environment).pushLegacyBundle('o11y');
    const pushedReplica = replicas.get(oldId);
    const pushedRows = await runInDurableObject(pushedReplica, (_instance, state) =>
      state.storage.sql.exec('SELECT id FROM bundle').toArray()
    );
    expect(pushedRows).toEqual([{ id: 1 }]);
    expect(await pushedReplica.readBundle('o11y')).toEqual({
      secrets: oldSecrets,
      etag: expect.any(String),
      missing: ['O11Y_CF_AE_API_TOKEN'],
    });

    class CurrentBundleDO extends BundleDO {
      static override readonly policies = compatPolicies;
    }
    const current = getBundleStub(env, config, 'o11y');
    const result = await runInDurableObject(current, (_instance, state) =>
      new CurrentBundleDO(state, compatEnv).getBundle('o11y', 'staging', {})
    );
    expect(result).toMatchObject({
      status: 'ok',
      secrets: {
        ...safeSecrets,
        O11Y_CF_AE_API_TOKEN: { value: 'alias-only-fixture', version: 1 },
      },
      missing: [],
    });
    const { latest } = await auditRows(current);
    expect(latest).toContain('ref:/shared/CANONICAL');
    expect(latest).toContain('"own"');
    expect(latest).not.toContain('alias-only-fixture');
  });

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

  it.each(['before dispatch', 'after commit', 'missing v2 method'] as const)(
    'handles retryable v2 fill failures: %s',
    async failure => {
      const manager = installManager({
        secrets: [secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token')],
      });
      const attempts: Array<{
        stub: DurableObjectStub<RefresherDO>;
        request: BuildBundleRequest;
      }> = [];
      const generations: Array<number | null> = [];
      const legacy = vi.fn();
      const namespace = new Proxy(env.STS_REFRESHER_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return (name: string) =>
            new Proxy(target.getByName(name), {
              get(stub, method) {
                if (method === 'ensureStarted') return async () => {};
                if (method === 'buildBundle') return legacy;
                if (method !== 'buildBundleV2') return Reflect.get(stub, method);
                return async (request: BuildBundleRequest) => {
                  attempts.push({ stub, request });
                  const first = attempts.length === 1;
                  if (first && failure === 'before dispatch') {
                    throw Object.assign(new Error('fill failed before dispatch'), {
                      retryable: true,
                    });
                  }
                  if (!first && failure === 'missing v2 method') {
                    throw new TypeError('The RPC receiver does not implement "buildBundleV2".');
                  }
                  const result = await stub.buildBundleV2(request);
                  generations.push(result.status === 'built' ? result.bundle.generation : null);
                  if (!first) return result;
                  (result as Partial<Disposable>)[Symbol.dispose]?.();
                  throw Object.assign(new Error('fill reply lost'), { retryable: true });
                };
              },
            });
        },
      });
      const stub = getBundleStub(env, config, 'o11y');
      const startedAt = Date.now();
      const previousFillId = startedAt + 60_000;
      const result = await runInDurableObject(stub, (_object, state) => {
        state.storage.kv.put('bundle-fill-id', previousFillId);
        return new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace }).getBundle(
          'o11y',
          'staging',
          {}
        );
      });

      if (failure === 'missing v2 method') {
        expect(result).toMatchObject({ status: 'unavailable' });
      } else {
        expect(result).toMatchObject({
          status: 'ok',
          stale: false,
          secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
        });
      }
      expect(Date.now() - startedAt).toBeLessThan(BUNDLE_OBJECT_DEADLINE_MS);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.request).toEqual({ workload: 'o11y', fillId: previousFillId + 1 });
      expect(attempts[1]?.request).toEqual(attempts[0]?.request);
      expect(attempts[0]?.stub).not.toBe(attempts[1]?.stub);
      expect(legacy).not.toHaveBeenCalled();
      expect(manager.loginBodies).toHaveLength(1);
      expect(manager.reads.map(entry => entry.folder).sort()).toEqual([
        '/ci',
        '/shared',
        '/workloads',
      ]);

      expect(generations).toHaveLength(failure === 'after commit' ? 2 : 1);
      expect(generations[0]).toBeTypeOf('number');
      if (failure === 'after commit') expect(generations[1]).toBe(generations[0]);
      expect(
        await runInDurableObject(stub, (_object, state) => ({
          fillId: state.storage.kv.get('bundle-fill-id'),
          generation: state.storage.kv.get('bundle-generation'),
        }))
      ).toEqual({
        fillId: attempts[0]?.request.fillId,
        generation: failure === 'missing v2 method' ? undefined : generations[0],
      });
      expect((await auditRows(stub)).count).toBe(failure === 'missing v2 method' ? 0 : 1);
    }
  );

  it.each(['current', 'phase A-shaped'] as const)(
    'recovers from a restart after a durable cold fill claim (%s result)',
    async receiverVersion => {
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
                if (attempts.length === 2) {
                  expect(
                    await runInDurableObject(stub, (_instance, state) => ({
                      claim: state.storage.kv.get('manager-fill:o11y'),
                      folders: state.storage.sql
                        .exec('SELECT folder FROM manager_folder')
                        .toArray(),
                    }))
                  ).toEqual({ claim: request.fillId, folders: [] });
                  expect(manager.loginBodies).toHaveLength(0);
                  expect(manager.reads).toHaveLength(0);
                  const result = await stub.buildBundleV2(request);
                  expect(result).toEqual({ status: 'retry_soon' });
                  // Exercise the deployed receiver's bare failure shape at the sender boundary.
                  return receiverVersion === 'phase A-shaped' ? { status: 'unavailable' } : result;
                }
                return await stub.buildBundleV2(request);
              },
            };
          };
        },
      });

      const bundle = getBundleStub(env, config, 'o11y');
      const readWithFault = () =>
        runInDurableObject(bundle, (_instance, state) =>
          new BundleDO(state, { ...env, STS_REFRESHER_DO: namespace }).getBundle(
            'o11y',
            'staging',
            {}
          )
        );

      expect(await readWithFault()).toEqual({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 1,
      });
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(manager.loginBodies).toHaveLength(0);
      expect(manager.reads).toHaveLength(0);

      expect(await readWithFault()).toMatchObject({
        status: 'ok',
        stale: false,
        secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
      });
      expect(attempts).toHaveLength(3);
      expect(attempts[2]?.fillId).toBeGreaterThan(attempts[0]?.fillId ?? 0);
      expect(manager.loginBodies).toHaveLength(1);
      expect(manager.reads.map(entry => entry.folder).sort()).toEqual([
        '/ci',
        '/shared',
        '/workloads',
      ]);
    }
  );

  it.each([
    { fill: 'unavailable', value: 'push', version: 2, source: 'own' },
    { fill: 'retry_soon', value: 'push', version: 2, source: 'own' },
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
      expect(await bundle.getBundle('o11y', 'staging', {})).toMatchObject({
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
      ...Array.from({ length: 2 }, () => auditRelay.getBundle('audit-relay', 'staging', {})),
    ];
    const results = await Promise.all(reads);

    expect(results.map(result => result.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads.map(entry => entry.folder).sort()).toEqual([
      '/ci',
      '/shared',
      '/workloads',
    ]);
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
});

describe('bundle audit relay', () => {
  it('schedules pruning without a full delivery when it has only 304 counters', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const pushed = await stub.putBundle(
      await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } })
    );
    if (pushed.status !== 'stored') throw new Error('expected stored bundle');

    expect((await read(stub, pushed.etag)).status).toBe('not_modified');
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await auditRows(stub)).count).toBe(0);
  });

  it('does not overwrite an earlier alarm scheduled during audit relay', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = getBundleStub(env, config, 'o11y');
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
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
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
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

  it('deletes relayed rows past seven days and old 304 counters, at most once per interval', async () => {
    const stub = getBundleStub(env, config, 'o11y');
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const oldEvent = JSON.stringify({
      specversion: '1.0',
      id: crypto.randomUUID(),
      source: 'kilo:sts:staging',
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
      state.storage.sql.exec(
        `INSERT INTO delivery_counter (minute, count) VALUES ('2020-01-01T00:00', 5)`
      );
    });
    await stub.putBundle(await workloadBundle({ O11Y_CF_AE_API_TOKEN: { version: 1 } }));
    const first = await read(stub);
    if (first.status !== 'ok') throw new Error('expected ok');
    await read(stub, first.etag);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterFirst = await runInDurableObject(stub, (_instance, state) => ({
      seqs: state.storage.sql
        .exec<{ seq: number }>('SELECT seq FROM audit_event ORDER BY seq')
        .toArray()
        .map(row => row.seq),
      minutes: state.storage.sql
        .exec<{ minute: string }>('SELECT minute FROM delivery_counter')
        .toArray()
        .map(row => row.minute),
    }));
    expect(afterFirst.seqs).toEqual([2]);
    expect(afterFirst.minutes).toHaveLength(1);
    expect(afterFirst.minutes[0]).not.toBe('2020-01-01T00:00');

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
