import { UTS_DEVICE_LIST_MAX, type DeviceGrant } from '@kilocode/uts-contracts';
import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { deviceSessions, refreshGrants } from '../db/schema';
import { acceptClientAssertion, liveWebSession } from './session-queries';
import type { DeviceListResult, HandleInput } from './store';

/** The stored timestamps are text; the contract answers Unix seconds. */
function epochSeconds(value: string): number {
  return Math.floor(Date.parse(value) / 1000);
}

/**
 * The caller's live first-party device sign-ins: active root refresh grants joined to their
 * device session, most recently used first. The account comes from the live browser session,
 * never from the caller, and a child grant (the home-widget grant hangs off its parent) is not
 * a sign-in of its own. Listing writes no audit row, like the PAT list.
 */
export async function listWebDevices(tx: UtsDb, input: HandleInput): Promise<DeviceListResult> {
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt))) {
    return { outcome: 'assertion_replay' };
  }
  const session = await liveWebSession(tx, input.handleHash);
  if (session === null) return { outcome: 'invalid_session' };
  const rows = await tx
    .select({
      sid: refreshGrants.id,
      clientId: refreshGrants.clientId,
      deviceLabel: deviceSessions.deviceLabel,
      platform: deviceSessions.platform,
      org: refreshGrants.orgId,
      signedInAt: deviceSessions.authTime,
      lastUsedAt: refreshGrants.lastUsedAt,
      idleExpiresAt: refreshGrants.idleExpiresAt,
      expiresAt: refreshGrants.expiresAt,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .where(
      and(
        eq(refreshGrants.accountId, session.accountId),
        eq(refreshGrants.status, 'active'),
        isNull(refreshGrants.parentGrantId),
        gt(refreshGrants.idleExpiresAt, sql`now()`),
        gt(refreshGrants.expiresAt, sql`now()`)
      )
    )
    .orderBy(desc(refreshGrants.lastUsedAt), asc(refreshGrants.id))
    .limit(UTS_DEVICE_LIST_MAX);
  const devices: DeviceGrant[] = rows.map(row => ({
    sid: row.sid,
    client_id: row.clientId,
    device_label: row.deviceLabel,
    platform: row.platform,
    org: row.org,
    signed_in_at: epochSeconds(row.signedInAt),
    last_used_at: epochSeconds(row.lastUsedAt),
    expires_at: Math.min(epochSeconds(row.idleExpiresAt), epochSeconds(row.expiresAt)),
  }));
  return { outcome: 'listed', devices };
}
