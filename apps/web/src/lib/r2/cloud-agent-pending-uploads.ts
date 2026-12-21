import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { TRPCError } from '@trpc/server';
import { randomUUID } from 'crypto';
import { and, asc, eq, gt, inArray, like, ne, not, sql, type SQL } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getR2Client, r2CloudAgentAttachmentsBucketName } from '@kilocode/web-shared/lib/r2/client';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
  CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH,
  CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT,
} from '@/lib/cloud-agent/constants';
import { cloud_agent_pending_uploads } from '@kilocode/db/schema';

const CLOUD_AGENT_PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export type AdmitPendingUploadParams = {
  kiloUserId: string;
  messageUuid: string;
  attachmentId: string;
  objectKey: string;
  /** Key admitted instead of objectKey when objectKey's row is no longer 'pending'. */
  freshObjectKey: string;
  byteSize: number;
};

/**
 * Admit an upload into the pending-upload ledger and return the admitted
 * object key. The presigned composer path admits before signing, and the Kilo
 * Bot path admits before its own write, so both share one per-account ceiling
 * and one reaper. Runs in one transaction: take the per-user advisory
 * lock, count rows per message and per account, reject at either bound, reject
 * oversized uploads, then admit a pending row with a 24-hour lease.
 *
 * A client Retry presigns the same ids. If the attachment already has a
 * 'pending' row, that row is refreshed in place, keeps its key (which can be
 * an earlier fresh key), and does not count against either bound. Otherwise a
 * row for objectKey in any other state keeps its key, and the upload gets freshObjectKey:
 * a release claims the row as 'released', which keeps the key while the
 * presigned URL may still be valid so a late PUT is still attributable, a
 * reaper claim sets 'reaped' before its DeleteObject runs, so a PUT to the old
 * key could land before that delete, and a 'linked' key holds an attachment a
 * dispatched message refers to. Only 'pending' rows count against the
 * per-message ceiling, while 'pending' and 'released' rows count against the
 * per-account ceiling until the reaper marks them 'reaped'; 'linked' and
 * 'reaped' rows hold no quota. The row is later flipped to 'linked' by
 * linkPendingUploads before the message is dispatched, or deleted by the
 * reaper in every non-linked state.
 */
