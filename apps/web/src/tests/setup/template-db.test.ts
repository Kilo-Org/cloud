import type { TemplateAdminClient } from './template-db';
import {
  cloneWorkerDatabase,
  isLoopbackPostgresUrl,
  shouldUseLazyTemplateDb,
  templateDbNameFor,
  tuneEphemeralCiPostgres,
} from './template-db';
import {
  Client,
  registerLazyDbSetup,
  resetDbTouched,
  runAsInternalPgSetup,
  wasDbTouched,
} from '@kilocode/web-shared/lib/drizzle';

function createAdminClient(createImpl: (sql: string) => Promise<unknown>) {
  const query = jest.fn((sql: string) => {
    if (sql.startsWith('CREATE DATABASE ')) return createImpl(sql);
    return Promise.resolve();
  });
  return { adminClient: { query } as unknown as TemplateAdminClient, query };
}

function postgresError(code: string): Error {
  return Object.assign(new Error(`postgres error ${code}`), { code });
}

describe('templateDbNameFor', () => {
  it('appends the template suffix to the target database name', () => {
    expect(templateDbNameFor('postgres')).toBe('postgres-template');
    expect(templateDbNameFor('kilo-test')).toBe('kilo-test-template');
  });
});

describe('cloneWorkerDatabase', () => {
  it('clones the template database on the first attempt', async () => {
    const { adminClient, query } = createAdminClient(() => Promise.resolve());

    await cloneWorkerDatabase({
      adminClient,
      dbName: 'postgres-1',
      templateName: 'postgres-template',
    });

    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'DROP DATABASE IF EXISTS "postgres-1" WITH (FORCE)',
      'CREATE DATABASE "postgres-1" TEMPLATE "postgres-template"',
    ]);
  });

  it('retries when the template is locked and succeeds on the third attempt', async () => {
    const createImpl = jest
      .fn<Promise<unknown>, [sql: string]>()
      .mockRejectedValueOnce(postgresError('55006'))
      .mockRejectedValueOnce(new Error('locked', { cause: postgresError('55006') }))
      .mockResolvedValueOnce(undefined);
    const { adminClient, query } = createAdminClient(createImpl);

    await cloneWorkerDatabase({
      adminClient,
      dbName: 'postgres-2',
      templateName: 'postgres-template',
    });

    expect(createImpl).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('fails immediately when the template database is missing', async () => {
    const createImpl = jest.fn<Promise<unknown>, [sql: string]>(() =>
      Promise.reject(postgresError('3D000'))
    );
    const { adminClient } = createAdminClient(createImpl);

    await expect(
      cloneWorkerDatabase({
        adminClient,
        dbName: 'postgres-3',
        templateName: 'postgres-template',
      })
    ).rejects.toThrow(/Template database "postgres-template" does not exist; globalSetup/);
    expect(createImpl).toHaveBeenCalledTimes(1);
  });

  it('fails immediately on other database errors', async () => {
    const createImpl = jest.fn<Promise<unknown>, [sql: string]>(() =>
      Promise.reject(postgresError('42501'))
    );
    const { adminClient } = createAdminClient(createImpl);

    await expect(
      cloneWorkerDatabase({
        adminClient,
        dbName: 'postgres-4',
        templateName: 'postgres-template',
      })
    ).rejects.toThrow(/Failed to clone database "postgres-4".*SQLSTATE 42501/);
    expect(createImpl).toHaveBeenCalledTimes(1);
  });

  it('fails after exhausting retries while the template stays locked', async () => {
    const createImpl = jest.fn<Promise<unknown>, [sql: string]>(() =>
      Promise.reject(postgresError('55006'))
    );
    const { adminClient } = createAdminClient(createImpl);

    await expect(
      cloneWorkerDatabase({
        adminClient,
        dbName: 'postgres-5',
        templateName: 'postgres-template',
        maxAttempts: 3,
      })
    ).rejects.toThrow(/after 3 attempts.*SQLSTATE 55006/);
    expect(createImpl).toHaveBeenCalledTimes(3);
  });
});

