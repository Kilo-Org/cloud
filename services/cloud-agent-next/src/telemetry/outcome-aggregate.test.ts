import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { eq } from 'drizzle-orm';
import {
  CLOUD_AGENT_FAILURE_NULL_DEFAULTS,
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
} from '@kilocode/app-shared/cloud-agent';
import { getWorkerDb } from '@kilocode/db/client';
import { cloud_agent_session_runs, cloud_agent_sessions } from '@kilocode/db/schema';
import { RUNTIME_HARNESSES } from '@kilocode/session-ingest-contracts';

const { getPgDbMock, loggerMock } = vi.hoisted(() => ({
  getPgDbMock: vi.fn(),
  loggerMock: {
    withFields: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../db/pg.js', () => ({ getPgDb: getPgDbMock }));
vi.mock('../logger.js', () => ({ logger: loggerMock }));

import {
  AGENT_EXECUTION_METRIC,
  AGENT_FAILURE_METRIC,
  AGENT_INTERRUPTION_METRIC,
  AGENT_SETUP_FAILURE_METRIC,
  COLLECTION_METRIC,
  PRODUCT_ORIGINS,
  RUNTIME_HARNESS_BUCKETS,
  assembleExecutionHeadlines,
  assembleFailureRows,
  assembleInterruptionRows,
  assembleSetupFailureRows,
  executionOutcomeWindow,
  readOutcomeAggregate,
  runCloudAgentOutcomeCollection,
  type OutcomeGeneration,
  type OutcomeRole,
  type ProductOrigin,
  type RunCountRow,
  type RuntimeHarnessBucket,
  type SessionSetupFailureRow,
} from './outcome-aggregate.js';

const window = { start: '2026-02-01T00:00:00.000Z', end: '2026-02-01T00:05:00.000Z' };
const retentionCutoffIso = '2025-11-03T00:10:00.000Z';

type QueryResult = unknown[] | Error;

function makeDb(results: QueryResult[]) {
  const selects: Array<Record<string, unknown>> = [];
  let transactionConfig: unknown;
  const tx = {
    select(fields: Record<string, unknown>) {
      selects.push(fields);
      const result = results.shift();
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        groupBy: () => chain,
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown): unknown {
          if (result instanceof Error) return reject(result);
          return resolve(result ?? []);
        },
      };
      return chain;
    },
  };
  const db = {
    transaction: vi.fn(
      async (operation: (transaction: typeof tx) => Promise<unknown>, config: unknown) => {
        transactionConfig = config;
        return operation(tx);
      }
    ),
  };
  return {
    db,
    selects,
    config: () => transactionConfig,
  };
}

function runRow(input: {
  generation: OutcomeGeneration;
  role: OutcomeRole;
  origin: ProductOrigin;
  runtimeHarness?: RuntimeHarnessBucket;
  status: 'completed' | 'failed' | 'interrupted' | 'queued' | 'accepted';
  responsibility?: string;
  runCount: number;
  failureStage?: string;
  failureCode?: string;
  failureReason?: string;
}): RunCountRow {
  return {
    generation: input.generation,
    role: input.role,
    origin: input.origin,
    runtimeHarness: input.runtimeHarness ?? 'kilo',
    status: input.status,
    responsibility: (input.responsibility ?? 'unknown') as RunCountRow['responsibility'],
    failureStage: input.failureStage ?? 'unknown',
    failureCode: input.failureCode ?? 'unclassified',
    failureReason: input.failureReason ?? 'unclassified',
    runCount: input.runCount,
  };
}

function setupRow(input: {
  generation: OutcomeGeneration;
  origin: ProductOrigin;
  failureStage: string;
  failureCode: string;
  failureCount: number;
}): SessionSetupFailureRow {
  return {
    generation: input.generation,
    origin: input.origin,
    failureStage: input.failureStage,
    failureCode: input.failureCode,
    failureCount: input.failureCount,
  };
}

const usageDb = () => getWorkerDb('postgres://unused:unused@localhost:0/unused');

class DatabaseError extends Error {
  readonly code: string;

  constructor(code: string) {
    super('private database detail');
    this.name = 'error';
    this.code = code;
  }
}

class DrizzleQueryError extends Error {
  constructor(cause: unknown) {
    super('private query detail');
    this.cause = cause;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  loggerMock.withFields.mockReturnValue(loggerMock);
});

describe('execution outcome window', () => {
  it('closes the 5-minute bucket two minutes before now', () => {
    expect(executionOutcomeWindow(new Date('2026-02-01T00:10:00.000Z'))).toEqual({
      start: '2026-02-01T00:00:00.000Z',
      end: '2026-02-01T00:05:00.000Z',
    });
  });

  it('advances one bucket only after the allowance crosses the next boundary', () => {
    expect(executionOutcomeWindow(new Date('2026-02-01T00:11:59.999Z'))).toEqual({
      start: '2026-02-01T00:00:00.000Z',
      end: '2026-02-01T00:05:00.000Z',
    });
    expect(executionOutcomeWindow(new Date('2026-02-01T00:12:00.000Z'))).toEqual({
      start: '2026-02-01T00:05:00.000Z',
      end: '2026-02-01T00:10:00.000Z',
    });
  });

  it('uses the scheduled slot for the window but wall time for observedAt', async () => {
    getPgDbMock.mockReturnValue(makeDb([[], []]).db);

    await runCloudAgentOutcomeCollection(
      {} as never,
      new Date('2026-02-01T00:17:20.000Z'),
      Date.parse('2026-02-01T00:10:42.000Z')
    );

    expect(loggerMock.withFields.mock.calls[0]?.[0]).toMatchObject({
      observedAt: '2026-02-01T00:17:20.000Z',
      windowStart: '2026-02-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:05:00.000Z',
    });
  });
});

describe('execution headline assembly', () => {
  it('emits every generation, role, origin and runtime harness with explicit zeros', () => {
    const headlines = assembleExecutionHeadlines([]);
    expect(headlines).toHaveLength(36);
    expect(
      headlines.map(
        row => `${row.generation}/${row.role}/${row.productOrigin}/${row.runtimeHarness}`
      )
    ).toEqual(
      [
        'legacy/initial/code-review',
        'legacy/initial/other',
        'legacy/initial/unknown',
        'legacy/follow_up/code-review',
        'legacy/follow_up/other',
        'legacy/follow_up/unknown',
        'control/initial/code-review',
        'control/initial/other',
        'control/initial/unknown',
        'control/follow_up/code-review',
        'control/follow_up/other',
        'control/follow_up/unknown',
      ].flatMap(cell => RUNTIME_HARNESS_BUCKETS.map(harness => `${cell}/${harness}`))
    );
    for (const headline of headlines) {
      expect(headline).toMatchObject({
        completed: 0,
        platformFailed: 0,
        providerFailed: 0,
        userFailed: 0,
        unknownFailed: 0,
        interrupted: 0,
      });
    }
  });

  it('sums each responsibility bucket and leaves interrupted outside the failure fields', () => {
    const headlines = assembleExecutionHeadlines([
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'code-review',
        status: 'completed',
        runCount: 3,
      }),
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'code-review',
        status: 'failed',
        responsibility: 'platform',
        runCount: 2,
        failureStage: 'pre_dispatch',
        failureCode: 'sandbox_connect_failed',
        failureReason: 'sandbox_connectivity',
      }),
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'code-review',
        status: 'failed',
        responsibility: 'provider',
        runCount: 1,
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        failureReason: 'provider_unavailable',
      }),
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'code-review',
        status: 'interrupted',
        responsibility: 'user',
        runCount: 4,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
        failureReason: 'user_interrupt',
      }),
    ]);

    const target = headlines.find(
      row =>
        row.generation === 'legacy' && row.role === 'initial' && row.productOrigin === 'code-review'
    );
    expect(target).toMatchObject({
      completed: 3,
      platformFailed: 2,
      providerFailed: 1,
      userFailed: 0,
      unknownFailed: 0,
      interrupted: 4,
    });
  });
});

