import { z } from 'zod';
import {
  CI_CALLER_DENIED_REASONS,
  InvalidRequestSchema,
  RetryAfterSchema,
  UnavailableSchema,
  ciIssueResultHttpStatus,
  ciRevokeResultHttpStatus,
} from './ci-route';

/**
 * CI database migration lease contracts: a GitHub Actions migration job posts its GitHub OIDC
 * token to `POST /v1/ci/db-migration-lease` and receives a short-lived, migration-only Postgres
 * connection URL created by Kilo STS, then posts `{ leaseId }` to
 * `POST /v1/ci/db-migration-lease/revoke` at job end.
 */

export const STS_DB_MIGRATION_LEASE_HTTP_PATH = '/v1/ci/db-migration-lease';
export const STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH = '/v1/ci/db-migration-lease/revoke';

/**
 * The databases STS can issue short-lived logins for: `app` and `uts` are DDL-capable migration
 * leases; `app-readonly` and `app-dml` are least-privilege operator-script leases on the app
 * database.
 */
export const DB_MIGRATION_LEASE_TARGETS = ['app', 'uts', 'app-readonly', 'app-dml'] as const;
export type DbMigrationLeaseTarget = (typeof DB_MIGRATION_LEASE_TARGETS)[number];
export const DbMigrationLeaseTargetSchema = z.enum(DB_MIGRATION_LEASE_TARGETS);

/** The operator-script targets: read-only and DML access without DDL. */
export const DB_OPERATOR_LEASE_TARGETS = ['app-readonly', 'app-dml'] as const;
export type DbOperatorLeaseTarget = (typeof DB_OPERATOR_LEASE_TARGETS)[number];

const OPERATOR_TARGETS: ReadonlySet<DbMigrationLeaseTarget> = new Set(DB_OPERATOR_LEASE_TARGETS);

/** Whether `target` is an operator-script lease (least privilege, no DDL). */
export function isDbOperatorLeaseTarget(
  target: DbMigrationLeaseTarget
): target is DbOperatorLeaseTarget {
  return OPERATOR_TARGETS.has(target);
}

/**
 * The ephemeral role name prefix for a target: `kilo_mig_` for DDL-capable migrations, `kilo_ro_`
 * for read-only operator scripts, `kilo_op_` for DML operator scripts.
 */
export function dbLeaseRolePrefixForTarget(
  target: DbMigrationLeaseTarget
): 'kilo_mig_' | 'kilo_ro_' | 'kilo_op_' {
  switch (target) {
    case 'app':
    case 'uts':
      return 'kilo_mig_';
    case 'app-readonly':
      return 'kilo_ro_';
    case 'app-dml':
      return 'kilo_op_';
  }
}

/** Bounds on the statement timeout an operator-script lease requests, in milliseconds. */
export const DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS = 5_000;
export const DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS = 120_000;
export const DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS = 1_800_000;

/** Shortest, default (15 minutes) and longest allowed migration lease lifetimes. */
export const DB_MIGRATION_LEASE_MIN_TTL_SECONDS = 5 * 60;
export const DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS = 15 * 60;
export const DB_MIGRATION_LEASE_MAX_TTL_SECONDS = 30 * 60;

/** A lease lifetime in whole seconds, within the allowed bounds. */
const LeaseTtlSecondsSchema = z
  .number()
  .int()
  .min(DB_MIGRATION_LEASE_MIN_TTL_SECONDS)
  .max(DB_MIGRATION_LEASE_MAX_TTL_SECONDS);

/** An operator-script statement timeout in whole milliseconds, within the allowed bounds. */
export const DbOperatorStatementTimeoutMsSchema = z
  .number()
  .int()
  .min(DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS)
  .max(DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS);

/** The PostgreSQL access mode an operator lease grants for each operator target. */
export type DbOperatorLeaseAccessMode = 'readonly' | 'dml';

/** Exhaustively maps an operator target to its PostgreSQL access mode. */
export function dbOperatorAccessModeForTarget(
  target: DbOperatorLeaseTarget
): DbOperatorLeaseAccessMode {
  switch (target) {
    case 'app-readonly':
      return 'readonly';
    case 'app-dml':
      return 'dml';
    default: {
      const unreachable: never = target;
      return unreachable;
    }
  }
}

