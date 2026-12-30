import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TemplateAdminClient } from './template-db';
import {
  cloneWorkerDatabase,
  ensureTemplateDatabase,
  isLoopbackPostgresUrl,
  templateDbNameFor,
  tuneEphemeralCiPostgres,
} from './template-db';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CJS helper shared with timing-sequencer.cjs
const { isDbTestFile } = require('./db-test-detection.cjs') as {
  isDbTestFile: (testPath: string | undefined) => boolean;
};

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
    ).rejects.toThrow(
      /Template database "postgres-template" does not exist; ensureTemplateDatabase/
    );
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

describe('ensureTemplateDatabase and isDbTestFile', () => {
  it('returns immediately without connecting when the ready flag already exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kilo-template-flag-test-'));
    try {
      writeFileSync(join(dir, 'jest-template-db-ready.flag'), 'ready');
      await expect(
        ensureTemplateDatabase('postgresql://postgres:postgres@127.0.0.1:54399/unreachable', dir)
      ).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies pure vs DB-backed test files accurately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kilo-db-detect-test-'));
    try {
      const pureFile = join(dir, 'pure.test.ts');
      const typeOnlyDrizzleFile = join(dir, 'type-only-drizzle.test.ts');
      const stringPragmaFile = join(dir, 'string-pragma.test.ts');
      const mockedDrizzleFile = join(dir, 'mocked.test.ts');
      const partialMockDrizzleFile = join(dir, 'partial-mock.test.ts');
      const directDrizzleFile = join(dir, 'direct.test.ts');
      const pragmaFile = join(dir, 'indirect.test.ts');

      writeFileSync(pureFile, "import { sum } from './math';\nexpect(sum(1, 2)).toBe(3);\n");
      writeFileSync(
        typeOnlyDrizzleFile,
        "import type { DrizzleDb } from '@kilocode/web-shared/lib/drizzle';\nexport type X = DrizzleDb;\n"
      );
      writeFileSync(stringPragmaFile, "const hint = 'add // @jest-needs-db';\nexport { hint };\n");
      writeFileSync(
        mockedDrizzleFile,
        "jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));\nimport { db } from '@kilocode/web-shared/lib/drizzle';\n"
      );
      writeFileSync(
        partialMockDrizzleFile,
        "jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ ...jest.requireActual('@kilocode/web-shared/lib/drizzle') }));\nimport { db } from '@kilocode/web-shared/lib/drizzle';\n"
      );
      writeFileSync(directDrizzleFile, "import { db } from '@kilocode/web-shared/lib/drizzle';\n");
      writeFileSync(pragmaFile, '// @jest-needs-db\nexport const x = 1;\n');

      expect(isDbTestFile(__filename)).toBe(false);
      expect(isDbTestFile(pureFile)).toBe(false);
      expect(isDbTestFile(typeOnlyDrizzleFile)).toBe(false);
      expect(isDbTestFile(stringPragmaFile)).toBe(false);
      expect(isDbTestFile(mockedDrizzleFile)).toBe(false);
      expect(isDbTestFile(partialMockDrizzleFile)).toBe(true);
      expect(isDbTestFile(directDrizzleFile)).toBe(true);
      expect(isDbTestFile(pragmaFile)).toBe(true);
      expect(isDbTestFile('/repo/apps/web/src/routers/x.integration.test.ts')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
