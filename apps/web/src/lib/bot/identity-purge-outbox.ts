import 'server-only';
import {
  BOT_IDENTITY_PURGE_MALFORMED_ERROR,
  claimDueBotIdentityLinkPurges,
  deleteBotIdentityLinkPurge,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleBotIdentityLinkPurges,
  rearmFailedBotIdentityLinkPurges,
  releaseBotIdentityLinkPurgeClaim,
} from '@kilocode/db/external-side-effect-outbox';
import type { BotIdentityLinkPurgeOutboxPayload } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { BotIdentityPurgeError, purgeKiloUserLinksForUsers } from '@/lib/bot-identity';
import { getBotState } from '@/lib/bot/state';

const DEFAULT_CLAIM_LIMIT = 100;
const DEFAULT_DEADLINE_MS = 30_000;

function isBotIdentityLinkPurgePayload(value: unknown): value is BotIdentityLinkPurgeOutboxPayload {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.userId === 'string' && record.userId.length > 0;
}

export type BotIdentityLinkPurgeSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

/**
 * Cron drainer for durable bot-identity link purges written atomically with
 * account deletion. One Redis scan handles the whole claimed batch; a Redis
 * failure marks every row in the batch for backoff retry, while a deadline
 * stop releases the claim without consuming an attempt.
 */
export async function dispatchQueuedBotIdentityLinkPurges(
  params: { limit?: number; deadlineMs?: number } = {}
): Promise<BotIdentityLinkPurgeSummary> {
  const [reclaimedRows, rearmedRows] = await Promise.all([
    reclaimStaleBotIdentityLinkPurges(db),
    rearmFailedBotIdentityLinkPurges(db),
  ]);
  const requestedLimit = params.limit ?? DEFAULT_CLAIM_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.floor(requestedLimit))
    : DEFAULT_CLAIM_LIMIT;
  const deadlineAt = params.deadlineMs ?? Date.now() + DEFAULT_DEADLINE_MS;
  const summary: BotIdentityLinkPurgeSummary = {
    reclaimed: reclaimedRows.length + rearmedRows.length,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  };

  let remaining = limit;
  while (remaining > 0 && Date.now() < deadlineAt) {
    const rows = await claimDueBotIdentityLinkPurges(db, remaining);
    if (rows.length === 0) break;
    summary.claimed += rows.length;
    remaining -= rows.length;

    const claims: Array<{ id: string; claimedAt: string; userId: string }> = [];
    for (const row of rows) {
      const claimedAt = row.claimed_at;
      const payload = row.payload;
      if (!claimedAt || !isBotIdentityLinkPurgePayload(payload)) {
        if (claimedAt) {
          const failed = await markInviteEmailFailed(db, {
            id: row.id,
            claimedAt,
            error: BOT_IDENTITY_PURGE_MALFORMED_ERROR,
          });
          if (failed) summary.failed += 1;
        } else {
          summary.failed += 1;
        }
        continue;
      }
      claims.push({ id: row.id, claimedAt, userId: payload.userId });
    }
    if (claims.length === 0) continue;

    let purged = false;
    let deadlineExpired = false;
    try {
      await purgeKiloUserLinksForUsers(
        getBotState(),
        claims.map(claim => claim.userId),
        { deadlineMs: deadlineAt }
      );
      purged = true;
    } catch (error) {
      deadlineExpired = error instanceof BotIdentityPurgeError && error.reason === 'deadline';
      console.warn('Bot identity link purge deferred', {
        errorName: error instanceof Error ? error.name : 'Unknown',
      });
    }

    for (const claim of claims) {
      if (purged) {
        await deleteBotIdentityLinkPurge(db, claim.userId);
        summary.delivered += 1;
      } else if (deadlineExpired) {
        const released = await releaseBotIdentityLinkPurgeClaim(db, {
          id: claim.id,
          claimedAt: claim.claimedAt,
        });
        if (released) summary.retried += 1;
      } else {
        const retry = await markInviteEmailRetry(db, {
          id: claim.id,
          claimedAt: claim.claimedAt,
          error: 'bot_identity_purge_failed',
        });
        if (retry?.outcome === 'failed') summary.failed += 1;
        else if (retry) summary.retried += 1;
      }
    }
  }

  return summary;
}
