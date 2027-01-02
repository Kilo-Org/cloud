import type { WorkerDb } from '@kilocode/db/client';
import {
  normalizePullRequestState,
  pullRequestSummaryStateSchema,
  workspaceReviewDecisionSchema,
} from '@kilocode/app-shared/cloud-agent';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import {
  normalizePrCacheReview,
  normalizePrCacheTimestamp,
  normalizePrHeadSha,
  summarizePrCacheObservations,
} from '@kilocode/worker-utils/pr-observations';
import {
  compactPrObservationsSql,
  displayablePullRequestCacheRowSql,
  isOpenOrDraftPullRequestSql,
  workspacePullRequestPriorityOrderSql,
  workspacePullRequestTenantSql,
} from '@kilocode/db';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getPgDb } from '../db/pg.js';
import type { Env } from '../types.js';

const count = z.number().int().nonnegative();

export const workspacePullRequestChecksSchema = z
  .object({
    total: count,
    passed: count,
    failed: count,
    pending: count,
    skipped: count,
    unknown: count,
    complete: z.boolean(),
    available: z.boolean(),
  })
  .strict();

export const workspacePullRequestSummarySchema = z
  .object({
    url: z.string().min(1).max(2048),
    number: z.number().int().positive(),
    state: pullRequestSummaryStateSchema,
    title: z.string().max(1024).nullable(),
    headSha: z
      .string()
      .regex(/^[a-f\d]{40}$/i)
      .nullable(),
    lastSyncedAt: z.string().min(1),
    review: z
      .object({
        decision: workspaceReviewDecisionSchema.nullable(),
        available: z.boolean(),
        pending: z.boolean(),
      })
      .strict(),
    checks: workspacePullRequestChecksSchema,
    conversations: z
      .object({
        unresolved: count.nullable(),
        complete: z.boolean(),
      })
      .strict(),
    mergeability: z
      .object({
        mergeable: z.boolean().nullable(),
        state: z.string().max(100).nullable(),
        complete: z.boolean(),
      })
      .strict(),
    partial: z.boolean(),
    unavailable: z.array(z.enum(['checks', 'statuses', 'reviews'])),
  })
  .strict();

export type WorkspacePullRequestSummary = z.infer<typeof workspacePullRequestSummarySchema>;

/** A workspace in one tenant; the same worktree ID can name workspaces in two tenants. */
export type WorkspacePullRequestTarget = {
  workspaceId: string;
  organizationId: string | null;
};

/** The summaries map key: a workspace's PR belongs to its tenant, never to its ID alone. */
export function workspacePullRequestKey(target: WorkspacePullRequestTarget): string {
  return `${target.organizationId ?? 'personal'}/${target.workspaceId}`;
}

export type WorkspacePullRequestCacheRow = {
  pr_url: string | null;
  pr_number: number | null;
  pr_state: string | null;
  pr_title: string | null;
  pr_head_sha: string | null;
  pr_observations: unknown;
  pr_last_synced_at: string | null;
  pr_review_decision: string | null;
  review_decision_pending: boolean | null;
};

function reviewSummary(
  row: WorkspacePullRequestCacheRow,
  review: ReturnType<typeof normalizePrCacheReview>
): WorkspacePullRequestSummary['review'] {
  if (review.pending) {
    return { decision: null, available: false, pending: true };
  }
  if (row.pr_review_decision === null) {
    return { decision: 'none', available: true, pending: false };
  }
  if (review.decision !== null) {
    return { decision: review.decision, available: true, pending: false };
  }
  return { decision: null, available: false, pending: false };
}

export function summarizeWorkspacePullRequest(
  row: WorkspacePullRequestCacheRow
): WorkspacePullRequestSummary | null {
  if (row.pr_url === null || row.pr_number === null || row.pr_last_synced_at === null) {
    return null;
  }

  const observation = summarizePrCacheObservations(row.pr_observations, row.pr_head_sha);
  const checks = observation?.checks ?? null;
  const checksComplete = checks?.complete === true;
  const conversationsComplete = observation?.threadsComplete === true;
  const mergeability = observation?.mergeability ?? null;
  const review = reviewSummary(row, normalizePrCacheReview(row));

  return {
    url: row.pr_url,
    number: row.pr_number,
    state: normalizePullRequestState(row.pr_state),
    title: row.pr_title,
    headSha: normalizePrHeadSha(row.pr_head_sha),
    lastSyncedAt: normalizePrCacheTimestamp(row.pr_last_synced_at),
    review,
    checks: {
      total: checks?.total ?? 0,
      passed: checks?.passed ?? 0,
      failed: checks?.failed ?? 0,
      pending: checks?.pending ?? 0,
      skipped: checks?.skipped ?? 0,
      unknown: checks?.unknown ?? 0,
      complete: checksComplete,
      available: checks !== null,
    },
    conversations: {
      unresolved: observation?.unresolvedThreads ?? null,
      complete: conversationsComplete,
    },
    mergeability: {
      mergeable: mergeability?.mergeable ?? null,
      state: mergeability?.state ?? null,
      complete: mergeability !== null,
    },
    partial:
      observation?.truncated === true ||
      (observation?.unavailable?.length ?? 0) > 0 ||
      !checksComplete ||
      !conversationsComplete ||
      mergeability === null ||
      !review.available,
    unavailable: observation?.unavailable ?? [],
  };
}