describe('failure breakdown assembly', () => {
  it('keeps only non-zero failed groups and never a queued or interrupted row', () => {
    const rows = assembleFailureRows([
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'other',
        status: 'failed',
        responsibility: 'platform',
        runCount: 1,
        failureStage: 'pre_dispatch',
        failureCode: 'sandbox_connect_failed',
        failureReason: 'sandbox_connectivity',
      }),
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'other',
        status: 'failed',
        responsibility: 'platform',
        runCount: 0,
        failureStage: 'pre_dispatch',
        failureCode: 'sandbox_connect_failed',
        failureReason: 'sandbox_connectivity',
      }),
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'other',
        status: 'interrupted',
        responsibility: 'user',
        runCount: 7,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
        failureReason: 'user_interrupt',
      }),
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'other',
        status: 'completed',
        runCount: 5,
      }),
    ]);

    expect(rows).toEqual([
      {
        generation: 'legacy',
        role: 'initial',
        productOrigin: 'other',
        runtimeHarness: 'kilo',
        responsibility: 'platform',
        stage: 'pre_dispatch',
        code: 'sandbox_connect_failed',
        reason: 'sandbox_connectivity',
        count: 1,
      },
    ]);
  });

  it('normalizes unrecognized labels and merges rows that share emitted dimensions', () => {
    const cell = {
      generation: 'legacy',
      role: 'initial',
      origin: 'other',
      status: 'failed',
      responsibility: 'platform',
    } as const;
    const rows = assembleFailureRows([
      runRow({
        ...cell,
        runCount: 2,
        failureStage: 'arbitrary_stage',
        failureCode: 'arbitrary_code',
        failureReason: 'arbitrary_reason',
      }),
      runRow({
        ...cell,
        runCount: 3,
        failureStage: 'unknown',
        failureCode: 'unclassified',
        failureReason: 'unclassified',
      }),
      runRow({
        ...cell,
        runCount: 1,
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        failureReason: 'invalid_request',
      }),
    ]);

    expect(rows).toEqual([
      {
        generation: 'legacy',
        role: 'initial',
        productOrigin: 'other',
        runtimeHarness: 'kilo',
        responsibility: 'platform',
        stage: 'agent_activity',
        code: 'assistant_error',
        reason: 'invalid_request',
        count: 1,
      },
      {
        generation: 'legacy',
        role: 'initial',
        productOrigin: 'other',
        runtimeHarness: 'kilo',
        responsibility: 'platform',
        stage: 'unknown',
        code: 'unclassified',
        reason: 'unclassified',
        count: 5,
      },
    ]);
  });

  it('matches the responsibility sum to the headline for the same cell', () => {
    const runCounts: RunCountRow[] = [
      runRow({
        generation: 'control',
        role: 'follow_up',
        origin: 'unknown',
        status: 'failed',
        responsibility: 'provider',
        runCount: 3,
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        failureReason: 'provider_unavailable',
      }),
      runRow({
        generation: 'control',
        role: 'follow_up',
        origin: 'unknown',
        status: 'failed',
        responsibility: 'unknown',
        runCount: 2,
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        failureReason: 'assistant_unknown',
      }),
    ];

    const headline = assembleExecutionHeadlines(runCounts).find(
      row =>
        row.generation === 'control' && row.role === 'follow_up' && row.productOrigin === 'unknown'
    );
    const failures = assembleFailureRows(runCounts);
    expect(headline?.providerFailed).toBe(3);
    expect(headline?.unknownFailed).toBe(2);
    expect(failures.reduce((sum, row) => sum + row.count, 0)).toBe(
      (headline?.platformFailed ?? 0) +
        (headline?.providerFailed ?? 0) +
        (headline?.userFailed ?? 0) +
        (headline?.unknownFailed ?? 0)
    );
  });
});

