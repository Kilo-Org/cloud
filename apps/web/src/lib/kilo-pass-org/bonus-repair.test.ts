import { describe, expect, it } from '@jest/globals';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { repairExpiredOrganizationPassBonuses } from './bonus-repair';

type RepairResultRow = { examined: number | string; recorded_misses: number | string };

function createTxMock(
  snapshotIds: string[],
  resultRow: RepairResultRow = { examined: snapshotIds.length, recorded_misses: 0 }
) {
  let statementCount = 0;
  let executeCount = 0;
  const batchRows = snapshotIds.map(id => ({ id }));

  function selectChain(resolveRows: () => unknown) {
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'where', 'orderBy', 'limit']) {
      chain[method] = () => chain;
    }
    chain.for = () => {
      statementCount++;
      return Promise.resolve(batchRows);
    };
    chain.then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (error: unknown) => unknown
    ) => Promise.resolve(resolveRows()).then(onFulfilled, onRejected);
    return chain;
  }

  const tx = {
    select: () =>
      selectChain(() => {
        statementCount++;
        return [{ spent: 0 }];
      }),
    update: () => ({
      set: () => ({
        where: () => {
          statementCount++;
          return Promise.resolve();
        },
      }),
    }),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: () => {
            statementCount++;
            return Promise.resolve([]);
          },
        }),
      }),
    }),
    execute: () => {
      statementCount++;
      executeCount++;
      return Promise.resolve({ rows: [resultRow] });
    },
  };

  return {
    tx: tx as unknown as DrizzleTransaction,
    get statementCount() {
      return statementCount;
    },
    get executeCount() {
      return executeCount;
    },
  };
}

describe('repairExpiredOrganizationPassBonuses', () => {
  it('short-circuits an empty batch without executing the repair CTE', async () => {
    const mock = createTxMock([]);
    await expect(
      repairExpiredOrganizationPassBonuses(mock.tx, '2026-07-01T00:00:00.000Z')
    ).resolves.toEqual({ examined: 0, recordedMisses: 0 });
    expect(mock.statementCount).toBe(1);
    expect(mock.executeCount).toBe(0);
  });

  it('uses a constant statement count regardless of batch size', async () => {
    for (const batchSize of [1, 250]) {
      const ids = Array.from({ length: batchSize }, (_, index) => `id-${index}`);
      const mock = createTxMock(ids, { examined: batchSize, recorded_misses: 2 });

      await expect(
        repairExpiredOrganizationPassBonuses(mock.tx, '2026-07-01T00:00:00.000Z')
      ).resolves.toEqual({ examined: batchSize, recordedMisses: 2 });
      expect(mock.executeCount).toBe(1);
      expect(mock.statementCount).toBe(2);
    }
  });

  it('parses string counts returned by the repair CTE', async () => {
    const mock = createTxMock(['id-1', 'id-2'], { examined: '2', recorded_misses: '1' });
    await expect(
      repairExpiredOrganizationPassBonuses(mock.tx, '2026-07-01T00:00:00.000Z')
    ).resolves.toEqual({ examined: 2, recordedMisses: 1 });
  });
});
