import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createSessionCallerForRouter } from '@/routers/router-test-caller';
import { adminCloudAgentNextRouter } from '@/routers/admin-cloud-agent-next-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cloud_agent_session_runs,
  cloud_agent_sessions,
  kilocode_users,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ cloudAgentNext: adminCloudAgentNextRouter }),
});

const START_DATE = '2035-01-10T00:00:00.000Z';
const END_DATE = '2035-01-11T00:00:00.000Z';
const RAW_CREATED_TIME = '2035-01-10 00:00:00+00';
const SHARED_SANDBOX_ID = 'usr_admin_outcomes_shared';
const DIAGNOSTIC_EXPIRES_AT = '2035-02-01T00:00:00.000Z';
const ids = {
  mapped: 'agent_admin_outcomes_mapped',
  setupFailed: 'agent_admin_outcomes_setup_failed',
  setupFailedLater: 'agent_admin_outcomes_setup_failed_later',
  unmapped: 'agent_admin_outcomes_unmapped',
  expired: 'agent_admin_outcomes_expired',
};

function interval(overrides: Partial<{ startDate: string; endDate: string }> = {}) {
  return { startDate: START_DATE, endDate: END_DATE, ...overrides };
}

function at(hours: number, minutes: number = 0, seconds: number = 0) {
  return new Date(Date.UTC(2035, 0, 10, hours, minutes, seconds)).toISOString();
}

const matchingRun = {
  cloud_agent_session_id: ids.mapped,
  status: 'failed',
  terminal_at: at(8),
  failure_stage: 'pre_dispatch',
  failure_code: 'sandbox_connect_failed',
  failure_responsibility: 'platform',
  failure_reason: 'sandbox_connectivity',
} as const;

const matchingError = {
  source: 'run',
  stage: matchingRun.failure_stage,
  code: matchingRun.failure_code,
  responsibility: matchingRun.failure_responsibility,
  reason: matchingRun.failure_reason,
} as const;

type CompiledQuery = { sql: string; params: unknown[] };

type SelectBuilder = {
  from: (...fromArgs: unknown[]) => {
    then?: (...thenArgs: unknown[]) => unknown;
    toSQL?: () => CompiledQuery;
  };
};

function recordingSelect(
  actualSelect: (...args: unknown[]) => SelectBuilder,
  queries: CompiledQuery[]
) {
  return (...args: unknown[]) => {
    const builder = actualSelect(...args);
    const originalFrom = builder.from.bind(builder);
    builder.from = (...fromArgs: unknown[]) => {
      const query = originalFrom(...fromArgs);
      const originalThen = query.then?.bind(query);
      if (originalThen) {
        query.then = (...thenArgs: unknown[]) => {
          if (typeof query.toSQL === 'function') {
            queries.push(query.toSQL());
          }
          return originalThen(...thenArgs);
        };
      }
      return query;
    };
    return builder;
  };
}

async function captureSelectQueries<T>(
  run: () => Promise<T>
): Promise<{ result: T; queries: CompiledQuery[]; executeQueries: CompiledQuery[] }> {
  const queries: CompiledQuery[] = [];
  const executeQueries: CompiledQuery[] = [];
  const actualSelect = db.select.bind(db) as unknown as (...args: unknown[]) => SelectBuilder;
  const actualSelectDistinctOn = db.selectDistinctOn.bind(db) as unknown as (
    ...args: unknown[]
  ) => SelectBuilder;
  const actualExecute = db.execute.bind(db) as unknown as (...args: unknown[]) => Promise<unknown>;
  const dialect = (db as unknown as { dialect: { sqlToQuery: (query: unknown) => CompiledQuery } })
    .dialect;
  const select = jest
    .spyOn(db, 'select')
    .mockImplementation(recordingSelect(actualSelect, queries) as unknown as typeof db.select);
  const selectDistinctOn = jest
    .spyOn(db, 'selectDistinctOn')
    .mockImplementation(
      recordingSelect(actualSelectDistinctOn, queries) as unknown as typeof db.selectDistinctOn
    );
  const execute = jest.spyOn(db, 'execute').mockImplementation(((...args: unknown[]) => {
    const [query] = args;
    if (
      query &&
      typeof query === 'object' &&
      'getSQL' in query &&
      typeof (query as { getSQL?: unknown }).getSQL === 'function'
    ) {
      executeQueries.push(dialect.sqlToQuery((query as { getSQL: () => unknown }).getSQL()));
    }
    return actualExecute(...args);
  }) as typeof db.execute);
  try {
    const result = await run();
    return { result, queries, executeQueries };
  } finally {
    select.mockRestore();
    selectDistinctOn.mockRestore();
    execute.mockRestore();
  }
}

