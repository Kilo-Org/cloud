import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PARTITION_RUNWAY_DAYS, errorFields, runMaintenance } from '../../src/audit/maintenance';
import { PARTITION_RUNWAY } from '../../src/audit/outbox';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';

describe('maintenance errorFields', () => {
  it('keeps the connection system code beside the SQLSTATE details', () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: undefined,
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
    expect(errorFields(error)).toEqual({
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: undefined,
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
  });
});

describe('audit partition runway', () => {
  it('counts today plus the days before the alert threshold', () => {
    expect(PARTITION_RUNWAY_DAYS).toBe(8);
    expect(PARTITION_RUNWAY).toContain('generate_series(0, 7)');
  });

  it('matches the lead hardcoded in the partition maintenance migration', () => {
    const migration = readFileSync(
      fileURLToPath(new URL('../../migrations/0002_audit_outbox.sql', import.meta.url).href),
      'utf8'
    );
    expect(migration).toContain(
      `audit_partition_maintenance_at(now(), ${PARTITION_RUNWAY_DAYS - 1})`
    );
  });

  it('alerts with expected 8 when only 7 days of partitions exist', async () => {
    const store = {
      rows: async () => [],
      drizzle: async (work: (db: unknown) => Promise<unknown>) =>
        work({ execute: async () => ({ rows: [{ days: 7 }] }) }),
    } as unknown as IdentityStore;
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(line => {
      errors.push(String(line));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runMaintenance(store);
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
    expect(errors.map(line => JSON.parse(line))).toContainEqual({
      event: 'uts.audit_partitions.runway_short',
      days: 7,
      expected: 8,
    });
  });
});
