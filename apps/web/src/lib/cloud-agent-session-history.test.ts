const mockLimit = jest.fn();
const mockWhere = jest.fn();
const mockFrom = jest.fn();
const mockSelect = jest.fn();
const mockCreateCloudAgentNextClient = jest.fn();
const mockGetSessionMessagesPage = jest.fn();
const mockGenerateApiToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: (...args: unknown[]) => mockSelect(...args),
  },
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: (...args: unknown[]) => mockCreateCloudAgentNextClient(...args),
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: (...args: unknown[]) => mockGenerateApiToken(...args),
  TOKEN_EXPIRY: { fiveMinutes: 300 },
}));

import { fetchCloudAgentSessionHistory } from './cloud-agent-session-history';

const sessionId = `ses_${'a'.repeat(26)}`;
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';

function page(messages: unknown[], nextCursor: string | null, omittedItemCount = 0) {
  return {
    kind: 'success' as const,
    info: { id: sessionId },
    messages,
    nextCursor,
    omittedItemCount,
    updateCursor: 1,
    totalCostMicrodollars: null,
  };
}

function message(id: string) {
  return {
    info: {
      id,
      sessionID: sessionId,
      role: 'user' as const,
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'kilo', modelID: 'test' },
    },
    parts: [],
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  mockSelect.mockReturnValue({ from: mockFrom });
  mockFrom.mockReturnValue({ where: mockWhere });
  mockWhere.mockReturnValue({ limit: mockLimit });
  mockLimit.mockResolvedValue([{ id: 'owner-1', api_token_pepper: 'pepper' }]);
  mockGenerateApiToken.mockResolvedValue('owner-token');
  mockCreateCloudAgentNextClient.mockReturnValue({
    getSessionMessagesPage: mockGetSessionMessagesPage,
  });
});

it('reads every stored page and returns the pages oldest-first', async () => {
  mockGetSessionMessagesPage
    .mockResolvedValueOnce(
      page([message('msg_newer_a'), message('msg_newer_b')], 'older-cursor', 1)
    )
    .mockResolvedValueOnce(page([message('msg_older')], null, 2));

  await expect(
    fetchCloudAgentSessionHistory({
      ownerUserId: 'owner-1',
      organizationId: 'org-1',
      cloudAgentSessionId,
      kiloSessionId: sessionId,
    })
  ).resolves.toEqual({
    messages: [message('msg_older'), message('msg_newer_a'), message('msg_newer_b')],
    omittedItemCount: 3,
  });

  expect(mockGenerateApiToken).toHaveBeenCalledWith(
    { id: 'owner-1', api_token_pepper: 'pepper' },
    { tokenSource: 'cloud-agent', organizationId: 'org-1' },
    { expiresIn: 300 }
  );
  expect(mockGetSessionMessagesPage).toHaveBeenNthCalledWith(
    1,
    {
      sessionId: cloudAgentSessionId,
      kiloSessionId: sessionId,
      limit: 100,
      toolDisplay: 'preview',
    },
    'org-1',
    expect.objectContaining({ deadlineAt: expect.any(Number) })
  );
  expect(mockGetSessionMessagesPage).toHaveBeenNthCalledWith(
    2,
    {
      sessionId: cloudAgentSessionId,
      kiloSessionId: sessionId,
      limit: 100,
      toolDisplay: 'preview',
      cursor: 'older-cursor',
    },
    'org-1',
    expect.objectContaining({ deadlineAt: expect.any(Number) })
  );
});

it('does not read a legacy agent_ session or mint a token for it', async () => {
  await expect(
    fetchCloudAgentSessionHistory({
      ownerUserId: 'owner-1',
      organizationId: null,
      cloudAgentSessionId: 'agent_legacy',
      kiloSessionId: sessionId,
    })
  ).resolves.toBeNull();
  expect(mockSelect).not.toHaveBeenCalled();
  expect(mockGenerateApiToken).not.toHaveBeenCalled();
});

it('rejects when the worker page is unreadable', async () => {
  mockGetSessionMessagesPage.mockResolvedValueOnce({ kind: 'success' });

  await expect(
    fetchCloudAgentSessionHistory({
      ownerUserId: 'owner-1',
      organizationId: null,
      cloudAgentSessionId,
      kiloSessionId: sessionId,
    })
  ).rejects.toThrow('Unreadable Cloud Agent session history page');
});

it('replays a transient page read once', async () => {
  mockGetSessionMessagesPage
    .mockRejectedValueOnce(new Error('Session history is temporarily unavailable'))
    .mockResolvedValueOnce(page([message('msg_retried')], null));

  await expect(
    fetchCloudAgentSessionHistory({
      ownerUserId: 'owner-1',
      organizationId: null,
      cloudAgentSessionId,
      kiloSessionId: sessionId,
    })
  ).resolves.toEqual({ messages: [message('msg_retried')], omittedItemCount: 0 });
  expect(mockGetSessionMessagesPage).toHaveBeenCalledTimes(2);
});

it('rejects when the session disappears mid-read', async () => {
  mockGetSessionMessagesPage
    .mockResolvedValueOnce(page([message('msg_newer')], 'older-cursor'))
    .mockResolvedValueOnce(null);

  await expect(
    fetchCloudAgentSessionHistory({
      ownerUserId: 'owner-1',
      organizationId: null,
      cloudAgentSessionId,
      kiloSessionId: sessionId,
    })
  ).rejects.toThrow('Cloud Agent session history disappeared mid-read');
});
