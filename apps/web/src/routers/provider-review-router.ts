/**
 * Provider review router — GitLab merge requests and Bitbucket Cloud pull
 * requests, composed as ONE tRPC surface (`providerReview`) for mobile.
 *
 * GitHub keeps its own `githubPrReview` router; this router never touches it
 * except to reuse the UGC Terms gate. Inputs are provider-discriminated and
 * carry NO host, NO token, NO instanceUrl: every credential, instance, and
 * repository identity is re-derived per call by the s2/s3 authorization layer
 * (gitlab-authorization.ts / bitbucket-authorization.ts), so a client hint
 * can never pick the host. An organizationId on any input runs
 * `ensureOrganizationAccess` before anything else.
 *
 * Write mutations accept an `operationKey` and run through the shared
 * operation ledger exactly like the GitHub write path (admitOperation /
 * settleOperation from @kilocode/db/operation-ledger). The intent
 * fingerprint comes from s1 with provider identity, so a GitLab comment and
 * a same-named GitHub comment can never share a ledger key.
 */
import 'server-only';

import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import * as z from 'zod';
import { TRPCError } from '@trpc/server';

import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import type { OperationLedgerRow } from '@kilocode/db/schema';
import {
  CommentAnchorSchema,
  operationAmbiguousMessage,
  type PrLedgerIntent,
} from '@kilocode/app-shared/pr-review';
import {
  providerFingerprintInput,
  providerPrRefKey,
  providerPrTerm,
  PROVIDER_REVIEW_EVENTS,
  ProviderReviewError,
  type ProviderPrPlatform,
  type ProviderPrRef,
  type ProviderPrSummary,
} from '@kilocode/app-shared/provider-review';
import {
  failPrLedgerRowAmbiguous,
  isAmbiguousPrLedgerFailure,
  outcomeCodeFromTrpcError,
  prLedgerFingerprint,
  runPrLedgerMutation,
  settleCompletedPrLedgerRow,
  settleFailedPrLedgerRow,
  type ReplayedResult,
} from '@/lib/pr-review/operation-ledger';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { assertTermsAccepted } from './github-pr-review-router';
import * as gitlabRead from '@/lib/provider-review/gitlab-read';
import {
  GITLAB_MR_REVIEW_CAPABILITIES,
  addComment as gitlabAddComment,
  disableAutoMerge as gitlabDisableAutoMerge,
  enableAutoMerge as gitlabEnableAutoMerge,
  mergePullRequest as gitlabMerge,
  replyToDiscussion as gitlabReplyToComment,
  resolveThread as gitlabResolveThread,
  submitReview as gitlabSubmitReview,
  unresolveThread as gitlabUnresolveThread,
} from '@/lib/provider-review/gitlab-write';
import * as bitbucketRead from '@/lib/provider-review/bitbucket-read';
import { providerReviewErrorToTrpcError } from '@/lib/provider-review/error-mapping';
import {
  BITBUCKET_AUTO_MERGE_UNSUPPORTED_REASON,
  BITBUCKET_PR_REVIEW_CAPABILITIES,
  addComment as bitbucketAddComment,
  mergePullRequest as bitbucketMerge,
  replyToComment as bitbucketReplyToComment,
  resolveThread as bitbucketResolveThread,
  submitReview as bitbucketSubmitReview,
  unresolveThread as bitbucketUnresolveThread,
} from '@/lib/provider-review/bitbucket-write';
import type { GitLabReviewOwner } from '@/lib/provider-review/gitlab-authorization';
import type { BitbucketReviewOwner } from '@/lib/provider-review/bitbucket-authorization';

// ----- input schemas ----------------------------------------------------------

// GitLab project paths are full nested paths (`group/sub/repo`) — never just
// the last segment. The authorization layer matches them against the
// integration's repository cache; the regex only bounds the shape.
const gitlabProjectPathRegex = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const bitbucketSlugRegex = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

// tRPC's `useInfiniteQuery` integration injects a `direction` discriminator
// ('forward'|'backward') into the procedure input alongside `cursor`. The
// input stays `.strict()` (unknown fields still rejected), so it must accept
// it explicitly or every infinite-query page 400s — same tolerance as
// github-pr-review-router.ts's ListFilesInput/ListInboxInput.
const infiniteQueryDirection = z.enum(['forward', 'backward']).optional();
const pageCursor = z.string().min(1).max(2048).optional();

// Client-generated UUID, stable across retries of one user intent. When
// present, the mutation admits the operation into the shared ledger and
// becomes retry-safe; when absent, the write runs unledgered (older clients).
const operationKeySchema = z.string().min(1).max(128).optional();

// The diff position an inline comment anchors to — the shared comment anchor
// (minus startSide/commitSha, which GitLab positions and Bitbucket inline
// blocks do not use). A `startLine` marks the first line of a multi-line range
// ending at `line`.
const providerInlineAnchorInput = CommentAnchorSchema;

