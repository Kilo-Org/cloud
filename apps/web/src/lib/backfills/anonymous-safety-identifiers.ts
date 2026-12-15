import { desc, eq, lt } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { getAnonymousUserId } from '@kilocode/web-shared/lib/anonymous/ip-rate-limiter';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { ANONYMOUS_SAFETY_CURSOR } from '@kilocode/web-shared/lib/redis-keys';
import { BACKFILL_BATCH_SIZE, BACKFILL_BATCHES_PER_REQUEST } from './batch';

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

// Bound the source page, not just the missing rows: a fully indexed table should be cheap to check.
async function fillPage(before: number | null) {
  const rows = await db
    .select({ id: http_ip.http_ip_id, ip: http_ip.http_ip, indexed: identifiers.http_ip_id })
    .from(http_ip)
    .leftJoin(identifiers, eq(identifiers.http_ip_id, http_ip.http_ip_id))
    .where(before === null ? undefined : lt(http_ip.http_ip_id, before))
    .orderBy(desc(http_ip.http_ip_id))
    .limit(BACKFILL_BATCH_SIZE);

  const missing = rows.filter(row => row.indexed === null);
  const inserted = missing.length
    ? await db
        .insert(identifiers)
        .values(missing.map(row => identifiersForIp(row.id, row.ip)))
        .onConflictDoNothing({ target: identifiers.http_ip_id })
        .returning({ id: identifiers.http_ip_id })
    : [];
  return {
    processed: inserted.length,
    before: rows.length === BACKFILL_BATCH_SIZE ? (rows.at(-1)?.id ?? null) : null,
  };
}

export async function backfillAnonymousSafetyIdentifiers(deadlineAt: number) {
  // Always start with recent IPs. Cycle through older pages to catch late commits behind the cursor.
  const redis = await getDeferredRedisClient();
  const stored = await redis.get<string>(ANONYMOUS_SAFETY_CURSOR);
  const cursor = /^(backfill|recheck):(\d{1,10})$/.exec(stored ?? '');
  // A lost checkpoint must replay at backfill speed, even across pages already indexed.
  const rechecking = cursor?.[1] === 'recheck';
  const resumeBefore = Number(cursor?.[2]);
  if (Date.now() >= deadlineAt) return { processed: 0, sweepComplete: false };
  let before: number | null = null;
  let processed = 0;
  let checkingRecent = true;
  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    const historicalPage = !checkingRecent;
    const page = await fillPage(before);
    processed += page.processed;
    before = page.before;
    if (page.processed < BACKFILL_BATCH_SIZE) checkingRecent = false;
    const phase = rechecking || before === null ? 'recheck' : 'backfill';
    // Don't move a historical checkpoint backwards if the run stops while catching up on new IPs.
    const next = before !== null && resumeBefore > 0 ? Math.min(before, resumeBefore) : before;
    if (!checkingRecent) before = next;
    const checkpoint = `${phase}:${next ?? 0}`;
    await redis.set(ANONYMOUS_SAFETY_CURSOR, checkpoint, { ex: 7 * 24 * 60 * 60 });
    if (before === null || Date.now() >= deadlineAt) break;
    if (rechecking && historicalPage && page.processed === 0) break;
  }
  return { processed, sweepComplete: before === null };
}
