import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  code_indexing_manifest,
  kilocode_users,
  organization_audit_logs,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Organization, User } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  setAdminAccessSinkForTest,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  createCallerForRouter,
  createSessionCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { codeIndexingRouter } from './code-indexing-router';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  ALLOWED_ADMIN_ADDRESS,
  OFF_NETWORK_ADDRESS,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';

const testRouter = createTRPCRouter({ codeIndexing: codeIndexingRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

/** The one account the configured list enables; see the config mock below. */
const ALLOWLISTED_USER_ID = '0b6f5c1e-7d1a-4c55-9a43-2f1b2b6d9e01';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  CODE_INDEXING_ENABLED_USER_IDS: '0b6f5c1e-7d1a-4c55-9a43-2f1b2b6d9e01',
}));

jest.mock('@/lib/code-indexing/availability.server', () => ({
  CODE_INDEXING_GONE_MESSAGE: 'Managed code indexing is no longer available.',
  isCodeIndexingEnabled: () => true,
}));

type MilvusDelete = { collection_name: string; filter: string };

jest.mock('@/lib/code-indexing/milvus', () => {
  const deletes: MilvusDelete[] = [];
  return {
    getMilvusClient: () => ({
      delete: async (params: MilvusDelete) => {
        deletes.push(params);
      },
    }),
    __milvusDeletes: deletes,
  };
});

const milvusDeletes = () =>
  jest.requireMock<{ __milvusDeletes: MilvusDelete[] }>('@/lib/code-indexing/milvus')
    .__milvusDeletes;

const createRootCaller = createCallerFactory(testRouter);

/** Test-only caller bound to a real user row and a legacy signed organization claim. */
async function createSignedCallerForUser(userId: string, signedOrganizationId: string) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  return createRootCaller({ user, signedOrganizationId });
}

const CUTOFF = new Date('2026-01-01T00:00:00.000Z');
const OLD = '2025-12-01T00:00:00.000Z';
const RECENT = '2026-06-01T00:00:00.000Z';

async function insertManifestRow(input: {
  organizationId: string;
  kiloUserId?: string;
  projectId: string;
  filePath: string;
  createdAt: string;
}) {
  await db.insert(code_indexing_manifest).values({
    organization_id: input.organizationId,
    kilo_user_id: input.kiloUserId ?? null,
    project_id: input.projectId,
    git_branch: 'main',
    file_hash: randomUUID(),
    file_path: input.filePath,
    chunk_count: 3,
    created_at: input.createdAt,
  });
}

async function manifestFiles(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ filePath: code_indexing_manifest.file_path })
    .from(code_indexing_manifest)
    .where(eq(code_indexing_manifest.organization_id, organizationId));
  return rows.map(row => row.filePath).sort();
}

