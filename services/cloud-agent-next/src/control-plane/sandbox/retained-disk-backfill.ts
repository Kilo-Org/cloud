import { and, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import type { WorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  cloud_agent_sessions,
} from '@kilocode/db/schema';
import type { ProviderAdapter, RetainedWorkspaceTarget } from '../../sandbox-control/provider.js';
import type { AgentSandboxProvider } from '../../types.js';
import { isInteractiveSessionOrigin } from '../../shared/control-plane-permission.js';
import { CODE_REVIEW_PLATFORM } from '../../session-identity.js';
import { SESSION_ID_RE } from '../../shared/protocol.js';
import { hashToSandboxId } from '../../sandbox-id.js';
import type { RetainedWorkspaceReleaseBlocker } from './retained-workspace-release.js';

/** Bounded batch for one explicit operator invocation. */
export const RETAINED_DISK_BACKFILL_MAX_CANDIDATES = 25;
export const RETAINED_DISK_BACKFILL_MAX_BODY_BYTES = 64 * 1024;

const BACKFILL_SANDBOX_ID_RE = /^(?:sbx|ses|crv)-[0-9a-f]{48}$/;

/** One explicit candidate: the session, the sandbox identity and the exact retained disk fence. */
export const retainedDiskBackfillCandidateSchema = z
  .object({
    sandboxId: z.string().regex(BACKFILL_SANDBOX_ID_RE, 'Invalid sandbox ID'),
    sessionId: z.string().regex(SESSION_ID_RE, 'Invalid session ID'),
    generation: z.uuid(),
    allocationId: z.uuid(),
    /** The exact AWS BYOC stack installation the retained disk must still belong to. */
    installation: z.uuid().optional(),
  })
  .strict();
export type RetainedDiskBackfillCandidate = z.infer<typeof retainedDiskBackfillCandidateSchema>;

export const retainedDiskBackfillRequestSchema = z
  .object({
    candidates: z
      .array(retainedDiskBackfillCandidateSchema)
      .min(1)
      .max(RETAINED_DISK_BACKFILL_MAX_CANDIDATES)
      .superRefine((candidates, context) => {
        const sandboxIds = new Set<string>();
        const sessionIds = new Set<string>();
        candidates.forEach((candidate, index) => {
          if (sandboxIds.has(candidate.sandboxId)) {
            context.addIssue({
              code: 'custom',
              path: [index, 'sandboxId'],
              message: 'Duplicate sandbox candidate',
            });
          }
          if (sessionIds.has(candidate.sessionId)) {
            context.addIssue({
              code: 'custom',
              path: [index, 'sessionId'],
              message: 'Duplicate session candidate',
            });
          }
          sandboxIds.add(candidate.sandboxId);
          sessionIds.add(candidate.sessionId);
        });
      }),
  })
  .strict();
export type RetainedDiskBackfillRequest = z.infer<typeof retainedDiskBackfillRequestSchema>;

export const retainedDiskBackfillModeSchema = z.enum(['dry-run', 'apply']);
export type RetainedDiskBackfillMode = z.infer<typeof retainedDiskBackfillModeSchema>;

export const retainedDiskBackfillInputSchema = z
  .object({
    mode: retainedDiskBackfillModeSchema,
    candidate: retainedDiskBackfillCandidateSchema,
  })
  .strict();
export type RetainedDiskBackfillInput = z.infer<typeof retainedDiskBackfillInputSchema>;

/** Every condition that keeps the retained disk, including the existing release policy. */
export type RetainedDiskBackfillBlocker =
  | RetainedWorkspaceReleaseBlocker
  | 'release_scheduled'
  | 'release_in_progress'
  | 'deletion_pending'
  | 'provider_not_aws_byoc'
  | 'provider_unavailable'
  | 'interactive_workspace'
  | 'review_evidence_unknown'
  | 'review_not_terminal'
  | 'evidence_unavailable'
  | 'session_mismatch'
  | 'owner_mismatch'
  | 'disk_missing'
  | 'generation_mismatch'
  | 'resumed_workspace'
  | 'disk_not_retained'
  | 'aws_installation_mismatch'
  | 'aws_installation_unavailable';

export type RetainedDiskBackfillDisk = {
  generation: string;
  allocationId: string;
  installation?: string;
  retained: boolean;
  generationMatches: boolean;
  allocationMatches: boolean;
  createdForAllocationMatches: boolean;
  installationCheck: 'verified' | 'mismatch' | 'unavailable' | 'not_checked';
};

export type RetainedDiskBackfillDecision =
  | 'eligible'
  | 'skipped'
  | 'destroyed'
  | 'accepted'
  | 'refused'
  | 'retryable';

export type RetainedDiskBackfillResult = {
  decision: RetainedDiskBackfillDecision;
  blocker?: RetainedDiskBackfillBlocker | 'sandbox_call_failed' | 'not_attempted';
  disk?: RetainedDiskBackfillDisk;
};

export type RetainedDiskBackfillCandidateResult = RetainedDiskBackfillResult & { index: number };

export type RetainedDiskBackfillResponse = {
  mode: RetainedDiskBackfillMode;
  results: RetainedDiskBackfillCandidateResult[];
  counts: {
    total: number;
    eligible: number;
    skipped: number;
    destroyed: number;
    accepted: number;
    refused: number;
    retryable: number;
  };
};

const TERMINAL_REVIEW_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

function isTerminalReviewStatus(status: string): boolean {
  return TERMINAL_REVIEW_STATUSES.has(status);
}

export type RetainedDiskBackfillEvidence =
  | {
      kind: 'eligible';
      session: { userId: string; orgId: string | null; kiloSessionId: string };
    }
  | {
      kind: 'blocked';
      blocker: 'interactive_workspace' | 'review_evidence_unknown' | 'review_not_terminal';
    };

export type RetainedDiskBackfillEvidenceRows = {
  sessionRows: readonly {
    sessionId: string;
    userId: string;
    orgId: string | null;
    createdOnPlatform: string;
    cloudAgentSessionId: string | null;
    worktreeId: string | null;
    parentSessionId: string | null;
  }[];
  sandboxSessions: readonly { cloudAgentSessionId: string; kiloSessionId: string }[];
  attempts: readonly {
    attemptId: string;
    attemptStatus: string;
    attemptSessionId: string | null;
    attemptCliSessionId: string | null;
    reviewId: string;
    reviewStatus: string;
    reviewSessionId: string | null;
    reviewCliSessionId: string | null;
  }[];
  reviews: readonly {
    id: string;
    status: string;
    sessionId: string | null;
    cliSessionId: string | null;
  }[];
};

const emptyRows = (sessionRows: RetainedDiskBackfillEvidenceRows['sessionRows']) => ({
  sessionRows,
  sandboxSessions: [],
  attempts: [],
  reviews: [],
});

/**
 * The one positive-evidence rule: the session is an unattended code-review session,
 * every other session record for the sandbox agrees, and every matching review attempt
 * and parent review is terminal. A missing origin or record is unknown, not unattended.
 */
export function classifyRetainedDiskBackfillEvidence(
  candidate: RetainedDiskBackfillCandidate,
  rows: RetainedDiskBackfillEvidenceRows
): RetainedDiskBackfillEvidence {
  if (rows.sessionRows.length !== 1) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  const [session] = rows.sessionRows;
  if (session === undefined || session.cloudAgentSessionId !== candidate.sessionId) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  if (isInteractiveSessionOrigin(session.createdOnPlatform)) {
    return { kind: 'blocked', blocker: 'interactive_workspace' };
  }
  if (session.createdOnPlatform !== CODE_REVIEW_PLATFORM) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  if (session.worktreeId !== null || session.parentSessionId !== null) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  if (
    rows.sandboxSessions.some(
      row =>
        row.cloudAgentSessionId !== candidate.sessionId || row.kiloSessionId !== session.sessionId
    )
  ) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  if (rows.attempts.length === 0) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  for (const attempt of rows.attempts) {
    if (
      (attempt.attemptSessionId !== null && attempt.attemptSessionId !== candidate.sessionId) ||
      (attempt.attemptCliSessionId !== null && attempt.attemptCliSessionId !== session.sessionId) ||
      (attempt.attemptSessionId === null && attempt.attemptCliSessionId === null) ||
      (attempt.reviewSessionId !== null && attempt.reviewSessionId !== candidate.sessionId) ||
      (attempt.reviewCliSessionId !== null && attempt.reviewCliSessionId !== session.sessionId)
    ) {
      return { kind: 'blocked', blocker: 'review_evidence_unknown' };
    }
    if (
      !isTerminalReviewStatus(attempt.attemptStatus) ||
      !isTerminalReviewStatus(attempt.reviewStatus)
    ) {
      return { kind: 'blocked', blocker: 'review_not_terminal' };
    }
  }
  for (const review of rows.reviews) {
    if (
      (review.sessionId !== null && review.sessionId !== candidate.sessionId) ||
      (review.cliSessionId !== null && review.cliSessionId !== session.sessionId)
    ) {
      return { kind: 'blocked', blocker: 'review_evidence_unknown' };
    }
    if (!isTerminalReviewStatus(review.status)) {
      return { kind: 'blocked', blocker: 'review_not_terminal' };
    }
  }
  return {
    kind: 'eligible',
    session: {
      userId: session.userId,
      orgId: session.orgId,
      kiloSessionId: session.sessionId,
    },
  };
}

/** Reads the live code-review evidence for one explicit candidate. Read-only. */
export async function readRetainedDiskBackfillEvidence(
  db: WorkerDb,
  candidate: RetainedDiskBackfillCandidate
): Promise<RetainedDiskBackfillEvidence> {
  const sessionRows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      userId: cli_sessions_v2.kilo_user_id,
      orgId: cli_sessions_v2.organization_id,
      createdOnPlatform: cli_sessions_v2.created_on_platform,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
    })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.cloud_agent_session_id, candidate.sessionId))
    .limit(2);
  if (sessionRows.length !== 1) {
    return classifyRetainedDiskBackfillEvidence(candidate, emptyRows(sessionRows));
  }
  const [session] = sessionRows;
  if (
    session === undefined ||
    session.createdOnPlatform !== CODE_REVIEW_PLATFORM ||
    session.worktreeId !== null ||
    session.parentSessionId !== null
  ) {
    return classifyRetainedDiskBackfillEvidence(candidate, emptyRows(sessionRows));
  }
  const kiloSessionId = session.sessionId;
  const [sandboxSessions, attempts, reviews] = await Promise.all([
    db
      .select({
        cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id,
        kiloSessionId: cloud_agent_sessions.kilo_session_id,
      })
      .from(cloud_agent_sessions)
      .where(eq(cloud_agent_sessions.sandbox_id, candidate.sandboxId))
      .limit(50),
    db
      .select({
        attemptId: cloud_agent_code_review_attempts.id,
        attemptStatus: cloud_agent_code_review_attempts.status,
        attemptSessionId: cloud_agent_code_review_attempts.session_id,
        attemptCliSessionId: cloud_agent_code_review_attempts.cli_session_id,
        reviewId: cloud_agent_code_reviews.id,
        reviewStatus: cloud_agent_code_reviews.status,
        reviewSessionId: cloud_agent_code_reviews.session_id,
        reviewCliSessionId: cloud_agent_code_reviews.cli_session_id,
      })
      .from(cloud_agent_code_review_attempts)
      .innerJoin(
        cloud_agent_code_reviews,
        eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
      )
      .where(
        or(
          eq(cloud_agent_code_review_attempts.session_id, candidate.sessionId),
          eq(cloud_agent_code_review_attempts.cli_session_id, kiloSessionId)
        )
      )
      .limit(50),
    db
      .select({
        id: cloud_agent_code_reviews.id,
        status: cloud_agent_code_reviews.status,
        sessionId: cloud_agent_code_reviews.session_id,
        cliSessionId: cloud_agent_code_reviews.cli_session_id,
      })
      .from(cloud_agent_code_reviews)
      .where(
        or(
          eq(cloud_agent_code_reviews.session_id, candidate.sessionId),
          eq(cloud_agent_code_reviews.cli_session_id, kiloSessionId)
        )
      )
      .limit(50),
  ]);
  return classifyRetainedDiskBackfillEvidence(candidate, {
    sessionRows,
    sandboxSessions,
    attempts,
    reviews,
  });
}

