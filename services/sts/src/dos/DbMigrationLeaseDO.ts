import {
  DB_MIGRATION_LEASE_MAX_TTL_SECONDS,
  DB_MIGRATION_LEASE_MIN_TTL_SECONDS,
  DbMigrationLeaseIdSchema,
  DbOperatorStatementTimeoutMsSchema,
  StsEnvironmentSchema,
  isValidDbOperatorStatementTimeoutForTarget,
  type AuditEvent,
  type DbMigrationLeaseLimitedReason,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, notInArray, or } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.db-migration-lease/migrations';
import {
  DB_MIGRATION_LEASE_CONFIRMED_DROP_RESULTS,
  DB_MIGRATION_LEASE_DROP_CAUSES,
  dbMigrationLeaseDroppedEvent,
  dbMigrationLeaseIssueFailedEvent,
  dbMigrationLeaseIssuedEvent,
  type DbMigrationLeaseAuditCaller,
  type DbMigrationLeaseDropCause,
} from '../audit/events';
import { AuditLog, scheduleAlarmAt } from '../audit/log';
import {
  DB_MIGRATION_LEASE_DROPS_PER_ALARM,
  DB_MIGRATION_LEASE_DROP_CLEANUP_MS,
  DB_MIGRATION_LEASE_DROP_RETRY_CAP_MS,
  DB_MIGRATION_LEASE_DROP_RETRY_MS,
  DB_MIGRATION_LEASE_ISSUE_BUDGET_MS,
  DB_MIGRATION_LEASE_MAX_FAILURES_PER_HOUR,
  DB_MIGRATION_LEASE_MAX_FAILURES_PER_RUN,
  DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
  DB_MIGRATION_LEASE_REVOKE_CHECK_MS,
  DB_MIGRATION_LEASE_ROW_RETENTION_MS,
  MINTING_FOLDER,
} from '../constants';
import * as schema from '../db/db-migration-lease-schema';
import {
  DB_LEASE_QUERY_TIMEOUT_MS,
  PgDbMigrationClient,
  buildMigrationConnectionUrl,
  type DbMigrationIssuerConnection,
  type DbMigrationPostgresClient,
  type DbMigrationTargetConfig,
  newMigrationRoleName,
} from '../db-migration-leases/postgres';
import { randomPostgresPassword, scramVerifier } from '@kilocode/worker-utils';
import { readConfig, type Env, type StsConfig } from '../env';
import { InfisicalClient } from '../infisical/client';
import { MintingSecretCache } from '../infisical/minting-secret-cache';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { policyIndex } from '../policy';
import { runWithRpcTraceContext, type RpcTraceContext } from '../trace';
import { mintPolicyIdentityDigest, type PolicyIndex } from '../policy/load';
import {
  DbMigrationLeaseGrantSchema,
  PolicyIdentitySchema,
  dbMigrationLeaseGrant,
  type DbMigrationLeaseGrant,
  type PolicyIdentity,
} from '../policy/schema';
import {
  AlarmRuns,
  GithubHttpCallerSchema,
  consumeGithubOidcJti,
  ensureSchemaVersion,
  errorName,
  retryAfterSeconds,
  runKey,
} from './common';
import { doCapabilityRefused } from './capability-auth';

type DbMigrationLeaseDatabase = DrizzleSqliteDODatabase<typeof schema>;
type DbMigrationLeaseRow = typeof schema.dbMigrationLease.$inferSelect;

const HOUR_MS = 60 * 60 * 1000;

/**
 * DO KV key holding the caller that started a lease's drop, by row slot. A later run attempt may
 * revoke the lease an earlier one issued, and the alarm may finish that drop after the caller is
 * gone; the key is what lets the audit name the revoker without a SQLite column. Only the caller
 * that starts the drop writes it: one joining a drop already in flight is not its revoker.
 */
const REVOKER_KEY_PREFIX = 'db-migration-lease:revoker:';

/**
 * Legacy DO KV key from pre-deploy instances holding a drop Postgres confirmed whose audit row
 * could not commit, by row slot. New entries live only on the lease row's `pending_drop` column;
 * entries under this prefix are imported lazily and deleted atomically on revoke/drop or alarm.
 */
const PENDING_DROP_KEY_PREFIX = 'db-migration-lease:pending-drop:';

/** What a confirmed drop still owes on the lease row: its audit details. */
const PendingDropSchema = z.strictObject({
  result: z.enum(DB_MIGRATION_LEASE_CONFIRMED_DROP_RESULTS),
  caller: GithubHttpCallerSchema,
  cause: z.enum(DB_MIGRATION_LEASE_DROP_CAUSES),
});

type PendingDrop = z.infer<typeof PendingDropSchema>;

/** A pre-deploy KV pending-drop entry, including the retry schedule the lease row now owns. */
const LegacyPendingDropSchema = z.strictObject({
  ...PendingDropSchema.shape,
  attempts: z.number().int().nonnegative(),
  retryAt: z.number().int(),
});

/**
 * DO KV key holding the grant snapshot of a newly active lease, by row slot: the identity, TTL and
 * (operator only) statement timeout the lease was issued under. The alarm compares the snapshot
 * against the compiled policy so narrowing a grant revokes live leases early, while a widening
 * identity edit (adding an allowed ref, event or workflow) leaves them alone. A missing or
 * unreadable snapshot fails closed and revokes the lease.
 */
const GRANT_SNAPSHOT_KEY_PREFIX = 'db-migration-lease:grant:';

/** What an active lease was issued under, checked against the live grant on every alarm. */
const GrantSnapshotSchema = z.strictObject({
  identity: PolicyIdentitySchema,
  ttlSeconds: z.number().int().positive(),
  statementTimeoutMs: z.number().int().positive().optional(),
});

type GrantSnapshot = z.infer<typeof GrantSnapshotSchema>;

/** Whether every value the lease was issued under is still allowed by `current`. */
function listStillAdmits(current: readonly string[], issued: readonly string[]): boolean {
  const allowed = new Set(current);
  return issued.every(value => allowed.has(value));
}

/**
 * Whether `current` still admits every caller the issuing identity admitted. A widening edit —
 * supersets of the allowed refs, effective events per issued workflow, job workflows, or (where
 * the issuing identity already restricted them) caller workflows — still admits them and leaves
 * the lease alone; removing an allowed value, adding a caller-workflow restriction the issuing
 * identity lacked, dropping `legacySubject`, or rebinding a scalar (repository, its ids,
 * environment, the repo-context caller, whose subject forms are disjoint, or `directWorkflow`,
 * which admits tokens without `job_workflow_ref` but refuses reusable-workflow callers, so adding
 * or removing it admits incomparable callers) no longer does. For `github-oidc`,
 * `requireRefProtected` and `runnerEnvironments` are excluded from the comparison, so adding,
 * removing, or changing either leaves an active lease alone on alarm, matching
 * `policyIdentityDigest` in `services/sts/src/policy/load.ts`.
 */
function currentIdentityAdmitsIssued(admitted: PolicyIdentity, issued: PolicyIdentity): boolean {
  switch (issued.kind) {
    case 'worker-binding':
      return admitted.kind === 'worker-binding';
    case 'fly-oidc':
      return (
        admitted.kind === 'fly-oidc' &&
        admitted.org === issued.org &&
        admitted.orgId === issued.orgId &&
        admitted.app === issued.app &&
        admitted.appId === issued.appId
      );
    case 'gcp-oidc':
      return (
        admitted.kind === 'gcp-oidc' &&
        admitted.serviceAccountEmail === issued.serviceAccountEmail &&
        admitted.subject === issued.subject
      );
    case 'vercel-oidc':
      // `projectName` never authorizes (see its schema), so a rename alone is neither widening
      // nor narrowing and leaves the lease alone.
      return (
        admitted.kind === 'vercel-oidc' &&
        admitted.teamSlug === issued.teamSlug &&
        admitted.teamId === issued.teamId &&
        admitted.projectId === issued.projectId &&
        listStillAdmits(admitted.environments, issued.environments)
      );
    case 'github-oidc': {
      if (admitted.kind !== 'github-oidc') return false;
      if (
        admitted.repository !== issued.repository ||
        admitted.repositoryId !== issued.repositoryId ||
        admitted.repositoryOwnerId !== issued.repositoryOwnerId ||
        admitted.environment !== issued.environment ||
        admitted.repoContextRef?.callerWorkflowRef !== issued.repoContextRef?.callerWorkflowRef ||
        admitted.directWorkflow !== issued.directWorkflow ||
        (issued.legacySubject === true && admitted.legacySubject !== true) ||
        !listStillAdmits(admitted.refs, issued.refs) ||
        !listStillAdmits(admitted.jobWorkflowRefs, issued.jobWorkflowRefs)
      ) {
        return false;
      }
      if (issued.callerWorkflowRefs === undefined) {
        if (admitted.callerWorkflowRefs !== undefined) return false;
      } else if (
        admitted.callerWorkflowRefs !== undefined &&
        !listStillAdmits(admitted.callerWorkflowRefs, issued.callerWorkflowRefs)
      ) {
        return false;
      }
      return issued.jobWorkflowRefs.every(jobWorkflowRef =>
        listStillAdmits(
          admitted.jobWorkflowEvents?.[jobWorkflowRef] ?? admitted.events,
          issued.jobWorkflowEvents?.[jobWorkflowRef] ?? issued.events
        )
      );
    }
  }
}

