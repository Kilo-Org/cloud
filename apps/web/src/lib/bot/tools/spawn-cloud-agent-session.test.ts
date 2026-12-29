import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db';
import type { CloudAgentAttachments } from '@/lib/cloud-agent/constants';
import type {
  buildGitLabCloneUrl as BuildGitLabCloneUrl,
  gitLabInstanceUrlFromIntegration as GitLabInstanceUrlFromIntegration,
  resolveGitLabToken as ResolveGitLabToken,
  validateGitLabRepoAccessForIntegration as ValidateGitLabRepoAccessForIntegration,
} from '@/lib/cloud-agent/gitlab-integration-helpers';
import type * as GitLabIntegrationHelpers from '@/lib/cloud-agent/gitlab-integration-helpers';
import type * as GitLabAdapter from '@/lib/integrations/platforms/gitlab/adapter';

import type { getBotUserId as GetBotUserId } from '@/lib/bot-users/bot-user-service';
import type { resolveGitHubRepositoryForOwner as ResolveGitHubRepositoryForOwner } from '@/lib/slack-bot/github-repository-context';
import type { authorizeGitHubRepository as AuthorizeGitHubRepository } from '@/lib/bot/github-repository-permission';
import type SpawnCloudAgentSession from './spawn-cloud-agent-session';
import { INSUFFICIENT_CREDITS_RESPONSE } from '@/lib/cloud-agent-next/run-session';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { GitLabInstanceUrlError } from '@/lib/integrations/platforms/gitlab/instance-url';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

const mockGetGitHubIntegrationById =
  jest.fn<(...args: unknown[]) => Promise<PlatformIntegration | null>>();
const mockGetIntegrationForOrganization =
  jest.fn<(...args: unknown[]) => Promise<PlatformIntegration | null>>();
const mockGetGitLabIntegration =
  jest.fn<(...args: unknown[]) => Promise<PlatformIntegration | null>>();
const mockGetGitLabAuthorizationRowsForOwner =
  jest.fn<(...args: unknown[]) => Promise<PlatformIntegration[]>>();
const mockIsPlatformIntegrationHealthy = jest.fn<(...args: unknown[]) => boolean>();
const mockGetValidGitLabToken = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockAuthorizeGitHubRepositoryFn = jest.fn<typeof AuthorizeGitHubRepository>();

function authorizeGitHubRepository(params: Parameters<typeof AuthorizeGitHubRepository>[0]) {
  return mockAuthorizeGitHubRepositoryFn(params);
}

jest.mock('@/lib/bot/github-repository-permission', () => ({
  authorizeGitHubRepository,
}));

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: jest.fn(),
}));

const mockLinkUploadedAttachmentsFn = jest.fn<(...args: unknown[]) => Promise<string[]>>();
const mockReleaseRefusedAttachmentsFn = jest.fn<(...args: unknown[]) => Promise<void>>();

jest.mock('@/lib/bot/attachments', () => ({
  linkUploadedAttachments: (...args: unknown[]) => mockLinkUploadedAttachmentsFn(...args),
  releaseRefusedAttachments: (...args: unknown[]) => mockReleaseRefusedAttachmentsFn(...args),
}));

// Hoisted jest fns referenced from the jest.mock factories below; typed
// loosely to avoid re-instantiating the factories' drizzle generics.
const mockCreateCloudAgentNextClient = jest.fn<(...args: unknown[]) => unknown>();
const mockCreateCloudAgentNextClientForModel = jest.fn<(...args: unknown[]) => unknown>();
const mockComputeCloudAgentNextBalanceCheckEligibility =
  jest.fn<(...args: unknown[]) => Promise<{ isFree: boolean; hasUserByokAvailable: boolean }>>();

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  APP_URL: 'https://app.example.test',
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: mockCreateCloudAgentNextClient,
  createCloudAgentNextClientForModel: mockCreateCloudAgentNextClientForModel,
  InsufficientCreditsError: class InsufficientCreditsError extends Error {
    readonly httpStatus = 402;
    readonly code = 'PAYMENT_REQUIRED';
    constructor(message = 'Insufficient credits: $1 minimum required') {
      super(message);
      this.name = 'InsufficientCreditsError';
    }
  },
}));

jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: mockComputeCloudAgentNextBalanceCheckEligibility,
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
}));

jest.mock('@/lib/slack-bot/github-repository-context', () => ({
  resolveGitHubRepositoryForOwner: jest.fn(),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getGitHubIntegrationById: (...args: unknown[]) => mockGetGitHubIntegrationById(...args),
  getIntegrationForOrganization: (...args: unknown[]) => mockGetIntegrationForOrganization(...args),
  getGitLabAuthorizationRowsForOwner: (...args: unknown[]) =>
    mockGetGitLabAuthorizationRowsForOwner(...args),
}));

jest.mock('@/lib/integrations/core/health', () => ({
  isPlatformIntegrationHealthy: (...args: unknown[]) => mockIsPlatformIntegrationHealthy(...args),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getGitLabIntegration: (...args: unknown[]) => mockGetGitLabIntegration(...args),
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  gitLabInstanceUrlFromIntegration: jest.fn(),
  resolveGitLabToken: jest.fn(),
  buildGitLabCloneUrl: jest.fn(),
  validateGitLabRepoAccessForIntegration: jest.fn(),
}));