describe('code index delete authorization', () => {
  let owner: User;
  let member: User;
  let orgAdmin: User;
  let admin: User;
  let organization: Organization;
  let otherOrganization: Organization;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    owner = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-owner-${suffix}@example.com`,
    });
    member = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-member-${suffix}@example.com`,
    });
    orgAdmin = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-org-admin-${suffix}@example.com`,
    });
    admin = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-admin-${suffix}@example.com`,
      is_admin: true,
    });

    organization = await createTestOrganization(`Code Index Org ${suffix}`, owner.id, 0);
    otherOrganization = await createTestOrganization(`Code Index Other ${suffix}`, owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');
    await addUserToOrganization(organization.id, orgAdmin.id, 'admin');
  });

  function auditRows(actorId: string) {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, actorId),
          eq(admin_action_audit_logs.target_id, organization.id)
        )
      );
  }

  beforeEach(async () => {
    milvusDeletes().length = 0;
    await db
      .delete(admin_action_audit_logs)
      .where(
        inArray(admin_action_audit_logs.actor_id, [owner.id, member.id, orgAdmin.id, admin.id])
      );
    await db
      .delete(organization_audit_logs)
      .where(
        inArray(organization_audit_logs.organization_id, [organization.id, otherOrganization.id])
      );
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [
          organization.id,
          otherOrganization.id,
          owner.id,
          member.id,
          admin.id,
        ])
      );
  });

  afterAll(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [
          organization.id,
          otherOrganization.id,
          owner.id,
          member.id,
          admin.id,
        ])
      );
  });

  test.each([
    { filePaths: ['src/old.ts'] },
    { gitBranch: 'main' },
    { gitBranch: 'main', filePaths: [] },
    { gitBranch: '   ', filePaths: ['src/old.ts'] },
  ])('refuses a member bulk delete with filters %j', async filters => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    const caller = await createCallerForUser(member.id);
    await expect(
      caller.codeIndexing.delete({
        organizationId: organization.id,
        projectId: 'acme/app',
        ...filters,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
    await expect(
      db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.action, 'organization.code_index.delete')
          )
        )
    ).resolves.toHaveLength(0);
  });

  test('refuses a member delete whose filePaths exceed the member limit', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });
    const filePaths = [
      'src/old.ts',
      ...Array.from({ length: 20 }, (_, index) => `src/file-${index}.ts`),
    ];

    const caller = await createCallerForUser(member.id);
    await expect(
      caller.codeIndexing.delete({
        organizationId: organization.id,
        projectId: 'acme/app',
        gitBranch: 'main',
        filePaths,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
    await expect(
      db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.action, 'organization.code_index.delete')
          )
        )
    ).resolves.toHaveLength(0);
  });

  test('rejects filePaths beyond the hard delete cap', async () => {
    const caller = await createCallerForUser(owner.id);
    const filePaths = Array.from({ length: 1001 }, (_, index) => `src/file-${index}.ts`);

    await expect(
      caller.codeIndexing.delete({
        organizationId: organization.id,
        projectId: 'acme/app',
        gitBranch: 'main',
        filePaths,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test.each([
    ['owner', () => owner],
    ['organization admin', () => orgAdmin],
  ])(
    'lets an %s delete more than the member filePaths limit with an audit log',
    async (_label, actor) => {
      const actorUser = actor();
      await insertManifestRow({
        organizationId: organization.id,
        kiloUserId: owner.id,
        projectId: 'acme/large',
        filePath: 'src/large.ts',
        createdAt: OLD,
      });
      const filePaths = [
        'src/large.ts',
        ...Array.from({ length: 20 }, (_, index) => `src/file-${index}.ts`),
      ];

      const caller = await createCallerForUser(actorUser.id);
      await expect(
        caller.codeIndexing.delete({
          organizationId: organization.id,
          projectId: 'acme/large',
          gitBranch: 'main',
          filePaths,
        })
      ).resolves.toEqual({ success: true, deletedFiles: 1 });

      expect(await manifestFiles(organization.id)).toEqual([]);
      await expect(
        db
          .select({
            actorId: organization_audit_logs.actor_id,
            details: organization_audit_logs.details,
          })
          .from(organization_audit_logs)
          .where(
            and(
              eq(organization_audit_logs.organization_id, organization.id),
              eq(organization_audit_logs.action, 'organization.code_index.delete')
            )
          )
      ).resolves.toEqual([
        {
          actorId: actorUser.id,
          details: {
            id: 'codeIndex.deleteRequested',
            projectId: 'acme/large',
            gitBranch: 'main',
          },
        },
      ]);
    }
  );

  test('lets an owner delete a whole project, auditing it and returning the actual row count', async () => {
    for (const [projectId, filePath] of [
      ['acme/app', 'src/old.ts'],
      ['acme/app', 'src/recent.ts'],
      ['acme/other', 'src/unrelated.ts'],
    ] as const) {
      await insertManifestRow({
        organizationId: organization.id,
        kiloUserId: owner.id,
        projectId,
        filePath,
        createdAt: OLD,
      });
    }

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.codeIndexing.delete({ organizationId: organization.id, projectId: 'acme/app' })
    ).resolves.toEqual({ success: true, deletedFiles: 2 });

    expect(await manifestFiles(organization.id)).toEqual(['src/unrelated.ts']);
    expect(milvusDeletes()).toEqual([
      {
        collection_name: 'org_code_indexing',
        filter: `organization_id == "${organization.id}" && project_id == "acme/app"`,
      },
    ]);
    await expect(
      db
        .select({
          actorId: organization_audit_logs.actor_id,
          message: organization_audit_logs.message,
          details: organization_audit_logs.details,
        })
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.action, 'organization.code_index.delete')
          )
        )
    ).resolves.toEqual([
      {
        actorId: owner.id,
        message: 'Requested deletion of indexed files from project acme/app',
        details: { id: 'codeIndex.deleteRequested', projectId: 'acme/app' },
      },
    ]);
  });

  test('refuses an ordinary organization member and leaves the index intact', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    const caller = await createCallerForUser(member.id);

    await expect(
      caller.codeIndexing.deleteBeforeDate({ organizationId: organization.id, beforeDate: CUTOFF })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'You do not have the required organizational role to access this feature',
    });

    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('lets an organization owner purge the organization index', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/recent.ts',
      createdAt: RECENT,
    });
    await insertManifestRow({
      organizationId: otherOrganization.id,
      kiloUserId: owner.id,
      projectId: 'acme/other',
      filePath: 'src/elsewhere.ts',
      createdAt: OLD,
    });

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.codeIndexing.deleteBeforeDate({ organizationId: organization.id, beforeDate: CUTOFF })
    ).resolves.toEqual({ success: true });

    expect(await manifestFiles(organization.id)).toEqual(['src/recent.ts']);
    expect(await manifestFiles(otherOrganization.id)).toEqual(['src/elsewhere.ts']);
    expect(milvusDeletes()).toEqual([
      {
        collection_name: 'org_code_indexing',
        filter: `organization_id == "${organization.id}" && created_at < ${CUTOFF.getTime()}`,
      },
    ]);
    expect(await auditRows(owner.id)).toHaveLength(0);
  });

  test('refuses a Kilo administrator purging an organization index without a membership', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForUser(admin.id, { headers: ALLOWED_ADMIN_ADDRESS });

      await expect(
        caller.codeIndexing.deleteBeforeDate({
          organizationId: organization.id,
          beforeDate: CUTOFF,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(await auditRows(admin.id)).toHaveLength(0);
  });

  test('keeps personal cleanup available to an admitted staff browser session', async () => {
    await insertManifestRow({
      organizationId: admin.id,
      kiloUserId: admin.id,
      projectId: 'me/local',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/org.ts',
      createdAt: OLD,
    });

    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForUser(admin.id, { headers: ALLOWED_ADMIN_ADDRESS });

      await expect(caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })).resolves.toEqual({
        success: true,
      });
    });

    expect(await manifestFiles(admin.id)).toEqual([]);
    expect(await manifestFiles(organization.id)).toEqual(['src/org.ts']);
  });

  test('keeps personal cleanup available to an admitted staff UTS browser session', async () => {
    await insertManifestRow({
      organizationId: admin.id,
      kiloUserId: admin.id,
      projectId: 'me/local',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForUser(admin.id, {
        headers: ALLOWED_ADMIN_ADDRESS,
        browserSessionFamily: 'uts',
      });

      await expect(caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })).resolves.toEqual({
        success: true,
      });
    });

    expect(await manifestFiles(admin.id)).toEqual([]);
  });

  test('gives a staff bearer caller the ordinary personal refusal', async () => {
    await insertManifestRow({
      organizationId: admin.id,
      kiloUserId: admin.id,
      projectId: 'me/local',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    const caller = await createCallerForUser(admin.id);

    await expect(
      caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Code indexing is not enabled for this account',
    });
    expect(await manifestFiles(admin.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('refuses an off-network staff browser session before any personal index change', async () => {
    await insertManifestRow({
      organizationId: admin.id,
      kiloUserId: admin.id,
      projectId: 'me/local',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForUser(admin.id, { headers: OFF_NETWORK_ADDRESS });
      const refusal = { code: 'FORBIDDEN', message: expect.stringContaining('Cloudflare WARP') };

      await expect(
        caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })
      ).rejects.toMatchObject(refusal);
      // The per-file delete turns ordinary failures into `{ success: false }`,
      // but passes the typed staff refusal through.
      await expect(
        caller.codeIndexing.delete({ projectId: 'me/local', filePaths: ['src/old.ts'] })
      ).rejects.toMatchObject(refusal);
    });

    expect(await manifestFiles(admin.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('keeps the configured list working for a bearer caller without staff authority', async () => {
    await insertTestUser({
      id: ALLOWLISTED_USER_ID,
      google_user_email: `code-index-allowlisted-${randomUUID().slice(0, 8)}@example.com`,
    });
    await insertManifestRow({
      organizationId: ALLOWLISTED_USER_ID,
      kiloUserId: ALLOWLISTED_USER_ID,
      projectId: 'me/local',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    try {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createCallerForUser(ALLOWLISTED_USER_ID, {
          headers: OFF_NETWORK_ADDRESS,
        });
        await expect(caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })).resolves.toEqual(
          { success: true }
        );
      });
      expect(await manifestFiles(ALLOWLISTED_USER_ID)).toEqual([]);
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, ALLOWLISTED_USER_ID));
    }
  });

  test('refuses the personal scope for an account without the entitlement', async () => {
    await insertManifestRow({
      organizationId: member.id,
      kiloUserId: member.id,
      projectId: 'me/local',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    const caller = await createCallerForUser(member.id);

    await expect(
      caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Code indexing is not enabled for this account',
    });
    await expect(
      caller.codeIndexing.search({
        query: 'where is the retry helper',
        projectId: 'me/local',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(await manifestFiles(member.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('refuses a legacy organization-scoped credential when organizationId is omitted or null', async () => {
    const caller = await createSignedCallerForUser(member.id, organization.id);
    const refusal = {
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    };

    await expect(
      caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })
    ).rejects.toMatchObject(refusal);
    await expect(
      caller.codeIndexing.deleteBeforeDate({ organizationId: null, beforeDate: CUTOFF })
    ).rejects.toMatchObject(refusal);
  });

  test('never falls through to the personal code index for a legacy organization-scoped credential', async () => {
    await insertTestUser({
      id: ALLOWLISTED_USER_ID,
      google_user_email: `code-index-signed-allowlisted-${randomUUID().slice(0, 8)}@example.com`,
    });
    await insertManifestRow({
      organizationId: ALLOWLISTED_USER_ID,
      kiloUserId: ALLOWLISTED_USER_ID,
      projectId: 'me/local',
      filePath: 'src/personal.ts',
      createdAt: OLD,
    });

    try {
      const caller = await createSignedCallerForUser(ALLOWLISTED_USER_ID, organization.id);
      await expect(
        caller.codeIndexing.deleteBeforeDate({ beforeDate: CUTOFF })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      expect(await manifestFiles(ALLOWLISTED_USER_ID)).toEqual(['src/personal.ts']);
      expect(milvusDeletes()).toHaveLength(0);
    } finally {
      await db
        .delete(code_indexing_manifest)
        .where(eq(code_indexing_manifest.organization_id, ALLOWLISTED_USER_ID));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, ALLOWLISTED_USER_ID));
    }
  });

  test('refuses a legacy organization-scoped credential naming another organization before membership lookup', async () => {
    await insertManifestRow({
      organizationId: otherOrganization.id,
      kiloUserId: owner.id,
      projectId: 'acme/other',
      filePath: 'src/other.ts',
      createdAt: OLD,
    });

    const caller = await createSignedCallerForUser(member.id, organization.id);
    await expect(
      caller.codeIndexing.delete({
        organizationId: otherOrganization.id,
        projectId: 'acme/other',
        filePaths: ['src/other.ts'],
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });

    expect(await manifestFiles(otherOrganization.id)).toEqual(['src/other.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('keeps a matching legacy organization-scoped credential working case-insensitively', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/case.ts',
      createdAt: OLD,
    });

    const caller = await createSignedCallerForUser(member.id, organization.id.toUpperCase());
    await expect(
      caller.codeIndexing.delete({
        organizationId: organization.id,
        projectId: 'acme/app',
        gitBranch: 'main',
        filePaths: ['src/case.ts'],
      })
    ).resolves.toEqual({ success: true, deletedFiles: 1 });

    expect(await manifestFiles(organization.id)).toEqual([]);
  });

  test('keeps per-file deletes available to organization members', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/old.ts',
      createdAt: OLD,
    });

    const caller = await createCallerForUser(member.id);

    await expect(
      caller.codeIndexing.delete({
        organizationId: organization.id,
        projectId: 'acme/app',
        gitBranch: 'main',
        filePaths: ['src/old.ts'],
      })
    ).resolves.toEqual({ success: true, deletedFiles: 1 });

    expect(await manifestFiles(organization.id)).toEqual([]);
    expect(await auditRows(member.id)).toHaveLength(0);
  });

  test('keeps a member per-file delete and refuses a staff non-member delete', async () => {
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/member.ts',
      createdAt: OLD,
    });

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.codeIndexing.delete({
        organizationId: organization.id,
        projectId: 'acme/app',
        gitBranch: 'main',
        filePaths: ['src/member.ts'],
      })
    ).resolves.toEqual({ success: true, deletedFiles: 1 });
    expect(await auditRows(member.id)).toHaveLength(0);

    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/staff.ts',
      createdAt: OLD,
    });
    await withEnforcedAdminNetwork(async () => {
      const staffCaller = await createSessionCallerForUser(admin.id, {
        headers: ALLOWED_ADMIN_ADDRESS,
      });
      await expect(
        staffCaller.codeIndexing.delete({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: 'main',
          filePaths: ['src/staff.ts'],
        })
      ).resolves.toEqual({ success: false, deletedFiles: 0 });
    });

    expect(await manifestFiles(organization.id)).toEqual(['src/staff.ts']);
    expect(await auditRows(admin.id)).toHaveLength(0);
  });
});

