import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { uts_web_authority_outbox, uts_web_authority_versions } from '@kilocode/db/schema';
import {
  AuthorityAnswerSchema,
  OperationActorSchema,
  SourceVersionSchema,
  SubjectOperationAnswerSchema,
  SubjectSchema,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_SUBJECT_OPERATIONS,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  UTS_UNCONFIRMED_MAILBOX_PATH,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readBoundedAuthorityJson, webAuthorityTransportConfig } from './web-authority-transport';
import { webAccountCopyEnabled } from './account-import-config';
import {
  isSubjectOperation,
  webAuthorityEnabled,
  webAuthorityPayloads,
} from './web-authority-events';
import { z } from 'zod';

export const WEB_AUTHORITY_BATCH_SIZE = 16;
/**
 * Bounds the due rows inspected per scan before grouping candidates per subject, so the cron drain
 * keeps the due index's `(due_at, operation_id)` order instead of sorting the whole due backlog.
 */
export const WEB_AUTHORITY_CANDIDATE_WINDOW = WEB_AUTHORITY_BATCH_SIZE * 8;
/**
 * Caps sequential due-index scans within one claim transaction so a deep backlog of blocked or
 * single-subject rows cannot hold version row locks across unbounded round-trips.
 */
export const WEB_AUTHORITY_MAX_CANDIDATE_SCANS = 8;
/** Ceiling for any one durable retry delay, upstream-supplied or computed. */
const MAX_RETRY_DELAY_SECONDS = 3600;
const claimedRow = z.object({
  operation_id: z.uuid(),
  subject: z.string(),
  source_version: z.string().transform(Number),
  kind: z.string(),
  body: z.unknown(),
  attempts: z.number().int().positive(),
});
type ClaimedRow = z.output<typeof claimedRow>;
type Delivery =
  | { state: 'done' }
  | { state: 'dead'; reason: string }
  | {
      state: 'retry';
      retryAfter?: number;
      confirmedMailboxConflict?: true;
    };
type WebAuthoritySender = (row: ClaimedRow, signal?: AbortSignal) => Promise<Delivery>;
export type WebAuthorityScope =
  | typeof UTS_AUTHORITY_SCOPE
  | (typeof UTS_SUBJECT_OPERATIONS)[keyof typeof UTS_SUBJECT_OPERATIONS]['scope'];

type AuthorityRowAlias = 'q' | 'previous' | 'retired' | 'inflight';

/**
 * Rows of a stream or kind this deployment retired. An instance still on the
 * previous release can enqueue one while the release rolls out; the drain
 * discards it without delivering it or marking it dead. The same predicate
 * decides whether an older row still holds its subject back: a straggler is
 * written after the discard ran, so it must never gate a later event.
 */
export function retiredWebAuthorityRow(alias: 'q' | 'previous' | 'retired' | 'inflight') {
  return sql`(${sql.identifier(alias)}.stream = 'organization' OR ${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))`;
}

function authorityUrgentCondition(alias: AuthorityRowAlias) {
  const row = sql.identifier(alias);
  return sql`(${row}.kind = 'revoke' AND ${row}.body->>'reason' IN ('account_deleted', 'access_block'))`;
}

function authoritySecurityEffectCondition(alias: AuthorityRowAlias) {
  const row = sql.identifier(alias);
  return sql`(${row}.stream = 'user' AND (
    (${row}.kind = 'revoke' AND ${row}.body->>'reason' IN ('account_recovery', 'account_reset'))
    OR ${row}.kind IN ('credential-removal', 'credential-reset', 'workos-relink', 'end-browser-sessions', 'end-device-sessions', 'revoke-api-credentials', 'membership-removed')
  ))`;
}