describe('interruption breakdown assembly', () => {
  it('splits interrupted cells by responsibility and reason and leaves other statuses out', () => {
    const cell = { generation: 'control', role: 'initial', origin: 'other' } as const;
    const rows = assembleInterruptionRows([
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 6,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
      }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 3,
        failureStage: 'interruption',
        failureCode: 'system_interrupt',
      }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 1,
        failureStage: 'interruption',
        failureCode: 'container_shutdown',
      }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 1,
        failureStage: 'unknown',
        failureCode: 'unclassified',
      }),
      runRow({
        ...cell,
        status: 'failed',
        runCount: 9,
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        failureReason: 'rate_limited',
      }),
      runRow({ ...cell, status: 'completed', runCount: 4 }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 0,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
      }),
    ]);

    expect(
      rows.map(({ code, reason, responsibility, count }) => ({
        code,
        reason,
        responsibility,
        count,
      }))
    ).toEqual([
      {
        code: 'container_shutdown',
        reason: 'container_shutdown',
        responsibility: 'platform',
        count: 1,
      },
      {
        code: 'system_interrupt',
        reason: 'system_interrupt',
        responsibility: 'platform',
        count: 3,
      },
      { code: 'unclassified', reason: 'unclassified', responsibility: 'unknown', count: 1 },
      { code: 'user_interrupt', reason: 'user_interrupt', responsibility: 'user', count: 6 },
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        status: 'interrupted',
        generation: cell.generation,
        role: cell.role,
        productOrigin: cell.origin,
        runtimeHarness: 'kilo',
      });
    }
  });

  it('accounts for every interrupted turn the headline already counts', () => {
    const cell = { generation: 'control', role: 'initial', origin: 'other' } as const;
    const runCounts: RunCountRow[] = [
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 6,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
      }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 3,
        failureStage: 'interruption',
        failureCode: 'system_interrupt',
      }),
      runRow({ ...cell, status: 'completed', runCount: 5 }),
    ];

    const headline = assembleExecutionHeadlines(runCounts).find(
      row => row.generation === 'control' && row.role === 'initial' && row.productOrigin === 'other'
    );
    expect(headline?.interrupted).toBe(9);
    expect(assembleInterruptionRows(runCounts).reduce((sum, row) => sum + row.count, 0)).toBe(9);
    expect(headline?.completed).toBe(5);
  });

  it('sums stored rows that project to the same emitted interruption dimensions', () => {
    const cell = { generation: 'control', role: 'initial', origin: 'other' } as const;
    const runCounts: RunCountRow[] = [
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 2,
        failureStage: 'interruption',
        failureCode: 'user_interrupt',
      }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 3,
        responsibility: 'user',
        failureStage: 'unknown',
        failureCode: 'user_interrupt',
        failureReason: 'user_interrupt',
      }),
    ];

    const rows = assembleInterruptionRows(runCounts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      responsibility: 'user',
      code: 'user_interrupt',
      reason: 'user_interrupt',
      count: 5,
    });

    const headline = assembleExecutionHeadlines(runCounts).find(
      row => row.generation === 'control' && row.role === 'initial' && row.productOrigin === 'other'
    );
    expect(headline?.interrupted).toBe(5);
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(5);
  });

  it('reports an unrecognized stored code as unclassified instead of guessing an owner', () => {
    const [row] = assembleInterruptionRows([
      runRow({
        generation: 'legacy',
        role: 'initial',
        origin: 'unknown',
        status: 'interrupted',
        runCount: 2,
        failureStage: 'unknown',
        failureCode: 'removed_failure_code',
      }),
    ]);

    expect(row).toEqual({
      generation: 'legacy',
      role: 'initial',
      productOrigin: 'unknown',
      runtimeHarness: 'kilo',
      status: 'interrupted',
      responsibility: 'unknown',
      code: 'unclassified',
      reason: 'unclassified',
      count: 2,
    });
  });

  it('merges unrecognized interruption codes with the unclassified bucket', () => {
    const cell = { generation: 'legacy', role: 'initial', origin: 'unknown' } as const;
    const rows = assembleInterruptionRows([
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 2,
        failureStage: 'unknown',
        failureCode: 'removed_failure_code',
      }),
      runRow({
        ...cell,
        status: 'interrupted',
        runCount: 3,
        failureStage: 'unknown',
        failureCode: 'unclassified',
      }),
    ]);

    expect(rows).toEqual([
      {
        generation: 'legacy',
        role: 'initial',
        productOrigin: 'unknown',
        runtimeHarness: 'kilo',
        status: 'interrupted',
        responsibility: 'unknown',
        code: 'unclassified',
        reason: 'unclassified',
        count: 5,
      },
    ]);
  });
});

