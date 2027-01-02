const mockIssuesGetFn = jest.fn();
const mockIssuesListCommentsFn = jest.fn();
const mockPullsListReviewCommentsFn = jest.fn();
const mockGenerateGitHubInstallationTokenFn = jest.fn();
const mockAssertGitHubInstallationRuntimeAuthorized = jest.fn();

function mockIssuesGet(...args: unknown[]) {
  return mockIssuesGetFn(...args);
}

function mockIssuesListComments(...args: unknown[]) {
  return mockIssuesListCommentsFn(...args);
}

function mockPullsListReviewComments(...args: unknown[]) {
  return mockPullsListReviewCommentsFn(...args);
}

function mockGenerateGitHubInstallationToken(...args: unknown[]) {
  return mockGenerateGitHubInstallationTokenFn(...args);
}

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    issues: {
      get: mockIssuesGet,
      listComments: mockIssuesListComments,
    },
    pulls: {
      listReviewComments: mockPullsListReviewComments,
    },
  })),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  generateGitHubInstallationToken: mockGenerateGitHubInstallationToken,
}));

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: (installationId: string, appType: string) =>
    mockAssertGitHubInstallationRuntimeAuthorized(installationId, appType),
}));

import type { Message, Thread } from 'chat';
import type { PlatformIntegration } from '@kilocode/db';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  createGitHubBotPlatform,
  getGitHubRepositoryReference,
  isGitHubRepositoryLinked,
} from './github';

const githubPlatform = createGitHubBotPlatform({
  getInstallationId: jest.fn(),
});

function createMessage(params: { id: string; text: string; author?: string }): Message {
  return {
    id: params.id,
    threadId: 'github:Kilo-Org/on-call:issue:37',
    text: params.text,
    formatted: { type: 'root', children: [] },
    raw: {},
    author: {
      fullName: params.author ?? 'RSO',
      isBot: false,
      isMe: false,
      userId: '123',
      userName: params.author ?? 'RSO',
    },
    metadata: {
      dateSent: new Date('2026-05-05T07:32:52Z'),
      edited: false,
    },
    attachments: [],
    links: [],
    subject: Promise.resolve(null),
    toJSON: () => {
      throw new Error('not implemented');
    },
  };
}

async function* messages(items: Message[]): AsyncIterable<Message> {
  for (const item of items) yield item;
}

function createThread(params: { id: string; threadMessages?: Message[] }): Thread {
  return {
    id: params.id,
    adapter: { name: 'github' },
    isDM: false,
    channel: {
      fetchMetadata: async () => ({
        id: 'github:Kilo-Org/on-call',
        isDM: false,
        metadata: {},
        name: 'Kilo-Org/on-call',
      }),
      get messages() {
        return messages([]);
      },
    },
    get messages() {
      return messages(params.threadMessages ?? []);
    },
  } as Thread;
}

function createIntegration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: 'pi_1',
    owned_by_organization_id: 'org_1',
    owned_by_user_id: null,
    created_by_user_id: 'user_1',
    platform: PLATFORM.GITHUB,
    integration_type: 'app',
    platform_installation_id: '98765',
    platform_account_id: '123',
    platform_account_login: 'Kilo-Org',
    permissions: null,
    scopes: null,
    repository_access: 'all',
    repositories: null,
    repositories_synced_at: null,
    auth_invalid_at: null,
    auth_invalid_reason: null,
    metadata: null,
    kilo_requester_user_id: null,
    platform_requester_account_id: null,
    integration_status: 'active',
    suspended_at: null,
    suspended_by: null,
    github_app_type: 'standard',
    github_installation_id: null,
    github_disconnected_at: null,
    github_connection_role: 'workflow',
    github_authorized_by_user_id: null,
    github_authorized_user_id: null,
    github_authorized_at: null,
    installed_at: '2026-05-05T07:00:00Z',
    created_at: '2026-05-05T07:00:00Z',
    updated_at: '2026-05-05T07:00:00Z',
    ...overrides,
  };
}

describe('createGitHubBotPlatform.isEnabledForBot', () => {
  it('is enabled for every GitHub integration', () => {
    expect(githubPlatform.isEnabledForBot(createIntegration({ metadata: null }))).toBe(true);
    expect(
      githubPlatform.isEnabledForBot(createIntegration({ metadata: { bot_enabled: false } }))
    ).toBe(true);
  });
});

