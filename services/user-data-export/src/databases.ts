import { databaseTypeParsers, getWorkerDb, pg } from '@kilocode/db/client';
import { organizationExportAccess } from '@kilocode/db/organization-export-access';
import {
  EXPORT_MESSAGE_OPERATION,
  type ExportMessageOperation,
} from '@kilocode/db/user-data-export-file';
import {
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_ARCHIVE_FILENAME,
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS,
  USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS,
  USER_DATA_EXPORT_OBJECT_KEY_PREFIX,
  userDataExportObjectKey,
  type UserDataExportStatus,
} from '@kilocode/worker-uts-auth';
import { sql, type SQL } from 'drizzle-orm';
import { logExportEvent, safeError } from './logging';
import { setSpanFields, withSpan } from './observability';
import type { ReplicaQuery } from './source-adapters';

export type HyperdriveBinding = { connectionString: string };
export type StateDb = ReturnType<typeof createStateDb>;

export type DispatchCaller =
  | { kind: 'user'; kiloUserId: string; personalOnly?: true }
  | { kind: 'service' };

export type OutboxClaim = { id: string; version: string };
export type PendingOutboxClaim = OutboxClaim & { export_id: string; generation: number };

// available_at is the retry time or the current dispatch lease deadline. Keep updated_at
// monotonic across every update so its exact PostgreSQL value fences older producers.
const nextOutboxVersion = sql`GREATEST(clock_timestamp(), outbox.updated_at + interval '1 microsecond')`;
const nextRetryAt = sql`now() + make_interval(
  secs => LEAST(3600, 30 * power(2, LEAST(attempt_count, 7)))::integer
)`;
const activeStatusesSql = sql.raw(USER_DATA_EXPORT_ACTIVE_STATUS_SQL);
const leasedStatusesSql = sql.raw(USER_DATA_EXPORT_LEASED_STATUS_SQL);

function liveOutboxClaim(claim: OutboxClaim) {
  return sql`outbox.id = ${claim.id} AND outbox.updated_at = ${claim.version}
    AND outbox.sent_at IS NULL AND outbox.available_at > clock_timestamp()`;
}

const archiveObjectKeyPrefixSql = sql.raw(
  `'${USER_DATA_EXPORT_OBJECT_KEY_PREFIX.replaceAll("'", "''")}'`
);
const archiveFilenameSql = sql.raw(`'${USER_DATA_EXPORT_ARCHIVE_FILENAME.replaceAll("'", "''")}'`);

/**
 * Fails exports and queues their archive keys for deletion in one statement.
 *
 * A worker that dies between completing the R2 upload and recording it leaves an archive that no
 * row names, so the export that fails must queue the key itself. Failure is terminal: a retry
 * gets a new row and key. Deleting a key that holds no object is a no-op.
 */
function failAndScheduleObjectDeletion(failExports: SQL): SQL {
  return sql`
    WITH failed AS (${failExports} RETURNING id)
    INSERT INTO user_data_export_object_deletions (object_key, available_at)
    SELECT ${archiveObjectKeyPrefixSql} || failed.id::text || '/' || ${archiveFilenameSql}, now()
    FROM failed
    ON CONFLICT (object_key) DO UPDATE
    SET available_at = LEAST(user_data_export_object_deletions.available_at, now()),
      updated_at = now()
  `;
}

export type ExportJob = {
  id: string;
  /** The requester, for both subject types. Not necessarily whose data this contains. */
  kilo_user_id: string;
  subject_type: 'user' | 'organization';
  /** Set exactly when subject_type is 'organization'; a CHECK constraint enforces it. */
  organization_id: string | null;
  status: UserDataExportStatus;
  snapshot_at: string;
  requested_at: string;
  current_source: string | null;
  source_cursor: unknown;
  multipart_upload_id: string | null;
  next_part_number: number;
  dispatch_generation: number;
  lease_token: string | null;
  r2_object_key: string | null;
};

type PendingNotification = { id: string };
type StoredObject = { id: string; r2_object_key: string };
type MultipartUpload = { id: string; multipart_upload_id: string };
export type ExportCompletionResult = 'completed' | 'already_completed' | 'fenced';
type ReadyExportObject = { r2_object_key: string; expires_at: string };
type ObjectDeletion = { object_key: string; multipart_upload_id: string | null };