describe('runtime harness split', () => {
  it('keeps Kilo v1, v2 and unreported runs in separate headline and failure rows', () => {
    const cell = { generation: 'control', role: 'initial', origin: 'other' } as const;
    const runCounts: RunCountRow[] = [
      runRow({ ...cell, runtimeHarness: 'kilo', status: 'completed', runCount: 5 }),
      runRow({ ...cell, runtimeHarness: 'kilo2', status: 'completed', runCount: 2 }),
      runRow({
        ...cell,
        runtimeHarness: 'kilo2',
        status: 'failed',
        responsibility: 'platform',
        runCount: 1,
        failureStage: 'agent_activity',
        failureCode: 'assistant_error',
        failureReason: 'assistant_unknown',
      }),
      runRow({ ...cell, runtimeHarness: 'unknown', status: 'interrupted', runCount: 4 }),
    ];

    const headlines = assembleExecutionHeadlines(runCounts).filter(
      row =>
        row.generation === cell.generation &&
        row.role === cell.role &&
        row.productOrigin === cell.origin
    );
    expect(
      headlines.map(({ runtimeHarness, completed, platformFailed, interrupted }) => ({
        runtimeHarness,
        completed,
        platformFailed,
        interrupted,
      }))
    ).toEqual([
      { runtimeHarness: 'kilo', completed: 5, platformFailed: 0, interrupted: 0 },
      { runtimeHarness: 'kilo2', completed: 2, platformFailed: 1, interrupted: 0 },
      { runtimeHarness: 'unknown', completed: 0, platformFailed: 0, interrupted: 4 },
    ]);
    expect(assembleFailureRows(runCounts)).toEqual([
      expect.objectContaining({ runtimeHarness: 'kilo2', responsibility: 'platform', count: 1 }),
    ]);
  });
});

