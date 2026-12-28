import { describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import type * as DrizzleNodePostgres from 'drizzle-orm/node-postgres';
import { getPgDb } from './pg';

vi.mock('drizzle-orm/node-postgres', async importOriginal => {
  const actual = await importOriginal<typeof DrizzleNodePostgres>();
  return {
    ...actual,
    drizzle: vi.fn((pool: unknown, config?: { schema?: unknown }) => ({
      $client: pool,
      pool,
      query: config?.schema ? { relational: true } : undefined,
      transaction: vi.fn(),
    })),
  };
});

const env = {
  HYPERDRIVE: { connectionString: 'postgres://worker.example/db' },
} as unknown as Pick<Env, 'HYPERDRIVE'>;

describe('getPgDb', () => {
  it('does not extract full-schema relational config until query is accessed', () => {
    const drizzleMock = vi.mocked(drizzle);
    drizzleMock.mockClear();

    const db = getPgDb(env);

    expect(drizzleMock).toHaveBeenCalledTimes(1);
    expect(drizzleMock.mock.calls[0]).toHaveLength(1);

    const firstQuery = db.query;
    const secondQuery = db.query;

    expect(firstQuery).toBeDefined();
    expect(secondQuery).toBe(firstQuery);
    expect(drizzleMock).toHaveBeenCalledTimes(2);
    expect(drizzleMock.mock.calls[1]?.[1]).toMatchObject({ schema: expect.any(Object) });
  });
});
