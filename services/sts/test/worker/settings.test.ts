import {
  BundleEtagSchema,
  BundleSecretSchema,
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
  type BundleRequest,
} from '@kilocode/sts-contracts';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import auditRelayPolicy from '../../policy/audit-relay.yaml';
import o11yPolicy from '../../policy/o11y.yaml';
import { policyChangedEvent } from '../../src/audit/events';
import { resolveWorkloadSecrets, resolveWorkloadSettings } from '../../src/bundle/resolve';
import { BundleDO } from '../../src/dos/BundleDO';
import { RefresherDO } from '../../src/dos/RefresherDO';
import { getBundleStub, getRefresherStub } from '../../src/dos/stubs';
import { policyIndex } from '../../src/policy';
import { loadPolicies } from '../../src/policy/load';
import { installManager, secret, stubOfflineNetwork, type MockSecret } from './manager';
import { resetBundleObject, resetRefresherObject } from './reset';
import { config, env } from './test-env';

/**
 * Today's strict `ok` schema, copied from `@kilocode/sts-contracts` before settings existed: a client
 * that has not upgraded parses every answer with exactly this.
 */
const TodayOkBundleSchema = z.strictObject({
  status: z.literal('ok'),
  workload: WorkloadNameSchema,
  environment: StsEnvironmentSchema,
  etag: BundleEtagSchema,
  stale: z.boolean(),
  fetchedAt: z.iso.datetime(),
  secrets: z.record(SecretNameSchema, BundleSecretSchema),
  missing: z.array(SecretNameSchema),
});

const SETTINGS_PATH = '/workloads/o11y/settings';

/** The shipped o11y and audit-relay policies, with o11y listing its two receiver switches. */
const settingsPolicies = loadPolicies({
  'o11y.yaml': `${o11yPolicy}\nsettings:\n  - ADMIN_CREDENTIAL_ACCEPT\n  - API_METRICS_CREDENTIAL_ACCEPT\n`,
  'audit-relay.yaml': auditRelayPolicy,
});

class SettingsRefresherDO extends RefresherDO {
  static override readonly policies = settingsPolicies;
}

class SettingsBundleDO extends BundleDO {
  static override readonly policies = settingsPolicies;
}

const BASE: MockSecret[] = [
  secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'ae-token'),
  secret('/workloads/audit-relay', 'AUDIT_RELAY_AXIOM_TOKEN', 'axiom-token'),
  secret('/shared', 'AUDIT_RELAY_SLACK_WEBHOOK_PAGE', 'https://hooks.example/audit'),
];

beforeEach(async () => {
  stubOfflineNetwork();
  await resetRefresherObject(getRefresherStub(env, config));
  for (const workload of ['o11y', 'audit-relay']) {
    await resetBundleObject(getBundleStub(env, config, workload));
  }
});

afterEach(() => {
  stubOfflineNetwork();
  vi.restoreAllMocks();
});

function refresh(): Promise<void> {
  return runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
    new SettingsRefresherDO(state, env).refreshAll()
  );
}

function read(workload: 'o11y' | 'audit-relay', request: BundleRequest) {
  return runInDurableObject(getBundleStub(env, config, workload), (_instance, state) =>
    new SettingsBundleDO(state, env).getBundle(workload, 'development', request)
  );
}

async function readOk(workload: 'o11y' | 'audit-relay', request: BundleRequest) {
  const result = await read(workload, request);
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result;
}

type StoredEvent = {
  type: string;
  data: {
    actor: { kind: string; id: string };
    outcomeDetail?: string;
    attributes: Record<string, unknown>;
  };
};

function auditEvents(stub: DurableObjectStub): Promise<StoredEvent[]> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
      .map(row => JSON.parse(row.event))
  );
}

async function settingEvents(): Promise<StoredEvent[]> {
  return (await auditEvents(getRefresherStub(env, config))).filter(event =>
    event.type.startsWith('ai.kilo.sts.setting.')
  );
}

function bundleRow(): Promise<{ etag: string; settings: string | null; ciphertext: string }> {
  return runInDurableObject(getBundleStub(env, config, 'o11y'), (_instance, state) =>
    state.storage.sql
      .exec<{ etag: string; settings: string | null; ciphertext: string }>(
        'SELECT etag, settings, ciphertext FROM bundle'
      )
      .one()
  );
}