describe('setup failure assembly', () => {
  it('normalizes setup stage and code independently and merges normalized duplicates', () => {
    const rows = assembleSetupFailureRows([
      setupRow({
        generation: 'legacy',
        origin: 'code-review',
        failureStage: 'registration',
        failureCode: 'arbitrary_code',
        failureCount: 2,
      }),
      setupRow({
        generation: 'legacy',
        origin: 'code-review',
        failureStage: 'arbitrary_stage',
        failureCode: 'do_registration_rejected',
        failureCount: 3,
      }),
      setupRow({
        generation: 'legacy',
        origin: 'code-review',
        failureStage: 'arbitrary_stage',
        failureCode: 'arbitrary_code',
        failureCount: 4,
      }),
      setupRow({
        generation: 'legacy',
        origin: 'code-review',
        failureStage: 'unknown',
        failureCode: 'unclassified',
        failureCount: 5,
      }),
      setupRow({
        generation: 'legacy',
        origin: 'code-review',
        failureStage: 'registration',
        failureCode: 'do_registration_rejected',
        failureCount: 6,
      }),
    ]);

    expect(rows).toEqual([
      {
        generation: 'legacy',
        productOrigin: 'code-review',
        stage: 'registration',
        code: 'do_registration_rejected',
        count: 6,
      },
      {
        generation: 'legacy',
        productOrigin: 'code-review',
        stage: 'registration',
        code: 'unclassified',
        count: 2,
      },
      {
        generation: 'legacy',
        productOrigin: 'code-review',
        stage: 'unknown',
        code: 'do_registration_rejected',
        count: 3,
      },
      {
        generation: 'legacy',
        productOrigin: 'code-review',
        stage: 'unknown',
        code: 'unclassified',
        count: 9,
      },
    ]);
  });

  it('keeps generation and origin but never a role, and does not join the headline', () => {
    const rows = assembleSetupFailureRows([
      setupRow({
        generation: 'legacy',
        origin: 'code-review',
        failureStage: 'registration',
        failureCode: 'do_registration_rejected',
        failureCount: 2,
      }),
      setupRow({
        generation: 'legacy',
        origin: 'unknown',
        failureStage: 'registration',
        failureCode: 'do_registration_rejected',
        failureCount: 0,
      }),
    ]);

    expect(rows).toEqual([
      {
        generation: 'legacy',
        productOrigin: 'code-review',
        stage: 'registration',
        code: 'do_registration_rejected',
        count: 2,
      },
    ]);
    expect(rows[0]).not.toHaveProperty('role');
  });
});