export async function admitPendingUpload({
  kiloUserId,
  messageUuid,
  attachmentId,
  objectKey,
  freshObjectKey,
  byteSize,
}: AdmitPendingUploadParams): Promise<string> {
  return db.transaction(async tx => {
    // The composer presigns every attached file at once, and the account-wide
    // count below spans messages, so an unlocked count-then-insert lets
    // parallel admits all read the same count and insert past a bound. The
    // per-user lock covers both bounds and releases on commit or rollback.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`cloud-agent-pending-upload-user:${kiloUserId}`}))`
    );

    // A retry of this attachment: same id and same key suffix. A different
    // suffix is a different file type, so its row must not be reused.
    const suffix = objectKey.slice(objectKey.lastIndexOf('.'));
    const sameAttachment = and(
      eq(cloud_agent_pending_uploads.attachment_id, attachmentId),
      like(cloud_agent_pending_uploads.object_key, `%${suffix}`)
    );

    const sameAttachmentInMessage = and(
      sameAttachment,
      eq(cloud_agent_pending_uploads.message_uuid, messageUuid)
    );
    const messageCountCondition = and(
      eq(cloud_agent_pending_uploads.message_uuid, messageUuid),
      eq(cloud_agent_pending_uploads.status, 'pending'),
      not(sameAttachment ?? sql`false`)
    );
    const accountCountCondition = not(
      and(eq(cloud_agent_pending_uploads.status, 'pending'), sameAttachmentInMessage) ?? sql`false`
    );
    const sameAttachmentPendingInMessage = and(
      eq(cloud_agent_pending_uploads.status, 'pending'),
      sameAttachmentInMessage
    );
    const countRows = await tx
      .select({
        messagePendingCount: sql<number>`(count(*) filter (where ${messageCountCondition}))::int`,
        accountPendingCount: sql<number>`(count(*) filter (where ${accountCountCondition}))::int`,
        sameAttachmentPendingCount: sql<number>`(count(*) filter (where ${
          sameAttachmentPendingInMessage ?? sql`false`
        }))::int`,
      })
      .from(cloud_agent_pending_uploads)
      .where(
        and(
          eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
          inArray(cloud_agent_pending_uploads.status, ['pending', 'released'])
        )
      );
    const messagePendingCount = countRows[0]?.messagePendingCount ?? 0;

    if (messagePendingCount >= CLOUD_AGENT_ATTACHMENT_MAX_COUNT) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`,
      });
    }

    const accountPendingCount = countRows[0]?.accountPendingCount ?? 0;

    if (accountPendingCount >= CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
      });
    }

    const sizeRefusal = pendingUploadByteSizeRefusal(byteSize);
    if (sizeRefusal) throw sizeRefusal;

    const expiresAt = new Date(Date.now() + CLOUD_AGENT_PENDING_UPLOAD_TTL_MS).toISOString();

    // Release, the reaper and linkPendingUploads do not take this lock, so the
    // status check must be in the same statement as the refresh.
    const refreshed = await tx
      .update(cloud_agent_pending_uploads)
      .set({ byte_size: byteSize, expires_at: expiresAt })
      .where(
        and(
          eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
          eq(cloud_agent_pending_uploads.message_uuid, messageUuid),
          sameAttachment,
          eq(cloud_agent_pending_uploads.status, 'pending')
        )
      )
      .returning({ object_key: cloud_agent_pending_uploads.object_key });
    const refreshedKey = refreshed[0]?.object_key;
    if (refreshedKey !== undefined) return refreshedKey;

    // A concurrent release (or link/reaper claim) took the matched pending row
    // after the count, or a failed reaper delete put it back to pending. Only
    // a pending same-attachment row was excluded from the first count, so the
    // recount is needed only when one existed and the refresh missed it.
    if ((countRows[0]?.sameAttachmentPendingCount ?? 0) > 0) {
      const fallbackCountRows = await tx
        .select({
          messagePendingCount: sql<number>`(count(*) filter (where ${and(
            eq(cloud_agent_pending_uploads.message_uuid, messageUuid),
            eq(cloud_agent_pending_uploads.status, 'pending')
          )}))::int`,
          accountPendingCount: sql<number>`count(*)::int`,
        })
        .from(cloud_agent_pending_uploads)
        .where(
          and(
            eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
            inArray(cloud_agent_pending_uploads.status, ['pending', 'released'])
          )
        );
      if ((fallbackCountRows[0]?.messagePendingCount ?? 0) >= CLOUD_AGENT_ATTACHMENT_MAX_COUNT) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`,
        });
      }
      if (
        (fallbackCountRows[0]?.accountPendingCount ?? 0) >=
        CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
        });
      }
    }

    const row = {
      kilo_user_id: kiloUserId,
      message_uuid: messageUuid,
      attachment_id: attachmentId,
      byte_size: byteSize,
      status: 'pending',
      expires_at: expiresAt,
    };
    const inserted = await tx
      .insert(cloud_agent_pending_uploads)
      .values({ ...row, id: randomUUID(), object_key: objectKey })
      .onConflictDoNothing({ target: cloud_agent_pending_uploads.object_key })
      .returning({ id: cloud_agent_pending_uploads.id });
    if (inserted.length > 0) return objectKey;

    await tx
      .insert(cloud_agent_pending_uploads)
      .values({ ...row, id: randomUUID(), object_key: freshObjectKey });
    return freshObjectKey;
  });
}

export type AdmitPendingUploadsResultItem =
  | { admitted: true; objectKey: string }
  | { admitted: false; error: TRPCError };

type WorkingRow = {
  id: string | null;
  attachment_id: string;
  object_key: string;
  message_uuid: string;
  status: 'pending' | 'linked' | 'released' | 'reaped';
  sourceIndex?: number;
};

type InsertSlot = {
  index: number;
  params: AdmitPendingUploadParams;
  syntheticRow?: WorkingRow;
};

function pendingUploadConflictRefusal(): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message: 'Attachment object key is already in use',
  });
}

function pendingUploadByteSizeRefusal(byteSize: number): TRPCError | undefined {
  if (!Number.isInteger(byteSize) || byteSize < 0) {
    return new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Attachment size is invalid',
    });
  }
  if (byteSize > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES) {
    return new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Attachment exceeds the maximum size',
    });
  }
  return undefined;
}

/**
 * Batch admission for one message's attachments. Uses one transaction, one
 * per-user advisory lock, and one read of the user's pending and released
 * rows, then admits each eligible item in input order while returning per-item
 * refusals for the items that run past a quota. A refused item never aborts an
 * admitted one.
 */
