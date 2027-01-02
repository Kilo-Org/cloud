import 'server-only';
import { z } from 'zod';
import { and, eq, exists, isNull, ne, notExists, or } from 'drizzle-orm';
import { claude_billing_connection_grants, claude_billing_connections } from '@kilocode/db/schema';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getClaudeOperatorToken,
  isClaudeOperatorConfigured,
  unlinkClaudeUserProfile,
  type ClaudeUserProfileUnlinkResult,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import {
  findRetiringClaudeBillingPayer,
  liveClaudeBillingGrantWhere,
  removeClaudeBillingGrant,
  withClaudeBillingPayerLock,
  type ClaudeBillingOwner,
  type UnreferencedClaudeBillingPayer,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  claudeBillingPayerStateOwnerKey,
  invalidateAllClaudeBillingPayerState,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-cache';
import {
  publishAllClaudeBillingPayerStateInvalidation,
  publishClaudeBillingPayerStateInvalidation,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-invalidation';
import {
  ANTHROPIC_OAUTH_BETA,
  ANTHROPIC_VERSION,
} from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/request-headers';
import { CLAUDE_API_BASE_URL } from '@kilocode/web-shared/lib/auth/claude/config';
import { classifyHttpStatus } from '@/lib/user/deletion-queue/deletion-http';

const deleteResponseSchema = z.object({ type: z.literal('user_profile_deleted') });

export class ClaudeProfileDeletionError extends Error {
  constructor(readonly retryable: boolean) {
    super('Claude profile cleanup could not complete');
  }
}
function operatorConfigured(): boolean {
  return typeof isClaudeOperatorConfigured === 'function' && isClaudeOperatorConfigured();
}

async function deleteClaudeUserProfileRemote(
  userProfileId: string,
  timeoutMs = 15_000
): Promise<void> {
  const response = await fetch(
    `${CLAUDE_API_BASE_URL}/v1/user_profiles/${encodeURIComponent(userProfileId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${await getClaudeOperatorToken()}`,
        'anthropic-beta': ANTHROPIC_OAUTH_BETA,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    }
  );
  if (response.status === 404) return;
  if (!response.ok) {
    const outcome = classifyHttpStatus(response.status);
    throw new ClaudeProfileDeletionError(
      outcome.kind === 'retry' || outcome.kind === 'rate_limited'
    );
  }
  deleteResponseSchema.parse(await response.json());
}

/**
 * Ends Kilo's link at Anthropic before the profile behind it is deleted, because
 * deleting the profile leaves the customer's Claude organization linked to Kilo.
 * A retryable failure keeps the row and its profile identifier for a later run;
 * a refusal that no retry can fix leaves the row in place for a later attempt
 * instead of blocking the caller; a missing profile holds no link, so the delete
 * goes ahead.
 */
async function unlinkBeforeProfileDelete(userProfileId: string, timeoutMs: number): Promise<void> {
  const unlink = await unlinkClaudeUserProfile(userProfileId, timeoutMs);
  if (unlink.kind === 'retry') throw new ClaudeProfileDeletionError(true);
  if (unlink.kind === 'needs_console') throw new ClaudeProfileDeletionError(false);
}

/**
 * Deletes a profile that never got linked to a billing connection row, directly
 * at Anthropic. Unlike retiring a payer there is no link to end first.
 */
export async function deleteUnlinkedClaudeUserProfile(
  userProfileId: string,
  timeoutMs = 15_000
): Promise<void> {
  if (!operatorConfigured()) return;
  await deleteClaudeUserProfileRemote(userProfileId, timeoutMs);
}

export async function retireUnreferencedClaudeBillingPayer(
  payer: UnreferencedClaudeBillingPayer,
  options: {
    timeoutMs?: number;
    /** Set false when the caller already ended this payer's link. */
    unlink?: boolean;
  } = {}
): Promise<void> {
  if (!operatorConfigured()) return;
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (options.unlink ?? true) await unlinkBeforeProfileDelete(payer.userProfileId, timeoutMs);
  await deleteClaudeUserProfileRemote(payer.userProfileId, timeoutMs);
  await db.delete(claude_billing_connections).where(
    and(
      eq(claude_billing_connections.id, payer.id),
      eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed),
      notExists(
        db
          .select({ id: claude_billing_connection_grants.id })
          .from(claude_billing_connection_grants)
          .where(
            and(
              eq(claude_billing_connection_grants.payer_connection_id, payer.id),
              liveClaudeBillingGrantWhere()
            )
          )
      )
    )
  );
  invalidateAllClaudeBillingPayerState();
  await publishAllClaudeBillingPayerStateInvalidation();
}