describe('settings delivery', () => {
  it('delivers listed settings only to a client that asks, and never as secrets', async () => {
    installManager({
      secrets: [
        ...BASE,
        secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-and-sts', { version: 2 }),
        secret(SETTINGS_PATH, 'API_METRICS_CREDENTIAL_ACCEPT', 'sts-only'),
        // A granted secret's name in the settings folder is neither a secret nor a setting.
        secret(SETTINGS_PATH, 'O11Y_SLACK_WEBHOOK_TICKET', 'not-a-secret'),
      ],
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await refresh();

    const asked = await readOk('o11y', { settings: true });
    expect(asked.settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { value: 'legacy-and-sts', version: 2 },
      API_METRICS_CREDENTIAL_ACCEPT: { value: 'sts-only', version: 1 },
    });
    expect(asked.secrets).toEqual({ O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } });
    expect(asked.missing).toContain('O11Y_SLACK_WEBHOOK_TICKET');

    // A client on today's strict schema: no opt-in, on a workload whose policy lists settings.
    const plain = await readOk('o11y', {});
    expect(plain).not.toHaveProperty('settings');
    expect(TodayOkBundleSchema.safeParse(plain).success).toBe(true);
    expect(plain.etag).toBe(asked.etag);

    // An opt-in on a workload whose policy lists no setting.
    const relay = await readOk('audit-relay', { settings: true });
    expect(relay).not.toHaveProperty('settings');
    expect(TodayOkBundleSchema.safeParse(relay).success).toBe(true);

    // The shipped policies list no setting (dormant): the same stored row serves no field.
    const shipped = await getBundleStub(env, config, 'o11y').getBundle('o11y', 'development', {
      settings: true,
    });
    expect(shipped).not.toHaveProperty('settings');
    expect(TodayOkBundleSchema.safeParse(shipped).success).toBe(true);
  });

  it('refuses a value outside the enum and a name the policy does not list, once per version', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = [
      ...BASE,
      secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'everything'),
      secret(SETTINGS_PATH, 'SECRETS_SOURCE', 'sts'),
      secret(SETTINGS_PATH, 'NOT_A_SETTING', 'on'),
    ];
    const manager = installManager({ secrets: refused });
    await refresh();
    await refresh();
    // A changed folder ETag with the same entries reports nothing again.
    manager.setSecrets([...refused]);
    await refresh();

    expect((await settingEvents()).map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        name: 'ADMIN_CREDENTIAL_ACCEPT',
        version: 1,
        reason: 'invalid_value',
      }),
      expect.objectContaining({ name: 'SECRETS_SOURCE', version: 1, reason: 'not_in_policy' }),
      expect.objectContaining({ name: 'NOT_A_SETTING', version: 1, reason: 'unknown_name' }),
    ]);

    manager.setSecrets(
      refused.map(entry =>
        entry.name === 'ADMIN_CREDENTIAL_ACCEPT'
          ? secret(SETTINGS_PATH, entry.name, 'still-wrong', { version: 2 })
          : entry
      )
    );
    await refresh();
    const events = await settingEvents();
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({
      type: 'ai.kilo.sts.setting.refused',
      data: {
        actor: { kind: 'system', id: 'sts:development' },
        outcomeDetail: 'invalid_value',
        attributes: { workload: 'o11y', name: 'ADMIN_CREDENTIAL_ACCEPT', version: 2 },
      },
    });
    // A refused value is never recorded.
    expect(JSON.stringify(events)).not.toMatch(/everything|still-wrong/);
    expect(error).toHaveBeenCalledWith('sts: manager setting refused', expect.anything());

    // The rest of the bundle is served; the policy lists settings, so the map is there, empty.
    const asked = await readOk('o11y', { settings: true });
    expect(asked.settings).toEqual({});
    expect(asked.secrets.O11Y_CF_AE_API_TOKEN?.value).toBe('ae-token');
  });

  it('emits setting.changed once per change, with old, new and version, and never per read', async () => {
    const manager = installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-only')],
    });
    await refresh();
    for (let reads = 0; reads < 3; reads += 1) await readOk('o11y', { settings: true });
    manager.setSecrets([...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-only')]);
    await refresh();
    expect(await settingEvents()).toEqual([
      expect.objectContaining({
        type: 'ai.kilo.sts.setting.changed',
        data: expect.objectContaining({
          actor: { kind: 'system', id: 'sts:development' },
          attributes: {
            environment: 'development',
            workload: 'o11y',
            name: 'ADMIN_CREDENTIAL_ACCEPT',
            old: 'absent',
            new: 'legacy-only',
            version: 1,
          },
        }),
      }),
    ]);

    manager.setSecrets([
      ...BASE,
      secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-and-sts', { version: 2 }),
    ]);
    await refresh();
    manager.setSecrets(BASE);
    await refresh();
    expect((await settingEvents()).slice(1).map(event => event.data.attributes)).toEqual([
      expect.objectContaining({ old: 'legacy-only', new: 'legacy-and-sts', version: 2 }),
      expect.objectContaining({ old: 'legacy-and-sts', new: 'absent', version: 2 }),
    ]);
    expect(await readOk('o11y', { settings: true })).toMatchObject({ settings: {} });
  });

  it('changes the ETag when only a setting changes, and a 304 writes no audit row', async () => {
    const manager = installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-only')],
    });
    await refresh();
    const first = await readOk('o11y', { settings: true });
    const bundleStub = getBundleStub(env, config, 'o11y');
    const delivered = await auditEvents(bundleStub);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.data.attributes.settings).toEqual(['ADMIN_CREDENTIAL_ACCEPT:1']);

    expect(await read('o11y', { ifNoneMatch: first.etag, settings: true })).toMatchObject({
      status: 'not_modified',
      etag: first.etag,
    });
    expect(await auditEvents(bundleStub)).toHaveLength(1);

    manager.setSecrets([
      ...BASE,
      secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only', { version: 2 }),
    ]);
    await refresh();
    const second = await read('o11y', { ifNoneMatch: first.etag, settings: true });
    if (second.status !== 'ok') throw new Error(`expected ok, got ${second.status}`);
    expect(second.etag).not.toBe(first.etag);
    expect(second.secrets).toEqual(first.secrets);
    expect(second.settings).toEqual({ ADMIN_CREDENTIAL_ACCEPT: { value: 'sts-only', version: 2 } });
  });

  it('stores settings in a plain column tied to the row ETag, beside the unchanged sealed row', async () => {
    installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-and-sts')],
    });
    await refresh();
    const row = await bundleRow();
    expect(JSON.parse(row.settings ?? 'null')).toEqual({
      etag: row.etag,
      values: {
        ADMIN_CREDENTIAL_ACCEPT: {
          value: 'legacy-and-sts',
          version: 1,
          id: `id:${SETTINGS_PATH}/ADMIN_CREDENTIAL_ACCEPT`,
        },
      },
    });
    expect(row.settings).not.toContain('ae-token');
    expect(row.ciphertext).not.toContain('legacy-and-sts');

    // A release before settings rewrites the row and leaves the column: its settings are not served.
    await runInDurableObject(getBundleStub(env, config, 'o11y'), (_instance, state) => {
      state.storage.sql.exec(`UPDATE bundle SET etag = '"rewritten-by-an-older-release"'`);
    });
    expect(await readOk('o11y', { settings: true })).toMatchObject({ settings: {} });
  });

  it('writes no settings column for a policy without settings (the shipped policies)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only')],
    });
    await getRefresherStub(env, config).refreshAll();
    expect((await bundleRow()).settings).toBeNull();
  });
});

