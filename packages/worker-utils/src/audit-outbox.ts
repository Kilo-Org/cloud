import { AUDIT_ALWAYS_FITS_BYTES, type AuditEvent } from '@kilocode/sts-contracts';
import { getTableConfig, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export function auditEventColumns() {
  return {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    event: text('event', { mode: 'json' }).$type<AuditEvent>().notNull(),
    createdAt: integer('created_at').notNull(),
  };
}

export const auditEvent = sqliteTable('audit_event', auditEventColumns());

export const auditWatermark = sqliteTable('audit_watermark', {
  id: integer('id').primaryKey(),
  relayedSeq: integer('relayed_seq').notNull(),
});

export const auditPrune = sqliteTable('audit_prune', {
  id: integer('id').primaryKey(),
  prunedAt: integer('pruned_at').notNull(),
});

export type SqliteTableSpec = {
  readonly name: string;
  readonly columns: readonly (readonly [column: string, definition: string])[];
  readonly primaryKey?: readonly string[];
  readonly indexes?: readonly {
    readonly name: string;
    readonly columns: readonly string[];
    readonly unique?: boolean;
  }[];
};

type Column = ReturnType<typeof getTableConfig>['columns'][number];
type TableInput = Parameters<typeof getTableConfig>[0];

function colName(table: string, column: unknown, context: string): string {
  const name =
    typeof column === 'object' && column !== null && 'name' in column
      ? (column as { name?: unknown }).name
      : undefined;
  if (typeof name === 'string') return name;
  throw new Error(`sqliteTableSpec: ${table} ${context} contains a non-column expression`);
}

function columnDefinition(table: string, column: Column): string {
  const fail = (reason: string): never => {
    throw new Error(`sqliteTableSpec: ${table}.${column.name} ${reason}`);
  };
  if (column.generated != null) fail('uses an unsupported generated column');
  const primary = column.primary ? ' PRIMARY KEY' : '';
  const autoIncrement =
    (column as { autoIncrement?: boolean }).autoIncrement === true ? ' AUTOINCREMENT' : '';
  if (autoIncrement !== '' && primary === '') fail('uses AUTOINCREMENT without PRIMARY KEY');
  const notNull = column.primary || column.notNull ? ' NOT NULL' : '';
  const unique = column.isUnique === true ? ' UNIQUE' : '';
  let defaultValue = '';
  if (column.defaultFn !== undefined) fail('uses a non-literal default');
  if (column.hasDefault && column.default !== undefined) {
    const value: unknown = column.default;
    if (value === null) defaultValue = ' DEFAULT NULL';
    else if (typeof value === 'string') defaultValue = ` DEFAULT '${value.replaceAll("'", "''")}'`;
    else if (typeof value === 'number' && Number.isFinite(value))
      defaultValue = ` DEFAULT ${value}`;
    else if (typeof value === 'bigint') defaultValue = ` DEFAULT ${value}`;
    else if (typeof value === 'boolean') defaultValue = ` DEFAULT ${value ? 1 : 0}`;
    else fail('uses a non-literal default');
  }
  return `${column.getSQLType().toUpperCase()}${primary}${autoIncrement}${notNull}${unique}${defaultValue}`;
}

export function sqliteTableSpec(table: TableInput): SqliteTableSpec {
  const config = getTableConfig(table);
  for (const [feature, entries] of [
    ['foreign keys', config.foreignKeys],
    ['checks', config.checks],
    ['unique constraints', config.uniqueConstraints],
  ] as const) {
    if (entries.length > 0) {
      throw new Error(`sqliteTableSpec: ${config.name} uses unsupported ${feature}`);
    }
  }
  if (config.primaryKeys.length > 1) {
    throw new Error(`sqliteTableSpec: ${config.name} has multiple primary keys`);
  }
  const compositePK = config.primaryKeys[0];
  if (compositePK !== undefined && config.columns.some(column => column.primary)) {
    throw new Error(`sqliteTableSpec: ${config.name} mixes inline and composite primary keys`);
  }
  const primaryKey = compositePK?.columns.map(column =>
    colName(config.name, column, 'primary key')
  );
  const columns = config.columns.map(
    column => [column.name, columnDefinition(config.name, column)] as const
  );
  const indexes = config.indexes.map(({ config: index }) => {
    if (index.where !== undefined) {
      throw new Error(`sqliteTableSpec: ${config.name}.${index.name} uses a partial index`);
    }
    const indexColumns = index.columns.map(column =>
      colName(config.name, column, `index ${index.name}`)
    );
    return index.unique === true
      ? { name: index.name, columns: indexColumns, unique: true }
      : { name: index.name, columns: indexColumns };
  });
  return {
    name: config.name,
    columns,
    ...(primaryKey !== undefined ? { primaryKey } : {}),
    ...(indexes.length > 0 ? { indexes } : {}),
  };
}

export const AUDIT_TABLE_SPECS: readonly SqliteTableSpec[] = [
  auditEvent,
  auditWatermark,
  auditPrune,
].map(sqliteTableSpec);

export const AUDIT_MAX_SYNC_EVENT_BYTES = AUDIT_ALWAYS_FITS_BYTES;
const SYNC_FAST_SAFE_JSON_CHARS = Math.floor(AUDIT_MAX_SYNC_EVENT_BYTES / 4);
const syncEventEncoder = new TextEncoder();

export function assertSyncAuditEventFits(json: string): void {
  if (
    json.length >= SYNC_FAST_SAFE_JSON_CHARS &&
    syncEventEncoder.encode(json).byteLength >= AUDIT_MAX_SYNC_EVENT_BYTES
  ) {
    throw new Error('audit event exceeds synchronous append size bound');
  }
}

type AuditSqlValue = ArrayBuffer | string | number | null;

export type AuditSqlStorage = {
  exec<T extends Record<string, AuditSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[]; next(): IteratorResult<T, undefined> };
};

