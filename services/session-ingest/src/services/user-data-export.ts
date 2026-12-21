import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, session_closed_turns } from '@kilocode/db/schema';
import {
  type CliSessionsV2ExportPage,
  type SessionClosedTurnExportPage,
  type SessionTranscriptExportItem,
  type SessionTranscriptExportPage,
  type UserDataExportCursor,
  type UserDataExportPageParams,
  type UserDataExportSubject,
} from '@kilocode/session-ingest-contracts';
import { and, asc, eq, gt, or, type SQL } from 'drizzle-orm';
import { getSessionIngestDO, type IngestOrderCursor } from '../dos/SessionIngestDO';
import type { Env } from '../env';

const MAX_SESSION_ADVANCES_PER_PAGE = 200;

const INVALID_CURSOR = 'Invalid export cursor';

function cursorKey(cursor: UserDataExportCursor | null, arity: number): (string | null)[] {
  if (!cursor) return new Array<string | null>(arity).fill(null);
  if (cursor.key.length !== arity) throw new Error(INVALID_CURSOR);
  return cursor.key;
}

function cliSessionsV2SubjectCondition(subject: UserDataExportSubject): SQL {
  return subject.type === 'user'
    ? eq(cli_sessions_v2.kilo_user_id, subject.kiloUserId)
    : eq(cli_sessions_v2.organization_id, subject.organizationId);
}

function closedTurnsSubjectCondition(subject: UserDataExportSubject): SQL {
  return subject.type === 'user'
    ? eq(session_closed_turns.kilo_user_id, subject.kiloUserId)
    : eq(session_closed_turns.organization_id, subject.organizationId);
}

const cliSessionsV2Columns = {
  session_id: cli_sessions_v2.session_id,
  kilo_user_id: cli_sessions_v2.kilo_user_id,
  organization_id: cli_sessions_v2.organization_id,
  version: cli_sessions_v2.version,
  title: cli_sessions_v2.title,
  public_id: cli_sessions_v2.public_id,
  parent_session_id: cli_sessions_v2.parent_session_id,
  profile_id: cli_sessions_v2.profile_id,
  cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
  cloud_agent_session_scope_id: cli_sessions_v2.cloud_agent_session_scope_id,
  cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
  ingest_scope_revision: cli_sessions_v2.ingest_scope_revision,
  created_on_platform: cli_sessions_v2.created_on_platform,
  git_url: cli_sessions_v2.git_url,
  git_branch: cli_sessions_v2.git_branch,
  platform: cli_sessions_v2.platform,
  pr_url: cli_sessions_v2.pr_url,
  pr_number: cli_sessions_v2.pr_number,
  pr_head_ref: cli_sessions_v2.pr_head_ref,
  pr_head_sha: cli_sessions_v2.pr_head_sha,
  pr_link_verified_at: cli_sessions_v2.pr_link_verified_at,
  status: cli_sessions_v2.status,
  status_updated_at: cli_sessions_v2.status_updated_at,
  status_transition_id: cli_sessions_v2.status_transition_id,
  last_activity_at: cli_sessions_v2.last_activity_at,
  total_cost_microdollars: cli_sessions_v2.total_cost_microdollars,
  live_summary: cli_sessions_v2.live_summary,
  briefing_excerpt: cli_sessions_v2.briefing_excerpt,
  briefing_excerpt_scope_changed_at: cli_sessions_v2.briefing_excerpt_scope_changed_at,
  created_at: cli_sessions_v2.created_at,
  updated_at: cli_sessions_v2.updated_at,
} as const;

/**
 * One keyset page of `cli_sessions_v2` metadata for a subject.
 *
 * Ordered on `(session_id, kilo_user_id)`, the table's primary key. An organization can hold
 * two rows for one session id from different owners, so a cursor on `session_id` alone would
 * skip the second at a page boundary.
 */
export async function listCliSessionsV2Page(
  env: Env,
  params: UserDataExportPageParams
): Promise<CliSessionsV2ExportPage> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const [afterSessionId, afterOwner] = cursorKey(params.cursor, 2);
  const conditions: (SQL | undefined)[] = [cliSessionsV2SubjectCondition(params.subject)];
  if (afterSessionId !== null && afterOwner !== null) {
    conditions.push(
      or(
        gt(cli_sessions_v2.session_id, afterSessionId),
        and(
          eq(cli_sessions_v2.session_id, afterSessionId),
          gt(cli_sessions_v2.kilo_user_id, afterOwner)
        )
      )
    );
  }
  const rows = await db
    .select(cliSessionsV2Columns)
    .from(cli_sessions_v2)
    .where(and(...conditions))
    .orderBy(asc(cli_sessions_v2.session_id), asc(cli_sessions_v2.kilo_user_id))
    .limit(params.limit);

  const last = rows.at(-1);
  return {
    rows,
    nextCursor:
      rows.length < params.limit || last === undefined
        ? null
        : { key: [last.session_id, last.kilo_user_id] },
  };
}