describe('tuneEphemeralCiPostgres', () => {
  it('recognizes loopback postgres URLs and rejects remote hosts', () => {
    expect(isLoopbackPostgresUrl('postgresql://localhost:5432/postgres')).toBe(true);
    expect(isLoopbackPostgresUrl('postgresql://127.0.0.1:5432/postgres')).toBe(true);
    expect(isLoopbackPostgresUrl('postgresql://[::1]:5432/postgres')).toBe(true);
    expect(isLoopbackPostgresUrl('postgresql://db.example.test:5432/postgres')).toBe(false);
    expect(isLoopbackPostgresUrl('not-a-url')).toBe(false);
  });

  it('applies non-durable settings only inside GitHub Actions on loopback', async () => {
    const { adminClient, query } = createAdminClient(() => Promise.resolve());
    const applied = await tuneEphemeralCiPostgres(
      adminClient,
      'postgresql://localhost:5432/postgres',
      { CI: 'true', GITHUB_ACTIONS: 'true' }
    );
    expect(applied).toBe(true);
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'ALTER SYSTEM SET fsync = off',
      'ALTER SYSTEM SET synchronous_commit = off',
      'ALTER SYSTEM SET full_page_writes = off',
      'ALTER SYSTEM SET autovacuum = off',
      "ALTER SYSTEM SET checkpoint_timeout = '30min'",
      'SELECT pg_reload_conf()',
    ]);
  });

  it('is a no-op outside GitHub Actions (including local CI=true) or for non-loopback hosts', async () => {
    const { adminClient, query } = createAdminClient(() => Promise.resolve());
    expect(
      await tuneEphemeralCiPostgres(adminClient, 'postgresql://localhost:5432/postgres', {})
    ).toBe(false);
    expect(
      await tuneEphemeralCiPostgres(adminClient, 'postgresql://localhost:5432/postgres', {
        CI: 'true',
      })
    ).toBe(false);
    expect(
      await tuneEphemeralCiPostgres(adminClient, 'postgresql://db.example.test:5432/postgres', {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
      })
    ).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('shouldUseLazyTemplateDb', () => {
  it('enables lazy template DB in GitHub Actions or when opted in, unless eager is forced', () => {
    expect(shouldUseLazyTemplateDb({})).toBe(false);
    expect(shouldUseLazyTemplateDb({ CI: 'true' })).toBe(false);
    expect(shouldUseLazyTemplateDb({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(shouldUseLazyTemplateDb({ KILO_LAZY_TEMPLATE_DB: '1' })).toBe(true);
    expect(shouldUseLazyTemplateDb({ GITHUB_ACTIONS: 'true', KILO_EAGER_DB_SETUP: '1' })).toBe(
      false
    );
  });
});

describe('lazy DB setup prototype hook', () => {
  it('runs lazy setup before a real pg prototype call and bypasses it inside runAsInternalPgSetup', async () => {
    const order: string[] = [];
    const setupSpy = jest.fn(async () => {
      order.push('setup');
      registerLazyDbSetup(undefined);
    });
    const probeClient = new Client({ connectionString: 'postgresql://127.0.0.1:1/unused' });

    registerLazyDbSetup(setupSpy);
    resetDbTouched();
    try {
      // Inside runAsInternalPgSetup, neither lazy setup nor touch tracking fires.
      await runAsInternalPgSetup(async () => {
        await expect(probeClient.connect()).rejects.toThrow();
        order.push('internal');
      });
      expect(setupSpy).not.toHaveBeenCalled();
      expect(wasDbTouched()).toBe(false);

      // Outside runAsInternalPgSetup, calling connect() invokes lazy setup first and marks touched.
      const nextClient = new Client({ connectionString: 'postgresql://127.0.0.1:1/unused' });
      await expect(nextClient.connect()).rejects.toThrow();
      expect(setupSpy).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['internal', 'setup']);
      expect(wasDbTouched()).toBe(true);
    } finally {
      registerLazyDbSetup(undefined);
      resetDbTouched();
    }
  });
});
