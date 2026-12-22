import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import {
  SESSION_LIVE_PLAN_STEP_LIMIT,
  sessionLiveSummarySchema,
} from '@kilocode/session-ingest-contracts';
import {
  BRIEFING_MAX_SESSIONS,
  BRIEFING_MAX_SNAPSHOT_BYTES,
  BRIEFING_MAX_URL_LENGTH,
  briefingReportSchema,
  redactBriefingExcerptOrDrop,
  redactBriefingTitle,
  type BriefingSource,
  type BriefingSourceMetadata,
} from '@kilocode/app-shared/agent-briefing';

export const briefingFactsSchema = briefingReportSchema.pick({
  scorecard: true,
  sessions: true,
  sources: true,
  coverage: true,
  truncated: true,
});
export type BriefingFacts = z.infer<typeof briefingFactsSchema>;

function scorecardFor(facts: BriefingFacts) {
  return {
    sessions: facts.sessions.length,
    pullRequests: new Set(
      facts.sources.filter(source => source.kind === 'pull_request').map(source => source.url)
    ).size,
    blockers: facts.sources.filter(source => source.kind === 'blocker').length,
  };
}
const completedExcerptSchema = z.object({
  messageId: z.string(),
  completedAt: z.string().datetime(),
  text: z.string(),
});
type SnapshotSession = Pick<
  typeof cli_sessions_v2.$inferSelect,
  | 'session_id'
  | 'title'
  | 'status'
  | 'last_activity_at'
  | 'briefing_excerpt'
  | 'pr_url'
  | 'pr_link_verified_at'
  | 'live_summary'
>;

export function buildBriefingSnapshot(rows: SnapshotSession[]) {
  const facts = briefingFactsSchema.parse({
    scorecard: { sessions: 0, pullRequests: 0, blockers: 0 },
    sessions: [],
    sources: [],
    coverage: { activity: 'partial', blockers: 'partial', pullRequests: 'partial' },
    truncated: rows.length > BRIEFING_MAX_SESSIONS,
  });
  for (const row of rows.slice(0, BRIEFING_MAX_SESSIONS)) {
    if (!row.last_activity_at) continue;
    const title = redactBriefingTitle(row.title ?? '');
    const url = `/cloud/sessions/${encodeURIComponent(row.session_id)}`;
    const occurredAt = new Date(row.last_activity_at).toISOString();
    const excerpt = completedExcerptSchema.safeParse(row.briefing_excerpt);
    const excerptText = excerpt.success
      ? redactBriefingExcerptOrDrop(excerpt.data.text)
      : undefined;
    const activity: BriefingSource = {
      id: `activity:${row.session_id}`,
      sessionId: row.session_id,
      kind: 'activity',
      ...(title !== undefined ? { title } : {}),
      url,
      occurredAt: excerpt.success ? new Date(excerpt.data.completedAt).toISOString() : occurredAt,
      ...(excerptText ? { excerpt: excerptText } : {}),
    };
    const sources: BriefingSource[] = [activity];
    const live = sessionLiveSummarySchema.safeParse(row.live_summary);
    const blocked =
      ['question', 'permission', 'waiting_for_input', 'error'].includes(row.status ?? '') ||
      (live.success && live.data.failure !== null);
    if (blocked)
      sources.push({
        id: `blocker:${row.session_id}`,
        sessionId: row.session_id,
        kind: 'blocker',
        url,
        occurredAt,
      });
    if (live.success && (live.data.plan || live.data.changes || live.data.failure)) {
      const metadata: BriefingSourceMetadata = {};
      if (live.data.plan) {
        // Screening can make the step longer than the field's limit or drop it, so the
        // step is withheld instead of sending a cut placeholder.
        const redacted =
          live.data.plan.current === null
            ? undefined
            : redactBriefingExcerptOrDrop(live.data.plan.current);
        metadata.plan = {
          done: live.data.plan.done,
          total: live.data.plan.total,
          current:
            redacted === undefined || redacted.length > SESSION_LIVE_PLAN_STEP_LIMIT
              ? null
              : redacted,
        };
      }
      if (live.data.changes) metadata.changes = live.data.changes;
      if (live.data.failure) metadata.failure = live.data.failure;
      sources.push({
        id: `metadata:${row.session_id}`,
        sessionId: row.session_id,
        kind: 'artifact',
        url,
        occurredAt,
        metadata,
      });
    }
    if (row.pr_url && row.pr_link_verified_at && row.pr_url.length <= BRIEFING_MAX_URL_LENGTH) {
      try {
        const pr = new URL(row.pr_url);
        if (pr.protocol === 'https:' && !pr.username && !pr.password) {
          pr.search = '';
          pr.hash = '';
          sources.push({
            id: `pr:${row.session_id}`,
            sessionId: row.session_id,
            kind: 'pull_request',
            url: pr.toString(),
            occurredAt,
          });
        }
      } catch {
        /* Invalid stored links are not snapshot evidence. */
      }
    }
    const session = {
      sessionId: row.session_id,
      ...(title !== undefined ? { title } : {}),
      url,
      status: row.status,
      sources,
    };
    facts.sessions.push(session);
    facts.sources.push(...sources);
    facts.scorecard = scorecardFor(facts);
    if (Buffer.byteLength(JSON.stringify(facts), 'utf8') > BRIEFING_MAX_SNAPSHOT_BYTES) {
      facts.sessions.pop();
      facts.sources.splice(facts.sources.length - sources.length, sources.length);
      facts.scorecard = scorecardFor(facts);
      facts.truncated = true;
      break;
    }
  }
  return briefingFactsSchema.parse(facts);
}

export type BriefingSnapshotRequest = {
  userId: string;
  organizationId: string | null;
  nightStartAt: string;
  cutoffAt: string;
};