const sessionClosedTurnColumns = {
  session_id: session_closed_turns.session_id,
  kilo_user_id: session_closed_turns.kilo_user_id,
  organization_id: session_closed_turns.organization_id,
  turn_message_id: session_closed_turns.turn_message_id,
  closed_at: session_closed_turns.closed_at,
  reason: session_closed_turns.reason,
  requested_model: session_closed_turns.requested_model,
  auto: session_closed_turns.auto,
  continuation_message_ids: session_closed_turns.continuation_message_ids,
} as const;

/**
 * One keyset page of closed turns for a subject, ordered on the primary key
 * `(kilo_user_id, session_id, turn_message_id)`.
 */
export async function listSessionClosedTurnsPage(
  env: Env,
  params: UserDataExportPageParams
): Promise<SessionClosedTurnExportPage> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const [afterUser, afterSession, afterTurn] = cursorKey(params.cursor, 3);
  const conditions: (SQL | undefined)[] = [closedTurnsSubjectCondition(params.subject)];
  if (afterUser !== null && afterSession !== null && afterTurn !== null) {
    conditions.push(
      or(
        gt(session_closed_turns.kilo_user_id, afterUser),
        and(
          eq(session_closed_turns.kilo_user_id, afterUser),
          gt(session_closed_turns.session_id, afterSession)
        ),
        and(
          eq(session_closed_turns.kilo_user_id, afterUser),
          eq(session_closed_turns.session_id, afterSession),
          gt(session_closed_turns.turn_message_id, afterTurn)
        )
      )
    );
  }
  const rows = await db
    .select(sessionClosedTurnColumns)
    .from(session_closed_turns)
    .where(and(...conditions))
    .orderBy(
      asc(session_closed_turns.kilo_user_id),
      asc(session_closed_turns.session_id),
      asc(session_closed_turns.turn_message_id)
    )
    .limit(params.limit);

  const last = rows.at(-1);
  return {
    rows,
    nextCursor:
      rows.length < params.limit || last === undefined
        ? null
        : { key: [last.kilo_user_id, last.session_id, last.turn_message_id] },
  };
}

type TranscriptSession = {
  session_id: string;
  kilo_user_id: string;
};

function transcriptSessionCondition(subject: UserDataExportSubject): SQL {
  return subject.type === 'user'
    ? eq(cli_sessions_v2.kilo_user_id, subject.kiloUserId)
    : eq(cli_sessions_v2.organization_id, subject.organizationId);
}

type WorkerDb = ReturnType<typeof getWorkerDb>;

async function findFirstTranscriptSession(
  db: WorkerDb,
  subject: UserDataExportSubject
): Promise<TranscriptSession | null> {
  const rows = await db
    .select({ session_id: cli_sessions_v2.session_id, kilo_user_id: cli_sessions_v2.kilo_user_id })
    .from(cli_sessions_v2)
    .where(transcriptSessionCondition(subject))
    .orderBy(asc(cli_sessions_v2.session_id), asc(cli_sessions_v2.kilo_user_id))
    .limit(1);
  return rows[0] ?? null;
}

