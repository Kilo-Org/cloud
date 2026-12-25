import { z } from 'zod';
import {
  EgressAuditRecordSchema,
  EgressAuditRequestSchema,
  GetEgressAuditInputSchema,
  type EgressAuditRecord,
  type GetEgressAuditInput,
  type GetEgressAuditResponse,
} from '../shared/egress-audit.js';

type AuditStorage = Pick<DurableObjectStorage, 'list' | 'delete' | 'sql' | 'transactionSync'>;

const CHUNK_PREFIX = 'containers:egress-audit:chunk:';
const CHUNK_SIZE = 64;
const MAX_CHUNKS = 256;
const MAX_RECORDS = MAX_CHUNKS * CHUNK_SIZE;
// Protect the caller's five-second retry deadline even during rapid rollover.
const MIN_RETENTION_MS = 60_000;
const LEGACY_DELETE_BATCH_SIZE = 128;
const chunkSchema = z
  .object({
    records: z.array(EgressAuditRecordSchema.strict()).min(1).max(CHUNK_SIZE),
    lastCommittedAtMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
type AuditChunk = z.infer<typeof chunkSchema>;
type AuditState = {
  rowCount: number;
  lastId: number;
  oldestId: number | null;
  oldestCommittedAtMs: number | null;
};
type MetaRow = { key: string; value: string } & Record<string, SqlStorageValue>;
type RecordRow = { record_json: string } & Record<string, SqlStorageValue>;
type OldestRow = { id: number; committed_at_ms: number } & Record<string, SqlStorageValue>;

function chunkKeyForIndex(index: number): string {
  return `${CHUNK_PREFIX}${String(index).padStart(16, '0')}`;
}

function chunkKey(id: number): string {
  return chunkKeyForIndex(Math.floor((id - 1) / CHUNK_SIZE));
}

function parseMetaNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export class EgressAuditStore {
  private queue: Promise<unknown> = Promise.resolve();
  private schemaReady = false;
  private legacyChecked = false;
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

  private invalidate(): void {
    this.schemaReady = false;
    this.legacyChecked = false;
    this.state = undefined;
  }

  private initializeSchema(): void {
    if (this.schemaReady) return;
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS egress_audit_records (
        id INTEGER PRIMARY KEY,
        request_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        committed_at_ms INTEGER NOT NULL
      )`
    );
    this.storage.sql.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS egress_audit_records_request_id
        ON egress_audit_records (request_id)`
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS egress_audit_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`
    );
    this.schemaReady = true;
  }

  private upsertMeta(key: string, value: string): void {
    this.storage.sql.exec(
      'INSERT OR REPLACE INTO egress_audit_meta (key, value) VALUES (?, ?)',
      key,
      value
    );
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

  private async migrateLegacyRows(): Promise<void> {
    const migratedRows = this.storage.sql
      .exec<MetaRow>("SELECT value FROM egress_audit_meta WHERE key = 'legacy_migrated'")
      .toArray();
    if (migratedRows[0]?.value === '1') return;
    const rows = await this.storage.list<unknown>({ prefix: CHUNK_PREFIX, limit: MAX_CHUNKS + 1 });
    if (rows.size > MAX_CHUNKS) throw new Error('Egress audit chunk limit exceeded');
    const chunks = this.parseChunkRows(rows);
    try {
      this.storage.transactionSync(() => {
        let rowCount = 0;
        let lastId = 0;
        let oldestId: number | null = null;
        let oldestCommittedAtMs: number | null = null;
        for (const chunk of chunks) {
          for (const record of chunk.records) {
            this.storage.sql.exec(
              'INSERT INTO egress_audit_records (id, request_id, record_json, committed_at_ms) VALUES (?, ?, ?, ?)',
              record.id,
              record.requestId,
              JSON.stringify(record),
              chunk.lastCommittedAtMs
            );
            if (oldestId === null) {
              oldestId = record.id;
              oldestCommittedAtMs = chunk.lastCommittedAtMs;
            }
            lastId = record.id;
            rowCount += 1;
          }
        }
        this.upsertMeta('row_count', String(rowCount));
        this.upsertMeta('last_id', String(lastId));
        if (oldestId !== null && oldestCommittedAtMs !== null) {
          this.upsertMeta('oldest_id', String(oldestId));
          this.upsertMeta('oldest_committed_at_ms', String(oldestCommittedAtMs));
        }
        this.upsertMeta('legacy_migrated', '1');
      });
    } catch (error) {
      this.invalidate();
      throw error;
    }
    const keys = [...rows.keys()];
    for (let start = 0; start < keys.length; start += LEGACY_DELETE_BATCH_SIZE) {
      await this.storage.delete(keys.slice(start, start + LEGACY_DELETE_BATCH_SIZE));
    }
  }

  private readStateFromMeta(): AuditState {
    const rows = this.storage.sql
      .exec<MetaRow>('SELECT key, value FROM egress_audit_meta')
      .toArray();
    const meta = new Map(rows.map(row => [row.key, row.value]));
    return {
      rowCount: parseMetaNumber(meta.get('row_count')) ?? 0,
      lastId: parseMetaNumber(meta.get('last_id')) ?? 0,
      oldestId: parseMetaNumber(meta.get('oldest_id')) ?? null,
      oldestCommittedAtMs: parseMetaNumber(meta.get('oldest_committed_at_ms')) ?? null,
    };
  }

  private async ensureReady(): Promise<AuditState> {
    if (this.state && this.legacyChecked && this.schemaReady) return this.state;
    try {
      this.initializeSchema();
      if (!this.legacyChecked) {
        await this.migrateLegacyRows();
        this.legacyChecked = true;
      }
      this.state = this.readStateFromMeta();
      return this.state;
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  async recordEgressRequest(input: unknown): Promise<EgressAuditRecord> {
    const request = EgressAuditRequestSchema.parse(input);
    return this.serialize(async () => {
      const state = await this.ensureReady();
      const existingRows = this.storage.sql
        .exec<RecordRow>(
          'SELECT record_json FROM egress_audit_records WHERE request_id = ? LIMIT 1',
          request.requestId
        )
        .toArray();
      const existingJson = existingRows[0]?.record_json;
      if (existingJson !== undefined) {
        return { ...EgressAuditRecordSchema.parse(JSON.parse(existingJson)) };
      }
      if (state.lastId === Number.MAX_SAFE_INTEGER) {
        throw new Error('Egress audit id exhausted');
      }
      const now = Date.now();
      const evicting = state.rowCount >= MAX_RECORDS;
      let oldestId = state.oldestId;
      if (evicting) {
        let oldestRowId = state.oldestId;
        let oldestRowCommittedAtMs = state.oldestCommittedAtMs;
        if (oldestRowId === null || oldestRowCommittedAtMs === null) {
          const oldestRows = this.storage.sql
            .exec<OldestRow>(
              'SELECT id, committed_at_ms FROM egress_audit_records ORDER BY id ASC LIMIT 1'
            )
            .toArray();
          const oldest = oldestRows[0];
          if (!oldest) throw new Error('Egress audit history is inconsistent');
          oldestRowId = oldest.id;
          oldestRowCommittedAtMs = oldest.committed_at_ms;
        }
        if (now - oldestRowCommittedAtMs < MIN_RETENTION_MS) {
          throw new Error('Egress audit capacity reached within retry retention window');
        }
        oldestId = oldestRowId;
      }
      const record: EgressAuditRecord = { ...request, id: state.lastId + 1 };
      const recordJson = JSON.stringify(record);
      const committedAtMs = now;
      let nextOldestId = state.oldestId;
      let nextOldestCommittedAtMs = state.oldestCommittedAtMs;
      try {
        this.storage.transactionSync(() => {
          if (evicting && oldestId !== null) {
            this.storage.sql.exec('DELETE FROM egress_audit_records WHERE id = ?', oldestId);
          }
          this.storage.sql.exec(
            'INSERT INTO egress_audit_records (id, request_id, record_json, committed_at_ms) VALUES (?, ?, ?, ?)',
            record.id,
            record.requestId,
            recordJson,
            committedAtMs
          );
          if (evicting) {
            const oldestRows = this.storage.sql
              .exec<OldestRow>(
                'SELECT id, committed_at_ms FROM egress_audit_records ORDER BY id ASC LIMIT 1'
              )
              .toArray();
            const oldest = oldestRows[0];
            if (!oldest) throw new Error('Egress audit history is inconsistent');
            nextOldestId = oldest.id;
            nextOldestCommittedAtMs = oldest.committed_at_ms;
          } else if (state.rowCount === 0) {
            nextOldestId = record.id;
            nextOldestCommittedAtMs = committedAtMs;
          }
          this.upsertMeta('row_count', String(evicting ? state.rowCount : state.rowCount + 1));
          this.upsertMeta('last_id', String(record.id));
          if (
            (evicting || state.rowCount === 0) &&
            nextOldestId !== null &&
            nextOldestCommittedAtMs !== null
          ) {
            this.upsertMeta('oldest_id', String(nextOldestId));
            this.upsertMeta('oldest_committed_at_ms', String(nextOldestCommittedAtMs));
          }
        });
      } catch (error) {
        // The write may have committed before its acknowledgement was lost.
        this.invalidate();
        throw error;
      }
      if (!evicting) state.rowCount += 1;
      state.lastId = record.id;
      state.oldestId = nextOldestId;
      state.oldestCommittedAtMs = nextOldestCommittedAtMs;
      return { ...record };
    });
  }

  async getEgressAudit(input: GetEgressAuditInput = {}): Promise<GetEgressAuditResponse> {
    const { cursor = 0, limit = 50 } = GetEgressAuditInputSchema.parse(input);
    return this.serialize(async () => {
      await this.ensureReady();
      const rows = this.storage.sql
        .exec<RecordRow>(
          'SELECT record_json FROM egress_audit_records WHERE id > ? ORDER BY id ASC LIMIT ?',
          cursor,
          limit + 1
        )
        .toArray();
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const records = pageRows.map(row => ({
        ...EgressAuditRecordSchema.parse(JSON.parse(row.record_json)),
      }));
      return {
        records,
        nextCursor: hasMore ? (records.at(-1)?.id ?? null) : null,
      };
    });
  }
}
