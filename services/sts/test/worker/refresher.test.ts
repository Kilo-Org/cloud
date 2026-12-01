import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import o11yPolicy from '../../policy/o11y.yaml';
import { backoffDelayMs, RefresherDO } from '../../src/dos/RefresherDO';
import { getBundleStub, getRefresherStub, getSignerStub } from '../../src/dos/stubs';
import { loadPolicies } from '../../src/policy/load';
import type { FillResult } from '../../src/types';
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
    const built = await refresher.buildBundle('o11y');
    if (built.status !== 'built') throw new Error('expected a built bundle');
    expect(built.bundle.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');
    expect(built.bundle.stale).toBe(false);
  });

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

  it.each([
    ['another environment', '${production.shared.CANONICAL}'],
    ['another workload', '${staging.workloads.audit-relay.CANONICAL}'],
    ['a shared subfolder', '${staging.shared.nested.CANONICAL}'],
    ['a minting folder', '${staging.ci.minting.CANONICAL}'],
    ['a name found only under minting', '${staging.shared.MINT_ONLY}'],
    ['a local name', '${CANONICAL}'],
    ['an invalid secret name', '${staging.shared.canonical}'],
    ['a missing target', '${staging.shared.ABSENT}'],
    ['an embedded interpolation', 'prefix-${staging.shared.CANONICAL}'],
    ['a trailing suffix', '${staging.shared.CANONICAL}-suffix'],
    ['a trailing newline', '${staging.shared.CANONICAL}\n'],
    ['a second reference', '${staging.shared.CANONICAL}${staging.shared.CANONICAL}'],
  ])(
    'refuses %s without falling through to the shared secret of the same name',
    async (_label, value) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const name = 'O11Y_CF_AE_API_TOKEN';
      installManager({
        secrets: [
          secret('/workloads/o11y', name, value),
          secret('/shared', name, 'must-not-fall-through'),
          secret('/shared', 'CANONICAL', 'canonical-fixture'),
          secret('/shared/nested', 'CANONICAL', 'nested-fixture'),
          secret('/ci/minting', 'CANONICAL', 'minting-fixture'),
          secret('/ci/minting/nested', 'MINT_ONLY', 'minting-only-fixture'),
        ],
      });
      await getRefresherStub(env, config).refreshAll();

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
      '${staging.shared.O11Y_SLACK_WEBHOOK_TICKET}'
    );
    const canonical = secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'ticket-fixture');
    const other = secret('/shared', 'OTHER', 'other-fixture');
    const manager = installManager({ secrets: [canonical, other] });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();

    manager.setSecrets([
      alias,
      { ...canonical, value: '${staging.shared.OTHER}', version: 2 },
      { ...other, name: 'O11Y_SLACK_WEBHOOK_PAGE', version: 2 },
      other,
    ]);
    await refresher.refreshAll();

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
    const alias = secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', '${staging.shared.CANONICAL}');
    const other = secret('/shared', 'O11Y_SLACK_WEBHOOK_TICKET', 'ticket-fixture');
    const manager = installManager({ secrets: [canonical, alias, other] });
    const refresher = getRefresherStub(env, config);
    await refresher.refreshAll();

    manager.setFolderSecrets('/shared', [{ ...other, version: 2 }]);
    await refresher.refreshAll();
    await refresher.refreshAll();
    const lastGood = await o11yBundle();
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
    await refresher.refreshAll();
    expect((await o11yBundle()).secrets[alias.name]).toEqual({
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

  function ciBundleRow(): Promise<{ stale: number; fetched_at: string; etag: string }> {
    return runInDurableObject(getBundleStub(env, config, 'ci-release'), (_instance, state) =>
      state.storage.sql
        .exec<{ stale: number; fetched_at: string; etag: string }>(
          'SELECT stale, fetched_at, etag FROM bundle'
        )
        .one()
    );
  }

  it('uses the canonical id and version and rotates both dependent bundles on 304', async () => {
    const alias = 'O11Y_CF_AE_API_TOKEN';
    const ref = '${staging.shared.CANONICAL}';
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
      return await refresher.buildBundle('o11y');
    });
    if (built.status !== 'built') throw new Error('expected a built workload bundle');
    expect(built.bundle.secrets[alias]).toEqual({
      value: canonical.value,
      version: 6,
      id: 'canonical-id',
      sharedTarget: 'CANONICAL',
      source: 'own',
    });
    const first = await o11yBundle();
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
      return await refresher.buildBundle('ci-release');
    });

    expect(
      manager.reads
        .slice(3)
        .filter(read => read.notModified)
        .map(read => read.folder)
        .sort()
    ).toEqual(['/ci', '/workloads']);
    const next = await o11yBundle();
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
      secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', '${staging.shared.CANONICAL}'),
      secret('/ci/ci-release', 'CI_ALIAS', '${staging.shared.CANONICAL}'),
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
        environment: 'staging',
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
    expect(logs.mock.calls.filter(call => call[0] === 'sts: manager duplicate values')).toEqual([
      ['sts: manager duplicate values', { environment: 'staging', count: 2 }],
      ['sts: manager duplicate values', { environment: 'staging', count: 2 }],
      ['sts: manager duplicate values', { environment: 'staging', count: 2 }],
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
    const refused = { ...first, value: '${staging.shared.MISSING}', version: 2 };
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
      expect.objectContaining({ environment: 'staging' })
    );
  });

  it('fills other bundles when /ci has never been read, and leaves CI bundles unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: CI_MANAGER });
    manager.setFolderStatus('/ci', 403);
    const ci = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await refresher.buildBundle('ci-release');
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
      return await refresher.buildBundle('ci-release');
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
        results.push(await refresher.buildBundle('ci-release'));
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
    await withCiPolicy(refresher => refresher.buildBundle('ci-release'));
    expect(manager.reads.filter(read => read.folder === '/ci')).toHaveLength(2);
  });

  it('fills a CI bundle stale from the stored /ci copy after a failed /ci read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = installManager({ secrets: CI_MANAGER });
    await withCiPolicy(refresher => refresher.refreshAll());
    manager.setFolderStatus('/ci', 403);
    const filled = await withCiPolicy(async refresher => {
      await refresher.refreshAll();
      return await refresher.buildBundle('ci-release');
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
