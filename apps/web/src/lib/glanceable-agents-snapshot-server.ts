import 'server-only';
import {
  buildGlanceableSnapshot,
  pickFrontApprovableSession,
  type GlanceableAgentsSnapshot,
  type SessionCardSource,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { timestampToIso } from '@kilocode/app-shared/utils';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  homeWidgetRefreshAt,
  type HomeWidgetResponse,
  type HomeWidgetSessionRow,
} from '@kilocode/app-shared/home-widget';
import { cli_sessions_v2, cloud_agent_worktrees, user_activity_tokens } from '@kilocode/db/schema';
import { createSessionAssociatedPr } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { SESSION_LIVE_ACTIVITY_MAX_AGE_MS } from '@kilocode/notifications/schemas';
import {
  sessionIdSchema as kiloSessionIdSchema,
  sessionLiveSummarySchema,
  type SessionLiveSummary,
} from '@kilocode/session-ingest-contracts';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';

import { type ActiveSession, listActiveSessions } from '@/lib/active-sessions-list';
import {
  readCloudAgentWidgetApprovalKey,
  readCloudAgentWidgetApprovalKeys,
  type CloudAgentWidgetApprovalTarget,
} from '@/lib/cloud-agent-next/cloud-agent-internal-api';

type HomeWidgetScope = { userId: string; organizationId: string | null };

/**
 * Tenant-specialized joined-workspace PR lookups for the followed-session read.
 * The scope always resolves to personal or one organization, so the tenant is
 * statically known and the worktree is joined once by the caller.
 */
const joinedUserSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'user',
});
const joinedOrganizationSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'organization',
});

function logApprovalIdentityUnavailable(error: unknown): void {
  console.warn(
    '[home-widget] approval identity unavailable:',
    error instanceof Error ? error.name : 'unknown'
  );
}

/**
 * The cloud-agent session id bound to one scoped control-plane session. This is
 * the only front DB lookup in the snapshot; every other followed card reuses
 * the id from its stored-row projection instead of asking again per card.
 */
async function readCloudAgentSessionId(
  scope: HomeWidgetScope,
  kiloSessionId: string
): Promise<string | null> {
  const [row] = await db
    .select({ cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, scope.userId),
        scope.organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, scope.organizationId)
      )
    )
    .limit(1);
  return row?.cloudAgentSessionId ?? null;
}

/**
 * SHA-256 binding of one approvable permission and its command, both null on
 * any failure. The cloud session id is already scoped (the front lookup or the
 * followed-session stored row), and the Worker re-checks that scope before
 * reading the Session DO's stored pending set (no sandbox wake). Any failure
 * drops only the identity: counts and titles stay valid and nothing is
 * fabricated. Logs carry no session, permission or user ids.
 */
async function readApprovalForKey(
  scope: HomeWidgetScope,
  kiloSessionId: string,
  cloudAgentSessionId: string | null | undefined,
  signal: AbortSignal | undefined
): Promise<{ approvalKey: string | null; command: string | null }> {
  // A remote CLI session has no cloud pending set; the app owns its approval.
  if (!cloudAgentSessionId) return { approvalKey: null, command: null };
  try {
    return await readCloudAgentWidgetApprovalKey(
      { ...scope, kiloSessionId, cloudAgentSessionId },
      signal
    );
  } catch (error) {
    logApprovalIdentityUnavailable(error);
    return { approvalKey: null, command: null };
  }
}

async function readApproval(
  scope: HomeWidgetScope,
  front: ActiveSession,
  signal: AbortSignal | undefined
): Promise<{ approvalKey: string | null; command: string | null }> {
  try {
    const cloudAgentSessionId = front.cloudAgentSessionId
      ? front.cloudAgentSessionId
      : await readCloudAgentSessionId(scope, front.id);
    return await readApprovalForKey(scope, front.id, cloudAgentSessionId, signal);
  } catch (error) {
    logApprovalIdentityUnavailable(error);
    return { approvalKey: null, command: null };
  }
}

type ScopeRead = {
  sessions: ActiveSession[];
  front: ActiveSession | null;
  frontApproval: { approvalKey: string | null; command: string | null };
  rows: HomeWidgetSessionRow[];
  now: number;
};