/**
 * Whether `statementTimeoutMs` is valid for `target`: operator targets require a timeout within
 * the schema bounds and at most `maxStatementTimeoutMs`; migration targets take none.
 */
export function isValidDbOperatorStatementTimeoutForTarget(
  target: DbMigrationLeaseTarget,
  statementTimeoutMs: number | undefined,
  maxStatementTimeoutMs?: number
): boolean {
  if (!isDbOperatorLeaseTarget(target)) return statementTimeoutMs === undefined;
  if (statementTimeoutMs === undefined) return false;
  return (
    DbOperatorStatementTimeoutMsSchema.safeParse(statementTimeoutMs).success &&
    statementTimeoutMs <= (maxStatementTimeoutMs ?? DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS)
  );
}

/**
 * Resolves the statement timeout for a lease request: non-operator targets reject any timeout;
 * operator targets default to the grant's default (or the contract default) and clamp to the
 * grant's maximum (or the contract maximum). Out-of-range inputs are rejected.
 */
export function resolveDbOperatorStatementTimeoutMs(
  target: DbMigrationLeaseTarget,
  statementTimeoutMs: number | undefined,
  grant: {
    defaultStatementTimeoutMs?: number;
    maxStatementTimeoutMs?: number;
  } = {}
): { ok: true; statementTimeoutMs: number | undefined } | { ok: false } {
  if (!isDbOperatorLeaseTarget(target)) {
    return statementTimeoutMs === undefined
      ? { ok: true, statementTimeoutMs: undefined }
      : { ok: false };
  }
  if (
    statementTimeoutMs !== undefined &&
    !DbOperatorStatementTimeoutMsSchema.safeParse(statementTimeoutMs).success
  ) {
    return { ok: false };
  }
  const requested =
    statementTimeoutMs ??
    grant.defaultStatementTimeoutMs ??
    DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS;
  if (!DbOperatorStatementTimeoutMsSchema.safeParse(requested).success) {
    return { ok: false };
  }
  const clamped = Math.min(
    requested,
    grant.maxStatementTimeoutMs ?? DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS
  );
  if (!DbOperatorStatementTimeoutMsSchema.safeParse(clamped).success) {
    return { ok: false };
  }
  return { ok: true, statementTimeoutMs: clamped };
}

/** Each issued migration lease carries a UUIDv4 lease id for revocation and audit correlation. */
export const DbMigrationLeaseIdSchema = z.uuid();

/**
 * Every ephemeral lease login follows `kilo_mig_<runid>_<rand>` for migrations, `kilo_ro_...` for
 * read-only operator scripts, and `kilo_op_...` for DML operator scripts: at most 42 characters
 * (well under PostgreSQL's 63-byte identifier cap), safe to quote as a PostgreSQL identifier and
 * matched by the database helper's `check_username`.
 */
export const DbMigrationRoleNameSchema = z
  .string()
  .regex(/^kilo_(?:mig|ro|op)_[0-9]{1,20}_[a-z0-9]{12}$/);

/**
 * The issue body: `{}` uses the policy grant's target and default lifetime, or the caller may
 * name the target explicitly (must match its policy's grant) and/or request a shorter lifetime
 * (clamped to the policy's `ttlSeconds`). `statementTimeoutMs` is allowed only for an operator
 * target and is clamped to the policy grant's `maxStatementTimeoutMs`.
 */
export const DbMigrationLeaseRequestSchema = z.strictObject({
  target: DbMigrationLeaseTargetSchema.optional(),
  ttlSeconds: LeaseTtlSecondsSchema.optional(),
  statementTimeoutMs: DbOperatorStatementTimeoutMsSchema.optional(),
});

export const DbMigrationLeaseRevokeRequestSchema = z.strictObject({
  leaseId: DbMigrationLeaseIdSchema,
});
export type DbMigrationLeaseRevokeRequest = z.infer<typeof DbMigrationLeaseRevokeRequestSchema>;

/**
 * Non-retryable: the caller holds no `db-migration-lease` grant (`grant_not_allowed`), asked for a
 * different target than its policy grants (`target_mismatch`), or STS's own target configuration
 * or issuer credential is missing (`not_configured`).
 */