function authorityPredecessorBlocked(alias: AuthorityRowAlias) {
  const row = sql.identifier(alias);
  return sql`EXISTS (
    SELECT 1 FROM ${uts_web_authority_outbox} previous
    WHERE previous.stream = ${row}.stream AND previous.subject = ${row}.subject
      AND previous.source_version < ${row}.source_version
      AND NOT ${retiredWebAuthorityRow('previous')}
      AND (previous.dead_reason IS NULL OR (${webAccountCopyEnabled()} AND ${row}.kind = 'unblock'
        AND previous.kind = 'revoke' AND previous.body->>'reason' = 'access_block'))
      AND CASE WHEN ${authorityUrgentCondition(alias)} THEN
        previous.kind = 'revoke' AND previous.body->>'reason' IN ('account_deleted', 'access_block')
      WHEN ${authoritySecurityEffectCondition(alias)} THEN NOT (
        previous.kind = 'email' AND previous.body @> '{"move":{"kind":"unconfirmed"}}'::jsonb
        AND previous.attempts > 0 AND previous.lease_id IS NULL
      ) ELSE true END
  )`;
}

/**
 * A due email row must wait while a higher-priority security effect for its subject is in flight;
 * authorityCandidates selects that leased row even though its own retry is still in the future.
 */
function authorityLaneReserved(alias: AuthorityRowAlias) {
  const row = sql.identifier(alias);
  return sql`(
    ${row}.kind = 'email'
    AND ${row}.body @> '{"move":{"kind":"unconfirmed"}}'::jsonb
    AND ${row}.attempts > 0
    AND ${row}.lease_id IS NULL
    AND EXISTS (
      SELECT 1 FROM ${uts_web_authority_outbox} inflight
      WHERE inflight.stream = ${row}.stream AND inflight.subject = ${row}.subject
        AND inflight.source_version > ${row}.source_version
        AND inflight.dead_reason IS NULL
        AND NOT ${retiredWebAuthorityRow('inflight')}
        AND inflight.due_at > now()
        AND inflight.lease_id IS NOT NULL
        AND ${authoritySecurityEffectCondition('inflight')}
        AND NOT ${authorityPredecessorBlocked('inflight')}
    )
  )`;
}

function knownKind(kind: string): kind is keyof typeof webAuthorityPayloads {
  return Object.hasOwn(webAuthorityPayloads, kind);
}

