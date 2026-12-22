import 'server-only';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { device_session_realtime_closes, device_sessions } from '@kilocode/db/schema';
import {
  DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS,
  enqueueDeviceSessionRealtimeCloses,
} from '@kilocode/db/device-session-realtime-outbox';
import { and, count, desc, eq, gt, inArray, isNull, isNotNull, lt, sql } from 'drizzle-orm';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { legacyDeliveryTokenCleanupCtes } from '@/lib/user/session-revocation';
import {
  accumulateUnconfirmedDeviceClosures,
  closeDeviceSessionRealtimeConnections,
  emptyUnconfirmedDeviceClosures,
  type UnconfirmedDeviceClosures,
} from './device-session-realtime';

/**
 * `revoked_reason` for sessions ended by a NEXTAUTH_SECRET rotation. The
 * column is free text with no constraint; this value only has to be distinct
 * from the reasons the request paths write.
 */
export const SECRET_ROTATION_REVOKED_REASON = 'secret_rotation';

export const DEFAULT_REVOKE_BATCH_SIZE = 1000;

export type LiveDeviceSessionCounts = {
  /** Sessions minted by the mobile app sign-in surfaces. */
  app: number;
  /** Sessions minted by the CLI device-authorization flow. */
  deviceAuth: number;
  total: number;
};

/**
 * Sessions that a bulk revocation selects: not yet revoked and created before
 * the cutoff. The cutoff keeps sessions signed in after the rotation alive and
 * bounds the work, so a run terminates while sign-ins continue.
 */
function liveBefore(createdBefore: Date) {
  return and(
    isNull(device_sessions.revoked_at),
    lt(device_sessions.created_at, createdBefore.toISOString())
  );
}

export async function countLiveDeviceSessions(
  createdBefore: Date
): Promise<LiveDeviceSessionCounts> {
  const [row] = await db
    .select({
      total: count(),
      deviceAuth: count(device_sessions.device_auth_request_id),
    })
    .from(device_sessions)
    .where(liveBefore(createdBefore));

  const total = row?.total ?? 0;
  const deviceAuth = row?.deviceAuth ?? 0;
  return { app: total - deviceAuth, deviceAuth, total };
}

/**
 * Revoke every live device session created before `createdBefore`, in batches
 * of `batchSize` rows, each batch its own statement so no long transaction
 * holds session row locks.
 *
 * Idempotent: only rows with `revoked_at IS NULL` are touched, so a rerun
 * revokes nothing that an earlier run revoked, and an already-revoked
 * session keeps its original `revoked_at` and `revoked_reason`. Refresh
 * tokens are not deleted: `rotateRefreshToken` refuses every token of a
 * revoked session with `SESSION_REVOKED`.
 *
 * A concurrent rotation holds the session row lock until it commits; the
 * batch waits for it and then revokes the session, so the pair that rotation
 * issued is refused at its next refresh.
 *
 * The cached active answer is dropped for each revoked session in this
 * process only. Other processes (web and AI gateway instances) see the
 * revocation within `DEVICE_SESSION_CACHE_TTL_MS`.
 */
