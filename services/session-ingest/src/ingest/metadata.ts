import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { NEEDS_INPUT_ATTENTION_KINDS } from '@kilocode/notifications';
import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import {
  sessionLiveSummaryChanged,
  sessionLiveSummarySchema,
  statusTransitionIdSchema,
  type PublishCloudAgentSessionStatusParams,
} from '@kilocode/session-ingest-contracts';
import {
  hasEffectiveOrganizationAccess,
  hasOrganizationAccess,
  normalizeGitUrl,
} from '@kilocode/worker-utils';

import type { Env } from '../env';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { isNeedsInputStatus } from '../dos/session-ingest-attention';
import {
  mapSessionEventRow,
  notifyUserSessionEvent,
  toNullableIsoString,
  type SessionEventDbRow,
} from '../session-events';
import { refreshGlanceableSessions } from '../remote-session-notifications';
import { SessionStatusSchema } from '../types/user-connection-protocol';
import { dbFailureFields } from '../util/db-failure';
import { isDefaultSessionTitle } from './default-session-title';
import { isWorktreeDeleting } from '../services/worktree-deletion';
import { sessionRetirementForCreation } from '../services/session-creation-fence';
import { recordWorkspaceCheckout } from '../services/workspace-checkout';
import { lockScopedUploadAccess } from './scoped-upload';
import {
  hasPrLinkChange,
  PR_LINK_CHANGE_KEYS,
  type PrLinkChangeKey,
} from '../dos/session-ingest-extractors';

/** Stored status written when a CLI disconnects while the session is waiting on input. */
export const CLI_DISCONNECT_ATTENTION_RESET_STATUS = 'retry' as const;

/**
 * How stale a `busy` row's `status_updated_at` must be before a CLI disconnect may
 * clear it. A status write from a live CLI — or one that just re-attached — inside
 * this window is never consumed: the write is fresher than the gate, so it keeps
 * its `busy` and the CLI's next status write stands. The hold that reaches
 * `resetAttentionStatusOnCliDisconnect` is already at least
 * `CLI_ABSENCE_ATTENTION_RESET_MS` (600 s) old, so this 60 s gate is a second line
 * of defence for the re-attach/cancel race, not the primary guard.
 */
export const CLI_DISCONNECT_STALE_BUSY_WINDOW_MS = 60_000;

const sessionEventRowColumns = {
  session_id: cli_sessions_v2.session_id,
  created_at: cli_sessions_v2.created_at,
  updated_at: cli_sessions_v2.updated_at,
  title: cli_sessions_v2.title,
  created_on_platform: cli_sessions_v2.created_on_platform,
  organization_id: cli_sessions_v2.organization_id,
  git_url: cli_sessions_v2.git_url,
  git_branch: cli_sessions_v2.git_branch,
  parent_session_id: cli_sessions_v2.parent_session_id,
  cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
  status: cli_sessions_v2.status,
  status_updated_at: cli_sessions_v2.status_updated_at,
};

type SessionMetadataUpdates = Partial<
  Pick<
    typeof cli_sessions_v2.$inferInsert,
    | 'title'
    | 'created_on_platform'
    | 'organization_id'
    | 'git_url'
    | 'git_branch'
    | 'status'
    | 'status_updated_at'
    | 'status_transition_id'
    | 'platform'
    | 'pr_url'
    | 'pr_number'
    | 'pr_head_ref'
    | 'pr_head_sha'
    | 'pr_link_verified_at'
    | 'briefing_excerpt'
    | 'briefing_excerpt_scope_changed_at'
    | 'live_summary'
  >
>;

type PrLinkUpdateColumn = 'platform' | 'pr_url' | 'pr_number' | 'pr_head_ref' | 'pr_head_sha';

const PR_LINK_UPDATE_COLUMNS: Record<PrLinkChangeKey, PrLinkUpdateColumn> = {
  prPlatform: 'platform',
  prUrl: 'pr_url',
  prNumber: 'pr_number',
  prHeadRef: 'pr_head_ref',
  prHeadSha: 'pr_head_sha',
};

/**
 * Reduce a pull/merge request URL to its repository URL by dropping the
 * `/pull/<n>` (GitHub), `/-/merge_requests/<n>` (GitLab), or
 * `/merge_requests/<n>` suffix. Returns null when the input is not an http(s)
 * URL with a recognizable request path.
 */