/**
 * Whether `kiloUserId` may reach an export row, for either subject type.
 *
 * A personal export is reachable only by the person it belongs to. An organization's
 * goes through the predicate shared with the web router, so this Worker and the request
 * path cannot disagree — which they once did, producing an export that generated,
 * showed as ready, and refused every download.
 *
 * Still evaluated here rather than trusted from the caller: this runs on the download
 * path, and a Worker that took the router's word for it would have no check at all. It
 * is also evaluated in the same statement as the row lookup, so a revoked admin loses
 * access immediately rather than at the next lease or cache expiry.
 */
function callerMayAccess(kiloUserId: string) {
  return sql`(
    (subject_type = 'user' AND kilo_user_id = ${kiloUserId})
    OR (
      subject_type = 'organization'
      AND organization_id IS NOT NULL
      AND ${organizationExportAccess({
        kiloUserId,
        organizationId: sql`user_data_exports.organization_id`,
      })}
    )
  )`;
}

export function createStateDb(binding: HyperdriveBinding) {
  const db = getWorkerDb(binding.connectionString, { statement_timeout: 30_000 });
  return {
    async claim(
      exportId: string,
      generation: number,
      leaseToken: string
    ): Promise<ExportJob | null> {
      const rows = await db.execute<ExportJob>(sql`
        UPDATE user_data_exports
        SET status = CASE
              WHEN current_source IS NULL AND multipart_upload_id IS NOT NULL THEN 'finalizing'
              ELSE 'processing'
            END,
            lease_token = ${leaseToken}, lease_expires_at = now() + interval '16 minutes',
            attempt_count = attempt_count + 1, started_at = COALESCE(started_at, now()), updated_at = now()
        WHERE id = ${exportId} AND dispatch_generation = ${generation}
          AND status IN (${activeStatusesSql})
          AND (lease_expires_at IS NULL OR lease_expires_at < now())
        RETURNING id, kilo_user_id, subject_type, organization_id, status, snapshot_at, requested_at,
          current_source, source_cursor, multipart_upload_id,
          next_part_number, dispatch_generation, lease_token, r2_object_key
      `);
      return rows.rows[0] ?? null;
    },
    async attachMultipartUpload(input: {
      exportId: string;
      generation: number;
      leaseToken: string;
      multipartUploadId: string;
    }): Promise<'attached' | 'deleted' | 'lost_lease'> {
      const rows = await db.execute<{ attached: boolean; export_exists: boolean }>(sql`
        WITH attached AS (
          UPDATE user_data_exports
          SET multipart_upload_id = ${input.multipartUploadId}, updated_at = now()
          WHERE id = ${input.exportId} AND dispatch_generation = ${input.generation}
            AND lease_token = ${input.leaseToken} AND multipart_upload_id IS NULL
          RETURNING id
        ), existing AS (
          SELECT EXISTS (SELECT 1 FROM user_data_exports WHERE id = ${input.exportId}) AS export_exists
        ), cleanup AS (
          INSERT INTO user_data_export_object_deletions (object_key, multipart_upload_id)
          SELECT ${userDataExportObjectKey(input.exportId)}, ${input.multipartUploadId}
          WHERE NOT EXISTS (SELECT 1 FROM attached)
            AND NOT (SELECT export_exists FROM existing)
          ON CONFLICT (object_key) DO UPDATE
          SET multipart_upload_id = COALESCE(
              EXCLUDED.multipart_upload_id,
              user_data_export_object_deletions.multipart_upload_id
            ),
            available_at = now(), updated_at = now()
        )
        SELECT EXISTS (SELECT 1 FROM attached) AS attached,
          (SELECT export_exists FROM existing) AS export_exists
      `);
      const result = rows.rows[0];
      if (result?.attached) return 'attached';
      return result?.export_exists ? 'lost_lease' : 'deleted';
    },
    async clearClaimedMultipartUpload(input: {
      exportId: string;
      generation: number;
      leaseToken: string;
      multipartUploadId: string;
    }): Promise<boolean> {
      const rows = await db.execute<{ id: string }>(sql`
        UPDATE user_data_exports
        SET status = 'processing', multipart_upload_id = NULL, updated_at = now()
        WHERE id = ${input.exportId} AND dispatch_generation = ${input.generation}
          AND lease_token = ${input.leaseToken}
          AND multipart_upload_id = ${input.multipartUploadId}
        RETURNING id
      `);
      return rows.rows.length > 0;
    },
    async complete(input: {
      exportId: string;
      leaseToken: string;
      objectKey: string;
      etag: string;
      sizeBytes: number;
      rowCount: number;
    }): Promise<ExportCompletionResult> {
      const rows = await db.execute<{ result: ExportCompletionResult }>(sql`
        WITH completed AS (
          UPDATE user_data_exports
          SET status = 'ready', r2_object_key = ${input.objectKey}, r2_etag = ${input.etag}, size_bytes = ${input.sizeBytes},
            row_count = ${input.rowCount}, current_source = NULL, source_cursor = NULL,
            completed_at = now(), expires_at = now() + interval '24 hours', multipart_upload_id = NULL,
            lease_token = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE id = ${input.exportId} AND status = 'processing' AND lease_token = ${input.leaseToken}
          RETURNING id
        )
        SELECT CASE
          WHEN EXISTS (SELECT 1 FROM completed) THEN 'completed'
          WHEN EXISTS (
            SELECT 1 FROM user_data_exports
            WHERE id = ${input.exportId} AND status = 'ready'
              AND r2_object_key = ${input.objectKey} AND r2_etag = ${input.etag}
          ) THEN 'already_completed'
          ELSE 'fenced'
        END AS result
      `);
      return rows.rows[0]?.result ?? 'fenced';
    },
    async completedObjectMatches(input: {
      exportId: string;
      objectKey: string;
      etag: string;
    }): Promise<boolean> {
      const rows = await db.execute<{ matches: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM user_data_exports
          WHERE id = ${input.exportId} AND status = 'ready'
            AND r2_object_key = ${input.objectKey} AND r2_etag = ${input.etag}
        ) AS matches
      `);
      return rows.rows[0]?.matches ?? false;
    },
    async scheduleTerminalObjectDeletion(input: {
      exportId: string;
      objectKey: string;
    }): Promise<boolean> {
      const rows = await db.execute<{ object_key: string }>(sql`
        INSERT INTO user_data_export_object_deletions (object_key, available_at)
        SELECT ${input.objectKey}, now()
        FROM user_data_exports
        WHERE id = ${input.exportId} AND status IN ('failed', 'expired')
        ON CONFLICT (object_key) DO UPDATE
        SET available_at = LEAST(user_data_export_object_deletions.available_at, now()),
          updated_at = now()
        RETURNING object_key
      `);
      return rows.rows.length > 0;
    },
    async markFailed(
      exportId: string,
      generation: number,
      failureCode = 'queue_delivery_exhausted',
      redactedMessage = 'The export could not be completed after multiple attempts.'
    ): Promise<void> {
      await db.execute(
        failAndScheduleObjectDeletion(sql`
          UPDATE user_data_exports SET status = 'failed', failure_code = ${failureCode},
            last_error_redacted = ${redactedMessage},
            lease_token = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE id = ${exportId} AND dispatch_generation = ${generation}
            AND status IN (${activeStatusesSql})
        `)
      );
    },
    async markLeasedExportFailed(input: {
      exportId: string;
      generation: number;
      leaseToken: string;
      failureCode: string;
      redactedMessage: string;
    }): Promise<void> {
      await db.execute(
        failAndScheduleObjectDeletion(sql`
          UPDATE user_data_exports SET status = 'failed', failure_code = ${input.failureCode},
            last_error_redacted = ${input.redactedMessage}, lease_token = NULL,
            lease_expires_at = NULL, updated_at = now()
          WHERE id = ${input.exportId} AND dispatch_generation = ${input.generation}
            AND status IN (${leasedStatusesSql}) AND lease_token = ${input.leaseToken}
        `)
      );
    },
    async pendingOutbox(): Promise<ExportQueueRow[]> {
      const rows = await db.execute<ExportQueueRow>(sql`
        SELECT outbox.id, outbox.export_id, outbox.generation
        FROM user_data_export_outbox outbox
        INNER JOIN user_data_exports exports
          ON exports.id = outbox.export_id
          AND exports.dispatch_generation = outbox.generation
          AND exports.status IN (${activeStatusesSql})
        WHERE outbox.sent_at IS NULL AND outbox.available_at <= now()
        ORDER BY outbox.created_at, outbox.id
        LIMIT 100
      `);
      return rows.rows;
    },
    /** Leases all due generations without marking them sent, returning their claim versions. */
    async claimPendingOutbox(): Promise<PendingOutboxClaim[]> {
      const rows = await db.execute<PendingOutboxClaim>(sql`
        WITH due AS (
          SELECT outbox.id
          FROM user_data_export_outbox outbox
          INNER JOIN user_data_exports exports
            ON exports.id = outbox.export_id
            AND exports.dispatch_generation = outbox.generation
            AND exports.status IN (${activeStatusesSql})
          WHERE outbox.sent_at IS NULL AND outbox.available_at <= now()
          ORDER BY outbox.created_at, outbox.id
          LIMIT 100
          FOR UPDATE OF outbox SKIP LOCKED
        )
        UPDATE user_data_export_outbox outbox
        SET available_at = clock_timestamp() + interval '2 minutes', updated_at = ${nextOutboxVersion}
        FROM due, user_data_exports
        WHERE outbox.id = due.id
          AND user_data_exports.id = outbox.export_id
          AND user_data_exports.dispatch_generation = outbox.generation
          AND user_data_exports.status IN (${activeStatusesSql})
        RETURNING outbox.id, outbox.export_id, outbox.generation, outbox.updated_at::text AS version
      `);
      return rows.rows;
    },
    /** Leases one eligible generation without marking it sent. An abandoned lease becomes due again. */
    async claimOutboxGeneration(input: {
      exportId: string;
      generation: number;
      operation: ExportMessageOperation;
      caller: DispatchCaller;
    }): Promise<OutboxClaim | null> {
      const owner =
        input.caller.kind === 'service'
          ? sql`TRUE`
          : input.caller.personalOnly === true
            ? sql`user_data_exports.subject_type = 'user' AND user_data_exports.kilo_user_id = ${input.caller.kiloUserId}`
            : callerMayAccess(input.caller.kiloUserId);
      const rows = await db.execute<OutboxClaim>(sql`
        UPDATE user_data_export_outbox outbox
        SET available_at = clock_timestamp() + interval '2 minutes', updated_at = ${nextOutboxVersion}
        FROM user_data_exports
        WHERE user_data_exports.id = outbox.export_id
          AND user_data_exports.dispatch_generation = outbox.generation
          AND user_data_exports.status IN (${activeStatusesSql})
          AND outbox.export_id = ${input.exportId}
          AND outbox.generation = ${input.generation}
          AND outbox.operation = ${input.operation}
          AND outbox.sent_at IS NULL
          AND outbox.available_at <= now()
          AND ${owner}
        RETURNING outbox.id, outbox.updated_at::text AS version
      `);
      return rows.rows[0] ?? null;
    },
    async completeOutboxClaim(claim: OutboxClaim): Promise<void> {
      await db.execute(sql`
        UPDATE user_data_export_outbox outbox
        SET sent_at = clock_timestamp(), updated_at = ${nextOutboxVersion}
        WHERE ${liveOutboxClaim(claim)}
      `);
    },
    async releaseOutboxClaim(claim: OutboxClaim): Promise<void> {
      await db.execute(sql`
        UPDATE user_data_export_outbox outbox
        SET
          attempt_count = attempt_count + 1,
          available_at = ${nextRetryAt},
          updated_at = ${nextOutboxVersion}
        WHERE ${liveOutboxClaim(claim)}
      `);
    },
    async completeOutboxClaims(claims: OutboxClaim[]): Promise<void> {
      if (claims.length === 0) return;
      await db.execute(sql`
        UPDATE user_data_export_outbox outbox
        SET sent_at = clock_timestamp(), updated_at = ${nextOutboxVersion}
        FROM unnest(${sql.param(claims.map(claim => claim.id))}::uuid[], ${sql.param(claims.map(claim => claim.version))}::timestamptz[]) AS claimed(id, version)
        WHERE outbox.id = claimed.id
          AND outbox.updated_at = claimed.version
          AND outbox.sent_at IS NULL
          AND outbox.available_at > clock_timestamp()
      `);
    },
    async releaseOutboxClaims(claims: OutboxClaim[]): Promise<void> {
      if (claims.length === 0) return;
      await db.execute(sql`
        UPDATE user_data_export_outbox outbox
        SET
          attempt_count = attempt_count + 1,
          available_at = ${nextRetryAt},
          updated_at = ${nextOutboxVersion}
        FROM unnest(${sql.param(claims.map(claim => claim.id))}::uuid[], ${sql.param(claims.map(claim => claim.version))}::timestamptz[]) AS claimed(id, version)
        WHERE outbox.id = claimed.id
          AND outbox.updated_at = claimed.version
          AND outbox.sent_at IS NULL
          AND outbox.available_at > clock_timestamp()
      `);
    },
    async readyObject(exportId: string, kiloUserId: string): Promise<ReadyExportObject | null> {
      const rows = await db.execute<ReadyExportObject>(sql`
        SELECT r2_object_key, expires_at
        FROM user_data_exports
        WHERE id = ${exportId}
          AND ${callerMayAccess(kiloUserId)}
          AND status = 'ready' AND expires_at > now() AND r2_object_key IS NOT NULL
        LIMIT 1
      `);
      return rows.rows[0] ?? null;
    },
    async releaseForRetry(exportId: string, generation: number, leaseToken: string): Promise<void> {
      await db.execute(sql`
        UPDATE user_data_exports
        SET status = 'queued', lease_token = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = ${exportId} AND dispatch_generation = ${generation}
          AND status IN (${leasedStatusesSql}) AND lease_token = ${leaseToken}
      `);
    },
    async reconcile(): Promise<void> {
      await db.execute(
        failAndScheduleObjectDeletion(sql`
          UPDATE user_data_exports
          SET status = 'failed', failure_code = 'processing_attempts_exhausted',
            last_error_redacted = 'The export could not be completed after multiple attempts.',
            lease_token = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE status IN (${leasedStatusesSql})
            AND attempt_count >= ${USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS}
            AND lease_expires_at < now()
        `)
      );
      await db.execute(sql`
        WITH stale AS (
          UPDATE user_data_exports
          SET status = 'queued', lease_token = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE status IN (${leasedStatusesSql})
            AND attempt_count < ${USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS}
            AND lease_expires_at < now()
          RETURNING id, dispatch_generation
        )
        UPDATE user_data_export_outbox AS outbox
        SET sent_at = NULL, available_at = now(), updated_at = ${nextOutboxVersion}
        FROM stale
        WHERE outbox.export_id = stale.id
          AND outbox.generation = stale.dispatch_generation
          AND outbox.operation = ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}
          AND outbox.sent_at IS NOT NULL
      `);
    },
    async expiredObjects(): Promise<StoredObject[]> {
      const rows = await db.execute<StoredObject>(sql`
        SELECT id, r2_object_key
        FROM user_data_exports
        WHERE status = 'ready' AND expires_at <= now() AND r2_object_key IS NOT NULL
        ORDER BY expires_at, id
        LIMIT 10
      `);
      return rows.rows;
    },
    async markExpired(exportId: string): Promise<void> {
      await db.execute(sql`
        UPDATE user_data_exports
        SET status = 'expired', r2_object_key = NULL, r2_etag = NULL, updated_at = now()
        WHERE id = ${exportId} AND status = 'ready' AND expires_at <= now()
      `);
    },
    async failedMultipartUploads(): Promise<MultipartUpload[]> {
      const rows = await db.execute<MultipartUpload>(sql`
        SELECT id, multipart_upload_id
        FROM user_data_exports
        WHERE status = 'failed' AND multipart_upload_id IS NOT NULL
        ORDER BY updated_at, id
        LIMIT 100
      `);
      return rows.rows;
    },
    async clearMultipartUpload(exportId: string): Promise<void> {
      await db.execute(sql`
        UPDATE user_data_exports
        SET multipart_upload_id = NULL, updated_at = now()
        WHERE id = ${exportId} AND status = 'failed'
      `);
    },
    async pendingObjectDeletions(): Promise<ObjectDeletion[]> {
      const rows = await db.execute<ObjectDeletion>(sql`
        SELECT object_key, multipart_upload_id
        FROM user_data_export_object_deletions
        WHERE available_at <= now()
        ORDER BY available_at, created_at, object_key
        LIMIT 100
      `);
      return rows.rows;
    },
    async completeObjectDeletion(objectKey: string): Promise<void> {
      await db.execute(sql`
        DELETE FROM user_data_export_object_deletions WHERE object_key = ${objectKey}
      `);
    },
    async recordObjectDeletionFailure(objectKey: string): Promise<void> {
      await db.execute(sql`
        UPDATE user_data_export_object_deletions
        SET attempt_count = attempt_count + 1,
          available_at = ${nextRetryAt},
          updated_at = now()
        WHERE object_key = ${objectKey}
      `);
    },
    async completeObjectDeletions(objectKeys: string[]): Promise<void> {
      if (objectKeys.length === 0) return;
      await db.execute(sql`
        DELETE FROM user_data_export_object_deletions
        WHERE object_key = ANY(${sql.param(objectKeys)}::text[])
      `);
    },
    async recordObjectDeletionFailures(objectKeys: string[]): Promise<void> {
      if (objectKeys.length === 0) return;
      await db.execute(sql`
        UPDATE user_data_export_object_deletions
        SET attempt_count = attempt_count + 1,
          available_at = ${nextRetryAt},
          updated_at = now()
        WHERE object_key = ANY(${sql.param(objectKeys)}::text[])
      `);
    },
    async pendingNotifications(): Promise<PendingNotification[]> {
      // Query each pending-email status as its own literal branch so PostgreSQL can
      // prove each branch predicate against its single-status partial index without
      // OR-clause implication, then merge the ordered branches and take the first page.
      const rows = await db.execute<PendingNotification>(sql`
        SELECT id
        FROM (
          (
            SELECT id, completed_at
            FROM user_data_exports
            WHERE status = 'ready' AND expires_at > now()
              AND email_attempt_count < ${USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS}
              AND email_status = 'pending'
            ORDER BY completed_at, id
            LIMIT 100
          )
          UNION ALL
          (
            SELECT id, completed_at
            FROM user_data_exports
            WHERE status = 'ready' AND expires_at > now()
              AND email_attempt_count < ${USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS}
              AND email_status = 'sending' AND email_lease_expires_at < now()
            ORDER BY completed_at, id
            LIMIT 100
          )
        ) AS pending
        ORDER BY completed_at, id
        LIMIT 100
      `);
      return rows.rows;
    },
  };
}

type ExportQueueRow = { id: string; export_id: string; generation: number };

export type ReplicaDatabase = {
  query: ReplicaQuery;
  close: () => Promise<void>;
};

type ReplicaPool = {
  query: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  end: () => Promise<void>;
};

/**
 * Build one invocation-scoped warehouse connection pool.
 *
 * `database` only labels spans, so pass the logical binding name rather than anything
 * derived from the connection string, which carries credentials.
 *
 * Every source page an export reads passes through here, and Hyperdrive is not
 * auto-instrumented, so this is the one place that can make read cost visible. The pool
 * has one client because pages are read sequentially. Keeping it for the invocation avoids
 * reconnecting for every page while still preventing I/O state from crossing invocations.
 * Callers must await each query before starting the next; max: 1 is a guard, not a source
 * of query parallelism.
 *
 * The query text is intentionally not recorded. The enclosing per-source span already
 * identifies which of the six queries ran, so the text would add bytes to every span
 * without adding information, and keeping it out avoids growing the exported surface.
 */
export function createReplicaDatabase(
  binding: HyperdriveBinding,
  database: string,
  createPool: (config: pg.PoolConfig) => ReplicaPool = config => {
    const pool = new pg.Pool(config);
    // node-postgres emits idle-client failures through EventEmitter rather than through
    // query(). Without a listener they become uncaught errors for the invocation.
    pool.on('error', error => {
      logExportEvent('warn', 'postgres_pool_error', {
        database,
        ...safeError(error),
      });
    });
    return {
      query: (text, values) => pool.query<Record<string, unknown>>(text, values),
      end: () => pool.end(),
    };
  }
): ReplicaDatabase {
  const pool = createPool({
    connectionString: binding.connectionString,
    max: 1,
    statement_timeout: 30_000,
    types: databaseTypeParsers,
  });
  return {
    query: (text, values) =>
      withSpan(
        'postgres_read_page',
        { 'db.system.name': 'postgresql', 'db.name': database },
        async span => {
          try {
            const result = await pool.query(text, values);
            span.setAttribute('db.response.returned_rows', result.rows.length);
            return result.rows;
          } catch (error) {
            span.setAttribute('db.read.failed', true);
            setSpanFields(span, safeError(error));
            throw error;
          }
        }
      ),
    close: () => pool.end(),
  };
}

export const __test__ = { callerMayAccess };
