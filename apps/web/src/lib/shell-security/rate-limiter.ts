import { db } from '@kilocode/web-shared/lib/drizzle';
import { security_advisor_scans } from '@kilocode/db/schema';
import { and, count, eq, gte, sql } from 'drizzle-orm';
import { RATE_LIMIT_PER_DAY } from './schemas';
import type { ShellSecurityRequest } from './schemas';

const WINDOW_HOURS = 24;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
}

/**
 * Admit one scan against the user's daily limit and record it. The row is both the rate-limit
 * counter and the usage/analytics ledger, so it survives restarts and is shared across replicas.
 *
 * The count and the insert run in one transaction under a per-user advisory lock: a concurrent
 * request waits for the first to commit and then counts its row, so a burst cannot pass the limit.
 */
export async function admitShellSecurityScan(
  userId: string,
  organizationId: string | undefined,
  payload: ShellSecurityRequest
): Promise<RateLimitResult> {
  return db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('shell_security_scan_limit'), hashtext(${userId}))`
    );

    const windowStart = new Date(Date.now() - WINDOW_HOURS * 60 * 60 * 1000);
    const usage = await tx
      .select({ totalRequests: count() })
      .from(security_advisor_scans)
      .where(
        and(
          eq(security_advisor_scans.kilo_user_id, userId),
          gte(security_advisor_scans.created_at, windowStart.toISOString())
        )
      );
    const used = Number(usage[0]?.totalRequests ?? 0);
    if (used >= RATE_LIMIT_PER_DAY) return { allowed: false, remaining: 0 };

    await tx.insert(security_advisor_scans).values({
      kilo_user_id: userId,
      organization_id: organizationId,
      source_platform: payload.source.platform,
      source_method: payload.source.method,
      plugin_version: payload.source.pluginVersion,
      openclaw_version: payload.source.openclawVersion,
      public_ip: payload.publicIp,
      findings_critical: payload.audit.summary.critical,
      findings_warn: payload.audit.summary.warn,
      findings_info: payload.audit.summary.info,
    });
    return { allowed: true, remaining: RATE_LIMIT_PER_DAY - used - 1 };
  });
}
