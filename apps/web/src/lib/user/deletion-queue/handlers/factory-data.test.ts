jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  kfactoryStorageConfigured: jest.fn(),
  kfactoryErasureConfigured: jest.fn(),
  withKFactoryErasureDatabase: jest.fn(),
}));

jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import type { KFactoryDatabase } from '@/lib/kfactory/database';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import {
  kfactoryEnabled,
  kfactoryErasureConfigured,
  kfactoryStorageConfigured,
  withKFactoryErasureDatabase,
} from '@/lib/kfactory/runtime';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';

const mockedKFactoryEnabled = jest.mocked(kfactoryEnabled);
const mockedKFactoryStorageConfigured = jest.mocked(kfactoryStorageConfigured);
const mockedKFactoryErasureConfigured = jest.mocked(kfactoryErasureConfigured);
const mockedWithKFactoryErasureDatabase = jest.mocked(withKFactoryErasureDatabase);
const mockedKFactoryBlobStore = jest.mocked(kfactoryBlobStore);

const CANARY = 'CANARY-FACTORY-DATA-DO-NOT-LEAK';

const ALL_FACTORY_TABLES = [
  'access_grants',
  'journal',
  'instruction_versions',
  'content_versions',
  'idempotency_records',
  'attempt_instructions',
  'configurations',
  'configuration_revisions',
  'configuration_revision_skills',
  'configuration_profile_bindings',
  'configuration_profile_managed_items',
  'configuration_profile_publications',
  'tasks',
  'task_revisions',
  'task_revision_milestones',
  'task_revision_units',
  'task_revision_unit_conditions',
  'task_revision_unit_checklist',
  'documents',
  'document_revisions',
  'messages',
  'artifact_publications',
  'artifact_acceptances',
  'artifact_consumptions',
  'artifact_acknowledgments',
  'handoffs',
  'handoff_revisions',
  'handoff_revision_outputs',
  'context_links',
  'manual_assertions',
] as const;

const NON_BLOB_TABLES = ALL_FACTORY_TABLES.filter(
  table => table !== 'content_versions' && table !== 'instruction_versions'
);

type RecordedOperation =
  | {
      kind: 'delete';
      table: string;
      sql: string;
      params: unknown[];
      rowCount: number;
    }
  | { kind: 'blob-delete'; key: string };

class FakeFactoryDatabase {
  private readonly dialect = new PgDialect();
  readonly operations: RecordedOperation[] = [];
  readonly nonBlobRows: Record<string, Record<string, number>> = {};
  readonly contentRows: Record<string, string[]> = {};
  readonly instructionRows: Record<string, string[]> = {};
  readonly retainedContentReferences = new Set<string>();
  readonly retainedInstructionReferences = new Set<string>();
  selectFailure: ((table: string, callNumber: number) => boolean) | null = null;
  private readonly selectCalls: Record<string, number> = {};

  addNonBlobRows(userId: string, unless: readonly string[] = []): void {
    const rows = (this.nonBlobRows[userId] ??= {});
    for (const table of NON_BLOB_TABLES) {
      if (!unless.includes(table)) rows[table] = 1;
    }
  }

  addContentRows(userId: string, ids: string[]): void {
    this.contentRows[userId] = [...(this.contentRows[userId] ?? []), ...ids];
  }

  addInstructionRows(userId: string, ids: string[]): void {
    this.instructionRows[userId] = [...(this.instructionRows[userId] ?? []), ...ids];
  }

  addRetainedContentReference(id: string): void {
    this.retainedContentReferences.add(id);
  }

  addRetainedInstructionReference(id: string): void {
    this.retainedInstructionReferences.add(id);
  }

  rowCount(userId: string, table: string): number {
    if (table === 'content_versions') return this.contentRows[userId]?.length ?? 0;
    if (table === 'instruction_versions') return this.instructionRows[userId]?.length ?? 0;
    return this.nonBlobRows[userId]?.[table] ?? 0;
  }

