/**
 * Durable outbox for live side effects written atomically with the primary
 * write (P2-B-11). The invite-email operation enqueues mail instead of sending
 * inline, and the cron drainer moves rows through the delivery states. The
 * `purge_bot_identity_links` operation durably retries Redis chat-identity
 * cleanup after account deletion; each operation has its own claim query.
 *
 * - `pending` → (claim) → `sending` → (delivered) → `delivered`
 * - `sending` → (send error) → backoff retry → `pending` with `next_attempt_at`
 * - `pending` → ... after `INVITE_EMAIL_OUTBOX_MAX_ATTEMPTS` attempts → `failed`
 * - `sending` claims older than `INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS`
 *   → reclaimed to `pending`
 *
 * Delivery marks (`markInviteEmailDelivered`, `markInviteEmailRetry`,
 * `markInviteEmailFailed`) are fenced on the claim: each takes the `claimed_at`
 * token returned by the claim and updates only while the row is still that
 * `sending` claim. A late mark from a sender whose claim was reclaimed and
 * re-claimed is a no-op.
 *
 * `resetInviteEmailForResend` resets the existing row for a `resendInvite`
 * mutation: it returns the row to `pending` with a cleared attempt clock and
 * never inserts a second row, so the unique `invitation_id` constraint holds.
 *
 * `payload.acceptInviteUrl` holds the invite bearer while the invite email is
 * still owed. Terminal transitions (delivery, terminal failure, revocation)
 * replace the stored fields with `{ invitationId, redacted: true }`, and
 * `resetInviteEmailForResend` writes fresh full details for the rotated token
 * when a live invitation is resent.
 */
import { createHash } from 'node:crypto';
import { and, eq, exists, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgDatabase, NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgTransaction } from 'drizzle-orm/pg-core';

import {
  DEFAULT_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_OUTBOX_MAX_RETRY_BACKOFF_MS,
  DEFAULT_OUTBOX_PURGE_LIMIT,
  DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS,
  outboxClaimFence,
  outboxDeliveredSet,
  outboxFailedSet,
  outboxRetryOutcome,
  outboxRetrySet,
  staleSendingClaimSql,
  type OutboxRetryOutcome,
} from './outbox-retention';
import type * as schema from './schema';
import {
  external_side_effect_outbox,
  organization_invitations,
  type BotIdentityLinkPurgeOutboxPayload,
  type ExternalSideEffectOutboxRow,
  type InviteEmailOutboxPayload,
  type KFactoryOrganizationErasureOutboxPayload,
  type WebhookTriggerErasureOutboxPayload,
} from './schema';

// ----- constants -----------------------------------------------------------

/** A row fails terminally after this many send attempts. */
export const INVITE_EMAIL_OUTBOX_MAX_ATTEMPTS = DEFAULT_OUTBOX_MAX_ATTEMPTS;

/** A `sending` claim older than this is stale and gets reclaimed. */
export const INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS = DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS;

/** Retry backoff constants (same shape as the analytics outbox drainer). */
export const INVITE_EMAIL_OUTBOX_INITIAL_RETRY_BACKOFF_MS = DEFAULT_OUTBOX_INITIAL_RETRY_BACKOFF_MS;
export const INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS = DEFAULT_OUTBOX_MAX_RETRY_BACKOFF_MS;

/** Retention windows for terminal and stale pending side-effect outbox rows. */
export const EXTERNAL_SIDE_EFFECT_OUTBOX_DELIVERED_RETENTION_DAYS = 7;
export const EXTERNAL_SIDE_EFFECT_OUTBOX_FAILED_RETENTION_DAYS = 30;
export const EXTERNAL_SIDE_EFFECT_OUTBOX_PENDING_RETENTION_DAYS = 30;

/** Maximum rows deleted per retention branch in one maintenance pass. */
export const EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT = DEFAULT_OUTBOX_PURGE_LIMIT;

// ----- connection types ------------------------------------------------------

export type SideEffectOutboxTransaction = PgTransaction<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

/** Accepts either a `NodePgDatabase` or an open transaction. */
export type SideEffectOutboxDatabase = NodePgDatabase<typeof schema> | SideEffectOutboxTransaction;

// ----- result types -----------------------------------------------------------

export type InviteEmailOutboxRetryResult = OutboxRetryOutcome<ExternalSideEffectOutboxRow>;

// ----- enqueue ------------------------------------------------------------------

/**
 * Enqueues one invite-email side effect. The unique `invitation_id` constraint
 * makes a retry of the same invite a no-op that throws, so a caller can never
 * enqueue the same invite twice.
 */
export async function enqueueInviteEmail(
  database: SideEffectOutboxDatabase,
  input: { invitationId: string; payload: InviteEmailOutboxPayload }
): Promise<ExternalSideEffectOutboxRow> {
  const [row] = await database
    .insert(external_side_effect_outbox)
    .values({
      operation: 'send_org_invite_email',
      invitation_id: input.invitationId,
      payload: input.payload,
    })
    .returning();
  return row;
}

// ----- claim ------------------------------------------------------------------

