import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_session_runs, cloud_agent_sessions } from '@kilocode/db/schema';
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import {
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
  type CloudAgentFailureReason,
  type CloudAgentFailureResponsibility,
} from '@kilocode/worker-utils/cloud-agent-failure';
import {
  HEALTH_ERROR_NULL_DEFAULTS,
  HealthErrorSessionsFilterSchema,
  HealthIntervalFilterSchema,
  HealthOverviewFilterSchema,
  type CloudAgentFailureResponsibilityFilter,
  type CloudAgentHealthError,
  type CloudAgentHealthInterval,
} from '@/app/admin/api/cloud-agent-next/health-query-input';

const HEALTH_ERROR_SESSION_LIMIT = 100;

function iso(value: string): string {
  return new Date(value).toISOString();
}

function nullableIso(value: string | null | undefined): string | null {
  return value ? iso(value) : null;
}

function count(value: number | string | null | undefined): number {
  return Number(value) || 0;
}

function retainedSessionCondition(): SQL {
  return gtCreatedAtRetentionWindow();
}

function diagnosticNotExpired(expiresAt: SQLWrapper): SQL {
  return sql`${expiresAt} > now()`;
}

type NullColumnDefault = 'unknown' | 'unclassified';

const KNOWN_FAILURE_RESPONSIBILITIES = CLOUD_AGENT_FAILURE_RESPONSIBILITIES.filter(
  responsibility => responsibility !== 'unknown'
);

function coalesceNullDefault<TReturn extends string>(
  column: SQLWrapper,
  nullDefault: NullColumnDefault
): SQL<TReturn> {
  return sql<TReturn>`COALESCE(${column}, ${sql.raw(`'${nullDefault}'`)})`;
}

function eqOrNullDefault(column: SQLWrapper, value: string, nullDefault: string): SQL {
  return value === nullDefault
    ? sql`(${column} = ${value} OR ${column} IS NULL)`
    : sql`${column} = ${value}`;
}

const KNOWN_FAILURE_RESPONSIBILITIES_SQL = sql.join(
  KNOWN_FAILURE_RESPONSIBILITIES.map(responsibility => sql.raw(`'${responsibility}'`)),
  sql`, `
);

function normalizedResponsibilitySql(column: SQLWrapper): SQL<CloudAgentFailureResponsibility> {
  return sql<CloudAgentFailureResponsibility>`CASE WHEN ${column} IN (${KNOWN_FAILURE_RESPONSIBILITIES_SQL}) THEN ${column} ELSE 'unknown' END`;
}

function eqNormalizedResponsibility(
  column: SQLWrapper,
  value: CloudAgentFailureResponsibility
): SQL {
  return value === 'unknown'
    ? sql`(${column} IS NULL OR ${column} NOT IN (${KNOWN_FAILURE_RESPONSIBILITIES_SQL}))`
    : sql`${column} = ${value}`;
}

function diagnosticKey(
  source: HealthError['source'],
  stage: string,
  code: string,
  responsibility: string,
  reason: string
): string {
  return [source, stage, code, responsibility, reason].join('\u0000');
}

function gtCreatedAtRetentionWindow(): SQL {
  return sql`${cloud_agent_sessions.created_at} > now() - interval '90 days'`;
}

function terminalRunIntervalConditions(input: CloudAgentHealthInterval): SQL[] {
  return [
    gte(cloud_agent_session_runs.terminal_at, input.startDate),
    lt(cloud_agent_session_runs.terminal_at, input.endDate),
    retainedSessionCondition(),
  ];
}

type HealthError = CloudAgentHealthError & {
  count: number;
  affectedSessions: number;
  knownSandboxes: number;
  sessionsWithoutSandbox: number;
  latestDiagnostic: string | null;
};

function failureRate(failures: number, completed: number): number | null {
  const denominator = failures + completed;
  return denominator === 0 ? null : failures / denominator;
}

function ratio(part: number, total: number): number | null {
  return total === 0 ? null : part / total;
}

type HealthSummaryRow = {
  completed: number | string | null | undefined;
  failed: number | string | null | undefined;
  interrupted: number | string | null | undefined;
  platformFailures: number | string | null | undefined;
  providerFailures: number | string | null | undefined;
  userFailures: number | string | null | undefined;
  unknownFailures: number | string | null | undefined;
};

