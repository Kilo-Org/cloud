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
import * as z from 'zod';
import {
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
  CloudAgentFailureReasonSchema,
  CloudAgentFailureResponsibilitySchema,
  type CloudAgentFailureResponsibility,
} from '@kilocode/worker-utils/cloud-agent-failure';

const MAX_INTERVAL_MS = 90 * 24 * 60 * 60 * 1000;
const HEALTH_ERROR_SESSION_LIMIT = 100;
const healthErrorSourceSchema = z.enum(['setup', 'run']);
const healthResponsibilityFilterSchema = z.enum(['all', ...CLOUD_AGENT_FAILURE_RESPONSIBILITIES]);
const intervalShape = { startDate: z.string().datetime(), endDate: z.string().datetime() };

function hasAscendingInterval(input: { startDate: string; endDate: string }) {
  return new Date(input.startDate).getTime() < new Date(input.endDate).getTime();
}

function hasBoundedInterval(input: { startDate: string; endDate: string }) {
  return new Date(input.endDate).getTime() - new Date(input.startDate).getTime() <= MAX_INTERVAL_MS;
}

const HealthOverviewFilterSchema = z
  .object({ ...intervalShape, responsibility: healthResponsibilityFilterSchema.default('all') })
  .refine(input => hasAscendingInterval(input), {
    message: 'Start date must be before end date',
    path: ['endDate'],
  })
  .refine(input => hasBoundedInterval(input), {
    message: 'Date interval cannot exceed 90 days',
    path: ['endDate'],
  });
const HealthErrorSessionsFilterSchema = z
  .object({
    ...intervalShape,
    source: healthErrorSourceSchema,
    stage: z.string().trim().min(1).max(100),
    code: z.string().trim().min(1).max(100),
    responsibility: CloudAgentFailureResponsibilitySchema,
    reason: CloudAgentFailureReasonSchema,
  })
  .refine(input => hasAscendingInterval(input), {
    message: 'Start date must be before end date',
    path: ['endDate'],
  })
  .refine(input => hasBoundedInterval(input), {
    message: 'Date interval cannot exceed 90 days',
    path: ['endDate'],
  });
type IntervalFilter = { startDate: string; endDate: string };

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

