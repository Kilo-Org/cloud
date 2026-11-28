import { db } from '@kilocode/web-shared/lib/drizzle';
import type { ReadReplicaInventory } from '@kilocode/web-shared/lib/read-replicas';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: jest.fn(),
  },
}));

import {
  classifyReplicaRow,
  collectReplicationHealth,
  isReplicationSlotMonitored,
  PROBE_POOL_CONFIG,
  probeReplica,
  REPLICA_LAG_ALERT_SECONDS,
  type ReplicaHealth,
} from './replication-health';

const mockExecute = jest.mocked(db.execute);

function queryResult(rows: Record<string, unknown>[]) {
  return { command: 'SELECT', rowCount: rows.length, oid: 0, fields: [], rows };
}

function walSenderRow(overrides: Record<string, unknown> = {}) {
  return {
    application_name: 'main',
    client_addr: '18.153.166.51/32',
    state: 'streaming',
    sync_state: 'async',
    sent_lag_bytes: '0',
    flush_lag_bytes: '0',
    replay_lag_bytes: '0',
    write_lag_seconds: 0.002,
    flush_lag_seconds: 0.002,
    replay_lag_seconds: 0.002,
    ...overrides,
  };
}

function slotRow(overrides: Record<string, unknown> = {}) {
  return {
    slot_name: 'snowflake_backend_slot',
    slot_type: 'logical',
    active: true,
    wal_status: 'reserved',
    retained_wal_bytes: '1000',
    ...overrides,
  };
}

function okProbe(name: string): ReplicaHealth {
  return {
    name,
    status: 'ok',
    in_recovery: true,
    replay_lsn: '2008/2F522000',
    receive_lsn: '2008/2F522000',
    receive_replay_gap_bytes: '0',
    last_xact_replay_timestamp: '2026-07-30 09:39:06+00',
    replay_delay_seconds: 0.1,
    error: null,
  };
}

function inventoryOf(
  enabledNames: string[],
  { disabled = [], unknownDisabled = [] }: Partial<ReadReplicaInventory> = {}
): ReadReplicaInventory {
  return {
    enabled: enabledNames.map(name => ({
      name,
      side: name === 'us-west' ? 'us' : 'eu',
      url: `postgres://${name}`,
    })),
    disabled,
    unknownDisabled,
  };
}

// getWalSenders runs before getReplicationSlots, so the first db.execute call is
// the walsender query and the second is the slots query.
function mockPrimary(walSenders: Record<string, unknown>[], slots: Record<string, unknown>[]) {
  mockExecute
    .mockResolvedValueOnce(queryResult(walSenders))
    .mockResolvedValueOnce(queryResult(slots));
}

describe('probeReplica', () => {
  it('maps a malformed connection string to unreachable instead of throwing', async () => {
    const health = await probeReplica({ name: 'us-west', url: 'not-a-url' });

    expect(health).toMatchObject({ name: 'us-west', status: 'unreachable' });
    expect(health.error).toBeTruthy();
  });

  it('does not send statement_timeout, which Supabase Supavisor rejects at startup', () => {
    // Regression guard: statement_timeout travels in the Postgres startup packet
    // and the pooler refuses connections carrying it, so every probe failed.
    expect(PROBE_POOL_CONFIG).not.toHaveProperty('statement_timeout');
    expect(PROBE_POOL_CONFIG.query_timeout).toBe(5_000);
    expect(PROBE_POOL_CONFIG.connectionTimeoutMillis).toBe(5_000);
  });
});