type SetupAggregateRow = {
  stage: string;
  code: string;
  responsibility: CloudAgentFailureResponsibility;
  reason: CloudAgentFailureReason;
  count: number | string | null | undefined;
  knownSandboxes: number | string | null | undefined;
  sessionsWithoutSandbox: number | string | null | undefined;
};

type RunAggregateRow = {
  stage: string;
  code: string;
  responsibility: CloudAgentFailureResponsibility;
  reason: CloudAgentFailureReason;
  count: number | string | null | undefined;
  affectedSessions: number | string | null | undefined;
  knownSandboxes: number | string | null | undefined;
  sessionsWithoutSandbox: number | string | null | undefined;
};

type HealthSummary = {
  completedRuns: number;
  failedRuns: number;
  interruptedRuns: number;
  sessionsObserved: number;
  setupFailures: number;
  platformFailures: number;
  providerFailures: number;
  userFailures: number;
  unknownFailures: number;
  runFailureRate: number | null;
  setupFailureRate: number | null;
};

const responsibilitySummaryKeys = {
  platform: 'platformFailures',
  provider: 'providerFailures',
  user: 'userFailures',
  unknown: 'unknownFailures',
} as const satisfies Record<
  CloudAgentFailureResponsibility,
  'platformFailures' | 'providerFailures' | 'userFailures' | 'unknownFailures'
>;

function sessionErrorColumns() {
  return {
    stage: coalesceNullDefault<string>(
      cloud_agent_sessions.failure_stage,
      HEALTH_ERROR_NULL_DEFAULTS.setup.stage
    ),
    code: coalesceNullDefault<string>(
      cloud_agent_sessions.failure_code,
      HEALTH_ERROR_NULL_DEFAULTS.setup.code
    ),
    responsibility: normalizedResponsibilitySql(cloud_agent_sessions.failure_responsibility),
    reason: coalesceNullDefault<CloudAgentFailureReason>(
      cloud_agent_sessions.failure_reason,
      HEALTH_ERROR_NULL_DEFAULTS.setup.reason
    ),
  };
}

function runErrorColumns() {
  return {
    stage: coalesceNullDefault<string>(
      cloud_agent_session_runs.failure_stage,
      HEALTH_ERROR_NULL_DEFAULTS.run.stage
    ),
    code: coalesceNullDefault<string>(
      cloud_agent_session_runs.failure_code,
      HEALTH_ERROR_NULL_DEFAULTS.run.code
    ),
    responsibility: normalizedResponsibilitySql(cloud_agent_session_runs.failure_responsibility),
    reason: coalesceNullDefault<CloudAgentFailureReason>(
      cloud_agent_session_runs.failure_reason,
      HEALTH_ERROR_NULL_DEFAULTS.run.reason
    ),
  };
}