/** Whether `sandboxId` is the deterministic key for `sessionId` in a supported placement. */
export async function sessionMatchesSandbox(
  sessionId: string,
  sandboxId: string
): Promise<boolean> {
  if (!BACKFILL_SANDBOX_ID_RE.test(sandboxId)) return false;
  const [legacy, codeReview, placed] = await Promise.all([
    hashToSandboxId(sessionId, 'ses'),
    hashToSandboxId(sessionId, 'crv'),
    hashToSandboxId(`control-isolated-v1:${sessionId}`, 'sbx'),
  ]);
  return sandboxId === legacy || sandboxId === codeReview || sandboxId === placed;
}

export type RetainedDiskBackfillPresence =
  | { kind: 'ok' }
  | { kind: 'blocked'; blocker: 'review_evidence_unknown' | 'session_mismatch' };

/**
 * Refuses a candidate whose session or sandbox/session pair is absent from
 * Postgres before a Worker route addresses the sandbox Durable Object. A typo
 * must never create an empty object through a named DO lookup.
 */
export async function preflightRetainedDiskBackfillCandidate(
  db: WorkerDb,
  candidate: RetainedDiskBackfillCandidate
): Promise<RetainedDiskBackfillPresence> {
  const sessions = await db
    .select({ cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.cloud_agent_session_id, candidate.sessionId))
    .limit(2);
  if (sessions.length !== 1 || sessions[0]?.cloudAgentSessionId !== candidate.sessionId) {
    return { kind: 'blocked', blocker: 'review_evidence_unknown' };
  }
  const sandboxSessions = await db
    .select({ cloudAgentSessionId: cloud_agent_sessions.cloud_agent_session_id })
    .from(cloud_agent_sessions)
    .where(
      and(
        eq(cloud_agent_sessions.sandbox_id, candidate.sandboxId),
        eq(cloud_agent_sessions.cloud_agent_session_id, candidate.sessionId)
      )
    )
    .limit(1);
  if (sandboxSessions.length !== 1) {
    return { kind: 'blocked', blocker: 'session_mismatch' };
  }
  if (!(await sessionMatchesSandbox(candidate.sessionId, candidate.sandboxId))) {
    return { kind: 'blocked', blocker: 'session_mismatch' };
  }
  return { kind: 'ok' };
}

