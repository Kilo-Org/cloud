import 'server-only';

import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import * as z from 'zod';
import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';

import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_terms_acceptances, type OperationLedgerRow } from '@kilocode/db/schema';
import { buildPrOperationSettledOutboxEvent } from '@kilocode/app-shared/analytics';
import {
  CommentKindSchema,
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE as PR_OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  OPERATION_PERSISTENCE_FAILED_MESSAGE as PR_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE as PR_REPLAY_FAILED_MESSAGE,
  OPERATION_RESULT_UNREADABLE_MESSAGE as PR_LEDGER_RESULT_UNREADABLE_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE as PR_LEDGER_SETTLE_FAILED_MESSAGE,
  PR_AMBIGUOUS_MESSAGE,
  PR_CONFLICT_MESSAGE,
  TERMS_REQUIRED_MESSAGE,
  prIntentFingerprint,
  type PrLedgerIntent,
  type ReviewSide,
} from '@kilocode/app-shared/pr-review';
import { CURRENT_UGC_TERMS_VERSION } from '@kilocode/app-shared/moderation';
import {
  admitOperation,
  markReconcilePending,
  recordOperationAcceptance,
  settleOperation,
} from '@kilocode/db/operation-ledger';
import PR_REVIEW_GRAPHQL_OPERATIONS from '@/lib/github-pr-review/github-graphql-operations.json';
import type { createGitHubPrReviewOctokit } from '@/lib/github-pr-review/client';
import { withControlPlaneReadBudget } from '@/lib/control-plane-read-budget';
import {
  buildChecksResult,
  buildFilesPage,
  buildInboxResult,
  buildOverviewDto,
  buildReviewThreadsResult,
  sliceFileLines,
  type GraphQlInboxNode,
  type OverviewGraphQlData,
} from '@/lib/github-pr-review/mappers';
import {
  CHECKS_MAX_PAGES,
  CHECKS_PAGE_SIZE,
  CONVERSATION_COMMENTS_MAX_BYTES,
  CONVERSATION_COMMENTS_MAX_PAGES,
  CONVERSATION_COMMENTS_PAGE_SIZE,
  FILE_LINES_MAX,
  FILE_READ_MAX_BYTES,
  FILE_READ_TOO_LARGE_MESSAGE,
  FILES_MAX_PAGES,
  FILES_PAGE_SIZE,
  INBOX_PAGE_SIZE,
  REVIEW_THREAD_COMMENTS_BATCH_SIZE,
  REVIEW_THREAD_COMMENTS_MAX_PAGES,
  REVIEW_THREAD_COMMENTS_PAGE_SIZE,
  REVIEW_THREAD_INITIAL_COMMENTS_PAGE_SIZE,
  REVIEW_THREADS_MAX_BYTES,
  REVIEW_THREADS_PAGE_SIZE,
  REVIEW_THREADS_READ_TIMEOUT_MS,
} from '@/lib/github-pr-review/dtos';
import { throwTrpcFromGraphQlErrors, withGitHubUserTokenRetry } from '@/lib/github-pr-review/retry';
import { classifyGitHubHttpError } from '@/lib/github-pr-review/errors';
import { getGitHubUserAccessToken } from '@/lib/integrations/platforms/github/user-token-client';
import { lastLinkedPage } from '@/lib/integrations/platforms/github/link-header';
import {
  AutoMergeMethodSchema,
  CommentPositionSchema,
  MergeMethodSchema,
  ReactionContentSchema,
  ReviewEventSchema,
  buildAddReactionVariables,
  buildCreateReviewCommentParams,
  buildDeleteCommentParams,
  buildDeleteRefParams,
  buildDisableAutoMergeVariables,
  buildEnableAutoMergeVariables,
  buildMergePullRequestParams,
  buildRemoveReactionVariables,
  buildReplyToCommentParams,
  buildResolveThreadVariables,
  buildSubmitReviewParams,
  buildUnresolveThreadVariables,
  buildUpdateBranchParams,
  buildUpdateCommentParams,
} from '@/lib/github-pr-review/mutations';

const ownerRepoRegex = /^[A-Za-z0-9_.-]+$/;

const ownerRepoSchema = z
  .object({
    owner: z.string().regex(ownerRepoRegex),
    repo: z.string().regex(ownerRepoRegex),
  })
  .strict();

// Client-generated UUID, stable across retries of one user intent. When
// present, the procedure admits the operation into the shared ledger and
// becomes retry-safe (P1-A-08c); when absent, the legacy non-ledger path
// runs unchanged (older mobile clients keep working).
const operationKeySchema = z.string().min(1).max(128).optional();

const prNumberSchema = z.number().int().positive();

const GetPullRequestInput = ownerRepoSchema.extend({ number: prNumberSchema }).strict();

const ListChecksInput = ownerRepoSchema.extend({ ref: z.string().min(1).max(255) }).strict();

// tRPC's `useInfiniteQuery` integration injects a `direction` discriminator
// ('forward'|'backward') into the procedure input alongside `cursor`. The input
// stays `.strict()` (unknown fields still rejected), so it must accept it
// explicitly or every infinite-query page 400s.
const infiniteQueryDirection = z.enum(['forward', 'backward']).optional();

const ListFilesInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    cursor: z.number().int().min(1).max(FILES_MAX_PAGES).optional(),
    direction: infiniteQueryDirection,
  })
  .strict();

const GetFileLinesInput = ownerRepoSchema
  .extend({
    ref: z.string().min(1).max(255),
    path: z.string().min(1).max(1024),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .strict()
  .refine(v => v.endLine >= v.startLine, {
    message: 'endLine must be >= startLine',
  });

const ListReviewThreadsInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    cursor: z.string().min(1).optional(),
    direction: infiniteQueryDirection,
  })
  .strict();

const ListInboxInput = z
  .object({
    cursor: z.string().min(1).max(512).optional(),
    direction: infiniteQueryDirection,
  })
  .strict();

const CreateReviewCommentInput = CommentPositionSchema.extend({
  ...ownerRepoSchema.shape,
  number: prNumberSchema,
  body: z.string().min(1).max(65_535),
  commitSha: z.string().min(40).max(64),
  operationKey: operationKeySchema,
}).strict();

const ReplyToCommentInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    commentId: z.number().int().positive(),
    body: z.string().min(1).max(65_535),
    operationKey: operationKeySchema,
  })
  .strict();

const AddIssueCommentInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    body: z.string().min(1).max(65_535),
    operationKey: operationKeySchema,
  })
  .strict();

// A posted PR comment is either an inline review comment (`pulls.*`) or a PR
// conversation/issue comment (`issues.*`). The two endpoints take the same
// `comment_id`, so the client only has to say which kind it is editing.
const UpdateCommentInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    commentId: z.number().int().positive(),
    kind: CommentKindSchema,
    body: z.string().min(1).max(65_535),
  })
  .strict();

const DeleteCommentInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    commentId: z.number().int().positive(),
    kind: CommentKindSchema,
  })
  .strict();

const SubmitReviewInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    event: ReviewEventSchema,
    body: z.string().min(1).max(65_535).optional(),
    commitSha: z.string().min(40).max(64),
    comments: z
      .array(
        CommentPositionSchema.extend({
          body: z.string().min(1).max(65_535),
        }).strict()
      )
      .max(100)
      .optional(),
    operationKey: operationKeySchema,
  })
  .strict();

const ThreadIdInput = z.object({ threadId: z.string().min(1).max(256) }).strict();

const ReactionInput = z
  .object({
    commentNodeId: z.string().min(1).max(256),
    content: ReactionContentSchema,
  })
  .strict();

// `headRef` and `isCrossRepo` were required in an earlier wire version. Older
// shipped mobile clients still send them; newer clients omit them entirely.
// The schema stays `.strict()` (so genuinely unknown fields are still
// rejected) and tolerates these two legacy fields — they are accepted and
// IGNORED. The server derives the authoritative head ref / same-repo
// identity from `octokit.pulls.get` so a caller cannot spoof which ref gets
// deleted. Aligns with the tolerate-not-reject pattern near `direction`
// above.
const MergePullRequestInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    method: MergeMethodSchema,
    commitTitle: z.string().min(1).max(255).optional(),
    commitMessage: z.string().min(1).max(65_535).optional(),
    deleteBranch: z.boolean(),
    expectedHeadSha: z.string().min(40).max(64),
    operationKey: operationKeySchema,
    // Legacy fields — accepted for backward compat, ignored by the server.
    headRef: z.string().min(1).max(255).optional(),
    isCrossRepo: z.boolean().optional(),
  })
  .strict();

const UpdateBranchInput = ownerRepoSchema
  .extend({
    number: prNumberSchema,
    expectedHeadSha: z.string().min(40).max(64),
  })
  .strict();

// Both auto-merge mutations address the pull request by its GraphQL node id:
// the caller's own token is authorized against that node, and neither mutation
// is ledgered, so `owner`/`repo`/`number` carry no authorization or keying
// weight. They were REQUIRED by an earlier wire version and older shipped
// mobile clients still send them, so the schema keeps `.strict()` (unknown
// fields are still rejected) and tolerates all three as accepted and IGNORED.
// `method`/`commitTitle`/`commitMessage` are enable-only: `disableAutoMerge`
// reads nothing but `prNodeId`.
const AutoMergeNodeInput = z
  .object({
    prNodeId: z.string().min(1).max(256),
    // Legacy fields — accepted for backward compat, ignored by the server.
    owner: z.string().regex(ownerRepoRegex).optional(),
    repo: z.string().regex(ownerRepoRegex).optional(),
    number: prNumberSchema.optional(),
  })
  .strict();

const EnableAutoMergeInput = AutoMergeNodeInput.extend({
  method: AutoMergeMethodSchema.optional(),
  commitTitle: z.string().min(1).max(255).optional(),
  commitMessage: z.string().min(1).max(65_535).optional(),
  expectedHeadOid: z.string().min(40).max(64).optional(),
}).strict();

// Overview enrichment: the aggregate review decision plus the three sidebar
// boxes REST cannot answer — per-reviewer state, pending review requests, and
// the issues this PR closes. `latestReviews` returns ONE node per reviewer
// (their newest review), which is exactly what GitHub's own sidebar lists.
// Only the `User` inline fragment is selected on `requestedReviewer`: a
// requested team has no login or avatar and is dropped by the mapper.
const PULL_REQUEST_FRAGMENT_QUERY = /* GraphQL */ `
  query ${PR_REVIEW_GRAPHQL_OPERATIONS.PrReviewDecision}($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewDecision
        latestReviews(first: 25) {
          nodes {
            state
            author {
              login
              avatarUrl
            }
          }
        }
        reviewRequests(first: 25) {
          nodes {
            requestedReviewer {
              ... on User {
                login
                avatarUrl
              }
            }
          }
        }
        closingIssuesReferences(first: 10) {
          nodes {
            number
            title
            url
            closed
          }
        }
      }
    }
    viewer {
      login
    }
  }
`;

const REVIEW_THREADS_QUERY = /* GraphQL */ `
  query ${PR_REVIEW_GRAPHQL_OPERATIONS.PrReviewThreads}(
    $owner: String!
    $name: String!
    $number: Int!
    $first: Int!
    $after: String
    $includeConversation: Boolean!
  ) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        comments(first: ${CONVERSATION_COMMENTS_PAGE_SIZE}) @include(if: $includeConversation) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            databaseId
            id
            body
            createdAt
            author {
              login
              avatarUrl
            }
            reactionGroups {
              content
              viewerHasReacted
              reactors(first: 0) {
                totalCount
              }
            }
          }
        }
        reviewThreads(first: $first, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            isResolved
            isOutdated
            subjectType
            path
            line
            startLine
            originalLine
            originalStartLine
            diffSide
            comments(first: ${REVIEW_THREAD_INITIAL_COMMENTS_PAGE_SIZE}) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                databaseId
                id
                body
                diffHunk
                createdAt
                author {
                  login
                  avatarUrl
                }
                reactionGroups {
                  content
                  viewerHasReacted
                  reactors(first: 0) {
                    totalCount
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY = /* GraphQL */ `
  query ${PR_REVIEW_GRAPHQL_OPERATIONS.PrReviewThreadComments}($threadId: ID!, $first: Int!, $after: String) {
    node(id: $threadId) {
      ... on PullRequestReviewThread {
        comments(first: $first, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            databaseId
            id
            body
            createdAt
            author {
              login
              avatarUrl
            }
            reactionGroups {
              content
              viewerHasReacted
              reactors(first: 0) {
                totalCount
              }
            }
          }
        }
      }
    }
  }