describe('createGitHubBotPlatform.withAuthContext', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not allow Chat SDK actions after a local disconnect', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new Error('GitHub installation is unavailable for runtime use')
    );
    const fn = jest.fn(async () => {});

    await expect(
      githubPlatform.withAuthContext({ platformIntegration: createIntegration(), fn })
    ).rejects.toThrow('GitHub installation is unavailable for runtime use');

    expect(fn).not.toHaveBeenCalled();
  });
});

describe('getGitHubRepositoryReference', () => {
  it('uses GitHub webhook repository metadata when available', () => {
    const reference = getGitHubRepositoryReference(
      {
        adapter: { name: PLATFORM.GITHUB },
        channelId: 'github:acme/fallback',
        id: 'github:acme/fallback:42',
      } as Thread,
      {
        raw: {
          repository: {
            id: 123,
            full_name: 'acme/widgets',
          },
        },
      } as Message
    );

    expect(reference).toEqual({ id: 123, fullName: 'acme/widgets' });
  });

  it.each([
    'github:acme/widgets:issue:42',
    'github:acme/widgets:42',
    'github:acme/widgets:42:rc:301',
  ])('resolves %s without a raw message', threadId => {
    const reference = getGitHubRepositoryReference({
      adapter: { name: PLATFORM.GITHUB },
      id: threadId,
    } as Thread);

    expect(reference).toEqual({ id: null, fullName: 'acme/widgets' });
  });

  it('falls back to the repository encoded in the GitHub channel id', () => {
    const reference = getGitHubRepositoryReference(
      {
        adapter: { name: PLATFORM.GITHUB },
        channelId: 'github:acme/widgets',
        id: 'github:malformed',
      } as Thread,
      { raw: {} } as Message
    );

    expect(reference).toEqual({ id: null, fullName: 'acme/widgets' });
  });

  it('does not resolve a repository when trusted metadata is unavailable', () => {
    const reference = getGitHubRepositoryReference({
      id: 'github:unresolved',
      channelId: 'github:unresolved',
    } as Thread);

    expect(reference).toEqual({ id: null, fullName: null });
  });
});

describe('isGitHubRepositoryLinked', () => {
  function integrationWithRepositoryAccess(
    repositoryAccess: PlatformIntegration['repository_access'],
    repositories: PlatformIntegration['repositories']
  ): PlatformIntegration {
    return { repository_access: repositoryAccess, repositories } as PlatformIntegration;
  }

  const selectedIntegration = integrationWithRepositoryAccess('selected', [
    { id: 123, name: 'widgets', full_name: 'acme/widgets', private: true },
  ]);

  it('allows all repositories when the integration has all repository access', () => {
    const integration = integrationWithRepositoryAccess('all', null);

    expect(isGitHubRepositoryLinked(integration, { id: null, fullName: 'acme/widgets' })).toBe(
      true
    );
  });

  it('allows selected repositories by id', () => {
    expect(isGitHubRepositoryLinked(selectedIntegration, { id: 123, fullName: null })).toBe(true);
  });

  it('allows selected repositories by case-insensitive full name', () => {
    expect(
      isGitHubRepositoryLinked(selectedIntegration, { id: null, fullName: 'ACME/Widgets' })
    ).toBe(true);
  });

  it('blocks repositories not selected for the installation', () => {
    expect(isGitHubRepositoryLinked(selectedIntegration, { id: 456, fullName: 'acme/other' })).toBe(
      false
    );
  });

  it('blocks when repository access has not been synced yet', () => {
    const integration = integrationWithRepositoryAccess(null, null);

    expect(isGitHubRepositoryLinked(integration, { id: 123, fullName: 'acme/widgets' })).toBe(
      false
    );
  });

  it('blocks when the repository cannot be identified', () => {
    const integration = integrationWithRepositoryAccess('all', null);

    expect(isGitHubRepositoryLinked(integration, { id: null, fullName: null })).toBe(false);
  });
});

