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
import {
  acceptFolderRead,
  resolveWorkloadSecrets,
  resolveWorkloadSettings,
  servedSettings,
} from '../../src/bundle/resolve';
import { signSettingsColumn } from '../../src/bundle/settings-column';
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

class PreviousSettingsRefresherDO extends RefresherDO {
  static override readonly policies = loadPolicies({
    'o11y.yaml': `${o11yPolicy}\nsettings: [ADMIN_CREDENTIAL_ACCEPT]\n`,
    'audit-relay.yaml': auditRelayPolicy,
  });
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

function refresh(Refresher: typeof RefresherDO = SettingsRefresherDO): Promise<void> {
  return runInDurableObject(getRefresherStub(env, config), (_instance, state) =>
    new Refresher(state, env).refreshAll()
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

function editStoredSettings(
  edit: (values: Record<string, unknown>) => Record<string, unknown>,
  authenticate = true
): Promise<void> {
  return runInDurableObject(getBundleStub(env, config, 'o11y'), async (_instance, state) => {
    const row = state.storage.sql
      .exec<{ etag: string; settings: string }>('SELECT etag, settings FROM bundle')
      .one();
    const envelope: { payload: string; mac: string } = JSON.parse(row.settings);
    const values = edit(JSON.parse(envelope.payload));
    const key = await state.storage.get<{ etagKey: string }>('bundle-keys');
    if (key === undefined) throw new Error('missing fixture bundle keys');
    const column = authenticate
      ? await signSettingsColumn(key.etagKey, row.etag, values)
      : JSON.stringify({ payload: JSON.stringify(values), mac: envelope.mac });
    state.storage.sql.exec('UPDATE bundle SET settings = ?', column);
  });
}

function workloadsSnapshotEtag(): Promise<string | null> {
  return runInDurableObject(
    getRefresherStub(env, config),
    (_instance, state) =>
      state.storage.sql
        .exec<{ etag: string | null }>(
          `SELECT etag FROM manager_folder WHERE folder = '/workloads'`
        )
        .one().etag
  );
}

async function withPolicyAuditFailure(run: () => Promise<void>): Promise<void> {
  const stub = getRefresherStub(env, config);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`CREATE TRIGGER reject_policy_audit BEFORE INSERT ON audit_event
      WHEN json_extract(NEW.event, '$.type') = 'ai.kilo.sts.policy.changed'
      BEGIN SELECT RAISE(ABORT, 'fixture policy append failure'); END`);
  });
  try {
    await run();
  } finally {
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP TRIGGER reject_policy_audit');
    });
  }
}