export function createWebAuthoritySender({
  issuer,
  mint,
}: {
  issuer: string;
  mint: (scope: WebAuthorityScope) => Promise<string>;
}): WebAuthoritySender {
  return async (row, signal) => {
    const { kind, operation_id, source_version } = row;
    const payload = knownKind(kind) ? webAuthorityPayloads[kind].safeParse(row.body) : undefined;
    if (
      !payload?.success ||
      !SourceVersionSchema.safeParse(source_version).success ||
      !SubjectSchema.safeParse(row.subject).success ||
      !OperationActorSchema.safeParse(payload.data.actor).success
    ) {
      return { state: 'dead', reason: 'invalid_event' };
    }
    // The reset payload is the email payload without its optional `move`, so the parsed union no
    // longer narrows on `move`: an email row reads its move through its own schema.
    const unconfirmedMove =
      kind === 'email' &&
      webAuthorityPayloads.email.safeParse(payload.data).data?.move?.kind === 'unconfirmed';
    const target = { subject: row.subject };
    const path = unconfirmedMove
      ? UTS_UNCONFIRMED_MAILBOX_PATH
      : (isSubjectOperation(kind)
          ? UTS_SUBJECT_OPERATIONS_PATH_PREFIX
          : UTS_AUTHORITY_PATH_PREFIX) + kind;
    const scope = isSubjectOperation(kind)
      ? UTS_SUBJECT_OPERATIONS[kind].scope
      : UTS_AUTHORITY_SCOPE;
    try {
      const token = await mint(scope);
      signal?.throwIfAborted();
      const response = await fetch(new URL(path, issuer), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload.data, ...target, operation_id, source_version }),
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(8_000),
      });
      const retryHeader = response.headers.get('retry-after');
      // The upstream delay is clamped to the same ceiling as the local
      // backoff: an unclamped six-digit value would stall security work
      // behind a durable deadline weeks out.
      const retryAfter =
        retryHeader && /^\d{1,6}$/.test(retryHeader)
          ? Math.min(Number(retryHeader), MAX_RETRY_DELAY_SECONDS)
          : undefined;
      // A deployment or grant mismatch can be repaired without discarding committed mutations.
      if ([401, 403, 404, 408, 429].includes(response.status) || response.status >= 500) {
        await response.body?.cancel();
        return { state: 'retry', retryAfter };
      }
      const body: unknown = await readBoundedAuthorityJson(response);
      const answer = (
        isSubjectOperation(kind) ? SubjectOperationAnswerSchema : AuthorityAnswerSchema
      ).safeParse(body).data;
      if (answer && 'operation_id' in answer && answer.operation_id !== operation_id)
        return { state: 'retry' };
      // Only the protected path can acknowledge an explicit move, including a stale or absent subject.
      if (
        unconfirmedMove &&
        (response.status === 200 ||
          response.status === 400 ||
          (answer?.outcome === 'refused' && answer.error === 'credential_recovery_required')) &&
        (!answer || !('mailbox_move' in answer) || answer.mailbox_move !== 'unconfirmed')
      )
        return { state: 'retry' };
      if (
        response.status === 200 &&
        answer &&
        answer.outcome !== 'retry_later' &&
        answer.outcome !== 'refused'
      ) {
        return { state: 'done' };
      }
      if (response.status === 409 && answer?.outcome === 'retry_later') {
        if (
          unconfirmedMove &&
          answer.error === 'email_taken' &&
          answer.operation_id === operation_id
        )
          return { state: 'retry', retryAfter, confirmedMailboxConflict: true };
        return { state: 'retry', retryAfter };
      }
      if (
        response.status === 409 &&
        answer?.outcome === 'refused' &&
        answer.error === 'account_deleted'
      )
        return { state: 'done' };
      if (
        response.status === 409 &&
        (kind === 'credential-removal' ||
          kind === 'credential-reset' ||
          kind === 'workos-relink' ||
          kind === 'email') &&
        answer?.outcome === 'refused' &&
        answer.error === 'credential_recovery_required'
      ) {
        return { state: 'dead', reason: 'credential_recovery_required' };
      }
      if (response.status === 400 || (response.status === 409 && answer?.outcome === 'refused')) {
        return { state: 'dead', reason: 'invalid_event' };
      }
      return { state: 'retry' };
    } catch {
      return { state: 'retry' };
    }
  };
}

type OrdinarySettlement = {
  operation_id: string;
  dead_reason: string | null;
  retry_delay: number | null;
};

async function settleAcknowledgements(operations: string[], leaseId: string) {
  if (operations.length === 0) return [];
  return db
    .delete(uts_web_authority_outbox)
    .where(
      and(
        inArray(uts_web_authority_outbox.operation_id, operations),
        eq(uts_web_authority_outbox.lease_id, leaseId)
      )
    )
    .returning({ operation_id: uts_web_authority_outbox.operation_id });
}

async function settleOrdinaryFailures(operations: OrdinarySettlement[], leaseId: string) {
  if (operations.length === 0) return [];
  const values = sql.join(
    operations.map(
      ({ operation_id, dead_reason, retry_delay }) =>
        sql`(${operation_id}::uuid, ${dead_reason}::text, ${retry_delay}::double precision)`
    ),
    sql`, `
  );
  const { rows } = await db.execute<Pick<OrdinarySettlement, 'operation_id' | 'dead_reason'>>(sql`
    UPDATE ${uts_web_authority_outbox} q
    SET lease_id = NULL,
        dead_reason = CASE WHEN v.retry_delay IS NULL THEN v.dead_reason ELSE q.dead_reason END,
        due_at = CASE WHEN v.retry_delay IS NULL THEN q.due_at
          ELSE now() + v.retry_delay * interval '1 second' END
    FROM (VALUES ${values}) AS v(operation_id, dead_reason, retry_delay)
    WHERE q.operation_id = v.operation_id AND q.lease_id = ${leaseId}
    RETURNING q.operation_id, q.dead_reason
  `);
  return rows;
}