const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function privacySafeErrorClass(value: unknown): string {
  if (!(value instanceof Error)) return 'UnknownError';
  const name = value.name === 'Error' ? value.constructor.name : value.name;
  return SAFE_ERROR_CLASS.test(name) ? name : 'UnknownError';
}

/** Bounded error class and cause class fields. Never forwards a raw error message. */
export function privacySafeErrorFields(error: unknown): {
  errorClass: string;
  causeClass?: string;
} {
  const cause = error instanceof Error ? error.cause : undefined;
  return {
    errorClass: privacySafeErrorClass(error),
    ...(cause instanceof Error ? { causeClass: privacySafeErrorClass(cause) } : {}),
  };
}

export type RetainedDiskBackfillRoute = {
  sessionId: string;
  createdOnPlatform?: string;
  userId?: string;
  orgId?: string | null;
};

export type RetainedDiskBackfillPolicyInput = {
  candidate: RetainedDiskBackfillCandidate;
  managedRelease: 'none' | 'scheduled' | 'in_progress';
  deletionPending: boolean;
  existingBlocker: RetainedWorkspaceReleaseBlocker | undefined;
  providerKind: AgentSandboxProvider;
  hasRetainedCapability: boolean;
  interactive: boolean;
  routes: readonly RetainedDiskBackfillRoute[];
  workspaceOwner: { userId: string; orgId: string | null } | null;
  storedOwner: string | null;
  byoc: { userId?: string; organizationId?: string } | null;
  sessionBound: boolean;
  evidence: RetainedDiskBackfillEvidence | { kind: 'unavailable' };
  target: RetainedWorkspaceTarget | undefined;
  targetError: boolean;
  installationCheck: 'verified' | 'mismatch' | 'unavailable' | 'not_checked';
};

