import { z } from 'zod';

/**
 * CI database migration lease contracts: a GitHub Actions migration job posts its GitHub OIDC
 * token to `POST /v1/ci/db-migration-lease` and receives a short-lived, migration-only Postgres
 * connection URL created by Kilo STS, then posts `{ leaseId }` to
 * `POST /v1/ci/db-migration-lease/revoke` at job end.
 */

export const STS_DB_MIGRATION_LEASE_HTTP_PATH = '/v1/ci/db-migration-lease';
export const STS_DB_MIGRATION_LEASE_REVOKE_HTTP_PATH = '/v1/ci/db-migration-lease/revoke';

/** The databases STS can issue short-lived migration logins for. */
export const DB_MIGRATION_LEASE_TARGETS = ['app', 'uts'] as const;
export type DbMigrationLeaseTarget = (typeof DB_MIGRATION_LEASE_TARGETS)[number];
export const DbMigrationLeaseTargetSchema = z.enum(DB_MIGRATION_LEASE_TARGETS);

/** Shortest, default (15 minutes) and longest allowed migration lease lifetimes. */
export const DB_MIGRATION_LEASE_MIN_TTL_SECONDS = 5 * 60;
export const DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS = 15 * 60;
export const DB_MIGRATION_LEASE_MAX_TTL_SECONDS = 30 * 60;

/** Each issued migration lease carries a UUIDv4 lease id for revocation and audit correlation. */
export const DbMigrationLeaseIdSchema = z.uuid();

/**
 * Every ephemeral migration login follows `kilo_mig_<runid>_<rand>`: at most 42 characters
 * (well under PostgreSQL's 63-byte identifier cap), safe to quote as a PostgreSQL identifier and
 * matched by the database helper's `check_username`.
 */
export const DbMigrationRoleNameSchema = z.string().regex(/^kilo_mig_[0-9]{1,20}_[a-z0-9]{12}$/);

/**
 * The issue body: `{}` uses the policy grant's target and default lifetime, or the caller may
 * name the target explicitly (must match its policy's grant) and/or request a shorter lifetime
 * (clamped to the policy's `ttlSeconds`).
 */
export const DbMigrationLeaseRequestSchema = z.strictObject({
  target: DbMigrationLeaseTargetSchema.optional(),
  ttlSeconds: z
    .number()
    .int()
    .min(DB_MIGRATION_LEASE_MIN_TTL_SECONDS)
    .max(DB_MIGRATION_LEASE_MAX_TTL_SECONDS)
    .optional(),
});
export type DbMigrationLeaseRequest = z.infer<typeof DbMigrationLeaseRequestSchema>;

export const DbMigrationLeaseRevokeRequestSchema = z.strictObject({
  leaseId: DbMigrationLeaseIdSchema,
});
export type DbMigrationLeaseRevokeRequest = z.infer<typeof DbMigrationLeaseRevokeRequestSchema>;

/** Non-retryable refusals of the caller itself, on both routes. */
export const DB_MIGRATION_LEASE_CALLER_DENIED_REASONS = [
  'identity_rejected',
  'environment_mismatch',
  'unknown_workload',
] as const;
export type DbMigrationLeaseCallerDeniedReason =
  (typeof DB_MIGRATION_LEASE_CALLER_DENIED_REASONS)[number];

/**
 * Non-retryable: the caller holds no `db-migration-lease` grant (`grant_not_allowed`), asked for a
 * different target than its policy grants (`target_mismatch`), or STS's own target configuration
 * or issuer credential is missing (`not_configured`).
 */
export const DB_MIGRATION_LEASE_DENIED_REASONS = [
  ...DB_MIGRATION_LEASE_CALLER_DENIED_REASONS,
  'grant_not_allowed',
  'target_mismatch',
  'not_configured',
] as const;
export type DbMigrationLeaseDeniedReason = (typeof DB_MIGRATION_LEASE_DENIED_REASONS)[number];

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

const RetryAfterSchema = z.number().int().positive().max(3600);

const InvalidRequestSchema = z.strictObject({ status: z.literal('invalid_request') });

const UnavailableSchema = z.strictObject({
  status: z.literal('unavailable'),
  retryAfterSeconds: RetryAfterSchema,
});

const IssuedDbMigrationLeaseSchema = z.strictObject({
  status: z.literal('ok'),
  leaseId: DbMigrationLeaseIdSchema,
  target: DbMigrationLeaseTargetSchema,
  roleName: DbMigrationRoleNameSchema,
  connectionUrl: z.string().regex(/^postgresql:\/\/[^\s]+$/),
  expiresAt: z.iso.datetime(),
  ttlSeconds: z
    .number()
    .int()
    .min(DB_MIGRATION_LEASE_MIN_TTL_SECONDS)
    .max(DB_MIGRATION_LEASE_MAX_TTL_SECONDS),
});
export type IssuedDbMigrationLease = z.infer<typeof IssuedDbMigrationLeaseSchema>;

export const DbMigrationLeaseResultSchema = z.discriminatedUnion('status', [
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
]);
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
    reason: z.enum(DB_MIGRATION_LEASE_CALLER_DENIED_REASONS),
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
  switch (result.status) {
    case 'ok':
      return 200;
    case 'invalid_request':
      return 400;
    case 'denied':
      return result.reason === 'identity_rejected' ? 401 : 403;
    case 'limited':
      return 429;
    case 'unavailable':
      return 503;
  }
}

/** HTTP status of a revoke answer: revoked 200, not_found 404, the rest as for an issue. */
export function dbMigrationLeaseRevokeResultHttpStatus(
  result: DbMigrationLeaseRevokeResult
): 200 | 400 | 401 | 403 | 404 | 503 {
  switch (result.status) {
    case 'revoked':
      return 200;
    case 'not_found':
      return 404;
    case 'invalid_request':
      return 400;
    case 'denied':
      return result.reason === 'identity_rejected' ? 401 : 403;
    case 'unavailable':
      return 503;
  }
}