describe('codeIndexing overrideUser staff reads', () => {
  let owner: User;
  let member: User;
  let admin: User;
  let organization: Organization;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    owner = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-override-owner-${suffix}@example.com`,
    });
    member = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-override-member-${suffix}@example.com`,
    });
    admin = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-override-admin-${suffix}@example.com`,
      is_admin: true,
    });
    organization = await createTestOrganization(`Code Index Override ${suffix}`, owner.id, 0);
    await insertManifestRow({
      organizationId: organization.id,
      kiloUserId: owner.id,
      projectId: 'acme/app',
      filePath: 'src/org.ts',
      createdAt: RECENT,
    });
    await insertManifestRow({
      organizationId: member.id,
      kiloUserId: member.id,
      projectId: 'me/local',
      filePath: 'src/personal.ts',
      createdAt: RECENT,
    });
  });

  afterAll(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(inArray(code_indexing_manifest.organization_id, [organization.id, member.id]));
  });

  test('refuses a caller without the platform admin flag', async () => {
    const caller = await createSessionCallerForUser(member.id);

    await expect(
      caller.codeIndexing.getOrganizationStats({ overrideUser: organization.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only admins can use overrideUser parameter',
    });
  });

  test('refuses a staff bearer caller with the permanent override denial', async () => {
    const caller = await createCallerForUser(admin.id);

    await expect(
      caller.codeIndexing.getOrganizationStats({ overrideUser: organization.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'overrideUser is disabled while support access is enforced',
    });
  });

  test('refuses overrideUser for every address without staff lookup or record', async () => {
    const events: AdminAccessEvent[] = [];
    setAdminAccessSinkForTest(event => events.push(event));
    const refusal = {
      code: 'FORBIDDEN',
      message: 'overrideUser is disabled while support access is enforced',
    };
    try {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, { headers: OFF_NETWORK_ADDRESS });

        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: organization.id })
        ).rejects.toMatchObject(refusal);
        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: 'nobody@example.com' })
        ).rejects.toMatchObject(refusal);
        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: randomUUID() })
        ).rejects.toMatchObject(refusal);
      });
    } finally {
      setAdminAccessSinkForTest(null);
    }
    expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toEqual([]);
  });

  test('refuses overrideUser for an admitted staff session without reading any index', async () => {
    const events: AdminAccessEvent[] = [];
    setAdminAccessSinkForTest(event => events.push(event));
    const refusal = {
      code: 'FORBIDDEN',
      message: 'overrideUser is disabled while support access is enforced',
    };
    try {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, {
          headers: ALLOWED_ADMIN_ADDRESS,
        });

        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: organization.id })
        ).rejects.toMatchObject(refusal);
        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: member.google_user_email })
        ).rejects.toMatchObject(refusal);
        await expect(
          caller.codeIndexing.getProjectFiles({
            overrideUser: member.id,
            projectId: 'me/local',
          })
        ).rejects.toMatchObject(refusal);
        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: 'nobody@example.com' })
        ).rejects.toMatchObject(refusal);
      });
    } finally {
      setAdminAccessSinkForTest(null);
    }
    expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toEqual([]);
  });
});

describe('codeIndexing getOrganizationStats aggregation', () => {
  let owner: User;
  let organization: Organization;
  let otherOrganization: Organization;
  let zeroOrganization: Organization;
  let emptyOrganization: Organization;

  const MID = '2026-03-01T00:00:00.000Z';

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    owner = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-stats-owner-${suffix}@example.com`,
    });
    organization = await createTestOrganization(`Code Index Stats ${suffix}`, owner.id, 0);
    otherOrganization = await createTestOrganization(`Code Index Other ${suffix}`, owner.id, 0);
    zeroOrganization = await createTestOrganization(`Code Index Zero ${suffix}`, owner.id, 0);
    emptyOrganization = await createTestOrganization(`Code Index Empty ${suffix}`, owner.id, 0);

    await db.insert(code_indexing_manifest).values([
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/a.ts',
        chunk_count: 4,
        created_at: OLD,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/shared.ts',
        chunk_count: 2,
        created_at: OLD,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'dev',
        file_hash: randomUUID(),
        file_path: 'src/shared.ts',
        chunk_count: 6,
        created_at: RECENT,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'dev',
        file_hash: randomUUID(),
        file_path: 'src/b.ts',
        chunk_count: 3,
        created_at: RECENT,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/lib',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/x.ts',
        chunk_count: 5,
        created_at: MID,
      },
      {
        organization_id: otherOrganization.id,
        kilo_user_id: null,
        project_id: 'other/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/other.ts',
        chunk_count: 100,
        created_at: RECENT,
      },
      {
        organization_id: zeroOrganization.id,
        kilo_user_id: null,
        project_id: 'zero/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/empty.ts',
        chunk_count: 0,
        created_at: OLD,
      },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [
          organization.id,
          otherOrganization.id,
          zeroOrganization.id,
          emptyOrganization.id,
        ])
      );
  });

  test('aggregates project file counts across branches in a single manifest scan', async () => {
    const caller = await createSessionCallerForUser(owner.id);
    const executeSpy = jest.spyOn(db, 'execute');
    let stats: Awaited<ReturnType<typeof caller.codeIndexing.getOrganizationStats>>;
    try {
      stats = await caller.codeIndexing.getOrganizationStats({ organizationId: organization.id });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const queryText = new PgDialect().sqlToQuery(
        executeSpy.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]
      ).sql;
      expect(queryText.match(/code_indexing_manifest/g) ?? []).toHaveLength(1);
      expect(queryText).toContain('GROUPING SETS');
      expect(queryText).not.toContain('org_total');
    } finally {
      executeSpy.mockRestore();
    }

    expect(stats).toHaveLength(2);
    expect(stats[0]).toMatchObject({
      project_id: 'acme/app',
      chunk_count: 15,
      file_count: 3,
      percentage_of_org: 75,
      size_kb: 22.5,
    });
    expect(stats[0]!.last_modified).toEqual(expect.any(String));
    expect(stats[0]!.branches).toEqual([
      {
        branch_name: 'dev',
        last_modified: expect.any(String),
        file_count: 2,
        chunk_count: 9,
        size_kb: 13.5,
      },
      {
        branch_name: 'main',
        last_modified: expect.any(String),
        file_count: 2,
        chunk_count: 6,
        size_kb: 9,
      },
    ]);
    expect(stats[1]).toMatchObject({
      project_id: 'acme/lib',
      chunk_count: 5,
      file_count: 1,
      percentage_of_org: 25,
      size_kb: 7.5,
    });
  });

  test('returns an empty list for an organization without manifest rows', async () => {
    const caller = await createSessionCallerForUser(owner.id);
    await expect(
      caller.codeIndexing.getOrganizationStats({ organizationId: emptyOrganization.id })
    ).resolves.toEqual([]);
  });

  test('handles zero total chunks without a division error', async () => {
    const caller = await createSessionCallerForUser(owner.id);
    const stats = await caller.codeIndexing.getOrganizationStats({
      organizationId: zeroOrganization.id,
    });
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      project_id: 'zero/app',
      chunk_count: 0,
      file_count: 1,
      percentage_of_org: 0,
      size_kb: 0,
    });
  });
});