describe('settings resolution', () => {
  const copy = {
    entries: [
      { path: '/workloads/o11y', name: 'O11Y_CF_AE_API_TOKEN', id: 'a', version: 1, value: 'v' },
      { path: SETTINGS_PATH, name: 'O11Y_SLACK_WEBHOOK_PAGE', id: 'b', version: 1, value: 'x' },
      {
        path: SETTINGS_PATH,
        name: 'ADMIN_CREDENTIAL_ACCEPT',
        id: 'c',
        version: 3,
        value: 'sts-only',
      },
      {
        path: SETTINGS_PATH,
        name: 'INTERNAL_CREDENTIAL_ACCEPT',
        id: 'd',
        version: 1,
        value: 'sts-only',
      },
    ],
    refused: [],
  };

  it('never turns a settings entry into a secret', () => {
    const { secrets, missing } = resolveWorkloadSecrets(
      '/workloads/o11y',
      ['O11Y_CF_AE_API_TOKEN', 'O11Y_SLACK_WEBHOOK_PAGE', 'ADMIN_CREDENTIAL_ACCEPT'],
      copy,
      { entries: [], refused: [] }
    );
    expect(Object.keys(secrets)).toEqual(['O11Y_CF_AE_API_TOKEN']);
    expect(missing).toEqual(['O11Y_SLACK_WEBHOOK_PAGE', 'ADMIN_CREDENTIAL_ACCEPT']);
  });

  it('drops a name the policy does not list', () => {
    expect(resolveWorkloadSettings('o11y', ['ADMIN_CREDENTIAL_ACCEPT'], copy)).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { value: 'sts-only', version: 3, id: 'c' },
    });
    expect(resolveWorkloadSettings('o11y', [], copy)).toEqual({});
  });
});

