import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import type * as SelectCommentsModule from '@/lib/code-reviews/fix-review/select-comments';
import type { FixReviewComment } from '@/lib/code-reviews/fix-review/select-comments';
import {
  REVIEW_FIX_SESSION_RATE_LIMIT,
  REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS,
} from '@/lib/code-reviews/core/constants';

const mockRedirect = jest.fn();
const mockGetUserFromAuthOrRedirect = jest.fn<(url: string) => Promise<{ id: string }>>();
const mockCreateTRPCContext = jest.fn<() => Promise<{ user: { id: string } }>>();
const mockGetCodeReviewForFixSession = jest.fn<() => Promise<ReviewFixture | null>>();
const mockGetIntegrationForFixSession = jest.fn<() => Promise<IntegrationFixture | null>>();
const mockEnsureOrganizationAccess = jest.fn<() => Promise<string>>();
const mockAssertSignedOrganizationScope = jest.fn<() => void>();
const mockIsSessionStartRateLimited =
  jest.fn<
    (input: {
      keyPrefix: string;
      ownerScope: string;
      userId: string;
      limit: number;
      windowSeconds: number;
    }) => Promise<boolean>
  >();
const mockSelectFixReviewCommentsForReview = jest.fn<
  (input: {
    repositoryFullName: string;
    pullNumber: number;
    prAuthor: string;
    initiatorKiloUserId: string;
    integration: IntegrationFixture | null;
    includeUnapprovedBotComments?: boolean;
  }) => Promise<{
    comments: FixReviewComment[];
    omittedCount: number;
    unapprovedBotCount: number;
    unapprovedBotComments?: FixReviewComment[];
  }>
>();

type ReviewFixture = {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  platform_integration_id: string | null;
  repo_full_name: string;
  pr_number: number;
  pr_url: string;
  pr_author: string;
  head_ref: string;
  head_sha: string;
  platform: string;
};

type IntegrationFixture = {
  id: string;
  platform: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
};

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/navigation', () => ({ redirect: mockRedirect }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('@/components/KiloCardLayout', () => ({
  KiloCardLayout: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: () => mockCreateTRPCContext(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureOrganizationAccess: () => mockEnsureOrganizationAccess(),
  assertSignedOrganizationScope: () => mockAssertSignedOrganizationScope(),
}));
jest.mock('@/lib/code-reviews/db/code-reviews', () => ({
  getCodeReviewForFixSession: () => mockGetCodeReviewForFixSession(),
}));
jest.mock('@/lib/code-reviews/core/session-start-rate-limit', () => ({
  isSessionStartRateLimited: (input: Parameters<typeof mockIsSessionStartRateLimited>[0]) =>
    mockIsSessionStartRateLimited(input),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForFixSession: () => mockGetIntegrationForFixSession(),
}));
jest.mock('@/lib/code-reviews/fix-review/select-comments', () => {
  const actual = jest.requireActual<typeof SelectCommentsModule>(
    '@/lib/code-reviews/fix-review/select-comments'
  );
  return {
    ...actual,
    selectFixReviewCommentsForReview: (
      input: Parameters<typeof mockSelectFixReviewCommentsForReview>[0]
    ) => mockSelectFixReviewCommentsForReview(input),
  };
});

let ConfirmFixSessionPage: (props: {
  params: Promise<{ reviewId: string }>;
  searchParams: Promise<{ error?: string }>;
}) => Promise<React.ReactNode>;

const REVIEW_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = 'user_1';
const INTEGRATION_ID = '33333333-3333-4333-8333-333333333333';
const PR_BRANCH = 'feature/widgets';

function makeReview(overrides: Partial<ReviewFixture> = {}): ReviewFixture {
  return {
    owned_by_user_id: USER_ID,
    owned_by_organization_id: null,
    platform_integration_id: INTEGRATION_ID,
    repo_full_name: 'owner/repo',
    pr_number: 123,
    pr_url: 'https://github.com/owner/repo/pull/123',
    pr_author: 'pr-author',
    head_ref: PR_BRANCH,
    head_sha: 'b1c2d3e4f5a60718293a4b5c6d7e8f9012345678',
    platform: 'github',
    ...overrides,
  };
}

function findProps(
  element: React.ReactNode,
  predicate: (props: Record<string, unknown>) => boolean,
  found: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (Array.isArray(element)) {
    for (const child of element) findProps(child, predicate, found);
    return found;
  }
  if (!React.isValidElement(element)) return found;

  const props = element.props as Record<string, unknown>;
  if (predicate(props)) found.push(props);
  findProps(props.children as React.ReactNode, predicate, found);
  return found;
}

function renderedText(element: React.ReactNode): string {
  if (typeof element === 'string' || typeof element === 'number') return String(element);
  if (Array.isArray(element)) return element.map(renderedText).join('');
  if (!React.isValidElement(element)) return '';
  const props = element.props as { children?: React.ReactNode };
  return renderedText(props.children);
}

async function renderPage(error?: string): Promise<React.ReactNode> {
  return ConfirmFixSessionPage({
    params: Promise.resolve({ reviewId: REVIEW_ID }),
    searchParams: Promise.resolve({ error }),
  });
}

const BOT_COMMENT: FixReviewComment = {
  id: 4242,
  inReplyToId: null,
  authorLogin: 'kiloconnect[bot]',
  authorType: 'Bot',
  authorId: 240665456,
  path: 'src/widget.ts',
  line: 9,
  body: 'Handle the empty response before reading the body.',
};