async function settleMailboxConflict(row: ClaimedRow, leaseId: string, retryDelay: number) {
  return db.transaction(async tx => {
    // A writer that enqueues a correction either wins this lock first or sees our recorded proof.
    await tx.execute(sql`
      SELECT 1 FROM ${uts_web_authority_versions}
      WHERE stream = 'user' AND subject = ${row.subject} FOR UPDATE
    `);
    const deleted = await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q
      WHERE q.stream = 'user' AND q.kind = 'email' AND q.subject = ${row.subject}
        AND q.operation_id = ${row.operation_id} AND q.lease_id = ${leaseId}
        AND q.due_at > clock_timestamp() AND NOT (q.body ? 'mailbox_replay_only')
        AND EXISTS (
          SELECT 1 FROM ${uts_web_authority_outbox} later
          WHERE later.stream = q.stream AND later.subject = q.subject AND later.source_version > q.source_version
            AND later.kind = 'email' AND later.body #>> '{move,kind}' = 'unconfirmed'
            AND later.body->>'primary_email' <> q.body->>'primary_email' AND later.dead_reason IS NULL
        )
    `);
    if (deleted.rowCount === 1) return 'done';
    const updated = await tx.execute(sql`
      UPDATE ${uts_web_authority_outbox} q SET lease_id = NULL,
        due_at = now() + ${retryDelay} * interval '1 second',
        body = CASE WHEN q.body ? 'mailbox_replay_only' THEN q.body
          ELSE q.body || '{"prewrite_mailbox_conflict":true}'::jsonb END
      WHERE q.stream = 'user' AND q.kind = 'email' AND q.subject = ${row.subject}
        AND q.operation_id = ${row.operation_id} AND q.lease_id = ${leaseId}
        AND q.due_at > clock_timestamp()
    `);
    return updated.rowCount === 1 ? 'retry' : 'expired';
  });
}

function authorityCandidates(subjects?: SQL, selected?: SQL) {
  const source = selected
    ? sql`${selected} selected CROSS JOIN LATERAL (
        SELECT source_row.*
        FROM ${uts_web_authority_outbox} source_row
        WHERE source_row.stream = selected.stream AND source_row.subject = selected.subject
      ) q`
    : sql`${uts_web_authority_outbox} q`;
  const scope = subjects ? sql`${subjects} AND` : sql``;
  return sql`
    SELECT DISTINCT ON (q.stream, q.subject) q.stream, q.subject, q.operation_id, q.due_at,
      lane.urgent
    FROM ${source}
    CROSS JOIN LATERAL (SELECT
      coalesce(${authorityUrgentCondition('q')}, false) AS urgent,
      coalesce(${authoritySecurityEffectCondition('q')}, false) AS security_effect
    ) lane
    WHERE ${scope} q.dead_reason IS NULL
      AND NOT ${retiredWebAuthorityRow('q')}
      AND (q.due_at <= now() OR (lane.security_effect AND q.lease_id IS NOT NULL))
      AND NOT ${authorityPredecessorBlocked('q')}
    -- An in-flight security effect reserves this lane until it settles or is reclaimed.
    ORDER BY q.stream, q.subject, lane.urgent DESC, lane.security_effect DESC, q.source_version
  `;
}

type ClaimSubject = { stream: string; subject: string };
type LockedCandidate = ClaimSubject & { operation_id: string };
type CronLockRow = Partial<LockedCandidate> & { page_count: number };

async function claim(leaseId: string, operationIds?: readonly string[]): Promise<ClaimedRow[]> {
  const targetIds = operationIds
    ? sql.join(
        operationIds.map(id => sql`${id}::uuid`),
        sql`, `
      )
    : undefined;
  const targets = targetIds ? sql`AND candidate.operation_id IN (${targetIds})` : sql``;
  const exactSubjects = targetIds
    ? sql`(q.stream, q.subject) IN (SELECT stream, subject FROM ${uts_web_authority_outbox}
        WHERE operation_id IN (${targetIds}))`
    : undefined;
  return db.transaction(async tx => {
    // An instance still on the previous release can enqueue a retired row while the release
    // rolls out. Discard it before claiming so it neither reaches UTS nor pins readiness; it is
    // not a dead event, because nothing is wrong with it.
    await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q
      WHERE q.operation_id IN (
        SELECT retired.operation_id FROM ${uts_web_authority_outbox} retired
        WHERE ${retiredWebAuthorityRow('retired')}
        LIMIT ${WEB_AUTHORITY_BATCH_SIZE * 8}
      )
    `);
    // Two invocations can otherwise choose different rows of one subject using different snapshots.
    // Hold the version rows before rechecking eligibility in a fresh statement and taking leases.
    const lockedRows: LockedCandidate[] = [];
    const lockedSubjectKeys = new Set<string>();
    const subjectKey = (row: ClaimSubject) => `${row.stream}\u0000${row.subject}`;
    const recordLocked = (rows: readonly Partial<LockedCandidate>[]) => {
      for (const { operation_id, stream, subject } of rows) {
        if (!operation_id || !stream || !subject) continue;
        const key = subjectKey({ stream, subject });
        if (lockedSubjectKeys.has(key)) continue;
        lockedRows.push({ operation_id, stream, subject });
        lockedSubjectKeys.add(key);
      }
    };
    const lockCronCandidates = async (limit: number): Promise<CronLockRow[]> => {
      const excludeLocked =
        lockedRows.length > 0
          ? sql`AND NOT EXISTS (
              SELECT 1 FROM (VALUES ${sql.join(
                lockedRows.map(({ stream, subject }) => sql`(${stream}::text, ${subject}::text)`),
                sql`, `
              )}) AS locked(stream, subject)
              WHERE locked.stream = q.stream AND locked.subject = q.subject
            )`
          : sql``;
      const { rows } = await tx.execute<CronLockRow>(sql`
        WITH urgent_due AS MATERIALIZED (
          SELECT q.stream, q.subject, q.due_at, q.operation_id
          FROM ${uts_web_authority_outbox} q
          WHERE q.dead_reason IS NULL AND q.due_at <= now()
            AND ${authorityUrgentCondition('q')}
            AND NOT ${retiredWebAuthorityRow('q')}
            AND NOT ${authorityPredecessorBlocked('q')}
            ${excludeLocked}
          ORDER BY q.due_at, q.operation_id
          LIMIT ${WEB_AUTHORITY_CANDIDATE_WINDOW}
        ),
        due_window AS MATERIALIZED (
          SELECT q.stream, q.subject, q.due_at, q.operation_id
          FROM ${uts_web_authority_outbox} q
          WHERE q.dead_reason IS NULL AND q.due_at <= now()
            AND NOT ${retiredWebAuthorityRow('q')}
            AND NOT ${authorityPredecessorBlocked('q')}
            AND NOT ${authorityLaneReserved('q')}
            ${excludeLocked}
          ORDER BY q.due_at, q.operation_id
          LIMIT ${WEB_AUTHORITY_CANDIDATE_WINDOW}
        ),
        selected_subjects AS MATERIALIZED (
          SELECT stream, subject FROM urgent_due
          UNION
          SELECT stream, subject FROM due_window
        )
        SELECT locked.operation_id, locked.stream, locked.subject, meta.page_count
        FROM (SELECT count(*)::int AS page_count FROM due_window) meta
        LEFT JOIN LATERAL (
          SELECT candidate.operation_id, candidate.stream, candidate.subject
          FROM (${authorityCandidates(undefined, sql`${sql.identifier('selected_subjects')}`)}) candidate
          JOIN ${uts_web_authority_versions} v USING (stream, subject)
          WHERE candidate.due_at <= now()
          ORDER BY candidate.urgent DESC, candidate.due_at, candidate.operation_id
          LIMIT ${limit}
          FOR UPDATE OF v SKIP LOCKED
        ) locked ON true
      `);
      return rows;
    };
    if (exactSubjects) {
      const locked = await tx.execute<LockedCandidate>(sql`
        SELECT candidate.operation_id, candidate.stream, candidate.subject
        FROM (${authorityCandidates(exactSubjects)}) candidate
        JOIN ${uts_web_authority_versions} v USING (stream, subject)
        WHERE candidate.due_at <= now()
        ${targets}
        ORDER BY candidate.urgent DESC, candidate.due_at, candidate.operation_id
        LIMIT ${WEB_AUTHORITY_BATCH_SIZE} FOR UPDATE OF v SKIP LOCKED
      `);
      recordLocked(locked.rows);
    } else {
      // Eligible due rows are filtered inside the bounded due-index windows, and subjects locked
      // earlier in this claim are excluded before each LIMIT. Rows behind a skyline of blocked,
      // retired, reserved, or hot subjects therefore cannot starve ready or urgent work.
      for (
        let scan = 0;
        scan < WEB_AUTHORITY_MAX_CANDIDATE_SCANS && lockedRows.length < WEB_AUTHORITY_BATCH_SIZE;
        scan++
      ) {
        const previouslyLocked = lockedRows.length;
        const remaining = WEB_AUTHORITY_BATCH_SIZE - lockedRows.length;
        const rows = await lockCronCandidates(remaining);
        recordLocked(rows);
        const meta = rows[0];
        if (!meta || meta.page_count < WEB_AUTHORITY_CANDIDATE_WINDOW) break;
        if (lockedRows.length === previouslyLocked) break;
      }
    }
    if (lockedRows.length === 0) return [];
    const result = await tx.execute(sql`
      WITH locked_subjects(stream, subject) AS MATERIALIZED (
        VALUES ${sql.join(
          lockedRows.map(({ stream, subject }) => sql`(${stream}::text, ${subject}::text)`),
          sql`, `
        )}
      ), due AS (
        SELECT q.operation_id
        FROM (${authorityCandidates(undefined, sql`${sql.identifier('locked_subjects')}`)}) candidate
        JOIN ${uts_web_authority_outbox} q USING (operation_id)
        WHERE q.due_at <= now() AND q.dead_reason IS NULL
        ${targets}
        FOR UPDATE OF q SKIP LOCKED
      )
      -- A claim consumes the previous no-write proof. A reclaim or a retry without that proof
      -- makes the operation replay-only: a later collision does not resolve the earlier attempt.
      UPDATE ${uts_web_authority_outbox} q SET lease_id = ${leaseId},
        due_at = now() + interval '60 seconds', attempts = q.attempts + 1,
        body = CASE WHEN q.kind = 'email' AND q.body @> '{"move":{"kind":"unconfirmed"}}'::jsonb THEN
            (q.body - 'prewrite_mailbox_conflict') || CASE
              WHEN q.attempts > 0 AND (q.lease_id IS NOT NULL OR NOT (q.body ? 'prewrite_mailbox_conflict'))
              THEN '{"mailbox_replay_only":true}'::jsonb ELSE '{}'::jsonb END
          ELSE q.body END
      FROM due WHERE q.operation_id = due.operation_id
      RETURNING q.operation_id, q.subject, q.source_version, q.kind, q.attempts,
        CASE WHEN q.kind = 'email' AND q.body ? 'mailbox_replay_only'
          THEN q.body - 'mailbox_replay_only' ELSE q.body END AS body
    `);
    return z.array(claimedRow).parse(result.rows);
  });
}

