import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createUtsBearerCallerForRouter,
} from '@/routers/router-test-caller';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  app_reported_messages,
  cliSessions,
  cli_sessions_v2,
  cloud_agent_code_reviews,
  sharedCliSessions,
  organizations,
  organization_memberships,
  organization_sso_domains,
} from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { CliSessionSharedState } from '@/types/cli-session-shared-state';
import {
  BLOB_TYPES,
  CLI_SESSION_FORK_MAX_PER_OWNER,
  CLI_SESSION_SHARE_MAX_PER_OWNER,
  resetOwnerCopyTurnsForTests,
} from '@/lib/cli-sessions/session-copies';
import {
  copyBlobs,
  deleteBlobs,
  deleteBlobsBatch,
  generateSignedUrls,
  getBlobKey,
} from '@/lib/r2/cli-sessions';
import { eq, and, inArray, sql } from 'drizzle-orm';
import type { User, Organization } from '@kilocode/db/schema';
import {
  cliSessionsRouter,
  formatPgTimestampToUtcIso,
  isValidGitUrl,
  sanitizeForPostgres,
  sanitizeGitUrl,
} from './cli-sessions-router';
import { verifyOrgOwnsSessionV2ByCloudAgentId } from '@/lib/cloud-agent/session-ownership';
import type * as SessionOwnershipModule from '@/lib/cloud-agent/session-ownership';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import type * as OrganizationUtilsModule from '@kilocode/web-shared/routers/organizations/utils';

const testRouter = createTRPCRouter({ cliSessions: cliSessionsRouter });

const signedSessionBlobUrls = {
  api_conversation_history_blob_url: 'https://signed-url.example.com/api_conversation_history',
  task_metadata_blob_url: 'https://signed-url.example.com/task_metadata',
  ui_messages_blob_url: 'https://signed-url.example.com/ui_messages',
  git_state_blob_url: 'https://signed-url.example.com/git_state',
};

const copiedSessionBlobUrls = {
  api_conversation_history_blob_url: 'sessions/new-id/api_conversation_history.json',
  task_metadata_blob_url: 'sessions/new-id/task_metadata.json',
  ui_messages_blob_url: 'sessions/new-id/ui_messages.json',
  git_state_blob_url: 'sessions/new-id/git_state.json',
};

jest.mock('@/lib/r2/cli-sessions', () => {
  const actual: Record<string, unknown> = jest.requireActual('@/lib/r2/cli-sessions');
  return {
    ...actual,
    generateSignedUrls: jest.fn(),
    deleteBlobs: jest.fn(),
    deleteBlobsBatch: jest.fn(),
    copyBlobs: jest.fn(),
  };
});

jest.mock('@/lib/cloud-agent/session-ownership', () => {
  const actual = jest.requireActual<typeof SessionOwnershipModule>(
    '@/lib/cloud-agent/session-ownership'
  );
  return {
    ...actual,
    verifyOrgOwnsSessionV2ByCloudAgentId: jest.fn(actual.verifyOrgOwnsSessionV2ByCloudAgentId),
  };
});

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof OrganizationUtilsModule>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: jest.fn(actual.ensureOrganizationAccess),
  };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    SESSION_INGEST_WORKER_URL: 'https://test-ingest.example.com',
  };
});

let regularUser: User;
let otherUser: User;
let testOrganization: Organization;

/**
 * Copy locks the shared-session path holds right now, read from PostgreSQL so a
 * test can observe them while a copy is in flight.
 */