/**
 * Read the one PR that represents a Cloud Agent workspace.
 *
 * A workspace is the checkout: every root session in it shares the workspace's
 * repository and branch, so the PR is selected once per workspace rather than
 * per session. A candidate is either the PR cached for the workspace's branch
 * or a PR a root session verified. Unverified links are never candidates.
 *
 * This is a passive Postgres read. It never opens a sandbox or asks compute to
 * start, and it never calls GitHub. A workspace whose owner has no GitHub
 * integration therefore has no source for a cache row and returns no summary.
 * The only excluded state is a completed-deletion tombstone, matching the
 * catalog, so a workspace being deleted keeps its last known PR. Cached values
 * can be older than `lastSyncedAt`, which is the cache write time.
 */
export async function readWorkspacePullRequestSummaries(
  env: Pick<Env, 'HYPERDRIVE'>,
  params: { userId: string; workspaces: readonly WorkspacePullRequestTarget[] }
): Promise<Map<string, WorkspacePullRequestSummary>> {
  const summaries = new Map<string, WorkspacePullRequestSummary>();
  if (params.workspaces.length === 0) return summaries;

  const db: WorkerDb = getPgDb(env);
  const targets = new Map<string, WorkspacePullRequestTarget>();
  for (const target of params.workspaces) {
    targets.set(workspacePullRequestKey(target), target);
  }
  const requested = [...targets.values()];
  const statement = sql`
    WITH requested AS (
      SELECT DISTINCT workspace_id, organization_id
      FROM unnest(
        ${sql.param(requested.map(target => target.workspaceId))}::text[],
        ${sql.param(requested.map(target => target.organizationId))}::uuid[]
      ) AS target(workspace_id, organization_id)
    ),
    eligible AS (
      SELECT
        cloud_agent_worktrees.worktree_id AS workspace_id,
        cloud_agent_worktrees.organization_id,
        cloud_agent_worktrees.kilo_user_id,
        cloud_agent_worktrees.git_url,
        cloud_agent_worktrees.git_branch,
        jsonb_array_length(cloud_agent_worktrees.session_manifest) > 0 AS has_manifest
      FROM requested
      JOIN ${cloud_agent_worktrees}
        ON cloud_agent_worktrees.worktree_id = requested.workspace_id
       AND cloud_agent_worktrees.organization_id IS NOT DISTINCT FROM requested.organization_id
      WHERE cloud_agent_worktrees.kilo_user_id = ${params.userId}
        AND cloud_agent_worktrees.deletion_completed_at IS NULL
        AND ${activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.userId)}
        AND (
          jsonb_array_length(cloud_agent_worktrees.session_manifest) > 0
          OR EXISTS (
            SELECT 1
            FROM cli_sessions_v2 AS s
            WHERE s.cloud_agent_worktree_id = cloud_agent_worktrees.worktree_id
              AND s.kilo_user_id = ${params.userId}
              AND s.organization_id IS NOT DISTINCT FROM cloud_agent_worktrees.organization_id
              AND s.parent_session_id IS NULL
              AND s.session_id IS NOT NULL
              AND s.cloud_agent_session_id IS NOT NULL
          )
        )
    )
    SELECT
      eligible.workspace_id AS "workspaceId",
      eligible.organization_id AS "organizationId",
      CASE WHEN selection.choose_verified THEN verified_pr.pr_url ELSE branch_pr.pr_url END AS pr_url,
      CASE WHEN selection.choose_verified THEN verified_pr.pr_number ELSE branch_pr.pr_number END AS pr_number,
      CASE WHEN selection.choose_verified THEN verified_pr.pr_state ELSE branch_pr.pr_state END AS pr_state,
      CASE WHEN selection.choose_verified THEN verified_pr.pr_title ELSE branch_pr.pr_title END AS pr_title,
      CASE WHEN selection.choose_verified THEN verified_pr.pr_head_sha ELSE branch_pr.pr_head_sha END AS pr_head_sha,
      CASE WHEN selection.choose_verified THEN verified_pr.pr_observations ELSE branch_pr.pr_observations END AS pr_observations,
      (CASE WHEN selection.choose_verified THEN verified_pr.pr_last_synced_at ELSE branch_pr.pr_last_synced_at END)::text AS pr_last_synced_at,
      CASE WHEN selection.choose_verified THEN verified_pr.pr_review_decision ELSE branch_pr.pr_review_decision END AS pr_review_decision,
      CASE WHEN selection.choose_verified THEN verified_pr.review_decision_pending ELSE branch_pr.review_decision_pending END AS review_decision_pending
    FROM eligible
    LEFT JOIN LATERAL (
      SELECT
        g.pr_url,
        g.pr_number,
        g.pr_state,
        g.pr_title,
        g.pr_head_sha,
        ${compactPrObservationsSql(sql`g.pr_observations`)} AS pr_observations,
        g.pr_last_synced_at,
        g.pr_review_decision,
        g.review_decision_pending
      FROM github_branch_pull_requests AS g
      WHERE g.git_url = eligible.git_url
        AND g.git_branch = eligible.git_branch
        AND ${displayablePullRequestCacheRowSql({
          prNumber: sql`g.pr_number`,
          prUrl: sql`g.pr_url`,
          prLastSyncedAt: sql`g.pr_last_synced_at`,
        })}
        AND ${workspacePullRequestTenantSql({
          ownedByOrganizationId: sql`g.owned_by_organization_id`,
          ownedByUserId: sql`g.owned_by_user_id`,
          organizationId: sql`eligible.organization_id`,
          userId: sql`eligible.kilo_user_id`,
        })}
      ORDER BY ${workspacePullRequestPriorityOrderSql(sql`g.pr_state`, sql`g.pr_number`)}
      LIMIT 1
    ) AS branch_pr ON true
    LEFT JOIN LATERAL (
      SELECT
        g.pr_url,
        g.pr_number,
        g.pr_state,
        g.pr_title,
        g.pr_head_sha,
        ${compactPrObservationsSql(sql`g.pr_observations`)} AS pr_observations,
        g.pr_last_synced_at,
        g.pr_review_decision,
        g.review_decision_pending
      FROM (
        SELECT DISTINCT s.git_url, s.pr_number
        FROM cli_sessions_v2 AS s
        WHERE s.cloud_agent_worktree_id = eligible.workspace_id
          AND s.kilo_user_id = ${params.userId}
          AND s.organization_id IS NOT DISTINCT FROM eligible.organization_id
          AND s.parent_session_id IS NULL
          AND s.pr_link_verified_at IS NOT NULL
          AND s.git_url IS NOT NULL
          AND s.pr_number IS NOT NULL
          AND NOT ${isOpenOrDraftPullRequestSql(sql`branch_pr.pr_state`)}
          AND (
            eligible.has_manifest
            OR (s.session_id IS NOT NULL AND s.cloud_agent_session_id IS NOT NULL)
          )
      ) AS verified
      JOIN github_branch_pull_requests AS g
        ON g.git_url = verified.git_url
       AND g.pr_number = verified.pr_number
      WHERE ${displayablePullRequestCacheRowSql({
        prNumber: sql`g.pr_number`,
        prUrl: sql`g.pr_url`,
        prLastSyncedAt: sql`g.pr_last_synced_at`,
      })}
        AND ${workspacePullRequestTenantSql({
          ownedByOrganizationId: sql`g.owned_by_organization_id`,
          ownedByUserId: sql`g.owned_by_user_id`,
          organizationId: sql`eligible.organization_id`,
          userId: sql`eligible.kilo_user_id`,
        })}
      ORDER BY ${workspacePullRequestPriorityOrderSql(sql`g.pr_state`, sql`g.pr_number`)}
      LIMIT 1
    ) AS verified_pr ON true
    LEFT JOIN LATERAL (
      SELECT (
        verified_pr.pr_number IS NOT NULL
        AND (
          branch_pr.pr_number IS NULL
          OR (
            ${isOpenOrDraftPullRequestSql(sql`verified_pr.pr_state`)}
            AND NOT ${isOpenOrDraftPullRequestSql(sql`branch_pr.pr_state`)}
          )
        )
      ) AS choose_verified
    ) AS selection ON true
    WHERE branch_pr.pr_number IS NOT NULL
       OR verified_pr.pr_number IS NOT NULL
  `;

  const result = await db.execute<
    WorkspacePullRequestCacheRow & { workspaceId: string; organizationId: string | null }
  >(statement);
  for (const row of result.rows) {
    const summary = summarizeWorkspacePullRequest(row);
    if (summary !== null) summaries.set(workspacePullRequestKey(row), summary);
  }
  return summaries;
}
