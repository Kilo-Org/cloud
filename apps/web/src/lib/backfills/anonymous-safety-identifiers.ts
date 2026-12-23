import { and, asc, eq, gt, isNull, max } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { getAnonymousUserId } from '@kilocode/web-shared/lib/anonymous/ip-rate-limiter';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { BACKFILL_BATCH_SIZE } from './batch';

const PAGES_PER_RUN = 15;
// An IP can commit after a run has already indexed higher IDs. Rechecking the most recent IDs
// picks it up without rescanning the full history. A full scan finds any older gaps.
export const LOOKBACK_IDS = 10_000;

function identifiersForIp(id: number, ip: string) {
  const userId = getAnonymousUserId(ip);
  const upstream = generateOpenRouterUpstreamSafetyIdentifier(userId);
  if (!upstream) throw new Error('OPENROUTER_ORG_ID is not configured on this server');
  return {
    http_ip_id: id,
    openrouter_upstream_safety_identifier: upstream,
    openrouter_downstream_safety_identifier: generateOpenRouterDownstreamSafetyIdentifier(userId),
    vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(userId),
  };
}

export async function backfillAnonymousSafetyIdentifiers(deadlineAt: number, fullScan: boolean) {
  let after = 0;
  if (!fullScan) {
    const [{ newest }] = await db.select({ newest: max(identifiers.http_ip_id) }).from(identifiers);
    after = (newest ?? 0) - LOOKBACK_IDS;
  }
  let processed = 0;
  for (let i = 0; i < PAGES_PER_RUN && Date.now() < deadlineAt; i++) {
    const rows = await db
      .select({ id: http_ip.http_ip_id, ip: http_ip.http_ip })
      .from(http_ip)
      .leftJoin(identifiers, eq(identifiers.http_ip_id, http_ip.http_ip_id))
      .where(and(gt(http_ip.http_ip_id, after), isNull(identifiers.http_ip_id)))
      .orderBy(asc(http_ip.http_ip_id))
      .limit(BACKFILL_BATCH_SIZE);
    if (rows.length > 0) {
      const inserted = await db
        .insert(identifiers)
        .values(rows.map(row => identifiersForIp(row.id, row.ip)))
        .onConflictDoNothing({ target: identifiers.http_ip_id })
        .returning({ id: identifiers.http_ip_id });
      processed += inserted.length;
    }
    if (rows.length < BACKFILL_BATCH_SIZE) return { processed, remaining: false };
    after = rows[rows.length - 1].id;
  }
  return { processed, remaining: true };
}