describe('cloud agent outcome aggregate wiring', () => {
  it('runs two queries on one read-only repeatable-read transaction', async () => {
    const fake = makeDb([[], []]);

    const aggregate = await readOutcomeAggregate(fake.db as never, {
      window,
      retentionCutoff: retentionCutoffIso,
    });

    expect(fake.db.transaction).toHaveBeenCalledTimes(1);
    expect(fake.config()).toEqual({ isolationLevel: 'repeatable read', accessMode: 'read only' });
    expect(fake.selects).toHaveLength(2);
    expect(aggregate).toEqual({ runCounts: [], sessionSetupFailures: [] });
  });

  it('derives the generation prefix, role, origin label and unknown bucket from exact SQL predicates', async () => {
    const fake = makeDb([[], []]);
    await readOutcomeAggregate(fake.db as never, { window, retentionCutoff: retentionCutoffIso });

    const [runSelect, setupSelect] = fake.selects;
    const render = (expression: SQL) =>
      usageDb()
        .select({ expression })
        .from(cloud_agent_session_runs)
        .innerJoin(
          cloud_agent_sessions,
          eq(
            cloud_agent_sessions.cloud_agent_session_id,
            cloud_agent_session_runs.cloud_agent_session_id
          )
        )
        .toSQL();

    const role = render(runSelect.role as SQL);
    expect(role.sql).toMatch(
      /"cloud_agent_session_runs"\."message_id" = "cloud_agent_sessions"\."initial_message_id"/
    );

    const generation = render(runSelect.generation as SQL);
    expect(generation.sql).toMatch(
      /left\("cloud_agent_session_runs"\."cloud_agent_session_id", \$1\) = \$2/
    );
    expect(generation.params).toEqual([10, 'workspace_']);

    const responsibility = render(runSelect.responsibility as SQL);
    expect(responsibility.sql).toContain('"failure_responsibility" is null');
    expect(responsibility.sql).toContain(
      `"failure_responsibility" not in ('platform', 'provider', 'user')`
    );

    const origin = render(runSelect.origin as SQL);
    expect(origin.sql).toContain(`"cli_sessions_v2"."created_on_platform" = 'code-review'`);
    expect(origin.sql).toContain(`then 'code-review'`);
    expect(origin.sql).toContain(`then 'unknown'`);
    expect(origin.sql).toContain(`else 'other' end`);
    expect(origin.sql).not.toContain('codeReview');

    const code = render(runSelect.failureCode as SQL);
    expect(code.sql).toContain('coalesce("cloud_agent_session_runs"."failure_code", ');
    expect(code.sql).toContain("'unclassified'");

    const reason = render(runSelect.failureReason as SQL);
    expect(reason.sql).toContain('coalesce("cloud_agent_session_runs"."failure_reason", ');

    const runtimeHarness = render(runSelect.runtimeHarness as SQL);
    expect(runtimeHarness.sql).toContain(
      `"cloud_agent_session_runs"."container"->>'runtimeHarness' in ('kilo', 'kilo2')`
    );
    expect(runtimeHarness.sql).toContain(`else 'unknown' end`);

    const setupGeneration = render(setupSelect.generation as SQL);
    expect(setupGeneration.sql).toMatch(
      /left\("cloud_agent_sessions"\."cloud_agent_session_id", \$1\) = \$2/
    );
    expect(setupSelect).not.toHaveProperty('role');
    expect(setupSelect).not.toHaveProperty('status');
  });

  it('rejects when the second query fails after the first succeeds', async () => {
    const fake = makeDb([[], new Error('setup query failed')]);

    await expect(
      readOutcomeAggregate(fake.db as never, { window, retentionCutoff: retentionCutoffIso })
    ).rejects.toThrow('setup query failed');
    expect(fake.selects).toHaveLength(2);
  });
});