export async function revokeAllLiveDeviceSessions(params: {
  createdBefore: Date;
  batchSize?: number;
  onBatch?: (progress: { batch: number; revokedInBatch: number; revokedTotal: number }) => void;
  /**
   * How the revocation handles realtime socket closes:
   * - `'send'` (default): awaited direct closes per revoked session, as
   *   before; unconfirmed closes are also enqueued for the cron drainer.
   * - `'enqueue'`: write one durable outbox row per receiver per revoked
   *   session and send nothing. This is the prod-operator mode: the GitHub
   *   Actions runner holds no service credentials, so it must never fetch
   *   the realtime receivers directly.
   * - `'skip'`: revoke the database rows and drop the local cache answers
   *   without sending or enqueueing; the caller owns the close pass.
   */
  realtimeClose?: 'send' | 'enqueue' | 'skip';
}): Promise<{
  revoked: number;
  batches: number;
  unconfirmedRealtimeClosures: UnconfirmedDeviceClosures;
  /** Newly inserted outbox rows (`'enqueue'` mode only; 0 otherwise). */
  realtimeClosesEnqueued: number;
}> {
  const batchSize = params.batchSize ?? DEFAULT_REVOKE_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }

  let revoked = 0;
  let batches = 0;
  let realtimeClosesEnqueued = 0;
  const unconfirmedRealtimeClosures = emptyUnconfirmedDeviceClosures();
  const realtimeClose = params.realtimeClose ?? 'send';

  const revokeBatch = async (database: DrizzleConnection) => {
    const { rows } = await database.execute(sql`
      WITH
        revoked_rows AS (
          UPDATE device_sessions
          SET revoked_at = now(), revoked_reason = ${SECRET_ROTATION_REVOKED_REASON}
          WHERE revoked_at IS NULL
            AND id IN (
              SELECT id FROM device_sessions
              WHERE revoked_at IS NULL
                AND created_at < ${params.createdBefore.toISOString()}::timestamptz
              ORDER BY id
              LIMIT ${batchSize}
            )
          RETURNING id, kilo_user_id
        ),
        ${legacyDeliveryTokenCleanupCtes(sql`SELECT kilo_user_id FROM revoked_rows`)}
      SELECT id, kilo_user_id FROM revoked_rows
    `);
    return (rows as Array<{ id: string; kilo_user_id: string }>).map(row => ({
      id: row.id,
      kiloUserId: row.kilo_user_id,
    }));
  };

  for (;;) {
    // In enqueue mode the batch revocation and its outbox rows commit in one
    // transaction, so a crash between the two can never leave revoked
    // sessions whose sockets have no durable close.
    const { rows, enqueuedInBatch } =
      realtimeClose === 'enqueue'
        ? await db.transaction(async tx => {
            const revokedRows = await revokeBatch(tx);
            const enqueued =
              revokedRows.length === 0 ? 0 : await enqueueRowsRealtimeCloses(revokedRows, tx);
            return { rows: revokedRows, enqueuedInBatch: enqueued };
          })
        : { rows: await revokeBatch(db), enqueuedInBatch: 0 };

    if (rows.length === 0) break;

    for (const row of rows) {
      invalidateDeviceSession(row.id);
    }
    realtimeClosesEnqueued += enqueuedInBatch;
    if (realtimeClose === 'send') {
      await closeRowsRealtimeConnections(rows, unconfirmedRealtimeClosures);
    }

    batches += 1;
    revoked += rows.length;
    params.onBatch?.({ batch: batches, revokedInBatch: rows.length, revokedTotal: revoked });
  }

  return { revoked, batches, realtimeClosesEnqueued, unconfirmedRealtimeClosures };
}

/**
 * Enqueues one durable realtime close per receiver per row, sending
 * nothing. Returns the number of newly inserted outbox rows; a close that
 * is already pending/sending for the same tuple inserts no duplicate.
 */
async function enqueueRowsRealtimeCloses(
  rows: readonly { id: string; kiloUserId: string }[],
  database: DrizzleConnection = db
): Promise<number> {
  const inserted = await enqueueDeviceSessionRealtimeCloses(
    database,
    rows.flatMap(row =>
      DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS.map(receiver => ({
        kiloUserId: row.kiloUserId,
        deviceSessionId: row.id,
        receiver,
      }))
    )
  );
  return inserted.length;
}

/**
 * Latest outbox status per `(device_session_id, receiver)` tuple for the
 * given sessions, keyed `${deviceSessionId}|${receiver}`. A tuple's newest
 * row decides its state: a historical `failed` row superseded by a later
 * `delivered`/`pending` row no longer counts as failed.
 */
async function latestRealtimeCloseStatuses(
  sessionIds: readonly string[]
): Promise<Map<string, string>> {
  const latest = new Map<string, string>();
  if (sessionIds.length === 0) return latest;
  const rows = await db
    .selectDistinctOn(
      [device_session_realtime_closes.device_session_id, device_session_realtime_closes.receiver],
      {
        deviceSessionId: device_session_realtime_closes.device_session_id,
        receiver: device_session_realtime_closes.receiver,
        status: device_session_realtime_closes.status,
      }
    )
    .from(device_session_realtime_closes)
    .where(inArray(device_session_realtime_closes.device_session_id, [...sessionIds]))
    .orderBy(
      device_session_realtime_closes.device_session_id,
      device_session_realtime_closes.receiver,
      desc(device_session_realtime_closes.created_at),
      desc(device_session_realtime_closes.id)
    );
  for (const row of rows) {
    if (row.deviceSessionId !== null) {
      latest.set(`${row.deviceSessionId}|${row.receiver}`, row.status);
    }
  }
  return latest;
}