export const DB_MIGRATION_LEASE_DENIED_REASONS = [
  ...CI_CALLER_DENIED_REASONS,
  'grant_not_allowed',
  'target_mismatch',
  'not_configured',
] as const;

/**
 * Retryable after `retryAfterSeconds`: the workload has hit its hourly cap (`rate_limited`), its
 * GitHub run attempt has hit its per-run cap (`run_limit`), too many leases are active at once
 * (`active_limit`), or the run/workload has hit its failed-attempt cap (`failure_limit`).
 */
export const DB_MIGRATION_LEASE_LIMITED_REASONS = [
  'rate_limited',
  'run_limit',
  'active_limit',
  'failure_limit',
] as const;
export type DbMigrationLeaseLimitedReason = (typeof DB_MIGRATION_LEASE_LIMITED_REASONS)[number];

const IssuedDbMigrationLeaseSchema = z.strictObject({
  status: z.literal('ok'),
  leaseId: DbMigrationLeaseIdSchema,
  target: DbMigrationLeaseTargetSchema,
  roleName: DbMigrationRoleNameSchema,
  connectionUrl: z.string().regex(/^postgresql:\/\/[^\s]+$/),
  expiresAt: z.iso.datetime(),
  ttlSeconds: LeaseTtlSecondsSchema,
  statementTimeoutMs: DbOperatorStatementTimeoutMsSchema.optional(),
});

export const DbMigrationLeaseResultSchema = z
  .discriminatedUnion('status', [
    IssuedDbMigrationLeaseSchema,
    InvalidRequestSchema,
    z.strictObject({
      status: z.literal('denied'),
      reason: z.enum(DB_MIGRATION_LEASE_DENIED_REASONS),
    }),
    z.strictObject({
      status: z.literal('limited'),
      reason: z.enum(DB_MIGRATION_LEASE_LIMITED_REASONS),
      retryAfterSeconds: RetryAfterSchema,
    }),
    UnavailableSchema,
  ])
  .superRefine((result, ctx) => {
    if (result.status !== 'ok') return;
    const prefix = dbLeaseRolePrefixForTarget(result.target);
    if (!result.roleName.startsWith(prefix)) {
      ctx.addIssue({
        code: 'custom',
        path: ['roleName'],
        message: `roleName must start with ${prefix} for target ${result.target}`,
      });
    }
    if (!isValidDbOperatorStatementTimeoutForTarget(result.target, result.statementTimeoutMs)) {
      ctx.addIssue({
        code: 'custom',
        path: ['statementTimeoutMs'],
        message: isDbOperatorLeaseTarget(result.target)
          ? `statementTimeoutMs is required for target ${result.target}`
          : `statementTimeoutMs is not allowed for target ${result.target}`,
      });
    }
  });
export type DbMigrationLeaseResult = z.infer<typeof DbMigrationLeaseResultSchema>;

/**
 * `revoked` also answers for the caller's own lease that was already dropped. `not_found` answers
 * for a lease id STS never issued to this caller's workload and run, another workload's included,
 * so a caller learns nothing about other leases.
 */
export const DbMigrationLeaseRevokeResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('revoked'), leaseId: DbMigrationLeaseIdSchema }),
  z.strictObject({ status: z.literal('not_found') }),
  InvalidRequestSchema,
  z.strictObject({
    status: z.literal('denied'),
    reason: z.enum(CI_CALLER_DENIED_REASONS),
  }),
  UnavailableSchema,
]);
export type DbMigrationLeaseRevokeResult = z.infer<typeof DbMigrationLeaseRevokeResultSchema>;

/**
 * HTTP status of an issue answer: ok 200, invalid_request 400, denied 401 (identity) or 403,
 * limited 429 and unavailable 503, both with `Retry-After`.
 */
export function dbMigrationLeaseResultHttpStatus(
  result: DbMigrationLeaseResult
): 200 | 400 | 401 | 403 | 429 | 503 {
  return ciIssueResultHttpStatus(result);
}

/** HTTP status of a revoke answer: revoked 200, not_found 404, the rest as for an issue. */
export function dbMigrationLeaseRevokeResultHttpStatus(
  result: DbMigrationLeaseRevokeResult
): 200 | 400 | 401 | 403 | 404 | 503 {
  return ciRevokeResultHttpStatus(result);
}
