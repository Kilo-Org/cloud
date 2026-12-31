import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { activeSessionsRouter } from './active-sessions-router';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';

const testRouter = createTRPCRouter({ activeSessions: activeSessionsRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    SESSION_INGEST_WORKER_URL: 'https://test-ingest.example.com',
  };
});

jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (path: string) => ({
    url: `https://test-ingest.example.com${path}`,
    init: {
      headers: {
        Authorization: 'Bearer test-token',
        'x-kilo-service-authorization': 'Bearer fixture-sts-service',
      },
      redirect: 'error' as const,
    },
  }),
}));

let regularUser: User;
let otherUser: User;

const createRootCaller = createCallerFactory(testRouter);

/** Test-only caller bound to a real user row and a signed organization claim. */
async function createSignedCallerForUser(userId: string, signedOrganizationId: string) {
  const user = await findUserById(userId);
  if (!user) {
    throw new Error(`Test user not found: ${userId}`);
  }
  return createRootCaller({ user, signedOrganizationId });
}

function mockWorkerSessions(
  sessions: Array<Record<string, unknown>>,
  approvalKey: string | null = null
): jest.SpyInstance {
  // Fresh Response per call — a single Response body can only be read once.
  return jest.spyOn(global, 'fetch').mockImplementation(input => {
    const url = input instanceof Request ? input.url : String(input);
    const body = url.endsWith('/internal/widgets/approval-key') ? { approvalKey } : { sessions };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  });
}

function mockMalformedWorkerResponse(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch').mockResolvedValue(
    new Response('not valid json', {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    })
  );
}

