import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { webhook_event_signatures, webhook_events_v2 } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { S3ServiceException } from '@aws-sdk/client-s3';
import { after } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import {
  errorExceptInTest,
  logExceptInTest,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import type { Owner } from '@/lib/integrations/core/types';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import { withWebhookEventPartitions } from '@/lib/integrations/db/webhook-event-partitions';
import {
  putWebhookEventObject,
  WebhookEventsCredentialsNotConfiguredError,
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
 * Unicode NUL (\u0000) is not representable in PostgreSQL text, so a payload or
 * header value that contains one makes the jsonb insert fail with 22P05. Webhook
 * bodies are external JSON, so strip NULs recursively before insert rather than
 * rejecting the whole event. NULs are replaced with the empty string so the rest
 * of the field is preserved.
 */
function stripNulBytes(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '');
  if (Array.isArray(value)) return value.map(stripNulBytes);
  if (value !== null && typeof value === 'object') {
    // Object.fromEntries defines own properties, so a '__proto__' key survives
    // instead of being routed through the inherited setter and dropped.
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key.replaceAll('\u0000', ''),
        stripNulBytes(entry),
      ])
    );
  }
  return value;
}

/** Serializes a sanitized jsonb parameter, preserving an explicit JSON null. */
function serializeJsonb(value: unknown): string | null {
  const serialized = JSON.stringify(stripNulBytes(value));
  return serialized === undefined ? null : serialized;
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

type WebhookEventBody = { payload: unknown; headers: unknown };

/**
 * Stores the payload and headers in the row, where R2 storage is not configured yet. Returns false
 * when no row matched, because the event was released or its owner deleted meanwhile.
 */
async function storeWebhookEventBodyInTable(
  event: WebhookEventRef,
  body: WebhookEventBody
): Promise<boolean> {
  const updated = await db
    .update(webhook_events_v2)
    .set({ payload: stripNulBytes(body.payload), headers: stripNulBytes(body.headers) })
    .where(
      and(eq(webhook_events_v2.id, event.id), eq(webhook_events_v2.created_at, event.createdAt))
    )
    .returning({ id: webhook_events_v2.id });
  return updated.length > 0;
}

/**
 * One JSON line per outcome, so Axiom can count and filter on `event`. Fields are limited to
 * identifiers, sizes, durations and error codes: never payload or header values, credentials, or
 * error messages, because a DrizzleQueryError message embeds the payload.
 */
function logWebhookEventOutcome(
  log: typeof logExceptInTest,
  event: string,
  fields: Record<string, string | number | undefined>
) {
  log(JSON.stringify({ event, ...fields }));
}

/**
 * Uploads the payload and headers to R2 after the response, so the upload
 * adds no latency or failure to the webhook. When the bucket's access key is
 * not configured yet, the row stores them instead. Other failures are
 * reported, never thrown. Objects are never deleted here: the bucket's
 * lifecycle rule expires them, including those of released events and
 * deleted users.
 */
function scheduleWebhookEventObjectUpload(
  event: WebhookEventRef,
  platform: string,
  body: WebhookEventBody
) {
  const report = (stage: 'schedule' | 'upload' | 'table_fallback', error: unknown) => {
    logWebhookEventOutcome(errorExceptInTest, 'webhook_event_object_failed', {
      stage,
      eventId: event.id,
      platform,
      errorType: error instanceof Error ? error.name : 'unknown',
      ...(error instanceof S3ServiceException
        ? {
            httpStatusCode: error.$metadata.httpStatusCode,
            requestId: error.$metadata.requestId,
            attempts: error.$metadata.attempts,
          }
        : {}),
      sqlState: getPostgresErrorCode(error) ?? undefined,
    });
    // A failed fallback UPDATE's DrizzleQueryError embeds the payload and headers.
    captureException(sanitizeErrorForTelemetry(error), {
      tags: { source: 'webhook_event_object', stage },
      extra: { eventId: event.id, createdAt: event.createdAt },
    });
  };
  try {
    // Serialized now, so handlers that run before the upload cannot change it.
    const serialized = JSON.stringify(body);
    after(async () => {
      try {
        const startedAt = performance.now();
        await putWebhookEventObject(webhookEventObjectKey(event), serialized);
        logWebhookEventOutcome(logExceptInTest, 'webhook_event_object_stored', {
          eventId: event.id,
          platform,
          bytes: Buffer.byteLength(serialized),
          durationMs: Math.round(performance.now() - startedAt),
        });
      } catch (error) {
        if (!(error instanceof WebhookEventsCredentialsNotConfiguredError)) {
          report('upload', error);
          return;
        }
        try {
          if (await storeWebhookEventBodyInTable(event, body)) {
            logWebhookEventOutcome(warnExceptInTest, 'webhook_event_body_stored_in_table', {
              reason: 'credentials_not_configured',
              eventId: event.id,
              platform,
            });
          }
        } catch (fallbackError) {
          report('table_fallback', fallbackError);
        }
      }
    });
  } catch (error) {
    report('schedule', error);
  }
}

/**
 * Logs a webhook event. With the webhook events bucket configured, the row
 * holds NULL payload and headers, and both are stored in R2 once the row is
 * committed. Until then, the row stores them.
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
  const storeInR2 = webhookEventsBucketName() !== undefined;
  const payload = storeInR2 ? null : serializeJsonb(data.payload);
  const headers = storeInR2 ? null : serializeJsonb(data.headers);

  // One writable CTE keeps the claim and the event insert in a single
  // statement: PostgreSQL runs it atomically without an explicit transaction,
  // and a concurrent claim of the same signature blocks on the unique key
  // until this statement finishes.
  const result = await withWebhookEventPartitions(db, () =>
    db.execute(sql`
      WITH claimed AS (
        INSERT INTO webhook_event_signatures (
          event_signature,
          webhook_event_id,
          webhook_event_created_at
        )
        VALUES (
          ${data.event_signature},
          ${event.id}::uuid,
          ${event.createdAt}::timestamptz
        )
        ON CONFLICT (event_signature) DO NOTHING
        RETURNING event_signature
      ),
      inserted AS (
        INSERT INTO webhook_events_v2 (
          id,
          created_at,
          owned_by_organization_id,
          owned_by_user_id,
          platform,
          event_type,
          event_action,
          payload,
          headers,
          event_signature
        )
        SELECT
          ${event.id}::uuid,
          ${event.createdAt}::timestamptz,
          ${data.owner.type === 'org' ? data.owner.id : null}::uuid,
          ${data.owner.type === 'user' ? data.owner.id : null}::text,
          ${data.platform},
          ${data.event_type},
          ${data.event_action},
          ${payload}::jsonb,
          ${headers}::jsonb,
          ${data.event_signature}
        FROM claimed
        RETURNING id
      )
      SELECT id FROM inserted
    `)
  );

  if (result.rows.length === 0) {
    console.log('Duplicate webhook event detected:', data.event_signature);
    return { isDuplicate: true };
  }

  if (storeInR2) {
    scheduleWebhookEventObjectUpload(event, data.platform, {
      payload: data.payload,
      headers: data.headers,
    });
  } else {
    logWebhookEventOutcome(warnExceptInTest, 'webhook_event_body_stored_in_table', {
      reason: 'bucket_unset',
      eventId: event.id,
      platform: data.platform,
    });
  }
  return { event, isDuplicate: false };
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