`;

// Overflows from several review threads are fetched in one GraphQL request by
// aliasing `node(id: …)` for each thread. Aliases are generated for the exact
// batch size so every declared variable is used; single-thread batches use
// REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY instead.
function buildThreadCommentsBatchQuery(threadCount: number): string {
  const variableDefs: string[] = [];
  const selections: string[] = [];
  for (let i = 0; i < threadCount; i += 1) {
    variableDefs.push(`$id${i}: ID!`, `$after${i}: String`);
    selections.push(`
      t${i}: node(id: $id${i}) {
        ... on PullRequestReviewThread {
          comments(first: ${REVIEW_THREAD_COMMENTS_PAGE_SIZE}, after: $after${i}) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              databaseId
              id
              body
              createdAt
              author {
                login
                avatarUrl
              }
              reactionGroups {
                content
                viewerHasReacted
                reactors(first: 0) {
                  totalCount
                }
              }
            }
          }
        }
      }`);
  }
  const selectionBlock = selections.join('\n');
  return `query ${PR_REVIEW_GRAPHQL_OPERATIONS.PrReviewThreadCommentsBatch}(${variableDefs.join(', ')}) {${selectionBlock}\n}`;
}

// Canonical full-size batch document, validated against GitHub's GraphQL SDL.
const REVIEW_THREAD_COMMENTS_BATCH_QUERY = buildThreadCommentsBatchQuery(
  REVIEW_THREAD_COMMENTS_BATCH_SIZE
);

// Generated aliased documents are reused per batch size (1..BATCH_SIZE), so
// repeated follow-up rounds never rebuild the same query string.
const threadCommentsBatchQueries: Array<string | undefined> = [];

function getThreadCommentsBatchQuery(threadCount: number): string {
  if (threadCount === REVIEW_THREAD_COMMENTS_BATCH_SIZE) {
    return REVIEW_THREAD_COMMENTS_BATCH_QUERY;
  }
  let query = threadCommentsBatchQueries[threadCount];
  if (query === undefined) {
    query = buildThreadCommentsBatchQuery(threadCount);
    threadCommentsBatchQueries[threadCount] = query;
  }
  return query;
}

// PR conversation (issue) comments — separate from reviewThreads so this
// connection can be paginated to completion on the first listReviewThreads
// page only. Node selection matches the live review-comment selection so
// normalizeComment / normalizeReactions apply unchanged.
const CONVERSATION_COMMENTS_QUERY = /* GraphQL */ `
  query ${PR_REVIEW_GRAPHQL_OPERATIONS.PrReviewConversationComments}(
    $owner: String!
    $name: String!
    $number: Int!
    $first: Int!
    $after: String
  ) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        comments(first: $first, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            databaseId
            id
            body
            createdAt
            author {
              login
              avatarUrl
            }
            reactionGroups {
              content
              viewerHasReacted
              reactors(first: 0) {
                totalCount
              }
            }
          }
        }
      }
    }
  }
`;

const INBOX_QUERY = /* GraphQL */ `
  query ${PR_REVIEW_GRAPHQL_OPERATIONS.PrReviewInbox}($q: String!, $first: Int!, $after: String) {
    search(query: $q, type: ISSUE, first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        ... on PullRequest {
          number
          title
          isDraft
          updatedAt
          author {
            login
            avatarUrl
          }
          repository {
            name
            owner {
              login
            }
          }
        }
      }
    }
  }
`;

// Server-fixed. The caller never supplies or influences the search string, so
// the inbox can only ever return pull requests the caller's own GitHub token
// can already see, and a caller cannot widen the query.
export const INBOX_SEARCH_QUERY = 'is:open is:pr review-requested:@me archived:false';

const ENABLE_AUTO_MERGE_MUTATION = /* GraphQL */ `
  mutation ${PR_REVIEW_GRAPHQL_OPERATIONS.EnableAutoMerge}($input: EnablePullRequestAutoMergeInput!) {
    enablePullRequestAutoMerge(input: $input) {
      pullRequest {
        id
      }
    }
  }
`;

const DISABLE_AUTO_MERGE_MUTATION = /* GraphQL */ `
  mutation ${PR_REVIEW_GRAPHQL_OPERATIONS.DisableAutoMerge}($input: DisablePullRequestAutoMergeInput!) {
    disablePullRequestAutoMerge(input: $input) {
      pullRequest {
        id
      }
    }
  }
`;

const RESOLVE_THREAD_MUTATION = /* GraphQL */ `
  mutation ${PR_REVIEW_GRAPHQL_OPERATIONS.ResolveThread}($input: ResolveReviewThreadInput!) {
    resolveReviewThread(input: $input) {
      thread {
        id
        isResolved
      }
    }
  }
`;

const UNRESOLVE_THREAD_MUTATION = /* GraphQL */ `
  mutation ${PR_REVIEW_GRAPHQL_OPERATIONS.UnresolveThread}($input: UnresolveReviewThreadInput!) {
    unresolveReviewThread(input: $input) {
      thread {
        id
        isResolved
      }
    }
  }
`;

const ADD_REACTION_MUTATION = /* GraphQL */ `
  mutation ${PR_REVIEW_GRAPHQL_OPERATIONS.AddReaction}($input: AddReactionInput!) {
    addReaction(input: $input) {
      reaction {
        content
      }
    }
  }
`;

const REMOVE_REACTION_MUTATION = /* GraphQL */ `
  mutation ${PR_REVIEW_GRAPHQL_OPERATIONS.RemoveReaction}($input: RemoveReactionInput!) {
    removeReaction(input: $input) {
      reaction {
        content
      }
    }
  }
