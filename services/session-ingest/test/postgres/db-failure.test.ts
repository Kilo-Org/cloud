import { beforeAll, describe, expect, it } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { describeDbFailure, isTransientConnectionFailure } from '../../src/util/db-failure';

let connectionString: string;

beforeAll(() => {
  connectionString = process.env.POSTGRES_URL ?? '';
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  const target = new URL(connectionString);
  // `pg` honors `?host=` and `?port=` over the authority, so the guard must name
  // the effective target, not only the parsed hostname.
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
    target.searchParams.has('host') ||
    target.searchParams.has('port')
  ) {
    throw new Error('DB failure diagnostics tests require a local PostgreSQL database');
  }
});

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return null;
  } catch (error) {
    return error;
  }
}

describe('db failure diagnostics against a real driver', () => {
  it('reads the SQLSTATE of a query error through the Drizzle wrapper', async () => {
    const error = await failureOf(() => getWorkerDb(connectionString).execute(sql`SELECT 1 / 0`));

    expect(describeDbFailure(error)).toEqual({
      errorClass: 'DrizzleQueryError',
      sqlState: '22012',
      reason: 'driver_error',
    });
    expect(isTransientConnectionFailure(error)).toBe(false);
  });

  it('recognizes a real statement timeout as a query fault, not a connection fault', async () => {
    const error = await failureOf(() =>
      getWorkerDb(connectionString).transaction(async tx => {
        await tx.execute(sql`SET LOCAL statement_timeout = '100ms'`);
        await tx.execute(sql`SELECT pg_sleep(1)`);
      })
    );

    expect(describeDbFailure(error).sqlState).toBe('57014');
    expect(describeDbFailure(error).reason).toBe('statement_timeout');
    expect(isTransientConnectionFailure(error)).toBe(false);
  });

  it('recognizes a server-terminated connection as retryable', async () => {
    const error = await failureOf(() =>
      getWorkerDb(connectionString).execute(sql`SELECT pg_terminate_backend(pg_backend_pid())`)
    );

    expect(error).not.toBeNull();
    expect(isTransientConnectionFailure(error)).toBe(true);
    expect(['connection_lost', 'server_shutdown']).toContain(describeDbFailure(error).reason);
  });
});
