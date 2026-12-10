import { UTS_DEVICE_LIST_MAX, type DeviceGrant } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, deviceSessions, refreshGrants } from '../db/schema';
import { acceptClientAssertion, byteaParameter } from './session-queries';
import type { DeviceListResult, HandleInput } from './store';

/** The stored timestamps are text; the contract answers Unix seconds. */
function epochSeconds(value: string): number {
  return Math.floor(Date.parse(value) / 1000);
}

type DeviceListRow = {
  session_live: boolean;
  account_active: boolean;
  account_held: boolean;
  sid: string | null;
  client_id: string | null;
  device_label: string | null;
  platform: string | null;
  org_id: string | null;
  signed_in_at: string | null;
  last_used_at: string | null;
  idle_expires_at: string | null;
  expires_at: string | null;
};

/**
 * The caller's live first-party device sign-ins: active root refresh grants joined to their
 * device session, most recently used first. Session liveness, account hold state, and the grant
 * inventory are read in one SQL statement so an issuer-side sign-out or hold cannot race between
 * session admission and the grant read. The account comes from the live browser session, never
 * from the caller, and a child grant (the home-widget grant hangs off its parent) is not a
 * sign-in of its own. Listing writes no audit row, like the PAT list.
 */
export async function listWebDevices(tx: UtsDb, input: HandleInput): Promise<DeviceListResult> {
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt))) {
    return { outcome: 'assertion_replay' };
  }
  const { rows } = await tx.execute<DeviceListRow>(sql`
    WITH session_state AS (
      SELECT
        bs.account_id,
        (bs.status = 'active'
          AND bs.idle_expires_at > now()
          AND bs.expires_at > now()
          AND (a.revoked_before IS NULL OR a.revoked_before < bs.handle_issued_at)
          AND NOT EXISTS (
            SELECT 1 FROM uts.revocations AS r
            WHERE r.kind = 'subject'
              AND r.subject_id = bs.account_id
              AND r.revoked_before >= bs.handle_issued_at
          )) AS session_live,
        (a.status = 'active') AS account_active,
        (a.status = 'blocked' AND EXISTS (
          SELECT 1 FROM uts.authority_holds AS h
          WHERE h.subject = a.id
            AND h.state = 'prepared'
            AND h.saved_status = 'active'
        )) AS account_held
      FROM ${browserSessions} AS bs
      INNER JOIN ${accounts} AS a ON a.id = bs.account_id
      WHERE bs.handle_hash = ${byteaParameter(input.handleHash)}
    ),
    live_grants AS (
      SELECT
        rg.id AS sid,
        rg.client_id,
        ds.device_label,
        ds.platform,
        rg.org_id,
        ds.created_at::text AS signed_in_at,
        rg.last_used_at::text AS last_used_at,
        rg.idle_expires_at::text AS idle_expires_at,
        rg.expires_at::text AS expires_at
      FROM session_state AS s
      INNER JOIN ${refreshGrants} AS rg ON rg.account_id = s.account_id
      INNER JOIN ${deviceSessions} AS ds ON ds.id = rg.device_session_id
      WHERE s.session_live
        AND s.account_active
        AND rg.client_kind = 'first_party'
        AND rg.status = 'active'
        AND rg.parent_grant_id IS NULL
        AND rg.idle_expires_at > now()
        AND rg.expires_at > now()
        AND ds.status = 'active'
      ORDER BY rg.last_used_at DESC, rg.id ASC
      LIMIT ${UTS_DEVICE_LIST_MAX}
    )
    SELECT
      s.session_live,
      s.account_active,
      s.account_held,
      g.sid,
      g.client_id,
      g.device_label,
      g.platform,
      g.org_id,
      g.signed_in_at,
      g.last_used_at,
      g.idle_expires_at,
      g.expires_at
    FROM session_state AS s
    LEFT JOIN live_grants AS g ON true
  `);
  const first = rows[0];
  if (first === undefined || !first.session_live) return { outcome: 'invalid_session' };
  if (!first.account_active) {
    return first.account_held
      ? { outcome: 'temporarily_unavailable' }
      : { outcome: 'invalid_session' };
  }
  const devices: DeviceGrant[] = [];
  for (const row of rows) {
    if (
      row.sid === null ||
      row.client_id === null ||
      row.device_label === null ||
      row.platform === null ||
      row.signed_in_at === null ||
      row.last_used_at === null ||
      row.idle_expires_at === null ||
      row.expires_at === null
    ) {
      continue;
    }
    devices.push({
      sid: row.sid,
      client_id: row.client_id,
      device_label: row.device_label,
      platform: row.platform,
      org: row.org_id,
      signed_in_at: epochSeconds(row.signed_in_at),
      last_used_at: epochSeconds(row.last_used_at),
      expires_at: Math.min(epochSeconds(row.idle_expires_at), epochSeconds(row.expires_at)),
    });
  }
  return { outcome: 'listed', devices };
}
