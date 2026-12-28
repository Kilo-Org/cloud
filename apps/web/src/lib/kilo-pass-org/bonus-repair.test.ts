import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { repairExpiredOrganizationPassBonuses } from './bonus-repair';

type RepairResultRow = { examined: number | string; recorded_misses: number | string };

const dialect = new PgDialect();

function createTxMock(
  snapshotIds: string[],
  resultRow: RepairResultRow = { examined: snapshotIds.length, recorded_misses: 0 }
) {
  let executeCount = 0;
  let repairSql = '';

  const tx = {
    execute: (statement: SQL) => {
      executeCount++;
      repairSql = dialect.sqlToQuery(statement).sql;
      return Promise.resolve({ rows: [resultRow] });
    },
  };

  return {
    tx: tx as unknown as DrizzleTransaction,
    get executeCount() {
      return executeCount;
    },
    get repairSql() {
      return repairSql;
    },
  };
}

describe('repairExpiredOrganizationPassBonuses', () => {
  it('returns zero counts in one statement when no snapshots match', async () => {
    const mock = createTxMock([]);
    await expect(
      repairExpiredOrganizationPassBonuses(mock.tx, '2026-07-01T00:00:00.000Z')
    ).resolves.toEqual({ examined: 0, recordedMisses: 0 });
    expect(mock.executeCount).toBe(1);
  });

  it('uses a single statement regardless of batch size', async () => {
    for (const batchSize of [1, 250]) {
      const ids = Array.from({ length: batchSize }, (_, index) => `id-${index}`);
      const mock = createTxMock(ids, { examined: batchSize, recorded_misses: 2 });

      await expect(
        repairExpiredOrganizationPassBonuses(mock.tx, '2026-07-01T00:00:00.000Z')
      ).resolves.toEqual({ examined: batchSize, recordedMisses: 2 });
      expect(mock.executeCount).toBe(1);
      expect(mock.repairSql).toMatch(/for update skip locked/i);
      expect(mock.repairSql).toMatch(/limit/i);
    }
  });

  it('parses string counts returned by the repair CTE', async () => {
    const mock = createTxMock(['id-1', 'id-2'], { examined: '2', recorded_misses: '1' });
    await expect(
      repairExpiredOrganizationPassBonuses(mock.tx, '2026-07-01T00:00:00.000Z')
    ).resolves.toEqual({ examined: 2, recordedMisses: 1 });
  });
});