async function readScope(
  { userId, organizationId }: HomeWidgetScope,
  signal: AbortSignal | undefined
): Promise<ScopeRead> {
  const { sessions } = await listActiveSessions({
    userId,
    organizationId,
    includeCloudAgentSessions: true,
    requireCompleteSnapshot: true,
    signal,
  });
  const front = pickFrontApprovableSession(sessions);
  const frontApproval =
    front === null
      ? { approvalKey: null, command: null }
      : await readApproval({ userId, organizationId }, front, signal);
  const rows: HomeWidgetSessionRow[] =
    frontApproval.approvalKey === null
      ? sessions
      : sessions.map(row =>
          row === front ? { ...row, approvalKey: frontApproval.approvalKey } : row
        );
  return { sessions, front, frontApproval, rows, now: Date.now() };
}

function homeWidgetResponse(
  { userId, organizationId }: HomeWidgetScope,
  { rows, now }: ScopeRead
): HomeWidgetResponse {
  const data = buildHomeWidgetData({ sessions: rows, userId, organizationId, now });
  return {
    ...data,
    home: buildHomeWidgetPresentation(data, now),
    refreshAt: homeWidgetRefreshAt(data, now),
    presentationTimeline: buildHomeWidgetPresentationTimeline(data, now),
  };
}

/**
 * Authorized callers only. Home details and counts use one complete read.
 * `signal` stops the upstream fetches when the caller's deadline expires.
 */
export async function buildHomeWidgetResponseForUser(
  scope: HomeWidgetScope,
  signal?: AbortSignal
): Promise<HomeWidgetResponse> {
  return homeWidgetResponse(scope, await readScope(scope, signal));
}

/**
 * The facts of one followed session that its session card shows. `row` is
 * null when the session is gone or no longer in this scope: the card must end
 * at once. A session that exists but left the active list reads as `idle`.
 */
export type GlanceableSessionCardSource = SessionCardSource;

export type GlanceableDelivery = {
  /** Every session in the scope: the Home widget and the data-only wakes. */
  response: HomeWidgetResponse;
  /** Only the sessions no session card follows: the aggregate Live Activity. */
  liveActivitySnapshot: GlanceableAgentsSnapshot;
  sessionCards: GlanceableSessionCardSource[];
};

/**
 * The pull request states the session card reports as "Pull request opened".
 * `unknown` is a link GitHub verified whose state the webhook has not synced
 * yet: the session just opened it.
 */
const LIVE_PR_STATES = new Set(['open', 'draft', 'unknown']);

/**
 * True when the session's pull request is worth telling the user about. A
 * stored link nobody verified never counts.
 */
export function isSessionCardPrOpened(pr: { verified: boolean; state: string | null }): boolean {
  return pr.verified && LIVE_PR_STATES.has(pr.state ?? 'unknown');
}

function liveSummaryOrNull(value: unknown): SessionLiveSummary | null {
  const parsed = sessionLiveSummarySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

type StoredFollowedSession = {
  sessionId: string;
  title: string | null;
  statusUpdatedAt: string | null;
  updatedAt: string;
  summary: SessionLiveSummary | null;
  lastActivityAt: string | null;
  costMicrodollars: number | null;
  createdAt: string;
  prVerifiedAt: string | null;
  prState: string | null;
  prFromWorkspace: boolean | null;
  cloudAgentSessionId: string | null;
};

async function readStoredFollowedSessions(
  scope: HomeWidgetScope,
  ids: readonly string[]
): Promise<StoredFollowedSession[]> {
  const sessionAssociatedPr =
    scope.organizationId === null
      ? joinedUserSessionAssociatedPr
      : joinedOrganizationSessionAssociatedPr;
  return await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      title: cli_sessions_v2.title,
      statusUpdatedAt: cli_sessions_v2.status_updated_at,
      updatedAt: cli_sessions_v2.updated_at,
      summary: cli_sessions_v2.live_summary,
      lastActivityAt: cli_sessions_v2.last_activity_at,
      costMicrodollars: cli_sessions_v2.total_cost_microdollars,
      createdAt: cli_sessions_v2.created_at,
      prVerifiedAt: cli_sessions_v2.pr_link_verified_at,
      // Null when no verified link joins a cache row, or the cache has
      // not synced the pull request yet.
      prState: sessionAssociatedPr.pr_state,
      prFromWorkspace: sessionAssociatedPr.pr_from_workspace,
      // Reused for every non-front permission card instead of a per-card
      // scoped lookup; it never leaves this server module.
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      and(
        eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
        isNull(cloud_agent_worktrees.deletion_started_at)
      )
    )
    .leftJoinLateral(sessionAssociatedPr, sql`true`)
    .where(
      and(
        inArray(cli_sessions_v2.session_id, ids),
        eq(cli_sessions_v2.kilo_user_id, scope.userId),
        scope.organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, scope.organizationId)
      )
    );
}