/**
 * Enqueues closes only for tuples that still need one: no row yet, or the
 * latest row is `failed`. Tuples whose latest row is `delivered`, `pending`,
 * or `sending` are already covered and must not gain a redundant close.
 */
async function enqueueMissingOrFailedRowsRealtimeCloses(
  rows: readonly { id: string; kiloUserId: string }[]
): Promise<number> {
  const latest = await latestRealtimeCloseStatuses(rows.map(row => row.id));
  const inserted = await enqueueDeviceSessionRealtimeCloses(
    db,
    rows.flatMap(row =>
      DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS.filter(receiver => {
        const status = latest.get(`${row.id}|${receiver}`);
        return status === undefined || status === 'failed';
      }).map(receiver => ({
        kiloUserId: row.kiloUserId,
        deviceSessionId: row.id,
        receiver,
      }))
    )
  );
  return inserted.length;
}

/**
 * Awaited direct realtime closes for `rows`, 16 at a time, accumulating the
 * unconfirmed counts. Direct closes, never `after()` scheduling: the
 * secret-rotation script runs outside a request scope, where scheduling
 * silently no-ops and live realtime sockets would stay open. Batch 16 keeps
 * the same concurrency the scheduled path used.
 */
async function closeRowsRealtimeConnections(
  rows: readonly { id: string; kiloUserId: string }[],
  unconfirmedRealtimeClosures: UnconfirmedDeviceClosures
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 16) {
    await Promise.all(
      rows.slice(offset, offset + 16).map(async row => {
        const unconfirmed = await closeDeviceSessionRealtimeConnections({
          kiloUserId: row.kiloUserId,
          deviceSessionId: row.id,
        });
        accumulateUnconfirmedDeviceClosures(unconfirmedRealtimeClosures, unconfirmed);
      })
    );
  }
}

/**
 * Retry the realtime closes for sessions an earlier secret-rotation run
 * already revoked (`revoked_reason = 'secret_rotation'`, created before the
 * cutoff). The database revocation committed on that run, so its rerun
 * revokes nothing, but a socket close that was unconfirmed then can still be
 * retried now. Keyset-pages by session id in `batchSize` pages so a retry
 * terminates while new sessions arrive, and closes each page in batches of
 * 16 like the revoking run.
 */
export async function closeSecretRotationRevokedDeviceSessions(params: {
  createdBefore: Date;
  batchSize?: number;
  /**
   * `'send'` (default): awaited direct closes per scanned session.
   * `'enqueue'`: write durable outbox rows for every scanned session and
   * send nothing (the prod-operator mode). `'skip'` scans without closing.
   */
  realtimeClose?: 'send' | 'enqueue' | 'skip';
}): Promise<{
  scanned: number;
  batches: number;
  unconfirmedRealtimeClosures: UnconfirmedDeviceClosures;
  /** Newly inserted outbox rows (`'enqueue'` mode only; 0 otherwise). */
  realtimeClosesEnqueued: number;
}> {
  const batchSize = params.batchSize ?? DEFAULT_REVOKE_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }

  let scanned = 0;
  let batches = 0;
  let realtimeClosesEnqueued = 0;
  let lastId: string | undefined;
  const unconfirmedRealtimeClosures = emptyUnconfirmedDeviceClosures();
  const realtimeClose = params.realtimeClose ?? 'send';

  for (;;) {
    const rows = await db
      .select({ id: device_sessions.id, kiloUserId: device_sessions.kilo_user_id })
      .from(device_sessions)
      .where(
        and(
          isNotNull(device_sessions.revoked_at),
          eq(device_sessions.revoked_reason, SECRET_ROTATION_REVOKED_REASON),
          lt(device_sessions.created_at, params.createdBefore.toISOString()),
          lastId === undefined ? undefined : gt(device_sessions.id, lastId)
        )
      )
      .orderBy(device_sessions.id)
      .limit(batchSize);

    if (rows.length === 0) break;

    if (realtimeClose === 'send') {
      await closeRowsRealtimeConnections(rows, unconfirmedRealtimeClosures);
    } else if (realtimeClose === 'enqueue') {
      realtimeClosesEnqueued += await enqueueMissingOrFailedRowsRealtimeCloses(rows);
    }

    batches += 1;
    scanned += rows.length;
    lastId = rows[rows.length - 1]?.id;
  }

  return { scanned, batches, realtimeClosesEnqueued, unconfirmedRealtimeClosures };
}

