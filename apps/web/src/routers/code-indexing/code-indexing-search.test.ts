import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { code_indexing_search, kilocode_users } from '@kilocode/db/schema';
import {
  createDeletionInProgressBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete-reasons';
import * as drizzle from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { codeIndexingRouter } from './code-indexing-router';
import { runAfterResponse } from '@/lib/after-response';
import { getIndexStorage } from '@/lib/code-indexing/storage';
import { trackCodeIndexingSearch } from '@/lib/code-indexing/posthog-tracking';
import type { SearchParams, SearchResult } from '@/lib/code-indexing/types';

const testRouter = createTRPCRouter({ codeIndexing: codeIndexingRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

const { cleanupDbForTest, db } = drizzle;

const ALLOWLISTED_USER_ID = '00000000-0000-4000-8000-000000000001';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  CODE_INDEXING_ENABLED_USER_IDS: '00000000-0000-4000-8000-000000000001',
}));

jest.mock('@/lib/code-indexing/availability.server', () => ({
  CODE_INDEXING_GONE_MESSAGE: 'Managed code indexing is no longer available.',
  isCodeIndexingEnabled: () => true,
}));

jest.mock('@/lib/after-response', () => ({ runAfterResponse: jest.fn() }));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

jest.mock('@/lib/code-indexing/storage', () => ({ getIndexStorage: jest.fn() }));

jest.mock('@/lib/code-indexing/posthog-tracking', () => ({
  trackCodeIndexingSearch: jest.fn(),
  trackCodeIndexingDelete: jest.fn(),
  trackCodeIndexingManifest: jest.fn(),
  trackCodeIndexingStats: jest.fn(),
  trackCodeIndexingProjectFiles: jest.fn(),
  trackCodeIndexingDeleteBeforeDate: jest.fn(),
}));

type ScheduledWork = {
  work: () => Promise<void>;
  onFailure?: (error: unknown) => void;
};

const mockedRunAfterResponse = jest.mocked(runAfterResponse);
const mockedGetIndexStorage = jest.mocked(getIndexStorage);
const mockedTrackSearch = jest.mocked(trackCodeIndexingSearch);
const mockedCaptureException = jest.mocked(captureException);

const search = jest.fn<Promise<SearchResult[]>, [params: SearchParams]>();

let scheduled: ScheduledWork[];

async function flushScheduled(): Promise<void> {
  const work = scheduled.splice(0);
  await Promise.all(work.map(item => item.work().catch(error => item.onFailure?.(error))));
}

async function waitForBlocked(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    const { rows } = await db.execute<{ blocked: boolean }>(sql`
      SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS blocked
    `);
    if (rows[0]?.blocked) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`backend ${pid} did not block`);
}