const HyperdriveBindingSchema = z.object({ connectionString: z.string().min(1) });

/** What STS asks the DB migration lease object for, after its policy check allowed the grant. */
export type DbMigrationLeaseIssueRequest = {
  environment: string;
  policyIdentityDigest?: string;
  caller: DbMigrationLeaseAuditCaller;
  grant: DbMigrationLeaseGrant;
  ttlSeconds: number;
  /** Operator targets only: the resolved `statement_timeout`, clamped to the grant maximum. */
  statementTimeoutMs?: number;
  /** Single-use OIDC `jti` from the verified GitHub token, when present. */
  attestationJti?: string;
  /** Verified OIDC token `exp` (epoch seconds), used to bound the replay tombstone lifetime. */
  attestationExp?: number;
  requestedAt: number;
};

const DbMigrationLeaseIssueRequestSchema = z
  .strictObject({
    environment: StsEnvironmentSchema,
    policyIdentityDigest: z.string().length(43).optional(),
    caller: GithubHttpCallerSchema,
    grant: DbMigrationLeaseGrantSchema,
    ttlSeconds: z
      .number()
      .int()
      .min(DB_MIGRATION_LEASE_MIN_TTL_SECONDS)
      .max(DB_MIGRATION_LEASE_MAX_TTL_SECONDS),
    statementTimeoutMs: DbOperatorStatementTimeoutMsSchema.optional(),
    attestationJti: z.string().min(1).max(256).optional(),
    attestationExp: z.number().positive().optional(),
    requestedAt: z.number().int().positive(),
  })
  .refine(req => req.ttlSeconds <= req.grant.ttlSeconds, {
    message: 'ttlSeconds is above grant maximum',
  })
  .refine(
    req =>
      isValidDbOperatorStatementTimeoutForTarget(
        req.grant.target,
        req.statementTimeoutMs,
        req.grant.maxStatementTimeoutMs
      ),
    { message: 'statementTimeoutMs does not match the granted target' }
  );

export type DbMigrationLeaseIssueResult =
  | {
      status: 'issued';
      leaseId: string;
      target: DbMigrationLeaseTarget;
      roleName: string;
      connectionUrl: string;
      expiresAt: number;
      ttlSeconds: number;
      statementTimeoutMs?: number;
    }
  | { status: 'limited'; reason: DbMigrationLeaseLimitedReason; retryAfterSeconds: number }
  | { status: 'refused'; reason: 'not_configured' | 'grant_not_allowed' | 'identity_rejected' }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type DbMigrationLeaseRevokeRequest = {
  environment: string;
  caller: DbMigrationLeaseAuditCaller;
  leaseId: string;
};

const DbMigrationLeaseRevokeRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  caller: GithubHttpCallerSchema,
  leaseId: DbMigrationLeaseIdSchema,
});

export type DbMigrationLeaseRevokeOutcome =
  | { status: 'revoked' }
  | { status: 'not_found'; reason: 'not_owner' | 'other_run' | 'unknown_lease' }
  | { status: 'unavailable'; retryAfterSeconds: number };

type ConnectionResolve =
  | { status: 'ok'; connection: DbMigrationIssuerConnection; targetConfig: DbMigrationTargetConfig }
  | { status: 'not_configured'; detail: string }
  | { status: 'unavailable'; detail: string };

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
} as const;

function dropBackoffMs(attempts: number): number {
  const exponent = Math.min(8, Math.max(0, attempts - 1));
  return Math.min(
    DB_MIGRATION_LEASE_DROP_RETRY_CAP_MS,
    DB_MIGRATION_LEASE_DROP_RETRY_MS * 2 ** exponent
  );
}

/** A Postgres connection failure: the server is restarting, or the connection went stale. */
const TRANSIENT_CONNECTION_SQLSTATE = '08006';
/** One quick retry of a Postgres call before STS answers 503, with its backoff. */
const PG_QUICK_RETRY_DELAYS_MS = [100, 250];

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function parseStoredCaller(raw: string): DbMigrationLeaseAuditCaller {
  return GithubHttpCallerSchema.parse(JSON.parse(raw));
}

/**
 * One object per environment: issues short-lived Postgres migration logins (`kilo_mig_<runid>_<rand>`)
 * for authorized GitHub Actions migration jobs, tracks active/pending/owed-drop state in SQLite
 * (never storing passwords, verifiers, or connection URLs), enforces per-run / per-hour / active
 * limits, drops expired logins via Durable Object alarms, handles caller-requested revocation, and
 * owns the `sts:<environment>:db-migration-leases` audit stream.
 *
 * A stub can call every prototype method, so everything except `issue`, `revoke`, and `alarm` is
 * ECMAScript-private.
 */
export class DbMigrationLeaseDO extends DurableObject<Env> {
  /** Seam for worker tests; production uses `PgDbMigrationClient`. */
  static postgresClient: DbMigrationPostgresClient = new PgDbMigrationClient();
  /** Test-only policy index for synthetic workloads; production reads the compiled index. */
  static policyIndexOverride: PolicyIndex | null = null;