export function briefingSnapshotKey(userId: string, organizationId: string | null): string {
  return `${userId}\0${organizationId ?? ''}`;
}

type SnapshotExecutor = Pick<typeof db, 'execute'>;

/**
 * Collects evidence for many (user, context) windows in one query with per-window ordering and limits.
 * Personal and organization requests are unnested into separate branches so each branch only runs
 * its own scope and has an equality predicate on `organization_id` that PostgreSQL can use as a
 * composite index key.
 */
export async function collectBriefingSnapshots(
  requests: readonly BriefingSnapshotRequest[],
  executor: SnapshotExecutor = db
): Promise<Map<string, BriefingFacts>> {
  const snapshots = new Map<string, BriefingFacts>();
  if (!requests.length) return snapshots;
  const organizationRequests: Array<{ request: BriefingSnapshotRequest; requestIndex: number }> =
    [];
  const personalRequests: Array<{ request: BriefingSnapshotRequest; requestIndex: number }> = [];
  for (const [requestIndex, request] of requests.entries()) {
    if (request.organizationId === null) personalRequests.push({ request, requestIndex });
    else organizationRequests.push({ request, requestIndex });
  }
  const result = await executor.execute<
    SnapshotSession & {
      request_index: number;
      organization_id: string | null;
    }
  >(sql`
    SELECT
      req.request_index,
      session.session_id,
      session.title,
      session.status,
      session.last_activity_at,
      session.briefing_excerpt,
      session.live_summary,
      session.pr_url,
      session.pr_link_verified_at,
      session.organization_id
    FROM unnest(
      ${sql.param(organizationRequests.map(({ request }) => request.userId))}::text[],
      ${sql.param(organizationRequests.map(({ request }) => request.organizationId))}::uuid[],
      ${sql.param(organizationRequests.map(({ request }) => request.nightStartAt))}::timestamptz[],
      ${sql.param(organizationRequests.map(({ request }) => request.cutoffAt))}::timestamptz[],
      ${sql.param(organizationRequests.map(({ requestIndex }) => requestIndex))}::int[]
    ) AS req(user_id, organization_id, night_start_at, cutoff_at, request_index)
    CROSS JOIN LATERAL (
      SELECT
        sessions.session_id,
        sessions.title,
        sessions.status,
        sessions.last_activity_at,
        sessions.briefing_excerpt,
        sessions.live_summary,
        sessions.pr_url,
        sessions.pr_link_verified_at,
        sessions.organization_id
      FROM ${cli_sessions_v2} AS sessions
      WHERE sessions.kilo_user_id = req.user_id
        AND sessions.organization_id = req.organization_id
        AND sessions.last_activity_at IS NOT NULL
        AND sessions.last_activity_at >= req.night_start_at
        AND sessions.last_activity_at <= req.cutoff_at
      ORDER BY
        sessions.organization_id ASC,
        sessions.last_activity_at DESC NULLS LAST,
        sessions.session_id ASC
      LIMIT ${BRIEFING_MAX_SESSIONS + 1}
    ) AS session
    UNION ALL
    SELECT
      req.request_index,
      session.session_id,
      session.title,
      session.status,
      session.last_activity_at,
      session.briefing_excerpt,
      session.live_summary,
      session.pr_url,
      session.pr_link_verified_at,
      session.organization_id
    FROM unnest(
      ${sql.param(personalRequests.map(({ request }) => request.userId))}::text[],
      ${sql.param(personalRequests.map(({ request }) => request.nightStartAt))}::timestamptz[],
      ${sql.param(personalRequests.map(({ request }) => request.cutoffAt))}::timestamptz[],
      ${sql.param(personalRequests.map(({ requestIndex }) => requestIndex))}::int[]
    ) AS req(user_id, night_start_at, cutoff_at, request_index)
    CROSS JOIN LATERAL (
      SELECT
        sessions.session_id,
        sessions.title,
        sessions.status,
        sessions.last_activity_at,
        sessions.briefing_excerpt,
        sessions.live_summary,
        sessions.pr_url,
        sessions.pr_link_verified_at,
        sessions.organization_id
      FROM ${cli_sessions_v2} AS sessions
      WHERE sessions.kilo_user_id = req.user_id
        AND sessions.organization_id IS NULL
        AND sessions.last_activity_at IS NOT NULL
        AND sessions.last_activity_at >= req.night_start_at
        AND sessions.last_activity_at <= req.cutoff_at
      ORDER BY
        sessions.organization_id ASC,
        sessions.last_activity_at DESC NULLS LAST,
        sessions.session_id ASC
      LIMIT ${BRIEFING_MAX_SESSIONS + 1}
    ) AS session
    ORDER BY
      request_index ASC,
      organization_id ASC,
      last_activity_at DESC NULLS LAST,
      session_id ASC
  `);
  const rowsByRequest = new Map<number, SnapshotSession[]>();
  for (const row of result.rows) {
    const rows = rowsByRequest.get(row.request_index) ?? [];
    rows.push(row as unknown as SnapshotSession);
    rowsByRequest.set(row.request_index, rows);
  }
  for (const [index, request] of requests.entries()) {
    snapshots.set(
      briefingSnapshotKey(request.userId, request.organizationId),
      buildBriefingSnapshot(rowsByRequest.get(index) ?? [])
    );
  }
  return snapshots;
}

export async function collectBriefingSnapshot(
  userId: string,
  organizationId: string | null,
  nightStartAt: string,
  cutoffAt: string
) {
  const snapshots = await collectBriefingSnapshots([
    { userId, organizationId, nightStartAt, cutoffAt },
  ]);
  return snapshots.get(briefingSnapshotKey(userId, organizationId)) ?? buildBriefingSnapshot([]);
}
