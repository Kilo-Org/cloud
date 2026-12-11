jest.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: jest.fn(),
  queryRetiringHostedSession: jest.fn(),
}));

jest.mock('./session-sync-summaries', () => ({
  lookupHostedSessionSummary: jest.fn(),
}));

import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  queryAccessibleCloudAgentSession,
  queryRetiringHostedSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { lookupHostedSessionSummary } from './session-sync-summaries';
import {
  verifyOrgOwnsSessionV2ByCloudAgentId,
  verifyUserOwnsSessionV2ByCloudAgentId,
} from './session-ownership';

const USER_ID = 'usr_owner';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const CLOUD_AGENT_SESSION_ID = 'workspace_12345678-1234-4234-9234-123456789abc';
const KILO_SESSION_ID = 'ses_12345678901234567890123456';
const db = {} as never;

const queryAccessible = jest.mocked(queryAccessibleCloudAgentSession);
const queryRetiring = jest.mocked(queryRetiringHostedSession);
const lookupSummary = jest.mocked(lookupHostedSessionSummary);

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionID: KILO_SESSION_ID,
    tenant: { type: 'user', id: USER_ID },
    cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
    ...overrides,
  } as SessionSummary;
}

beforeEach(() => {
  jest.clearAllMocks();
  queryAccessible.mockResolvedValue(null);
  queryRetiring.mockResolvedValue(false);
});

describe('verifyUserOwnsSessionV2ByCloudAgentId', () => {
  it('resolves a rowless personal hosted chat from its Session Sync summary', async () => {
    lookupSummary.mockResolvedValue({ ok: true, value: summary() });

    await expect(
      verifyUserOwnsSessionV2ByCloudAgentId(db, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toEqual({ kiloSessionId: KILO_SESSION_ID });
    expect(lookupSummary).toHaveBeenCalledWith(
      { userId: USER_ID, organizationId: null },
      { cloudAgentSessionId: CLOUD_AGENT_SESSION_ID }
    );
  });

  it('refuses a summary in another tenant', async () => {
    lookupSummary.mockResolvedValue({
      ok: true,
      value: summary({ tenant: { type: 'organization', id: ORGANIZATION_ID } }),
    });

    await expect(
      verifyUserOwnsSessionV2ByCloudAgentId(db, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toBeNull();
  });

  it('refuses a summary whose Cloud Agent id does not match the request', async () => {
    lookupSummary.mockResolvedValue({
      ok: true,
      value: summary({ cloudAgentSessionId: 'workspace_other' }),
    });

    await expect(
      verifyUserOwnsSessionV2ByCloudAgentId(db, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toBeNull();
  });

  it('refuses when the chat belongs to a workspace whose deletion has started', async () => {
    lookupSummary.mockResolvedValue({ ok: true, value: summary() });
    queryRetiring.mockResolvedValue(true);

    await expect(
      verifyUserOwnsSessionV2ByCloudAgentId(db, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toBeNull();
    expect(queryRetiring).toHaveBeenCalledWith(db, {
      kiloUserId: USER_ID,
      kiloSessionId: KILO_SESSION_ID,
      organizationId: null,
    });
  });

  it('refuses when Session Sync cannot answer', async () => {
    lookupSummary.mockResolvedValue({
      ok: false,
      failure: { reason: 'transport_error', status: null },
    });

    await expect(
      verifyUserOwnsSessionV2ByCloudAgentId(db, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toBeNull();
  });
});

describe('verifyOrgOwnsSessionV2ByCloudAgentId', () => {
  it('resolves a rowless organization hosted chat from the summary', async () => {
    lookupSummary.mockResolvedValue({
      ok: true,
      value: summary({ tenant: { type: 'organization', id: ORGANIZATION_ID } }),
    });

    await expect(
      verifyOrgOwnsSessionV2ByCloudAgentId(db, ORGANIZATION_ID, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toEqual({ kiloSessionId: KILO_SESSION_ID });
  });

  it('refuses a personal summary on the organization route', async () => {
    lookupSummary.mockResolvedValue({ ok: true, value: summary() });

    await expect(
      verifyOrgOwnsSessionV2ByCloudAgentId(db, ORGANIZATION_ID, USER_ID, CLOUD_AGENT_SESSION_ID)
    ).resolves.toBeNull();
  });
});
