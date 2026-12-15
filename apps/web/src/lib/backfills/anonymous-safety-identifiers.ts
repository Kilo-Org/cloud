import { asc, desc, eq, gt, lt } from 'drizzle-orm';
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
async function fillPage(direction: 'new' | 'history', boundary: number) {
  const id = http_ip.http_ip_id;
  const rows = await db
    .select({ id, ip: http_ip.http_ip, indexed: identifiers.http_ip_id })
    .from(http_ip)
    .leftJoin(identifiers, eq(identifiers.http_ip_id, id))
    .where(direction === 'new' ? gt(id, boundary) : boundary ? lt(id, boundary) : undefined)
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

export async function backfillAnonymousSafetyIdentifiers(deadlineAt: number) {
  const redis = await getDeferredRedisClient();
  const stored = await redis.get<string>(ANONYMOUS_SAFETY_CURSOR);
  const cursor = /^(backfill|recheck):(\d{1,10}):(\d{1,10})$/.exec(stored ?? '');
  // A lost checkpoint must replay at backfill speed, even across pages already indexed.
  const rechecking = cursor?.[1] === 'recheck';
  let before = Number(cursor?.[2] ?? 0);
  let newest = Number(cursor?.[3] ?? 0);
  // Seed from the newest page. Then catch up in ascending order so a burst spanning
  // multiple runs never overwrites the separate descending historical checkpoint.
  let catchingUp = newest > 0;
  let processed = 0;
  let sweepComplete = false;
  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    if (Date.now() >= deadlineAt) break;
    const page = catchingUp ? await fillPage('new', newest) : await fillPage('history', before);
    processed += page.processed;
    if (catchingUp) {
      newest = page.last ?? newest;
    } else {
      if (!newest) newest = page.first ?? 0;
      sweepComplete = !page.full;
      before = page.full ? (page.last ?? 0) : 0;
    }
    const phase = rechecking || sweepComplete ? 'recheck' : 'backfill';
    const checkpoint = `${phase}:${before}:${newest}`;
    await redis.set(ANONYMOUS_SAFETY_CURSOR, checkpoint, { ex: 7 * 24 * 60 * 60 });
    if (sweepComplete || (rechecking && !catchingUp && page.processed === 0)) break;
    if (!page.full) catchingUp = false;
  }
  return { processed, sweepComplete };
}
