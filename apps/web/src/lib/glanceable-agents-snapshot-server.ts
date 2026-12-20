import 'server-only';
import {
  buildGlanceableSnapshot,
  isApprovableGlanceableStatus,
  type GlanceableAgentsSnapshot,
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
import { cli_sessions_v2, user_activity_tokens } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { SESSION_LIVE_ACTIVITY_MAX_AGE_MS } from '@kilocode/notifications/schemas';
import {
  sessionLiveSummarySchema,
  type SessionLiveSummary,
} from '@kilocode/session-ingest-contracts';
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';

import { type ActiveSession, listActiveSessions } from '@/lib/active-sessions-list';
import {
  readCloudAgentWidgetApprovalKey,
  readCloudAgentWidgetApprovalKeys,
  type CloudAgentWidgetApproval,
} from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { sessionAssociatedPr } from '@/lib/session-associated-pr';

type HomeWidgetScope = { userId: string; organizationId: string | null };

/**
 * The permission row the widget offers Approve for: the `permission` row with
 * the earliest usable `statusUpdatedAt`, timestamp-less rows last, list order
 * breaking ties. Mirrors mobile `pickFrontApprovableSession`, so the key binds
 * the row the app re-validates against. The eligibility test is the shared
 * `isApprovableGlanceableStatus` rule, so this picker, the `needsApproval`
 * count and the Home widget's approving row cannot drift.
 */
function pickFrontPermissionRow(sessions: readonly ActiveSession[]): ActiveSession | null {
  let front: ActiveSession | null = null;
  let frontAt: number | null = null;
  for (const row of sessions) {
    if (!isApprovableGlanceableStatus(row.status)) continue;
    const parsed = row.statusUpdatedAt === undefined ? Number.NaN : Date.parse(row.statusUpdatedAt);
    const at = Number.isNaN(parsed) ? null : parsed;
    if (front === null || (at !== null && (frontAt === null || at < frontAt))) {
      front = row;
      frontAt = at;
    }
  }
  return front;
}

/**
 * SHA-256 binding of the one approvable permission and its command, both null
 * on any failure. The cloud session lookup is scoped to the same user and
 * organization as the counts, and the Worker re-checks that scope before
 * reading the Session DO's stored pending set (no sandbox wake). Any failure
 * drops only the identity: counts and titles stay valid and nothing is
 * fabricated. Logs carry no session, permission or user ids.
 */
async function readApproval(
  scope: HomeWidgetScope,
  front: ActiveSession,
  signal: AbortSignal | undefined
): Promise<{ approvalKey: string | null; command: string | null }> {
  try {
    const [row] = await db
      .select({ cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, front.id),
          eq(cli_sessions_v2.kilo_user_id, scope.userId),
          scope.organizationId === null
            ? isNull(cli_sessions_v2.organization_id)
            : eq(cli_sessions_v2.organization_id, scope.organizationId)
        )
      )
      .limit(1);
    // A remote CLI session has no cloud pending set; the app owns its approval.
    if (!row?.cloudAgentSessionId) return { approvalKey: null, command: null };
    return await readCloudAgentWidgetApprovalKey(
      {
        ...scope,
        kiloSessionId: front.id,
        cloudAgentSessionId: row.cloudAgentSessionId,
      },
      signal
    );
  } catch (error) {
    console.warn(
      '[home-widget] approval identity unavailable:',
      error instanceof Error ? error.name : 'unknown'
    );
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
  const front = pickFrontPermissionRow(sessions);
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
export type GlanceableSessionCardSource = {
  sessionId: string;
  row: {
    title: string | null;
    status: string;
    statusUpdatedAt: string | null;
    scheduledAt: string | null;
    approvalKey: string | null;
    /** The stored per-session summary, parsed; null when absent or invalid. */
    summary: SessionLiveSummary | null;
    /** The pending request's command, on a `permission` status only. */
    permissionCommand: string | null;
    lastActivityAt: string | null;
    costMicrodollars: number | null;
    startedAt: string | null;
    prOpened: boolean;
  } | null;
};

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

async function readStoredSessionCards(scope: HomeWidgetScope, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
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
    })
    .from(cli_sessions_v2)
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

type StoredSessionCardRow = Awaited<ReturnType<typeof readStoredSessionCards>>[number];

async function readSessionCards(
  scope: HomeWidgetScope,
  followed: ReadonlySet<string>,
  read: ScopeRead,
  stored: readonly StoredSessionCardRow[],
  signal: AbortSignal | undefined
): Promise<GlanceableSessionCardSource[]> {
  const ids = [...followed];
  const listed = new Map(read.sessions.map(row => [row.id, row]));
  const storedById = new Map(stored.map(row => [row.sessionId, row]));
  type PendingApproval = { sessionId: string; kiloSessionId: string; cloudAgentSessionId: string };
  const pending: PendingApproval[] = [];

  const cards = ids.map((sessionId): GlanceableSessionCardSource => {
    const row = listed.get(sessionId);
    const kept = storedById.get(sessionId);
    if (row === undefined && kept === undefined) return { sessionId, row: null };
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
      return {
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
      };
    }
    // The approval identity is read only on a waiting permission and the
    // command comes from that same request the key binds.
    let approval: CloudAgentWidgetApproval = { approvalKey: null, command: null };
    if (row.status === 'permission') {
      if (row === read.front) {
        approval = read.frontApproval;
      } else if (kept?.cloudAgentSessionId) {
        pending.push({
          sessionId,
          kiloSessionId: row.id,
          cloudAgentSessionId: kept.cloudAgentSessionId,
        });
      }
    }
    return {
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
    };
  });

  if (pending.length > 0) {
    let approvals: CloudAgentWidgetApproval[] = [];
    try {
      if (pending.length === 1) {
        const only = pending[0];
        if (only !== undefined) {
          approvals = [
            await readCloudAgentWidgetApprovalKey(
              {
                userId: scope.userId,
                organizationId: scope.organizationId,
                kiloSessionId: only.kiloSessionId,
                cloudAgentSessionId: only.cloudAgentSessionId,
              },
              signal
            ),
          ];
        }
      } else {
        approvals = await readCloudAgentWidgetApprovalKeys(
          {
            userId: scope.userId,
            organizationId: scope.organizationId,
            sessions: pending.map(item => ({
              kiloSessionId: item.kiloSessionId,
              cloudAgentSessionId: item.cloudAgentSessionId,
            })),
          },
          signal
        );
      }
    } catch (error) {
      console.warn(
        '[home-widget] approval identity unavailable:',
        error instanceof Error ? error.name : 'unknown'
      );
      approvals = pending.map(() => ({ approvalKey: null, command: null }));
    }
    const cardById = new Map(cards.map(card => [card.sessionId, card]));
    pending.forEach((item, index) => {
      const card = cardById.get(item.sessionId);
      const approval = approvals[index];
      if (card?.row == null || approval === undefined) return;
      card.row.approvalKey = approval.approvalKey;
      card.row.permissionCommand = approval.command;
    });
  }

  return cards;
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
  const followedCardsPromise = (async () => {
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
    const ids = [
      ...new Set(tokens.flatMap(row => (row.sessionId === null ? [] : [row.sessionId]))),
    ];
    // Chain the batched stored-card read straight off the followed set so it
    // runs concurrently with `listActiveSessions` and the front approval.
    return { ids, stored: await readStoredSessionCards(scope, ids) };
  })();
  const [read, followedRead] = await Promise.all([readScope(scope, signal), followedCardsPromise]);
  const followed = new Set(followedRead.ids);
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
    sessionCards: await readSessionCards(scope, followed, read, followedRead.stored, signal),
  };
}
