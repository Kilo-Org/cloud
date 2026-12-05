import {
  DB_MIGRATION_LEASE_MAX_TTL_SECONDS,
  DB_MIGRATION_LEASE_MIN_TTL_SECONDS,
  DbMigrationLeaseIdSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
  type DbMigrationLeaseLimitedReason,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.db-migration-lease/migrations';
import {
  dbMigrationLeaseDroppedEvent,
  dbMigrationLeaseIssueFailedEvent,
  dbMigrationLeaseIssuedEvent,
  type DbMigrationLeaseAuditCaller,
  type DbMigrationLeaseDropCause,
} from '../audit/events';
import { AuditLog } from '../audit/log';
import {
  DB_MIGRATION_LEASE_DROPS_PER_ALARM,
  DB_MIGRATION_LEASE_DROP_CLEANUP_MS,
  DB_MIGRATION_LEASE_DROP_RETRY_CAP_MS,
  DB_MIGRATION_LEASE_DROP_RETRY_MS,
  DB_MIGRATION_LEASE_ISSUE_BUDGET_MS,
  DB_MIGRATION_LEASE_MAX_FAILURES_PER_HOUR,
  DB_MIGRATION_LEASE_MAX_FAILURES_PER_RUN,
  DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
  DB_MIGRATION_LEASE_ROW_RETENTION_MS,
  MINTING_CREDENTIAL_CACHE_MS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
} from '../constants';
import * as schema from '../db/db-migration-lease-schema';
import {
  PgDbMigrationClient,
  buildMigrationConnectionUrl,
  type DbMigrationIssuerConnection,
  type DbMigrationPostgresClient,
  type DbMigrationTargetConfig,
} from '../db-migration-leases/postgres';
import {
  newMigrationPassword,
  newMigrationRoleName,
  scramVerifier,
} from '../db-migration-leases/scram';
import { readConfig, type Env, type StsConfig } from '../env';
import { GithubRunSchema } from '../identity/verify';
import { InfisicalClient } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { DbMigrationLeaseGrantSchema, type DbMigrationLeaseGrant } from '../policy/schema';
import { mintingLogin } from './DeployTokenDO';

type DbMigrationLeaseDatabase = DrizzleSqliteDODatabase<typeof schema>;
type DbMigrationLeaseRow = typeof schema.dbMigrationLease.$inferSelect;

const HOUR_MS = 60 * 60 * 1000;

const CallerSchema = z.strictObject({
  workload: WorkloadNameSchema,
  identity: z.literal('github'),
  channel: z.literal('http'),
  run: GithubRunSchema,
});

const HyperdriveBindingSchema = z.object({ connectionString: z.string().min(1) });

/** What STS asks the DB migration lease object for, after its policy check allowed the grant. */
export type DbMigrationLeaseIssueRequest = {
  environment: string;
  caller: DbMigrationLeaseAuditCaller;
  grant: DbMigrationLeaseGrant;
  ttlSeconds: number;
  requestedAt: number;
};

const DbMigrationLeaseIssueRequestSchema = z
  .strictObject({
    environment: StsEnvironmentSchema,
    caller: CallerSchema,
    grant: DbMigrationLeaseGrantSchema,
    ttlSeconds: z
      .number()
      .int()
      .min(DB_MIGRATION_LEASE_MIN_TTL_SECONDS)
      .max(DB_MIGRATION_LEASE_MAX_TTL_SECONDS),
    requestedAt: z.number().int().positive(),
  })
  .refine(req => req.ttlSeconds <= req.grant.ttlSeconds, {
    message: 'ttlSeconds is above grant maximum',
  });

export type DbMigrationLeaseIssueResult =
  | {
      status: 'issued';
      leaseId: string;
      target: DbMigrationLeaseTarget;
      roleName: string;
      connectionUrl: string;
      expiresAt: number;
      ttlSeconds: number;
    }
  | { status: 'limited'; reason: DbMigrationLeaseLimitedReason; retryAfterSeconds: number }
  | { status: 'refused'; reason: 'not_configured' }
  | { status: 'unavailable'; retryAfterSeconds: number };

export type DbMigrationLeaseRevokeRequest = {
  environment: string;
  caller: DbMigrationLeaseAuditCaller;
  leaseId: string;
};

const DbMigrationLeaseRevokeRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  caller: CallerSchema,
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

function retryAfterSeconds(ms: number): number {
  return Math.min(3600, Math.max(1, Math.ceil(ms / 1000)));
}

function dropBackoffMs(attempts: number): number {
  const exponent = Math.min(8, Math.max(0, attempts - 1));
  return Math.min(
    DB_MIGRATION_LEASE_DROP_RETRY_CAP_MS,
    DB_MIGRATION_LEASE_DROP_RETRY_MS * 2 ** exponent
  );
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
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
  return CallerSchema.parse(JSON.parse(raw));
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

  readonly #config: StsConfig;
  readonly #env: Env;
  readonly #db: DbMigrationLeaseDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #manager: InfisicalClient;
  /** Cached direct-mode issuer passwords in memory only, keyed by secret name. */
  readonly #passwords = new Map<string, { value: string; readAt: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#config = config;
    this.#env = env;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#stream = `sts:${config.environment}:db-migration-leases`;
    const minting = mintingLogin(config);
    this.#manager = new InfisicalClient(minting.manager, () =>
      signManagerAssertion(env, config, minting.principal)
    );
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
    });
  }

  /**
   * Issues one short-lived migration login for the caller's grant. Never retried by STS: a
   * Postgres `create_lease` call whose answer was lost may have created a login, which the alarm
   * drops after expiry.
   */
  async issue(raw: DbMigrationLeaseIssueRequest): Promise<DbMigrationLeaseIssueResult> {
    const input = DbMigrationLeaseIssueRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;

    const callStartedAt = Date.now();
    const deadline =
      Math.min(input.requestedAt, callStartedAt) + DB_MIGRATION_LEASE_ISSUE_BUDGET_MS;
    if (callStartedAt >= deadline) {
      console.error('sts: db migration lease request reached the object after its budget', {
        workload: input.caller.workload,
        target: input.grant.target,
      });
      return UNAVAILABLE;
    }

    const limited = this.#limitFor(input.caller, input.grant, callStartedAt);
    if (limited !== null) return limited;

    const leaseId = crypto.randomUUID();
    const roleName = newMigrationRoleName(input.caller.run.runId);
    const { slot } = this.#db
      .insert(schema.dbMigrationLease)
      .values({
        leaseId,
        workload: input.caller.workload,
        caller: JSON.stringify(input.caller),
        runId: input.caller.run.runId,
        runAttempt: input.caller.run.runAttempt ?? null,
        target: input.grant.target,
        roleName,
        state: 'pending',
        createdAt: callStartedAt,
        expiresAt: deadline,
      })
      .returning({ slot: schema.dbMigrationLease.slot })
      .get();

    try {
      return await this.#create(
        slot,
        leaseId,
        roleName,
        input.caller,
        input.grant,
        input.ttlSeconds,
        deadline
      );
    } finally {
      await this.#scheduleAlarm(Date.now(), false);
    }
  }

  /**
   * Revokes one of the caller's own migration leases (same workload AND same GitHub run id).
   * Idempotent if the lease is already dropped.
   */
  async revoke(raw: DbMigrationLeaseRevokeRequest): Promise<DbMigrationLeaseRevokeOutcome> {
    const input = DbMigrationLeaseRevokeRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;

    const row = this.#db
      .select()
      .from(schema.dbMigrationLease)
      .where(eq(schema.dbMigrationLease.leaseId, input.leaseId))
      .get();

    if (row === undefined) return { status: 'not_found', reason: 'unknown_lease' };
    if (row.workload !== input.caller.workload) return { status: 'not_found', reason: 'not_owner' };
    if (row.runId !== input.caller.run.runId) return { status: 'not_found', reason: 'other_run' };
    if (row.state === 'dropped' || row.state === 'unconfirmed') return { status: 'revoked' };
    if (row.state === 'failed' && row.dropCause === null) return { status: 'revoked' };

    try {
      const outcome = await this.#dropNow(row, input.caller, 'caller');
      return outcome === 'done' ? { status: 'revoked' } : UNAVAILABLE;
    } finally {
      await this.#scheduleAlarm(Date.now(), false);
    }
  }

  /**
   * Alarm loop:
   * 1. Drops active leases whose `expiresAt <= now` and retries owed drops past `dropRetryAt`.
   * 2. Marks drops older than `expiresAt + 24h` as `unconfirmed` and audits them.
   * 3. Relays audit events to `AUDIT_QUEUE` and prunes rows past retention.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    // Pending rows whose budget elapsed without updating (isolate crash) become owed drops so any
    // role Postgres may have created is still cleaned up.
    this.#db
      .update(schema.dbMigrationLease)
      .set({ state: 'failed', dropCause: 'late', dropRetryAt: now })
      .where(
        and(
          eq(schema.dbMigrationLease.state, 'pending'),
          lte(schema.dbMigrationLease.expiresAt, now)
        )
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

    for (const row of owed) {
      const cause = row.dropCause;
      if (cause === null) continue;
      const caller = parseStoredCaller(row.caller);
      if (now >= row.expiresAt + DB_MIGRATION_LEASE_DROP_CLEANUP_MS) {
        this.#markUnconfirmed(row, now);
        await this.#auditDropped(
          caller,
          row.target,
          row.leaseId,
          row.roleName,
          cause,
          'unconfirmed'
        );
        console.error('sts: db migration lease drop unconfirmed past 24h window; check pg_roles', {
          workload: row.workload,
          target: row.target,
          leaseId: row.leaseId,
          roleName: row.roleName,
        });
        continue;
      }
      await this.#dropNow(row, caller, cause);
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
    await this.#scheduleAlarm(Date.now(), relayFailed);
  }

  async #create(
    slot: number,
    leaseId: string,
    roleName: string,
    caller: DbMigrationLeaseAuditCaller,
    grant: DbMigrationLeaseGrant,
    ttlSeconds: number,
    deadline: number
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

    const password = newMigrationPassword();
    const verifier = await scramVerifier(password);
    const issuedAt = Date.now();
    const expiresAt = issuedAt + ttlSeconds * 1000;
    const validUntil = new Date(expiresAt);

    const { outcome: created, retried } = await this.#withConnectionRetry(
      timeoutMs =>
        DbMigrationLeaseDO.postgresClient.createLease(
          resolved.connection,
          { roleName, passwordVerifier: verifier, validUntil },
          timeoutMs
        ),
      deadline
    );

    if (created.status !== 'ok') {
      if (created.status === 'auth_failed' && resolved.targetConfig.mode === 'direct') {
        this.#passwords.delete(resolved.targetConfig.passwordSecret);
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

    if (Date.now() > deadline) {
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

    if (Date.now() > deadline) {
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
    const row = this.#db
      .select()
      .from(schema.dbMigrationLease)
      .where(eq(schema.dbMigrationLease.slot, slot))
      .get();
    if (row !== undefined) {
      await this.#dropNow(row, caller, cause);
    }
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

  async #dropNow(
    row: DbMigrationLeaseRow,
    caller: DbMigrationLeaseAuditCaller,
    cause: DbMigrationLeaseDropCause
  ): Promise<'done' | 'retry'> {
    const now = Date.now();
    const resolved = await this.#resolveConnection(row.target);
    if (resolved.status !== 'ok') {
      return await this.#recordDropFailure(row, caller, cause, now, resolved.detail);
    }
    const { outcome: dropped } = await this.#withConnectionRetry(timeoutMs =>
      DbMigrationLeaseDO.postgresClient.dropLease(resolved.connection, row.roleName, timeoutMs)
    );
    if (dropped.status === 'dropped' || dropped.status === 'gone') {
      this.#db
        .update(schema.dbMigrationLease)
        .set({
          state: row.state === 'active' ? 'dropped' : row.state,
          endedAt: now,
          dropCause: null,
          dropRetryAt: null,
        })
        .where(eq(schema.dbMigrationLease.slot, row.slot))
        .run();
      await this.#auditDropped(
        caller,
        row.target,
        row.leaseId,
        row.roleName,
        cause,
        dropped.status
      );
      return 'done';
    }
    if (dropped.status === 'auth_failed' && resolved.targetConfig.mode === 'direct') {
      this.#passwords.delete(resolved.targetConfig.passwordSecret);
    }
    return await this.#recordDropFailure(row, caller, cause, now, dropped.detail);
  }

  async #recordDropFailure(
    row: DbMigrationLeaseRow,
    caller: DbMigrationLeaseAuditCaller,
    cause: DbMigrationLeaseDropCause,
    now: number,
    detail: string
  ): Promise<'retry'> {
    const attempts = row.dropAttempts + 1;
    const retryAt = now + dropBackoffMs(attempts);
    console.warn('sts: db migration lease drop failed; scheduled for retry', {
      workload: row.workload,
      target: row.target,
      leaseId: row.leaseId,
      roleName: row.roleName,
      cause,
      attempts,
      detail,
    });
    if (!row.dropFailureAudited) {
      await this.#auditDropped(caller, row.target, row.leaseId, row.roleName, cause, 'drop_failed');
    }
    this.#db
      .update(schema.dbMigrationLease)
      .set({
        dropCause: cause,
        dropRetryAt: retryAt,
        dropAttempts: attempts,
        dropFailureAudited: true,
      })
      .where(eq(schema.dbMigrationLease.slot, row.slot))
      .run();
    return 'retry';
  }

  #markUnconfirmed(row: DbMigrationLeaseRow, now: number): void {
    this.#db
      .update(schema.dbMigrationLease)
      .set({
        state: row.state === 'active' ? 'unconfirmed' : row.state,
        endedAt: now,
        dropCause: null,
        dropRetryAt: null,
      })
      .where(eq(schema.dbMigrationLease.slot, row.slot))
      .run();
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
   * `deadline`, no retry starts (or finishes its wait) past it, and each call gets only the
   * remaining budget for its connect and queries. `retried` tells the caller a create may have
   * committed before the failure answered, so a role may exist even though no call said `ok`.
   */
  async #withConnectionRetry<T extends { status: string; sqlState?: string }>(
    call: (timeoutMs?: number) => Promise<T>,
    deadline?: number
  ): Promise<{ outcome: T; retried: boolean }> {
    const remaining = () =>
      deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    let outcome = await call(remaining());
    let retried = false;
    for (const delayMs of PG_QUICK_RETRY_DELAYS_MS) {
      if (outcome.status !== 'unavailable' || outcome.sqlState !== TRANSIENT_CONNECTION_SQLSTATE) {
        break;
      }
      if (deadline !== undefined && Date.now() + delayMs >= deadline) break;
      await sleep(delayMs);
      // The wait may have used the rest of the budget: no call may start past the deadline.
      if (deadline !== undefined && Date.now() >= deadline) break;
      outcome = await call(remaining());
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

    const attempt = caller.run.runAttempt ?? null;
    const inRun = counted.filter(
      row => row.runId === caller.run.runId && (row.runAttempt ?? null) === attempt
    );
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
    const failedInRun = failed.filter(
      row => row.runId === caller.run.runId && (row.runAttempt ?? null) === attempt
    );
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
    const cached = this.#passwords.get(secretName);
    if (cached !== undefined && Date.now() - cached.readAt < MINTING_CREDENTIAL_CACHE_MS) {
      return {
        status: 'ok',
        targetConfig,
        connection: {
          mode: 'direct',
          host: targetConfig.host,
          port: targetConfig.port,
          database: targetConfig.database,
          user: targetConfig.user,
          password: cached.value,
        },
      };
    }
    const read = await this.#manager.readMintingSecret(secretName);
    if (read.status === 'missing') {
      this.#passwords.delete(secretName);
      return { status: 'not_configured', detail: `${secretName} is missing in /ci/minting` };
    }
    if (read.status !== 'ok') {
      return { status: 'unavailable', detail: read.detail };
    }
    this.#passwords.set(secretName, { value: read.value, readAt: Date.now() });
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

  async #auditDropped(
    caller: DbMigrationLeaseAuditCaller,
    target: DbMigrationLeaseTarget,
    leaseId: string,
    roleName: string,
    cause: DbMigrationLeaseDropCause,
    result: 'dropped' | 'gone' | 'drop_failed' | 'unconfirmed'
  ): Promise<void> {
    try {
      await this.#audit.append(
        this.#stream,
        dbMigrationLeaseDroppedEvent({
          environment: this.#config.environment,
          caller,
          target,
          leaseId,
          roleName,
          cause,
          result,
        })
      );
    } catch (error) {
      console.error('sts: db migration lease dropped audit append failed', {
        workload: caller.workload,
        leaseId,
        reason: errorName(error),
      });
    }
  }

  #pruneRows(now: number): void {
    const cutoff = now - DB_MIGRATION_LEASE_ROW_RETENTION_MS;
    this.#db
      .delete(schema.dbMigrationLease)
      .where(
        and(
          isNull(schema.dbMigrationLease.dropCause),
          isNotNull(schema.dbMigrationLease.endedAt),
          lt(schema.dbMigrationLease.endedAt, cutoff)
        )
      )
      .run();
  }

  async #scheduleAlarm(now: number, relayFailed: boolean): Promise<void> {
    const candidates: number[] = [];

    const nextExpiry = this.#db
      .select({ expiresAt: schema.dbMigrationLease.expiresAt })
      .from(schema.dbMigrationLease)
      .where(
        and(
          inArray(schema.dbMigrationLease.state, ['pending', 'active']),
          isNull(schema.dbMigrationLease.dropCause)
        )
      )
      .orderBy(asc(schema.dbMigrationLease.expiresAt))
      .limit(1)
      .get();
    if (nextExpiry !== undefined) candidates.push(nextExpiry.expiresAt);

    const nextRetry = this.#db
      .select({ dropRetryAt: schema.dbMigrationLease.dropRetryAt })
      .from(schema.dbMigrationLease)
      .where(isNotNull(schema.dbMigrationLease.dropCause))
      .orderBy(asc(schema.dbMigrationLease.dropRetryAt))
      .limit(1)
      .get();
    if (nextRetry !== undefined) candidates.push(nextRetry.dropRetryAt ?? now);
    if (this.#audit.hasUnrelayed()) {
      candidates.push(now + (relayFailed ? RELAY_RETRY_MS : RELAY_DELAY_MS));
    } else if (this.#audit.hasRows()) {
      candidates.push(Math.max(now + 1_000, this.#audit.nextPruneAt()));
    }

    if (candidates.length === 0) return;
    const targetAt = Math.max(now + 1_000, Math.min(...candidates));
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > targetAt) {
      await this.ctx.storage.setAlarm(targetAt);
    }
  }
}