export type SecretRotationRealtimeCloseSummary = {
  /** Sessions this reason revoked before the cutoff. */
  sessions: number;
  /** Distinct `(device_session_id, receiver)` tuples with any outbox row. */
  coveredTuples: number;
  pending: number;
  sending: number;
  delivered: number;
  failed: number;
};

/**
 * Outbox coverage for every secret-rotation-revoked session created before
 * the cutoff: how many distinct `(session, receiver)` tuples have a close
 * row, and the tuple counts per status of each tuple's *latest* row, so a
 * historical `failed` row superseded by a later delivered or pending row
 * does not fail the gate forever. The operator script uses it to report
 * pending/sending/failed counts and to fail `--require-realtime-close` runs
 * on missing coverage or terminally failed tuples.
 */
export async function summarizeSecretRotationRealtimeCloses(
  createdBefore: Date
): Promise<SecretRotationRealtimeCloseSummary> {
  const cutoff = createdBefore.toISOString();
  const secretRotationSession = and(
    eq(device_sessions.revoked_reason, SECRET_ROTATION_REVOKED_REASON),
    lt(device_sessions.created_at, cutoff)
  );

  const [sessionRow] = await db
    .select({ total: count() })
    .from(device_sessions)
    .where(secretRotationSession);
  const sessions = sessionRow?.total ?? 0;

  const empty: SecretRotationRealtimeCloseSummary = {
    sessions,
    coveredTuples: 0,
    pending: 0,
    sending: 0,
    delivered: 0,
    failed: 0,
  };
  if (sessions === 0) return empty;

  const latestTuples = () =>
    db
      .selectDistinctOn(
        [device_session_realtime_closes.device_session_id, device_session_realtime_closes.receiver],
        {
          deviceSessionId: device_session_realtime_closes.device_session_id,
          receiver: device_session_realtime_closes.receiver,
          status: device_session_realtime_closes.status,
        }
      )
      .from(device_session_realtime_closes)
      .innerJoin(
        device_sessions,
        eq(device_session_realtime_closes.device_session_id, device_sessions.id)
      )
      .where(secretRotationSession)
      .orderBy(
        device_session_realtime_closes.device_session_id,
        device_session_realtime_closes.receiver,
        desc(device_session_realtime_closes.created_at),
        desc(device_session_realtime_closes.id)
      )
      .as('secret_rotation_latest_close_tuples');

  const latestForStatus = latestTuples();
  const statusRows = await db
    .select({
      status: latestForStatus.status,
      total: sql<number>`count(*)::int`,
    })
    .from(latestForStatus)
    .groupBy(latestForStatus.status);

  const [coveredRow] = await db.select({ total: sql<number>`count(*)::int` }).from(latestTuples());

  const summary = { ...empty, coveredTuples: coveredRow?.total ?? 0 };
  for (const row of statusRows) {
    if (row.status === 'pending') summary.pending = row.total;
    else if (row.status === 'sending') summary.sending = row.total;
    else if (row.status === 'delivered') summary.delivered = row.total;
    else if (row.status === 'failed') summary.failed = row.total;
  }
  return summary;
}

/** Sessions this reason has revoked so far, for the operator's confirmation. */
export async function countSecretRotationRevokedSessions(): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(device_sessions)
    .where(
      and(
        isNotNull(device_sessions.revoked_at),
        eq(device_sessions.revoked_reason, SECRET_ROTATION_REVOKED_REASON)
      )
    );
  return row?.total ?? 0;
}