describe('classifyReplicaRow', () => {
  it('flags a replica that is not in recovery', () => {
    expect(
      classifyReplicaRow({
        in_recovery: false,
        replay_lsn: null,
        receive_lsn: null,
        receive_replay_gap_bytes: null,
        last_xact_replay_timestamp: null,
        replay_delay_seconds: 0,
      })
    ).toBe('not_in_recovery');
  });

  it('flags lag beyond the alert threshold', () => {
    expect(
      classifyReplicaRow({
        in_recovery: true,
        replay_lsn: '1/1',
        receive_lsn: '1/1',
        receive_replay_gap_bytes: '0',
        last_xact_replay_timestamp: '2026-07-22 10:41:00+00',
        replay_delay_seconds: REPLICA_LAG_ALERT_SECONDS + 1,
      })
    ).toBe('lagging');
  });

  it('treats a caught-up replica as ok', () => {
    expect(
      classifyReplicaRow({
        in_recovery: true,
        replay_lsn: '1/1',
        receive_lsn: '1/1',
        receive_replay_gap_bytes: '0',
        last_xact_replay_timestamp: '2026-07-30 00:00:00+00',
        replay_delay_seconds: 0.2,
      })
    ).toBe('ok');
  });
});

describe('isReplicationSlotMonitored', () => {
  it('temporarily ignores Snowflake slots only', () => {
    expect(isReplicationSlotMonitored('snowflake_backend_slot')).toBe(false);
    expect(isReplicationSlotMonitored('snowflake_connector_gfqyzuertw')).toBe(false);
    expect(isReplicationSlotMonitored('other_logical_consumer')).toBe(true);
  });
});

