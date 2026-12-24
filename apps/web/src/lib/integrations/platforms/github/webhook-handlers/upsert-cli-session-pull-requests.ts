import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  github_branch_pull_requests,
} from '@kilocode/db/schema';
import type { PullRequestState } from '@kilocode/app-shared/cloud-agent';
import { GITHUB_ACTION } from '@/lib/integrations/core/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  parsePullRequestUrl,
  parseRepoReference,
  pullRequestUrlMatchesRepo,
} from '@/lib/integrations/platforms/github/pr-link-identity';
import type { PullRequestPayload } from '@/lib/integrations/platforms/github/webhook-schemas';
import {
  createEmptyPrObservations,
  prMergeabilitySchema,
  withPrObservationSummary,
} from '@/lib/integrations/platforms/github/pr-observations';
import {
  attachStackObservedAt,
  buildStackCacheConflictSet,
  normalizeStackMetadata,
  normalizeStackObservedAt,
} from '@/lib/integrations/platforms/github/pr-stack-cache';
import {
  tenantSessionPredicate,
  tenantWorktreePredicate,
  type WebhookInstallationOwner,
} from './tenant-predicates';

/**
 * Result of the per-session verified gate check.
 * - `no_session`: no session verifiably links this PR — nothing is written.
 * - `session`: at least one session verifiably links this PR and was marked
 *   verified.
 */
export type SessionGateResult = { kind: 'no_session' } | { kind: 'session' };

/**
 * The evidence a pull request webhook carries about the PR it names. `gitUrl`
 * is the canonical `https://host/owner/repo` of the (same) base and head repo.
 */
export type PullRequestSessionEvidence = {
  gitUrl: string;
  prNumber: number;
  headRef: string | null;
  headSha: string | null;
};

export const PULL_REQUEST_UPSERT_ACTIONS: ReadonlySet<string> = new Set([
  GITHUB_ACTION.OPENED,
  GITHUB_ACTION.REOPENED,
  GITHUB_ACTION.EDITED,
  GITHUB_ACTION.SYNCHRONIZE,
  GITHUB_ACTION.CLOSED,
  GITHUB_ACTION.READY_FOR_REVIEW,
  GITHUB_ACTION.CONVERTED_TO_DRAFT,
  GITHUB_ACTION.STACKED,
]);

// Actions that can change the review decision (push auto-dismisses reviews,
// reopen reactivates the PR). Closed/edited have no review-decision impact.
const REVIEW_DECISION_PENDING_ACTIONS: ReadonlySet<string> = new Set([
  GITHUB_ACTION.OPENED,
  GITHUB_ACTION.REOPENED,
  GITHUB_ACTION.SYNCHRONIZE,
]);

function derivePrState(pr: PullRequestPayload['pull_request'], action: string): PullRequestState {
  if (action === GITHUB_ACTION.CLOSED) {
    return pr.merged === true ? 'merged' : 'closed';
  }
  if (pr.state === 'closed') return 'closed';
  return pr.draft === true ? 'draft' : 'open';
}

/**
 * Stack membership from a pull request webhook. The `stacked` action carries
 * it at the payload top level; other lifecycle events put it on
 * `pull_request`. An absent or null stack means the PR is not in a stack, so
 * the cache columns are cleared rather than left stale. The observation time
 * is GitHub's `pull_request.updated_at`, which orders out-of-order deliveries.
 */
function webhookStack(payload: PullRequestPayload): {
  stack: ReturnType<typeof normalizeStackMetadata>;
  observedAt: string | null;
} {
  const stack = payload.stack ?? payload.pull_request.stack ?? null;
  return {
    stack: normalizeStackMetadata(stack, payload.pull_request.number),
    observedAt: normalizeStackObservedAt(payload.pull_request.updated_at),
  };
}

