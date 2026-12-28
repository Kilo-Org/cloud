import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SNAPSHOT_FILL_MAX_AGE_MS } from '../../src/constants';
import { createEncryptionKey, openJson, sealJson, type SealedPayload } from '../../src/crypto/aes';
import { backoffDelayMs } from '../../src/dos/RefresherDO';
import { BundleDO, RefresherDO } from '../fixtures/worker';
import { getBundleStub, getRefresherStub, getSignerStub } from '../../src/dos/stubs';
import { loadPolicies, policyIdentityDigest, type PolicyIndex } from '../../src/policy/load';
import type {
  BuildBundleRequest,
  PutBundleResult,
  VersionedFillResult,
  VersionedWorkloadBundle,
} from '../../src/types';
import {
  FolderCopySchema as PreAliasFolderCopySchema,
  resolveWorkloadSecrets as preAliasResolveWorkloadSecrets,
} from '../fixtures/pre-alias-folder-reader';
import { installManager, secret, stubOfflineNetwork, type MockSecret } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env, workerBindingDigest } from './test-env';

beforeEach(async () => {
  stubOfflineNetwork();
  await resetRefresherObject(getRefresherStub(env, config));
  for (const workload of ['o11y', 'audit-relay', 'ci-release']) {
    await resetBundleObject(getBundleStub(env, config, workload));
  }
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

const MANAGER: MockSecret[] = [
  secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token'),
  secret('/workloads/o11y', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'gateway-secret'),
  secret('/workloads/o11y', 'O11Y_SLACK_WEBHOOK_PAGE', 'https://hooks.example/o11y-page'),
  secret('/shared', 'O11Y_SLACK_WEBHOOK_PAGE', 'https://hooks.example/shared-page'),
  secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'https://hooks.example/ticket'),
  secret('/workloads/o11y/nested', 'O11Y_CF_CONTAINERS_API_TOKEN', 'nested-token'),
  secret('/workloads/audit-relay', 'AUDIT_RELAY_AXIOM_TOKEN', 'axiom-token'),
  secret('/workloads/audit-relay', 'O11Y_CF_AE_API_TOKEN', 'another-workloads-value'),
  secret('/shared', 'AUDIT_RELAY_SLACK_WEBHOOK_PAGE', 'https://hooks.example/audit'),
  secret('/shared', 'UNRELATED_SECRET', 'must-never-ship'),
];

type StateRow = {
  next_refresh_at: number;
  failures: number;
  webhook_refresh_at: number | null;
  last_refresh_at: number | null;
};

function refresherState(): Promise<StateRow> {
  return runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
    state.storage.sql.exec<StateRow>('SELECT * FROM refresher_state').one()
  );
}

function refresherEvents(): Promise<string[]> {
  return runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => row.event)
  );
}

async function o11yBundle() {
  const result = await getBundleStub(env, config, 'o11y').getBundle(
    'o11y',
    'development',
    {},
    null,
    workerBindingDigest
  );
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result;
}

let nextFillId = 1;

/** Builds through the v2 request with a fresh fill id, as a bundle object's cold fill does. */
async function buildBundle(
  target: { buildBundleV2(raw: BuildBundleRequest): Promise<VersionedFillResult> },
  workload: string
): Promise<VersionedFillResult> {
  nextFillId += 1;
  return await target.buildBundleV2({ workload, fillId: nextFillId });
}

function withPolicy<R>(
  policies: PolicyIndex,
  run: (refresher: RefresherDO) => Promise<R>
): Promise<R> {
  class PolicyRefresherDO extends RefresherDO {
    static override readonly policies = policies;
  }
  return runInDurableObject(getRefresherStub(env, config), async (_instance, state) =>
    run(new PolicyRefresherDO(state, env))
  );
}

async function policyBundle(policies: PolicyIndex, workload: string, ifNoneMatch?: string) {
  class PolicyBundleDO extends BundleDO {
    static override readonly policies = policies;
  }
  const policy = policies.get('development', workload);
  const digest = policy === null ? workerBindingDigest : await policyIdentityDigest(policy);
  return runInDurableObject(getBundleStub(env, config, workload), (_instance, state) =>
    new PolicyBundleDO(state, env).getBundle(workload, 'development', { ifNoneMatch }, null, digest)
  );
}

function kwfJanitorPolicy(sharedFolder = true): string {
  return `
workload: kwf-janitor
environments: [development]
identity:
  kind: worker-binding
secrets: [OWN_SECRET, GROUP_SECRET, SHARED_SECRET, MISSING_SECRET]
${sharedFolder ? 'sharedFolder: /workloads/kwf\n' : ''}`;
}

function latestBundleAudit(workload: string): Promise<Record<string, unknown> | null> {
  return runInDurableObject(getBundleStub(env, config, workload), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
      .toArray()[0];
    return row === undefined ? null : (JSON.parse(row.event) as Record<string, unknown>);
  });
}

function o11yAliasPolicy(target?: string): string {
  const aliases =
    target === undefined
      ? ''
      : `environmentGrants:
  development:
    aliases:
      O11Y_CF_AE_API_TOKEN: ${target}
`;
  return `
workload: o11y
environments: [development]
identity:
  kind: worker-binding
secrets: [O11Y_CF_AE_API_TOKEN, O11Y_CF_CONTAINERS_API_TOKEN, O11Y_KILO_GATEWAY_CLIENT_SECRET, O11Y_SLACK_WEBHOOK_PAGE, O11Y_SLACK_WEBHOOK_TICKET]
${aliases}`;
}

function readPinnedManagerSnapshots() {
  return runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
    const key = await state.storage.get<string>('refresher-seal-key');
    if (key === undefined) throw new Error('expected a manager snapshot seal key');
    const rows = state.storage.sql
      .exec<SealedPayload & { folder: string }>('SELECT folder, iv, ciphertext FROM manager_folder')
      .toArray();
    return new Map(
      await Promise.all(
        rows.map(
          async row =>
            [row.folder, PreAliasFolderCopySchema.parse(await openJson(key, row))] as const
        )
      )
    );
  });
}

/**
 * Records SELECT statements against `manager_folder` (the SQL text and bound values) while a
 * stored-view lookup runs inside the object.
 */
function captureManagerFolderSelects(state: DurableObjectState) {
  const selects: Array<{ query: string; bindings: unknown[] }> = [];
  const sql = state.storage.sql;
  const original = sql.exec.bind(sql);
  const spy = vi.spyOn(sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
    if (/^\s*select\b/i.test(query) && query.includes('manager_folder')) {
      selects.push({ query, bindings });
    }
    return original(query, ...bindings);
  }) as typeof sql.exec);
  return { selects, stop: () => spy.mockRestore() };
}

describe('manager login', () => {
  it('logs in through JWT Auth with an ES256 JWT carrying the exact issuer, audience and subject', async () => {
    const manager = installManager({ secrets: MANAGER });
    await getRefresherStub(env, config).refreshAll();

    expect(manager.loginBodies).toHaveLength(1);
    const login = manager.loginBodies[0];
    expect(login).toMatchObject({ identityId: 'test-identity-id' });
    if (typeof login !== 'object' || login === null || !('jwt' in login)) {
      throw new Error('login body did not carry a JWT');
    }
    const jwks = await getSignerStub(env, config).getJwks();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    expect(jwks.keys[0]).not.toHaveProperty('d');
    const { payload, protectedHeader } = await jwtVerify(
      String(login.jwt),
      createLocalJWKSet({ keys: jwks.keys }),
      {
        issuer: `${config.issuer}/manager-auth`,
        audience: 'https://manager.sts-test.invalid/identities/test-identity-id',
        subject: 'sts:development:refresher',
        algorithms: ['ES256'],
      }
    );
    expect(protectedHeader.kid).toBe(jwks.keys[0].kid);
    if (payload.exp === undefined || payload.iat === undefined) {
      throw new Error('login JWT has no issued-at or expiry');
    }
    expect(payload.exp - payload.iat).toBe(120);
    expect(payload.jti).toBeTypeOf('string');
  });

  it('reuses the access token until a minute before it expires', async () => {
    const manager = installManager({ secrets: MANAGER, expiresIn: 600 });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    await refresher.refreshAll();
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads).toHaveLength(4);
  });

  it('logs in again when the token has less than a minute left', async () => {
    const manager = installManager({ secrets: MANAGER, expiresIn: 59 });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    await refresher.refreshAll();
    expect(manager.loginBodies).toHaveLength(2);
  });
});