function configuredSender() {
  const config = webAuthorityTransportConfig();
  return config === null ? null : createWebAuthoritySender(config);
}

/** Attempts only committed effects; failures retain the same leased rows for the cron. */
export async function pushCommittedWebAuthority(
  operationIds: readonly string[],
  {
    sender: suppliedSender,
    signal: deadline,
  }: {
    sender?: WebAuthoritySender;
    signal?: AbortSignal;
  } = {}
): Promise<void> {
  if (operationIds.length === 0 || !webAuthorityEnabled()) return;
  const sender = suppliedSender ?? configuredSender();
  if (!sender || deadline?.aborted) return;
  const signal = deadline ?? AbortSignal.timeout(2_000);
  const { promise: expired, resolve } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => resolve(), { once: true });
  const send = async (row: ClaimedRow) => sender(row, signal);
  await Promise.race([
    expired,
    (async () => {
      while (!signal.aborted) {
        const counts = await deliverAuthorityBatch(send, operationIds);
        if (counts.claimed === 0) return;
      }
    })().catch(() => console.warn('[uts-web-authority] committed effects await retry')),
  ]);
}

export async function drainWebAuthority({ send }: { send?: WebAuthoritySender } = {}) {
  if (!webAuthorityEnabled()) return { enabled: false } as const;
  const sender = send ?? configuredSender();
  if (!sender) return { enabled: false } as const;
  return deliverAuthorityBatch(sender);
}