export type ClaudeBillingRemoval = {
  unlink: ClaudeUserProfileUnlinkResult;
  /** The payer to delete at Anthropic and locally, when no grant keeps it. */
  unreferencedPayer: UnreferencedClaudeBillingPayer | null;
};

const NO_UNLINK: ClaudeUserProfileUnlinkResult = { kind: 'unlinked', revokedConnectionIds: [] };
const RETRY_UNLINK: ClaudeUserProfileUnlinkResult = { kind: 'retry' };
const MAX_CLAUDE_UNLINK_ATTEMPTS = 3;

/**
 * Ends Kilo's link at Anthropic for the payer this scope would retire, then
 * removes the scope's grant. The remote unlink runs outside the payer lock so a
 * slow Anthropic request never pins a pooled database connection or blocks other
 * scopes using the payer. After re-acquiring the lock the grant and retiring
 * profile are re-checked: a changed retiring profile is unlinked on a bounded
 * retry, a payer is only reported unreferenced after this scope's unlink
 * succeeded for that profile, and another live grant added during the unlink
 * keeps the payer row but marks it billing_unavailable because its Anthropic
 * link was already ended.
 */
export async function unlinkAndRemoveClaudeBillingGrant(
  owner: ClaudeBillingOwner,
  timeoutMs = 15_000
): Promise<ClaudeBillingRemoval> {
  if (!operatorConfigured()) {
    return { unlink: NO_UNLINK, unreferencedPayer: await removeClaudeBillingGrant(owner) };
  }

  let unlink: ClaudeUserProfileUnlinkResult = NO_UNLINK;
  let unlinkedPayer: UnreferencedClaudeBillingPayer | null = null;
  let unlinkAttempts = 0;

  while (true) {
    const locked = await withClaudeBillingPayerLock(owner, async tx => {
      const retiring = await findRetiringClaudeBillingPayer(owner, tx);
      if (!retiring) {
        const unreferencedPayer = await removeClaudeBillingGrant(owner, tx);
        const invalidateAllGrantees = unlinkedPayer !== null;
        if (unlinkedPayer) {
          // A scope that shared this payer while the remote unlink was in flight
          // keeps its grant, but the payer's Anthropic link is already gone:
          // mark the row unavailable so that scope reconnects instead of
          // billing through a revoked profile.
          await tx
            .update(claude_billing_connections)
            .set({
              status: ClaudeBillingConnectionStatus.BillingUnavailable,
              last_refusal_code: null,
              last_refusal_at: null,
            })
            .where(
              and(
                eq(claude_billing_connections.id, unlinkedPayer.id),
                eq(claude_billing_connections.user_profile_id, unlinkedPayer.userProfileId),
                eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Connected),
                exists(
                  tx
                    .select({ id: claude_billing_connection_grants.id })
                    .from(claude_billing_connection_grants)
                    .where(
                      and(
                        eq(claude_billing_connection_grants.payer_connection_id, unlinkedPayer.id),
                        liveClaudeBillingGrantWhere()
                      )
                    )
                )
              )
            );
        }
        return {
          kind: 'removed' as const,
          invalidateAllGrantees,
          // A payer is only ever retired here after this scope's unlink.
          unreferencedPayer:
            unlinkedPayer &&
            unreferencedPayer?.id === unlinkedPayer.id &&
            unreferencedPayer.userProfileId === unlinkedPayer.userProfileId
              ? unreferencedPayer
              : null,
        };
      }
      if (unlinkedPayer === null) {
        return { kind: 'unlink' as const, retiring };
      }
      if (
        retiring.id !== unlinkedPayer.id ||
        retiring.userProfileId !== unlinkedPayer.userProfileId
      ) {
        return { kind: 'changed' as const, retiring };
      }
      const unreferencedPayer = await removeClaudeBillingGrant(owner, tx);
      return {
        kind: 'removed' as const,
        invalidateAllGrantees: false,
        // `unlinked` and `missing` both leave nothing to end at Anthropic.
        unreferencedPayer:
          unreferencedPayer &&
          unreferencedPayer.id === retiring.id &&
          unreferencedPayer.userProfileId === retiring.userProfileId
            ? unreferencedPayer
            : null,
      };
    });

    if (locked.kind === 'removed') {
      invalidateAllClaudeBillingPayerState();
      if (locked.invalidateAllGrantees) {
        await publishAllClaudeBillingPayerStateInvalidation();
      } else {
        await publishClaudeBillingPayerStateInvalidation([claudeBillingPayerStateOwnerKey(owner)]);
      }
      return { unlink, unreferencedPayer: locked.unreferencedPayer };
    }
    if (unlinkAttempts >= MAX_CLAUDE_UNLINK_ATTEMPTS) {
      return { unlink: RETRY_UNLINK, unreferencedPayer: null };
    }
    unlinkAttempts += 1;
    unlinkedPayer = null;
    unlink = await unlinkClaudeUserProfile(locked.retiring.userProfileId, timeoutMs);
    if (unlink.kind === 'retry' || unlink.kind === 'needs_console') {
      return { unlink, unreferencedPayer: null };
    }
    unlinkedPayer = locked.retiring;
  }
}

