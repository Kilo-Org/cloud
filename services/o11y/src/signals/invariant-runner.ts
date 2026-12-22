/**
 * Hourly invariant execution: run every invariant's constant query once,
 * evaluate the rows, and hand findings to the shared episode runner.
 *
 * Postgres checks run against the read replica through the same Hyperdrive
 * configuration the internal read proxy binds (`DB_REPLICA`). Before any
 * check runs, the connection must prove it is a standby
 * (`pg_is_in_recovery()`); a primary — or a connection that cannot answer —
 * makes every Postgres check `unavailable` for the run. Unavailable and
 * schema-error checks are reported by fingerprint so the caller can exempt
 * exactly those episodes from the runner's `below` pass: a failed or
 * timed-out query opens nothing and closes nothing, while sibling checks
 * keep closing their own episodes. Checks run one at a time, each in its own
 * read-only transaction with a 10-second statement timeout, so one stuck
 * check can never overlap or abort another.
 */
import pg from 'pg';
import { z } from 'zod';

import type { AxiomClient } from './axiom';
import type { SignalFinding } from './detectors';
import {
  evaluateInvariant,
  INVARIANT_IDS,
  INVARIANTS,
  invariantFingerprint,
  JobRowSchema,
  type InvariantId,
} from './invariants';
import { SIGNAL_DATASET } from './telemetry';

export const INVARIANT_STATEMENT_TIMEOUT_MS = 10_000;
export const INVARIANT_CONNECT_TIMEOUT_MS = 5_000;
/** Stuck-job baseline window: a week of completions establishes a daily cadence. */
export const JOB_LOOKBACK_MINUTES = 7 * 1440;
export const JOB_RECENT_MINUTES = 120;

const MINUTE_MS = 60 * 1000;

/** Invariants run hourly, on the first signal tick of each UTC hour. */
export function isInvariantRunMinute(scheduledTimeMs: number): boolean {
  return new Date(scheduledTimeMs).getUTCMinutes() === 0;
}

/** The slice of a Postgres connection the checks need; a test seam for the runner. */
export type InvariantPostgresSource = {
  /** True only when the connected server reports itself a standby in recovery. */
  isInRecovery: () => Promise<boolean>;
  /** Run one constant SELECT in a fresh read-only transaction; throws on failure. */
  query: (sql: string) => Promise<unknown[]>;
  close: () => Promise<void>;
};

export type InvariantRunDeps = {
  /** Absent when the Worker has no replica binding: Postgres checks report unavailable. */
  postgres?: InvariantPostgresSource;
  axiomClient: AxiomClient;
  nowMs: number;
};

export type InvariantRunResult = {
  findings: SignalFinding[];
  /** Fingerprints whose check produced no verdict this run: never fed `below`. */
  unobservedFingerprints: Set<string>;
  /** Per invariant: `ok`, `violation`, `schema_error`, or `unavailable:<reason>`, for the run log. */
  statuses: Record<string, string>;
};

const InRecoveryRowSchema = z.object({ inRecovery: z.boolean() }).strict();

/**
 * One lazy `pg.Client` over a Hyperdrive connection string. Every query runs
 * in its own `BEGIN TRANSACTION READ ONLY` with local timeouts and always
 * rolls back, so a failed check leaves no aborted transaction behind for the
 * next one.
 */
export function createPostgresInvariantSource(connectionString: string): InvariantPostgresSource {
  // The client is built lazily inside the first query so a construction or
  // connection failure surfaces as that check's `unavailable`, never as a
  // throw into the caller before any check ran.
  let client: pg.Client | null = null;
  let connected: Promise<pg.Client> | null = null;
  const connect = () => {
    connected ??= (async () => {
      client = new pg.Client({
        connectionString,
        connectionTimeoutMillis: INVARIANT_CONNECT_TIMEOUT_MS,
      });
      // A socket error outside an active query must reject only that query,
      // never surface as an unhandled EventEmitter error.
      client.on('error', () => undefined);
      await client.connect();
      return client;
    })();
    return connected;
  };
  const query = async (sql: string): Promise<unknown[]> => {
    const connected = await connect();
    await connected.query('BEGIN TRANSACTION READ ONLY');
    try {
      await connected.query(`SET LOCAL statement_timeout = ${INVARIANT_STATEMENT_TIMEOUT_MS}`);
      await connected.query('SET LOCAL lock_timeout = 2000');
      const result = await connected.query(sql);
      return result.rows as unknown[];
    } finally {
      await connected.query('ROLLBACK').catch(() => undefined);
    }
  };
  return {
    isInRecovery: async () => {
      const rows = await query('SELECT pg_is_in_recovery() AS "inRecovery"');
      const parsed = InRecoveryRowSchema.safeParse(rows[0]);
      return parsed.success && parsed.data.inRecovery;
    },
    query,
    close: async () => {
      await client?.end().catch(() => undefined);
    },
  };
}