/**
 * Claims due `pending` rows in a bounded batch: transitions them to `sending`
 * with `claimed_at`, ordered oldest-first, `FOR UPDATE SKIP LOCKED` so
 * concurrent drainers never double-claim. A row is due when
 * `next_attempt_at` is null or in the past. The claim is fenced on the linked
 * invitation still being valid (`accepted_at IS NULL AND expires_at > now()`),
 * so an invitee who accepts before the next pass, or whose invite expires in
 * retry backoff, is never emailed.
 */
export async function claimDueInviteEmails(
  database: SideEffectOutboxDatabase,
  limit: number
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'sending',
      claimed_at: sql`now()`,
    })
    .where(sql`${external_side_effect_outbox.id} IN (
      SELECT ${external_side_effect_outbox.id}
      FROM ${external_side_effect_outbox}
      WHERE ${external_side_effect_outbox.status} = 'pending'
        AND ${external_side_effect_outbox.operation} = 'send_org_invite_email'
        AND (${external_side_effect_outbox.next_attempt_at} IS NULL OR ${external_side_effect_outbox.next_attempt_at} <= now())
        AND ${exists(
          database
            .select({ one: sql`1` })
            .from(organization_invitations)
            .where(
              and(
                eq(organization_invitations.id, external_side_effect_outbox.invitation_id),
                isNull(organization_invitations.accepted_at),
                gt(organization_invitations.expires_at, sql`now()`)
              )
            )
        )}
      ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

// ----- terminal marks -----------------------------------------------------------

function redactedInvitePayloadSql() {
  return sql`jsonb_build_object(
    'invitationId', ${external_side_effect_outbox.invitation_id}::text,
    'redacted', true
  )`;
}

/**
 * Marks a claimed row delivered. The update is fenced on the claim token
 * `claimedAt`: it only matches while the row is still the `sending` claim
 * identified by that timestamp. A late mark from a stale sender affects zero
 * rows and returns null.
 *
 * A delivered `send_org_invite_email` row atomically drops its recipient,
 * organization, inviter and accept-invite details, and clears any prior
 * attempt's `last_error`.
 */
export async function markInviteEmailDelivered(
  database: SideEffectOutboxDatabase,
  input: { id: string; claimedAt: string }
): Promise<ExternalSideEffectOutboxRow | null> {
  const [updated] = await database
    .update(external_side_effect_outbox)
    .set({
      ...outboxDeliveredSet(),
      last_error: null,
      payload: sql`case
        when ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          then ${redactedInvitePayloadSql()}
        else ${external_side_effect_outbox.payload}
      end`,
    })
    .where(outboxClaimFence(external_side_effect_outbox, input))
    .returning();
  return updated ?? null;
}

/**
 * Marks a claimed row for backoff retry or terminal failure in one atomic,
 * claim-fenced update. When the new attempt count reaches
 * `INVITE_EMAIL_OUTBOX_MAX_ATTEMPTS` the row transitions to `failed` with
 * `next_attempt_at` cleared; otherwise it returns to `pending` with the
 * exponential backoff deadline. The invite details are redacted only on the
 * terminal failure transition so retries keep what is needed to resend, and
 * other operations retain their fields for re-arming.
 */
export async function markInviteEmailRetry(
  database: SideEffectOutboxDatabase,
  input: { id: string; claimedAt: string; error?: string | null }
): Promise<InviteEmailOutboxRetryResult | null> {
  const [row] = await database
    .update(external_side_effect_outbox)
    .set({
      ...outboxRetrySet(
        external_side_effect_outbox,
        {
          maxAttempts: INVITE_EMAIL_OUTBOX_MAX_ATTEMPTS,
          initialBackoffMs: INVITE_EMAIL_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
          maxBackoffMs: INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS,
        },
        input.error ?? null
      ),
      payload: sql`case
        when ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          and ${external_side_effect_outbox.attempts} + 1 >= ${INVITE_EMAIL_OUTBOX_MAX_ATTEMPTS}
          then ${redactedInvitePayloadSql()}
        else ${external_side_effect_outbox.payload}
      end`,
    })
    .where(outboxClaimFence(external_side_effect_outbox, input))
    .returning();

  if (!row) {
    // The claim is no longer active (reclaimed, delivered, or failed).
    return null;
  }

  return outboxRetryOutcome(row);
}

/**
 * Force-marks a claimed row failed (used for definitive, non-retryable send
 * errors). Fenced on the claim token `claimedAt`; a late mark from a stale
 * sender affects zero rows and returns null. A failed invite email drops its
 * PII and invite URL atomically; non-invite operations keep theirs.
 */
export async function markInviteEmailFailed(
  database: SideEffectOutboxDatabase,
  input: { id: string; claimedAt: string; error?: string | null }
): Promise<ExternalSideEffectOutboxRow | null> {
  const [updated] = await database
    .update(external_side_effect_outbox)
    .set({
      ...outboxFailedSet(external_side_effect_outbox, input.error ?? null),
      payload: sql`case
        when ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          then ${redactedInvitePayloadSql()}
        else ${external_side_effect_outbox.payload}
      end`,
    })
    .where(outboxClaimFence(external_side_effect_outbox, input))
    .returning();
  return updated ?? null;
}

// ----- reclaim -----------------------------------------------------------------

/**
 * Reclaims `sending` rows whose claim is older than
 * `INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS`: they return to `pending` and
 * become due again. Covers the crash window where a drainer died after claiming.
 */
export async function reclaimStaleInviteEmails(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({ status: 'pending', claimed_at: null })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'sending'),
        eq(external_side_effect_outbox.operation, 'send_org_invite_email'),
        staleSendingClaimSql(
          external_side_effect_outbox.claimed_at,
          INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS
        )
      )
    )
    .returning();
}

// ----- resend -----------------------------------------------------------------

/**
 * Resets the existing outbox row for a `resendInvite` mutation: returns it to
 * `pending` with a cleared attempt clock and error, and writes the fresh
 * details the caller rebuilt for the rotated invitation token, so a previously
 * redacted terminal row carries everything its send needs again.
 *
 * The update is fenced on the linked invitation still being valid: it only
 * matches while the `organization_invitations` row has `expires_at > now()` and
 * `accepted_at IS NULL`. A concurrent `deleteInvite` that expires the invite
 * and marks the outbox row `failed` therefore wins: the reset affects zero rows
 * and returns null, so cron never re-arms a revoked/expired/accepted invite.
 *
 * The update is also fenced on outbox status: it only matches a row in
 * `pending`, `delivered`, or `failed`. A `resendInvite` that lands while cron
 * holds a `sending` claim matches zero rows and returns null, so the in-flight
 * sender's claim token is never invalidated and the invitee is not emailed
 * twice.
 */
export async function resetInviteEmailForResend(
  database: SideEffectOutboxDatabase,
  invitationId: string,
  payload: InviteEmailOutboxPayload
): Promise<ExternalSideEffectOutboxRow | null> {
  const [updated] = await database
    .update(external_side_effect_outbox)
    .set({
      status: 'pending',
      attempts: 0,
      next_attempt_at: sql`now()`,
      claimed_at: null,
      last_error: null,
      payload,
    })
    .where(
      and(
        eq(external_side_effect_outbox.invitation_id, invitationId),
        eq(external_side_effect_outbox.operation, 'send_org_invite_email'),
        inArray(external_side_effect_outbox.status, ['pending', 'delivered', 'failed']),
        inArray(
          external_side_effect_outbox.invitation_id,
          database
            .select({ id: organization_invitations.id })
            .from(organization_invitations)
            .where(
              and(
                gt(organization_invitations.expires_at, sql`now()`),
                isNull(organization_invitations.accepted_at)
              )
            )
        )
      )
    )
    .returning();
  return updated ?? null;
}

// ----- revocation -------------------------------------------------------------

/**
 * Stops any invite email still owed for an invitation and redacts its stored
 * fields atomically. Used when an invitation is revoked, expired, or its
 * email address joins the organization. With `onlyActive`, delivered/failed
 * history rows are left untouched; the bounded cleanup sweep redacts legacy
 * terminal rows separately.
 */
export async function revokeInviteEmail(
  database: SideEffectOutboxDatabase,
  invitationId: string,
  options: { onlyActive?: boolean } = {}
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'failed',
      claimed_at: null,
      next_attempt_at: null,
      last_error: 'revoked',
      payload: redactedInvitePayloadSql(),
    })
    .where(
      and(
        eq(external_side_effect_outbox.operation, 'send_org_invite_email'),
        eq(external_side_effect_outbox.invitation_id, invitationId),
        options.onlyActive
          ? inArray(external_side_effect_outbox.status, ['pending', 'sending'])
          : undefined
      )
    )
    .returning();
}

// ----- cleanup ------------------------------------------------------------------

export type InviteEmailOutboxCleanupResult = {
  deleted: number;
  redacted: number;
  failed: number;
};

function liveInvitationExistsSql() {
  return sql`EXISTS (
    SELECT 1
    FROM ${organization_invitations}
    WHERE ${organization_invitations.id} = ${external_side_effect_outbox.invitation_id}
      AND ${organization_invitations.accepted_at} IS NULL
      AND ${organization_invitations.expires_at} > now()
  )`;
}

/**
 * Bounded maintenance sweep run by the cron drainer:
 * - deletes terminal invite-email rows whose invitation is accepted, expired,
 *   or deleted;
 * - redacts legacy unredacted terminal rows and clears legacy error text
 *   (live invitations keep their row and status intact so member lists still
 *   show the delivery state);
 * - terminates unclaimable pending rows (whose invitation is no longer live)
 *   as failed with a non-PII reason and redacted fields.
 *
 * Every batch is limited by `limit` and locked with `FOR UPDATE SKIP LOCKED`
 * so concurrent drainers do not contend on the same rows.
 */
export async function cleanupInviteEmailOutbox(
  database: SideEffectOutboxDatabase,
  limit: number
): Promise<InviteEmailOutboxCleanupResult> {
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (boundedLimit === 0) {
    return { deleted: 0, redacted: 0, failed: 0 };
  }

  const deleted = await database
    .delete(external_side_effect_outbox)
    .where(
      sql`${external_side_effect_outbox.id} IN (
        SELECT ${external_side_effect_outbox.id}
        FROM ${external_side_effect_outbox}
        WHERE ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          AND ${external_side_effect_outbox.status} IN ('delivered', 'failed')
          AND NOT ${liveInvitationExistsSql()}
        ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
        LIMIT ${boundedLimit}
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning({ id: external_side_effect_outbox.id });

  const redacted = await database
    .update(external_side_effect_outbox)
    .set({ payload: redactedInvitePayloadSql(), last_error: null })
    .where(
      sql`${external_side_effect_outbox.id} IN (
        SELECT ${external_side_effect_outbox.id}
        FROM ${external_side_effect_outbox}
        WHERE ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          AND ${external_side_effect_outbox.status} IN ('delivered', 'failed')
          AND (
            coalesce(${external_side_effect_outbox.payload}->>'redacted', 'false') <> 'true'
            OR ${external_side_effect_outbox.last_error} IS NOT NULL
          )
        ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
        LIMIT ${boundedLimit}
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning({ id: external_side_effect_outbox.id });

  const failed = await database
    .update(external_side_effect_outbox)
    .set({
      status: 'failed',
      claimed_at: null,
      next_attempt_at: null,
      last_error: 'expired_or_accepted',
      payload: redactedInvitePayloadSql(),
    })
    .where(
      sql`${external_side_effect_outbox.id} IN (
        SELECT ${external_side_effect_outbox.id}
        FROM ${external_side_effect_outbox}
        WHERE ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          AND ${external_side_effect_outbox.status} = 'pending'
          AND NOT ${liveInvitationExistsSql()}
        ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
        LIMIT ${boundedLimit}
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning({ id: external_side_effect_outbox.id });

  return {
    deleted: deleted.length,
    redacted: redacted.length,
    failed: failed.length,
  };
}

export type ExternalSideEffectOutboxPurgeResult = {
  delivered: number;
  failed: number;
  pending: number;
};

/**
 * Bounded retention sweep run by the cron drainer:
 * - deletes `delivered` rows older than
 *   `EXTERNAL_SIDE_EFFECT_OUTBOX_DELIVERED_RETENTION_DAYS` by `delivered_at`;
 * - deletes `failed` rows older than
 *   `EXTERNAL_SIDE_EFFECT_OUTBOX_FAILED_RETENTION_DAYS` by `created_at` when
 *   they belong to `send_org_invite_email` or are malformed erasure markers;
 * - deletes stale `pending` `send_org_invite_email` rows older than
 *   `EXTERNAL_SIDE_EFFECT_OUTBOX_PENDING_RETENTION_DAYS` by `created_at`.
 *
 * Invite rows whose invitation is still live are never deleted, so a long-lived
 * invitation keeps its delivery status and resend row even past the retention
 * window. Retryable non-malformed failed and pending erasure rows are never
 * deleted so GDPR/account/organization deletion retries stay durable. Every
 * branch is locked with `FOR UPDATE SKIP LOCKED` and bounded by the clamped
 * limit.
 */
export async function purgeExpiredExternalSideEffectOutbox(
  database: SideEffectOutboxDatabase,
  limit: number = EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT
): Promise<ExternalSideEffectOutboxPurgeResult> {
  const boundedLimit = Number.isFinite(limit)
    ? Math.min(Math.max(0, Math.floor(limit)), EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT)
    : 0;
  if (boundedLimit === 0) {
    return { delivered: 0, failed: 0, pending: 0 };
  }

  const delivered = await database
    .delete(external_side_effect_outbox)
    .where(
      sql`${external_side_effect_outbox.id} IN (
        SELECT ${external_side_effect_outbox.id}
        FROM ${external_side_effect_outbox}
        WHERE ${external_side_effect_outbox.status} = 'delivered'
          AND ${external_side_effect_outbox.delivered_at} < now() - make_interval(days => ${EXTERNAL_SIDE_EFFECT_OUTBOX_DELIVERED_RETENTION_DAYS})
          AND (
            ${external_side_effect_outbox.operation} <> 'send_org_invite_email'
            OR NOT ${liveInvitationExistsSql()}
          )
        ORDER BY ${external_side_effect_outbox.delivered_at} ASC, ${external_side_effect_outbox.id} ASC
        LIMIT ${boundedLimit}
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning({ id: external_side_effect_outbox.id });

  const failed = await database
    .delete(external_side_effect_outbox)
    .where(
      sql`${external_side_effect_outbox.id} IN (
        SELECT ${external_side_effect_outbox.id}
        FROM ${external_side_effect_outbox}
        WHERE ${external_side_effect_outbox.status} = 'failed'
          AND ${external_side_effect_outbox.created_at} < now() - make_interval(days => ${EXTERNAL_SIDE_EFFECT_OUTBOX_FAILED_RETENTION_DAYS})
          AND (
            (
              ${external_side_effect_outbox.operation} = 'send_org_invite_email'
              AND NOT ${liveInvitationExistsSql()}
            )
            OR (
              ${external_side_effect_outbox.operation} = 'purge_bot_identity_links'
              AND ${external_side_effect_outbox.last_error} = 'bot_identity_purge_malformed'
            )
            OR (
              ${external_side_effect_outbox.operation} = 'purge_webhook_triggers'
              AND ${external_side_effect_outbox.last_error} = 'webhook_trigger_erasure_malformed'
            )
            OR (
              ${external_side_effect_outbox.operation} = 'purge_kfactory_organization'
              AND ${external_side_effect_outbox.last_error} = 'kfactory_organization_erasure_malformed'
            )
          )
        ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
        LIMIT ${boundedLimit}
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning({ id: external_side_effect_outbox.id });

  const pending = await database
    .delete(external_side_effect_outbox)
    .where(
      sql`${external_side_effect_outbox.id} IN (
        SELECT ${external_side_effect_outbox.id}
        FROM ${external_side_effect_outbox}
        WHERE ${external_side_effect_outbox.status} = 'pending'
          AND ${external_side_effect_outbox.operation} = 'send_org_invite_email'
          AND ${external_side_effect_outbox.created_at} < now() - make_interval(days => ${EXTERNAL_SIDE_EFFECT_OUTBOX_PENDING_RETENTION_DAYS})
          AND NOT ${liveInvitationExistsSql()}
        ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
        LIMIT ${boundedLimit}
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning({ id: external_side_effect_outbox.id });

  return {
    delivered: delivered.length,
    failed: failed.length,
    pending: pending.length,
  };
}

// ----- bot identity link purge ------------------------------------------------

const BOT_IDENTITY_PURGE_OPERATION = 'purge_bot_identity_links' as const;

/**
 * Deterministic UUID stored in the unique `invitation_id` column for a bot
 * identity purge row. The column name is legacy; uniqueness keeps a retried
 * deletion from enqueueing a second cleanup row for the same user.
 */
export function botIdentityPurgeOutboxId(userId: string): string {
  const hash = createHash('sha256').update(`bot-identity-purge:${userId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Enqueues a durable retry for a deleted user's Redis chat-identity cleanup. */
export async function enqueueBotIdentityLinkPurge(
  database: SideEffectOutboxDatabase,
  userId: string
): Promise<void> {
  await database
    .insert(external_side_effect_outbox)
    .values({
      operation: BOT_IDENTITY_PURGE_OPERATION,
      invitation_id: botIdentityPurgeOutboxId(userId),
      payload: { userId } satisfies BotIdentityLinkPurgeOutboxPayload,
    })
    .onConflictDoNothing({ target: external_side_effect_outbox.invitation_id });
}

/** Removes a user's completed bot identity purge marker, if one exists. */
export async function deleteBotIdentityLinkPurge(
  database: SideEffectOutboxDatabase,
  userId: string
): Promise<void> {
  await database
    .delete(external_side_effect_outbox)
    .where(
      and(
        eq(external_side_effect_outbox.operation, BOT_IDENTITY_PURGE_OPERATION),
        eq(external_side_effect_outbox.invitation_id, botIdentityPurgeOutboxId(userId))
      )
    );
}

/** Claims due pending bot identity purge rows with `FOR UPDATE SKIP LOCKED`. */
export async function claimDueBotIdentityLinkPurges(
  database: SideEffectOutboxDatabase,
  limit: number
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'sending',
      claimed_at: sql`now()`,
    })
    .where(sql`${external_side_effect_outbox.id} IN (
      SELECT ${external_side_effect_outbox.id}
      FROM ${external_side_effect_outbox}
      WHERE ${external_side_effect_outbox.status} = 'pending'
        AND ${external_side_effect_outbox.operation} = ${BOT_IDENTITY_PURGE_OPERATION}
        AND coalesce(${external_side_effect_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()
      ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

/** Reclaims stale `sending` bot identity purge claims after a crashed drainer. */
export async function reclaimStaleBotIdentityLinkPurges(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({ status: 'pending', claimed_at: null })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'sending'),
        eq(external_side_effect_outbox.operation, BOT_IDENTITY_PURGE_OPERATION),
        staleSendingClaimSql(
          external_side_effect_outbox.claimed_at,
          INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS
        )
      )
    )
    .returning();
}

/**
 * Returns a bot identity purge claim to `pending` without consuming an
 * attempt. Used when the Redis scan stops at the caller's deadline so the next
 * invocation can retry instead of exhausting the attempt cap.
 */
export async function releaseBotIdentityLinkPurgeClaim(
  database: SideEffectOutboxDatabase,
  input: { id: string; claimedAt: string }
): Promise<ExternalSideEffectOutboxRow | null> {
  const [updated] = await database
    .update(external_side_effect_outbox)
    .set({
      status: 'pending',
      next_attempt_at: sql`now()`,
      claimed_at: null,
    })
    .where(
      and(
        eq(external_side_effect_outbox.operation, BOT_IDENTITY_PURGE_OPERATION),
        outboxClaimFence(external_side_effect_outbox, input)
      )
    )
    .returning();
  return updated ?? null;
}

/**
 * Re-arms terminal `failed` bot identity purge rows after a cooldown so a
 * transient Redis outage cannot permanently abandon a deleted user's link
 * cleanup. Malformed markers with no user id are excluded.
 */
export async function rearmFailedBotIdentityLinkPurges(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'pending',
      attempts: 0,
      next_attempt_at: sql`now() + (${INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS} * interval '1 millisecond')`,
      claimed_at: null,
    })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'failed'),
        eq(external_side_effect_outbox.operation, BOT_IDENTITY_PURGE_OPERATION),
        sql`${external_side_effect_outbox.last_error} is distinct from 'bot_identity_purge_malformed'`
      )
    )
    .returning();
}

// ----- webhook trigger erasure ------------------------------------------------

const WEBHOOK_TRIGGER_ERASURE_OPERATION = 'purge_webhook_triggers' as const;

/**
 * Deterministic UUID stored in the unique `invitation_id` column for a webhook
 * trigger erasure row, so a retried deletion cannot enqueue a second cleanup
 * for the same user.
 */
export function webhookTriggerErasureOutboxId(userId: string): string {
  const hash = createHash('sha256').update(`webhook-trigger-erasure:${userId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/**
 * Enqueues durable worker cleanup for triggers removed from the registry.
 * A deterministic marker per user means repeated removals (for example a
 * recovery followed by account deletion) merge into the existing row instead
 * of dropping trigger ids that still need worker cleanup.
 */
export async function enqueueWebhookTriggerErasure(
  database: SideEffectOutboxDatabase,
  payload: WebhookTriggerErasureOutboxPayload
): Promise<void> {
  await database
    .insert(external_side_effect_outbox)
    .values({
      operation: WEBHOOK_TRIGGER_ERASURE_OPERATION,
      invitation_id: webhookTriggerErasureOutboxId(payload.userId),
      payload,
    })
    .onConflictDoUpdate({
      target: external_side_effect_outbox.invitation_id,
      setWhere: eq(external_side_effect_outbox.operation, WEBHOOK_TRIGGER_ERASURE_OPERATION),
      set: {
        operation: WEBHOOK_TRIGGER_ERASURE_OPERATION,
        payload: sql<WebhookTriggerErasureOutboxPayload>`jsonb_strip_nulls(jsonb_build_object(
          'userId', excluded.payload->>'userId',
          'personalTriggerIds', (
            SELECT coalesce(jsonb_agg(DISTINCT personal.trigger_id), '[]'::jsonb)
            FROM jsonb_array_elements_text(
              coalesce(${external_side_effect_outbox.payload}->'personalTriggerIds', '[]'::jsonb)
              || coalesce(excluded.payload->'personalTriggerIds', '[]'::jsonb)
            ) AS personal(trigger_id)
          ),
          'personalTriggerRowIds', CASE
            WHEN ${external_side_effect_outbox.payload}->'personalTriggerRowIds' IS NOT NULL
              OR excluded.payload->'personalTriggerRowIds' IS NOT NULL THEN
              coalesce(${external_side_effect_outbox.payload}->'personalTriggerRowIds', '{}'::jsonb)
              || coalesce(excluded.payload->'personalTriggerRowIds', '{}'::jsonb)
            ELSE NULL
          END,
          'organizationTriggers', (
            SELECT coalesce(
              jsonb_agg(chosen.trigger_row ORDER BY chosen.organization_id, chosen.trigger_id),
              '[]'::jsonb
            )
            FROM (
              SELECT DISTINCT ON (
                item.trigger_row->>'organizationId',
                item.trigger_row->>'triggerId'
              )
                item.trigger_row->>'organizationId' AS organization_id,
                item.trigger_row->>'triggerId' AS trigger_id,
                item.trigger_row
              FROM (
                SELECT trigger_row, 1 AS source_order
                FROM jsonb_array_elements(
                  coalesce(${external_side_effect_outbox.payload}->'organizationTriggers', '[]'::jsonb)
                ) AS stored(trigger_row)
                UNION ALL
                SELECT trigger_row, 0 AS source_order
                FROM jsonb_array_elements(
                  coalesce(excluded.payload->'organizationTriggers', '[]'::jsonb)
                ) AS added(trigger_row)
              ) AS item
              ORDER BY
                item.trigger_row->>'organizationId',
                item.trigger_row->>'triggerId',
                CASE
                  WHEN item.trigger_row->>'deleteTrigger' = 'true' THEN 0
                  ELSE 1
                END,
                CASE
                  WHEN item.trigger_row->'rowId' IS NOT NULL THEN 0
                  ELSE 1
                END,
                item.source_order
            ) AS chosen
          ),
          'organizationCreatorDetach', CASE
            WHEN ${external_side_effect_outbox.payload}->'organizationCreatorDetach'->>'organizationIds' IS NOT NULL
              OR excluded.payload->'organizationCreatorDetach'->>'organizationIds' IS NOT NULL THEN
              jsonb_build_object(
                'organizationIds', (
                  SELECT coalesce(jsonb_agg(DISTINCT organization.id), '[]'::jsonb)
                  FROM jsonb_array_elements_text(
                    coalesce(${external_side_effect_outbox.payload}->'organizationCreatorDetach'->'organizationIds', '[]'::jsonb)
                    || coalesce(excluded.payload->'organizationCreatorDetach'->'organizationIds', '[]'::jsonb)
                  ) AS organization(id)
                ),
                'createdBefore', to_jsonb(GREATEST(
                  (${external_side_effect_outbox.payload}->'organizationCreatorDetach'->>'createdBefore')::timestamptz,
                  (excluded.payload->'organizationCreatorDetach'->>'createdBefore')::timestamptz
                )::text)
              )
            ELSE NULL
          END
        ))`,
        status: sql`CASE
          WHEN ${external_side_effect_outbox.status} = 'sending' THEN ${external_side_effect_outbox.status}
          ELSE 'pending'
        END`,
        attempts: sql`CASE
          WHEN ${external_side_effect_outbox.status} = 'sending' THEN ${external_side_effect_outbox.attempts}
          ELSE 0
        END`,
        next_attempt_at: sql`CASE
          WHEN ${external_side_effect_outbox.status} = 'sending' THEN ${external_side_effect_outbox.next_attempt_at}
          ELSE NULL
        END`,
        claimed_at: sql`CASE
          WHEN ${external_side_effect_outbox.status} = 'sending' THEN ${external_side_effect_outbox.claimed_at}
          ELSE NULL
        END`,
        delivered_at: sql`CASE
          WHEN ${external_side_effect_outbox.status} = 'sending' THEN ${external_side_effect_outbox.delivered_at}
          ELSE NULL
        END`,
        last_error: sql`CASE
          WHEN ${external_side_effect_outbox.status} = 'sending' THEN ${external_side_effect_outbox.last_error}
          ELSE NULL
        END`,
      },
    });
}

export async function getWebhookTriggerErasure(
  database: SideEffectOutboxDatabase,
  userId: string
): Promise<ExternalSideEffectOutboxRow | null> {
  const [row] = await database
    .select()
    .from(external_side_effect_outbox)
    .where(
      and(
        eq(external_side_effect_outbox.operation, WEBHOOK_TRIGGER_ERASURE_OPERATION),
        eq(external_side_effect_outbox.invitation_id, webhookTriggerErasureOutboxId(userId))
      )
    )
    .limit(1);
  return row ?? null;
}

/**
 * Removes a user's completed webhook trigger erasure marker, if one exists.
 * When a claim or stored-data expectation is supplied the delete is fenced on
 * it, so a marker that merged more work while the caller was running stays live.
 */
export async function deleteWebhookTriggerErasure(
  database: SideEffectOutboxDatabase,
  userId: string,
  options: {
    id?: string;
    claimedAt?: string | null;
    expectedMarkerData?: WebhookTriggerErasureOutboxPayload;
  } = {}
): Promise<boolean> {
  const deleted = await database
    .delete(external_side_effect_outbox)
    .where(
      and(
        eq(external_side_effect_outbox.operation, WEBHOOK_TRIGGER_ERASURE_OPERATION),
        eq(external_side_effect_outbox.invitation_id, webhookTriggerErasureOutboxId(userId)),
        options.id ? eq(external_side_effect_outbox.id, options.id) : undefined,
        options.claimedAt !== undefined
          ? options.claimedAt === null
            ? isNull(external_side_effect_outbox.claimed_at)
            : eq(external_side_effect_outbox.claimed_at, options.claimedAt)
          : undefined,
        options.expectedMarkerData
          ? sql`${external_side_effect_outbox.payload} = cast(${JSON.stringify(options.expectedMarkerData)} as jsonb)`
          : undefined
      )
    )
    .returning({ id: external_side_effect_outbox.id });
  return deleted.length > 0;
}

/** Claims due pending webhook trigger erasure rows with `FOR UPDATE SKIP LOCKED`. */
export async function claimDueWebhookTriggerErasures(
  database: SideEffectOutboxDatabase,
  limit: number
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'sending',
      claimed_at: sql`now()`,
    })
    .where(sql`${external_side_effect_outbox.id} IN (
      SELECT ${external_side_effect_outbox.id}
      FROM ${external_side_effect_outbox}
      WHERE ${external_side_effect_outbox.status} = 'pending'
        AND ${external_side_effect_outbox.operation} = ${WEBHOOK_TRIGGER_ERASURE_OPERATION}
        AND coalesce(${external_side_effect_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()
      ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

/** Reclaims stale `sending` webhook trigger erasure claims after a crash. */
export async function reclaimStaleWebhookTriggerErasures(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({ status: 'pending', claimed_at: null })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'sending'),
        eq(external_side_effect_outbox.operation, WEBHOOK_TRIGGER_ERASURE_OPERATION),
        staleSendingClaimSql(
          external_side_effect_outbox.claimed_at,
          INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS
        )
      )
    )
    .returning();
}

/** Returns a deadline-stopped webhook erasure claim to `pending` without an attempt. */
export async function releaseWebhookTriggerErasureClaim(
  database: SideEffectOutboxDatabase,
  input: { id: string; claimedAt: string }
): Promise<ExternalSideEffectOutboxRow | null> {
  const [updated] = await database
    .update(external_side_effect_outbox)
    .set({
      status: 'pending',
      next_attempt_at: sql`now()`,
      claimed_at: null,
    })
    .where(
      and(
        eq(external_side_effect_outbox.operation, WEBHOOK_TRIGGER_ERASURE_OPERATION),
        outboxClaimFence(external_side_effect_outbox, input)
      )
    )
    .returning();
  return updated ?? null;
}

/** Re-arms terminal `failed` webhook trigger erasure rows after a cooldown. */
export async function rearmFailedWebhookTriggerErasures(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'pending',
      attempts: 0,
      next_attempt_at: sql`now() + (${INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS} * interval '1 millisecond')`,
      claimed_at: null,
    })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'failed'),
        eq(external_side_effect_outbox.operation, WEBHOOK_TRIGGER_ERASURE_OPERATION),
        sql`${external_side_effect_outbox.last_error} is distinct from 'webhook_trigger_erasure_malformed'`
      )
    )
    .returning();
}

// ----- kfactory organization erasure -----------------------------------------

const KFACTORY_ORGANIZATION_ERASURE_OPERATION = 'purge_kfactory_organization' as const;

/** Deterministic UUID stored in the unique `invitation_id` column for an organization purge. */
export function kfactoryOrganizationErasureOutboxId(organizationId: string): string {
  const hash = createHash('sha256')
    .update(`kfactory-organization-erasure:${organizationId}`)
    .digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Enqueues durable cleanup for a deleted organization's KFactory workspace. */
export async function enqueueKFactoryOrganizationErasure(
  database: SideEffectOutboxDatabase,
  organizationId: string
): Promise<void> {
  await database
    .insert(external_side_effect_outbox)
    .values({
      operation: KFACTORY_ORGANIZATION_ERASURE_OPERATION,
      invitation_id: kfactoryOrganizationErasureOutboxId(organizationId),
      payload: { organizationId } satisfies KFactoryOrganizationErasureOutboxPayload,
    })
    .onConflictDoNothing({ target: external_side_effect_outbox.invitation_id });
}

export async function getKFactoryOrganizationErasure(
  database: SideEffectOutboxDatabase,
  organizationId: string
): Promise<ExternalSideEffectOutboxRow | null> {
  const [row] = await database
    .select()
    .from(external_side_effect_outbox)
    .where(
      and(
        eq(external_side_effect_outbox.operation, KFACTORY_ORGANIZATION_ERASURE_OPERATION),
        eq(
          external_side_effect_outbox.invitation_id,
          kfactoryOrganizationErasureOutboxId(organizationId)
        )
      )
    )
    .limit(1);
  return row ?? null;
}

export async function deleteKFactoryOrganizationErasure(
  database: SideEffectOutboxDatabase,
  organizationId: string
): Promise<void> {
  await database
    .delete(external_side_effect_outbox)
    .where(
      and(
        eq(external_side_effect_outbox.operation, KFACTORY_ORGANIZATION_ERASURE_OPERATION),
        eq(
          external_side_effect_outbox.invitation_id,
          kfactoryOrganizationErasureOutboxId(organizationId)
        )
      )
    );
}

export async function claimDueKFactoryOrganizationErasures(
  database: SideEffectOutboxDatabase,
  limit: number
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({ status: 'sending', claimed_at: sql`now()` })
    .where(sql`${external_side_effect_outbox.id} IN (
      SELECT ${external_side_effect_outbox.id}
      FROM ${external_side_effect_outbox}
      WHERE ${external_side_effect_outbox.status} = 'pending'
        AND ${external_side_effect_outbox.operation} = ${KFACTORY_ORGANIZATION_ERASURE_OPERATION}
        AND coalesce(${external_side_effect_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()
      ORDER BY ${external_side_effect_outbox.created_at} ASC, ${external_side_effect_outbox.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

export async function reclaimStaleKFactoryOrganizationErasures(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({ status: 'pending', claimed_at: null })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'sending'),
        eq(external_side_effect_outbox.operation, KFACTORY_ORGANIZATION_ERASURE_OPERATION),
        staleSendingClaimSql(
          external_side_effect_outbox.claimed_at,
          INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS
        )
      )
    )
    .returning();
}

export async function releaseKFactoryOrganizationErasureClaim(
  database: SideEffectOutboxDatabase,
  input: { id: string; claimedAt: string }
): Promise<ExternalSideEffectOutboxRow | null> {
  const [updated] = await database
    .update(external_side_effect_outbox)
    .set({ status: 'pending', next_attempt_at: sql`now()`, claimed_at: null })
    .where(
      and(
        eq(external_side_effect_outbox.operation, KFACTORY_ORGANIZATION_ERASURE_OPERATION),
        outboxClaimFence(external_side_effect_outbox, input)
      )
    )
    .returning();
  return updated ?? null;
}

export async function rearmFailedKFactoryOrganizationErasures(
  database: SideEffectOutboxDatabase
): Promise<ExternalSideEffectOutboxRow[]> {
  return database
    .update(external_side_effect_outbox)
    .set({
      status: 'pending',
      attempts: 0,
      next_attempt_at: sql`now() + (${INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS} * interval '1 millisecond')`,
      claimed_at: null,
    })
    .where(
      and(
        eq(external_side_effect_outbox.status, 'failed'),
        eq(external_side_effect_outbox.operation, KFACTORY_ORGANIZATION_ERASURE_OPERATION),
        sql`${external_side_effect_outbox.last_error} is distinct from 'kfactory_organization_erasure_malformed'`
      )
    )
    .returning();
}
