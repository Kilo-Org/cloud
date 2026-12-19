import { asc, eq, gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import {
  EgressAuditRecordSchema,
  EgressAuditRequestSchema,
  GetEgressAuditInputSchema,
  type EgressAuditRecord,
  type GetEgressAuditInput,
  type GetEgressAuditResponse,
} from '../shared/egress-audit.js';
import migrations from './drizzle/migrations.js';
import { egressAudit, egressAuditMeta } from './sqlite-schema.js';

type AuditStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync' | 'list' | 'delete'>;
type AuditDatabase = ReturnType<typeof drizzle>;
type EgressAuditRow = typeof egressAudit.$inferSelect;

const CHUNK_PREFIX = 'containers:egress-audit:chunk:';
const CHUNK_SIZE = 64;
const MAX_CHUNKS = 256;
const MAX_RECORDS = CHUNK_SIZE * MAX_CHUNKS;
// Protect the caller's five-second retry deadline even during rapid rollover.
const MIN_RETENTION_MS = 60_000;
const LEGACY_MIGRATED_KEY = 'legacy_kv_migrated';
const LEGACY_DELETE_BATCH_SIZE = 128;
const ROW_COLUMNS = 14;
// Durable Object SQLite allows at most 100 bound parameters per query.
const INSERT_BATCH_ROWS = Math.floor(100 / ROW_COLUMNS);
const chunkSchema = z
  .object({
    records: z.array(EgressAuditRecordSchema.strict()).min(1).max(CHUNK_SIZE),
    lastCommittedAtMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
type AuditChunk = z.infer<typeof chunkSchema>;

function chunkKey(id: number): string {
  return `${CHUNK_PREFIX}${String(Math.floor((id - 1) / CHUNK_SIZE)).padStart(16, '0')}`;
}

function rowToRecord(row: EgressAuditRow): EgressAuditRecord {
  return EgressAuditRecordSchema.parse({
    id: row.id,
    requestId: row.request_id,
    allocationRef: row.allocation_ref,
    timestamp: row.timestamp,
    ...(row.scope === null ? {} : { scope: row.scope }),
    method: row.method,
    hostname: row.hostname,
    protocol: row.protocol,
    port: row.port,
    decision: row.decision,
    ...(row.credential_key === null ? {} : { credentialKey: row.credential_key }),
    ...(row.credential_decision === null ? {} : { credentialDecision: row.credential_decision }),
    ...(row.credential_decisions === null
      ? {}
      : { credentialDecisions: JSON.parse(row.credential_decisions) }),
  });
}

function recordToRow(
  record: EgressAuditRecord,
  committedAtMs: number
): typeof egressAudit.$inferInsert {
  return {
    id: record.id,
    request_id: record.requestId,
    allocation_ref: record.allocationRef,
    timestamp: record.timestamp,
    scope: record.scope ?? null,
    method: record.method,
    hostname: record.hostname,
    protocol: record.protocol,
    port: record.port,
    decision: record.decision,
    credential_key: record.credentialKey ?? null,
    credential_decision: record.credentialDecision ?? null,
    credential_decisions:
      record.credentialDecisions === undefined ? null : JSON.stringify(record.credentialDecisions),
    committed_at_ms: committedAtMs,
  };
}

function parseLegacyChunks(
  rows: Map<string, unknown>
): { record: EgressAuditRecord; committedAtMs: number }[] {
  if (rows.size > MAX_CHUNKS) throw new Error('Egress audit chunk limit exceeded');
  const entries = [...rows.entries()].sort(([left], [right]) => left.localeCompare(right));
  const migrated: { record: EgressAuditRecord; committedAtMs: number }[] = [];
  const requestIds = new Set<string>();
  let lastId: number | undefined;
  for (const [key, value] of entries) {
    const chunk: AuditChunk = chunkSchema.parse(value);
    for (const [index, record] of chunk.records.entries()) {
      if (
        key !== chunkKey(record.id) ||
        (record.id - 1) % CHUNK_SIZE !== index ||
        (lastId !== undefined && record.id !== lastId + 1) ||
        requestIds.has(record.requestId)
      ) {
        throw new Error('Invalid egress audit chunk history');
      }
      lastId = record.id;
      requestIds.add(record.requestId);
      migrated.push({ record, committedAtMs: chunk.lastCommittedAtMs });
    }
  }
  return migrated;
}

export class EgressAuditStore {
  private queue: Promise<unknown> = Promise.resolve();
  private initialized: Promise<void> | undefined;
  private database: AuditDatabase | undefined;

  constructor(private readonly storage: AuditStorage) {}

  private get db(): AuditDatabase {
    this.database ??= drizzle(this.storage as DurableObjectStorage, { logger: false });
    return this.database;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private ensureInitialized(): Promise<void> {
    let initialization = this.initialized;
    if (initialization === undefined) {
      initialization = this.initialize();
      this.initialized = initialization;
      void initialization.catch(() => {
        if (this.initialized === initialization) this.initialized = undefined;
      });
    }
    return initialization;
  }

  private async initialize(): Promise<void> {
    await migrate(this.db, migrations);
    const migrated = this.db
      .select({ key: egressAuditMeta.key })
      .from(egressAuditMeta)
      .where(eq(egressAuditMeta.key, LEGACY_MIGRATED_KEY))
      .get();
    if (migrated !== undefined) return;
    const rows = await this.storage.list<unknown>({ prefix: CHUNK_PREFIX, limit: MAX_CHUNKS + 1 });
    const legacy = parseLegacyChunks(rows);
    this.storage.transactionSync(() => {
      for (let start = 0; start < legacy.length; start += INSERT_BATCH_ROWS) {
        const batch = legacy
          .slice(start, start + INSERT_BATCH_ROWS)
          .map(({ record, committedAtMs }) => recordToRow(record, committedAtMs));
        this.db.insert(egressAudit).values(batch).run();
      }
      this.db.insert(egressAuditMeta).values({ key: LEGACY_MIGRATED_KEY, value: '1' }).run();
    });
    const keys = [...rows.keys()];
    for (let start = 0; start < keys.length; start += LEGACY_DELETE_BATCH_SIZE) {
      await this.storage.delete(keys.slice(start, start + LEGACY_DELETE_BATCH_SIZE));
    }
  }

  async recordEgressRequest(input: unknown): Promise<EgressAuditRecord> {
    const request = EgressAuditRequestSchema.parse(input);
    return this.serialize(async () => {
      await this.ensureInitialized();
      const existing = this.db
        .select()
        .from(egressAudit)
        .where(eq(egressAudit.request_id, request.requestId))
        .get();
      if (existing !== undefined) return rowToRecord(existing);
      const newest = this.db
        .select({ id: sql<number | null>`max(${egressAudit.id})` })
        .from(egressAudit)
        .get();
      const lastId = newest?.id ?? 0;
      if (lastId === Number.MAX_SAFE_INTEGER) throw new Error('Egress audit id exhausted');
      const oldest = this.db
        .select({ id: egressAudit.id, committedAtMs: egressAudit.committed_at_ms })
        .from(egressAudit)
        .orderBy(asc(egressAudit.id))
        .limit(1)
        .get();
      const evict =
        oldest !== undefined && lastId - oldest.id + 1 >= MAX_RECORDS ? oldest : undefined;
      const now = Date.now();
      if (evict !== undefined && now - evict.committedAtMs < MIN_RETENTION_MS) {
        throw new Error('Egress audit capacity reached within retry retention window');
      }
      const record: EgressAuditRecord = { ...request, id: lastId + 1 };
      const row = recordToRow(record, now);
      this.storage.transactionSync(() => {
        this.db.insert(egressAudit).values(row).run();
        if (evict !== undefined) {
          this.db.delete(egressAudit).where(eq(egressAudit.id, evict.id)).run();
        }
      });
      return { ...record };
    });
  }

  async getEgressAudit(input: GetEgressAuditInput = {}): Promise<GetEgressAuditResponse> {
    const { cursor = 0, limit = 50 } = GetEgressAuditInputSchema.parse(input);
    return this.serialize(async () => {
      await this.ensureInitialized();
      const rows = this.db
        .select()
        .from(egressAudit)
        .where(gt(egressAudit.id, cursor))
        .orderBy(asc(egressAudit.id))
        .limit(limit + 1)
        .all();
      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      const records = rows.map(rowToRecord);
      return { records, nextCursor: hasMore ? (records.at(-1)?.id ?? null) : null };
    });
  }
}
