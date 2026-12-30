import { pg } from '@kilocode/db/pg';
import { getTouchedDbNames, resetDbTouched, wasDbTouched } from '@kilocode/web-shared/lib/db-touch';
import type * as DbTouchModule from '@kilocode/web-shared/lib/db-touch';

const DB_TOUCHED = Symbol.for('kilocode.test.dbTouched');

describe('workerSetup pure-suite isolation', () => {
  afterEach(() => {
    resetDbTouched();
  });

  it('does not eagerly evaluate schema, drizzle, template-db, or posthog before a pure test runs', () => {
    const loadedModules = Object.keys(require.cache).map(modulePath =>
      modulePath.replace(/\\/g, '/')
    );

    // Positive control: Jest 30's require.cache Proxy enumerates the live module
    // registry, so db-touch.ts (imported by workerSetup) must appear here.
    expect(
      loadedModules.some(path => path.endsWith('/packages/web-shared/src/lib/db-touch.ts'))
    ).toBe(true);

    expect(loadedModules.filter(path => path.endsWith('/packages/db/src/schema.ts'))).toEqual([]);
    expect(
      loadedModules.filter(path => path.endsWith('/packages/web-shared/src/lib/drizzle.ts'))
    ).toEqual([]);
    expect(
      loadedModules.filter(path => path.endsWith('/packages/web-shared/src/lib/posthog.ts'))
    ).toEqual([]);
    expect(
      loadedModules.filter(path => path.endsWith('/apps/web/src/tests/setup/template-db.ts'))
    ).toEqual([]);
    expect(globalThis.__kilocodeDrizzleClosers?.size ?? 0).toBe(0);
  });

  it('marks the shared touch flag from pg.Client.prototype.query across resetModules', async () => {
    resetDbTouched();
    const client = new pg.Client({
      connectionString: 'postgresql://postgres:postgres@127.0.0.1:1/unreachable',
    });
    await client.end();
    await expect(client.query('SELECT 1')).rejects.toThrow(/not queryable/);
    expect(wasDbTouched()).toBe(true);
    expect([...getTouchedDbNames()]).toContain('unreachable');

    jest.resetModules();
    const freshTouch = jest.requireActual<typeof DbTouchModule>(
      '@kilocode/web-shared/lib/db-touch'
    );
    expect(freshTouch.wasDbTouched()).toBe(true);
    freshTouch.resetDbTouched();
    expect([...getTouchedDbNames()]).toEqual([]);
    freshTouch.markDbTouched();
    expect(wasDbTouched()).toBe(true);
    expect((globalThis as unknown as Record<symbol, unknown>)[DB_TOUCHED]).toBe(true);
  });
});