/** Canonical result shared by the provider write/reconcile mutations. */
const ProviderMutationResultSchema = z.object({
  done: z.boolean(),
  replayed: z.boolean(),
});

const providerInlineCommentInput = CommentAnchorSchema.extend({
  body: z.string().min(1).max(65_535),
})
  .strict()
  // Keep the legacy comment key order so the submitReview batch fingerprint
  // bytes stay stable for in-flight operation keys.
  .transform(comment => ({
    path: comment.path,
    side: comment.side,
    line: comment.line,
    ...(comment.startLine !== undefined ? { startLine: comment.startLine } : {}),
    body: comment.body,
  }));

const gitlabIdentityShape = {
  platform: z.literal('gitlab'),
  organizationId: z.uuid().optional(),
  projectPath: z.string().regex(gitlabProjectPathRegex).max(1024),
  mrIid: z.number().int().positive(),
  // Display/matching only — the authorization layer refuses a hint whose
  // origin differs from the connected instance; it is never an API base.
  instanceHint: z.string().min(1).max(2048).optional(),
};

const bitbucketIdentityShape = {
  platform: z.literal('bitbucket'),
  // Bitbucket Cloud is organization-context only: the id is required and the
  // org guard always runs.
  organizationId: z.uuid(),
  workspace: z.string().regex(bitbucketSlugRegex).max(100),
  repoSlug: z.string().regex(bitbucketSlugRegex).max(100),
  prId: z.number().int().positive(),
};

/** One provider-discriminated PR/MR ref input, `.strict()` on both arms. */
function providerRefInput<T extends z.ZodRawShape>(extra: T) {
  return z.discriminatedUnion('platform', [
    z.object({ ...gitlabIdentityShape, ...extra }).strict(),
    z.object({ ...bitbucketIdentityShape, ...extra }).strict(),
  ]);
}

/** The ref-only identity (inbox, capabilities): no repository to pin. */
const providerIdentityInput = z.discriminatedUnion('platform', [
  z
    .object({
      platform: z.literal('gitlab'),
      organizationId: z.uuid().optional(),
      instanceHint: z.string().min(1).max(2048).optional(),
    })
    .strict(),
  z.object({ platform: z.literal('bitbucket'), organizationId: z.uuid() }).strict(),
]);

const GetPullRequestInput = providerRefInput({});

const ListFilesInput = providerRefInput({
  cursor: pageCursor,
  direction: infiniteQueryDirection,
});

const ListDiscussionsInput = providerRefInput({
  cursor: pageCursor,
  direction: infiniteQueryDirection,
});

const ListChecksInput = providerRefInput({});

const ListInboxInput = z.discriminatedUnion('platform', [
  z
    .object({
      platform: z.literal('gitlab'),
      organizationId: z.uuid().optional(),
      instanceHint: z.string().min(1).max(2048).optional(),
      cursor: pageCursor,
      direction: infiniteQueryDirection,
    })
    .strict(),
  z
    .object({
      platform: z.literal('bitbucket'),
      organizationId: z.uuid(),
      cursor: pageCursor,
      direction: infiniteQueryDirection,
    })
    .strict(),
]);

const GetCapabilitiesInput = providerIdentityInput;

const GetMergeStateInput = providerRefInput({});

const GetFileLinesInput = providerRefInput({
  ref: z.string().min(1).max(255),
  path: z.string().min(1).max(1024),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});

const AddCommentInput = providerRefInput({
  body: z.string().min(1).max(65_535),
  // An optional diff anchor turns the comment into a real inline discussion
  // (GitLab) / inline comment (Bitbucket); without it the write stays a
  // top-level note. s1's create_review_comment fingerprint already folds
  // path/line/side/startLine, so an anchored and an unanchored comment can
  // never share a ledger key.
  anchor: providerInlineAnchorInput.optional(),
  operationKey: operationKeySchema,
});

const ReplyToCommentInput = z.discriminatedUnion('platform', [
  // GitLab replies land inside a discussion; the discussion id is the thread.
  z
    .object({
      ...gitlabIdentityShape,
      discussionId: z.string().min(1).max(256),
      body: z.string().min(1).max(65_535),
      operationKey: operationKeySchema,
    })
    .strict(),
  // Bitbucket replies attach to a parent comment.
  z
    .object({
      ...bitbucketIdentityShape,
      commentId: z.string().min(1).max(64),
      body: z.string().min(1).max(65_535),
      operationKey: operationKeySchema,
    })
    .strict(),
]);

const SubmitReviewInput = providerRefInput({
  event: z.enum(PROVIDER_REVIEW_EVENTS),
  body: z.string().min(1).max(65_535).optional(),
  // The inline batch a review submits BEFORE the summary note/approval. s1's
  // submit_review fingerprint already folds `comments`, so a review with a
  // different batch can never replay under the same key.
  comments: z.array(providerInlineCommentInput).max(100).optional(),
  // The revision the reviewer saw. GitLab refuses the review when the head moved;
  // Bitbucket has no head fence for a review, so it is not applied there.
  expectedHeadSha: z.string().min(6).max(64).optional(),
  operationKey: operationKeySchema,
});