`;

// Mirrors GitHub's ReactionGroup (not Reaction): reactionGroups is an
// unpaginated list of all group types; only groups with totalCount > 0 are kept.
type GraphQlReactionGroup = {
  content: string;
  viewerHasReacted: boolean;
  reactors?: { totalCount: number } | null;
};

type GraphQlCommentNode = {
  databaseId: number;
  id: string;
  body: string;
  diffHunk?: string | null;
  createdAt: string;
  author: { login: string; avatarUrl: string } | null;
  reactionGroups: GraphQlReactionGroup[];
};

type GraphQlCommentConnection = {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: GraphQlCommentNode[];
};

type GraphQlReviewThreadNode = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  subjectType: 'LINE' | 'FILE' | null;
  path: string | null;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  diffSide: ReviewSide | null;
  comments: GraphQlCommentConnection;
};

function normalizeReactions(groups: GraphQlReactionGroup[]) {
  return groups
    .map(g => ({
      content: g.content,
      count: g.reactors?.totalCount ?? 0,
      viewerHasReacted: Boolean(g.viewerHasReacted),
    }))
    .filter(r => r.count > 0);
}

function normalizeComment(node: GraphQlCommentNode) {
  return {
    databaseId: node.databaseId,
    id: node.id,
    body: node.body,
    createdAt: node.createdAt,
    author: node.author,
    reactions: normalizeReactions(node.reactionGroups ?? []),
  };
}

// Exported for unit testing the follow-up pagination loop.
export const REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY_FOR_TEST = REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY;
export const REVIEW_THREAD_COMMENTS_BATCH_QUERY_FOR_TEST = REVIEW_THREAD_COMMENTS_BATCH_QUERY;
export const CONVERSATION_COMMENTS_QUERY_FOR_TEST = CONVERSATION_COMMENTS_QUERY;

// All raw PR-Review GraphQL documents defined in this router, collected as a
// single exported record so the schema-validity test enumerates docs from
// module exports (newly added docs are auto-covered). Keys are the
// operation name / mutation tag; values are the unchanged document strings.
export const PR_REVIEW_GRAPHQL_DOCUMENTS = {
  PULL_REQUEST_FRAGMENT_QUERY,
  REVIEW_THREADS_QUERY,
  REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY,
  REVIEW_THREAD_COMMENTS_BATCH_QUERY,
  CONVERSATION_COMMENTS_QUERY,
  INBOX_QUERY,
  ENABLE_AUTO_MERGE_MUTATION,
  DISABLE_AUTO_MERGE_MUTATION,
  RESOLVE_THREAD_MUTATION,
  UNRESOLVE_THREAD_MUTATION,
  ADD_REACTION_MUTATION,
  REMOVE_REACTION_MUTATION,
} as const;

// Exported for unit testing the reaction DTO invariant pinned against
// GitHub's actual `reactionGroups` shape. The downstream DTO contract —
// `Array<{ content: string; count: number; viewerHasReacted: boolean }>` —
// is consumed by `mappers.ts` and the mobile reactions row and must NOT
// change shape; see `normalize-reactions.test.ts`.
export const normalizeReactions_FOR_TEST = normalizeReactions;
export const normalizeComment_FOR_TEST = normalizeComment;

const REVIEW_THREADS_UNAVAILABLE_MESSAGE = 'Review threads took too long to load. Try again.';

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// UTF-8 byte length JSON.stringify emits for the code point at `index` without
// building the escaped copy. Quotes, backslashes and control characters expand
// to two or six ASCII bytes, lone surrogates escape to `\uXXXX`, and valid
// surrogate pairs stay four bytes.
function jsonStringCodePointByteLength(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (
    code === 0x22 ||
    code === 0x5c ||
    code === 0x08 ||
    code === 0x0c ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x09
  ) {
    return 2;
  }
  if (code < 0x20) return 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (isHighSurrogate(code)) {
    return isLowSurrogate(value.charCodeAt(index + 1)) ? 4 : 6;
  }
  if (isLowSurrogate(code)) return 6;
  return 3;
}

function jsonStringCodePointWidth(value: string, index: number): number {
  return isHighSurrogate(value.charCodeAt(index)) && isLowSurrogate(value.charCodeAt(index + 1))
    ? 2
    : 1;
}

function jsonStringContentByteLength(value: string): number {
  let bytes = 0;
  let index = 0;
  while (index < value.length) {
    bytes += jsonStringCodePointByteLength(value, index);
    index += jsonStringCodePointWidth(value, index);
  }
  return bytes;
}

function sliceJsonStringContentToByteLength(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  let used = 0;
  let index = 0;
  while (index < value.length) {
    const bytes = jsonStringCodePointByteLength(value, index);
    if (used + bytes > maxBytes) break;
    used += bytes;
    index += jsonStringCodePointWidth(value, index);
  }
  return value.slice(0, index);
}

// The mapped comment DTO is serialized as JSON in the response, so its quoted
// keys, escaped body text and complete reaction objects all count. The +1
// reserves the array separator before the next comment; the enclosing brackets
// are accounted for by the response envelope.
function serializedCommentByteSize(comment: ReturnType<typeof normalizeComment>): number {
  return (
    jsonByteLength({
      commentId: comment.databaseId,
      nodeId: comment.id,
      author: comment.author
        ? { login: comment.author.login, avatarUrl: comment.author.avatarUrl }
        : null,
      bodyMarkdown: comment.body,
      createdAt: comment.createdAt,
      reactions: comment.reactions.map(reaction => ({
        content: reaction.content,
        count: reaction.count,
        viewerHasReacted: reaction.viewerHasReacted,
      })),
    }) + 1
  );
}

// Serialized size of the fixed response envelope, including the optional
// truncation markers and the actual cursor string. Subtracting this before
// allocating content keeps JSON punctuation and flag keys inside the ceiling.
function reviewThreadsEnvelopeByteLength(nextCursor: string | null): number {
  return jsonByteLength({
    threads: [],
    conversation: [],
    nextCursor,
    truncated: true,
    threadCommentsTruncated: true,
    threadsTruncated: true,
  });
}

// Serialized metadata size of one review thread with both variable string
// fields set to null and an empty comments array. The two null placeholders
// are replaced by their escaped string fields' delta below.
function threadMetadataBaseByteSize(node: GraphQlReviewThreadNode): number {
  return jsonByteLength({
    threadId: node.id,
    isResolved: node.isResolved,
    isOutdated: node.isOutdated,
    subjectType: node.subjectType === 'FILE' ? 'FILE' : 'LINE',
    path: null,
    line: node.line ?? null,
    startLine: node.startLine ?? null,
    originalLine: node.originalLine ?? null,
    originalStartLine: node.originalStartLine ?? null,
    diffSide: node.diffSide === 'LEFT' || node.diffSide === 'RIGHT' ? node.diffSide : null,
    diffHunk: null,
    comments: [],
  });
}

// A non-null JSON string field is `"..."` while null is 4 bytes, so its
// serialized delta is escaped content bytes minus 2. A short string can be
// smaller than null; clamp to 0 so the null placeholder remains an upper bound.
function jsonStringFieldDeltaByteLength(value: string): number {
  return Math.max(0, jsonStringContentByteLength(value) - 2);
}

// Allocates each retained thread's metadata (id, path, diffHunk) from the
// shared byte budget. Oversized diffHunks/paths are clamped rather than
// retained whole, and a thread whose identifier + metadata cannot fit is
// dropped, so the serialized result never exceeds REVIEW_THREADS_MAX_BYTES.
function retainThreadsWithinByteBudget(
  nodes: GraphQlReviewThreadNode[],
  maxBytes: number
): {
  threads: Array<{ node: GraphQlReviewThreadNode; path: string | null; diffHunk: string | null }>;
  usedBytes: number;
  truncated: boolean;
} {
  const threads: Array<{
    node: GraphQlReviewThreadNode;
    path: string | null;
    diffHunk: string | null;
  }> = [];
  let usedBytes = 0;
  let truncated = false;
  for (const node of nodes) {
    const remaining = maxBytes - usedBytes;
    // +1 reserves the JSON comma between retained threads.
    const baseBytes = threadMetadataBaseByteSize(node) + 1;
    if (baseBytes > remaining) {
      truncated = true;
      continue;
    }
    let left = remaining - baseBytes;
    const originalPath = node.path ?? null;
    let path = originalPath;
    let pathDelta = 0;
    if (originalPath !== null) {
      if (jsonStringFieldDeltaByteLength(originalPath) > left) {
        path = sliceJsonStringContentToByteLength(originalPath, left + 2);
        truncated = true;
      }
      pathDelta = jsonStringFieldDeltaByteLength(path ?? '');
      left -= pathDelta;
    }
    const originalDiffHunk = node.comments.nodes[0]?.diffHunk ?? null;
    let diffHunk = originalDiffHunk;
    let diffHunkDelta = 0;
    if (originalDiffHunk !== null) {
      if (jsonStringFieldDeltaByteLength(originalDiffHunk) > left) {
        diffHunk = sliceJsonStringContentToByteLength(originalDiffHunk, left + 2);
        truncated = true;
      }
      diffHunkDelta = jsonStringFieldDeltaByteLength(diffHunk ?? '');
      left -= diffHunkDelta;
    }
    usedBytes += baseBytes + pathDelta + diffHunkDelta;
    threads.push({ node, path, diffHunk });
  }
  return { threads, usedBytes, truncated };
}

type CommentByteBudget = {
  maxBytes: number;
  usedBytes: number;
  truncated: boolean;
};

function createCommentByteBudget(maxBytes: number): CommentByteBudget {
  return { maxBytes, usedBytes: 0, truncated: false };
}

function appendCommentWithinBudget(
  comments: ReturnType<typeof normalizeComment>[],
  comment: ReturnType<typeof normalizeComment>,
  budget: CommentByteBudget
): void {
  if (budget.truncated) return;
  const bytes = serializedCommentByteSize(comment);
  if (budget.usedBytes + bytes > budget.maxBytes) {
    budget.truncated = true;
    return;
  }
  budget.usedBytes += bytes;
  comments.push(comment);
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: REVIEW_THREADS_UNAVAILABLE_MESSAGE,
    });
  }
}

async function fetchThreadCommentsPage(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  threadId: string;
  cursor: string;
  signal?: AbortSignal;
}): Promise<GraphQlCommentConnection | null> {
  const { octokit, threadId, cursor, signal } = args;
  const response = (await octokit.request('POST /graphql', {
    query: REVIEW_THREAD_COMMENTS_FOLLOWUP_QUERY,
    variables: { threadId, first: REVIEW_THREAD_COMMENTS_PAGE_SIZE, after: cursor },
    ...(signal ? { request: { signal } } : {}),
  })) as {
    data: {
      data: { node: { comments: GraphQlCommentConnection } | null } | null;
      errors?: unknown;
    };
  };
  throwTrpcFromGraphQlErrors(response.data.errors as never);
  return response.data.data?.node?.comments ?? null;
}

async function fetchThreadCommentsBatchPage(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  requests: Array<{ threadId: string; cursor: string }>;
  signal?: AbortSignal;
}): Promise<Array<GraphQlCommentConnection | null>> {
  const { octokit, requests, signal } = args;
  if (requests.length === 1) {
    const singleRequest = requests[0];
    if (singleRequest) {
      return [
        await fetchThreadCommentsPage({
          octokit,
          threadId: singleRequest.threadId,
          cursor: singleRequest.cursor,
          signal,
        }),
      ];
    }
  }
  const variables: Record<string, unknown> = {};
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index];
    if (!request) continue;
    variables[`id${index}`] = request.threadId;
    variables[`after${index}`] = request.cursor;
  }
  const response = (await octokit.request('POST /graphql', {
    query: getThreadCommentsBatchQuery(requests.length),
    variables,
    ...(signal ? { request: { signal } } : {}),
  })) as {
    data: {
      data: Record<string, { comments: GraphQlCommentConnection } | null> | null;
      errors?: unknown;
    };
  };
  throwTrpcFromGraphQlErrors(response.data.errors as never);
  const connections: Array<GraphQlCommentConnection | null> = new Array(requests.length);
  for (let index = 0; index < requests.length; index += 1) {
    connections[index] = response.data.data?.[`t${index}`]?.comments ?? null;
  }
  return connections;
}

type ThreadCommentsState = {
  collected: ReturnType<typeof normalizeComment>[];
  cursor: string | null;
  hasNext: boolean;
  pagesLoaded: number;
};

function initialThreadCommentsState(
  connection: GraphQlCommentConnection,
  budget: CommentByteBudget
): ThreadCommentsState {
  const cursor = connection.pageInfo.endCursor;
  const nodes = connection.nodes ?? [];
  const collected: ReturnType<typeof normalizeComment>[] = [];
  for (const node of nodes) {
    appendCommentWithinBudget(collected, normalizeComment(node), budget);
  }
  return {
    collected,
    cursor,
    hasNext: connection.pageInfo.hasNextPage && Boolean(cursor) && !budget.truncated,
    pagesLoaded: 1,
  };
}

function advanceThreadCommentsState(
  state: ThreadCommentsState,
  connection: GraphQlCommentConnection | null,
  budget: CommentByteBudget
): void {
  if (!connection || !connection.nodes) {
    state.hasNext = false;
    state.cursor = null;
    return;
  }
  for (const node of connection.nodes) {
    appendCommentWithinBudget(state.collected, normalizeComment(node), budget);
  }
  if (budget.truncated) {
    state.hasNext = false;
    return;
  }
  const nextCursor = connection.pageInfo.endCursor;
  if (!connection.pageInfo.hasNextPage || !nextCursor || nextCursor === state.cursor) {
    state.hasNext = false;
    state.cursor = nextCursor;
    return;
  }
  state.hasNext = true;
  state.cursor = nextCursor;
}

export async function fetchAllThreadComments(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  threadId: string;
  initialConnection: GraphQlCommentConnection;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<{ comments: ReturnType<typeof normalizeComment>[]; truncated: boolean }> {
  const { octokit, threadId, initialConnection, signal } = args;
  const budget = createCommentByteBudget(args.maxBytes ?? REVIEW_THREADS_MAX_BYTES);
  const state = initialThreadCommentsState(initialConnection, budget);
  // Follow the comment cursor until GitHub reports no next page, the
  // REVIEW_THREAD_COMMENTS_MAX_PAGES ceiling (410 comments), or the byte cap.
  while (
    state.hasNext &&
    state.cursor &&
    state.pagesLoaded < REVIEW_THREAD_COMMENTS_MAX_PAGES &&
    !budget.truncated
  ) {
    assertNotAborted(signal);
    const connection = await fetchThreadCommentsPage({
      octokit,
      threadId,
      cursor: state.cursor,
      signal,
    });
    state.pagesLoaded += 1;
    advanceThreadCommentsState(state, connection, budget);
  }
  // A thread that still reports a next page after the loop hit the ceiling.
  return { comments: state.collected, truncated: budget.truncated || state.hasNext };
}

export async function fetchAllThreadsComments(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  threads: Array<{ id: string; comments: GraphQlCommentConnection }>;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<{ commentsByThread: ReturnType<typeof normalizeComment>[][]; truncated: boolean }> {
  const { octokit, threads, signal } = args;
  const budget = createCommentByteBudget(args.maxBytes ?? REVIEW_THREADS_MAX_BYTES);
  const states: ThreadCommentsState[] = [];
  let hasFollowUp = false;
  for (const thread of threads) {
    const state = initialThreadCommentsState(thread.comments, budget);
    states.push(state);
    if (state.hasNext && state.cursor) hasFollowUp = true;
  }
  const collected: ReturnType<typeof normalizeComment>[][] = [];
  for (const state of states) {
    collected.push(state.collected);
  }
  if (!hasFollowUp) {
    return { commentsByThread: collected, truncated: budget.truncated };
  }

  // This controller cancels speculative follow-up requests when the walk
  // finishes, truncates, or fails without aborting any sibling leg that
  // supplied `signal`.
  const walkController = new AbortController();
  const forwardOuterAbort = () => walkController.abort(signal?.reason);
  if (signal?.aborted) {
    walkController.abort(signal?.reason);
  } else {
    signal?.addEventListener('abort', forwardOuterAbort, { once: true });
  }

  const MAX_CONCURRENT_BATCHES = 3;
  type BatchOutcome =
    | { ok: true; connections: Array<GraphQlCommentConnection | null> }
    | { ok: false; error: unknown };
  type BatchRun = { offset: number; end: number; outcome: Promise<BatchOutcome> };

  try {
    // Each outer pass advances every thread that still has a bounded follow-up
    // page; threads are grouped into batches of at most five and at most three
    // batches run concurrently. Results are applied in original batch and
    // thread order so the shared byte budget and comment order stay
    // deterministic.
    const overflow: Array<{ state: ThreadCommentsState; threadId: string; cursor: string }> = [];
    for (;;) {
      if (budget.truncated) break;
      assertNotAborted(signal);
      overflow.length = 0;
      for (let index = 0; index < states.length; index += 1) {
        const state = states[index];
        const thread = threads[index];
        if (
          !state ||
          !thread ||
          !state.hasNext ||
          !state.cursor ||
          state.pagesLoaded >= REVIEW_THREAD_COMMENTS_MAX_PAGES
        ) {
          continue;
        }
        overflow.push({ state, threadId: thread.id, cursor: state.cursor });
      }
      if (overflow.length === 0) break;

      const batches: Array<{
        offset: number;
        end: number;
        requests: Array<{ threadId: string; cursor: string }>;
      }> = [];
      for (let offset = 0; offset < overflow.length; offset += REVIEW_THREAD_COMMENTS_BATCH_SIZE) {
        const end = Math.min(offset + REVIEW_THREAD_COMMENTS_BATCH_SIZE, overflow.length);
        const requests = new Array<{ threadId: string; cursor: string }>(end - offset);
        for (let index = offset; index < end; index += 1) {
          const entry = overflow[index];
          if (!entry) continue;
          requests[index - offset] = { threadId: entry.threadId, cursor: entry.cursor };
        }
        batches.push({ offset, end, requests });
      }

      const runs: BatchRun[] = [];
      let nextBatch = 0;
      let active = 0;
      let launchStopped = false;
      const launchMore = () => {
        while (
          !launchStopped &&
          active < MAX_CONCURRENT_BATCHES &&
          nextBatch < batches.length &&
          !budget.truncated &&
          !walkController.signal.aborted
        ) {
          const batch = batches[nextBatch];
          nextBatch += 1;
          if (!batch) break;
          active += 1;
          const outcome = fetchThreadCommentsBatchPage({
            octokit,
            requests: batch.requests,
            signal: walkController.signal,
          }).then(
            (connections): BatchOutcome => ({ ok: true, connections }),
            (error): BatchOutcome => ({ ok: false, error })
          );
          // `outcome` never rejects; this callback only tracks the window.
          // Replacements launch only as outcomes are processed in order so a
          // byte cutoff or failure stops further speculative work.
          void outcome.then(() => {
            active -= 1;
          });
          runs.push({ offset: batch.offset, end: batch.end, outcome });
        }
        if (budget.truncated || walkController.signal.aborted) {
          launchStopped = true;
        }
      };

      launchMore();
      let processed = 0;
      while (processed < runs.length) {
        if (budget.truncated) {
          launchStopped = true;
          walkController.abort();
          break;
        }
        assertNotAborted(signal);
        const run = runs[processed];
        processed += 1;
        if (!run) break;
        const outcome = await run.outcome;
        if (budget.truncated) {
          launchStopped = true;
          walkController.abort();
          break;
        }
        if (!outcome.ok) {
          launchStopped = true;
          walkController.abort();
          throw outcome.error;
        }
        for (let index = run.offset; index < run.end; index += 1) {
          const entry = overflow[index];
          if (!entry) continue;
          entry.state.pagesLoaded += 1;
          advanceThreadCommentsState(
            entry.state,
            outcome.connections[index - run.offset] ?? null,
            budget
          );
        }
        if (budget.truncated) {
          launchStopped = true;
          walkController.abort();
        }
        launchMore();
      }
    }
    // Any thread left with a next page after the loop reached the ceiling.
    return {
      commentsByThread: collected,
      truncated: budget.truncated || states.some(state => state.hasNext),
    };
  } finally {
    signal?.removeEventListener('abort', forwardOuterAbort);
    walkController.abort();
  }
}

async function fetchConversationCommentsPage(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  owner: string;
  repo: string;
  number: number;
  cursor: string | null;
  signal?: AbortSignal;
}): Promise<GraphQlCommentConnection | null> {
  const { octokit, owner, repo, number, cursor, signal } = args;
  const response = (await octokit.request('POST /graphql', {
    query: CONVERSATION_COMMENTS_QUERY,
    variables: {
      owner,
      name: repo,
      number,
      first: CONVERSATION_COMMENTS_PAGE_SIZE,
      after: cursor ?? null,
    },
    ...(signal ? { request: { signal } } : {}),
  })) as {
    data: {
      data: {
        repository: {
          pullRequest: {
            comments: GraphQlCommentConnection;
          } | null;
        } | null;
      } | null;
      errors?: unknown;
    };
  };
  throwTrpcFromGraphQlErrors(response.data.errors as never);
  return response.data.data?.repository?.pullRequest?.comments ?? null;
}

// Conversation comments arrive on the first REVIEW_THREADS_QUERY page; any
// follow-up pages (2..CONVERSATION_COMMENTS_MAX_PAGES) are fetched here up to
// CONVERSATION_COMMENTS_MAX_PAGES × CONVERSATION_COMMENTS_PAGE_SIZE (5 × 100).
// Past the cap, remaining pages are dropped and the result carries
// `truncated: true` — same ceiling spirit as bot review-comment
// pagination (bot/platforms/github.ts).
type ConversationCommentsState = {
  comments: ReturnType<typeof normalizeComment>[];
  budget: CommentByteBudget;
  cursor: string | null;
  hasNext: boolean;
  pagesLoaded: number;
};

function initialConversationCommentsState(
  connection: GraphQlCommentConnection | null,
  maxBytes: number
): ConversationCommentsState {
  const budget = createCommentByteBudget(maxBytes);
  const comments: ReturnType<typeof normalizeComment>[] = [];
  if (connection) {
    for (const node of connection.nodes ?? []) {
      appendCommentWithinBudget(comments, normalizeComment(node), budget);
    }
  }
  const cursor = connection?.pageInfo.endCursor ?? null;
  return {
    comments,
    budget,
    cursor,
    hasNext: Boolean(!budget.truncated && connection?.pageInfo.hasNextPage && cursor),
    pagesLoaded: 1,
  };
}

async function fetchConversationCommentsFollowUps(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  owner: string;
  repo: string;
  number: number;
  state: ConversationCommentsState;
  signal?: AbortSignal;
}): Promise<{ comments: ReturnType<typeof normalizeComment>[]; truncated: boolean }> {
  const { octokit, owner, repo, number, state, signal } = args;
  if (!state.hasNext || !state.cursor) {
    return { comments: state.comments, truncated: state.budget.truncated };
  }
  let cursor = state.cursor;
  for (let page = state.pagesLoaded + 1; page <= CONVERSATION_COMMENTS_MAX_PAGES; page += 1) {
    if (state.budget.truncated) return { comments: state.comments, truncated: true };
    assertNotAborted(signal);
    const connection = await fetchConversationCommentsPage({
      octokit,
      owner,
      repo,
      number,
      cursor,
      signal,
    });
    if (!connection) return { comments: state.comments, truncated: state.budget.truncated };
    for (const node of connection.nodes ?? []) {
      appendCommentWithinBudget(state.comments, normalizeComment(node), state.budget);
    }
    if (state.budget.truncated) return { comments: state.comments, truncated: true };
    if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) {
      return { comments: state.comments, truncated: false };
    }
    cursor = connection.pageInfo.endCursor;
    state.pagesLoaded = page;
  }
  // Fall-through means the cap exhausted every page while GitHub kept
  // reporting another one.
  return { comments: state.comments, truncated: true };
}

async function fetchReviewThreadsPage(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  owner: string;
  repo: string;
  number: number;
  cursor: string | null;
  includeConversation: boolean;
  signal?: AbortSignal;
}) {
  const { octokit, owner, repo, number, cursor, includeConversation, signal } = args;
  const response = (await octokit.request('POST /graphql', {
    query: REVIEW_THREADS_QUERY,
    variables: {
      owner,
      name: repo,
      number,
      first: REVIEW_THREADS_PAGE_SIZE,
      after: cursor ?? null,
      includeConversation,
    },
    ...(signal ? { request: { signal } } : {}),
  })) as {
    data: {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: GraphQlReviewThreadNode[];
            };
            comments?: GraphQlCommentConnection | null;
          } | null;
        } | null;
      } | null;
      errors?: unknown;
    };
  };
  throwTrpcFromGraphQlErrors(response.data.errors as never);
  const pullRequest = response.data.data?.repository?.pullRequest ?? null;
  return {
    reviewThreads: pullRequest?.reviewThreads ?? null,
    conversationComments: pullRequest?.comments ?? null,
  };
}

// Octokit's `request('POST /graphql', …)` resolves to `{ data: { data, errors } }`
// (the same envelope the read helpers unwrap). Reading `response.data.errors`
// and `response.data.data` — NOT an extra `.data` level.
type GraphQlMutationResponse<T> = {
  data: { data: T | null; errors?: unknown };
};

async function runGraphQlMutation<T>(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  query: string;
  variables: Record<string, unknown>;
}): Promise<T> {
  const { octokit, query, variables } = args;
  const response = (await octokit.request('POST /graphql', {
    query,
    variables,
  })) as GraphQlMutationResponse<T>;
  throwTrpcFromGraphQlErrors(response.data.errors as never);
  const payload = response.data.data;
  if (payload === null || payload === undefined) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'GitHub returned an empty GraphQL response',
    });
  }
  return payload;
}

// A GraphQL mutation whose top-level operation field is null (with no errors[])
// means GitHub did not perform the action — surface a deliberate failure rather
// than reporting a synthesized success.
function requireGraphQlOperation<T>(value: T | null | undefined, operation: string): T {
  if (value === null || value === undefined) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `GitHub did not confirm the ${operation} operation`,
    });
  }
  return value;
}

// ----- PR operation ledger (P1-A-08c) -----------------------------------------

// Shared per-intent ledger for the four PR write procedures. With an
// `operationKey` the procedure admits a `pr`-domain row and only then runs the
// GitHub effect; every later same-key call dedupes, replays the canonical
// result, or reconciles before deciding. Deterministic GitHub rejections settle
// the row `failed`; ambiguous network/timeout/5xx outcomes become
// `reconcile_pending` and never re-execute the write under the same key.
const PR_LEDGER_DOMAIN = 'pr' as const;
// While an `admitted` row holds a live lease, same-key retries receive CONFLICT
// `operation_in_progress` instead of re-executing.
const PR_LEDGER_LEASE_SECONDS = 120;

// Retryable copy for an inbox page GitHub did not answer inside the mobile
// procedure budget. Fixed text: never GitHub's own message.
const INBOX_UNAVAILABLE_MESSAGE = 'Your review inbox took too long to load. Try again.';

function ambiguousPrError(): TRPCError {
  return new TRPCError({ code: 'CONFLICT', message: PR_AMBIGUOUS_MESSAGE });
}

/**
 * The PR ledger resource identity: `owner/repo#number` plus a hash of the
 * shared intent fingerprint. Stored verbatim in `resource_key` (never
 * analytics) and compared on every admission so an existing key with a
 * different intent/resource/request is rejected instead of replayed. Exported
 * so router tests can build the exact stored identity.
 *
 * The fingerprint itself lives in `@kilocode/app-shared/pr-review` because the
 * mobile mutation hooks derive their operation key from the same bytes.
 */