describe('active-sessions-router.list', () => {
  beforeAll(async () => {
    regularUser = await insertTestUser({
      google_user_email: 'active-sessions-router-user@example.com',
      google_user_name: 'Active Sessions Router User',
      is_admin: false,
    });
    otherUser = await insertTestUser({
      google_user_email: 'active-sessions-router-other@example.com',
      google_user_name: 'Active Sessions Router Other',
      is_admin: false,
    });
  });

  let fetchSpy: jest.SpyInstance;

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it('widgetSnapshot requires membership even for a platform administrator', async () => {
    const admin = await insertTestUser({
      google_user_email: 'widget-admin-membership@example.com',
      google_user_name: 'Widget Admin',
      is_admin: true,
    });
    const organization = await createTestOrganization('Admin Foreign Widget Org', otherUser.id, 0);
    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(admin.id);
    await expect(
      caller.activeSessions.widgetSnapshot({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('widgetSnapshot rejects a foreign organization before reading private session data', async () => {
    const organization = await createTestOrganization('Foreign Widget Org', otherUser.id, 0);
    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);
    await expect(
      caller.activeSessions.widgetSnapshot({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('widgetSnapshot refuses malformed upstream data instead of confirming empty work', async () => {
    fetchSpy = mockMalformedWorkerResponse();
    const caller = await createCallerForUser(regularUser.id);
    await expect(
      caller.activeSessions.widgetSnapshot({
        organizationId: null,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('widgetSnapshot returns server presentation and Home-only titles from the authorized rows', async () => {
    await db.insert(cli_sessions_v2).values({
      session_id: 'ses_widget_home_authorized',
      kilo_user_id: regularUser.id,
      created_on_platform: 'cloud-agent',
      cloud_agent_session_id: 'agent_widget_home_authorized',
    });
    fetchSpy = mockWorkerSessions(
      [
        {
          id: 'ses_widget_home_authorized',
          status: 'permission',
          title: 'Home-only title',
          connectionId: 'conn-widget',
        },
      ],
      'a'.repeat(64)
    );
    try {
      const caller = await createCallerForUser(regularUser.id);
      const response = await caller.activeSessions.widgetSnapshot({ organizationId: null });
      expect(response.snapshot).toMatchObject({ needsInput: 1, needsApproval: 1 });
      expect(response.details.waitingAgents).toEqual([
        { title: 'Home-only title', kind: 'permission' },
      ]);
      expect(response.home).toMatchObject({
        primaryKind: 'needsInput',
        primaryCount: 1,
        primaryTitle: 'Home-only title',
        canApprove: true,
      });
      expect(response.refreshAt).toBe(Date.parse(response.snapshot.updatedAt) + 30 * 60 * 1000);
      expect(JSON.stringify(response.snapshot)).not.toContain('Home-only title');
      expect(JSON.stringify(response)).not.toContain('ses_widget_home_authorized');
    } finally {
      await db
        .delete(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, 'ses_widget_home_authorized'));
    }
  });

  it('widgetSnapshot forwards the caller timezone to the device-local redraw timeline', async () => {
    fetchSpy = mockWorkerSessions([]);
    const caller = await createCallerForUser(regularUser.id);

    const withoutTimeZone = await caller.activeSessions.widgetSnapshot({ organizationId: null });
    expect(withoutTimeZone.redrawTimeline).toBeUndefined();

    const withTimeZone = await caller.activeSessions.widgetSnapshot({
      organizationId: null,
      timeZone: 'America/Los_Angeles',
    });
    const inTokyo = await caller.activeSessions.widgetSnapshot({
      organizationId: null,
      timeZone: 'Asia/Tokyo',
    });
    expect(withTimeZone.redrawTimeline).toBeDefined();
    expect(inTokyo.redrawTimeline).toBeDefined();
    expect(withTimeZone.redrawTimeline?.map(entry => entry.at)).not.toEqual(
      inTokyo.redrawTimeline?.map(entry => entry.at)
    );

    const invalid = await caller.activeSessions.widgetSnapshot({
      organizationId: null,
      timeZone: 'Mars/Olympus',
    });
    expect(invalid.redrawTimeline).toBeUndefined();
  });

  it('merges enrichment fields from cli_sessions_v2 with explicit camelCase keys', async () => {
    const sessionId = 'ses_active_enrich_match_1234';
    const createdAt = '2026-07-01 10:00:00+00';
    const updatedAt = '2026-07-02 11:00:00+00';
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      created_at: createdAt,
      updated_at: updatedAt,
    });

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'running',
        title: 'matched',
        connectionId: 'conn-1',
        gitUrl: 'https://github.com/kilo/repo',
        gitBranch: 'main',
      },
    ]);

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toEqual([
        {
          id: sessionId,
          status: 'running',
          title: 'matched',
          connectionId: 'conn-1',
          gitUrl: 'https://github.com/kilo/repo',
          gitBranch: 'main',
          createdOnPlatform: 'cli',
          createdAt,
          updatedAt,
          organizationId: null,
        },
      ]);
      // Assert the explicit camelCase keys exist (not snake_case).
      const row = result.sessions[0]!;
      expect(Object.keys(row)).toEqual(
        expect.arrayContaining(['createdOnPlatform', 'createdAt', 'updatedAt'])
      );
      expect(Object.keys(row)).not.toEqual(
        expect.arrayContaining(['created_on_platform', 'created_at', 'updated_at'])
      );
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
  });

  it('overlays stored question status over a live busy heartbeat status', async () => {
    const sessionId = 'ses_active_attention_question_1234';
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      status: 'question',
    });

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'busy',
        title: 'needs input',
        connectionId: 'conn-attn',
      },
    ]);

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]?.status).toBe('question');
      expect(result.sessions[0]?.title).toBe('needs input');
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
  });

  it('overlays stored permission status over a live idle heartbeat status', async () => {
    const sessionId = 'ses_active_attention_permission_1234';
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      status: 'permission',
    });

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'idle',
        title: 'needs permission',
        connectionId: 'conn-perm',
      },
    ]);

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions[0]?.status).toBe('permission');
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
  });

  it('keeps the live status when the stored DB status is not attention', async () => {
    const sessionId = 'ses_active_attention_non_attn_1234';
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      status: 'idle',
    });

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'busy',
        title: 'working',
        connectionId: 'conn-busy',
      },
    ]);

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions[0]?.status).toBe('busy');
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
  });

  it('carries a scheduled worker row through with its ISO scheduledAt', async () => {
    const sessionId = 'ses_active_scheduled_at_1234';
    const scheduledAt = '2026-09-24T09:30:00.000Z';
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: regularUser.id,
      created_on_platform: 'cli',
      // Stored status is not attention, so the live `scheduled` status wins.
      status: 'idle',
    });

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'scheduled',
        title: 'wakes later',
        connectionId: 'conn-sched',
        scheduledAt,
      },
    ]);

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]?.status).toBe('scheduled');
      expect(result.sessions[0]?.scheduledAt).toBe(scheduledAt);
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
  });

  it('omits scheduledAt when a scheduled worker row carries no wake time', async () => {
    const sessionId = 'ses_active_scheduled_no_at_1234';

    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'scheduled',
        title: 'wakes later, no time',
        connectionId: 'conn-sched-no-at',
      },
    ]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.status).toBe('scheduled');
    expect(result.sessions[0]).not.toHaveProperty('scheduledAt');
  });

  it('passes sessions with undefined enrichment fields when no matching row exists', async () => {
    const unmatchedId = 'ses_active_enrich_unmatched_1234';

    fetchSpy = mockWorkerSessions([
      {
        id: unmatchedId,
        status: 'running',
        title: 'no row',
        connectionId: 'conn-2',
      },
    ]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.activeSessions.list();

    expect(result.sessions).toEqual([
      {
        id: unmatchedId,
        status: 'running',
        title: 'no row',
        connectionId: 'conn-2',
        createdOnPlatform: undefined,
        createdAt: undefined,
        updatedAt: undefined,
        organizationId: null,
      },
    ]);
  });

  it('skips the enrichment query when the active list is empty', async () => {
    fetchSpy = mockWorkerSessions([]);

    const originalSelect = db.select.bind(db);
    const isEnrichmentSelect = (fields: unknown): boolean =>
      fields !== null &&
      typeof fields === 'object' &&
      'session_id' in fields &&
      !('run_open' in fields);
    let enrichmentSelects = 0;
    const selectSpy = jest.spyOn(db, 'select').mockImplementation((fields?: unknown) => {
      if (isEnrichmentSelect(fields)) enrichmentSelects++;
      return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
    });
    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toEqual([]);
      // The router short-circuits the enrichment query when there are no
      // sessions to enrich.
      expect(enrichmentSelects).toBe(0);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('uses one speculative membership preload for attributed-only unfiltered responses', async () => {
    const sessionId = 'ses_active_attributed_membership_1234';
    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'running',
        title: 'attributed',
        connectionId: 'conn-attributed',
      },
    ]);

    const originalSelect = db.select.bind(db);
    const isMembershipSelect = (fields: unknown): boolean =>
      fields !== null &&
      typeof fields === 'object' &&
      'role' in fields &&
      'organizationId' in fields;
    let membershipSelects = 0;
    const selectSpy = jest.spyOn(db, 'select').mockImplementation((fields?: unknown) => {
      if (isMembershipSelect(fields)) membershipSelects++;
      return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
    });
    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]).toHaveProperty('organizationId', null);
      // One speculative membership preload: the loader builds its direct and
      // inherited branches with two `select` builders in a single UNION ALL.
      expect(membershipSelects).toBe(2);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('returns unenriched sessions when the enrichment DB query fails', async () => {
    const sessionId = 'ses_active_enrich_db_fail_1234';
    fetchSpy = mockWorkerSessions([
      {
        id: sessionId,
        status: 'running',
        title: 'db fail',
        connectionId: 'conn-3',
      },
    ]);

    // Force the enrichment Drizzle query to throw. The router must catch
    // the failure and return the parsed sessions unenriched — NOT an empty
    // list.
    const originalSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(fields => {
      if (
        fields !== null &&
        typeof fields === 'object' &&
        'session_id' in fields &&
        !('run_open' in fields)
      ) {
        throw new Error('synthetic enrichment db failure');
      }
      return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
    });

    try {
      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toEqual([
        {
          id: sessionId,
          status: 'running',
          title: 'db fail',
          connectionId: 'conn-3',
          createdOnPlatform: undefined,
          createdAt: undefined,
          updatedAt: undefined,
        },
      ]);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('reports a malformed worker response as unavailable', async () => {
    fetchSpy = mockMalformedWorkerResponse();

    const caller = await createCallerForUser(regularUser.id);

    await expect(caller.activeSessions.list()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  describe('organization context filter and title enrichment', () => {
    const personalId = 'ses_active_ctx_personal_1234';
    const orgId = 'ses_active_ctx_org_1234';
    const noRowId = 'ses_active_ctx_norow_1234';
    const titledId = 'ses_active_ctx_titled_1234';
    const nullTitleId = 'ses_active_ctx_nulltitle_1234';

    afterEach(async () => {
      await db
        .delete(cli_sessions_v2)
        .where(
          inArray(cli_sessions_v2.session_id, [personalId, orgId, noRowId, titledId, nullTitleId])
        );
    });

    it('list({ organizationId: null }) excludes org sessions and includes personal ones', async () => {
      const organization = await createTestOrganization(
        'Active Sessions Filter Org',
        regularUser.id,
        0
      );

      await db.insert(cli_sessions_v2).values([
        {
          session_id: personalId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: null,
        },
        {
          session_id: orgId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: organization.id,
        },
      ]);

      fetchSpy = mockWorkerSessions([
        {
          id: personalId,
          status: 'busy',
          title: 'personal',
          connectionId: 'conn-p',
        },
        {
          id: orgId,
          status: 'busy',
          title: 'org',
          connectionId: 'conn-o',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ organizationId: null });

      expect(result.sessions.map(s => s.id)).toEqual([personalId]);
      expect(result.sessions[0]).toHaveProperty('organizationId', null);
    });

    it('list({ organizationId: null }) includes a live session with no cli_sessions_v2 row', async () => {
      fetchSpy = mockWorkerSessions([
        {
          id: noRowId,
          status: 'busy',
          title: 'unattributable',
          connectionId: 'conn-nr',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({ organizationId: null });

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]?.id).toBe(noRowId);
      expect(result.sessions[0]).toHaveProperty('organizationId', null);
    });

    it('list({ organizationId: <org> }) includes only that org and excludes personal and no-row', async () => {
      const organization = await createTestOrganization(
        'Active Sessions Org-Only Filter Org',
        regularUser.id,
        0
      );

      await db.insert(cli_sessions_v2).values([
        {
          session_id: personalId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: null,
        },
        {
          session_id: orgId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: organization.id,
        },
      ]);

      fetchSpy = mockWorkerSessions([
        {
          id: personalId,
          status: 'busy',
          title: 'personal',
          connectionId: 'conn-p',
        },
        {
          id: orgId,
          status: 'busy',
          title: 'org',
          connectionId: 'conn-o',
        },
        {
          id: noRowId,
          status: 'busy',
          title: 'unattributable',
          connectionId: 'conn-nr',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list({
        organizationId: organization.id,
      });

      expect(result.sessions.map(s => s.id)).toEqual([orgId]);
      expect(result.sessions[0]).toHaveProperty('organizationId', organization.id);
    });

    it('list() with no input returns personal + org + no-row sessions', async () => {
      const organization = await createTestOrganization(
        'Active Sessions Unfiltered Org',
        regularUser.id,
        0
      );

      await db.insert(cli_sessions_v2).values([
        {
          session_id: personalId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: null,
        },
        {
          session_id: orgId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: organization.id,
        },
      ]);

      fetchSpy = mockWorkerSessions([
        {
          id: personalId,
          status: 'busy',
          title: 'personal',
          connectionId: 'conn-p',
        },
        {
          id: orgId,
          status: 'busy',
          title: 'org',
          connectionId: 'conn-o',
        },
        {
          id: noRowId,
          status: 'busy',
          title: 'unattributable',
          connectionId: 'conn-nr',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions.map(s => s.id).sort()).toEqual([personalId, orgId, noRowId].sort());
    });

    it('filters unfiltered rows from an SSO-required organization for a non-SSO caller', async () => {
      const ssoUser = await insertTestUser({
        google_user_email: 'active-sessions-list-sso@example.com',
        google_user_name: 'Active Sessions List SSO',
        is_admin: false,
      });
      const ssoOrganization = await createTestOrganization(
        'Active Sessions List SSO Org',
        ssoUser.id,
        0
      );
      await db.insert(organization_sso_domains).values({
        organization_id: ssoOrganization.id,
        domain: 'active-sessions-list-sso.example',
      });
      const ssoOrgSessionId = 'ses_active_sso_filter_org_1234';
      const ssoPersonalSessionId = 'ses_active_sso_filter_personal_1234';
      await db.insert(cli_sessions_v2).values([
        {
          session_id: ssoPersonalSessionId,
          kilo_user_id: ssoUser.id,
          created_on_platform: 'cli',
          organization_id: null,
        },
        {
          session_id: ssoOrgSessionId,
          kilo_user_id: ssoUser.id,
          created_on_platform: 'cli',
          organization_id: ssoOrganization.id,
        },
      ]);
      fetchSpy = mockWorkerSessions([
        {
          id: ssoPersonalSessionId,
          status: 'busy',
          title: 'personal',
          connectionId: 'conn-sso-p',
        },
        {
          id: ssoOrgSessionId,
          status: 'busy',
          title: 'sso org',
          connectionId: 'conn-sso-o',
        },
      ]);

      try {
        const caller = await createCallerForUser(ssoUser.id);
        const result = await caller.activeSessions.list();

        expect(result.sessions.map(s => s.id)).toEqual([ssoPersonalSessionId]);
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, [ssoPersonalSessionId, ssoOrgSessionId]));
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, ssoOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, ssoOrganization.id));
      }
    });

    it('fails closed when enrichment fails for a non-SSO caller in an SSO-required organization', async () => {
      const ssoUser = await insertTestUser({
        google_user_email: 'active-sessions-list-enrich-sso@example.com',
        google_user_name: 'Active Sessions List Enrich SSO',
        is_admin: false,
      });
      const ssoOrganization = await createTestOrganization(
        'Active Sessions List Enrich SSO Org',
        ssoUser.id,
        0
      );
      await db.insert(organization_sso_domains).values({
        organization_id: ssoOrganization.id,
        domain: 'active-sessions-list-enrich-sso.example',
      });
      fetchSpy = mockWorkerSessions([
        {
          id: 'ses_active_enrich_fail_sso_1234',
          status: 'busy',
          title: 'unattributed',
          connectionId: 'conn-sso-enrich-fail',
        },
      ]);
      const caller = await createCallerForUser(ssoUser.id);
      const originalSelect = db.select.bind(db);
      const selectSpy = jest.spyOn(db, 'select').mockImplementation(fields => {
        if (
          fields !== null &&
          typeof fields === 'object' &&
          'session_id' in fields &&
          !('run_open' in fields)
        ) {
          throw new Error('synthetic enrichment db failure sso');
        }
        return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
      });

      try {
        await expect(caller.activeSessions.list()).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'This organization requires SSO sign-in',
        });
      } finally {
        selectSpy.mockRestore();
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, ssoOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, ssoOrganization.id));
      }
    });

    it('rejects list for an organization the user is not a member of', async () => {
      const foreignOrg = await createTestOrganization(
        'Active Sessions Foreign Org',
        otherUser.id,
        0
      );

      fetchSpy = mockWorkerSessions([
        {
          id: noRowId,
          status: 'busy',
          title: 'should not matter',
          connectionId: 'conn-x',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      // ensureOrganizationAccess throws UNAUTHORIZED for non-members.
      await expect(
        caller.activeSessions.list({ organizationId: foreignOrg.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('emits organizationId on every returned row including null for no-row sessions', async () => {
      const organization = await createTestOrganization(
        'Active Sessions OrgId Emit Org',
        regularUser.id,
        0
      );

      await db.insert(cli_sessions_v2).values([
        {
          session_id: personalId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: null,
        },
        {
          session_id: orgId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: organization.id,
        },
      ]);

      fetchSpy = mockWorkerSessions([
        {
          id: personalId,
          status: 'busy',
          title: 'personal',
          connectionId: 'conn-p',
        },
        {
          id: orgId,
          status: 'busy',
          title: 'org',
          connectionId: 'conn-o',
        },
        {
          id: noRowId,
          status: 'busy',
          title: 'unattributable',
          connectionId: 'conn-nr',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      const byId = new Map(result.sessions.map(s => [s.id, s]));
      expect(byId.get(personalId)).toHaveProperty('organizationId', null);
      expect(byId.get(orgId)).toHaveProperty('organizationId', organization.id);
      // toHaveProperty with null fails on undefined — the client filter depends on this.
      expect(byId.get(noRowId)).toHaveProperty('organizationId', null);
    });

    it('uses cli_sessions_v2 title when set and falls back to the worker title when NULL', async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: titledId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'db renamed title',
        },
        {
          session_id: nullTitleId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: null,
        },
      ]);

      fetchSpy = mockWorkerSessions([
        {
          id: titledId,
          status: 'busy',
          title: 'cli stale title',
          connectionId: 'conn-t',
        },
        {
          id: nullTitleId,
          status: 'busy',
          title: 'cli live title',
          connectionId: 'conn-nt',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      const byId = new Map(result.sessions.map(s => [s.id, s]));
      expect(byId.get(titledId)?.title).toBe('db renamed title');
      expect(byId.get(nullTitleId)?.title).toBe('cli live title');
    });

    it('on enrichment DB failure: unfiltered degrades, filtered contexts reject', async () => {
      const organization = await createTestOrganization(
        'Active Sessions Enrich Fail Org',
        regularUser.id,
        0
      );

      fetchSpy = mockWorkerSessions([
        {
          id: personalId,
          status: 'running',
          title: 'db fail filtered',
          connectionId: 'conn-fail',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);

      // Capture the real select before any spy replaces it. Only the
      // enrichment select must throw; auth reads share the same client.
      const originalSelect = db.select.bind(db);
      const isEnrichmentSelect = (fields: unknown): boolean =>
        fields !== null &&
        typeof fields === 'object' &&
        'session_id' in fields &&
        !('run_open' in fields);

      // Unfiltered: best-effort unenriched passthrough (same contract as the
      // existing enrichment-failure test). Match the enrichment projection so
      // the speculative membership preload is not affected.
      const unfilteredSelectSpy = jest.spyOn(db, 'select').mockImplementation(fields => {
        if (isEnrichmentSelect(fields)) {
          throw new Error('synthetic enrichment db failure unfiltered');
        }
        return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
      });
      try {
        const unfiltered = await caller.activeSessions.list();
        expect(unfiltered.sessions).toEqual([
          {
            id: personalId,
            status: 'running',
            title: 'db fail filtered',
            connectionId: 'conn-fail',
            createdOnPlatform: undefined,
            createdAt: undefined,
            updatedAt: undefined,
          },
        ]);
      } finally {
        unfilteredSelectSpy.mockRestore();
      }

      // Personal filter: no auth selects → the enrichment select still rejects.
      const personalSelectSpy = jest.spyOn(db, 'select').mockImplementation(fields => {
        if (isEnrichmentSelect(fields)) {
          throw new Error('synthetic enrichment db failure personal');
        }
        return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
      });
      try {
        await expect(caller.activeSessions.list({ organizationId: null })).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to resolve the organization context for active sessions',
        });
      } finally {
        personalSelectSpy.mockRestore();
      }

      // Org filter: auth reads include the live SSO policy, so match the
      // enrichment projection instead of dispatch order.
      const orgSelectSpy = jest.spyOn(db, 'select');
      orgSelectSpy.mockImplementation(fields => {
        if (isEnrichmentSelect(fields)) {
          throw new Error('synthetic enrichment db failure org');
        }
        return Reflect.apply(originalSelect, db, fields === undefined ? [] : [fields]);
      });
      try {
        await expect(
          caller.activeSessions.list({ organizationId: organization.id })
        ).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to resolve the organization context for active sessions',
        });
      } finally {
        orgSelectSpy.mockRestore();
      }
    });

    it('enriches totalCostMicrodollars when DB value is present', async () => {
      const sessionId = 'ses_active_cost_enriched_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        total_cost_microdollars: 12_000_000,
      });

      fetchSpy = mockWorkerSessions([
        {
          id: sessionId,
          status: 'running',
          title: 'cost test',
          connectionId: 'conn-cost',
        },
      ]);

      try {
        const caller = await createCallerForUser(regularUser.id);
        const result = await caller.activeSessions.list();

        expect(result.sessions).toHaveLength(1);
        expect(result.sessions[0]?.totalCostMicrodollars).toBe(12_000_000);
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('omits totalCostMicrodollars when DB value is null', async () => {
      const sessionId = 'ses_active_cost_null_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        total_cost_microdollars: null,
      });

      fetchSpy = mockWorkerSessions([
        {
          id: sessionId,
          status: 'running',
          title: 'cost null test',
          connectionId: 'conn-cost-null',
        },
      ]);

      try {
        const caller = await createCallerForUser(regularUser.id);
        const result = await caller.activeSessions.list();

        expect(result.sessions).toHaveLength(1);
        expect(result.sessions[0]).not.toHaveProperty('totalCostMicrodollars');
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('passes zero totalCostMicrodollars on the wire', async () => {
      const sessionId = 'ses_active_cost_zero_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        total_cost_microdollars: 0,
      });

      fetchSpy = mockWorkerSessions([
        {
          id: sessionId,
          status: 'running',
          title: 'cost zero test',
          connectionId: 'conn-cost-zero',
        },
      ]);

      try {
        const caller = await createCallerForUser(regularUser.id);
        const result = await caller.activeSessions.list();

        expect(result.sessions).toHaveLength(1);
        expect(result.sessions[0]?.totalCostMicrodollars).toBe(0);
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('omits totalCostMicrodollars for unmatched heartbeat rows', async () => {
      const sessionId = 'ses_active_cost_unmatched_1234';

      fetchSpy = mockWorkerSessions([
        {
          id: sessionId,
          status: 'running',
          title: 'no db row',
          connectionId: 'conn-no-db',
        },
      ]);

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.activeSessions.list();

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]?.organizationId).toBeNull();
      // Unenriched rows never carry totalCostMicrodollars — the key is absent.
      expect(result.sessions[0]).not.toHaveProperty('totalCostMicrodollars');
    });
  });

  describe('signed organization credential', () => {
    const personalSessionId = 'ses_signed_org_personal_1234';
    const orgASessionId = 'ses_signed_org_a_1234';
    const orgBSessionId = 'ses_signed_org_b_1234';

    afterEach(async () => {
      await db
        .delete(cli_sessions_v2)
        .where(
          inArray(cli_sessions_v2.session_id, [personalSessionId, orgASessionId, orgBSessionId])
        );
    });

    it('defaults an omitted context to its organization and refuses personal or foreign contexts', async () => {
      const orgA = await createTestOrganization('Active Sessions Signed Org A', regularUser.id, 0);
      const orgB = await createTestOrganization('Active Sessions Signed Org B', regularUser.id, 0);

      await db.insert(cli_sessions_v2).values([
        {
          session_id: personalSessionId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: null,
        },
        {
          session_id: orgASessionId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: orgA.id,
        },
        {
          session_id: orgBSessionId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          organization_id: orgB.id,
        },
      ]);

      fetchSpy = mockWorkerSessions([
        { id: personalSessionId, status: 'busy', title: 'personal', connectionId: 'conn-sp' },
        { id: orgASessionId, status: 'busy', title: 'org a', connectionId: 'conn-sa' },
        { id: orgBSessionId, status: 'busy', title: 'org b', connectionId: 'conn-sb' },
      ]);

      const signed = await createSignedCallerForUser(regularUser.id, orgA.id);
      const scoped = await signed.activeSessions.list();

      // The omitted-context read never falls through to the account-wide roster.
      expect(scoped.sessions.map(session => session.id)).toEqual([orgASessionId]);

      for (const organizationId of [null, orgB.id]) {
        await expect(signed.activeSessions.list({ organizationId })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }

      // An unbound caller keeps the account-wide unfiltered default.
      const unbound = await createCallerForUser(regularUser.id);
      const all = await unbound.activeSessions.list();
      expect(all.sessions.map(session => session.id).sort()).toEqual(
        [personalSessionId, orgASessionId, orgBSessionId].sort()
      );
    });

    it('reads the roster its credential signs however the organization UUID is spelled', async () => {
      const orgA = await createTestOrganization('Active Sessions Signed Case A', regularUser.id, 0);

      await db.insert(cli_sessions_v2).values({
        session_id: orgASessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        organization_id: orgA.id,
      });
      fetchSpy = mockWorkerSessions([
        { id: orgASessionId, status: 'busy', title: 'org a', connectionId: 'conn-sa' },
      ]);

      const signed = await createSignedCallerForUser(regularUser.id, orgA.id);
      const lower = await signed.activeSessions.list({ organizationId: orgA.id });
      const upper = await signed.activeSessions.list({ organizationId: orgA.id.toUpperCase() });

      // One canonical spelling reaches the same scoped roster, not an empty filter miss.
      expect(lower.sessions.map(session => session.id)).toEqual([orgASessionId]);
      expect(upper).toEqual(lower);

      // A genuinely different organization still refuses the credential.
      await expect(
        signed.activeSessions.list({ organizationId: '00000000-0000-4000-8000-00000000000b' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    });

    it('widgetSnapshot refuses a null or foreign target for organization-scoped credentials', async () => {
      const orgA = await createTestOrganization('Widget Signed Org A', regularUser.id, 0);
      const orgB = await createTestOrganization('Widget Signed Org B', regularUser.id, 0);
      const user = await findUserById(regularUser.id);
      if (!user) {
        throw new Error(`Test user not found: ${regularUser.id}`);
      }
      fetchSpy = mockWorkerSessions([]);

      const callers = [
        await createSignedCallerForUser(regularUser.id, orgA.id),
        createRootCaller({ user, utsSignedOrganizationId: orgA.id }),
      ];

      for (const caller of callers) {
        for (const organizationId of [null, orgB.id]) {
          await expect(
            caller.activeSessions.widgetSnapshot({ organizationId })
          ).rejects.toMatchObject({
            code: 'FORBIDDEN',
            message: 'Organization does not match the credential',
          });
        }
        // The refused targets never reach the upstream session read.
        expect(fetchSpy).not.toHaveBeenCalled();
        const response = await caller.activeSessions.widgetSnapshot({
          organizationId: orgA.id,
        });
        expect(response.snapshot.needsInput).toBe(0);
        fetchSpy.mockClear();
      }
    });

    it('widgetSnapshot keeps personal behavior for personal-only credentials', async () => {
      const orgA = await createTestOrganization('Widget Personal Org A', regularUser.id, 0);
      const user = await findUserById(regularUser.id);
      if (!user) {
        throw new Error(`Test user not found: ${regularUser.id}`);
      }
      fetchSpy = mockWorkerSessions([]);
      const caller = createRootCaller({ user, utsPersonalScopeOnly: true as const });

      const response = await caller.activeSessions.widgetSnapshot({ organizationId: null });
      expect(response.snapshot.needsInput).toBe(0);

      await expect(
        caller.activeSessions.widgetSnapshot({ organizationId: orgA.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    });
  });

  describe('explicit organization SSO enforcement', () => {
    async function createSsoOrganization(ownerId: string, name: string) {
      const organization = await createTestOrganization(name, ownerId, 0);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: `sso-${organization.id}.example`,
      });
      return organization;
    }

    async function deleteSsoOrganization(organizationId: string) {
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, organizationId));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }

    it('list({ organizationId }) rejects a legacy caller without browserSso SSO provenance', async () => {
      const organization = await createSsoOrganization(regularUser.id, 'Explicit List SSO Org');
      fetchSpy = mockWorkerSessions([
        { id: 'ses_sso_list_denied', status: 'busy', title: 'denied', connectionId: 'conn-d' },
      ]);

      try {
        const caller = await createCallerForUser(regularUser.id);
        await expect(
          caller.activeSessions.list({ organizationId: organization.id })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'This organization requires SSO sign-in',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await deleteSsoOrganization(organization.id);
      }
    });

    it('list({ organizationId }) admits a caller with matching browserSso provenance', async () => {
      const organization = await createSsoOrganization(
        regularUser.id,
        'Explicit List SSO Admitted Org'
      );
      const sessionId = 'ses_sso_list_admitted';
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        organization_id: organization.id,
      });
      fetchSpy = mockWorkerSessions([
        { id: sessionId, status: 'busy', title: 'admitted', connectionId: 'conn-a' },
      ]);

      try {
        const user = await findUserById(regularUser.id);
        if (!user) throw new Error(`Test user not found: ${regularUser.id}`);
        const caller = createRootCaller({
          user,
          browserSso: { ssoOrganizationId: organization.id },
        });
        const result = await caller.activeSessions.list({ organizationId: organization.id });
        expect(result.sessions.map(session => session.id)).toEqual([sessionId]);
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
        await deleteSsoOrganization(organization.id);
      }
    });

    it('widgetSnapshot({ organizationId }) rejects a legacy caller without browserSso SSO provenance', async () => {
      const organization = await createSsoOrganization(regularUser.id, 'Explicit Widget SSO Org');
      fetchSpy = mockWorkerSessions([]);

      try {
        const caller = await createCallerForUser(regularUser.id);
        await expect(
          caller.activeSessions.widgetSnapshot({ organizationId: organization.id })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'This organization requires SSO sign-in',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await deleteSsoOrganization(organization.id);
      }
    });

    it('widgetSnapshot({ organizationId }) admits a caller with matching browserSso provenance', async () => {
      const organization = await createSsoOrganization(
        regularUser.id,
        'Explicit Widget SSO Admitted Org'
      );
      fetchSpy = mockWorkerSessions([]);

      try {
        const user = await findUserById(regularUser.id);
        if (!user) throw new Error(`Test user not found: ${regularUser.id}`);
        const caller = createRootCaller({
          user,
          browserSso: { ssoOrganizationId: organization.id },
        });
        const response = await caller.activeSessions.widgetSnapshot({
          organizationId: organization.id,
        });
        expect(response.snapshot.needsInput).toBe(0);
      } finally {
        await deleteSsoOrganization(organization.id);
      }
    });

    it('widgetSnapshot({ organizationId }) admits a legacy caller for a non-SSO organization', async () => {
      const organization = await createTestOrganization(
        'Explicit Widget Non-SSO Org',
        regularUser.id,
        0
      );
      fetchSpy = mockWorkerSessions([]);

      const caller = await createCallerForUser(regularUser.id);
      const response = await caller.activeSessions.widgetSnapshot({
        organizationId: organization.id,
      });
      expect(response.snapshot.needsInput).toBe(0);
    });
  });
});
