/**
 * GitHub support for resolving Kilo's own fixed review threads.
 *
 * Reads are bounded. A candidate must be a root review comment created by the
 * exact GitHub App's bot user, part of a submitted review before the current
 * head, still open, resolvable by the installation and without replies. The mutation is only ever called with the installation
 * token from the review's own integration; the model never sees a mutation.
 */
import 'server-only';

import { z } from 'zod';
import {
  fetchGitHubInstallationDetails,
  generateGitHubRepositoryInstallationToken,
} from '@/lib/integrations/platforms/github/adapter';
import { getGitHubAppBotUserId } from '@/lib/integrations/platforms/github/app-identity';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { gitHubEgressFetchForInstallation } from '@/lib/integrations/platforms/github/egress';
import { createGitHubOctokit } from '@/lib/integrations/platforms/github/octokit';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { CodeReviewThreadResolutionCandidate } from '@kilocode/db/schema-types';

const MAX_THREAD_PAGES = 5;
const MAX_REVIEW_PAGES = 5;
const MAX_COMMENT_PAGES = 5;
const PER_PAGE = 100;
const MAX_CHANGED_FILES = 300;

const threadCommentsConnectionSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  nodes: z.array(
    z.object({
      fullDatabaseId: z.union([z.string(), z.number()]).nullable(),
    })
  ),
});

const reviewThreadNodeSchema = z.object({
  id: z.string().min(1),
  isResolved: z.boolean(),
  comments: threadCommentsConnectionSchema,
});

type ReviewThreadNode = z.infer<typeof reviewThreadNodeSchema>;

const reviewThreadsPageSchema = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          reviewThreads: z.object({
            nodes: z.array(reviewThreadNodeSchema),
            pageInfo: z.object({
              hasNextPage: z.boolean(),
              endCursor: z.string().nullable(),
            }),
          }),
        })
        .nullable(),
    })
    .nullable(),
});

const REVIEW_THREADS_QUERY = /* GraphQL */ `
  query PrResolutionReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $after) {
          nodes {
            id
            isResolved
            comments(first: 1) {
              totalCount
              nodes {
                fullDatabaseId
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;

const THREAD_NODE_QUERY = /* GraphQL */ `
  query PrResolutionThreadNode($id: ID!) {
    node(id: $id) {
      ... on PullRequestReviewThread {
        id
        isResolved
        comments(first: 1) {
          totalCount
          nodes {
            fullDatabaseId
          }
        }
      }
    }
  }
`;

const RESOLVE_THREAD_MUTATION = /* GraphQL */ `
  mutation ResolveFixedThread($input: ResolveReviewThreadInput!) {
    resolveReviewThread(input: $input) {
      thread {
        id
        isResolved
      }
    }
  }