describe('adminCloudAgentNextRouter', () => {
  let adminUser: User;
  let regularUser: User;

  beforeAll(async () => {
    adminUser = await insertTestUser({
      google_user_email: `admin-cloud-agent-outcomes-${Date.now()}@example.com`,
      is_admin: true,
    });
    regularUser = await insertTestUser({
      google_user_email: `regular-cloud-agent-outcomes-${Date.now()}@example.com`,
    });
  });

  beforeEach(async () => {
    await db.insert(cloud_agent_sessions).values([
      {
        cloud_agent_session_id: ids.mapped,
        kilo_session_id: 'ses_admin_outcomes_mapped',
        initial_message_id: 'msg_admin_initial',
        sandbox_id: SHARED_SANDBOX_ID,
        created_at: RAW_CREATED_TIME,
      },
      {
        cloud_agent_session_id: ids.setupFailed,
        kilo_session_id: 'ses_admin_setup_failed',
        initial_message_id: 'msg_setup_failed',
        sandbox_id: SHARED_SANDBOX_ID,
        created_at: '2035-01-09T23:56:00.000Z',
        failure_at: '2035-01-10 00:06:00+00',
        failure_stage: 'initial_admission',
        failure_code: 'initial_admission_rejected',
        failure_responsibility: 'unknown',
        failure_reason: 'initial_admission_unknown',
        error_message_redacted: 'Initial admission failed',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        cloud_agent_session_id: ids.setupFailedLater,
        kilo_session_id: 'ses_admin_setup_failed_later',
        initial_message_id: 'msg_setup_failed_later',
        created_at: at(5),
        failure_at: at(5, 1),
        failure_stage: 'initial_admission',
        failure_code: 'invalid_initial_intent',
        failure_responsibility: 'user',
        failure_reason: 'initial_request_invalid',
      },
      {
        cloud_agent_session_id: ids.unmapped,
        kilo_session_id: 'ses_admin_outcomes_unmapped',
        initial_message_id: 'msg_unmapped_initial',
        created_at: at(0, 15),
      },
      {
        cloud_agent_session_id: ids.expired,
        kilo_session_id: 'ses_admin_outcomes_expired',
        initial_message_id: 'msg_expired_initial',
        sandbox_id: 'usr_admin_outcomes_expired',
        created_at: '2025-01-10T00:20:00.000Z',
      },
    ]);
    await db.insert(cloud_agent_session_runs).values([
      {
        cloud_agent_session_id: ids.mapped,
        message_id: 'msg_admin_initial',
        status: 'completed',
        terminal_at: at(1, 1),
      },
      {
        cloud_agent_session_id: ids.mapped,
        message_id: 'msg_admin_failed_predispatch',
        status: 'failed',
        terminal_at: at(2, 2),
        failure_stage: 'pre_dispatch',
        failure_code: 'sandbox_connect_failed',
        failure_responsibility: 'platform',
        failure_reason: 'sandbox_connectivity',
        wrapper_run_id: 'wrapper_admin_original',
        error_message_redacted: 'Sandbox connection failed',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        cloud_agent_session_id: ids.setupFailed,
        message_id: 'msg_admin_failed_after_dispatch',
        status: 'failed',
        terminal_at: at(3, 0, 40),
        failure_stage: 'agent_activity',
        failure_code: 'payment_required',
        failure_responsibility: 'user',
        failure_reason: 'insufficient_credits',
      },
      {
        cloud_agent_session_id: ids.unmapped,
        message_id: 'msg_admin_interrupted',
        status: 'interrupted',
        terminal_at: at(4, 5),
        failure_stage: 'interruption',
        failure_code: 'user_interrupt',
      },
      {
        cloud_agent_session_id: ids.expired,
        message_id: 'msg_admin_expired_failed',
        status: 'failed',
        terminal_at: at(2, 31),
        failure_stage: 'pre_dispatch',
        failure_code: 'wrapper_start_failed',
      },
    ]);
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_sessions)
      .where(inArray(cloud_agent_sessions.cloud_agent_session_id, Object.values(ids)));
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, adminUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, regularUser.id));
  });

  it('requires admin access and rejects invalid or overlong intervals', async () => {
    const regularCaller = await createSessionCallerForRouter(testRouter, regularUser.id);
    const adminCaller = await createSessionCallerForRouter(testRouter, adminUser.id);
    await expect(regularCaller.admin.cloudAgentNext.getHealthOverview(interval())).rejects.toThrow(
      'Admin access required'
    );
    await expect(regularCaller.admin.cloudAgentNext.getHealthSummary(interval())).rejects.toThrow(
      'Admin access required'
    );
    await expect(regularCaller.admin.cloudAgentNext.getHealthTopErrors(interval())).rejects.toThrow(
      'Admin access required'
    );
    await expect(
      regularCaller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        source: 'run',
        stage: 'pre_dispatch',
        code: 'sandbox_connect_failed',
        responsibility: 'platform',
        reason: 'sandbox_connectivity',
      })
    ).rejects.toThrow('Admin access required');
    for (const invalidInterval of [
      { startDate: END_DATE, endDate: END_DATE },
      { startDate: END_DATE, endDate: START_DATE },
      { startDate: START_DATE, endDate: '2035-04-11T00:00:00.000Z' },
      { startDate: RAW_CREATED_TIME, endDate: END_DATE },
    ]) {
      await expect(
        adminCaller.admin.cloudAgentNext.getHealthOverview(invalidInterval)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        adminCaller.admin.cloudAgentNext.getHealthSummary(invalidInterval)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        adminCaller.admin.cloudAgentNext.getHealthTopErrors(invalidInterval)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        adminCaller.admin.cloudAgentNext.listHealthErrorSessions({
          ...invalidInterval,
          ...matchingError,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });

  it('summarizes health and ranks operational errors without interruptions', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.summary).toEqual({
      completedRuns: 1,
      failedRuns: 2,
      interruptedRuns: 1,
      sessionsObserved: 4,
      setupFailures: 2,
      platformFailures: 1,
      providerFailures: 0,
      userFailures: 2,
      unknownFailures: 1,
      runFailureRate: 2 / 3,
      setupFailureRate: 2 / 4,
    });
    expect(health.topErrors).toEqual(
      expect.arrayContaining([
        {
          source: 'setup',
          stage: 'initial_admission',
          code: 'initial_admission_rejected',
          responsibility: 'unknown',
          reason: 'initial_admission_unknown',
          count: 1,
          affectedSessions: 1,
          knownSandboxes: 1,
          sessionsWithoutSandbox: 0,
          latestDiagnostic: 'Initial admission failed',
        },
        {
          source: 'setup',
          stage: 'initial_admission',
          code: 'invalid_initial_intent',
          responsibility: 'user',
          reason: 'initial_request_invalid',
          count: 1,
          affectedSessions: 1,
          knownSandboxes: 0,
          sessionsWithoutSandbox: 1,
          latestDiagnostic: null,
        },
        {
          source: 'run',
          stage: 'pre_dispatch',
          code: 'sandbox_connect_failed',
          responsibility: 'platform',
          reason: 'sandbox_connectivity',
          count: 1,
          affectedSessions: 1,
          knownSandboxes: 1,
          sessionsWithoutSandbox: 0,
          latestDiagnostic: 'Sandbox connection failed',
        },
        {
          source: 'run',
          stage: 'agent_activity',
          code: 'payment_required',
          responsibility: 'user',
          reason: 'insufficient_credits',
          count: 1,
          affectedSessions: 1,
          knownSandboxes: 1,
          sessionsWithoutSandbox: 0,
          latestDiagnostic: null,
        },
      ])
    );
    expect(JSON.stringify(health.topErrors)).not.toContain('user_interrupt');
    expect(JSON.stringify(health.topErrors)).not.toContain('wrapper_start_failed');
  });

  it('serves summary and top errors separately with the same results as the overview', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const { result: summary, queries: summaryQueries } = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.getHealthSummary(interval())
    );
    const { result: allTopErrors, queries: allTopErrorQueries } = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.getHealthTopErrors(interval())
    );
    const { result: platformTopErrors, queries: platformTopErrorQueries } =
      await captureSelectQueries(() =>
        caller.admin.cloudAgentNext.getHealthTopErrors({
          ...interval(),
          responsibility: 'platform',
        })
      );
    const { result: overview, queries: overviewQueries } = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.getHealthOverview(interval())
    );
    const { result: platformOverview } = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.getHealthOverview({
        ...interval(),
        responsibility: 'platform',
      })
    );

    expect(summary).toEqual(overview.summary);
    expect(allTopErrors).toEqual({
      topErrors: overview.topErrors,
      errorTotals: overview.errorTotals,
    });
    expect(platformTopErrors).toEqual({
      topErrors: platformOverview.topErrors,
      errorTotals: platformOverview.errorTotals,
    });
    expect(summaryQueries).toHaveLength(3);
    expect(summaryQueries.every(query => !query.sql.includes('DISTINCT'))).toBe(true);
    expect(allTopErrorQueries).toHaveLength(2);
    expect(platformTopErrorQueries).toHaveLength(2);
    expect(
      platformTopErrorQueries.every(query => query.params.some(param => param === 'platform'))
    ).toBe(true);
    expect(overviewQueries).toHaveLength(4);
  });

  it('normalizes unrecognized non-null failure responsibilities to unknown', async () => {
    await db
      .update(cloud_agent_sessions)
      .set({ failure_responsibility: sql`'legacy_setup_responsibility'::text` })
      .where(eq(cloud_agent_sessions.cloud_agent_session_id, ids.setupFailedLater));
    await db.insert(cloud_agent_session_runs).values({
      ...matchingRun,
      cloud_agent_session_id: ids.mapped,
      message_id: 'msg_admin_unrecognized_responsibility',
      terminal_at: at(9),
      failure_stage: 'agent_activity',
      failure_code: 'assistant_error',
      failure_responsibility: sql`'legacy_run_responsibility'::text`,
      failure_reason: 'provider_unavailable',
      error_message_redacted: 'Legacy classification diagnostic',
      error_expires_at: DIAGNOSTIC_EXPIRES_AT,
    });
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
    const unknownHealth = await caller.admin.cloudAgentNext.getHealthOverview({
      ...interval(),
      responsibility: 'unknown',
    });
    const runSessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      responsibility: 'unknown',
      reason: 'provider_unavailable',
    });
    const setupSessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      source: 'setup',
      stage: 'initial_admission',
      code: 'invalid_initial_intent',
      responsibility: 'unknown',
      reason: 'initial_request_invalid',
    });

    expect(health.summary).toMatchObject({
      failedRuns: 3,
      userFailures: 1,
      unknownFailures: 3,
    });
    const unrecognizedRunError = {
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      responsibility: 'unknown',
      reason: 'provider_unavailable',
    } as const;
    const unrecognizedSetupError = {
      source: 'setup',
      stage: 'initial_admission',
      code: 'invalid_initial_intent',
      responsibility: 'unknown',
      reason: 'initial_request_invalid',
    } as const;
    expect(health.topErrors).toContainEqual({
      ...unrecognizedRunError,
      count: 1,
      affectedSessions: 1,
      knownSandboxes: 1,
      sessionsWithoutSandbox: 0,
      latestDiagnostic: 'Legacy classification diagnostic',
    });
    expect(health.topErrors).toContainEqual({
      ...unrecognizedSetupError,
      count: 1,
      affectedSessions: 1,
      knownSandboxes: 0,
      sessionsWithoutSandbox: 1,
      latestDiagnostic: null,
    });
    expect(unknownHealth.topErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining(unrecognizedRunError),
        expect.objectContaining(unrecognizedSetupError),
      ])
    );
    expect(runSessions).toMatchObject({
      totalSessions: 1,
      rows: [expect.objectContaining({ cloudAgentSessionId: ids.mapped, matchingEvents: 1 })],
    });
    expect(setupSessions).toMatchObject({
      totalSessions: 1,
      rows: [expect.objectContaining({ cloudAgentSessionId: ids.setupFailedLater })],
    });
  });

  it('counts provider failures and filters to provider groups without changing the global summary', async () => {
    await db.insert(cloud_agent_session_runs).values({
      ...matchingRun,
      message_id: 'msg_admin_provider_failed',
      terminal_at: at(9),
      failure_stage: 'agent_activity',
      failure_code: 'assistant_error',
      failure_responsibility: 'provider',
      failure_reason: 'provider_unavailable',
    });
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const allHealth = await caller.admin.cloudAgentNext.getHealthOverview(interval());
    const providerHealth = await caller.admin.cloudAgentNext.getHealthOverview({
      ...interval(),
      responsibility: 'provider',
    });
    const providerError = {
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      responsibility: 'provider',
      reason: 'provider_unavailable',
    } as const;
    const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      ...providerError,
    });

    expect(allHealth.summary).toMatchObject({
      completedRuns: 1,
      failedRuns: 3,
      interruptedRuns: 1,
      setupFailures: 2,
      platformFailures: 1,
      providerFailures: 1,
      userFailures: 2,
      unknownFailures: 1,
    });
    expect(providerHealth.summary).toEqual(allHealth.summary);
    expect(providerHealth.topErrors).toEqual([
      expect.objectContaining({ ...providerError, count: 1 }),
    ]);
    expect(providerHealth.errorTotals).toEqual({ events: 1, groups: 1 });
    expect(allHealth.errorTotals).toEqual({ events: 5, groups: 5 });
    expect(sessions).toMatchObject({
      totalSessions: 1,
      rows: [expect.objectContaining({ cloudAgentSessionId: ids.mapped, matchingEvents: 1 })],
    });
  });

  it('counts a setup-level provider responsibility in providerFailures', async () => {
    await db
      .update(cloud_agent_sessions)
      .set({ failure_responsibility: 'provider', failure_reason: 'provider_unavailable' })
      .where(eq(cloud_agent_sessions.cloud_agent_session_id, ids.setupFailed));
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
    const providerHealth = await caller.admin.cloudAgentNext.getHealthOverview({
      ...interval(),
      responsibility: 'provider',
    });

    expect(health.summary).toMatchObject({
      setupFailures: 2,
      providerFailures: 1,
      unknownFailures: 0,
    });
    expect(providerHealth.topErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'setup',
          responsibility: 'provider',
          reason: 'provider_unavailable',
          count: 1,
        }),
      ])
    );
  });

  it('counts distinct affected sessions and known sandboxes without multiplying setup failures', async () => {
    await db.insert(cloud_agent_session_runs).values(
      [
        ids.mapped,
        ids.mapped,
        ids.setupFailed,
        ids.unmapped,
        ids.unmapped,
        ids.setupFailedLater,
        ids.expired,
      ].map((sessionId, index) => ({
        ...matchingRun,
        cloud_agent_session_id: sessionId,
        message_id: `msg_admin_repeated_${index}`,
      }))
    );
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
    const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      ...matchingError,
    });

    expect(health.topErrors).toEqual(
      expect.arrayContaining([
        {
          ...matchingError,
          count: 7,
          affectedSessions: 4,
          knownSandboxes: 1,
          sessionsWithoutSandbox: 2,
          latestDiagnostic: 'Sandbox connection failed',
        },
        expect.objectContaining({
          source: 'setup',
          reason: 'initial_admission_unknown',
          count: 1,
          affectedSessions: 1,
          knownSandboxes: 1,
          sessionsWithoutSandbox: 0,
        }),
        expect.objectContaining({
          source: 'setup',
          reason: 'initial_request_invalid',
          count: 1,
          affectedSessions: 1,
          knownSandboxes: 0,
          sessionsWithoutSandbox: 1,
        }),
      ])
    );
    expect(sessions.totalSessions).toBe(4);
    expect(sessions.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudAgentSessionId: ids.mapped,
          matchingEvents: 3,
          sandboxId: SHARED_SANDBOX_ID,
        }),
        expect.objectContaining({
          cloudAgentSessionId: ids.unmapped,
          matchingEvents: 2,
          sandboxId: null,
        }),
      ])
    );
    expect(sessions.rows).toHaveLength(4);
    expect(health.summary.setupFailures).toBe(2);
    expect(health.errorTotals).toEqual({ groups: 4, events: 10 });
  });

  it('excludes runs whose session falls outside the 90-day retention window', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.summary.failedRuns).toBe(2);
    expect(health.summary.completedRuns).toBe(1);
    expect(JSON.stringify(health.topErrors)).not.toContain('wrapper_start_failed');
  });

  it.each([
    {
      responsibility: 'platform',
      events: 1,
      groups: 1,
      diagnostics: {
        'run:pre_dispatch:sandbox_connect_failed:platform:sandbox_connectivity':
          'Sandbox connection failed',
      },
    },
    {
      responsibility: 'user',
      events: 2,
      groups: 2,
      diagnostics: {
        'setup:initial_admission:invalid_initial_intent:user:initial_request_invalid': null,
        'run:agent_activity:payment_required:user:insufficient_credits': null,
      },
    },
    {
      responsibility: 'unknown',
      events: 1,
      groups: 1,
      diagnostics: {
        'setup:initial_admission:initial_admission_rejected:unknown:initial_admission_unknown':
          'Initial admission failed',
      },
    },
  ] as const)(
    'filters top errors by $responsibility without changing the global summary',
    async ({ responsibility, events, groups, diagnostics }) => {
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
      const allHealth = await caller.admin.cloudAgentNext.getHealthOverview(interval());
      const health = await caller.admin.cloudAgentNext.getHealthOverview({
        ...interval(),
        responsibility,
      });

      expect(health.summary).toEqual(allHealth.summary);
      expect(health.topErrors).toEqual(
        allHealth.topErrors.filter(error => error.responsibility === responsibility)
      );
      expect(
        Object.fromEntries(
          health.topErrors.map(error => [
            `${error.source}:${error.stage}:${error.code}:${error.responsibility}:${error.reason}`,
            error.latestDiagnostic,
          ])
        )
      ).toEqual(diagnostics);
      expect(health.errorTotals).toEqual({ events, groups });
      expect(allHealth.errorTotals).toEqual({ events: 4, groups: 4 });
    }
  );

  it('reports all matching groups and events even when only the top ten are returned', async () => {
    const failures = [
      ['pre_dispatch', 'workspace_setup_failed', 'platform', 'sandbox_capacity'],
      ['pre_dispatch', 'workspace_setup_failed', 'user', 'source_control_authentication'],
      ['pre_dispatch', 'workspace_setup_failed', 'unknown', 'source_control_network'],
      ['pre_dispatch', 'wrapper_start_failed', 'platform', 'runtime_startup'],
      ['pre_dispatch', 'kilo_server_failed', 'platform', 'runtime_startup'],
      ['pre_dispatch', 'delivery_failure_unknown', 'platform', 'delivery'],
      ['post_dispatch_no_activity', 'wrapper_ping_timeout', 'platform', 'wrapper_liveness'],
      ['agent_activity', 'assistant_error', 'platform', 'managed_provider_unavailable'],
      ['agent_activity', 'assistant_error', 'unknown', 'assistant_unknown'],
    ] as const;
    await db.insert(cloud_agent_session_runs).values([
      ...failures.map(([stage, code, responsibility, reason], index) => ({
        ...matchingRun,
        message_id: `msg_admin_group_${index}`,
        failure_stage: stage,
        failure_code: code,
        failure_responsibility: responsibility,
        failure_reason: reason,
      })),
      { ...matchingRun, message_id: 'msg_admin_top_group_repeat_1' },
      { ...matchingRun, message_id: 'msg_admin_top_group_repeat_2' },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
    const platformHealth = await caller.admin.cloudAgentNext.getHealthOverview({
      ...interval(),
      responsibility: 'platform',
    });

    expect(health.errorTotals).toEqual({ groups: 13, events: 15 });
    expect(health.topErrors).toHaveLength(10);
    expect(health.topErrors[0]).toMatchObject({ ...matchingError, count: 3 });
    expect(health.topErrors.reduce((total, error) => total + error.count, 0)).toBe(12);
    expect(platformHealth.errorTotals).toEqual({ groups: 7, events: 9 });
    expect(platformHealth.topErrors).toHaveLength(7);
    expect(platformHealth.summary).toEqual(health.summary);
  });

  it('returns null rates when there are no assessed outcomes', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview({
      startDate: '2035-01-12T00:00:00.000Z',
      endDate: '2035-01-13T00:00:00.000Z',
    });
    expect(health.summary.runFailureRate).toBeNull();
    expect(health.summary.setupFailureRate).toBeNull();
    expect(health.topErrors).toEqual([]);
    expect(health.errorTotals).toEqual({ events: 0, groups: 0 });
  });

  it('keeps inclusive start and exclusive end boundaries for counts and matching details', async () => {
    await db
      .update(cloud_agent_session_runs)
      .set({ terminal_at: START_DATE })
      .where(
        and(
          eq(cloud_agent_session_runs.cloud_agent_session_id, ids.mapped),
          eq(cloud_agent_session_runs.message_id, 'msg_admin_failed_predispatch')
        )
      );
    await db.insert(cloud_agent_session_runs).values([
      { ...matchingRun, message_id: 'msg_at_interval_end', terminal_at: END_DATE },
      {
        ...matchingRun,
        message_id: 'msg_before_interval',
        terminal_at: '2035-01-09T23:59:59.999Z',
      },
      { ...matchingRun, message_id: 'msg_without_terminal_time', terminal_at: null },
    ]);
    await db
      .update(cloud_agent_sessions)
      .set({ failure_at: END_DATE })
      .where(eq(cloud_agent_sessions.cloud_agent_session_id, ids.setupFailedLater));
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
    const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      ...matchingError,
    });

    expect(health.topErrors).toContainEqual({
      ...matchingError,
      count: 1,
      affectedSessions: 1,
      knownSandboxes: 1,
      sessionsWithoutSandbox: 0,
      latestDiagnostic: 'Sandbox connection failed',
    });
    expect(health.summary.setupFailures).toBe(1);
    expect(sessions.rows).toEqual([
      expect.objectContaining({
        messageId: 'msg_admin_failed_predispatch',
        lastSeen: START_DATE,
        matchingEvents: 1,
      }),
    ]);
  });

  it.each([
    [null, 'assistant_error', 'unknown', 'assistant_error'],
    ['agent_activity', null, 'agent_activity', 'unclassified'],
    [null, 'unclassified', 'unknown', 'unclassified'],
    ['unknown', null, 'unknown', 'unclassified'],
  ] as const)(
    'matches partially classified runs (%s, %s) with overview normalization',
    async (storedStage, storedCode, stage, code) => {
      await db.insert(cloud_agent_session_runs).values([
        {
          ...matchingRun,
          cloud_agent_session_id: ids.unmapped,
          message_id: 'msg_partial_classification',
          failure_stage: storedStage,
          failure_code: storedCode,
          failure_responsibility: null,
          failure_reason: null,
          error_message_redacted: 'Partial classification latest diagnostic',
          error_expires_at: DIAGNOSTIC_EXPIRES_AT,
        },
        {
          ...matchingRun,
          cloud_agent_session_id: ids.unmapped,
          message_id: 'msg_explicit_classification',
          terminal_at: at(7),
          failure_stage: stage,
          failure_code: code,
          failure_responsibility: 'unknown',
          failure_reason: 'unclassified',
          error_message_redacted: 'Partial classification earlier diagnostic',
          error_expires_at: DIAGNOSTIC_EXPIRES_AT,
        },
      ]);
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
      const error = {
        source: 'run',
        stage,
        code,
        responsibility: 'unknown',
        reason: 'unclassified',
      } as const;
      const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
      const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        ...error,
      });

      expect(health.topErrors).toContainEqual({
        ...error,
        count: 2,
        affectedSessions: 1,
        knownSandboxes: 0,
        sessionsWithoutSandbox: 1,
        latestDiagnostic: 'Partial classification latest diagnostic',
      });
      expect(sessions).toMatchObject({
        totalSessions: 1,
        rows: [
          {
            cloudAgentSessionId: ids.unmapped,
            messageId: 'msg_partial_classification',
            lastSeen: at(8),
            matchingEvents: 2,
          },
        ],
      });
    }
  );

  it('limits the drilldown to the latest 100 sessions without truncating totals or event counts', async () => {
    const sessionIds = Array.from(
      { length: 101 },
      (_, index) => `agent_admin_outcomes_limit_${index.toString().padStart(3, '0')}`
    );
    try {
      await db.insert(cloud_agent_sessions).values(
        sessionIds.map(sessionId => ({
          cloud_agent_session_id: sessionId,
          kilo_session_id: `ses_${sessionId}`,
          initial_message_id: `msg_${sessionId}`,
          created_at: RAW_CREATED_TIME,
        }))
      );
      await db.insert(cloud_agent_session_runs).values([
        ...sessionIds.map(sessionId => ({
          ...matchingRun,
          cloud_agent_session_id: sessionId,
          message_id: `msg_${sessionId}`,
        })),
        {
          ...matchingRun,
          cloud_agent_session_id: sessionIds[100],
          message_id: 'msg_limit_repeated',
          terminal_at: at(9),
        },
      ]);
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
      const {
        result: sessions,
        queries,
        executeQueries,
      } = await captureSelectQueries(() =>
        caller.admin.cloudAgentNext.listHealthErrorSessions({
          ...interval(),
          ...matchingError,
        })
      );

      expect(sessions.totalSessions).toBe(102);
      expect(sessions.limit).toBe(100);
      expect(sessions.rows.map(row => row.cloudAgentSessionId)).toEqual(
        [...sessionIds].reverse().slice(0, 100)
      );
      expect(sessions.rows[0]).toMatchObject({
        messageId: 'msg_limit_repeated',
        lastSeen: at(9),
        matchingEvents: 2,
      });
      expect(queries).toHaveLength(0);
      expect(executeQueries).toHaveLength(1);
      expect(executeQueries[0].sql).toMatch(/ROW_NUMBER\(\)/i);
      expect(executeQueries[0].sql).toMatch(/COUNT\(\*\) OVER/i);
      expect(executeQueries[0].sql).toMatch(/\bLIMIT\b/i);
      expect(executeQueries[0].params).toContain(100);
      expect(executeQueries[0].sql).not.toMatch(/DISTINCT ON/i);
    } finally {
      await db
        .delete(cloud_agent_sessions)
        .where(inArray(cloud_agent_sessions.cloud_agent_session_id, sessionIds));
    }
  });

  it('pairs details from the latest matching run using terminal time and message ID ties', async () => {
    await db.insert(cloud_agent_session_runs).values([
      {
        ...matchingRun,
        message_id: 'msg_zz_older',
        terminal_at: at(7),
        wrapper_run_id: 'wrapper_zz_older',
        error_message_redacted: 'Z older diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        ...matchingRun,
        message_id: 'msg_tied_a',
        wrapper_run_id: 'wrapper_z_tied',
        error_message_redacted: 'B tied diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        ...matchingRun,
        message_id: 'msg_tied_b',
        terminal_at: '2035-01-10 08:00:00+00',
        wrapper_run_id: 'wrapper_a_selected',
        error_message_redacted: 'A selected diagnostic',
        error_expires_at: '2035-01-30 12:00:00+00',
      },
      {
        ...matchingRun,
        message_id: 'msg_newer_other_reason',
        terminal_at: at(9),
        failure_reason: 'runtime_startup',
        wrapper_run_id: 'wrapper_other_reason',
        error_message_redacted: 'Other reason diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        ...matchingRun,
        message_id: 'msg_newer_completed',
        terminal_at: at(10),
        status: 'completed',
      },
      {
        ...matchingRun,
        message_id: 'msg_outside_interval',
        terminal_at: END_DATE,
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      ...matchingError,
    });

    expect(sessions).toEqual({
      totalSessions: 1,
      limit: 100,
      rows: [
        {
          cloudAgentSessionId: ids.mapped,
          kiloSessionId: 'ses_admin_outcomes_mapped',
          sandboxId: SHARED_SANDBOX_ID,
          messageId: 'msg_tied_b',
          wrapperRunId: 'wrapper_a_selected',
          diagnostic: 'A selected diagnostic',
          diagnosticExpiresAt: '2035-01-30T12:00:00.000Z',
          occurredAt: at(8),
          lastSeen: at(8),
          matchingEvents: 4,
        },
      ],
    });
  });

  it.each([
    {
      name: 'expired',
      diagnostic: 'Expired run diagnostic',
      expiresAt: '2000-01-01T00:00:00.000Z',
    },
    { name: 'missing', diagnostic: null, expiresAt: null },
  ] as const)(
    'keeps the latest run when its diagnostic is $name without returning older text',
    async ({ diagnostic, expiresAt }) => {
      await db.insert(cloud_agent_session_runs).values({
        ...matchingRun,
        message_id: 'msg_admin_latest_without_diagnostic',
        error_message_redacted: diagnostic,
        error_expires_at: expiresAt,
      });
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
      const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        ...matchingError,
      });
      const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

      expect(sessions.rows).toEqual([
        expect.objectContaining({
          messageId: 'msg_admin_latest_without_diagnostic',
          wrapperRunId: null,
          diagnostic: null,
          diagnosticExpiresAt: expiresAt,
          lastSeen: at(8),
          matchingEvents: 2,
        }),
      ]);
      expect(JSON.stringify(sessions)).not.toContain('Expired run diagnostic');
      expect(JSON.stringify(sessions)).not.toContain('Sandbox connection failed');
      expect(health.topErrors).toContainEqual({
        ...matchingError,
        count: 2,
        affectedSessions: 1,
        knownSandboxes: 1,
        sessionsWithoutSandbox: 0,
        latestDiagnostic: 'Sandbox connection failed',
      });
      expect(JSON.stringify(health.topErrors)).not.toContain('Expired run diagnostic');
      expect(health.summary.failedRuns).toBe(3);
    }
  );

  it('rejects retained diagnostic text without an expiry', async () => {
    await expect(
      db.insert(cloud_agent_session_runs).values({
        ...matchingRun,
        message_id: 'msg_unexpiring_diagnostic',
        error_message_redacted: 'Diagnostic requiring expiry',
        error_expires_at: null,
      })
    ).rejects.toMatchObject({
      cause: { constraint: 'cloud_agent_session_runs_error_expiry_check' },
    });
  });

  it.each([
    {
      name: 'expired',
      diagnostic: 'Expired setup diagnostic',
      expiresAt: '2000-01-01T00:00:00.000Z',
    },
    { name: 'missing', diagnostic: null, expiresAt: null },
  ])(
    'keeps setup counts and initial message IDs when the diagnostic is $name',
    async ({ diagnostic, expiresAt }) => {
      await db
        .update(cloud_agent_sessions)
        .set({ error_message_redacted: diagnostic, error_expires_at: expiresAt })
        .where(eq(cloud_agent_sessions.cloud_agent_session_id, ids.setupFailed));
      const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
      const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        source: 'setup',
        stage: 'initial_admission',
        code: 'initial_admission_rejected',
        responsibility: 'unknown',
        reason: 'initial_admission_unknown',
      });
      const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

      expect(sessions).toMatchObject({
        totalSessions: 1,
        rows: [
          {
            cloudAgentSessionId: ids.setupFailed,
            messageId: 'msg_setup_failed',
            wrapperRunId: null,
            diagnostic: null,
            diagnosticExpiresAt: expiresAt,
            lastSeen: at(0, 6),
            matchingEvents: 1,
          },
        ],
      });
      expect(JSON.stringify(sessions)).not.toContain('Expired setup diagnostic');
      expect(health.summary.setupFailures).toBe(2);
      expect(health.topErrors).toContainEqual(
        expect.objectContaining({
          source: 'setup',
          reason: 'initial_admission_unknown',
          count: 1,
          latestDiagnostic: null,
        })
      );
      expect(JSON.stringify(health.topErrors)).not.toContain('Expired setup diagnostic');
    }
  );

  it('lists affected sessions for an exact top-error source and occurrence interval', async () => {
    await db.insert(cloud_agent_session_runs).values([
      {
        cloud_agent_session_id: ids.unmapped,
        message_id: 'msg_admin_failed_unclassified',
        status: 'failed',
        terminal_at: at(6, 1),
      },
      {
        cloud_agent_session_id: ids.setupFailedLater,
        message_id: 'msg_admin_failed_explicit_unclassified',
        status: 'failed',
        terminal_at: at(6, 2),
        failure_stage: 'unknown',
        failure_code: 'unclassified',
      },
      {
        cloud_agent_session_id: ids.mapped,
        message_id: 'msg_admin_managed_provider_unavailable',
        status: 'failed',
        terminal_at: at(7, 1),
        failure_stage: 'agent_activity',
        failure_code: 'assistant_error',
        failure_responsibility: 'platform',
        failure_reason: 'managed_provider_unavailable',
      },
      {
        cloud_agent_session_id: ids.unmapped,
        message_id: 'msg_admin_user_rate_limited',
        status: 'failed',
        terminal_at: at(7, 2),
        failure_stage: 'agent_activity',
        failure_code: 'assistant_error',
        failure_responsibility: 'user',
        failure_reason: 'rate_limited',
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const setupSessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      source: 'setup',
      stage: 'initial_admission',
      code: 'initial_admission_rejected',
      responsibility: 'unknown',
      reason: 'initial_admission_unknown',
    });
    const runSessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      source: 'run',
      stage: 'pre_dispatch',
      code: 'sandbox_connect_failed',
      responsibility: 'platform',
      reason: 'sandbox_connectivity',
    });
    const unclassifiedSessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      source: 'run',
      stage: 'unknown',
      code: 'unclassified',
      responsibility: 'unknown',
      reason: 'unclassified',
    });
    const managedProviderSessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
      ...interval(),
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      responsibility: 'platform',
      reason: 'managed_provider_unavailable',
    });

    expect(setupSessions.totalSessions).toBe(1);
    expect(setupSessions.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudAgentSessionId: ids.setupFailed,
          kiloSessionId: 'ses_admin_setup_failed',
          sandboxId: SHARED_SANDBOX_ID,
          messageId: 'msg_setup_failed',
          wrapperRunId: null,
          diagnostic: 'Initial admission failed',
          diagnosticExpiresAt: DIAGNOSTIC_EXPIRES_AT,
          occurredAt: at(0, 6),
          lastSeen: at(0, 6),
          matchingEvents: 1,
        }),
      ])
    );
    expect(runSessions).toMatchObject({
      totalSessions: 1,
      limit: 100,
      rows: [
        expect.objectContaining({
          cloudAgentSessionId: ids.mapped,
          kiloSessionId: 'ses_admin_outcomes_mapped',
          sandboxId: SHARED_SANDBOX_ID,
          messageId: 'msg_admin_failed_predispatch',
          wrapperRunId: 'wrapper_admin_original',
          diagnostic: 'Sandbox connection failed',
          diagnosticExpiresAt: DIAGNOSTIC_EXPIRES_AT,
          occurredAt: at(2, 2),
          lastSeen: at(2, 2),
          matchingEvents: 1,
        }),
      ],
    });
    expect(JSON.stringify(runSessions)).not.toContain(ids.setupFailed);
    expect(unclassifiedSessions.totalSessions).toBe(2);
    expect(unclassifiedSessions.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cloudAgentSessionId: ids.unmapped,
          sandboxId: null,
          messageId: 'msg_admin_failed_unclassified',
          wrapperRunId: null,
          diagnostic: null,
          diagnosticExpiresAt: null,
          occurredAt: at(6, 1),
          lastSeen: at(6, 1),
          matchingEvents: 1,
        }),
        expect.objectContaining({
          cloudAgentSessionId: ids.setupFailedLater,
          occurredAt: at(6, 2),
          matchingEvents: 1,
        }),
      ])
    );
    expect(managedProviderSessions).toMatchObject({
      totalSessions: 1,
      rows: [expect.objectContaining({ cloudAgentSessionId: ids.mapped, matchingEvents: 1 })],
    });
    expect(JSON.stringify(managedProviderSessions)).not.toContain(ids.unmapped);
  });

  it('prefers the later retained setup diagnostic within a normalized group', async () => {
    await db
      .update(cloud_agent_sessions)
      .set({
        failure_code: 'initial_admission_rejected',
        failure_responsibility: 'unknown',
        failure_reason: 'initial_admission_unknown',
        error_message_redacted: 'Later setup diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      })
      .where(eq(cloud_agent_sessions.cloud_agent_session_id, ids.setupFailedLater));
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.topErrors).toContainEqual(
      expect.objectContaining({
        source: 'setup',
        stage: 'initial_admission',
        code: 'initial_admission_rejected',
        responsibility: 'unknown',
        reason: 'initial_admission_unknown',
        count: 2,
        latestDiagnostic: 'Later setup diagnostic',
      })
    );
    expect(JSON.stringify(health.topErrors)).not.toContain('Initial admission failed');
  });

  it('prefers the later retained run diagnostic within a normalized group', async () => {
    await db.insert(cloud_agent_session_runs).values([
      {
        ...matchingRun,
        message_id: 'msg_run_diag_earlier',
        terminal_at: at(7),
        error_message_redacted: 'Earlier run diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        ...matchingRun,
        message_id: 'msg_run_diag_later',
        terminal_at: at(9),
        error_message_redacted: 'Later run diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.topErrors).toContainEqual(
      expect.objectContaining({
        ...matchingError,
        count: 3,
        latestDiagnostic: 'Later run diagnostic',
      })
    );
    expect(JSON.stringify(health.topErrors)).not.toContain('Earlier run diagnostic');
  });

  it('breaks run diagnostic terminal-time ties by message ID', async () => {
    await db.insert(cloud_agent_session_runs).values([
      {
        ...matchingRun,
        message_id: 'msg_tie_alpha',
        error_message_redacted: 'Alpha tie diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        ...matchingRun,
        message_id: 'msg_tie_beta',
        error_message_redacted: 'Beta tie diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.topErrors).toContainEqual(
      expect.objectContaining({ ...matchingError, latestDiagnostic: 'Beta tie diagnostic' })
    );
    expect(JSON.stringify(health.topErrors)).not.toContain('Alpha tie diagnostic');
  });

  it('breaks run diagnostic terminal-time and message ID ties by Cloud Agent session ID', async () => {
    await db.insert(cloud_agent_session_runs).values([
      {
        ...matchingRun,
        cloud_agent_session_id: ids.mapped,
        message_id: 'msg_cross_tie',
        error_message_redacted: 'Mapped session diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
      {
        ...matchingRun,
        cloud_agent_session_id: ids.setupFailed,
        message_id: 'msg_cross_tie',
        error_message_redacted: 'Setup session diagnostic',
        error_expires_at: DIAGNOSTIC_EXPIRES_AT,
      },
    ]);
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.topErrors).toContainEqual(
      expect.objectContaining({ ...matchingError, latestDiagnostic: 'Setup session diagnostic' })
    );
    expect(JSON.stringify(health.topErrors)).not.toContain('Mapped session diagnostic');
  });

  it('returns no diagnostic when every run in a group has an expired or missing diagnostic', async () => {
    await db
      .update(cloud_agent_session_runs)
      .set({
        error_message_redacted: 'Expired only diagnostic',
        error_expires_at: '2000-01-01T00:00:00.000Z',
      })
      .where(
        and(
          eq(cloud_agent_session_runs.cloud_agent_session_id, ids.mapped),
          eq(cloud_agent_session_runs.message_id, 'msg_admin_failed_predispatch')
        )
      );
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());

    expect(health.topErrors).toContainEqual(
      expect.objectContaining({ ...matchingError, count: 1, latestDiagnostic: null })
    );
    expect(JSON.stringify(health.topErrors)).not.toContain('Expired only diagnostic');
    expect(JSON.stringify(health.topErrors)).not.toContain('Sandbox connection failed');
  });

  it('defers diagnostic lookups and counts distinct sessions without a duplicate query', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);

    const overviewSelect = jest.spyOn(db, 'select');
    const overviewExecute = jest.spyOn(db, 'execute');
    try {
      const health = await caller.admin.cloudAgentNext.getHealthOverview(interval());
      expect(health.topErrors.length).toBeGreaterThan(0);
      // Four aggregate queries only; diagnostics come from one batched execute.
      expect(overviewSelect).toHaveBeenCalledTimes(4);
      expect(overviewExecute).toHaveBeenCalledTimes(1);
    } finally {
      overviewSelect.mockRestore();
      overviewExecute.mockRestore();
    }

    const drilldownSelect = jest.spyOn(db, 'select');
    const drilldownExecute = jest.spyOn(db, 'execute');
    try {
      const sessions = await caller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        ...matchingError,
      });
      expect(sessions.totalSessions).toBe(1);
      // One windowed query returns the page, counts, and hydrated latest rows.
      expect(drilldownSelect).toHaveBeenCalledTimes(0);
      expect(drilldownExecute).toHaveBeenCalledTimes(1);
    } finally {
      drilldownSelect.mockRestore();
      drilldownExecute.mockRestore();
    }
  });

  it('bounds latest-run hydration to the page and returns empty results when no sessions match', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const {
      result: sessions,
      queries,
      executeQueries,
    } = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        ...matchingError,
      })
    );

    expect(sessions.totalSessions).toBe(1);
    expect(queries).toHaveLength(0);
    expect(executeQueries).toHaveLength(1);
    const sql = executeQueries[0].sql;
    expect(sql).toMatch(/ROW_NUMBER\(\)/i);
    expect(sql).toMatch(/COUNT\(\*\) OVER \(\)/i);
    expect(sql).toMatch(/\bLIMIT\b/i);
    expect(executeQueries[0].params).toContain(matchingError.code);

    const matchingStart = sql.search(/matching_sessions as \(/i);
    const pageStart = sql.search(/\bpage as \(/i);
    const latestStart = sql.search(/\blatest as \(/i);
    expect(matchingStart).toBeGreaterThanOrEqual(0);
    expect(pageStart).toBeGreaterThan(matchingStart);
    expect(latestStart).toBeGreaterThan(pageStart);
    const matchingQuery = sql.slice(matchingStart, pageStart);
    const pageQuery = sql.slice(pageStart, latestStart);
    const latestQuery = sql.slice(latestStart);
    for (const query of [matchingQuery, pageQuery]) {
      expect(query).not.toContain('error_message_redacted');
      expect(query).not.toContain('kilo_session_id');
      expect(query).not.toContain('sandbox_id');
      expect(query).not.toContain('message_id');
      expect(query).not.toContain('wrapper_run_id');
    }
    expect(latestQuery).toMatch(/JOIN\s+page\b/i);
    expect(latestQuery).toMatch(/page\.cloud_agent_session_id/i);

    const empty = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.listHealthErrorSessions({
        startDate: '2035-01-12T00:00:00.000Z',
        endDate: '2035-01-13T00:00:00.000Z',
        ...matchingError,
      })
    );

    expect(empty.result).toEqual({ totalSessions: 0, limit: 100, rows: [] });
    expect(empty.queries).toHaveLength(0);
    expect(empty.executeQueries).toHaveLength(1);
    expect(empty.executeQueries[0].sql).toMatch(/JOIN\s+page\b/i);
  });

  it('counts setup sessions in the same single query as the page without buffering diagnostics', async () => {
    const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
    const { result: sessions, queries } = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.listHealthErrorSessions({
        ...interval(),
        source: 'setup',
        stage: 'initial_admission',
        code: 'initial_admission_rejected',
        responsibility: 'unknown',
        reason: 'initial_admission_unknown',
      })
    );

    expect(sessions.totalSessions).toBe(1);
    expect(sessions.rows).toEqual([
      expect.objectContaining({
        cloudAgentSessionId: ids.setupFailed,
        diagnostic: 'Initial admission failed',
        matchingEvents: 1,
      }),
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/COUNT\(\*\) OVER/i);
    const subqueryStart = queries[0].sql.indexOf('from (select');
    const subqueryEnd = queries[0].sql.indexOf(') as', subqueryStart);
    expect(subqueryStart).toBeGreaterThanOrEqual(0);
    const setupPageQuery = queries[0].sql.slice(subqueryStart, subqueryEnd);
    expect(setupPageQuery).toMatch(/COUNT\(\*\) OVER/i);
    expect(setupPageQuery).not.toContain('error_message_redacted');
    expect(setupPageQuery).not.toContain('kilo_session_id');

    const empty = await captureSelectQueries(() =>
      caller.admin.cloudAgentNext.listHealthErrorSessions({
        startDate: '2035-01-12T00:00:00.000Z',
        endDate: '2035-01-13T00:00:00.000Z',
        source: 'setup',
        stage: 'initial_admission',
        code: 'initial_admission_rejected',
        responsibility: 'unknown',
        reason: 'initial_admission_unknown',
      })
    );

    expect(empty.result).toEqual({ totalSessions: 0, limit: 100, rows: [] });
    expect(empty.queries).toHaveLength(1);
    expect(empty.queries[0].sql).toMatch(/COUNT\(\*\) OVER/i);
  });
});