/**
 * Per-session verified gate: mark every `cli_sessions_v2` row in the tenant
 * that verifiably links this pull request as verified, and report whether any
 * matched.
 *
 * A session verifiably links the PR only when it stored a link to the same PR
 * number on the same repository — its `git_url` and the stored `pr_url` itself
 * both name the webhook's repository and PR number — and the evidence the
 * session itself reported agrees with the payload:
 *
 *   - the stored `pr_head_sha` equals the payload head SHA, or
 *   - the session stored no head SHA (older CLI) and its `pr_head_ref` equals
 *     the payload head ref, or
 *   - the session stored neither head field (pre-headRef CLI) and its
 *     `git_branch` equals the payload head ref.
 *
 * Alongside that, the branch evidence the session reported must name the
 * payload head ref: its `pr_head_ref` when it stored one, otherwise its
 * `git_branch`. A stored branch that names another branch is expected when the
 * session pushed its PR from a branch other than the one it recorded, so it
 * does not block a matching stored `pr_head_ref`; a stored `pr_head_ref` that
 * names another branch still blocks the match. This is the same rule as
 * `verifySessionPullRequestLink`, so a link the webhook verifies is never
 * revoked by the next refresh.
 *
 * A branch name (with repo and tenant) is never on its own enough: a PR opened
 * by someone else on a reused branch name does not carry this session's PR
 * number and does not match.
 *
 * Verification is platform-agnostic. Every surface that shows a session (web
 * session list/detail, mobile Agents list, extension side panel, the CLI) must
 * be able to have the session's own reported PR verified, so
 * `created_on_platform` is not part of the gate. A cloud-agent-only gate left
 * `cli`/`vscode`/`agent-manager` sessions unverifiable, and because the only
 * manual recovery (the hover-card refresh) requires an already-verified link,
 * those sessions could never display their own PR.
 */
export async function markSessionsVerifyingPullRequest(
  evidence: PullRequestSessionEvidence,
  owner: WebhookInstallationOwner
): Promise<SessionGateResult> {
  const payloadHeadSha = evidence.headSha ? evidence.headSha.trim().toLowerCase() : null;
  const payloadHeadRef = evidence.headRef;

  // `(stored head SHA = payload head SHA) OR (stored head SHA absent AND
  // stored head ref = payload head ref) OR (both head fields absent AND the
  // session branch = payload head ref)`. The last disjunct is the fallback for
  // a legacy CLI that reported a link before the head fields existed: it still
  // requires the session's own PR number and repo to match above, and its
  // branch to be the ref the webhook names, so branch alone is never enough.
  const headEvidence = or(
    payloadHeadSha ? sql`lower(${cli_sessions_v2.pr_head_sha}) = ${payloadHeadSha}` : sql`false`,
    payloadHeadRef !== null
      ? and(isNull(cli_sessions_v2.pr_head_sha), eq(cli_sessions_v2.pr_head_ref, payloadHeadRef))
      : sql`false`,
    payloadHeadRef !== null
      ? and(
          isNull(cli_sessions_v2.pr_head_sha),
          isNull(cli_sessions_v2.pr_head_ref),
          eq(cli_sessions_v2.git_branch, payloadHeadRef)
        )
      : sql`false`
  );

  // The ref evidence is the branch the session reported pushing
  // (`pr_head_ref`), or — for a link that carries no head ref — the session's
  // stored `git_branch`. That ref must name the payload head ref, as
  // `verifySessionPullRequestLink` requires on refresh. A stored branch that
  // differs is expected when the session pushed its PR from another branch;
  // a stored head ref that differs still rejects the session.
  const matchingHeadRef =
    payloadHeadRef !== null
      ? eq(
          sql`coalesce(nullif(${cli_sessions_v2.pr_head_ref}, ''), nullif(${cli_sessions_v2.git_branch}, ''))`,
          payloadHeadRef
        )
      : sql`false`;

  const candidatePredicate = and(
    eq(cli_sessions_v2.git_url, evidence.gitUrl),
    eq(cli_sessions_v2.pr_number, evidence.prNumber),
    isNotNull(cli_sessions_v2.pr_url),
    tenantSessionPredicate(owner),
    headEvidence,
    matchingHeadRef
  );

  // The stored link itself must name this PR: a `pr_url` on another repository
  // (or another PR number) is no evidence even when the session's repo, PR
  // number, and head fields agree with the payload.
  const candidates = await db
    .select({ session_id: cli_sessions_v2.session_id, pr_url: cli_sessions_v2.pr_url })
    .from(cli_sessions_v2)
    .where(candidatePredicate);
  const linking = candidates.flatMap(candidate =>
    candidate.pr_url !== null &&
    parsePullRequestUrl(candidate.pr_url)?.number === evidence.prNumber &&
    pullRequestUrlMatchesRepo(candidate.pr_url, evidence.gitUrl)
      ? [
          and(
            eq(cli_sessions_v2.session_id, candidate.session_id),
            eq(cli_sessions_v2.pr_url, candidate.pr_url)
          ),
        ]
      : []
  );
  if (linking.length === 0) return { kind: 'no_session' };

  // Re-apply the gate and pin each checked `pr_url` so a link changed after the
  // read is never marked verified. Only rows that are not verified yet are
  // written: re-stamping an already verified link on every push or merge bumps
  // `updated_at` and moves the workspace in the sidebar even though no real
  // activity happened. A link change resets the column to null, so a newly
  // reported link is still marked on its first delivery.
  await db
    .update(cli_sessions_v2)
    .set({ pr_link_verified_at: sql`now()` })
    .where(and(candidatePredicate, isNull(cli_sessions_v2.pr_link_verified_at), or(...linking)));
  // A candidate that was already verified still counts as a verified session:
  // the cache upsert must run for its updates, and callers only need to know
  // whether any session verifiably links this PR.
  return { kind: 'session' };
}