function summaryQuery(input: CloudAgentHealthInterval) {
  const runResponsibility = normalizedResponsibilitySql(
    cloud_agent_session_runs.failure_responsibility
  );
  return db
    .select({
      completed: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'completed')`,
      failed: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'failed')`,
      interrupted: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'interrupted')`,
      platformFailures: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'failed' AND ${runResponsibility} = 'platform')`,
      providerFailures: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'failed' AND ${runResponsibility} = 'provider')`,
      userFailures: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'failed' AND ${runResponsibility} = 'user')`,
      unknownFailures: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_session_runs.status} = 'failed' AND ${runResponsibility} = 'unknown')`,
    })
    .from(cloud_agent_session_runs)
    .innerJoin(
      cloud_agent_sessions,
      eq(
        cloud_agent_session_runs.cloud_agent_session_id,
        cloud_agent_sessions.cloud_agent_session_id
      )
    )
    .where(and(...terminalRunIntervalConditions(input)));
}

function setupResponsibilityCountsQuery(input: CloudAgentHealthInterval) {
  const sessionResponsibility = normalizedResponsibilitySql(
    cloud_agent_sessions.failure_responsibility
  );
  return db
    .select({
      responsibility: sessionResponsibility,
      count: sql<number>`COUNT(*)`,
    })
    .from(cloud_agent_sessions)
    .where(
      and(
        isNotNull(cloud_agent_sessions.failure_at),
        gte(cloud_agent_sessions.failure_at, input.startDate),
        lt(cloud_agent_sessions.failure_at, input.endDate),
        retainedSessionCondition()
      )
    )
    .groupBy(sessionResponsibility);
}

function setupErrorRowsQuery(
  input: CloudAgentHealthInterval,
  responsibility: CloudAgentFailureResponsibilityFilter
) {
  const columns = sessionErrorColumns();
  const selectedResponsibility =
    responsibility === 'all'
      ? undefined
      : eqNormalizedResponsibility(cloud_agent_sessions.failure_responsibility, responsibility);
  return db
    .select({
      ...columns,
      count: sql<number>`COUNT(*)`,
      knownSandboxes: sql<number>`COUNT(DISTINCT ${cloud_agent_sessions.sandbox_id})`,
      sessionsWithoutSandbox: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_sessions.sandbox_id} IS NULL)`,
    })
    .from(cloud_agent_sessions)
    .where(
      and(
        isNotNull(cloud_agent_sessions.failure_at),
        gte(cloud_agent_sessions.failure_at, input.startDate),
        lt(cloud_agent_sessions.failure_at, input.endDate),
        retainedSessionCondition(),
        selectedResponsibility
      )
    )
    .groupBy(columns.stage, columns.code, columns.responsibility, columns.reason)
    .orderBy(columns.stage, columns.code, columns.responsibility, columns.reason);
}

function runErrorRowsQuery(
  input: CloudAgentHealthInterval,
  responsibility: CloudAgentFailureResponsibilityFilter
) {
  const columns = runErrorColumns();
  const selectedResponsibility =
    responsibility === 'all'
      ? undefined
      : eqNormalizedResponsibility(cloud_agent_session_runs.failure_responsibility, responsibility);
  return db
    .select({
      ...columns,
      count: sql<number>`COUNT(*)`,
      affectedSessions: sql<number>`COUNT(DISTINCT ${cloud_agent_session_runs.cloud_agent_session_id})`,
      knownSandboxes: sql<number>`COUNT(DISTINCT ${cloud_agent_sessions.sandbox_id})`,
      sessionsWithoutSandbox: sql<number>`COUNT(DISTINCT ${cloud_agent_session_runs.cloud_agent_session_id}) FILTER (WHERE ${cloud_agent_sessions.sandbox_id} IS NULL)`,
    })
    .from(cloud_agent_session_runs)
    .innerJoin(
      cloud_agent_sessions,
      eq(
        cloud_agent_session_runs.cloud_agent_session_id,
        cloud_agent_sessions.cloud_agent_session_id
      )
    )
    .where(
      and(
        eq(cloud_agent_session_runs.status, 'failed'),
        selectedResponsibility,
        ...terminalRunIntervalConditions(input)
      )
    )
    .groupBy(columns.stage, columns.code, columns.responsibility, columns.reason);
}

function sessionCountQuery(input: CloudAgentHealthInterval) {
  return db
    .select({ sessionsObserved: sql<number>`COUNT(*)` })
    .from(cloud_agent_sessions)
    .where(
      and(
        // Setup rate denominator: sessions exposed to setup in the window —
        // created in it, or whose session-level setup failure occurred in it.
        // The failure set (failure_at) is always a subset of this population.
        or(
          and(
            gte(cloud_agent_sessions.created_at, input.startDate),
            lt(cloud_agent_sessions.created_at, input.endDate)
          ),
          and(
            gte(cloud_agent_sessions.failure_at, input.startDate),
            lt(cloud_agent_sessions.failure_at, input.endDate)
          )
        ),
        retainedSessionCondition()
      )
    );
}

