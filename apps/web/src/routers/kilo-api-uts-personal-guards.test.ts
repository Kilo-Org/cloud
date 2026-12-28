import { randomUUID } from 'node:crypto';
import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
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
import { KILO_EXTENSION_CLIENT_ID, KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import type { Organization, User } from '@kilocode/db/schema';
import { baseGetSessionNextOutputSchema } from '@/routers/cloud-agent-next-schemas';

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    SESSION_INGEST_WORKER_URL: 'https://test-ingest.example.com',
  };
});
// `after()` requires a Next request scope; a rename's best-effort notify is not under test.
jest.mock('next/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/server'),
  after: jest.fn(),
}));
const createCloudAgentNextClient = jest.fn();
const fetchSessionMessagesPage = jest.fn();
const createControlTokenForRequest = jest.fn();
jest.mock('@/lib/auth/resource-delegation', () => ({
  ...jest.requireActual('@/lib/auth/resource-delegation'),
  createControlTokenForRequest: (...args: unknown[]) => createControlTokenForRequest(...args),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  ...jest.requireActual('@/lib/cloud-agent-next/cloud-agent-client'),
  createCloudAgentNextClient: (...args: unknown[]) => createCloudAgentNextClient(...args),
}));
jest.mock('@/lib/session-ingest-client', () => ({
  ...jest.requireActual('@/lib/session-ingest-client'),
  fetchSessionMessagesPage: (...args: unknown[]) => fetchSessionMessagesPage(...args),
}));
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

const PERSONAL_ID = 'ses_uts_personal_guard_01';
const ORG_ID = 'ses_uts_org_guard_01';
const TITLE = 'UTS guard fixture';
const RENAMED_TITLE = 'UTS guard fixture renamed';
const ORG_RUNTIME_ID = 'ses_uts_org_runtime_guard_01';
const ORG_CLOUD_ID = 'workspace_00000000-0000-4000-8000-000000000003';
const FORWARDED_CONTROL_TOKEN = 'forwarded-uts-control-token';
const PERSONAL_GIT_URL = 'https://github.com/uts-guards/personal';
const ORG_GIT_URL = 'https://github.com/uts-guards/organization';

type UtsCaller = Awaited<ReturnType<typeof createUtsBearerCallerForUser>>;
type UtsInteractiveSso = { amr: readonly string[] | undefined; ssoOrganizationId?: string };

let user: User;
let organization: Organization;
let fetchSpy: jest.SpyInstance;

function mobileCaller(utsInteractiveSso?: UtsInteractiveSso): Promise<UtsCaller> {
  return createUtsBearerCallerForUser(user.id, {
    userBearerClientId: KILO_MOBILE_CLIENT_ID,
    ...(utsInteractiveSso !== undefined && { utsInteractiveSso }),
  });
}

function recentSince(): string {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
}

/** Every organization history read, and a rename, the caller makes with an explicit target. */
async function expectOrganizationAccessRefused(
  caller: UtsCaller,
  organizationId: string,
  sessionId: string
): Promise<void> {
  fetchSessionMessagesPage.mockReset();
  await expect(caller.cliSessionsV2.list({ organizationId })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    caller.cliSessionsV2.search({ search_string: 'UTS', organizationId })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    caller.cliSessionsV2.recentRepositories({ organizationId, updatedSince: recentSince() })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(caller.cliSessionsV2.get({ session_id: sessionId })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
  await expect(
    caller.cliSessionsV2.rename({ session_id: sessionId, title: RENAMED_TITLE })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await storedTitle(sessionId)).toBe(TITLE);
}

async function storedTitle(sessionId: string): Promise<string | null | undefined> {
  const [row] = await db
    .select({ title: cli_sessions_v2.title })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.session_id, sessionId));
  return row?.title;
}

/** Renames an owned organization row, then restores the fixture title for the next case. */
async function expectOrganizationRenameAdmitted(caller: UtsCaller, sessionId: string) {
  try {
    await expect(
      caller.cliSessionsV2.rename({ session_id: sessionId, title: RENAMED_TITLE })
    ).resolves.toEqual({ title: RENAMED_TITLE });
    expect(await storedTitle(sessionId)).toBe(RENAMED_TITLE);
  } finally {
    await db
      .update(cli_sessions_v2)
      .set({ title: TITLE })
      .where(eq(cli_sessions_v2.session_id, sessionId));
  }
}