describe('createGitHubBotPlatform.getConversationContext', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGenerateGitHubInstallationTokenFn.mockResolvedValue({
      token: 'ghs_test',
      expires_at: 'never',
    });
    mockPullsListReviewCommentsFn.mockResolvedValue({ data: [], headers: {} });
  });

  it('returns GitHub issue context with repository, description, history, and triggering comment', async () => {
    mockIssuesGetFn.mockResolvedValue({
      data: {
        body: 'Delete the obsolete operational-retro runbook from the repository.',
        html_url: 'https://github.com/Kilo-Org/on-call/issues/37',
        number: 37,
        state: 'open',
        title: 'Remove operational-retro runbook',
        user: { login: 'RSO' },
      },
    });
    mockIssuesListCommentsFn.mockResolvedValue({
      data: [
        {
          id: 100,
          body: 'This runbook is no longer referenced by incident response.',
          created_at: '2026-05-05T07:20:00Z',
          user: { login: 'alice' },
        },
        {
          id: 101,
          body: '@kilocode-dev Please fix this',
          created_at: '2026-05-05T07:32:52Z',
          user: { login: 'RSO' },
        },
      ],
      headers: {},
    });

    const context = await githubPlatform.getConversationContext({
      thread: createThread({ id: 'github:Kilo-Org/on-call:issue:37' }),
      triggerMessage: createMessage({ id: '101', text: '@kilocode-dev Please fix this' }),
      platformIntegration: createIntegration(),
    });

    expect(context).toContain('GitHub context:');
    expect(context).toContain('- Repository: Kilo-Org/on-call');
    expect(context).not.toContain('Channel: #Kilo-Org/on-call');
    expect(context).toContain('- Issue: #37 Remove operational-retro runbook');
    expect(context).toContain('Issue description:');
    expect(context).toContain('Delete the obsolete operational-retro runbook from the repository.');
    expect(context).toContain('Existing GitHub conversation comments (oldest first):');
    expect(context).toContain('This runbook is no longer referenced by incident response.');
    expect(context).toContain(
      '<github_comment id="100" author="alice" time="2026-05-05T07:20:00Z">This runbook is no longer referenced by incident response.</github_comment>'
    );
    expect(context).not.toContain('<github_comment id="101"');
    expect(context).toContain('Comment that triggered this bot run:');
    expect(context).toContain('@kilocode-dev Please fix this');
  });

  it('fetches only the newest issue comments in a single request', async () => {
    mockIssuesGetFn.mockResolvedValue({
      data: {
        body: 'Issue description.',
        html_url: 'https://github.com/Kilo-Org/on-call/issues/37',
        number: 37,
        state: 'open',
        title: 'Remove operational-retro runbook',
        user: { login: 'RSO' },
      },
    });
    mockIssuesListCommentsFn.mockResolvedValue({
      data: [
        {
          id: 200,
          body: 'most recent context',
          created_at: '2026-05-05T07:30:00Z',
          user: { login: 'alice' },
        },
        {
          id: 199,
          body: 'previous context',
          created_at: '2026-05-05T07:29:00Z',
          user: { login: 'bob' },
        },
      ],
      headers: {},
    });

    const context = await githubPlatform.getConversationContext({
      thread: createThread({ id: 'github:Kilo-Org/on-call:issue:37' }),
      triggerMessage: createMessage({ id: '201', text: '@kilocode-dev Please fix this' }),
      platformIntegration: createIntegration(),
    });

    expect(mockIssuesListCommentsFn).toHaveBeenCalledTimes(1);
    expect(mockIssuesListCommentsFn).toHaveBeenCalledWith(
      expect.objectContaining({
        sort: 'created',
        direction: 'desc',
        per_page: 12,
      })
    );

    const previousIndex = context.indexOf('previous context');
    const recentIndex = context.indexOf('most recent context');
    expect(previousIndex).toBeGreaterThan(-1);
    expect(recentIndex).toBeGreaterThan(previousIndex);
  });

  it('caps pull request review comment pagination to avoid hammering the GitHub API', async () => {
    mockIssuesGetFn.mockResolvedValue({
      data: {
        body: 'Pull request description.',
        html_url: 'https://github.com/Kilo-Org/on-call/pull/37',
        number: 37,
        pull_request: {},
        state: 'open',
        title: 'Update on-call runbook',
        user: { login: 'RSO' },
      },
    });
    mockIssuesListCommentsFn.mockResolvedValue({ data: [], headers: {} });
    mockPullsListReviewCommentsFn.mockImplementation(({ page }: { page: number }) => ({
      data: [],
      headers: {
        link: `<https://api.github.com/repos/Kilo-Org/on-call/pulls/37/comments?page=${page + 1}>; rel="next"`,
      },
    }));

    await githubPlatform.getConversationContext({
      thread: createThread({ id: 'github:Kilo-Org/on-call:37:rc:301' }),
      triggerMessage: createMessage({ id: '301', text: '@kilocode-dev Please fix this' }),
      platformIntegration: createIntegration(),
    });

    expect(mockPullsListReviewCommentsFn).toHaveBeenCalledTimes(5);
  });

  it.each([
    [4, 303, [300, 301, 302]],
    [4, 300, [301, 302, 303]],
    [13, 312, [300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311]],
    [13, 300, [301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312]],
    [18, 305, [300, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317]],
    [18, 300, [301, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317]],
  ])('selects chronological review history (%i, %i)', async (count, triggerId, expectedIds) => {
    mockIssuesGetFn.mockResolvedValue({
      data: {
        body: 'Pull request description.',
        html_url: 'https://github.com/acme/widgets/pull/37',
        number: 37,
        pull_request: {},
        state: 'open',
        title: 'Update widgets',
        user: { login: 'alice' },
      },
    });
    mockIssuesListCommentsFn.mockResolvedValue({ data: [], headers: {} });
    mockPullsListReviewCommentsFn.mockResolvedValue({
      data: Array.from({ length: count }, (_, index) => ({
        id: 300 + index,
        body: `Review entry ${index}`,
        created_at: new Date(Date.UTC(2026, 4, 5, 7, index)).toISOString(),
        ...(index === 0 ? {} : { in_reply_to_id: 300 }),
        path: 'src/widgets.ts',
        line: 12,
        user: { login: 'alice' },
      })).reverse(),
      headers: {},
    });

    const context = await githubPlatform.getConversationContext({
      thread: createThread({ id: `github:acme/widgets:37:rc:${triggerId}` }),
      triggerMessage: createMessage({ id: String(triggerId), text: 'Please update this' }),
      platformIntegration: createIntegration(),
    });

    const renderedIds = [...context.matchAll(/<github_review_comment id="(\d+)"/g)].map(match =>
      Number(match[1])
    );
    expect(renderedIds).toEqual(expectedIds);
    expect(context).toContain('Please update this');
    expect(context).toContain('- File: src/widgets.ts');
  });

  it('includes GitHub pull request review thread context', async () => {
    mockIssuesGetFn.mockResolvedValue({
      data: {
        body: 'Pull request description.',
        html_url: 'https://github.com/Kilo-Org/on-call/pull/37',
        number: 37,
        pull_request: {},
        state: 'open',
        title: 'Update on-call runbook',
        user: { login: 'RSO' },
      },
    });
    mockIssuesListCommentsFn.mockResolvedValue({ data: [], headers: {} });
    mockPullsListReviewCommentsFn.mockResolvedValue({
      data: [
        {
          id: 300,
          body: 'This conditional is wrong.',
          created_at: '2026-05-05T07:20:00Z',
          diff_hunk: '@@ -10,7 +10,7 @@\n- old\n+ new',
          html_url: 'https://github.com/Kilo-Org/on-call/pull/37#discussion_r300',
          line: 12,
          path: 'src/on-call.ts',
          user: { login: 'alice' },
        },
        {
          id: 301,
          body: '@kilocode-dev Please fix this',
          created_at: '2026-05-05T07:32:52Z',
          in_reply_to_id: 300,
          line: 12,
          path: 'src/on-call.ts',
          user: { login: 'RSO' },
        },
      ],
      headers: {},
    });

    const context = await githubPlatform.getConversationContext({
      thread: createThread({ id: 'github:Kilo-Org/on-call:37:rc:301' }),
      triggerMessage: createMessage({ id: '301', text: '@kilocode-dev Please fix this' }),
      platformIntegration: createIntegration(),
    });

    expect(context).toContain('Pull request review thread:');
    expect(context).toContain('- File: src/on-call.ts');
    expect(context).toContain('- Line: 12');
    expect(context).toContain('github_diff_hunk');
    expect(context).toContain('This conditional is wrong.');
    expect(context).not.toContain('<github_review_comment id="301"');
    expect(context).toContain('Comment that triggered this bot run:');
  });

  it('omits an empty issue description block', async () => {
    mockIssuesGetFn.mockResolvedValue({
      data: {
        body: null,
        html_url: 'https://github.com/Kilo-Org/on-call/issues/38',
        number: 38,
        state: 'open',
        title: 'Empty issue',
        user: { login: 'RSO' },
      },
    });
    mockIssuesListCommentsFn.mockResolvedValue({ data: [], headers: {} });

    const context = await githubPlatform.getConversationContext({
      thread: createThread({ id: 'github:Kilo-Org/on-call:issue:38' }),
      triggerMessage: createMessage({ id: '401', text: '@kilocode-dev Please fix this' }),
      platformIntegration: createIntegration(),
    });

    expect(context).toContain('Issue description:\n(No description provided.)');
    expect(context).not.toContain('<github_description');
  });

  it('marks its link prompt as posting directly into the thread', () => {
    expect(githubPlatform.postsLinkPromptToThread).toBe(true);
  });
});