export function prLedgerResourceKey(
  intent: PrLedgerIntent,
  input: Record<string, unknown>
): string {
  const fingerprint = createHash('sha256')
    .update(prIntentFingerprint(intent, input))
    .digest('hex')
    .slice(0, 16);
  return `${String(input.owner)}/${String(input.repo)}#${String(input.number)}::${fingerprint}`;
}

/**
 * Best-effort ledger write, reserved for FAILED-status settles only: the caller
 * is already receiving a typed rejection, so a ledger write that fails here
 * must never mask the provider outcome. Completed settles and
 * reconcile-pending marks must NOT use it — they gate whether the caller is
 * told success or sees the ambiguous marker.
 */
async function bestEffortLedgerWrite(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(
      `Failed to write PR operation ledger row: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** The PR provider reference for reconciliation, derived from the canonical result. */
function prProviderRefFromCanonical(canonical: Record<string, unknown>): string | null {
  if (typeof canonical.commentId === 'number') return String(canonical.commentId);
  if (typeof canonical.reviewId === 'number') return String(canonical.reviewId);
  return null;
}

/**
 * Settles a provider-confirmed outcome as `completed`. The GitHub effect
 * committed, so a settle that fails must never be swallowed: the caller is NOT
 * told success. The canonical provider evidence is preserved on the still
 * non-terminal row (atomic `provider_ref` + `canonical_result`) so a same-key
 * retry can reconcile by re-fetching the recorded reference, and a retryable
 * server error is thrown. A committed write is never settled `failed` here:
 * that would falsely tell a retry the action did not complete.
 */
async function settleCompletedPrRow(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  canonicalResult: Record<string, unknown>;
  reconcileResult?: 'confirmed_completed';
}): Promise<void> {
  try {
    await settleOperation(db, {
      rowId: args.row.id,
      status: 'completed',
      outcomeCode: 'ok',
      canonicalResult: args.canonicalResult,
      outboxEvent: buildPrOperationSettledOutboxEvent({
        distinctId: args.distinctId,
        intent: args.intent,
        outcome: 'completed',
        reconcileResult: args.reconcileResult,
        startedAt: args.startedAt,
      }),
    });
  } catch (error) {
    await bestEffortLedgerWrite(() =>
      recordOperationAcceptance(db, {
        rowId: args.row.id,
        providerRef: prProviderRefFromCanonical(args.canonicalResult),
        canonicalResult: args.canonicalResult,
      })
    );
    console.error(
      `Failed to settle completed PR operation ledger row: ${error instanceof Error ? error.message : String(error)}`
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_SETTLE_FAILED_MESSAGE,
      cause: error,
    });
  }
}

/** Best-effort `failed` settle; the caller is already surfacing a typed rejection. */
async function settleFailedPrRow(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
  outcomeCode: string;
  reconcileResult?: 'confirmed_absent';
}): Promise<void> {
  await bestEffortLedgerWrite(() =>
    settleOperation(db, {
      rowId: args.row.id,
      status: 'failed',
      outcomeCode: args.outcomeCode,
      outboxEvent: buildPrOperationSettledOutboxEvent({
        distinctId: args.distinctId,
        intent: args.intent,
        outcome: 'failed',
        reconcileResult: args.reconcileResult,
        startedAt: args.startedAt,
      }),
    })
  );
}

/**
 * Marks a PR ledger row `reconcile_pending` and then throws the ambiguous
 * CONFLICT — never returns. Every unresolved path goes through here: the
 * transition makes the reconciliation lease immediately claimable and records
 * the ambiguous outcome exactly once (its outbox identity has an ambiguous
 * qualifier, so an already-pending row never double-emits). If persistence
 * fails the row stays `admitted` and a
 * same-key retry could re-execute a possibly-committed write, so the distinct
 * non-retryable persistence error is thrown instead of the ambiguous marker.
 */
async function failPrRowAmbiguous(args: {
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  distinctId: string;
  startedAt: number;
}): Promise<never> {
  try {
    const updated = await markReconcilePending(db, {
      rowId: args.row.id,
      outboxEvent: buildPrOperationSettledOutboxEvent({
        distinctId: args.distinctId,
        intent: args.intent,
        outcome: 'ambiguous',
        reconcileResult: 'unresolved',
        startedAt: args.startedAt,
      }),
    });
    if (!updated || updated.status !== 'reconcile_pending') {
      throw new Error('markReconcilePending did not leave the row reconcile_pending');
    }
  } catch (error) {
    console.error(
      `Failed to mark PR operation ledger row reconcile-pending: ${error instanceof Error ? error.message : String(error)}`
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_PERSISTENCE_FAILED_MESSAGE,
      cause: error,
    });
  }
  throw ambiguousPrError();
}

/**
 * Canonical results as stored in `operation_ledgers.canonical_result`, one
 * schema per ledger intent. These are the exact shapes the mobile client reads,
 * so a replayed row is validated into the intent's concrete result instead of
 * being asserted into it. Unknown keys are stripped: only these fields were
 * ever part of the replay contract.
 */
const CommentWriteResultSchema = z.object({ commentId: z.number(), nodeId: z.string() });
type CommentWriteResult = z.infer<typeof CommentWriteResultSchema>;

const ReviewWriteResultSchema = z.object({
  reviewId: z.number(),
  nodeId: z.string(),
  state: z.string(),
});
type ReviewWriteResult = z.infer<typeof ReviewWriteResultSchema>;

/**
 * The merge effect's result. `branchDeleteError` is response-only free text and
 * never enters the ledger canonical result, so a settled row only ever holds
 * the two `branchDeleted` arms.
 */
type MergeWriteResult =
  | { merged: boolean; sha: string; branchDeleted: false }
  | { merged: true; sha: string; branchDeleted: true }
  | { merged: true; sha: string; branchDeleted: false; branchDeleteError: string };

const MergeSettledResultSchema = z.discriminatedUnion('branchDeleted', [
  z.object({ merged: z.literal(true), sha: z.string(), branchDeleted: z.literal(false) }),
  z.object({ merged: z.literal(true), sha: z.string(), branchDeleted: z.literal(true) }),
]);

type PrLedgerMutationArgs<T> = {
  userId: string;
  intent: PrLedgerIntent;
  operationKey: string;
  /** Domain resource identity (`owner/repo#number`). Never enters analytics. */
  resourceKey: string;
  /** Epoch ms when the user intent started, used for the outbox duration. */
  startedAt: number;
  /** Runs the GitHub effect under an already-admitted row. */
  execute: (row: OperationLedgerRow) => Promise<T>;
  /** Reconcilies a same-key retry before any effect. */
  reconcile: (row: OperationLedgerRow) => Promise<T | ReplayedResult<T>>;
  /** Validates a settled row's stored canonical result into this intent's result. */
  parseCanonical: (raw: unknown) => T;
};

type ReplayedResult<T> = T & { replayed: true };

/**
 * UGC gate: a user must have accepted the current Terms before a
 * comment-publishing mutation. Runs before `admitOperation` so a missing
 * acceptance never creates a ledger row. Throws PRECONDITION_FAILED
 * `terms_required` when absent.
 */
export async function assertTermsAccepted(userId: string): Promise<void> {
  const [row] = await db
    .select({ id: user_terms_acceptances.id })
    .from(user_terms_acceptances)
    .where(
      and(
        eq(user_terms_acceptances.kilo_user_id, userId),
        eq(user_terms_acceptances.terms_version, CURRENT_UGC_TERMS_VERSION)
      )
    )
    .limit(1);
  if (!row) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: TERMS_REQUIRED_MESSAGE });
  }
}

/**
 * Ledger orchestration for a PR mutation (P1-A-08c):
 * - `admitted`: run the effect and settle completed / failed / reconcile-pending.
 * - `duplicate_settled`: replay the sanitized canonical result marked replayed.
 * - `duplicate_in_flight` / `duplicate_reconcile_in_progress`: CONFLICT
 *   `operation_in_progress` (never re-execute).
 * - `takeover` / `duplicate_reconcile_pending`: reconcile before any effect.
 * - `organization_mismatch`: CONFLICT `operation_key_reuse_mismatch`; the row
 *   was admitted in another organization scope and carries no row.
 *
 * The ledger identity is `(user, domain, operation_key)`, so `admitOperation`
 * returns the row for that key regardless of intent. Before ANY outcome is
 * honored the row is compared against the request's intent and resource
 * identity (which embeds the request fingerprint); a mismatch means the key is
 * reused for a DIFFERENT intent/resource/request and is refused with no effect
 * and no replay of the old canonical result (P1-A-08d).
 */