const ResolveThreadInput = z.discriminatedUnion('platform', [
  z
    .object({
      ...gitlabIdentityShape,
      discussionId: z.string().min(1).max(256),
      operationKey: operationKeySchema,
    })
    .strict(),
  z
    .object({
      ...bitbucketIdentityShape,
      threadId: z.string().min(1).max(64),
      operationKey: operationKeySchema,
    })
    .strict(),
]);

const MergePullRequestInput = z.discriminatedUnion('platform', [
  z
    .object({
      ...gitlabIdentityShape,
      expectedHeadSha: z.string().min(6).max(64),
      squash: z.boolean().optional(),
      deleteBranch: z.boolean().optional(),
      commitTitle: z.string().min(1).max(255).optional(),
      commitMessage: z.string().min(1).max(65_535).optional(),
      operationKey: operationKeySchema,
    })
    .strict(),
  z
    .object({
      ...bitbucketIdentityShape,
      expectedHeadSha: z.string().min(6).max(64),
      deleteBranch: z.boolean().optional(),
      commitMessage: z.string().min(1).max(65_535).optional(),
      operationKey: operationKeySchema,
    })
    .strict(),
]);

// Arming auto-merge requires the head fence: GitLab's merge endpoint arms
// merge-when-pipeline-succeeds only while a pipeline runs, and the sha ties
// the arming to the exact revision the reviewer saw. Cancelling arms nothing,
// so the disable input keeps the fence optional.
const EnableAutoMergeInput = providerRefInput({
  expectedHeadSha: z.string().min(6).max(64),
  operationKey: operationKeySchema,
});

const DisableAutoMergeInput = providerRefInput({
  expectedHeadSha: z.string().min(6).max(64).optional(),
  operationKey: operationKeySchema,
});

// ----- owner + identity helpers -----------------------------------------------

/**
 * Resolve the review owner. An organizationId runs `ensureOrganizationAccess`
 * (the guard from organizations/utils.ts, unchanged) BEFORE any provider
 * call; the acting user id always comes from `ctx.user`, never from input.
 */
async function gitlabOwner(
  ctx: TRPCContext,
  input: { organizationId?: string }
): Promise<GitLabReviewOwner> {
  assertSignedOrganizationScope(ctx, input.organizationId);
  if (input.organizationId) {
    await ensureOrganizationAccess(ctx, input.organizationId);
    return {
      type: 'organization',
      organizationId: input.organizationId,
      userId: ctx.user.id,
    };
  }
  return { type: 'user', userId: ctx.user.id };
}

async function bitbucketOwner(
  ctx: TRPCContext,
  input: { organizationId: string }
): Promise<BitbucketReviewOwner> {
  await ensureOrganizationAccess(ctx, input.organizationId);
  return {
    type: 'organization',
    organizationId: input.organizationId,
    userId: ctx.user.id,
  };
}

/** The organization scope of a validated provider owner, or null for personal. */
function organizationIdForOwner(owner: GitLabReviewOwner | BitbucketReviewOwner): string | null {
  return owner.type === 'organization' ? owner.organizationId : null;
}

/** A validated GitLab/Bitbucket identity: the refs this router can build. */
type ProviderRefIdentity = Extract<ProviderPrRef, { platform: 'gitlab' | 'bitbucket' }>;

/**
 * The provider-tagged ref of a VALIDATED identity. Every field is required by
 * its arm, so the ref carries the parsed values as-is; the `never` default
 * makes a new provider a compile error here instead of an untyped ref.
 */