const mockFetchGitLabProjectAccessLevel = jest.fn<(...args: unknown[]) => Promise<number | null>>();
const mockFetchGitLabProjects = jest.fn<(...args: unknown[]) => Promise<unknown[]>>();

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => {
  const actual = jest.requireActual<typeof GitLabAdapter>(
    '@/lib/integrations/platforms/gitlab/adapter'
  );
  return {
    fetchGitLabProjectAccessLevel: (...args: unknown[]) =>
      mockFetchGitLabProjectAccessLevel(...args),
    fetchGitLabProjects: (...args: unknown[]) => mockFetchGitLabProjects(...args),
    GITLAB_ACCESS_LEVELS: { GUEST: 10, REPORTER: 20, DEVELOPER: 30, MAINTAINER: 40, OWNER: 50 },
    // The credential refusal classification and the real GitLab validator
    // check these classes, so the mock keeps the real bindings.
    GitLabAuthenticationError: actual.GitLabAuthenticationError,
    GitLabListingTimeoutError: actual.GitLabListingTimeoutError,
    GitLabProjectsFetchError: actual.GitLabProjectsFetchError,
    GitLabProjectsResponseError: actual.GitLabProjectsResponseError,
  };
});

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getBotUserId: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const userIntegration = {
  owned_by_organization_id: null,
  owned_by_user_id: 'owner-1',
} as PlatformIntegration;
const organizationIntegration = {
  owned_by_organization_id: 'organization-1',
  owned_by_user_id: null,
} as PlatformIntegration;
const userGitLabIntegration = {
  ...userIntegration,
  id: 'gitlab-association-1',
  platform: PLATFORM.GITLAB,
  metadata: { gitlab_instance_url: 'https://gitlab.com' },
} as PlatformIntegration;
const organizationGitLabIntegration = {
  ...organizationIntegration,
  id: 'gitlab-association-1',
  platform: PLATFORM.GITLAB,
  metadata: { gitlab_instance_url: 'https://gitlab.com' },
} as PlatformIntegration;
const attachments: CloudAgentAttachments = {
  path: 'message-attachments',
  files: ['image.png', 'requirements.md'],
};
const linkedAttachmentKeys = [
  'user-9/cloud-agent/message-attachments/image.png',
  'user-9/cloud-agent/message-attachments/requirements.md',
];
const profileDerivedInlineFields = [
  'envVars',
  'encryptedSecrets',
  'setupCommands',
  'mcpServers',
  'runtimeSkills',
  'runtimeAgents',
] as const;

const mockPrepareSession =
  jest.fn<(input: unknown) => Promise<{ cloudAgentSessionId: string; kiloSessionId: string }>>();
const mockInitiateFromPreparedSession = jest.fn<(input: unknown) => Promise<unknown>>();
const mockCleanupSession = jest.fn<(sessionId: string) => Promise<{ success: boolean }>>();
let spawnCloudAgentSession: typeof SpawnCloudAgentSession;
let mockResolveGitHubRepositoryForOwner: jest.MockedFunction<
  typeof ResolveGitHubRepositoryForOwner
>;

let mockGitLabInstanceUrlFromIntegration: jest.MockedFunction<
  typeof GitLabInstanceUrlFromIntegration
>;
let mockResolveGitLabToken: jest.MockedFunction<typeof ResolveGitLabToken>;
let mockBuildGitLabCloneUrl: jest.MockedFunction<typeof BuildGitLabCloneUrl>;
let mockValidateGitLabRepoAccessForIntegration: jest.MockedFunction<
  typeof ValidateGitLabRepoAccessForIntegration
>;
let mockGetBotUserId: jest.MockedFunction<typeof GetBotUserId>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

