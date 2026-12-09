import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { webhook_event_signatures, webhook_events, webhook_events_v2 } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { after } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { Owner } from '@/lib/integrations/core/types';
import { withWebhookEventPartitions } from '@/lib/integrations/db/webhook-event-partitions';
import {
  deleteWebhookEventObjects,
  putWebhookEventObject,
  webhookEventObjectKey,
  webhookEventsBucketName,
} from '@/lib/r2/webhook-events';

/**
 * Identifies a row of the partitioned `webhook_events_v2`. `createdAt` lets
 * updates touch one partition instead of probing all of them, so it must be
 * passed back exactly as it was written or read.
 */
export type WebhookEventRef = { id: string; createdAt: string };

/**
 * Whether the pre-partitioning `webhook_events` table already holds this
 * delivery. Until its rows age out, a redelivery of an event accepted before
 * the switch is only recorded there. Remove once that table is dropped.
 */
export async function legacyWebhookEventIdForSignature(
  tx: DrizzleTransaction,
  eventSignature: string
): Promise<string | null> {
  const [row] = await tx
    .select({ id: webhook_events.id })
    .from(webhook_events)
    .where(eq(webhook_events.event_signature, eventSignature))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Claims a delivery signature for `event`. Returns false when another delivery
 * already holds it. A concurrent claim of the same signature waits for this
 * transaction, so if the event insert that follows fails and the transaction
 * rolls back, the delivery can be claimed again on retry.
 */
export async function claimWebhookEventSignature(
  tx: DrizzleTransaction,
  eventSignature: string,
  event: WebhookEventRef
): Promise<boolean> {
  const claimed = await tx
    .insert(webhook_event_signatures)
    .values({
      event_signature: eventSignature,
      webhook_event_id: event.id,
      webhook_event_created_at: event.createdAt,
    })
    .onConflictDoNothing({ target: webhook_event_signatures.event_signature })
    .returning({ eventSignature: webhook_event_signatures.event_signature });
  return claimed.length > 0;
}

/** A new event identity, generated in the app so the insert need not return it. */
export function newWebhookEventRef(): WebhookEventRef {
  return { id: crypto.randomUUID(), createdAt: new Date().toISOString() };
}

function reportWebhookEventObjectFailure(
  stage: 'schedule' | 'upload' | 'delete',
  event: WebhookEventRef,
  error: unknown
) {
  errorExceptInTest(`Failed to ${stage} webhook event object:`, event.id, error);
  captureException(error, {
    tags: { source: 'webhook_event_object', stage },
    extra: { eventId: event.id, createdAt: event.createdAt },
  });
}

async function webhookEventExists(event: WebhookEventRef): Promise<boolean> {
  return db.transaction(async tx => {
    // FOR SHARE waits for a release or user deletion that has deleted the row
    // but not yet committed, and then skips the row. User deletion holds that
    // lock across its R2 calls, so the wait is bounded; a timeout throws and
    // leaves the object to the bucket's lifecycle rule.
    await tx.execute(sql`SET LOCAL lock_timeout = '30s'`);
    const [row] = await tx
      .select({ id: webhook_events_v2.id })
      .from(webhook_events_v2)
      .where(
        and(eq(webhook_events_v2.id, event.id), eq(webhook_events_v2.created_at, event.createdAt))
      )
      .for('share');
    return row !== undefined;
  });
}

/**
 * Uploads the payload and headers to R2 after the response, so the upload
 * adds no latency or failure to the webhook. Failures are reported, never
 * thrown.
 */
function scheduleWebhookEventObjectUpload(
  event: WebhookEventRef,
  body: { payload: unknown; headers: unknown }
) {
  if (!webhookEventsBucketName()) return;
  try {
    // Serialized now, so handlers that run before the upload cannot change it.
    const serialized = JSON.stringify(body);
    after(async () => {
      const key = webhookEventObjectKey(event);
      try {
        await putWebhookEventObject(key, serialized);
      } catch (error) {
        // A failed PUT may still have stored the object, so the check below runs anyway.
        reportWebhookEventObjectFailure('upload', event, error);
      }
      try {
        // A release or user deletion that removed the row before this upload
        // finished could not delete the object, so it is deleted here.
        if (!(await webhookEventExists(event))) {
          await deleteWebhookEventObjects([key]);
        }
      } catch (error) {
        reportWebhookEventObjectFailure('delete', event, error);
      }
    });
  } catch (error) {
    reportWebhookEventObjectFailure('schedule', event, error);
  }
}

/**
 * Logs a webhook event. The row holds NULL payload and headers; both are
 * stored in R2 once the row is committed.
 * Returns isDuplicate=true if the delivery signature was already accepted
 */
export async function logWebhookEvent(data: {
  owner: Owner;
  platform: string;
  event_type: string;
  event_action: string;
  payload: unknown;
  headers: unknown;
  event_signature: string;
}): Promise<{ event?: WebhookEventRef; isDuplicate: boolean }> {
  const event = newWebhookEventRef();

  const result = await withWebhookEventPartitions(db, () =>
    db.transaction(async tx => {
      if (await legacyWebhookEventIdForSignature(tx, data.event_signature)) {
        console.log('Duplicate webhook event detected:', data.event_signature);
        return { isDuplicate: true };
      }
      if (!(await claimWebhookEventSignature(tx, data.event_signature, event))) {
        console.log('Duplicate webhook event detected:', data.event_signature);
        return { isDuplicate: true };
      }

      await tx.insert(webhook_events_v2).values({
        id: event.id,
        created_at: event.createdAt,
        owned_by_organization_id: data.owner.type === 'org' ? data.owner.id : null,
        owned_by_user_id: data.owner.type === 'user' ? data.owner.id : null,
        platform: data.platform,
        event_type: data.event_type,
        event_action: data.event_action,
        payload: null,
        headers: null,
        event_signature: data.event_signature,
      });

      return { event, isDuplicate: false };
    })
  );

  if (result.event) {
    scheduleWebhookEventObjectUpload(result.event, {
      payload: data.payload,
      headers: data.headers,
    });
  }
  return result;
}

export async function releaseWebhookEvent(
  event: WebhookEventRef,
  signature: string
): Promise<void> {
  await db.transaction(async tx => {
    await tx
      .delete(webhook_event_signatures)
      .where(
        and(
          eq(webhook_event_signatures.event_signature, signature),
          eq(webhook_event_signatures.webhook_event_id, event.id),
          eq(webhook_event_signatures.webhook_event_created_at, event.createdAt)
        )
      );
    await tx
      .delete(webhook_events_v2)
      .where(
        and(eq(webhook_events_v2.id, event.id), eq(webhook_events_v2.created_at, event.createdAt))
      );
  });

  // The upload deletes its object when it finds the row gone, which covers a
  // release that commits before the upload checks. This covers one that
  // commits after.
  if (!webhookEventsBucketName()) return;
  try {
    after(async () => {
      try {
        await deleteWebhookEventObjects([webhookEventObjectKey(event)]);
      } catch (error) {
        reportWebhookEventObjectFailure('delete', event, error);
      }
    });
  } catch (error) {
    reportWebhookEventObjectFailure('schedule', event, error);
  }
}

/**
 * Updates webhook event processing status
 */
export async function updateWebhookEvent(
  event: WebhookEventRef,
  updates: {
    processed: boolean;
    processed_at: string;
    handlers_triggered: string[];
    errors: Array<{ message: string; handler: string; stack?: string }> | null;
  }
) {
  const updated = await db
    .update(webhook_events_v2)
    .set({
      processed: updates.processed,
      processed_at: updates.processed_at,
      handlers_triggered: updates.handlers_triggered,
      errors: updates.errors,
    })
    .where(
      and(eq(webhook_events_v2.id, event.id), eq(webhook_events_v2.created_at, event.createdAt))
    )
    .returning({ id: webhook_events_v2.id });

  // Callers only log a thrown error, so report a missed update here: it leaves
  // the event looking unprocessed, usually because createdAt was altered.
  if (updated.length === 0) {
    captureMessage('webhook event update matched no row', {
      level: 'error',
      tags: { source: 'updateWebhookEvent' },
      extra: { eventId: event.id, createdAt: event.createdAt },
    });
  }
}