async function findTranscriptSessionAt(
  db: WorkerDb,
  subject: UserDataExportSubject,
  sessionId: string,
  kiloUserId: string
): Promise<TranscriptSession | null> {
  const rows = await db
    .select({ session_id: cli_sessions_v2.session_id, kilo_user_id: cli_sessions_v2.kilo_user_id })
    .from(cli_sessions_v2)
    .where(
      and(
        transcriptSessionCondition(subject),
        eq(cli_sessions_v2.session_id, sessionId),
        eq(cli_sessions_v2.kilo_user_id, kiloUserId)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

async function findNextTranscriptSession(
  db: WorkerDb,
  subject: UserDataExportSubject,
  after: TranscriptSession
): Promise<TranscriptSession | null> {
  const rows = await db
    .select({ session_id: cli_sessions_v2.session_id, kilo_user_id: cli_sessions_v2.kilo_user_id })
    .from(cli_sessions_v2)
    .where(
      and(
        transcriptSessionCondition(subject),
        or(
          gt(cli_sessions_v2.session_id, after.session_id),
          and(
            eq(cli_sessions_v2.session_id, after.session_id),
            gt(cli_sessions_v2.kilo_user_id, after.kilo_user_id)
          )
        )
      )
    )
    .orderBy(asc(cli_sessions_v2.session_id), asc(cli_sessions_v2.kilo_user_id))
    .limit(1);
  return rows[0] ?? null;
}

function encodeIngestedAt(value: number | null): string {
  return value === null ? '' : String(value);
}

function decodeIngestedAt(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function decodeItemCursor(key: string[]): IngestOrderCursor | null {
  if (key.length !== 4) return null;
  const [, , ingestedRaw, idRaw] = key;
  if (idRaw === undefined || !/^\d+$/.test(idRaw)) return null;
  const id = Number(idRaw);
  if (!Number.isSafeInteger(id)) return null;
  if (ingestedRaw === undefined) return null;
  if (ingestedRaw !== '' && !/^\d+$/.test(ingestedRaw)) return null;
  const ingestedAt = decodeIngestedAt(ingestedRaw);
  if (ingestedRaw !== '' && ingestedAt === null) return null;
  return { ingestedAt, id };
}

/**
 * One keyset page of transcript items across the subject's sessions.
 *
 * Cursors are composite: a 2-key cursor names the next session to start, and a 4-key cursor
 * carries `(session_id, kilo_user_id, ingested_at, item_row_id)` for resuming inside a
 * session. The Durable Object materializes offloaded bodies; a missing or unreadable body
 * rejects the page so the export source fails rather than omitting transcript content.
 */
export async function readSessionTranscriptsPage(
  env: Env,
  params: UserDataExportPageParams
): Promise<SessionTranscriptExportPage> {
  const key = params.cursor?.key;
  let current: TranscriptSession | null;
  let itemCursor: IngestOrderCursor | null = null;
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);

  if (!key) {
    current = await findFirstTranscriptSession(db, params.subject);
  } else {
    if (key.length !== 2 && key.length !== 4) throw new Error(INVALID_CURSOR);
    const [sessionId, kiloUserId] = key;
    if (sessionId === undefined || kiloUserId === undefined) throw new Error(INVALID_CURSOR);
    if (key.length === 4) {
      itemCursor = decodeItemCursor(key);
      if (itemCursor === null) throw new Error(INVALID_CURSOR);
    }
    current = await findTranscriptSessionAt(db, params.subject, sessionId, kiloUserId);
    if (current === null) {
      // The resumed session no longer belongs to the subject. Its item position is
      // meaningless for the next session, so restart at that session's first item.
      itemCursor = null;
      current = await findNextTranscriptSession(db, params.subject, {
        session_id: sessionId,
        kilo_user_id: kiloUserId,
      });
    }
  }

  const items: SessionTranscriptExportItem[] = [];
  let remaining = params.limit;
  let advances = 0;

  while (current !== null && remaining > 0 && advances < MAX_SESSION_ADVANCES_PER_PAGE) {
    advances += 1;
    const stub = getSessionIngestDO(env, {
      kiloUserId: current.kilo_user_id,
      sessionId: current.session_id,
    });
    const page = await stub.exportTranscriptPage(itemCursor, remaining);
    for (const item of page.items) {
      items.push({
        kiloUserId: current.kilo_user_id,
        sessionId: current.session_id,
        itemId: item.itemId,
        itemType: item.itemType,
        itemData: item.itemData,
        ingestedAt: item.ingestedAt,
      });
    }
    remaining -= page.items.length;

    if (page.nextCursor !== null) {
      return {
        items,
        nextCursor: {
          key: [
            current.session_id,
            current.kilo_user_id,
            encodeIngestedAt(page.nextCursor.ingestedAt),
            String(page.nextCursor.id),
          ],
        },
      };
    }

    const next = await findNextTranscriptSession(db, params.subject, current);
    if (next === null) {
      return { items, nextCursor: null };
    }
    if (remaining === 0) {
      return { items, nextCursor: { key: [next.session_id, next.kilo_user_id] } };
    }
    current = next;
    itemCursor = null;
  }

  if (current === null || advances >= MAX_SESSION_ADVANCES_PER_PAGE) {
    return {
      items,
      nextCursor: current === null ? null : { key: [current.session_id, current.kilo_user_id] },
    };
  }

  return {
    items,
    nextCursor: current ? { key: [current.session_id, current.kilo_user_id] } : null,
  };
}