/** Fill the stuck-job APL template for one run window. */
export function jobInvariantApl(nowMs: number): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return INVARIANTS.stuck_job_zero_completions.query
    .replace('{dataset}', SIGNAL_DATASET)
    .replace('{start}', iso(nowMs - JOB_LOOKBACK_MINUTES * MINUTE_MS))
    .replace('{end}', iso(nowMs))
    .replace('{recentStart}', iso(nowMs - JOB_RECENT_MINUTES * MINUTE_MS));
}

const PgErrorCodeSchema = z.object({ code: z.string().regex(/^[0-9A-Z]{5}$/) });

function pgReason(error: unknown): string {
  // Surface only the SQLSTATE class code, never the message: pg errors can
  // embed hostnames from the connection string.
  const parsed = PgErrorCodeSchema.safeParse(error);
  return parsed.success ? `pg_${parsed.data.code}` : 'pg_error';
}

/**
 * Run each invariant once, sequentially. Never throws: every failure lands in
 * `statuses` and `unobservedFingerprints` for its own invariant only.
 */
export async function runInvariants(deps: InvariantRunDeps): Promise<InvariantRunResult> {
  const result: InvariantRunResult = {
    findings: [],
    unobservedFingerprints: new Set(),
    statuses: {},
  };
  const markUnavailable = (invariantId: InvariantId, reason: string) => {
    result.statuses[invariantId] = `unavailable:${reason}`;
    result.unobservedFingerprints.add(invariantFingerprint(invariantId));
  };

  // Prove the binding is the replica once, before any Postgres check runs:
  // `true` proceeds, `false` means a primary answered, a throw means the
  // connection could not prove anything. Either non-true outcome disables
  // every Postgres check this run and nothing else.
  let replicaProven = false;
  let replicaReason = deps.postgres === undefined ? 'binding_missing' : 'replica_unproven';
  if (deps.postgres !== undefined) {
    try {
      replicaProven = await deps.postgres.isInRecovery();
      if (!replicaProven) replicaReason = 'not_in_recovery';
    } catch (error) {
      replicaReason = pgReason(error);
    }
  }

  for (const invariantId of INVARIANT_IDS) {
    const definition = INVARIANTS[invariantId];
    let rawRows: unknown;
    if (definition.source === 'postgres') {
      if (!replicaProven || deps.postgres === undefined) {
        markUnavailable(invariantId, replicaReason);
        continue;
      }
      try {
        rawRows = await deps.postgres.query(definition.query);
      } catch (error) {
        markUnavailable(invariantId, pgReason(error));
        continue;
      }
    } else {
      const queried = await deps.axiomClient({
        apl: jobInvariantApl(deps.nowMs),
        startMs: deps.nowMs - JOB_LOOKBACK_MINUTES * MINUTE_MS,
        endMs: deps.nowMs,
        rowSchema: JobRowSchema,
        maxRows: 500,
      });
      if (queried.status !== 'ok') {
        markUnavailable(invariantId, queried.reason);
        continue;
      }
      rawRows = queried.rows;
    }
    const evaluation = evaluateInvariant(invariantId, rawRows, {
      nowMs: deps.nowMs,
      windowMinutes: JOB_LOOKBACK_MINUTES,
    });
    if (evaluation.kind === 'schema_error') {
      result.statuses[invariantId] = 'schema_error';
      // A drifting upstream shape is no verdict: open nothing, close nothing.
      result.unobservedFingerprints.add(invariantFingerprint(invariantId));
      continue;
    }
    result.statuses[invariantId] = evaluation.kind === 'violation' ? 'violation' : 'ok';
    if (evaluation.kind === 'violation') result.findings.push(evaluation.finding);
  }
  return result;
}