  readonly #config: StsConfig;
  readonly #env: Env;
  readonly #db: DbMigrationLeaseDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #manager: InfisicalClient;
  /** The manager read for each direct-mode issuer secret, cached in memory only. */
  readonly #passwords = new Map<string, MintingSecretCache<string>>();
  /** The slots of the creations this instance is running; a `pending` row outside it was cut off. */
  readonly #creating = new Set<number>();
  /** Drops in flight, by lease id: concurrent ones (callers and the alarm) share one call. */
  readonly #dropping = new Map<string, Promise<'done' | 'retry'>>();
  /** True while this instance is running the alarm handler. */
  #servicingAlarm = false;
  /** True when a scheduling failure left work without a durable alarm to recover. */
  #alarmRecoveryNeeded = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#config = config;
    this.#env = env;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#stream = `sts:${config.environment}:db-migration-leases`;
    this.#manager = new InfisicalClient(config.minting, () =>
      signManagerAssertion(env, config, 'minting')
    );
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, async () => {
        await migrate(this.#db, migrations);
        // SQLite has no CONCURRENTLY; create the partial retry index once with migration 0002
        // inside the schema-version callback rather than on every cold start.
        ctx.storage.sql.exec(
          'CREATE INDEX IF NOT EXISTS `db_migration_lease_pending_drop_retry` ON `db_migration_lease` (`drop_retry_at`,`slot`) WHERE "db_migration_lease"."pending_drop" IS NOT NULL'
        );
      });
      if (!this.#servicingAlarm) await this.#tryScheduleAlarm(Date.now(), false);
    });
  }

  /**
   * Issues one short-lived migration login for the caller's grant. Never retried by STS: a
   * Postgres `create_lease` call whose answer was lost may have created a login, which the alarm
   * drops after expiry.
   */
  async issue(
    raw: DbMigrationLeaseIssueRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<DbMigrationLeaseIssueResult> {
    if (
      await doCapabilityRefused(
        this.env,
        'DbMigrationLeaseDO',
        'issue',
        this.#config.environment,
        capability
      )
    ) {
      return UNAVAILABLE;
    }
    if (this.#alarmRecoveryNeeded && !this.#servicingAlarm) {
      await this.#tryScheduleAlarm(Date.now(), false);
    }
    return await runWithRpcTraceContext(traceContext, () => this.#issue(raw));
  }

  async #issue(raw: DbMigrationLeaseIssueRequest): Promise<DbMigrationLeaseIssueResult> {
    const input = DbMigrationLeaseIssueRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;

    // This object's own compiled policy is the only grant source: a caller-supplied grant can
    // never widen the target, TTL or statement timeout, and an unknown or grant-less workload
    // is refused instead of falling back to the request's grant.
    const index =
      (this.constructor as typeof DbMigrationLeaseDO).policyIndexOverride ?? policyIndex;
    const bundledPolicy = index.get(input.environment, input.caller.workload);
    const grant = bundledPolicy === null ? undefined : dbMigrationLeaseGrant(bundledPolicy);
    if (
      grant === undefined ||
      input.ttlSeconds > grant.ttlSeconds ||
      !isValidDbOperatorStatementTimeoutForTarget(
        grant.target,
        input.statementTimeoutMs,
        grant.maxStatementTimeoutMs
      )
    ) {
      console.error('sts: db migration lease refused: no compiled lease grant for this workload', {
        workload: input.caller.workload,
      });
      return { status: 'refused', reason: 'grant_not_allowed' };
    }

    if (
      bundledPolicy === null ||
      (input.policyIdentityDigest !== undefined &&
        input.policyIdentityDigest !== (await mintPolicyIdentityDigest(bundledPolicy)))
    ) {
      return UNAVAILABLE;
    }
    const callStartedAt = Date.now();
    const deadline =
      Math.min(input.requestedAt, callStartedAt) + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS;
    if (callStartedAt >= deadline) {
      console.error('sts: db migration lease request reached the object after its budget', {
        workload: input.caller.workload,
        target: grant.target,
      });
      return UNAVAILABLE;
    }

    if (
      input.attestationJti !== undefined &&
      !consumeGithubOidcJti(
        this.ctx.storage,
        input.attestationJti,
        input.attestationExp,
        callStartedAt
      )
    ) {
      return { status: 'refused', reason: 'identity_rejected' };
    }

    const limited = this.#limitFor(input.caller, grant, callStartedAt);
    if (limited !== null) return limited;

    const leaseId = crypto.randomUUID();
    const roleName = newMigrationRoleName(input.caller.run.runId, grant.target);
    const { slot } = this.#db
      .insert(schema.dbMigrationLease)
      .values({
        leaseId,
        workload: input.caller.workload,
        caller: JSON.stringify(input.caller),
        runId: input.caller.run.runId,
        runAttempt: input.caller.run.runAttempt ?? null,
        target: grant.target,
        roleName,
        state: 'pending',
        createdAt: callStartedAt,
        expiresAt: deadline,
      })
      .returning({ slot: schema.dbMigrationLease.slot })
      .get();

    this.#creating.add(slot);
    try {
      // Should this instance stop during the creation, the alarm finds the row past its budget.
      await scheduleAlarmAt(this.ctx.storage, deadline);
      return await this.#create(
        slot,
        leaseId,
        roleName,
        input.caller,
        grant,
        input.ttlSeconds,
        input.statementTimeoutMs,
        deadline,
        bundledPolicy.identity
      );
    } finally {
      this.#creating.delete(slot);
      await this.#tryScheduleAlarm(Date.now(), false);
    }
  }

  /**
   * Revokes one of the caller's own migration leases (same workload AND same GitHub run id).
   * Idempotent if the lease is already dropped.
   */
  async revoke(
    raw: DbMigrationLeaseRevokeRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<DbMigrationLeaseRevokeOutcome> {
    if (
      await doCapabilityRefused(
        this.env,
        'DbMigrationLeaseDO',
        'revoke',
        this.#config.environment,
        capability
      )
    ) {
      return UNAVAILABLE;
    }
    if (this.#alarmRecoveryNeeded && !this.#servicingAlarm) {
      await this.#tryScheduleAlarm(Date.now(), false);
    }
    return await runWithRpcTraceContext(traceContext, () => this.#revoke(raw));
  }

  async #revoke(raw: DbMigrationLeaseRevokeRequest): Promise<DbMigrationLeaseRevokeOutcome> {
    const input = DbMigrationLeaseRevokeRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;

    let row = this.#db
      .select()
      .from(schema.dbMigrationLease)
      .where(eq(schema.dbMigrationLease.leaseId, input.leaseId))
      .get();

    if (row === undefined) return { status: 'not_found', reason: 'unknown_lease' };
    if (row.workload !== input.caller.workload) return { status: 'not_found', reason: 'not_owner' };
    if (row.runId !== input.caller.run.runId) return { status: 'not_found', reason: 'other_run' };
    this.#importLegacyPendingDrop(row.slot);
    row = this.#rowForSlot(row.slot) ?? row;
    // Only a confirmed drop, or a creation that never made a role, answers revoked without a
    // Postgres call; an unconfirmed lease may still own a role and is dropped again here.
    if (row.state === 'dropped') return { status: 'revoked' };
    if (row.state === 'failed' && row.dropCause === null) return { status: 'revoked' };
    if (row.dropCause === null && row.state !== 'unconfirmed') {
      // Owed from now on: the alarm retries it if Postgres cannot take it.
      this.#db
        .update(schema.dbMigrationLease)
        .set({ dropCause: 'caller' })
        .where(eq(schema.dbMigrationLease.slot, row.slot))
        .run();
    }
    // The alarm may finish this drop: the row keeps whoever asked for it, so the audit names the
    // run attempt that revoked rather than the one that issued the lease. A caller whose drop
    // joins one already in flight started nothing, so the initiating attempt's caller stays.
    if (!this.#dropping.has(row.leaseId)) {
      const pending = this.#pendingDropFor(row);
      if (pending === null) {
        this.ctx.storage.kv.put(this.#revokerKey(row.slot), JSON.stringify(input.caller));
      }
      const retryAt = row.dropRetryAt;
      const now = Date.now();
      if (retryAt !== null && retryAt > now) {
        return { status: 'unavailable', retryAfterSeconds: retryAfterSeconds(retryAt - now) };
      }
    }

    try {
      const outcome = await this.#dropOnce(row.slot, row.leaseId);
      return outcome === 'done' ? { status: 'revoked' } : UNAVAILABLE;
    } finally {
      await this.#tryScheduleAlarm(Date.now(), false);
    }
  }

  /**
   * Alarm loop:
   * 1. Retries confirmed drops whose audit row could not commit, so the row ends `dropped` with
   *    its audit rather than falling into `unconfirmed`.
   * 2. Marks active leases whose grant or identity the compiled policy withdrew or narrowed as
   *    owed `grant_withdrawn` drops, due at once.
   * 3. Drops active leases whose `expiresAt <= now` and retries owed drops past `dropRetryAt`.
   * 4. After at least one recorded drop attempt, marks drops older than `expiresAt + 24h` as
   *    `unconfirmed` and audits them.
   * 5. Relays audit events to `AUDIT_QUEUE` and prunes rows past retention.
   */
  override alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  readonly #alarmRuns = new AlarmRuns();

  async #runAlarm(): Promise<void> {
    this.#servicingAlarm = true;
    this.#alarmRecoveryNeeded = true;
    try {
      await this.#runAlarmBody();
    } finally {
      this.#servicingAlarm = false;
    }
  }

  async #runAlarmBody(): Promise<void> {
    const now = Date.now();
    this.#importLegacyPendingDrops();
    // Pending rows whose budget elapsed without updating (isolate crash) become owed drops so any
    // role Postgres may have created is still cleaned up; a creation this instance is running is
    // not cut off by an alarm that fired at its budget.
    const pendingDue = and(
      eq(schema.dbMigrationLease.state, 'pending'),
      lte(schema.dbMigrationLease.expiresAt, now)
    );
    this.#db
      .update(schema.dbMigrationLease)
      .set({ state: 'failed', dropCause: 'late', dropRetryAt: now })
      .where(
        this.#creating.size === 0
          ? pendingDue
          : and(pendingDue, notInArray(schema.dbMigrationLease.slot, [...this.#creating]))
      )
      .run();

    // Active leases past expiry become owed drops.
    this.#db
      .update(schema.dbMigrationLease)
      .set({ dropCause: 'expired', dropRetryAt: now })
      .where(
        and(
          eq(schema.dbMigrationLease.state, 'active'),
          isNull(schema.dbMigrationLease.dropCause),
          lte(schema.dbMigrationLease.expiresAt, now)
        )
      )
      .run();

    this.#markWithdrawnGrants(now);

    const owed = this.#db
      .select()
      .from(schema.dbMigrationLease)
      .where(
        and(
          isNotNull(schema.dbMigrationLease.dropCause),
          or(
            isNull(schema.dbMigrationLease.dropRetryAt),
            lte(schema.dbMigrationLease.dropRetryAt, now)
          )
        )
      )
      .orderBy(asc(schema.dbMigrationLease.dropRetryAt), asc(schema.dbMigrationLease.slot))
      .limit(DB_MIGRATION_LEASE_DROPS_PER_ALARM)
      .all();

    // A drop Postgres confirmed retries its audit before the give-up below: the role is gone, so a
    // row past the cleanup window must commit `dropped`, not `unconfirmed`.
    const pendingDrops = this.#db
      .select()
      .from(schema.dbMigrationLease)
      .where(
        and(
          isNotNull(schema.dbMigrationLease.pendingDrop),
          or(
            isNull(schema.dbMigrationLease.dropRetryAt),
            lte(schema.dbMigrationLease.dropRetryAt, now)
          )
        )
      )
      .orderBy(asc(schema.dbMigrationLease.dropRetryAt), asc(schema.dbMigrationLease.slot))
      .all();
    for (const row of pendingDrops) {
      await this.#dropOnce(row.slot, row.leaseId);
    }

    for (const row of owed) {
      if (row.dropCause === null) continue;
      // Its confirmed drop retries above: giving up would report a role that is gone, and a drop
      // now would only repeat the write that already succeeded.
      if (row.pendingDrop !== null) continue;
      // Past the 24h cleanup window, stop retrying so the row can be pruned and the alarm does not
      // wake hourly forever. Every owed lease gets at least one drop attempt first: a row with
      // `dropAttempts === 0` (a delayed alarm past expiry, or a crashed pending lease) is dropped
      // now rather than abandoned without ever asking Postgres to remove its role. An already-
      // `unconfirmed` lease clears its schedule after that attempt without repeating the
      // `unconfirmed` audit event.
      if (now >= row.expiresAt + DB_MIGRATION_LEASE_DROP_CLEANUP_MS && row.dropAttempts > 0) {
        // The snapshot is stale after earlier drops in this alarm: only a row that still owes a
        // drop, with no confirmed drop awaiting its audit commit, and that no drop in flight
        // owns, may be given up on.
        if (this.#dropping.has(row.leaseId)) continue;
        const current = this.#rowForSlot(row.slot);
        if (current === undefined || current.dropCause === null || current.pendingDrop !== null) {
          continue;
        }
        if (current.state === 'unconfirmed') {
          this.#db
            .update(schema.dbMigrationLease)
            .set({ dropCause: null, dropRetryAt: null })
            .where(
              and(
                eq(schema.dbMigrationLease.slot, current.slot),
                isNotNull(schema.dbMigrationLease.dropCause),
                isNull(schema.dbMigrationLease.pendingDrop)
              )
            )
            .run();
          this.#clearRevoker(current.slot);
          this.#clearGrantSnapshot(current.slot);
          continue;
        }
        const caller = this.#dropCaller(current);
        if (!(await this.#markUnconfirmed(current, caller, now))) continue;
        console.error('sts: db migration lease drop unconfirmed past 24h window; check pg_roles', {
          workload: current.workload,
          target: current.target,
          leaseId: current.leaseId,
          roleName: current.roleName,
        });
        continue;
      }
      await this.#dropOnce(row.slot, row.leaseId);
    }

    let relayFailed = false;
    try {
      await this.#audit.relay(this.#stream);
    } catch (error) {
      relayFailed = true;
      console.warn('sts: db migration lease audit relay failed', {
        environment: this.#config.environment,
        reason: errorName(error),
      });
    }
    this.#pruneRows(Date.now());
    this.#audit.pruneIfDue(Date.now());
    try {
      await this.#scheduleAlarm(Date.now(), relayFailed);
      this.#alarmRecoveryNeeded = false;
    } catch (error) {
      this.#alarmRecoveryNeeded = true;
      throw error;
    }
  }

  async #create(
    slot: number,
    leaseId: string,
    roleName: string,
    caller: DbMigrationLeaseAuditCaller,
    grant: DbMigrationLeaseGrant,
    ttlSeconds: number,
    statementTimeoutMs: number | undefined,
    deadline: number,
    issuedIdentity: PolicyIdentity
  ): Promise<DbMigrationLeaseIssueResult> {
    const resolved = await this.#resolveConnection(grant.target);
    if (resolved.status !== 'ok') {
      console.error('sts: db migration lease target unavailable', {
        workload: caller.workload,
        target: grant.target,
        status: resolved.status,
        detail: resolved.detail,
      });
      if (resolved.status === 'unavailable') {
        await this.#auditIssueFailed(
          caller,
          grant.target,
          leaseId,
          roleName,
          'unavailable',
          resolved.detail,
          'ConnectionResolveError'
        );
      }
      this.#failWithoutRole(slot, deadline);
      return resolved.status === 'not_configured'
        ? { status: 'refused', reason: 'not_configured' }
        : UNAVAILABLE;
    }

    const password = randomPostgresPassword();
    const verifier = await scramVerifier(password);
    const issuedAt = Date.now();
    const expiresAt = issuedAt + ttlSeconds * 1000;
    const validUntil = new Date(expiresAt);

    const { outcome: created, retried } = await this.#withConnectionRetry(
      () =>
        DbMigrationLeaseDO.postgresClient.createLease(
          resolved.connection,
          {
            roleName,
            passwordVerifier: verifier,
            validUntil,
            target: grant.target,
            ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
          },
          deadline
        ),
      deadline
    );

    if (created.status !== 'ok') {
      if (created.status === 'auth_failed' && resolved.targetConfig.mode === 'direct') {
        this.#passwords.get(resolved.targetConfig.passwordSecret)?.invalidate();
      }
      console.error('sts: db migration lease creation failed in Postgres', {
        workload: caller.workload,
        target: grant.target,
        leaseId,
        roleName,
        status: created.status,
        errorClass: created.errorClass,
        sqlState: created.sqlState,
        errno: created.errno,
        detail: created.detail,
      });
      await this.#auditIssueFailed(
        caller,
        grant.target,
        leaseId,
        roleName,
        created.status,
        created.detail,
        created.errorClass,
        created.sqlState,
        created.errno
      );
      if (created.status === 'unavailable' || retried) {
        // An unreachable/timed-out create may have committed on the server, and so may the first
        // attempt of a retried one: schedule a defensive drop either way.
        this.#db
          .update(schema.dbMigrationLease)
          .set({ state: 'failed', expiresAt, dropCause: 'late', dropRetryAt: Date.now() })
          .where(eq(schema.dbMigrationLease.slot, slot))
          .run();
        return UNAVAILABLE;
      }
      this.#failWithoutRole(slot, deadline);
      return created.status === 'auth_failed'
        ? { status: 'refused', reason: 'not_configured' }
        : UNAVAILABLE;
    }

    if (Date.now() >= deadline) {
      await this.#abortCreatedRole(
        slot,
        leaseId,
        roleName,
        caller,
        grant.target,
        expiresAt,
        'late'
      );
      return UNAVAILABLE;
    }

    try {
      await this.#audit.append(
        this.#stream,
        dbMigrationLeaseIssuedEvent({
          environment: this.#config.environment,
          caller,
          target: grant.target,
          leaseId,
          roleName,
          ttlSeconds,
          expiresAt,
          ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
        })
      );
    } catch (error) {
      console.error('sts: db migration lease audit append failed; dropping created role', {
        workload: caller.workload,
        target: grant.target,
        leaseId,
        reason: errorName(error),
      });
      await this.#abortCreatedRole(
        slot,
        leaseId,
        roleName,
        caller,
        grant.target,
        expiresAt,
        'audit_failed'
      );
      return UNAVAILABLE;
    }

    if (Date.now() >= deadline) {
      await this.#abortCreatedRole(
        slot,
        leaseId,
        roleName,
        caller,
        grant.target,
        expiresAt,
        'late'
      );
      return UNAVAILABLE;
    }

    // The snapshot goes in before the row turns active: a snapshot on a still-pending row is
    // harmless (the sweep scans active rows only), whereas an active row without one would be
    // revoked on the next alarm. If this put throws, the row stays pending and the alarm's late
    // path drops the created role.
    this.ctx.storage.kv.put(this.#grantSnapshotKey(slot), {
      // A copy: storage must not alias the live compiled policy object this process may
      // later swap or mutate, or the comparison would judge the lease against itself.
      identity: structuredClone(issuedIdentity),
      ttlSeconds,
      ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    } satisfies GrantSnapshot);
    this.#db
      .update(schema.dbMigrationLease)
      .set({ state: 'active', expiresAt })
      .where(eq(schema.dbMigrationLease.slot, slot))
      .run();

    const connectionUrl = buildMigrationConnectionUrl(resolved.targetConfig, roleName, password);
    return {
      status: 'issued',
      leaseId,
      target: grant.target,
      roleName,
      connectionUrl,
      expiresAt,
      ttlSeconds,
      ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    };
  }

  async #abortCreatedRole(
    slot: number,
    leaseId: string,
    roleName: string,
    caller: DbMigrationLeaseAuditCaller,
    target: DbMigrationLeaseTarget,
    expiresAt: number,
    cause: 'late' | 'audit_failed'
  ): Promise<void> {
    this.#db
      .update(schema.dbMigrationLease)
      .set({ state: 'failed', expiresAt, dropCause: cause, dropRetryAt: Date.now() })
      .where(eq(schema.dbMigrationLease.slot, slot))
      .run();
    await this.#dropOnce(slot, leaseId);
    if (cause === 'late') {
      await this.#auditIssueFailed(
        caller,
        target,
        leaseId,
        roleName,
        'late',
        'created after the issue budget'
      );
    }
  }

  /** One drop of a lease, shared with any drop of the same lease already in flight. */
  async #dropOnce(slot: number, leaseId: string): Promise<'done' | 'retry'> {
    const inFlight = this.#dropping.get(leaseId);
    if (inFlight !== undefined) return await inFlight;
    const pending = this.#dropNow(slot).finally(() => {
      this.#dropping.delete(leaseId);
    });
    this.#dropping.set(leaseId, pending);
    return await pending;
  }

  /**
   * Asks Postgres to drop the lease's login. The row is re-read when the call starts, so an
   * attempt that joined an earlier one, or an alarm that fired while a caller revoked, never acts
   * on a row another attempt already ended. A confirmed drop and its audit row commit together;
   * a failure is recorded as an owed retry, but never on a row whose drop another attempt ended.
   */
  async #dropNow(slot: number): Promise<'done' | 'retry'> {
    this.#importLegacyPendingDrop(slot);
    const row = this.#rowForSlot(slot);
    if (row === undefined) {
      this.#clearRevoker(slot);
      return 'done';
    }
    // A creation that never made a role owes no drop; an unconfirmed lease may still own one.
    if (row.state === 'dropped' || (row.dropCause === null && row.state !== 'unconfirmed')) {
      this.#clearRevoker(slot);
      if (row.pendingDrop !== null) this.#clearPendingDrop(slot);
      return 'done';
    }
    // Postgres already confirmed this drop and only its audit commit is owed: finish that commit
    // with the stored caller/cause/result instead of calling Postgres again.
    const pending = this.#pendingDropFor(row);
    if (pending !== null) {
      return await this.#recordDropped(slot, pending.caller, pending.cause, pending.result);
    }
    // Only a caller revokes an unconfirmed lease (the alarm gives up on it), so its drop is theirs.
    const cause = row.dropCause ?? 'caller';
    // The caller that asked for this drop may differ from the one that issued the lease, and the
    // alarm may finish a caller's drop: whichever attempt started the drop is the one named.
    const caller = this.#dropCaller(row);
    const resolved = await this.#resolveConnection(row.target);
    if (resolved.status !== 'ok') {
      return await this.#recordDropFailure(slot, caller, cause, resolved.detail);
    }
    // The instant this attempt asks Postgres, not the instant it answers: a `gone` proves nothing
    // for a create still in flight, and this attempt's own wait says nothing about that create.
    const dropStartedAt = Date.now();
    const { outcome: dropped } = await this.#withConnectionRetry(() =>
      DbMigrationLeaseDO.postgresClient.dropLease(resolved.connection, row.roleName)
    );
    // A create still in flight can commit until its budget plus one statement have run, so a
    // `gone` inside that window proves nothing for a row that never became active. An active row
    // was created before that window and cannot be one.
    const provisionalUntil =
      row.createdAt + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS + DB_LEASE_QUERY_TIMEOUT_MS;
    if (dropped.status === 'gone' && row.state !== 'active' && dropStartedAt < provisionalUntil) {
      this.#db
        .update(schema.dbMigrationLease)
        .set({ dropCause: cause, dropRetryAt: provisionalUntil })
        .where(
          and(
            eq(schema.dbMigrationLease.slot, slot),
            or(
              isNotNull(schema.dbMigrationLease.dropCause),
              eq(schema.dbMigrationLease.state, 'unconfirmed')
            )
          )
        )
        .run();
      return 'retry';
    }
    if (dropped.status === 'dropped' || dropped.status === 'gone') {
      return await this.#recordDropped(slot, caller, cause, dropped.status);
    }
    if (dropped.status === 'auth_failed' && resolved.targetConfig.mode === 'direct') {
      this.#passwords.get(resolved.targetConfig.passwordSecret)?.invalidate();
    }
    return await this.#recordDropFailure(slot, caller, cause, dropped.detail);
  }

  /**
   * Runs `write` in one synchronous transaction with `event`'s audit insert when one is given,
   * and says whether that insert committed with it. A failed preparation or transaction runs
   * `write(false)` afterwards, so the caller decides whether a row may move without its row.
   */
  async #commitWithAudit(
    event: AuditEvent | null,
    write: (audited: boolean) => void
  ): Promise<boolean> {
    let append: (() => void) | null = null;
    if (event !== null) {
      try {
        append = await this.#audit.prepareAppend(this.#stream, [event]);
      } catch (error) {
        console.error('sts: db migration lease audit append failed', {
          reason: errorName(error),
        });
      }
    }
    const audited = append !== null;
    try {
      // No await between the caller's row read and this commit: the audit row and the state agree.
      this.ctx.storage.transactionSync(() => {
        append?.();
        write(audited);
      });
      return audited;
    } catch (error) {
      console.error('sts: db migration lease audit commit failed', {
        reason: errorName(error),
      });
      write(false);
      return false;
    }
  }

  /**
   * Ends a lease Postgres confirmed dropped, its audit row committed with the row's state. A
   * missing audit row records a pending drop: the drop is idempotent and the alarm retries it, so
   * the row ends `dropped` with its audit even when the lease is already `unconfirmed`.
   */
  async #recordDropped(
    slot: number,
    caller: DbMigrationLeaseAuditCaller,
    cause: DbMigrationLeaseDropCause,
    result: (typeof DB_MIGRATION_LEASE_CONFIRMED_DROP_RESULTS)[number]
  ): Promise<'done' | 'retry'> {
    this.#importLegacyPendingDrop(slot);
    const row = this.#rowForSlot(slot);
    if (row === undefined) {
      this.#clearRevoker(slot);
      return 'done';
    }
    // An unconfirmed lease owes no drop any more but may still own a role: a caller's drop ends it.
    if (row.state === 'dropped' || (row.dropCause === null && row.state !== 'unconfirmed')) {
      this.#clearRevoker(slot);
      if (row.pendingDrop !== null) this.#clearPendingDrop(slot);
      return 'done';
    }
    const committed = await this.#commitWithAudit(
      dbMigrationLeaseDroppedEvent({
        environment: this.#config.environment,
        caller,
        target: row.target,
        leaseId: row.leaseId,
        roleName: row.roleName,
        cause,
        result,
      }),
      audited => {
        if (!audited) return;
        this.#db
          .update(schema.dbMigrationLease)
          .set({
            state: row.state === 'active' || row.state === 'unconfirmed' ? 'dropped' : row.state,
            endedAt: row.endedAt ?? Date.now(),
            dropCause: null,
            dropRetryAt: null,
            pendingDrop: null,
          })
          .where(
            and(
              eq(schema.dbMigrationLease.slot, slot),
              or(
                isNotNull(schema.dbMigrationLease.dropCause),
                eq(schema.dbMigrationLease.state, 'unconfirmed')
              )
            )
          )
          .run();
      }
    );
    if (committed) {
      this.#clearRevoker(slot);
      this.#clearGrantSnapshot(slot);
      return 'done';
    }
    // The drop is confirmed but could not be recorded with its audit row: the row keeps the
    // pending drop and retry schedule, so a lease that is already `unconfirmed` (and owes no drop
    // on its row) still retries its confirmed one.
    const current = this.#rowForSlot(slot) ?? row;
    const attempts = current.dropAttempts + 1;
    const retryAt = Date.now() + dropBackoffMs(attempts);
    this.#db
      .update(schema.dbMigrationLease)
      .set({
        pendingDrop: JSON.stringify({ result, caller, cause } satisfies PendingDrop),
        dropRetryAt: retryAt,
        dropAttempts: attempts,
      })
      .where(
        and(
          eq(schema.dbMigrationLease.slot, slot),
          or(
            isNotNull(schema.dbMigrationLease.dropCause),
            eq(schema.dbMigrationLease.state, 'unconfirmed')
          )
        )
      )
      .run();
    console.error('sts: db migration lease dropped but not recorded; it retries with a backoff', {
      workload: row.workload,
      leaseId: row.leaseId,
      attempts,
      retryInMs: Math.round(retryAt - Date.now()),
    });
    return 'retry';
  }

  async #recordDropFailure(
    slot: number,
    caller: DbMigrationLeaseAuditCaller,
    cause: DbMigrationLeaseDropCause,
    detail: string
  ): Promise<'retry'> {
    // Re-read: a drop this attempt joined may have ended the row while the call ran.
    const row = this.#rowForSlot(slot);
    if (
      row === undefined ||
      row.state === 'dropped' ||
      (row.dropCause === null && row.state !== 'unconfirmed')
    ) {
      return 'retry';
    }
    const attempts = row.dropAttempts + 1;
    // From when the failure is known, not when the attempt began: a slow call must not leave the
    // retry already due.
    const retryAt = Date.now() + dropBackoffMs(attempts);
    console.warn('sts: db migration lease drop failed; scheduled for retry', {
      workload: row.workload,
      target: row.target,
      leaseId: row.leaseId,
      roleName: row.roleName,
      cause,
      attempts,
      detail,
    });
    const event = row.dropFailureAudited
      ? null
      : dbMigrationLeaseDroppedEvent({
          environment: this.#config.environment,
          caller,
          target: row.target,
          leaseId: row.leaseId,
          roleName: row.roleName,
          cause,
          result: 'drop_failed',
        });
    await this.#commitWithAudit(event, audited => {
      this.#db
        .update(schema.dbMigrationLease)
        .set({
          dropCause: cause,
          dropRetryAt: retryAt,
          dropAttempts: attempts,
          // Only a committed audit row marks the failure audited; a lost append is retried next.
          ...(audited ? { dropFailureAudited: true } : {}),
        })
        .where(
          and(
            eq(schema.dbMigrationLease.slot, slot),
            or(
              isNotNull(schema.dbMigrationLease.dropCause),
              eq(schema.dbMigrationLease.state, 'unconfirmed')
            )
          )
        )
        .run();
    });
    return 'retry';
  }

  #rowForSlot(slot: number): DbMigrationLeaseRow | undefined {
    return this.#db
      .select()
      .from(schema.dbMigrationLease)
      .where(eq(schema.dbMigrationLease.slot, slot))
      .get();
  }

  /** The KV key holding the caller that started this slot's drop. */
  #revokerKey(slot: number): string {
    return `${REVOKER_KEY_PREFIX}${slot}`;
  }

  /** The caller that started this slot's drop, if a revoke did rather than the alarm. */
  #revokerFor(slot: number): DbMigrationLeaseAuditCaller | null {
    const raw = this.ctx.storage.kv.get<string>(this.#revokerKey(slot));
    return raw === undefined ? null : parseStoredCaller(raw);
  }

  /** Who a drop of this row is audited as: the attempt that started it, else the lease's caller. */
  #dropCaller(row: DbMigrationLeaseRow): DbMigrationLeaseAuditCaller {
    return this.#revokerFor(row.slot) ?? parseStoredCaller(row.caller);
  }

  #clearRevoker(slot: number): void {
    this.ctx.storage.kv.delete(this.#revokerKey(slot));
  }

  /** The legacy KV key holding a pre-deploy confirmed drop of this slot. */
  #pendingDropKey(slot: number): string {
    return `${PENDING_DROP_KEY_PREFIX}${slot}`;
  }

  /** The confirmed drop this row still owes, if any; an unreadable entry is dropped. */
  #pendingDropFor(row: DbMigrationLeaseRow): PendingDrop | null {
    if (row.pendingDrop === null) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(row.pendingDrop);
    } catch (error) {
      console.error('sts: db migration lease pending drop is unreadable; it is dropped', {
        reason: errorName(error),
      });
      this.#clearPendingDrop(row.slot);
      return null;
    }
    const parsed = PendingDropSchema.safeParse(raw);
    if (!parsed.success) {
      console.error('sts: db migration lease pending drop is unreadable; it is dropped', {
        reason: errorName(parsed.error),
      });
      this.#clearPendingDrop(row.slot);
      return null;
    }
    return parsed.data;
  }

  #clearPendingDrop(slot: number): void {
    this.#db
      .update(schema.dbMigrationLease)
      .set({ pendingDrop: null })
      .where(eq(schema.dbMigrationLease.slot, slot))
      .run();
  }

  /**
   * Imports a pre-deploy KV pending-drop entry for one slot into the lease row, deleting the KV
   * key in the same transaction so an in-flight recovery survives the deploy exactly once.
   */
  #importLegacyPendingDrop(slot: number): void {
    const key = this.#pendingDropKey(slot);
    const raw: unknown = this.ctx.storage.kv.get(key);
    if (raw === undefined) return;
    const parsed = LegacyPendingDropSchema.safeParse(raw);
    if (!parsed.success) {
      console.error('sts: db migration lease legacy pending drop is unreadable; it is dropped', {
        reason: errorName(parsed.error),
      });
      this.ctx.storage.kv.delete(key);
      return;
    }
    const entry = parsed.data;
    const pending: PendingDrop = {
      result: entry.result,
      caller: entry.caller,
      cause: entry.cause,
    };
    this.ctx.storage.transactionSync(() => {
      const row = this.#rowForSlot(slot);
      if (
        row !== undefined &&
        row.state !== 'dropped' &&
        row.pendingDrop === null &&
        (row.dropCause !== null || row.state === 'unconfirmed')
      ) {
        this.#db
          .update(schema.dbMigrationLease)
          .set({
            pendingDrop: JSON.stringify(pending),
            dropRetryAt: entry.retryAt,
            dropAttempts: Math.max(row.dropAttempts, entry.attempts),
          })
          .where(eq(schema.dbMigrationLease.slot, slot))
          .run();
      }
      this.ctx.storage.kv.delete(key);
    });
  }

  #importLegacyPendingDrops(): void {
    for (const [key] of this.ctx.storage.kv.list<unknown>({ prefix: PENDING_DROP_KEY_PREFIX })) {
      const rawSlot = key.slice(PENDING_DROP_KEY_PREFIX.length);
      if (!/^\d+$/.test(rawSlot)) {
        console.error('sts: db migration lease legacy pending drop is unreadable; it is dropped', {
          reason: 'entry does not parse',
        });
        this.ctx.storage.kv.delete(key);
        continue;
      }
      this.#importLegacyPendingDrop(Number(rawSlot));
    }
  }

  /** The KV key holding the grant snapshot of this slot's lease. */
  #grantSnapshotKey(slot: number): string {
    return `${GRANT_SNAPSHOT_KEY_PREFIX}${slot}`;
  }

  /**
   * The snapshot this slot was issued under, or `null` when missing or unreadable (both fail
   * closed and revoke the lease).
   */
  #grantSnapshotFor(slot: number): GrantSnapshot | null {
    const raw: unknown = this.ctx.storage.kv.get(this.#grantSnapshotKey(slot));
    if (raw === undefined) {
      console.error('sts: db migration lease grant snapshot is missing; it revokes the lease');
      return null;
    }
    const parsed = GrantSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      console.error('sts: db migration lease grant snapshot is unreadable; it revokes the lease', {
        reason: errorName(parsed.error),
      });
      return null;
    }
    return parsed.data;
  }

  #clearGrantSnapshot(slot: number): void {
    this.ctx.storage.kv.delete(this.#grantSnapshotKey(slot));
  }

  /**
   * Marks every active lease whose workload policy, grant, target, identity, TTL or (operator)
   * statement-timeout ceiling the compiled policy no longer allows as owed for an immediate
   * `grant_withdrawn` drop. Withdrawing or narrowing a grant stops new issues in `issue`; this
   * closes the outstanding-lease window on the next alarm instead of at each lease's expiry. An
   * identity edit that only widens what the policy admits is not a narrowing and leaves the lease
   * to its expiry.
   */
  #markWithdrawnGrants(now: number): void {
    const rows = this.#db
      .select({
        slot: schema.dbMigrationLease.slot,
        workload: schema.dbMigrationLease.workload,
        target: schema.dbMigrationLease.target,
      })
      .from(schema.dbMigrationLease)
      .where(
        and(eq(schema.dbMigrationLease.state, 'active'), isNull(schema.dbMigrationLease.dropCause))
      )
      .all();
    if (rows.length === 0) return;
    const index =
      (this.constructor as typeof DbMigrationLeaseDO).policyIndexOverride ?? policyIndex;
    const live = new Map<
      string,
      { grant: DbMigrationLeaseGrant; identity: PolicyIdentity } | null
    >();
    for (const row of rows) {
      let entry = live.get(row.workload);
      if (entry === undefined) {
        const policy = index.get(this.#config.environment, row.workload);
        const grant = policy === null ? undefined : dbMigrationLeaseGrant(policy);
        entry =
          policy === null || grant === undefined ? null : { grant, identity: policy.identity };
        live.set(row.workload, entry);
      }
      const snapshot = this.#grantSnapshotFor(row.slot);
      const withdrawn =
        entry === null ||
        entry.grant.target !== row.target ||
        snapshot === null ||
        !currentIdentityAdmitsIssued(entry.identity, snapshot.identity) ||
        snapshot.ttlSeconds > entry.grant.ttlSeconds ||
        !isValidDbOperatorStatementTimeoutForTarget(
          entry.grant.target,
          snapshot.statementTimeoutMs,
          entry.grant.maxStatementTimeoutMs
        );
      if (!withdrawn) continue;
      console.warn('sts: db migration lease owed for drop; its grant was withdrawn or narrowed', {
        workload: row.workload,
        target: row.target,
      });
      this.#db
        .update(schema.dbMigrationLease)
        .set({ dropCause: 'grant_withdrawn', dropRetryAt: now })
        .where(
          and(
            eq(schema.dbMigrationLease.slot, row.slot),
            eq(schema.dbMigrationLease.state, 'active'),
            isNull(schema.dbMigrationLease.dropCause)
          )
        )
        .run();
    }
  }

  /**
   * Gives up on a lease that still owes a drop past the cleanup window. The guarded `unconfirmed`
   * transition commits with its audit row; a caller revoke in this window joins the give-up
   * instead of dropping the lease under that row. False when the row no longer owes a drop, a drop
   * already owns it, or the audit row could not be committed: a row left unaudited stays owed and
   * retries on the drop backoff rather than clearing its cause without an audit row.
   */
  async #markUnconfirmed(
    row: DbMigrationLeaseRow,
    caller: DbMigrationLeaseAuditCaller,
    now: number
  ): Promise<boolean> {
    if (this.#dropping.has(row.leaseId)) return false;
    const pending = this.#commitUnconfirmed(row, caller, now).finally(() => {
      this.#dropping.delete(row.leaseId);
    });
    this.#dropping.set(
      row.leaseId,
      pending.then((): 'retry' => 'retry')
    );
    return await pending;
  }

  async #commitUnconfirmed(
    row: DbMigrationLeaseRow,
    caller: DbMigrationLeaseAuditCaller,
    now: number
  ): Promise<boolean> {
    const committed = await this.#commitWithAudit(
      dbMigrationLeaseDroppedEvent({
        environment: this.#config.environment,
        caller,
        target: row.target,
        leaseId: row.leaseId,
        roleName: row.roleName,
        cause: row.dropCause ?? 'caller',
        result: 'unconfirmed',
      }),
      audited => {
        if (!audited) return;
        this.#db
          .update(schema.dbMigrationLease)
          .set({
            // Any row that owed a drop may own a role: `failed` is reserved for never-created roles.
            state: row.state === 'active' || row.state === 'failed' ? 'unconfirmed' : row.state,
            endedAt: now,
            dropCause: null,
            dropRetryAt: null,
          })
          .where(
            and(
              eq(schema.dbMigrationLease.slot, row.slot),
              isNotNull(schema.dbMigrationLease.dropCause)
            )
          )
          .run();
      }
    );
    if (committed) {
      this.#clearRevoker(row.slot);
      this.#clearGrantSnapshot(row.slot);
      return true;
    }
    const attempts = (this.#rowForSlot(row.slot)?.dropAttempts ?? 0) + 1;
    const retryAt = Date.now() + dropBackoffMs(attempts);
    this.#db
      .update(schema.dbMigrationLease)
      .set({ dropRetryAt: retryAt, dropAttempts: attempts })
      .where(
        and(
          eq(schema.dbMigrationLease.slot, row.slot),
          isNotNull(schema.dbMigrationLease.dropCause)
        )
      )
      .run();
    console.error('sts: db migration lease give-up could not be audited; the row stays owed', {
      workload: row.workload,
      target: row.target,
      leaseId: row.leaseId,
      roleName: row.roleName,
      attempts,
    });
    return false;
  }

  #failWithoutRole(slot: number, now: number): void {
    this.#db
      .update(schema.dbMigrationLease)
      .set({ state: 'failed', endedAt: now, expiresAt: now })
      .where(eq(schema.dbMigrationLease.slot, slot))
      .run();
  }

  /**
   * One Postgres call, with a quick retry after each transient connection failure (SQLSTATE
   * 08006); the server often answers the next one. Any other outcome comes back at once. With a
   * `deadline`, no retry starts (or finishes its wait) past it; the call itself gets that absolute
   * deadline, so no connect or query runs past it either. `retried` tells the caller a create may
   * have committed before the failure answered, so a role may exist even though no call said `ok`.
   */
  async #withConnectionRetry<T extends { status: string; sqlState?: string }>(
    call: () => Promise<T>,
    deadline?: number
  ): Promise<{ outcome: T; retried: boolean }> {
    let outcome = await call();
    let retried = false;
    for (const delayMs of PG_QUICK_RETRY_DELAYS_MS) {
      if (outcome.status !== 'unavailable' || outcome.sqlState !== TRANSIENT_CONNECTION_SQLSTATE) {
        break;
      }
      if (deadline !== undefined && Date.now() + delayMs >= deadline) break;
      await sleep(delayMs);
      // The wait may have used the rest of the budget: no retry may start past the deadline.
      if (deadline !== undefined && Date.now() >= deadline) break;
      outcome = await call();
      retried = true;
    }
    return { outcome, retried };
  }

  #limitFor(
    caller: DbMigrationLeaseAuditCaller,
    grant: DbMigrationLeaseGrant,
    now: number
  ): {
    status: 'limited';
    reason: DbMigrationLeaseLimitedReason;
    retryAfterSeconds: number;
  } | null {
    const hourAgo = now - HOUR_MS;
    const recent = this.#db
      .select({
        state: schema.dbMigrationLease.state,
        runId: schema.dbMigrationLease.runId,
        runAttempt: schema.dbMigrationLease.runAttempt,
        createdAt: schema.dbMigrationLease.createdAt,
        expiresAt: schema.dbMigrationLease.expiresAt,
      })
      .from(schema.dbMigrationLease)
      .where(
        and(
          eq(schema.dbMigrationLease.workload, caller.workload),
          or(
            gt(schema.dbMigrationLease.createdAt, hourAgo),
            and(
              inArray(schema.dbMigrationLease.state, ['pending', 'active']),
              gt(schema.dbMigrationLease.expiresAt, now)
            )
          )
        )
      )
      .all();

    const active = recent.filter(
      row => (row.state === 'pending' || row.state === 'active') && row.expiresAt > now
    );
    if (active.length >= grant.maxPerRun) {
      const earliestExpiry = Math.min(...active.map(row => row.expiresAt));
      return {
        status: 'limited',
        reason: 'active_limit',
        retryAfterSeconds: retryAfterSeconds(earliestExpiry - now),
      };
    }

    const counted = recent.filter(
      row =>
        row.createdAt > hourAgo &&
        (row.state === 'active' ||
          row.state === 'dropped' ||
          row.state === 'unconfirmed' ||
          (row.state === 'pending' && row.expiresAt > now))
    );

    const ownKey = runKey(caller.run.runId, caller.run.runAttempt);
    const inRun = counted.filter(row => runKey(row.runId, row.runAttempt) === ownKey);
    if (inRun.length >= grant.maxPerRun) {
      const oldest = Math.min(...inRun.map(row => row.createdAt));
      return {
        status: 'limited',
        reason: 'run_limit',
        retryAfterSeconds: retryAfterSeconds(oldest + HOUR_MS - now),
      };
    }

    if (counted.length >= grant.maxPerHour) {
      const oldest = Math.min(...counted.map(row => row.createdAt));
      return {
        status: 'limited',
        reason: 'rate_limited',
        retryAfterSeconds: retryAfterSeconds(oldest + HOUR_MS - now),
      };
    }

    const failed = recent.filter(
      row =>
        row.createdAt > hourAgo &&
        (row.state === 'failed' || (row.state === 'pending' && row.expiresAt <= now))
    );
    const failedInRun = failed.filter(row => runKey(row.runId, row.runAttempt) === ownKey);
    if (failedInRun.length >= DB_MIGRATION_LEASE_MAX_FAILURES_PER_RUN) {
      const oldest = Math.min(...failedInRun.map(row => row.createdAt));
      return {
        status: 'limited',
        reason: 'failure_limit',
        retryAfterSeconds: retryAfterSeconds(oldest + HOUR_MS - now),
      };
    }
    if (failed.length >= DB_MIGRATION_LEASE_MAX_FAILURES_PER_HOUR) {
      const oldest = Math.min(...failed.map(row => row.createdAt));
      return {
        status: 'limited',
        reason: 'failure_limit',
        retryAfterSeconds: retryAfterSeconds(oldest + HOUR_MS - now),
      };
    }
    return null;
  }

  async #resolveConnection(target: DbMigrationLeaseTarget): Promise<ConnectionResolve> {
    const targetConfig = this.#config.dbMigrationLeaseTargets[target];
    if (targetConfig === undefined) {
      return { status: 'not_configured', detail: `target ${target} is not configured` };
    }
    if (targetConfig.mode === 'hyperdrive') {
      const rawBinding: unknown = Object.entries(this.#env).find(
        ([key]) => key === targetConfig.binding
      )?.[1];
      const parsed = HyperdriveBindingSchema.safeParse(rawBinding);
      if (!parsed.success) {
        return {
          status: 'not_configured',
          detail: `Hyperdrive binding ${targetConfig.binding} is missing`,
        };
      }
      return {
        status: 'ok',
        targetConfig,
        connection: { mode: 'hyperdrive', connectionString: parsed.data.connectionString },
      };
    }
    const secretName = targetConfig.passwordSecret;
    const read = await this.#passwordCache(secretName).get();
    if (read.status === 'missing') {
      return { status: 'not_configured', detail: read.detail };
    }
    if (read.status !== 'ok') {
      return { status: 'unavailable', detail: read.detail };
    }
    return {
      status: 'ok',
      targetConfig,
      connection: {
        mode: 'direct',
        host: targetConfig.host,
        port: targetConfig.port,
        database: targetConfig.database,
        user: targetConfig.user,
        password: read.value,
      },
    };
  }

  /** The cached manager read of one direct-mode issuer password, keyed by its secret name. */
  #passwordCache(secretName: string): MintingSecretCache<string> {
    let cache = this.#passwords.get(secretName);
    if (cache === undefined) {
      cache = new MintingSecretCache(async () => {
        const read = await this.#manager.readMintingSecret(secretName);
        if (read.status === 'ok') return { status: 'ok', value: read.value };
        if (read.status === 'missing') {
          return { status: 'missing', detail: `${secretName} is missing in ${MINTING_FOLDER}` };
        }
        return { status: 'unavailable', detail: read.detail };
      });
      this.#passwords.set(secretName, cache);
    }
    return cache;
  }

  async #auditIssueFailed(
    caller: DbMigrationLeaseAuditCaller,
    target: DbMigrationLeaseTarget,
    leaseId: string,
    roleName: string,
    outcome: 'auth_failed' | 'refused' | 'unavailable' | 'late',
    detail: string,
    errorClass?: string,
    sqlState?: string,
    errno?: string
  ): Promise<void> {
    try {
      await this.#audit.append(
        this.#stream,
        dbMigrationLeaseIssueFailedEvent({
          environment: this.#config.environment,
          caller,
          target,
          leaseId,
          roleName,
          outcome,
          detail,
          ...(errorClass === undefined ? {} : { errorClass }),
          ...(sqlState === undefined ? {} : { sqlState }),
          ...(errno === undefined ? {} : { errno }),
        })
      );
    } catch (error) {
      console.error('sts: db migration lease issue_failed audit append failed', {
        workload: caller.workload,
        leaseId,
        reason: errorName(error),
      });
    }
  }

  #pruneRows(now: number): void {
    const cutoff = now - DB_MIGRATION_LEASE_ROW_RETENTION_MS;
    const candidates = this.#db
      .select({
        slot: schema.dbMigrationLease.slot,
        leaseId: schema.dbMigrationLease.leaseId,
      })
      .from(schema.dbMigrationLease)
      .where(
        and(
          isNull(schema.dbMigrationLease.dropCause),
          isNull(schema.dbMigrationLease.pendingDrop),
          isNotNull(schema.dbMigrationLease.endedAt),
          lt(schema.dbMigrationLease.endedAt, cutoff)
        )
      )
      .all();
    // Filter in-flight-drop rows in memory and delete in bounded batches (<= 50 params) so a large
    // backlog can never exceed Durable Object SQLite's 100-parameter limit.
    const eligible = candidates
      .filter(row => !this.#dropping.has(row.leaseId))
      .map(row => row.slot);
    const PRUNE_CHUNK = 50;
    for (let i = 0; i < eligible.length; i += PRUNE_CHUNK) {
      const chunk = eligible.slice(i, i + PRUNE_CHUNK);
      this.#db
        .delete(schema.dbMigrationLease)
        .where(inArray(schema.dbMigrationLease.slot, chunk))
        .run();
      for (const slot of chunk) {
        this.#clearRevoker(slot);
        this.#clearGrantSnapshot(slot);
      }
    }
  }

  /** Schedules the next alarm; a storage failure is logged and retried by the next call. */
  async #tryScheduleAlarm(now: number, relayFailed: boolean): Promise<void> {
    try {
      await this.#scheduleAlarm(now, relayFailed);
      this.#alarmRecoveryNeeded = false;
    } catch (error) {
      this.#alarmRecoveryNeeded = true;
      console.warn('sts: db migration lease alarm could not be scheduled', {
        reason: errorName(error),
      });
    }
  }

  async #scheduleAlarm(now: number, relayFailed: boolean): Promise<void> {
    const candidates: number[] = [];

    for (const state of ['pending', 'active'] as const) {
      const nextExpiry = this.#db
        .select({ expiresAt: schema.dbMigrationLease.expiresAt })
        .from(schema.dbMigrationLease)
        .where(
          and(eq(schema.dbMigrationLease.state, state), isNull(schema.dbMigrationLease.dropCause))
        )
        .orderBy(asc(schema.dbMigrationLease.expiresAt))
        .limit(1)
        .get();
      if (nextExpiry !== undefined) candidates.push(nextExpiry.expiresAt);
    }

    const hasActiveLease =
      this.#db
        .select({ slot: schema.dbMigrationLease.slot })
        .from(schema.dbMigrationLease)
        .where(
          and(
            eq(schema.dbMigrationLease.state, 'active'),
            isNull(schema.dbMigrationLease.dropCause)
          )
        )
        .limit(1)
        .get() !== undefined;
    if (hasActiveLease) candidates.push(now + DB_MIGRATION_LEASE_REVOKE_CHECK_MS);

    const nextRetry = this.#db
      .select({ dropRetryAt: schema.dbMigrationLease.dropRetryAt })
      .from(schema.dbMigrationLease)
      .where(isNotNull(schema.dbMigrationLease.dropCause))
      .orderBy(asc(schema.dbMigrationLease.dropRetryAt))
      .limit(1)
      .get();
    if (nextRetry !== undefined) candidates.push(nextRetry.dropRetryAt ?? now);

    const nextPendingRetry = this.#db
      .select({ dropRetryAt: schema.dbMigrationLease.dropRetryAt })
      .from(schema.dbMigrationLease)
      .where(isNotNull(schema.dbMigrationLease.pendingDrop))
      .orderBy(asc(schema.dbMigrationLease.dropRetryAt))
      .limit(1)
      .get();
    if (nextPendingRetry !== undefined) candidates.push(nextPendingRetry.dropRetryAt ?? now);
    if ([...this.ctx.storage.kv.list({ prefix: PENDING_DROP_KEY_PREFIX, limit: 1 })].length > 0) {
      candidates.push(now);
    }
    const auditAt = this.#audit.nextAlarmAt(now, relayFailed);
    if (auditAt !== null) candidates.push(auditAt);

    if (candidates.length === 0) return;
    await scheduleAlarmAt(this.ctx.storage, Math.max(now + 1_000, Math.min(...candidates)));
  }
}