type PendingSessionCard = {
  sessionId: string;
  row: GlanceableSessionCardSource['row'];
  approvalTargetKey: string | null;
};

async function readSessionCards(
  scope: HomeWidgetScope,
  followed: ReadonlySet<string>,
  read: ScopeRead,
  stored: readonly StoredFollowedSession[],
  signal: AbortSignal | undefined
): Promise<GlanceableSessionCardSource[]> {
  const ids = [...followed];
  const listed = new Map(read.sessions.map(row => [row.id, row]));
  const storedById = new Map(stored.map(row => [row.sessionId, row]));
  const targets = new Map<string, CloudAgentWidgetApprovalTarget>();
  const cards: PendingSessionCard[] = [];

  for (const sessionId of ids) {
    const row = listed.get(sessionId);
    const kept = storedById.get(sessionId);
    if (row === undefined && kept === undefined) {
      cards.push({ sessionId, row: null, approvalTargetKey: null });
      continue;
    }
    const summary = liveSummaryOrNull(kept?.summary);
    const lastActivityAt = timestampToIso(row?.lastActivityAt ?? kept?.lastActivityAt ?? null);
    const costMicrodollars = row?.totalCostMicrodollars ?? kept?.costMicrodollars ?? null;
    const startedAt = timestampToIso(row?.createdAt ?? kept?.createdAt ?? null);
    // A listed row's `associatedPr` is present only for a verified link.
    const prOpened =
      row?.associatedPr === undefined
        ? isSessionCardPrOpened({
            verified: (kept?.prVerifiedAt ?? null) !== null || kept?.prFromWorkspace === true,
            state: kept?.prState ?? null,
          })
        : isSessionCardPrOpened({ verified: true, state: row.associatedPr.state });
    if (row === undefined) {
      // No open run or live connection holds it any more: the agent finished.
      cards.push({
        sessionId,
        row: {
          title: kept?.title ?? null,
          status: 'idle',
          statusUpdatedAt:
            timestampToIso(kept?.statusUpdatedAt ?? null) ??
            timestampToIso(kept?.updatedAt ?? null),
          scheduledAt: null,
          approvalKey: null,
          summary,
          permissionCommand: null,
          lastActivityAt,
          costMicrodollars,
          startedAt,
          prOpened,
        },
        approvalTargetKey: null,
      });
      continue;
    }

    // The approval identity is read only on a waiting permission and the
    // command comes from that same request the key binds. The front card's
    // identity was already read alongside the scope; every other followed
    // permission card is resolved together in one batch below.
    let approval: { approvalKey: string | null; command: string | null } = {
      approvalKey: null,
      command: null,
    };
    let approvalTargetKey: string | null = null;
    if (row.status === 'permission') {
      if (row === read.front) {
        approval = read.frontApproval;
      } else {
        const cloudAgentSessionId = row.cloudAgentSessionId ?? kept?.cloudAgentSessionId;
        // The Worker rejects a whole batch when any entry fails its session-id
        // schema, so retired or malformed ids stay out of the shared request
        // instead of dropping every sibling identity with a 400.
        if (
          cloudAgentSessionId &&
          SESSION_ID_RE.test(cloudAgentSessionId) &&
          kiloSessionIdSchema.safeParse(row.id).success
        ) {
          approvalTargetKey = `${row.id}\u0000${cloudAgentSessionId}`;
          if (!targets.has(approvalTargetKey)) {
            targets.set(approvalTargetKey, { kiloSessionId: row.id, cloudAgentSessionId });
          }
        }
      }
    }
    cards.push({
      sessionId,
      row: {
        title: row.title,
        status: row.status,
        statusUpdatedAt:
          timestampToIso(row.statusUpdatedAt ?? null) ??
          timestampToIso(kept?.statusUpdatedAt ?? null),
        scheduledAt: row.scheduledAt ?? null,
        approvalKey: approval.approvalKey,
        summary,
        permissionCommand: approval.command,
        lastActivityAt,
        costMicrodollars,
        startedAt,
        prOpened,
      },
      approvalTargetKey,
    });
  }

  const approvalsByTarget = new Map<
    string,
    { approvalKey: string | null; command: string | null }
  >();
  if (targets.size > 0) {
    try {
      const approvals = await readCloudAgentWidgetApprovalKeys(
        { ...scope, sessions: [...targets.values()] },
        signal
      );
      const targetKeys = [...targets.keys()];
      for (let index = 0; index < targetKeys.length; index += 1) {
        const targetKey = targetKeys[index];
        const approval = approvals[index];
        if (targetKey !== undefined && approval !== undefined) {
          approvalsByTarget.set(targetKey, approval);
        }
      }
    } catch (error) {
      // The batch is optional enrichment: dropping only non-front approval
      // identities keeps counts, titles, and card rows valid.
      logApprovalIdentityUnavailable(error);
    }
  }

  return cards.map(({ sessionId, row, approvalTargetKey }) => {
    if (row === null || approvalTargetKey === null) return { sessionId, row };
    const approval = approvalsByTarget.get(approvalTargetKey);
    if (approval === undefined) return { sessionId, row };
    return {
      sessionId,
      row: {
        ...row,
        approvalKey: approval.approvalKey,
        permissionCommand: approval.command,
      },
    };
  });
}