describe('confirm fix session page', () => {
  beforeAll(async () => {
    ({ default: ConfirmFixSessionPage } = await import('./page'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: USER_ID });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: USER_ID } });
    mockGetCodeReviewForFixSession.mockResolvedValue(makeReview());
    mockGetIntegrationForFixSession.mockResolvedValue(null);
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockAssertSignedOrganizationScope.mockReturnValue(undefined);
    mockIsSessionStartRateLimited.mockResolvedValue(false);
    mockSelectFixReviewCommentsForReview.mockResolvedValue({
      comments: [],
      omittedCount: 0,
      unapprovedBotCount: 0,
      unapprovedBotComments: [],
    });
  });

  it('sends invalid review ids to the code reviews page without requiring a session', async () => {
    mockRedirect.mockImplementation(() => {
      throw new Error('NEXT_REDIRECT');
    });

    await expect(
      ConfirmFixSessionPage({
        params: Promise.resolve({ reviewId: 'not-a-uuid' }),
        searchParams: Promise.resolve({}),
      })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockRedirect).toHaveBeenCalledWith('/code-reviews?error=invalid_review_id');
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
  });

  it('sends signed-out readers back to this page after sign-in', async () => {
    await renderPage();

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith(
      `/users/sign_in?callbackPath=${encodeURIComponent(`/cloud-agent-fork/review/${REVIEW_ID}/confirm`)}`
    );
  });

  it('posts the confirmation to the route that starts the session', async () => {
    const forms = findProps(
      await renderPage(),
      props => props.method === 'post' && typeof props.action === 'string'
    );

    expect(forms).toHaveLength(1);
    expect(forms[0]?.action).toBe(`/cloud-agent-fork/review/${REVIEW_ID}`);
  });

  it('shows candidate comments and unchecked approval checkboxes for automated comments', async () => {
    mockSelectFixReviewCommentsForReview.mockResolvedValue({
      comments: [],
      omittedCount: 0,
      unapprovedBotCount: 1,
      unapprovedBotComments: [BOT_COMMENT],
    });

    const page = await renderPage();
    const text = renderedText(page);
    const checkboxes = findProps(
      page,
      props => props.type === 'checkbox' && props.name === 'approvedComment'
    );

    expect(text).toContain(BOT_COMMENT.path);
    expect(text).toContain(BOT_COMMENT.body);
    expect(text).toContain('Automated review comments');
    expect(checkboxes).toHaveLength(1);
    expect(checkboxes[0]?.value).toMatch(new RegExp(`^${BOT_COMMENT.id}:[a-f0-9]{64}$`));
    expect(checkboxes[0]?.defaultChecked).toBe(false);
    expect(mockSelectFixReviewCommentsForReview).toHaveBeenCalledWith(
      expect.objectContaining({ includeUnapprovedBotComments: true })
    );
  });

  it('caps comment loading with a separate per-user rate limit', async () => {
    mockIsSessionStartRateLimited.mockResolvedValue(true);

    const text = renderedText(await renderPage());

    expect(text).toContain('opened this page several times in the last hour');
    expect(text).not.toContain('Start fix session');
    expect(text).toContain('Back to code reviews');
    expect(mockIsSessionStartRateLimited).toHaveBeenCalledWith({
      keyPrefix: 'review-fix-confirmation',
      ownerScope: 'personal',
      userId: USER_ID,
      limit: REVIEW_FIX_SESSION_RATE_LIMIT,
      windowSeconds: REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS,
    });
    expect(mockSelectFixReviewCommentsForReview).not.toHaveBeenCalled();
  });

  it('explains the wait when the reader is over the session start cap', async () => {
    const limited = renderedText(await renderPage('rate_limited'));
    const normal = renderedText(await renderPage());

    expect(limited).toContain('Try again later');
    expect(normal).not.toContain('Try again later');
  });

  it('asks the reader to reload when the submission could not be confirmed', async () => {
    const rejected = renderedText(await renderPage('invalid_origin'));
    const normal = renderedText(await renderPage());

    expect(rejected).toContain('Reload the page and try again');
    expect(normal).not.toContain('Reload the page and try again');
  });

  it('explains that automated comments need explicit approval', async () => {
    const rejected = renderedText(await renderPage('approval_required'));
    const normal = renderedText(await renderPage());

    expect(rejected).toContain('approve at least one automated review comment');
    expect(normal).not.toContain('approve at least one automated review comment');
  });

  it('does not show the submit button when comments cannot be loaded', async () => {
    mockSelectFixReviewCommentsForReview.mockRejectedValue(new Error('GitHub unavailable'));

    const text = renderedText(await renderPage());

    expect(text).not.toContain('Start fix session');
    expect(text).toContain('Back to code reviews');
    expect(text).toContain('could not load the review comments');
    expect(text).toContain('reconnect GitHub');
  });

  it('denies personal reviews owned by another user', async () => {
    mockRedirect.mockImplementation(() => {
      throw new Error('NEXT_REDIRECT');
    });
    mockGetCodeReviewForFixSession.mockResolvedValue(makeReview({ owned_by_user_id: 'user_2' }));

    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT');

    expect(mockRedirect).toHaveBeenCalledWith('/code-reviews?error=access_denied');
  });
});
