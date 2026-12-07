import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2, organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { KILO_EXTENSION_CLIENT_ID, KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import { SignJWT } from 'jose';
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
const createCloudAgentNextClient = jest.fn();
const fetchSessionMessagesPage = jest.fn();
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  ...jest.requireActual('@/lib/cloud-agent-next/cloud-agent-client'),
  createCloudAgentNextClient: (...args: unknown[]) => createCloudAgentNextClient(...args),
}));
jest.mock('@/lib/session-ingest-client', () => ({
  ...jest.requireActual('@/lib/session-ingest-client'),
  fetchSessionMessagesPage: (...args: unknown[]) => fetchSessionMessagesPage(...args),
}));

const PERSONAL_ID = 'ses_uts_personal_guard_01';
const ORG_ID = 'ses_uts_org_guard_01';
const TITLE = 'UTS guard fixture';

/**
 * A UTS-shaped personal bearer for one client. The test caller bypasses the HTTP gate, so the
 * claim only has to parse the way the verified token's claims do.
 */
async function personalBearer(userId: string, clientId: string): Promise<Record<string, string>> {
  const token = await new SignJWT({
    aud: 'kilo-api',
    sub: userId,
    client_id: clientId,
    scope: 'kilo-api:cloud-agent.sessions.read',
    env: 'development',
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
    .setIssuer('http://localhost:8800')
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(new Uint8Array(32));
  return { Authorization: `Bearer ${token}` };
}

let user: User;
let organization: Organization;
let fetchSpy: jest.SpyInstance;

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
      { session_id: PERSONAL_ID, kilo_user_id: user.id, title: TITLE, created_on_platform: 'cli' },
      {
        session_id: ORG_ID,
        kilo_user_id: user.id,
        organization_id: organization.id,
        title: TITLE,
        created_on_platform: 'cli',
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
      headers: await personalBearer(user.id, KILO_MOBILE_CLIENT_ID),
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
    const extensionToken = await personalBearer(user.id, KILO_EXTENSION_CLIENT_ID);
    const uts = await createUtsBearerCallerForUser(user.id, {
      headers: extensionToken,
      userBearerClientId: KILO_EXTENSION_CLIENT_ID,
    });
    fetchSpy = jest.spyOn(global, 'fetch');

    await expect(
      uts.activeSessions.list({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an SSO-required organization roster to a personal mobile token', async () => {
    const ssoOrganization = await createTestOrganization('UTS Personal Guards SSO Org', user.id, 0);
    await db
      .update(organizations)
      .set({ sso_domain: 'uts-personal-guards-sso.example' })
      .where(eq(organizations.id, ssoOrganization.id));

    const uts = await createUtsBearerCallerForUser(user.id, {
      headers: await personalBearer(user.id, KILO_MOBILE_CLIENT_ID),
      userBearerClientId: KILO_MOBILE_CLIENT_ID,
    });
    fetchSpy = jest.spyOn(global, 'fetch');

    await expect(
      uts.activeSessions.list({ organizationId: ssoOrganization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchSpy).not.toHaveBeenCalled();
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

  afterEach(() => {
    delete process.env.CLOUD_AGENT_RUNTIME_READ_TOKEN_ISSUER;
  });

  it('returns runtime state while forwarding the exact inbound Authorization', async () => {
    process.env.CLOUD_AGENT_RUNTIME_READ_TOKEN_ISSUER = 'uts';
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
    process.env.CLOUD_AGENT_FIRST_PAGE_READ_TOKEN_ISSUER = 'uts';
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
    process.env.CLOUD_AGENT_RUNTIME_READ_TOKEN_ISSUER = 'uts';
    const uts = await createUtsBearerCallerForUser(user.id, { headers: {} });
    await expect(
      uts.cliSessionsV2.getWithRuntimeState({ session_id: 'ses_native_uts_runtime_proc' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
