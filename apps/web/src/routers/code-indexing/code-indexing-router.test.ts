import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { inspect } from 'node:util';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  code_indexing_manifest,
  kilocode_users,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { Organization, User } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  setAdminAccessSinkForTest,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import { createCallerForUser, createSessionCallerForUser } from '@/routers/test-utils';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  ALLOWED_ADMIN_ADDRESS,
  OFF_NETWORK_ADDRESS,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';

/** The one account the configured list enables; see the config mock below. */
const ALLOWLISTED_USER_ID = '0b6f5c1e-7d1a-4c55-9a43-2f1b2b6d9e01';

jest.mock('@sentry/nextjs', () => {
  const captureException = jest.fn();
  return {
    ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
    captureException,
    trpcMiddleware:
      () =>
      async ({ next }: { next: () => Promise<{ ok: boolean; error?: Error }> }) => {
        const result = await next();
        if (!result.ok) captureException(result.error);
        return result;
      },
  };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  CODE_INDEXING_ENABLED_USER_IDS: '0b6f5c1e-7d1a-4c55-9a43-2f1b2b6d9e01',
  QDRANT_HOST: 'qdrant.invalid',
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

describe('codeIndexing.deleteBeforeDate authorization', () => {
  let owner: User;
  let member: User;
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
    admin = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-admin-${suffix}@example.com`,
      is_admin: true,
    });

    organization = await createTestOrganization(`Code Index Org ${suffix}`, owner.id, 0);
    otherOrganization = await createTestOrganization(`Code Index Other ${suffix}`, owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');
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
      .where(inArray(admin_action_audit_logs.actor_id, [owner.id, member.id, admin.id]));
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

  test.each(['empty', 'rejected'] as const)(
    'does not fetch telemetry when the selected Qdrant key read is %s',
    async failure => {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, {
          headers: ALLOWED_ADMIN_ADDRESS,
        });
        const name = 'QDRANT_API_KEY';
        const previousReader = globalThis.__kilocodeServerSecretRead;
        const read = jest.fn(async (_name: string, _fallback: string) => {
          if (failure === 'rejected') throw new Error('synthetic-private-reader-error');
          return '';
        });
        const fetchSpy = jest
          .spyOn(globalThis, 'fetch')
          .mockRejectedValue(new Error('unexpected fetch'));
        installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
        try {
          await expect(caller.codeIndexing.admin.getClusterStatus()).rejects.toThrow(
            'Qdrant platform credential is unavailable'
          );
          expect(read).toHaveBeenCalledWith(name, '');
          expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
          globalThis.__kilocodeServerSecretRead = previousReader;
          fetchSpy.mockRestore();
        }
      });
    }
  );

  test.each(['malformed header', 'transport rejection'] as const)(
    'redacts selected Qdrant credentials on %s',
    async failure => {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, {
          headers: ALLOWED_ADMIN_ADDRESS,
        });
        const name = 'QDRANT_API_KEY';
        const marker = 'synthetic-qdrant-header-marker';
        const malformed = failure === 'malformed header';
        const previousReader = globalThis.__kilocodeServerSecretRead;
        const read = jest.fn(async (_name: string, _fallback: string) =>
          malformed ? `prefix\n${marker}` : marker
        );
        const fetchSpy = jest
          .spyOn(globalThis, 'fetch')
          .mockRejectedValue(new TypeError(marker, { cause: new Error(marker) }));
        const capture = jest.mocked(captureException);
        capture.mockClear();
        installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
        try {
          const error = await caller.codeIndexing.admin.getClusterStatus().catch((e: unknown) => e);
          expect(error).toMatchObject({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Qdrant telemetry request failed',
          });
          expect(inspect(error)).not.toContain(marker);
          expect(capture).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Qdrant telemetry request failed' })
          );
          expect(inspect(capture.mock.calls)).not.toContain(marker);
          expect(read).toHaveBeenCalledWith(name, '');
          expect(fetchSpy).toHaveBeenCalledTimes(malformed ? 0 : 1);
        } finally {
          globalThis.__kilocodeServerSecretRead = previousReader;
          fetchSpy.mockRestore();
        }
      });
    }
  );

  test('uses the runtime legacy Qdrant key and reports only the upstream status code', async () => {
    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForUser(admin.id, { headers: ALLOWED_ADMIN_ADDRESS });
      const name = 'QDRANT_API_KEY';
      const key = 'synthetic-legacy-qdrant-key';
      const previousEnv = process.env[name];
      process.env[name] = key;
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(null, { status: 401, statusText: 'synthetic-private-provider-text' })
        );
      try {
        await expect(caller.codeIndexing.admin.getClusterStatus()).rejects.toThrow(
          /^Failed to fetch telemetry: 401$/
        );
        expect(fetchSpy).toHaveBeenCalledWith('https://qdrant.invalid/telemetry?details_level=1', {
          method: 'GET',
          headers: { 'api-key': key },
        });
      } finally {
        if (previousEnv === undefined) delete process.env[name];
        else process.env[name] = previousEnv;
        fetchSpy.mockRestore();
      }
    });
  });

  test.each([
    ['invalid JSON', () => new Response('synthetic-qdrant-provider-detail')],
    [
      'invalid telemetry fields',
      () =>
        Response.json({ result: { memory: { active_bytes: 'synthetic-qdrant-provider-detail' } } }),
    ],
  ] as const)(
    'redacts an HTTP 200 telemetry response with %s in tRPC and Sentry',
    async (_name, response) => {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, {
          headers: ALLOWED_ADMIN_ADDRESS,
        });
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response());
        const capture = jest.mocked(captureException);
        capture.mockClear();
        try {
          const error = await caller.codeIndexing.admin.getClusterStatus().catch((e: unknown) => e);
          const diagnostic = {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Qdrant telemetry returned an invalid response',
          };
          expect(error).toMatchObject(diagnostic);
          expect(capture).toHaveBeenCalledWith(expect.objectContaining(diagnostic));
          expect(inspect([error, capture.mock.calls], { depth: null })).not.toContain(
            'synthetic-qdrant-provider-detail'
          );
          expect(fetchSpy).toHaveBeenCalledTimes(1);
        } finally {
          fetchSpy.mockRestore();
        }
      });
    }
  );

  test('preserves normalized Qdrant telemetry and missing-field defaults', async () => {
    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForUser(admin.id, { headers: ALLOWED_ADMIN_ADDRESS });
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({
          status: 'ok',
          result: {
            memory: { active_bytes: 100 },
            app: { version: '1.10.0', system: { cores: 4 } },
            collections: { collections: [{ vectors: 2, optimizers_status: 'ok' }] },
          },
        })
      );
      try {
        await expect(caller.codeIndexing.admin.getClusterStatus()).resolves.toMatchObject({
          memoryActiveBytes: 100,
          memoryAllocatedBytes: 0,
          cpuCores: 4,
          distribution: 'unknown',
          qdrantVersion: '1.10.0',
          mainCollectionPoints: 2,
          mainCollectionOptimizersStatus: 'ok',
        });
      } finally {
        fetchSpy.mockRestore();
      }
    });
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

  test('lets a Kilo administrator purge an organization index without a membership', async () => {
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
      ).resolves.toEqual({ success: true });
    });

    expect(await manifestFiles(organization.id)).toEqual([]);

    const rows = await auditRows(admin.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'code_index.delete_before_date',
      outcome: 'success',
      target_type: 'organization',
      target_id: organization.id,
      metadata: { beforeDate: CUTOFF.toISOString() },
    });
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
        filePaths: ['src/old.ts'],
      })
    ).resolves.toEqual({ success: true, deletedFiles: 1 });

    expect(await manifestFiles(organization.id)).toEqual([]);
    expect(await auditRows(member.id)).toHaveLength(0);
  });

  test('records a staff-elevated per-file delete and nothing for a member', async () => {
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
      ).resolves.toEqual({ success: true, deletedFiles: 1 });
    });

    const rows = await auditRows(admin.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'code_index.delete',
      outcome: 'success',
      target_type: 'organization',
      target_id: organization.id,
      metadata: { projectId: 'acme/app', gitBranch: 'main' },
    });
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

  test('refuses a staff bearer caller with the typed browser-session refusal', async () => {
    const caller = await createCallerForUser(admin.id);

    await expect(
      caller.codeIndexing.getOrganizationStats({ overrideUser: organization.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED', actionClass: 'support_read' }),
    });
  });

  test('refuses an off-network staff session before any override lookup or record', async () => {
    const events: AdminAccessEvent[] = [];
    setAdminAccessSinkForTest(event => events.push(event));
    try {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, { headers: OFF_NETWORK_ADDRESS });
        const refusal = { code: 'FORBIDDEN', message: expect.stringContaining('Cloudflare WARP') };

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

  test('reads the named index for an admitted staff session and records its target', async () => {
    const events: AdminAccessEvent[] = [];
    setAdminAccessSinkForTest(event => events.push(event));
    try {
      await withEnforcedAdminNetwork(async () => {
        const caller = await createSessionCallerForUser(admin.id, {
          headers: ALLOWED_ADMIN_ADDRESS,
        });

        const organizationStats = await caller.codeIndexing.getOrganizationStats({
          overrideUser: organization.id,
        });
        expect(organizationStats.map(project => project.project_id)).toEqual(['acme/app']);

        const userStats = await caller.codeIndexing.getOrganizationStats({
          overrideUser: member.google_user_email,
        });
        expect(userStats.map(project => project.project_id)).toEqual(['me/local']);

        // A UUID names the index namespace as given, as before.
        const files = await caller.codeIndexing.getProjectFiles({
          overrideUser: member.id,
          projectId: 'me/local',
        });
        expect(files.files.map(file => file.file_path)).toEqual(['src/personal.ts']);

        await expect(
          caller.codeIndexing.getOrganizationStats({ overrideUser: 'nobody@example.com' })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      });
    } finally {
      setAdminAccessSinkForTest(null);
    }
    expect(
      events.flatMap(event =>
        event.kind === 'kilo_admin_elevation' ? [[event.reason, event.target]] : []
      )
    ).toEqual([
      ['code_index_user_override', `organization:${organization.id}`],
      ['code_index_user_override', `user:${member.id}`],
      ['code_index_user_override', `user:${member.id}`],
    ]);
  });
});