describe('codeIndexing getProjectFiles aggregation', () => {
  let owner: User;
  let organization: Organization;
  let otherOrganization: Organization;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    owner = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-files-owner-${suffix}@example.com`,
    });
    organization = await createTestOrganization(`Code Index Files ${suffix}`, owner.id, 0);
    otherOrganization = await createTestOrganization(
      `Code Index Files Other ${suffix}`,
      owner.id,
      0
    );

    await db.insert(code_indexing_manifest).values([
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/shared.ts',
        chunk_count: 2,
        total_lines: 10,
        total_ai_lines: 5,
        created_at: OLD,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'dev',
        file_hash: randomUUID(),
        file_path: 'src/shared.ts',
        chunk_count: 6,
        total_lines: 14,
        total_ai_lines: 7,
        created_at: RECENT,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/a.ts',
        chunk_count: 4,
        total_lines: 100,
        total_ai_lines: 80,
        created_at: OLD,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'dev',
        file_hash: randomUUID(),
        file_path: 'src/b.ts',
        chunk_count: 3,
        total_lines: 50,
        total_ai_lines: 25,
        created_at: RECENT,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/c.ts',
        chunk_count: 1,
        total_lines: 20,
        total_ai_lines: 10,
        created_at: OLD,
      },
      {
        organization_id: organization.id,
        kilo_user_id: null,
        project_id: 'acme/lib',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/x.ts',
        chunk_count: 100,
        total_lines: 200,
        total_ai_lines: 200,
        created_at: RECENT,
      },
      {
        organization_id: otherOrganization.id,
        kilo_user_id: null,
        project_id: 'acme/app',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/other.ts',
        chunk_count: 100,
        total_lines: 500,
        total_ai_lines: 500,
        created_at: RECENT,
      },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(
        inArray(code_indexing_manifest.organization_id, [organization.id, otherOrganization.id])
      );
  });

  test('computes totals and the first page from a single manifest scan', async () => {
    const caller = await createSessionCallerForUser(owner.id);
    const executeSpy = jest.spyOn(db, 'execute');
    let result: Awaited<ReturnType<typeof caller.codeIndexing.getProjectFiles>>;
    try {
      result = await caller.codeIndexing.getProjectFiles({
        organizationId: organization.id,
        projectId: 'acme/app',
        page: 1,
        pageSize: 2,
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const queryText = new PgDialect().sqlToQuery(
        executeSpy.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]
      ).sql;
      expect(queryText.match(/code_indexing_manifest/g) ?? []).toHaveLength(1);
      expect(queryText).toContain('MATERIALIZED');
      expect(queryText).toContain('DISTINCT ON (file_path)');
    } finally {
      executeSpy.mockRestore();
    }

    expect(result).toMatchObject({
      total: 4,
      page: 1,
      pageSize: 2,
      totalPages: 2,
      totalLines: 184,
      totalAILines: 122,
    });
    expect(result.percentageOfAILines).toBeCloseTo((122 / 184) * 100);
    expect(result.files).toEqual([
      {
        file_path: 'src/shared.ts',
        chunk_count: 8,
        size_kb: 12,
        branches: ['dev', 'main'],
        total_lines: 14,
        total_ai_lines: 7,
        percentage_of_ai_lines: 50,
      },
      {
        file_path: 'src/a.ts',
        chunk_count: 4,
        size_kb: 6,
        branches: ['main'],
        total_lines: 100,
        total_ai_lines: 80,
        percentage_of_ai_lines: 80,
      },
    ]);
  });

  test('keeps pagination, totals, and filters consistent', async () => {
    const caller = await createSessionCallerForUser(owner.id);

    const secondPage = await caller.codeIndexing.getProjectFiles({
      organizationId: organization.id,
      projectId: 'acme/app',
      page: 2,
      pageSize: 2,
    });
    expect(secondPage.total).toBe(4);
    expect(secondPage.totalPages).toBe(2);
    expect(secondPage.files.map(file => file.file_path)).toEqual(['src/b.ts', 'src/c.ts']);
    expect(secondPage.files[0]).toMatchObject({
      chunk_count: 3,
      size_kb: 4.5,
      branches: ['dev'],
      total_lines: 50,
      total_ai_lines: 25,
      percentage_of_ai_lines: 50,
    });

    const outOfRange = await caller.codeIndexing.getProjectFiles({
      organizationId: organization.id,
      projectId: 'acme/app',
      page: 3,
      pageSize: 2,
    });
    expect(outOfRange).toMatchObject({
      files: [],
      total: 4,
      page: 3,
      pageSize: 2,
      totalPages: 2,
      totalLines: 184,
      totalAILines: 122,
    });
    expect(outOfRange.percentageOfAILines).toBeCloseTo((122 / 184) * 100);

    const devBranch = await caller.codeIndexing.getProjectFiles({
      organizationId: organization.id,
      projectId: 'acme/app',
      gitBranch: 'dev',
      page: 1,
      pageSize: 20,
    });
    expect(devBranch).toMatchObject({
      total: 2,
      totalLines: 64,
      totalAILines: 32,
    });
    expect(devBranch.files.map(file => file.file_path)).toEqual(['src/shared.ts', 'src/b.ts']);
    expect(devBranch.files[0]).toMatchObject({
      chunk_count: 6,
      branches: ['dev'],
      total_lines: 14,
      total_ai_lines: 7,
    });

    const searched = await caller.codeIndexing.getProjectFiles({
      organizationId: organization.id,
      projectId: 'acme/app',
      fileSearch: 'shared',
      page: 1,
      pageSize: 20,
    });
    expect(searched).toMatchObject({
      total: 1,
      totalPages: 1,
      totalLines: 14,
      totalAILines: 7,
    });
    expect(searched.files).toHaveLength(1);
    expect(searched.files[0]).toMatchObject({
      file_path: 'src/shared.ts',
      chunk_count: 8,
      branches: ['dev', 'main'],
    });
  });

  test('returns zero totals and an empty file list for a project without rows', async () => {
    const caller = await createSessionCallerForUser(owner.id);
    const result = await caller.codeIndexing.getProjectFiles({
      organizationId: organization.id,
      projectId: 'acme/missing',
    });
    expect(result).toEqual({
      files: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      totalLines: 0,
      totalAILines: 0,
      percentageOfAILines: 0,
    });
  });
});