/**
 * An organization Cloud Agent session's runtime state, read through the control-token path that
 * forwards the caller's own bearer with the organization, never the personal native read.
 */
async function expectOrganizationRuntimeRead(
  caller: UtsCaller,
  sessionId: string,
  cloudAgentSessionId: string,
  organizationId: string
): Promise<void> {
  const runtime = baseGetSessionNextOutputSchema.parse({
    sessionId: cloudAgentSessionId,
    userId: user.id,
    execution: null,
    timestamp: 1,
    version: 1,
  });
  const getSessionIfPresent = jest.fn().mockResolvedValue(runtime);
  createControlTokenForRequest.mockReset().mockResolvedValue({
    token: FORWARDED_CONTROL_TOKEN,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    user,
  });
  createCloudAgentNextClient.mockReset().mockImplementation(() => ({ getSessionIfPresent }));

  const result = await caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId });

  expect(result.organization_id).toBe(organizationId);
  expect(result.runtimeState?.sessionId).toBe(cloudAgentSessionId);
  expect(createControlTokenForRequest).toHaveBeenCalledWith(
    expect.objectContaining({ id: user.id }),
    'cloud-agent-next',
    expect.objectContaining({ organizationId, tokenSource: 'cloud-agent' })
  );
  expect(createCloudAgentNextClient).toHaveBeenCalledWith(FORWARDED_CONTROL_TOKEN, {
    forwardedUtsBearer: true,
  });
  expect(getSessionIfPresent).toHaveBeenCalledWith(cloudAgentSessionId, organizationId);
}

async function expectOrganizationReadsAdmitted(
  caller: UtsCaller,
  organizationId: string,
  sessionId: string,
  gitUrl: string
): Promise<void> {
  const list = await caller.cliSessionsV2.list({ organizationId });
  expect(JSON.stringify(list)).toContain(sessionId);
  expect(JSON.stringify(list)).not.toContain(PERSONAL_ID);
  const search = await caller.cliSessionsV2.search({ search_string: 'UTS', organizationId });
  expect(JSON.stringify(search)).toContain(sessionId);
  expect(JSON.stringify(search)).not.toContain(PERSONAL_ID);
  const repositories = await caller.cliSessionsV2.recentRepositories({
    organizationId,
    updatedSince: recentSince(),
  });
  expect(repositories.repositories.map(repository => repository.gitUrl)).toEqual([gitUrl]);

  const detail = await caller.cliSessionsV2.get({ session_id: sessionId });
  expect(detail.organization_id).toBe(organizationId);
  const withRuntime = await caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId });
  expect(withRuntime.organization_id).toBe(organizationId);
  expect(withRuntime.runtimeState).toBeNull();

  fetchSessionMessagesPage.mockReset();
  fetchSessionMessagesPage.mockResolvedValue({
    kiloSessionId: sessionId,
    history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    sessionMetadata: null,
  });
  const page = await caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId });
  expect(page.parentSessionId).toBeNull();
  expect(fetchSessionMessagesPage).toHaveBeenCalledWith(sessionId, user.id, expect.anything());
}

function mockWorker(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch').mockImplementation(input => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith('/api/instances/active')) {
      return Promise.resolve(
        Response.json({
          instances: [{ connectionId: 'conn-1', name: 'laptop', projectName: 'kilo', kind: 'cli' }],
        })
      );
    }
    return Promise.resolve(Response.json({ sessions: [] }));
  });
}