describe('manager reads', () => {
  it('serves bundles with omitted and matching policy identity digests but refuses a mismatch', async () => {
    installManager({ secrets: MANAGER });
    await getRefresherStub(env, config).refreshAll();
    const bundle = getBundleStub(env, config, 'o11y');

    expect(await bundle.getBundle('o11y', 'development', {}, null, 'A'.repeat(43))).toMatchObject({
      status: 'unavailable',
      reason: 'internal',
    });
    const legacy = await bundle.getBundle('o11y', 'development', {});
    expect(legacy).toMatchObject({
      status: 'ok',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
    });
    expect(await bundle.getBundle('o11y', 'development', {}, null, workerBindingDigest)).toEqual(
      legacy
    );
  });

  it('reads /workloads and /shared recursively with references and imports off', async () => {
    const manager = installManager({ secrets: MANAGER });
    await getRefresherStub(env, config).refreshAll();

    // The served development policies hold no GitHub policy, so the refresher does not read /ci.
    expect(manager.reads.map(read => read.folder).sort()).toEqual(['/shared', '/workloads']);
    for (const read of manager.reads) {
      expect(read.url.searchParams.get('projectId')).toBe('test-project-id');
      expect(read.url.searchParams.get('environment')).toBe('development');
      expect(read.url.searchParams.get('recursive')).toBe('true');
      expect(read.url.searchParams.get('expandSecretReferences')).toBe('false');
      expect(read.url.searchParams.get('includeImports')).toBe('false');
      expect(read.authorization).toBe(['Bearer', 'access-token-test-identity-id'].join(' '));
      expect(read.ifNoneMatch).toBeNull();
    }
  });

  it('resolves each grant from the workload folder first, then /shared, never deeper', async () => {
    installManager({ secrets: MANAGER });
    await getRefresherStub(env, config).refreshAll();

    const o11y = await o11yBundle();
    expect(o11y.stale).toBe(false);
    expect(o11y.secrets).toEqual({
      O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 },
      O11Y_SLACK_WEBHOOK_PAGE: { value: 'https://hooks.example/o11y-page', version: 1 },
      O11Y_SLACK_WEBHOOK_TICKET: { value: 'https://hooks.example/ticket', version: 1 },
    });
    // The retired grant is not delivered even though the manager still returns it.
    expect(o11y.secrets).not.toHaveProperty('O11Y_KILO_GATEWAY_CLIENT_SECRET');
    expect(o11y.missing).toEqual(['O11Y_CF_CONTAINERS_API_TOKEN']);

    const auditRelay = await getBundleStub(env, config, 'audit-relay').getBundle(
      'audit-relay',
      'development',
      {},
      null,
      workerBindingDigest
    );
    if (auditRelay.status !== 'ok') throw new Error('expected ok');
    expect(auditRelay.secrets).toEqual({
      AUDIT_RELAY_AXIOM_TOKEN: { value: 'axiom-token', version: 1 },
      AUDIT_RELAY_SLACK_WEBHOOK_PAGE: { value: 'https://hooks.example/audit', version: 1 },
    });
  });

  it('reports a shared-only local grant missing and retains other shared grants', async () => {
    installManager({
      secrets: [
        secret('/shared', 'O11Y_SLACK_WEBHOOK_PAGE', 'shared-only-fixture'),
        secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'ordinary-shared-fixture'),
      ],
    });
    const baseline = loadPolicies({ 'o11y.yaml': o11yAliasPolicy() });
    const policies = loadPolicies({
      'o11y.yaml': `${o11yAliasPolicy()}localOnlySecrets: [O11Y_SLACK_WEBHOOK_PAGE]\n`,
    });
    expect(await policies.workloadHash('development', 'o11y')).not.toBe(
      await baseline.workloadHash('development', 'o11y')
    );
    expect(await policies.hash('development')).not.toBe(await baseline.hash('development'));
    await withPolicy(baseline, refresher => refresher.refreshAll());
    const before = await policyBundle(baseline, 'o11y');
    if (before.status !== 'ok') throw new Error(`expected ok, got ${before.status}`);
    expect(before.secrets.O11Y_SLACK_WEBHOOK_PAGE?.value).toBe('shared-only-fixture');

    const warm = await policyBundle(policies, 'o11y', before.etag);
    if (warm.status !== 'ok') throw new Error(`expected ok, got ${warm.status}`);
    expect(warm.etag).not.toBe(before.etag);
    expect(warm.missing).toContain('O11Y_SLACK_WEBHOOK_PAGE');
    expect(warm.secrets).not.toHaveProperty('O11Y_SLACK_WEBHOOK_PAGE');
    expect(warm.secrets.O11Y_SLACK_WEBHOOK_TICKET?.value).toBe('ordinary-shared-fixture');

    const result = await withPolicy(policies, refresher =>
      refresher.buildBundleV2({ workload: 'o11y', fillId: 1 })
    );
    if (result.status !== 'built') throw new Error(`expected built, got ${result.status}`);
    expect(result.bundle.missing).toContain('O11Y_SLACK_WEBHOOK_PAGE');
    expect(result.bundle.secrets).not.toHaveProperty('O11Y_SLACK_WEBHOOK_PAGE');
    expect(result.bundle.secrets.O11Y_SLACK_WEBHOOK_TICKET).toMatchObject({
      value: 'ordinary-shared-fixture',
      source: 'shared',
    });
  });

  it('shared folder: resolves own, group, then /shared from the one /workloads read and tags the hash', async () => {
    await resetBundleObject(getBundleStub(env, config, 'kwf-janitor'));
    const manager = installManager({
      secrets: [
        secret('/workloads/kwf-janitor', 'OWN_SECRET', 'own-value'),
        secret('/workloads/kwf', 'GROUP_SECRET', 'group-value'),
        secret('/shared', 'GROUP_SECRET', 'shared-copy'),
        secret('/shared', 'SHARED_SECRET', 'shared-value'),
      ],
    });
    const policies = loadPolicies({ 'kwf-janitor.yaml': kwfJanitorPolicy() });
    await withPolicy(policies, refresher => refresher.refreshAll());
    // The group folder rides the recursive /workloads read: no request names it.
    expect(manager.reads.map(read => read.folder).sort()).toEqual(['/shared', '/workloads']);

    const built = await withPolicy(policies, refresher => buildBundle(refresher, 'kwf-janitor'));
    if (built.status !== 'built') throw new Error(`expected built, got ${built.status}`);
    expect(built.bundle.policyHash).toMatch(/^group:\/workloads\/kwf:\/workloads\/kwf-janitor:/);
    expect(built.bundle.secrets.GROUP_SECRET).toMatchObject({
      value: 'group-value',
      source: 'group',
    });
    expect(built.bundle.missing).toEqual(['MISSING_SECRET']);

    const served = await policyBundle(policies, 'kwf-janitor');
    if (served.status !== 'ok') throw new Error(`expected ok, got ${served.status}`);
    expect(served.secrets.OWN_SECRET?.value).toBe('own-value');
    expect(served.secrets.GROUP_SECRET?.value).toBe('group-value');
    expect(served.secrets.SHARED_SECRET?.value).toBe('shared-value');
    const audit = await latestBundleAudit('kwf-janitor');
    expect(audit).toMatchObject({
      data: { attributes: { sources: ['own', 'group', 'shared'] } },
    });

    // A manager 304 reuses the stored copy, and the grouped bundle still answers 304.
    await withPolicy(policies, refresher => refresher.refreshAll());
    expect(
      manager.reads
        .slice(2)
        .map(read => read.ifNoneMatch)
        .sort()
    ).toEqual(['"shared-1"', '"workloads-1"']);
    expect(await policyBundle(policies, 'kwf-janitor', served.etag)).toMatchObject({
      status: 'not_modified',
      etag: served.etag,
    });

    // A failed manager read still serves the grouped copy, marked stale.
    manager.setReadStatus(503);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withPolicy(policies, refresher => refresher.refreshAll());
    const stale = await policyBundle(policies, 'kwf-janitor');
    if (stale.status !== 'ok') throw new Error(`expected ok, got ${stale.status}`);
    expect(stale.stale).toBe(true);
    expect(stale.secrets.GROUP_SECRET?.value).toBe('group-value');
  });

  it('shared folder: an opted-out policy never resolves from /workloads/kwf', async () => {
    await resetBundleObject(getBundleStub(env, config, 'kwf-janitor'));
    installManager({
      secrets: [
        secret('/workloads/kwf', 'GROUP_SECRET', 'group-only-value'),
        secret('/workloads/kwf', 'SHARED_SECRET', 'group-only-shared'),
        secret('/shared', 'GROUP_SECRET', 'shared-copy'),
      ],
    });
    const policies = loadPolicies({ 'kwf-janitor.yaml': kwfJanitorPolicy(false) });
    const built = await withPolicy(policies, async refresher => {
      await refresher.refreshAll();
      return buildBundle(refresher, 'kwf-janitor');
    });
    if (built.status !== 'built') throw new Error(`expected built, got ${built.status}`);
    // No opt-in: the group copy serves nothing, so /shared wins and a group-only name is missing.
    expect(built.bundle.policyHash).toMatch(/^\/workloads\/kwf-janitor:/);
    expect(built.bundle.secrets.GROUP_SECRET).toMatchObject({
      value: 'shared-copy',
      source: 'shared',
    });
    expect(built.bundle.secrets).not.toHaveProperty('SHARED_SECRET');
    expect(built.bundle.missing).toContain('SHARED_SECRET');
    expect(JSON.stringify(built.bundle.secrets)).not.toContain('group-only-value');
    expect(JSON.stringify(built.bundle.secrets)).not.toContain('group-only-shared');
  });

  it('shared folder: an absent or empty group leaves /shared eligible and the hash untagged', async () => {
    await resetBundleObject(getBundleStub(env, config, 'kwf-janitor'));
    installManager({
      secrets: [
        secret('/workloads/kwf', 'UNGRANTED_SECRET', 'never-ships'),
        secret('/shared', 'GROUP_SECRET', 'shared-copy'),
        secret('/shared', 'SHARED_SECRET', 'shared-value'),
      ],
    });
    const policies = loadPolicies({ 'kwf-janitor.yaml': kwfJanitorPolicy() });
    const built = await withPolicy(policies, async refresher => {
      await refresher.refreshAll();
      return buildBundle(refresher, 'kwf-janitor');
    });
    if (built.status !== 'built') throw new Error(`expected built, got ${built.status}`);
    expect(built.bundle.policyHash).toMatch(/^\/workloads\/kwf-janitor:/);
    expect(built.bundle.secrets.GROUP_SECRET).toMatchObject({
      value: 'shared-copy',
      source: 'shared',
    });
    expect(built.bundle.secrets).not.toHaveProperty('UNGRANTED_SECRET');
  });

  it('shared folder: a group reference row is refused there and leaves /shared eligible', async () => {
    await resetBundleObject(getBundleStub(env, config, 'kwf-janitor'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    installManager({
      secrets: [
        secret('/workloads/kwf', 'GROUP_SECRET', '${development.shared.CANONICAL}'),
        secret('/shared', 'CANONICAL', 'canonical-value'),
        secret('/shared', 'GROUP_SECRET', 'shared-copy'),
      ],
    });
    const policies = loadPolicies({ 'kwf-janitor.yaml': kwfJanitorPolicy() });
    const built = await withPolicy(policies, async refresher => {
      await refresher.refreshAll();
      return buildBundle(refresher, 'kwf-janitor');
    });
    if (built.status !== 'built') throw new Error(`expected built, got ${built.status}`);
    expect(built.bundle.secrets.GROUP_SECRET).toMatchObject({
      value: 'shared-copy',
      source: 'shared',
    });
    expect(errors).toHaveBeenCalled();
  });

  it('shared folder: a refused group interpolation retains no prior literal on fresh read or 304', async () => {
    await resetBundleObject(getBundleStub(env, config, 'kwf-janitor'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const manager = installManager({
      secrets: [
        secret('/workloads/kwf', 'GROUP_SECRET', 'group-literal-value'),
        secret('/shared', 'CANONICAL', 'canonical-value'),
        secret('/shared', 'GROUP_SECRET', 'shared-copy'),
      ],
    });
    const policies = loadPolicies({ 'kwf-janitor.yaml': kwfJanitorPolicy() });
    await withPolicy(policies, refresher => refresher.refreshAll());
    const before = await readPinnedManagerSnapshots();
    expect(
      before
        .get('/workloads')
        ?.entries.some(
          entry =>
            entry.path === '/workloads/kwf' &&
            entry.name === 'GROUP_SECRET' &&
            entry.value === 'group-literal-value'
        )
    ).toBe(true);

    // The plain group row becomes a refused interpolation: no last-good literal may be
    // retained in the snapshot, on this fresh read or on the 304 re-resolution after it.
    manager.setFolderSecrets('/workloads', [
      secret('/workloads/kwf', 'GROUP_SECRET', '${development.shared.CANONICAL}'),
    ]);
    const built = await withPolicy(policies, async refresher => {
      await refresher.refreshAll();
      await refresher.refreshAll();
      return buildBundle(refresher, 'kwf-janitor');
    });
    if (built.status !== 'built') throw new Error(`expected built, got ${built.status}`);
    expect(built.bundle.secrets.GROUP_SECRET).toMatchObject({
      value: 'shared-copy',
      source: 'shared',
    });
    const after = await readPinnedManagerSnapshots();
    const workloads = after.get('/workloads');
    expect(workloads?.refused).toContainEqual({
      path: '/workloads/kwf',
      name: 'GROUP_SECRET',
      version: 1,
    });
    expect(
      workloads?.entries.some(
        entry => entry.path === '/workloads/kwf' && entry.name === 'GROUP_SECRET'
      )
    ).toBe(false);
    expect(JSON.stringify(workloads)).not.toContain('group-literal-value');
  });

  it('revalidates each folder with its ETag and builds from the stored copy on 304', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    await refresher.refreshAll();

    const revalidations = manager.reads.slice(2);
    expect(revalidations.map(read => read.ifNoneMatch).sort()).toEqual([
      '"shared-1"',
      '"workloads-1"',
    ]);
    const built = await buildBundle(refresher, 'o11y');
    if (built.status !== 'built') throw new Error('expected a built bundle');
    expect(built.bundle.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');
    expect(built.bundle.stale).toBe(false);
  });

  it('projects only metadata on warm stored-view cache hits without selecting ciphertext', async () => {
    installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    await buildBundle(refresher, 'o11y');

    const selects = await runInDurableObject(refresher, async (instance, state) => {
      const capture = captureManagerFolderSelects(state);
      try {
        const built = await buildBundle(instance, 'o11y');
        expect(built.status).toBe('built');
      } finally {
        capture.stop();
      }
      return capture.selects;
    });

    expect(selects).toHaveLength(1);
    const query = selects[0]?.query ?? '';
    expect(query).not.toContain('ciphertext');
    for (const column of ['folder', 'etag', 'fetched_at', 'iv']) {
      expect(query).toContain(column);
    }
  });

  it('loads ciphertext only for stored-view cache misses', async () => {
    installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
      state.abort('test cold cache')
    ).catch(() => undefined);
    const restarted = getRefresherStub(env, config);

    const cold = await runInDurableObject(restarted, async (instance, state) => {
      const capture = captureManagerFolderSelects(state);
      try {
        const built = await buildBundle(instance, 'o11y');
        return { built, selects: capture.selects };
      } finally {
        capture.stop();
      }
    });
    expect(cold.built.status).toBe('built');
    const coldCiphertext = cold.selects.filter(entry => entry.query.includes('ciphertext'));
    expect(coldCiphertext).toHaveLength(1);
    expect([...(coldCiphertext[0]?.bindings ?? [])].sort()).toEqual(['/shared', '/workloads']);

    const partial = await runInDurableObject(restarted, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE manager_folder SET fetched_at = ? WHERE folder = '/workloads'",
        Date.now()
      );
      const capture = captureManagerFolderSelects(state);
      try {
        const built = await buildBundle(instance, 'o11y');
        return { built, selects: capture.selects };
      } finally {
        capture.stop();
      }
    });
    expect(partial.built.status).toBe('built');
    const partialCiphertext = partial.selects.filter(entry => entry.query.includes('ciphertext'));
    expect(partialCiphertext).toHaveLength(1);
    expect(partialCiphertext[0]?.bindings).toEqual(['/workloads']);
  });

  it('fills a cold single-workload bundle without enumerating the policy index', async () => {
    installManager({
      secrets: [
        ...MANAGER,
        secret('/shared', 'CANONICAL', 'canonical-fixture'),
        secret('/ci/ci-release', 'CI_RELEASE_KEY', 'ci-key'),
      ],
    });
    const policies = loadPolicies(
      {
        'o11y.yaml': o11yAliasPolicy(),
        'ci-release.yaml': `
workload: ci-release
environments: [development]
identity:
  kind: github-oidc
  repository: acme/repo
  repositoryId: '123'
  repositoryOwnerId: '456'
  environment: release
  jobWorkflowRefs: [acme/repo/.github/workflows/publish.yml@refs/heads/main]
  events: [workflow_dispatch]
secrets: [CI_RELEASE_KEY]
`,
      },
      { lazy: true }
    );
    let enumerations = 0;
    const spied: PolicyIndex = {
      ...policies,
      forEnvironment: environment => {
        enumerations += 1;
        return policies.forEnvironment(environment);
      },
    };
    await withPolicy(spied, refresher => refresher.refreshAll());
    enumerations = 0;

    const workloadFill = await withPolicy(spied, refresher => buildBundle(refresher, 'o11y'));
    expect(workloadFill.status).toBe('built');
    const ciFill = await withPolicy(spied, refresher => buildBundle(refresher, 'ci-release'));
    expect(ciFill.status).toBe('built');
    expect(enumerations).toBe(0);
  });

  it('does not replay manager work for a claimed fill after an interrupted commit and reset', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await runInDurableObject(refresher, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER interrupt_snapshot BEFORE INSERT ON manager_folder
        WHEN NEW.folder = '/workloads' BEGIN SELECT RAISE(ABORT, 'snapshot interrupted'); END`);
    });
    const request = { workload: 'o11y', fillId: 1 };
    await expect(Promise.resolve(refresher.buildBundleV2(request))).rejects.toThrow(
      'snapshot interrupted'
    );
    const snapshot = await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
      state.storage.sql.exec('DROP TRIGGER interrupt_snapshot');
      return {
        folders: state.storage.sql
          .exec<{ count: number }>('SELECT count(*) AS count FROM manager_folder')
          .one().count,
        generation: state.storage.kv.get('manager-generation') ?? null,
      };
    });
    expect(snapshot).toEqual({ folders: 0, generation: null });
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
      state.abort('test restart after interrupted snapshot')
    ).catch(() => undefined);

    const restarted = getRefresherStub(env, config);
    // A fill id at or below the stored claim is superseded: it never starts the manager work again.
    expect(await restarted.buildBundleV2(request)).toEqual({ status: 'unavailable' });
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads).toHaveLength(2);

    expect(await restarted.buildBundleV2({ ...request, fillId: 2 })).toMatchObject({
      status: 'built',
      bundle: { generation: expect.any(Number) },
    });
    expect(manager.reads).toHaveLength(4);
  });

  it('keeps the captured generation when a refresh commits during snapshot decryption', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    // Restart the DO so the in-memory decrypted folder cache is cold and `buildBundleV2`
    // genuinely enters snapshot decryption while a concurrent refresh commits.
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
      state.abort('restart')
    ).catch(() => undefined);

    await runInDurableObject(getRefresherStub(env, config), async (instance, state) => {
      const before = state.storage.kv.get<number>('manager-generation');
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => {
        manager.setFolderSecrets('/workloads', [
          secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'rotated-fixture', { version: 2 }),
        ]);
        await instance.refreshAll();
        return await decrypt(...args);
      });

      const captured = await instance.buildBundleV2({ workload: 'o11y', fillId: 1 });
      const after = state.storage.kv.get<number>('manager-generation');
      expect(after).toBeGreaterThan(before ?? 0);
      expect(captured).toMatchObject({
        status: 'built',
        bundle: {
          generation: before,
          secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
        },
      });
      expect(await instance.buildBundleV2({ workload: 'o11y', fillId: 2 })).toMatchObject({
        status: 'built',
        bundle: {
          generation: after,
          secrets: { O11Y_CF_AE_API_TOKEN: { value: 'rotated-fixture', version: 2 } },
        },
      });
    });
  });

  it.each(['lost reply', 'missing v2 method'] as const)(
    'pushes once and keeps the committed replica after a %s',
    async failure => {
      const manager = installManager({ secrets: MANAGER });
      const attempts: Array<{
        stub: DurableObjectStub<BundleDO>;
        bundle: VersionedWorkloadBundle;
        status?: PutBundleResult['status'];
      }> = [];
      await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
        const namespace = new Proxy(env.STS_BUNDLE_DO, {
          get(target, property) {
            if (property !== 'getByName') return Reflect.get(target, property);
            return (name: string) => {
              const stub = target.getByName(name);
              if (name !== 'development:o11y') return stub;
              return new Proxy(stub, {
                get(stub, method) {
                  if (method !== 'putBundleV2') return Reflect.get(stub, method);
                  return async (bundle: VersionedWorkloadBundle) => {
                    const attempt: (typeof attempts)[number] = { stub, bundle };
                    attempts.push(attempt);
                    if (failure === 'missing v2 method') {
                      throw new TypeError('The RPC receiver does not implement "putBundleV2".');
                    }
                    const result = await stub.putBundleV2(bundle);
                    attempt.status = result.status;
                    (result as Partial<Disposable>)[Symbol.dispose]?.();
                    throw Object.assign(new Error('replica reply lost'), { retryable: true });
                  };
                },
              });
            };
          },
        });
        const refresher = new RefresherDO(state, { ...env, STS_BUNDLE_DO: namespace });
        await refresher.refreshAll();
      });

      // One application attempt: the runtime owns retrying, so a failed reply is not replayed.
      expect(attempts).toHaveLength(1);
      const bundle = getBundleStub(env, config, 'o11y');
      const generation = await runInDurableObject(bundle, (_instance, state) =>
        state.storage.kv.get('bundle-generation')
      );
      if (failure === 'lost reply') {
        expect(attempts[0]?.status).toBe('stored');
        expect(generation).toBe(attempts[0]?.bundle.generation);
      } else {
        expect(attempts[0]?.status).toBeUndefined();
        expect(generation).toBeUndefined();
      }

      // The refresher's committed snapshot still serves the workload.
      expect((await o11yBundle()).secrets.O11Y_CF_AE_API_TOKEN).toEqual({
        value: 'ae-token',
        version: 1,
      });
      expect(manager.loginBodies).toHaveLength(1);
      expect(manager.reads.map(entry => entry.folder).sort()).toEqual(['/shared', '/workloads']);
    }
  );

  it('touches unchanged pushes and pushes changed content in full', async () => {
    const manager = installManager({ secrets: MANAGER });
    const counts = { put: 0, touch: 0 };
    await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
      const namespace = new Proxy(env.STS_BUNDLE_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return (name: string) => {
            const stub = target.getByName(name);
            if (name !== 'development:o11y') return stub;
            return new Proxy(stub, {
              get(inner, method) {
                if (method === 'putBundleV2') {
                  return async (bundle: VersionedWorkloadBundle) => {
                    counts.put += 1;
                    return await inner.putBundleV2(bundle);
                  };
                }
                if (method === 'touchBundleV2') {
                  return async (input: Parameters<(typeof inner)['touchBundleV2']>[0]) => {
                    counts.touch += 1;
                    return await inner.touchBundleV2(input);
                  };
                }
                return Reflect.get(inner, method);
              },
            });
          };
        },
      });
      const refresher = new RefresherDO(state, { ...env, STS_BUNDLE_DO: namespace });
      await refresher.refreshAll();
      await refresher.refreshAll();
      manager.setSecrets(
        MANAGER.map(entry =>
          entry.name === 'O11Y_CF_AE_API_TOKEN' && entry.path === '/workloads/o11y'
            ? secret(entry.path, entry.name, 'rotated-token', { version: 2 })
            : entry
        )
      );
      await refresher.refreshAll();
    });
    expect(counts).toEqual({ put: 2, touch: 1 });
    expect((await o11yBundle()).secrets.O11Y_CF_AE_API_TOKEN).toEqual({
      value: 'rotated-token',
      version: 2,
    });
  });

  it('touches every unchanged bundle without resolving secrets again', async () => {
    installManager({ secrets: MANAGER });
    const counts = { put: 0, touch: 0 };
    await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
      const namespace = new Proxy(env.STS_BUNDLE_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return (name: string) => {
            const stub = target.getByName(name);
            return new Proxy(stub, {
              get(inner, method) {
                if (method === 'putBundleV2') {
                  return async (bundle: VersionedWorkloadBundle) => {
                    counts.put += 1;
                    return await inner.putBundleV2(bundle);
                  };
                }
                if (method === 'touchBundleV2') {
                  return async (input: Parameters<(typeof inner)['touchBundleV2']>[0]) => {
                    counts.touch += 1;
                    return await inner.touchBundleV2(input);
                  };
                }
                return Reflect.get(inner, method);
              },
            });
          };
        },
      });
      const refresher = new RefresherDO(state, { ...env, STS_BUNDLE_DO: namespace });
      await refresher.refreshAll();
      expect(counts).toEqual({ put: 2, touch: 0 });

      const stringify = vi.spyOn(JSON, 'stringify');
      const digest = vi.spyOn(crypto.subtle, 'digest');
      await refresher.refreshAll();
      expect(counts).toEqual({ put: 2, touch: 2 });
      expect(stringify).not.toHaveBeenCalled();
      expect(digest).not.toHaveBeenCalled();
    });
  });

  it.each(['miss', 'missing method'] as const)(
    'falls back to a full push when touchBundleV2 answers %s',
    async failure => {
      installManager({ secrets: MANAGER });
      const counts = { put: 0, touch: 0, getByName: 0 };
      await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
        const namespace = new Proxy(env.STS_BUNDLE_DO, {
          get(target, property) {
            if (property !== 'getByName') return Reflect.get(target, property);
            return (name: string) => {
              const stub = target.getByName(name);
              if (name !== 'development:o11y') return stub;
              counts.getByName += 1;
              let broken = false;
              return new Proxy(stub, {
                get(inner, method) {
                  if (method === 'putBundleV2') {
                    return async (bundle: VersionedWorkloadBundle) => {
                      if (broken) throw new Error('reused broken DO stub');
                      counts.put += 1;
                      return await inner.putBundleV2(bundle);
                    };
                  }
                  if (method === 'touchBundleV2') {
                    return async () => {
                      counts.touch += 1;
                      if (failure === 'missing method') {
                        broken = true;
                        throw new TypeError('The RPC receiver does not implement "touchBundleV2".');
                      }
                      return { status: 'miss' as const };
                    };
                  }
                  return Reflect.get(inner, method);
                },
              });
            };
          },
        });
        const refresher = new RefresherDO(state, { ...env, STS_BUNDLE_DO: namespace });
        await refresher.refreshAll();
        await refresher.refreshAll();
      });
      expect(counts).toEqual({
        put: 2,
        touch: 1,
        // A throwing touch must recreate the DO stub before calling putBundleV2.
        getByName: failure === 'missing method' ? 3 : 2,
      });
      expect((await o11yBundle()).secrets.O11Y_CF_AE_API_TOKEN).toEqual({
        value: 'ae-token',
        version: 1,
      });
    }
  );

  it('treats a folder the manager does not have as empty, not unreachable', async () => {
    const manager = installManager({ secrets: MANAGER });
    manager.removeFolder('/shared');
    await getRefresherStub(env, config).refreshAll();

    const o11y = await o11yBundle();
    expect(o11y.stale).toBe(false);
    expect(o11y.secrets.O11Y_SLACK_WEBHOOK_PAGE?.value).toBe('https://hooks.example/o11y-page');
    expect(o11y.missing).toEqual(['O11Y_SLACK_WEBHOOK_TICKET', 'O11Y_CF_CONTAINERS_API_TOKEN']);
    expect((await refresherState()).failures).toBe(0);
  });

  it('treats any other 404 as unreachable and keeps the last copy', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    manager.setReadStatus(404);
    await refresher.refreshAll();

    expect((await refresherState()).failures).toBe(1);
    const o11y = await o11yBundle();
    expect(o11y.stale).toBe(true);
    expect(o11y.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');
  });

  it('refuses a value in reference syntax, keeps its last good copy, and alerts once', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();

    const changed = MANAGER.map(entry => {
      if (entry.name === 'O11Y_CF_AE_API_TOKEN' && entry.path === '/workloads/o11y') {
        return { ...entry, value: '${shared.OTHER_TOKEN}', version: 2 };
      }
      if (entry.name === 'O11Y_SLACK_WEBHOOK_PAGE' && entry.path === '/workloads/o11y') {
        return { ...entry, value: 'https://hooks.example/o11y-page-2', version: 2 };
      }
      return entry;
    });
    manager.setSecrets(changed);
    await refresher.refreshAll();
    manager.setSecrets([...changed]);
    await refresher.refreshAll();

    const o11y = await o11yBundle();
    expect(o11y.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'ae-token', version: 1 });
    expect(o11y.secrets.O11Y_SLACK_WEBHOOK_PAGE).toEqual({
      value: 'https://hooks.example/o11y-page-2',
      version: 2,
    });

    const refusals = (await refresherEvents()).filter(
      row =>
        AuditEventSchema.parse(JSON.parse(row)).type === 'ai.kilo.sts.manager.reference_refused'
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('O11Y_CF_AE_API_TOKEN');
    expect(refusals[0]).not.toContain('OTHER_TOKEN');
    const logged = errors.mock.calls.filter(call =>
      String(call[0]).includes('secret reference syntax')
    );
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain('OTHER_TOKEN');
  });

  it('commits both folders’ refusal events and snapshot together after an interrupted audit insert', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    const snapshot = () =>
      runInDurableObject(getRefresherStub(env, config), (_instance, state) => ({
        folders: state.storage.sql
          .exec<{ folder: string; etag: string | null; ciphertext: string }>(
            'SELECT folder, etag, ciphertext FROM manager_folder ORDER BY folder'
          )
          .toArray(),
        sidecars: Object.fromEntries(
          state.storage.kv.list({ prefix: 'manager-folder-sidecar-v1:' })
        ),
        generation: state.storage.kv.get<number>('manager-generation'),
        schedule: state.storage.sql
          .exec('SELECT failures, next_refresh_at, ci_failed_at FROM refresher_state')
          .one(),
        refusals: state.storage.sql
          .exec<{ path: string; secret: string }>(`SELECT
          json_extract(event, '$.data.attributes.path') AS path,
          json_extract(event, '$.data.attributes.secret') AS secret
          FROM audit_event WHERE json_extract(event, '$.type') = 'ai.kilo.sts.manager.reference_refused'
          ORDER BY path`)
          .toArray(),
      }));
    const changed = MANAGER.map(entry => {
      const refused =
        (entry.path === '/workloads/o11y' && entry.name === 'O11Y_CF_AE_API_TOKEN') ||
        (entry.path === '/shared' && entry.name === 'O11Y_SLACK_WEBHOOK_TICKET');
      return refused ? { ...entry, value: '${shared.OTHER_TOKEN}', version: 2 } : entry;
    });
    manager.setSecrets(changed);
    await runInDurableObject(refresher, (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE refresher_state SET failures = 1, next_refresh_at = ?, ci_failed_at = ?',
        Date.now() + 60_000,
        Date.now()
      );
      state.storage.sql.exec(`CREATE TRIGGER interrupt_second_refusal BEFORE INSERT ON audit_event
        WHEN json_extract(NEW.event, '$.type') = 'ai.kilo.sts.manager.reference_refused'
          AND json_extract(NEW.event, '$.data.attributes.path') = '/workloads/o11y'
        BEGIN SELECT RAISE(ABORT, 'second refusal interrupted'); END`);
    });
    const before = await snapshot();
    try {
      await expect(Promise.resolve(refresher.refreshAll())).rejects.toThrow(
        'second refusal interrupted'
      );
      expect(await snapshot()).toEqual(before);
    } finally {
      await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER interrupt_second_refusal');
      });
    }
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
      state.abort('restart after interrupted refusal audit')
    ).catch(() => undefined);

    const restarted = getRefresherStub(env, config);
    await restarted.refreshAll();
    const committed = await snapshot();
    expect(committed.generation).toBeGreaterThan(before.generation ?? 0);
    expect(committed.schedule).toMatchObject({ failures: 0 });
    expect(committed.folders.map(({ folder, etag }) => ({ folder, etag }))).toEqual([
      { folder: '/shared', etag: '"shared-2"' },
      { folder: '/workloads', etag: '"workloads-2"' },
    ]);
    expect(committed.refusals).toEqual([
      { path: '/shared', secret: 'O11Y_SLACK_WEBHOOK_TICKET' },
      { path: '/workloads/o11y', secret: 'O11Y_CF_AE_API_TOKEN' },
    ]);

    // Force changed replies again with the same refused versions, not a 304 short-circuit.
    manager.setSecrets([...changed]);
    await restarted.refreshAll();
    expect((await snapshot()).refusals).toEqual(committed.refusals);
  });

  it.each([
    ['another environment', '${production.shared.CANONICAL}'],
    ['another workload', '${development.workloads.audit-relay.CANONICAL}'],
    ['a shared subfolder', '${development.shared.nested.CANONICAL}'],
    ['a minting folder', '${development.ci.minting.CANONICAL}'],
    ['a name found only under minting', '${development.shared.MINT_ONLY}', 'MINT_ONLY'],
    [
      'a name found only in a shared subfolder',
      '${development.shared.SUBFOLDER_ONLY}',
      'SUBFOLDER_ONLY',
    ],
    ['a local name', '${CANONICAL}'],
    ['an invalid secret name', '${development.shared.canonical}'],
    ['a missing target', '${development.shared.ABSENT}', 'ABSENT'],
    ['a different target than the policy approves', '${development.shared.OTHER}'],
    ['an embedded interpolation', 'prefix-${development.shared.CANONICAL}'],
    ['a trailing suffix', '${development.shared.CANONICAL}-suffix'],
    ['a trailing newline', '${development.shared.CANONICAL}\n'],
    ['a second reference', '${development.shared.CANONICAL}${development.shared.CANONICAL}'],
  ])(
    'refuses %s without falling through to the shared secret of the same name',
    async (_label, value, approved = 'CANONICAL') => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const name = 'O11Y_CF_AE_API_TOKEN';
      installManager({
        secrets: [
          secret('/workloads/o11y', name, value),
          secret('/shared', name, 'must-not-fall-through'),
          secret('/shared', 'CANONICAL', 'canonical-fixture'),
          secret('/shared/nested', 'CANONICAL', 'nested-fixture'),
          secret('/shared/nested', 'SUBFOLDER_ONLY', 'nested-only-fixture'),
          secret('/shared', 'OTHER', 'unapproved-fixture'),
          secret('/ci/minting', 'CANONICAL', 'minting-fixture'),
          secret('/ci/minting/nested', 'MINT_ONLY', 'minting-only-fixture'),
        ],
      });
      const policies = loadPolicies({ 'o11y.yaml': o11yAliasPolicy(approved) });
      await withPolicy(policies, refresher => refresher.refreshAll());

      const bundle = await o11yBundle();
      expect(bundle.secrets).not.toHaveProperty(name);
      expect(bundle.missing).toContain(name);
      const events = (await refresherEvents()).map(row => AuditEventSchema.parse(JSON.parse(row)));
      expect(
        events.filter(event => event.type === 'ai.kilo.sts.manager.reference_refused')
      ).toMatchObject([
        {
          data: {
            attributes: { path: '/workloads/o11y', secret: name, version: 1, keptLastGood: false },
          },
        },
      ]);
    }
  );

  it('refuses a reference in /shared and will not resolve aliases from its last-good value', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const alias = secret(
      '/workloads/o11y',
      'O11Y_CF_AE_API_TOKEN',
      '${development.shared.O11Y_SLACK_WEBHOOK_TICKET}'
    );
    const canonical = secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'ticket-fixture');
    const other = secret('/shared', 'OTHER', 'other-fixture');
    const manager = installManager({ secrets: [canonical, other] });
    const policies = loadPolicies({ 'o11y.yaml': o11yAliasPolicy(canonical.name) });
    await withPolicy(policies, refresher => refresher.refreshAll());

    manager.setSecrets([
      alias,
      { ...canonical, value: '${development.shared.OTHER}', version: 2 },
      { ...other, name: 'O11Y_SLACK_WEBHOOK_PAGE', version: 2 },
      other,
    ]);
    await withPolicy(policies, refresher => refresher.refreshAll());

    const bundle = await o11yBundle();
    expect(bundle.secrets).toEqual({
      O11Y_SLACK_WEBHOOK_TICKET: { value: canonical.value, version: 1 },
      O11Y_SLACK_WEBHOOK_PAGE: { value: other.value, version: 2 },
    });
    expect(bundle.missing).toContain(alias.name);
    const events = (await refresherEvents()).map(row => AuditEventSchema.parse(JSON.parse(row)));
    expect(
      events.filter(event => event.type === 'ai.kilo.sts.manager.reference_refused')
    ).toMatchObject([
      { data: { attributes: { path: '/shared', secret: canonical.name, keptLastGood: true } } },
      {
        data: { attributes: { path: '/workloads/o11y', secret: alias.name, keptLastGood: false } },
      },
    ]);
  });

  it('keeps a resolved alias last-good when its target disappears and recovers on 304', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const canonical = secret('/shared', 'CANONICAL', 'first-fixture', { version: 7 });
    const alias = secret(
      '/workloads/o11y',
      'O11Y_CF_AE_API_TOKEN',
      '${development.shared.CANONICAL}'
    );
    const other = secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'ticket-fixture');
    const manager = installManager({ secrets: [canonical, alias, other] });
    const policies = loadPolicies({ 'o11y.yaml': o11yAliasPolicy(canonical.name) });
    await withPolicy(policies, refresher => refresher.refreshAll());

    manager.setFolderSecrets('/shared', [{ ...other, version: 2 }]);
    await withPolicy(policies, refresher => refresher.refreshAll());
    await withPolicy(policies, refresher => refresher.refreshAll());
    const lastGood = await policyBundle(policies, 'o11y');
    if (lastGood.status !== 'ok') throw new Error('expected a retained alias');
    expect(lastGood.secrets).toEqual({
      [alias.name]: { value: canonical.value, version: 7 },
      [other.name]: { value: other.value, version: 2 },
    });
    const events = (await refresherEvents()).map(row => AuditEventSchema.parse(JSON.parse(row)));
    expect(
      events.filter(event => event.type === 'ai.kilo.sts.manager.reference_refused')
    ).toMatchObject([
      { data: { attributes: { secret: alias.name, version: 1, keptLastGood: true } } },
    ]);

    manager.setFolderSecrets('/shared', [{ ...canonical, value: 'recovered-fixture', version: 8 }]);
    await withPolicy(policies, refresher => refresher.refreshAll());
    const recovered = await policyBundle(policies, 'o11y');
    if (recovered.status !== 'ok') throw new Error('expected a recovered alias');
    expect(recovered.secrets[alias.name]).toEqual({
      value: 'recovered-fixture',
      version: 8,
    });
    expect(
      manager.reads
        .filter(read => read.folder === '/workloads')
        .slice(1)
        .every(read => read.notModified)
    ).toBe(true);
  });

  it.each([false, true])(
    'drops a cached alias when the policy removes approval (retained plain=%s)',
    async retainedPlain => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const name = 'O11Y_CF_AE_API_TOKEN';
      const alias = secret('/workloads/o11y', name, '${development.shared.CANONICAL}', {
        version: 2,
      });
      const fallback = secret('/shared', name, 'same-name-fixture');
      const manager = installManager({
        secrets: retainedPlain
          ? [fallback, secret('/workloads/o11y', name, 'retained-fixture')]
          : [alias, fallback, secret('/shared', 'CANONICAL', 'canonical-fixture')],
      });
      const policies = loadPolicies({ 'o11y.yaml': o11yAliasPolicy('CANONICAL') });
      await withPolicy(policies, refresher => refresher.refreshAll());
      if (retainedPlain) {
        manager.setFolderSecrets('/workloads', [alias]);
        await withPolicy(policies, refresher => refresher.refreshAll());
      }
      const approved = await policyBundle(policies, 'o11y');
      if (approved.status !== 'ok') throw new Error('expected the approved bundle');
      expect(approved.secrets[name]?.value).toBe(
        retainedPlain ? 'retained-fixture' : 'canonical-fixture'
      );

      const base = getRefresherStub(env, config);
      const priorReads = manager.reads.length;
      const built = await buildBundle(base, 'o11y');
      if (built.status !== 'built') throw new Error('expected a fill from stored folders');
      expect(built.bundle.missing).toContain(name);
      const reply = await getBundleStub(env, config, 'o11y').getBundle(
        'o11y',
        'development',
        {
          ifNoneMatch: approved.etag,
        },
        null,
        workerBindingDigest
      );
      expect(manager.reads).toHaveLength(priorReads);
      if (reply.status !== 'ok') throw new Error('expected an updated bundle, not 304');
      expect(reply.secrets).not.toHaveProperty(name);
      expect(reply.missing).toContain(name);

      await base.refreshAll();
      expect(manager.reads.slice(priorReads)).toHaveLength(2);
      expect(
        manager.reads
          .slice(priorReads)
          .filter(read => read.notModified)
          .map(read => read.folder)
          .sort()
      ).toEqual(['/shared', '/workloads']);
      expect((await o11yBundle()).secrets).not.toHaveProperty(name);
    }
  );

  it('opens and normalizes deployed inline aliases even when the manager is unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installManager({ secrets: [], readStatus: 503 });
    const policies = loadPolicies({ 'o11y.yaml': o11yAliasPolicy('CANONICAL') });
    await withPolicy(policies, refresher => refresher.refreshAll());

    const canonical = secret('/shared', 'CANONICAL', 'inline-fixture', { version: 4 });
    const alias = 'O11Y_CF_AE_API_TOKEN';
    const plain = secret('/workloads/o11y', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'plain-fixture');
    await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
      const key = createEncryptionKey();
      await state.storage.put('refresher-seal-key', key);
      const workload = await sealJson(key, {
        entries: [
          plain,
          { ...canonical, path: plain.path, name: alias, sharedTarget: canonical.name },
        ],
        refused: [],
        references: [{ path: plain.path, name: alias, version: 1, target: canonical.name }],
      });
      const shared = await sealJson(key, { entries: [canonical], refused: [], references: [] });
      for (const [folder, sealed] of [
        ['/workloads', workload],
        ['/shared', shared],
      ] as const) {
        state.storage.sql.exec(
          'INSERT INTO manager_folder (folder, fetched_at, iv, ciphertext) VALUES (?, ?, ?, ?)',
          folder,
          Date.now(),
          sealed.iv,
          sealed.ciphertext
        );
      }
    });

    await expect(readPinnedManagerSnapshots()).rejects.toThrow();
    const fill = await withPolicy(policies, refresher => buildBundle(refresher, 'o11y'));
    expect(fill).toMatchObject({
      status: 'built',
      bundle: {
        stale: true,
        secrets: {
          [plain.name]: { value: plain.value },
          [alias]: { value: canonical.value, sharedTarget: canonical.name },
        },
      },
    });
    const legacy = await readPinnedManagerSnapshots();
    expect(legacy.get('/workloads')).toEqual({ entries: [plain], refused: [] });
    expect(legacy.get('/shared')).toEqual({ entries: [canonical], refused: [] });
  });

  it('normalizes a paired inline ci-shared snapshot together with /shared', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installManager({ secrets: [], readStatus: 503 });
    const policies = loadPolicies({ 'o11y.yaml': o11yAliasPolicy('CANONICAL') });

    const canonical = secret('/shared', 'CANONICAL', 'paired-inline-fixture', { version: 4 });
    const alias = 'O11Y_CF_AE_API_TOKEN';
    const plain = secret('/workloads/o11y', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'plain-fixture');
    let legacyIv = '';
    await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
      const key = createEncryptionKey();
      await state.storage.put('refresher-seal-key', key);
      const workload = await sealJson(key, {
        entries: [
          plain,
          { ...canonical, path: plain.path, name: alias, sharedTarget: canonical.name },
        ],
        refused: [],
        references: [{ path: plain.path, name: alias, version: 1, target: canonical.name }],
      });
      const shared = await sealJson(key, { entries: [canonical], refused: [], references: [] });
      legacyIv = shared.iv;
      const fetchedAt = Date.now();
      for (const [folder, sealed] of [
        ['/workloads', workload],
        ['/shared', shared],
        ['ci-shared', shared],
      ] as const) {
        state.storage.sql.exec(
          'INSERT INTO manager_folder (folder, fetched_at, iv, ciphertext) VALUES (?, ?, ?, ?)',
          folder,
          fetchedAt,
          sealed.iv,
          sealed.ciphertext
        );
      }
    });

    const fill = await withPolicy(policies, refresher => buildBundle(refresher, 'o11y'));
    expect(fill.status).toBe('built');
    const rows = await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ folder: string; iv: string }>(
          `SELECT folder, iv FROM manager_folder WHERE folder IN ('/shared', 'ci-shared')`
        )
        .toArray()
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.iv).not.toBe(legacyIv);
  });

  it('does not keep an interpolation as last-good from a pre-upgrade snapshot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const legacy = secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'prefix-${LOCAL}');
    const manager = installManager({ secrets: [legacy] });
    const refresher = getRefresherStub(env, config);
    await runInDurableObject(refresher, async (_instance, state) => {
      const key = createEncryptionKey();
      await state.storage.put('refresher-seal-key', key);
      const sealed = await sealJson(key, { entries: [legacy], refused: [] });
      state.storage.sql.exec(
        'INSERT INTO manager_folder (folder, etag, fetched_at, iv, ciphertext) VALUES (?, ?, ?, ?, ?)',
        '/workloads',
        '"workloads-1"',
        Date.now(),
        sealed.iv,
        sealed.ciphertext
      );
    });
    await refresher.refreshAll();
    const bundle = await o11yBundle();
    expect(bundle.secrets).not.toHaveProperty(legacy.name);
    expect(bundle.missing).toContain(legacy.name);
    expect(manager.reads.find(read => read.folder === '/workloads')?.ifNoneMatch).toBeNull();
    const refused = (await refresherEvents())
      .map(row => AuditEventSchema.parse(JSON.parse(row)))
      .filter(event => event.type === 'ai.kilo.sts.manager.reference_refused');
    expect(refused).toMatchObject([
      { data: { attributes: { secret: legacy.name, keptLastGood: false } } },
    ]);
  });
});

describe('manager failures', () => {
  it('backs off after a 429, honours Retry-After, and marks every bundle stale', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();

    manager.setReadStatus(429, { 'retry-after': '90' });
    await refresher.refreshAll();
    const state = await refresherState();
    expect(state.failures).toBe(1);
    if (state.last_refresh_at === null) throw new Error('expected a refresh time');
    const delay = state.next_refresh_at - state.last_refresh_at;
    expect(delay).toBeGreaterThanOrEqual(90_000);
    expect(delay).toBeLessThanOrEqual(240_000);

    const o11y = await o11yBundle();
    expect(o11y.stale).toBe(true);
    expect(o11y.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');

    manager.setReadStatus(503);
    await refresher.refreshAll();
    expect((await refresherState()).failures).toBe(2);

    manager.setReadStatus(200);
    await refresher.refreshAll();
    expect((await refresherState()).failures).toBe(0);
    expect((await o11yBundle()).stale).toBe(false);
  });

  it('grows the backoff exponentially with jitter up to four minutes', () => {
    for (let run = 0; run < 50; run += 1) {
      const first = backoffDelayMs(1, null);
      expect(first).toBeGreaterThanOrEqual(7_500);
      expect(first).toBeLessThanOrEqual(15_000);
      const fourth = backoffDelayMs(4, null);
      expect(fourth).toBeGreaterThanOrEqual(60_000);
      expect(fourth).toBeLessThanOrEqual(120_000);
      expect(backoffDelayMs(12, null)).toBeLessThanOrEqual(240_000);
      expect(backoffDelayMs(12, null)).toBeGreaterThanOrEqual(120_000);
    }
    expect(backoffDelayMs(1, 100_000)).toBe(100_000);
    expect(backoffDelayMs(1, 3_600_000)).toBe(240_000);
  });
});

describe('the /ci folder', () => {
  const ciPolicies = loadPolicies({
    'o11y.yaml': o11yAliasPolicy('CANONICAL'),
    'ci-release.yaml': `
workload: ci-release
environments: [development]
identity:
  kind: github-oidc
  repository: acme/repo
  repositoryId: '123'
  repositoryOwnerId: '456'
  environment: release
  jobWorkflowRefs: [acme/repo/.github/workflows/publish.yml@refs/heads/main]
  events: [workflow_dispatch]
secrets: [CI_RELEASE_KEY, CI_ALIAS, CANONICAL]
environmentGrants:
  development:
    aliases: { CI_RELEASE_KEY: CANONICAL, CI_ALIAS: CANONICAL }
`,
  });
  const CI_MANAGER: MockSecret[] = [
    ...MANAGER,
    secret('/ci/ci-release', 'CI_RELEASE_KEY', 'ci-key'),
  ];

  function withCiPolicy<R>(run: (refresher: RefresherDO) => Promise<R>): Promise<R> {
    return withPolicy(ciPolicies, run);
  }

  function ciBundleRow(): Promise<{ stale: number; fetched_at: string; etag: string }> {
    return runInDurableObject(getBundleStub(env, config, 'ci-release'), (_instance, state) =>
      state.storage.sql
        .exec<{ stale: number; fetched_at: string; etag: string }>(
          'SELECT stale, fetched_at, etag FROM bundle'
        )
        .one()
    );
  }

  it('serves a written snapshot with the pinned old reader while the manager is unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const own = secret('/workloads/o11y', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'plain-fixture');
    const shared = secret('/shared', 'CANONICAL', 'canonical-fixture', { version: 6 });
    const ci = secret('/ci/ci-release', 'CI_RELEASE_KEY', 'ci-fixture');
    const alias = secret(
      '/workloads/o11y',
      'O11Y_CF_AE_API_TOKEN',
      '${development.shared.CANONICAL}'
    );
    const manager = installManager({ secrets: [own, shared, ci, alias] });
    await withCiPolicy(refresher => refresher.refreshAll());
    manager.setReadStatus(503);
    await withCiPolicy(refresher => refresher.refreshAll());

    const legacy = await readPinnedManagerSnapshots();
    expect([...legacy.keys()].sort()).toEqual(['/ci', '/shared', '/workloads', 'ci-shared']);
    const workloadCopy = legacy.get('/workloads');
    const sharedCopy = legacy.get('/shared');
    const ciCopy = legacy.get('/ci');
    if (!workloadCopy || !sharedCopy || !ciCopy) throw new Error('missing rollback snapshots');
    expect(
      preAliasResolveWorkloadSecrets(own.path, [own.name, alias.name], workloadCopy, sharedCopy)
    ).toEqual({
      secrets: { [own.name]: { id: own.id, version: own.version, value: own.value } },
      missing: [alias.name],
    });
    expect(
      preAliasResolveWorkloadSecrets(ci.path, [ci.name, shared.name], ciCopy, sharedCopy)
    ).toEqual({
      secrets: {
        [ci.name]: { id: ci.id, version: ci.version, value: ci.value },
        [shared.name]: { id: shared.id, version: shared.version, value: shared.value },
      },
      missing: [],
    });

    const fill = await withCiPolicy(refresher => buildBundle(refresher, 'o11y'));
    expect(fill).toMatchObject({
      status: 'built',
      bundle: {
        stale: true,
        secrets: {
          [alias.name]: { value: shared.value, sharedTarget: shared.name },
        },
      },
    });

    // A rollback refresher can reseal a legacy snapshot and leave the older sidecar behind.
    await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
      const key = await state.storage.get<string>('refresher-seal-key');
      if (key === undefined) throw new Error('expected a manager snapshot seal key');
      const resealed = await sealJson(key, workloadCopy);
      state.storage.sql.exec(
        "UPDATE manager_folder SET iv = ?, ciphertext = ? WHERE folder = '/workloads'",
        resealed.iv,
        resealed.ciphertext
      );
    });
    const rolledForward = await withCiPolicy(refresher => buildBundle(refresher, 'o11y'));
    expect(rolledForward).toMatchObject({
      status: 'built',
      bundle: { stale: true, missing: expect.arrayContaining([alias.name]) },
    });
    expect(rolledForward).not.toHaveProperty(['provenance', alias.name]);
  });

  it.each(['same-name shared value', 'retained plain last-good'] as const)(
    'requires a verified plain refresh before rollback with a %s',
    async scenario => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const name = 'O11Y_CF_AE_API_TOKEN';
      const path = '/workloads/o11y';
      const alias = secret(path, name, '${development.shared.CANONICAL}', { version: 2 });
      const canonical = secret('/shared', 'CANONICAL', 'canonical-fixture');
      const fallback = secret('/shared', name, 'different-shared-fixture');
      const retained = secret(path, name, 'retained-fixture');
      const keepLastGood = scenario === 'retained plain last-good';
      const manager = installManager({
        secrets: keepLastGood ? [retained] : [alias, canonical, fallback],
      });
      await withCiPolicy(refresher => refresher.refreshAll());
      if (keepLastGood) {
        manager.setFolderSecrets('/workloads', [alias]);
        await withCiPolicy(refresher => refresher.refreshAll());
      }

      const readPinnedValue = async () => {
        const snapshots = await readPinnedManagerSnapshots();
        const workload = snapshots.get('/workloads');
        const shared = snapshots.get('/shared');
        if (!workload || !shared) throw new Error('missing rollback snapshots');
        return preAliasResolveWorkloadSecrets(path, [name], workload, shared);
      };

      manager.setReadStatus(503);
      await withCiPolicy(refresher => refresher.refreshAll());
      const current = await withCiPolicy(refresher => buildBundle(refresher, 'o11y'));
      expect(current).toMatchObject({
        status: 'built',
        bundle: {
          stale: true,
          secrets: {
            [name]: keepLastGood
              ? { value: retained.value, aliasTarget: canonical.name }
              : { value: canonical.value, sharedTarget: canonical.name },
          },
        },
      });
      const unsafe = await readPinnedValue();
      if (keepLastGood) {
        expect(unsafe).toEqual({ secrets: {}, missing: [name] });
      } else {
        // The pinned resolver cannot represent this block. Rollback is not safe yet.
        expect(unsafe.secrets[name]?.value).toBe(fallback.value);
      }

      const restored = secret(path, name, 'restored-plain-fixture', { version: 3 });
      manager.setFolderSecrets('/workloads', [restored]);
      manager.setReadStatus(200);
      await withCiPolicy(refresher => refresher.refreshAll());
      manager.setReadStatus(503);

      expect((await readPinnedValue()).secrets[name]?.value).toBe(restored.value);
      const replica = await o11yBundle();
      expect(replica.secrets[name]?.value).toBe(restored.value);
      expect(replica.missing).not.toContain(name);
    }
  );

  it('rolls back the canonical rows and paired sidecars together when a refresh commit fails', async () => {
    const manager = installManager({ secrets: CI_MANAGER });
    await withCiPolicy(refresher => refresher.refreshAll());
    const snapshot = () =>
      runInDurableObject(getRefresherStub(env, config), (_instance, state) => ({
        rows: state.storage.sql.exec('SELECT * FROM manager_folder ORDER BY folder').toArray(),
        sidecars: Object.fromEntries(
          state.storage.kv.list({ prefix: 'manager-folder-sidecar-v1:' })
        ),
      }));
    const before = await snapshot();
    expect(before.rows).toHaveLength(4);
    expect(Object.keys(before.sidecars)).toHaveLength(4);
    manager.setFolderSecrets('/shared', [secret('/shared', 'CANONICAL', 'next-fixture')]);
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
      state.storage.sql
        .exec(`CREATE TRIGGER interrupt_snapshot BEFORE UPDATE OF ci_failed_at ON refresher_state
        BEGIN SELECT RAISE(ABORT, 'snapshot commit interrupted'); END`);
    });
    try {
      await expect(withCiPolicy(refresher => refresher.refreshAll())).rejects.toThrow(
        'snapshot commit interrupted'
      );
      expect(await snapshot()).toEqual(before);
    } finally {
      await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER interrupt_snapshot');
      });
    }
  });

  it('uses the canonical id and version and rotates both dependent bundles on 304', async () => {
    const alias = 'O11Y_CF_AE_API_TOKEN';
    const ref = '${development.shared.CANONICAL}';
    const canonical = secret('/shared', 'CANONICAL', 'first-fixture', {
      version: 6,
      id: 'canonical-id',
    });
    const manager = installManager({
      secrets: [
        canonical,
        secret('/workloads/o11y', alias, ref, { version: 3, id: 'alias-id' }),
        secret('/ci/ci-release', 'CI_RELEASE_KEY', ref),
        secret('/workloads/o11y', 'O11Y_KILO_GATEWAY_CLIENT_SECRET', 'own-fixture'),
        secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'shared-fixture'),
      ],
    });
    const built = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await buildBundle(refresher, 'o11y');
    });
    if (built.status !== 'built') throw new Error('expected a built workload bundle');
    expect(built.bundle.secrets[alias]).toEqual({
      value: canonical.value,
      version: 6,
      id: 'canonical-id',
      sharedTarget: 'CANONICAL',
      source: 'own',
    });
    expect(built.bundle.missing).not.toContain(alias);
    expect(built.bundle.generation).toBeGreaterThan(0);
    const first = await policyBundle(ciPolicies, 'o11y');
    if (first.status !== 'ok') throw new Error('expected a delivered alias');
    const firstCiEtag = (await ciBundleRow()).etag;
    const delivery = await runInDurableObject(
      getBundleStub(env, config, 'o11y'),
      (_instance, state) => {
        const row = state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq DESC LIMIT 1')
          .one();
        return AuditEventSchema.parse(JSON.parse(row.event));
      }
    );
    const { secrets, sources } = delivery.data.attributes;
    if (!Array.isArray(secrets) || !Array.isArray(sources)) {
      throw new Error('expected delivery versions and sources');
    }
    expect(Object.fromEntries(secrets.map((entry, i) => [entry, sources[i]]))).toEqual({
      [`${alias}:6`]: 'ref:/shared/CANONICAL',
      'O11Y_KILO_GATEWAY_CLIENT_SECRET:1': 'own',
      'O11Y_SLACK_WEBHOOK_TICKET:1': 'shared',
    });
    expect(JSON.stringify(delivery)).not.toMatch(
      /first-fixture|own-fixture|shared-fixture|canonical-id/
    );

    manager.setFolderSecrets('/shared', [
      { ...canonical, value: 'second-fixture', version: 7 },
      secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'shared-fixture'),
    ]);
    const ci = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await buildBundle(refresher, 'ci-release');
    });

    expect(
      manager.reads
        .slice(3)
        .filter(read => read.notModified)
        .map(read => read.folder)
        .sort()
    ).toEqual(['/ci', '/workloads']);
    const next = await policyBundle(ciPolicies, 'o11y');
    if (next.status !== 'ok') throw new Error('expected a rotated delivery');
    expect(next.etag).not.toBe(first.etag);
    expect(next.secrets[alias]).toEqual({ value: 'second-fixture', version: 7 });
    expect((await ciBundleRow()).etag).not.toBe(firstCiEtag);
    if (ci.status !== 'built') throw new Error('expected a built CI bundle');
    expect(ci.bundle.secrets.CI_RELEASE_KEY).toEqual({
      value: 'second-fixture',
      version: 7,
      id: 'canonical-id',
      sharedTarget: 'CANONICAL',
      source: 'own',
    });
    expect(ci.bundle.missing).not.toContain('CI_RELEASE_KEY');
  });

  it('reports duplicate memberships and reference mappings without including any values', async () => {
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
    const value = 'synthetic-equal-value';
    const rows = [
      secret('/shared', 'CANONICAL', value),
      secret('/workloads/o11y/nested', 'DUPLICATE', value),
      secret('/ci/ci-release', 'CI_RELEASE_KEY', value),
      secret('/ci/ci-release/nested', 'OTHER_DUPLICATE', 'synthetic-other-value'),
      secret('/shared/nested', 'OTHER_DUPLICATE', 'synthetic-other-value'),
      secret('/ci/minting', 'MINT_ROOT', value),
      secret('/ci/minting/nested', 'MINT_CHILD', value),
      secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', '${development.shared.CANONICAL}'),
      secret('/ci/ci-release', 'CI_ALIAS', '${development.shared.CANONICAL}'),
      secret('/workloads/o11y', 'EMPTY_A', ''),
      secret('/shared', 'EMPTY_B', ''),
    ];
    const manager = installManager({ secrets: rows });
    const reports = async () =>
      (await refresherEvents())
        .map(row => AuditEventSchema.parse(JSON.parse(row)))
        .filter(event => event.type === 'ai.kilo.sts.manager.duplicate_values');

    await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      await refresher.refreshAll();
      manager.setSecrets(
        rows.map(row => (row.value === value ? { ...row, value: 'synthetic-joint-rotation' } : row))
      );
      await refresher.refreshAll();
    });

    const initial = await reports();
    expect(initial.map(event => event.data.attributes)).toEqual([
      {
        count: 2,
        environment: 'development',
        duplicateGroups: [
          '1:/ci/ci-release/CI_RELEASE_KEY',
          '1:/shared/CANONICAL',
          '1:/workloads/o11y/nested/DUPLICATE',
          '2:/ci/ci-release/nested/OTHER_DUPLICATE',
          '2:/shared/nested/OTHER_DUPLICATE',
        ],
        duplicateGroupsTruncated: false,
        resolvedReferences: [
          '/ci/ci-release/CI_ALIAS -> /shared/CANONICAL',
          '/workloads/o11y/O11Y_CF_AE_API_TOKEN -> /shared/CANONICAL',
        ],
        resolvedReferencesTruncated: false,
      },
    ]);
    // Every complete refresh (including the all-304 second refresh) still logs the duplicate
    // count for the 15-minute Axiom alert, reusing the cached count without rescanning.
    expect(logs.mock.calls.filter(call => call[0] === 'sts: manager duplicate values')).toEqual([
      ['sts: manager duplicate values', { environment: 'development', count: 2 }],
      ['sts: manager duplicate values', { environment: 'development', count: 2 }],
      ['sts: manager duplicate values', { environment: 'development', count: 2 }],
    ]);
    expect(JSON.stringify(initial)).not.toMatch(/synthetic-|MINT_|EMPTY_/);
  });

  it('reports changed membership even at the same count and excludes refused rows’ last-good values', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'synthetic-duplicate');
    const canonical = secret('/shared', 'CANONICAL', first.value);
    const manager = installManager({ secrets: [first, canonical] });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    const refused = { ...first, value: '${MISSING}', version: 2 };
    manager.setFolderSecrets('/workloads', [
      refused,
      secret('/workloads/o11y/nested', 'DUPLICATE', first.value),
    ]);
    await refresher.refreshAll();
    manager.setFolderSecrets('/workloads', [refused]);
    await refresher.refreshAll();
    await refresher.refreshAll();

    const reports = (await refresherEvents())
      .map(row => AuditEventSchema.parse(JSON.parse(row)))
      .filter(event => event.type === 'ai.kilo.sts.manager.duplicate_values');
    expect(reports.map(event => event.data.attributes.count)).toEqual([1, 1, 0]);
    expect(reports.map(event => event.data.attributes.duplicateGroups)).toEqual([
      ['1:/shared/CANONICAL', '1:/workloads/o11y/O11Y_CF_AE_API_TOKEN'],
      ['1:/shared/CANONICAL', '1:/workloads/o11y/nested/DUPLICATE'],
      [],
    ]);
    expect((await o11yBundle()).secrets[first.name]).toEqual({ value: first.value, version: 1 });
  });

  it('touches unchanged CI bundles instead of rebuilding them on every refresh', async () => {
    installManager({ secrets: CI_MANAGER });
    const counts = { put: 0, touch: 0 };
    await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
      const namespace = new Proxy(env.STS_BUNDLE_DO, {
        get(target, property) {
          if (property !== 'getByName') return Reflect.get(target, property);
          return (name: string) => {
            const stub = target.getByName(name);
            if (name !== 'development:ci-release') return stub;
            return new Proxy(stub, {
              get(inner, method) {
                if (method === 'putBundleV2') {
                  return async (bundle: VersionedWorkloadBundle) => {
                    counts.put += 1;
                    return await inner.putBundleV2(bundle);
                  };
                }
                if (method === 'touchBundleV2') {
                  return async (input: Parameters<(typeof inner)['touchBundleV2']>[0]) => {
                    counts.touch += 1;
                    return await inner.touchBundleV2(input);
                  };
                }
                return Reflect.get(inner, method);
              },
            });
          };
        },
      });
      class CiPolicyRefresherDO extends RefresherDO {
        static override readonly policies = ciPolicies;
      }
      const refresher = new CiPolicyRefresherDO(state, { ...env, STS_BUNDLE_DO: namespace });
      await refresher.refreshAll();
      expect(counts).toEqual({ put: 1, touch: 0 });
      await refresher.refreshAll();
      expect(counts).toEqual({ put: 1, touch: 1 });
    });
  });

  it('keeps refreshing /workloads and /shared while /ci reads fail, and marks CI bundles stale', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: CI_MANAGER });
    await withCiPolicy(refresher => refresher.refreshAll());
    expect(manager.reads.map(read => read.folder).sort()).toEqual(['/ci', '/shared', '/workloads']);
    const firstCopy = await ciBundleRow();
    expect(firstCopy.stale).toBe(0);

    manager.setFolderStatus('/ci', 403);
    manager.setSecrets(
      CI_MANAGER.map(entry =>
        entry.name === 'O11Y_CF_AE_API_TOKEN' && entry.path === '/workloads/o11y'
          ? secret(entry.path, entry.name, 'rotated-token', { version: 2 })
          : entry
      )
    );
    await withCiPolicy(refresher => refresher.refreshAll());

    expect((await refresherState()).failures).toBe(0);
    const o11y = await o11yBundle();
    expect(o11y.stale).toBe(false);
    expect(o11y.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'rotated-token', version: 2 });
    expect(await ciBundleRow()).toEqual({ ...firstCopy, stale: 1 });
    expect(warn).toHaveBeenCalledWith(
      'sts: /ci read failed; CI bundles keep their last copy, marked stale',
      expect.objectContaining({ environment: 'development' })
    );
  });

  it('preserves a coherent CI snapshot from before upgrade for pushes and cold fills during outage', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const canonical = secret('/shared', 'CANONICAL', 'first-ci-fixture', { version: 3 });
    const manager = installManager({
      secrets: [
        canonical,
        secret('/ci/ci-release', 'CI_RELEASE_KEY', '${development.shared.CANONICAL}'),
      ],
    });
    await withCiPolicy(refresher => refresher.refreshAll());
    const sidecars = () =>
      runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
        Object.fromEntries(state.storage.kv.list({ prefix: 'manager-folder-sidecar-v1:' }))
      );
    const originalSidecars = await sidecars();
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM manager_folder WHERE folder = 'ci-shared'");
    });
    manager.setFolderStatus('/ci', 403);
    manager.setFolderSecrets('/shared', [{ ...canonical, value: 'next-ci-fixture', version: 4 }]);
    await withCiPolicy(refresher => refresher.refreshAll());
    const pairedSidecars = await sidecars();
    expect(Object.keys(pairedSidecars).sort()).toEqual(Object.keys(originalSidecars).sort());
    expect(pairedSidecars['manager-folder-sidecar-v1:ci-shared']).toEqual(
      originalSidecars['manager-folder-sidecar-v1:/shared']
    );
    expect(pairedSidecars['manager-folder-sidecar-v1:/shared']).not.toEqual(
      pairedSidecars['manager-folder-sidecar-v1:ci-shared']
    );
    expect(pairedSidecars['manager-folder-sidecar-v1:/ci']).toEqual(
      originalSidecars['manager-folder-sidecar-v1:/ci']
    );

    const pushed = await policyBundle(ciPolicies, 'ci-release');
    if (pushed.status !== 'ok') throw new Error('expected a stale CI delivery');
    expect(pushed.stale).toBe(true);
    expect(pushed.secrets).toEqual({
      CI_RELEASE_KEY: { value: 'first-ci-fixture', version: 3 },
      CANONICAL: { value: 'first-ci-fixture', version: 3 },
    });
    await resetBundleObject(getBundleStub(env, config, 'ci-release'));
    const cold = await withCiPolicy(refresher => buildBundle(refresher, 'ci-release'));
    if (cold.status !== 'built') throw new Error('expected a CI fill from the saved generation');
    expect(cold.bundle.stale).toBe(true);
    expect(cold.bundle.secrets.CANONICAL).toMatchObject(pushed.secrets.CANONICAL);
    expect(cold.bundle.secrets.CI_RELEASE_KEY).toMatchObject(pushed.secrets.CI_RELEASE_KEY);

    manager.setFolderStatus('/ci', 200);
    await withCiPolicy(refresher => refresher.refreshAll());
    const recovered = await policyBundle(ciPolicies, 'ci-release');
    if (recovered.status !== 'ok') throw new Error('expected a recovered CI delivery');
    expect(recovered.stale).toBe(false);
    expect(recovered.secrets).toEqual({
      CI_RELEASE_KEY: { value: 'next-ci-fixture', version: 4 },
      CANONICAL: { value: 'next-ci-fixture', version: 4 },
    });
  });

  it('fills other bundles when /ci has never been read, and leaves CI bundles unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: CI_MANAGER });
    manager.setFolderStatus('/ci', 403);
    const ci = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await buildBundle(refresher, 'ci-release');
    });

    expect(ci).toEqual({ status: 'unavailable' });
    expect((await refresherState()).failures).toBe(0);
    const o11y = await o11yBundle();
    expect(o11y.stale).toBe(false);
    expect(o11y.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');

    // The next refresh reads /ci again; a fill after it uses that copy.
    manager.setFolderStatus('/ci', 200);
    const filled = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await buildBundle(refresher, 'ci-release');
    });
    if (filled.status !== 'built') throw new Error(`expected a built bundle, got ${filled.status}`);
    expect(filled.bundle.stale).toBe(false);
    expect(filled.bundle.secrets.CI_RELEASE_KEY?.value).toBe('ci-key');
  });

  it('makes one manager read for repeated CI fills while /ci is refused, and retries after a refresh interval', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: CI_MANAGER });
    manager.setFolderStatus('/ci', 403);

    const fills = await withCiPolicy(async refresher => {
      const results: VersionedFillResult[] = [];
      for (let request = 0; request < 5; request += 1) {
        results.push(await buildBundle(refresher, 'ci-release'));
      }
      return results;
    });
    expect(fills).toEqual(Array.from({ length: 5 }, () => ({ status: 'unavailable' })));
    // One read round: /workloads, /shared and /ci once each.
    expect(manager.reads.map(read => read.folder).sort()).toEqual(['/ci', '/shared', '/workloads']);

    // Once the last /ci failure is a refresh interval old, a fill may try again.
    await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE refresher_state SET ci_failed_at = ?',
        Date.now() - 4 * 60 * 1000 - 1
      );
    });
    await withCiPolicy(refresher => buildBundle(refresher, 'ci-release'));
    expect(manager.reads.filter(read => read.folder === '/ci')).toHaveLength(2);
  });

  it('fills a CI bundle stale from the stored /ci copy after a failed /ci read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: CI_MANAGER });
    await withCiPolicy(refresher => refresher.refreshAll());
    manager.setFolderStatus('/ci', 403);
    const filled = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await buildBundle(refresher, 'ci-release');
    });
    if (filled.status !== 'built') throw new Error(`expected a built bundle, got ${filled.status}`);
    expect(filled.bundle.stale).toBe(true);
    expect(filled.bundle.secrets.CI_RELEASE_KEY?.value).toBe('ci-key');
  });
});

describe('manager webhooks', () => {
  it('merges verified webhook refresh requests into one refresh 30 seconds after the first', async () => {
    installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();

    await refresher.requestWebhookRefresh();
    const opened = await refresherState();
    if (opened.webhook_refresh_at === null || opened.last_refresh_at === null) {
      throw new Error('expected an open merge window');
    }
    expect(opened.webhook_refresh_at).toBeGreaterThanOrEqual(opened.last_refresh_at + 30_000);
    expect(opened.webhook_refresh_at).toBeLessThan(opened.next_refresh_at);

    await refresher.requestWebhookRefresh();
    expect((await refresherState()).webhook_refresh_at).toBe(opened.webhook_refresh_at);

    const alarm = await runInDurableObject(refresher, (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).not.toBeNull();
    expect(alarm).toBeLessThanOrEqual(opened.webhook_refresh_at);
  });

  it('does not shorten a running backoff', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    manager.setReadStatus(500);
    await refresher.refreshAll();

    await refresher.requestWebhookRefresh();
    expect((await refresherState()).webhook_refresh_at).toBeNull();
  });

  it('clears a queued webhook refresh when a read fails, so it cannot bypass the backoff', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: MANAGER });
    const start = Date.now();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(start);
      const refresher = getRefresherStub(env, config);
      await refresher.refreshAll();

      await refresher.requestWebhookRefresh();
      expect((await refresherState()).webhook_refresh_at).not.toBeNull();

      // A fill past the snapshot's freshness reads the manager, which now fails: the queued window
      // comes before the backoff that failure sets, so it must not survive it.
      manager.setReadStatus(500);
      vi.setSystemTime(start + SNAPSHOT_FILL_MAX_AGE_MS + 1);
      await buildBundle(refresher, 'o11y');

      const failed = await refresherState();
      expect(failed.failures).toBe(1);
      expect(failed.webhook_refresh_at).toBeNull();
      expect(failed.next_refresh_at).toBeGreaterThan(Date.now());

      // The alarm the queued window armed fires inside the backoff: it must not refresh, so the
      // failure count stays at one instead of collecting a second from the same outage.
      vi.setSystemTime(start + 31_000);
      await runDurableObjectAlarm(refresher);
      expect((await refresherState()).failures).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands out one stable webhook secret', async () => {
    const refresher = getRefresherStub(env, config);
    const first = await refresher.webhookSecret();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await refresher.webhookSecret()).toBe(first);
  });
});

describe('policy audit stream', () => {
  it('writes one policy-change event naming the workloads, and none when nothing changed', async () => {
    const refresher = getRefresherStub(env, config);
    await refresher.ensureStarted();
    await refresher.ensureStarted();

    const rows = await refresherEvents();
    expect(rows).toHaveLength(1);
    const event = JSON.parse(rows[0]);
    expect(event.type).toBe('ai.kilo.sts.policy.changed');
    // Every active policy the refresher applies: a workload that activates its own policy file
    // changes this list without a change here.
    const policies = RefresherDO.policies;
    const active = policies.snapshot(config.environment).map(entry => entry.workload);
    expect(active.length).toBeGreaterThan(0);
    const added: string[] = event.data.attributes.addedWorkloads;
    expect([...added].sort()).toEqual([...active].sort());
    expect(event.data.attributes.removedWorkloads).toEqual([]);
  });

  it('records one durable policy event when concurrent callers start the refresher', async () => {
    const refresher = getRefresherStub(env, config);
    await runInDurableObject(refresher, async instance => {
      await Promise.all([instance.ensureStarted(), instance.ensureStarted()]);
    });
    expect(await refresherEvents()).toHaveLength(1);
  });

  it('audits alias adds, retargets and removals across deployments without changing the legacy snapshot', async () => {
    const legacySnapshot = z.array(
      z.strictObject({
        workload: z.string(),
        environments: z.array(z.string()),
        identity: z.string(),
        secrets: z.array(z.string()),
        audiences: z.array(z.string()).default([]),
        scopes: z.array(z.string()).default([]),
        dynamic: z.array(z.string()).optional(),
      })
    );
    const plain = loadPolicies({ 'o11y.yaml': o11yAliasPolicy() });
    const before = loadPolicies({ 'o11y.yaml': o11yAliasPolicy('CANONICAL') });
    const after = loadPolicies({ 'o11y.yaml': o11yAliasPolicy('OTHER') });
    installManager({ secrets: [] });
    await withPolicy(plain, refresher => refresher.refreshAll());
    await withPolicy(before, refresher => refresher.refreshAll());
    await withPolicy(after, refresher => refresher.refreshAll());

    const persisted = await runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ hash: string; snapshot: string }>('SELECT hash, snapshot FROM policy_state')
        .one()
    );
    expect(legacySnapshot.parse(JSON.parse(persisted.snapshot))).toEqual([
      { ...before.snapshot('development')[0], audiences: [], scopes: [] },
    ]);
    expect(persisted.hash).toBe(await after.hash('development'));
    expect(persisted.hash).not.toBe(await before.hash('development'));
    await withPolicy(plain, refresher => refresher.refreshAll());
    const events = (await refresherEvents())
      .map(row => AuditEventSchema.parse(JSON.parse(row)))
      .filter(event => event.type === 'ai.kilo.sts.policy.changed');
    const canonical = 'development:o11y:O11Y_CF_AE_API_TOKEN->CANONICAL';
    const other = 'development:o11y:O11Y_CF_AE_API_TOKEN->OTHER';
    expect(events.map(event => event.data.attributes)).toMatchObject([
      { addedAliases: [], removedAliases: [], aliasBaselineUnknown: true },
      { addedAliases: [canonical], removedAliases: [], aliasBaselineUnknown: false },
      { addedAliases: [other], removedAliases: [canonical], aliasBaselineUnknown: false },
      { addedAliases: [], removedAliases: [other], aliasBaselineUnknown: false },
    ]);
  });

  it.each(['missing', 'mismatched'] as const)(
    'rebuilds a %s alias baseline without inferring removals',
    async scenario => {
      const approved = loadPolicies({ 'o11y.yaml': o11yAliasPolicy('CANONICAL') });
      const plain = loadPolicies({ 'o11y.yaml': o11yAliasPolicy() });
      const alias = 'development:o11y:O11Y_CF_AE_API_TOKEN->CANONICAL';
      installManager({ secrets: [] });
      await withPolicy(approved, refresher => refresher.refreshAll());
      await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
        if (scenario === 'missing') {
          state.storage.kv.delete('policy-aliases-v1');
        } else {
          state.storage.sql.exec('UPDATE policy_state SET hash = ?', 'older-worker-hash');
        }
      });
      await withPolicy(approved, refresher => refresher.refreshAll());
      await withPolicy(plain, refresher => refresher.refreshAll());

      const events = (await refresherEvents())
        .map(row => AuditEventSchema.parse(JSON.parse(row)))
        .filter(event => event.type === 'ai.kilo.sts.policy.changed');
      expect(events.slice(1).map(event => event.data.attributes)).toMatchObject([
        { addedAliases: [alias], removedAliases: [], aliasBaselineUnknown: true },
        { addedAliases: [], removedAliases: [alias], aliasBaselineUnknown: false },
      ]);
    }
  );

  it('paginates both historical workload index prefixes past the default KV page cap', async () => {
    const refresher = getRefresherStub(env, config);
    const fillPrefix = 'manager-fill:';
    const knownPrefix = 'manager-known-workload:';
    const shared = Array.from(
      { length: 1000 },
      (_, index) => `w-${String(index).padStart(4, '0')}`
    );
    const keys = [
      ...shared.map(name => `${fillPrefix}${name}`),
      ...shared.map(name => `${knownPrefix}${name}`),
      `${fillPrefix}w-1000-fill-only`,
      `${knownPrefix}w-1000-known-only`,
    ];
    const existing: Array<[string, string | number]> = [];
    const listCalls: Array<{ prefix?: string; limit?: number; startAfter?: string }> = [];
    let restoreKvList: (() => void) | undefined;
    try {
      await runInDurableObject(refresher, (_instance, state) => {
        for (const prefix of [fillPrefix, knownPrefix]) {
          let startAfter: string | undefined;
          for (;;) {
            const page = [
              ...state.storage.kv.list<string | number>({
                prefix,
                limit: 1000,
                ...(startAfter === undefined ? {} : { startAfter }),
              }),
            ];
            for (const [key, value] of page) {
              existing.push([key, value]);
              state.storage.kv.delete(key);
            }
            if (page.length < 1000) break;
            startAfter = page[page.length - 1]?.[0];
          }
        }
        for (const key of keys) state.storage.kv.put(key, true);
      });
      await runInDurableObject(refresher, (_instance, state) => {
        const bound = state.storage.kv.list.bind(state.storage.kv);
        const storage = state.storage.kv as { list: typeof bound };
        // Mirror Cloudflare's 1000-entry default page cap when `limit` is omitted.
        storage.list = ((options?: { prefix?: string; limit?: number; startAfter?: string }) => {
          listCalls.push({
            prefix: options?.prefix,
            limit: options?.limit,
            startAfter: options?.startAfter,
          });
          return bound({ ...options, limit: Math.min(options?.limit ?? 1000, 1000) });
        }) as typeof bound;
        restoreKvList = () => {
          storage.list = bound;
        };
      });
      const result = await runInDurableObject(refresher, instance => instance.knownWorkloads());
      for (const prefix of [fillPrefix, knownPrefix]) {
        const calls = listCalls.filter(call => call.prefix === prefix);
        expect(calls).toEqual([
          { prefix, limit: 1000, startAfter: undefined },
          { prefix, limit: 1000, startAfter: `${prefix}w-0999` },
        ]);
      }
      const expected = [...shared, 'w-1000-fill-only', 'w-1000-known-only'].sort();
      expect(result.workloads.slice().sort()).toEqual(expected);
      expect(new Set(result.workloads).size).toBe(1002);
      expect(result.indexedSinceMs).toEqual(expect.any(Number));
    } finally {
      await runInDurableObject(refresher, (_instance, state) => {
        restoreKvList?.();
        for (const key of keys) state.storage.kv.delete(key);
        for (const [key, value] of existing) state.storage.kv.put(key, value);
      });
    }
  });

  it('relays the refresher stream and advances its own watermark', async () => {
    const manager = installManager({ secrets: MANAGER });
    manager.setLoginStatus(500);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refresher = getRefresherStub(env, config);
    await refresher.ensureStarted();
    await runInDurableObject(refresher, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(refresher)).toBe(true);

    await runInDurableObject(refresher, (_instance, state) => {
      const watermark = state.storage.sql
        .exec<{ relayed_seq: number }>('SELECT relayed_seq FROM audit_watermark')
        .one().relayed_seq;
      expect(watermark).toBe(1);
    });
  });
});
