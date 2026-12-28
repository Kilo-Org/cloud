import { describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { timedUsageQuery } from '@/lib/usage-query';

const params = { db, route: 'test', queryLabel: 'test', scope: 'user', period: null } as const;

async function transactionSettings(snapshot?: boolean) {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  return timedUsageQuery({ ...params, snapshot }, async tx => {
    const result = await tx.execute<{ isolation: string; read_only: string }>(
      sql`SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`
    );
    return result.rows[0];
  });
}

describe('timedUsageQuery', () => {
  test('runs in one read-only snapshot when asked', async () => {
    await expect(transactionSettings(true)).resolves.toEqual({
      isolation: 'repeatable read',
      read_only: 'on',
    });
  });

  test('runs at the default isolation otherwise', async () => {
    await expect(transactionSettings()).resolves.toEqual({
      isolation: 'read committed',
      read_only: 'off',
    });
  });
});
