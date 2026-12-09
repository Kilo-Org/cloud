/**
 * The hosted arm of the chat list and search must use the same tenant scope as the SQL arm: a
 * personal-only UTS bearer never sees organization rows, and a web caller with no organization
 * filter sees every tenant. The detail read prefers the Session Sync title.
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const mockCandidates = jest.fn();
const mockLookupSummary = jest.fn();

jest.mock('@/lib/cloud-agent/session-sync-summaries', () => ({
  hostedSummariesConfigured: () => true,
  logHostedSummaryFallback: jest.fn(),
  listHostedSessionSummaries: jest.fn(),
  getHostedSessionSummaries: jest.fn(),
  lookupHostedSessionSummary: (...args: Parameters<typeof mockLookupSummary>) =>
    mockLookupSummary(...args),
}));

jest.mock('@/lib/cloud-agent/hosted-session-rows', () => {
  const actual = jest.requireActual('@/lib/cloud-agent/hosted-session-rows') as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    readHostedSessionCandidates: (...args: Parameters<typeof mockCandidates>) =>
      mockCandidates(...args),
  };
});

import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { cli_sessions_v2, type Organization, type User } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';

const PERSONAL_SESSION = 'ses_11111111111111111111111111';
const ORG_SESSION = 'ses_22222222222222222222222222';
const PERSONAL_CLOUD = 'workspace_11111111-1111-4111-8111-111111111111';
const ORG_CLOUD = 'workspace_22222222-2222-4222-8222-222222222222';

let user: User;
let organization: Organization;

function summary(sessionID: string, cloudAgentSessionId: string, tenant: object, title: string) {
  return {
    sessionID,
    tenant,
    title,
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    cloudAgentSessionId,
    createdOnPlatform: 'cloud-agent-web',
  };
}

function candidate(sessionID: string, cloudAgentSessionId: string, tenant: object, title: string) {
  return {
    summary: summary(sessionID, cloudAgentSessionId, tenant, title),
    worktreeId: null,
    gitUrl: null,
    gitBranch: null,
    run: undefined,
    pr: null,
  };
}

const personalCandidate = () =>
  candidate(PERSONAL_SESSION, PERSONAL_CLOUD, { type: 'user', id: user.id }, 'Hosted personal');
const organizationCandidate = () =>
  candidate(ORG_SESSION, ORG_CLOUD, { type: 'organization', id: organization.id }, 'Hosted org');

beforeAll(async () => {
  user = await insertTestUser({
    google_user_email: 'cli-sessions-hosted-scope@example.com',
    google_user_name: 'Hosted Scope User',
  });
  organization = await createTestOrganization('hosted-scope', user.id, 0);
  await addUserToOrganization(organization.id, user.id, 'member');
});

beforeEach(async () => {
  mockCandidates.mockReset();
  mockLookupSummary.mockReset();
  await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.kilo_user_id, [user.id]));
  await db.insert(cli_sessions_v2).values([
    {
      session_id: PERSONAL_SESSION,
      cloud_agent_session_id: PERSONAL_CLOUD,
      kilo_user_id: user.id,
      organization_id: null,
      title: 'Legacy personal',
      created_on_platform: 'cloud-agent-web',
    },
    {
      session_id: ORG_SESSION,
      cloud_agent_session_id: ORG_CLOUD,
      kilo_user_id: user.id,
      organization_id: organization.id,
      title: 'Legacy org',
      created_on_platform: 'cloud-agent-web',
    },
  ]);
  mockCandidates.mockImplementation(
    async (_database: unknown, query: { organizationId: string | null | undefined }) => ({
      ok: true,
      candidates:
        query.organizationId === null
          ? [personalCandidate()]
          : query.organizationId === undefined
            ? [personalCandidate(), organizationCandidate()]
            : [organizationCandidate()],
    })
  );
});

afterEach(async () => {
  await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
});

describe('hosted list and search tenant scope', () => {
  it('lists only personal hosted rows for a UTS bearer', async () => {
    const caller = await createUtsBearerCallerForUser(user.id);
    const result = await caller.cliSessionsV2.list({ organizationId: undefined });
    expect(mockCandidates).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCandidates.mock.calls[0]?.[1])).toContain('"organizationId":null');
    expect(result.cliSessions.map(row => row.session_id)).toEqual([PERSONAL_SESSION]);
  });

  it('searches only personal hosted rows for a UTS bearer', async () => {
    const caller = await createUtsBearerCallerForUser(user.id);
    const result = await caller.cliSessionsV2.search({ search_string: 'Hosted' });
    expect(result.results.map(row => row.session_id)).toEqual([PERSONAL_SESSION]);
    expect(mockCandidates).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: null, search: 'hosted' })
    );
  });

  it('lists every tenant for a web caller with no organization filter', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.cliSessionsV2.list({ organizationId: undefined });
    expect(result.cliSessions.map(row => row.session_id).sort()).toEqual(
      [PERSONAL_SESSION, ORG_SESSION].sort()
    );
    expect(mockCandidates).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: undefined })
    );
  });

  it('returns no rows for an empty search needle', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.cliSessionsV2.search({ search_string: '#' });
    expect(result.results).toEqual([]);
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  it('prefers the Session Sync title in the detail read', async () => {
    mockLookupSummary.mockImplementation(
      async (scope: { organizationId: string | null }, identity: { sessionId?: string }) =>
        identity.sessionId === ORG_SESSION && scope.organizationId === organization.id
          ? {
              ok: true,
              value: summary(
                ORG_SESSION,
                ORG_CLOUD,
                {
                  type: 'organization',
                  id: organization.id,
                },
                'Session Sync org title'
              ),
            }
          : { ok: true, value: null }
    );
    const caller = await createCallerForUser(user.id);
    await expect(caller.cliSessionsV2.get({ session_id: ORG_SESSION })).resolves.toMatchObject({
      title: 'Session Sync org title',
    });
  });

  it('merges mixed pages across both sources', async () => {
    await db.insert(cli_sessions_v2).values([
      {
        session_id: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Local one',
        created_on_platform: 'cli',
      },
      {
        session_id: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Local two',
        created_on_platform: 'cli',
      },
    ]);
    const caller = await createCallerForUser(user.id);
    const first = await caller.cliSessionsV2.list({ organizationId: null, limit: 2 });
    expect(first.cliSessions).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await caller.cliSessionsV2.list({
      organizationId: null,
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.cliSessions.length).toBeGreaterThan(0);
    const ids = [...first.cliSessions, ...second.cliSessions].map(row => row.session_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(PERSONAL_SESSION);
  });
});