function providerRef(input: ProviderRefIdentity): ProviderRefIdentity {
  switch (input.platform) {
    case 'gitlab':
      return {
        platform: 'gitlab',
        projectPath: input.projectPath,
        mrIid: input.mrIid,
        instanceHint: input.instanceHint,
      };
    case 'bitbucket':
      return {
        platform: 'bitbucket',
        workspace: input.workspace,
        repoSlug: input.repoSlug,
        prId: input.prId,
      };
    default: {
      const unreachable: never = input;
      throw new Error(`Unhandled provider ref platform: ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * Map one classified provider failure onto the mobile error states.
 * `retryable` becomes BAD_GATEWAY (the ledger's ambiguous marker), a moved
 * head becomes CONFLICT carrying the exact stale-head reason, the rest are
 * deterministic rejections. Anything no layer classified becomes
 * INTERNAL_SERVER_ERROR, which the ledger records as `internal_error` — never
 * as a client rejection. The provider message is fixed copy that never embeds
 * a token or an instance URL.
 */
function toProviderTrpcError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error;
  if (error instanceof ProviderReviewError) return providerReviewErrorToTrpcError(error);
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'The review request failed. Please try again.',
  });
}

/** Run one provider read/write and surface only classified tRPC errors. */
async function providerCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toProviderTrpcError(error);
  }
}

// ----- PR operation ledger ------------------------------------------------------

/**
 * The provider ledger resource identity: the s1 canonical ref key (platform
 * + normalized instance origin + repository path + number — so a GitLab
 * comment and a same-named GitHub comment can never share a ledger key) plus
 * a hash of the s1 intent fingerprint. Exported so router tests can build the
 * exact stored identity.
 */
export function providerLedgerResourceKey(
  intent: PrLedgerIntent,
  ref: ProviderPrRef,
  fingerprintInput: Record<string, unknown>
): string {
  return `${providerPrRefKey(ref)}::${prLedgerFingerprint(intent, fingerprintInput)}`;
}

/** The canonical result replayed under the same key carries `replayed: true`. */
interface ProviderLedgerBase {
  userId: string;
  /** Organization scope for organization-owned provider writes. */
  orgId: string | null;
  /** Analytics identity channel, from `ctx.user` — never re-queried. */
  distinctId: string;
  /** Values that must never reach telemetry when a ledger error is logged. */
  redactionSecrets: readonly string[];
  intent: PrLedgerIntent;
  startedAt: number;
  platform: ProviderPrPlatform;
}

function failProviderRowAmbiguous(
  base: ProviderLedgerBase,
  row: OperationLedgerRow
): Promise<never> {
  return failPrLedgerRowAmbiguous({
    row,
    intent: base.intent,
    distinctId: base.distinctId,
    startedAt: base.startedAt,
    ambiguousMessage: operationAmbiguousMessage(providerPrTerm(base.platform)),
    redactionSecrets: base.redactionSecrets,
  });
}

/**
 * Runs the provider write under an admitted row and settles it. A
 * deterministic rejection settles `failed` and rethrows the classified error;
 * an ambiguous failure becomes `reconcile_pending` and never settles terminal.
 */
async function executeProviderWrite<T extends Record<string, unknown>>(
  base: ProviderLedgerBase,
  row: OperationLedgerRow,
  write: () => Promise<T>
): Promise<T> {
  let canonical: T;
  try {
    canonical = await write();
  } catch (error) {
    const trpcError = toProviderTrpcError(error);
    if (
      isAmbiguousPrLedgerFailure(trpcError, base.intent, {
        mergePreRead: base.intent === 'merge',
      })
    ) {
      return failProviderRowAmbiguous(base, row);
    }
    const outcomeCode = outcomeCodeFromTrpcError(trpcError, {
      headMoved: error instanceof ProviderReviewError && error.kind === 'stale_head',
    });
    await settleFailedPrLedgerRow({
      row,
      intent: base.intent,
      distinctId: base.distinctId,
      startedAt: base.startedAt,
      outcomeCode,
      redactionSecrets: base.redactionSecrets,
    });
    throw trpcError;
  }
  // The write committed: settle completed at the committed-effect boundary.
  await settleCompletedPrLedgerRow({
    row,
    intent: base.intent,
    distinctId: base.distinctId,
    startedAt: base.startedAt,
    canonicalResult: canonical,
    providerRef: null,
    redactionSecrets: base.redactionSecrets,
  });
  return canonical;
}

/**
 * The shared mutation runner: without an `operationKey` the write runs
 * unledgered (legacy clients); with one it admits a `pr` row and only then
 * runs the provider effect. `reconcileAmbiguous` is true for the non-idempotent
 * comment/review intents — a same-key retry then never re-executes the write.
 */
async function runProviderMutation<T extends Record<string, unknown>>(args: {
  ctx: TRPCContext;
  orgId: string | null;
  ref: ProviderPrRef;
  intent: PrLedgerIntent;
  fingerprintInput: Record<string, unknown>;
  operationKey: string | undefined;
  write: () => Promise<T>;
  reconcileAmbiguous: boolean;
}): Promise<T | ReplayedResult<T>> {
  const guarded = () => providerCall(args.write);
  if (args.operationKey === undefined) {
    return guarded();
  }
  const base: ProviderLedgerBase = {
    userId: args.ctx.user.id,
    orgId: args.orgId,
    distinctId: args.ctx.user.id,
    redactionSecrets: args.ctx.user.google_user_email ? [args.ctx.user.google_user_email] : [],
    intent: args.intent,
    startedAt: Date.now(),
    platform: args.ref.platform,
  };
  const resourceKey = providerLedgerResourceKey(args.intent, args.ref, args.fingerprintInput);
  const execute = (row: OperationLedgerRow) => executeProviderWrite(base, row, args.write);
  return runPrLedgerMutation<T>({
    userId: base.userId,
    orgId: base.orgId,
    intent: base.intent,
    operationKey: args.operationKey,
    resourceKey,
    execute,
    reconcile: args.reconcileAmbiguous ? row => failProviderRowAmbiguous(base, row) : execute,
    parseCanonical: raw => ({ ...((raw as Record<string, unknown> | null) ?? {}) }) as T,
  });
}

/**
 * The merge reconcile: read the authoritative PR/MR state (via the caller's
 * owner-bound reader — the same authorization the write path uses) before any
 * effect.
 * - merged → settle completed and replay;
 * - closed/declined, or the head moved → the fenced merge never committed →
 *   settle failed (`confirmed_absent`) and surface a conflict carrying the
 *   exact reason;
 * - open with the expected head intact → re-execute the merge under the row;
 * - the authoritative read failed → stay reconcile-pending, surface ambiguous.
 */
async function reconcileMergeProviderRow<T extends Record<string, unknown>>(
  base: ProviderLedgerBase,
  row: OperationLedgerRow,
  args: {
    expectedHeadSha: string;
    /** Authoritative PR/MR state and head read through the caller's owner-bound ref. */
    readSummary: () => Promise<Pick<ProviderPrSummary, 'state' | 'headSha'>>;
    execute: () => Promise<T>;
  }
): Promise<T | ReplayedResult<T>> {
  let state:
    | { kind: 'merged' }
    | { kind: 'closed' }
    | { kind: 'lineage_intact' }
    | { kind: 'stale_head' }
    | { kind: 'unresolved' } = { kind: 'unresolved' };
  try {
    const summary = await args.readSummary();
    if (summary.state === 'merged') state = { kind: 'merged' };
    else if (summary.state === 'closed') state = { kind: 'closed' };
    else
      state =
        summary.headSha === args.expectedHeadSha
          ? { kind: 'lineage_intact' }
          : { kind: 'stale_head' };
  } catch {
    // A failed authoritative read — including a provider NOT_FOUND (PR
    // missing, access revoked, or a transient failure) — leaves the state
    // `unresolved`. Only explicit provider state settles the row absent.
  }

  switch (state.kind) {
    case 'merged': {
      const canonical = { done: true, replayed: true };
      await settleCompletedPrLedgerRow({
        row,
        intent: base.intent,
        distinctId: base.distinctId,
        startedAt: base.startedAt,
        canonicalResult: canonical,
        providerRef: null,
        reconcileResult: 'confirmed_completed',
        redactionSecrets: base.redactionSecrets,
      });
      return { ...canonical, replayed: true } as unknown as ReplayedResult<T>;
    }
    case 'closed':
    case 'stale_head':
      await settleFailedPrLedgerRow({
        row,
        intent: base.intent,
        distinctId: base.distinctId,
        startedAt: base.startedAt,
        outcomeCode: state.kind === 'closed' ? 'already_closed' : 'head_moved',
        reconcileResult: 'confirmed_absent',
        redactionSecrets: base.redactionSecrets,
      });
      throw new TRPCError({
        code: 'CONFLICT',
        message:
          state.kind === 'stale_head'
            ? `The ${providerPrTerm(base.platform)} changed since it was loaded. Reload the ${providerPrTerm(base.platform)} and try again.`
            : `The ${providerPrTerm(base.platform)} was closed without merging.`,
      });
    case 'lineage_intact':
      return executeProviderWrite(base, row, args.execute);
    case 'unresolved':
      return failProviderRowAmbiguous(base, row);
  }
}

// ----- router ------------------------------------------------------------------

export const providerReviewRouter = createTRPCRouter({
  getPullRequest: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(GetPullRequestInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() =>
          gitlabRead.getMergeRequest(owner, input.projectPath, input.mrIid, input.instanceHint)
        );
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() =>
        bitbucketRead.getPullRequest(owner, input.workspace, input.repoSlug, input.prId)
      );
    }),

  listChecks: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListChecksInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() =>
          gitlabRead.listChecks(owner, input.projectPath, input.mrIid, input.instanceHint)
        );
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() =>
        bitbucketRead.listChecks(owner, input.workspace, input.repoSlug, input.prId)
      );
    }),

  listFiles: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListFilesInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() =>
          gitlabRead.listChangedFiles(
            owner,
            input.projectPath,
            input.mrIid,
            input.cursor,
            input.instanceHint
          )
        );
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() =>
        bitbucketRead.listChangedFiles(
          owner,
          input.workspace,
          input.repoSlug,
          input.prId,
          input.cursor
        )
      );
    }),

  getFileLines: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(GetFileLinesInput)
    .query(async ({ ctx, input }) => {
      if (input.endLine < input.startLine) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'endLine must be >= startLine',
        });
      }
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() =>
          gitlabRead.getFileLines(
            owner,
            input.projectPath,
            input.ref,
            input.path,
            input.startLine,
            input.endLine,
            input.instanceHint
          )
        );
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() =>
        bitbucketRead.getFileLines(
          owner,
          input.workspace,
          input.repoSlug,
          input.ref,
          input.path,
          input.startLine,
          input.endLine
        )
      );
    }),

  listDiscussions: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListDiscussionsInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() =>
          gitlabRead.listDiscussions(
            owner,
            input.projectPath,
            input.mrIid,
            input.cursor,
            input.instanceHint
          )
        );
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() =>
        bitbucketRead.listDiscussions(
          owner,
          input.workspace,
          input.repoSlug,
          input.prId,
          input.cursor
        )
      );
    }),

  /**
   * The authorized review inbox: open MRs/PRs requesting the caller's
   * review. Every item carries its provider ref, so the list can never
   * navigate into a different provider's repo. Read-only — no ledger.
   */
  listInbox: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(ListInboxInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() => gitlabRead.listInbox(owner, input.cursor, input.instanceHint));
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() => bitbucketRead.listInbox(owner, input.cursor));
    }),

  /**
   * The provider-correct capability list. GitLab answers with the MR list
   * (no `request_changes` event — the provider has none), Bitbucket with the
   * shared s1 constant (auto-merge and reactions carry their reason strings).
   */
  getCapabilities: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(GetCapabilitiesInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        await gitlabOwner(ctx, input);
        return GITLAB_MR_REVIEW_CAPABILITIES;
      }
      await bitbucketOwner(ctx, input);
      return BITBUCKET_PR_REVIEW_CAPABILITIES;
    }),

  getMergeState: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsRead })
    .input(GetMergeStateInput)
    .query(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return providerCall(() =>
          gitlabRead.getMergeState(owner, input.projectPath, input.mrIid, input.instanceHint)
        );
      }
      const owner = await bitbucketOwner(ctx, input);
      return providerCall(() =>
        bitbucketRead.getMergeRestrictions(owner, input.workspace, input.repoSlug, input.prId)
      );
    }),

  /** Post a comment. With an `anchor` it becomes a real inline discussion. */
  addComment: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(AddCommentInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      const anchorFields = {
        path: input.anchor?.path,
        line: input.anchor?.line,
        side: input.anchor?.side,
        startLine: input.anchor?.startLine,
      };
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return runProviderMutation({
          ctx,
          orgId: organizationIdForOwner(owner),
          ref: providerRef(input),
          intent: 'create_review_comment',
          fingerprintInput: providerFingerprintInput(providerRef(input), {
            body: input.body,
            ...anchorFields,
          }),
          operationKey: input.operationKey,
          write: () =>
            gitlabAddComment({
              owner,
              projectPath: input.projectPath,
              mrIid: input.mrIid,
              instanceHint: input.instanceHint,
              body: input.body,
              ...(input.anchor ? { anchor: input.anchor } : {}),
            }),
          reconcileAmbiguous: true,
        });
      }
      const owner = await bitbucketOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'create_review_comment',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          body: input.body,
          ...anchorFields,
        }),
        operationKey: input.operationKey,
        write: () =>
          bitbucketAddComment({
            owner,
            workspace: input.workspace,
            repoSlug: input.repoSlug,
            prId: input.prId,
            body: input.body,
            ...(input.anchor ? { anchor: input.anchor } : {}),
          }),
        reconcileAmbiguous: true,
      });
    }),

  /** Reply inside an existing thread (GitLab discussion / Bitbucket comment). */
  replyToComment: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ReplyToCommentInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return runProviderMutation({
          ctx,
          orgId: organizationIdForOwner(owner),
          ref: providerRef(input),
          intent: 'reply_comment',
          fingerprintInput: providerFingerprintInput(providerRef(input), {
            commentId: input.discussionId,
            body: input.body,
          }),
          operationKey: input.operationKey,
          write: () =>
            gitlabReplyToComment({
              owner,
              projectPath: input.projectPath,
              mrIid: input.mrIid,
              instanceHint: input.instanceHint,
              discussionId: input.discussionId,
              body: input.body,
            }),
          reconcileAmbiguous: true,
        });
      }
      const owner = await bitbucketOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'reply_comment',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          commentId: input.commentId,
          body: input.body,
        }),
        operationKey: input.operationKey,
        write: () =>
          bitbucketReplyToComment({
            owner,
            workspace: input.workspace,
            repoSlug: input.repoSlug,
            prId: input.prId,
            commentId: input.commentId,
            body: input.body,
          }),
        reconcileAmbiguous: true,
      });
    }),

  /**
   * Submit a review. GitLab has no request-changes event: the write layer
   * refuses it with the exact reason (BAD_REQUEST), never a silent fallback.
   * An optional `comments` batch lands as real inline discussions before the
   * review state/summary note.
   */
  submitReview: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(SubmitReviewInput)
    .mutation(async ({ ctx, input }) => {
      await assertTermsAccepted(ctx.user.id);
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return runProviderMutation({
          ctx,
          orgId: organizationIdForOwner(owner),
          ref: providerRef(input),
          intent: 'submit_review',
          fingerprintInput: providerFingerprintInput(providerRef(input), {
            event: input.event,
            body: input.body,
            comments: input.comments,
            ...(input.expectedHeadSha ? { expectedHeadSha: input.expectedHeadSha } : {}),
          }),
          operationKey: input.operationKey,
          write: () =>
            gitlabSubmitReview({
              owner,
              projectPath: input.projectPath,
              mrIid: input.mrIid,
              instanceHint: input.instanceHint,
              event: input.event,
              body: input.body,
              ...(input.comments ? { comments: input.comments } : {}),
              ...(input.expectedHeadSha ? { expectedHeadSha: input.expectedHeadSha } : {}),
            }),
          reconcileAmbiguous: true,
        });
      }
      const owner = await bitbucketOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'submit_review',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          event: input.event,
          body: input.body,
          comments: input.comments,
        }),
        operationKey: input.operationKey,
        write: () =>
          bitbucketSubmitReview({
            owner,
            workspace: input.workspace,
            repoSlug: input.repoSlug,
            prId: input.prId,
            event: input.event,
            body: input.body,
            ...(input.comments ? { comments: input.comments } : {}),
          }),
        reconcileAmbiguous: true,
      });
    }),

  resolveThread: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ResolveThreadInput)
    .mutation(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return runProviderMutation({
          ctx,
          orgId: organizationIdForOwner(owner),
          ref: providerRef(input),
          intent: 'resolve_thread',
          fingerprintInput: providerFingerprintInput(providerRef(input), {
            threadId: input.discussionId,
          }),
          operationKey: input.operationKey,
          write: () =>
            gitlabResolveThread({
              owner,
              projectPath: input.projectPath,
              mrIid: input.mrIid,
              instanceHint: input.instanceHint,
              discussionId: input.discussionId,
            }),
          // Resolving is idempotent at the provider layer (already-resolved
          // reports `replayed`), so a same-key retry may re-execute safely.
          reconcileAmbiguous: false,
        });
      }
      const owner = await bitbucketOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'resolve_thread',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          threadId: input.threadId,
        }),
        operationKey: input.operationKey,
        write: () =>
          bitbucketResolveThread({
            owner,
            workspace: input.workspace,
            repoSlug: input.repoSlug,
            prId: input.prId,
            threadId: input.threadId,
          }),
        reconcileAmbiguous: false,
      });
    }),

  unresolveThread: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsWrite })
    .input(ResolveThreadInput)
    .mutation(async ({ ctx, input }) => {
      if (input.platform === 'gitlab') {
        const owner = await gitlabOwner(ctx, input);
        return runProviderMutation({
          ctx,
          orgId: organizationIdForOwner(owner),
          ref: providerRef(input),
          intent: 'unresolve_thread',
          fingerprintInput: providerFingerprintInput(providerRef(input), {
            threadId: input.discussionId,
          }),
          operationKey: input.operationKey,
          write: () =>
            gitlabUnresolveThread({
              owner,
              projectPath: input.projectPath,
              mrIid: input.mrIid,
              instanceHint: input.instanceHint,
              discussionId: input.discussionId,
            }),
          reconcileAmbiguous: false,
        });
      }
      const owner = await bitbucketOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'unresolve_thread',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          threadId: input.threadId,
        }),
        operationKey: input.operationKey,
        write: () =>
          bitbucketUnresolveThread({
            owner,
            workspace: input.workspace,
            repoSlug: input.repoSlug,
            prId: input.prId,
            threadId: input.threadId,
          }),
        reconcileAmbiguous: false,
      });
    }),

  /**
   * Merge a PR/MR. `expectedHeadSha` is the optimistic-concurrency fence: the
   * write layer re-fetches the authoritative head and refuses a moved head
   * with the exact stale-head reason BEFORE any merge call. GitLab sends it as
   * the merge call's `sha`, so the merge itself is conditional; Bitbucket
   * Cloud's merge endpoint accepts no revision, so there the fence is a
   * preflight and Bitbucket's own ref re-validation (409 → stale_head) is the
   * merge-time check.
   */
  mergePullRequest: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsMerge })
    .input(MergePullRequestInput)
    .mutation(async ({ ctx, input }) => {
      const ref = providerRef(input);
      const mergeFields = {
        expectedHeadSha: input.expectedHeadSha,
        deleteBranch: input.deleteBranch,
        commitMessage: input.commitMessage,
        commitTitle: input.platform === 'gitlab' ? input.commitTitle : undefined,
        squash: input.platform === 'gitlab' ? input.squash : undefined,
      };
      const fingerprintInput =
        input.platform === 'gitlab'
          ? providerFingerprintInput(providerRef(input), {
              method: input.squash ? 'squash' : 'merge',
              commitTitle: input.commitTitle,
              commitMessage: input.commitMessage,
              deleteBranch: input.deleteBranch,
              expectedHeadSha: input.expectedHeadSha,
            })
          : providerFingerprintInput(providerRef(input), {
              method: 'merge',
              commitMessage: input.commitMessage,
              deleteBranch: input.deleteBranch,
              expectedHeadSha: input.expectedHeadSha,
            });

      const mergeTarget =
        input.platform === 'gitlab'
          ? await (async () => {
              const owner = await gitlabOwner(ctx, input);
              return {
                orgId: organizationIdForOwner(owner),
                write: () =>
                  gitlabMerge({
                    owner,
                    projectPath: input.projectPath,
                    mrIid: input.mrIid,
                    instanceHint: input.instanceHint,
                    expectedHeadSha: mergeFields.expectedHeadSha,
                    squash: mergeFields.squash,
                    shouldRemoveSourceBranch: mergeFields.deleteBranch,
                    commitTitle: mergeFields.commitTitle,
                    commitMessage: mergeFields.commitMessage,
                  }),
                // The authoritative read runs through the SAME owner-bound
                // authorization as the write — a client hint can never steer
                // the reconcile to another instance or project.
                readSummary: () =>
                  gitlabRead.getMergeRequestStateAndHead(
                    owner,
                    input.projectPath,
                    input.mrIid,
                    input.instanceHint
                  ),
              };
            })()
          : await (async () => {
              const owner = await bitbucketOwner(ctx, input);
              return {
                orgId: organizationIdForOwner(owner),
                write: () =>
                  bitbucketMerge({
                    owner,
                    workspace: input.workspace,
                    repoSlug: input.repoSlug,
                    prId: input.prId,
                    expectedHeadSha: mergeFields.expectedHeadSha,
                    closeSourceBranch: mergeFields.deleteBranch,
                    commitMessage: mergeFields.commitMessage,
                  }),
                // Owner-bound authoritative read — same identity as the write.
                readSummary: () =>
                  bitbucketRead.getPullRequestStateAndHead(
                    owner,
                    input.workspace,
                    input.repoSlug,
                    input.prId
                  ),
              };
            })();
      const { orgId, write, readSummary } = mergeTarget;
      const base: ProviderLedgerBase = {
        userId: ctx.user.id,
        orgId,
        distinctId: ctx.user.id,
        redactionSecrets: ctx.user.google_user_email ? [ctx.user.google_user_email] : [],
        intent: 'merge',
        startedAt: Date.now(),
        platform: input.platform,
      };
      if (input.operationKey === undefined) {
        return providerCall(write);
      }
      const execute = (row: OperationLedgerRow) => executeProviderWrite(base, row, write);
      return runPrLedgerMutation({
        userId: base.userId,
        orgId: base.orgId,
        intent: base.intent,
        operationKey: input.operationKey,
        resourceKey: providerLedgerResourceKey('merge', ref, fingerprintInput),
        execute,
        reconcile: row =>
          reconcileMergeProviderRow(base, row, {
            expectedHeadSha: input.expectedHeadSha,
            readSummary,
            execute: write,
          }),
        parseCanonical: raw => ProviderMutationResultSchema.parse(raw),
      });
    }),

  /**
   * Enable auto-merge. GitLab: merge-when-pipeline-succeeds, fenced on the
   * REQUIRED `expectedHeadSha` the write layer sends as `sha`. Bitbucket Cloud
   * exposes no auto-merge API: the procedure returns the capability reason
   * (no effect, no ledger row) so the UI shows why instead of failing.
   */
  enableAutoMerge: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsMerge })
    .input(EnableAutoMergeInput)
    .mutation(async ({ ctx, input }) => {
      if (input.platform === 'bitbucket') {
        await bitbucketOwner(ctx, input);
        return {
          supported: false as const,
          reason: BITBUCKET_AUTO_MERGE_UNSUPPORTED_REASON,
          done: false,
          replayed: false,
        };
      }
      const owner = await gitlabOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'enable_auto_merge',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          expectedHeadSha: input.expectedHeadSha,
        }),
        operationKey: input.operationKey,
        write: async () => {
          const result = await gitlabEnableAutoMerge({
            owner,
            projectPath: input.projectPath,
            mrIid: input.mrIid,
            instanceHint: input.instanceHint,
            expectedHeadSha: input.expectedHeadSha,
          });
          return { supported: true as const, reason: '', ...result };
        },
        reconcileAmbiguous: false,
      });
    }),

  /** Disable auto-merge. Bitbucket returns the capability reason — see enableAutoMerge. */
  disableAutoMerge: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.pullRequestsMerge })
    .input(DisableAutoMergeInput)
    .mutation(async ({ ctx, input }) => {
      if (input.platform === 'bitbucket') {
        await bitbucketOwner(ctx, input);
        return {
          supported: false as const,
          reason: BITBUCKET_AUTO_MERGE_UNSUPPORTED_REASON,
          done: false,
          replayed: false,
        };
      }
      const owner = await gitlabOwner(ctx, input);
      return runProviderMutation({
        ctx,
        orgId: organizationIdForOwner(owner),
        ref: providerRef(input),
        intent: 'disable_auto_merge',
        fingerprintInput: providerFingerprintInput(providerRef(input), {
          expectedHeadSha: input.expectedHeadSha,
        }),
        operationKey: input.operationKey,
        write: async () => {
          const result = await gitlabDisableAutoMerge({
            owner,
            projectPath: input.projectPath,
            mrIid: input.mrIid,
            instanceHint: input.instanceHint,
            expectedHeadSha: input.expectedHeadSha,
          });
          return { supported: true as const, reason: '', ...result };
        },
        reconcileAmbiguous: false,
      });
    }),
});