export function repoUrlFromPrUrl(prUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(prUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

  const match = parsed.pathname.match(/^(.*?)\/(?:-\/)?(?:pull|merge_requests)\/\d+(?:\/.*)?$/i);
  if (!match?.[1]) return null;

  return `${parsed.protocol}//${parsed.host}${match[1]}`;
}

/**
 * True only when a PR URL's host+owner+repo equals the session's repository,
 * compared after normalization (case-insensitive host/owner/name; `.git` and
 * SSH forms folded). A missing PR URL or git URL is never evidence, so both
 * return false.
 */
export function prUrlMatchesGitUrl(
  prUrl: string | null | undefined,
  gitUrl: string | null | undefined
): boolean {
  if (!prUrl || !gitUrl) return false;
  const repoUrl = repoUrlFromPrUrl(prUrl);
  if (!repoUrl) return false;
  return normalizeGitUrl(repoUrl) === normalizeGitUrl(gitUrl);
}

export function computeSessionMetadataUpdates(
  mergedChanges: Map<string, string | null>,
  now: () => string = () => new Date().toISOString()
): SessionMetadataUpdates {
  const updates: SessionMetadataUpdates = {};

  if (mergedChanges.has('title')) updates.title = mergedChanges.get('title') ?? null;
  if (mergedChanges.has('platform')) {
    const platform = mergedChanges.get('platform') ?? null;
    if (platform !== null) updates.created_on_platform = platform;
  }
  if (mergedChanges.has('orgId')) updates.organization_id = mergedChanges.get('orgId') ?? null;
  if (mergedChanges.has('gitUrl')) {
    const gitUrl = mergedChanges.get('gitUrl') ?? null;
    updates.git_url = gitUrl === null ? null : normalizeGitUrl(gitUrl);
  }
  if (mergedChanges.has('gitBranch')) updates.git_branch = mergedChanges.get('gitBranch') ?? null;
  if (mergedChanges.has('status')) {
    updates.status = mergedChanges.get('status') ?? null;
    const occurredAt = mergedChanges.get('statusOccurredAt');
    updates.status_updated_at =
      occurredAt && Number.isFinite(Date.parse(occurredAt))
        ? new Date(occurredAt).toISOString()
        : now();
    const transitionId = mergedChanges.get('statusTransitionId');
    updates.status_transition_id =
      occurredAt &&
      Number.isFinite(Date.parse(occurredAt)) &&
      statusTransitionIdSchema.safeParse(transitionId).success
        ? transitionId
        : null;
  }
  // PR-link fields. `platform` here is the PR host (not created_on_platform); the
  // change-map string for prNumber is converted back to an integer, or null on clear.
  if (mergedChanges.has('prPlatform')) updates.platform = mergedChanges.get('prPlatform') ?? null;
  if (mergedChanges.has('prUrl')) updates.pr_url = mergedChanges.get('prUrl') ?? null;
  if (mergedChanges.has('prNumber')) {
    const raw = mergedChanges.get('prNumber');
    updates.pr_number = raw === null ? null : Number(raw);
  }
  if (mergedChanges.has('prHeadRef')) {
    updates.pr_head_ref = mergedChanges.get('prHeadRef') ?? null;
  }
  if (mergedChanges.has('prHeadSha')) {
    updates.pr_head_sha = mergedChanges.get('prHeadSha') ?? null;
  }
  // Any link or head-field change invalidates a prior GitHub verification: the
  // stored evidence no longer describes what the PR was checked against, so the
  // link must be re-verified (and hidden in the meantime) before it is shown.
  if (hasPrLinkChange(mergedChanges)) {
    updates.pr_link_verified_at = null;
  }

  return updates;
}

type StatusTransitionOrder = { occurredAt: string | null; transitionId: string | null };

/**
 * Whether a timestamped producer transition is ordered strictly before the current one.
 * A producer cursor orders by itself alone: server writes (CLI-disconnect reset) move
 * status_updated_at but never the cursor, so they can never outrank a producer transition.
 * Only a cursorless (legacy/untimestamped) projection falls back to source time.
 */
export function precedesStatusTransition(
  incoming: StatusTransitionOrder,
  current: StatusTransitionOrder
): boolean {
  if (incoming.occurredAt === null) return false;
  if (current.transitionId !== null) {
    return incoming.transitionId === null || incoming.transitionId < current.transitionId;
  }
  return (
    current.occurredAt !== null && Date.parse(incoming.occurredAt) < Date.parse(current.occurredAt)
  );
}

export async function applyMetadataChanges(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  mergedChanges: Map<string, string | null>,
  ctx?: { waitUntil(promise: Promise<unknown>): void },
  expectedCloudAgentSessionId?: string,
  cloudAgentProjection?: Pick<PublishCloudAgentSessionStatusParams, 'rename' | 'liveSummary'>,
  expectedOrganizationId?: string | null
): Promise<void> {
  if (mergedChanges.size === 0) return;

  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const status = mergedChanges.has('status') ? (mergedChanges.get('status') ?? null) : undefined;
  const updates = computeSessionMetadataUpdates(mergedChanges);
  const rawStatusOccurredAt = mergedChanges.get('statusOccurredAt');
  const statusOccurredAt =
    rawStatusOccurredAt && Number.isFinite(Date.parse(rawStatusOccurredAt))
      ? new Date(rawStatusOccurredAt).toISOString()
      : null;
  const statusTransitionId = updates.status_transition_id ?? null;
  const branchReported = mergedChanges.has('gitBranch');
  const parentSessionId = mergedChanges.has('parentId')
    ? (mergedChanges.get('parentId') ?? null)
    : undefined;
  /** True only when an organization_id write was actually applied (authorized claim or explicit null clear). */
  let organizationIdWriteApplied = false;
  /** True only when a parent_session_id write was actually applied (including a clear or reparent). */
  let parentSessionIdWriteApplied = false;

  /** True only when a title write was actually applied: an agent-generated title over the placeholder, or a native rename. */
  let titleWriteApplied = false;

  /** True only when a Kilo v2 session card summary write was actually applied. */
  let liveSummaryWriteApplied = false;

  /** True only when a git_url write was actually applied (non-Cloud-Agent write or Cloud Agent null-to-value heal). */
  let gitUrlWriteApplied = false;

  /** True only when a PR link/head-field write was actually applied (not rejected as a repo mismatch). */
  let prLinkWriteApplied = false;

  /** Organization access already verified on this transaction, so it need not be queried twice. */
  let verifiedOrganizationId: string | null = null;

  /** True only when the persisted session is personal or its owner still has live organization access. */
  let notificationsAllowed = false;

  /** The checkout a Cloud Agent workspace chat reported, recorded on its workspace after commit. */
  let workspaceCheckout: { worktreeId: string; gitUrl: string; gitBranch: string } | null = null;

  const notification = await db.transaction(async tx => {
    if (expectedOrganizationId !== undefined) {
      const access = await lockScopedUploadAccess(
        tx,
        kiloUserId,
        sessionId,
        expectedOrganizationId
      );
      if (!access) return null;
      if (typeof expectedOrganizationId === 'string') {
        verifiedOrganizationId = expectedOrganizationId;
      }
    }
    if (mergedChanges.has('orgId') || parentSessionId !== undefined) {
      const retirement = await sessionRetirementForCreation(tx, {
        kiloUserId,
        sessionId,
        parentSessionId,
      });
      if (retirement.kind === 'retired') return null;
    }
    const selectCurrentRow = () =>
      tx
        .select({
          sessionId: cli_sessions_v2.session_id,
          createdAt: cli_sessions_v2.created_at,
          updatedAt: cli_sessions_v2.updated_at,
          title: cli_sessions_v2.title,
          createdOnPlatform: cli_sessions_v2.created_on_platform,
          status: cli_sessions_v2.status,
          statusUpdatedAt: cli_sessions_v2.status_updated_at,
          statusTransitionId: cli_sessions_v2.status_transition_id,
          parentSessionId: cli_sessions_v2.parent_session_id,
          cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
          cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
          worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
          gitUrl: cli_sessions_v2.git_url,
          gitBranch: cli_sessions_v2.git_branch,
          platform: cli_sessions_v2.platform,
          prUrl: cli_sessions_v2.pr_url,
          prNumber: cli_sessions_v2.pr_number,
          prHeadRef: cli_sessions_v2.pr_head_ref,
          prHeadSha: cli_sessions_v2.pr_head_sha,
          prLinkVerifiedAt: cli_sessions_v2.pr_link_verified_at,
          organizationId: cli_sessions_v2.organization_id,
          briefingExcerptScopeChangedAt: cli_sessions_v2.briefing_excerpt_scope_changed_at,
          liveSummary: cli_sessions_v2.live_summary,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, sessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId)
          )
        )
        .limit(1);

    let sessionScopeRootLocked = false;
    if (parentSessionId !== undefined) {
      // Session scope identity is write-once for children and only heals null -> value
      // for roots. That immutability makes this unlocked read safe for choosing
      // root-before-child lock order; revisit this if session scope IDs become mutable.
      const [initialRow] = await selectCurrentRow();
      if (!initialRow) return null;
      if (initialRow.cloudAgentSessionScopeId != null) {
        const [scopeRoot] = await tx
          .select({ sessionId: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.kilo_user_id, kiloUserId),
              eq(cli_sessions_v2.cloud_agent_session_id, initialRow.cloudAgentSessionScopeId),
              eq(cli_sessions_v2.cloud_agent_session_scope_id, initialRow.cloudAgentSessionScopeId),
              sql`${cli_sessions_v2.parent_session_id} IS NULL`
            )
          )
          .limit(1)
          .for('update');
        sessionScopeRootLocked = scopeRoot !== undefined;
      }
    }

    const [currentRow] = await selectCurrentRow().for('update');
    if (
      !currentRow ||
      (expectedCloudAgentSessionId !== undefined &&
        currentRow.cloudAgentSessionId !== expectedCloudAgentSessionId) ||
      (currentRow.worktreeId && (await isWorktreeDeleting(tx, currentRow.worktreeId)))
    )
      return null;
    if (
      currentRow.organizationId !== null &&
      currentRow.organizationId !== verifiedOrganizationId &&
      !(await hasEffectiveOrganizationAccess(tx, {
        kiloUserId,
        organizationId: currentRow.organizationId,
      }))
    ) {
      return null;
    }
    if (currentRow.organizationId !== null) {
      verifiedOrganizationId = currentRow.organizationId;
    }
    const cloudAgentSessionScopeId = currentRow.cloudAgentSessionScopeId;
    const hasCloudAgentSessionScope = cloudAgentSessionScopeId != null;
    const isCloudAgentManagedSession =
      hasCloudAgentSessionScope || currentRow.cloudAgentSessionId != null;
    const normalizedCurrentGitUrl =
      currentRow.gitUrl == null ? null : normalizeGitUrl(currentRow.gitUrl);
    const currentSessionRow: SessionEventDbRow = {
      session_id: currentRow.sessionId,
      created_at: currentRow.createdAt,
      updated_at: currentRow.updatedAt,
      title: currentRow.title,
      created_on_platform: currentRow.createdOnPlatform,
      organization_id: currentRow.organizationId,
      git_url: currentRow.gitUrl,
      git_branch: currentRow.gitBranch,
      parent_session_id: currentRow.parentSessionId,
      cloud_agent_worktree_id: currentRow.worktreeId,
      status: currentRow.status,
      status_updated_at: currentRow.statusUpdatedAt,
    };
    const currentMetadata = {
      title: currentRow.title ?? null,
      created_on_platform: currentRow.createdOnPlatform ?? null,
      organization_id: currentRow.organizationId ?? null,
      git_url: normalizedCurrentGitUrl,
      git_branch: currentRow.gitBranch ?? null,
      status: currentRow.status ?? null,
      status_updated_at: toNullableIsoString(currentRow.statusUpdatedAt),
      status_transition_id: currentRow.statusTransitionId ?? null,
      platform: currentRow.platform ?? null,
      pr_url: currentRow.prUrl ?? null,
      pr_number: currentRow.prNumber ?? null,
      pr_head_ref: currentRow.prHeadRef ?? null,
      pr_head_sha: currentRow.prHeadSha ?? null,
      pr_link_verified_at: currentRow.prLinkVerifiedAt ?? null,
    } as const;
    if (currentRow.cloudAgentSessionId != null) {
      delete updates.created_on_platform;
    }
    if (
      updates.created_on_platform !== undefined &&
      updates.created_on_platform === currentMetadata.created_on_platform
    ) {
      delete updates.created_on_platform;
    }

    const staleStatus =
      precedesStatusTransition(
        { occurredAt: statusOccurredAt, transitionId: statusTransitionId },
        {
          occurredAt: currentMetadata.status_updated_at,
          transitionId: currentMetadata.status_transition_id,
        }
      ) ||
      (statusOccurredAt !== null &&
        currentMetadata.status_transition_id !== null &&
        statusTransitionId === currentMetadata.status_transition_id);
    if (staleStatus) {
      delete updates.status;
      delete updates.status_updated_at;
      delete updates.status_transition_id;
    }
    const statusChange =
      status === undefined || staleStatus
        ? { changed: false, previousStatus: null }
        : (() => {
            // `SessionStatusSchema` is a permissive `z.string()`: a stored status
            // this worker does not know yet (`scheduled`, or any future value)
            // must not throw here and must be reported faithfully as the
            // previous status, never coerced to `idle`.
            const previousStatus = SessionStatusSchema.nullable().parse(currentMetadata.status);
            return { changed: status !== previousStatus, previousStatus };
          })();

    // Only persist actual status differences. A repeated snapshot with the same status value
    // and no explicit timestamp carries no newer ordering metadata: stamping server time or
    // clearing a producer cursor on replay would regress ordering metadata.
    if (status !== undefined && !staleStatus) {
      if (updates.status === currentMetadata.status) {
        delete updates.status;
      }
      if (statusOccurredAt === null && updates.status === undefined) {
        delete updates.status_updated_at;
        delete updates.status_transition_id;
      } else {
        if (updates.status_updated_at === currentMetadata.status_updated_at) {
          delete updates.status_updated_at;
        }
        if (updates.status_transition_id === currentMetadata.status_transition_id) {
          delete updates.status_transition_id;
        }
      }
    }

    // Agent-generated titles arrive asynchronously and can race a user rename. A session's
    // title starts out as a creation placeholder — NULL, or the default title stamped at
    // creation (e.g. cloud-agent-next inserts `New session - <ISO timestamp>`); only promote
    // it from that placeholder here. Once the title holds anything else — whether from a user
    // rename or an earlier agent-generated write — leave it alone so a later user rename can
    // never be clobbered by an in-flight ingest.
    if (
      mergedChanges.has('title') &&
      updates.title !== currentMetadata.title &&
      !isDefaultSessionTitle(currentRow.title)
    ) {
      console.warn('Skipping agent-generated title write; title is no longer the placeholder', {
        kiloUserId,
        sessionId,
      });
      delete updates.title;
    }

    // A native rename rides every publication from the first one that carried it until one is
    // delivered, so the same rename can arrive twice. Apply it only while the stored status
    // transition is older than the one named in the rename: that rejects a late older
    // publication and a repeat after the rename landed, even when a user renamed the session in
    // between. Neither user rename path carries an ordering signal — the web rename and the
    // reported title both leave status_transition_id alone — so a first delivery that has not
    // landed yet can still replace a user rename made in the meantime. That is last-write-wins,
    // exactly as for a CLI rename report.
    const nativeRename = cloudAgentProjection?.rename;
    if (
      nativeRename !== undefined &&
      !isDefaultSessionTitle(nativeRename.title) &&
      (currentMetadata.status_transition_id === null ||
        currentMetadata.status_transition_id < nativeRename.transitionId)
    ) {
      updates.title = nativeRename.title;
    }
    if (updates.title !== undefined) {
      if (updates.title === currentMetadata.title) {
        delete updates.title;
      } else {
        titleWriteApplied = true;
      }
    }

    // Kilo v2 has no ingest client, so the Session DO sends its whole current session card
    // summary with each status publication. The status transition orders it: a late older
    // publication has a stale status, so it cannot replace a newer summary. An unchanged summary
    // is not rewritten.
    const liveSummary = cloudAgentProjection?.liveSummary;
    const currentLiveSummary = sessionLiveSummarySchema.safeParse(currentRow.liveSummary);
    if (
      liveSummary !== undefined &&
      !staleStatus &&
      (!currentLiveSummary.success ||
        sessionLiveSummaryChanged(currentLiveSummary.data, liveSummary))
    ) {
      updates.live_summary = liveSummary;
      liveSummaryWriteApplied = true;
    }

    // Membership check only for non-null org claims; run on the same tx as the UPDATE.
    // SessionIngestDO emits every extracted org claim on every delivery, so Postgres
    // re-evaluates authorization here and owns replay idempotency.
    if (mergedChanges.has('orgId')) {
      const organizationId = mergedChanges.get('orgId') ?? null;
      if (isCloudAgentManagedSession) {
        console.warn('Refusing organization_id metadata write for Cloud Agent session', {
          kiloUserId,
          sessionId,
        });
        delete updates.organization_id;
      } else if (
        organizationId !== null &&
        currentMetadata.organization_id !== null &&
        organizationId !== currentMetadata.organization_id
      ) {
        console.warn('Refusing to reassign organization_id for an existing organization session', {
          kiloUserId,
          sessionId,
          organizationId,
        });
        delete updates.organization_id;
      } else if (
        organizationId !== null &&
        currentMetadata.organization_id === null &&
        currentRow.briefingExcerptScopeChangedAt != null
      ) {
        // A non-null scope-change timestamp on a personal row records that the session
        // previously belonged to an organization (the timestamp is written atomically with
        // every applied organization transition, including clears and organization
        // teardown). Refuse claiming it for any organization so A -> personal -> B cannot
        // avoid the direct reassignment guard above.
        console.warn(
          'Refusing organization_id assignment for a session with prior organization scope',
          {
            kiloUserId,
            sessionId,
            organizationId,
          }
        );
        delete updates.organization_id;
      } else if (organizationId !== null) {
        const authorized =
          organizationId === verifiedOrganizationId ||
          (await hasOrganizationAccess(tx, {
            kiloUserId,
            organizationId,
          }));
        if (!authorized) {
          console.warn('Refusing unauthorized organization_id metadata write', {
            kiloUserId,
            sessionId,
            organizationId,
          });
          delete updates.organization_id;
        } else {
          verifiedOrganizationId = organizationId;
          if (organizationId !== currentMetadata.organization_id) {
            organizationIdWriteApplied = true;
          } else {
            delete updates.organization_id;
          }
        }
      } else if (currentMetadata.organization_id !== null) {
        organizationIdWriteApplied = true;
      } else {
        delete updates.organization_id;
      }
    }

    if (mergedChanges.has('gitUrl')) {
      if (isCloudAgentManagedSession) {
        // Compatibility: old Cloud Agent rows can start without git_url; remove this heal only after no old worker or null root row remains.
        const inputGitUrl = updates.git_url;
        if (!(inputGitUrl != null && currentRow.gitUrl == null)) {
          delete updates.git_url;
        }
      }
      if (updates.git_url !== undefined) {
        if (updates.git_url === currentMetadata.git_url) {
          delete updates.git_url;
        } else {
          gitUrlWriteApplied = true;
        }
      }
    }

    if (updates.git_branch !== undefined && updates.git_branch === currentMetadata.git_branch) {
      delete updates.git_branch;
    }

    // PR-link evidence gate (never fuzzy): a link whose URL names a repo other
    // than the session's effective repo is a guess, not evidence. Drop the whole
    // link and its head fields so nothing is stored; a mismatch must never be
    // overwritten by a later branch-only cache row. The effective repo is the
    // git_url this write will store, else the stored one; the effective PR URL
    // is the one this write carries, else the stored one (so a head-only update
    // is still checked against the existing link).
    if (hasPrLinkChange(mergedChanges)) {
      const effectiveGitUrl =
        updates.git_url !== undefined ? updates.git_url : currentMetadata.git_url;
      const effectivePrUrl = updates.pr_url !== undefined ? updates.pr_url : currentMetadata.pr_url;
      if (effectivePrUrl != null && !prUrlMatchesGitUrl(effectivePrUrl, effectiveGitUrl)) {
        console.warn('Dropping session PR link whose repository does not match the session', {
          kiloUserId,
          sessionId,
        });
        for (const key of PR_LINK_CHANGE_KEYS) {
          delete updates[PR_LINK_UPDATE_COLUMNS[key]];
        }
        delete updates.pr_link_verified_at;
      } else {
        // Duplicate deliveries of the same link/head fields are no-ops; only an actual
        // link change invalidates prior verification evidence.
        let prLinkChanged = false;
        for (const key of PR_LINK_CHANGE_KEYS) {
          const column = PR_LINK_UPDATE_COLUMNS[key];
          if (updates[column] === undefined) continue;
          if (updates[column] === currentMetadata[column]) {
            delete updates[column];
          } else {
            prLinkChanged = true;
          }
        }
        if (prLinkChanged) {
          updates.pr_link_verified_at = null;
          prLinkWriteApplied = true;
        } else {
          delete updates.pr_link_verified_at;
        }
      }
    }

    // Changing git_url invalidates any prior PR-link verification because the stored evidence
    // was checked against the previous repository URL.
    if (gitUrlWriteApplied) {
      updates.pr_link_verified_at = null;
    }

    if (organizationIdWriteApplied && updates.organization_id !== currentMetadata.organization_id) {
      updates.briefing_excerpt = null;
      updates.briefing_excerpt_scope_changed_at = new Date().toISOString();
    }

    let persistedRow: SessionEventDbRow | null = null;
    if (Object.keys(updates).length > 0) {
      const [updatedRow] = await tx
        .update(cli_sessions_v2)
        .set(updates)
        .where(
          and(
            eq(cli_sessions_v2.session_id, sessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId)
          )
        )
        .returning(sessionEventRowColumns);
      if (updatedRow) persistedRow = updatedRow;
    }

    // Use the reported branch even when the session row already matches it: a failed
    // workspace-checkout write is retried by the next duplicate branch report.
    const incomingGitBranch = branchReported ? (mergedChanges.get('gitBranch') ?? null) : undefined;
    const effectiveGitUrl =
      updates.git_url !== undefined ? updates.git_url : currentMetadata.git_url;
    if (
      expectedOrganizationId === undefined &&
      currentRow.worktreeId &&
      effectiveGitUrl &&
      incomingGitBranch
    ) {
      workspaceCheckout = {
        worktreeId: currentRow.worktreeId,
        gitUrl: effectiveGitUrl,
        gitBranch: incomingGitBranch,
      };
    }

    const currentParentSessionId = currentRow.parentSessionId ?? null;
    if (parentSessionId !== undefined) {
      if (currentRow.cloudAgentSessionId != null) {
        console.warn('Refusing Cloud Agent root parent metadata write', {
          kiloUserId,
          sessionId,
        });
      } else if (hasCloudAgentSessionScope) {
        if (parentSessionId === null) {
          console.warn('Refusing invalid Cloud Agent session scope parent metadata write', {
            kiloUserId,
            sessionId,
          });
        } else if (parentSessionId !== sessionId && parentSessionId !== currentParentSessionId) {
          if (sessionScopeRootLocked) {
            const [parent] = await tx
              .select({ sessionId: cli_sessions_v2.session_id })
              .from(cli_sessions_v2)
              .where(
                and(
                  eq(cli_sessions_v2.session_id, parentSessionId),
                  eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                  eq(cli_sessions_v2.cloud_agent_session_scope_id, cloudAgentSessionScopeId)
                )
              )
              .limit(1);
            const cycleResult = parent
              ? await tx.execute<{ creates_cycle: boolean }>(sql`
                  WITH RECURSIVE descendants(session_id) AS (
                    SELECT ${cli_sessions_v2.session_id}
                    FROM ${cli_sessions_v2}
                    WHERE ${cli_sessions_v2.parent_session_id} = ${sessionId}
                      AND ${cli_sessions_v2.kilo_user_id} = ${kiloUserId}
                    UNION
                    SELECT child.session_id
                    FROM ${cli_sessions_v2} child
                    INNER JOIN descendants d ON child.parent_session_id = d.session_id
                    WHERE child.kilo_user_id = ${kiloUserId}
                  )
                  SELECT EXISTS(
                    SELECT 1 FROM descendants WHERE session_id = ${parentSessionId}
                  ) AS creates_cycle
                `)
              : null;
            if (parent && !cycleResult?.rows[0]?.creates_cycle) {
              const [updatedRow] = await tx
                .update(cli_sessions_v2)
                .set({ parent_session_id: parentSessionId })
                .where(
                  and(
                    eq(cli_sessions_v2.session_id, sessionId),
                    eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                    sql`${cli_sessions_v2.parent_session_id} IS DISTINCT FROM ${parentSessionId}`
                  )
                )
                .returning(sessionEventRowColumns);
              if (updatedRow) {
                persistedRow = updatedRow;
                parentSessionIdWriteApplied = true;
              }
            }
          } else {
            console.warn('Refusing Cloud Agent reparent without a session scope root', {
              kiloUserId,
              sessionId,
              cloudAgentSessionScopeId,
            });
          }
        }
      } else if (parentSessionId === currentParentSessionId) {
        // Identical parent lineage on the locked row is a no-op.
      } else if (parentSessionId && parentSessionId !== sessionId) {
        const parentRows = await tx
          .select({ session_id: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.session_id, parentSessionId),
              eq(cli_sessions_v2.kilo_user_id, kiloUserId)
            )
          )
          .limit(1);

        if (parentRows[0]) {
          const [updatedRow] = await tx
            .update(cli_sessions_v2)
            .set({ parent_session_id: parentSessionId })
            .where(
              and(
                eq(cli_sessions_v2.session_id, sessionId),
                eq(cli_sessions_v2.kilo_user_id, kiloUserId),
                sql`${cli_sessions_v2.parent_session_id} IS DISTINCT FROM ${parentSessionId}`
              )
            )
            .returning(sessionEventRowColumns);
          if (updatedRow) {
            persistedRow = updatedRow;
            parentSessionIdWriteApplied = true;
          }
        }
      } else if (parentSessionId === null) {
        const [updatedRow] = await tx
          .update(cli_sessions_v2)
          .set({ parent_session_id: null })
          .where(
            and(
              eq(cli_sessions_v2.session_id, sessionId),
              eq(cli_sessions_v2.kilo_user_id, kiloUserId),
              sql`${cli_sessions_v2.parent_session_id} IS DISTINCT FROM ${parentSessionId}`
            )
          )
          .returning(sessionEventRowColumns);
        if (updatedRow) {
          persistedRow = updatedRow;
          parentSessionIdWriteApplied = true;
        }
      }
    }

    // Refused org/parent/title claims must not emit phantom session.updated events.
    // A reported branch always notifies, even when Postgres already stores the same
    // branch: Cloud Agent writes the branch directly and relies on ingest's
    // session.updated to refresh the open browser chat.
    const changedNonStatus =
      titleWriteApplied ||
      updates.created_on_platform !== undefined ||
      organizationIdWriteApplied ||
      gitUrlWriteApplied ||
      branchReported ||
      prLinkWriteApplied ||
      parentSessionIdWriteApplied;

    if (!persistedRow && !branchReported) return null;
    const notificationRow = persistedRow ?? currentSessionRow;
    if (!changedNonStatus && !statusChange.changed && !liveSummaryWriteApplied) return null;

    const organizationId = notificationRow.organization_id;
    if (
      organizationId !== null &&
      organizationId !== verifiedOrganizationId &&
      !(await hasEffectiveOrganizationAccess(tx, { kiloUserId, organizationId }))
    ) {
      return null;
    }
    notificationsAllowed = true;

    if (!changedNonStatus && !statusChange.changed) return null;

    return {
      changedNonStatus,
      changedStatus: statusChange.changed,
      previousStatus: statusChange.previousStatus,
      session: mapSessionEventRow(notificationRow),
    };
  });

  if (workspaceCheckout) {
    // After commit: worktree deletion locks the worktree before its sessions,
    // so writing it while holding the session row lock could deadlock.
    await recordWorkspaceCheckout(db, kiloUserId, workspaceCheckout);
  }

  if (organizationIdWriteApplied) {
    try {
      await getSessionAccessCacheDO(env, { kiloUserId }).remove(sessionId);
    } catch (error) {
      console.error('Failed to invalidate session access after organization scope change', {
        kiloUserId,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (organizationIdWriteApplied || parentSessionIdWriteApplied) {
    try {
      const connection = getUserConnectionDO(env, { kiloUserId });
      if (typeof connection.invalidatePersonalRelayLineage === 'function') {
        await connection.invalidatePersonalRelayLineage();
      }
    } catch (error) {
      console.error('Failed to invalidate personal relay lineage after ancestry change', {
        kiloUserId,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // The session card reads the summary from the row. A status change refreshes the cards below;
  // a summary change under an unchanged status refreshes only a card that follows this session,
  // as the Kilo v1 summary write does.
  if (notificationsAllowed && liveSummaryWriteApplied && !notification?.changedStatus) {
    const delivery = refreshGlanceableSessions(env, {
      userId: kiloUserId,
      cliSessionIds: [sessionId],
      cardFollowSessionIds: [sessionId],
    });
    if (ctx) ctx.waitUntil(delivery);
    else await delivery;
  }

  if (!notification) return;

  if (notification.changedNonStatus) {
    notifyUserSessionEvent(
      env,
      kiloUserId,
      {
        type: 'session.updated',
        data: {
          source: 'v2',
          session: notification.session,
          changedAt: notification.session.updatedAt,
        },
      },
      ctx
    );
  }
  if (notification.changedStatus) {
    notifyUserSessionEvent(
      env,
      kiloUserId,
      {
        type: 'session.status.updated',
        data: {
          source: 'v2',
          session: notification.session,
          previousStatus: notification.previousStatus,
          status: notification.session.status,
          statusUpdatedAt: notification.session.statusUpdatedAt,
          changedAt: notification.session.updatedAt,
        },
      },
      ctx
    );
    if (notification.session.parentSessionId === null) {
      // The transaction has committed, so the snapshot route reads the new status.
      const delivery = refreshGlanceableSessions(env, {
        userId: kiloUserId,
        cliSessionIds: [sessionId],
        // A permission wait appearing or clearing gates the Approve control on
        // the locked/background surfaces, so it must not wait for the shared
        // delivery window. This caller is the one that saw the previous status.
        approvalChangedSessionIds:
          notification.previousStatus === 'permission' ||
          notification.session.status === 'permission'
            ? [sessionId]
            : [],
      });
      if (ctx) ctx.waitUntil(delivery);
      else await delivery;
    }
  }
}

export async function flushPartialMetadataChanges(
  env: Env,
  params: {
    r2Key: string;
    kiloUserId: string;
    sessionId: string;
    expectedOrganizationId?: string | null;
  },
  mergedChanges: Map<string, string | null>,
  ctx: { waitUntil(promise: Promise<unknown>): void }
): Promise<void> {
  if (mergedChanges.size === 0) return;
  try {
    if (params.expectedOrganizationId === undefined) {
      await applyMetadataChanges(env, params.kiloUserId, params.sessionId, mergedChanges, ctx);
    } else {
      await applyMetadataChanges(
        env,
        params.kiloUserId,
        params.sessionId,
        mergedChanges,
        ctx,
        undefined,
        undefined,
        params.expectedOrganizationId
      );
    }
  } catch (err) {
    console.error({
      event: 'partial_metadata_flush_failed',
      r2Key: params.r2Key,
      sessionId: params.sessionId,
      ...dbFailureFields('partial_metadata_flush_write', err),
    });
  }
}

/**
 * Clear a stored attention status, or a busy status older than
 * `CLI_DISCONNECT_STALE_BUSY_WINDOW_MS`, when the owning CLI disconnects.
 *
 * Only rows currently in `question`/`permission`, or `busy` rows whose
 * `status_updated_at` is at least `CLI_DISCONNECT_STALE_BUSY_WINDOW_MS` old, are
 * updated (to `retry`). Uses a conditional write so concurrent non-attention
 * updates are not overwritten. Emits `session.status.updated` via the metadata
 * path only — never enters the ingest completion pipeline, so no "Task
 * completed" push can fire. A cleared `permission` also asks for an
 * approval-exempt glanceable refresh: the Approve control must disappear here,
 * ten minutes after the CLI that held it left. The producer cursor
 * (`status_transition_id`) is left untouched, so a delayed producer transition
 * newer than that cursor still applies over this server reset.
 */
export async function resetAttentionStatusOnCliDisconnect(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  ctx?: { waitUntil(promise: Promise<unknown>): void }
): Promise<void> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const statusUpdatedAt = new Date().toISOString();
  const cutoff = new Date(Date.now() - CLI_DISCONNECT_STALE_BUSY_WINDOW_MS).toISOString();
  // A busy row is only eligible once its own status write is at least the window
  // old, so a live CLI's recent write (or a just-re-attached CLI's) is never
  // consumed. A busy row with `status_updated_at IS NULL` is left alone: nothing
  // can prove it stale. That case is unreachable in production — every writer of
  // `status` stamps `status_updated_at` together (`computeSessionMetadataUpdates`)
  // and no insert sets `status` — so the null branch is only a safety net.
  const eligible = (
    status: string | null,
    statusUpdatedAtValue: string | null | undefined
  ): boolean =>
    isNeedsInputStatus(status) ||
    (status === 'busy' &&
      statusUpdatedAtValue != null &&
      new Date(statusUpdatedAtValue).getTime() <= new Date(cutoff).getTime());

  const notification = await db.transaction(async tx => {
    const [statusRow] = await tx
      .select({
        status: cli_sessions_v2.status,
        statusUpdatedAt: cli_sessions_v2.status_updated_at,
      })
      .from(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, kiloUserId))
      )
      .limit(1)
      .for('update');

    if (!statusRow) return null;

    const previousStatus = SessionStatusSchema.nullable().parse(statusRow.status);
    if (!eligible(previousStatus, statusRow.statusUpdatedAt)) return null;

    await tx
      .update(cli_sessions_v2)
      .set({
        status: CLI_DISCONNECT_ATTENTION_RESET_STATUS,
        status_updated_at: statusUpdatedAt,
      })
      .where(
        and(
          eq(cli_sessions_v2.session_id, sessionId),
          eq(cli_sessions_v2.kilo_user_id, kiloUserId),
          // Re-check in WHERE so a concurrent non-eligible write wins.
          or(
            inArray(cli_sessions_v2.status, [...NEEDS_INPUT_ATTENTION_KINDS]),
            and(
              eq(cli_sessions_v2.status, 'busy'),
              isNotNull(cli_sessions_v2.status_updated_at),
              sql`${cli_sessions_v2.status_updated_at} <= ${cutoff}::timestamptz`
            )
          )
        )
      );

    const [persistedRow] = await tx
      .select({
        session_id: cli_sessions_v2.session_id,
        created_at: cli_sessions_v2.created_at,
        updated_at: cli_sessions_v2.updated_at,
        title: cli_sessions_v2.title,
        created_on_platform: cli_sessions_v2.created_on_platform,
        organization_id: cli_sessions_v2.organization_id,
        git_url: cli_sessions_v2.git_url,
        git_branch: cli_sessions_v2.git_branch,
        parent_session_id: cli_sessions_v2.parent_session_id,
        cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
        status: cli_sessions_v2.status,
        status_updated_at: cli_sessions_v2.status_updated_at,
      })
      .from(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, kiloUserId))
      )
      .limit(1);

    if (!persistedRow) return null;
    if (persistedRow.status !== CLI_DISCONNECT_ATTENTION_RESET_STATUS) return null;
    if (
      persistedRow.organization_id !== null &&
      !(await hasEffectiveOrganizationAccess(tx, {
        kiloUserId,
        organizationId: persistedRow.organization_id,
      }))
    ) {
      return null;
    }

    return {
      previousStatus,
      session: mapSessionEventRow(persistedRow),
    };
  });

  if (!notification) return;

  notifyUserSessionEvent(
    env,
    kiloUserId,
    {
      type: 'session.status.updated',
      data: {
        source: 'v2',
        session: notification.session,
        previousStatus: notification.previousStatus,
        status: notification.session.status,
        statusUpdatedAt: notification.session.statusUpdatedAt,
        changedAt: notification.session.updatedAt,
      },
    },
    ctx
  );

  if (notification.previousStatus === 'permission') {
    // This is the deferred half of a CLI disconnect: the live session left the
    // aggregate when the socket closed, but a session that stays
    // snapshot-visible (a cloud agent, whose row is merged from Postgres rather
    // than the live list) kept showing the permission the whole absence window.
    // The Approve control gates on `permission`, so clearing it must not wait
    // for the shared delivery window — the same exemption an in-band
    // `permission -> busy` move gets in `applyMetadataChanges`.
    const delivery = refreshGlanceableSessions(env, {
      userId: kiloUserId,
      cliSessionIds: [sessionId],
      approvalChangedSessionIds: [sessionId],
    });
    if (ctx) ctx.waitUntil(delivery);
    else await delivery;
  }
}