describe('UTS personal-only Agent history guards', () => {
  beforeAll(async () => {
    user = await insertTestUser({
      google_user_email: 'uts-personal-guards@example.com',
      google_user_name: 'UTS Personal Guards',
      is_admin: false,
    });
    organization = await createTestOrganization('UTS Personal Guards Org', user.id, 0);
    await db.insert(cli_sessions_v2).values([
      {
        session_id: PERSONAL_ID,
        kilo_user_id: user.id,
        title: TITLE,
        created_on_platform: 'cli',
        git_url: PERSONAL_GIT_URL,
      },
      {
        session_id: ORG_ID,
        kilo_user_id: user.id,
        organization_id: organization.id,
        title: TITLE,
        created_on_platform: 'cli',
        git_url: ORG_GIT_URL,
      },
      {
        session_id: ORG_RUNTIME_ID,
        kilo_user_id: user.id,
        organization_id: organization.id,
        title: 'Organization runtime fixture',
        created_on_platform: 'cloud-agent',
        cloud_agent_session_id: ORG_CLOUD_ID,
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it('refuses an explicit organization to a UTS list and search', async () => {
    const uts = await createUtsBearerCallerForUser(user.id);
    await expect(uts.cliSessionsV2.list({ organizationId: organization.id })).rejects.toMatchObject(
      {
        code: 'FORBIDDEN',
      }
    );
    await expect(
      uts.cliSessionsV2.search({ search_string: 'UTS', organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('lists and searches only personal rows for a UTS bearer when the organization is omitted', async () => {
    const uts = await createUtsBearerCallerForUser(user.id);
    const list = await uts.cliSessionsV2.list({});
    expect(JSON.stringify(list)).toContain(PERSONAL_ID);
    expect(JSON.stringify(list)).not.toContain(ORG_ID);
    const search = await uts.cliSessionsV2.search({ search_string: 'UTS' });
    expect(JSON.stringify(search)).toContain(PERSONAL_ID);
    expect(JSON.stringify(search)).not.toContain(ORG_ID);
  });

  it('refuses an owned organization row before any history read', async () => {
    const uts = await createUtsBearerCallerForUser(user.id);
    await expect(uts.cliSessionsV2.get({ session_id: ORG_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      uts.cliSessionsV2.getWithRuntimeState({ session_id: ORG_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      uts.cliSessionsV2.getSessionMessagesPage({ session_id: ORG_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('keeps an owned personal row readable for a UTS bearer', async () => {
    const uts = await createUtsBearerCallerForUser(user.id);
    const detail = await uts.cliSessionsV2.get({ session_id: PERSONAL_ID });
    expect(detail.session_id).toBe(PERSONAL_ID);
    expect(detail.organization_id).toBeNull();
  });

  it('refuses every organization read to an extension personal token', async () => {
    const uts = await createUtsBearerCallerForUser(user.id, {
      userBearerClientId: KILO_EXTENSION_CLIENT_ID,
      utsInteractiveSso: { amr: ['sso'] },
    });
    await expectOrganizationAccessRefused(uts, organization.id, ORG_ID);
  });

  it("reads a named member organization's history with the mobile app's personal token", async () => {
    const uts = await mobileCaller({ amr: ['email'] });
    await expectOrganizationReadsAdmitted(uts, organization.id, ORG_ID, ORG_GIT_URL);
  });

  it("keeps the mobile app's personal token personal when the organization is omitted", async () => {
    const uts = await mobileCaller({ amr: ['email'] });
    for (const read of [
      await uts.cliSessionsV2.list({}),
      await uts.cliSessionsV2.list({ organizationId: null }),
      await uts.cliSessionsV2.search({ search_string: 'UTS' }),
    ]) {
      expect(JSON.stringify(read)).toContain(PERSONAL_ID);
      expect(JSON.stringify(read)).not.toContain(ORG_ID);
    }
    const repositories = await uts.cliSessionsV2.recentRepositories({
      updatedSince: recentSince(),
    });
    expect(repositories.repositories.map(repository => repository.gitUrl)).toEqual([
      PERSONAL_GIT_URL,
    ]);
  });

  it("reads an organization Cloud Agent session's runtime state for a mobile personal token", async () => {
    await expectOrganizationRuntimeRead(
      await mobileCaller({ amr: ['email'] }),
      ORG_RUNTIME_ID,
      ORG_CLOUD_ID,
      organization.id
    );
  });

  it("reads an organization Cloud Agent session's runtime state for an org-bound extension token", async () => {
    const uts = await createUtsBearerCallerForUser(user.id, {
      userBearerClientId: KILO_EXTENSION_CLIENT_ID,
      utsInteractiveSso: { amr: ['email'] },
      signedOrganizationId: organization.id,
    });
    await expectOrganizationRuntimeRead(uts, ORG_RUNTIME_ID, ORG_CLOUD_ID, organization.id);
  });

  it('refuses an org-bound extension token every other organization and its personal rows', async () => {
    const other = await createTestOrganization('UTS Personal Guards Other Org', user.id, 0);
    try {
      const uts = await createUtsBearerCallerForUser(user.id, {
        userBearerClientId: KILO_EXTENSION_CLIENT_ID,
        utsInteractiveSso: { amr: ['email'] },
        signedOrganizationId: other.id,
      });
      await expect(
        uts.cliSessionsV2.search({ search_string: 'UTS', organizationId: organization.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(uts.cliSessionsV2.get({ session_id: ORG_ID })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(uts.cliSessionsV2.get({ session_id: PERSONAL_ID })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(
        uts.cliSessionsV2.rename({ session_id: ORG_ID, title: RENAMED_TITLE })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await storedTitle(ORG_ID)).toBe(TITLE);
    } finally {
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, other.id));
    }
  });

  it("renames an owned member organization session with the mobile app's personal token", async () => {
    await expectOrganizationRenameAdmitted(await mobileCaller({ amr: ['email'] }), ORG_ID);
  });

  it("refuses to delete an organization session with the mobile app's personal token", async () => {
    fetchSpy = jest.spyOn(global, 'fetch');
    const uts = await mobileCaller({ amr: ['sso'] });
    await expect(uts.cliSessionsV2.delete({ session_id: ORG_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await storedTitle(ORG_ID)).toBe(TITLE);
  });

  it('leaves the legacy bearer able to read an owned organization row', async () => {
    const legacy = await createCallerForUser(user.id);
    const detail = await legacy.cliSessionsV2.get({ session_id: ORG_ID });
    expect(detail.session_id).toBe(ORG_ID);
    expect(detail.organization_id).toBe(organization.id);
    const list = await legacy.cliSessionsV2.list({ organizationId: organization.id });
    expect(JSON.stringify(list)).toContain(ORG_ID);
  });

  it("admits a member organization to the mobile app's personal token and stays personal when omitted", async () => {
    const unknownPersonalId = 'ses_uts_unattributed_guard_01';
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          sessions: [
            {
              id: unknownPersonalId,
              status: 'busy',
              title: TITLE,
              connectionId: 'conn-uts-personal',
            },
            { id: ORG_ID, status: 'busy', title: TITLE, connectionId: 'conn-uts-org' },
          ],
        })
      )
    );

    const uts = await createUtsBearerCallerForUser(user.id, {
      userBearerClientId: KILO_MOBILE_CLIENT_ID,
    });
    const memberList = await uts.activeSessions.list({ organizationId: organization.id });
    expect(memberList.sessions.map(session => session.id)).toEqual([ORG_ID]);

    const personalList = await uts.activeSessions.list();
    expect(personalList.sessions.map(session => session.id)).toEqual([unknownPersonalId]);

    const foreignUser = await insertTestUser();
    const foreignOrganization = await createTestOrganization(
      'UTS Personal Guards Foreign Org',
      foreignUser.id,
      0
    );
    fetchSpy.mockClear();
    await expect(
      uts.activeSessions.list({ organizationId: foreignOrganization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an organization roster to an extension personal token', async () => {
    const uts = await createUtsBearerCallerForUser(user.id, {
      userBearerClientId: KILO_EXTENSION_CLIENT_ID,
    });
    fetchSpy = jest.spyOn(global, 'fetch');

    await expect(
      uts.activeSessions.list({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('an SSO-required organization', () => {
    const SSO_ID = 'ses_uts_sso_org_guard_01';
    const SSO_GIT_URL = 'https://github.com/uts-guards/sso-organization';
    const SSO_RUNTIME_ID = 'ses_uts_sso_runtime_guard_01';
    const SSO_CLOUD_ID = 'workspace_00000000-0000-4000-8000-000000000004';
    const workosOrganizationId = `org_uts_guards_${randomUUID()}`;
    let ssoOrganization: Organization;

    beforeAll(async () => {
      ssoOrganization = await createTestOrganization('UTS Personal Guards SSO Org', user.id, 0);
      await db
        .update(organizations)
        .set({ external_org_id: workosOrganizationId })
        .where(eq(organizations.id, ssoOrganization.id));
      await db.insert(organization_sso_domains).values({
        organization_id: ssoOrganization.id,
        domain: 'uts-personal-guards-sso.example',
      });
      await db.insert(cli_sessions_v2).values([
        {
          session_id: SSO_ID,
          kilo_user_id: user.id,
          organization_id: ssoOrganization.id,
          title: TITLE,
          created_on_platform: 'cli',
          git_url: SSO_GIT_URL,
        },
        {
          session_id: SSO_RUNTIME_ID,
          kilo_user_id: user.id,
          organization_id: ssoOrganization.id,
          title: 'SSO organization runtime fixture',
          created_on_platform: 'cloud-agent',
          cloud_agent_session_id: SSO_CLOUD_ID,
        },
      ]);
    });

    afterAll(async () => {
      await db
        .delete(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.session_id, [SSO_ID, SSO_RUNTIME_ID]));
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, ssoOrganization.id));
      await db
        .update(organizations)
        .set({ external_org_id: null })
        .where(eq(organizations.id, ssoOrganization.id));
    });

    const refusedProofs: [string, UtsInteractiveSso | undefined][] = [
      ['no interactive sign-in', undefined],
      ['a non-SSO sign-in', { amr: ['email'] }],
      [
        'an SSO sign-in through another WorkOS organization',
        { amr: ['sso'], ssoOrganizationId: 'org_uts_guards_other' },
      ],
    ];

    it.each(refusedProofs)(
      'refuses the roster to a mobile personal token with %s',
      async (_proof, utsInteractiveSso) => {
        const uts = await mobileCaller(utsInteractiveSso);
        fetchSpy = jest.spyOn(global, 'fetch');
        await expect(
          uts.activeSessions.list({ organizationId: ssoOrganization.id })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    );

    it.each(refusedProofs)(
      'refuses session history to a mobile personal token with %s',
      async (_proof, utsInteractiveSso) => {
        const uts = await mobileCaller(utsInteractiveSso);
        await expectOrganizationAccessRefused(uts, ssoOrganization.id, SSO_ID);
      }
    );

    const admittedProofs: [string, UtsInteractiveSso][] = [
      ['an SSO sign-in that names no WorkOS organization', { amr: ['sso'] }],
      [
        'an SSO sign-in through the organization',
        { amr: ['sso'], ssoOrganizationId: workosOrganizationId },
      ],
    ];

    it.each(admittedProofs)(
      'admits the roster to a mobile personal token with %s',
      async (_proof, utsInteractiveSso) => {
        fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() =>
          Promise.resolve(
            Response.json({
              sessions: [
                { id: SSO_ID, status: 'busy', title: TITLE, connectionId: 'conn-uts-sso' },
                { id: PERSONAL_ID, status: 'busy', title: TITLE, connectionId: 'conn-uts-own' },
              ],
            })
          )
        );
        const uts = await mobileCaller(utsInteractiveSso);
        const roster = await uts.activeSessions.list({ organizationId: ssoOrganization.id });
        expect(roster.sessions.map(session => session.id)).toEqual([SSO_ID]);
      }
    );

    it.each(admittedProofs)(
      'admits session history to a mobile personal token with %s',
      async (_proof, utsInteractiveSso) => {
        const uts = await mobileCaller(utsInteractiveSso);
        await expectOrganizationReadsAdmitted(uts, ssoOrganization.id, SSO_ID, SSO_GIT_URL);
      }
    );

    it.each(admittedProofs)(
      'admits a session rename to a mobile personal token with %s',
      async (_proof, utsInteractiveSso) => {
        await expectOrganizationRenameAdmitted(await mobileCaller(utsInteractiveSso), SSO_ID);
      }
    );

    it('reads Cloud Agent runtime state for a mobile personal token with an SSO sign-in', async () => {
      await expectOrganizationRuntimeRead(
        await mobileCaller({ amr: ['sso'], ssoOrganizationId: workosOrganizationId }),
        SSO_RUNTIME_ID,
        SSO_CLOUD_ID,
        ssoOrganization.id
      );
    });

    it('refuses Cloud Agent runtime state to a mobile personal token without SSO', async () => {
      createControlTokenForRequest.mockReset();
      const uts = await mobileCaller({ amr: ['email'] });
      await expect(
        uts.cliSessionsV2.getWithRuntimeState({ session_id: SSO_RUNTIME_ID })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(createControlTokenForRequest).not.toHaveBeenCalled();
    });

    it('refuses session history to an extension personal token with an SSO sign-in', async () => {
      const uts = await createUtsBearerCallerForUser(user.id, {
        userBearerClientId: KILO_EXTENSION_CLIENT_ID,
        utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: workosOrganizationId },
      });
      await expectOrganizationAccessRefused(uts, ssoOrganization.id, SSO_ID);
    });
  });

  it('keeps the legacy explicit-organization active list unchanged', async () => {
    const legacy = await createCallerForUser(user.id);
    fetchSpy = mockWorker();
    await legacy.activeSessions.list({ organizationId: organization.id });
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('returns only process metadata from listInstances (no session or organization rows)', async () => {
    const uts = await createUtsBearerCallerForUser(user.id);
    fetchSpy = mockWorker();
    const result = await uts.activeSessions.listInstances();
    expect(fetchSpy).toHaveBeenCalled();
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('/api/instances/active');
    expect(JSON.stringify(result)).not.toMatch(/ses_|organization/i);
  });
});

describe('native UTS runtime reads at the procedure boundary', () => {
  const NATIVE_BEARER = 'native-uts-runtime-token';
  beforeAll(async () => {
    await db.insert(cli_sessions_v2).values({
      session_id: 'ses_native_uts_runtime_proc',
      kilo_user_id: user.id,
      title: TITLE,
      created_on_platform: 'cli',
      cloud_agent_session_id: 'workspace_00000000-0000-4000-8000-000000000001',
    });
  });

  afterAll(async () => {
    await db
      .delete(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, 'ses_native_uts_runtime_proc'));
  });

  it('returns runtime state while forwarding the exact inbound Authorization', async () => {
    const runtime = baseGetSessionNextOutputSchema.parse({
      sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      userId: user.id,
      execution: null,
      timestamp: 1,
      version: 1,
    });
    createCloudAgentNextClient.mockReset();
    createCloudAgentNextClient.mockImplementation(() => ({
      getSession: async () => runtime,
      getPreparationAttempts: async () => [],
    }));
    const uts = await createUtsBearerCallerForUser(user.id, {
      headers: { Authorization: `Bearer ${NATIVE_BEARER}` },
    });
    const result = await uts.cliSessionsV2.getWithRuntimeState({
      session_id: 'ses_native_uts_runtime_proc',
    });
    expect(result.runtimeState?.sessionId).toBe(runtime.sessionId);
    expect(createCloudAgentNextClient).toHaveBeenCalledWith(NATIVE_BEARER, {
      forwardedUtsBearer: true,
    });
  });

  it('returns first-page enrichment while forwarding the exact inbound Authorization', async () => {
    createCloudAgentNextClient.mockReset();
    createCloudAgentNextClient.mockImplementation(() => ({
      getSession: async () => ({
        sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        userId: user.id,
        latestEventId: 11,
      }),
      getPreparationAttempts: async () => [],
    }));
    fetchSessionMessagesPage.mockReset();
    fetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: 'ses_native_uts_runtime_proc',
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      sessionMetadata: null,
    });
    const uts = await createUtsBearerCallerForUser(user.id, {
      headers: { Authorization: `Bearer ${NATIVE_BEARER}` },
    });
    const page = await uts.cliSessionsV2.getSessionMessagesPage({
      session_id: 'ses_native_uts_runtime_proc',
    });
    expect(page.watermarkEventId).toBe(11);
    expect(createCloudAgentNextClient).toHaveBeenCalledWith(NATIVE_BEARER, {
      forwardedUtsBearer: true,
    });
  });

  it('fails closed when the native request has no bearer', async () => {
    const uts = await createUtsBearerCallerForUser(user.id, { headers: {} });
    await expect(
      uts.cliSessionsV2.getWithRuntimeState({ session_id: 'ses_native_uts_runtime_proc' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