async function runPrLedgerMutation<T>(
  args: PrLedgerMutationArgs<T>
): Promise<T | ReplayedResult<T>> {
  const admission = await admitOperation(db, {
    userId: args.userId,
    domain: PR_LEDGER_DOMAIN,
    intent: args.intent,
    operationKey: args.operationKey,
    resourceKey: args.resourceKey,
    taxonomy: 'reconcile-first',
    leaseSeconds: PR_LEDGER_LEASE_SECONDS,
  });

  if (admission.admission === 'organization_mismatch') {
    throw new TRPCError({ code: 'CONFLICT', message: PR_OPERATION_KEY_REUSE_MISMATCH_MESSAGE });
  }

  if (admission.row.intent !== args.intent || admission.row.resource_key !== args.resourceKey) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: PR_OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
    });
  }

  switch (admission.admission) {
    case 'admitted':
      return args.execute(admission.row);
    case 'duplicate_settled':
      return replaySettledPrRow(admission.row, args.parseCanonical);
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      throw new TRPCError({ code: 'CONFLICT', message: OPERATION_IN_PROGRESS_MESSAGE });
    case 'takeover':
    case 'duplicate_reconcile_pending':
      return args.reconcile(admission.row);
  }
}

/** Replays a terminal row: only `completed`/`no_op` may replay a canonical result. */
function replaySettledPrRow<T>(
  row: OperationLedgerRow,
  parseCanonical: (raw: unknown) => T
): ReplayedResult<T> {
  if (row.status === 'completed' || row.status === 'no_op') {
    let parsed: T;
    try {
      parsed = parseCanonical(row.canonical_result);
    } catch (error) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: PR_LEDGER_RESULT_UNREADABLE_MESSAGE,
        cause: error,
      });
    }
    return Object.assign({}, parsed, { replayed: true } as const);
  }
  // A settled `failed` row cannot be recovered under the same key: surface a
  // non-retryable typed rejection so the client starts a fresh intent.
  throw new TRPCError({ code: 'BAD_REQUEST', message: PR_REPLAY_FAILED_MESSAGE });
}

/** What the GitHub write reported back, and whether it must settle the row. */
type PrWriteOutcome<T> =
  | { kind: 'settle'; canonical: Record<string, unknown>; response: T }
  | { kind: 'no_settle'; response: T };

/** Coarse ledger outcome code derived from the classified tRPC error. */
function outcomeCodeFromTrpcError(error: unknown): string {
  if (error instanceof TRPCError) {
    switch (error.code) {
      case 'NOT_FOUND':
        return 'not_found';
      case 'PRECONDITION_FAILED':
        return 'precondition_failed';
      case 'TOO_MANY_REQUESTS':
        return 'too_many_requests';
      case 'FORBIDDEN':
        return 'forbidden';
      case 'CONFLICT':
        return 'conflict';
      default:
        return 'bad_request';
    }
  }
  return 'unclassified';
}

/**
 * Runs the GitHub write under `withGitHubUserTokenRetry` and settles the
 * admitted row. Success settles `completed` at the committed-effect boundary. A
 * deterministic GitHub rejection settles `failed` and rethrows the classified
 * error. An ambiguous network/timeout/5xx failure (classified to BAD_GATEWAY)
 * becomes `reconcile_pending`: the write may have committed, so the row must
 * never settle terminal under this key. A merge NOT_FOUND is ambiguous too —
 * the merge begins with an authoritative PR read, so NOT_FOUND there is
 * read-unavailable, never a confirmed rejection. Comment/review writes keep
 * NOT_FOUND as a deterministic rejection.
 */
async function executePrWriteWithLedger<T>(args: {
  userId: string;
  /** Analytics identity channel, from `ctx.user` — never re-queried here. */
  distinctId: string;
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  startedAt: number;
  runWrite: (octokit: ReturnType<typeof createGitHubPrReviewOctokit>) => Promise<PrWriteOutcome<T>>;
}): Promise<T> {
  const ledgerArgs = {
    row: args.row,
    intent: args.intent,
    distinctId: args.distinctId,
    startedAt: args.startedAt,
  };
  let outcome: PrWriteOutcome<T>;
  try {
    outcome = await withGitHubUserTokenRetry({
      kiloUserId: args.userId,
      call: args.runWrite,
    });
  } catch (error) {
    const ambiguous =
      error instanceof TRPCError &&
      (error.code === 'BAD_GATEWAY' || (args.intent === 'merge' && error.code === 'NOT_FOUND'));
    if (ambiguous) {
      return failPrRowAmbiguous(ledgerArgs);
    }
    await settleFailedPrRow({ ...ledgerArgs, outcomeCode: outcomeCodeFromTrpcError(error) });
    throw error;
  }
  if (outcome.kind === 'no_settle') {
    return outcome.response;
  }
  // The write committed: settle completed at the committed-effect boundary. A
  // settle failure must NEVER reach the failed path above (a false "did not
  // complete" for a committed write); `settleCompletedPrRow` preserves the
  // canonical evidence and surfaces the retryable persistence error instead.
  await settleCompletedPrRow({ ...ledgerArgs, canonicalResult: outcome.canonical });
  return outcome.response;
}

/**
 * Reconcilies a comment/review row on a same-key retry. The write is never
 * re-executed under this key (a non-idempotent comment write could duplicate):
 * - a recorded provider reference is re-fetched; found → settle completed and
 *   replay; absent → settle failed and surface the ambiguous outcome;
 * - no provider reference was ever recorded (the write response was lost) →
 *   presence cannot be confirmed → stay reconcile-pending, no GitHub write.
 */
async function reconcileCommentPrRow<T extends Record<string, unknown>>(args: {
  userId: string;
  /** Analytics identity channel, from `ctx.user` — never re-queried here. */
  distinctId: string;
  row: OperationLedgerRow;
  intent: PrLedgerIntent;
  startedAt: number;
  /** The canonical-result field holding the GitHub id to re-read. */
  providerRefKey: 'commentId' | 'reviewId';
  readRef: (
    octokit: ReturnType<typeof createGitHubPrReviewOctokit>,
    providerId: number
  ) => Promise<T>;
}): Promise<ReplayedResult<T>> {
  const recordedRef = (args.row.canonical_result ?? {})[args.providerRefKey];
  const providerId = typeof recordedRef === 'number' ? recordedRef : null;
  const ledgerArgs = {
    row: args.row,
    intent: args.intent,
    distinctId: args.distinctId,
    startedAt: args.startedAt,
  };
  if (providerId === null) {
    // The write response was lost before a provider reference was recorded
    // (a takeover row or a reconcile-pending row without canonical data).
    // Presence cannot be confirmed and the write must NOT re-execute under
    // this key.
    return failPrRowAmbiguous(ledgerArgs);
  }

  let read: { confirmed: 'found'; result: T } | { confirmed: 'absent' | 'unresolved' };
  try {
    const result = await withGitHubUserTokenRetry({
      kiloUserId: args.userId,
      call: octokit => args.readRef(octokit, providerId),
    });
    read = { confirmed: 'found', result };
  } catch (error) {
    read = {
      confirmed: error instanceof TRPCError && error.code === 'NOT_FOUND' ? 'absent' : 'unresolved',
    };
  }

  if (read.confirmed === 'found') {
    await settleCompletedPrRow({
      ...ledgerArgs,
      canonicalResult: read.result,
      reconcileResult: 'confirmed_completed',
    });
    return { ...read.result, replayed: true };
  }
  if (read.confirmed === 'absent') {
    await settleFailedPrRow({
      ...ledgerArgs,
      outcomeCode: 'effect_absent',
      reconcileResult: 'confirmed_absent',
    });
    throw ambiguousPrError();
  }
  // `unresolved`: the provider reference read failed (anything but a definitive
  // NOT_FOUND). The effect's presence is unknown, so the row stays
  // reconcile-pending — never a terminal settle from a failed read.
  return failPrRowAmbiguous(ledgerArgs);
}

/**
 * The shared shape of the non-idempotent comment/review writes. Without
 * an `operationKey` the write runs exactly as before, unledgered. With one it
 * admits a `pr` row, settles the canonical result at the committed-effect
 * boundary, and reconciles a same-key retry by re-reading the recorded GitHub
 * id instead of writing again (a second write would duplicate the comment).
 */
async function runPrCommentMutation<T extends Record<string, unknown>>(args: {
  userId: string;
  /** Analytics identity channel, from `ctx.user` — never re-queried here. */
  distinctId: string;
  intent: PrLedgerIntent;
  input: Record<string, unknown>;
  operationKey: string | undefined;
  providerRefKey: 'commentId' | 'reviewId';
  write: (octokit: ReturnType<typeof createGitHubPrReviewOctokit>) => Promise<T>;
  readRef: (
    octokit: ReturnType<typeof createGitHubPrReviewOctokit>,
    providerId: number
  ) => Promise<T>;
  /** Validates this intent's stored canonical result on replay. */
  parseCanonical: (raw: unknown) => T;
}): Promise<T | ReplayedResult<T>> {
  if (args.operationKey === undefined) {
    return withGitHubUserTokenRetry({ kiloUserId: args.userId, call: args.write });
  }
  const startedAt = Date.now();
  const ledgerArgs = { userId: args.userId, intent: args.intent, startedAt };
  return runPrLedgerMutation<T>({
    ...ledgerArgs,
    operationKey: args.operationKey,
    resourceKey: prLedgerResourceKey(args.intent, args.input),
    execute: row =>
      executePrWriteWithLedger({
        ...ledgerArgs,
        distinctId: args.distinctId,
        row,
        runWrite: async octokit => {
          const canonical = await args.write(octokit);
          return { kind: 'settle', canonical, response: { ...canonical } };
        },
      }),
    reconcile: row =>
      reconcileCommentPrRow({
        ...ledgerArgs,
        distinctId: args.distinctId,
        row,
        providerRefKey: args.providerRefKey,
        readRef: args.readRef,
      }),
    parseCanonical: args.parseCanonical,
  });
}

/**
 * Reconcilies a merge row on a same-key retry using authoritative PR state and
 * the expected head lineage (P1-A-08c):
 * - PR merged → settle completed and replay;
 * - PR closed without a merge, or the head moved → the fenced merge never
 *   committed → settle failed (`confirmed_absent`) and surface a conflict;
 * - PR open with the expected head sha intact → the merge never committed →
 *   re-execute the merge under the same row (takeover);
 * - the authoritative read failed → stay reconcile-pending, surface ambiguous.
 */
async function reconcileMergePrRow(args: {
  userId: string;
  /** Analytics identity channel, from `ctx.user` — never re-queried here. */
  distinctId: string;
  row: OperationLedgerRow;
  startedAt: number;
  owner: string;
  repo: string;
  number: number;
  expectedHeadSha: string;
  execute: (row: OperationLedgerRow) => Promise<MergeWriteResult>;
}): Promise<MergeWriteResult | ReplayedResult<MergeWriteResult>> {
  type MergeReconcileState =
    | { kind: 'merged'; sha: string | null }
    | { kind: 'closed_unmerged' }
    | { kind: 'lineage_intact' }
    | { kind: 'stale_head' }
    | { kind: 'unresolved' };

  let reconcile: MergeReconcileState = { kind: 'unresolved' };
  try {
    reconcile = await withGitHubUserTokenRetry({
      kiloUserId: args.userId,
      call: async octokit => {
        const prResp = await octokit.pulls.get({
          owner: args.owner,
          repo: args.repo,
          pull_number: args.number,
        });
        const pr = prResp.data;
        if (pr.state === 'closed' && pr.merged === true) {
          return {
            kind: 'merged',
            sha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
          } satisfies MergeReconcileState;
        }
        if (pr.state === 'closed') {
          return { kind: 'closed_unmerged' } satisfies MergeReconcileState;
        }
        const headSha = typeof pr.head?.sha === 'string' ? pr.head.sha : null;
        return (
          headSha !== null && headSha === args.expectedHeadSha
            ? { kind: 'lineage_intact' }
            : { kind: 'stale_head' }
        ) satisfies MergeReconcileState;
      },
    });
  } catch {
    // A failed authoritative read — including a GitHub NOT_FOUND (PR missing,
    // access revoked, or a transient API failure) — leaves the state
    // `unresolved`. NOT_FOUND is a READ failure, never a confirmed
    // non-merge: only explicit provider state (`closed` without `merged:
    // true`) settles the row absent.
  }

  const ledgerArgs = {
    row: args.row,
    intent: 'merge' as const,
    distinctId: args.distinctId,
    startedAt: args.startedAt,
  };
  switch (reconcile.kind) {
    case 'merged': {
      const canonical = {
        merged: true,
        sha: reconcile.sha ?? 'unknown',
        branchDeleted: false,
      } satisfies MergeWriteResult;
      await settleCompletedPrRow({
        ...ledgerArgs,
        canonicalResult: canonical,
        reconcileResult: 'confirmed_completed',
      });
      return Object.assign({}, canonical, { replayed: true } as const);
    }
    case 'closed_unmerged':
    case 'stale_head':
      await settleFailedPrRow({
        ...ledgerArgs,
        outcomeCode: reconcile.kind === 'closed_unmerged' ? 'already_closed' : 'head_moved',
        reconcileResult: 'confirmed_absent',
      });
      throw new TRPCError({ code: 'CONFLICT', message: PR_CONFLICT_MESSAGE });
    case 'lineage_intact':
      return args.execute(args.row);
    case 'unresolved':
      // The authoritative read failed: the merge may or may not have committed.
      // The row is NEVER settled absent from a failed read.
      return failPrRowAmbiguous(ledgerArgs);
  }
}