/**
 * The one decision owner for dry run and apply: a candidate is eligible only when every
 * existing release blocker, the explicit ownership/code-review evidence checks and the exact
 * provider disk/installation fence pass. The dry run reports this decision without acting.
 */
export function retainedDiskBackfillPolicy(input: RetainedDiskBackfillPolicyInput): {
  blocker?: RetainedDiskBackfillBlocker;
  disk?: RetainedDiskBackfillDisk;
} {
  const disk: RetainedDiskBackfillDisk | undefined =
    input.target === undefined
      ? undefined
      : {
          generation: input.target.generation,
          allocationId: input.target.allocationId,
          ...(input.target.installation === undefined
            ? {}
            : { installation: input.target.installation }),
          retained: input.target.retained,
          generationMatches: input.target.generation === input.candidate.generation,
          allocationMatches: input.target.allocationId === input.candidate.allocationId,
          createdForAllocationMatches:
            input.target.createdForAllocation === input.candidate.allocationId,
          installationCheck: input.installationCheck,
        };
  const blocked = (blocker: RetainedDiskBackfillBlocker) => ({
    blocker,
    ...(disk === undefined ? {} : { disk }),
  });

  const preProvider = retainedDiskBackfillPreProviderBlocker(input);
  if (preProvider !== undefined) return blocked(preProvider);
  if (input.targetError) return blocked('provider_unavailable');
  if (input.target === undefined || disk === undefined) return blocked('disk_missing');
  if (!disk.generationMatches) return blocked('generation_mismatch');
  if (!disk.allocationMatches || !disk.createdForAllocationMatches) {
    return blocked('resumed_workspace');
  }
  if (!disk.retained) return blocked('disk_not_retained');
  if (input.target.installation === undefined) return blocked('aws_installation_mismatch');
  if (
    input.candidate.installation !== undefined &&
    input.target.installation !== input.candidate.installation
  ) {
    return blocked('aws_installation_mismatch');
  }
  if (input.installationCheck === 'mismatch') return blocked('aws_installation_mismatch');
  if (input.installationCheck !== 'verified') return blocked('aws_installation_unavailable');
  return { disk };
}

