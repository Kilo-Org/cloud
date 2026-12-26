import { z } from 'zod';
import {
  EgressAuditRecordSchema,
  EgressAuditRequestSchema,
  GetEgressAuditInputSchema,
  type EgressAuditRecord,
  type GetEgressAuditInput,
  type GetEgressAuditResponse,
} from '../shared/egress-audit.js';

type AuditStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync' | 'list' | 'delete'>;

const CHUNK_PREFIX = 'containers:egress-audit:chunk:';
const CHUNK_SIZE = 64;
const MAX_CHUNKS = 256;
const MAX_RECORDS = CHUNK_SIZE * MAX_CHUNKS;
// Durable Object storage.delete accepts at most 128 keys per call.
const MAX_DELETE_KEYS = 128;
// Protect the caller's five-second retry deadline even during rapid rollover.
const MIN_RETENTION_MS = 60_000;

const RECORDS_TABLE = 'egress_audit_records';
const META_TABLE = 'egress_audit_meta';
const REQUEST_ID_INDEX = 'egress_audit_records_request_id_idx';

const chunkSchema = z
  .object({
    records: z.array(EgressAuditRecordSchema.strict()).min(1).max(CHUNK_SIZE),
    lastCommittedAtMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
type AuditChunk = z.infer<typeof chunkSchema>;
type AuditState = { lastId: number; recordCount: number };
type AuditMetaRow = { last_id: number; record_count: number; legacy_checked: number };
type AuditRecordRow = { record_json: string };

function chunkKeyForIndex(index: number): string {
  return `${CHUNK_PREFIX}${String(index).padStart(16, '0')}`;
}

function chunkKey(id: number): string {
  return chunkKeyForIndex(Math.floor((id - 1) / CHUNK_SIZE));
}

export class EgressAuditStore {
  private queue: Promise<unknown> = Promise.resolve();
  private state: AuditState | undefined;

  constructor(private readonly storage: AuditStorage) {}

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private execRows<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...params: (string | number)[]
  ): T[] {
    return [...this.storage.sql.exec<T>(query, ...params)];
  }

  private parseChunkRows(rows: Iterable<[string, unknown]>): AuditChunk[] {
    const chunks: AuditChunk[] = [];
    const requestIds = new Set<string>();
    let lastId: number | undefined;
    for (const [key, value] of rows) {
      const chunk = chunkSchema.parse(value);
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
      }
      chunks.push(chunk);
    }
    return chunks;
  }

  private readMeta(): AuditMetaRow {
    const [meta] = this.execRows<AuditMetaRow>(
      `SELECT last_id, record_count, legacy_checked FROM ${META_TABLE} WHERE id = 1 LIMIT 1`
    );
    if (!meta) throw new Error('Egress audit metadata missing');
    return { ...meta };
  }

  private syncMetaFromRecords(legacyChecked: 0 | 1): void {
    this.storage.sql.exec(
      `UPDATE ${META_TABLE}
         SET last_id = COALESCE((SELECT MAX(id) FROM ${RECORDS_TABLE}), 0),
             record_count = (SELECT COUNT(*) FROM ${RECORDS_TABLE}),
             legacy_checked = ?
       WHERE id = 1`,
      legacyChecked
    );
  }

  private async migrateLegacyChunks(): Promise<AuditMetaRow> {
    const rows = await this.storage.list<unknown>({ prefix: CHUNK_PREFIX, limit: MAX_CHUNKS + 1 });
    if (rows.size > MAX_CHUNKS) throw new Error('Egress audit chunk limit exceeded');
    const chunks = this.parseChunkRows(rows);
    const entries: { record: EgressAuditRecord; committedAtMs: number }[] = [];
    for (const chunk of chunks) {
      for (const record of chunk.records) {
        entries.push({ record, committedAtMs: chunk.lastCommittedAtMs });
      }
    }
    if (rows.size > 0) {
      try {
        this.storage.transactionSync(() => {
          for (const { record, committedAtMs } of entries) {
            this.storage.sql.exec(
              `INSERT INTO ${RECORDS_TABLE} (id, request_id, record_json, committed_at_ms) VALUES (?, ?, ?, ?)
               ON CONFLICT DO NOTHING`,
              record.id,
              record.requestId,
              JSON.stringify(record),
              committedAtMs
            );
          }
          this.syncMetaFromRecords(0);
        });
      } catch (error) {
        this.state = undefined;
        throw error;
      }
      const keys = [...rows.keys()];
      try {
        for (let index = 0; index < keys.length; index += MAX_DELETE_KEYS) {
          await this.storage.delete(keys.slice(index, index + MAX_DELETE_KEYS));
        }
      } catch (error) {
        this.state = undefined;
        throw error;
      }
    }
    try {
      this.storage.transactionSync(() => {
        this.syncMetaFromRecords(1);
      });
    } catch (error) {
      this.state = undefined;
      throw error;
    }
    return this.readMeta();
  }

  private async initialize(): Promise<AuditState> {
    if (this.state) return this.state;
    const { sql } = this.storage;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${RECORDS_TABLE} (
        id INTEGER PRIMARY KEY,
        request_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        committed_at_ms INTEGER NOT NULL
      )`
    );
    sql.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS ${REQUEST_ID_INDEX} ON ${RECORDS_TABLE} (request_id)`
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
        id INTEGER PRIMARY KEY,
        last_id INTEGER NOT NULL,
        record_count INTEGER NOT NULL,
        legacy_checked INTEGER NOT NULL
      )`
    );
    sql.exec(
      `INSERT OR IGNORE INTO ${META_TABLE} (id, last_id, record_count, legacy_checked) VALUES (1, 0, 0, 0)`
    );
    let meta = this.readMeta();
    if (meta.legacy_checked === 0) meta = await this.migrateLegacyChunks();
    const state: AuditState = { lastId: meta.last_id, recordCount: meta.record_count };
    this.state = state;
    return state;
  }

  private insertRecord(record: EgressAuditRecord, committedAtMs: number): void {
    this.storage.sql.exec(
      `INSERT INTO ${RECORDS_TABLE} (id, request_id, record_json, committed_at_ms) VALUES (?, ?, ?, ?)`,
      record.id,
      record.requestId,
      JSON.stringify(record),
      committedAtMs
    );
  }

  async recordEgressRequest(input: unknown): Promise<EgressAuditRecord> {
    const request = EgressAuditRequestSchema.parse(input);
    return this.serialize(async () => {
      const state = await this.initialize();
      const [existing] = this.execRows<AuditRecordRow>(
        `SELECT record_json FROM ${RECORDS_TABLE} WHERE request_id = ? LIMIT 1`,
        request.requestId
      );
      if (existing) return EgressAuditRecordSchema.parse(JSON.parse(existing.record_json));
      if (state.lastId === Number.MAX_SAFE_INTEGER) throw new Error('Egress audit id exhausted');
      const record: EgressAuditRecord = { ...request, id: state.lastId + 1 };
      const now = Date.now();
      let nextCount: number;
      try {
        if (state.recordCount >= MAX_RECORDS) {
          const [oldest] = this.execRows<{ max_committed_at_ms: number | null }>(
            `SELECT MAX(committed_at_ms) AS max_committed_at_ms FROM (
              SELECT committed_at_ms FROM ${RECORDS_TABLE} ORDER BY id ASC LIMIT ?
            )`,
            CHUNK_SIZE
          );
          const maxCommittedAtMs = oldest?.max_committed_at_ms;
          if (maxCommittedAtMs === null || maxCommittedAtMs === undefined) {
            throw new Error('Egress audit capacity metadata missing');
          }
          if (now - maxCommittedAtMs < MIN_RETENTION_MS) {
            throw new Error('Egress audit capacity reached within retry retention window');
          }
          nextCount = state.recordCount - CHUNK_SIZE + 1;
          this.storage.transactionSync(() => {
            this.storage.sql.exec(
              `DELETE FROM ${RECORDS_TABLE} WHERE id IN (
                SELECT id FROM ${RECORDS_TABLE} ORDER BY id ASC LIMIT ?
              )`,
              CHUNK_SIZE
            );
            this.insertRecord(record, now);
            this.storage.sql.exec(
              `UPDATE ${META_TABLE} SET last_id = ?, record_count = ? WHERE id = 1`,
              record.id,
              nextCount
            );
          });
        } else {
          nextCount = state.recordCount + 1;
          this.storage.transactionSync(() => {
            this.insertRecord(record, now);
            this.storage.sql.exec(
              `UPDATE ${META_TABLE} SET last_id = ?, record_count = ? WHERE id = 1`,
              record.id,
              nextCount
            );
          });
        }
      } catch (error) {
        // The transaction may have committed before its acknowledgement was lost.
        this.state = undefined;
        throw error;
      }
      state.lastId = record.id;
      state.recordCount = nextCount;
      return { ...record };
    });
  }

  async getEgressAudit(input: GetEgressAuditInput = {}): Promise<GetEgressAuditResponse> {
    const { cursor = 0, limit = 50 } = GetEgressAuditInputSchema.parse(input);
    return this.serialize(async () => {
      await this.initialize();
      const rows = this.execRows<AuditRecordRow>(
        `SELECT record_json FROM ${RECORDS_TABLE} WHERE id > ? ORDER BY id ASC LIMIT ?`,
        cursor,
        limit + 1
      );
      const hasMore = rows.length > limit;
      const records: EgressAuditRecord[] = [];
      for (const row of rows.slice(0, limit)) {
        records.push(EgressAuditRecordSchema.parse(JSON.parse(row.record_json)));
      }
      return {
        records,
        nextCursor: hasMore ? (records.at(-1)?.id ?? null) : null,
      };
    });
  }
}