/**
 * The merge effect body shared by the legacy and ledger paths: fetch the PR to
 * derive the authoritative head ref/sha/same-repo identity, merge fenced on
 * `expectedHeadSha`, then best-effort delete the same-repo head branch. The
 * branch-delete error text stays in the response only — it is free text and
 * must never enter the ledger `canonical_result`.
 */
async function runMergeWrite(
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>,
  input: z.infer<typeof MergePullRequestInput>
): Promise<MergeWriteResult> {
  // The pre-merge authoritative read only supplies deletion safety data. When
  // branch deletion is disabled the merge proceeds directly under its
  // expectedHeadSha fence without an extra provider round trip.
  const deletionContext = input.deleteBranch
    ? await (async () => {
        const prResp = await octokit.pulls.get({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.number,
        });
        const pr = prResp.data;
        const headRepo = pr.head?.repo ?? null;
        const baseRepo = pr.base?.repo ?? null;
        return {
          sameRepo:
            headRepo !== null &&
            baseRepo !== null &&
            typeof headRepo.id === 'number' &&
            typeof baseRepo.id === 'number' &&
            headRepo.id === baseRepo.id,
          fetchedHeadSha: typeof pr.head?.sha === 'string' ? pr.head.sha : null,
          headRefName: typeof pr.head?.ref === 'string' ? pr.head.ref : null,
        };
      })()
    : null;

  const params = buildMergePullRequestParams({
    owner: input.owner,
    repo: input.repo,
    number: input.number,
    method: input.method,
    commitTitle: input.commitTitle,
    commitMessage: input.commitMessage,
    expectedHeadSha: input.expectedHeadSha,
  });
  const response = await octokit.pulls.merge(params);
  const merged = Boolean(response.data.merged);
  if (!merged) {
    return { merged: false as const, sha: response.data.sha, branchDeleted: false as const };
  }
  if (
    !input.deleteBranch ||
    deletionContext === null ||
    !deletionContext.sameRepo ||
    deletionContext.headRefName === null ||
    deletionContext.fetchedHeadSha === null ||
    deletionContext.fetchedHeadSha !== input.expectedHeadSha
  ) {
    return { merged: true as const, sha: response.data.sha, branchDeleted: false as const };
  }
  try {
    await octokit.git.deleteRef(
      buildDeleteRefParams({
        owner: input.owner,
        repo: input.repo,
        headRef: deletionContext.headRefName,
      })
    );
    return { merged: true as const, sha: response.data.sha, branchDeleted: true as const };
  } catch (error) {
    const message =
      error instanceof Error && error.message ? error.message : 'Branch delete failed';
    return {
      merged: true as const,
      sha: response.data.sha,
      branchDeleted: false as const,
      branchDeleteError: message,
    };
  }
}

// Mirrors PULL_REQUEST_FRAGMENT_QUERY. `OverviewGraphQlData` (mappers.ts) owns
// the field-by-field shape; this alias keeps the fetch helper's return type in
// step with it without restating the selection twice.
type OverviewGraphQl = NonNullable<OverviewGraphQlData>;

// GraphQL enrichment for the overview (reviewDecision + viewer.login). It keeps
// its own try/catch: a TRPCError and any raw 401 are rethrown so
// withGitHubUserTokenRetry can classify/rotate; everything else degrades to
// null so a GraphQL 5xx or field error never blocks the rest of the overview.
async function fetchOverviewGraphQl(
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>,
  input: { owner: string; repo: string; number: number }
): Promise<OverviewGraphQl | null> {
  try {
    const gqlResp = (await octokit.request('POST /graphql', {
      query: PULL_REQUEST_FRAGMENT_QUERY,
      variables: {
        owner: input.owner,
        name: input.repo,
        number: input.number,
      },
    })) as { data: { data: OverviewGraphQl | null; errors?: unknown } };
    throwTrpcFromGraphQlErrors(gqlResp.data.errors as never);
    return gqlResp.data.data ?? null;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    // A raw 401 must reach withGitHubUserTokenRetry so it can rotate the
    // credential (and report a terminal rejection) — never silently degrade an
    // authorization failure.
    if (
      error !== null &&
      typeof error === 'object' &&
      (error as { status?: number }).status === 401
    ) {
      throw error;
    }
    // Other GraphQL failures (5xx, field errors) should not block the rest of
    // the overview — degrade the reviewDecision/viewer enrichment.
    return null;
  }
}

const COMMENT_NOT_OWNED_MESSAGE = 'You can only edit or delete your own comments.';

/**
 * Own-comment guard for `updateComment` / `deleteComment`.
 *
 * The mobile row offers Edit / Delete only on the viewer's own comment
 * (`comment-row.tsx` compares the author login to the viewer login), but that
 * is a UI rule: both procedures take a bare comment id, and GitHub lets a
 * repository collaborator write over another author's comment, so a caller
 * that skips the app could rewrite or remove someone else's. The guard reads
 * the comment's author plus the identity the caller's own credential
 * authenticates as — the same comparison, server-side — and refuses a
 * mismatch with FORBIDDEN. GitHub logins are case-insensitive, so case folds.
 *
 * The viewer identity is read live rather than taken from the credential's
 * recorded `githubLogin`: a GitHub rename leaves the recorded value stale and
 * would refuse the user their own comment.
 *
 * A comment read that 404s is NOT an ownership verdict — it means the comment
 * is already gone (`deleteComment` treats that as success) or unreadable — so
 * the guard reports `missing` and each caller keeps its behavior for it.
 */
async function assertViewerOwnsComment(args: {
  octokit: ReturnType<typeof createGitHubPrReviewOctokit>;
  owner: string;
  repo: string;
  commentId: number;
  kind: z.infer<typeof CommentKindSchema>;
}): Promise<'owned' | 'missing'> {
  const commentPromise =
    args.kind === 'review'
      ? args.octokit.pulls.getReviewComment({
          owner: args.owner,
          repo: args.repo,
          comment_id: args.commentId,
        })
      : args.octokit.issues.getComment({
          owner: args.owner,
          repo: args.repo,
          comment_id: args.commentId,
        });
  const [commentResult, viewerResult] = await Promise.allSettled([
    commentPromise,
    args.octokit.users.getAuthenticated(),
  ]);
  if (commentResult.status === 'rejected') {
    if (classifyGitHubHttpError(commentResult.reason).code === 'NOT_FOUND') {
      return 'missing';
    }
    throw commentResult.reason;
  }
  if (viewerResult.status === 'rejected') {
    throw viewerResult.reason;
  }
  const authorLogin = commentResult.value.data.user?.login ?? null;
  const viewerLogin = viewerResult.value.data.login;
  if (authorLogin === null || authorLogin.toLowerCase() !== viewerLogin.toLowerCase()) {
    throw new TRPCError({ code: 'FORBIDDEN', message: COMMENT_NOT_OWNED_MESSAGE });
  }
  return 'owned';
}

/**
 * One file read behind `getFileLines` holds at most the shared byte budget,
 * whichever observation of the blob supplies the number. A file above it is a
 * typed `PAYLOAD_TOO_LARGE` rejection; a window is never truncated.
 */
function assertFileWithinReadBudget(bytes: number): void {
  if (bytes > FILE_READ_MAX_BYTES) {
    throw new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: FILE_READ_TOO_LARGE_MESSAGE,
    });
  }
}

// One page of a REST listing, plus the provider's own "there is more" signal:
// `Link: rel="next"` is present exactly while another page exists. The last
// page hint (`Link: rel="last"`) or `total_count` lets us fetch the remaining
// pages in parallel.
type CheckListPage = {
  items: unknown[];
  linkHasNext: boolean | undefined;
  linkLastPage?: number | undefined;
  totalCount?: number | undefined;
};

function readLinkHasNext(headers: { link?: string } | undefined): boolean | undefined {
  const link = headers?.link;
  return typeof link === 'string' ? link.includes('rel="next"') : undefined;
}