/** The policy blockers that need no provider read, so inspection can skip a provider call. */
export function retainedDiskBackfillPreProviderBlocker(
  input: Omit<RetainedDiskBackfillPolicyInput, 'target' | 'targetError' | 'installationCheck'>
): RetainedDiskBackfillBlocker | undefined {
  if (input.deletionPending) return 'deletion_pending';
  if (input.managedRelease === 'in_progress') return 'release_in_progress';
  if (input.managedRelease === 'scheduled') return 'release_scheduled';
  if (input.existingBlocker !== undefined) return input.existingBlocker;
  if (input.providerKind !== 'aws-ec2' || !input.hasRetainedCapability) {
    return 'provider_not_aws_byoc';
  }
  if (!input.sessionBound) return 'session_mismatch';
  if (
    input.interactive ||
    input.routes.some(route => isInteractiveSessionOrigin(route.createdOnPlatform))
  ) {
    return 'interactive_workspace';
  }
  if (input.routes.some(route => route.sessionId !== input.candidate.sessionId)) {
    return 'session_mismatch';
  }
  if (input.evidence.kind === 'unavailable') return 'evidence_unavailable';
  if (input.evidence.kind === 'blocked') return input.evidence.blocker;
  const session = input.evidence.session;
  if (input.storedOwner === null || input.storedOwner !== session.userId) {
    return 'owner_mismatch';
  }
  if (input.byoc === null) return 'provider_not_aws_byoc';
  const ownerMatches =
    input.byoc.organizationId !== undefined
      ? session.orgId === input.byoc.organizationId
      : session.orgId === null && session.userId === input.byoc.userId;
  if (!ownerMatches) return 'owner_mismatch';
  if (
    input.workspaceOwner !== null &&
    (input.workspaceOwner.userId !== session.userId || input.workspaceOwner.orgId !== session.orgId)
  ) {
    return 'owner_mismatch';
  }
  if (
    input.routes.some(
      route =>
        (route.userId !== undefined && route.userId !== session.userId) ||
        (route.orgId !== undefined && (route.orgId ?? null) !== session.orgId)
    )
  ) {
    return 'owner_mismatch';
  }
  return undefined;
}

export function countRetainedDiskBackfillResults(
  results: readonly RetainedDiskBackfillCandidateResult[]
): RetainedDiskBackfillResponse['counts'] {
  const counts = {
    total: results.length,
    eligible: 0,
    skipped: 0,
    destroyed: 0,
    accepted: 0,
    refused: 0,
    retryable: 0,
  };
  for (const result of results) {
    if (result.decision === 'eligible') {
      counts.eligible += 1;
      continue;
    }
    if (result.decision === 'skipped') {
      counts.skipped += 1;
      continue;
    }
    if (result.decision === 'destroyed') {
      counts.destroyed += 1;
      continue;
    }
    if (result.decision === 'accepted') {
      counts.accepted += 1;
      continue;
    }
    if (result.decision === 'refused') {
      counts.refused += 1;
      continue;
    }
    counts.retryable += 1;
  }
  return counts;
}

export type RetainedWorkspaceTargetRead =
  | { kind: 'missing' }
  | { kind: 'found'; target: RetainedWorkspaceTarget }
  | { kind: 'error'; error: unknown };

/** The one runtime check that asks the provider for its stored target. */
export async function readRetainedWorkspaceTarget(
  adapter: Pick<ProviderAdapter, 'retainedWorkspace'>
): Promise<RetainedWorkspaceTargetRead> {
  if (adapter.retainedWorkspace === undefined) return { kind: 'missing' };
  try {
    const target = await adapter.retainedWorkspace.target();
    return target === undefined ? { kind: 'missing' } : { kind: 'found', target };
  } catch (error) {
    return { kind: 'error', error };
  }
}
