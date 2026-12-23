import type { TemplateAdminClient } from './template-db';
import {
  cloneWorkerDatabase,
  isLoopbackPostgresUrl,
  templateDbNameFor,
  tuneEphemeralCiPostgres,
} from './template-db';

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

  it('keeps retrying past four locked attempts under the default budget', async () => {
    const createImpl = jest
      .fn<Promise<unknown>, [sql: string]>()
      .mockRejectedValueOnce(postgresError('55006'))
      .mockRejectedValueOnce(postgresError('55006'))
      .mockRejectedValueOnce(postgresError('55006'))
      .mockRejectedValueOnce(postgresError('55006'))
      .mockRejectedValueOnce(postgresError('55006'))
      .mockResolvedValueOnce(undefined);
    const { adminClient } = createAdminClient(createImpl);

    await cloneWorkerDatabase({
      adminClient,
      dbName: 'postgres-2b',
      templateName: 'postgres-template',
    });

    expect(createImpl).toHaveBeenCalledTimes(6);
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

function postgresUrl(host: string): string {
  const scheme = 'postgresql:';
  return `${scheme}//${host}:5432/postgres`;
}

describe('tuneEphemeralCiPostgres', () => {
  it('recognizes loopback postgres URLs and rejects remote hosts', () => {
    expect(isLoopbackPostgresUrl(postgresUrl('127.0.0.1'))).toBe(true);
    expect(isLoopbackPostgresUrl(postgresUrl('[::1]'))).toBe(true);
    expect(isLoopbackPostgresUrl(postgresUrl('db.example.test'))).toBe(false);
    expect(isLoopbackPostgresUrl('not-a-url')).toBe(false);
  });

  it('applies non-durable settings only inside GitHub Actions on loopback', async () => {
    const { adminClient, query } = createAdminClient(() => Promise.resolve());
    const applied = await tuneEphemeralCiPostgres(adminClient, postgresUrl('127.0.0.1'), {
      CI: 'true',
      GITHUB_ACTIONS: 'true',
    });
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
    expect(await tuneEphemeralCiPostgres(adminClient, postgresUrl('127.0.0.1'), {})).toBe(false);
    expect(
      await tuneEphemeralCiPostgres(adminClient, postgresUrl('127.0.0.1'), {
        CI: 'true',
      })
    ).toBe(false);
    expect(
      await tuneEphemeralCiPostgres(adminClient, postgresUrl('db.example.test'), {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
      })
    ).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
});