export type AuditStorage = { readonly sql: AuditSqlStorage };

export type AuditEventRow = { seq: number; event: string };
export type AuditEventTimingRow = { seq: number; created_at: number };

export function insertAuditEvent(
  storage: AuditStorage,
  eventJson: string,
  createdAt: number = Date.now()
): number {
  const row = storage.sql
    .exec<{ seq: number }>(
      'INSERT INTO audit_event (event, created_at) VALUES (?, ?) RETURNING seq',
      eventJson,
      createdAt
    )
    .toArray()[0];
  if (row === undefined) throw new Error('audit event insert returned no sequence');
  return row.seq;
}

export function selectAuditEventRelayRows(
  storage: AuditStorage,
  afterSeq: number,
  limit: number
): AuditEventRow[] {
  return storage.sql
    .exec<AuditEventRow>(
      'SELECT seq, event FROM audit_event WHERE seq > ? ORDER BY seq ASC LIMIT ?',
      afterSeq,
      limit
    )
    .toArray();
}

function first<T extends Record<string, AuditSqlValue>>(
  storage: AuditStorage,
  query: string
): T | undefined {
  return storage.sql.exec<T>(query).next().value;
}

export function selectLatestAuditSeq(storage: AuditStorage): number | null {
  return (
    first<{ seq: number }>(storage, 'SELECT seq FROM audit_event ORDER BY seq DESC LIMIT 1')?.seq ??
    null
  );
}

export function readOldestAuditEvent(storage: AuditStorage): AuditEventTimingRow | undefined {
  return first<AuditEventTimingRow>(
    storage,
    'SELECT seq, created_at FROM audit_event ORDER BY seq ASC LIMIT 1'
  );
}

export function readAuditWatermark(storage: AuditStorage): number {
  return (
    first<{ relayed_seq: number }>(storage, 'SELECT relayed_seq FROM audit_watermark WHERE id = 1')
      ?.relayed_seq ?? 0
  );
}

export function advanceAuditWatermark(storage: AuditStorage, toSeq: number): void {
  storage.sql.exec(
    `INSERT INTO audit_watermark (id, relayed_seq) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE SET relayed_seq = excluded.relayed_seq`,
    toSeq
  );
}

export function readAuditPruneAt(storage: AuditStorage): number | null {
  return (
    first<{ pruned_at: number }>(storage, 'SELECT pruned_at FROM audit_prune WHERE id = 1')
      ?.pruned_at ?? null
  );
}

export function recordAuditPrune(storage: AuditStorage, nowMs: number): void {
  storage.sql.exec(
    `INSERT INTO audit_prune (id, pruned_at) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE SET pruned_at = excluded.pruned_at`,
    nowMs
  );
}

export type AuditPruneOptions = {
  retentionMs: number;
  pruneIntervalMs: number;
  batchRows?: number;
  maxBatches?: number;
};

export type AuditPruneResult = { due: boolean; pruned: boolean; moreToPruneNow: boolean };

export function pruneAuditEventsIfDue(
  storage: AuditStorage,
  nowMs: number,
  options: AuditPruneOptions
): AuditPruneResult {
  const { retentionMs, pruneIntervalMs, batchRows = 5_000, maxBatches = 10 } = options;
  const lastPruneAt = readAuditPruneAt(storage);
  if (lastPruneAt !== null && nowMs - lastPruneAt < pruneIntervalMs) {
    return { due: false, pruned: false, moreToPruneNow: false };
  }
  const watermark = readAuditWatermark(storage);
  const cutoff = nowMs - retentionMs;
  let pruned = false;
  const finish = (): AuditPruneResult => {
    recordAuditPrune(storage, nowMs);
    return { due: true, pruned, moreToPruneNow: false };
  };
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const oldest = readOldestAuditEvent(storage);
    if (oldest === undefined || oldest.created_at >= cutoff) return finish();
    const deleted = storage.sql
      .exec<{ seq: number }>(
        `DELETE FROM audit_event
         WHERE seq BETWEEN ? AND ? AND seq <= ? AND created_at < ?
         RETURNING seq`,
        oldest.seq,
        oldest.seq + batchRows - 1,
        watermark,
        cutoff
      )
      .toArray().length;
    if (deleted === 0) return finish();
    pruned = true;
  }
  // Reaching the batch cap leaves the prune interval unrecorded; the next call's one-row
  // oldest check decides whether another run is needed without scanning retained rows.
  return { due: true, pruned, moreToPruneNow: true };
}
