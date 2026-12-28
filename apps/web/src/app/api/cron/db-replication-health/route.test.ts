import { captureException } from '@sentry/nextjs';

import {
  collectReplicationHealth,
  samplePrimaryWal,
  samplePrimaryWalCounters,
  type ReplicationHealthReport,
} from '@/lib/replication-health';
import type * as ReplicationHealth from '@/lib/replication-health';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@/lib/replication-health', () => ({
  ...jest.requireActual<typeof ReplicationHealth>('@/lib/replication-health'),
  collectReplicationHealth: jest.fn(),
  samplePrimaryWal: jest.fn(),
  samplePrimaryWalCounters: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

// In-memory Redis mock preserving NX semantics and key expiry so cooldown claims are
// exercised without a live Upstash instance.
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let now = 1_000_000;
  let unavailable = false;
  const set = jest.fn(
    async (key: string, value: string, options?: { nx?: boolean; ex?: number }) => {
      if (unavailable) throw new Error('redis unavailable');
      const existing = store.get(key);
      if (options?.nx && existing && existing.expiresAt > now) return null;
      store.set(key, { value, expiresAt: now + (options?.ex ?? 0) * 1000 });
      return 'OK';
    }
  );
  return {
    getRedisClient: jest.fn(async () => ({ set })),
    __redisMock: {
      set,
      reset() {
        store.clear();
        now = 1_000_000;
        unavailable = false;
      },
      advance(ms: number) {
        now += ms;
      },
      setUnavailable(value: boolean) {
        unavailable = value;
      },
    },
  };
});

import { GET } from './route';

const mockCollect = jest.mocked(collectReplicationHealth);
const mockSample = jest.mocked(samplePrimaryWal);
const mockCounters = jest.mocked(samplePrimaryWalCounters);
const mockCaptureException = jest.mocked(captureException);

type RedisMock = {
  __redisMock: {
    set: jest.Mock;
    reset(): void;
    advance(ms: number): void;
    setUnavailable(value: boolean): void;
  };
};
const redisMock = jest.requireMock<RedisMock>('@kilocode/web-shared/lib/redis').__redisMock;

function report(overrides: Partial<ReplicationHealthReport> = {}): ReplicationHealthReport {
  return {
    healthy: true,
    timestamp: '2026-07-30T09:39:06.000Z',
    replicas: [],
    walSenders: [],
    slots: [],
    disabledReplicas: [],
    errors: [],
    ...overrides,
  };
}

function atRiskSlot(
  overrides: Partial<ReplicationHealthReport['slots'][number]> = {}
): ReplicationHealthReport['slots'][number] {
  return {
    slot_name: 'other_logical_consumer',
    slot_type: 'logical',
    active: false,
    wal_status: 'lost',
    retained_wal_bytes: '0',
    at_risk: true,
    ...overrides,
  };
}

function createRequest(headers: Record<string, string> = {}) {
  return new Request('http://localhost:3000/api/cron/db-replication-health', {
    method: 'GET',
    headers,
  });
}

function createAuthorizedRequest() {
  const secret = process.env.CRON_SECRET ?? '';
  return createRequest({ authorization: `Bearer ${secret}` });
}

