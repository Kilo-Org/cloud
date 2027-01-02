import 'server-only';
import { sql } from 'drizzle-orm';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createClaudeUserProfile } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import { runAfterResponse } from '@/lib/after-response';
import { deleteUnlinkedClaudeUserProfile } from '@/lib/claude-billing/delete';
import {
  resolveConnectionConnector,
  type ConnectionConnector,
} from '@kilocode/web-shared/lib/ai-gateway/connector';
import {
  claudeBillingOwnerKey,
  getGrantedClaudeBillingConnection,
  insertClaudeBillingProfile,
  type ClaudeBillingOwner,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  claudeBillingPayerStateOwnerKey,
  invalidateClaudeBillingPayerState,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-cache';
import { publishClaudeBillingPayerStateInvalidation } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-invalidation';

/** The state a connection row reports, which the card and the router share. */
export type ClaudeBillingConnectionState =
  | 'not_connected'
  | 'connected'
  | 'billing_unavailable'
  | 'pending'
  /** A live organization connection whose connector is gone; an owner reconnects it. */
  | 'reconnect_required';

/**
 * The row's own state, plus the reconnect requirement of an organization row.
 * The organization's connection bills on whoever linked it, so a row whose
 * connector cannot pass that check reads as needing a reconnect instead of as
 * connected. A personal row keeps its stored state.
 */
export async function claudeBillingConnectionState(
  owner: ClaudeBillingOwner,
  row: ClaudeBillingConnectionRow | null,
  connector?: ConnectionConnector
): Promise<ClaudeBillingConnectionState> {
  if (!row || row.status === ClaudeBillingConnectionStatus.Removed) return 'not_connected';
  if (row.status === ClaudeBillingConnectionStatus.Pending) return 'pending';
  if (row.status === ClaudeBillingConnectionStatus.BillingUnavailable) return 'billing_unavailable';
  if (owner.kind !== 'organization') return 'connected';
  const resolved = connector ?? (await resolveConnectionConnector(row.created_by, db));
  return resolved.kind === 'gone' ? 'reconnect_required' : 'connected';
}

/**
 * Resolves the Anthropic user profile for an OAuth link attempt. An active or
 * pending scope reuses its profile; an unlinked scope gets a fresh profile so a
 * person can link different Claude organizations across scopes.
 */
export async function ensureClaudeBillingProfile(
  owner: ClaudeBillingOwner,
  createdBy: string
): Promise<{ userProfileId: string; connectionVersion: string }> {
  const lockKey = claudeBillingOwnerKey(owner);

  const active = await getGrantedClaudeBillingConnection(owner, db);
  if (active && active.connection.status !== ClaudeBillingConnectionStatus.Removed) {
    return {
      userProfileId: active.connection.user_profile_id,
      connectionVersion: active.connection.updated_at,
    };
  }

  const userProfileId = await createClaudeUserProfile();

  const scheduleOrphanCleanup = () =>
    runAfterResponse(async () => {
      await deleteUnlinkedClaudeUserProfile(userProfileId).catch(() => undefined);
    });

  const outcome = await db
    .transaction(async tx => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`claude_billing_profile:${lockKey}`}))`
      );
      const granted = await getGrantedClaudeBillingConnection(owner, tx);
      if (granted && granted.connection.status !== ClaudeBillingConnectionStatus.Removed) {
        return {
          orphaned: true,
          result: {
            userProfileId: granted.connection.user_profile_id,
            connectionVersion: granted.connection.updated_at,
          },
        };
      }

      const row = await insertClaudeBillingProfile(owner, userProfileId, createdBy, tx);
      return {
        orphaned: false,
        result: { userProfileId: row.user_profile_id, connectionVersion: row.updated_at },
      };
    })
    .catch(async error => {
      await scheduleOrphanCleanup();
      throw error;
    });

  if (outcome.orphaned) {
    await scheduleOrphanCleanup();
  } else {
    const ownerKey = claudeBillingPayerStateOwnerKey(owner);
    invalidateClaudeBillingPayerState(ownerKey);
    await publishClaudeBillingPayerStateInvalidation([ownerKey]);
  }
  return outcome.result;
}