function buildHealthSummary(
  summaryRow: HealthSummaryRow | undefined,
  setupRows: ReadonlyArray<{
    responsibility: CloudAgentFailureResponsibility;
    count: number | string | null | undefined;
  }>,
  sessionsObserved: number | string | null | undefined
): HealthSummary {
  const summary: HealthSummary = {
    completedRuns: count(summaryRow?.completed),
    failedRuns: count(summaryRow?.failed),
    interruptedRuns: count(summaryRow?.interrupted),
    sessionsObserved: count(sessionsObserved),
    setupFailures: 0,
    platformFailures: count(summaryRow?.platformFailures),
    providerFailures: count(summaryRow?.providerFailures),
    userFailures: count(summaryRow?.userFailures),
    unknownFailures: count(summaryRow?.unknownFailures),
    runFailureRate: null,
    setupFailureRate: null,
  };
  for (const setupRow of setupRows) {
    const occurrences = count(setupRow.count);
    summary.setupFailures += occurrences;
    summary[responsibilitySummaryKeys[setupRow.responsibility]] += occurrences;
  }
  summary.runFailureRate = failureRate(summary.failedRuns, summary.completedRuns);
  summary.setupFailureRate = ratio(summary.setupFailures, summary.sessionsObserved);
  return summary;
}

function setupErrorRowsToErrors(
  setupRows: ReadonlyArray<SetupAggregateRow>,
  responsibility: CloudAgentFailureResponsibilityFilter
): HealthError[] {
  const errors: HealthError[] = [];
  for (const setupRow of setupRows) {
    if (responsibility !== 'all' && setupRow.responsibility !== responsibility) {
      continue;
    }
    const occurrences = count(setupRow.count);
    errors.push({
      source: 'setup',
      stage: setupRow.stage,
      code: setupRow.code,
      responsibility: setupRow.responsibility,
      reason: setupRow.reason,
      count: occurrences,
      affectedSessions: occurrences,
      knownSandboxes: count(setupRow.knownSandboxes),
      sessionsWithoutSandbox: count(setupRow.sessionsWithoutSandbox),
      latestDiagnostic: null,
    });
  }
  return errors;
}

function runErrorRowsToErrors(runRows: ReadonlyArray<RunAggregateRow>): HealthError[] {
  return runRows.map(
    runRow =>
      ({
        source: 'run',
        stage: runRow.stage,
        code: runRow.code,
        responsibility: runRow.responsibility,
        reason: runRow.reason,
        count: count(runRow.count),
        affectedSessions: count(runRow.affectedSessions),
        knownSandboxes: count(runRow.knownSandboxes),
        sessionsWithoutSandbox: count(runRow.sessionsWithoutSandbox),
        latestDiagnostic: null,
      }) satisfies HealthError
  );
}

function rankTopErrors(setupErrors: HealthError[], runErrors: HealthError[]) {
  const errors = [...setupErrors, ...runErrors].sort(
    (left, right) =>
      right.count - left.count ||
      left.source.localeCompare(right.source) ||
      left.stage.localeCompare(right.stage) ||
      left.code.localeCompare(right.code) ||
      left.reason.localeCompare(right.reason)
  );
  const topErrors = errors.slice(0, 10);
  const errorTotals = {
    groups: errors.length,
    events: errors.reduce((total, error) => total + error.count, 0),
  };
  return { topErrors, errorTotals };
}

