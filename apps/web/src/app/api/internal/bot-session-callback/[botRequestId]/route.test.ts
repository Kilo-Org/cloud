import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import {
  LEGACY_BOT_CALLBACK_TOKEN_CUTOFF_MS,
  deriveBotCallbackProof,
} from '@/lib/bot/callback-token';
import type { authorizeInternalServiceRequest as AuthorizeInternalServiceRequest } from '@/lib/internal-api-auth';

const BOT_CALLBACK_SECRET = 'callback-secret';
const BOT_CALLBACK_TOKEN_SCOPE = 'bot-session-callback';

async function botCallbackToken(botRequestId: string, secret = BOT_CALLBACK_SECRET) {
  return deriveCallbackToken({
    secret,
    scope: BOT_CALLBACK_TOKEN_SCOPE,
    resourceParts: [botRequestId],
  });
}

function legacyBotCallbackToken(botRequestId: string, secret = BOT_CALLBACK_SECRET) {
  return createHmac('sha256', secret).update(`bot-callback:${botRequestId}`).digest('hex');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const afterCallbacks: Array<() => Promise<void> | void> = [];
const mockMarkTerminal = jest.fn<Promise<boolean>, [unknown]>(async () => true);
const mockStsAdmission = { enabled: false };
jest.mock('@/lib/internal-api-auth', () => {
  const actual = jest.requireActual('@/lib/internal-api-auth') as {
    authorizeInternalServiceRequest: typeof AuthorizeInternalServiceRequest;
  };
  return {
    ...actual,
    authorizeInternalServiceRequest: (
      ...args: Parameters<typeof actual.authorizeInternalServiceRequest>
    ) =>
      mockStsAdmission.enabled
        ? Promise.resolve({ credential: 'sts' as const, scope: 'test-scope' })
        : actual.authorizeInternalServiceRequest(...args),
  };
});
const mockUpdateValues: Array<Record<string, unknown>> = [];
const mockUpdateWhereConditions: unknown[] = [];
const mockBotInitialize = jest.fn();
const mockGetPlatformIntegration = jest.fn();
const mockStartProcessingIndicator = jest.fn();
const mockStopIndicator = jest.fn(async (_options: { handedOff?: boolean }) => {});
const mockThreadStartTyping = jest.fn(async () => {});
const mockStartOrganizationRoleLookup = jest.fn<Promise<unknown> | undefined, unknown[]>();
const mockAuthorizeGitLabProject = jest.fn();
const mockGitLabInstanceUrlFromIntegration = jest.fn();
const mockIsPlatformIntegrationHealthy = jest.fn();
const mockGetIntegrationForOrganization = jest.fn();
const mockWithAuthContext = jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) => await fn());
let platformIntegrationId: string | null = '00000000-0000-4000-8000-000000000002';
let requestUserMessage = 'Fix the flaky test';
let requestCreatedAt: string | Date = '2026-09-07T00:00:00.000Z';

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (callback: () => Promise<void> | void) => afterCallbacks.push(callback),
}));
beforeEach(() => {
  process.env.CALLBACK_TOKEN_SECRET = BOT_CALLBACK_SECRET;
  mockStsAdmission.enabled = false;
});
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              id: '00000000-0000-4000-8000-000000000001',
              status: 'pending',
              created_at: requestCreatedAt,
              cloud_agent_session_id: 'session-1',
              platform_integration_id: platformIntegrationId,
              platform_thread_id: 'github:thread',
              platform_message_id: 'message-1',
              platform: 'github',
              created_by: 'user-1',
              user_message: requestUserMessage,
              steps: [],
            },
          ],
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mockUpdateValues.push(values);
        return {
          where: (condition: unknown) => {
            mockUpdateWhereConditions.push(condition);
            return { returning: async () => [{ id: 'request-1' }] };
          },
        };
      },
    }),
  },
}));
jest.mock('@/lib/bot/cloud-agent-session-groups', () => ({
  getBotRequestCloudAgentSession: jest.fn(async () => ({
    cloud_agent_session_id: 'session-1',
    status: 'pending',
  })),
  tryClaimBotRequestCloudAgentSessionGroupContinuation: jest.fn(async () => ({
    status: 'claimed',
    sessions: [],
  })),
}));
jest.mock('@/lib/bot/request-logging', () => ({
  markBotRequestCloudAgentSessionTerminalStrict: (input: unknown) => mockMarkTerminal(input),
}));
jest.mock('@/lib/bot/platform-helpers', () => {
  class PlatformIntegrationUnavailableError extends Error {}
  class PlatformIntegrationNotFoundError extends Error {}
  return {
    PlatformIntegrationUnavailableError,
    PlatformIntegrationNotFoundError,
    getPlatformIntegrationById: (...args: unknown[]) => mockGetPlatformIntegration(...args),
    isBotUserAccountAvailable: jest.fn(() => true),
    canKiloUserAccessPlatformIntegration: jest.fn(async () => true),
    startBotAccessOrganizationRoleLookup: (...args: unknown[]) =>
      mockStartOrganizationRoleLookup(...args),
  };
});
jest.mock('@/lib/bot', () => {
  const bot = {
    initialize: (...args: unknown[]) => mockBotInitialize(...args),
    thread: jest.fn(() => ({ id: 'thread' })),
  };
  return { getBot: async () => bot, bot };
});
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: async () => ({
    withAuthContext: (params: { fn: () => Promise<unknown> }) => mockWithAuthContext(params),
    startProcessingIndicator: (...args: unknown[]) => mockStartProcessingIndicator(...args),
  }),
}));
jest.mock('@/lib/bot/gitlab-project-permission', () => ({
  authorizeGitLabProject: (...args: unknown[]) => mockAuthorizeGitLabProject(...args),
}));
jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  gitLabInstanceUrlFromIntegration: (...args: unknown[]) =>
    mockGitLabInstanceUrlFromIntegration(...args),
}));
jest.mock('@/lib/integrations/core/health', () => ({
  isPlatformIntegrationHealthy: (...args: unknown[]) => mockIsPlatformIntegrationHealthy(...args),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOrganization: (...args: unknown[]) => mockGetIntegrationForOrganization(...args),
}));
jest.mock('@/lib/bot/agent-runner', () => ({ runBotAgent: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { GitHubRuntimeAuthorizationError } from '@/lib/integrations/github/runtime-authorization';
import type { BotRequestCloudAgentSession } from '@kilocode/db/schema';
import {
  getBotRequestCloudAgentSession,
  tryClaimBotRequestCloudAgentSessionGroupContinuation,
} from '@/lib/bot/cloud-agent-session-groups';
import { runBotAgent } from '@/lib/bot/agent-runner';
import {
  PlatformIntegrationUnavailableError,
  canKiloUserAccessPlatformIntegration,
  isBotUserAccountAvailable,
} from '@/lib/bot/platform-helpers';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { captureException } from '@sentry/nextjs';
import type { PlatformBot } from '@/lib/bot';
import { MAX_ITERATIONS } from '@/lib/bot/constants';

beforeEach(() => {
  afterCallbacks.length = 0;
  mockUpdateValues.length = 0;
  mockUpdateWhereConditions.length = 0;
  mockMarkTerminal.mockReset();
  mockMarkTerminal.mockImplementation(async () => true);
  jest.mocked(getBotRequestCloudAgentSession).mockResolvedValue({
    cloud_agent_session_id: 'session-1',
    status: 'running',
  } as BotRequestCloudAgentSession);
  jest.mocked(tryClaimBotRequestCloudAgentSessionGroupContinuation).mockReset();
  jest.mocked(tryClaimBotRequestCloudAgentSessionGroupContinuation).mockResolvedValue({
    status: 'claimed',
    sessions: [],
  });
  mockBotInitialize.mockClear();
  platformIntegrationId = '00000000-0000-4000-8000-000000000002';
  requestCreatedAt = '2026-09-07T00:00:00.000Z';
  mockGetPlatformIntegration.mockRejectedValue(
    new PlatformIntegrationUnavailableError('disconnected')
  );
  mockBotInitialize.mockClear();
  mockGetPlatformIntegration.mockClear();
  mockStartProcessingIndicator.mockClear();
  mockStopIndicator.mockClear();
  mockThreadStartTyping.mockClear();
  mockStartOrganizationRoleLookup.mockReset();
  mockStartOrganizationRoleLookup.mockReturnValue(undefined);
  mockAuthorizeGitLabProject.mockReset();
  mockAuthorizeGitLabProject.mockResolvedValue({ allowed: true });
  mockGitLabInstanceUrlFromIntegration.mockReset();
  mockGitLabInstanceUrlFromIntegration.mockReturnValue('https://gitlab.com');
  mockIsPlatformIntegrationHealthy.mockReset();
  mockIsPlatformIntegrationHealthy.mockReturnValue(true);
  mockGetIntegrationForOrganization.mockReset();
  mockGetIntegrationForOrganization.mockResolvedValue({
    id: '00000000-0000-4000-8000-000000000003',
    platform: 'gitlab',
    owned_by_organization_id: 'org-1',
    metadata: { gitlab_instance_url: 'https://gitlab.com' },
  });
  mockWithAuthContext.mockClear();
  mockWithAuthContext.mockImplementation(
    async ({ fn }: { fn: () => Promise<unknown> }) => await fn()
  );
  mockStartProcessingIndicator.mockResolvedValue(mockStopIndicator);
});

describe('completed callback continuation', () => {
  const mockPost = jest.fn(async (_message: { markdown: string }) => ({ id: 'posted-message' }));
  const mockFetchMessage = jest.fn();
  const sessions = new Map<string, BotRequestCloudAgentSession>();
  let claimed: boolean;
  let consoleLog: jest.SpyInstance;
  let consoleError: jest.SpyInstance;

  function addSession(id = 'session-1') {
    const session = {
      cloud_agent_session_id: id,
      status: 'running',
      final_message: null,
      final_message_error: null,
      github_repo: `org/${id}`,
      mode: 'code',
    } as BotRequestCloudAgentSession;
    sessions.set(id, session);
    return session;
  }

  async function deliver(payload: Record<string, unknown>, currentStep = 1) {
    const botRequestId = '00000000-0000-4000-8000-000000000001';
    const token = await botCallbackToken(botRequestId);
    const request = new NextRequest(`https://example.test/callback?currentStep=${currentStep}`, {
      method: 'POST',
      headers: { 'X-Bot-Callback-Token': token, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'completed',
        cloudAgentSessionId: 'session-1',
        executionId: 'execution-1',
        ...payload,
      }),
    });
    const { POST } = await import('./route');
    expect((await POST(request, { params: Promise.resolve({ botRequestId }) })).status).toBe(200);
    await Promise.all(afterCallbacks.splice(0).map(callback => callback()));
  }

  beforeEach(() => {
    sessions.clear();
    claimed = false;
    mockStsAdmission.enabled = false;
    requestUserMessage = 'Fix the flaky test';
    mockPost.mockClear();
    mockFetchMessage.mockReset();
    mockBotInitialize.mockClear();
    mockGetPlatformIntegration.mockClear();
    mockStartProcessingIndicator.mockClear();
    mockStopIndicator.mockClear();
    mockThreadStartTyping.mockClear();
    consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(captureException).mockClear();
    mockGetPlatformIntegration.mockResolvedValue({ id: platformIntegrationId, platform: 'github' });
    const bot = jest.requireMock<{ bot: PlatformBot<'github'> }>('@/lib/bot').bot;
    jest.mocked(bot.thread).mockReturnValue({
      id: 'thread',
      post: mockPost,
      startTyping: mockThreadStartTyping,
      adapter: { fetchMessage: mockFetchMessage },
    } as unknown as ReturnType<typeof bot.thread>);
    jest
      .mocked(findUserById)
      .mockResolvedValue({ id: 'user-1' } as Awaited<ReturnType<typeof findUserById>>);
    jest.mocked(runBotAgent).mockReset();
    jest.mocked(runBotAgent).mockResolvedValue({
      finalText: 'Bot synthesized response',
      startedCloudAgentSession: false,
      collectedSteps: [],
      responseTimeMs: 1,
    });
    jest
      .mocked(getBotRequestCloudAgentSession)
      .mockImplementation(async params => sessions.get(params.cloudAgentSessionId));
    mockMarkTerminal.mockImplementation(async input => {
      const params = input as {
        cloudAgentSessionId: string;
        status: BotRequestCloudAgentSession['status'];
        errorMessage?: string;
        finalMessage?: string;
        resultError?: string;
      };
      const session = sessions.get(params.cloudAgentSessionId);
      if (session) {
        session.status = params.status;
        session.error_message = params.errorMessage ?? null;
        if (
          params.finalMessage !== undefined &&
          !session.final_message &&
          !session.final_message_error
        ) {
          session.final_message = params.finalMessage;
          session.final_message_error = params.resultError ?? null;
        }
      }
      return true;
    });
    jest.mocked(tryClaimBotRequestCloudAgentSessionGroupContinuation).mockClear();
    jest
      .mocked(tryClaimBotRequestCloudAgentSessionGroupContinuation)
      .mockImplementation(async () => {
        const rows = [...sessions.values()];
        const waitingSessions = rows.filter(session => session.status === 'running');
        if (waitingSessions.length > 0) return { status: 'waiting', sessions: rows };
        const missingResults = rows.filter(
          session =>
            session.status === 'completed' && !session.final_message && !session.final_message_error
        );
        if (missingResults.length > 0) return { status: 'waiting', sessions: rows };
        if (claimed) return { status: 'already-claimed', sessions: rows };
        claimed = true;
        return { status: 'claimed', sessions: rows };
      });
  });

  afterEach(() => {
    consoleLog.mockRestore();
    consoleError.mockRestore();
  });

  test('continues completed callbacks without allowing new Cloud Agent sessions', async () => {
    addSession();
    await deliver({ lastAssistantMessageText: 'Completed the requested work.' });

    expect(runBotAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        allowSpawnCloudAgentSession: false,
      })
    );
    const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
    expect(prompt).toContain('ask the user to confirm');
    expect(prompt).toContain('Do not start a new Cloud Agent session');
  });

  test('continues missing summary with labeled partial evidence', async () => {
    addSession();
    await deliver({ recentActivity: 'Assistant: changed a file\nTool: test (completed)' });
    expect(runBotAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        completedStepCount: 1,
        prompt: expect.stringContaining(
          'Partial activity evidence (not a final response or proof of success'
        ),
      })
    );
    expect(jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt).toContain(
      'Assistant: changed a file'
    );
    expect(mockPost).toHaveBeenCalledWith({ markdown: 'Bot synthesized response' });
    expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'completed' }));
    expect(mockMarkTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        finalMessage: expect.stringContaining('Partial activity evidence'),
        resultError: 'missing-final-summary',
      })
    );
  });

  test.each([undefined, '', '  \n', 7, {}, ['activity'], 'x'.repeat(12_001)])(
    'discards invalid or empty activity without breaking delivery (%p)',
    async activity => {
      addSession();
      await deliver({ recentActivity: activity, lastAssistantMessageText: '  \n' });
      expect(runBotAgent).toHaveBeenCalledTimes(1);
      const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
      expect(prompt).toContain('final summary is unavailable');
      expect(prompt).toContain('No partial activity evidence was provided.');
      expect(prompt).not.toContain('<cloud_agent_partial_activity>');
      expect(mockUpdateValues).not.toContainEqual(expect.objectContaining({ status: 'error' }));
    }
  );

  test('accepts activity at the exact character bound', async () => {
    addSession();
    await deliver({ recentActivity: 'x'.repeat(12_000) });
    expect(jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt).toContain('x'.repeat(12_000));
  });

  test('stores unknown non-empty callback statuses as failed', async () => {
    addSession();
    await deliver({ status: 'mystery' });
    expect(mockMarkTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'Unknown callback status: mystery',
      })
    );
  });

  test('continues an old payload without any summary or activity', async () => {
    addSession();
    await deliver({});
    expect(runBotAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('No partial activity evidence was provided.'),
      })
    );
    expect(mockUpdateValues).not.toContainEqual(expect.objectContaining({ status: 'error' }));
  });

  test('posts the genuine final response at the iteration limit', async () => {
    addSession();
    await deliver(
      { lastAssistantMessageText: 'genuine final summary', recentActivity: 'ignored evidence' },
      MAX_ITERATIONS
    );
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledWith({
      markdown: expect.stringContaining('genuine final summary'),
    });
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('ignored evidence');
  });

  test('awaits all siblings, retains fallback evidence, and continues only once', async () => {
    addSession();
    addSession('session-2');
    await deliver({ recentActivity: 'partial sibling evidence' });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(tryClaimBotRequestCloudAgentSessionGroupContinuation).toHaveBeenCalledTimes(1);
    expect(mockGetPlatformIntegration).not.toHaveBeenCalled();
    await deliver({
      cloudAgentSessionId: 'session-2',
      lastAssistantMessageText: 'genuine sibling summary',
    });
    expect(runBotAgent).toHaveBeenCalledTimes(1);
    const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
    expect(prompt).toContain('partial sibling evidence');
    expect(prompt).toContain('genuine sibling summary');
    await deliver({
      cloudAgentSessionId: 'session-2',
      lastAssistantMessageText: 'duplicate summary',
    });
    expect(runBotAgent).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  test('posts only a missing-summary notice at the iteration limit', async () => {
    addSession();
    await deliver({ recentActivity: 'PRIVATE RAW ACTIVITY' }, MAX_ITERATIONS);
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledWith({
      markdown: expect.stringContaining(
        'session-1 completed, but its final summary is unavailable'
      ),
    });
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE RAW ACTIVITY');
    expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'completed' }));
  });

  test('posts genuine sibling results normally at the iteration limit without fallback activity', async () => {
    addSession();
    addSession('session-2');
    await deliver({ recentActivity: 'PRIVATE RAW ACTIVITY' }, MAX_ITERATIONS);
    await deliver(
      { cloudAgentSessionId: 'session-2', lastAssistantMessageText: 'genuine sibling summary' },
      MAX_ITERATIONS
    );
    const markdown = mockPost.mock.calls[0]?.[0];
    expect(markdown).toEqual({ markdown: expect.stringContaining('genuine sibling summary') });
    expect(JSON.stringify(markdown)).toContain(
      'session-1 completed, but its final summary is unavailable'
    );
    expect(JSON.stringify(markdown)).not.toContain('PRIVATE RAW ACTIVITY');
  });

  test.each([
    [
      'the requester account is unavailable',
      () => jest.mocked(isBotUserAccountAvailable).mockReturnValueOnce(false),
    ],
    [
      'integration access is revoked',
      () => jest.mocked(canKiloUserAccessPlatformIntegration).mockResolvedValueOnce(false),
    ],
  ])('fails callback cleanly when %s', async (_label, revoke) => {
    addSession();
    revoke();

    await deliver({ lastAssistantMessageText: 'genuine final summary' });

    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message: expect.not.stringMatching(/blocked|disabled/i),
      })
    );
    expect(mockPost).toHaveBeenCalledWith({
      markdown: expect.not.stringMatching(/blocked|disabled/i),
    });
  });

  test('does not publish Cloud Agent results at MAX_ITERATIONS when access is revoked', async () => {
    addSession();
    jest.mocked(canKiloUserAccessPlatformIntegration).mockResolvedValueOnce(false);

    await deliver({ lastAssistantMessageText: 'PRIVATE FINAL SUMMARY' }, MAX_ITERATIONS);

    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message:
          'Your Kilo account can no longer continue this request. Mention Kilo again to reconnect your account.',
      })
    );
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE FINAL SUMMARY');
  });

  test('does not publish completed results when GitLab project access is denied', async () => {
    const session = addSession();
    session.gitlab_project = 'group/project';
    mockGetPlatformIntegration.mockResolvedValue({
      id: platformIntegrationId,
      platform: 'github',
      owned_by_organization_id: 'org-1',
    });
    mockAuthorizeGitLabProject.mockResolvedValue({
      allowed: false,
      markdown: 'No access',
    });

    await deliver({ lastAssistantMessageText: 'PRIVATE GITLAB SUMMARY' });

    expect(mockAuthorizeGitLabProject).toHaveBeenCalledWith({
      project: 'group/project',
      projectInstanceUrl: 'https://gitlab.com',
      organizationOwned: true,
      requesterUserId: 'user-1',
    });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE GITLAB SUMMARY');
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message:
          'Your Kilo account can no longer continue this request. Mention Kilo again to reconnect your account.',
      })
    );
  });

  test.each([
    ['MAX_ITERATIONS', { lastAssistantMessageText: 'PRIVATE GITLAB SUMMARY' }, MAX_ITERATIONS],
    ['failed callback', { status: 'failed', errorMessage: 'PRIVATE GITLAB FAILURE' }, 1],
    ['interrupted callback', { status: 'interrupted', errorMessage: 'PRIVATE GITLAB FAILURE' }, 1],
    ['sibling failure', {}, 1],
  ])(
    'does not publish %s when GitLab project access is denied',
    async (_label, payload, currentStep) => {
      const session = addSession();
      session.gitlab_project = 'group/project';
      if (_label === 'sibling failure') {
        const sibling = addSession('session-2');
        sibling.status = 'failed';
        sibling.error_message = 'PRIVATE SIBLING FAILURE';
      }
      mockGetPlatformIntegration.mockResolvedValue({
        id: platformIntegrationId,
        platform: 'github',
        owned_by_organization_id: 'org-1',
      });
      mockAuthorizeGitLabProject.mockResolvedValue({
        allowed: false,
        markdown: 'No access',
      });

      await deliver(payload, currentStep);

      expect(runBotAgent).not.toHaveBeenCalled();
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockPost.mock.calls)).not.toMatch(/PRIVATE/);
      expect(mockUpdateValues).toContainEqual(
        expect.objectContaining({
          status: 'error',
          error_message:
            'Your Kilo account can no longer continue this request. Mention Kilo again to reconnect your account.',
        })
      );
    }
  );

  test('finalizes the request when the GitLab project lookup fails during continuation', async () => {
    const session = addSession();
    session.gitlab_project = 'group/project';
    mockGetPlatformIntegration.mockResolvedValue({
      id: platformIntegrationId,
      platform: 'github',
      owned_by_organization_id: 'org-1',
    });
    mockAuthorizeGitLabProject.mockRejectedValue(new Error('gitlab unavailable'));

    await deliver({ lastAssistantMessageText: 'PRIVATE GITLAB SUMMARY' });

    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message:
          'Cloud Agent callback processing is temporarily unavailable. Please try again later.',
      })
    );
    expect(mockPost).toHaveBeenCalledWith({
      markdown:
        'Cloud Agent callback processing is temporarily unavailable. Please try again later.',
    });
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE GITLAB SUMMARY');
  });

  test('still publishes when organization GitLab project access is allowed', async () => {
    const session = addSession();
    session.gitlab_project = 'group/project';
    mockGetPlatformIntegration.mockResolvedValue({
      id: platformIntegrationId,
      platform: 'github',
      owned_by_organization_id: 'org-1',
    });

    await deliver({ lastAssistantMessageText: 'genuine final summary' });

    expect(mockAuthorizeGitLabProject).toHaveBeenCalledTimes(1);
    expect(runBotAgent).toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledWith({ markdown: 'Bot synthesized response' });
  });

  test('does not publish persistence failure details when GitLab project access is denied', async () => {
    const session = addSession();
    session.gitlab_project = 'group/project';
    mockMarkTerminal.mockRejectedValueOnce(new Error('database failure'));
    mockGetPlatformIntegration.mockResolvedValue({
      id: platformIntegrationId,
      platform: 'github',
      owned_by_organization_id: 'org-1',
    });
    mockAuthorizeGitLabProject.mockResolvedValue({
      allowed: false,
      markdown: 'No access',
    });

    await deliver({ lastAssistantMessageText: 'PRIVATE GITLAB SUMMARY' });

    expect(mockAuthorizeGitLabProject).toHaveBeenCalledWith({
      project: 'group/project',
      projectInstanceUrl: 'https://gitlab.com',
      organizationOwned: true,
      requesterUserId: 'user-1',
    });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message:
          'Your Kilo account can no longer continue this request. Mention Kilo again to reconnect your account.',
      })
    );
  });

  test('reports the persistence failure when the GitLab project lookup temporarily fails', async () => {
    const session = addSession();
    session.gitlab_project = 'group/project';
    mockMarkTerminal.mockRejectedValueOnce(new Error('database failure'));
    mockGetPlatformIntegration.mockResolvedValue({
      id: platformIntegrationId,
      platform: 'github',
      owned_by_organization_id: 'org-1',
    });
    mockAuthorizeGitLabProject.mockRejectedValue(new Error('gitlab unavailable'));

    await deliver({ lastAssistantMessageText: 'PRIVATE GITLAB SUMMARY' });

    expect(mockPost).toHaveBeenCalledWith({
      markdown: 'Cloud Agent callback processing failed while saving session state.',
    });
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message: 'Cloud Agent callback processing failed while saving session state.',
      })
    );
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE GITLAB SUMMARY');
  });

  test('does not publish failed sibling errors when access is revoked', async () => {
    addSession();
    const failed = addSession('session-2');
    failed.status = 'failed';
    failed.error_message = 'PRIVATE SIBLING FAILURE';
    jest.mocked(isBotUserAccountAvailable).mockReturnValueOnce(false);

    await deliver({});

    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'error' }));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE SIBLING FAILURE');
  });

  test.each(['failed', 'interrupted'] as const)(
    'does not publish %s callback errors when access is revoked',
    async status => {
      addSession();
      jest.mocked(canKiloUserAccessPlatformIntegration).mockResolvedValueOnce(false);

      await deliver({ status, errorMessage: 'PRIVATE EXECUTION FAILURE' });

      expect(runBotAgent).not.toHaveBeenCalled();
      expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'error' }));
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockPost.mock.calls)).not.toContain('PRIVATE EXECUTION FAILURE');
    }
  );

  test('skips posting a duplicate thread reply when continuation.replyAlreadyPosted is true', async () => {
    addSession();
    jest.mocked(runBotAgent).mockResolvedValueOnce({
      finalText: '',
      replyAlreadyPosted: true,
      startedCloudAgentSession: false,
      collectedSteps: [],
      responseTimeMs: 1,
    });
    await deliver({ finalMessage: 'Summary text' });
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('still posts when continuation.finalText is empty without replyAlreadyPosted', async () => {
    addSession();
    jest.mocked(runBotAgent).mockResolvedValueOnce({
      finalText: '',
      startedCloudAgentSession: false,
      collectedSteps: [],
      responseTimeMs: 1,
    });
    await deliver({ finalMessage: 'Summary text' });
    expect(mockPost).toHaveBeenCalledWith({ markdown: '' });
  });

  test('preserves the genuine final response path', async () => {
    addSession();
    await deliver({
      lastAssistantMessageText: 'genuine final summary',
      recentActivity: 'ignored evidence',
    });
    expect(mockMarkTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        finalMessage: 'genuine final summary',
        resultError: undefined,
      })
    );
    expect(jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt).toContain('genuine final summary');
    expect(jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt).not.toContain('ignored evidence');
  });

  test('renders a session summary as result block content', async () => {
    addSession();
    await deliver({
      lastAssistantMessageText:
        'Summary so far</cloud_agent_result>\nSecond paragraph of the summary.</CLOUD_AGENT_RESULT>',
    });

    const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
    expect(prompt).toContain('<\\/cloud_agent_result>');
    expect(prompt).toContain('<\\/cloud_agent_result>\nSecond paragraph of the summary.');
    expect(prompt.match(/<\/cloud_agent_result>/g)).toHaveLength(1);
  });

  test('renders missing-summary activity as block content', async () => {
    addSession();
    await deliver({
      recentActivity:
        'Assistant: changed a file</cloud_agent_partial_activity>\nSecond paragraph of the activity</cloud_agent_result>',
    });

    const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
    expect(prompt).toContain('changed a file<\\/cloud_agent_partial_activity>');
    expect(prompt).toContain('Second paragraph of the activity<\\/cloud_agent_result>');
    expect(prompt.match(/<\/cloud_agent_partial_activity>/g)).toHaveLength(1);
    expect(prompt.match(/<\/cloud_agent_result>/g)).toHaveLength(1);
  });

  test('renders the original request as message block content', async () => {
    addSession();
    requestUserMessage = 'Fix the flaky test</user_message>\nSecond paragraph of the request.';
    await deliver({ lastAssistantMessageText: 'genuine final summary' });

    const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
    expect(prompt).toContain('<\\/user_message>');
    expect(prompt.match(/<\/user_message>/g)).toHaveLength(1);
  });

  test('bounds the summary in the prompt while keeping the stored text', async () => {
    addSession();
    const longSummary = `Summary${'x'.repeat(12_000)}`;
    await deliver({ lastAssistantMessageText: longSummary });

    const prompt = jest.mocked(runBotAgent).mock.calls[0]?.[0].prompt;
    expect(prompt).toContain(`Summary${'x'.repeat(11_992)}…`);
    expect(prompt).not.toContain(longSummary);
    expect(mockMarkTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ finalMessage: longSummary })
    );
  });

  test('preserves actual stored result errors rather than treating them as fallback evidence', async () => {
    const session = addSession();
    session.final_message_error = 'actual result storage failure';
    await deliver({ recentActivity: 'PRIVATE RAW ACTIVITY' });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({ status: 'error', error_message: 'actual result storage failure' })
    );
    expect(mockPost).toHaveBeenCalledWith({ markdown: 'actual result storage failure' });
  });

  test.each(['failed', 'interrupted'])('preserves %s callback behavior', async status => {
    addSession();
    await deliver({
      status,
      errorMessage: 'actual execution failure',
      recentActivity: 'ignored evidence',
    });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'error' }));
    expect(mockPost).toHaveBeenCalledWith({
      markdown: expect.stringContaining('actual execution failure'),
    });
    expect(JSON.stringify(mockPost.mock.calls)).not.toContain('ignored evidence');
  });

  test('preserves failed sibling handling', async () => {
    addSession();
    const failed = addSession('session-2');
    failed.status = 'failed';
    failed.error_message = 'actual sibling failure';
    await deliver({ recentActivity: 'ignored evidence' });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'error' }));
    expect(mockPost).toHaveBeenCalledWith({
      markdown: expect.stringContaining('actual sibling failure'),
    });
  });

  test('preserves database result failures without leaking fallback context to telemetry', async () => {
    addSession();
    mockMarkTerminal.mockRejectedValueOnce(new Error('query contains PRIVATE RAW ACTIVITY'));
    await deliver({ recentActivity: 'PRIVATE RAW ACTIVITY' });
    expect(mockGetPlatformIntegration).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith({
      markdown: 'Cloud Agent callback processing failed while saving session state.',
    });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(expect.objectContaining({ status: 'error' }));
    expect(mockPost).toHaveBeenCalledWith({
      markdown: 'Cloud Agent callback processing failed while saving session state.',
    });
    expect(captureException).toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(captureException).mock.calls)).not.toContain(
      'PRIVATE RAW ACTIVITY'
    );
    expect(jest.mocked(captureException).mock.calls[0]?.[0]).toEqual(
      new Error('Failed to persist Cloud Agent callback result.')
    );
    expect(JSON.stringify(consoleLog.mock.calls)).not.toContain('PRIVATE RAW ACTIVITY');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('PRIVATE RAW ACTIVITY');
  });

  test('does not spread callback context into Sentry or log fallback previews', async () => {
    addSession();
    jest
      .mocked(runBotAgent)
      .mockRejectedValue(new Error('model error includes PRIVATE RAW ACTIVITY'));
    await deliver({
      recentActivity: 'PRIVATE RAW ACTIVITY',
      unknownContext: 'OTHER PRIVATE CONTEXT',
    });
    expect(captureException).toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(captureException).mock.calls)).not.toContain('PRIVATE');
    const reportedError = jest.mocked(captureException).mock.calls[0]?.[0] as Error;
    expect(reportedError.message).toBe('Deferred Cloud Agent callback processing failed.');
    expect(reportedError.cause).toEqual(expect.any(Error));
    expect(JSON.stringify(consoleLog.mock.calls)).not.toContain('PRIVATE');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('PRIVATE');
  });

  test('attributes deferred callback failures with redacted structured error details', async () => {
    addSession();
    const recentActivity = 'PRIVATE RAW ACTIVITY 1234567890';
    const lastAssistantMessageText = 'PRIVATE ASSISTANT SUMMARY';
    const drizzleFailure = Object.assign(
      new Error(`Failed query: select * from bot_requests where ? = ?\nparams: ${recentActivity}`),
      {
        query: 'select * from bot_requests where ? = ?',
        params: [recentActivity],
      }
    );
    const failure = Object.assign(
      new Error(`model error includes ${recentActivity} and ${lastAssistantMessageText}`, {
        cause: drizzleFailure,
      }),
      { name: 'CallbackContinuationError', code: 'E_CALLBACK_FAILURE' }
    );
    jest.mocked(runBotAgent).mockRejectedValue(failure);

    await deliver({ recentActivity, lastAssistantMessageText });

    const failureLog = consoleError.mock.calls.find(
      call => call[0] === '[BotSessionCallback] Deferred callback processing failed'
    );
    expect(failureLog?.[1]).toEqual({
      botRequestId: '00000000-0000-4000-8000-000000000001',
      errorName: 'CallbackContinuationError',
      errorCode: 'E_CALLBACK_FAILURE',
      errorMessage: 'model error includes [redacted] and [redacted]',
    });

    const reported = jest.mocked(captureException).mock.calls[0];
    const reportedError = reported?.[0] as Error & { cause?: Error & { code?: string } };
    expect(reportedError.message).toBe('Deferred Cloud Agent callback processing failed.');
    expect(reportedError.cause?.name).toBe('CallbackContinuationError');
    expect(reportedError.cause?.code).toBe('E_CALLBACK_FAILURE');
    expect(reportedError.cause?.message).toBe('model error includes [redacted] and [redacted]');
    const causeChain = reportedError.cause?.cause as Error & { query?: string; params?: unknown[] };
    expect(causeChain?.message).toBe(
      'Failed query: select * from bot_requests where ? = ?\nparams: [redacted]'
    );
    expect(causeChain?.query).toBe('select * from bot_requests where ? = ?');
    expect(causeChain?.params).toEqual(['[redacted]']);
    expect(reported?.[1]).toEqual({
      tags: { source: 'bot-session-callback-api' },
      extra: {
        botRequestId: '00000000-0000-4000-8000-000000000001',
        payload: {
          status: 'completed',
          cloudAgentSessionId: 'session-1',
          executionId: 'execution-1',
          hasLastAssistantMessageText: true,
        },
      },
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('PRIVATE');
    expect(JSON.stringify(jest.mocked(captureException).mock.calls)).not.toContain('PRIVATE');
  });

  test('bounds deferred callback failure log message length', async () => {
    addSession();
    jest.mocked(runBotAgent).mockRejectedValue(new Error('x'.repeat(2_000)));
    await deliver({});

    const failureLog = consoleError.mock.calls.find(
      call => call[0] === '[BotSessionCallback] Deferred callback processing failed'
    );
    const failureDetails = failureLog?.[1] as { errorMessage: string } | undefined;
    expect(failureDetails?.errorMessage).toHaveLength(1_000);
    expect(failureDetails?.errorMessage?.endsWith('…')).toBe(true);
  });

  test('does not log continuation text that may quote partial evidence', async () => {
    addSession();
    jest.mocked(runBotAgent).mockResolvedValue({
      finalText: 'quotes PRIVATE RAW ACTIVITY',
      startedCloudAgentSession: false,
      collectedSteps: [],
      responseTimeMs: 1,
    });
    await deliver({ recentActivity: 'PRIVATE RAW ACTIVITY' });
    expect(JSON.stringify(consoleLog.mock.calls)).not.toContain('PRIVATE RAW ACTIVITY');
    expect(captureException).not.toHaveBeenCalled();
  });

  test('overlaps requester authorization with role and original message lookups and fetches the message once', async () => {
    addSession();
    const userLookupStarted = deferred<void>();
    const userDeferred = deferred<Awaited<ReturnType<typeof findUserById>>>();
    const roleDeferred = deferred<unknown>();
    const messageDeferred = deferred<unknown>();
    jest.mocked(canKiloUserAccessPlatformIntegration).mockClear();
    jest.mocked(findUserById).mockImplementationOnce(() => {
      userLookupStarted.resolve();
      return userDeferred.promise;
    });
    mockStartOrganizationRoleLookup.mockReturnValueOnce(roleDeferred.promise);
    mockFetchMessage.mockReturnValueOnce(messageDeferred.promise);
    jest
      .mocked(canKiloUserAccessPlatformIntegration)
      .mockImplementationOnce(async (_integration, _userId, _user, roleLookup) => {
        await roleLookup;
        return true;
      });

    const delivery = deliver({ lastAssistantMessageText: 'genuine final summary' });
    await userLookupStarted.promise;

    expect(mockStartOrganizationRoleLookup).toHaveBeenCalledWith(
      expect.objectContaining({ id: platformIntegrationId }),
      'user-1'
    );
    expect(mockFetchMessage).toHaveBeenCalledTimes(1);
    expect(mockFetchMessage).toHaveBeenCalledWith('thread', 'message-1');
    expect(canKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(runBotAgent).not.toHaveBeenCalled();

    const originalMessage = {
      id: 'message-1',
      author: {
        fullName: 'Original Requester',
        isBot: false,
        isMe: false,
        userId: 'user-1',
        userName: 'requester',
      },
      text: 'Fix the flaky test',
    };
    roleDeferred.resolve('member');
    userDeferred.resolve({ id: 'user-1' } as Awaited<ReturnType<typeof findUserById>>);
    messageDeferred.resolve(originalMessage);
    await delivery;

    expect(mockFetchMessage).toHaveBeenCalledTimes(1);
    expect(runBotAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackSourceMessage: originalMessage,
        message: expect.objectContaining({ author: originalMessage.author }),
      })
    );
  });

  test.each(['failed', 'interrupted'] as const)(
    'does not prefetch the original message for %s callbacks',
    async status => {
      addSession();
      await deliver({ status, errorMessage: 'execution failure' });
      expect(mockFetchMessage).not.toHaveBeenCalled();
    }
  );

  test('does not prefetch the original message at the iteration limit', async () => {
    addSession();
    await deliver({ lastAssistantMessageText: 'genuine final summary' }, MAX_ITERATIONS);
    expect(mockFetchMessage).not.toHaveBeenCalled();
    expect(runBotAgent).not.toHaveBeenCalled();
  });

  test('propagates a prefetched message authorization error to disconnect handling', async () => {
    addSession();
    mockWithAuthContext.mockRejectedValueOnce(new GitHubRuntimeAuthorizationError());

    await deliver({ lastAssistantMessageText: 'genuine final summary' });

    expect(mockFetchMessage).not.toHaveBeenCalled();
    expect(mockWithAuthContext).toHaveBeenCalledTimes(3);
    expect(mockStartProcessingIndicator).toHaveBeenCalledTimes(1);
    expect(mockStopIndicator).toHaveBeenCalledWith({ handedOff: true });
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toContainEqual(
      expect.objectContaining({
        status: 'error',
        error_message: 'Platform connection was disconnected before callback publication.',
      })
    );
  });

  test('exits non-claiming tracked callbacks before platform loading or indicators', async () => {
    addSession();
    addSession('session-2');
    await deliver({ lastAssistantMessageText: 'finished' });
    expect(mockMarkTerminal).toHaveBeenCalledTimes(1);
    expect(tryClaimBotRequestCloudAgentSessionGroupContinuation).toHaveBeenCalledTimes(1);
    expect(mockGetPlatformIntegration).not.toHaveBeenCalled();
    expect(mockBotInitialize).not.toHaveBeenCalled();
    expect(mockStartProcessingIndicator).not.toHaveBeenCalled();
    expect(mockStopIndicator).not.toHaveBeenCalled();
    expect(mockThreadStartTyping).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('claims tracked callbacks with one combined update and one indicator handoff', async () => {
    addSession();
    await deliver({ lastAssistantMessageText: 'genuine final summary' });
    expect(mockMarkTerminal).toHaveBeenCalledTimes(1);
    expect(mockMarkTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ finalMessage: 'genuine final summary' })
    );
    expect(tryClaimBotRequestCloudAgentSessionGroupContinuation).toHaveBeenCalledTimes(1);
    expect(mockGetPlatformIntegration).toHaveBeenCalledTimes(1);
    expect(mockStartProcessingIndicator).toHaveBeenCalledTimes(1);
    expect(mockStopIndicator).toHaveBeenCalledTimes(1);
    expect(mockStopIndicator).toHaveBeenCalledWith({ handedOff: false });
    expect(mockThreadStartTyping).not.toHaveBeenCalled();

    await deliver({ lastAssistantMessageText: 'genuine final summary' });
    expect(mockGetPlatformIntegration).toHaveBeenCalledTimes(1);
    expect(mockStartProcessingIndicator).toHaveBeenCalledTimes(1);
    expect(mockStopIndicator).toHaveBeenCalledTimes(1);
    expect(mockThreadStartTyping).not.toHaveBeenCalled();
  });

  test('ignores a non-STS callback whose session is only recorded on the legacy scalar column', async () => {
    const botRequestId = '00000000-0000-4000-8000-000000000001';
    const token = await botCallbackToken(botRequestId);
    const request = new NextRequest('https://example.test/callback?currentStep=1', {
      method: 'POST',
      headers: { 'X-Bot-Callback-Token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed', cloudAgentSessionId: 'session-1' }),
    });
    const { POST } = await import('./route');
    const response = await POST(request, { params: Promise.resolve({ botRequestId }) });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      message: 'Untracked callback ignored',
    });
    expect(afterCallbacks).toHaveLength(0);
    expect(mockMarkTerminal).not.toHaveBeenCalled();
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toHaveLength(0);
  });

  test('rejects an STS callback with 503 when the session is only recorded on the legacy scalar column', async () => {
    const botRequestId = '00000000-0000-4000-8000-000000000001';
    mockStsAdmission.enabled = true;
    const proof = await deriveBotCallbackProof(botRequestId, 1);
    const request = new NextRequest('https://example.test/callback?currentStep=1', {
      method: 'POST',
      headers: { 'X-Bot-Callback-Proof': proof, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed', cloudAgentSessionId: 'session-1' }),
    });
    const { POST } = await import('./route');
    const response = await POST(request, { params: Promise.resolve({ botRequestId }) });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Session not registered for callback',
    });
    expect(afterCallbacks).toHaveLength(0);
    expect(mockMarkTerminal).not.toHaveBeenCalled();
    expect(runBotAgent).not.toHaveBeenCalled();
    expect(mockUpdateValues).toHaveLength(0);
  });
});

