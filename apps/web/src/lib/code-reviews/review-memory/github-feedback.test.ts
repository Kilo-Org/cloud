/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  agent_configs,
  code_review_feedback_events,
  kilocode_users,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import type { PullRequestReviewCommentPayload } from '@/lib/integrations/platforms/github/webhook-schemas';
import { eq } from 'drizzle-orm';

import {
  handleGitHubReviewCommentReply,
  REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH,
  REVIEW_MEMORY_LOOKUP_LIMIT,
  type FetchParentReviewComment,
  type FetchRepositoryPermission,
} from './github-feedback';
import { setReviewMemoryEnabled } from './settings';

describe('GitHub review memory feedback', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.delete(code_review_feedback_events);
    await db.delete(agent_configs);
    await db.delete(kilocode_users);
  });

  it('records the first human reply with effective write access to a Kilo inline comment', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({
        parentCommentId: 101,
        body: 'This is intentional in generated code.',
        authorAssociation: 'CONTRIBUTOR',
        commentUserLogin: 'write-access-contributor',
      }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-1',
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]' }),
      fetchRepositoryPermission: permissionFetcher('write'),
    });

    expect(result.recorded).toBe(true);
    const events = await db.select().from(code_review_feedback_events);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        owned_by_user_id: user.id,
        repo_full_name: 'acme/widgets',
        pr_number: 42,
        kilo_comment_id: '101',
        reply_excerpt: 'This is intentional in generated code.',
        kilo_comment_excerpt: 'Kilo review comment',
      })
    );
  });

  it('dedupes subsequent replies to the same Kilo comment', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const integration = buildIntegration(user.id);
    const fetchParentComment = parentFetcher({ userLogin: 'kilo-code[bot]' });

    await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 202, body: 'First reply' }),
      integration,
      deliveryId: 'delivery-2',
      fetchParentComment,
      fetchRepositoryPermission: permissionFetcher('write'),
    });
    const second = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 202, body: 'Second reply' }),
      integration,
      deliveryId: 'delivery-3',
      fetchParentComment,
      fetchRepositoryPermission: permissionFetcher('write'),
    });

    expect(second.recorded).toBe(false);
    const events = await db
      .select()
      .from(code_review_feedback_events)
      .where(eq(code_review_feedback_events.kilo_comment_id, '202'));
    expect(events).toHaveLength(1);
    expect(events[0].reply_excerpt).toBe('First reply');
  });

  it('does not dedupe replies for different owners', async () => {
    const firstUser = await insertTestUser();
    const secondUser = await insertTestUser();
    const firstOwner = { type: 'user' as const, id: firstUser.id };
    const secondOwner = { type: 'user' as const, id: secondUser.id };
    await setReviewMemoryEnabled({
      owner: firstOwner,
      platform: 'github',
      enabled: true,
      createdBy: firstUser.id,
    });
    await setReviewMemoryEnabled({
      owner: secondOwner,
      platform: 'github',
      enabled: true,
      createdBy: secondUser.id,
    });

    const first = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 252, body: 'First owner reply' }),
      integration: buildIntegration(firstUser.id),
      deliveryId: 'delivery-3a',
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]' }),
      fetchRepositoryPermission: permissionFetcher('write'),
    });
    const second = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 252, body: 'Second owner reply' }),
      integration: buildIntegration(secondUser.id),
      deliveryId: 'delivery-3b',
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]' }),
      fetchRepositoryPermission: permissionFetcher('write'),
    });

    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(true);
    const events = await db
      .select()
      .from(code_review_feedback_events)
      .where(eq(code_review_feedback_events.kilo_comment_id, '252'));
    expect(events).toHaveLength(2);
  });

  it('truncates stored feedback excerpts', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const longReply = 'r'.repeat(REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH + 50);
    const longParent = 'p'.repeat(REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH + 50);

    await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 272, body: longReply }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-3c',
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]', body: longParent }),
      fetchRepositoryPermission: permissionFetcher('write'),
    });

    const events = await db
      .select()
      .from(code_review_feedback_events)
      .where(eq(code_review_feedback_events.kilo_comment_id, '272'));
    expect(events).toHaveLength(1);
    expect(events[0].reply_excerpt).toHaveLength(REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH);
    expect(events[0].kilo_comment_excerpt).toHaveLength(REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH);
  });

  it('skips replies when the parent is not authored by a Kilo bot', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const permissionRequests: Array<Parameters<FetchRepositoryPermission>[0]> = [];

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 303, body: 'Looks wrong.' }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-4',
      fetchParentComment: parentFetcher({ userLogin: 'octocat', userType: 'User' }),
      fetchRepositoryPermission: permissionFetcher('write', permissionRequests),
    });

    expect(result).toEqual({ recorded: false, reason: 'not-kilo-comment' });
    expect(permissionRequests).toHaveLength(0);
    await expect(db.select().from(code_review_feedback_events)).resolves.toHaveLength(0);
  });

  it('skips replies when the parent author only matches a bot name but is not a bot account', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const permissionRequests: Array<Parameters<FetchRepositoryPermission>[0]> = [];

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 313, body: 'Same concern here.' }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-4c',
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code-review-bot', userType: 'User' }),
      fetchRepositoryPermission: permissionFetcher('write', permissionRequests),
    });

    expect(result).toEqual({ recorded: false, reason: 'not-kilo-comment' });
    expect(permissionRequests).toHaveLength(0);
    await expect(db.select().from(code_review_feedback_events)).resolves.toHaveLength(0);
  });

  it('records replies when the parent bot account matches a Kilo app user id after an app rename', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 323, body: 'This naming needs updating.' }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-4d',
      fetchParentComment: parentFetcher({
        userLogin: 'renamed-kilo-app[bot]',
        userType: 'Bot',
        userId: 240665456,
      }),
      fetchRepositoryPermission: permissionFetcher('write'),
    });

    expect(result.recorded).toBe(true);
    const events = await db.select().from(code_review_feedback_events);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        owned_by_user_id: user.id,
        kilo_comment_id: '323',
      })
    );
  });

  it('skips replies when the parent is a bot account outside the Kilo app identities', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const permissionRequests: Array<Parameters<FetchRepositoryPermission>[0]> = [];

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 333, body: 'Different bot.' }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-4e',
      fetchParentComment: parentFetcher({
        userLogin: 'renamed-other-app[bot]',
        userType: 'Bot',
        userId: 999,
      }),
      fetchRepositoryPermission: permissionFetcher('write', permissionRequests),
    });

    expect(result).toEqual({ recorded: false, reason: 'not-kilo-comment' });
    expect(permissionRequests).toHaveLength(0);
    await expect(db.select().from(code_review_feedback_events)).resolves.toHaveLength(0);
  });

  it.each([
    {
      label: 'read',
      permission: 'read' as const,
      expectedReason: 'insufficient-repository-permission',
    },
    {
      label: 'none',
      permission: 'none' as const,
      expectedReason: 'insufficient-repository-permission',
    },
    {
      label: 'unavailable',
      permission: null,
      expectedReason: 'repository-permission-unavailable',
    },
  ])('fails closed when repository permission is $label', async testCase => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({
        parentCommentId: 353,
        body: 'I do not think this applies.',
        authorAssociation: 'OWNER',
        commentUserLogin: `permission-${testCase.label}-user`,
        repoFullName: `acme/permission-${testCase.label}`,
      }),
      integration: buildIntegration(user.id),
      deliveryId: `delivery-4b-${testCase.label}`,
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]' }),
      fetchRepositoryPermission: permissionFetcher(testCase.permission),
    });

    expect(result).toEqual({ recorded: false, reason: testCase.expectedReason });
    await expect(db.select().from(code_review_feedback_events)).resolves.toHaveLength(0);
  });

  it('refuses a reply as soon as the collaborator loses write access', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const reply = (parentCommentId: number, permission: 'write' | 'none') =>
      handleGitHubReviewCommentReply({
        payload: buildPayload({
          parentCommentId,
          body: 'Reply',
          commentUserLogin: 'removed-collaborator',
          repoFullName: 'acme/revocation',
        }),
        integration: buildIntegration(user.id),
        deliveryId: `delivery-revoked-${parentCommentId}`,
        fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]' }),
        fetchRepositoryPermission: permissionFetcher(permission),
      });

    await expect(reply(501, 'write')).resolves.toMatchObject({ recorded: true });
    await expect(reply(502, 'none')).resolves.toEqual({
      recorded: false,
      reason: 'insufficient-repository-permission',
    });
  });

  it.each(['read' as const, null])(
    'makes no GitHub request for a repeated reply after a %s permission result',
    async permission => {
      const user = await insertTestUser();
      const owner = { type: 'user' as const, id: user.id };
      await setReviewMemoryEnabled({
        owner,
        platform: 'github',
        enabled: true,
        createdBy: user.id,
      });
      const permissionRequests: Array<Parameters<FetchRepositoryPermission>[0]> = [];
      const fetchParentComment = jest.fn(parentFetcher({ userLogin: 'kilo-code[bot]' }));
      const reply = (commentUserLogin: string) =>
        handleGitHubReviewCommentReply({
          payload: buildPayload({
            parentCommentId: 601,
            body: 'Reply',
            commentUserLogin,
            repoFullName: `acme/negative-${permission}`,
          }),
          integration: buildIntegration(user.id),
          deliveryId: 'delivery-negative',
          fetchParentComment,
          fetchRepositoryPermission: permissionFetcher(permission, permissionRequests),
        });

      const first = await reply('Outsider');
      await expect(reply('outsider')).resolves.toEqual(first);
      expect(permissionRequests).toHaveLength(1);
      expect(fetchParentComment).toHaveBeenCalledTimes(1);
    }
  );

  it('limits the GitHub lookups one author can cause in a repository', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await setReviewMemoryEnabled({ owner, platform: 'github', enabled: true, createdBy: user.id });
    const fetchParentComment = jest.fn(
      parentFetcher({ userLogin: 'someone', userType: 'User', userId: 7 })
    );
    const reply = () =>
      handleGitHubReviewCommentReply({
        payload: buildPayload({
          parentCommentId: 701,
          body: 'Reply',
          commentUserLogin: 'flooder',
          repoFullName: 'acme/flooded',
        }),
        integration: buildIntegration(user.id),
        deliveryId: 'delivery-flood',
        fetchParentComment,
        fetchRepositoryPermission: permissionFetcher('none'),
      });

    for (let index = 0; index < REVIEW_MEMORY_LOOKUP_LIMIT; index += 1) await reply();
    await expect(reply()).resolves.toEqual({ recorded: false, reason: 'lookup-rate-limited' });
    expect(fetchParentComment).toHaveBeenCalledTimes(REVIEW_MEMORY_LOOKUP_LIMIT);
  });

  it('skips replies while review memory is disabled', async () => {
    const user = await insertTestUser();
    const permissionRequests: Array<Parameters<FetchRepositoryPermission>[0]> = [];

    const result = await handleGitHubReviewCommentReply({
      payload: buildPayload({ parentCommentId: 404, body: 'Please stop flagging this.' }),
      integration: buildIntegration(user.id),
      deliveryId: 'delivery-5',
      fetchParentComment: parentFetcher({ userLogin: 'kilo-code[bot]' }),
      fetchRepositoryPermission: permissionFetcher('write', permissionRequests),
    });

    expect(result).toEqual({ recorded: false, reason: 'review-memory-disabled' });
    expect(permissionRequests).toHaveLength(0);
    await expect(db.select().from(code_review_feedback_events)).resolves.toHaveLength(0);
  });
});