async function attachLatestDiagnostics(
  topErrors: HealthError[],
  input: CloudAgentHealthInterval
): Promise<HealthError[]> {
  const latestDiagnostics = new Map<string, string>();
  if (topErrors.length > 0) {
    const branches = topErrors.map((error, index) => {
      if (error.source === 'setup') {
        const setupWhere = and(
          eqOrNullDefault(
            cloud_agent_sessions.failure_stage,
            error.stage,
            HEALTH_ERROR_NULL_DEFAULTS.setup.stage
          ),
          eqOrNullDefault(
            cloud_agent_sessions.failure_code,
            error.code,
            HEALTH_ERROR_NULL_DEFAULTS.setup.code
          ),
          eqNormalizedResponsibility(
            cloud_agent_sessions.failure_responsibility,
            error.responsibility
          ),
          eqOrNullDefault(
            cloud_agent_sessions.failure_reason,
            error.reason,
            HEALTH_ERROR_NULL_DEFAULTS.setup.reason
          ),
          isNotNull(cloud_agent_sessions.failure_at),
          gte(cloud_agent_sessions.failure_at, input.startDate),
          lt(cloud_agent_sessions.failure_at, input.endDate),
          retainedSessionCondition(),
          diagnosticNotExpired(cloud_agent_sessions.error_expires_at)
        );
        return sql`SELECT ${index}::int AS index, (
          SELECT ${cloud_agent_sessions.error_message_redacted}
          FROM ${cloud_agent_sessions}
          WHERE ${setupWhere}
          ORDER BY ${desc(cloud_agent_sessions.failure_at)}, ${desc(cloud_agent_sessions.cloud_agent_session_id)}
          LIMIT 1
        ) AS diagnostic`;
      }
      const runWhere = and(
        eq(cloud_agent_session_runs.status, 'failed'),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_stage,
          error.stage,
          HEALTH_ERROR_NULL_DEFAULTS.run.stage
        ),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_code,
          error.code,
          HEALTH_ERROR_NULL_DEFAULTS.run.code
        ),
        eqNormalizedResponsibility(
          cloud_agent_session_runs.failure_responsibility,
          error.responsibility
        ),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_reason,
          error.reason,
          HEALTH_ERROR_NULL_DEFAULTS.run.reason
        ),
        ...terminalRunIntervalConditions(input),
        diagnosticNotExpired(cloud_agent_session_runs.error_expires_at)
      );
      return sql`SELECT ${index}::int AS index, (
        SELECT ${cloud_agent_session_runs.error_message_redacted}
        FROM ${cloud_agent_session_runs}
        INNER JOIN ${cloud_agent_sessions}
          ON ${cloud_agent_session_runs.cloud_agent_session_id} = ${cloud_agent_sessions.cloud_agent_session_id}
        WHERE ${runWhere}
        ORDER BY ${desc(cloud_agent_session_runs.terminal_at)}, ${desc(cloud_agent_session_runs.message_id)}, ${desc(cloud_agent_session_runs.cloud_agent_session_id)}
        LIMIT 1
      ) AS diagnostic`;
    });
    const { rows: diagnosticRows } = await db.execute<{
      index: number;
      diagnostic: string | null;
    }>(sql`${sql.join(branches, sql` UNION ALL `)}`);
    for (const diagnosticRow of diagnosticRows) {
      if (!diagnosticRow.diagnostic) continue;
      const error = topErrors[Number(diagnosticRow.index)];
      if (!error) continue;
      latestDiagnostics.set(
        diagnosticKey(error.source, error.stage, error.code, error.responsibility, error.reason),
        diagnosticRow.diagnostic
      );
    }
  }
  return topErrors.map(error => ({
    ...error,
    latestDiagnostic:
      latestDiagnostics.get(
        diagnosticKey(error.source, error.stage, error.code, error.responsibility, error.reason)
      ) ?? null,
  }));
}