describe('runCloudAgentOutcomeCollection emission', () => {
  it('emits exactly 36 zero agent_execution rows for one closed bucket and no failure rows', async () => {
    getPgDbMock.mockReturnValue(makeDb([[], []]).db);

    await runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'));

    expect(loggerMock.info).toHaveBeenCalledTimes(36);
    expect(loggerMock.error).not.toHaveBeenCalled();
    const records = loggerMock.withFields.mock.calls.map(
      ([fields]) => fields as Record<string, unknown>
    );
    expect(records).toHaveLength(36);
    for (const record of records) {
      expect(record.metric).toBe(AGENT_EXECUTION_METRIC);
      expect(record.observedAt).toBe('2026-02-01T00:10:00.000Z');
      expect(record.windowStart).toBe('2026-02-01T00:00:00.000Z');
      expect(record.windowEnd).toBe('2026-02-01T00:05:00.000Z');
      expect(record).toMatchObject({
        completed: 0,
        platformFailed: 0,
        providerFailed: 0,
        userFailed: 0,
        unknownFailed: 0,
        interrupted: 0,
      });
      expect(record).not.toHaveProperty('environment');
      expect(record).not.toHaveProperty('settled');
      expect(record).not.toHaveProperty('generations');
    }
  });

  it('logs one matching agent_failure row and keeps zero breakdowns omitted', async () => {
    getPgDbMock.mockReturnValue(
      makeDb([
        [
          runRow({
            generation: 'legacy',
            role: 'initial',
            origin: 'code-review',
            status: 'failed',
            responsibility: 'platform',
            runCount: 1,
            failureStage: 'pre_dispatch',
            failureCode: 'sandbox_connect_failed',
            failureReason: 'sandbox_connectivity',
          }),
          runRow({
            generation: 'legacy',
            role: 'initial',
            origin: 'other',
            status: 'failed',
            responsibility: 'platform',
            runCount: 0,
            failureStage: 'pre_dispatch',
            failureCode: 'sandbox_connect_failed',
            failureReason: 'sandbox_connectivity',
          }),
        ],
        [],
      ]).db
    );

    await runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'));

    const records = loggerMock.withFields.mock.calls.map(
      ([fields]) => fields as Record<string, unknown>
    );
    const headline = records.find(
      record =>
        record.metric === AGENT_EXECUTION_METRIC &&
        record.generation === 'legacy' &&
        record.role === 'initial' &&
        record.productOrigin === 'code-review'
    );
    expect(headline?.platformFailed).toBe(1);
    const failureRows = records.filter(record => record.metric === AGENT_FAILURE_METRIC);
    expect(failureRows).toHaveLength(1);
    expect(failureRows[0]).toEqual({
      metric: AGENT_FAILURE_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      windowStart: '2026-02-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:05:00.000Z',
      generation: 'legacy',
      role: 'initial',
      productOrigin: 'code-review',
      runtimeHarness: 'kilo',
      responsibility: 'platform',
      stage: 'pre_dispatch',
      code: 'sandbox_connect_failed',
      reason: 'sandbox_connectivity',
      count: 1,
    });
  });

  it('emits one agent_interruption row per interrupted cell and leaves the headline unchanged', async () => {
    getPgDbMock.mockReturnValue(
      makeDb([
        [
          runRow({
            generation: 'control',
            role: 'initial',
            origin: 'other',
            status: 'interrupted',
            runCount: 6,
            failureStage: 'interruption',
            failureCode: 'user_interrupt',
          }),
          runRow({
            generation: 'control',
            role: 'initial',
            origin: 'other',
            status: 'interrupted',
            runCount: 3,
            failureStage: 'interruption',
            failureCode: 'system_interrupt',
          }),
          runRow({
            generation: 'control',
            role: 'initial',
            origin: 'other',
            status: 'completed',
            runCount: 5,
          }),
        ],
        [],
      ]).db
    );

    await runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'));

    const records = loggerMock.withFields.mock.calls.map(
      ([fields]) => fields as Record<string, unknown>
    );
    const interruptions = records.filter(record => record.metric === AGENT_INTERRUPTION_METRIC);
    expect(interruptions).toEqual([
      {
        metric: AGENT_INTERRUPTION_METRIC,
        observedAt: '2026-02-01T00:10:00.000Z',
        windowStart: '2026-02-01T00:00:00.000Z',
        windowEnd: '2026-02-01T00:05:00.000Z',
        generation: 'control',
        role: 'initial',
        productOrigin: 'other',
        runtimeHarness: 'kilo',
        status: 'interrupted',
        responsibility: 'platform',
        code: 'system_interrupt',
        reason: 'system_interrupt',
        count: 3,
      },
      {
        metric: AGENT_INTERRUPTION_METRIC,
        observedAt: '2026-02-01T00:10:00.000Z',
        windowStart: '2026-02-01T00:00:00.000Z',
        windowEnd: '2026-02-01T00:05:00.000Z',
        generation: 'control',
        role: 'initial',
        productOrigin: 'other',
        runtimeHarness: 'kilo',
        status: 'interrupted',
        responsibility: 'user',
        code: 'user_interrupt',
        reason: 'user_interrupt',
        count: 6,
      },
    ]);
    const headline = records.find(
      record =>
        record.metric === AGENT_EXECUTION_METRIC &&
        record.generation === 'control' &&
        record.role === 'initial' &&
        record.productOrigin === 'other'
    );
    expect(headline).toMatchObject({
      completed: 5,
      platformFailed: 0,
      providerFailed: 0,
      userFailed: 0,
      unknownFailed: 0,
      interrupted: 9,
    });
  });

  it('emits a setup failure without a role and does not add it to the headline', async () => {
    getPgDbMock.mockReturnValue(
      makeDb([
        [
          runRow({
            generation: 'legacy',
            role: 'initial',
            origin: 'code-review',
            status: 'completed',
            runCount: 3,
          }),
        ],
        [
          setupRow({
            generation: 'legacy',
            origin: 'code-review',
            failureStage: 'registration',
            failureCode: 'do_registration_rejected',
            failureCount: 1,
          }),
        ],
      ]).db
    );

    await runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'));

    const records = loggerMock.withFields.mock.calls.map(
      ([fields]) => fields as Record<string, unknown>
    );
    const setupRows = records.filter(record => record.metric === AGENT_SETUP_FAILURE_METRIC);
    expect(setupRows).toHaveLength(1);
    expect(setupRows[0]).toEqual({
      metric: AGENT_SETUP_FAILURE_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      windowStart: '2026-02-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:05:00.000Z',
      generation: 'legacy',
      productOrigin: 'code-review',
      stage: 'registration',
      code: 'do_registration_rejected',
      count: 1,
    });
    const headlines = records.filter(record => record.metric === AGENT_EXECUTION_METRIC);
    expect(headlines).toHaveLength(36);
    const headline = headlines.find(
      record =>
        record.generation === 'legacy' &&
        record.role === 'initial' &&
        record.productOrigin === 'code-review'
    );
    expect(headline?.completed).toBe(3);
    expect(headline?.platformFailed).toBe(0);
  });

  it('logs one collection row and no counts when the second query throws', async () => {
    getPgDbMock.mockReturnValue(makeDb([[], new Error('setup query failed')]).db);

    await expect(
      runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'))
    ).resolves.toBeUndefined();

    expect(loggerMock.info).not.toHaveBeenCalled();
    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    const record = loggerMock.withFields.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(record).toEqual({
      metric: COLLECTION_METRIC,
      collector: AGENT_EXECUTION_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
      errorName: 'Error',
    });
  });

  it('logs bounded SQLSTATE diagnostics for a wrapped PostgreSQL collection failure', async () => {
    getPgDbMock.mockReturnValue(makeDb([[], new DrizzleQueryError(new DatabaseError('57014'))]).db);

    await expect(
      runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'))
    ).resolves.toBeUndefined();

    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    const record = loggerMock.withFields.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(record).toEqual({
      metric: COLLECTION_METRIC,
      collector: AGENT_EXECUTION_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
      errorName: 'DrizzleQueryError',
      sqlState: '57014',
    });
    expect(JSON.stringify(loggerMock.withFields.mock.calls)).not.toContain('private');
  });

  it('omits sqlState for a non-PostgreSQL socket collection failure', async () => {
    const cause = Object.assign(new Error('socket secret'), { code: 'EPIPE' });
    getPgDbMock.mockReturnValue(makeDb([[], new DrizzleQueryError(cause)]).db);

    await expect(
      runCloudAgentOutcomeCollection({} as never, new Date('2026-02-01T00:10:00.000Z'))
    ).resolves.toBeUndefined();

    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    const record = loggerMock.withFields.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(record).toEqual({
      metric: COLLECTION_METRIC,
      collector: AGENT_EXECUTION_METRIC,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
      errorName: 'DrizzleQueryError',
    });
    expect(JSON.stringify(loggerMock.withFields.mock.calls)).not.toContain('secret');
  });
});