  private deleteBlobRows(userId: string, table: string, ids: string[]): number {
    const store = table === 'content_versions' ? this.contentRows : this.instructionRows;
    const rows = store[userId] ?? [];
    const idSet = new Set(ids);
    const remaining = rows.filter(id => !idSet.has(id));
    store[userId] = remaining;
    return rows.length - remaining.length;
  }

  async execute(
    query: SQL
  ): Promise<{ rows: Array<{ id: string } | { referenced_id: string }>; rowCount: number }> {
    const compiled = this.dialect.sqlToQuery(query);
    const normalized = compiled.sql.replace(/\s+/g, ' ').trim();
    const params = compiled.params;

    if (/ as "?referenced_id"? /i.test(normalized)) {
      const retained = normalized.includes('"attempt_instructions"')
        ? this.retainedInstructionReferences
        : this.retainedContentReferences;
      const rows = [...retained]
        .filter(id => params.includes(id))
        .map(id => ({ referenced_id: id }));
      return { rows, rowCount: rows.length };
    }

    const selectMatch = normalized.match(/^select .* from "factory"\."([^"]+)"/i);
    if (selectMatch) {
      const table = selectMatch[1];
      if (!table) throw new Error('Expected a Factory table in select SQL');
      this.selectCalls[table] = (this.selectCalls[table] ?? 0) + 1;
      if (this.selectFailure?.(table, this.selectCalls[table] ?? 0)) {
        throw new Error(`${CANARY} select failed for ${table}`);
      }
      const userId = String(params[0]);
      const limit = Number(params[1]);
      let rows: string[] = [];
      if (table === 'content_versions') rows = this.contentRows[userId] ?? [];
      else if (table === 'instruction_versions') rows = this.instructionRows[userId] ?? [];
      const batch = rows.slice(0, limit).map(id => ({ id }));
      return { rows: batch, rowCount: batch.length };
    }

    const deleteMatch = normalized.match(/^delete from "factory"\."([^"]+)"/i);
    if (deleteMatch) {
      const table = deleteMatch[1];
      if (!table) throw new Error('Expected a Factory table in delete SQL');
      const userId = String(params[0]);
      let rowCount = 0;
      if (table === 'content_versions' || table === 'instruction_versions') {
        rowCount = this.deleteBlobRows(userId, table, params.slice(1).map(String));
      } else {
        const rows = (this.nonBlobRows[userId] ??= {});
        rowCount = rows[table] ?? 0;
        rows[table] = 0;
      }
      this.operations.push({
        kind: 'delete',
        table,
        sql: normalized,
        params,
        rowCount,
      });
      return { rows: [], rowCount };
    }

    throw new Error(`Unexpected Factory SQL: ${normalized}`);
  }

  async transaction<T>(callback: (tx: FakeFactoryDatabase) => Promise<T>): Promise<T> {
    return callback(this);
  }
}

let fakeDb: FakeFactoryDatabase;
let storeDeletes: string[];
let storeFailure: ((key: string) => Promise<void>) | null;

function createFakeStore(): KFactoryBlobStore {
  return {
    put: jest.fn(),
    get: jest.fn(),
    delete: jest.fn(async (key: string) => {
      fakeDb.operations.push({ kind: 'blob-delete', key });
      storeDeletes.push(key);
      if (storeFailure) await storeFailure(key);
    }),
  };
}

function handlerContext(
  remainingMs: () => number = () => 60_000,
  signal: AbortSignal = new AbortController().signal
): DeletionHandlerContext {
  return {
    requestId: 'req-factory',
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs,
    signal,
  };
}

function step(progress_json: UserDeletionTaskProgress = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.FactoryData,
    progress_json,
  } as UserDeletionStep;
}

async function runHandler(input?: {
  request?: Partial<UserDeletionRequest>;
  step?: UserDeletionStep;
  context?: DeletionHandlerContext;
}) {
  return handleFactoryData({
    request: { user_id: 'user-target', ...input?.request } as UserDeletionRequest,
    step: input?.step ?? step(),
    context: input?.context ?? handlerContext(),
  });
}

