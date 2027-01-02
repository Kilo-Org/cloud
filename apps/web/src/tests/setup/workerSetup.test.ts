import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pg } from '@kilocode/db/pg';
import { getTouchedDbNames, resetDbTouched, wasDbTouched } from '@kilocode/web-shared/lib/db-touch';
import type * as DbTouchModule from '@kilocode/web-shared/lib/db-touch';
import { nextFixtureId } from '@kilocode/web-shared/tests/helpers/fixture-id.helper';
import {
  prepareWorkerDatabase,
  releaseWorkerDatabase,
  workerDbReadyFlagPath,
} from './worker-db-handoff';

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

describe('worker database handoff', () => {
  const workerId = '3';
  let flagDir: string;

  beforeEach(() => {
    flagDir = mkdtempSync(join(tmpdir(), 'kilo-worker-handoff-test-'));
  });

  afterEach(() => {
    rmSync(flagDir, { recursive: true, force: true });
  });

  function handoffOptions() {
    return {
      flagDir,
      workerId,
      ensureTemplateDatabase: jest.fn(() => Promise.resolve()),
      cloneWorkerDatabase: jest.fn(() => Promise.resolve()),
    };
  }

  function releaseOptions(
    overrides: Partial<Parameters<typeof releaseWorkerDatabase>[0]> = {}
  ): Parameters<typeof releaseWorkerDatabase>[0] {
    return {
      flagDir,
      workerId,
      wasTouched: () => false,
      resetTouched: jest.fn(),
      closeConnections: () => Promise.resolve(),
      cleanup: () => Promise.resolve(),
      ...overrides,
    };
  }

  it('reuses a clean handoff without re-cloning the worker database', async () => {
    const options = handoffOptions();
    expect(await prepareWorkerDatabase(options)).toBe('cloned');
    await releaseWorkerDatabase(releaseOptions());
    expect(existsSync(workerDbReadyFlagPath(flagDir, workerId))).toBe(true);

    expect(await prepareWorkerDatabase(options)).toBe('reused');
    expect(existsSync(workerDbReadyFlagPath(flagDir, workerId))).toBe(false);
    expect(options.ensureTemplateDatabase).toHaveBeenCalledTimes(1);
    expect(options.cloneWorkerDatabase).toHaveBeenCalledTimes(1);
  });

  it('does not restore readiness when preparation fails before release', async () => {
    const options = handoffOptions();
    options.ensureTemplateDatabase.mockRejectedValueOnce(new Error('template failed'));

    await expect(prepareWorkerDatabase(options)).rejects.toThrow('template failed');
    await releaseWorkerDatabase(releaseOptions());
    expect(existsSync(workerDbReadyFlagPath(flagDir, workerId))).toBe(false);
    expect(options.cloneWorkerDatabase).not.toHaveBeenCalled();

    expect(await prepareWorkerDatabase(options)).toBe('cloned');
    expect(options.ensureTemplateDatabase).toHaveBeenCalledTimes(2);
    expect(options.cloneWorkerDatabase).toHaveBeenCalledTimes(1);
  });

  it('forces a fresh template-DB replacement after a failed cleanup', async () => {
    const options = handoffOptions();
    expect(await prepareWorkerDatabase(options)).toBe('cloned');
    await releaseWorkerDatabase(releaseOptions());
    expect(await prepareWorkerDatabase(options)).toBe('reused');

    const cleanupError = new Error('cleanup failed');
    await expect(
      releaseWorkerDatabase(
        releaseOptions({
          wasTouched: () => true,
          cleanup: async () => {
            throw cleanupError;
          },
        })
      )
    ).rejects.toBe(cleanupError);
    expect(existsSync(workerDbReadyFlagPath(flagDir, workerId))).toBe(false);

    expect(await prepareWorkerDatabase(options)).toBe('cloned');
    expect(options.ensureTemplateDatabase).toHaveBeenCalledTimes(2);
    expect(options.cloneWorkerDatabase).toHaveBeenCalledTimes(2);
    expect(existsSync(workerDbReadyFlagPath(flagDir, workerId))).toBe(false);

    await releaseWorkerDatabase(releaseOptions());
    expect(await prepareWorkerDatabase(options)).toBe('reused');
    expect(options.cloneWorkerDatabase).toHaveBeenCalledTimes(2);
  });

  it('closes active connections before cleanup and restores readiness last', async () => {
    const flagPath = workerDbReadyFlagPath(flagDir, workerId);
    const events: string[] = [];
    await prepareWorkerDatabase(handoffOptions());
    await releaseWorkerDatabase(
      releaseOptions({
        wasTouched: () => true,
        resetTouched: jest.fn(() => {
          expect(existsSync(flagPath)).toBe(false);
          events.push('reset');
        }),
        closeConnections: async () => {
          expect(existsSync(flagPath)).toBe(false);
          events.push('close');
        },
        cleanup: async () => {
          expect(existsSync(flagPath)).toBe(false);
          events.push('cleanup');
        },
      })
    );
    expect(events).toEqual(['close', 'cleanup', 'reset']);
    expect(existsSync(flagPath)).toBe(true);
  });

  it('leaves the handoff dirty when closing connections fails', async () => {
    await prepareWorkerDatabase(handoffOptions());
    const cleanup = jest.fn(() => Promise.resolve());
    const closeError = new Error('close failed');
    await expect(
      releaseWorkerDatabase(
        releaseOptions({
          wasTouched: () => true,
          closeConnections: async () => {
            throw closeError;
          },
          cleanup,
        })
      )
    ).rejects.toBe(closeError);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(existsSync(workerDbReadyFlagPath(flagDir, workerId))).toBe(false);
  });
});

describe('deterministic fixture ids', () => {
  it('never collides across repeated draws and module resets', async () => {
    const workerId = process.env.JEST_WORKER_ID ?? '0';
    const first = nextFixtureId('fixture');
    const second = nextFixtureId('fixture');
    const sequence = (id: string) => Number(id.slice(id.lastIndexOf('-') + 1));
    expect(sequence(second)).toBe(sequence(first) + 1);

    const draws = [first, second, ...Array.from({ length: 200 }, () => nextFixtureId('fixture'))];
    expect(new Set(draws).size).toBe(draws.length);
    for (const draw of draws) {
      expect(draw.startsWith(`fixture-${workerId}-`)).toBe(true);
    }

    let isolatedId = '';
    await jest.isolateModulesAsync(async () => {
      // Dynamic import loads a fresh module instance so the global counter is what prevents a reset collision.
      const isolated = await import('@kilocode/web-shared/tests/helpers/fixture-id.helper');
      isolatedId = isolated.nextFixtureId('fixture');
    });
    expect(new Set([...draws, isolatedId]).size).toBe(draws.length + 1);
  });
});