/**
 * Background delivery read for the notifications service. One session read
 * builds the Home response, the aggregate card counts without the followed
 * sessions (spec "Aggregate card coexistence"), and the card facts of each
 * followed session. Authorized callers only.
 */
export async function buildGlanceableDeliveryForUser(
  scope: HomeWidgetScope,
  signal?: AbortSignal
): Promise<GlanceableDelivery> {
  // The followed-token read and its scoped stored-row read do not depend on the
  // front approval HTTP call, so they start alongside `readScope` instead of
  // queueing behind it.
  const readPromise = readScope(scope, signal);
  const followedPromise = (async () => {
    const tokens = await db
      .select({ sessionId: user_activity_tokens.session_id })
      .from(user_activity_tokens)
      .where(
        and(
          eq(user_activity_tokens.user_id, scope.userId),
          scope.organizationId === null
            ? isNull(user_activity_tokens.organization_id)
            : eq(user_activity_tokens.organization_id, scope.organizationId),
          isNull(user_activity_tokens.superseded_at),
          isNotNull(user_activity_tokens.session_id),
          or(
            // ActivityKit ends a card at its maximum lifetime; an older row
            // follows nothing. The notifications service deletes such rows.
            and(
              eq(user_activity_tokens.kind, 'ios_session_activity'),
              gt(
                user_activity_tokens.created_at,
                sql`now() - make_interval(secs => ${SESSION_LIVE_ACTIVITY_MAX_AGE_MS / 1000})`
              )
            ),
            // An Android follow has no system time limit; it lasts until the
            // user unfollows or dismisses the notification, or the card ends.
            eq(user_activity_tokens.kind, 'android_session_ongoing')
          )
        )
      );
    const followed = new Set(
      tokens.flatMap(row => (row.sessionId === null ? [] : [row.sessionId]))
    );
    const ids = [...followed];
    const stored = ids.length === 0 ? [] : await readStoredFollowedSessions(scope, ids);
    return { followed, stored };
  })();
  const [read, { followed, stored }] = await Promise.all([readPromise, followedPromise]);
  const response = homeWidgetResponse(scope, read);
  if (followed.size === 0) {
    return { response, liveActivitySnapshot: response.snapshot, sessionCards: [] };
  }
  return {
    response,
    liveActivitySnapshot: buildGlanceableSnapshot({
      sessions: read.sessions.filter(row => !followed.has(row.id)),
      userId: scope.userId,
      organizationId: scope.organizationId,
      now: read.now,
    }),
    sessionCards: await readSessionCards(scope, followed, read, stored, signal),
  };
}