async function heldOwnerCopyLocks(): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS held
    FROM pg_locks
    WHERE locktype = 'advisory'
      AND granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid = (hashtext('cli_session_copy')::bigint & 4294967295)::oid
  `);

  return Number(result.rows[0]?.held ?? 0);
}

function expectedSharedCopyKeys(...copyIds: string[]): string[] {
  return copyIds.flatMap(copyId =>
    BLOB_TYPES.map(filename => getBlobKey(copyId, 'shared-sessions', filename))
  );
}

jest.setTimeout(30_000);

describe('cli-sessions-router', () => {
  beforeAll(async () => {
    regularUser = await insertTestUser({
      google_user_email: 'cli-sessions-user@example.com',
      google_user_name: 'CLI Sessions User',
      is_admin: false,
    });

    otherUser = await insertTestUser({
      google_user_email: 'cli-sessions-other@example.com',
      google_user_name: 'CLI Sessions Other User',
      is_admin: false,
    });

    const [org] = await db
      .insert(organizations)
      .values({
        name: 'CLI Sessions Test Org',
        created_by_kilo_user_id: regularUser.id,
      })
      .returning();
    testOrganization = org;
  });

  beforeEach(() => {
    jest.mocked(generateSignedUrls).mockResolvedValue(signedSessionBlobUrls);
    jest.mocked(copyBlobs).mockResolvedValue(copiedSessionBlobUrls);
    jest.mocked(deleteBlobs).mockResolvedValue(undefined);
    jest.mocked(deleteBlobsBatch).mockResolvedValue(undefined);
  });

  // A copy that a test abandons keeps its in-process turn and its queued mock
  // implementations. Reset both so one slow or failing test cannot queue every
  // later copy for the same account behind it.
  afterEach(() => {
    resetOwnerCopyTurnsForTests();
    jest.mocked(generateSignedUrls).mockReset();
    jest.mocked(copyBlobs).mockReset();
    jest.mocked(deleteBlobs).mockReset();
    jest.mocked(deleteBlobsBatch).mockReset();
  });

  describe('unfiltered list and search tenants', () => {
    it('leaves out an organization whose SSO policy refuses the credential', async () => {
      const user = await insertTestUser();
      const [openOrganization, ssoOrganization] = await db
        .insert(organizations)
        .values([
          { name: 'CLI Open Org', created_by_kilo_user_id: user.id },
          {
            name: 'CLI SSO Org',
            created_by_kilo_user_id: user.id,
            external_org_id: `workos_${crypto.randomUUID()}`,
          },
        ])
        .returning();
      if (!openOrganization || !ssoOrganization) throw new Error('Expected both organizations');
      await db.insert(organization_memberships).values(
        [openOrganization, ssoOrganization].map(organization => ({
          organization_id: organization.id,
          kilo_user_id: user.id,
          role: 'member' as const,
        }))
      );
      await db.insert(organization_sso_domains).values({
        organization_id: ssoOrganization.id,
        domain: `${crypto.randomUUID()}.cli-sessions.example.com`,
      });
      await db.insert(cliSessions).values(
        [null, openOrganization.id, ssoOrganization.id].map(organizationId => ({
          kilo_user_id: user.id,
          organization_id: organizationId,
          title: 'Tenant scoped',
        }))
      );

      const caller = await createCallerForRouter(testRouter, user.id);
      const listed = await caller.cliSessions.list({});
      const searched = await caller.cliSessions.search({ search_string: 'Tenant' });

      expect(listed.cliSessions).toHaveLength(2);
      expect(searched.total).toBe(2);
      await db.delete(cliSessions).where(eq(cliSessions.organization_id, ssoOrganization.id));
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
    });

    it('limits personal UTS grants to personal sessions and refuses organization scopes', async () => {
      const user = await insertTestUser();
      const [organization] = await db
        .insert(organizations)
        .values({ name: `CLI UTS Org ${crypto.randomUUID()}`, created_by_kilo_user_id: user.id })
        .returning();
      if (!organization) throw new Error('Expected organization');
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        role: 'member',
      });
      const [personal, organizationSession] = await db
        .insert(cliSessions)
        .values([
          { kilo_user_id: user.id, title: 'Personal UTS scope' },
          {
            kilo_user_id: user.id,
            organization_id: organization.id,
            title: 'Personal UTS scope org',
          },
        ])
        .returning({ session_id: cliSessions.session_id });
      if (!personal || !organizationSession) throw new Error('Expected sessions');
      const caller = await createUtsBearerCallerForRouter(testRouter, user.id);
      try {
        const listed = await caller.cliSessions.list({});
        expect(listed.cliSessions.map(session => session.session_id)).toEqual([
          personal.session_id,
        ]);
        const searched = await caller.cliSessions.search({ search_string: 'Personal UTS scope' });
        expect(searched.results.map(session => session.session_id)).toEqual([personal.session_id]);
        await expect(
          caller.cliSessions.list({ organizationId: organization.id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          caller.cliSessions.get({ session_id: organizationSession.session_id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          caller.cliSessions.get({ session_id: personal.session_id })
        ).resolves.toMatchObject({ session_id: personal.session_id });
      } finally {
        await db
          .delete(cliSessions)
          .where(
            inArray(cliSessions.session_id, [personal.session_id, organizationSession.session_id])
          );
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, organization.id));
        await db.delete(organizations).where(eq(organizations.id, organization.id));
      }
    });

    it('enforces the live SSO policy for a mobile personal UTS grant naming an organization', async () => {
      const user = await insertTestUser();
      const [ssoOrganization] = await db
        .insert(organizations)
        .values({
          name: `CLI Mobile UTS SSO Org ${crypto.randomUUID()}`,
          created_by_kilo_user_id: user.id,
          external_org_id: `workos_${crypto.randomUUID()}`,
        })
        .returning();
      if (!ssoOrganization) throw new Error('Expected SSO organization');
      await db.insert(organization_memberships).values({
        organization_id: ssoOrganization.id,
        kilo_user_id: user.id,
        role: 'member',
      });
      await db.insert(organization_sso_domains).values({
        organization_id: ssoOrganization.id,
        domain: `${crypto.randomUUID()}.mobile-uts-sso.example.com`,
      });
      const [organizationSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: user.id,
          organization_id: ssoOrganization.id,
          title: 'Mobile UTS SSO session',
        })
        .returning({ session_id: cliSessions.session_id });
      if (!organizationSession) throw new Error('Expected session');
      const caller = await createUtsBearerCallerForRouter(testRouter, user.id, {
        userBearerClientId: 'kilo-mobile',
      });
      try {
        const listed = await caller.cliSessions.list({});
        expect(listed.cliSessions).toEqual([]);
        await expect(
          caller.cliSessions.list({ organizationId: ssoOrganization.id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          caller.cliSessions.search({
            search_string: 'Mobile UTS SSO session',
            organizationId: ssoOrganization.id,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          caller.cliSessions.get({ session_id: organizationSession.session_id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        await db
          .delete(cliSessions)
          .where(eq(cliSessions.session_id, organizationSession.session_id));
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, ssoOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, ssoOrganization.id));
      }
    });

    it('refuses an unbounded search string', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessions.search({ search_string: 'x'.repeat(257) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('list procedure', () => {
    let _testSessionIds: string[];

    beforeAll(async () => {
      const sessions = await Promise.all([
        db
          .insert(cliSessions)
          .values({
            kilo_user_id: regularUser.id,
            title: 'Test Session 1',
            created_on_platform: 'vscode',
          })
          .returning({ session_id: cliSessions.session_id }),
        db
          .insert(cliSessions)
          .values({
            kilo_user_id: regularUser.id,
            title: 'Test Session 2',
            created_on_platform: 'cli',
          })
          .returning({ session_id: cliSessions.session_id }),
        db
          .insert(cliSessions)
          .values({
            kilo_user_id: regularUser.id,
            title: 'Test Session 3',
            created_on_platform: 'vscode',
          })
          .returning({ session_id: cliSessions.session_id }),
      ]);

      _testSessionIds = sessions.map(s => s[0].session_id);
    });

    afterAll(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, regularUser.id));
    });

    it('should list all sessions for user without cursor', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.list({});

      expect(result.cliSessions).toHaveLength(3);
      expect(result.cliSessions[0]).toMatchObject({
        session_id: expect.any(String),
        title: expect.any(String),
        created_at: expect.any(String),
        updated_at: expect.any(String),
        version: expect.any(Number),
      });
      expect(result.cliSessions[0]).toHaveProperty('organization_id');
      expect(result.cliSessions[0]).toHaveProperty('last_mode');
      expect(result.cliSessions[0]).toHaveProperty('last_model');
      expect(result.nextCursor).toBeNull();
    });

    it('should include version field in list response', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.list({});

      result.cliSessions.forEach(session => {
        expect(session).toHaveProperty('version');
        expect(typeof session.version).toBe('number');
      });
    });

    it('should include git_url in list response when set', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Create a session with git_url
      const sessionWithGitUrl = await caller.cliSessions.createV2({
        title: 'Session with Git URL',
        git_url: 'https://github.com/test/repo',
        created_on_platform: 'vscode',
      });

      const result = await caller.cliSessions.list({});

      const sessionInList = result.cliSessions.find(
        s => s.session_id === sessionWithGitUrl.session_id
      );
      expect(sessionInList).toBeDefined();
      expect(sessionInList!.git_url).toBe('https://github.com/test/repo');

      // Clean up
      await db.delete(cliSessions).where(eq(cliSessions.session_id, sessionWithGitUrl.session_id));
    });

    it('should return null git_url in list response when not set', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // The sessions created in beforeAll don't have git_url set
      const result = await caller.cliSessions.list({});

      // All sessions from beforeAll should have null git_url
      const sessionsWithoutGitUrl = result.cliSessions.filter(s =>
        s.title.startsWith('Test Session')
      );
      expect(sessionsWithoutGitUrl.length).toBeGreaterThan(0);
      sessionsWithoutGitUrl.forEach(session => {
        expect(session.git_url).toBeNull();
      });
    });

    it('should paginate sessions with cursor', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const firstPage = await caller.cliSessions.list({ limit: 2 });
      expect(firstPage.cliSessions).toHaveLength(2);
      expect(firstPage.nextCursor).not.toBeNull();

      const secondPage = await caller.cliSessions.list({
        cursor: firstPage.nextCursor!,
        limit: 2,
      });
      expect(secondPage.cliSessions).toHaveLength(1);
      expect(secondPage.nextCursor).toBeNull();

      const seenIds = [...firstPage.cliSessions, ...secondPage.cliSessions].map(s => s.session_id);
      expect(new Set(seenIds).size).toBe(3);
    });

    it('should paginate without skipping rows that share an identical timestamp or millisecond', async () => {
      const tiedUser = await insertTestUser({
        google_user_email: 'cli-sessions-tied-cursor@example.com',
        google_user_name: 'CLI Sessions Tied Cursor User',
        is_admin: false,
      });
      const caller = await createCallerForRouter(testRouter, tiedUser.id);

      const tiedExact = '2026-06-01T12:00:00.123456Z';
      const subMsEarlier = '2026-06-01T12:00:00.123100Z';
      try {
        const inserted = await db
          .insert(cliSessions)
          .values([
            {
              kilo_user_id: tiedUser.id,
              title: 'Tied A',
              created_on_platform: 'cli',
              created_at: tiedExact,
              updated_at: tiedExact,
            },
            {
              kilo_user_id: tiedUser.id,
              title: 'Tied B',
              created_on_platform: 'cli',
              created_at: tiedExact,
              updated_at: tiedExact,
            },
            {
              kilo_user_id: tiedUser.id,
              title: 'Same-ms Earlier',
              created_on_platform: 'cli',
              created_at: subMsEarlier,
              updated_at: subMsEarlier,
            },
          ])
          .returning({ session_id: cliSessions.session_id });

        const collected: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 4; page += 1) {
          const response = await caller.cliSessions.list({ limit: 1, cursor });
          collected.push(...response.cliSessions.map(s => s.session_id));
          if (!response.nextCursor) break;
          cursor = response.nextCursor;
        }

        expect(collected).toHaveLength(3);
        expect(new Set(collected)).toEqual(new Set(inserted.map(row => row.session_id)));

        // Uppercase UUIDs in composite cursors are accepted identically across tRPC and MCP.
        const firstComposite = await caller.cliSessions.list({ limit: 1 });
        expect(firstComposite.nextCursor).not.toBeNull();
        const [firstTs, firstId] = firstComposite.nextCursor!.split('|');
        const upperCursorPage = await caller.cliSessions.list({
          cursor: `${firstTs}|${firstId.toUpperCase()}`,
          limit: 2,
        });
        expect(upperCursorPage.cliSessions).toHaveLength(2);

        // Legacy ISO datetime cursors remain accepted for backwards compatibility.
        const legacyPage = await caller.cliSessions.list({
          cursor: tiedExact,
          limit: 10,
        });
        expect(legacyPage.cliSessions.map(s => s.title)).toEqual(['Same-ms Earlier']);
      } finally {
        await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, tiedUser.id));
      }
    });

    it('should paginate by created_at independently of updated_at', async () => {
      const createdOrderUser = await insertTestUser({
        google_user_email: 'cli-sessions-created-order@example.com',
        google_user_name: 'CLI Sessions Created Order User',
        is_admin: false,
      });
      const caller = await createCallerForRouter(testRouter, createdOrderUser.id);

      try {
        await db.insert(cliSessions).values([
          {
            kilo_user_id: createdOrderUser.id,
            title: 'Created Earlier Updated Later',
            created_on_platform: 'cli',
            created_at: '2026-06-01T10:00:00.123456Z',
            updated_at: '2026-06-01T12:00:00.000000Z',
          },
          {
            kilo_user_id: createdOrderUser.id,
            title: 'Created Later Updated Earlier',
            created_on_platform: 'cli',
            created_at: '2026-06-01T11:00:00.123456Z',
            updated_at: '2026-06-01T09:00:00.000000Z',
          },
        ]);

        const page1 = await caller.cliSessions.list({ orderBy: 'created_at', limit: 1 });
        expect(page1.cliSessions.map(s => s.title)).toEqual(['Created Later Updated Earlier']);
        expect(page1.nextCursor).not.toBeNull();

        const page2 = await caller.cliSessions.list({
          orderBy: 'created_at',
          cursor: page1.nextCursor!,
          limit: 1,
        });
        expect(page2.cliSessions.map(s => s.title)).toEqual(['Created Earlier Updated Later']);
        expect(page2.nextCursor).toBeNull();
      } finally {
        await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, createdOrderUser.id));
      }
    });

    it('should normalize non-UTC PostgreSQL timestamps without losing microseconds', () => {
      expect(formatPgTimestampToUtcIso('2026-06-01 14:00:00.123456+02')).toBe(
        '2026-06-01T12:00:00.123456Z'
      );
      expect(formatPgTimestampToUtcIso('2026-06-01 06:30:00.000450-05:30')).toBe(
        '2026-06-01T12:00:00.00045Z'
      );
      expect(formatPgTimestampToUtcIso('2026-06-01 12:00:00+00')).toBe('2026-06-01T12:00:00Z');
    });

    it('should reject malformed and year-zero pagination cursors with BAD_REQUEST', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      for (const badCursor of [
        '0000-01-01T00:00:00Z',
        '0000-01-01T00:00:00Z|00000000-0000-4000-8000-000000000001',
        '2026-02-31T00:00:00Z|00000000-0000-4000-8000-000000000001',
        '2026-06-01T12:00:00Z|not-a-uuid',
        '2026-06-01T12:00:00Z|00000000-0000-9000-8000-000000000001',
      ]) {
        await expect(caller.cliSessions.list({ cursor: badCursor })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
      }
    });

    it('should respect custom limit', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.list({ limit: 1 });

      expect(result.cliSessions).toHaveLength(1);
      expect(result.nextCursor).not.toBeNull();
    });

    it('should not return sessions from other users', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      const result = await caller.cliSessions.list({});

      expect(result.cliSessions).toHaveLength(0);
      expect(result.nextCursor).toBeNull();
    });

    it('should validate limit boundaries', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessions.list({ limit: 0 })).rejects.toThrow();
      await expect(caller.cliSessions.list({ limit: 101 })).rejects.toThrow();
    });
  });

  describe('search procedure', () => {
    let searchSessionId: string;

    beforeAll(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Unique Search Title',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      searchSessionId = session.session_id;
    });

    afterAll(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, searchSessionId));
    });

    it('should search sessions by title', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.search({ search_string: 'Unique Search' });

      expect(result.results).toHaveLength(1);
      expect(result.results[0].title).toBe('Unique Search Title');
      expect(result.results[0]).toHaveProperty('version');
      expect(typeof result.results[0].version).toBe('number');
      expect(result.results[0]).toHaveProperty('organization_id');
      expect(result.results[0]).toHaveProperty('last_mode');
      expect(result.results[0]).toHaveProperty('last_model');
      expect(result.total).toBe(1);
    });

    it('should include version field in search results', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.search({ search_string: 'Unique Search' });

      result.results.forEach(session => {
        expect(session).toHaveProperty('version');
        expect(typeof session.version).toBe('number');
      });
    });

    it('should search sessions by session_id', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.search({
        search_string: searchSessionId.substring(0, 8),
      });

      expect(result.results.length).toBeGreaterThanOrEqual(1);
      expect(result.results.some(s => s.session_id === searchSessionId)).toBe(true);
    });

    it('should return empty results for non-matching search', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.search({
        search_string: 'NonExistentSessionTitle12345',
      });

      expect(result.results).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it('should respect limit and offset', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const firstPage = await caller.cliSessions.search({
        search_string: 'Test',
        limit: 2,
        offset: 0,
      });

      const secondPage = await caller.cliSessions.search({
        search_string: 'Test',
        limit: 2,
        offset: 2,
      });

      expect(firstPage.offset).toBe(0);
      expect(secondPage.offset).toBe(2);
    });

    it('should validate search input', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessions.search({ search_string: '' })).rejects.toThrow();
      await expect(
        caller.cliSessions.search({ search_string: 'test', limit: 0 })
      ).rejects.toThrow();
      await expect(
        caller.cliSessions.search({ search_string: 'test', limit: 51 })
      ).rejects.toThrow();
      await expect(
        caller.cliSessions.search({ search_string: 'test', offset: -1 })
      ).rejects.toThrow();
    });
  });

  describe('search pagination totals and work count', () => {
    const searchPrefix = 'Window Count Paging';
    const insertedIds: string[] = [];

    beforeAll(async () => {
      const inserted = await db
        .insert(cliSessions)
        .values(
          [0, 1, 2].map(index => ({
            kilo_user_id: regularUser.id,
            title: `${searchPrefix} ${index}`,
            created_on_platform: 'vscode',
          }))
        )
        .returning({ session_id: cliSessions.session_id });
      insertedIds.push(...inserted.map(row => row.session_id));
    });

    afterAll(async () => {
      if (insertedIds.length > 0) {
        await db.delete(cliSessions).where(inArray(cliSessions.session_id, insertedIds));
      }
    });

    it('reports the full total on a non-empty page and keeps only session fields', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.search({
        search_string: searchPrefix,
        limit: 1,
        offset: 1,
        organizationId: null,
      });

      expect(result.results).toHaveLength(1);
      expect(result.total).toBe(3);
      expect(result.limit).toBe(1);
      expect(result.offset).toBe(1);
      expect(Object.keys(result.results[0] ?? {}).sort()).toEqual(
        [
          'session_id',
          'title',
          'git_url',
          'cloud_agent_session_id',
          'created_on_platform',
          'created_at',
          'updated_at',
          'version',
          'organization_id',
          'last_mode',
          'last_model',
          'parent_session_id',
        ].sort()
      );
    });

    it('reports the true total for an offset beyond the last match', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.search({
        search_string: searchPrefix,
        limit: 5,
        offset: 10,
        organizationId: null,
      });

      expect(result.results).toHaveLength(0);
      expect(result.total).toBe(3);
      expect(result.limit).toBe(5);
      expect(result.offset).toBe(10);
    });

    it('uses one select for non-empty pages and a fallback count only past the end', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const selectSpy = jest.spyOn(db, 'select');
      try {
        await caller.cliSessions.search({
          search_string: searchPrefix,
          limit: 2,
          offset: 0,
          organizationId: null,
        });
        expect(selectSpy).toHaveBeenCalledTimes(1);

        selectSpy.mockClear();

        await caller.cliSessions.search({
          search_string: searchPrefix,
          limit: 2,
          offset: 10,
          organizationId: null,
        });
        expect(selectSpy).toHaveBeenCalledTimes(2);
      } finally {
        selectSpy.mockRestore();
      }
    });
  });

  describe('list and search filter parity', () => {
    let filterUser: User;
    let normalizedSessionId: string;
    let legacySessionId: string;
    let otherSessionId: string;
    let cliSessionId: string;

    beforeAll(async () => {
      filterUser = await insertTestUser();
      const rows = await db
        .insert(cliSessions)
        .values([
          {
            kilo_user_id: filterUser.id,
            title: 'Filter Parity Normalized',
            created_on_platform: 'vscode',
            git_url: 'https://github.com/kilo/filterparity',
          },
          {
            kilo_user_id: filterUser.id,
            title: 'Filter Parity Legacy',
            created_on_platform: 'custom-platform',
            git_url: 'git@github.com:Kilo/FilterLegacy.git',
          },
          {
            kilo_user_id: filterUser.id,
            title: 'Filter Parity Other',
            created_on_platform: 'unknown',
          },
          {
            kilo_user_id: filterUser.id,
            title: 'Filter Parity CLI',
            created_on_platform: 'cli',
          },
        ])
        .returning({ session_id: cliSessions.session_id, title: cliSessions.title });
      normalizedSessionId = rows.find(row => row.title === 'Filter Parity Normalized')!.session_id;
      legacySessionId = rows.find(row => row.title === 'Filter Parity Legacy')!.session_id;
      otherSessionId = rows.find(row => row.title === 'Filter Parity Other')!.session_id;
      cliSessionId = rows.find(row => row.title === 'Filter Parity CLI')!.session_id;
    });

    afterAll(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, filterUser.id));
    });

    it('normalizes git URL filters and keeps exact legacy matches on list and search', async () => {
      const caller = await createCallerForRouter(testRouter, filterUser.id);

      const listed = await caller.cliSessions.list({
        gitUrl: 'git@github.com:Kilo/FilterParity.git',
      });
      expect(listed.cliSessions.map(session => session.session_id)).toEqual([normalizedSessionId]);

      const searched = await caller.cliSessions.search({
        search_string: 'Filter Parity',
        gitUrl: 'git@github.com:Kilo/FilterParity.git',
      });
      expect(searched.results.map(session => session.session_id)).toEqual([normalizedSessionId]);

      const legacyListed = await caller.cliSessions.list({
        gitUrl: 'git@github.com:Kilo/FilterLegacy.git',
      });
      expect(legacyListed.cliSessions.map(session => session.session_id)).toEqual([
        legacySessionId,
      ]);
    });

    it('treats other combined with concrete platforms as their union', async () => {
      const caller = await createCallerForRouter(testRouter, filterUser.id);

      const listed = await caller.cliSessions.list({
        createdOnPlatform: ['other', 'vscode'],
      });
      expect(new Set(listed.cliSessions.map(session => session.session_id))).toEqual(
        new Set([normalizedSessionId, legacySessionId, otherSessionId])
      );

      const searched = await caller.cliSessions.search({
        search_string: 'Filter Parity',
        createdOnPlatform: ['other', 'vscode'],
      });
      expect(new Set(searched.results.map(session => session.session_id))).toEqual(
        new Set([normalizedSessionId, legacySessionId, otherSessionId])
      );
      expect(searched.results.map(session => session.session_id)).not.toContain(cliSessionId);
    });

    it('rejects empty platform filters and non-integer offsets', async () => {
      const caller = await createCallerForRouter(testRouter, filterUser.id);

      await expect(caller.cliSessions.list({ createdOnPlatform: '' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(
        caller.cliSessions.search({ search_string: 'Filter Parity', createdOnPlatform: '' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.cliSessions.search({ search_string: 'Filter Parity', offset: 1.5 })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('create procedure', () => {
    it('should create a new session with required fields', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        created_on_platform: 'vscode',
      });

      expect(result).toMatchObject({
        session_id: expect.any(String),
        title: '',
        created_at: expect.any(String),
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.version).toBe(0);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should create a session with a specific version', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session with Version',
        created_on_platform: 'vscode',
        version: 5,
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.version).toBe(5);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should default version to 0 when not provided', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session without Version',
        created_on_platform: 'vscode',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.version).toBe(0);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should create a session with optional title and git_url', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'My Project',
        git_url: 'https://github.com/user/repo',
        created_on_platform: 'cli',
      });

      expect(result.title).toBe('My Project');

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.git_url).toBe('https://github.com/user/repo');
      expect(session.created_on_platform).toBe('cli');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should create a session with last_mode', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session with Mode',
        created_on_platform: 'vscode',
        last_mode: 'code',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.last_mode).toBe('code');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should default last_mode to null when not provided', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session without Mode',
        created_on_platform: 'vscode',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.last_mode).toBeNull();

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should create a session with last_model', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session with Model',
        created_on_platform: 'vscode',
        last_model: 'anthropic/claude-sonnet-4',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.last_model).toBe('anthropic/claude-sonnet-4');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should default last_model to null when not provided', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session without Model',
        created_on_platform: 'vscode',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.last_model).toBeNull();

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should create a session with organization_id', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session with Org',
        created_on_platform: 'vscode',
        organization_id: testOrganization.id,
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.organization_id).toBe(testOrganization.id);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          )
        );
    });

    it('should default organization_id to null when not provided', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session without Org',
        created_on_platform: 'vscode',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.organization_id).toBeNull();

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should reject create and createV2 for a cloud agent session owned by another user', async () => {
      const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      await db.insert(cli_sessions_v2).values({
        session_id: `ses_${crypto.randomUUID()}`,
        kilo_user_id: otherUser.id,
        cloud_agent_session_id: cloudAgentSessionId,
      });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessions.create({
            created_on_platform: 'vscode',
            cloud_agent_session_id: cloudAgentSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          caller.cliSessions.createV2({
            created_on_platform: 'vscode',
            cloud_agent_session_id: cloudAgentSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId));
      }
    });

    it('should sanitize git_url by stripping credentials and query params', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Sanitized URL Test',
        git_url: 'https://user:password@github.com/user/repo?token=secret#readme',
        created_on_platform: 'cli',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.git_url).toBe('https://github.com/user/repo');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should accept SSH git URLs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'SSH URL Test',
        git_url: 'git@github.com:user/repo.git',
        created_on_platform: 'cli',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.git_url).toBe('git@github.com:user/repo.git');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should set git_url to null for invalid URLs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Invalid URL Test',
        git_url: 'not-a-valid-url',
        created_on_platform: 'cli',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.git_url).toBeNull();

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should validate created_on_platform length', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessions.createV2({ created_on_platform: '' })).rejects.toThrow();

      await expect(
        caller.cliSessions.createV2({ created_on_platform: 'a'.repeat(101) })
      ).rejects.toThrow();
    });

    it('should create a session with organization_id when user is a member', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: otherUser.id,
        role: 'member',
      });

      const caller = await createCallerForRouter(testRouter, otherUser.id);

      const result = await caller.cliSessions.createV2({
        title: 'Session with Org - Member',
        created_on_platform: 'vscode',
        organization_id: testOrganization.id,
      });

      expect(result.organization_id).toBe(testOrganization.id);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, otherUser.id)
          )
        );
    });

    it('should throw UNAUTHORIZED when creating session with organization_id user is not a member of', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.createV2({
          title: 'Session with Org - Not Member',
          created_on_platform: 'vscode',
          organization_id: testOrganization.id,
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should create a session with parent_session_id when parent has no organization', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Create parent session without organization
      const parentSession = await caller.cliSessions.createV2({
        title: 'Parent Session',
        created_on_platform: 'vscode',
      });

      // Create child session with parent_session_id
      const result = await caller.cliSessions.createV2({
        title: 'Child Session',
        created_on_platform: 'vscode',
        parent_session_id: parentSession.session_id,
      });

      expect(result.parent_session_id).toBe(parentSession.session_id);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
      await db.delete(cliSessions).where(eq(cliSessions.session_id, parentSession.session_id));
    });

    it('should create a session with parent_session_id when parent has organization and user is a member', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Create parent session with organization
      const parentSession = await caller.cliSessions.createV2({
        title: 'Parent Session with Org',
        created_on_platform: 'vscode',
        organization_id: testOrganization.id,
      });

      // Create child session with parent_session_id
      const result = await caller.cliSessions.createV2({
        title: 'Child Session',
        created_on_platform: 'vscode',
        parent_session_id: parentSession.session_id,
      });

      expect(result.parent_session_id).toBe(parentSession.session_id);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
      await db.delete(cliSessions).where(eq(cliSessions.session_id, parentSession.session_id));
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          )
        );
    });

    it('should throw NOT_FOUND when creating session with parent_session_id where parent belongs to another user', async () => {
      // First, create the parent session directly in the database with organization
      const [parentSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Parent Session with Org',
          created_on_platform: 'vscode',
          organization_id: testOrganization.id,
        })
        .returning();

      // Add regularUser as a member of the organization
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });

      // Try to create child session as otherUser who doesn't own the parent session
      // Even though the parent has an organization, the user can't access it because they don't own the parent
      const otherUserCaller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        otherUserCaller.cliSessions.createV2({
          title: 'Child Session',
          created_on_platform: 'vscode',
          parent_session_id: parentSession.session_id,
        })
      ).rejects.toThrow('Session not found');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, parentSession.session_id));
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          )
        );
    });

    it('should throw NOT_FOUND when creating session with non-existent parent_session_id', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentId = '550e8400-e29b-41d4-a716-446655440099';

      await expect(
        caller.cliSessions.createV2({
          title: 'Child Session',
          created_on_platform: 'vscode',
          parent_session_id: nonExistentId,
        })
      ).rejects.toThrow('Session not found');
    });

    it('should throw NOT_FOUND when creating session with parent_session_id belonging to another user', async () => {
      const regularUserCaller = await createCallerForRouter(testRouter, regularUser.id);

      // Create parent session as regularUser
      const parentSession = await regularUserCaller.cliSessions.createV2({
        title: 'Parent Session',
        created_on_platform: 'vscode',
      });

      // Try to create child session as otherUser
      const otherUserCaller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        otherUserCaller.cliSessions.createV2({
          title: 'Child Session',
          created_on_platform: 'vscode',
          parent_session_id: parentSession.session_id,
        })
      ).rejects.toThrow('Session not found');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, parentSession.session_id));
    });

    it('should sanitize null bytes from title to prevent PostgreSQL UTF-8 encoding errors', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // This title contains null bytes (0x00) which PostgreSQL rejects with:
      // "invalid byte sequence for encoding UTF8: 0x00"
      // Regression test for KILOCODE-WEB-5N2
      const titleWithNullBytes = 'Session with \x00 null \x00 bytes';

      const result = await caller.cliSessions.createV2({
        title: titleWithNullBytes,
        created_on_platform: 'vscode',
      });

      // The null bytes should be stripped
      expect(result.title).toBe('Session with  null  bytes');
      expect(result.title).not.toContain('\x00');

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(session.title).toBe('Session with  null  bytes');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });
  });

  describe('get procedure', () => {
    let getSessionId: string;

    beforeAll(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Get Test Session',
          created_on_platform: 'vscode',
          api_conversation_history_blob_url: 'sessions/test/api_conversation_history.json',
          task_metadata_blob_url: 'sessions/test/task_metadata.json',
        })
        .returning({ session_id: cliSessions.session_id });

      getSessionId = session.session_id;
    });

    afterAll(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, getSessionId));
    });

    it('should get session without blob URLs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.get({
        session_id: getSessionId,
        include_blob_urls: false,
      });

      expect(result).toMatchObject({
        session_id: getSessionId,
        title: 'Get Test Session',
        api_conversation_history_blob_url: 'sessions/test/api_conversation_history.json',
        task_metadata_blob_url: 'sessions/test/task_metadata.json',
      });
    });

    it('should get session with signed blob URLs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.get({
        session_id: getSessionId,
        include_blob_urls: true,
      });

      expect(result.api_conversation_history_blob_url).toContain('signed-url.example.com');
      expect(result.task_metadata_blob_url).toContain('signed-url.example.com');
    });

    it('should throw NOT_FOUND for non-existent session', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentId = '550e8400-e29b-41d4-a716-446655440000';

      await expect(caller.cliSessions.get({ session_id: nonExistentId })).rejects.toThrow(
        'Session not found'
      );
    });

    it('should throw NOT_FOUND when accessing other user session', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(caller.cliSessions.get({ session_id: getSessionId })).rejects.toThrow(
        'Session not found'
      );
    });

    it('should validate session_id format', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessions.get({ session_id: 'invalid-uuid' })).rejects.toThrow();
    });
  });

  describe('update procedure', () => {
    let updateSessionId: string;

    beforeEach(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Original Title',
          git_url: 'https://github.com/original/repo',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      updateSessionId = session.session_id;
    });

    afterEach(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, updateSessionId));
    });

    it('should update session title', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: 'Updated Title',
      });

      expect(result).toMatchObject({
        session_id: updateSessionId,
        title: 'Updated Title',
        updated_at: expect.any(String),
        version: expect.any(Number),
      });
    });

    it('should update session version', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        version: 10,
      });

      expect(result.version).toBe(10);

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.version).toBe(10);
    });

    it('should update title and version together', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: 'Updated with Version',
        version: 15,
      });

      expect(result.title).toBe('Updated with Version');
      expect(result.version).toBe(15);
    });

    it('should update session git_url', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await caller.cliSessions.update({
        session_id: updateSessionId,
        git_url: 'https://github.com/updated/repo',
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.git_url).toBe('https://github.com/updated/repo');
    });

    it('should update both title and git_url', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: 'Both Updated',
        git_url: 'https://github.com/both/updated',
      });

      expect(result.title).toBe('Both Updated');

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.git_url).toBe('https://github.com/both/updated');
    });

    it('should update session last_mode', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        last_mode: 'architect',
      });

      expect(result.last_mode).toBe('architect');

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.last_mode).toBe('architect');
    });

    it('should update title and last_mode together', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: 'Updated with Mode',
        last_mode: 'debug',
      });

      expect(result.title).toBe('Updated with Mode');
      expect(result.last_mode).toBe('debug');
    });

    it('should update session last_model', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        last_model: 'openai/gpt-4',
      });

      expect(result.last_model).toBe('openai/gpt-4');

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.last_model).toBe('openai/gpt-4');
    });

    it('should update title and last_model together', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: 'Updated with Model',
        last_model: 'google/gemini-2.0-flash-exp',
      });

      expect(result.title).toBe('Updated with Model');
      expect(result.last_model).toBe('google/gemini-2.0-flash-exp');
    });

    it('should update session organization_id', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        organization_id: testOrganization.id,
      });

      expect(result.organization_id).toBe(testOrganization.id);

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.organization_id).toBe(testOrganization.id);

      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          )
        );
    });

    it('should update title and organization_id together', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: 'Updated with Org',
        organization_id: testOrganization.id,
      });

      expect(result.title).toBe('Updated with Org');
      expect(result.organization_id).toBe(testOrganization.id);

      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          )
        );
    });

    it('should throw error when no update fields provided', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessions.update({ session_id: updateSessionId })).rejects.toThrow(
        'At least one updatable field must be provided'
      );
    });

    it('should throw NOT_FOUND when updating other user session', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.update({
          session_id: updateSessionId,
          title: 'Should Fail',
        })
      ).rejects.toThrow('Session not found');
    });

    it('should throw NOT_FOUND for non-existent session', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentId = '550e8400-e29b-41d4-a716-446655440001';

      await expect(
        caller.cliSessions.update({
          session_id: nonExistentId,
          title: 'Should Fail',
        })
      ).rejects.toThrow('Session not found');
    });

    it('should update session when existing session has organization_id and user is a member', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: otherUser.id,
        role: 'member',
      });

      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: otherUser.id,
          title: 'Org Session',
          created_on_platform: 'vscode',
          organization_id: testOrganization.id,
        })
        .returning({ session_id: cliSessions.session_id });

      const caller = await createCallerForRouter(testRouter, otherUser.id);

      const result = await caller.cliSessions.update({
        session_id: session.session_id,
        title: 'Updated Org Session',
      });

      expect(result.title).toBe('Updated Org Session');
      expect(result.organization_id).toBe(testOrganization.id);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, otherUser.id)
          )
        );
    });

    it('should throw UNAUTHORIZED when updating session with organization_id user is not a member of', async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: otherUser.id,
          title: 'Org Session',
          created_on_platform: 'vscode',
          organization_id: testOrganization.id,
        })
        .returning({ session_id: cliSessions.session_id });

      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.update({
          session_id: session.session_id,
          title: 'Should Fail',
        })
      ).rejects.toThrow('You do not have access to this organization');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
    });

    it('should update session with new organization_id when user is a member of new org', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: otherUser.id,
        role: 'member',
      });

      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: otherUser.id,
          title: 'Session without Org',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      const caller = await createCallerForRouter(testRouter, otherUser.id);

      const result = await caller.cliSessions.update({
        session_id: session.session_id,
        organization_id: testOrganization.id,
      });

      expect(result.organization_id).toBe(testOrganization.id);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, otherUser.id)
          )
        );
    });

    it('should throw UNAUTHORIZED when updating session with new organization_id user is not a member of', async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: otherUser.id,
          title: 'Session without Org',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.update({
          session_id: session.session_id,
          organization_id: testOrganization.id,
        })
      ).rejects.toThrow('You do not have access to this organization');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
    });

    it('should re-verify cloud agent ownership when moving a linked session into an organization', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });
      const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      await db.insert(cli_sessions_v2).values({
        session_id: `ses_${crypto.randomUUID()}`,
        kilo_user_id: regularUser.id,
        cloud_agent_session_id: cloudAgentSessionId,
      });
      const [linkedSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Linked personal session',
          created_on_platform: 'vscode',
          cloud_agent_session_id: cloudAgentSessionId,
        })
        .returning({ session_id: cliSessions.session_id });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessions.update({
            session_id: linkedSession.session_id,
            organization_id: testOrganization.id,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        await db.delete(cliSessions).where(eq(cliSessions.session_id, linkedSession.session_id));
        await db
          .delete(cli_sessions_v2)
          .where(eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId));
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, regularUser.id)
            )
          );
      }
    });

    it('should reject moving a session whose cloud agent link changes after it is read', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });
      const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      const replacementCloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      await db.insert(cli_sessions_v2).values({
        session_id: `ses_${crypto.randomUUID()}`,
        kilo_user_id: regularUser.id,
        organization_id: testOrganization.id,
        cloud_agent_session_id: cloudAgentSessionId,
      });
      const [linkedSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Linked personal session',
          created_on_platform: 'vscode',
          cloud_agent_session_id: cloudAgentSessionId,
        })
        .returning({ session_id: cliSessions.session_id });

      const verifyOrg = jest.mocked(verifyOrgOwnsSessionV2ByCloudAgentId);
      const actualVerifyOrg = jest.requireActual<typeof SessionOwnershipModule>(
        '@/lib/cloud-agent/session-ownership'
      ).verifyOrgOwnsSessionV2ByCloudAgentId;

      try {
        verifyOrg.mockImplementationOnce(async () => {
          await db
            .update(cliSessions)
            .set({ cloud_agent_session_id: replacementCloudAgentSessionId })
            .where(eq(cliSessions.session_id, linkedSession.session_id));
          return { kiloSessionId: `ses_${crypto.randomUUID()}` };
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessions.update({
            session_id: linkedSession.session_id,
            organization_id: testOrganization.id,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });

        const [stored] = await db
          .select({
            organization_id: cliSessions.organization_id,
            cloud_agent_session_id: cliSessions.cloud_agent_session_id,
          })
          .from(cliSessions)
          .where(eq(cliSessions.session_id, linkedSession.session_id));
        expect(stored).toEqual({
          organization_id: null,
          cloud_agent_session_id: replacementCloudAgentSessionId,
        });
      } finally {
        verifyOrg.mockReset().mockImplementation(actualVerifyOrg);
        await db.delete(cliSessions).where(eq(cliSessions.session_id, linkedSession.session_id));
        await db
          .delete(cli_sessions_v2)
          .where(
            inArray(cli_sessions_v2.cloud_agent_session_id, [
              cloudAgentSessionId,
              replacementCloudAgentSessionId,
            ])
          );
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, regularUser.id)
            )
          );
      }
    });

    it('should reject moving an unlinked session when a cloud agent link appears after it is read', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });
      const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      const [unlinkedSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Unlinked personal session',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      const ensureOrg = jest.mocked(ensureOrganizationAccess);
      const actualEnsureOrg = jest.requireActual<typeof OrganizationUtilsModule>(
        '@kilocode/web-shared/routers/organizations/utils'
      ).ensureOrganizationAccess;

      try {
        ensureOrg.mockImplementationOnce(async () => {
          await db
            .update(cliSessions)
            .set({ cloud_agent_session_id: cloudAgentSessionId })
            .where(eq(cliSessions.session_id, unlinkedSession.session_id));
          return 'owner' as const;
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessions.update({
            session_id: unlinkedSession.session_id,
            organization_id: testOrganization.id,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });

        const [stored] = await db
          .select({
            organization_id: cliSessions.organization_id,
            cloud_agent_session_id: cliSessions.cloud_agent_session_id,
          })
          .from(cliSessions)
          .where(eq(cliSessions.session_id, unlinkedSession.session_id));
        expect(stored).toEqual({
          organization_id: null,
          cloud_agent_session_id: cloudAgentSessionId,
        });
      } finally {
        ensureOrg.mockReset().mockImplementation(actualEnsureOrg);
        await db.delete(cliSessions).where(eq(cliSessions.session_id, unlinkedSession.session_id));
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, regularUser.id)
            )
          );
      }
    });

    it('should sanitize null bytes from title to prevent PostgreSQL UTF-8 encoding errors', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // This title contains null bytes (0x00) which PostgreSQL rejects with:
      // "invalid byte sequence for encoding UTF8: 0x00"
      // Regression test for KILOCODE-WEB-5N2
      const titleWithNullBytes = 'Explain code from .rsrc\x00RCDATA\x00test \x00 content';

      const result = await caller.cliSessions.update({
        session_id: updateSessionId,
        title: titleWithNullBytes,
      });

      // The null bytes should be stripped
      expect(result.title).toBe('Explain code from .rsrcRCDATAtest  content');
      expect(result.title).not.toContain('\x00');

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, updateSessionId));

      expect(session.title).toBe('Explain code from .rsrcRCDATAtest  content');
    });
  });

  describe('delete procedure', () => {
    let deleteSessionId: string;
    let createdReportIds: string[] = [];

    beforeEach(async () => {
      createdReportIds = [];
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'To Be Deleted',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      deleteSessionId = session.session_id;
    });

    afterEach(async () => {
      const { deleteBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      jest.mocked(deleteBlobs).mockReset().mockResolvedValue(undefined);
      jest.mocked(deleteBlobsBatch).mockReset().mockResolvedValue(undefined);
      if (createdReportIds.length > 0) {
        await db
          .delete(app_reported_messages)
          .where(inArray(app_reported_messages.report_id, createdReportIds));
      }
      await db.delete(sharedCliSessions).where(eq(sharedCliSessions.session_id, deleteSessionId));
      await db.delete(cliSessions).where(eq(cliSessions.session_id, deleteSessionId));
    });

    async function insertShare(sessionId: string, publisherId: string): Promise<string> {
      const [share] = await db
        .insert(sharedCliSessions)
        .values({
          session_id: sessionId,
          kilo_user_id: publisherId,
          shared_state: CliSessionSharedState.Public,
        })
        .returning({ share_id: sharedCliSessions.share_id });
      return share.share_id;
    }

    it('should delete session and its blobs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs } = await import('@/lib/r2/cli-sessions');

      const result = await caller.cliSessions.delete({
        session_id: deleteSessionId,
      });

      expect(result).toEqual({
        success: true,
        session_id: deleteSessionId,
      });

      expect(deleteBlobs).toHaveBeenCalledWith(deleteSessionId, expect.any(Array));
      expect(deleteBlobsBatch).not.toHaveBeenCalled();

      const sessions = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, deleteSessionId));

      expect(sessions).toHaveLength(0);
    });

    it('attributes a legacy session-linked report before deleting the session', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const [report] = await db
        .insert(app_reported_messages)
        .values({
          kilo_user_id: null,
          cli_session_id: deleteSessionId,
          report_type: 'unparsed',
          message: { text: 'Synthetic legacy report' },
          signature: { detail: 'string' },
        })
        .returning({ report_id: app_reported_messages.report_id });
      createdReportIds.push(report.report_id);

      await caller.cliSessions.delete({ session_id: deleteSessionId });

      const [row] = await db
        .select({
          kilo_user_id: app_reported_messages.kilo_user_id,
          cli_session_id: app_reported_messages.cli_session_id,
        })
        .from(app_reported_messages)
        .where(eq(app_reported_messages.report_id, report.report_id));

      expect(row).toEqual({ kilo_user_id: regularUser.id, cli_session_id: null });
    });

    it('removes the share rows of the deleted session and their object copies', async () => {
      const [share] = await db
        .insert(sharedCliSessions)
        .values({
          session_id: deleteSessionId,
          kilo_user_id: regularUser.id,
          shared_state: CliSessionSharedState.Public,
        })
        .returning({ share_id: sharedCliSessions.share_id });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(deleteBlobs).mockClear();

      await caller.cliSessions.delete({ session_id: deleteSessionId });

      expect(deleteBlobsBatch).toHaveBeenCalledTimes(1);
      expect(deleteBlobsBatch).toHaveBeenCalledWith(expectedSharedCopyKeys(share.share_id));
      expect(deleteBlobs).toHaveBeenCalledWith(deleteSessionId, expect.any(Array));

      const remainingShares = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, share.share_id));

      expect(remainingShares).toHaveLength(0);
    });

    it('should delete a historical cloud-agent session locally without contacting its worker', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs } = await import('@/lib/r2/cli-sessions');
      const fetchSpy = jest.spyOn(global, 'fetch');

      await db
        .update(cliSessions)
        .set({ cloud_agent_session_id: 'agent_test_session' })
        .where(eq(cliSessions.session_id, deleteSessionId));

      const result = await caller.cliSessions.delete({ session_id: deleteSessionId });

      expect(result).toEqual({ success: true, session_id: deleteSessionId });
      expect(deleteBlobs).toHaveBeenCalledWith(deleteSessionId, [
        { folderName: 'sessions', filename: 'api_conversation_history' },
        { folderName: 'sessions', filename: 'task_metadata' },
        { folderName: 'sessions', filename: 'ui_messages' },
        { folderName: 'sessions', filename: 'git_state' },
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();

      const sessions = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, deleteSessionId));
      expect(sessions).toHaveLength(0);

      fetchSpy.mockRestore();
    });

    it('claims the database row before blob cleanup, so a blob failure cannot resurrect it', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(deleteBlobs).mockRejectedValueOnce(new Error('R2 deletion failed'));

      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).rejects.toThrow(
        'R2 deletion failed'
      );

      const sessions = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, deleteSessionId));
      expect(sessions).toHaveLength(0);
      jest.mocked(deleteBlobs).mockClear();
      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).rejects.toThrow();
      expect(deleteBlobs).not.toHaveBeenCalledWith(deleteSessionId, expect.any(Array));
    });

    it('should delete shares linked to the source session, including shares by another publisher', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(deleteBlobs).mockClear();

      const ownedShareId = await insertShare(deleteSessionId, regularUser.id);
      const otherPublisherShareId = await insertShare(deleteSessionId, otherUser.id);

      const [unrelatedSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Unrelated Session',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });
      const unrelatedShareId = await insertShare(unrelatedSession.session_id, regularUser.id);

      try {
        await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).resolves.toEqual({
          success: true,
          session_id: deleteSessionId,
        });

        const remainingShares = await db
          .select({ share_id: sharedCliSessions.share_id })
          .from(sharedCliSessions)
          .where(inArray(sharedCliSessions.share_id, [ownedShareId, otherPublisherShareId]));
        expect(remainingShares).toHaveLength(0);

        const [unrelatedShare] = await db
          .select({ share_id: sharedCliSessions.share_id })
          .from(sharedCliSessions)
          .where(eq(sharedCliSessions.share_id, unrelatedShareId));
        expect(unrelatedShare?.share_id).toBe(unrelatedShareId);

        expect(deleteBlobsBatch).toHaveBeenCalledTimes(1);
        const [batchedKeys] = jest.mocked(deleteBlobsBatch).mock.calls[0];
        expect([...batchedKeys].sort()).toEqual(
          expectedSharedCopyKeys(ownedShareId, otherPublisherShareId).sort()
        );

        const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
        await expect(
          otherCaller.cliSessions.fork({
            share_or_session_id: ownedShareId,
            created_on_platform: 'vscode',
          })
        ).rejects.toThrow('Session not found');
      } finally {
        await db.delete(sharedCliSessions).where(eq(sharedCliSessions.share_id, unrelatedShareId));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, unrelatedSession.session_id));
      }
    });

    it('retries transient blob cleanup failures after committing the delete', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      const shareId = await insertShare(deleteSessionId, otherUser.id);
      let shareDeletionAttempts = 0;

      jest.mocked(deleteBlobsBatch).mockImplementation(async () => {
        shareDeletionAttempts += 1;
        if (shareDeletionAttempts < 2) {
          throw new Error('Transient R2 failure');
        }
      });

      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).resolves.toEqual({
        success: true,
        session_id: deleteSessionId,
      });

      expect(shareDeletionAttempts).toBe(2);
      const [share] = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, shareId));
      expect(share).toBeUndefined();
    });

    it('removes session and share records atomically even when blob cleanup fails', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      const shareId = await insertShare(deleteSessionId, otherUser.id);
      let shareDeletionAttempts = 0;

      jest.mocked(deleteBlobsBatch).mockImplementation(async () => {
        shareDeletionAttempts += 1;
        throw new Error('Persistent R2 failure');
      });

      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).resolves.toEqual({
        success: true,
        session_id: deleteSessionId,
      });

      expect(shareDeletionAttempts).toBe(3);
      expect(deleteBlobs).toHaveBeenCalledWith(deleteSessionId, expect.any(Array));

      const [session] = await db
        .select({ session_id: cliSessions.session_id })
        .from(cliSessions)
        .where(eq(cliSessions.session_id, deleteSessionId));
      expect(session).toBeUndefined();

      const [share] = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, shareId));
      expect(share).toBeUndefined();
    });

    it('starts share-copy cleanup and session-folder deletion concurrently', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      await insertShare(deleteSessionId, otherUser.id);

      const shareStarted = Promise.withResolvers<void>();
      const sessionStarted = Promise.withResolvers<void>();
      const releaseShare = Promise.withResolvers<void>();
      const releaseSession = Promise.withResolvers<void>();

      jest.mocked(deleteBlobsBatch).mockImplementation(async () => {
        shareStarted.resolve();
        await releaseShare.promise;
      });
      jest.mocked(deleteBlobs).mockImplementation(async () => {
        sessionStarted.resolve();
        await releaseSession.promise;
      });

      const pendingDelete = caller.cliSessions.delete({ session_id: deleteSessionId });
      await Promise.all([shareStarted.promise, sessionStarted.promise]);
      releaseShare.resolve();
      releaseSession.resolve();
      await expect(pendingDelete).resolves.toEqual({
        success: true,
        session_id: deleteSessionId,
      });
    });

    it('holds no owner copy lock while it deletes the link objects', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      await insertShare(deleteSessionId, regularUser.id);
      const locksDuringDelete: number[] = [];

      jest.mocked(deleteBlobsBatch).mockImplementation(async () => {
        locksDuringDelete.push(await heldOwnerCopyLocks());
      });

      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).resolves.toEqual({
        success: true,
        session_id: deleteSessionId,
      });

      expect(locksDuringDelete).toEqual([0]);
      jest.mocked(deleteBlobsBatch).mockReset().mockResolvedValue(undefined);
    });

    it('refuses republication before the deleted share’s blobs finish cleanup', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');

      jest.mocked(copyBlobs).mockResolvedValueOnce({
        ui_messages_blob_url: 'shared-sessions/first-fold/ui_messages.json',
      });
      await caller.cliSessions.share({
        session_id: deleteSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      const firstDeleteStarted = Promise.withResolvers<void>();
      const releaseFirstDelete = Promise.withResolvers<void>();
      const deletedFolders: string[] = [];

      jest.mocked(deleteBlobsBatch).mockReset();
      jest.mocked(deleteBlobsBatch).mockImplementation(async keys => {
        deletedFolders.push(keys[0].split('/')[1]);
        if (deletedFolders.length === 1) {
          firstDeleteStarted.resolve();
          await releaseFirstDelete.promise;
        }
      });

      const pendingDelete = caller.cliSessions.delete({ session_id: deleteSessionId });
      await firstDeleteStarted.promise;

      try {
        await expect(
          caller.cliSessions.share({
            session_id: deleteSessionId,
            shared_state: CliSessionSharedState.Public,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        releaseFirstDelete.resolve();
      }
      await expect(pendingDelete).resolves.toEqual({
        success: true,
        session_id: deleteSessionId,
      });

      expect(deletedFolders).toEqual(['first-fold']);

      const remainingShares = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, deleteSessionId));
      expect(remainingShares).toHaveLength(0);

      const remainingSessions = await db
        .select({ session_id: cliSessions.session_id })
        .from(cliSessions)
        .where(eq(cliSessions.session_id, deleteSessionId));
      expect(remainingSessions).toHaveLength(0);

      jest.mocked(deleteBlobsBatch).mockReset().mockResolvedValue(undefined);
    });

    it('should keep shares when a non-owner attempts deletion', async () => {
      const shareId = await insertShare(deleteSessionId, otherUser.id);
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).rejects.toThrow(
        'Session not found'
      );

      const [share] = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, shareId));
      expect(share?.share_id).toBe(shareId);
    });

    it('should throw NOT_FOUND when deleting other user session', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(caller.cliSessions.delete({ session_id: deleteSessionId })).rejects.toThrow(
        'Session not found'
      );

      const sessions = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, deleteSessionId));

      expect(sessions).toHaveLength(1);
    });

    it('should throw NOT_FOUND for non-existent session', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentId = '550e8400-e29b-41d4-a716-446655440002';

      await expect(caller.cliSessions.delete({ session_id: nonExistentId })).rejects.toThrow(
        'Session not found'
      );
    });
  });

  describe('share procedure', () => {
    let shareSessionId: string;

    beforeEach(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Session To Share',
          created_on_platform: 'vscode',
          api_conversation_history_blob_url: 'sessions/test/api_conversation_history.json',
        })
        .returning({ session_id: cliSessions.session_id });

      shareSessionId = session.session_id;
    });

    afterEach(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, shareSessionId));
      await db.delete(sharedCliSessions).where(eq(sharedCliSessions.session_id, shareSessionId));
    });

    it('should share a session as public', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');

      const result = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      expect(result).toMatchObject({
        share_id: expect.any(String),
        session_id: shareSessionId,
      });

      expect(copyBlobs).toHaveBeenCalled();

      const [sharedSession] = await db
        .select()
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, result.share_id));

      expect(sharedSession).toMatchObject({
        session_id: shareSessionId,
        kilo_user_id: regularUser.id,
        shared_state: CliSessionSharedState.Public,
      });
    });

    it('refreshes a session share with the blobs present when it is published again', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockClear();
      jest.mocked(deleteBlobsBatch).mockClear();
      jest.mocked(copyBlobs).mockResolvedValueOnce({
        ui_messages_blob_url: 'shared-sessions/first-copy/ui_messages.json',
      });

      const first = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      jest.mocked(copyBlobs).mockResolvedValueOnce({
        api_conversation_history_blob_url:
          'shared-sessions/second-copy/api_conversation_history.json',
        ui_messages_blob_url: 'shared-sessions/second-copy/ui_messages.json',
      });

      const second = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      expect(second.share_id).toBe(first.share_id);
      expect(copyBlobs).toHaveBeenCalledTimes(2);

      const shares = await db
        .select({
          share_id: sharedCliSessions.share_id,
          ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
        })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, shareSessionId));

      expect(shares).toHaveLength(1);
      expect(shares[0].ui_messages_blob_url).toBe('shared-sessions/second-copy/ui_messages.json');
      expect(deleteBlobsBatch).toHaveBeenCalledWith(expectedSharedCopyKeys('first-copy'));
    });

    it('completes an existing share row that has no blob urls', async () => {
      const [storedShare] = await db
        .insert(sharedCliSessions)
        .values({
          session_id: shareSessionId,
          kilo_user_id: regularUser.id,
          shared_state: CliSessionSharedState.Public,
        })
        .returning({ share_id: sharedCliSessions.share_id });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockClear();

      const result = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      expect(result.share_id).toBe(storedShare.share_id);
      expect(copyBlobs).toHaveBeenCalledTimes(1);

      const [published] = await db
        .select({ ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, result.share_id));

      expect(published.ui_messages_blob_url).toBe('sessions/new-id/ui_messages.json');
    });

    it('does not retain a share row when its first copy fails', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockClear();
      jest.mocked(copyBlobs).mockRejectedValueOnce(new Error('copy failed'));

      await expect(
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: CliSessionSharedState.Organization,
        })
      ).rejects.toThrow('copy failed');

      const sharesAfterFailure = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, shareSessionId));

      expect(sharesAfterFailure).toHaveLength(0);

      const result = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Organization,
      });

      expect(result.share_id).toBeDefined();
      expect(copyBlobs).toHaveBeenCalledTimes(2);
    });

    it('preserves the published share copy when a refresh copy fails', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockResolvedValueOnce({
        ui_messages_blob_url: 'shared-sessions/first-copy/ui_messages.json',
      });
      const first = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      jest.mocked(deleteBlobsBatch).mockClear();
      jest.mocked(copyBlobs).mockRejectedValueOnce(new Error('copy failed'));

      await expect(
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: CliSessionSharedState.Public,
        })
      ).rejects.toThrow('copy failed');

      const [stored] = await db
        .select({
          share_id: sharedCliSessions.share_id,
          ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
        })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, shareSessionId));

      expect(stored.share_id).toBe(first.share_id);
      expect(stored.ui_messages_blob_url).toBe('shared-sessions/first-copy/ui_messages.json');
      expect(deleteBlobsBatch).toHaveBeenCalledTimes(1);
      const failedCopyIds = new Set(
        jest.mocked(deleteBlobsBatch).mock.calls[0][0].map(key => key.split('/')[1])
      );
      expect(failedCopyIds.size).toBe(1);
      const [failedCopyId] = failedCopyIds;
      expect(failedCopyId).not.toBe(first.share_id);
    });

    it('retains a copy folder for cleanup retry after a delete failure', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockClear();
      jest.mocked(deleteBlobsBatch).mockClear();
      jest
        .mocked(copyBlobs)
        .mockResolvedValueOnce({
          ui_messages_blob_url: 'shared-sessions/first-copy/ui_messages.json',
        })
        .mockResolvedValueOnce({
          ui_messages_blob_url: 'shared-sessions/second-copy/ui_messages.json',
        })
        .mockResolvedValueOnce({
          ui_messages_blob_url: 'shared-sessions/third-copy/ui_messages.json',
        });

      const first = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      jest.mocked(deleteBlobsBatch).mockRejectedValueOnce(new Error('temporary delete failure'));
      const second = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      expect(second.share_id).toBe(first.share_id);

      const [pending] = await db
        .select({ pending_copy_ids: sharedCliSessions.pending_copy_ids })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, first.share_id));

      expect(pending.pending_copy_ids).toEqual(['first-copy']);

      jest.mocked(deleteBlobsBatch).mockRejectedValueOnce(new Error('cleanup still unavailable'));
      await expect(
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: CliSessionSharedState.Public,
        })
      ).rejects.toThrow('cleanup still unavailable');
      expect(copyBlobs).toHaveBeenCalledTimes(2);

      await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      const [completed] = await db
        .select({ pending_copy_ids: sharedCliSessions.pending_copy_ids })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, first.share_id));

      expect(completed.pending_copy_ids).toEqual([]);
      expect(deleteBlobsBatch).toHaveBeenCalledWith(expectedSharedCopyKeys('first-copy'));
      expect(deleteBlobsBatch).toHaveBeenCalledWith(expectedSharedCopyKeys('second-copy'));
    });

    it('stores a share of a session that has no blobs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockResolvedValueOnce({});

      const result = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Organization,
      });

      const [stored] = await db
        .select()
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, result.share_id));

      expect(stored).toMatchObject({
        api_conversation_history_blob_url: null,
        task_metadata_blob_url: null,
        ui_messages_blob_url: null,
        git_state_blob_url: null,
      });
    });

    it('keeps one share per shared state for the same session', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockClear();

      const publicShare = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });
      const organizationShare = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Organization,
      });

      expect(organizationShare.share_id).not.toBe(publicShare.share_id);
      expect(copyBlobs).toHaveBeenCalledTimes(2);

      const shares = await db
        .select({ shared_state: sharedCliSessions.shared_state })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, shareSessionId));

      expect(shares.map(share => share.shared_state).sort()).toEqual([
        CliSessionSharedState.Organization,
        CliSessionSharedState.Public,
      ]);
    });

    it('holds no owner copy lock while it copies the session blobs', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      const locksDuringCopy: number[] = [];
      let publishedCopyId = '';

      jest.mocked(copyBlobs).mockImplementationOnce(async (_sourceId, _sourceFolder, copyId) => {
        publishedCopyId = copyId;
        locksDuringCopy.push(await heldOwnerCopyLocks());
        return { ui_messages_blob_url: `shared-sessions/${copyId}/ui_messages.json` };
      });

      const result = await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      expect(locksDuringCopy).toEqual([0]);
      expect(publishedCopyId).not.toBe('');

      const [stored] = await db
        .select({
          ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
          pending_copy_ids: sharedCliSessions.pending_copy_ids,
        })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, result.share_id));

      expect(stored.ui_messages_blob_url).toBe(
        `shared-sessions/${publishedCopyId}/ui_messages.json`
      );
      expect(stored.pending_copy_ids).toEqual([]);
    });

    it('converges two publications of one session on one published copy', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');
      const copyIds: string[] = [];
      jest.mocked(copyBlobs).mockClear();
      jest.mocked(deleteBlobsBatch).mockClear();

      const copyOnce = async (_sourceId: string, _sourceFolder: string, copyId: string) => {
        copyIds.push(copyId);
        return { ui_messages_blob_url: `shared-sessions/${copyId}/ui_messages.json` };
      };
      jest.mocked(copyBlobs).mockImplementationOnce(copyOnce).mockImplementationOnce(copyOnce);

      const [first, second] = await Promise.all([
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: CliSessionSharedState.Public,
        }),
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: CliSessionSharedState.Public,
        }),
      ]);

      expect(second.share_id).toBe(first.share_id);
      expect(copyIds).toHaveLength(2);

      const shares = await db
        .select({
          share_id: sharedCliSessions.share_id,
          ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
          pending_copy_ids: sharedCliSessions.pending_copy_ids,
        })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, shareSessionId));

      expect(shares).toHaveLength(1);
      const publishedCopyId = shares[0].ui_messages_blob_url?.split('/')[1];
      expect(copyIds).toContain(publishedCopyId);
      expect(shares[0].pending_copy_ids).toEqual([]);

      const deletedFolders = jest
        .mocked(deleteBlobsBatch)
        .mock.calls.flatMap(([keys]) => keys.map(key => key.split('/')[1]));
      for (const supersededCopyId of copyIds.filter(copyId => copyId !== publishedCopyId)) {
        expect(deletedFolders).toContain(supersededCopyId);
      }
    });

    it('stops publishing when the link is deleted while it copies', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs, deleteBlobsBatch } = await import('@/lib/r2/cli-sessions');

      jest
        .mocked(copyBlobs)
        .mockResolvedValueOnce({ ui_messages_blob_url: 'shared-sessions/kept/ui_messages.json' });
      await caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      jest.mocked(deleteBlobsBatch).mockClear();
      const copyStarted = Promise.withResolvers<void>();
      const releaseCopy = Promise.withResolvers<void>();
      let abandonedCopyId = '';
      jest.mocked(copyBlobs).mockImplementationOnce(async (_sourceId, _sourceFolder, copyId) => {
        abandonedCopyId = copyId;
        copyStarted.resolve();
        await releaseCopy.promise;
        return { ui_messages_blob_url: `shared-sessions/${copyId}/ui_messages.json` };
      });

      const pendingPublish = caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      await copyStarted.promise;
      await caller.cliSessions.delete({ session_id: shareSessionId });
      releaseCopy.resolve();

      await expect(pendingPublish).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(abandonedCopyId).not.toBe('');

      const remainingShares = await db
        .select({ share_id: sharedCliSessions.share_id })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.session_id, shareSessionId));
      expect(remainingShares).toHaveLength(0);

      const deletedFolders = jest
        .mocked(deleteBlobsBatch)
        .mock.calls.flatMap(([keys]) => keys.map(key => key.split('/')[1]));
      expect(deletedFolders).toContain(abandonedCopyId);
    });

    it('keeps the share allowance when two publications are admitted at once', async () => {
      const shareOwner = await insertTestUser();
      const [heldSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: shareOwner.id,
          title: 'Session Holding The Allowance',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });
      const [firstSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: shareOwner.id,
          title: 'Concurrent Session One',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });
      const [secondSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: shareOwner.id,
          title: 'Concurrent Session Two',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      try {
        await db.insert(sharedCliSessions).values(
          Array.from({ length: CLI_SESSION_SHARE_MAX_PER_OWNER - 1 }, () => ({
            session_id: heldSession.session_id,
            kilo_user_id: shareOwner.id,
            shared_state: CliSessionSharedState.Public,
          }))
        );

        const caller = await createCallerForRouter(testRouter, shareOwner.id);
        const { copyBlobs } = await import('@/lib/r2/cli-sessions');
        const copyOnce = async (_sourceId: string, _sourceFolder: string, copyId: string) => ({
          ui_messages_blob_url: `shared-sessions/${copyId}/ui_messages.json`,
        });
        jest.mocked(copyBlobs).mockClear();
        jest.mocked(copyBlobs).mockImplementationOnce(copyOnce).mockImplementationOnce(copyOnce);

        const results = await Promise.allSettled([
          caller.cliSessions.share({
            session_id: firstSession.session_id,
            shared_state: CliSessionSharedState.Public,
          }),
          caller.cliSessions.share({
            session_id: secondSession.session_id,
            shared_state: CliSessionSharedState.Public,
          }),
        ]);

        const published = results.filter(result => result.status === 'fulfilled');
        const refused = results.filter(result => result.status === 'rejected');
        expect(published).toHaveLength(1);
        expect(refused).toHaveLength(1);
        expect(String(refused[0].reason)).toContain(String(CLI_SESSION_SHARE_MAX_PER_OWNER));

        const shares = await db
          .select({ share_id: sharedCliSessions.share_id })
          .from(sharedCliSessions)
          .where(eq(sharedCliSessions.kilo_user_id, shareOwner.id));
        expect(shares).toHaveLength(CLI_SESSION_SHARE_MAX_PER_OWNER);
      } finally {
        await db.delete(sharedCliSessions).where(eq(sharedCliSessions.kilo_user_id, shareOwner.id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, heldSession.session_id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, firstSession.session_id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, secondSession.session_id));
      }
    });

    it('keeps a pending copy folder another request recorded while it copied', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      const copyStarted = Promise.withResolvers<void>();
      const releaseCopy = Promise.withResolvers<void>();
      let recordedCopyId = '';

      jest.mocked(copyBlobs).mockImplementationOnce(async (_sourceId, _sourceFolder, copyId) => {
        recordedCopyId = copyId;
        copyStarted.resolve();
        await releaseCopy.promise;
        return { ui_messages_blob_url: `shared-sessions/${copyId}/ui_messages.json` };
      });

      const pendingPublish = caller.cliSessions.share({
        session_id: shareSessionId,
        shared_state: CliSessionSharedState.Public,
      });
      await copyStarted.promise;

      const [created] = await db
        .insert(sharedCliSessions)
        .values({
          session_id: shareSessionId,
          kilo_user_id: regularUser.id,
          shared_state: CliSessionSharedState.Public,
          pending_copy_ids: ['other-fold'],
        })
        .returning({ share_id: sharedCliSessions.share_id });

      releaseCopy.resolve();
      const published = await pendingPublish;

      expect(published.share_id).toBe(created.share_id);
      expect(recordedCopyId).not.toBe('');

      const [stored] = await db
        .select({
          ui_messages_blob_url: sharedCliSessions.ui_messages_blob_url,
          pending_copy_ids: sharedCliSessions.pending_copy_ids,
        })
        .from(sharedCliSessions)
        .where(eq(sharedCliSessions.share_id, created.share_id));

      expect(stored.ui_messages_blob_url).toBe(
        `shared-sessions/${recordedCopyId}/ui_messages.json`
      );
      expect(stored.pending_copy_ids).toEqual(['other-fold']);
    });

    it('refuses a share when the account already holds its share allowance', async () => {
      const shareOwner = await insertTestUser();
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: shareOwner.id,
          title: 'Session Over Share Allowance',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });
      const [heldSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: shareOwner.id,
          title: 'Session Holding Shares',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      try {
        await db.insert(sharedCliSessions).values(
          Array.from({ length: CLI_SESSION_SHARE_MAX_PER_OWNER }, () => ({
            session_id: heldSession.session_id,
            kilo_user_id: shareOwner.id,
            shared_state: CliSessionSharedState.Public,
          }))
        );

        const caller = await createCallerForRouter(testRouter, shareOwner.id);
        const { copyBlobs } = await import('@/lib/r2/cli-sessions');
        jest.mocked(copyBlobs).mockClear();

        await expect(
          caller.cliSessions.share({
            session_id: session.session_id,
            shared_state: CliSessionSharedState.Organization,
          })
        ).rejects.toThrow(new RegExp(String(CLI_SESSION_SHARE_MAX_PER_OWNER)));

        expect(copyBlobs).not.toHaveBeenCalled();

        const shares = await db
          .select({ share_id: sharedCliSessions.share_id })
          .from(sharedCliSessions)
          .where(eq(sharedCliSessions.session_id, session.session_id));

        expect(shares).toHaveLength(0);
      } finally {
        await db.delete(sharedCliSessions).where(eq(sharedCliSessions.kilo_user_id, shareOwner.id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, heldSession.session_id));
      }
    });

    it('should throw NOT_FOUND when sharing other user session', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: CliSessionSharedState.Public,
        })
      ).rejects.toThrow('Session not found');
    });

    it('should validate shared_state enum', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessions.share({
          session_id: shareSessionId,
          shared_state: 'invalid' as unknown as typeof CliSessionSharedState.Public,
        })
      ).rejects.toThrow();
    });
  });

  describe('fork procedure', () => {
    let originalSessionId: string;
    let sharedSessionId: string;

    beforeAll(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Original Session for Fork',
          created_on_platform: 'vscode',
          version: 7,
        })
        .returning({ session_id: cliSessions.session_id });

      originalSessionId = session.session_id;

      const [shared] = await db
        .insert(sharedCliSessions)
        .values({
          session_id: originalSessionId,
          kilo_user_id: regularUser.id,
          shared_state: 'public',
          ui_messages_blob_url: 'shared-sessions/share-copy/ui_messages.json',
        })
        .returning({ share_id: sharedCliSessions.share_id });

      sharedSessionId = shared.share_id;
    });

    afterAll(async () => {
      await db.delete(sharedCliSessions).where(eq(sharedCliSessions.share_id, sharedSessionId));
      await db.delete(cliSessions).where(eq(cliSessions.session_id, originalSessionId));
    });

    afterEach(async () => {
      await db
        .delete(cliSessions)
        .where(
          and(
            eq(cliSessions.kilo_user_id, otherUser.id),
            eq(cliSessions.forked_from, originalSessionId)
          )
        );
    });

    it('should fork from a public shared session', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');

      const result = await caller.cliSessions.fork({
        share_or_session_id: sharedSessionId,
        created_on_platform: 'vscode',
      });

      expect(result).toMatchObject({
        session_id: expect.any(String),
      });

      expect(copyBlobs).toHaveBeenCalled();
      expect(copyBlobs).toHaveBeenCalledWith(
        'share-copy',
        'shared-sessions',
        expect.any(String),
        'sessions',
        expect.any(Array),
        { maxBytes: expect.any(Number) }
      );

      const [forkedSession] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(forkedSession).toMatchObject({
        kilo_user_id: otherUser.id,
        title: 'Forked from "Original Session for Fork"',
        forked_from: originalSessionId,
        version: 7,
        is_fork: true,
      });
      expect(forkedSession.api_conversation_history_blob_url).toBe(
        'sessions/new-id/api_conversation_history.json'
      );
    });

    it('copies the current shared snapshot when the link publishes a new one during the fork', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      const publisher = await createCallerForRouter(testRouter, regularUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');

      const firstCopyStarted = Promise.withResolvers<void>();
      const releaseFirstCopy = Promise.withResolvers<void>();
      let refreshedCopyId = '';

      jest
        .mocked(copyBlobs)
        .mockImplementationOnce(async (_sourceId, _sourceFolder, destinationId) => {
          firstCopyStarted.resolve();
          await releaseFirstCopy.promise;
          return { ui_messages_blob_url: `sessions/${destinationId}/ui_messages.json` };
        })
        .mockImplementationOnce(async (_sourceId, _sourceFolder, destinationId) => {
          refreshedCopyId = destinationId;
          firstCopyStarted.resolve();
          return {
            ui_messages_blob_url: `shared-sessions/${destinationId}/ui_messages.json`,
          };
        })
        .mockImplementationOnce(async (_sourceId, _sourceFolder, destinationId) => ({
          ui_messages_blob_url: `sessions/${destinationId}/ui_messages.json`,
        }));

      const copyCallsBefore = jest.mocked(copyBlobs).mock.calls.length;

      const pendingFork = caller.cliSessions.fork({
        share_or_session_id: sharedSessionId,
        created_on_platform: 'vscode',
      });

      await firstCopyStarted.promise;

      await publisher.cliSessions.share({
        session_id: originalSessionId,
        shared_state: CliSessionSharedState.Public,
      });

      releaseFirstCopy.resolve();

      const forked = await pendingFork;

      expect(refreshedCopyId).not.toBe('');
      expect(jest.mocked(copyBlobs).mock.calls.length - copyCallsBefore).toBe(3);
      expect(copyBlobs).toHaveBeenLastCalledWith(
        refreshedCopyId,
        'shared-sessions',
        forked.session_id,
        'sessions',
        expect.any(Array),
        { maxBytes: expect.any(Number) }
      );

      const [stored] = await db
        .select({ ui_messages_blob_url: cliSessions.ui_messages_blob_url })
        .from(cliSessions)
        .where(eq(cliSessions.session_id, forked.session_id));
      expect(stored.ui_messages_blob_url).toBe(`sessions/${forked.session_id}/ui_messages.json`);
    });

    it('retries a fork copy that fails while the link changes its folder', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      const copyIds: string[] = [];

      jest
        .mocked(copyBlobs)
        .mockImplementationOnce(async () => {
          throw new Error('NoSuchKey');
        })
        .mockImplementationOnce(async (_sourceId, _sourceFolder, destinationId) => {
          copyIds.push(destinationId);
          return {
            ui_messages_blob_url: `sessions/${destinationId}/ui_messages.json`,
          };
        });

      const forked = await caller.cliSessions.fork({
        share_or_session_id: sharedSessionId,
        created_on_platform: 'vscode',
      });

      expect(copyIds).toEqual([forked.session_id]);

      const [stored] = await db
        .select({ ui_messages_blob_url: cliSessions.ui_messages_blob_url })
        .from(cliSessions)
        .where(eq(cliSessions.session_id, forked.session_id));

      expect(stored.ui_messages_blob_url).toBe(`sessions/${forked.session_id}/ui_messages.json`);
    });

    it('creates a fork of a session that has no blobs', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      const { copyBlobs } = await import('@/lib/r2/cli-sessions');
      jest.mocked(copyBlobs).mockResolvedValueOnce({});

      const result = await caller.cliSessions.fork({
        share_or_session_id: sharedSessionId,
        created_on_platform: 'vscode',
      });

      const [forkedSession] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(forkedSession).toMatchObject({
        is_fork: true,
        ui_messages_blob_url: null,
      });
    });

    it('refuses a fork when the account already holds its fork allowance', async () => {
      const forkOwner = await insertTestUser();

      try {
        await db.insert(cliSessions).values(
          Array.from({ length: CLI_SESSION_FORK_MAX_PER_OWNER }, () => ({
            kilo_user_id: forkOwner.id,
            title: 'Existing fork',
            created_on_platform: 'vscode',
            is_fork: true,
          }))
        );

        const caller = await createCallerForRouter(testRouter, forkOwner.id);
        const { copyBlobs } = await import('@/lib/r2/cli-sessions');
        jest.mocked(copyBlobs).mockClear();

        await expect(
          caller.cliSessions.fork({
            share_or_session_id: sharedSessionId,
            created_on_platform: 'vscode',
          })
        ).rejects.toThrow(new RegExp(String(CLI_SESSION_FORK_MAX_PER_OWNER)));

        expect(copyBlobs).not.toHaveBeenCalled();

        const forkRows = await db
          .select({ session_id: cliSessions.session_id })
          .from(cliSessions)
          .where(eq(cliSessions.kilo_user_id, forkOwner.id));

        expect(forkRows).toHaveLength(CLI_SESSION_FORK_MAX_PER_OWNER);
      } finally {
        await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, forkOwner.id));
      }
    });

    it('should copy version from source session when forking', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.fork({
        share_or_session_id: originalSessionId,
        created_on_platform: 'vscode',
      });

      const [forkedSession] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(forkedSession.version).toBe(7);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should preserve organization_id when forking an organization session', async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'owner',
      });
      const [orgSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Organization Session for Fork',
          created_on_platform: 'vscode',
          organization_id: testOrganization.id,
        })
        .returning({ session_id: cliSessions.session_id });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessions.fork({
          share_or_session_id: orgSession.session_id,
          created_on_platform: 'vscode',
        });

        expect(result.organization_id).toBe(testOrganization.id);
        const [forkedSession] = await db
          .select()
          .from(cliSessions)
          .where(eq(cliSessions.session_id, result.session_id));
        expect(forkedSession.organization_id).toBe(testOrganization.id);
      } finally {
        await db
          .delete(cliSessions)
          .where(
            and(
              eq(cliSessions.kilo_user_id, regularUser.id),
              eq(cliSessions.forked_from, orgSession.session_id)
            )
          );
        await db.delete(cliSessions).where(eq(cliSessions.session_id, orgSession.session_id));
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, regularUser.id)
            )
          );
      }
    });

    it('should fork from own session', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.fork({
        share_or_session_id: originalSessionId,
        created_on_platform: 'cli',
      });

      expect(result.session_id).not.toBe(originalSessionId);

      const [forkedSession] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(forkedSession.kilo_user_id).toBe(regularUser.id);
      expect(forkedSession.forked_from).toBe(originalSessionId);

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
    });

    it('should handle session without title in fork', async () => {
      const [noTitleSession] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: '',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.fork({
        share_or_session_id: noTitleSession.session_id,
        created_on_platform: 'vscode',
      });

      const [forkedSession] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, result.session_id));

      expect(forkedSession.title).toBe('Forked session');

      await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
      await db.delete(cliSessions).where(eq(cliSessions.session_id, noTitleSession.session_id));
    });

    it('should throw NOT_FOUND when forking other user private session', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.fork({
          share_or_session_id: originalSessionId,
          created_on_platform: 'vscode',
        })
      ).rejects.toThrow('Session not found');
    });

    describe('sanitizeForPostgres', () => {
      it('should remove null bytes from strings', () => {
        expect(sanitizeForPostgres('hello\x00world')).toBe('helloworld');
      });

      it('should remove multiple null bytes', () => {
        expect(sanitizeForPostgres('a\x00b\x00c\x00d')).toBe('abcd');
      });

      it('should handle strings with no null bytes', () => {
        expect(sanitizeForPostgres('normal string')).toBe('normal string');
      });

      it('should handle empty strings', () => {
        expect(sanitizeForPostgres('')).toBe('');
      });

      it('should handle strings that are only null bytes', () => {
        expect(sanitizeForPostgres('\x00\x00\x00')).toBe('');
      });

      it('should handle the actual error case from KILOCODE-WEB-5N2', () => {
        // This is the pattern that caused the original error:
        // A Windows resource file path with binary content
        const problematicTitle = 'Explain code from .rsrc\x00\x00\x00RCDATA\x00\x00\x00test';
        expect(sanitizeForPostgres(problematicTitle)).toBe('Explain code from .rsrcRCDATAtest');
        expect(sanitizeForPostgres(problematicTitle)).not.toContain('\x00');
      });
    });

    describe('isValidGitUrl', () => {
      it('should accept HTTPS URLs', () => {
        expect(isValidGitUrl('https://github.com/org/repo')).toBe(true);
      });

      it('should accept HTTP URLs', () => {
        expect(isValidGitUrl('http://github.com/org/repo')).toBe(true);
      });

      it('should accept SSH URLs', () => {
        expect(isValidGitUrl('git@github.com:org/repo.git')).toBe(true);
      });

      it('should reject invalid URLs', () => {
        expect(isValidGitUrl('not-a-valid-url')).toBe(false);
      });

      it('should reject non-http protocols', () => {
        expect(isValidGitUrl('ftp://github.com/repo')).toBe(false);
      });
    });

    describe('sanitizeGitUrl', () => {
      it('should strip credentials from HTTPS URLs', () => {
        expect(sanitizeGitUrl('https://user:pass@github.com/org/repo')).toBe(
          'https://github.com/org/repo'
        );
      });

      it('should strip query params and hash from HTTPS URLs', () => {
        expect(sanitizeGitUrl('https://github.com/org/repo?token=abc#readme')).toBe(
          'https://github.com/org/repo'
        );
      });

      it('should strip all sensitive info from HTTPS URLs', () => {
        expect(sanitizeGitUrl('https://user:pass@github.com/org/repo.git?ref=main#L10')).toBe(
          'https://github.com/org/repo.git'
        );
      });

      it('should preserve SSH URLs without query params', () => {
        expect(sanitizeGitUrl('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git');
      });

      it('should strip query params from SSH URLs', () => {
        expect(sanitizeGitUrl('git@github.com:org/repo.git?ref=main')).toBe(
          'git@github.com:org/repo.git'
        );
      });

      it('should handle SSH URLs with subgroups', () => {
        expect(sanitizeGitUrl('git@gitlab.com:group/subgroup/repo.git')).toBe(
          'git@gitlab.com:group/subgroup/repo.git'
        );
      });

      it('should return original for unparseable URLs', () => {
        expect(sanitizeGitUrl('some-random-string')).toBe('some-random-string');
      });

      it('should handle HTTP URLs', () => {
        expect(sanitizeGitUrl('http://github.com/org/repo')).toBe('http://github.com/org/repo');
      });
    });
  });

  describe('unfiltered SSO organization scoping', () => {
    it('excludes sessions in SSO-enforced organizations unless the caller has matching provenance', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization(
        `CLI Sessions SSO ${crypto.randomUUID()}`,
        user.id,
        0
      );
      const sessionId = crypto.randomUUID();
      const title = `SSO scoped session ${crypto.randomUUID()}`;
      try {
        await db.insert(organization_sso_domains).values({
          organization_id: organization.id,
          domain: `${crypto.randomUUID()}.cli-sessions-sso.example.com`,
        });
        await db.insert(cliSessions).values({
          session_id: sessionId,
          kilo_user_id: user.id,
          title,
          organization_id: organization.id,
          created_on_platform: 'cli',
        });

        const noSsoCaller = await createCallerForRouter(testRouter, user.id);
        const listed = await noSsoCaller.cliSessions.list({});
        expect(listed.cliSessions.map(session => session.session_id)).not.toContain(sessionId);
        const searched = await noSsoCaller.cliSessions.search({ search_string: title });
        expect(searched.results).toHaveLength(0);

        const matchingCaller = cliSessionsRouter.createCaller({
          user,
          browserSso: { ssoOrganizationId: organization.id },
          headersList: new Headers(),
        });
        const admittedList = await matchingCaller.list({});
        expect(admittedList.cliSessions.map(session => session.session_id)).toContain(sessionId);
        const admittedSearch = await matchingCaller.search({ search_string: title });
        expect(admittedSearch.results.map(session => session.session_id)).toEqual([sessionId]);
      } finally {
        await db.delete(cliSessions).where(eq(cliSessions.session_id, sessionId));
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organization.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, organization.id));
        await db.delete(organizations).where(eq(organizations.id, organization.id));
      }
    });
  });

  describe('linkCloudAgent procedure', () => {
    let linkSessionId: string;
    const cloudAgentSessionIdsToClean: string[] = [];

    beforeEach(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Session for Cloud Agent Link',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });

      linkSessionId = session.session_id;
    });

    afterEach(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, linkSessionId));
      if (cloudAgentSessionIdsToClean.length > 0) {
        await db
          .delete(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionIdsToClean));
        cloudAgentSessionIdsToClean.length = 0;
      }
    });

    async function insertOwnedCloudAgentSession(cloudAgentSessionId: string, userId: string) {
      await db.insert(cli_sessions_v2).values({
        session_id: `ses_${crypto.randomUUID()}`,
        kilo_user_id: userId,
        cloud_agent_session_id: cloudAgentSessionId,
      });
      cloudAgentSessionIdsToClean.push(cloudAgentSessionId);
    }

    it('should successfully link a cloud-agent session ID to an existing kilo session owned by the user', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const cloudAgentSessionId = 'cloud-agent-session-12345';
      await insertOwnedCloudAgentSession(cloudAgentSessionId, regularUser.id);

      const result = await caller.cliSessions.linkCloudAgent({
        kilo_session_id: linkSessionId,
        cloud_agent_session_id: cloudAgentSessionId,
      });

      expect(result).toEqual({ success: true });
    });

    it('should reject linking a cloud-agent session owned by another user', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      await insertOwnedCloudAgentSession(cloudAgentSessionId, otherUser.id);

      await expect(
        caller.cliSessions.linkCloudAgent({
          kilo_session_id: linkSessionId,
          cloud_agent_session_id: cloudAgentSessionId,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('should save cloud_agent_session_id in the database after linking', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const cloudAgentSessionId = 'cloud-agent-session-verify-db';
      await insertOwnedCloudAgentSession(cloudAgentSessionId, regularUser.id);

      await caller.cliSessions.linkCloudAgent({
        kilo_session_id: linkSessionId,
        cloud_agent_session_id: cloudAgentSessionId,
      });

      const [session] = await db
        .select()
        .from(cliSessions)
        .where(eq(cliSessions.session_id, linkSessionId));

      expect(session.cloud_agent_session_id).toBe(cloudAgentSessionId);
    });

    it('should return NOT_FOUND when session does not exist', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const nonExistentId = '550e8400-e29b-41d4-a716-446655440099';

      await expect(
        caller.cliSessions.linkCloudAgent({
          kilo_session_id: nonExistentId,
          cloud_agent_session_id: 'some-cloud-agent-id',
        })
      ).rejects.toThrow('Kilo session not found');
    });

    it('should return NOT_FOUND when session belongs to a different user', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.linkCloudAgent({
          kilo_session_id: linkSessionId,
          cloud_agent_session_id: 'some-cloud-agent-id',
        })
      ).rejects.toThrow('Kilo session not found');
    });
  });

  describe('forkForReview procedure', () => {
    it('forks an organization code review for an organization member', async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Org review session',
          organization_id: testOrganization.id,
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });
      const [review] = await db
        .insert(cloud_agent_code_reviews)
        .values({
          owned_by_organization_id: testOrganization.id,
          cli_session_id: session.session_id,
          repo_full_name: 'example/repo',
          pr_number: 1,
          pr_url: 'https://example.test/example/repo/pull/1',
          pr_title: 'Org review',
          pr_author: 'author',
          base_ref: 'main',
          head_ref: 'feature',
          head_sha: 'abc123',
        })
        .returning({ id: cloud_agent_code_reviews.id });
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: otherUser.id,
        role: 'member',
      });

      try {
        const caller = await createCallerForRouter(testRouter, otherUser.id);
        const result = await caller.cliSessions.forkForReview({
          review_id: review.id,
          created_on_platform: 'vscode',
        });

        const [forked] = await db
          .select()
          .from(cliSessions)
          .where(eq(cliSessions.session_id, result.session_id));
        expect(forked).toMatchObject({
          kilo_user_id: otherUser.id,
          organization_id: testOrganization.id,
          forked_from: session.session_id,
        });
        await db.delete(cliSessions).where(eq(cliSessions.session_id, result.session_id));
      } finally {
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, otherUser.id)
            )
          );
        await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, review.id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
      }
    });

    it('keeps the personal ownership check for a user-owned review', async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Personal review session',
          created_on_platform: 'vscode',
        })
        .returning({ session_id: cliSessions.session_id });
      const [review] = await db
        .insert(cloud_agent_code_reviews)
        .values({
          owned_by_user_id: regularUser.id,
          cli_session_id: session.session_id,
          repo_full_name: 'example/repo',
          pr_number: 2,
          pr_url: 'https://example.test/example/repo/pull/2',
          pr_title: 'Personal review',
          pr_author: 'author',
          base_ref: 'main',
          head_ref: 'feature',
          head_sha: 'def456',
        })
        .returning({ id: cloud_agent_code_reviews.id });

      try {
        const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
        await expect(
          otherCaller.cliSessions.forkForReview({
            review_id: review.id,
            created_on_platform: 'vscode',
          })
        ).rejects.toThrow('You do not have access to this code review');
      } finally {
        await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, review.id));
        await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
      }
    });
  });

  describe('getByCloudAgentSessionId procedure', () => {
    let sessionWithCloudAgent: string;
    const testCloudAgentSessionId = 'test-cloud-agent-session-id-lookup';

    beforeEach(async () => {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: regularUser.id,
          title: 'Session with Cloud Agent',
          created_on_platform: 'vscode',
          cloud_agent_session_id: testCloudAgentSessionId,
          git_url: 'https://github.com/test/repo',
        })
        .returning({ session_id: cliSessions.session_id });

      sessionWithCloudAgent = session.session_id;
    });

    afterEach(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, sessionWithCloudAgent));
    });

    it('should successfully return session details when found', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessions.getByCloudAgentSessionId({
        cloud_agent_session_id: testCloudAgentSessionId,
      });

      expect(result).toMatchObject({
        session_id: sessionWithCloudAgent,
        title: 'Session with Cloud Agent',
        git_url: 'https://github.com/test/repo',
        cloud_agent_session_id: testCloudAgentSessionId,
        created_on_platform: 'vscode',
        created_at: expect.any(String),
        updated_at: expect.any(String),
      });
    });

    it('should return NOT_FOUND when no session has the given cloud_agent_session_id', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessions.getByCloudAgentSessionId({
          cloud_agent_session_id: 'non-existent-cloud-agent-id',
        })
      ).rejects.toThrow('No kilo session found for this cloud-agent session');
    });

    it('should return NOT_FOUND when session with cloud_agent_session_id belongs to a different user', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessions.getByCloudAgentSessionId({
          cloud_agent_session_id: testCloudAgentSessionId,
        })
      ).rejects.toThrow('No kilo session found for this cloud-agent session');
    });

    it('accepts a 256-character cloud agent session id and rejects a 257-character one', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessions.getByCloudAgentSessionId({
          cloud_agent_session_id: 'a'.repeat(257),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.cliSessions.getByCloudAgentSessionId({
          cloud_agent_session_id: 'a'.repeat(256),
        })
      ).rejects.toThrow('No kilo session found for this cloud-agent session');
    });
  });
});