export async function cleanupRemovedClaudeProfilesForUser(
  userId: string,
  options: { limit?: number; timeoutMs?: number } = {}
): Promise<void> {
  if (!operatorConfigured()) return;
  const rows = await db
    .select({
      id: claude_billing_connections.id,
      userProfileId: claude_billing_connections.user_profile_id,
    })
    .from(claude_billing_connections)
    .where(
      and(
        eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed),
        or(
          eq(claude_billing_connections.kilo_user_id, userId),
          eq(claude_billing_connections.created_by, userId),
          exists(
            db
              .select({ id: claude_billing_connection_grants.id })
              .from(claude_billing_connection_grants)
              .where(
                and(
                  eq(
                    claude_billing_connection_grants.payer_connection_id,
                    claude_billing_connections.id
                  ),
                  eq(claude_billing_connection_grants.kilo_user_id, userId)
                )
              )
          )
        ),
        notExists(
          db
            .select({ id: claude_billing_connection_grants.id })
            .from(claude_billing_connection_grants)
            .where(
              and(
                eq(
                  claude_billing_connection_grants.payer_connection_id,
                  claude_billing_connections.id
                ),
                liveClaudeBillingGrantWhere()
              )
            )
        )
      )
    )
    .limit(options.limit ?? 10);
  const timeoutMs = options.timeoutMs ?? 15_000;
  await Promise.allSettled(
    rows.map(row => retireUnreferencedClaudeBillingPayer(row, { timeoutMs }))
  );
}
/**
 * Ends Kilo's link at Anthropic for every profile this person's connections own,
 * before the profile is deleted, so the customer's Claude organization does not
 * stay linked to Kilo after the account is gone. A payer shared with another
 * person or shared services keeps its profile.
 *
 * A retryable unlink failure keeps the rows and their profile identifiers and
 * reports a retryable `ClaudeProfileDeletionError`, so the deletion queue tries
 * again. A refused unlink reports a non-retryable one: the rows stay for a later
 * attempt rather than blocking the deletion forever.
 */
export async function deleteUserClaudeProfiles(userId: string): Promise<void> {
  const rows = await db
    .select({
      id: claude_billing_connections.id,
      status: claude_billing_connections.status,
      user_profile_id: claude_billing_connections.user_profile_id,
    })
    .from(claude_billing_connections)
    .where(
      and(
        or(
          eq(claude_billing_connections.kilo_user_id, userId),
          and(
            eq(claude_billing_connections.created_by, userId),
            eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed)
          ),
          exists(
            db
              .select({ id: claude_billing_connection_grants.id })
              .from(claude_billing_connection_grants)
              .where(
                and(
                  eq(
                    claude_billing_connection_grants.payer_connection_id,
                    claude_billing_connections.id
                  ),
                  eq(claude_billing_connection_grants.kilo_user_id, userId)
                )
              )
          )
        ),
        notExists(
          db
            .select({ id: claude_billing_connection_grants.id })
            .from(claude_billing_connection_grants)
            .where(
              and(
                eq(
                  claude_billing_connection_grants.payer_connection_id,
                  claude_billing_connections.id
                ),
                liveClaudeBillingGrantWhere(),
                or(
                  isNull(claude_billing_connection_grants.kilo_user_id),
                  ne(claude_billing_connection_grants.kilo_user_id, userId)
                )
              )
            )
        )
      )
    );
  if (rows.length === 0) return;
  if (!operatorConfigured()) throw new ClaudeProfileDeletionError(false);

  for (const row of rows) {
    if (row.status === ClaudeBillingConnectionStatus.Removed) {
      await retireUnreferencedClaudeBillingPayer({
        id: row.id,
        userProfileId: row.user_profile_id,
      });
    } else {
      await unlinkBeforeProfileDelete(row.user_profile_id, 15_000);
      await deleteClaudeUserProfileRemote(row.user_profile_id);
      await db
        .update(claude_billing_connections)
        .set({ status: 'billing_unavailable' })
        .where(eq(claude_billing_connections.id, row.id));
      invalidateAllClaudeBillingPayerState();
      await publishAllClaudeBillingPayerStateInvalidation();
    }
  }
}
