import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import o11yPolicy from '../../policy/o11y.yaml';
import type { BundleDO } from '../../src/dos/BundleDO';
import { backoffDelayMs, RefresherDO } from '../../src/dos/RefresherDO';
import { getBundleStub, getRefresherStub, getSignerStub } from '../../src/dos/stubs';
import { loadPolicies } from '../../src/policy/load';
import {
  WorkloadBundleSchema,
  type FillResult,
  type VersionedWorkloadBundle,
  type WorkloadBundle,
} from '../../src/types';
import { installManager, secret, stubOfflineNetwork, type MockSecret } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env } from './test-env';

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
  const result = await getBundleStub(env, config, 'o11y').getBundle('o11y', 'staging', {});
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result;
}

let fillId = 0;
function buildBundle(refresher: Pick<RefresherDO, 'buildBundleV2'>, workload: string) {
  return refresher.buildBundleV2({ workload, fillId: ++fillId });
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
        subject: 'sts:staging:refresher',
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
    expect(manager.reads).toHaveLength(6);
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
  it('reads /workloads, /shared and /ci recursively with references and imports off', async () => {
    const manager = installManager({ secrets: MANAGER });
    await getRefresherStub(env, config).refreshAll();

    // Staging serves GitHub policies, so the refresher reads /ci as well.
    expect(manager.reads.map(read => read.folder).sort()).toEqual(['/ci', '/shared', '/workloads']);
    for (const read of manager.reads) {
      expect(read.url.searchParams.get('projectId')).toBe('test-project-id');
      expect(read.url.searchParams.get('environment')).toBe('staging');
      expect(read.url.searchParams.get('recursive')).toBe('true');
      expect(read.url.searchParams.get('expandSecretReferences')).toBe('false');
      expect(read.url.searchParams.get('includeImports')).toBe('false');
      expect(read.authorization).toBe(['Bearer', 'manager-access-token'].join(' '));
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
      O11Y_KILO_GATEWAY_CLIENT_SECRET: { value: 'gateway-secret', version: 1 },
      O11Y_SLACK_WEBHOOK_PAGE: { value: 'https://hooks.example/o11y-page', version: 1 },
      O11Y_SLACK_WEBHOOK_TICKET: { value: 'https://hooks.example/ticket', version: 1 },
    });
    expect(o11y.missing).toEqual(['O11Y_CF_CONTAINERS_API_TOKEN']);

    const auditRelay = await getBundleStub(env, config, 'audit-relay').getBundle(
      'audit-relay',
      'staging',
      {}
    );
    if (auditRelay.status !== 'ok') throw new Error('expected ok');
    expect(auditRelay.secrets).toEqual({
      AUDIT_RELAY_AXIOM_TOKEN: { value: 'axiom-token', version: 1 },
      AUDIT_RELAY_SLACK_WEBHOOK_PAGE: { value: 'https://hooks.example/audit', version: 1 },
    });
  });

  it('revalidates each folder with its ETag and builds from the stored copy on 304', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();
    await refresher.refreshAll();

    const revalidations = manager.reads.slice(3);
    expect(revalidations.map(read => read.ifNoneMatch).sort()).toEqual([
      '"ci-1"',
      '"shared-1"',
      '"workloads-1"',
    ]);
    const built = await buildBundle(refresher, 'o11y');
    if (built.status !== 'built') throw new Error('expected a built bundle');
    expect(built.bundle.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');
    expect(built.bundle.stale).toBe(false);
  });

  it('accepts old string fill callers and returns the legacy bundle shape', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    const result = await refresher.buildBundle('o11y');
    if (result.status !== 'built') throw new Error(`expected built, got ${result.status}`);
    expect(WorkloadBundleSchema.parse(result.bundle)).toMatchObject({
      workload: 'o11y',
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
    });
    expect(result.bundle).not.toHaveProperty('generation');
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads).toHaveLength(3);
  });

  it('does not replay manager work for a claimed fill after an interrupted commit and reset', async () => {
    const manager = installManager({ secrets: MANAGER });
    const refresher = getRefresherStub(env, config);
    await runInDurableObject(refresher, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER interrupt_snapshot BEFORE INSERT ON manager_folder
        WHEN NEW.folder = '/shared' BEGIN SELECT RAISE(ABORT, 'snapshot interrupted'); END`);
    });
    const request = { workload: 'o11y', fillId: ++fillId };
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
    expect(await restarted.buildBundleV2(request)).toEqual({ status: 'unavailable' });
    expect(manager.loginBodies).toHaveLength(1);
    expect(manager.reads).toHaveLength(3);

    expect(await buildBundle(restarted, 'o11y')).toMatchObject({ status: 'built' });
    expect(manager.reads).toHaveLength(6);
  });

  it.each(['newer push', 'rollback'] as const)(
    'preserves a committed replica after a lost v2 push reply (%s)',
    async afterLostReply => {
      const manager = installManager({ secrets: MANAGER });
      const attempts: Array<{
        stub: DurableObjectStub<BundleDO>;
        bundle: VersionedWorkloadBundle;
      }> = [];
      const legacy = vi.fn();
      await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
        const namespace = new Proxy(env.STS_BUNDLE_DO, {
          get(target, property) {
            if (property !== 'getByName') return Reflect.get(target, property);
            return (name: string) => {
              const stub = target.getByName(name);
              if (name !== 'staging:o11y') return stub;
              return new Proxy(stub, {
                get(target, property) {
                  if (property === 'putBundle') return legacy;
                  if (property !== 'putBundleV2') return Reflect.get(target, property);
                  return async (bundle: VersionedWorkloadBundle) => {
                    attempts.push({ stub, bundle });
                    const attempt = attempts.length;
                    if (attempt === 2) {
                      if (afterLostReply === 'rollback') {
                        throw new TypeError(
                          'The RPC receiver does not implement the method "putBundleV2".'
                        );
                      }
                      manager.setSecrets([
                        ...MANAGER.filter(entry => entry.name !== 'O11Y_CF_AE_API_TOKEN'),
                        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'rotated', {
                          version: 2,
                        }),
                      ]);
                      await refresher.refreshAll();
                    }
                    const result = await target.putBundleV2(bundle);
                    if (attempt === 1) {
                      expect(result.status).toBe('stored');
                      (result as Partial<Disposable>)[Symbol.dispose]?.();
                      throw Object.assign(new Error('replica reply lost'), { retryable: true });
                    }
                    if (attempt === 2) expect(result.status).toBe('superseded');
                    if (attempt === 3) expect(result.status).toBe('stored');
                    return result;
                  };
                },
              });
            };
          },
        });
        const refresher = new RefresherDO(state, { ...env, STS_BUNDLE_DO: namespace });
        await refresher.refreshAll();
      });

      expect(legacy).not.toHaveBeenCalled();
      expect(attempts).toHaveLength(afterLostReply === 'rollback' ? 2 : 3);
      expect(attempts[0]?.stub).not.toBe(attempts[1]?.stub);
      expect(attempts[1]?.bundle).toEqual(attempts[0]?.bundle);
      if (afterLostReply === 'newer push') {
        expect(attempts[2]?.bundle.generation).toBeGreaterThan(attempts[1]?.bundle.generation ?? 0);
        expect((await o11yBundle()).secrets.O11Y_CF_AE_API_TOKEN).toEqual({
          value: 'rotated',
          version: 2,
        });
      } else {
        expect((await o11yBundle()).secrets.O11Y_CF_AE_API_TOKEN).toEqual({
          value: 'ae-token',
          version: 1,
        });
      }
    }
  );

  it.each(['accepted', 'lost reply'] as const)(
    'sends one generation-less push to an old replica (%s)',
    async outcome => {
      installManager({ secrets: MANAGER });
      const legacyCalls: WorkloadBundle[] = [];
      const versioned = vi.fn();
      await runInDurableObject(getRefresherStub(env, config), async (_instance, state) => {
        const namespace = new Proxy(env.STS_BUNDLE_DO, {
          get(target, property) {
            if (property !== 'getByName') return Reflect.get(target, property);
            return (name: string) => {
              const stub = target.getByName(name);
              if (name !== 'staging:o11y') return stub;
              return new Proxy(stub, {
                get(stub, method) {
                  if (method === 'bundleProtocolVersion') {
                    return async () => {
                      throw new TypeError(
                        'The RPC receiver does not implement the method "bundleProtocolVersion".'
                      );
                    };
                  }
                  if (method === 'putBundleV2') return versioned;
                  if (method !== 'putBundle') return Reflect.get(stub, method);
                  return async (bundle: WorkloadBundle) => {
                    legacyCalls.push(bundle);
                    const result = await stub.putBundle(WorkloadBundleSchema.parse(bundle));
                    if (outcome === 'accepted') return result;
                    expect(result.status).toBe('stored');
                    (result as Partial<Disposable>)[Symbol.dispose]?.();
                    throw Object.assign(new Error('legacy push reply lost'), { retryable: true });
                  };
                },
              });
            };
          },
        });
        await new RefresherDO(state, { ...env, STS_BUNDLE_DO: namespace }).refreshAll();
      });

      expect(versioned).not.toHaveBeenCalled();
      expect(legacyCalls).toHaveLength(1);
      expect(legacyCalls[0]).not.toHaveProperty('generation');
      const stored = await runInDurableObject(
        getBundleStub(env, config, 'o11y'),
        (_instance, state) => state.storage.sql.exec('SELECT workload FROM bundle').toArray()
      );
      expect(stored).toEqual([{ workload: 'o11y' }]);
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
      if (entry.name === 'O11Y_KILO_GATEWAY_CLIENT_SECRET') {
        return { ...entry, value: 'gateway-secret-2', version: 2 };
      }
      return entry;
    });
    manager.setSecrets(changed);
    await refresher.refreshAll();
    manager.setSecrets([...changed]);
    await refresher.refreshAll();

    const o11y = await o11yBundle();
    expect(o11y.secrets.O11Y_CF_AE_API_TOKEN).toEqual({ value: 'ae-token', version: 1 });
    expect(o11y.secrets.O11Y_KILO_GATEWAY_CLIENT_SECRET).toEqual({
      value: 'gateway-secret-2',
      version: 2,
    });

    const refusals = (await refresherEvents()).filter(event =>
      event.includes('ai.kilo.sts.manager.reference_refused')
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
          .exec<{ folder: string; etag: string }>(
            'SELECT folder, etag FROM manager_folder ORDER BY folder'
          )
          .toArray(),
        generation: state.storage.kv.get<number>('manager-generation'),
        refusals: state.storage.sql
          .exec<{ path: string; secret: string }>(`SELECT
          json_extract(event, '$.data.attributes.path') AS path,
          json_extract(event, '$.data.attributes.secret') AS secret
          FROM audit_event WHERE json_extract(event, '$.type') = 'ai.kilo.sts.manager.reference_refused'
          ORDER BY path`)
          .toArray(),
      }));
    const before = await snapshot();
    const changed = MANAGER.map(entry => {
      const refused =
        (entry.path === '/workloads/o11y' && entry.name === 'O11Y_CF_AE_API_TOKEN') ||
        (entry.path === '/shared' && entry.name === 'O11Y_SLACK_WEBHOOK_TICKET');
      return refused ? { ...entry, value: '${shared.OTHER_TOKEN}', version: 2 } : entry;
    });
    manager.setSecrets(changed);
    await runInDurableObject(refresher, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER interrupt_second_refusal BEFORE INSERT ON audit_event
        WHEN json_extract(NEW.event, '$.type') = 'ai.kilo.sts.manager.reference_refused'
          AND json_extract(NEW.event, '$.data.attributes.path') = '/shared'
        BEGIN SELECT RAISE(ABORT, 'second refusal interrupted'); END`);
    });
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
    expect(committed.folders).toEqual([
      { folder: '/ci', etag: '"ci-2"' },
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
    'o11y.yaml': o11yPolicy,
    'ci-release.yaml': `
workload: ci-release
environments: [staging]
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
  });
  const CI_MANAGER: MockSecret[] = [
    ...MANAGER,
    secret('/ci/ci-release', 'CI_RELEASE_KEY', 'ci-key'),
  ];

  /** The refresher with a GitHub policy in force, so its reads include `/ci`. */
  class CiRefresherDO extends RefresherDO {
    static override readonly policies = ciPolicies;
  }

  /** Runs on a `CiRefresherDO` over the refresher's own storage. */
  function withCiPolicy<R>(run: (refresher: RefresherDO) => Promise<R>): Promise<R> {
    return runInDurableObject(getRefresherStub(env, config), async (_instance, state) =>
      run(new CiRefresherDO(state, env))
    );
  }

  function ciBundleRow(): Promise<{ stale: number; fetched_at: string }> {
    return runInDurableObject(getBundleStub(env, config, 'ci-release'), (_instance, state) =>
      state.storage.sql
        .exec<{ stale: number; fetched_at: string }>('SELECT stale, fetched_at FROM bundle')
        .one()
    );
  }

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
    expect(await ciBundleRow()).toEqual({ stale: 1, fetched_at: firstCopy.fetched_at });
    expect(warn).toHaveBeenCalledWith(
      'sts: /ci read failed; CI bundles keep their last copy, marked stale',
      expect.objectContaining({ environment: 'staging' })
    );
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
      const results: FillResult[] = [];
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
    // Every active policy the refresher applies, and no registration: a workload that activates
    // its own policy file changes this list without a change here.
    const policies = RefresherDO.policies;
    const active = policies.snapshot(config.environment).map(entry => entry.workload);
    expect(active.length).toBeGreaterThan(0);
    const added: string[] = event.data.attributes.addedWorkloads;
    expect([...added].sort()).toEqual([...active].sort());
    expect(added.filter(workload => policies.registered().includes(workload))).toEqual([]);
    expect(event.data.attributes.removedWorkloads).toEqual([]);
  });

  it('records one durable policy event when concurrent callers start the refresher', async () => {
    const refresher = getRefresherStub(env, config);
    await runInDurableObject(refresher, async instance => {
      await Promise.all([instance.ensureStarted(), instance.ensureStarted()]);
    });
    expect(await refresherEvents()).toHaveLength(1);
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