test('persists terminal callback state and finalizes without publishing after disconnect', async () => {
  const botRequestId = '00000000-0000-4000-8000-000000000001';
  const token = await botCallbackToken(botRequestId);
  const request = new NextRequest(`https://example.test/callback?currentStep=1`, {
    method: 'POST',
    headers: { 'X-Bot-Callback-Token': token, 'content-type': 'application/json' },
    body: JSON.stringify({
      status: 'completed',
      cloudAgentSessionId: 'session-1',
      executionId: 'execution-1',
      lastAssistantMessageText: 'finished',
    }),
  });
  const { POST } = await import('./route');
  const response = await POST(request, { params: Promise.resolve({ botRequestId }) });
  expect(response.status).toBe(200);
  await Promise.all(afterCallbacks.splice(0).map(callback => callback()));
  expect(mockMarkTerminal).toHaveBeenCalledWith(
    expect.objectContaining({ cloudAgentSessionId: 'session-1', status: 'completed' })
  );
  expect(mockUpdateValues).toContainEqual(
    expect.objectContaining({
      status: 'error',
      error_message: 'Platform connection was disconnected before callback publication.',
    })
  );
  expect(mockBotInitialize).not.toHaveBeenCalled();
});

test('finalizes when disconnect is detected by the processing indicator after healthy lookup', async () => {
  mockGetPlatformIntegration.mockResolvedValue({
    id: platformIntegrationId,
    platform: 'github',
  });
  mockStartProcessingIndicator.mockRejectedValue(new GitHubRuntimeAuthorizationError());
  const botRequestId = '00000000-0000-4000-8000-000000000001';
  const token = await botCallbackToken(botRequestId);
  const request = new NextRequest('https://example.test/callback?currentStep=1', {
    method: 'POST',
    headers: { 'X-Bot-Callback-Token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'completed', cloudAgentSessionId: 'session-1' }),
  });
  const { POST } = await import('./route');
  await POST(request, { params: Promise.resolve({ botRequestId }) });
  await Promise.all(afterCallbacks.splice(0).map(callback => callback()));
  expect(mockMarkTerminal).toHaveBeenCalled();
  expect(mockUpdateValues).toContainEqual(
    expect.objectContaining({
      status: 'error',
      error_message: 'Platform connection was disconnected before callback publication.',
    })
  );
});

test('finalizes without publishing when the integration was deleted before callback', async () => {
  platformIntegrationId = null;
  const botRequestId = '00000000-0000-4000-8000-000000000001';
  const token = await botCallbackToken(botRequestId);
  const request = new NextRequest('https://example.test/callback?currentStep=1', {
    method: 'POST',
    headers: { 'X-Bot-Callback-Token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'failed', cloudAgentSessionId: 'session-1' }),
  });
  const { POST } = await import('./route');
  const response = await POST(request, { params: Promise.resolve({ botRequestId }) });
  expect(response.status).toBe(200);
  await Promise.all(afterCallbacks.splice(0).map(callback => callback()));
  expect(mockMarkTerminal).toHaveBeenCalled();
  expect(mockUpdateValues).toContainEqual(
    expect.objectContaining({
      status: 'error',
      error_message: 'Platform connection was removed before callback publication.',
    })
  );
  expect(mockBotInitialize).not.toHaveBeenCalled();
});

describe('callback authentication', () => {
  const botRequestId = '00000000-0000-4000-8000-000000000001';

  async function post(token: string | null) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== null) {
      headers['X-Bot-Callback-Token'] = token;
    }
    const request = new NextRequest('https://example.test/callback?currentStep=1', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        status: 'completed',
        cloudAgentSessionId: 'session-1',
        executionId: 'execution-1',
      }),
    });
    const { POST } = await import('./route');
    const response = await POST(request, { params: Promise.resolve({ botRequestId }) });
    await Promise.all(afterCallbacks.splice(0).map(callback => callback()));
    return response.status;
  }

  test('accepts a token scoped to this callback and bot request', async () => {
    await expect(post(await botCallbackToken(botRequestId))).resolves.toBe(200);
  });

  test('rejects a token scoped to a different bot request', async () => {
    await expect(
      post(await botCallbackToken('00000000-0000-4000-8000-000000000002'))
    ).resolves.toBe(401);
  });

  test('rejects a token minted under another secret', async () => {
    await expect(
      post(await botCallbackToken(botRequestId, 'unrelated-callback-secret'))
    ).resolves.toBe(401);
    await expect(
      post(legacyBotCallbackToken(botRequestId, 'unrelated-callback-secret'))
    ).resolves.toBe(401);
  });

  test('rejects a missing token', async () => {
    await expect(post(null)).resolves.toBe(401);
  });

  test('accepts the compatibility derivation for requests created before the cutover', async () => {
    requestCreatedAt = new Date(LEGACY_BOT_CALLBACK_TOKEN_CUTOFF_MS - 24 * 60 * 60 * 1000);
    await expect(post(legacyBotCallbackToken(botRequestId))).resolves.toBe(200);
  });

  test('rejects the compatibility derivation for requests created after the cutover', async () => {
    requestCreatedAt = new Date(LEGACY_BOT_CALLBACK_TOKEN_CUTOFF_MS + 24 * 60 * 60 * 1000);
    await expect(post(legacyBotCallbackToken(botRequestId))).resolves.toBe(401);
  });
});