function readLinkLastPage(headers: { link?: string } | undefined): number | undefined {
  const parsed = lastLinkedPage(headers?.link);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function advertisedCheckListLastPage(page: CheckListPage): number | undefined {
  if (typeof page.linkLastPage === 'number' && page.linkLastPage >= 1) {
    return page.linkLastPage;
  }
  if (typeof page.totalCount === 'number' && page.totalCount >= 0) {
    return Math.ceil(page.totalCount / CHECKS_PAGE_SIZE);
  }
  return undefined;
}

/**
 * Read one check listing page by page until the provider reports no next page
 * or CHECKS_MAX_PAGES pages have been read. `truncated` says the walk stopped
 * at the ceiling with entries left behind, which the response carries so a
 * client can present the rows as partial instead of as the whole list.
 */
async function fetchBoundedCheckList(args: {
  fetchPage: (page: number) => Promise<CheckListPage>;
}): Promise<{ items: unknown[]; truncated: boolean }> {
  const firstPage = await args.fetchPage(1);
  const items: unknown[] = [...firstPage.items];
  // The Link header decides, so a page shorter than the requested size can
  // still have more pages behind it. A response with no Link header (an
  // older proxy, a test double) falls back to the page-length heuristic,
  // the same rule listFiles uses.
  const hasNext = firstPage.linkHasNext ?? firstPage.items.length === CHECKS_PAGE_SIZE;
  if (!hasNext) return { items, truncated: false };
  let nextPage = 2;
  const advertisedLastPage = advertisedCheckListLastPage(firstPage);
  if (advertisedLastPage !== undefined && advertisedLastPage > 1) {
    const lastPage = Math.min(advertisedLastPage, CHECKS_MAX_PAGES);
    const pageNumbers: number[] = [];
    for (let page = 2; page <= lastPage; page += 1) pageNumbers.push(page);
    const results = await Promise.allSettled(pageNumbers.map(page => args.fetchPage(page)));
    // Rethrow the first rejection in page order; allSettled keeps a later
    // rejection from becoming an unhandled rejection.
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
    let lastFetchedPage: CheckListPage | undefined;
    for (const result of results) {
      if (result.status === 'fulfilled') {
        items.push(...result.value.items);
        lastFetchedPage = result.value;
      }
    }
    // The advertised last page can underestimate or overestimate the real end
    // (page size changes, concurrent writes), so the final fetched page's own
    // next signal decides whether the walk is complete or should continue.
    const lastPageHasNext =
      lastFetchedPage &&
      (lastFetchedPage.linkHasNext ?? lastFetchedPage.items.length === CHECKS_PAGE_SIZE);
    if (!lastPageHasNext) return { items, truncated: false };
    if (lastPage >= CHECKS_MAX_PAGES) return { items, truncated: true };
    nextPage = lastPage + 1;
  }
  for (let page = nextPage; page <= CHECKS_MAX_PAGES; page += 1) {
    const { items: pageItems, linkHasNext } = await args.fetchPage(page);
    items.push(...pageItems);
    const pageHasNext = linkHasNext ?? pageItems.length === CHECKS_PAGE_SIZE;
    if (!pageHasNext) return { items, truncated: false };
  }
  return { items, truncated: true };
}

const personalProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

export const githubPrReviewRouter = createTRPCRouter({
  getPullRequest: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(GetPullRequestInput)
    .query(async ({ ctx, input }) => {
      const overview = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          // Start all three legs before awaiting so the authorized overview
          // retrieval runs in parallel. Raw GitHub errors propagate to
          // withGitHubUserTokenRetry, which handles 401 rotation and classifies
          // everything else.
          const pullsPromise = octokit.pulls.get({
            owner: input.owner,
            repo: input.repo,
            pull_number: input.number,
          });
          const reposPromise = octokit.repos.get({
            owner: input.owner,
            repo: input.repo,
          });
          const graphQlPromise = fetchOverviewGraphQl(octokit, input);

          const [pullsResult, reposResult, graphQlResult] = await Promise.allSettled([
            pullsPromise,
            reposPromise,
            graphQlPromise,
          ]);

          // Rethrow the first rejection in leg order (pulls, repos, graphql).
          // Promise.allSettled — not Promise.all — is used so a second rejection
          // after the first never becomes an unhandled rejection.
          if (pullsResult.status === 'rejected') throw pullsResult.reason;
          if (reposResult.status === 'rejected') throw reposResult.reason;
          if (graphQlResult.status === 'rejected') throw graphQlResult.reason;

          const pr = (pullsResult.value as { data: unknown }).data;
          const repo = (reposResult.value as { data: unknown }).data;
          const graphQl = graphQlResult.value;

          return buildOverviewDto({
            pr: pr as never,
            repo: repo as never,
            graphQl,
            viewer: graphQl?.viewer ?? null,
          });
        },
      });
      return overview;
    }),

  listChecks: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListChecksInput)
    .query(async ({ ctx, input }) => {
      return withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          // Start both walks before awaiting so their first pages are fetched in
          // parallel.
          const checkRunsPromise = fetchBoundedCheckList({
            fetchPage: async page => {
              const response = await octokit.checks.listForRef({
                owner: input.owner,
                repo: input.repo,
                ref: input.ref,
                per_page: CHECKS_PAGE_SIZE,
                page,
              });
              return {
                items: response.data.check_runs,
                linkHasNext: readLinkHasNext(response.headers),
                linkLastPage: readLinkLastPage(response.headers),
                totalCount: response.data.total_count,
              };
            },
          });
          const statusesPromise = fetchBoundedCheckList({
            fetchPage: async page => {
              const response = await octokit.repos.getCombinedStatusForRef({
                owner: input.owner,
                repo: input.repo,
                ref: input.ref,
                per_page: CHECKS_PAGE_SIZE,
                page,
              });
              return {
                items: response.data.statuses,
                linkHasNext: readLinkHasNext(response.headers),
                linkLastPage: readLinkLastPage(response.headers),
                totalCount: response.data.total_count,
              };
            },
          });

          const [checkRunsResult, statusesResult] = await Promise.allSettled([
            checkRunsPromise,
            statusesPromise,
          ]);

          // Rethrow the first rejection in order (check runs, then commit
          // statuses). Promise.allSettled — not Promise.all — is used so a second
          // rejection after the first never becomes an unhandled rejection.
          if (checkRunsResult.status === 'rejected') throw checkRunsResult.reason;
          if (statusesResult.status === 'rejected') throw statusesResult.reason;

          return buildChecksResult({
            checkRuns: checkRunsResult.value.items as never,
            commitStatuses: statusesResult.value.items as never,
            truncated: checkRunsResult.value.truncated || statusesResult.value.truncated,
          });
        },
      });
    }),

  listFiles: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListFilesInput)
    .query(async ({ ctx, input }) => {
      const page = input.cursor ?? 1;
      return withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const response = await octokit.pulls.listFiles({
            owner: input.owner,
            repo: input.repo,
            pull_number: input.number,
            page,
            per_page: FILES_PAGE_SIZE,
          });
          const link = response.headers?.link;
          return buildFilesPage({
            page,
            perPage: FILES_PAGE_SIZE,
            rawFiles: response.data as never,
            // GitHub answers with `Link: rel="next"` exactly while more pages
            // exist, so the header — not the page length — decides whether the
            // client keeps paging. A response with no Link header (an older
            // proxy, a test double) falls back to the page-length heuristic.
            linkHasNext: typeof link === 'string' ? link.includes('rel="next"') : undefined,
          });
        },
      });
    }),

  getFileLines: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(GetFileLinesInput)
    .query(async ({ ctx, input }) => {
      return withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          // The window is capped at FILE_LINES_MAX lines and the body at
          // FILE_READ_MAX_BYTES. The contents metadata reports the blob size and,
          // for a blob inside GitHub's inline limit, carries the body itself, so
          // one request answers the read; only a body the metadata leaves out is
          // fetched from the raw endpoint, and either body is measured against
          // the budget before any line is sliced.
          const metadata = await octokit.repos.getContent({
            owner: input.owner,
            repo: input.repo,
            path: input.path,
            ref: input.ref,
          });
          const entry = metadata.data as unknown;
          if (Array.isArray(entry)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Requested path is not a file',
            });
          }
          const { size, encoding, content } = (entry ?? {}) as {
            size?: number;
            encoding?: string;
            content?: string;
          };
          assertFileWithinReadBudget(typeof size === 'number' ? size : 0);
          let data: string;
          if (encoding === 'base64' && typeof content === 'string') {
            data = Buffer.from(content, 'base64').toString('utf8');
          } else {
            const response = await octokit.repos.getContent({
              owner: input.owner,
              repo: input.repo,
              path: input.path,
              ref: input.ref,
              mediaType: { format: 'raw' },
            });
            const raw = response.data as unknown;
            if (typeof raw !== 'string') {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Requested path is not a file',
              });
            }
            data = raw;
          }
          assertFileWithinReadBudget(Buffer.byteLength(data));
          const cappedEnd = Math.min(input.endLine, input.startLine + FILE_LINES_MAX - 1);
          return sliceFileLines({
            rawContent: data,
            startLine: input.startLine,
            endLine: cappedEnd,
          });
        },
      });
    }),

  listReviewThreads: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListReviewThreadsInput)
    .query(async ({ ctx, input }) => {
      const execute = (signal: AbortSignal) =>
        withGitHubUserTokenRetry({
          kiloUserId: ctx.user.id,
          call: async octokit => {
            assertNotAborted(signal);
            const isFirstPage = input.cursor == null;
            const page = await fetchReviewThreadsPage({
              octokit,
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              cursor: input.cursor ?? null,
              includeConversation: isFirstPage,
              signal,
            });
            const connection = page.reviewThreads;
            // Conversation comments only on the first page; cursored pages get
            // an empty, complete list and never issue a conversation query.
            const conversationState = initialConversationCommentsState(
              isFirstPage ? page.conversationComments : null,
              CONVERSATION_COMMENTS_MAX_BYTES
            );
            if (!connection) {
              // No review threads, but first-page conversation comments may
              // still need follow-up pages before the result is complete.
              const conversation = conversationState.hasNext
                ? await fetchConversationCommentsFollowUps({
                    octokit,
                    owner: input.owner,
                    repo: input.repo,
                    number: input.number,
                    state: conversationState,
                    signal,
                  })
                : {
                    comments: conversationState.comments,
                    truncated: conversationState.budget.truncated,
                  };
              return buildReviewThreadsResult({
                threads: [],
                conversation: conversation.comments,
                page: 1,
                hasNextPage: false,
                endCursor: null,
                conversationTruncated: conversation.truncated,
              });
            }
            const nextCursor = connection.pageInfo.hasNextPage
              ? connection.pageInfo.endCursor
              : null;
            const contentBudget = Math.max(
              0,
              REVIEW_THREADS_MAX_BYTES - reviewThreadsEnvelopeByteLength(nextCursor)
            );
            const initialConversationBytes = conversationState.budget.usedBytes;
            const retainedThreads = retainThreadsWithinByteBudget(
              connection.nodes,
              Math.max(0, contentBudget - initialConversationBytes)
            );
            const threadCommentBudget = Math.max(
              0,
              contentBudget - initialConversationBytes - retainedThreads.usedBytes
            );

            // Conversation follow-up pages and review-thread comment follow-up
            // batches are independent; run them concurrently and cancel the
            // sibling leg immediately when either rejects.
            const followUpController = new AbortController();
            const forwardOuterAbort = () => followUpController.abort(signal.reason);
            if (signal.aborted) {
              followUpController.abort(signal.reason);
            } else {
              signal.addEventListener('abort', forwardOuterAbort);
            }
            let conversationComments!: ReturnType<typeof normalizeComment>[];
            let conversationTruncated!: boolean;
            let allThreadComments!: Awaited<ReturnType<typeof fetchAllThreadsComments>>;
            try {
              const threadCommentsLeg = fetchAllThreadsComments({
                octokit,
                threads: retainedThreads.threads.map(entry => entry.node),
                maxBytes: threadCommentBudget,
                signal: followUpController.signal,
              });
              const conversationLeg = conversationState.hasNext
                ? fetchConversationCommentsFollowUps({
                    octokit,
                    owner: input.owner,
                    repo: input.repo,
                    number: input.number,
                    state: conversationState,
                    signal: followUpController.signal,
                  })
                : Promise.resolve({
                    comments: conversationState.comments,
                    truncated: conversationState.budget.truncated,
                  });
              const firstRejection: { hasError: boolean; error: unknown } = {
                hasError: false,
                error: undefined,
              };
              const abortSiblingOnRejection = (error: unknown) => {
                if (!firstRejection.hasError) {
                  firstRejection.hasError = true;
                  firstRejection.error = error;
                }
                followUpController.abort(error);
              };
              void threadCommentsLeg.catch(abortSiblingOnRejection);
              void conversationLeg.catch(abortSiblingOnRejection);
              const [threadResult, conversationResult] = await Promise.allSettled([
                threadCommentsLeg,
                conversationLeg,
              ]);
              if (firstRejection.hasError) throw firstRejection.error;
              if (threadResult.status === 'rejected') throw threadResult.reason;
              if (conversationResult.status === 'rejected') throw conversationResult.reason;
              allThreadComments = threadResult.value;
              conversationComments = conversationResult.value.comments;
              conversationTruncated = conversationResult.value.truncated;
            } finally {
              signal.removeEventListener('abort', forwardOuterAbort);
            }

            const finalConversationBytes = conversationState.budget.usedBytes;
            let finalRetainedThreads = retainedThreads;
            let finalCommentsByThread = allThreadComments.commentsByThread;
            let threadCommentsTruncated = allThreadComments.truncated;
            if (finalConversationBytes > initialConversationBytes) {
              // Conversation follow-up pages grew the shared budget after the
              // thread legs started; re-clamp thread metadata and trim comments
              // so the combined response still fits REVIEW_THREADS_MAX_BYTES.
              const reclamped = retainThreadsWithinByteBudget(
                connection.nodes,
                Math.max(0, contentBudget - finalConversationBytes)
              );
              const commentsBudget = createCommentByteBudget(
                Math.max(0, contentBudget - finalConversationBytes - reclamped.usedBytes)
              );
              const commentsById = new Map<string, ReturnType<typeof normalizeComment>[]>();
              retainedThreads.threads.forEach((entry, index) => {
                commentsById.set(entry.node.id, allThreadComments.commentsByThread[index] ?? []);
              });
              finalCommentsByThread = reclamped.threads.map(entry => {
                const trimmed: ReturnType<typeof normalizeComment>[] = [];
                for (const comment of commentsById.get(entry.node.id) ?? []) {
                  appendCommentWithinBudget(trimmed, comment, commentsBudget);
                }
                return trimmed;
              });
              finalRetainedThreads = {
                threads: reclamped.threads,
                usedBytes: reclamped.usedBytes,
                truncated: retainedThreads.truncated || reclamped.truncated,
              };
              threadCommentsTruncated = threadCommentsTruncated || commentsBudget.truncated;
            }

            const threads = finalRetainedThreads.threads.map((entry, index) => ({
              id: entry.node.id,
              isResolved: entry.node.isResolved,
              isOutdated: entry.node.isOutdated,
              subjectType: entry.node.subjectType,
              path: entry.path,
              line: entry.node.line,
              startLine: entry.node.startLine,
              originalLine: entry.node.originalLine,
              originalStartLine: entry.node.originalStartLine,
              diffSide: entry.node.diffSide,
              diffHunk: entry.diffHunk,
              comments: finalCommentsByThread[index] ?? [],
            }));
            return buildReviewThreadsResult({
              threads: threads as never,
              conversation: conversationComments,
              page: 1,
              hasNextPage: connection.pageInfo.hasNextPage,
              endCursor: connection.pageInfo.endCursor,
              conversationTruncated,
              threadCommentsTruncated,
              threadsTruncated: finalRetainedThreads.truncated,
            });
          },
        });
      return withControlPlaneReadBudget({
        clock: ctx,
        message: REVIEW_THREADS_UNAVAILABLE_MESSAGE,
        fallbackTimeoutMs: REVIEW_THREADS_READ_TIMEOUT_MS,
        read: signal => execute(signal),
      });
    }),

  // The authorized PR inbox: pull requests requesting the caller's review,
  // paginated through GitHub GraphQL `search`. The query string is
  // server-fixed (INBOX_SEARCH_QUERY) so the caller can only ever see PRs
  // their own token can already see. Read-only — no ledger, no Terms check.
  //
  // GitHub can leave the GraphQL read open for minutes; the mobile app budgets
  // the whole procedure, so the request carries the read's deadline signal and
  // a stall answers retryably instead of failing opaquely.
  listInbox: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListInboxInput)
    .query(async ({ ctx, input }) =>
      withControlPlaneReadBudget({
        clock: ctx,
        message: INBOX_UNAVAILABLE_MESSAGE,
        fallbackTimeoutMs: REVIEW_THREADS_READ_TIMEOUT_MS,
        read: signal =>
          withGitHubUserTokenRetry({
            kiloUserId: ctx.user.id,
            call: async octokit => {
              const resp = (await octokit.request('POST /graphql', {
                query: INBOX_QUERY,
                variables: {
                  q: INBOX_SEARCH_QUERY,
                  first: INBOX_PAGE_SIZE,
                  after: input.cursor ?? null,
                },
                // Octokit reads request options (and so the deadline signal) from
                // `request`, never from the top level, which is sent to GitHub.
                request: { signal },
              })) as {
                data: {
                  data: {
                    search: {
                      pageInfo: { hasNextPage: boolean; endCursor: string | null };
                      nodes: GraphQlInboxNode[];
                    } | null;
                  } | null;
                  errors?: unknown;
                };
              };
              throwTrpcFromGraphQlErrors(resp.data.errors as never);
              const connection = resp.data.data?.search ?? null;
              return buildInboxResult({
                nodes: connection?.nodes ?? [],
                pageInfo: connection?.pageInfo ?? null,
              });
            },
          }),
      })
    ),

  // Post a single immediate review comment (no pending review required).
  createReviewComment: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(CreateReviewCommentInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      return runPrCommentMutation({
        userId: ctx.user.id,
        distinctId: ctx.user.google_user_email ?? ctx.user.id,
        intent: 'create_review_comment',
        input,
        operationKey: input.operationKey,
        providerRefKey: 'commentId',
        parseCanonical: raw => CommentWriteResultSchema.parse(raw),
        write: async (octokit): Promise<CommentWriteResult> => {
          const response = await octokit.pulls.createReviewComment(
            buildCreateReviewCommentParams({
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              body: input.body,
              commitSha: input.commitSha,
              path: input.path,
              line: input.line,
              side: input.side,
              startLine: input.startLine,
              startSide: input.startSide,
            })
          );
          return { commentId: response.data.id, nodeId: response.data.node_id };
        },
        readRef: async (octokit, commentId) => {
          const response = await octokit.pulls.getReviewComment({
            owner: input.owner,
            repo: input.repo,
            comment_id: commentId,
          });
          return { commentId: response.data.id, nodeId: response.data.node_id };
        },
      });
    }),

  // Reply to an existing review comment (creates a child comment in the
  // same thread).
  replyToComment: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ReplyToCommentInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      return runPrCommentMutation({
        userId: ctx.user.id,
        distinctId: ctx.user.google_user_email ?? ctx.user.id,
        intent: 'reply_comment',
        input,
        operationKey: input.operationKey,
        providerRefKey: 'commentId',
        parseCanonical: raw => CommentWriteResultSchema.parse(raw),
        write: async (octokit): Promise<CommentWriteResult> => {
          const response = await octokit.pulls.createReplyForReviewComment(
            buildReplyToCommentParams({
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              commentId: input.commentId,
              body: input.body,
            })
          );
          return { commentId: response.data.id, nodeId: response.data.node_id };
        },
        readRef: async (octokit, commentId) => {
          const response = await octokit.pulls.getReviewComment({
            owner: input.owner,
            repo: input.repo,
            comment_id: commentId,
          });
          return { commentId: response.data.id, nodeId: response.data.node_id };
        },
      });
    }),

  // Post a REGULAR PR conversation (issue) comment — not a review-thread
  // reply, not a review. Ledger dedupe (same operationKey replays the
  // canonical result) is the duplicate-submission guard for the GitHub write.
  addIssueComment: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(AddIssueCommentInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      return runPrCommentMutation({
        userId: ctx.user.id,
        distinctId: ctx.user.google_user_email ?? ctx.user.id,
        intent: 'add_pr_comment',
        input,
        operationKey: input.operationKey,
        providerRefKey: 'commentId',
        parseCanonical: raw => CommentWriteResultSchema.parse(raw),
        write: async (octokit): Promise<CommentWriteResult> => {
          const response = await octokit.issues.createComment({
            owner: input.owner,
            repo: input.repo,
            issue_number: input.number,
            body: input.body,
          });
          return { commentId: response.data.id, nodeId: response.data.node_id };
        },
        readRef: async (octokit, commentId) => {
          const response = await octokit.issues.getComment({
            owner: input.owner,
            repo: input.repo,
            comment_id: commentId,
          });
          return { commentId: response.data.id, nodeId: response.data.node_id };
        },
      });
    }),

  // Edit a posted comment the viewer owns. Unledgered, exactly like
  // `resolveThread`: the update is idempotent (same body → same state), so a
  // retry after a lost response is safe without an operation key. The UGC gate
  // still runs because an edit publishes new text. GitHub-only: GitLab and
  // Bitbucket have no note-edit seam, so the mobile surface withholds the
  // affordance there.
  updateComment: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(UpdateCommentInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      return withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          // Ownership is enforced HERE, not only by the mobile row: a caller
          // that skips the app must not edit another author's comment. A missing
          // comment is not an ownership verdict — the update below reports it.
          await assertViewerOwnsComment({
            octokit,
            owner: input.owner,
            repo: input.repo,
            commentId: input.commentId,
            kind: input.kind,
          });
          const params = buildUpdateCommentParams({
            owner: input.owner,
            repo: input.repo,
            commentId: input.commentId,
            body: input.body,
          });
          const response =
            input.kind === 'review'
              ? await octokit.pulls.updateReviewComment(params)
              : await octokit.issues.updateComment(params);
          return {
            commentId: response.data.id,
            nodeId: response.data.node_id,
            body: response.data.body,
          };
        },
      });
    }),

  // Delete a posted comment the viewer owns. Unledgered for the same reason as
  // `updateComment` plus one more: GitHub 404s an already-deleted comment, so a
  // retry whose first response was lost is treated as success instead of
  // surfacing a failure for work that already happened (idempotent delete).
  // A bare 404 is not proof of that, though: GitHub returns the same status for
  // a missing PR / repo or a repo the App cannot see, so the write confirms the
  // PR itself is still reachable before reporting the delete as done. When it
  // is not, the 404 propagates and the client sees the real failure.
  deleteComment: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(DeleteCommentInput)
    .mutation(async ({ ctx, input }) => {
      await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          // Ownership is enforced HERE, not only by the mobile row: a caller that
          // skips the app must not delete another author's comment. The guard
          // runs before the idempotent-delete handling below so a provider 404
          // from the guard is never mistaken for a deleted comment.
          await assertViewerOwnsComment({
            octokit,
            owner: input.owner,
            repo: input.repo,
            commentId: input.commentId,
            kind: input.kind,
          });
          try {
            const params = buildDeleteCommentParams({
              owner: input.owner,
              repo: input.repo,
              commentId: input.commentId,
            });
            if (input.kind === 'review') {
              await octokit.pulls.deleteReviewComment(params);
            } else {
              await octokit.issues.deleteComment(params);
            }
          } catch (error) {
            if (classifyGitHubHttpError(error).code !== 'NOT_FOUND') {
              throw error;
            }
            // Same 404 boundary as a non-matching comment: a reachable PR means
            // the comment is gone; a failing read rethrows the provider error,
            // which the wrapper classifies as NOT_FOUND.
            await octokit.pulls.get({
              owner: input.owner,
              repo: input.repo,
              pull_number: input.number,
            });
          }
        },
      });
      return { commentId: input.commentId, deleted: true };
    }),

  // Submit a pending review with an optional batch of inline comments and
  // an overall event (APPROVE / REQUEST_CHANGES / COMMENT). The confirmed
  // `state` is a bounded GitHub enum (not free text), so it is carried in the
  // canonical result and a replayed submitReview keeps the client's shape.
  submitReview: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(SubmitReviewInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      return runPrCommentMutation({
        userId: ctx.user.id,
        distinctId: ctx.user.google_user_email ?? ctx.user.id,
        intent: 'submit_review',
        input,
        operationKey: input.operationKey,
        providerRefKey: 'reviewId',
        parseCanonical: raw => ReviewWriteResultSchema.parse(raw),
        write: async (octokit): Promise<ReviewWriteResult> => {
          const response = await octokit.pulls.createReview(
            buildSubmitReviewParams({
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              event: input.event,
              body: input.body,
              commitSha: input.commitSha,
              comments: input.comments,
            })
          );
          return {
            reviewId: response.data.id,
            nodeId: response.data.node_id,
            state: response.data.state,
          };
        },
        readRef: async (octokit, reviewId) => {
          const response = await octokit.pulls.getReview({
            owner: input.owner,
            repo: input.repo,
            pull_number: input.number,
            review_id: reviewId,
          });
          return {
            reviewId: response.data.id,
            nodeId: response.data.node_id,
            state: response.data.state,
          };
        },
      });
    }),

  // Resolve a review thread (GraphQL — there is no REST endpoint for this).
  resolveThread: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ThreadIdInput)
    .mutation(async ({ ctx, input }) => {
      const result = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const variables = buildResolveThreadVariables({
            threadId: input.threadId,
          });
          const payload = await runGraphQlMutation<{
            resolveReviewThread: {
              thread: { id: string; isResolved: boolean };
            } | null;
          }>({ octokit, query: RESOLVE_THREAD_MUTATION, variables });
          const thread = requireGraphQlOperation(
            payload.resolveReviewThread?.thread,
            'resolveReviewThread'
          );
          return { threadId: thread.id, isResolved: thread.isResolved };
        },
      });
      return result;
    }),

  unresolveThread: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ThreadIdInput)
    .mutation(async ({ ctx, input }) => {
      const result = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const variables = buildUnresolveThreadVariables({
            threadId: input.threadId,
          });
          const payload = await runGraphQlMutation<{
            unresolveReviewThread: {
              thread: { id: string; isResolved: boolean };
            } | null;
          }>({ octokit, query: UNRESOLVE_THREAD_MUTATION, variables });
          const thread = requireGraphQlOperation(
            payload.unresolveReviewThread?.thread,
            'unresolveReviewThread'
          );
          return { threadId: thread.id, isResolved: thread.isResolved };
        },
      });
      return result;
    }),

  addReaction: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ReactionInput)
    .mutation(async ({ ctx, input }) => {
      const result = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const variables = buildAddReactionVariables({
            commentNodeId: input.commentNodeId,
            content: input.content,
          });
          const payload = await runGraphQlMutation<{
            addReaction: { reaction: { content: string } } | null;
          }>({ octokit, query: ADD_REACTION_MUTATION, variables });
          const reaction = requireGraphQlOperation(payload.addReaction?.reaction, 'addReaction');
          return { content: reaction.content };
        },
      });
      return result;
    }),

  removeReaction: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ReactionInput)
    .mutation(async ({ ctx, input }) => {
      const result = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const variables = buildRemoveReactionVariables({
            commentNodeId: input.commentNodeId,
            content: input.content,
          });
          const payload = await runGraphQlMutation<{
            removeReaction: { reaction: { content: string } } | null;
          }>({ octokit, query: REMOVE_REACTION_MUTATION, variables });
          const reaction = requireGraphQlOperation(
            payload.removeReaction?.reaction,
            'removeReaction'
          );
          return { content: reaction.content };
        },
      });
      return result;
    }),

  // Merge a pull request. `expectedHeadSha` is the optimistic-concurrency fence
  // (a moved head 409s and the caller re-fetches) and, per P0-D-09, also fences
  // the best-effort branch delete: the head ref and same-repo identity come
  // from `octokit.pulls.get`, never the client input, so a caller cannot merge
  // PR #N and then delete an arbitrary ref by spoofing `headRef`. With an
  // `operationKey` the merge reconciles same-key retries against authoritative
  // PR state and head lineage before ever re-merging.
  mergePullRequest: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsMerge })
    .input(MergePullRequestInput)
    .mutation(async ({ ctx, input }) => {
      if (input.operationKey === undefined) {
        return withGitHubUserTokenRetry({
          kiloUserId: ctx.user.id,
          call: octokit => runMergeWrite(octokit, input),
        });
      }

      const startedAt = Date.now();
      const distinctId = ctx.user.google_user_email ?? ctx.user.id;
      const execute = (row: OperationLedgerRow) =>
        executePrWriteWithLedger({
          userId: ctx.user.id,
          distinctId,
          row,
          intent: 'merge',
          startedAt,
          // A declined merge (`merged: false`) never settles the row, so a later
          // same-key retry reconciles instead of blindly re-merging.
          runWrite: async octokit => {
            const result = await runMergeWrite(octokit, input);
            return result.merged
              ? {
                  kind: 'settle',
                  canonical: { merged: true, sha: result.sha, branchDeleted: result.branchDeleted },
                  response: result,
                }
              : { kind: 'no_settle', response: result };
          },
        });
      return runPrLedgerMutation({
        userId: ctx.user.id,
        intent: 'merge',
        operationKey: input.operationKey,
        resourceKey: prLedgerResourceKey('merge', input),
        startedAt,
        execute,
        reconcile: row =>
          reconcileMergePrRow({
            userId: ctx.user.id,
            distinctId,
            row,
            startedAt,
            owner: input.owner,
            repo: input.repo,
            number: input.number,
            expectedHeadSha: input.expectedHeadSha,
            execute,
          }),
        parseCanonical: raw => MergeSettledResultSchema.parse(raw),
      });
    }),

  // Update a PR's head branch from its base (the "Update branch" button).
  // `expectedHeadSha` is the same stale-screen fence as merge; a mismatch
  // 422s and the classifier surfaces it as BAD_REQUEST / CONFLICT.
  updateBranch: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(UpdateBranchInput)
    .mutation(async ({ ctx, input }) => {
      return withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const params = buildUpdateBranchParams({
            owner: input.owner,
            repo: input.repo,
            number: input.number,
            expectedHeadSha: input.expectedHeadSha,
          });
          const response = await octokit.pulls.updateBranch(params);
          return {
            message: response.data.message,
          };
        },
      });
    }),

  enableAutoMerge: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsMerge })
    .input(EnableAutoMergeInput)
    .mutation(async ({ ctx, input }) => {
      const result = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const variables = buildEnableAutoMergeVariables({
            prNodeId: input.prNodeId,
            method: input.method ?? 'MERGE',
            commitTitle: input.commitTitle,
            commitMessage: input.commitMessage,
            expectedHeadOid: input.expectedHeadOid,
          });
          const payload = await runGraphQlMutation<{
            enablePullRequestAutoMerge: { pullRequest: { id: string } } | null;
          }>({ octokit, query: ENABLE_AUTO_MERGE_MUTATION, variables });
          const pullRequest = requireGraphQlOperation(
            payload.enablePullRequestAutoMerge?.pullRequest,
            'enablePullRequestAutoMerge'
          );
          return { enabled: true as const, prNodeId: pullRequest.id };
        },
      });
      return result;
    }),

  disableAutoMerge: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsMerge })
    .input(AutoMergeNodeInput)
    .mutation(async ({ ctx, input }) => {
      const result = await withGitHubUserTokenRetry({
        kiloUserId: ctx.user.id,
        call: async octokit => {
          const variables = buildDisableAutoMergeVariables({
            prNodeId: input.prNodeId,
          });
          const payload = await runGraphQlMutation<{
            disablePullRequestAutoMerge: { pullRequest: { id: string } } | null;
          }>({ octokit, query: DISABLE_AUTO_MERGE_MUTATION, variables });
          const pullRequest = requireGraphQlOperation(
            payload.disablePullRequestAutoMerge?.pullRequest,
            'disablePullRequestAutoMerge'
          );
          return { enabled: false as const, prNodeId: pullRequest.id };
        },
      });
      return result;
    }),
});

// Re-export the disconnected helper used by callers that want to surface a
// friendly reconnect message without invoking a full procedure.
export { getGitHubUserAccessToken };
