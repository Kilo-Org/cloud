import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import { getKFactoryDocument } from './documents';

const ownerId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const documentId = '33333333-3333-4333-8333-333333333333';
const revisionOneId = '44444444-4444-4444-8444-444444444444';
const revisionTwoId = '55555555-5555-4555-8555-555555555555';
const objectKey = `content/${revisionOneId}`;
const createdAt = new Date('2026-01-02T03:04:05.000Z');

function documentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: documentId,
    taskId,
    unitId: null,
    milestoneId: null,
    name: 'docs/prd.md',
    version: 2,
    retiredAt: null,
    createdAt,
    updatedAt: createdAt,
    revisionId: revisionTwoId,
    revisionVersion: 2,
    revisionRole: 'prd',
    revisionMediaType: 'text/markdown',
    revisionCreatedBy: ownerId,
    revisionCreatedAt: createdAt,
    contentObjectKey: objectKey,
    ...overrides,
  };
}

function revisionRow(version: number, id: string) {
  return {
    id,
    version,
    role: 'prd',
    mediaType: 'text/markdown',
    createdBy: ownerId,
    createdAt: new Date(createdAt.getTime() + version * 1_000),
  };
}

function createHarness(options: {
  documentRows: unknown[];
  revisionRows?: unknown[];
  blobText?: string | null;
  holdRevision?: boolean;
  revisionError?: Error;
}) {
  let selectCount = 0;
  let leftJoinCondition: unknown;
  let resolveRevisionStarted!: () => void;
  const revisionStarted = new Promise<void>(resolve => {
    resolveRevisionStarted = resolve;
  });
  let releaseRevision!: () => void;
  const revisionGate = new Promise<void>(resolve => {
    releaseRevision = resolve;
  });
  const blobKeys: string[] = [];

  const db = {
    select: () => {
      const index = selectCount++;
      const query = {
        from: () => query,
        innerJoin: () => query,
        leftJoin: (_table: unknown, condition: unknown) => {
          if (index === 0) leftJoinCondition = condition;
          return query;
        },
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        then: (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          if (index === 0) {
            return Promise.resolve(options.documentRows).then(onFulfilled, onRejected);
          }
          if (index === 1) {
            resolveRevisionStarted();
            const rows = options.revisionRows ?? [];
            const result = options.holdRevision
              ? revisionGate.then(() => {
                  if (options.revisionError) throw options.revisionError;
                  return rows;
                })
              : options.revisionError
                ? Promise.reject(options.revisionError)
                : Promise.resolve(rows);
            return result.then(onFulfilled, onRejected);
          }
          return Promise.resolve([]).then(onFulfilled, onRejected);
        },
      };
      return query;
    },
  } as unknown as KFactoryDatabase;

  const store: KFactoryBlobStore = {
    put: async () => {},
    get: async key => {
      blobKeys.push(key);
      if (options.blobText === null) return null;
      return new Response(options.blobText ?? '').body;
    },
    delete: async () => {},
  };

  return {
    db,
    store,
    revisionStarted,
    releaseRevision,
    selectCount: () => selectCount,
    leftJoinCondition: () => leftJoinCondition,
    blobKeys,
  };
}

describe('getKFactoryDocument detail loading', () => {
  it('starts revision history and blob retrieval together using two selects', async () => {
    const harness = createHarness({
      documentRows: [documentRow()],
      revisionRows: [revisionRow(1, revisionOneId), revisionRow(2, revisionTwoId)],
      blobText: 'Document body\nПривет',
      holdRevision: true,
    });

    const read = getKFactoryDocument(harness.db, harness.store, ownerId, taskId, documentId);
    await harness.revisionStarted;
    const blobStartedBeforeRevisionCompleted = harness.blobKeys.length === 1;
    harness.releaseRevision();
    const result = await read;

    expect(blobStartedBeforeRevisionCompleted).toBe(true);
    expect(harness.selectCount()).toBe(2);
    expect(harness.blobKeys).toEqual([objectKey]);
    expect(result).toMatchObject({
      id: documentId,
      taskId,
      name: 'docs/prd.md',
      version: 2,
      currentRevision: {
        id: revisionTwoId,
        version: 2,
      },
      revisions: [
        { id: revisionOneId, version: 1 },
        { id: revisionTwoId, version: 2 },
      ],
      content: 'Document body\nПривет',
    });
  });

  it('cancels a resolved blob stream when revision loading fails', async () => {
    const harness = createHarness({
      documentRows: [documentRow()],
      holdRevision: true,
      revisionError: new Error('revision query failed'),
    });
    let canceled = false;
    harness.store.get = async () =>
      new ReadableStream<Uint8Array>({
        cancel() {
          canceled = true;
        },
      });

    const read = getKFactoryDocument(harness.db, harness.store, ownerId, taskId, documentId);
    await harness.revisionStarted;
    harness.releaseRevision();

    await expect(read).rejects.toThrow('revision query failed');
    expect(canceled).toBe(true);
  });

  it('returns null for a missing document without reading revisions or blob content', async () => {
    const harness = createHarness({ documentRows: [] });

    await expect(
      getKFactoryDocument(harness.db, harness.store, ownerId, taskId, documentId)
    ).resolves.toBeNull();
    expect(harness.selectCount()).toBe(1);
    expect(harness.blobKeys).toEqual([]);
  });

  it('throws when joined content metadata is missing or not ready', async () => {
    const harness = createHarness({
      documentRows: [documentRow({ contentObjectKey: null })],
    });

    await expect(
      getKFactoryDocument(harness.db, harness.store, ownerId, taskId, documentId)
    ).rejects.toThrow('KFactory document content is unavailable');
    expect(harness.selectCount()).toBe(1);
    expect(harness.blobKeys).toEqual([]);
  });

  it('throws when the joined content object is missing from the blob store', async () => {
    const harness = createHarness({
      documentRows: [documentRow()],
      revisionRows: [revisionRow(1, revisionOneId)],
      blobText: null,
      holdRevision: false,
    });

    await expect(
      getKFactoryDocument(harness.db, harness.store, ownerId, taskId, documentId)
    ).rejects.toThrow('KFactory document content is unavailable');
    expect(harness.selectCount()).toBe(2);
    expect(harness.blobKeys).toEqual([objectKey]);
  });

  it('joins content metadata only for the document owner and ready content state', async () => {
    const harness = createHarness({
      documentRows: [documentRow()],
      revisionRows: [revisionRow(1, revisionOneId)],
      blobText: 'Ready content',
      holdRevision: false,
    });

    await getKFactoryDocument(harness.db, harness.store, ownerId, taskId, documentId);

    const dialect = new PgDialect();
    const compiled = dialect.sqlToQuery(harness.leftJoinCondition() as SQL);
    expect(compiled.sql).toContain('content_versions');
    expect(compiled.sql).toContain('owner_id');
    expect(compiled.sql).toContain('state');
    expect(compiled.params).toEqual([ownerId, 'ready']);
  });
});