export const adminCloudAgentNextRouter = createTRPCRouter({
  getHealthOverview: adminProcedure.input(HealthOverviewFilterSchema).query(async ({ input }) => {
    const [summaryRows, setupRows, runErrorRows, sessionCountRows] = await Promise.all([
      summaryQuery(input),
      setupErrorRowsQuery(input, 'all'),
      runErrorRowsQuery(input, input.responsibility),
      sessionCountQuery(input),
    ]);
    const summary = buildHealthSummary(
      summaryRows[0],
      setupRows,
      sessionCountRows[0]?.sessionsObserved
    );
    const { topErrors, errorTotals } = rankTopErrors(
      setupErrorRowsToErrors(setupRows, input.responsibility),
      runErrorRowsToErrors(runErrorRows)
    );
    const topErrorsWithDiagnostics = await attachLatestDiagnostics(topErrors, input);
    return { summary, topErrors: topErrorsWithDiagnostics, errorTotals };
  }),

  getHealthSummary: adminProcedure.input(HealthIntervalFilterSchema).query(async ({ input }) => {
    const [summaryRows, setupResponsibilityRows, sessionCountRows] = await Promise.all([
      summaryQuery(input),
      setupResponsibilityCountsQuery(input),
      sessionCountQuery(input),
    ]);
    return buildHealthSummary(
      summaryRows[0],
      setupResponsibilityRows,
      sessionCountRows[0]?.sessionsObserved
    );
  }),

  getHealthTopErrors: adminProcedure.input(HealthOverviewFilterSchema).query(async ({ input }) => {
    const [setupRows, runErrorRows] = await Promise.all([
      setupErrorRowsQuery(input, input.responsibility),
      runErrorRowsQuery(input, input.responsibility),
    ]);
    const { topErrors, errorTotals } = rankTopErrors(
      setupErrorRowsToErrors(setupRows, input.responsibility),
      runErrorRowsToErrors(runErrorRows)
    );
    const topErrorsWithDiagnostics = await attachLatestDiagnostics(topErrors, input);
    return { topErrors: topErrorsWithDiagnostics, errorTotals };
  }),

  listHealthErrorSessions: adminProcedure
    .input(HealthErrorSessionsFilterSchema)
    .query(async ({ input }) => {
      if (input.source === 'setup') {
        const where = and(
          eqOrNullDefault(
            cloud_agent_sessions.failure_stage,
            input.stage,
            HEALTH_ERROR_NULL_DEFAULTS.setup.stage
          ),
          eqOrNullDefault(
            cloud_agent_sessions.failure_code,
            input.code,
            HEALTH_ERROR_NULL_DEFAULTS.setup.code
          ),
          eqNormalizedResponsibility(
            cloud_agent_sessions.failure_responsibility,
            input.responsibility
          ),
          eqOrNullDefault(
            cloud_agent_sessions.failure_reason,
            input.reason,
            HEALTH_ERROR_NULL_DEFAULTS.setup.reason
          ),
          isNotNull(cloud_agent_sessions.failure_at),
          gte(cloud_agent_sessions.failure_at, input.startDate),
          lt(cloud_agent_sessions.failure_at, input.endDate),
          retainedSessionCondition()
        );
        const [totals, rows] = await Promise.all([
          db
            .select({ total: sql<number>`COUNT(*)` })
            .from(cloud_agent_sessions)
            .where(where),
          db
            .select({
              cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id,
              kiloSessionId: cloud_agent_sessions.kilo_session_id,
              sandboxId: cloud_agent_sessions.sandbox_id,
              messageId: cloud_agent_sessions.initial_message_id,
              diagnostic: sql<
                string | null
              >`CASE WHEN ${diagnosticNotExpired(cloud_agent_sessions.error_expires_at)} THEN ${cloud_agent_sessions.error_message_redacted} ELSE NULL END`,
              diagnosticExpiresAt: cloud_agent_sessions.error_expires_at,
              occurredAt: cloud_agent_sessions.failure_at,
            })
            .from(cloud_agent_sessions)
            .where(where)
            .orderBy(
              desc(cloud_agent_sessions.failure_at),
              desc(cloud_agent_sessions.cloud_agent_session_id)
            )
            .limit(HEALTH_ERROR_SESSION_LIMIT),
        ]);
        return {
          totalSessions: count(totals[0]?.total),
          limit: HEALTH_ERROR_SESSION_LIMIT,
          rows: rows.map(row => ({
            cloudAgentSessionId: row.cloudAgentSessionId,
            kiloSessionId: row.kiloSessionId,
            sandboxId: row.sandboxId,
            messageId: row.messageId,
            wrapperRunId: null,
            diagnostic: row.diagnostic,
            diagnosticExpiresAt: nullableIso(row.diagnosticExpiresAt),
            occurredAt: nullableIso(row.occurredAt),
            lastSeen: nullableIso(row.occurredAt),
            matchingEvents: 1,
          })),
        };
      }

      const where = and(
        eq(cloud_agent_session_runs.status, 'failed'),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_stage,
          input.stage,
          HEALTH_ERROR_NULL_DEFAULTS.run.stage
        ),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_code,
          input.code,
          HEALTH_ERROR_NULL_DEFAULTS.run.code
        ),
        eqNormalizedResponsibility(
          cloud_agent_session_runs.failure_responsibility,
          input.responsibility
        ),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_reason,
          input.reason,
          HEALTH_ERROR_NULL_DEFAULTS.run.reason
        ),
        ...terminalRunIntervalConditions(input)
      );
      const distinctSessionCounts = db
        .select({ cloudAgentSessionId: cloud_agent_session_runs.cloud_agent_session_id })
        .from(cloud_agent_session_runs)
        .innerJoin(
          cloud_agent_sessions,
          eq(
            cloud_agent_session_runs.cloud_agent_session_id,
            cloud_agent_sessions.cloud_agent_session_id
          )
        )
        .where(where)
        .groupBy(cloud_agent_session_runs.cloud_agent_session_id)
        .as('distinct_matching_sessions');
      const [pageRows, totalRows] = await Promise.all([
        db
          .select({
            cloudAgentSessionId: cloud_agent_session_runs.cloud_agent_session_id,
            occurredAt: sql<string>`MAX(${cloud_agent_session_runs.terminal_at})`.as('occurred_at'),
            matchingEvents: sql<number>`COUNT(*)`.as('matching_events'),
          })
          .from(cloud_agent_session_runs)
          .innerJoin(
            cloud_agent_sessions,
            eq(
              cloud_agent_session_runs.cloud_agent_session_id,
              cloud_agent_sessions.cloud_agent_session_id
            )
          )
          .where(where)
          .groupBy(cloud_agent_session_runs.cloud_agent_session_id)
          .orderBy(
            sql`MAX(${cloud_agent_session_runs.terminal_at}) DESC`,
            desc(cloud_agent_session_runs.cloud_agent_session_id)
          )
          .limit(HEALTH_ERROR_SESSION_LIMIT),
        db.select({ total: sql<number>`COUNT(*)` }).from(distinctSessionCounts),
      ]);
      const totalSessions = count(totalRows[0]?.total);
      if (pageRows.length === 0) {
        return { totalSessions, limit: HEALTH_ERROR_SESSION_LIMIT, rows: [] };
      }
      const pageSessionIds = pageRows.map(row => row.cloudAgentSessionId);
      const hydratedRows = await db
        .selectDistinctOn([cloud_agent_session_runs.cloud_agent_session_id], {
          cloudAgentSessionId: cloud_agent_session_runs.cloud_agent_session_id,
          kiloSessionId: cloud_agent_sessions.kilo_session_id,
          sandboxId: cloud_agent_sessions.sandbox_id,
          messageId: cloud_agent_session_runs.message_id,
          wrapperRunId: cloud_agent_session_runs.wrapper_run_id,
          diagnostic: sql<
            string | null
          >`CASE WHEN ${diagnosticNotExpired(cloud_agent_session_runs.error_expires_at)} THEN ${cloud_agent_session_runs.error_message_redacted} ELSE NULL END`.as(
            'diagnostic'
          ),
          diagnosticExpiresAt: cloud_agent_session_runs.error_expires_at,
          occurredAt: cloud_agent_session_runs.terminal_at,
        })
        .from(cloud_agent_session_runs)
        .innerJoin(
          cloud_agent_sessions,
          eq(
            cloud_agent_session_runs.cloud_agent_session_id,
            cloud_agent_sessions.cloud_agent_session_id
          )
        )
        .where(and(where, inArray(cloud_agent_session_runs.cloud_agent_session_id, pageSessionIds)))
        .orderBy(
          cloud_agent_session_runs.cloud_agent_session_id,
          desc(cloud_agent_session_runs.terminal_at),
          desc(cloud_agent_session_runs.message_id)
        );
      const hydratedBySessionId = new Map(
        hydratedRows.map(row => [row.cloudAgentSessionId, row] as const)
      );
      return {
        totalSessions,
        limit: HEALTH_ERROR_SESSION_LIMIT,
        rows: pageRows.flatMap(page => {
          const row = hydratedBySessionId.get(page.cloudAgentSessionId);
          if (!row) return [];
          return [
            {
              cloudAgentSessionId: row.cloudAgentSessionId,
              kiloSessionId: row.kiloSessionId,
              sandboxId: row.sandboxId,
              messageId: row.messageId,
              wrapperRunId: row.wrapperRunId,
              diagnostic: row.diagnostic,
              diagnosticExpiresAt: nullableIso(row.diagnosticExpiresAt),
              occurredAt: nullableIso(row.occurredAt),
              lastSeen: nullableIso(row.occurredAt),
              matchingEvents: count(page.matchingEvents),
            },
          ];
        }),
      };
    }),
});