describe('spawnCloudAgentSession delegation', () => {
  // Dynamic imports keep the mocked modules' lazy `server-only` / config
  // side effects from running before jest.mock factories are registered.
  beforeAll(async () => {
    const githubRepositoryContext = await import('@/lib/slack-bot/github-repository-context');
    const gitlab = await import('@/lib/cloud-agent/gitlab-integration-helpers');

    const botUsers = await import('@/lib/bot-users/bot-user-service');
    const spawn = await import('./spawn-cloud-agent-session');

    mockResolveGitHubRepositoryForOwner = jest.mocked(
      githubRepositoryContext.resolveGitHubRepositoryForOwner
    );
    mockGitLabInstanceUrlFromIntegration = jest.mocked(gitlab.gitLabInstanceUrlFromIntegration);
    mockResolveGitLabToken = jest.mocked(gitlab.resolveGitLabToken);
    mockBuildGitLabCloneUrl = jest.mocked(gitlab.buildGitLabCloneUrl);
    mockValidateGitLabRepoAccessForIntegration = jest.mocked(
      gitlab.validateGitLabRepoAccessForIntegration
    );
    mockGetBotUserId = jest.mocked(botUsers.getBotUserId);
    spawnCloudAgentSession = spawn.default;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CALLBACK_TOKEN_SECRET = 'callback-secret';
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
    mockCreateCloudAgentNextClientForModel.mockImplementation(
      token => mockCreateCloudAgentNextClient(token) as never
    );
    mockAuthorizeGitHubRepositoryFn.mockResolvedValue({ allowed: true });
    mockCreateCloudAgentNextClient.mockReturnValue({
      prepareSession: mockPrepareSession,
      initiateFromPreparedSession: mockInitiateFromPreparedSession,
      cleanupSession: mockCleanupSession,
    } as never);
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'cloud-session-1',
      kiloSessionId: 'kilo-session-1',
    });
    mockInitiateFromPreparedSession.mockResolvedValue({});
    mockResolveGitHubRepositoryForOwner.mockResolvedValue({
      id: 1,
      name: 'repo',
      full_name: 'owner/repo',
      private: true,
      githubIntegrationId: 'github-association-1',
      githubAppType: 'standard',
    });
    mockGetGitHubIntegrationById.mockResolvedValue({
      ...userIntegration,
      id: 'github-association-1',
      repositories: [{ id: 1, name: 'repo', full_name: 'owner/repo', private: true }],
    });
    mockGetIntegrationForOrganization.mockResolvedValue(organizationGitLabIntegration);
    mockGetGitLabIntegration.mockResolvedValue(userGitLabIntegration);
    mockGetGitLabAuthorizationRowsForOwner.mockResolvedValue([
      {
        ...userIntegration,
        id: 'gitlab-association-1',
        platform: PLATFORM.GITLAB,
        metadata: { gitlab_instance_url: 'https://gitlab.com' },
      } as PlatformIntegration,
    ]);
    mockIsPlatformIntegrationHealthy.mockReturnValue(true);
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockFetchGitLabProjects.mockResolvedValue([]);
    mockGitLabInstanceUrlFromIntegration.mockReturnValue('https://gitlab.com');
    mockResolveGitLabToken.mockResolvedValue('gitlab-token');
    mockBuildGitLabCloneUrl.mockReturnValue('https://gitlab.com/group/repo.git');
    mockValidateGitLabRepoAccessForIntegration.mockResolvedValue(true);
    mockFetchGitLabProjectAccessLevel.mockResolvedValue(30);
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockLinkUploadedAttachmentsFn.mockResolvedValue(linkedAttachmentKeys);
    mockReleaseRefusedAttachmentsFn.mockResolvedValue(undefined);
  });

  const originalSecretReader = globalThis.__kilocodeServerSecretRead;
  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = originalSecretReader;
  });

  it.each(['env', 'sts'] as const)(
    'preserves GitHub context with a %s callback credential',
    async source => {
      const secret = source === 'sts' ? '  fixture-selected-callback-key\n' : 'callback-secret';
      if (source === 'sts') {
        installServerSecretRead(
          Object.assign(
            async (name: string, env: string) => (name === 'CALLBACK_TOKEN_SECRET' ? secret : env),
            { fromSts: (name: string) => name === 'CALLBACK_TOKEN_SECRET' }
          )
        );
      }
      const onSessionReady = jest.fn();

      await spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        organizationIntegration,
        'auth-token',
        'request-1',
        onSessionReady,
        { attachments, chatPlatform: 'slack' }
      );

      const prepareInput = mockPrepareSession.mock.calls[0]?.[0];
      expect(prepareInput).toEqual(
        expect.objectContaining({
          githubRepo: 'owner/repo',
          githubIntegrationId: 'github-association-1',
          kilocodeOrganizationId: 'organization-1',
          createdOnPlatform: 'slack',
          attachments,
          callbackTarget: expect.objectContaining({
            url: expect.stringContaining('/api/internal/bot-session-callback/request-1'),
            headers: {
              'X-Bot-Callback-Token': await deriveCallbackToken({
                secret,
                scope: 'bot-session-callback',
                resourceParts: ['request-1'],
              }),
              'X-Bot-Callback-Proof': await deriveCallbackToken({
                secret,
                scope: 'bot-session-callback-proof',
                resourceParts: ['request-1', '0'],
              }),
            },
          }),
        })
      );
      expect(prepareInput).not.toHaveProperty('images');
      expect(prepareInput).not.toHaveProperty('githubToken');
      for (const field of profileDerivedInlineFields) {
        expect(prepareInput).not.toHaveProperty(field);
      }
      expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('auth-token');
      expect(mockGetGitHubIntegrationById).toHaveBeenCalledWith(
        { type: 'org', id: 'organization-1' },
        'github-association-1'
      );
      expect(mockInitiateFromPreparedSession).toHaveBeenCalledWith({
        cloudAgentSessionId: 'cloud-session-1',
      });
      expect(onSessionReady).toHaveBeenCalledWith({
        cloudAgentSessionId: 'cloud-session-1',
        kiloSessionId: 'kilo-session-1',
      });
    }
  );

  it('rejects a session target when the triggering account cannot write to it', async () => {
    mockAuthorizeGitHubRepositoryFn.mockResolvedValue({
      allowed: false,
      markdown: 'I could not confirm write access to `other/repo`.',
    });

    await expect(
      spawnCloudAgentSession(
        { githubRepo: 'other/repo', prompt: 'Please change it', mode: 'code' },
        'model',
        organizationIntegration,
        'auth-token',
        'request-denied',
        undefined,
        { actorLogin: 'octocat', threadRepository: 'owner/repo' }
      )
    ).resolves.toEqual({ response: 'I could not confirm write access to `other/repo`.' });
    expect(mockAuthorizeGitHubRepositoryFn).toHaveBeenCalledWith({
      platformIntegration: organizationIntegration,
      repository: 'other/repo',
      threadRepository: 'owner/repo',
      actorLogin: 'octocat',
    });
    expect(mockResolveGitHubRepositoryForOwner).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('authorizes the conversation repository with the triggering account', async () => {
    await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Please change it', mode: 'code' },
      'model',
      organizationIntegration,
      'auth-token',
      'request-allowed',
      undefined,
      { actorLogin: 'octocat', threadRepository: 'owner/repo' }
    );

    expect(mockAuthorizeGitHubRepositoryFn).toHaveBeenCalledWith({
      platformIntegration: organizationIntegration,
      repository: 'owner/repo',
      threadRepository: 'owner/repo',
      actorLogin: 'octocat',
    });
    expect(mockPrepareSession).toHaveBeenCalled();
  });

  it('prepares an organization Slack session without a linked GitHub identity through its connection', async () => {
    const slackIntegration = {
      owned_by_organization_id: 'organization-1',
      owned_by_user_id: null,
      platform: 'slack',
    } as PlatformIntegration;
    mockAuthorizeGitHubRepositoryFn.mockImplementation(
      jest.requireActual<{ authorizeGitHubRepository: typeof AuthorizeGitHubRepository }>(
        '@/lib/bot/github-repository-permission'
      ).authorizeGitHubRepository
    );

    await expect(
      spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'Read the source', mode: 'ask' },
        'model',
        slackIntegration,
        'auth-token',
        'request-chat-allowed',
        undefined,
        { chatPlatform: 'slack', payerUserId: 'user-without-github' }
      )
    ).resolves.toEqual({
      response:
        'Cloud Agent session started. I will post the final response back in this thread when it completes.',
      cloudAgentSessionId: 'cloud-session-1',
      kiloSessionId: 'kilo-session-1',
    });

    expect(mockResolveGitHubRepositoryForOwner).toHaveBeenCalledTimes(1);
    expect(mockResolveGitHubRepositoryForOwner).toHaveBeenCalledWith(
      { type: 'org', id: 'organization-1' },
      'owner/repo',
      'agent'
    );
    expect(mockPrepareSession).toHaveBeenCalledWith(
      expect.objectContaining({
        githubRepo: 'owner/repo',
        githubIntegrationId: 'github-association-1',
        githubAccessPurpose: 'agent',
        kilocodeOrganizationId: 'organization-1',
        mode: 'ask',
      })
    );
  });

  it('rejects an unavailable organization Slack repository without a linked GitHub identity before prepare', async () => {
    const slackIntegration = {
      ...organizationIntegration,
      platform: 'slack',
    } as PlatformIntegration;
    mockAuthorizeGitHubRepositoryFn.mockImplementation(
      jest.requireActual<{ authorizeGitHubRepository: typeof AuthorizeGitHubRepository }>(
        '@/lib/bot/github-repository-permission'
      ).authorizeGitHubRepository
    );
    mockResolveGitHubRepositoryForOwner.mockResolvedValue(null);

    await expect(
      spawnCloudAgentSession(
        { githubRepo: 'other/repo', prompt: 'Read the source', mode: 'ask' },
        'model',
        slackIntegration,
        'auth-token',
        'request-chat-unavailable',
        undefined,
        { chatPlatform: 'slack', payerUserId: 'user-without-github' }
      )
    ).resolves.toEqual({
      response:
        "Error: That GitHub repository is not uniquely available through this organization's approved GitHub connections.",
    });
    expect(mockResolveGitHubRepositoryForOwner).toHaveBeenCalledTimes(1);
    expect(mockResolveGitHubRepositoryForOwner).toHaveBeenCalledWith(
      { type: 'org', id: 'organization-1' },
      'other/repo',
      'agent'
    );
    expect(mockGetGitHubIntegrationById).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('rejects GitHub repositories outside the owner inventory', async () => {
    mockResolveGitHubRepositoryForOwner.mockResolvedValue(null);

    await expect(
      spawnCloudAgentSession(
        { githubRepo: 'other/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        organizationIntegration,
        'auth-token',
        'request-unknown'
      )
    ).resolves.toEqual(
      expect.objectContaining({ response: expect.stringContaining('not uniquely available') })
    );
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('rejects a repository when its selected association is foreign to the owner', async () => {
    mockGetGitHubIntegrationById.mockResolvedValue(null);

    await expect(
      spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'Inspect it', mode: 'code' },
        'model',
        organizationIntegration,
        'auth-token',
        'request-foreign'
      )
    ).resolves.toEqual(
      expect.objectContaining({ response: expect.stringContaining('no longer available') })
    );
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('delegates GitLab profile resolution on a personally owned connection without reading a requester access level', async () => {
    mockFetchGitLabProjectAccessLevel.mockResolvedValue(20);

    await spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'ask' },
      'model',
      userIntegration,
      'auth-token',
      'request-2',
      undefined,
      { attachments, chatPlatform: 'linear' }
    );

    const prepareInput = mockPrepareSession.mock.calls[0]?.[0];
    expect(prepareInput).toEqual(
      expect.objectContaining({
        gitUrl: 'https://gitlab.com/group/repo.git',
        gitToken: 'gitlab-token',
        platform: 'gitlab',
        kilocodeOrganizationId: undefined,
        createdOnPlatform: 'linear',
        attachments,
      })
    );
    expect(prepareInput).not.toHaveProperty('images');
    for (const field of profileDerivedInlineFields) {
      expect(prepareInput).not.toHaveProperty(field);
    }
    expect(mockGetGitLabIntegration).toHaveBeenCalledTimes(1);
    expect(mockGetGitLabIntegration).toHaveBeenCalledWith({ type: 'user', id: 'owner-1' });
    expect(mockGitLabInstanceUrlFromIntegration).toHaveBeenCalledWith(userGitLabIntegration);
    expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
      userGitLabIntegration,
      { userId: 'owner-1' },
      'group/repo'
    );
    expect(mockResolveGitLabToken).toHaveBeenCalledTimes(1);
    expect(mockResolveGitLabToken).toHaveBeenCalledWith(userGitLabIntegration, {
      userId: 'owner-1',
    });
    expect(mockFetchGitLabProjectAccessLevel).not.toHaveBeenCalled();
  });

  it('resolves a GitLab project through the account connection before preparing the session', async () => {
    mockValidateGitLabRepoAccessForIntegration.mockResolvedValue(false);

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'outside/project', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        'request-gitlab-outside'
      )
    ).resolves.toEqual(
      expect.objectContaining({
        response: expect.stringContaining('not available through this account'),
      })
    );
    expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
      userGitLabIntegration,
      { userId: 'owner-1' },
      'outside/project'
    );
    expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('returns the unavailable reply without token or clone work when the owner has no GitLab integration', async () => {
    mockGetGitLabIntegration.mockResolvedValueOnce(null);

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        'request-gitlab-missing-integration'
      )
    ).resolves.toEqual({
      response:
        "Error: That GitLab project is not available through this account's GitLab integration.",
    });
    expect(mockGetGitLabIntegration).toHaveBeenCalledTimes(1);
    expect(mockValidateGitLabRepoAccessForIntegration).not.toHaveBeenCalled();
    expect(mockResolveGitLabToken).not.toHaveBeenCalled();
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('resolves an organization GitLab project through the acting bot user and the requester connection', async () => {
    await spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      organizationIntegration,
      'auth-token',
      'request-gitlab-org',
      undefined,
      { requesterUserId: 'user-9' }
    );

    expect(mockGetIntegrationForOrganization).toHaveBeenCalledTimes(1);
    expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith(
      'organization-1',
      PLATFORM.GITLAB
    );
    expect(mockGetGitLabIntegration).not.toHaveBeenCalled();
    expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
      organizationGitLabIntegration,
      { userId: 'bot-user-1', organizationId: 'organization-1' },
      'group/repo'
    );
    expect(mockResolveGitLabToken).toHaveBeenCalledTimes(1);
    expect(mockResolveGitLabToken).toHaveBeenCalledWith(organizationGitLabIntegration, {
      userId: 'bot-user-1',
      organizationId: 'organization-1',
    });
    expect(mockGetGitLabAuthorizationRowsForOwner).toHaveBeenCalledWith({
      type: 'user',
      id: 'user-9',
    });
    expect(mockGetValidGitLabToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'gitlab-association-1' }),
      { userId: 'user-9' }
    );
    expect(mockFetchGitLabProjectAccessLevel).toHaveBeenCalledWith(
      'gitlab-token',
      'group/repo',
      'https://gitlab.com'
    );
    expect(mockPrepareSession).toHaveBeenCalledWith(
      expect.objectContaining({
        gitUrl: 'https://gitlab.com/group/repo.git',
        gitToken: 'gitlab-token',
        platform: 'gitlab',
        kilocodeOrganizationId: 'organization-1',
      })
    );
  });

  it('refuses an organization Slack GitLab project when the requester has no GitLab connection', async () => {
    mockGetGitLabAuthorizationRowsForOwner.mockResolvedValue([]);

    const result = await spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      { ...organizationIntegration, platform: 'slack' },
      'auth-token',
      'request-gitlab-no-identity',
      undefined,
      { chatPlatform: 'slack', payerUserId: 'user-9', requesterUserId: 'user-9' }
    );

    expect(result.response).toContain('`group/repo`');
    expect(result.response).toContain('GitLab connection in Kilo Code settings');
    expect(result).not.toHaveProperty('cloudAgentSessionId');
    expect(mockGetIntegrationForOrganization).toHaveBeenCalledTimes(1);
    expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
      organizationGitLabIntegration,
      { userId: 'bot-user-1', organizationId: 'organization-1' },
      'group/repo'
    );
    expect(mockGetGitLabAuthorizationRowsForOwner).toHaveBeenCalledWith({
      type: 'user',
      id: 'user-9',
    });
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockFetchGitLabProjectAccessLevel).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('refuses an organization GitLab project when the requester holds no write access to it', async () => {
    mockFetchGitLabProjectAccessLevel.mockResolvedValue(20);

    const result = await spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      { ...organizationIntegration, platform: 'slack' },
      'auth-token',
      'request-gitlab-requester-denied',
      undefined,
      { chatPlatform: 'slack', payerUserId: 'user-9', requesterUserId: 'user-9' }
    );

    expect(result.response).toContain('`group/repo`');
    expect(result.response).toContain('write access');
    expect(result).not.toHaveProperty('cloudAgentSessionId');
    expect(mockFetchGitLabProjectAccessLevel).toHaveBeenCalledWith(
      'gitlab-token',
      'group/repo',
      'https://gitlab.com'
    );
    expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('returns the specific connection reply for an invalid organization GitLab instance URL', async () => {
    mockGitLabInstanceUrlFromIntegration.mockReturnValueOnce('http://gitlab.example.test');

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        { ...organizationIntegration, platform: 'slack' },
        'auth-token',
        'request-gitlab-invalid-organization-instance',
        undefined,
        { chatPlatform: 'slack', payerUserId: 'user-9' }
      )
    ).resolves.toEqual({
      response:
        "Error: The GitLab connection for this integration has an invalid instance URL. Update the integration's GitLab connection in Kilo Code settings.",
    });
    expect(mockGetGitLabIntegration).not.toHaveBeenCalled();
    expect(mockValidateGitLabRepoAccessForIntegration).not.toHaveBeenCalled();
    expect(mockResolveGitLabToken).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('rejects an organization Slack GitLab project outside the organization connection before prepare', async () => {
    mockValidateGitLabRepoAccessForIntegration.mockResolvedValue(false);

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        { ...organizationIntegration, platform: 'slack' },
        'auth-token',
        'request-gitlab-org-denied',
        undefined,
        { chatPlatform: 'slack', payerUserId: 'user-9' }
      )
    ).resolves.toEqual({
      response:
        "Error: That GitLab project is not available through this account's GitLab integration.",
    });
    expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
      organizationGitLabIntegration,
      { userId: 'bot-user-1', organizationId: 'organization-1' },
      'group/repo'
    );
    expect(mockResolveGitLabToken).toHaveBeenCalledWith(organizationGitLabIntegration, {
      userId: 'bot-user-1',
      organizationId: 'organization-1',
    });
    expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it.each(['provider unavailable', 'transport timeout'])(
    'returns the retry response without preparing a session when the organization lookup fails: %s',
    async message => {
      mockValidateGitLabRepoAccessForIntegration.mockRejectedValueOnce(new Error(message));

      await expect(
        spawnCloudAgentSession(
          { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
          'model',
          organizationIntegration,
          'auth-token',
          'request-gitlab-org-lookup-failed'
        )
      ).resolves.toEqual({
        response: 'Error: Could not verify access to that GitLab project. Please try again.',
      });
      expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
        organizationGitLabIntegration,
        { userId: 'bot-user-1', organizationId: 'organization-1' },
        'group/repo'
      );
      expect(mockPrepareSession).not.toHaveBeenCalled();
    }
  );

  it.each([['group/other'], ['group/repo']])(
    'refuses an organization GitLab project when the run has no requesting account: conversation %s',
    async threadRepository => {
      const result = await spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        organizationIntegration,
        'auth-token',
        'request-gitlab-org-no-requester',
        undefined,
        { threadRepository }
      );

      expect(result.response).toContain('`group/repo`');
      expect(result.response).toContain('GitLab connection in Kilo Code settings');
      expect(result).not.toHaveProperty('cloudAgentSessionId');
      expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledWith(
        organizationGitLabIntegration,
        { userId: 'bot-user-1', organizationId: 'organization-1' },
        'group/repo'
      );
      expect(mockGetGitLabIntegration).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    }
  );

  it('returns the retry reply when the requester access lookup fails', async () => {
    // The lookup is tried twice, so both attempts must fail for the reply.
    mockFetchGitLabProjectAccessLevel.mockRejectedValue(new Error('lookup unavailable'));

    const result = await spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      organizationIntegration,
      'auth-token',
      'request-gitlab-requester-lookup-failed',
      undefined,
      { requesterUserId: 'user-9' }
    );

    expect(result).toEqual({
      response: 'Error: Could not verify access to that GitLab project. Please try again.',
    });
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('prepares no session when the project lookup fails', async () => {
    mockValidateGitLabRepoAccessForIntegration.mockRejectedValue(new Error('gitlab unavailable'));

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        'request-gitlab-lookup-failed'
      )
    ).resolves.toEqual(
      expect.objectContaining({ response: expect.stringContaining('Could not verify access') })
    );
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('returns the retry reply when GitLab instance-host resolution is transient', async () => {
    const actual = await jest.requireActual<typeof GitLabIntegrationHelpers>(
      '@/lib/cloud-agent/gitlab-integration-helpers'
    );
    mockValidateGitLabRepoAccessForIntegration.mockImplementation(
      actual.validateGitLabRepoAccessForIntegration
    );
    mockFetchGitLabProjects.mockRejectedValueOnce(
      new GitLabInstanceUrlError('GitLab instance URL host could not be resolved.', {
        transient: true,
      })
    );

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        'request-gitlab-transient-host'
      )
    ).resolves.toEqual({
      response: 'Error: Could not verify access to that GitLab project. Please try again.',
    });
    const { captureException } = await import('@sentry/nextjs');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'GitLabRepositoriesFetchError',
        failure: expect.objectContaining({ reason: 'transient_network' }),
      }),
      expect.anything()
    );
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('returns the invalid-URL reply when GitLab validation rejects a permanent instance URL', async () => {
    const actual = await jest.requireActual<typeof GitLabIntegrationHelpers>(
      '@/lib/cloud-agent/gitlab-integration-helpers'
    );
    mockValidateGitLabRepoAccessForIntegration.mockImplementation(
      actual.validateGitLabRepoAccessForIntegration
    );
    mockFetchGitLabProjects.mockRejectedValueOnce(
      new GitLabInstanceUrlError('GitLab instance URL host is not allowed.')
    );

    await expect(
      spawnCloudAgentSession(
        { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        'request-gitlab-invalid-instance-resolution'
      )
    ).resolves.toEqual({
      response:
        "Error: The GitLab connection for this integration has an invalid instance URL. Update the integration's GitLab connection in Kilo Code settings.",
    });
    const { captureException } = await import('@sentry/nextjs');
    expect(captureException).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('loads the GitLab integration once and overlaps access validation and token resolution', async () => {
    const validation = deferred<boolean>();
    const token = deferred<string>();
    mockValidateGitLabRepoAccessForIntegration.mockReturnValueOnce(validation.promise);
    mockResolveGitLabToken.mockReturnValueOnce(token.promise);

    const spawnPromise = spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-gitlab-concurrent-user'
    );
    try {
      await flushMicrotasks();
      expect(mockGetGitLabIntegration).toHaveBeenCalledTimes(1);
      expect(mockGetGitLabIntegration).toHaveBeenCalledWith({ type: 'user', id: 'owner-1' });
      expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledTimes(1);
      expect(mockResolveGitLabToken).toHaveBeenCalledTimes(1);
    } finally {
      validation.resolve(true);
      token.resolve('gitlab-token');
      await spawnPromise;
    }
  });

  it('overlaps organization bot-user and GitLab integration lookups before access checks', async () => {
    const integrationLoad = deferred<PlatformIntegration | null>();
    const actor = deferred<string | null>();
    const validation = deferred<boolean>();
    const token = deferred<string>();
    mockGetIntegrationForOrganization.mockReturnValueOnce(integrationLoad.promise);
    mockGetBotUserId.mockReturnValueOnce(actor.promise);
    mockValidateGitLabRepoAccessForIntegration.mockReturnValueOnce(validation.promise);
    mockResolveGitLabToken.mockReturnValueOnce(token.promise);

    const spawnPromise = spawnCloudAgentSession(
      { gitlabProject: 'group/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      organizationIntegration,
      'auth-token',
      'request-gitlab-concurrent-org',
      undefined,
      { requesterUserId: 'user-9' }
    );
    try {
      await flushMicrotasks();
      expect(mockGetBotUserId).toHaveBeenCalledWith('organization-1', 'code-review');
      expect(mockGetIntegrationForOrganization).toHaveBeenCalledTimes(1);
      expect(mockValidateGitLabRepoAccessForIntegration).not.toHaveBeenCalled();
      actor.resolve('bot-user-1');
      await flushMicrotasks();
      expect(mockValidateGitLabRepoAccessForIntegration).not.toHaveBeenCalled();
      integrationLoad.resolve(organizationGitLabIntegration);
      await flushMicrotasks();
      expect(mockValidateGitLabRepoAccessForIntegration).toHaveBeenCalledTimes(1);
      expect(mockResolveGitLabToken).toHaveBeenCalledTimes(1);
    } finally {
      actor.resolve('bot-user-1');
      integrationLoad.resolve(organizationGitLabIntegration);
      validation.resolve(true);
      token.resolve('gitlab-token');
      await spawnPromise;
    }
  });

  it.each(['slack', 'github', 'linear'])(
    'forwards the %s adapter origin unchanged',
    async origin => {
      await spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'Inspect the repository', mode: 'ask' },
        'model',
        userIntegration,
        'auth-token',
        `request-${origin}`,
        undefined,
        { chatPlatform: origin }
      );

      expect(mockPrepareSession).toHaveBeenCalledWith(
        expect.objectContaining({ createdOnPlatform: origin })
      );
      expect(mockGetGitHubIntegrationById).toHaveBeenCalledWith(
        { type: 'user', id: 'owner-1' },
        'github-association-1'
      );
    }
  );

  it('selects the client through model eligibility with the payer user and organization', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: true,
      hasUserByokAvailable: false,
    });

    await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'kilo-auto/free',
      organizationIntegration,
      'auth-token',
      'request-eligible',
      undefined,
      { chatPlatform: 'slack', payerUserId: 'user-9' }
    );

    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        user: { id: 'user-9' },
        modelId: 'kilo-auto/free',
        organizationId: 'organization-1',
      })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('auth-token', {
      isFree: true,
      hasUserByokAvailable: false,
    });
  });

  it('falls back to the balance-checked client when eligibility resolution fails', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockRejectedValueOnce(new Error('db down'));

    await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-fallback',
      undefined,
      { chatPlatform: 'slack' }
    );

    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('auth-token');
    expect(mockPrepareSession).toHaveBeenCalled();
  });

  it('returns the credits response and starts no session when prepare is rejected for insufficient credits', async () => {
    const { InsufficientCreditsError } = await import('@/lib/cloud-agent-next/cloud-agent-client');
    mockPrepareSession.mockRejectedValueOnce(new InsufficientCreditsError());

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-credits',
      undefined,
      { chatPlatform: 'slack' }
    );

    expect(result.response).toBe(INSUFFICIENT_CREDITS_RESPONSE);
    expect(result).not.toHaveProperty('cloudAgentSessionId');
    expect(mockInitiateFromPreparedSession).not.toHaveBeenCalled();
  });

  it('returns the credits response and starts no session when initiate is rejected for insufficient credits', async () => {
    const { InsufficientCreditsError } = await import('@/lib/cloud-agent-next/cloud-agent-client');
    mockInitiateFromPreparedSession.mockRejectedValueOnce(new InsufficientCreditsError());

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-credits-initiate',
      undefined,
      { chatPlatform: 'slack' }
    );

    expect(result.response).toBe(INSUFFICIENT_CREDITS_RESPONSE);
    expect(result).not.toHaveProperty('cloudAgentSessionId');
    expect(mockCleanupSession).toHaveBeenCalledWith('cloud-session-1');
  });

  it('never logs the prompt', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'private-prompt-text', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        'request-log',
        undefined,
        { chatPlatform: 'slack' }
      );
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).toContain('request-log');
      expect(logged).not.toContain('private-prompt-text');
    } finally {
      log.mockRestore();
    }
  });

  it('falls back to the integration owner for the payer user when none is supplied', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: true,
      hasUserByokAvailable: false,
    });

    await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'kilo-auto/free',
      userIntegration,
      'auth-token',
      'request-owner-payer',
      undefined,
      { chatPlatform: 'slack' }
    );

    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'owner-1' } })
    );
  });

  it('links the message attachments before preparing the session', async () => {
    await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-link',
      undefined,
      { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
    );

    expect(mockLinkUploadedAttachmentsFn).toHaveBeenCalledWith('user-9', attachments);
    expect(mockLinkUploadedAttachmentsFn.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrepareSession.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    expect(mockReleaseRefusedAttachmentsFn).not.toHaveBeenCalled();
  });

  it('refuses the session when a linked attachment row is gone', async () => {
    mockLinkUploadedAttachmentsFn.mockRejectedValueOnce(
      new Error('Attachment upload expired. Add the file again to send it.')
    );

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-link-failed',
      undefined,
      { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
    );

    expect(result.response).toBe(
      'Error: Attachment upload expired. Add the file again to send it.'
    );
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('releases the linked attachments when prepare is rejected for insufficient credits', async () => {
    const { InsufficientCreditsError } = await import('@/lib/cloud-agent-next/cloud-agent-client');
    mockPrepareSession.mockRejectedValueOnce(new InsufficientCreditsError());

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-credits-link',
      undefined,
      { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
    );

    expect(result.response).toBe(INSUFFICIENT_CREDITS_RESPONSE);
    expect(mockReleaseRefusedAttachmentsFn).toHaveBeenCalledWith(
      'user-9',
      attachments,
      linkedAttachmentKeys
    );
  });

  it.each([
    [400, true],
    [408, false],
    [499, false],
    [503, false],
  ] as const)(
    'returns the linked attachments for a prepare rejection of %s only when it proves a refusal',
    async (status, releases) => {
      mockPrepareSession.mockRejectedValueOnce(
        Object.assign(new Error('prepare failed'), { httpStatus: status })
      );

      const result = await spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        `request-prepare-${String(status)}-link`,
        undefined,
        { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
      );

      expect(result.response).toContain('Error preparing Cloud Agent');
      expect(mockReleaseRefusedAttachmentsFn).toHaveBeenCalledTimes(releases ? 1 : 0);
    }
  );

  it('releases the linked attachments when initiate is rejected for insufficient credits', async () => {
    const { InsufficientCreditsError } = await import('@/lib/cloud-agent-next/cloud-agent-client');
    mockInitiateFromPreparedSession.mockRejectedValueOnce(new InsufficientCreditsError());

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-credits-initiate-link',
      undefined,
      { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
    );

    expect(result.response).toBe(INSUFFICIENT_CREDITS_RESPONSE);
    expect(mockReleaseRefusedAttachmentsFn).toHaveBeenCalledWith(
      'user-9',
      attachments,
      linkedAttachmentKeys
    );
  });

  it('keeps the linked attachments when an initiate failure does not prove a refusal', async () => {
    // A transport failure or a 5xx may arrive after the worker accepted the
    // turn, so the session may still reference these rows.
    mockInitiateFromPreparedSession.mockRejectedValueOnce(
      Object.assign(new Error('worker unavailable'), { httpStatus: 503 })
    );

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-initiate-5xx-link',
      undefined,
      { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
    );

    expect(result.response).toContain('Error initiating Cloud Agent');
    expect(mockReleaseRefusedAttachmentsFn).not.toHaveBeenCalled();
  });

  it.each([408, 499])(
    'keeps the linked attachments when the initiate answer %s proves nothing about admission',
    async status => {
      // The worker may have accepted the turn and only the answer was lost, so
      // the session may still reference these rows.
      mockInitiateFromPreparedSession.mockRejectedValueOnce(
        Object.assign(new Error('no answer'), { httpStatus: status })
      );

      const result = await spawnCloudAgentSession(
        { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
        'model',
        userIntegration,
        'auth-token',
        `request-initiate-${String(status)}-link`,
        undefined,
        { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
      );

      expect(result.response).toContain('Error initiating Cloud Agent');
      expect(mockReleaseRefusedAttachmentsFn).not.toHaveBeenCalled();
    }
  );

  it('releases the linked attachments when the worker refuses the initiate with a 4xx', async () => {
    mockInitiateFromPreparedSession.mockRejectedValueOnce(
      Object.assign(new Error('initiate rejected'), { httpStatus: 400 })
    );

    const result = await spawnCloudAgentSession(
      { githubRepo: 'owner/repo', prompt: 'Use the files', mode: 'code' },
      'model',
      userIntegration,
      'auth-token',
      'request-initiate-4xx-link',
      undefined,
      { chatPlatform: 'slack', attachments, payerUserId: 'user-9' }
    );

    expect(result.response).toContain('Error initiating Cloud Agent');
    expect(mockReleaseRefusedAttachmentsFn).toHaveBeenCalledWith(
      'user-9',
      attachments,
      linkedAttachmentKeys
    );
  });
});