describe('handleFactoryData', () => {
  beforeEach(() => {
    fakeDb = new FakeFactoryDatabase();
    storeDeletes = [];
    storeFailure = null;
    mockedKFactoryEnabled.mockReset().mockReturnValue(true);
    mockedKFactoryStorageConfigured.mockReset().mockResolvedValue(true);
    mockedKFactoryErasureConfigured.mockReset().mockResolvedValue(true);
    mockedWithKFactoryErasureDatabase
      .mockReset()
      .mockImplementation((async (operation: (db: KFactoryDatabase) => Promise<unknown>) =>
        operation(fakeDb as unknown as KFactoryDatabase)) as never);
    mockedKFactoryBlobStore.mockReset().mockImplementation(async () => createFakeStore());
  });

  it('returns not_applicable without connecting when Factory is disabled and unconfigured', async () => {
    mockedKFactoryEnabled.mockReturnValue(false);
    mockedKFactoryStorageConfigured.mockResolvedValue(false);

    await expect(runHandler()).resolves.toEqual({ kind: 'not_applicable' });
    expect(mockedWithKFactoryErasureDatabase).not.toHaveBeenCalled();
    expect(mockedKFactoryBlobStore).not.toHaveBeenCalled();
  });

  it('erases configured Factory storage while the API flag is off', async () => {
    mockedKFactoryEnabled.mockReturnValue(false);
    mockedKFactoryStorageConfigured.mockResolvedValue(true);
    fakeDb.addContentRows('user-target', ['content-1']);

    await expect(runHandler()).resolves.toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });
    expect(mockedWithKFactoryErasureDatabase).toHaveBeenCalledTimes(1);
    expect(storeDeletes).toEqual(['content/content-1']);
  });

  it('reports missing erasure configuration instead of skipping configured Factory storage', async () => {
    mockedKFactoryEnabled.mockReturnValue(false);
    mockedKFactoryStorageConfigured.mockResolvedValue(true);
    mockedKFactoryErasureConfigured.mockResolvedValue(false);

    await expect(runHandler()).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
    });
    expect(mockedWithKFactoryErasureDatabase).not.toHaveBeenCalled();
  });

  it('maps a missing erasure credential to configuration attention without leaking it', async () => {
    const missing = Object.assign(new Error(`${CANARY} secret is missing`), {
      name: 'SecretUnavailableError',
      reason: 'missing',
    });
    mockedWithKFactoryErasureDatabase.mockImplementationOnce((async () => {
      throw missing;
    }) as never);

    const outcome = await runHandler();

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
  });

  it('retries when the erasure credential is transiently unavailable instead of requiring configuration', async () => {
    const unavailable = Object.assign(new Error(`${CANARY} secret is unavailable`), {
      name: 'SecretUnavailableError',
      reason: 'unavailable',
    });
    mockedKFactoryErasureConfigured.mockRejectedValueOnce(unavailable);

    const outcome = await runHandler();

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'factory_data_cleanup_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
  });

  it('retries when storage detection hits a transient secret read failure', async () => {
    mockedKFactoryEnabled.mockReturnValue(false);
    mockedKFactoryStorageConfigured.mockRejectedValueOnce(
      Object.assign(new Error(`${CANARY} secret is unavailable`), {
        name: 'SecretUnavailableError',
        reason: 'unavailable',
      })
    );

    const outcome = await runHandler();

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'factory_data_cleanup_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
  });

  it('returns not_applicable for an authoritative absence without touching storage', async () => {
    await expect(
      runHandler({
        request: {
          user_id: null,
          cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
        },
      })
    ).resolves.toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(mockedWithKFactoryErasureDatabase).not.toHaveBeenCalled();
    expect(mockedKFactoryBlobStore).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user has no Factory rows', async () => {
    await expect(runHandler()).resolves.toEqual({ kind: 'not_applicable' });
    expect(mockedWithKFactoryErasureDatabase).toHaveBeenCalledTimes(1);
    expect(mockedKFactoryBlobStore).not.toHaveBeenCalled();
    expect(fakeDb.operations.filter(operation => operation.kind === 'delete')).toHaveLength(
      NON_BLOB_TABLES.length
    );
  });

  it('erases every Factory table and blob for the target user only', async () => {
    const otherUser = 'user-other';
    fakeDb.addNonBlobRows('user-target');
    fakeDb.addNonBlobRows(otherUser);
    fakeDb.addContentRows('user-target', ['content-1', 'content-2']);
    fakeDb.addContentRows(otherUser, ['content-other']);
    fakeDb.addInstructionRows('user-target', ['instruction-1']);
    fakeDb.addInstructionRows(otherUser, ['instruction-other']);

    const outcome = await runHandler();

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 31 },
    });
    expect(mockedKFactoryBlobStore).toHaveBeenCalledTimes(1);
    expect(storeDeletes).toEqual([
      'content/content-1',
      'content/content-2',
      'instructions/instruction-1',
    ]);

    const deletes = fakeDb.operations.filter(
      (operation): operation is Extract<RecordedOperation, { kind: 'delete' }> =>
        operation.kind === 'delete'
    );
    expect(new Set(deletes.map(operation => operation.table))).toEqual(new Set(ALL_FACTORY_TABLES));
    for (const operation of deletes) {
      expect(operation.params[0]).toBe('user-target');
      expect(operation.params).not.toContain(otherUser);
      expect(operation.sql).toMatch(/owner_id|user_id/);
    }

    const journal = deletes.find(operation => operation.table === 'journal');
    expect(journal?.sql).toContain('owner_id');
    expect(journal?.sql).not.toContain('"actor"');

    for (const table of ['content_versions', 'instruction_versions']) {
      const deleteIndex = fakeDb.operations.findIndex(
        operation => operation.kind === 'delete' && operation.table === table
      );
      expect(deleteIndex).toBeGreaterThan(-1);
      const blobKeys = storeDeletes.filter(key =>
        table === 'content_versions' ? key.startsWith('content/') : key.startsWith('instructions/')
      );
      for (const key of blobKeys) {
        const blobIndex = fakeDb.operations.findIndex(
          operation => operation.kind === 'blob-delete' && operation.key === key
        );
        expect(blobIndex).toBeGreaterThan(-1);
        expect(blobIndex).toBeLessThan(deleteIndex);
      }
    }

    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(0);
    expect(fakeDb.rowCount('user-target', 'instruction_versions')).toBe(0);
    for (const table of ALL_FACTORY_TABLES) {
      expect(fakeDb.rowCount('user-target', table)).toBe(0);
    }
    expect(fakeDb.rowCount(otherUser, 'content_versions')).toBe(1);
    expect(fakeDb.rowCount(otherUser, 'instruction_versions')).toBe(1);
    for (const table of NON_BLOB_TABLES) {
      expect(fakeDb.rowCount(otherUser, table)).toBe(1);
    }
  });

  it('does not delete blobs whose content rows are still referenced', async () => {
    fakeDb.addContentRows('user-target', ['content-1', 'content-2']);
    fakeDb.addRetainedContentReference('content-1');

    const outcome = await runHandler();

    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'factory_data_retained_references',
      progress: {},
    });
    expect(storeDeletes).toEqual([]);
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(2);
  });

  it('does not delete instruction blobs whose versions are still pinned', async () => {
    fakeDb.addInstructionRows('user-target', ['instruction-1']);
    fakeDb.addRetainedInstructionReference('instruction-1');

    const outcome = await runHandler();

    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'factory_data_retained_references',
      progress: {},
    });
    expect(storeDeletes).toEqual([]);
    expect(fakeDb.rowCount('user-target', 'instruction_versions')).toBe(1);
  });

  it('keeps blob rows for retry when storage deletion fails without leaking the cause', async () => {
    fakeDb.addContentRows('user-target', ['content-1']);
    storeFailure = async key => {
      throw new Error(`${CANARY} failed to delete ${key}`);
    };

    const failed = await runHandler();

    expect(failed).toEqual({
      kind: 'retry',
      errorCode: 'factory_data_cleanup_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(JSON.stringify(failed)).not.toContain(CANARY);
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(1);
    expect(
      fakeDb.operations.some(
        operation => operation.kind === 'delete' && operation.table === 'content_versions'
      )
    ).toBe(false);

    storeFailure = null;
    const retried = await runHandler();

    expect(retried).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(0);
    expect(storeDeletes).toEqual(['content/content-1', 'content/content-1']);
  });

  it('preserves progress from deleted batches when a later storage failure forces a retry', async () => {
    const ids = Array.from({ length: 11 }, (_, index) => `content-${index + 1}`);
    fakeDb.addContentRows('user-target', ids);
    let failed = false;
    storeFailure = async key => {
      if (!failed && key === 'content/content-11') {
        failed = true;
        throw new Error(`${CANARY} failed to delete ${key}`);
      }
    };

    const first = await runHandler();

    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'factory_data_cleanup_failed',
      httpStatusClass: 'error',
      progress: { processed_count: 10 },
    });
    expect(JSON.stringify(first)).not.toContain(CANARY);
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(1);

    const retried = await runHandler({
      step: step({ processed_count: 10 }),
      context: handlerContext(),
    });

    expect(retried).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 11 },
    });
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(0);
  });

  it('reports success rather than not_applicable when the trailing select fails after the final batch', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `content-${index + 1}`);
    fakeDb.addContentRows('user-target', ids);
    fakeDb.selectFailure = (table, callNumber) => table === 'content_versions' && callNumber === 2;

    const first = await runHandler();

    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'factory_data_cleanup_failed',
      httpStatusClass: 'error',
      progress: { processed_count: 10 },
    });
    expect(JSON.stringify(first)).not.toContain(CANARY);
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(0);

    fakeDb.selectFailure = null;
    const retried = await runHandler({
      step: step({ processed_count: 10 }),
      context: handlerContext(),
    });

    expect(retried).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 10 },
    });
  });

  it('forwards the abort signal and leaves rows for retry when aborted after deleting blobs', async () => {
    fakeDb.addContentRows('user-target', ['content-1']);
    const controller = new AbortController();
    let deleteSignal: AbortSignal | undefined;
    mockedKFactoryBlobStore.mockImplementation(async () => ({
      put: jest.fn(),
      get: jest.fn(),
      delete: jest.fn(async (key: string, options?: { signal?: AbortSignal }) => {
        deleteSignal = options?.signal;
        storeDeletes.push(key);
        controller.abort();
      }),
    }));

    const outcome = await runHandler({
      context: handlerContext(() => 60_000, controller.signal),
    });

    expect(deleteSignal).toBeInstanceOf(AbortSignal);
    expect(deleteSignal?.aborted).toBe(true);
    expect(outcome).toEqual({ kind: 'continue', progress: {} });
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(1);
    expect(
      fakeDb.operations.some(
        operation => operation.kind === 'delete' && operation.table === 'content_versions'
      )
    ).toBe(false);
  });

  it('checkpoints blob batches when lease time runs low', async () => {
    const ids = Array.from({ length: 11 }, (_, index) => `content-${index + 1}`);
    fakeDb.addContentRows('user-target', ids);

    let calls = 0;
    const limitedContext = handlerContext(() => {
      calls++;
      return calls <= 4 ? 60_000 : 1_000;
    });

    const first = await runHandler({ context: limitedContext });

    expect(first).toEqual({ kind: 'continue', progress: { processed_count: 10 } });
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(1);

    const resumed = await runHandler({
      step: step({ processed_count: 10 }),
      context: handlerContext(),
    });

    expect(resumed).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 11 },
    });
    expect(fakeDb.rowCount('user-target', 'content_versions')).toBe(0);
  });
});