`;

type GitHubReviewComment = {
  id: number;
  pull_request_review_id: number | null;
  path: string;
  original_path?: string | null;
  line: number | null;
  original_line?: number | null;
  position: number | null;
  original_position?: number | null;
  updated_at: string;
  body: string;
  user?: { id?: number | null; login?: string | null; type?: string | null } | null;
};

type GitHubReview = {
  id: number;
  state: string;
  commit_id: string | null;
};

type GitHubPullRequest = {
  state: string;
  merged: boolean;
  draft?: boolean;
  head: { sha: string };
};

type ThreadRecord = {
  threadId: string;
  isResolved: boolean;
  rootCommentId: string | null;
  commentCount: number;
};

export type GitHubThreadResolutionState = {
  headSha: string;
  prOpen: boolean;
  prMerged: boolean;
  prDraft: boolean;
  threads: Map<string, ThreadRecord>;
  threadsByRootCommentId: Map<string, ThreadRecord>;
  comments: Map<number, GitHubReviewComment>;
  reviews: Map<number, GitHubReview>;
  botUserId: string;
  /** The installation grants `pull_requests: write`, which resolving requires. */
  canResolveThreads: boolean;
  truncated: boolean;
};

export type GitHubThreadResolutionClient = ReturnType<typeof createGitHubOctokit>;

type GitHubOctokit = GitHubThreadResolutionClient;

/**
 * The client for one installation. Every call it makes takes the organization's GitHub egress
 * route, so an IP allow list admits it; an installation with no egress route stays direct.
 */
async function createInstallationOctokit(
  installationId: string,
  token: string
): Promise<GitHubThreadResolutionClient> {
  const egress = await gitHubEgressFetchForInstallation(installationId);
  return createGitHubOctokit({ auth: token, egress });
}

/**
 * Mint one repository-scoped installation token and build its egress-aware client.
 * Callers resolving several candidates for the same repository share the result.
 */
export async function createGitHubThreadResolutionClient(params: {
  installationId: string;
  appType: GitHubAppType;
  repositoryId: number;
}): Promise<GitHubThreadResolutionClient> {
  const token = await generateGitHubRepositoryInstallationToken(
    params.installationId,
    params.repositoryId,
    params.appType
  );
  return createInstallationOctokit(params.installationId, token.token);
}

async function readThreads(
  octokit: GitHubOctokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ threads: ThreadRecord[]; truncated: boolean }> {
  const threads: ThreadRecord[] = [];
  let after: string | null = null;

  for (let pageIndex = 0; pageIndex < MAX_THREAD_PAGES; pageIndex += 1) {
    const response = (await octokit.request('POST /graphql', {
      query: REVIEW_THREADS_QUERY,
      variables: { owner, name: repo, number: prNumber, after },
    })) as {
      data: { data: unknown; errors?: unknown };
    };
    if (response.data.errors) throw new Error('GitHub reported errors reading review threads');

    const parsed = reviewThreadsPageSchema.safeParse(response.data.data);
    const page = parsed.success ? parsed.data.repository?.pullRequest?.reviewThreads : null;
    if (!page) throw new Error('GitHub did not return review threads');

    for (const node of page.nodes) {
      threads.push(threadRecord(node));
    }
    if (!page.pageInfo.hasNextPage) return { threads, truncated: false };
    after = page.pageInfo.endCursor;
    if (!after) throw new Error('GitHub did not return a review thread cursor');
  }

  return { threads, truncated: true };
}

function threadRecord(node: ReviewThreadNode): ThreadRecord {
  const root = node.comments.nodes[0]?.fullDatabaseId;
  return {
    threadId: node.id,
    isResolved: node.isResolved,
    rootCommentId: root === null || root === undefined ? null : String(root),
    commentCount: node.comments.totalCount,
  };
}

async function readThread(octokit: GitHubOctokit, threadId: string): Promise<ThreadRecord | null> {
  const response = (await octokit.request('POST /graphql', {
    query: THREAD_NODE_QUERY,
    variables: { id: threadId },
  })) as {
    data: { data: { node?: unknown } | null; errors?: unknown };
  };
  if (response.data.errors) throw new Error('GitHub reported errors reading a review thread');
  const parsed = reviewThreadNodeSchema.safeParse(response.data.data?.node);
  return parsed.success ? threadRecord(parsed.data) : null;
}

async function readReviewComments(
  octokit: GitHubOctokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ comments: Map<number, GitHubReviewComment>; truncated: boolean }> {
  const comments = new Map<number, GitHubReviewComment>();

  for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
    const { data } = await octokit.pulls.listReviewComments({
      owner,
      repo,
      pull_number: prNumber,
      per_page: PER_PAGE,
      page,
      sort: 'created',
      direction: 'desc',
    });
    for (const comment of data as GitHubReviewComment[]) {
      comments.set(comment.id, comment);
    }
    if (data.length < PER_PAGE) return { comments, truncated: false };
  }

  return { comments, truncated: true };
}

async function readReviews(
  octokit: GitHubOctokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ reviews: Map<number, GitHubReview>; truncated: boolean }> {
  const reviews = new Map<number, GitHubReview>();

  for (let page = 1; page <= MAX_REVIEW_PAGES; page += 1) {
    const { data } = await octokit.pulls.listReviews({
      owner,
      repo,
      pull_number: prNumber,
      per_page: PER_PAGE,
      page,
    });
    for (const review of data as GitHubReview[]) {
      if (review.state === 'PENDING') continue;
      reviews.set(review.id, review);
    }
    if (data.length < PER_PAGE) return { reviews, truncated: false };
  }

  return { reviews, truncated: true };
}

async function readPullRequest(
  octokit: GitHubOctokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<GitHubPullRequest> {
  const { data } = await octokit.pulls.get({
    owner,
    repo,
    pull_number: prNumber,
  });
  return data as GitHubPullRequest;
}

function isCommentByApp(comment: GitHubReviewComment, botUserId: string): boolean {
  return String(comment.user?.id ?? '') === botUserId;
}

/**
 * Read the provider state the resolution decision needs. Throws when a read
 * fails; a page-bound truncation is reported through `truncated` so the caller
 * can keep the candidates it did read.
 */
export async function readGitHubThreadResolutionState(params: {
  installationId: string;
  appType: GitHubAppType;
  repositoryId: number;
  owner: string;
  repo: string;
  prNumber: number;
}): Promise<GitHubThreadResolutionState> {
  const botUserId = getGitHubAppBotUserId(params.appType);
  const [token, installation] = await Promise.all([
    generateGitHubRepositoryInstallationToken(
      params.installationId,
      params.repositoryId,
      params.appType
    ),
    fetchGitHubInstallationDetails(params.installationId, params.appType),
  ]);
  const octokit = await createInstallationOctokit(params.installationId, token.token);

  const [pr, threadRead, commentRead, reviewRead] = await Promise.all([
    readPullRequest(octokit, params.owner, params.repo, params.prNumber),
    readThreads(octokit, params.owner, params.repo, params.prNumber),
    readReviewComments(octokit, params.owner, params.repo, params.prNumber),
    readReviews(octokit, params.owner, params.repo, params.prNumber),
  ]);

  const threads = new Map(threadRead.threads.map(thread => [thread.threadId, thread]));
  const threadsByRootCommentId = new Map<string, ThreadRecord>();
  for (const thread of threadRead.threads) {
    if (thread.rootCommentId) threadsByRootCommentId.set(thread.rootCommentId, thread);
  }

  return {
    headSha: pr.head.sha,
    prOpen: pr.state === 'open',
    prMerged: pr.merged === true,
    prDraft: pr.draft === true,
    threads,
    threadsByRootCommentId,
    comments: commentRead.comments,
    reviews: reviewRead.reviews,
    botUserId,
    canResolveThreads: installation.permissions['pull_requests'] === 'write',
    truncated: threadRead.truncated || commentRead.truncated || reviewRead.truncated,
  };
}

/**
 * Build the bounded candidate list for one attempt. Every unresolved,
 * un-replied thread whose root this app wrote in a submitted review before the
 * current head is eligible, including roots from earlier reviews: an
 * intermediate push may have left the finding open. Each candidate keeps the
 * head of the review that created it, so its fix evidence is compared against
 * that original diff rather than only the newest review.
 */
export function selectGitHubCandidates(params: {
  state: GitHubThreadResolutionState;
  currentHeadSha: string;
  maxCandidates: number;
}): CodeReviewThreadResolutionCandidate[] {
  // `viewerCanResolve` is false for app installation tokens even when the
  // mutation is permitted, so capability comes from the installation's
  // `pull_requests: write` grant instead.
  if (!params.state.canResolveThreads) return [];

  const candidates: CodeReviewThreadResolutionCandidate[] = [];

  for (const comment of params.state.comments.values()) {
    if (candidates.length >= params.maxCandidates) break;
    if (!isCommentByApp(comment, params.state.botUserId)) continue;
    if (comment.pull_request_review_id === null) continue;

    const review = params.state.reviews.get(comment.pull_request_review_id);
    if (!review?.commit_id) continue;
    // A root from the head under review belongs to a concurrent run, not to
    // prior feedback this follow-up can confirm.
    if (review.commit_id === params.currentHeadSha) continue;

    const path = comment.original_path ?? comment.path;
    if (!path) continue;

    const thread = params.state.threadsByRootCommentId.get(String(comment.id));
    if (!thread) continue;
    if (thread.isResolved || thread.commentCount !== 1) continue;

    candidates.push({
      threadId: thread.threadId,
      rootCommentId: String(comment.id),
      path,
      line: comment.original_line ?? comment.line ?? null,
      issueExcerpt: issueExcerpt(comment.body),
      rootUpdatedAt: comment.updated_at,
      reviewedHeadSha: review.commit_id,
    });
  }

  return candidates;
}

function issueExcerpt(body: string): string {
  const firstLine = body.split('\n').find(line => line.trim().length > 0) ?? '';
  return firstLine.trim().slice(0, 240);
}

/** Files that changed between two pinned commits, or null when unverifiable. */
export async function readGitHubChangedPaths(params: {
  installationId: string;
  appType: GitHubAppType;
  repositoryId: number;
  owner: string;
  repo: string;
  baseSha: string;
  headSha: string;
  client?: GitHubThreadResolutionClient;
}): Promise<Set<string> | null> {
  try {
    const octokit = params.client ?? (await createGitHubThreadResolutionClient(params));
    const files = new Set<string>();

    for (let page = 1; page <= 3; page += 1) {
      const { data } = await octokit.repos.compareCommits({
        owner: params.owner,
        repo: params.repo,
        base: params.baseSha,
        head: params.headSha,
        per_page: PER_PAGE,
        page,
      });
      // A force-pushed branch is diverged: the reviewed head is not an ancestor
      // of the current head, so its file delta is not evidence of a fix.
      if (data.status !== 'ahead' && data.status !== 'identical') return null;
      for (const file of data.files ?? []) {
        if (file.filename) files.add(file.filename);
        if (file.previous_filename) files.add(file.previous_filename);
      }
      if (files.size >= MAX_CHANGED_FILES) return files;
      if ((data.files?.length ?? 0) < PER_PAGE) return files;
    }

    // GitHub caps a comparison at 300 files; past the bound the evidence cannot
    // be verified for the truncated tail.
    return files.size >= MAX_CHANGED_FILES ? files : null;
  } catch {
    return null;
  }
}

export type GitHubThreadRecheck =
  | {
      ok: true;
      threadId: string;
      rootCommentId: string;
    }
  | { ok: false; reason: string };

/**
 * Recheck one candidate immediately before its write: open PR at the pinned
 * head, unresolved un-replied thread, unchanged root, resolvable by this
 * installation.
 */
export async function recheckGitHubCandidate(params: {
  installationId: string;
  appType: GitHubAppType;
  repositoryId: number;
  owner: string;
  repo: string;
  prNumber: number;
  pinnedHeadSha: string;
  candidate: CodeReviewThreadResolutionCandidate;
  expectedBotUserId: string;
  client?: GitHubThreadResolutionClient;
}): Promise<GitHubThreadRecheck> {
  const octokit = params.client ?? (await createGitHubThreadResolutionClient(params));

  const pr = await readPullRequest(octokit, params.owner, params.repo, params.prNumber);
  if (pr.state !== 'open' || pr.merged === true) return { ok: false, reason: 'pr_not_open' };
  if (pr.head.sha !== params.pinnedHeadSha) return { ok: false, reason: 'head_moved' };

  // Both reads depend only on the candidate, so issue them together. Capture a
  // comment rejection instead of letting it reject the race: thread validation
  // takes precedence, and the comment error re-throws only if the thread passes.
  const [thread, commentResult] = await Promise.all([
    readThread(octokit, params.candidate.threadId),
    octokit.pulls
      .getReviewComment({
        owner: params.owner,
        repo: params.repo,
        comment_id: Number(params.candidate.rootCommentId),
      })
      .then(
        response => ({ ok: true as const, data: response.data }),
        (error: unknown) => ({ ok: false as const, error })
      ),
  ]);
  if (!thread) return { ok: false, reason: 'thread_missing' };
  if (thread.isResolved) return { ok: false, reason: 'thread_resolved' };
  if (thread.commentCount !== 1) return { ok: false, reason: 'thread_replied' };
  if (thread.rootCommentId !== params.candidate.rootCommentId) {
    return { ok: false, reason: 'root_changed' };
  }
  if (!commentResult.ok) throw commentResult.error;

  const root = commentResult.data as GitHubReviewComment;
  if (!isCommentByApp(root, params.expectedBotUserId)) {
    return { ok: false, reason: 'not_app_owned' };
  }
  if (root.updated_at !== params.candidate.rootUpdatedAt) {
    return { ok: false, reason: 'root_edited' };
  }
  // An outdated anchor is normal when a fix replaces or deletes the commented
  // line. The original path is the stable anchor; the evidence compare decides
  // whether the fix is supported, not the live position.
  if ((root.original_path ?? root.path) !== params.candidate.path) {
    return { ok: false, reason: 'root_moved' };
  }

  return {
    ok: true,
    threadId: thread.threadId,
    rootCommentId: String(root.id),
  };
}

/**
 * Resolve one thread with the installation token. Throws on refusal or an
 * ambiguous result; the caller never retries and stops after the first failure.
 */
export async function resolveGitHubThread(params: {
  installationId: string;
  appType: GitHubAppType;
  repositoryId: number;
  threadId: string;
  client?: GitHubThreadResolutionClient;
}): Promise<void> {
  const octokit = params.client ?? (await createGitHubThreadResolutionClient(params));
  const response = (await octokit.request('POST /graphql', {
    query: RESOLVE_THREAD_MUTATION,
    variables: { input: { threadId: params.threadId } },
  })) as {
    data: {
      data: {
        resolveReviewThread: {
          thread: { id: string; isResolved: boolean };
        } | null;
      } | null;
      errors?: unknown;
    };
  };

  const thread = response.data.data?.resolveReviewThread?.thread;
  if (response.data.errors || !thread || thread.isResolved !== true) {
    logExceptInTest('[thread-resolution] GitHub did not confirm the resolve mutation', {
      threadId: params.threadId,
    });
    throw new Error('GitHub did not confirm the resolve mutation');
  }
}