/**
 * Whether a live Cloud Agent workspace in the tenant has this repository and
 * branch checked out. Such a workspace's pull request is any PR on that branch:
 * every chat in it shares one checkout, so the branch identifies the workspace's
 * work without any chat reporting the PR.
 */
export async function hasCloudAgentWorkspaceOnBranch(
  branch: { gitUrl: string; headRef: string },
  owner: WebhookInstallationOwner
): Promise<boolean> {
  const [row] = await db
    .select({ worktree_id: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.git_url, branch.gitUrl),
        eq(cloud_agent_worktrees.git_branch, branch.headRef),
        isNull(cloud_agent_worktrees.deletion_started_at),
        tenantWorktreePredicate(owner)
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Resolve the canonical repository URL when a PR's base and head repositories
 * are the same repository. Cross-repo/fork PRs, missing head clone URLs, and
 * unparseable references return null.
 */
export function resolveSameRepoPullRequest(
  repositoryFullName: string | null | undefined,
  headRepoCloneUrl: string | null | undefined
): { gitUrl: string } | null {
  if (!headRepoCloneUrl) return null;
  const baseRepoRef = parseRepoReference(repositoryFullName);
  const headRepoRef = parseRepoReference(headRepoCloneUrl);
  if (!baseRepoRef || !headRepoRef || baseRepoRef.key !== headRepoRef.key) return null;
  return { gitUrl: baseRepoRef.url };
}

/**
 * Shared cache eligibility gate for pull request webhooks: true only when a
 * session verifiably links the PR or a live Cloud Agent workspace has the
 * branch checked out in the tenant.
 */
export async function isPullRequestEligibleForCache(
  evidence: PullRequestSessionEvidence,
  owner: WebhookInstallationOwner
): Promise<boolean> {
  const gateResult = await markSessionsVerifyingPullRequest(evidence, owner);
  if (gateResult.kind === 'session') return true;
  if (evidence.headRef === null) return false;
  return hasCloudAgentWorkspaceOnBranch(
    { gitUrl: evidence.gitUrl, headRef: evidence.headRef },
    owner
  );
}

/**
 * Side-effect: when a pull_request webhook arrives for one of the tracked
 * actions, a session that verifiably links the PR is marked verified and the
 * `github_branch_pull_requests` state/review cache row is upserted keyed on PR
 * identity `(normalized git_url, PR number, tenant)`.
 *
 * The row is written when a session verifiably links the PR, or when a Cloud
 * Agent workspace in the tenant has the PR's repository and branch checked out
 * (see `hasCloudAgentWorkspaceOnBranch`). Outside Cloud Agent workspaces a
 * branch name is not identity — a reused branch name opened by someone else
 * must never populate or overwrite the row.
 *
 * The review decision is NOT fetched here. Instead `review_decision_pending` is
 * flipped to `true` for actions that can affect it (opened, reopened,
 * synchronize). The background batch in `batch-review-decisions.ts` picks it up
 * on the next user-facing read.
 *
 * Returns 1 when a row was written and 0 otherwise (no session verifiably
 * links the PR, unrelated action, missing fields, fork/other-repo PR, or db
 * error).
 */
export async function upsertCliSessionPullRequestsFromWebhook(
  payload: PullRequestPayload,
  owner: WebhookInstallationOwner
): Promise<number> {
  const { action, pull_request, repository } = payload;

  if (!PULL_REQUEST_UPSERT_ACTIONS.has(action)) return 0;

  const branch = pull_request.head.ref;
  if (!branch) return 0;

  const headRepo = pull_request.head.repo;
  if (!headRepo?.clone_url) {
    // Cross-fork PR with a null head.repo — skip.
    return 0;
  }

  // Only a PR whose base and head repositories are the same repository can be
  // a session's own PR. A fork or another repo that happens to share the
  // branch name is never a match.
  const sameRepo = resolveSameRepoPullRequest(repository.full_name, headRepo.clone_url);
  if (!sameRepo) {
    logExceptInTest('pull_request upsert: base and head repos differ, skipping', {
      action,
      pr_number: pull_request.number,
      base_repo: repository.full_name,
      head_repo: headRepo.full_name,
      owner_kind: owner.kind,
    });
    return 0;
  }

  const prUrl = pull_request.html_url;
  if (!prUrl) return 0;

  const gitUrl = sameRepo.gitUrl;

  try {
    const eligible = await isPullRequestEligibleForCache(
      {
        gitUrl,
        prNumber: pull_request.number,
        headRef: branch,
        headSha: pull_request.head.sha ?? null,
      },
      owner
    );
    if (!eligible) {
      logExceptInTest('pull_request upsert: no session or workspace links this PR, skipping', {
        action,
        pr_number: pull_request.number,
        repo: repository.full_name,
        branch,
        owner_kind: owner.kind,
      });
      return 0;
    }

    const state = derivePrState(pull_request, action);
    const mergeability = prMergeabilitySchema.safeParse({
      headSha: pull_request.head.sha,
      baseSha: pull_request.base.sha,
      baseRef: pull_request.base.ref,
      mergeable: pull_request.mergeable ?? null,
      state: pull_request.mergeable_state ?? null,
      observedAt: new Date().toISOString(),
    });
    const closedAt =
      action === GITHUB_ACTION.CLOSED ? (pull_request.closed_at ?? undefined) : undefined;
    const observations = withPrObservationSummary({
      ...createEmptyPrObservations(),
      ...(mergeability.success ? { mergeability: mergeability.data } : {}),
      ...(closedAt ? { closedAt } : {}),
    });
    const emptyObservations = withPrObservationSummary(createEmptyPrObservations());
    const mergeabilitySet = mergeability.success
      ? sql`jsonb_set(
          coalesce(${github_branch_pull_requests.pr_observations}, ${JSON.stringify(emptyObservations)}::jsonb),
          '{mergeability}', ${JSON.stringify(mergeability.data)}::jsonb
        )`
      : sql`${github_branch_pull_requests.pr_observations} - 'mergeability'`;
    const observationsSet = closedAt
      ? sql`jsonb_set(${mergeabilitySet}, '{closedAt}', ${JSON.stringify(closedAt)}::jsonb)`
      : mergeabilitySet;

    // Defense-in-depth against out-of-order webhook deliveries.
    //
    // `closed` must not be permanently sticky: if the `reopened` webhook that
    // should have flipped it back to open is missed or deduplicated, a later
    // `synchronize` delivery carrying a new head sha (i.e. new commits were
    // actually pushed, which can only happen on a PR that is really open) is
    // used to self-heal pr_state instead of trusting only the `reopened`
    // action name. A `synchronize` redelivery with the *same* head sha is
    // treated as a stale/duplicate event and does not heal the state.
    const closedStaysStickyUnlessNewCommit =
      action === GITHUB_ACTION.SYNCHRONIZE
        ? sql`AND ${github_branch_pull_requests.pr_head_sha} = excluded.pr_head_sha`
        : sql``;

    // GitHub never reopens a merged pull request, so a `reopened` delivery for
    // one is stale. A closed one reopens unless it was closed after this event.
    // Both times are GitHub's, so slow delivery and clock skew change nothing.
    const reopenedAt = pull_request.updated_at;
    const staleReopen =
      reopenedAt === undefined
        ? sql`false`
        : sql`coalesce((${github_branch_pull_requests.pr_observations}->>'closedAt')::timestamptz > ${reopenedAt}::timestamptz, false)`;

    const prStateSet =
      action === GITHUB_ACTION.REOPENED
        ? sql`CASE
            WHEN ${github_branch_pull_requests.pr_state} = 'merged'
              OR (${github_branch_pull_requests.pr_state} = 'closed' AND ${staleReopen})
            THEN ${github_branch_pull_requests.pr_state}
            ELSE excluded.pr_state
          END`
        : sql`CASE
            WHEN ${github_branch_pull_requests.pr_number} = excluded.pr_number
              AND ${github_branch_pull_requests.pr_state} = 'merged'
              AND excluded.pr_state IN ('open', 'closed', 'draft')
            THEN ${github_branch_pull_requests.pr_state}
            WHEN ${github_branch_pull_requests.pr_number} = excluded.pr_number
              AND ${github_branch_pull_requests.pr_state} = 'closed'
              AND excluded.pr_state IN ('open', 'draft')
              ${closedStaysStickyUnlessNewCommit}
            THEN ${github_branch_pull_requests.pr_state}
            ELSE excluded.pr_state
          END`;

    // Flip review_decision_pending only for actions that can affect the
    // review decision. For closed/edited, preserve the existing flag value.
    // Flagging also releases a running batch's claim, whose read can predate
    // this event.
    const reviewDecisionSet = REVIEW_DECISION_PENDING_ACTIONS.has(action)
      ? { review_decision_pending: true, review_decision_fetching_at: null }
      : {};

    const ownerValues =
      owner.kind === 'organization'
        ? { owned_by_organization_id: owner.organizationId, owned_by_user_id: null }
        : { owned_by_organization_id: null, owned_by_user_id: owner.userId };

    const { stack, observedAt: stackObservedAt } = webhookStack(payload);
    const stackConflictSet = buildStackCacheConflictSet({
      stack,
      observedAt: stackObservedAt,
      incoming: {
        number: sql`excluded.stack_number`,
        position: sql`excluded.stack_position`,
        size: sql`excluded.stack_size`,
        baseRef: sql`excluded.pr_base_ref`,
        observations: observationsSet,
      },
    });

    // Identity is the PR, never the branch: the partial unique indexes are
    // keyed on `(git_url, pr_number, owner)`.
    const conflictTarget =
      owner.kind === 'organization'
        ? [
            github_branch_pull_requests.git_url,
            github_branch_pull_requests.pr_number,
            github_branch_pull_requests.owned_by_organization_id,
          ]
        : [
            github_branch_pull_requests.git_url,
            github_branch_pull_requests.pr_number,
            github_branch_pull_requests.owned_by_user_id,
          ];

    const conflictTargetWhere = sql`${github_branch_pull_requests.pr_number} IS NOT NULL`;

    await db
      .insert(github_branch_pull_requests)
      .values({
        git_url: gitUrl,
        git_branch: branch,
        ...ownerValues,
        pr_url: prUrl,
        pr_number: pull_request.number,
        pr_state: state,
        pr_title: pull_request.title,
        pr_head_sha: pull_request.head.sha,
        pr_observations: attachStackObservedAt(observations, stackObservedAt),
        pr_base_ref: pull_request.base.ref,
        stack_number: stack.number,
        stack_position: stack.position,
        stack_size: stack.size,
        pr_review_decision: null,
        review_decision_pending: true,
        review_decision_fetching_at: null,
      })
      .onConflictDoUpdate({
        target: conflictTarget,
        targetWhere: conflictTargetWhere,
        set: {
          git_branch: sql`excluded.git_branch`,
          pr_url: sql`excluded.pr_url`,
          pr_number: sql`excluded.pr_number`,
          pr_state: prStateSet,
          pr_title: sql`excluded.pr_title`,
          pr_head_sha: sql`excluded.pr_head_sha`,
          pr_observations: stackConflictSet.pr_observations,
          pr_base_ref: stackConflictSet.pr_base_ref,
          stack_number: stackConflictSet.stack_number,
          stack_position: stackConflictSet.stack_position,
          stack_size: stackConflictSet.stack_size,
          ...reviewDecisionSet,
          pr_last_synced_at: sql`now()`,
          updated_at: sql`now()`,
        },
      });

    logExceptInTest('pull_request upsert: cache row written', {
      action,
      pr_number: pull_request.number,
      repo: repository.full_name,
      branch,
      owner_kind: owner.kind,
    });

    return 1;
  } catch (error) {
    logExceptInTest('pull_request upsert: failed', {
      action,
      pr_number: pull_request.number,
      repo: repository.full_name,
      branch,
      error: error instanceof Error ? error.message : String(error),
    });
    captureException(error, {
      tags: { source: 'pull_request_webhook_upsert_cli_sessions' },
      extra: {
        action,
        pr_number: pull_request.number,
        repo: repository.full_name,
        branch,
      },
    });
    return 0;
  }
}