describe('settings delivery', () => {
  it('rearms a lost refresher alarm when reading a warm bundle with settings', async () => {
    installManager({ secrets: BASE });
    await refresh();
    const stub = getRefresherStub(env, config);
    const alarm = () => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    expect(await alarm()).toBeNull();

    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'absent' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
    await vi.waitFor(async () => expect(await alarm()).not.toBeNull());
  });

  it('rearms a lost refresher alarm when an opted-in cold read fills from cache', async () => {
    const manager = installManager({ secrets: BASE });
    const stub = getRefresherStub(env, config);
    await stub.refreshAll();
    const reads = manager.reads.length;
    await resetBundleObject(getBundleStub(env, config, 'o11y'));
    await stub.ensureStarted('alarm-only');

    const alarm = () => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(await alarm()).not.toBeNull();
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    expect(await alarm()).toBeNull();

    expect(await readOk('o11y', { settings: true })).toMatchObject({
      stale: false,
      secrets: { O11Y_CF_AE_API_TOKEN: { value: 'ae-token', version: 1 } },
    });
    await vi.waitFor(async () => expect(await alarm()).not.toBeNull());
    expect(manager.reads).toHaveLength(reads);
    expect(
      (await auditEvents(stub)).filter(event => event.type === 'ai.kilo.sts.policy.changed')
    ).toHaveLength(1);
  });

  it('withholds settings and serves secrets when the warm grant lookup rejects', async () => {
    installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only')],
    });
    await refresh();
    const prior = await readOk('o11y', { settings: true });
    expect(prior.settings?.ADMIN_CREDENTIAL_ACCEPT).toMatchObject({
      state: 'delivered',
      value: 'sts-only',
    });
    const stub = getRefresherStub(env, config);
    const snapshot = await runInDurableObject(stub, (_instance, state) => {
      const { snapshot } = state.storage.sql
        .exec<{ snapshot: string }>('SELECT snapshot FROM policy_state WHERE id = 1')
        .one();
      state.storage.sql.exec('UPDATE policy_state SET snapshot = ? WHERE id = 1', '{');
      return snapshot;
    });
    try {
      // The raw JSON-column read fails on the truncated snapshot. Catch it inside the object: the
      // same throw handed to `expect(...).rejects` also surfaces as an unhandled rejection.
      const failure = await runInDurableObject(stub, async instance => {
        try {
          await instance.committedSettings('o11y');
          return null;
        } catch (error) {
          return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        }
      });
      expect(failure).toMatch(/^SyntaxError: .*JSON/);
      const result = await read('o11y', { settings: true, ifNoneMatch: prior.etag });
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
      expect(result.etag).not.toBe(prior.etag);
      expect(result.secrets).toEqual(prior.secrets);
      expect(result.settings).toEqual({
        ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
        API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      });
    } finally {
      await runInDurableObject(getRefresherStub(env, config), (_instance, state) => {
        state.storage.sql.exec('UPDATE policy_state SET snapshot = ? WHERE id = 1', snapshot);
      });
    }
  });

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
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'legacy-and-sts', version: 2 },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 1 },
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

    expect((await settingEvents()).map(event => [event.type, event.data.attributes])).toEqual([
      [
        'ai.kilo.sts.setting.refused',
        expect.objectContaining({
          name: 'ADMIN_CREDENTIAL_ACCEPT',
          version: 1,
          reason: 'invalid_value',
        }),
      ],
      // A listed setting that readers now refuse is an effective change, without its value.
      [
        'ai.kilo.sts.setting.changed',
        expect.objectContaining({ name: 'ADMIN_CREDENTIAL_ACCEPT', old: 'absent', new: 'refused' }),
      ],
      [
        'ai.kilo.sts.setting.refused',
        expect.objectContaining({ name: 'SECRETS_SOURCE', version: 1, reason: 'not_in_policy' }),
      ],
      [
        'ai.kilo.sts.setting.refused',
        expect.objectContaining({ name: 'unregistered', version: 1, reason: 'unknown_name' }),
      ],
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
    // A new refused version is refused once more; readers keep refusing, so nothing changed.
    expect(events).toHaveLength(5);
    expect(events[4]).toMatchObject({
      type: 'ai.kilo.sts.setting.refused',
      data: {
        actor: { kind: 'system', id: 'sts:development' },
        outcomeDetail: 'invalid_value',
        attributes: { workload: 'o11y', name: 'ADMIN_CREDENTIAL_ACCEPT', version: 2 },
      },
    });
    // A refused value is never recorded or logged.
    expect(JSON.stringify(events)).not.toMatch(/everything|still-wrong/);
    expect(error).toHaveBeenCalledWith('sts: manager setting refused', expect.anything());
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/everything|still-wrong/);

    // The rest of the bundle is served; the refused listed setting is withheld, not absent, so a
    // sender or receiver refuses instead of falling back.
    const asked = await readOk('o11y', { settings: true });
    expect(asked.settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
    expect(JSON.stringify([events, error.mock.calls])).not.toContain('NOT_A_SETTING');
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
    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'absent' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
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
    expect(second.settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 2 },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
  });

  it('stores settings in a plain column tied to the row ETag, beside the unchanged sealed row', async () => {
    installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-and-sts')],
    });
    await refresh();
    const row = await bundleRow();
    const envelope: { payload: string; mac: string } = JSON.parse(row.settings ?? 'null');
    expect(envelope.mac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(envelope.payload)).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: {
        state: 'delivered',
        value: 'legacy-and-sts',
        version: 1,
        id: `id:${SETTINGS_PATH}/ADMIN_CREDENTIAL_ACCEPT`,
      },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
    expect(row.settings).not.toContain('ae-token');
    expect(row.ciphertext).not.toContain('legacy-and-sts');

    const { etag } = await readOk('o11y', { settings: true });
    await editStoredSettings(() => ({ API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' } }), false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tampered = await read('o11y', { settings: true, ifNoneMatch: etag });
    if (tampered.status !== 'ok') throw new Error(`expected ok, got ${tampered.status}`);
    expect(tampered.settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
    });
    await refresh();
    expect((await bundleRow()).ciphertext).toBe(row.ciphertext);
    expect(await read('o11y', { settings: true, ifNoneMatch: tampered.etag })).toMatchObject({
      status: 'ok',
      etag,
      settings: {
        ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'legacy-and-sts', version: 1 },
        API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
      },
    });

    // A release before settings rewrites the row and leaves the column: those settings are not
    // confirmed for the row, so each listed one is withheld rather than reported absent.
    await runInDurableObject(getBundleStub(env, config, 'o11y'), (_instance, state) => {
      state.storage.sql.exec(`UPDATE bundle SET etag = '"rewritten-by-an-older-release"'`);
    });
    expect(await readOk('o11y', { settings: true })).toMatchObject({
      settings: {
        ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
        API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      },
    });
  });

  it('writes no settings column for a policy without settings (the shipped policies)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only')],
    });
    await getRefresherStub(env, config).refreshAll();
    expect((await bundleRow()).settings).toBeNull();
  });

  it('keeps known settings readable past an entry from a newer registry, and withholds a corrupt one', async () => {
    installManager({
      secrets: [
        ...BASE,
        secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only'),
        secret(SETTINGS_PATH, 'API_METRICS_CREDENTIAL_ACCEPT', 'legacy-and-sts'),
      ],
    });
    await refresh();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A newer build stored a setting this build does not know, under the same row ETag (rollback).
    await editStoredSettings(values => ({
      ...values,
      FUTURE_RECEIVER_ACCEPT: { state: 'delivered', value: 'next-mode', version: 1, id: 'f' },
    }));
    const before = await readOk('o11y', { settings: true });
    expect(before.settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 1 },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'legacy-and-sts', version: 1 },
    });
    expect(error).not.toHaveBeenCalled();

    // A known entry this build cannot accept is withheld, never reported absent.
    await editStoredSettings(values => ({
      ...values,
      API_METRICS_CREDENTIAL_ACCEPT: {
        state: 'delivered',
        value: 'everything',
        version: 1,
        id: 'x',
      },
    }));
    const after = await read('o11y', { settings: true, ifNoneMatch: before.etag });
    if (after.status !== 'ok') throw new Error(`expected ok, got ${after.status}`);
    expect(after.etag).not.toBe(before.etag);
    expect(after.settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 1 },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
    });
    await runInDurableObject(getBundleStub(env, config, 'o11y'), (_instance, state) => {
      state.storage.sql.exec('UPDATE bundle SET policy_hash = ?', 'newer-policy-hash');
    });
    expect((await readOk('o11y', { settings: true })).settings).toEqual(after.settings);
    expect(error).toHaveBeenCalledWith(
      'sts: stored bundle settings could not be read in full',
      expect.anything()
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('everything');

    // A column that does not parse withholds every listed setting.
    await runInDurableObject(getBundleStub(env, config, 'o11y'), (_instance, state) => {
      state.storage.sql.exec(`UPDATE bundle SET settings = '{not json'`);
    });
    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
    });
  });

  it('refuses a reference-shaped setting as a setting, never keeping the previous value', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const manager = installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-only')],
    });
    await refresh();
    manager.setSecrets([
      ...BASE,
      secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', '${shared.SOME_SETTING}', { version: 2 }),
    ]);
    await refresh();

    const events = await auditEvents(getRefresherStub(env, config));
    expect(events.some(event => event.type === 'ai.kilo.sts.manager.reference_refused')).toBe(
      false
    );
    expect(
      (await settingEvents()).slice(1).map(event => [event.type, event.data.attributes])
    ).toEqual([
      [
        'ai.kilo.sts.setting.refused',
        expect.objectContaining({
          name: 'ADMIN_CREDENTIAL_ACCEPT',
          version: 2,
          reason: 'invalid_value',
        }),
      ],
      [
        'ai.kilo.sts.setting.changed',
        expect.objectContaining({ old: 'legacy-only', new: 'refused', version: 2 }),
      ],
    ]);
    expect(JSON.stringify(events)).not.toContain('SOME_SETTING');
    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
  });

  it('treats a manager entry with a hidden value as unavailable, not absent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installManager({
      secrets: [
        ...BASE,
        { ...secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'legacy-only'), hidden: true },
      ],
    });
    await refresh();
    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });
  });

  it('stores the snapshot with its setting events, retries a failed append, and never duplicates', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const manager = installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only')],
    });
    await refresh();
    const before = await workloadsSnapshotEtag();

    manager.setSecrets([
      ...BASE,
      secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'bad-mode', { version: 2 }),
    ]);
    const stub = getRefresherStub(env, config);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER setting_append_fails BEFORE INSERT ON audit_event
        WHEN json_extract(NEW.event, '$.type') = 'ai.kilo.sts.setting.changed'
        BEGIN SELECT RAISE(ABORT, 'test audit write failure'); END`);
    });
    try {
      await refresh();
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER setting_append_fails');
      });
    }
    // The failed second audit insert rolls back the snapshot and the first audit insert.
    expect(await workloadsSnapshotEtag()).toBe(before);
    expect(await settingEvents()).toHaveLength(1);
    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 1 },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });

    // The next read (a fresh instance over the same storage) finds the change again and audits it.
    await refresh();
    const changed = (await settingEvents()).slice(1);
    expect(changed.map(event => [event.type, event.data.attributes])).toEqual([
      [
        'ai.kilo.sts.setting.refused',
        expect.objectContaining({ name: 'ADMIN_CREDENTIAL_ACCEPT', version: 2 }),
      ],
      [
        'ai.kilo.sts.setting.changed',
        expect.objectContaining({ old: 'sts-only', new: 'refused', version: 2 }),
      ],
    ]);
    expect(await workloadsSnapshotEtag()).not.toBe(before);
    expect((await readOk('o11y', { settings: true })).settings).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
    });

    // An unchanged folder (the manager answers 304) reports nothing again.
    await refresh();
    const workloadsReads = manager.reads.filter(entry => entry.folder === '/workloads');
    expect(workloadsReads.at(-1)?.ifNoneMatch).toBe(await workloadsSnapshotEtag());
    expect((await settingEvents()).slice(1)).toEqual(changed);
  });
});

describe('settings grant audit', () => {
  it('withholds a new grant until the policy audit commits without stopping secret rotation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stocked = [
      ...BASE,
      secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only'),
      secret(SETTINGS_PATH, 'API_METRICS_CREDENTIAL_ACCEPT', 'sts-only'),
    ];
    const manager = installManager({ secrets: stocked });
    await refresh(PreviousSettingsRefresherDO);
    const stub = getRefresherStub(env, config);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER reject_policy_audit BEFORE INSERT ON audit_event
        WHEN json_extract(NEW.event, '$.type') = 'ai.kilo.sts.policy.changed'
        BEGIN SELECT RAISE(ABORT, 'fixture policy append failure'); END`);
    });
    const withheld = {
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 1 },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
    };
    try {
      const fill = await runInDurableObject(stub, (_instance, state) =>
        new SettingsRefresherDO(state, env).buildBundle('o11y')
      );
      expect(fill).toMatchObject({ status: 'built', bundle: { settings: withheld } });

      manager.setSecrets(
        stocked.map(entry =>
          entry === BASE[0]
            ? secret(entry.path, entry.name, 'rotated-fixture-secret', { version: 2 })
            : entry
        )
      );
      await refresh();
      expect(await readOk('o11y', { settings: true })).toMatchObject({
        settings: withheld,
        secrets: { O11Y_CF_AE_API_TOKEN: { value: 'rotated-fixture-secret', version: 2 } },
      });

      manager.setFolderStatus('/workloads', 503);
      await refresh();
      expect(await readOk('o11y', { settings: true })).toMatchObject({
        stale: true,
        settings: withheld,
      });
      expect(
        (await auditEvents(stub)).filter(event => event.type === 'ai.kilo.sts.policy.changed')
      ).toHaveLength(1);
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER reject_policy_audit');
      });
    }

    manager.setFolderStatus('/workloads', 200);
    await refresh();
    const events = (await auditEvents(stub)).filter(
      event => event.type === 'ai.kilo.sts.policy.changed'
    );
    expect(events).toHaveLength(2);
    expect(events[1]?.data.attributes.addedSettings).toEqual([
      'o11y:API_METRICS_CREDENTIAL_ACCEPT',
    ]);
    expect(
      (await readOk('o11y', { settings: true })).settings?.API_METRICS_CREDENTIAL_ACCEPT
    ).toEqual({ state: 'delivered', value: 'sts-only', version: 1 });
  });

  it('does not inherit an audit grant from a policy served only in staging', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixtureEnv = { ...env, STS_ENVIRONMENT: 'production' };
    class StagingOnlyRefresher extends RefresherDO {
      static override readonly policies = loadPolicies({
        'o11y.yaml': `workload: o11y
environments: [staging]
identity: { kind: worker-binding }
secrets: [O11Y_CF_AE_API_TOKEN]
settings: [ADMIN_CREDENTIAL_ACCEPT, API_METRICS_CREDENTIAL_ACCEPT]
`,
      });
    }
    const stock = secret(SETTINGS_PATH, 'ADMIN_CREDENTIAL_ACCEPT', 'sts-only');
    const manager = installManager({ secrets: [...BASE, stock] });
    const stub = getRefresherStub(env, config);
    await runInDurableObject(stub, async (_instance, state) => {
      await new StagingOnlyRefresher(state, fixtureEnv).ensureStarted();
      await state.storage.deleteAlarm();
    });

    const fill = () =>
      runInDurableObject(stub, (_instance, state) =>
        new SettingsRefresherDO(state, fixtureEnv).buildBundle('o11y')
      );
    const settings = {
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      API_METRICS_CREDENTIAL_ACCEPT: { state: 'unavailable' },
    };
    await withPolicyAuditFailure(async () => {
      expect(await fill()).toMatchObject({ status: 'built', bundle: { settings } });
      manager.setSecrets([
        secret('/workloads/o11y', 'O11Y_CF_AE_API_TOKEN', 'rotated-fixture-secret', { version: 2 }),
        stock,
      ]);
      await runInDurableObject(stub, (_instance, state) =>
        new SettingsRefresherDO(state, fixtureEnv).refreshAll()
      );
      expect(await fill()).toMatchObject({
        status: 'built',
        bundle: {
          settings,
          secrets: { O11Y_CF_AE_API_TOKEN: { value: 'rotated-fixture-secret', version: 2 } },
        },
      });
    });

    expect(await fill()).toMatchObject({
      status: 'built',
      bundle: {
        settings: {
          ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 1 },
          API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
        },
      },
    });
    const audits = (await auditEvents(stub)).filter(
      event => event.type === 'ai.kilo.sts.policy.changed'
    );
    expect(audits.map(event => event.data.attributes.addedSettings)).toEqual([
      [],
      ['o11y:ADMIN_CREDENTIAL_ACCEPT', 'o11y:API_METRICS_CREDENTIAL_ACCEPT'],
    ]);
  });

  it('withholds a warm signed setting across a missed removal push and failed re-grant audit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installManager({
      secrets: [...BASE, secret(SETTINGS_PATH, 'API_METRICS_CREDENTIAL_ACCEPT', 'sts-only')],
    });
    await refresh();
    const before = await readOk('o11y', { settings: true });
    expect(before.settings?.API_METRICS_CREDENTIAL_ACCEPT).toMatchObject({ state: 'delivered' });
    const stub = getRefresherStub(env, config);
    const applyOnly = (Refresher: typeof RefresherDO) =>
      runInDurableObject(stub, async (_instance, state) => {
        await new Refresher(state, env).ensureStarted();
        await state.storage.deleteAlarm();
      });
    await applyOnly(PreviousSettingsRefresherDO);
    expect(await stub.committedSettings('o11y')).toMatchObject({
      settings: ['ADMIN_CREDENTIAL_ACCEPT'],
    });
    expect((await bundleRow()).etag).toBe(before.etag);

    let withheldEtag: string | undefined;
    await withPolicyAuditFailure(async () => {
      await applyOnly(SettingsRefresherDO);
      const withheld = await read('o11y', { settings: true, ifNoneMatch: before.etag });
      if (withheld.status !== 'ok') throw new Error(`expected ok, got ${withheld.status}`);
      expect(withheld.settings?.API_METRICS_CREDENTIAL_ACCEPT).toEqual({ state: 'unavailable' });
      expect(withheld.secrets).toEqual(before.secrets);
      withheldEtag = withheld.etag;
    });
    expect((await bundleRow()).etag).toBe(before.etag);
    await applyOnly(SettingsRefresherDO);
    expect(await read('o11y', { settings: true, ifNoneMatch: withheldEtag })).toMatchObject({
      status: 'ok',
      etag: before.etag,
      settings: before.settings,
    });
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

  it('drops a name the policy does not list and stores a refused value without it', () => {
    const refusedCopy = {
      entries: [
        ...copy.entries,
        { path: SETTINGS_PATH, name: 'SECRETS_SOURCE', id: 'e', version: 4, value: 'nope' },
      ],
      refused: [],
    };
    const listed = ['ADMIN_CREDENTIAL_ACCEPT', 'SECRETS_SOURCE'] as const;
    expect(resolveWorkloadSettings('o11y', listed, listed, refusedCopy)).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 3, id: 'c' },
      SECRETS_SOURCE: { state: 'refused', version: 4, id: 'e' },
    });
    expect(resolveWorkloadSettings('o11y', [], [], copy)).toEqual({});
  });

  it('keeps a reference-shaped settings value raw and still refuses a reference-shaped secret', () => {
    const { copy: accepted, newlyRefused } = acceptFolderRead(
      [
        {
          path: SETTINGS_PATH,
          name: 'ADMIN_CREDENTIAL_ACCEPT',
          id: 'c',
          version: 2,
          value: '${x}',
        },
        {
          path: '/workloads/o11y',
          name: 'O11Y_CF_AE_API_TOKEN',
          id: 'a',
          version: 2,
          value: '${y}',
        },
      ],
      null
    );
    expect(accepted.entries.map(entry => entry.name)).toEqual(['ADMIN_CREDENTIAL_ACCEPT']);
    expect(newlyRefused.map(entry => entry.name)).toEqual(['O11Y_CF_AE_API_TOKEN']);
  });

  it('serves each stored entry on its own: absent, delivered, or unavailable', () => {
    const values = {
      ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 2, id: 'c' },
      SECRETS_SOURCE: { state: 'refused', version: 1, id: 'e' },
      WEB_INTERNAL_AUTH: { state: 'absent' },
      NEWER_SETTING: { anything: true },
    };
    const listed = [
      'ADMIN_CREDENTIAL_ACCEPT',
      'SECRETS_SOURCE',
      'WEB_INTERNAL_AUTH',
      'USAGE_RECORD_AUTH',
    ] as const;
    expect(servedSettings(values, listed)).toEqual({
      served: {
        ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 2 },
        SECRETS_SOURCE: { state: 'unavailable' },
        WEB_INTERNAL_AUTH: { state: 'absent' },
        USAGE_RECORD_AUTH: { state: 'unavailable' },
      },
      corrupt: false,
    });
    expect(servedSettings(null, listed).served).toEqual({
      ADMIN_CREDENTIAL_ACCEPT: { state: 'unavailable' },
      SECRETS_SOURCE: { state: 'unavailable' },
      WEB_INTERNAL_AUTH: { state: 'unavailable' },
      USAGE_RECORD_AUTH: { state: 'unavailable' },
    });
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