describe('policy settings', () => {
  const base = `workload: app-one
environments: [development, production]
identity:
  kind: worker-binding
secrets: [APP_ONE_SECRET]
`;
  const load = (source: string) => loadPolicies({ 'app-one.yaml': source });

  it('accepts registered names, top level and per environment, and merges them per environment', async () => {
    const index = load(
      `${base}settings: [ADMIN_CREDENTIAL_ACCEPT]\nenvironmentGrants:\n  development:\n    settings: [SECRETS_SOURCE]\n`
    );
    expect(index.get('development', 'app-one')?.settings).toEqual([
      'ADMIN_CREDENTIAL_ACCEPT',
      'SECRETS_SOURCE',
    ]);
    expect(index.get('production', 'app-one')?.settings).toEqual(['ADMIN_CREDENTIAL_ACCEPT']);
    expect(index.snapshot('production')[0]).toMatchObject({
      settings: ['ADMIN_CREDENTIAL_ACCEPT'],
    });
    expect(await index.workloadHash('production', 'app-one')).not.toBe(
      await load(base).workloadHash('production', 'app-one')
    );
  });

  it('keeps the snapshot and hashes of a policy without settings', async () => {
    const plain = load(base);
    const empty = load(`${base}settings: []\n`);
    expect(empty.snapshot('production')).toEqual(plain.snapshot('production'));
    expect(empty.snapshot('production')[0]).not.toHaveProperty('settings');
    expect(await empty.hash('production')).toBe(await plain.hash('production'));
    expect(await empty.workloadHash('production', 'app-one')).toBe(
      await plain.workloadHash('production', 'app-one')
    );
  });

  it('refuses at load a name outside the registry, a duplicate, and settings on a CI policy', () => {
    expect(() => load(`${base}settings: [NOT_A_SETTING]\n`)).toThrow(
      'does not match the policy schema'
    );
    expect(() => load(`${base}settings: [SECRETS_SOURCE, SECRETS_SOURCE]\n`)).toThrow(
      'settings contains a duplicate'
    );
    expect(() =>
      loadPolicies({
        'ci-release.yaml': `workload: ci-release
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
settings: [SECRETS_SOURCE]
`,
      })
    ).toThrow('settings are for /workloads bundles only');
  });

  it('forces a registration to list no setting', () => {
    const registration = 'workload: app-two\nregistered: true\nsecrets: []\n';
    expect(loadPolicies({ 'app-two.yaml': `${registration}settings: []\n` }).registered()).toEqual([
      'app-two',
    ]);
    expect(() =>
      loadPolicies({ 'app-two.yaml': `${registration}settings: [SECRETS_SOURCE]\n` })
    ).toThrow('does not match the registration schema');
  });

  it('reports added and removed settings in policy.changed', () => {
    const before = load(base).snapshot('production');
    const after = load(`${base}settings: [ADMIN_CREDENTIAL_ACCEPT]\n`).snapshot('production');
    const event = policyChangedEvent({
      environment: 'production',
      policyHash: 'new',
      previousPolicyHash: 'old',
      previous: before,
      current: after,
    });
    expect(event.data.attributes).toMatchObject({
      addedSettings: ['app-one:ADMIN_CREDENTIAL_ACCEPT'],
      removedSettings: [],
      settingsTruncated: false,
    });
  });

  it('lists no setting in any shipped policy (the release is dormant)', () => {
    for (const policy of policyIndex.all()) {
      expect({ workload: policy.workload, settings: policy.settings }).toEqual({
        workload: policy.workload,
        settings: [],
      });
      for (const grants of Object.values(policy.environmentGrants)) {
        expect(grants?.settings ?? []).toEqual([]);
      }
    }
  });
});
