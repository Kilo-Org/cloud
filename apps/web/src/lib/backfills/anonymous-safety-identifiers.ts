import { and, asc, desc, eq, gt, isNull, lt } from 'drizzle-orm';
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
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { BACKFILL_BATCH_SIZE, BACKFILL_BATCHES_PER_REQUEST } from './batch';

const RECHECK_PAGES_PER_RUN = 10;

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

// With a checkpoint, page over the source index. Without one, skip indexed rows in SQL so
// repeated runs can reach older gaps even when Redis stays unavailable for the entire backfill.
async function fillPage(direction: 'new' | 'history' | 'missing', boundary: number) {
  const id = http_ip.http_ip_id;
  const rows = await db
    .select({ id, ip: http_ip.http_ip, indexed: identifiers.http_ip_id })
    .from(http_ip)
    .leftJoin(identifiers, eq(identifiers.http_ip_id, id))
    .where(
      and(
        direction === 'new' ? gt(id, boundary) : boundary ? lt(id, boundary) : undefined,
        direction === 'missing' ? isNull(identifiers.http_ip_id) : undefined
      )
    )
    .orderBy(direction === 'new' ? asc(id) : desc(id))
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
    first: rows[0]?.id,
    last: rows.at(-1)?.id,
    full: rows.length === BACKFILL_BATCH_SIZE,
  };
}

async function readCheckpoint() {
  try {
    const redis = await getDeferredRedisClient();
    const stored = await redis.get<string>(ANONYMOUS_SAFETY_CURSOR);
    return { redis, cursor: /^(backfill|recheck):(\d{1,10}):(\d{1,10})$/.exec(stored ?? '') };
  } catch {
    warnExceptInTest('Anonymous safety identifier checkpoint unavailable; using PostgreSQL');
    return null;
  }
}

export async function backfillAnonymousSafetyIdentifiers(deadlineAt: number) {
  let cache = await readCheckpoint();
  const cursor = cache?.cursor;
  const rechecking = cursor?.[1] === 'recheck';
  let before = Number(cursor?.[2] ?? 0);
  let newest = Number(cursor?.[3] ?? 0);
  // Seed from the newest page. Then catch up in ascending order so a burst spanning
  // multiple runs never overwrites the separate descending historical checkpoint.
  let catchingUp = newest > 0;
  let historicalPages = 0;
  let processed = 0;
  let sweepComplete = false;
  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    if (Date.now() >= deadlineAt) break;
    const page = catchingUp
      ? await fillPage('new', newest)
      : await fillPage(!cache || (!cursor && i === 0) ? 'missing' : 'history', before);
    processed += page.processed;
    if (catchingUp) {
      newest = page.last ?? newest;
    } else {
      historicalPages++;
      if (!newest) newest = page.first ?? 0;
      sweepComplete = !page.full;
      before = page.full ? (page.last ?? 0) : 0;
    }
    if (cache) {
      const phase = rechecking || sweepComplete ? 'recheck' : 'backfill';
      try {
        await cache.redis.set(ANONYMOUS_SAFETY_CURSOR, `${phase}:${before}:${newest}`, {
          ex: 7 * 24 * 60 * 60,
        });
      } catch {
        warnExceptInTest('Anonymous safety identifier checkpoint write failed; using PostgreSQL');
        // The stored checkpoint may be stale. Check the entire missing set, including newer IPs.
        cache = null;
        catchingUp = false;
        sweepComplete = false;
        before = 0;
        continue;
      }
    }
    // Limit routine sweeps without slowing new IPs, the initial backfill or outage recovery.
    if (sweepComplete || (cache && rechecking && historicalPages >= RECHECK_PAGES_PER_RUN)) break;
    if (!page.full) catchingUp = false;
  }
  return { processed, sweepComplete };
}
