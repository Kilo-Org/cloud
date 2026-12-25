import { and, eq, gt, gte, lt, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_session_runs,
  cloud_agent_sessions,
  type CloudAgentSessionRunStatus,
} from '@kilocode/db/schema';
import { RUNTIME_HARNESSES } from '@kilocode/session-ingest-contracts';
import {
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
  CloudAgentFailureCodeSchema,
  classifyCloudAgentFailure,
  type CloudAgentFailureReason,
  type CloudAgentFailureResponsibility,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { getPgDb } from '../db/pg.js';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
import { CONTROL_PLANE_SESSION_PREFIX } from '../session-identity.js';
import { retentionCutoff } from './report-store.js';

// Provisional: not yet measured against production reporting lag.
export const REPORTING_DELAY_ALLOWANCE_MS = 2 * 60 * 1000;
export const OUTCOME_BUCKET_MINUTES = 5;
const OUTCOME_BUCKET_MS = OUTCOME_BUCKET_MINUTES * 60 * 1000;

export const EXPECTED_GENERATIONS = ['legacy', 'control'] as const;
export const EXPECTED_ROLES = ['initial', 'follow_up'] as const;
export const PRODUCT_ORIGINS = ['code-review', 'other', 'unknown'] as const;
/** The Kilo runtime that ran the turn; `unknown` covers runs without a reported runtime. */
export const RUNTIME_HARNESS_BUCKETS = [...RUNTIME_HARNESSES, 'unknown'] as const;

export const AGENT_EXECUTION_METRIC = 'agent_execution';
export const AGENT_FAILURE_METRIC = 'agent_failure';
export const AGENT_SETUP_FAILURE_METRIC = 'agent_setup_failure';
export const AGENT_INTERRUPTION_METRIC = 'agent_interruption';
export const AGENT_OPEN_METRIC = 'agent_open';
export const COLLECTION_METRIC = 'collection';

const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERROR_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const CAUSE_DEPTH = 5;

function readErrorProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function readOwnErrorProperty(value: object, key: string): unknown {
  try {
    return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
}

function boundedErrorName(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CLASS_NAME.test(value) ? value : undefined;
}

function errorOwnName(value: object): string | undefined {
  return boundedErrorName(readOwnErrorProperty(value, 'name'));
}

function errorConstructorName(value: object): string | undefined {
  const constructor = readErrorProperty(value, 'constructor');
  if (typeof constructor !== 'function') return undefined;
  return boundedErrorName(readErrorProperty(constructor, 'name'));
}

function errorClassName(value: object): string | undefined {
  const ownName = errorOwnName(value);
  const constructorName = errorConstructorName(value);
  if (ownName === 'error' && constructorName === 'DatabaseError') return constructorName;
  if (!(value instanceof Error)) return ownName;
  if (ownName === undefined || ownName === 'Error') return constructorName ?? ownName;
  return ownName;
}

function isPgDatabaseError(value: object): boolean {
  return errorConstructorName(value) === 'DatabaseError' || errorOwnName(value) === 'DatabaseError';
}

/**
 * Bounded error attribution for collection failure logs: only the class name and
 * a PostgreSQL SQLSTATE from a bounded cause chain, never messages or SQL.
 */
export function collectionErrorFields(error: unknown): {
  errorClass: string;
  sqlState?: string;
} {
  let errorClass: string | undefined;
  let sqlState: string | undefined;
  const seen = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < CAUSE_DEPTH && current !== null && typeof current === 'object' && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    if (errorClass === undefined) errorClass = errorClassName(current);
    if (sqlState === undefined && isPgDatabaseError(current)) {
      const code = readOwnErrorProperty(current, 'code');
      if (typeof code === 'string' && SQLSTATE.test(code)) sqlState = code;
    }
    current = readErrorProperty(current, 'cause');
  }
  const resolvedErrorClass = errorClass ?? 'Error';
  return sqlState
    ? { errorClass: resolvedErrorClass, sqlState }
    : { errorClass: resolvedErrorClass };
}

export type OutcomeGeneration = (typeof EXPECTED_GENERATIONS)[number];
export type OutcomeRole = (typeof EXPECTED_ROLES)[number];
export type ProductOrigin = (typeof PRODUCT_ORIGINS)[number];
export type RuntimeHarnessBucket = (typeof RUNTIME_HARNESS_BUCKETS)[number];
export type FailureResponsibility = CloudAgentFailureResponsibility;

export type OutcomeWindow = { start: string; end: string };

export type RunCountRow = {
  generation: OutcomeGeneration;
  role: OutcomeRole;
  origin: ProductOrigin;
  runtimeHarness: RuntimeHarnessBucket;
  status: CloudAgentSessionRunStatus;
  responsibility: FailureResponsibility;
  failureStage: string;
  failureCode: string;
  failureReason: string;
  runCount: number;
};

export type SessionSetupFailureRow = {
  generation: OutcomeGeneration;
  origin: ProductOrigin;
  failureStage: string;
  failureCode: string;
  failureCount: number;
};

export type OutcomeAggregate = {
  runCounts: RunCountRow[];
  sessionSetupFailures: SessionSetupFailureRow[];
};

export type AgentExecutionHeadline = {
  generation: OutcomeGeneration;
  role: OutcomeRole;
  productOrigin: ProductOrigin;
  runtimeHarness: RuntimeHarnessBucket;
  completed: number;
  platformFailed: number;
  providerFailed: number;
  userFailed: number;
  unknownFailed: number;
  interrupted: number;
};

export type AgentFailureRow = {
  generation: OutcomeGeneration;
  role: OutcomeRole;
  productOrigin: ProductOrigin;
  runtimeHarness: RuntimeHarnessBucket;
  responsibility: FailureResponsibility;
  stage: string;
  code: string;
  reason: string;
  count: number;
};

/**
 * One interrupted-run cell. `agent_execution` reports only how many turns were
 * interrupted, so this metric carries the interruption reason the run row
 * already stores and the responsibility the classifier assigns to it. It is
 * additive diagnostics: it never reclassifies an interruption and never joins
 * the completed-and-failed denominator.
 */
export type AgentInterruptionRow = {
  generation: OutcomeGeneration;
  role: OutcomeRole;
  productOrigin: ProductOrigin;
  runtimeHarness: RuntimeHarnessBucket;
  status: 'interrupted';
  responsibility: FailureResponsibility;
  code: string;
  reason: CloudAgentFailureReason;
  count: number;
};

export type AgentSetupFailureRecord = {
  generation: OutcomeGeneration;
  productOrigin: ProductOrigin;
  stage: string;
  code: string;
  count: number;
};

type DatabaseTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

export const originBucketExpression: SQL<ProductOrigin> = sql<ProductOrigin>`case when ${cli_sessions_v2.created_on_platform} = 'code-review' then 'code-review' when ${cli_sessions_v2.created_on_platform} is null or ${cli_sessions_v2.created_on_platform} = 'unknown' then 'unknown' else 'other' end`;

const KNOWN_FAILURE_RESPONSIBILITIES = CLOUD_AGENT_FAILURE_RESPONSIBILITIES.filter(
  responsibility => responsibility !== 'unknown'
);

function sqlStringList(values: readonly string[]): SQL {
  return sql.raw(values.map(value => `'${value.replaceAll("'", "''")}'`).join(', '));
}

const unknownResponsibilityCondition: SQL = sql`(${cloud_agent_session_runs.failure_responsibility} is null or ${cloud_agent_session_runs.failure_responsibility} not in (${sqlStringList(KNOWN_FAILURE_RESPONSIBILITIES)}))`;

export function generationExpression(sessionId: AnyColumn): SQL<OutcomeGeneration> {
  return sql<OutcomeGeneration>`case when left(${sessionId}, ${CONTROL_PLANE_SESSION_PREFIX.length}) = ${CONTROL_PLANE_SESSION_PREFIX} then 'control' else 'legacy' end`;
}

const runtimeHarnessExpression: SQL<RuntimeHarnessBucket> = sql<RuntimeHarnessBucket>`case when ${cloud_agent_session_runs.container}->>'runtimeHarness' in (${sqlStringList(RUNTIME_HARNESSES)}) then ${cloud_agent_session_runs.container}->>'runtimeHarness' else 'unknown' end`;

const roleExpression: SQL<OutcomeRole> = sql<OutcomeRole>`case when ${cloud_agent_session_runs.message_id} = ${cloud_agent_sessions.initial_message_id} then 'initial' else 'follow_up' end`;

const responsibilityBucketExpression: SQL<FailureResponsibility> = sql<FailureResponsibility>`case when ${unknownResponsibilityCondition} then 'unknown' else ${cloud_agent_session_runs.failure_responsibility} end`;

const runFailureStageExpression: SQL<string> = sql<string>`coalesce(${cloud_agent_session_runs.failure_stage}, 'unknown')`;
const runFailureCodeExpression: SQL<string> = sql<string>`coalesce(${cloud_agent_session_runs.failure_code}, 'unclassified')`;
const runFailureReasonExpression: SQL<string> = sql<string>`coalesce(${cloud_agent_session_runs.failure_reason}, 'unclassified')`;
const sessionFailureStageExpression: SQL<string> = sql<string>`coalesce(${cloud_agent_sessions.failure_stage}, 'unknown')`;
const sessionFailureCodeExpression: SQL<string> = sql<string>`coalesce(${cloud_agent_sessions.failure_code}, 'unclassified')`;

function retainedWindow(
  timeColumn: AnyColumn,
  window: OutcomeWindow,
  retentionCutoffIso: string
): SQL {
  return (
    and(
      gte(timeColumn, window.start),
      lt(timeColumn, window.end),
      gt(cloud_agent_sessions.created_at, retentionCutoffIso)
    ) ?? sql`true`
  );
}

function readRunCounts(
  tx: DatabaseTransaction,
  window: OutcomeWindow,
  retentionCutoffIso: string
): Promise<RunCountRow[]> {
  return tx
    .select({
      generation: generationExpression(cloud_agent_session_runs.cloud_agent_session_id),
      role: roleExpression,
      origin: originBucketExpression,
      runtimeHarness: runtimeHarnessExpression,
      status: cloud_agent_session_runs.status,
      responsibility: responsibilityBucketExpression,
      failureStage: runFailureStageExpression,
      failureCode: runFailureCodeExpression,
      failureReason: runFailureReasonExpression,
      runCount: sql<number>`count(*)::int`,
    })
    .from(cloud_agent_session_runs)
    .innerJoin(
      cloud_agent_sessions,
      eq(
        cloud_agent_sessions.cloud_agent_session_id,
        cloud_agent_session_runs.cloud_agent_session_id
      )
    )
    .leftJoin(
      cli_sessions_v2,
      eq(cli_sessions_v2.cloud_agent_session_id, cloud_agent_sessions.cloud_agent_session_id)
    )
    .where(retainedWindow(cloud_agent_session_runs.terminal_at, window, retentionCutoffIso))
    .groupBy(sql`1`, sql`2`, sql`3`, sql`4`, sql`5`, sql`6`, sql`7`, sql`8`, sql`9`);
}

function readSessionSetupFailures(
  tx: DatabaseTransaction,
  window: OutcomeWindow,
  retentionCutoffIso: string
): Promise<SessionSetupFailureRow[]> {
  return tx
    .select({
      generation: generationExpression(cloud_agent_sessions.cloud_agent_session_id),
      origin: originBucketExpression,
      failureStage: sessionFailureStageExpression,
      failureCode: sessionFailureCodeExpression,
      failureCount: sql<number>`count(*)::int`,
    })
    .from(cloud_agent_sessions)
    .leftJoin(
      cli_sessions_v2,
      eq(cli_sessions_v2.cloud_agent_session_id, cloud_agent_sessions.cloud_agent_session_id)
    )
    .where(retainedWindow(cloud_agent_sessions.failure_at, window, retentionCutoffIso))
    .groupBy(sql`1`, sql`2`, sql`3`, sql`4`);
}

export function executionOutcomeWindow(now: Date): OutcomeWindow {
  const endMs =
    Math.floor((now.getTime() - REPORTING_DELAY_ALLOWANCE_MS) / OUTCOME_BUCKET_MS) *
    OUTCOME_BUCKET_MS;
  return {
    start: new Date(endMs - OUTCOME_BUCKET_MS).toISOString(),
    end: new Date(endMs).toISOString(),
  };
}

export function assembleExecutionHeadlines(runCounts: RunCountRow[]): AgentExecutionHeadline[] {
  const headlines: AgentExecutionHeadline[] = [];
  for (const generation of EXPECTED_GENERATIONS) {
    for (const role of EXPECTED_ROLES) {
      for (const productOrigin of PRODUCT_ORIGINS) {
        for (const runtimeHarness of RUNTIME_HARNESS_BUCKETS) {
          headlines.push(
            executionHeadline(
              { generation, role, productOrigin, runtimeHarness },
              runCounts.filter(
                row =>
                  row.generation === generation &&
                  row.role === role &&
                  row.origin === productOrigin &&
                  row.runtimeHarness === runtimeHarness
              )
            )
          );
        }
      }
    }
  }
  return headlines;
}

type FailureResponsibilityHeadlineKey =
  | 'platformFailed'
  | 'providerFailed'
  | 'userFailed'
  | 'unknownFailed';

const FAILURE_RESPONSIBILITY_HEADLINE_KEYS = {
  platform: 'platformFailed',
  provider: 'providerFailed',
  user: 'userFailed',
  unknown: 'unknownFailed',
} as const satisfies Record<CloudAgentFailureResponsibility, FailureResponsibilityHeadlineKey>;

function executionHeadline(
  cell: Pick<AgentExecutionHeadline, 'generation' | 'role' | 'productOrigin' | 'runtimeHarness'>,
  rows: RunCountRow[]
): AgentExecutionHeadline {
  const headline: AgentExecutionHeadline = {
    ...cell,
    completed: 0,
    platformFailed: 0,
    providerFailed: 0,
    userFailed: 0,
    unknownFailed: 0,
    interrupted: 0,
  };
  for (const row of rows) {
    if (row.status === 'completed') headline.completed += row.runCount;
    else if (row.status === 'interrupted') headline.interrupted += row.runCount;
    else if (row.status === 'failed') {
      headline[FAILURE_RESPONSIBILITY_HEADLINE_KEYS[row.responsibility]] += row.runCount;
    }
  }
  return headline;
}

function compareByOrigin(
  left: { generation: string; productOrigin: string },
  right: { generation: string; productOrigin: string }
): number {
  const byGeneration =
    left.generation < right.generation ? -1 : left.generation > right.generation ? 1 : 0;
  if (byGeneration !== 0) return byGeneration;
  const leftOrigin = PRODUCT_ORIGINS.indexOf(left.productOrigin as ProductOrigin);
  const rightOrigin = PRODUCT_ORIGINS.indexOf(right.productOrigin as ProductOrigin);
  return leftOrigin - rightOrigin;
}

type BreakdownCell = {
  generation: string;
  productOrigin: string;
  role: string;
  runtimeHarness: string;
  responsibility: string;
};

/** Orders breakdown rows by their cell before their classification fields. */
function compareBreakdownCell(left: BreakdownCell, right: BreakdownCell): number {
  const byOrigin = compareByOrigin(left, right);
  if (byOrigin !== 0) return byOrigin;
  if (left.role !== right.role) return left.role < right.role ? -1 : 1;
  if (left.runtimeHarness !== right.runtimeHarness) {
    return left.runtimeHarness < right.runtimeHarness ? -1 : 1;
  }
  if (left.responsibility !== right.responsibility) {
    return left.responsibility < right.responsibility ? -1 : 1;
  }
  return 0;
}

export function assembleFailureRows(runCounts: RunCountRow[]): AgentFailureRow[] {
  return runCounts
    .filter(row => row.status === 'failed' && row.runCount > 0)
    .map(row => ({
      generation: row.generation,
      role: row.role,
      productOrigin: row.origin,
      runtimeHarness: row.runtimeHarness,
      responsibility: row.responsibility,
      stage: row.failureStage,
      code: row.failureCode,
      reason: row.failureReason,
      count: row.runCount,
    }))
    .sort((left, right) => {
      const byCell = compareBreakdownCell(left, right);
      if (byCell !== 0) return byCell;
      if (left.stage !== right.stage) return left.stage < right.stage ? -1 : 1;
      if (left.code !== right.code) return left.code < right.code ? -1 : 1;
      return left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0;
    });
}

/**
 * Attributes an interruption from the classification code the run row already
 * stores. The responsibility mapping stays in the classifier, so a diagnostic
 * metric cannot drift from the taxonomy the rest of the system reports. The
 * column is unconstrained text, so an unrecognized value is reported honestly
 * as unknown instead of being forced into an ownership bucket.
 */
function classifyInterruption(failureCode: string): {
  responsibility: FailureResponsibility;
  reason: CloudAgentFailureReason;
} {
  const code = CloudAgentFailureCodeSchema.safeParse(failureCode);
  if (!code.success) return { responsibility: 'unknown', reason: 'unclassified' };
  return classifyCloudAgentFailure({ source: 'run', stage: 'interruption', code: code.data });
}

/**
 * The metric key of one emitted interruption row: every dimension the log line
 * carries besides the count. Two stored rows can share it even when they differ
 * in the stored responsibility, stage or reason the SQL groups by, and those
 * fields are not emitted because the code owns the attribution.
 */
function interruptionKey(row: AgentInterruptionRow): string {
  return JSON.stringify([
    row.generation,
    row.role,
    row.productOrigin,
    row.runtimeHarness,
    row.status,
    row.responsibility,
    row.code,
    row.reason,
  ]);
}

export function assembleInterruptionRows(runCounts: RunCountRow[]): AgentInterruptionRow[] {
  const rows = new Map<string, AgentInterruptionRow>();
  for (const runCount of runCounts) {
    if (runCount.status !== 'interrupted' || runCount.runCount <= 0) continue;
    const classified = classifyInterruption(runCount.failureCode);
    const row: AgentInterruptionRow = {
      generation: runCount.generation,
      role: runCount.role,
      productOrigin: runCount.origin,
      runtimeHarness: runCount.runtimeHarness,
      status: 'interrupted',
      responsibility: classified.responsibility,
      code: runCount.failureCode,
      reason: classified.reason,
      count: runCount.runCount,
    };
    const key = interruptionKey(row);
    const existing = rows.get(key);
    if (existing === undefined) rows.set(key, row);
    else existing.count += row.count;
  }
  return [...rows.values()].sort((left, right) => {
    const byCell = compareBreakdownCell(left, right);
    if (byCell !== 0) return byCell;
    if (left.code !== right.code) return left.code < right.code ? -1 : 1;
    return left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0;
  });
}

export function assembleSetupFailureRows(
  rows: SessionSetupFailureRow[]
): AgentSetupFailureRecord[] {
  return rows
    .filter(row => row.failureCount > 0)
    .map(row => ({
      generation: row.generation,
      productOrigin: row.origin,
      stage: row.failureStage,
      code: row.failureCode,
      count: row.failureCount,
    }))
    .sort((left, right) => {
      const byOrigin = compareByOrigin(left, right);
      if (byOrigin !== 0) return byOrigin;
      if (left.stage !== right.stage) return left.stage < right.stage ? -1 : 1;
      return left.code < right.code ? -1 : left.code > right.code ? 1 : 0;
    });
}

export function readOutcomeAggregate(
  db: WorkerDb,
  input: { window: OutcomeWindow; retentionCutoff: string }
): Promise<OutcomeAggregate> {
  return db.transaction(
    async tx => {
      const runCounts = await readRunCounts(tx, input.window, input.retentionCutoff);
      const sessionSetupFailures = await readSessionSetupFailures(
        tx,
        input.window,
        input.retentionCutoff
      );
      return { runCounts, sessionSetupFailures };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

function emitExecutionAggregate(
  aggregate: OutcomeAggregate,
  observedAt: string,
  window: OutcomeWindow
): void {
  for (const headline of assembleExecutionHeadlines(aggregate.runCounts)) {
    logger
      .withFields({
        metric: AGENT_EXECUTION_METRIC,
        observedAt,
        windowStart: window.start,
        windowEnd: window.end,
        ...headline,
      })
      .info('Cloud Agent execution outcome');
  }
  for (const row of assembleFailureRows(aggregate.runCounts)) {
    logger
      .withFields({
        metric: AGENT_FAILURE_METRIC,
        observedAt,
        windowStart: window.start,
        windowEnd: window.end,
        ...row,
      })
      .info('Cloud Agent execution failure');
  }
  for (const row of assembleInterruptionRows(aggregate.runCounts)) {
    logger
      .withFields({
        metric: AGENT_INTERRUPTION_METRIC,
        observedAt,
        windowStart: window.start,
        windowEnd: window.end,
        ...row,
      })
      .info('Cloud Agent interruption outcome');
  }
  for (const row of assembleSetupFailureRows(aggregate.sessionSetupFailures)) {
    logger
      .withFields({
        metric: AGENT_SETUP_FAILURE_METRIC,
        observedAt,
        windowStart: window.start,
        windowEnd: window.end,
        ...row,
      })
      .info('Cloud Agent session setup failure');
  }
}

export async function runCloudAgentOutcomeCollection(
  env: Env,
  now = new Date(),
  scheduledTime?: number
): Promise<void> {
  const observedAt = now.toISOString();
  const retentionCutoffIso = retentionCutoff(observedAt);
  const window = executionOutcomeWindow(new Date(scheduledTime ?? now.getTime()));

  try {
    const aggregate = await readOutcomeAggregate(getPgDb(env), {
      window,
      retentionCutoff: retentionCutoffIso,
    });
    emitExecutionAggregate(aggregate, observedAt, window);
  } catch (error) {
    logger
      .withFields({
        metric: COLLECTION_METRIC,
        collector: AGENT_EXECUTION_METRIC,
        observedAt,
        status: 'failed',
        ...collectionErrorFields(error),
      })
      .error('Cloud Agent execution outcome collection failed');
  }
}
