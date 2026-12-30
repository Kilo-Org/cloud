import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { code_indexing_manifest, type Organization, type User } from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { codeIndexingAdminRouter } from './code-indexing-admin-router';

const testRouter = createTRPCRouter({
  codeIndexing: createTRPCRouter({ admin: codeIndexingAdminRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@/lib/code-indexing/availability.server', () => ({
  CODE_INDEXING_GONE_MESSAGE: 'Managed code indexing is no longer available.',
  isCodeIndexingEnabled: () => true,
}));

const OLD = '2025-12-01T00:00:00.000Z';
const MID = '2026-03-01T00:00:00.000Z';
const RECENT = '2026-06-01T00:00:00.000Z';

describe('codeIndexingAdminRouter statistics', () => {
  let adminUser: User;
  let userA: User;
  let userB: User;
  let organizationA: Organization;
  let organizationB: Organization;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    adminUser = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-admin-${suffix}@example.com`,
      is_admin: true,
    });
    userA = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-stats-a-${suffix}@example.com`,
    });
    userB = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-stats-b-${suffix}@example.com`,
    });
    organizationA = await createTestOrganization(`Code Index Admin A ${suffix}`, adminUser.id, 0);
    organizationB = await createTestOrganization(`Code Index Admin B ${suffix}`, adminUser.id, 0);
  });

  beforeEach(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [
          organizationA.id,
          organizationB.id,
          userA.id,
          userB.id,
        ])
      );
    await db.insert(code_indexing_manifest).values([
      {
        organization_id: organizationA.id,
        kilo_user_id: null,
        project_id: 'acme/one',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/one.ts',
        chunk_count: 6,
        created_at: OLD,
      },
      {
        organization_id: organizationA.id,
        kilo_user_id: null,
        project_id: 'acme/two',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/two.ts',
        chunk_count: 4,
        created_at: RECENT,
      },
      {
        organization_id: organizationA.id,
        kilo_user_id: null,
        project_id: 'acme/one',
        git_branch: 'dev',
        file_hash: randomUUID(),
        file_path: 'src/one-dev.ts',
        chunk_count: 0,
        created_at: RECENT,
      },
      {
        organization_id: organizationB.id,
        kilo_user_id: null,
        project_id: 'beta/one',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/beta.ts',
        chunk_count: 5,
        created_at: MID,
      },
      {
        organization_id: userA.id,
        kilo_user_id: userA.id,
        project_id: 'personal/a1',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/a1.ts',
        chunk_count: 8,
        created_at: OLD,
      },
      {
        organization_id: userA.id,
        kilo_user_id: userA.id,
        project_id: 'personal/a2',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/a2.ts',
        chunk_count: 2,
        created_at: RECENT,
      },
      {
        organization_id: userB.id,
        kilo_user_id: userB.id,
        project_id: 'personal/b1',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/b1.ts',
        chunk_count: 5,
        created_at: MID,
      },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [
          organizationA.id,
          organizationB.id,
          userA.id,
          userB.id,
        ])
      );
  });

  test('getSummaryStats reads the manifest once and returns organization stats', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);
    const executeSpy = jest.spyOn(db, 'execute');
    let result: Awaited<ReturnType<typeof caller.codeIndexing.admin.getSummaryStats>>;
    try {
      result = await caller.codeIndexing.admin.getSummaryStats({
        page: 1,
        pageSize: 20,
        sortBy: 'chunk_count',
        sortOrder: 'desc',
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const queryText = new PgDialect().sqlToQuery(
        executeSpy.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]
      ).sql;
      expect(queryText.match(/code_indexing_manifest/g) ?? []).toHaveLength(1);
      expect(queryText).not.toContain('total_chunks');
    } finally {
      executeSpy.mockRestore();
    }

    expect(result.total).toBe(2);
    expect(result.totalPages).toBe(1);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      organization_id: organizationA.id,
      organization_name: organizationA.name,
      chunk_count: 10,
      project_count: 2,
      branch_count: 2,
      percentage_of_rows: 66.67,
      size_kb: 15,
    });
    expect(result.items[0]!.last_modified).toEqual(expect.any(String));
    expect(result.items[1]).toMatchObject({
      organization_id: organizationB.id,
      organization_name: organizationB.name,
      chunk_count: 5,
      project_count: 1,
      branch_count: 1,
      percentage_of_rows: 33.33,
      size_kb: 7.5,
    });
  });

  test('getUserSummaryStats reads the manifest once and returns user stats', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);
    const executeSpy = jest.spyOn(db, 'execute');
    let result: Awaited<ReturnType<typeof caller.codeIndexing.admin.getUserSummaryStats>>;
    try {
      result = await caller.codeIndexing.admin.getUserSummaryStats({
        page: 1,
        pageSize: 20,
        sortBy: 'chunk_count',
        sortOrder: 'desc',
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const queryText = new PgDialect().sqlToQuery(
        executeSpy.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]
      ).sql;
      expect(queryText.match(/code_indexing_manifest/g) ?? []).toHaveLength(1);
      expect(queryText).not.toContain('total_chunks');
    } finally {
      executeSpy.mockRestore();
    }

    expect(result.total).toBe(2);
    expect(result.totalPages).toBe(1);
    expect(result.items[0]).toMatchObject({
      kilo_user_id: userA.id,
      user_email: userA.google_user_email,
      chunk_count: 10,
      project_count: 2,
      branch_count: 1,
      percentage_of_rows: 66.67,
      size_kb: 15,
    });
    expect(result.items[0]!.last_modified).toEqual(expect.any(String));
    expect(result.items[1]).toMatchObject({
      kilo_user_id: userB.id,
      user_email: userB.google_user_email,
      chunk_count: 5,
      project_count: 1,
      branch_count: 1,
      percentage_of_rows: 33.33,
      size_kb: 7.5,
    });
  });

  test('pagination and sorting keep totals for out-of-range and empty pages', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);

    const firstPage = await caller.codeIndexing.admin.getSummaryStats({
      page: 1,
      pageSize: 1,
      sortBy: 'chunk_count',
      sortOrder: 'asc',
    });
    expect(firstPage).toMatchObject({ total: 2, totalPages: 2, page: 1, pageSize: 1 });
    expect(firstPage.items.map(item => item.organization_id)).toEqual([organizationB.id]);

    const secondPage = await caller.codeIndexing.admin.getSummaryStats({
      page: 2,
      pageSize: 1,
      sortBy: 'chunk_count',
      sortOrder: 'asc',
    });
    expect(secondPage).toMatchObject({ total: 2, totalPages: 2 });
    expect(secondPage.items.map(item => item.organization_id)).toEqual([organizationA.id]);

    const beyond = await caller.codeIndexing.admin.getSummaryStats({
      page: 3,
      pageSize: 1,
      sortBy: 'chunk_count',
      sortOrder: 'asc',
    });
    expect(beyond).toEqual({ items: [], total: 2, page: 3, pageSize: 1, totalPages: 2 });

    const userBeyond = await caller.codeIndexing.admin.getUserSummaryStats({
      page: 3,
      pageSize: 1,
      sortBy: 'chunk_count',
      sortOrder: 'asc',
    });
    expect(userBeyond).toEqual({ items: [], total: 2, page: 3, pageSize: 1, totalPages: 2 });

    for (const sortBy of [
      'organization_name',
      'chunk_count',
      'project_count',
      'branch_count',
      'percentage_of_rows',
      'size_kb',
      'last_modified',
    ] as const) {
      for (const sortOrder of ['asc', 'desc'] as const) {
        const sorted = await caller.codeIndexing.admin.getSummaryStats({
          page: 1,
          pageSize: 20,
          sortBy,
          sortOrder,
        });
        expect(sorted.total).toBe(2);
        expect(sorted.items).toHaveLength(2);
      }
    }

    for (const sortBy of [
      'user_email',
      'chunk_count',
      'project_count',
      'branch_count',
      'percentage_of_rows',
      'size_kb',
      'last_modified',
    ] as const) {
      for (const sortOrder of ['asc', 'desc'] as const) {
        const sorted = await caller.codeIndexing.admin.getUserSummaryStats({
          page: 1,
          pageSize: 20,
          sortBy,
          sortOrder,
        });
        expect(sorted.total).toBe(2);
        expect(sorted.items).toHaveLength(2);
      }
    }
  });

  test('empty datasets return zero totals through both summary procedures', async () => {
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [
          organizationA.id,
          organizationB.id,
          userA.id,
          userB.id,
        ])
      );
    const caller = await createSessionCallerForUser(adminUser.id);

    const summary = await caller.codeIndexing.admin.getSummaryStats({
      page: 1,
      pageSize: 20,
      sortBy: 'size_kb',
      sortOrder: 'desc',
    });
    expect(summary).toEqual({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 });

    const userSummary = await caller.codeIndexing.admin.getUserSummaryStats({
      page: 1,
      pageSize: 20,
      sortBy: 'size_kb',
      sortOrder: 'desc',
    });
    expect(userSummary).toEqual({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 });
  });
});
