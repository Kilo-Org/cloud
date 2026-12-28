import type pg from 'pg';
import { loadMigrations, type Migration } from '../scripts/migrator';

export type RecordedQuery = { text: string; values?: unknown[] };

export type MigrationFakeOptions = {
  valid?: boolean | Record<string, boolean | undefined>;
  failOnCreate?: boolean;
};

export function fakeMigrationClient(options: MigrationFakeOptions = {}): {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: { name: string; checksum: string }[];
} {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const query = async (
    config: string | { text: string; values?: unknown[] },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    queries.push({ text, values: params });
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const value =
        typeof options.valid === 'boolean' ? options.valid : options.valid?.[params?.[0] as string];
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    if (options.failOnCreate && text.startsWith('CREATE INDEX CONCURRENTLY')) {
      throw new Error('interrupted index build');
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

export async function loadDrizzleMigration(file: string): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) => name === `drizzle/${file}`);
  if (!migration) throw new Error(`${file} is missing from the Drizzle manifest`);
  return migration;
}