async function deliverAuthorityBatch(send: WebAuthoritySender, operationIds?: readonly string[]) {
  const leaseId = randomUUID();
  const rows = await claim(leaseId, operationIds);
  const counts = { enabled: true, claimed: rows.length, done: 0, dead: 0, retry: 0, expired: 0 };
  if (rows.length === 0) return counts;
  // `pushCommittedWebAuthority` passes explicit `operationIds` and races a 2s timeout, so settle
  // each row as soon as its send completes to avoid losing acks behind a slower sibling. Cron
  // drains (`operationIds === undefined`) batch settlements into two bulk statements.
  const settleImmediately = operationIds !== undefined;
  const acknowledgements: string[] = [];
  const ordinary: OrdinarySettlement[] = [];
  const deadRows = new Map<string, ClaimedRow>();
  const recordSettledFailure = (row: ClaimedRow, deadReason: string | null) => {
    if (deadReason === null) {
      counts.retry++;
    } else {
      counts.dead++;
      console.warn('[uts-web-authority] operation dead-lettered', {
        operationId: row.operation_id,
        kind: knownKind(row.kind) ? row.kind : 'unknown',
        deadReason,
        attempts: row.attempts,
      });
    }
  };
  const deliveries = await Promise.allSettled(
    rows.map(async row => {
      const result = await send(row);
      if (result.state === 'done') {
        if (settleImmediately) {
          const deleted = await settleAcknowledgements([row.operation_id], leaseId);
          if (deleted.length > 0) counts.done++;
          else counts.expired++;
        } else {
          acknowledgements.push(row.operation_id);
        }
      } else if (result.state === 'dead') {
        const entry: OrdinarySettlement = {
          operation_id: row.operation_id,
          dead_reason: result.reason,
          retry_delay: null,
        };
        if (settleImmediately) {
          const updated = await settleOrdinaryFailures([entry], leaseId);
          if (updated.length > 0) recordSettledFailure(row, updated[0].dead_reason);
          else counts.expired++;
        } else {
          deadRows.set(row.operation_id, row);
          ordinary.push(entry);
        }
      } else {
        const retryDelay = Math.min(
          Math.max(
            result.retryAfter ?? 0,
            Math.min(15 * 2 ** Math.min(row.attempts - 1, 8), 3_600)
          ),
          MAX_RETRY_DELAY_SECONDS
        );
        if (result.confirmedMailboxConflict) {
          counts[await settleMailboxConflict(row, leaseId, retryDelay)]++;
        } else {
          const entry: OrdinarySettlement = {
            operation_id: row.operation_id,
            dead_reason: null,
            retry_delay: retryDelay,
          };
          if (settleImmediately) {
            const updated = await settleOrdinaryFailures([entry], leaseId);
            if (updated.length > 0) recordSettledFailure(row, updated[0].dead_reason);
            else counts.expired++;
          } else {
            ordinary.push(entry);
          }
        }
      }
    })
  );
  if (!settleImmediately) {
    const [deleted, updated] = await Promise.all([
      settleAcknowledgements(acknowledgements, leaseId),
      settleOrdinaryFailures(ordinary, leaseId),
    ]);
    counts.done += deleted.length;
    counts.expired += acknowledgements.length + ordinary.length - deleted.length - updated.length;
    for (const { operation_id, dead_reason } of updated) {
      const row = deadRows.get(operation_id);
      if (!row) counts.retry++;
      else recordSettledFailure(row, dead_reason);
    }
  }
  for (const delivery of deliveries) {
    if (delivery.status === 'rejected') throw delivery.reason;
  }
  return counts;
}