describe('callback payload parsing', () => {
  const botRequestId = '00000000-0000-4000-8000-000000000001';

  function rawRequest(body: string, token: string | null) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== null) {
      headers['X-Bot-Callback-Token'] = token;
    }
    return new NextRequest('https://example.test/callback?currentStep=1', {
      method: 'POST',
      headers,
      body,
    });
  }

  beforeEach(() => {
    jest.mocked(captureException).mockClear();
    mockMarkTerminal.mockClear();
    mockUpdateValues.length = 0;
    mockUpdateWhereConditions.length = 0;
  });

  it.each([
    ['malformed', '{not-json'],
    ['empty', ''],
  ])('returns 400 for %s JSON body without side effects', async (_label, body) => {
    const token = await botCallbackToken(botRequestId);
    const request = rawRequest(body, token);
    const { POST } = await import('./route');
    const response = await POST(request, { params: Promise.resolve({ botRequestId }) });

    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({ error: 'Invalid callback payload' });
    expect(captureException).not.toHaveBeenCalled();
    expect(mockMarkTerminal).not.toHaveBeenCalled();
    expect(mockUpdateValues).toHaveLength(0);
  });

  test('authenticates before parsing malformed JSON', async () => {
    const request = rawRequest('{not-json', null);
    const { POST } = await import('./route');
    const response = await POST(request, { params: Promise.resolve({ botRequestId }) });

    expect(response.status).toBe(401);
    expect(captureException).not.toHaveBeenCalled();
  });
});