describe('collectReplicationHealth', () => {
  const originalVercelEnv = process.env.VERCEL_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.env.VERCEL_ENV = originalVercelEnv;
  });

  it('reports an error when fewer than the expected replicas are configured in production', async () => {
    process.env.VERCEL_ENV = 'production';
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf([]),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(false);
    expect(report.errors).toEqual([expect.stringContaining('expected 3 read replicas but only 0')]);
  });

  it('does not flag a short inventory outside production', async () => {
    process.env.VERCEL_ENV = 'preview';
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf([]),
      probe: async target => okProbe(target.name),
    });

    expect(report.errors).toEqual([]);
    expect(report.healthy).toBe(true);
  });

  it('reads the replica URLs through the installed secret read when no inventory is given', async () => {
    process.env.VERCEL_ENV = 'production';
    mockPrimary([walSenderRow()], [slotRow()]);
    // An STS stand-in that reports the US replica URL missing.
    installServerSecretRead(async (name, optional) => {
      if (name === 'POSTGRES_REPLICA_US_URL' && optional) return '';
      return `postgres://${name.toLowerCase()}.example/db`;
    });
    const probed: string[] = [];

    try {
      const report = await collectReplicationHealth({
        probe: async target => {
          probed.push(target.name);
          return okProbe(target.name);
        },
      });

      expect(probed).toEqual(['eu-central-1', 'eu-central-2']);
      expect(report.errors).toEqual([
        expect.stringContaining('expected 3 read replicas but only 2'),
      ]);
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  it('accepts the full replica inventory in production', async () => {
    process.env.VERCEL_ENV = 'production';
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west', 'eu-central-1', 'eu-central-2']),
      probe: async target => okProbe(target.name),
    });

    expect(report.errors).toEqual([]);
    expect(report.healthy).toBe(true);
  });

  it('expects fewer replicas in production when some are explicitly disabled', async () => {
    process.env.VERCEL_ENV = 'production';
    mockPrimary([walSenderRow()], [slotRow()]);
    const probe = jest.fn(async (target: { name: string }) => okProbe(target.name));

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west', 'eu-central-1'], { disabled: ['eu-central-2'] }),
      probe,
    });

    expect(report.errors).toEqual([]);
    expect(report.healthy).toBe(true);
    expect(report.disabledReplicas).toEqual(['eu-central-2']);
    expect(probe.mock.calls.map(([target]) => target.name)).toEqual(['us-west', 'eu-central-1']);
  });

  it('reports an error when every replica is disabled in production', async () => {
    process.env.VERCEL_ENV = 'production';
    mockPrimary([walSenderRow()], [slotRow()]);
    const disabled = ['us-west', 'eu-central-1', 'eu-central-2'];
    const probe = jest.fn(async (target: { name: string }) => okProbe(target.name));

    const report = await collectReplicationHealth({
      inventory: inventoryOf([], { disabled }),
      probe,
    });

    expect(report.healthy).toBe(false);
    expect(report.errors).toEqual([
      'POSTGRES_REPLICAS_DISABLED disables all read replicas; enable at least one in production',
    ]);
    expect(report.disabledReplicas).toEqual(disabled);
    expect(probe).not.toHaveBeenCalled();
  });

  it('still flags a replica whose URL is missing but which is not disabled', async () => {
    process.env.VERCEL_ENV = 'production';
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west'], { disabled: ['eu-central-2'] }),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(false);
    expect(report.errors).toEqual([expect.stringContaining('expected 2 read replicas but only 1')]);
  });

  it('flags a disable request for an unknown replica name', async () => {
    process.env.VERCEL_ENV = 'preview';
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west'], { unknownDisabled: ['eu-central-3'] }),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(false);
    expect(report.errors).toEqual([
      'POSTGRES_REPLICAS_DISABLED names unknown replicas: eu-central-3',
    ]);
  });

  it('is healthy when replicas are caught up and slots are safe', async () => {
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.replicas).toEqual([expect.objectContaining({ name: 'us-west', status: 'ok' })]);
    expect(report.walSenders).toHaveLength(1);
    expect(report.slots[0].at_risk).toBe(false);
  });

  it('is unhealthy when a replica is unreachable', async () => {
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async target => ({
        name: target.name,
        status: 'unreachable',
        in_recovery: null,
        replay_lsn: null,
        receive_lsn: null,
        receive_replay_gap_bytes: null,
        last_xact_replay_timestamp: null,
        replay_delay_seconds: null,
        error: 'connection timeout',
      }),
    });

    expect(report.healthy).toBe(false);
    expect(report.replicas[0]).toMatchObject({
      status: 'unreachable',
      error: 'connection timeout',
    });
  });

  it('marks a lost slot as at risk and unhealthy', async () => {
    mockPrimary(
      [walSenderRow()],
      [
        slotRow(),
        slotRow({ slot_name: 'other_logical_consumer', active: false, wal_status: 'lost' }),
      ]
    );

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(false);
    const lost = report.slots.find(s => s.slot_name === 'other_logical_consumer');
    expect(lost?.at_risk).toBe(true);
  });

  it('keeps Snowflake slot telemetry without failing health while replication is disabled', async () => {
    mockPrimary(
      [walSenderRow()],
      [slotRow({ slot_name: 'snowflake_backend_slot', active: false, wal_status: 'lost' })]
    );

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(true);
    expect(report.slots).toEqual([
      expect.objectContaining({ slot_name: 'snowflake_backend_slot', at_risk: true }),
    ]);
  });

  it('isolates a throwing probe as an unreachable replica without blanking primary data', async () => {
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async () => {
        throw new Error('boom');
      },
    });

    expect(report.replicas).toEqual([
      expect.objectContaining({ name: 'us-west', status: 'unreachable', error: 'boom' }),
    ]);
    expect(report.walSenders).toHaveLength(1);
    expect(report.slots).toHaveLength(1);
    expect(report.healthy).toBe(false);
  });

  it('surfaces the underlying driver cause when a probe error wraps one', async () => {
    mockPrimary([walSenderRow()], [slotRow()]);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async () => {
        // Shape of a drizzle failure: generic wrapper message + real driver cause.
        throw Object.assign(new Error('Failed query: SELECT ...'), {
          cause: new Error('db error: connection terminated'),
        });
      },
    });

    expect(report.replicas[0]).toMatchObject({
      status: 'unreachable',
      error: 'db error: connection terminated',
    });
  });

  it('captures primary query failures without blanking the report', async () => {
    mockExecute
      .mockRejectedValueOnce(new Error('primary down'))
      .mockResolvedValueOnce(queryResult([slotRow()]));

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(false);
    expect(report.errors).toEqual([expect.stringContaining('pg_stat_replication: primary down')]);
    expect(report.slots).toHaveLength(1);
  });
});
