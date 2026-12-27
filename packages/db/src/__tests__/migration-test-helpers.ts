import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from '../schema';

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

export type WhereQuery = { sql: string; params: unknown[] };
type ColumnIndexConfig = { order?: string; nulls?: string };

export type DetailedIndex = {
  columns: { name: string; order: string; nulls: string }[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

export type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean;
  method: string | undefined;
  where: WhereQuery | null;
};

export type IndexDefinition = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

export type MigrationJournalEntry = { idx: number; when: number; tag: string };
export type MigrationJournal = { entries: MigrationJournalEntry[] };

export type MigrationSnapshot<TIndex = unknown> = {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, TIndex> }>;
};

function snapshotPath(idx: number): string {
  return path.join(MIGRATIONS_DIR, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`);
}

type CollectedIndex = DetailedIndex & {
  name: string;
  method: string | undefined;
};

function collectTableIndexes(table: PgTable): CollectedIndex[] {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const indexes: CollectedIndex[] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    const method = (index.config as { method?: string }).method;
    indexes.push({
      name,
      columns: index.config.columns.map(column => {
        const columnName = (column as { name?: unknown }).name;
        const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
        return {
          name: typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
          order: indexConfig?.order ?? 'asc',
          nulls: indexConfig?.nulls ?? 'last',
        };
      }),
      unique: index.config.unique,
      concurrently: index.config.concurrently,
      method,
      where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
    });
  }
  return indexes;
}

export function detailedIndexDefinitions(table: PgTable): Map<string, DetailedIndex> {
  return new Map(
    collectTableIndexes(table).map(index => [
      index.name,
      {
        columns: index.columns,
        unique: index.unique,
        concurrently: index.concurrently,
        where: index.where,
      },
    ])
  );
}

export function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  return new Map(
    collectTableIndexes(table).map(index => [
      index.name,
      {
        columns: index.columns.map(column => column.name),
        unique: index.unique,
        concurrently: index.concurrently,
        where: index.where,
      },
    ])
  );
}

export function declaredIndexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  return new Map(
    collectTableIndexes(table).map(index => [
      index.name,
      {
        columns: index.columns.map(column => column.name),
        unique: index.unique,
        concurrently: index.concurrently ?? false,
        method: index.method,
        where: index.where,
      },
    ])
  );
}

export function readMigrationSql(tag: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), 'utf-8');
}

export function readMigrationJournal(): MigrationJournal {
  return JSON.parse(
    fs.readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf-8')
  ) as MigrationJournal;
}

export function readSnapshot<TIndex = unknown>(idx: number): MigrationSnapshot<TIndex> {
  return JSON.parse(fs.readFileSync(snapshotPath(idx), 'utf-8')) as MigrationSnapshot<TIndex>;
}

export async function getPendingSchemaDiff(
  journal: MigrationJournal = readMigrationJournal()
): Promise<string[]> {
  const latest = journal.entries.at(-1);
  if (!latest) throw new Error('journal is empty');
  const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
    fs.readFileSync(snapshotPath(latest.idx), 'utf-8')
  );
  const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
  return generateMigration(latestSnapshot, currentSchema);
}