async function waitForBlockedBy(blockerPid: number): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    const { rows } = await db.execute<{ blocked: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))
      ) AS blocked
    `);
    if (rows[0]?.blocked) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`no backend blocked by ${blockerPid}`);
}

async function auditFailureCalls() {
  return mockedCaptureException.mock.calls.filter(
    ([, hint]) =>
      (hint as { tags?: Record<string, string> } | undefined)?.tags?.operation ===
      'code_indexing_search_audit'
  );
}

function captureCallText(calls: readonly (readonly unknown[])[]): string {
  return calls
    .map(([error, hint]) => {
      const errorText =
        error instanceof Error
          ? `${error.name}: ${error.message}\n${error.stack ?? ''}\n${JSON.stringify(
              error,
              Object.getOwnPropertyNames(error)
            )}`
          : JSON.stringify(error);
      return `${errorText}\n${JSON.stringify(hint)}`;
    })
    .join('\n');
}

function sampleResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    id: randomUUID(),
    filePath: 'src/retry-helper.ts',
    startLine: 10,
    endLine: 24,
    score: 0.91,
    gitBranch: 'main',
    fromPreferredBranch: false,
    ...overrides,
  };
}

beforeEach(async () => {
  scheduled = [];
  mockedRunAfterResponse.mockReset();
  mockedRunAfterResponse.mockImplementation(async (work, onFailure) => {
    scheduled.push({ work, onFailure });
  });
  mockedGetIndexStorage.mockReturnValue({ search } as unknown as ReturnType<
    typeof getIndexStorage
  >);
  mockedTrackSearch.mockReset();
  mockedCaptureException.mockReset();
  search.mockReset();
  await cleanupDbForTest();
  await insertTestUser({
    id: ALLOWLISTED_USER_ID,
    google_user_email: `code-index-search-${randomUUID().slice(0, 8)}@example.com`,
  });
});

afterEach(async () => {
  await cleanupDbForTest();
});

describe('codeIndexing.search audit persistence', () => {
  test('returns populated results before any audit database work and persists the full payload when flushed', async () => {
    const first = sampleResult();
    const second = sampleResult({
      filePath: 'src/retry-helper.test.ts',
      startLine: 1,
      endLine: 9,
      score: 0.72,
      gitBranch: 'feature/retry',
      fromPreferredBranch: true,
    });
    search.mockResolvedValue([first, second]);

    const transaction = jest.spyOn(db, 'transaction');
    try {
      const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
      const results = await caller.codeIndexing.search({
        query: 'where is the retry helper',
        projectId: 'acme/app',
        path: 'src',
        preferBranch: 'feature/retry',
        fallbackBranch: 'main',
        excludeFiles: ['dist/**'],
      });

      expect(results).toEqual([first, second]);
      expect(search).toHaveBeenCalledWith({
        query: 'where is the retry helper',
        organizationId: ALLOWLISTED_USER_ID,
        projectId: 'acme/app',
        path: 'src',
        preferBranch: 'feature/retry',
        fallbackBranch: 'main',
        excludeFiles: ['dist/**'],
      });
      expect(scheduled).toHaveLength(1);
      expect(transaction).not.toHaveBeenCalled();
      expect(await db.select().from(code_indexing_search)).toEqual([]);
      expect(mockedTrackSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ALLOWLISTED_USER_ID,
          userId: ALLOWLISTED_USER_ID,
          projectId: 'acme/app',
          resultsCount: 2,
          hasResults: true,
        })
      );
    } finally {
      transaction.mockRestore();
    }

    await flushScheduled();

    const rows = await db.select().from(code_indexing_search);
    expect(rows).toEqual([
      expect.objectContaining({
        organization_id: ALLOWLISTED_USER_ID,
        kilo_user_id: ALLOWLISTED_USER_ID,
        query: 'where is the retry helper',
        project_id: 'acme/app',
        metadata: {
          results: [first, second],
          path: 'src',
          preferBranch: 'feature/retry',
          fallbackBranch: 'main',
          excludeFiles: ['dist/**'],
        },
      }),
    ]);
    expect(await auditFailureCalls()).toHaveLength(0);
  });

  test('persists the empty-result payload and analytics event', async () => {
    search.mockResolvedValue([]);

    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await expect(
      caller.codeIndexing.search({ query: 'missing symbol', projectId: 'acme/empty' })
    ).resolves.toEqual([]);

    expect(scheduled).toHaveLength(1);
    expect(mockedTrackSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        hasQuery: true,
        hasPath: false,
        hasPreferBranch: false,
        hasFallbackBranch: true,
        excludeFilesCount: 0,
        resultsCount: 0,
        hasResults: false,
      })
    );

    await flushScheduled();

    expect(await db.select().from(code_indexing_search)).toEqual([
      expect.objectContaining({
        query: 'missing symbol',
        project_id: 'acme/empty',
        metadata: {
          results: [],
          path: undefined,
          preferBranch: undefined,
          fallbackBranch: 'main',
          excludeFiles: [],
        },
      }),
    ]);
  });

  test('does not schedule an audit write when the search fails', async () => {
    search.mockRejectedValue(new Error('milvus unavailable'));

    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await expect(
      caller.codeIndexing.search({ query: 'retry', projectId: 'acme/app' })
    ).rejects.toThrow('milvus unavailable');

    expect(scheduled).toHaveLength(0);
    expect(mockedRunAfterResponse).not.toHaveBeenCalled();
    expect(mockedTrackSearch).not.toHaveBeenCalled();
    expect(await db.select().from(code_indexing_search)).toEqual([]);
    expect(await auditFailureCalls()).toHaveLength(0);
  });

  test('search completes while the scheduled audit insert is blocked', async () => {
    search.mockResolvedValue([sampleResult()]);
    const lock = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holderPid = rows[0]!.pid;
      await tx.execute(sql`LOCK TABLE code_indexing_search IN ACCESS EXCLUSIVE MODE`);
      lock.resolve();
      await release.promise;
    });
    await lock.promise;

    try {
      const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
      const results = await caller.codeIndexing.search({
        query: 'retry helper',
        projectId: 'acme/app',
      });
      expect(results).toHaveLength(1);
      expect(scheduled).toHaveLength(1);

      let flushed = false;
      const flushing = flushScheduled().then(() => {
        flushed = true;
      });
      await waitForBlockedBy(holderPid);
      expect(flushed).toBe(false);

      release.resolve();
      await holder;
      await flushing;
      expect(await db.select().from(code_indexing_search)).toHaveLength(1);
    } finally {
      release.resolve();
      await holder.catch(() => undefined);
    }
  });

  test.each<[string, () => Promise<void>]>([
    [
      'missing user',
      async () => {
        await db.delete(kilocode_users).where(eq(kilocode_users.id, ALLOWLISTED_USER_ID));
      },
    ],
    [
      'soft-deleted user',
      async () => {
        await db
          .update(kilocode_users)
          .set({ blocked_reason: createSoftDeletedBlockedReason() })
          .where(eq(kilocode_users.id, ALLOWLISTED_USER_ID));
      },
    ],
    [
      'deletion-in-progress user',
      async () => {
        await db
          .update(kilocode_users)
          .set({ blocked_reason: createDeletionInProgressBlockedReason() })
          .where(eq(kilocode_users.id, ALLOWLISTED_USER_ID));
      },
    ],
  ])('skips the deferred insert for a %s', async (_label, prepare) => {
    search.mockResolvedValue([sampleResult()]);

    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await caller.codeIndexing.search({ query: 'retry', projectId: 'acme/app' });
    expect(scheduled).toHaveLength(1);

    await prepare();
    await flushScheduled();

    expect(scheduled).toHaveLength(0);
    expect(await db.select().from(code_indexing_search)).toEqual([]);
    expect(await auditFailureCalls()).toHaveLength(0);
  });

  test('a deferred insert waits for an in-flight erasure lock, then skips the gone user', async () => {
    search.mockResolvedValue([sampleResult()]);
    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await caller.codeIndexing.search({ query: 'retry', projectId: 'acme/app' });
    expect(scheduled).toHaveLength(1);

    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let erasurePid = 0;
    const erasure = db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      erasurePid = rows[0]!.pid;
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, ALLOWLISTED_USER_ID))
        .for('update');
      await tx
        .update(kilocode_users)
        .set({ blocked_reason: createSoftDeletedBlockedReason() })
        .where(eq(kilocode_users.id, ALLOWLISTED_USER_ID));
      locked.resolve();
      await release.promise;
    });
    await locked.promise;

    let flushed = false;
    const flushing = flushScheduled().then(() => {
      flushed = true;
    });
    await waitForBlockedBy(erasurePid);
    expect(flushed).toBe(false);

    release.resolve();
    await erasure;
    await flushing;

    expect(await db.select().from(code_indexing_search)).toEqual([]);
    expect(await auditFailureCalls()).toHaveLength(0);
  });

  test('an erasure waits for a deferred insert holding the shared lock before it can proceed', async () => {
    search.mockResolvedValue([sampleResult()]);
    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await caller.codeIndexing.search({ query: 'retry', projectId: 'acme/app' });
    expect(scheduled).toHaveLength(1);

    // Stall the insert after its FOR SHARE lock is taken so the erasure
    // update must wait for the whole audit transaction to finish.
    const tableLock = Promise.withResolvers<void>();
    const releaseTable = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holderPid = rows[0]!.pid;
      await tx.execute(sql`LOCK TABLE code_indexing_search IN ACCESS EXCLUSIVE MODE`);
      tableLock.resolve();
      await releaseTable.promise;
    });
    await tableLock.promise;

    let insertFinished = false;
    const flushing = flushScheduled().then(() => {
      insertFinished = true;
    });
    await waitForBlockedBy(holderPid);
    expect(insertFinished).toBe(false);

    const erasureLocked = Promise.withResolvers<void>();
    const releaseErasure = Promise.withResolvers<void>();
    const erasureStarted = Promise.withResolvers<void>();
    let erasurePid = 0;
    const erasure = db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      erasurePid = rows[0]!.pid;
      erasureStarted.resolve();
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, ALLOWLISTED_USER_ID))
        .for('update');
      erasureLocked.resolve();
      await releaseErasure.promise;
    });

    await erasureStarted.promise;
    await waitForBlocked(erasurePid);
    let erasureAcquired = false;
    void erasureLocked.promise.then(() => {
      erasureAcquired = true;
    });
    expect(erasureAcquired).toBe(false);

    releaseTable.resolve();
    await holder;
    await flushing;
    await erasureLocked.promise;
    expect(await db.select().from(code_indexing_search)).toHaveLength(1);

    releaseErasure.resolve();
    await erasure;
  });

  test('bounds how long the deferred insert waits on a locked audit table', async () => {
    search.mockResolvedValue([sampleResult()]);
    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await caller.codeIndexing.search({ query: 'retry', projectId: 'acme/app' });
    expect(scheduled).toHaveLength(1);

    const lock = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE code_indexing_search IN ACCESS EXCLUSIVE MODE`);
      lock.resolve();
      await release.promise;
    });
    await lock.promise;

    try {
      await flushScheduled();
      const calls = await auditFailureCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toMatchObject({
        tags: { operation: 'code_indexing_search_audit' },
      });
    } finally {
      release.resolve();
      await holder.catch(() => undefined);
    }
    expect(await db.select().from(code_indexing_search)).toEqual([]);
  });

  test('reports a sanitized failure when the deferred insert fails', async () => {
    const result = sampleResult({ filePath: 'secret/path/with/private-name.ts' });
    search.mockResolvedValue([result]);
    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await expect(
      caller.codeIndexing.search({
        query: 'private search text',
        projectId: 'private/project',
        path: 'secret/path',
      })
    ).resolves.toEqual([result]);

    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async () => {
      const error = Object.assign(
        new Error(
          `insert failed query=private search text params=secret/path secret/path/with/private-name.ts`
        ),
        { name: 'DrizzleQueryError', code: '23503' }
      );
      throw error;
    });
    await flushScheduled();
    transaction.mockRestore();

    const calls = await auditFailureCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toEqual(expect.any(Error));
    expect(calls[0]![1]).toEqual({
      tags: {
        operation: 'code_indexing_search_audit',
        error_name: 'DrizzleQueryError',
        error_code: '23503',
      },
    });
    const serialized = captureCallText(calls);
    expect(serialized).not.toContain('private search text');
    expect(serialized).not.toContain('secret/path');
    expect(serialized).not.toContain('private-name.ts');
  });

  test('reports a sanitized failure and still returns results when scheduling fails', async () => {
    const result = sampleResult();
    search.mockResolvedValue([result]);
    mockedRunAfterResponse.mockRejectedValueOnce(
      new Error('after() unavailable for private search text secret/path')
    );

    const caller = await createCallerForUser(ALLOWLISTED_USER_ID);
    await expect(
      caller.codeIndexing.search({
        query: 'private search text',
        projectId: 'acme/app',
        path: 'secret/path',
      })
    ).resolves.toEqual([result]);

    const calls = await auditFailureCalls();
    expect(calls).toHaveLength(1);
    const serialized = captureCallText(calls);
    expect(serialized).not.toContain('private search text');
    expect(serialized).not.toContain('secret/path');
    expect(await db.select().from(code_indexing_search)).toEqual([]);
  });
});
