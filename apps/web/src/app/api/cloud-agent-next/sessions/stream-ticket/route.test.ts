import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  verifyOrgOwnsSessionV2ByCloudAgentId,
  verifyUserOwnsSessionV2ByCloudAgentId,
} from '@/lib/cloud-agent/session-ownership';
import { signStreamTicket } from '@/lib/cloud-agent/stream-ticket';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: jest.fn(),
  verifyOrgOwnsSessionV2ByCloudAgentId: jest.fn(),
}));
jest.mock('@/lib/cloud-agent/stream-ticket', () => ({
  signStreamTicket: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedVerifyUser = jest.mocked(verifyUserOwnsSessionV2ByCloudAgentId);
const mockedVerifyOrg = jest.mocked(verifyOrgOwnsSessionV2ByCloudAgentId);
const mockedSign = jest.mocked(signStreamTicket);

const userId = `test-user-${randomUUID()}`;
const cloudAgentSessionId = `agent_${randomUUID()}`;
const kiloSessionId = `ses_${randomUUID()}`;
const organizationId = randomUUID();

type Credential = 'uts-bearer' | 'legacy';

function authenticateAs(credential: Credential) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id: userId } as User,
    authFailedResponse: null,
    ...(credential === 'uts-bearer' && { userBearerFamily: 'uts' as const }),
  });
}

function ticketRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost:3000/api/cloud-agent-next/sessions/stream-ticket', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const OWNED_SESSION = { kiloSessionId };

beforeEach(() => {
  jest.resetAllMocks();
  mockedVerifyUser.mockResolvedValue(OWNED_SESSION);
  mockedVerifyOrg.mockResolvedValue(OWNED_SESSION);
  mockedSign.mockResolvedValue({ ticket: 'signed-ticket', expiresAt: 1_800_000_000 });
});

describe('POST /api/cloud-agent-next/sessions/stream-ticket', () => {
  it('mints a personal ticket for a UTS read token on the caller-owned session', async () => {
    authenticateAs('uts-bearer');

    const response = await POST(ticketRequest({ cloudAgentSessionId }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticket: 'signed-ticket', expiresAt: 1_800_000_000 });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: { scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead },
    });
    expect(mockedVerifyUser).toHaveBeenCalledWith(expect.anything(), userId, cloudAgentSessionId);
    expect(mockedSign).toHaveBeenCalledWith({
      userId,
      kiloSessionId,
      cloudAgentSessionId,
    });
  });

  it('mints an organization ticket beside the organization ownership check', async () => {
    authenticateAs('uts-bearer');

    const response = await POST(ticketRequest({ cloudAgentSessionId, organizationId }));

    expect(response.status).toBe(200);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: {
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
        organizationId,
      },
    });
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      userId,
      cloudAgentSessionId
    );
    expect(mockedSign).toHaveBeenCalledWith({
      userId,
      kiloSessionId,
      cloudAgentSessionId,
      organizationId,
    });
  });

  it('refuses a session the caller does not own with 403', async () => {
    authenticateAs('uts-bearer');
    mockedVerifyUser.mockResolvedValue(null);

    const response = await POST(ticketRequest({ cloudAgentSessionId }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Session not found or access denied' });
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('refuses an organization session the organization does not own with 403', async () => {
    authenticateAs('uts-bearer');
    mockedVerifyOrg.mockResolvedValue(null);

    const response = await POST(ticketRequest({ cloudAgentSessionId, organizationId }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Organization does not own this session' });
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('passes a token refusal through without minting', async () => {
    // The bearer gate answers a token without the read scope with its own 403.
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'insufficient_scope' },
        { status: 403 }
      ),
    });

    const response = await POST(ticketRequest({ cloudAgentSessionId }));

    expect(response.status).toBe(403);
    expect(mockedVerifyUser).not.toHaveBeenCalled();
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('keeps the legacy caller path and response shape', async () => {
    authenticateAs('legacy');

    const response = await POST(ticketRequest({ cloudAgentSessionId }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticket: 'signed-ticket', expiresAt: 1_800_000_000 });
    expect(mockedVerifyUser).toHaveBeenCalledWith(expect.anything(), userId, cloudAgentSessionId);
  });

  it('answers an invalid body with 400 before authentication', async () => {
    const response = await POST(ticketRequest({ cloudAgentSessionId: '' }));

    expect(response.status).toBe(400);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });
});