describe('product origin vocabulary', () => {
  it('uses stored labels in the documented order', () => {
    expect([...PRODUCT_ORIGINS]).toEqual(['code-review', 'other', 'unknown']);
  });
});

describe('shared enum derivation', () => {
  it('derives runtime harness buckets from the canonical harness list', () => {
    expect([...RUNTIME_HARNESS_BUCKETS]).toEqual([...RUNTIME_HARNESSES, 'unknown']);
  });

  it('derives SQL predicates from the canonical enum arrays', async () => {
    const fake = makeDb([[], []]);
    await readOutcomeAggregate(fake.db as never, { window, retentionCutoff: retentionCutoffIso });

    const [runSelect, setupSelect] = fake.selects;
    const render = (expression: SQL) =>
      usageDb()
        .select({ expression })
        .from(cloud_agent_session_runs)
        .innerJoin(
          cloud_agent_sessions,
          eq(
            cloud_agent_sessions.cloud_agent_session_id,
            cloud_agent_session_runs.cloud_agent_session_id
          )
        )
        .toSQL();

    const quoted = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');
    const knownResponsibilities = CLOUD_AGENT_FAILURE_RESPONSIBILITIES.filter(
      responsibility => responsibility !== 'unknown'
    );

    const responsibility = render(runSelect.responsibility as SQL);
    expect(responsibility.sql).toContain(
      `"failure_responsibility" not in (${quoted(knownResponsibilities)})`
    );

    const runStage = render(runSelect.failureStage as SQL);
    expect(runStage.sql).toContain(
      `coalesce("cloud_agent_session_runs"."failure_stage", '${CLOUD_AGENT_FAILURE_NULL_DEFAULTS.run.stage}')`
    );
    const setupStage = render(setupSelect.failureStage as SQL);
    expect(setupStage.sql).toContain(
      `coalesce("cloud_agent_sessions"."failure_stage", '${CLOUD_AGENT_FAILURE_NULL_DEFAULTS.setup.stage}')`
    );

    const runtimeHarness = render(runSelect.runtimeHarness as SQL);
    expect(runtimeHarness.sql).toContain(
      `"cloud_agent_session_runs"."container"->>'runtimeHarness' in (${quoted(RUNTIME_HARNESSES)})`
    );
  });
});