function eqOrNullDefault(column: SQLWrapper, value: string, nullDefault: string): SQL {
  return value === nullDefault
    ? sql`(${column} = ${value} OR ${column} IS NULL)`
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

function terminalRunIntervalConditions(input: IntervalFilter): SQL[] {
  return [
    gte(cloud_agent_session_runs.terminal_at, input.startDate),
    lt(cloud_agent_session_runs.terminal_at, input.endDate),
    retainedSessionCondition(),
  ];
}

type HealthError = {
  source: 'setup' | 'run';
  stage: string;
  code: string;
  responsibility: CloudAgentFailureResponsibility;
  reason: z.infer<typeof CloudAgentFailureReasonSchema>;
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

export const adminCloudAgentNextRouter = createTRPCRouter({
  getHealthOverview: adminProcedure.input(HealthOverviewFilterSchema).query(async ({ input }) => {
    const sessionStage = sql<string>`COALESCE(${cloud_agent_sessions.failure_stage}, 'unclassified')`;
    const sessionCode = sql<string>`COALESCE(${cloud_agent_sessions.failure_code}, 'unclassified')`;
    const runStage = sql<string>`COALESCE(${cloud_agent_session_runs.failure_stage}, 'unknown')`;
    const runCode = sql<string>`COALESCE(${cloud_agent_session_runs.failure_code}, 'unclassified')`;
    const sessionResponsibility = sql<CloudAgentFailureResponsibility>`COALESCE(${cloud_agent_sessions.failure_responsibility}, 'unknown')`;
    const sessionReason = sql<
      z.infer<typeof CloudAgentFailureReasonSchema>
    >`COALESCE(${cloud_agent_sessions.failure_reason}, 'unclassified')`;
    const runResponsibility = sql<CloudAgentFailureResponsibility>`COALESCE(${cloud_agent_session_runs.failure_responsibility}, 'unknown')`;
    const runReason = sql<
      z.infer<typeof CloudAgentFailureReasonSchema>
    >`COALESCE(${cloud_agent_session_runs.failure_reason}, 'unclassified')`;
    const selectedRunResponsibility =
      input.responsibility === 'all'
        ? undefined
        : eqOrNullDefault(
            cloud_agent_session_runs.failure_responsibility,
            input.responsibility,
            'unknown'
          );
    const [summaryRows, setupRows, runErrorRows, sessionCountRows] = await Promise.all([
      db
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
        .where(and(...terminalRunIntervalConditions(input))),
      db
        .select({
          stage: sessionStage,
          code: sessionCode,
          responsibility: sessionResponsibility,
          reason: sessionReason,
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
            retainedSessionCondition()
          )
        )
        .groupBy(sessionStage, sessionCode, sessionResponsibility, sessionReason)
        .orderBy(sessionStage, sessionCode, sessionResponsibility, sessionReason),
      db
        .select({
          stage: runStage,
          code: runCode,
          responsibility: runResponsibility,
          reason: runReason,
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
            selectedRunResponsibility,
            ...terminalRunIntervalConditions(input)
          )
        )
        .groupBy(runStage, runCode, runResponsibility, runReason),
      db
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
        ),
    ]);
    const row = summaryRows[0];
    const summary = {
      completedRuns: count(row?.completed),
      failedRuns: count(row?.failed),
      interruptedRuns: count(row?.interrupted),
      sessionsObserved: count(sessionCountRows[0]?.sessionsObserved),
      setupFailures: 0,
      platformFailures: count(row?.platformFailures),
      providerFailures: count(row?.providerFailures),
      userFailures: count(row?.userFailures),
      unknownFailures: count(row?.unknownFailures),
      runFailureRate: null as number | null,
      setupFailureRate: null as number | null,
    };
    const setupErrors: HealthError[] = [];
    for (const setupRow of setupRows) {
      const occurrences = count(setupRow.count);
      summary.setupFailures += occurrences;
      if (setupRow.responsibility === 'platform') summary.platformFailures += occurrences;
      else if (setupRow.responsibility === 'provider') summary.providerFailures += occurrences;
      else if (setupRow.responsibility === 'user') summary.userFailures += occurrences;
      else summary.unknownFailures += occurrences;
      if (input.responsibility !== 'all' && setupRow.responsibility !== input.responsibility) {
        continue;
      }
      setupErrors.push({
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
    const errors = [
      ...setupErrors,
      ...runErrorRows.map(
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
      ),
    ].sort(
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
    const latestDiagnostics = new Map<string, string>();
    if (topErrors.length > 0) {
      const branches = topErrors.map((error, index) => {
        if (error.source === 'setup') {
          const setupWhere = and(
            eqOrNullDefault(cloud_agent_sessions.failure_stage, error.stage, 'unclassified'),
            eqOrNullDefault(cloud_agent_sessions.failure_code, error.code, 'unclassified'),
            eqOrNullDefault(
              cloud_agent_sessions.failure_responsibility,
              error.responsibility,
              'unknown'
            ),
            eqOrNullDefault(cloud_agent_sessions.failure_reason, error.reason, 'unclassified'),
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
          eqOrNullDefault(cloud_agent_session_runs.failure_stage, error.stage, 'unknown'),
          eqOrNullDefault(cloud_agent_session_runs.failure_code, error.code, 'unclassified'),
          eqOrNullDefault(
            cloud_agent_session_runs.failure_responsibility,
            error.responsibility,
            'unknown'
          ),
          eqOrNullDefault(cloud_agent_session_runs.failure_reason, error.reason, 'unclassified'),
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
    const topErrorsWithDiagnostics = topErrors.map(error => ({
      ...error,
      latestDiagnostic:
        latestDiagnostics.get(
          diagnosticKey(error.source, error.stage, error.code, error.responsibility, error.reason)
        ) ?? null,
    }));
    summary.runFailureRate = failureRate(summary.failedRuns, summary.completedRuns);
    summary.setupFailureRate = ratio(summary.setupFailures, summary.sessionsObserved);
    return { summary, topErrors: topErrorsWithDiagnostics, errorTotals };
  }),

  listHealthErrorSessions: adminProcedure
    .input(HealthErrorSessionsFilterSchema)
    .query(async ({ input }) => {
      if (input.source === 'setup') {
        const where = and(
          eqOrNullDefault(cloud_agent_sessions.failure_stage, input.stage, 'unclassified'),
          eqOrNullDefault(cloud_agent_sessions.failure_code, input.code, 'unclassified'),
          eqOrNullDefault(
            cloud_agent_sessions.failure_responsibility,
            input.responsibility,
            'unknown'
          ),
          eqOrNullDefault(cloud_agent_sessions.failure_reason, input.reason, 'unclassified'),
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
        eqOrNullDefault(cloud_agent_session_runs.failure_stage, input.stage, 'unknown'),
        eqOrNullDefault(cloud_agent_session_runs.failure_code, input.code, 'unclassified'),
        eqOrNullDefault(
          cloud_agent_session_runs.failure_responsibility,
          input.responsibility,
          'unknown'
        ),
        eqOrNullDefault(cloud_agent_session_runs.failure_reason, input.reason, 'unclassified'),
        ...terminalRunIntervalConditions(input)
      );
      const pageTerminalAt = sql<string>`MAX(${cloud_agent_session_runs.terminal_at})`;
      const [totalRows, pageRows] = await Promise.all([
        db
          .select({
            total: sql<number>`COUNT(DISTINCT ${cloud_agent_session_runs.cloud_agent_session_id})`,
          })
          .from(cloud_agent_session_runs)
          .innerJoin(
            cloud_agent_sessions,
            eq(
              cloud_agent_session_runs.cloud_agent_session_id,
              cloud_agent_sessions.cloud_agent_session_id
            )
          )
          .where(where),
        db
          .select({
            cloudAgentSessionId: cloud_agent_session_runs.cloud_agent_session_id,
            occurredAt: pageTerminalAt.as('occurred_at'),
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
          .orderBy(desc(pageTerminalAt), desc(cloud_agent_session_runs.cloud_agent_session_id))
          .limit(HEALTH_ERROR_SESSION_LIMIT),
      ]);
      const totalSessions = count(totalRows[0]?.total);
      if (pageRows.length === 0) {
        return { totalSessions, limit: HEALTH_ERROR_SESSION_LIMIT, rows: [] };
      }
      const pageSessionIds = pageRows.map(row => row.cloudAgentSessionId);
      const matchingEventsBySession = new Map(
        pageRows.map(row => [row.cloudAgentSessionId, count(row.matchingEvents)])
      );
      const latestMatchingRuns = db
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
        )
        .as('latest_matching_runs');
      const rows = await db
        .select({
          cloudAgentSessionId: latestMatchingRuns.cloudAgentSessionId,
          kiloSessionId: latestMatchingRuns.kiloSessionId,
          sandboxId: latestMatchingRuns.sandboxId,
          messageId: latestMatchingRuns.messageId,
          wrapperRunId: latestMatchingRuns.wrapperRunId,
          diagnostic: latestMatchingRuns.diagnostic,
          diagnosticExpiresAt: latestMatchingRuns.diagnosticExpiresAt,
          occurredAt: latestMatchingRuns.occurredAt,
        })
        .from(latestMatchingRuns)
        .orderBy(desc(latestMatchingRuns.occurredAt), desc(latestMatchingRuns.cloudAgentSessionId));
      return {
        totalSessions,
        limit: HEALTH_ERROR_SESSION_LIMIT,
        rows: rows.map(row => ({
          cloudAgentSessionId: row.cloudAgentSessionId,
          kiloSessionId: row.kiloSessionId,
          sandboxId: row.sandboxId,
          messageId: row.messageId,
          wrapperRunId: row.wrapperRunId,
          diagnostic: row.diagnostic,
          diagnosticExpiresAt: nullableIso(row.diagnosticExpiresAt),
          occurredAt: nullableIso(row.occurredAt),
          lastSeen: nullableIso(row.occurredAt),
          matchingEvents: matchingEventsBySession.get(row.cloudAgentSessionId) ?? 1,
        })),
      };
    }),
});