describe('GET /api/cron/db-replication-health', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    redisMock.reset();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockCollect.mockResolvedValue(report());
    mockSample.mockResolvedValue(null);
    mockCounters.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns 401 with the wrong cron secret', async () => {
    const response = await GET(createRequest({ authorization: 'Bearer wrong' }));

    expect(response.status).toBe(401);
    expect(mockCollect).not.toHaveBeenCalled();
    expect(mockSample).not.toHaveBeenCalled();
    expect(mockCounters).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it('does not alert when replication is healthy', async () => {
    const response = await GET(createAuthorizedRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({ healthy: true, problems: [] })
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('logs disabled replicas without alerting', async () => {
    const disabledReplicas = ['us-west', 'eu-central-2'];
    const healthReport = report({ disabledReplicas });
    mockCollect.mockResolvedValue(healthReport);

    const response = await GET(createAuthorizedRequest());

    await expect(response.json()).resolves.toMatchObject({ healthy: true, disabledReplicas });
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({
        type: 'db_replication_disabled_replicas',
        disabledReplicas,
        timestamp: healthReport.timestamp,
      })
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('logs a single primary counter series even when one LSN sample failed', async () => {
    const health = report();
    mockCollect.mockResolvedValue(health);
    mockSample.mockResolvedValueOnce({
      sampled_at: '2026-07-30 09:39:05+00',
      flush_position_bytes: '120',
      server_version_num: 150008,
    });
    const counters = {
      sampled_at: '2026-07-30 09:39:07+00',
      wal_records: '9007199254740993',
      wal_fpi: '123',
      wal_bytes: '9007199254740994',
      wal_stats_reset: '2026-07-28 00:00:00+00',
      checkpoints_timed: '14',
      checkpoints_requested: '0',
      checkpoint_buffers_written: '25',
      checkpoint_stats_reset: '2026-07-29 00:00:00+00',
    };
    mockCounters.mockResolvedValue(counters);

    const response = await GET(createAuthorizedRequest());

    expect(mockCounters).toHaveBeenCalledTimes(1);
    expect(mockCounters).toHaveBeenCalledWith(150008);
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(jest.mocked(console.log).mock.calls[0][0]))).toEqual({
      type: 'db_replication_wal_counters',
      ...counters,
      timestamp: health.timestamp,
    });
    await expect(response.json()).resolves.toMatchObject({ healthy: true, problems: [] });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('alerts when a replica is lagging even if counters are unavailable', async () => {
    mockSample
      .mockResolvedValueOnce({
        sampled_at: '2026-07-30 09:39:05+00',
        flush_position_bytes: '120',
        server_version_num: 180006,
      })
      .mockResolvedValueOnce({
        sampled_at: '2026-07-30 09:39:07+00',
        flush_position_bytes: '150',
        server_version_num: 180006,
      });
    mockCollect.mockResolvedValue(
      report({
        healthy: false,
        replicas: [
          {
            name: 'us-west',
            status: 'lagging',
            in_recovery: true,
            replica_sampled_at: '2026-07-30 09:39:06+00',
            replay_position_bytes: '100',
            receive_position_bytes: '100',
            replay_lsn: '0/64',
            receive_lsn: '0/64',
            receive_replay_gap_bytes: '0',
            last_xact_replay_timestamp: '2026-07-22 10:41:00+00',
            replay_delay_seconds: 691200,
            error: null,
          },
        ],
      })
    );

    const response = await GET(createAuthorizedRequest());

    const body = await response.json();
    expect(body.healthy).toBe(false);
    expect(body.problems).toEqual([expect.stringContaining('replica us-west: lagging')]);
    expect(mockCounters).toHaveBeenCalledWith(180006);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockSample.mock.invocationCallOrder[0]).toBeLessThan(
      mockCollect.mock.invocationCallOrder[0]
    );
    expect(mockSample.mock.invocationCallOrder[1]).toBeGreaterThan(
      mockCollect.mock.invocationCallOrder[0]
    );
    expect(JSON.parse(String(jest.mocked(console.log).mock.calls[0][0]))).toMatchObject({
      type: 'db_replication_health',
      name: 'us-west',
      primary_flush_bytes_before: '120',
      primary_flush_bytes_after: '150',
      transport_lag_bytes_min: '20',
      total_lag_bytes_max: '50',
    });
  });

  it('distinguishes masked sender statistics from genuine zero lag without alerting', async () => {
    mockCollect.mockResolvedValue(
      report({
        walSenders: [
          {
            application_name: 'main',
            client_addr: '54.153.89.218/32',
            state: 'streaming',
            stats_visible: true,
            sync_state: 'async',
            sent_lag_bytes: '0',
            flush_lag_bytes: '690368',
            replay_lag_bytes: '135858008',
            write_lag_seconds: 0.15,
            flush_lag_seconds: 0.15,
            replay_lag_seconds: 199,
          },
          {
            application_name: 'main',
            client_addr: null,
            state: null,
            stats_visible: false,
            sync_state: null,
            sent_lag_bytes: null,
            flush_lag_bytes: null,
            replay_lag_bytes: null,
            write_lag_seconds: null,
            flush_lag_seconds: null,
            replay_lag_seconds: null,
          },
        ],
      })
    );

    await GET(createAuthorizedRequest());

    const logged = jest
      .mocked(console.log)
      .mock.calls.map(([line]) => JSON.parse(String(line)))
      .filter(entry => entry.type === 'db_replication_wal_sender');

    expect(logged).toEqual([
      expect.objectContaining({
        client_addr: '54.153.89.218/32',
        stats_visible: true,
        sent_lag_bytes: '0',
        flush_lag_seconds: 0.15,
        replay_lag_seconds: 199,
        timestamp: '2026-07-30T09:39:06.000Z',
      }),
      expect.objectContaining({
        stats_visible: false,
        sent_lag_bytes: null,
        flush_lag_bytes: null,
        replay_lag_bytes: null,
      }),
    ]);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('alerts when a slot is at risk', async () => {
    mockCollect.mockResolvedValue(
      report({
        healthy: false,
        slots: [
          {
            slot_name: 'other_logical_consumer',
            slot_type: 'logical',
            active: false,
            wal_status: 'lost',
            retained_wal_bytes: '0',
            at_risk: true,
          },
        ],
      })
    );

    const response = await GET(createAuthorizedRequest());

    const body = await response.json();
    expect(body.problems).toEqual([
      expect.stringContaining('slot other_logical_consumer: wal_status=lost'),
    ]);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('suppresses duplicate alerts for the same persistent slot problem while keeping the response', async () => {
    mockCollect.mockResolvedValue(report({ healthy: false, slots: [atRiskSlot()] }));
    const expectedProblem = 'slot other_logical_consumer: wal_status=lost, active=false';

    const first = await GET(createAuthorizedRequest());
    const second = await GET(createAuthorizedRequest());

    await expect(first.json()).resolves.toMatchObject({
      healthy: false,
      problems: [expectedProblem],
    });
    await expect(second.json()).resolves.toMatchObject({
      healthy: false,
      problems: [expectedProblem],
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect((mockCaptureException.mock.calls[0][0] as Error).message).toBe(
      `Replication health degraded: ${expectedProblem}`
    );
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(
      jest
        .mocked(console.log)
        .mock.calls.map(([line]) => JSON.parse(String(line)))
        .filter(entry => entry.type === 'db_replication_slot')
    ).toHaveLength(2);

    expect(redisMock.set).toHaveBeenCalledTimes(2);
    const [key, value, options] = redisMock.set.mock.calls[0] as [
      string,
      string,
      { nx: boolean; ex: number },
    ];
    expect(key).toContain('other_logical_consumer');
    expect(key).toContain('lost');
    expect(value).toBe('1');
    expect(options.nx).toBe(true);
    expect(options.ex).toBeGreaterThan(0);
    expect(options.ex).toBeLessThanOrEqual(3600);
  });

  it('deduplicates concurrent identical slot alerts through the shared atomic claim', async () => {
    mockCollect.mockResolvedValue(report({ healthy: false, slots: [atRiskSlot()] }));
    const expectedProblem = 'slot other_logical_consumer: wal_status=lost, active=false';

    const responses = await Promise.all([
      GET(createAuthorizedRequest()),
      GET(createAuthorizedRequest()),
    ]);

    for (const response of responses) {
      await expect(response.json()).resolves.toMatchObject({ problems: [expectedProblem] });
    }
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(redisMock.set).toHaveBeenCalledTimes(2);
  });

  it('alerts immediately for a new slot or a changed slot risk state', async () => {
    const base = atRiskSlot({ slot_name: 'slot_a', wal_status: 'lost', active: false });
    mockCollect.mockResolvedValueOnce(report({ healthy: false, slots: [base] }));
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    mockCollect.mockResolvedValueOnce(
      report({ healthy: false, slots: [{ ...base, active: true }] })
    );
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(2);

    mockCollect.mockResolvedValueOnce(
      report({ healthy: false, slots: [{ ...base, wal_status: 'unreserved' }] })
    );
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(3);

    mockCollect.mockResolvedValueOnce(
      report({ healthy: false, slots: [{ ...base, slot_name: 'slot_b' }] })
    );
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(4);
  });

  it('re-alerts a persistent slot problem after the cooldown expires', async () => {
    mockCollect.mockResolvedValue(report({ healthy: false, slots: [atRiskSlot()] }));

    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const ttlSeconds = (redisMock.set.mock.calls[0][2] as { ex: number }).ex;
    expect(ttlSeconds).toBeGreaterThan(0);

    redisMock.advance((ttlSeconds - 1) * 1000);
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    redisMock.advance(1000);
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
  });

  it('still alerts for replica and report errors while slot alerts are cooling down', async () => {
    const slot = atRiskSlot();
    mockCollect.mockResolvedValue(report({ healthy: false, slots: [slot] }));
    await GET(createAuthorizedRequest());
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    mockCollect.mockResolvedValue(
      report({
        healthy: false,
        slots: [slot],
        replicas: [
          {
            name: 'us-west',
            status: 'lagging',
            in_recovery: true,
            replica_sampled_at: '2026-07-30 09:39:06+00',
            replay_position_bytes: '100',
            receive_position_bytes: '100',
            replay_lsn: '0/64',
            receive_lsn: '0/64',
            receive_replay_gap_bytes: '0',
            last_xact_replay_timestamp: '2026-07-22 10:41:00+00',
            replay_delay_seconds: 691200,
            error: null,
          },
        ],
        errors: ['primary query failed'],
      })
    );

    const response = await GET(createAuthorizedRequest());

    await expect(response.json()).resolves.toMatchObject({
      healthy: false,
      problems: [
        'replica us-west: lagging (691200s behind)',
        'slot other_logical_consumer: wal_status=lost, active=false',
        'primary query failed',
      ],
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    const alert = mockCaptureException.mock.calls[1][0] as Error;
    expect(alert.message).toContain('replica us-west: lagging');
    expect(alert.message).toContain('primary query failed');
    expect(alert.message).not.toContain('other_logical_consumer');
  });

  it('reports the cooldown failure and still alerts when Redis is unavailable', async () => {
    redisMock.setUnavailable(true);
    mockCollect.mockResolvedValue(report({ healthy: false, slots: [atRiskSlot()] }));
    const expectedProblem = 'slot other_logical_consumer: wal_status=lost, active=false';

    const response = await GET(createAuthorizedRequest());

    await expect(response.json()).resolves.toMatchObject({
      healthy: false,
      problems: [expectedProblem],
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect((mockCaptureException.mock.calls[0][0] as Error).message).toBe(
      `Replication health degraded: ${expectedProblem}`
    );

    const errorLogs = jest
      .mocked(console.error)
      .mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(errorLogs).toContainEqual(
      expect.objectContaining({
        type: 'db_replication_alert_cooldown_unavailable',
        failures: [{ slot: 'other_logical_consumer', error: 'redis unavailable' }],
      })
    );
    expect(errorLogs).toContainEqual(
      expect.objectContaining({
        type: 'db_replication_health_alert',
        problems: [expectedProblem],
      })
    );

    const second = await GET(createAuthorizedRequest());
    await expect(second.json()).resolves.toMatchObject({ problems: [expectedProblem] });
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
  });

  it('alerts with each report error as written, without a primary-failure label', async () => {
    mockCollect.mockResolvedValue(
      report({
        healthy: false,
        errors: ['POSTGRES_REPLICAS_DISABLED names unknown replicas: eu-central-3'],
      })
    );

    const response = await GET(createAuthorizedRequest());

    const body = await response.json();
    expect(body.problems).toEqual([
      'POSTGRES_REPLICAS_DISABLED names unknown replicas: eu-central-3',
    ]);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it.each(['snowflake_backend_slot', 'openflow_replication_slot'])(
    'logs but does not alert for disabled slot %s',
    async slotName => {
      mockCollect.mockResolvedValue(
        report({
          slots: [
            {
              slot_name: slotName,
              slot_type: 'logical',
              active: false,
              wal_status: 'lost',
              retained_wal_bytes: '0',
              at_risk: true,
            },
          ],
        })
      );

      const response = await GET(createAuthorizedRequest());

      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ healthy: true, problems: [] })
      );
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(`"slot_name":"${slotName}"`)
      );
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(redisMock.set).not.toHaveBeenCalled();
    }
  );
});
