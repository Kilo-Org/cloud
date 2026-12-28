import { db } from '@kilocode/web-shared/lib/drizzle';
import type { ReadReplicaInventory } from '@kilocode/web-shared/lib/read-replicas';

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
  replicaWalMetrics,
  REPLICA_LAG_ALERT_SECONDS,
  samplePrimaryWal,
  samplePrimaryWalCounters,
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
    stats_visible: true,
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
    replica_sampled_at: '2026-07-30 09:39:06.1+00',
    replay_position_bytes: '100',
    receive_position_bytes: '100',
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
        replay_delay_seconds: 0,
      })
    ).toBe('not_in_recovery');
  });

  it('flags lag beyond the alert threshold', () => {
    expect(
      classifyReplicaRow({
        in_recovery: true,
        replay_delay_seconds: REPLICA_LAG_ALERT_SECONDS + 1,
      })
    ).toBe('lagging');
  });

  it('treats a caught-up replica as ok', () => {
    expect(
      classifyReplicaRow({
        in_recovery: true,
        replay_delay_seconds: 0.2,
      })
    ).toBe('ok');
  });
});

describe('replica WAL telemetry', () => {
  const replica = okProbe('us-west');
  const before = {
    sampled_at: '2026-07-30 09:39:06+00',
    flush_position_bytes: '100',
    server_version_num: 150008,
  };
  const after = {
    sampled_at: '2026-07-30 09:39:07+00',
    flush_position_bytes: '120',
    server_version_num: 150008,
  };

  it('keeps transport and total backlog distinct above the safe integer range', () => {
    const metrics = replicaWalMetrics(
      {
        ...replica,
        receive_position_bytes: '9007199254740993',
        replay_position_bytes: '9007199254740983',
      },
      { ...before, flush_position_bytes: '9007199254740995' },
      { ...after, flush_position_bytes: '9007199254741000' }
    );
    expect(metrics).toMatchObject({
      transport_lag_bytes_min: '2',
      transport_lag_bytes_max: '7',
      total_lag_bytes_min: '12',
      total_lag_bytes_max: '17',
    });
  });

  it('allows the receiver to pass the first sample without reporting negative lag', () => {
    expect(
      replicaWalMetrics({ ...replica, receive_position_bytes: '115' }, before, after)
    ).toMatchObject({
      transport_lag_bytes_min: '0',
      transport_lag_bytes_max: '5',
      total_lag_bytes_min: '0',
      total_lag_bytes_max: '20',
    });
  });

  it('distinguishes a missing receive position from zero replay lag', () => {
    expect(
      replicaWalMetrics({ ...replica, receive_position_bytes: null }, before, before)
    ).toMatchObject({
      transport_lag_bytes_min: null,
      transport_lag_bytes_max: null,
      total_lag_bytes_min: '0',
      total_lag_bytes_max: '0',
    });
  });

  it.each(['after', 'counters'] as const)(
    'reports a failed %s sample by phase and SQLSTATE without exposing the query or driver error',
    async phase => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockExecute.mockRejectedValueOnce(
          new Error('Failed query', {
            cause: Object.assign(new Error('driver details'), { code: '55000' }),
          })
        );
        const sample =
          phase === 'counters' ? samplePrimaryWalCounters(150008) : samplePrimaryWal(phase);
        await expect(sample).resolves.toBeNull();
        expect(warn).toHaveBeenCalledWith(
          JSON.stringify({
            type: 'db_replication_primary_sample_failed',
            phase,
            sqlstate: '55000',
          })
        );
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('drops bounds if the primary regresses, a sample fails, or the target is not a standby', () => {
    for (const metrics of [
      replicaWalMetrics(replica, after, before),
      replicaWalMetrics(replica, null, after),
      replicaWalMetrics(replica, before, null),
      replicaWalMetrics({ ...replica, in_recovery: false }, before, after),
    ]) {
      expect(metrics).toMatchObject({
        transport_lag_bytes_min: null,
        transport_lag_bytes_max: null,
        total_lag_bytes_min: null,
        total_lag_bytes_max: null,
      });
    }
  });
});

describe('isReplicationSlotMonitored', () => {
  it('temporarily ignores Snowflake slots only', () => {
    expect(isReplicationSlotMonitored('snowflake_backend_slot')).toBe(false);
    expect(isReplicationSlotMonitored('snowflake_connector_gfqyzuertw')).toBe(false);
    expect(isReplicationSlotMonitored('openflow_replication_slot')).toBe(false);
    expect(isReplicationSlotMonitored('openflow_replication_slot_other')).toBe(true);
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
        replica_sampled_at: null,
        replay_position_bytes: null,
        receive_position_bytes: null,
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

  it('keeps Snowflake and Openflow slot telemetry without failing health while disabled', async () => {
    const slots = ['snowflake_backend_slot', 'openflow_replication_slot'].map(slot_name =>
      slotRow({ slot_name, active: false, wal_status: 'lost' })
    );
    mockPrimary([walSenderRow()], slots);

    const report = await collectReplicationHealth({
      inventory: inventoryOf(['us-west']),
      probe: async target => okProbe(target.name),
    });

    expect(report.healthy).toBe(true);
    expect(report.slots).toEqual(slots.map(slot => ({ ...slot, at_risk: true })));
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
