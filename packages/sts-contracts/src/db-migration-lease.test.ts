import { describe, expect, it } from 'vitest';
import {
  DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS,
  DB_MIGRATION_LEASE_MAX_TTL_SECONDS,
  DB_MIGRATION_LEASE_MIN_TTL_SECONDS,
  DB_MIGRATION_LEASE_TARGETS,
  DB_OPERATOR_LEASE_TARGETS,
  DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS,
  DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS,
  DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS,
  DbMigrationLeaseRequestSchema,
  DbMigrationLeaseResultSchema,
  DbMigrationLeaseRevokeRequestSchema,
  DbMigrationLeaseRevokeResultSchema,
  DbMigrationRoleNameSchema,
  dbLeaseRolePrefixForTarget,
  dbMigrationLeaseResultHttpStatus,
  dbMigrationLeaseRevokeResultHttpStatus,
  dbOperatorAccessModeForTarget,
  isDbOperatorLeaseTarget,
  isValidDbOperatorStatementTimeoutForTarget,
  resolveDbOperatorStatementTimeoutMs,
} from './db-migration-lease';

describe('db-migration-lease contracts', () => {
  it('lists the migration and operator targets with their role prefixes', () => {
    expect(DB_MIGRATION_LEASE_TARGETS).toEqual(['app', 'uts', 'app-readonly', 'app-dml']);
    expect(DB_OPERATOR_LEASE_TARGETS).toEqual(['app-readonly', 'app-dml']);
    expect(isDbOperatorLeaseTarget('app')).toBe(false);
    expect(isDbOperatorLeaseTarget('uts')).toBe(false);
    expect(isDbOperatorLeaseTarget('app-readonly')).toBe(true);
    expect(isDbOperatorLeaseTarget('app-dml')).toBe(true);
    expect(dbLeaseRolePrefixForTarget('app')).toBe('kilo_mig_');
    expect(dbLeaseRolePrefixForTarget('uts')).toBe('kilo_mig_');
    expect(dbLeaseRolePrefixForTarget('app-readonly')).toBe('kilo_ro_');
    expect(dbLeaseRolePrefixForTarget('app-dml')).toBe('kilo_op_');
  });

  it('maps operator targets to access modes and validates their statement timeouts', () => {
    expect(dbOperatorAccessModeForTarget('app-readonly')).toBe('readonly');
    expect(dbOperatorAccessModeForTarget('app-dml')).toBe('dml');

    expect(isValidDbOperatorStatementTimeoutForTarget('app', undefined)).toBe(true);
    expect(isValidDbOperatorStatementTimeoutForTarget('app', 60_000)).toBe(false);
    expect(isValidDbOperatorStatementTimeoutForTarget('app-readonly', undefined)).toBe(false);
    expect(
      isValidDbOperatorStatementTimeoutForTarget(
        'app-readonly',
        DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS
      )
    ).toBe(true);
    expect(
      isValidDbOperatorStatementTimeoutForTarget(
        'app-readonly',
        DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS - 1
      )
    ).toBe(false);
    expect(isValidDbOperatorStatementTimeoutForTarget('app-dml', 60_000, 30_000)).toBe(false);
    expect(isValidDbOperatorStatementTimeoutForTarget('app-dml', 30_000, 30_000)).toBe(true);

    expect(resolveDbOperatorStatementTimeoutMs('app', undefined)).toEqual({
      ok: true,
      statementTimeoutMs: undefined,
    });
    expect(resolveDbOperatorStatementTimeoutMs('app', 60_000)).toEqual({ ok: false });
    expect(resolveDbOperatorStatementTimeoutMs('app-dml', undefined)).toEqual({
      ok: true,
      statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS,
    });
    expect(
      resolveDbOperatorStatementTimeoutMs('app-dml', undefined, {
        defaultStatementTimeoutMs: 30_000,
      })
    ).toEqual({ ok: true, statementTimeoutMs: 30_000 });
    expect(
      resolveDbOperatorStatementTimeoutMs('app-readonly', 120_000, {
        maxStatementTimeoutMs: 60_000,
      })
    ).toEqual({ ok: true, statementTimeoutMs: 60_000 });
    expect(
      resolveDbOperatorStatementTimeoutMs('app-readonly', DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS + 1)
    ).toEqual({ ok: false });
  });

  it('accepts valid issue and revoke requests and rejects unknown fields or out-of-range TTLs', () => {
    expect(DbMigrationLeaseRequestSchema.parse({})).toEqual({});
    expect(
      DbMigrationLeaseRequestSchema.parse({
        target: 'uts',
        ttlSeconds: DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS,
      })
    ).toEqual({ target: 'uts', ttlSeconds: 900 });
    expect(
      DbMigrationLeaseRequestSchema.parse({
        target: 'app-dml',
        statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS,
      })
    ).toEqual({ target: 'app-dml', statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS });
    expect(DbMigrationLeaseRequestSchema.safeParse({ target: 'other' }).success).toBe(false);
    expect(
      DbMigrationLeaseRequestSchema.safeParse({
        ttlSeconds: DB_MIGRATION_LEASE_MIN_TTL_SECONDS - 1,
      }).success
    ).toBe(false);
    expect(
      DbMigrationLeaseRequestSchema.safeParse({
        ttlSeconds: DB_MIGRATION_LEASE_MAX_TTL_SECONDS + 1,
      }).success
    ).toBe(false);
    expect(
      DbMigrationLeaseRequestSchema.safeParse({
        statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_MIN_MS - 1,
      }).success
    ).toBe(false);
    expect(
      DbMigrationLeaseRequestSchema.safeParse({
        statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS + 1,
      }).success
    ).toBe(false);
    expect(DbMigrationLeaseRequestSchema.safeParse({ statementTimeoutMs: 5_000.5 }).success).toBe(
      false
    );
    expect(DbMigrationLeaseRequestSchema.safeParse({ extra: true }).success).toBe(false);

    const leaseId = '11111111-2222-4333-8444-555555555555';
    expect(DbMigrationLeaseRevokeRequestSchema.parse({ leaseId })).toEqual({ leaseId });
    expect(DbMigrationLeaseRevokeRequestSchema.safeParse({ leaseId: 'not-a-uuid' }).success).toBe(
      false
    );
  });

  it('validates ephemeral lease role names for every target', () => {
    expect(DbMigrationRoleNameSchema.safeParse('kilo_mig_1234567890_ab12cd34ef56').success).toBe(
      true
    );
    expect(DbMigrationRoleNameSchema.safeParse('kilo_ro_1234567890_ab12cd34ef56').success).toBe(
      true
    );
    expect(DbMigrationRoleNameSchema.safeParse('kilo_op_1234567890_ab12cd34ef56').success).toBe(
      true
    );
    expect(DbMigrationRoleNameSchema.safeParse('kilo_mig_abc_ab12cd34ef56').success).toBe(false);
    expect(DbMigrationRoleNameSchema.safeParse('postgres').success).toBe(false);
    expect(DbMigrationRoleNameSchema.safeParse('kilo_mig_1_short').success).toBe(false);
    expect(DbMigrationRoleNameSchema.safeParse('kilo_xx_1_ab12cd34ef56').success).toBe(false);
  });

  it('maps issue and revoke results to their HTTP status codes', () => {
    const samplePassword = crypto.randomUUID().replaceAll('-', '');
    const ok = DbMigrationLeaseResultSchema.parse({
      status: 'ok',
      leaseId: '11111111-2222-4333-8444-555555555555',
      target: 'app',
      roleName: 'kilo_mig_42_ab12cd34ef56',
      connectionUrl: `postgresql://kilo_mig_42_ab12cd34ef56:${samplePassword}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=verify-full`,
      expiresAt: '2026-12-05T12:15:00.000Z',
      ttlSeconds: 900,
    });
    expect(dbMigrationLeaseResultHttpStatus(ok)).toBe(200);

    expect(
      DbMigrationLeaseResultSchema.parse({
        status: 'ok',
        leaseId: '11111111-2222-4333-8444-555555555555',
        target: 'app-readonly',
        roleName: 'kilo_ro_42_ab12cd34ef56',
        connectionUrl: `postgresql://kilo_ro_42_ab12cd34ef56:${samplePassword}@db.nfgbhsncmleckmvzblyn.supabase.co:5432/postgres?sslmode=verify-full`,
        expiresAt: '2026-12-05T12:15:00.000Z',
        ttlSeconds: 1800,
        statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS,
      })
    ).toMatchObject({
      target: 'app-readonly',
      statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_DEFAULT_MS,
    });

    for (const [target, roleName] of [
      ['app', 'kilo_ro_42_ab12cd34ef56'],
      ['uts', 'kilo_op_42_ab12cd34ef56'],
      ['app-readonly', 'kilo_mig_42_ab12cd34ef56'],
      ['app-dml', 'kilo_ro_42_ab12cd34ef56'],
    ] as const) {
      expect(
        DbMigrationLeaseResultSchema.safeParse({
          status: 'ok',
          leaseId: '11111111-2222-4333-8444-555555555555',
          target,
          roleName,
          connectionUrl: `postgresql://${roleName}:${samplePassword}@db.example.test:5432/postgres?sslmode=verify-full`,
          expiresAt: '2026-12-05T12:15:00.000Z',
          ttlSeconds: 900,
        }).success,
        `${target} ${roleName}`
      ).toBe(false);
    }

    expect(
      DbMigrationLeaseResultSchema.safeParse({
        status: 'ok',
        leaseId: '11111111-2222-4333-8444-555555555555',
        target: 'app-readonly',
        roleName: 'kilo_ro_42_ab12cd34ef56',
        connectionUrl: `postgresql://kilo_ro_42_ab12cd34ef56:${samplePassword}@db.example.test:5432/postgres?sslmode=verify-full`,
        expiresAt: '2026-12-05T12:15:00.000Z',
        ttlSeconds: 900,
        statementTimeoutMs: DB_OPERATOR_STATEMENT_TIMEOUT_MAX_MS + 1,
      }).success
    ).toBe(false);

    const baseLease = {
      status: 'ok',
      leaseId: '11111111-2222-4333-8444-555555555555',
      connectionUrl: `postgresql://kilo_ro_42_ab12cd34ef56:${samplePassword}@db.example.test:5432/postgres?sslmode=verify-full`,
      expiresAt: '2026-12-05T12:15:00.000Z',
      ttlSeconds: 900,
    };
    expect(
      DbMigrationLeaseResultSchema.safeParse({
        ...baseLease,
        target: 'app-readonly',
        roleName: 'kilo_ro_42_ab12cd34ef56',
      }).success
    ).toBe(false);
    expect(
      DbMigrationLeaseResultSchema.safeParse({
        ...baseLease,
        target: 'app',
        roleName: 'kilo_mig_42_ab12cd34ef56',
        statementTimeoutMs: 120000,
      }).success
    ).toBe(false);

    expect(dbMigrationLeaseResultHttpStatus({ status: 'invalid_request' })).toBe(400);
    expect(
      dbMigrationLeaseResultHttpStatus({ status: 'denied', reason: 'identity_rejected' })
    ).toBe(401);
    expect(
      dbMigrationLeaseResultHttpStatus({ status: 'denied', reason: 'grant_not_allowed' })
    ).toBe(403);
    expect(dbMigrationLeaseResultHttpStatus({ status: 'denied', reason: 'target_mismatch' })).toBe(
      403
    );
    expect(dbMigrationLeaseResultHttpStatus({ status: 'denied', reason: 'not_configured' })).toBe(
      403
    );
    expect(
      dbMigrationLeaseResultHttpStatus({
        status: 'limited',
        reason: 'run_limit',
        retryAfterSeconds: 60,
      })
    ).toBe(429);
    const failureLimited = DbMigrationLeaseResultSchema.parse({
      status: 'limited',
      reason: 'failure_limit',
      retryAfterSeconds: 120,
    });
    expect(dbMigrationLeaseResultHttpStatus(failureLimited)).toBe(429);
    expect(dbMigrationLeaseResultHttpStatus({ status: 'unavailable', retryAfterSeconds: 30 })).toBe(
      503
    );

    const revoked = DbMigrationLeaseRevokeResultSchema.parse({
      status: 'revoked',
      leaseId: '11111111-2222-4333-8444-555555555555',
    });
    expect(dbMigrationLeaseRevokeResultHttpStatus(revoked)).toBe(200);
    expect(dbMigrationLeaseRevokeResultHttpStatus({ status: 'not_found' })).toBe(404);
    expect(dbMigrationLeaseRevokeResultHttpStatus({ status: 'invalid_request' })).toBe(400);
    expect(
      dbMigrationLeaseRevokeResultHttpStatus({ status: 'denied', reason: 'identity_rejected' })
    ).toBe(401);
    expect(
      dbMigrationLeaseRevokeResultHttpStatus({ status: 'denied', reason: 'environment_mismatch' })
    ).toBe(403);
    expect(
      dbMigrationLeaseRevokeResultHttpStatus({ status: 'unavailable', retryAfterSeconds: 30 })
    ).toBe(503);
  });
});
