import { pg } from '@kilocode/db/pg';
import { resetDbTouched, wasDbTouched } from '@kilocode/web-shared/lib/db-touch';
import type * as DbTouchModule from '@kilocode/web-shared/lib/db-touch';

const DB_TOUCHED = Symbol.for('kilocode.test.dbTouched');

describe('workerSetup pure-suite isolation', () => {
  afterEach(() => {
    resetDbTouched();
  });

  it('does not eagerly evaluate drizzle or initialize posthog before a pure test runs', () => {
    // Evaluating @kilocode/web-shared/lib/drizzle under Jest immediately registers
    // its closeAllDrizzleConnections hook on globalThis.__kilocodeDrizzleClosers.
    expect(globalThis.__kilocodeDrizzleClosers?.size ?? 0).toBe(0);
    expect(globalThis.__kilocodePosthogShutdown).toBeUndefined();
  });

  it('marks the shared touch flag from pg.Client.prototype.query across resetModules', async () => {
    resetDbTouched();
    const client = new pg.Client({
      connectionString: 'postgresql://postgres:postgres@127.0.0.1:1/unreachable',
    });
    await client.end();
    await expect(client.query('SELECT 1')).rejects.toThrow(/not queryable/);
    expect(wasDbTouched()).toBe(true);

    jest.resetModules();
    const freshTouch = jest.requireActual<typeof DbTouchModule>(
      '@kilocode/web-shared/lib/db-touch'
    );
    expect(freshTouch.wasDbTouched()).toBe(true);
    freshTouch.resetDbTouched();
    freshTouch.markDbTouched();
    expect(wasDbTouched()).toBe(true);
    expect((globalThis as unknown as Record<symbol, unknown>)[DB_TOUCHED]).toBe(true);
  });
});