export async function admitPendingUploads(
  uploads: AdmitPendingUploadParams[]
): Promise<AdmitPendingUploadsResultItem[]> {
  const firstUpload = uploads[0];
  if (!firstUpload) return [];
  const kiloUserId = firstUpload.kiloUserId;
  if (uploads.some(upload => upload.kiloUserId !== kiloUserId)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A batch of pending uploads must belong to one user',
    });
  }

  return db.transaction(async tx => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`cloud-agent-pending-upload-user:${kiloUserId}`}))`
    );

    const pendingRows = await tx
      .select({
        id: cloud_agent_pending_uploads.id,
        attachment_id: cloud_agent_pending_uploads.attachment_id,
        object_key: cloud_agent_pending_uploads.object_key,
        message_uuid: cloud_agent_pending_uploads.message_uuid,
        status: cloud_agent_pending_uploads.status,
      })
      .from(cloud_agent_pending_uploads)
      .where(
        and(
          eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
          inArray(cloud_agent_pending_uploads.status, ['pending', 'released'])
        )
      );

    // Track the rows this transaction has admitted so each item is counted
    // against the same bounds an earlier item in the batch consumed. Released
    // rows still count against the per-account ceiling until reaped.
    const workingRows: WorkingRow[] = pendingRows.map(row => ({
      ...row,
      status: row.status === 'pending' ? 'pending' : 'released',
    }));
    const matchesSameAttachment = (
      upload: AdmitPendingUploadParams,
      row: { attachment_id: string; object_key: string }
    ) => {
      const suffix = upload.objectKey.slice(upload.objectKey.lastIndexOf('.'));
      return row.attachment_id === upload.attachmentId && row.object_key.endsWith(suffix);
    };
    const expiresAt = new Date(Date.now() + CLOUD_AGENT_PENDING_UPLOAD_TTL_MS).toISOString();
    const results: (AdmitPendingUploadsResultItem | undefined)[] = uploads.map(() => undefined);
    const insertSlots: InsertSlot[] = [];
    const duplicateSlots: {
      index: number;
      sourceIndex: number;
      params: AdmitPendingUploadParams;
    }[] = [];

    // Resolve each item's refresh before allocating the next item, so a lost
    // refresh cannot let a later item take the slot an earlier retry still
    // needs under the documented input priority.
    for (const [index, upload] of uploads.entries()) {
      const matchesSame = (row: { attachment_id: string; object_key: string }) =>
        matchesSameAttachment(upload, row);

      const messagePendingCount = workingRows.filter(
        row =>
          row.status === 'pending' && row.message_uuid === upload.messageUuid && !matchesSame(row)
      ).length;
      if (messagePendingCount >= CLOUD_AGENT_ATTACHMENT_MAX_COUNT) {
        results[index] = {
          admitted: false,
          error: new TRPCError({
            code: 'BAD_REQUEST',
            message: `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`,
          }),
        };
        continue;
      }

      const accountPendingCount = workingRows.filter(
        row =>
          row.status !== 'linked' &&
          row.status !== 'reaped' &&
          !(row.status === 'pending' && matchesSame(row) && row.message_uuid === upload.messageUuid)
      ).length;
      if (accountPendingCount >= CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT) {
        results[index] = {
          admitted: false,
          error: new TRPCError({
            code: 'BAD_REQUEST',
            message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
          }),
        };
        continue;
      }

      const sizeRefusal = pendingUploadByteSizeRefusal(upload.byteSize);
      if (sizeRefusal) {
        results[index] = { admitted: false, error: sizeRefusal };
        continue;
      }

      const refreshRow = workingRows.find(
        row =>
          row.status === 'pending' && row.message_uuid === upload.messageUuid && matchesSame(row)
      );
      if (refreshRow) {
        if (refreshRow.sourceIndex !== undefined) {
          duplicateSlots.push({ index, sourceIndex: refreshRow.sourceIndex, params: upload });
          continue;
        }
        if (refreshRow.id !== null) {
          refreshRow.sourceIndex = index;
          const refreshed = await tx
            .update(cloud_agent_pending_uploads)
            .set({ byte_size: upload.byteSize, expires_at: expiresAt })
            .where(
              and(
                eq(cloud_agent_pending_uploads.id, refreshRow.id),
                eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
                eq(cloud_agent_pending_uploads.message_uuid, upload.messageUuid),
                eq(cloud_agent_pending_uploads.status, 'pending')
              )
            )
            .returning({ object_key: cloud_agent_pending_uploads.object_key });
          const refreshedKey = refreshed[0]?.object_key;
          if (refreshedKey !== undefined) {
            results[index] = { admitted: true, objectKey: refreshedKey };
            continue;
          }

          // A concurrent release took it after the count, or a failed reaper
          // delete restored it to pending. Read its current state, then admit
          // a fresh row only while every pending/released row (including a
          // restored row) leaves room under both ceilings.
          const [current] = await tx
            .select({ status: cloud_agent_pending_uploads.status })
            .from(cloud_agent_pending_uploads)
            .where(eq(cloud_agent_pending_uploads.id, refreshRow.id))
            .limit(1);
          const currentStatus = current?.status;
          refreshRow.status =
            currentStatus === 'pending' ||
            currentStatus === 'linked' ||
            currentStatus === 'released' ||
            currentStatus === 'reaped'
              ? currentStatus
              : 'reaped';

          const fallbackMessagePendingCount = workingRows.filter(
            row => row.status === 'pending' && row.message_uuid === upload.messageUuid
          ).length;
          if (fallbackMessagePendingCount >= CLOUD_AGENT_ATTACHMENT_MAX_COUNT) {
            results[index] = {
              admitted: false,
              error: new TRPCError({
                code: 'BAD_REQUEST',
                message: `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`,
              }),
            };
            continue;
          }
          const fallbackAccountPendingCount = workingRows.filter(
            row => row.status !== 'linked' && row.status !== 'reaped'
          ).length;
          if (fallbackAccountPendingCount >= CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT) {
            results[index] = {
              admitted: false,
              error: new TRPCError({
                code: 'BAD_REQUEST',
                message: `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`,
              }),
            };
            continue;
          }

          const syntheticRow: WorkingRow = {
            id: null,
            attachment_id: upload.attachmentId,
            object_key: upload.objectKey,
            message_uuid: upload.messageUuid,
            status: 'pending',
            sourceIndex: index,
          };
          workingRows.push(syntheticRow);
          insertSlots.push({ index, params: upload, syntheticRow });
          continue;
        }
      }

      const syntheticRow: WorkingRow = {
        id: null,
        attachment_id: upload.attachmentId,
        object_key: upload.objectKey,
        message_uuid: upload.messageUuid,
        status: 'pending',
        sourceIndex: index,
      };
      workingRows.push(syntheticRow);
      insertSlots.push({ index, params: upload, syntheticRow });
    }

    if (insertSlots.length > 0) {
      const rows = insertSlots.map(slot => ({
        slot,
        values: {
          id: randomUUID(),
          kilo_user_id: slot.params.kiloUserId,
          message_uuid: slot.params.messageUuid,
          attachment_id: slot.params.attachmentId,
          object_key: slot.params.objectKey,
          byte_size: slot.params.byteSize,
          status: 'pending' as const,
          expires_at: expiresAt,
        },
      }));
      const inserted = await tx
        .insert(cloud_agent_pending_uploads)
        .values(rows.map(row => row.values))
        .onConflictDoNothing({ target: cloud_agent_pending_uploads.object_key })
        .returning({
          id: cloud_agent_pending_uploads.id,
          object_key: cloud_agent_pending_uploads.object_key,
        });
      // Match returned rows by the id this transaction generated, not by key
      // value, so two slots sharing a key cannot both report the one row.
      const insertedById = new Map(inserted.map(row => [row.id, row]));
      const conflicted: typeof rows = [];
      for (const row of rows) {
        const insertedRow = insertedById.get(row.values.id);
        if (insertedRow) {
          results[row.slot.index] = { admitted: true, objectKey: insertedRow.object_key };
        } else {
          conflicted.push(row);
        }
      }

      if (conflicted.length > 0) {
        const freshRows = conflicted.map(({ slot }) => ({
          slot,
          values: {
            id: randomUUID(),
            kilo_user_id: slot.params.kiloUserId,
            message_uuid: slot.params.messageUuid,
            attachment_id: slot.params.attachmentId,
            object_key: slot.params.freshObjectKey,
            byte_size: slot.params.byteSize,
            status: 'pending' as const,
            expires_at: expiresAt,
          },
        }));
        const freshInserted = await tx
          .insert(cloud_agent_pending_uploads)
          .values(freshRows.map(row => row.values))
          .onConflictDoNothing({ target: cloud_agent_pending_uploads.object_key })
          .returning({
            id: cloud_agent_pending_uploads.id,
            object_key: cloud_agent_pending_uploads.object_key,
          });
        const freshInsertedById = new Map(freshInserted.map(row => [row.id, row]));
        for (const row of freshRows) {
          const insertedRow = freshInsertedById.get(row.values.id);
          if (insertedRow) {
            results[row.slot.index] = { admitted: true, objectKey: insertedRow.object_key };
          } else {
            results[row.slot.index] = {
              admitted: false,
              error: pendingUploadConflictRefusal(),
            };
            if (row.slot.syntheticRow) {
              const syntheticIndex = workingRows.indexOf(row.slot.syntheticRow);
              if (syntheticIndex >= 0) workingRows.splice(syntheticIndex, 1);
            }
          }
        }
      }
    }

    for (const duplicate of duplicateSlots) {
      const source = results[duplicate.sourceIndex];
      if (source?.admitted) {
        await tx
          .update(cloud_agent_pending_uploads)
          .set({ byte_size: duplicate.params.byteSize, expires_at: expiresAt })
          .where(
            and(
              eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
              eq(cloud_agent_pending_uploads.message_uuid, duplicate.params.messageUuid),
              eq(cloud_agent_pending_uploads.object_key, source.objectKey),
              eq(cloud_agent_pending_uploads.status, 'pending')
            )
          );
      }
      results[duplicate.index] = source ?? {
        admitted: false,
        error: pendingUploadConflictRefusal(),
      };
    }

    return results.map(
      result =>
        result ?? {
          admitted: false,
          error: new TRPCError({ code: 'BAD_REQUEST', message: 'Attachment was not admitted' }),
        }
    );
  });
}

export type UpdatePendingUploadByteSizeParams = {
  kiloUserId: string;
  objectKey: string;
  byteSize: number;
};

/**
 * Record the measured body size on an admitted 'pending' row by its owner and
 * key, without reopening the admission transaction, taking the advisory lock,
 * or recounting quota.
 */
export async function updatePendingUploadByteSize({
  kiloUserId,
  objectKey,
  byteSize,
}: UpdatePendingUploadByteSizeParams): Promise<void> {
  const sizeRefusal = pendingUploadByteSizeRefusal(byteSize);
  if (sizeRefusal) throw sizeRefusal;
  const expiresAt = new Date(Date.now() + CLOUD_AGENT_PENDING_UPLOAD_TTL_MS).toISOString();
  const updated = await db
    .update(cloud_agent_pending_uploads)
    .set({ byte_size: byteSize, expires_at: expiresAt })
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.object_key, objectKey),
        eq(cloud_agent_pending_uploads.status, 'pending')
      )
    )
    .returning({ id: cloud_agent_pending_uploads.id });
  if (updated.length === 0) {
    throw new Error('Pending upload is no longer available');
  }
}

export type LinkPendingUploadsResult = {
  /** Object keys this call moved from 'pending' to 'linked', one per row. */
  linkedObjectKeys: string[];
  /**
   * Requested keys whose row the message does not hold: 'released', so a
   * release claimed them and their object is being or has been deleted, or
   * 'reaped', so the object behind them is gone or being deleted, or 'pending'
   * again after a reaper claim's delete put the row back for a later attempt.
   * A message referencing one of these must not be dispatched.
   */
  unlinkedObjectKeys: string[];
};

/** The attachments of one message, as the send and prepare inputs carry them. */
export type DispatchAttachments = { path: string; files: string[] };

/** Object keys of one message's attachments, as the presign helper admitted them. */
export function attachmentObjectKeys(
  kiloUserId: string,
  attachments: DispatchAttachments
): string[] {
  return attachments.files.map(file => `${kiloUserId}/cloud-agent/${attachments.path}/${file}`);
}

/**
 * Flip pending ledger rows to 'linked' for a user's message, and report the
 * requested keys the message does not end up holding. The guarded update links
 * the rows that are still 'pending'; the read-back that follows it in the same
 * transaction finds every requested key whose row is not 'linked', which covers
 * a row a concurrent release or claim took first and a row a failed delete put
 * back for a later attempt. Rows whose object keys are not in the supplied set
 * stay 'pending', so a partial key set leaves unmatched uploads to be reaped. It
 * also returns the keys this call linked, which is the set one dispatch may hand
 * back if the worker later refuses its turn; a row already 'linked' belongs to an
 * earlier dispatch and is not in either list.
 */
async function linkPendingUploadsInTransaction(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  kiloUserId: string,
  messageUuid: string,
  objectKeys: string[]
): Promise<LinkPendingUploadsResult> {
  if (objectKeys.length === 0) return { linkedObjectKeys: [], unlinkedObjectKeys: [] };

  const linked = await tx
    .update(cloud_agent_pending_uploads)
    .set({ status: 'linked' })
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.message_uuid, messageUuid),
        eq(cloud_agent_pending_uploads.status, 'pending'),
        inArray(cloud_agent_pending_uploads.object_key, objectKeys)
      )
    )
    .returning({ object_key: cloud_agent_pending_uploads.object_key });

  // Read back every requested key the message does not hold. A row is left
  // 'released' when a release took it and 'reaped' when a reaper claim took it,
  // and is returned to 'pending' when a claim's delete failed, so in every one
  // of those states the object is under the reaper's control and the caller
  // must not dispatch a message that references it.
  const rows = await tx
    .select({ object_key: cloud_agent_pending_uploads.object_key })
    .from(cloud_agent_pending_uploads)
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.message_uuid, messageUuid),
        ne(cloud_agent_pending_uploads.status, 'linked'),
        inArray(cloud_agent_pending_uploads.object_key, objectKeys)
      )
    );

  return {
    linkedObjectKeys: linked.map(row => row.object_key),
    unlinkedObjectKeys: rows.map(row => row.object_key),
  };
}

/** Link a message's attachment rows and report the ones it does not hold. */
export async function linkPendingUploads(
  kiloUserId: string,
  messageUuid: string,
  objectKeys: string[]
): Promise<LinkPendingUploadsResult> {
  if (objectKeys.length === 0) return { linkedObjectKeys: [], unlinkedObjectKeys: [] };

  return db.transaction(tx =>
    linkPendingUploadsInTransaction(tx, kiloUserId, messageUuid, objectKeys)
  );
}

/** Message for a send or prepare whose attachment object is already gone. */
export const CLOUD_AGENT_ATTACHMENT_EXPIRED_MESSAGE =
  'Attachment upload expired. Add the file again to send it.';

/**
 * Link the ledger rows of one message's attachments before its dispatch, so the
 * objects survive the reaper, and refuse the dispatch when the message does not
 * hold one of its rows. The link and the refusal share a transaction, so a
 * refused message keeps every row as it was and a retry after the user
 * re-attaches the file links them all. Keys with no ledger row belong to an
 * uploader that predates the ledger and are left alone.
 *
 * Returns the object keys this call moved to 'linked'. The composer's attachment
 * path is stable across sends from one page, so a later dispatch that finds the
 * rows already linked links nothing; this list is what lets one dispatch hand
 * back exactly its own rows.
 */
export async function linkAttachmentsForDispatch(
  kiloUserId: string,
  attachments: DispatchAttachments | undefined
): Promise<string[]> {
  if (!attachments || attachments.files.length === 0) return [];

  return db.transaction(async tx => {
    // The link and the refusal share one transaction, so a message whose
    // dispatch is refused keeps all of its rows reapable.
    const { linkedObjectKeys, unlinkedObjectKeys } = await linkPendingUploadsInTransaction(
      tx,
      kiloUserId,
      attachments.path,
      attachmentObjectKeys(kiloUserId, attachments)
    );
    if (unlinkedObjectKeys.length > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: CLOUD_AGENT_ATTACHMENT_EXPIRED_MESSAGE,
      });
    }
    return linkedObjectKeys;
  });
}

/**
 * Hand back exactly the rows one dispatch linked, after the worker refused that
 * turn. The caller supplies the keys the link returned, so an attachment an
 * earlier accepted send holds keeps its state even though the composer reuses
 * the path. The rows keep their original lease, so the abandoned-upload reaper
 * claims them on its next run once that lease lapses. Returns the number of rows
 * handed back.
 */
export async function releaseUnadmittedUploads(
  kiloUserId: string,
  messageUuid: string,
  linkedObjectKeys: string[]
): Promise<number> {
  if (linkedObjectKeys.length === 0) return 0;

  const released = await db
    .update(cloud_agent_pending_uploads)
    .set({ status: 'pending' })
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.message_uuid, messageUuid),
        eq(cloud_agent_pending_uploads.status, 'linked'),
        inArray(cloud_agent_pending_uploads.object_key, linkedObjectKeys)
      )
    )
    .returning({ id: cloud_agent_pending_uploads.id });

  return released.length;
}

export type ReapAbandonedUploadsSummary = {
  reaped: number;
};

/**
 * Delete these private objects in one quiet batch and report which keys
 * succeeded and which failed. Deleting an absent key is a no-op, so a retry is
 * safe.
 */
async function deletePendingUploadObjects(
  objectKeys: string[]
): Promise<{ deletedKeys: string[]; failedKeys: string[] }> {
  if (objectKeys.length === 0) return { deletedKeys: [], failedKeys: [] };

  try {
    const response = await (
      await getR2Client()
    ).send(
      new DeleteObjectsCommand({
        Bucket: r2CloudAgentAttachmentsBucketName,
        Delete: {
          Objects: objectKeys.map(Key => ({ Key })),
          Quiet: true,
        },
      })
    );
    const failedKeySet = new Set(
      (response.Errors ?? [])
        .map(error => error.Key)
        .filter((key): key is string => key !== undefined)
    );
    const failedKeys = objectKeys.filter(key => failedKeySet.has(key));
    if (failedKeys.length > 0) {
      console.error('[cloud-agent] Failed to delete abandoned uploads', failedKeys);
    }
    const deletedKeys = objectKeys.filter(key => !failedKeySet.has(key));
    return { deletedKeys, failedKeys };
  } catch (error) {
    console.error('[cloud-agent] Failed to delete abandoned uploads', objectKeys, error);
    return { deletedKeys: [], failedKeys: objectKeys };
  }
}

/**
 * Claim these rows in one statement, delete their objects, then put back to
 * 'pending' any row whose delete failed so a later reaper run retries it.
 * Claiming in the same guarded update that selects the rows is what makes the
 * ledger the single authority for a delete: a row that a link or a release has
 * already moved out of the predicate is never claimed, and the flip to
 * 'reaped' commits before DeleteObject runs. Every dispatch links a message's
 * attachment rows before the worker can accept the turn, so a row that is
 * still claimable belongs to no accepted message. Returns the number of rows
 * claimed and the number of objects actually deleted.
 */
async function claimAndDeleteUploadObjects(
  claim: SQL | undefined
): Promise<{ claimed: number; deleted: number }> {
  const claimed = await db
    .update(cloud_agent_pending_uploads)
    .set({ status: 'reaped' })
    .where(claim)
    .returning({ object_key: cloud_agent_pending_uploads.object_key });

  if (claimed.length === 0) return { claimed: 0, deleted: 0 };

  const { deletedKeys, failedKeys } = await deletePendingUploadObjects(
    claimed.map(row => row.object_key)
  );

  if (failedKeys.length > 0) {
    await db
      .update(cloud_agent_pending_uploads)
      .set({ status: 'pending' })
      .where(
        and(
          eq(cloud_agent_pending_uploads.status, 'reaped'),
          inArray(cloud_agent_pending_uploads.object_key, failedKeys)
        )
      );
  }

  return { claimed: claimed.length, deleted: deletedKeys.length };
}

/**
 * Release a set of pending rows out of the per-message quota while keeping
 * them counted against the per-account quota until the reaper marks them
 * 'reaped', when the caller abandons the files before sending (e.g. removes
 * them from the composer). Only the caller's own 'pending' rows are claimed, by
 * flipping them to 'released'; 'linked' rows (already sent) and other users'
 * rows stay untouched.
 *
 * The claim extends each row's `expires_at` to the presigned-URL TTL, so the
 * key stays on the row while the URL a client already holds can still accept a
 * PUT, and a late upload remains attributable. The objects are then deleted
 * best effort. A failed delete leaves the row 'released' and logs it: the
 * abandoned-upload reaper deletes every non-linked state, so it retries on its
 * next run once the lease lapses.
 */
export async function releasePendingUploads(
  kiloUserId: string,
  objectKeys: string[]
): Promise<void> {
  if (objectKeys.length === 0) return;

  const releasedAt = new Date(
    Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
  ).toISOString();

  const claimed = await db
    .update(cloud_agent_pending_uploads)
    .set({ status: 'released', expires_at: releasedAt })
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.status, 'pending'),
        inArray(cloud_agent_pending_uploads.object_key, objectKeys)
      )
    )
    .returning({ object_key: cloud_agent_pending_uploads.object_key });

  if (claimed.length === 0) return;

  await deletePendingUploadObjects(claimed.map(row => row.object_key));
}

/**
 * Claim and delete a caller's own 'pending' rows immediately, freeing their
 * per-account quota once their objects are gone. Server-side callers that write
 * objects directly, such as Kilo Bot, have issued no presigned URL and can give
 * failed reservations back without keeping them 'released' until a lease
 * lapses. Claiming as 'released' keeps the rows counted against the per-account
 * ceiling while DeleteObjects runs, so a concurrent admission cannot consume
 * the slot before a failed delete leaves the row for the reaper to retry; only
 * successfully deleted keys become 'reaped'. A failed delete leaves the row
 * 'released', which does not count against the per-message ceiling.
 */
export async function reapPendingUploads(kiloUserId: string, objectKeys: string[]): Promise<void> {
  if (objectKeys.length === 0) return;

  const releasedAt = new Date(
    Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
  ).toISOString();
  const claimed = await db
    .update(cloud_agent_pending_uploads)
    .set({ status: 'released', expires_at: releasedAt })
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.status, 'pending'),
        inArray(cloud_agent_pending_uploads.object_key, objectKeys)
      )
    )
    .returning({ object_key: cloud_agent_pending_uploads.object_key });

  if (claimed.length === 0) return;

  const { deletedKeys } = await deletePendingUploadObjects(claimed.map(row => row.object_key));
  if (deletedKeys.length === 0) return;

  await db
    .update(cloud_agent_pending_uploads)
    .set({ status: 'reaped' })
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        eq(cloud_agent_pending_uploads.status, 'released'),
        inArray(cloud_agent_pending_uploads.object_key, deletedKeys)
      )
    );
}

/**
 * Purge live upload objects in two id-ordered, bounded-batch sweeps.
 * Account deletion requires a completed purge; incomplete cleanup throws and
 * retains pending records for a later attempt. Every state that still holds a
 * live object is swept: 'pending', 'linked' and 'released'.
 */
export async function purgeUserPendingUploads(kiloUserId: string): Promise<void> {
  for (let pass = 0; pass < 2; pass++) {
    let cursor = '';

    for (;;) {
      const batch = await db
        .select({ id: cloud_agent_pending_uploads.id })
        .from(cloud_agent_pending_uploads)
        .where(
          and(
            eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
            inArray(cloud_agent_pending_uploads.status, ['pending', 'linked', 'released']),
            gt(cloud_agent_pending_uploads.id, cursor)
          )
        )
        .orderBy(asc(cloud_agent_pending_uploads.id))
        .limit(CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH);

      if (batch.length === 0) break;

      cursor = batch[batch.length - 1].id;

      await claimAndDeleteUploadObjects(
        and(
          eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
          inArray(cloud_agent_pending_uploads.status, ['pending', 'linked', 'released']),
          inArray(
            cloud_agent_pending_uploads.id,
            batch.map(row => row.id)
          )
        )
      );
    }
  }

  const remaining = await db
    .select({ id: cloud_agent_pending_uploads.id })
    .from(cloud_agent_pending_uploads)
    .where(
      and(
        eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),
        inArray(cloud_agent_pending_uploads.status, ['pending', 'linked', 'released'])
      )
    )
    .limit(1);

  if (remaining.length > 0) {
    throw new Error('Cloud Agent attachment cleanup incomplete');
  }
}

/**
 * Delete the private R2 objects behind abandoned uploads whose lease has
 * lapsed, one bounded batch per run. Both 'pending' rows (an upload that never
 * sent) and 'released' rows (an object a release tried to delete, whose claim
 * kept it until the presigned URL expired) are picked. The batch is selected in
 * the same statement that claims it, and the claim re-checks the state and the
 * lease, so a row linked or refreshed since the pick is skipped rather than
 * stripped of its object.
 */
export async function reapAbandonedUploads(): Promise<ReapAbandonedUploadsSummary> {
  const expiredBatch = db
    .select({ id: cloud_agent_pending_uploads.id })
    .from(cloud_agent_pending_uploads)
    .where(
      and(
        inArray(cloud_agent_pending_uploads.status, ['pending', 'released']),
        sql`${cloud_agent_pending_uploads.expires_at} < now()`
      )
    )
    .limit(CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH);

  const { deleted } = await claimAndDeleteUploadObjects(
    and(
      inArray(cloud_agent_pending_uploads.status, ['pending', 'released']),
      // The row is re-read when the claim writes it, so a lease that a retry
      // presign refreshed after the batch was picked must not be reaped.
      sql`${cloud_agent_pending_uploads.expires_at} < now()`,
      inArray(cloud_agent_pending_uploads.id, expiredBatch)
    )
  );

  return { reaped: deleted };
}
