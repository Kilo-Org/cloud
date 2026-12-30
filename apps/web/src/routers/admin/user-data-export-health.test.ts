import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS,
} from '@kilocode/uts-contracts';
import {
  buildExportHealthSql,
  classifyExportHealth,
  EXPORT_LEASE_MAX_ATTEMPTS,
  hasLegacyGeneratorState,
  type ExportHealthInput,
} from './user-data-export-health';

const AS_OF = '2026-08-09T19:00:00.000Z';

function input(overrides: Partial<ExportHealthInput> = {}): ExportHealthInput {
  return {
    status: 'queued',
    attemptCount: 0,
    leaseExpiresAt: null,
    hasWorkerLease: false,
    currentOutboxId: 'outbox-id',
    currentOutboxAvailableAt: '2026-08-09T18:59:00.000Z',
    currentOutboxSentAt: '2026-08-09T18:59:01.000Z',
    currentOutboxAttemptCount: 0,
    hasMultipartUpload: false,
    hasLegacyGeneratorState: false,
    hasR2Object: false,
    expiresAt: null,
    emailStatus: 'pending',
    emailAttemptCount: 0,
    emailLeaseExpiresAt: null,
    ...overrides,
  };
}

describe('classifyExportHealth', () => {
  it('classifies a published queued export as healthy and claimable', () => {
    const health = classifyExportHealth(input(), AS_OF);

    expect(health).toMatchObject({
      severity: 'ok',
      execution: 'waiting_dispatch',
      dispatch: 'published',
      email: 'not_applicable',
      reasons: [],
      automaticWork: { workerClaim: true },
    });
  });

  it('classifies stale processing leases by retry exhaustion threshold', () => {
    const retryable = classifyExportHealth(
      input({
        status: 'processing',
        attemptCount: 4,
        hasWorkerLease: true,
        leaseExpiresAt: '2026-08-09T18:45:00.000Z',
      }),
      AS_OF
    );
    const exhausted = classifyExportHealth(
      input({
        status: 'processing',
        attemptCount: 5,
        hasWorkerLease: true,
        leaseExpiresAt: '2026-08-09T18:45:00.000Z',
      }),
      AS_OF
    );

    expect(retryable).toMatchObject({
      severity: 'degraded',
      execution: 'lease_recovery_due',
      automaticWork: { reconcileToQueued: true, reconcileToFailed: false },
    });
    expect(exhausted).toMatchObject({
      severity: 'error',
      execution: 'lease_attempts_exhausted',
      automaticWork: { reconcileToQueued: false, reconcileToFailed: true },
    });
  });

  it('reports missing control-plane state and invalid lease shapes as errors', () => {
    const health = classifyExportHealth(
      input({
        status: 'finalizing',
        currentOutboxId: null,
        currentOutboxAvailableAt: null,
        currentOutboxSentAt: null,
      }),
      AS_OF
    );

    expect(health.severity).toBe('error');
    expect(health.dispatch).toBe('missing');
    expect(health.reasons).toEqual(
      expect.arrayContaining(['active_outbox_missing', 'finalizing_without_lease'])
    );
  });

  it('classifies processing without a worker lease as an error', () => {
    const health = classifyExportHealth(
      input({
        status: 'processing',
        hasWorkerLease: false,
        leaseExpiresAt: null,
      }),
      AS_OF
    );

    expect(health).toMatchObject({
      severity: 'error',
      execution: 'inconsistent',
      dispatch: 'published',
      reasons: expect.arrayContaining(['processing_without_lease']),
    });
  });

  it('distinguishes retryable and stranded email delivery', () => {
    const retryable = classifyExportHealth(
      input({
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'sending',
        emailAttemptCount: 2,
        emailLeaseExpiresAt: '2026-08-09T18:50:00.000Z',
      }),
      AS_OF
    );
    const stranded = classifyExportHealth(
      input({
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-16T19:00:00.000Z',
        emailStatus: 'sending',
        emailAttemptCount: 4,
        emailLeaseExpiresAt: '2026-08-09T18:50:00.000Z',
      }),
      AS_OF
    );

    expect(retryable).toMatchObject({
      severity: 'degraded',
      email: 'retry_due',
      automaticWork: { sendOrReclaimEmail: true },
    });
    expect(stranded).toMatchObject({
      severity: 'error',
      email: 'stranded',
      automaticWork: { sendOrReclaimEmail: false },
    });
  });

  it('marks retained ready objects for automatic expiry cleanup', () => {
    const health = classifyExportHealth(
      input({
        status: 'ready',
        hasR2Object: true,
        expiresAt: '2026-08-09T18:00:00.000Z',
        emailStatus: 'sent',
      }),
      AS_OF
    );

    expect(health).toMatchObject({
      severity: 'degraded',
      execution: 'expiry_due',
      automaticWork: { expireReadyObject: true, downloadAvailable: false },
    });
  });

  it('treats ready exports with a retained object and no expiry as expiry due', () => {
    const health = classifyExportHealth(
      input({
        status: 'ready',
        hasR2Object: true,
        expiresAt: null,
        emailStatus: 'pending',
      }),
      AS_OF
    );

    expect(health).toMatchObject({
      severity: 'degraded',
      execution: 'expiry_due',
      email: 'window_closed',
      automaticWork: { expireReadyObject: true, downloadAvailable: false },
    });
    expect(health.reasons).toContain('expiry_cleanup_due');
  });

  it('derives the lease limit and stale-lease SQL from the shared contract', () => {
    expect(EXPORT_LEASE_MAX_ATTEMPTS).toBe(USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS);
    const dialect = new PgDialect();
    const staleLease = buildExportHealthSql(sql`now()`).staleLease;
    const query = dialect.sqlToQuery(staleLease);
    expect(query.sql).toContain(`e.status IN (${USER_DATA_EXPORT_LEASED_STATUS_SQL})`);
  });

  it('accepts a shared persisted-parts predicate override without changing defaults', () => {
    const dialect = new PgDialect();
    const defaultSql = dialect.sqlToQuery(buildExportHealthSql(sql`now()`).needsAttention).sql;
    expect(defaultSql).toContain(
      'EXISTS (SELECT 1 FROM user_data_export_parts legacy_parts WHERE legacy_parts.export_id = e.id)'
    );

    const overrideSql = dialect.sqlToQuery(
      buildExportHealthSql(sql`now()`, {
        hasPersistedPartsSql: sql`e.id IN (SELECT export_id FROM legacy_part_exports)`,
      }).needsAttention
    ).sql;
    expect(overrideSql).not.toContain('EXISTS (SELECT 1 FROM user_data_export_parts');
    expect(overrideSql).toContain('e.id IN (SELECT export_id FROM legacy_part_exports)');
  });

  it('detects legacy generator state from any legacy field', () => {
    expect(
      hasLegacyGeneratorState({
        currentSource: null,
        hasSourceCursor: false,
        nextPartNumber: 1,
        hasPersistedParts: false,
      })
    ).toBe(false);
    expect(
      hasLegacyGeneratorState({
        currentSource: 'kilocode_users',
        hasSourceCursor: false,
        nextPartNumber: 1,
        hasPersistedParts: false,
      })
    ).toBe(true);
    expect(
      hasLegacyGeneratorState({
        currentSource: null,
        hasSourceCursor: true,
        nextPartNumber: 1,
        hasPersistedParts: false,
      })
    ).toBe(true);
    expect(
      hasLegacyGeneratorState({
        currentSource: null,
        hasSourceCursor: false,
        nextPartNumber: 2,
        hasPersistedParts: false,
      })
    ).toBe(true);
    expect(
      hasLegacyGeneratorState({
        currentSource: null,
        hasSourceCursor: false,
        nextPartNumber: 1,
        hasPersistedParts: true,
      })
    ).toBe(true);
  });
});