function buildIntegration(
  userId: string,
  input: { githubAppType?: PlatformIntegration['github_app_type'] } = {}
): PlatformIntegration {
  return {
    owned_by_user_id: userId,
    owned_by_organization_id: null,
    github_app_type: input.githubAppType ?? 'standard',
  } as PlatformIntegration;
}

function buildPayload(input: {
  parentCommentId: number;
  body: string;
  authorAssociation?: PullRequestReviewCommentPayload['comment']['author_association'];
  commentUserLogin?: string;
  installationId?: number;
  repoFullName?: string;
}): PullRequestReviewCommentPayload {
  const repoFullName = input.repoFullName ?? 'acme/widgets';
  const [repoOwner, repoName] = repoFullName.split('/');
  const commentUserLogin = input.commentUserLogin ?? 'maintainer';

  return {
    action: 'created',
    comment: {
      id: input.parentCommentId + 1,
      body: input.body,
      user: { login: commentUserLogin },
      in_reply_to_id: input.parentCommentId,
      created_at: '2026-06-01T00:00:00.000Z',
      html_url: `https://github.com/${repoFullName}/pull/42#discussion_r${input.parentCommentId + 1}`,
      path: 'src/widget.ts',
      line: 10,
      diff_hunk: '@@',
      author_association: input.authorAssociation ?? 'MEMBER',
    },
    pull_request: {
      number: 42,
      title: 'Test PR',
      html_url: `https://github.com/${repoFullName}/pull/42`,
      user: { login: 'contributor' },
      head: { sha: 'abc123', ref: 'feature' },
      base: { ref: 'main' },
    },
    repository: {
      id: 1,
      name: repoName ?? 'widgets',
      full_name: repoFullName,
      private: true,
      owner: { login: repoOwner ?? 'acme' },
    },
    installation: { id: input.installationId ?? 123 },
    sender: { login: commentUserLogin },
  };
}

function permissionFetcher(
  permission: Awaited<ReturnType<FetchRepositoryPermission>>,
  requests?: Array<Parameters<FetchRepositoryPermission>[0]>
): FetchRepositoryPermission {
  return async request => {
    requests?.push(request);
    return permission;
  };
}

function parentFetcher(input: {
  userLogin: string | null;
  userType?: string | null;
  userId?: number | null;
  body?: string;
}): FetchParentReviewComment {
  return async request => ({
    id: request.commentId,
    body: input.body ?? 'Kilo review comment',
    userLogin: input.userLogin,
    userType: input.userType ?? 'Bot',
    userId: input.userId ?? (input.userLogin === 'kilo-code[bot]' ? 240665456 : null),
  });
}
