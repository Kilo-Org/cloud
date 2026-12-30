import { type db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';

export type ConcurrentIndexDb = Pick<typeof defaultDb, 'execute'>;

export type ConcurrentIndexCatalogState = {
  schema_name: string;
  index_name: string;
  table_schema_name: string;
  table_name: string;
  is_valid: boolean;
  is_ready: boolean;
};

export type ConcurrentIndexAction = 'rebuild' | 'create' | 'verify';

export type ConcurrentIndexInspection = {
  initialState: ConcurrentIndexCatalogState | null;
  action: ConcurrentIndexAction;
};

export type ProvisionConcurrentIndexOptions = {
  fromDb: ConcurrentIndexDb;
  schemaName: string;
  indexName: string;
  tableName: string;
  dropStatement: string;
  createStatement: string;
  execute: boolean;
  onInspected: (inspection: ConcurrentIndexInspection) => void;
};

async function getConcurrentIndexState(
  fromDb: ConcurrentIndexDb,
  schemaName: string,
  indexName: string
): Promise<ConcurrentIndexCatalogState | null> {
  const result = await fromDb.execute<ConcurrentIndexCatalogState>(sql`
    SELECT
      index_namespace.nspname AS schema_name,
      index_class.relname AS index_name,
      table_namespace.nspname AS table_schema_name,
      table_class.relname AS table_name,
      index_catalog.indisvalid AS is_valid,
      index_catalog.indisready AS is_ready
    FROM pg_catalog.pg_index AS index_catalog
    INNER JOIN pg_catalog.pg_class AS index_class
      ON index_class.oid = index_catalog.indexrelid
    INNER JOIN pg_catalog.pg_namespace AS index_namespace
      ON index_namespace.oid = index_class.relnamespace
    INNER JOIN pg_catalog.pg_class AS table_class
      ON table_class.oid = index_catalog.indrelid
    INNER JOIN pg_catalog.pg_namespace AS table_namespace
      ON table_namespace.oid = table_class.relnamespace
    WHERE index_namespace.nspname = ${schemaName}
      AND index_class.relname = ${indexName}
  `);

  const [indexState] = result.rows;
  return indexState ?? null;
}

function assertIndexTargetsTable(
  state: ConcurrentIndexCatalogState,
  schemaName: string,
  tableName: string
): void {
  if (
    state.schema_name !== schemaName ||
    state.table_schema_name !== schemaName ||
    state.table_name !== tableName
  ) {
    throw new Error(
      `Index ${state.schema_name}.${state.index_name} targets ${state.table_schema_name}.${state.table_name}, expected ${schemaName}.${tableName}.`
    );
  }
}

export async function provisionConcurrentIndex(
  options: ProvisionConcurrentIndexOptions
): Promise<void> {
  const {
    fromDb,
    schemaName,
    indexName,
    tableName,
    dropStatement,
    createStatement,
    execute,
    onInspected,
  } = options;

  const initialState = await getConcurrentIndexState(fromDb, schemaName, indexName);
  if (initialState) {
    assertIndexTargetsTable(initialState, schemaName, tableName);
  }

  const needsRebuild = initialState !== null && (!initialState.is_valid || !initialState.is_ready);
  const needsCreate = initialState === null || needsRebuild;
  const action: ConcurrentIndexAction = needsRebuild
    ? 'rebuild'
    : needsCreate
      ? 'create'
      : 'verify';

  onInspected({ initialState, action });

  if (!execute) return;

  if (needsRebuild) {
    await fromDb.execute(sql.raw(dropStatement));
  }
  if (needsCreate) {
    await fromDb.execute(sql.raw(createStatement));
  }

  const finalState = await getConcurrentIndexState(fromDb, schemaName, indexName);
  if (!finalState) {
    throw new Error(`Index ${schemaName}.${indexName} was not found after provisioning.`);
  }
  assertIndexTargetsTable(finalState, schemaName, tableName);
  if (!finalState.is_valid || !finalState.is_ready) {
    throw new Error(
      `Index ${schemaName}.${indexName} is not valid and ready after provisioning (indisvalid=${finalState.is_valid}, indisready=${finalState.is_ready}).`
    );
  }
}
