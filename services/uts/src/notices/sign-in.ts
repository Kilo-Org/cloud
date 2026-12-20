import { sql, type SQL } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  browserSessions,
  deviceSessions,
  knownDevices,
  knownNetworks,
  notices,
  type refreshGrants,
  signIns,
} from '../db/schema';
import { KNOWN_SIGN_IN_CONTEXT_DAYS } from './store';

type SignIn = Pick<
  typeof signIns.$inferSelect,
  'accountId' | 'sessionKind' | 'amr' | 'clientIp' | 'asn' | 'country' | 'city'
> & {
  sessionId: string;
  deviceKey: Buffer | null;
  deviceKind: 'browser' | 'desktop' | 'mobile';
  deviceLabel: string | SQL | null;
  platform: string | null;
};

async function recordSignIn(tx: UtsDb, input: SignIn): Promise<void> {
  const { accountId, sessionId, deviceKey, clientIp, asn } = input;
  const details = JSON.stringify({
    sessionKind: input.sessionKind,
    deviceKind: input.deviceKind,
    country: input.country ?? undefined,
    city: input.city ?? undefined,
    methods: input.amr,
  });
  await tx.execute(sql`
    WITH baseline AS (
      SELECT (
        EXISTS (SELECT 1 FROM ${knownNetworks} WHERE account_id = ${accountId})
        OR EXISTS (SELECT 1 FROM ${signIns} WHERE account_id = ${accountId})
        OR EXISTS (SELECT 1 FROM ${deviceSessions}
          WHERE account_id = ${accountId} AND status = 'active' AND id <> ${sessionId})
        OR EXISTS (SELECT 1 FROM ${browserSessions}
          WHERE account_id = ${accountId} AND status = 'active' AND id <> ${sessionId})
      ) AS known,
      CASE
        WHEN ${asn}::integer IS NOT NULL THEN 'as' || ${asn}::integer
        WHEN ${clientIp}::inet IS NOT NULL THEN 'net:' ||
          network(set_masklen(${clientIp}::inet, CASE family(${clientIp}::inet) WHEN 4 THEN 24 ELSE 48 END))::text
      END AS network_key
    ),
    known_device AS (
      INSERT INTO ${knownDevices} AS known (account_id, device_key, first_seen_at, last_seen_at)
      SELECT ${accountId}, ${deviceKey}::bytea, now(), now()
      WHERE ${deviceKey}::bytea IS NOT NULL
      ON CONFLICT (account_id, device_key) DO UPDATE SET
        last_seen_at = now(),
        first_seen_at = CASE WHEN known.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
          THEN now() ELSE known.first_seen_at END
      RETURNING first_seen_at = now() AS fresh
    ),
    known_network AS (
      INSERT INTO ${knownNetworks} AS known (account_id, network_key, first_seen_at, last_seen_at)
      SELECT ${accountId}, baseline.network_key, now(), now()
      FROM baseline
      WHERE baseline.network_key IS NOT NULL
      ON CONFLICT (account_id, network_key) DO UPDATE SET
        last_seen_at = now(),
        first_seen_at = CASE WHEN known.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
          THEN now() ELSE known.first_seen_at END
      RETURNING first_seen_at = now() AS fresh
    ),
    device_new AS (
      SELECT COALESCE((SELECT fresh FROM known_device), true) AS fresh
    ),
    network_new AS (
      SELECT EXISTS (SELECT 1 FROM known_network WHERE fresh) AS fresh
    ),
    new_notice AS (
      INSERT INTO ${notices} (account_id, kind, details)
      SELECT ${accountId}, 'new_device_network', ${details}::jsonb
      FROM baseline, device_new, network_new
      WHERE baseline.known AND device_new.fresh AND network_new.fresh
      RETURNING id
    ),
    inserted_sign_in AS (
      INSERT INTO ${signIns} (
        account_id, session_kind, browser_session_id, device_session_id, amr,
        device_label, platform, client_ip, asn, country, city, new_device, new_network, notice_id
      )
      SELECT
        ${accountId}, ${input.sessionKind},
        ${input.sessionKind === 'browser' ? sessionId : null},
        ${input.sessionKind === 'device' ? sessionId : null},
        ${sql.param(input.amr, signIns.amr)}, ${input.deviceLabel}, ${input.platform},
        ${clientIp}, ${asn}, ${input.country}, ${input.city},
        device_new.fresh, network_new.fresh, (SELECT id FROM new_notice)
      FROM device_new, network_new
      RETURNING 1
    )
    SELECT 1 FROM inserted_sign_in
  `);
  await pruneSignIns(tx, accountId);
}

/**
 * Deletes sign-ins of `accountId` beyond its newest 50. Runs as its own statement after the
 * inserting statement: `sign_ins_guard_retention` evaluates against the statement snapshot, so it
 * must see the newly inserted row to allow pruning the oldest one at the cap.
 */
export async function pruneSignIns(tx: UtsDb, accountId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM ${signIns} WHERE id IN (
      SELECT id FROM ${signIns} WHERE account_id = ${accountId}
      ORDER BY signed_in_at DESC, id DESC OFFSET 50
    )
  `);
}

type BrowserSignIn = Pick<
  typeof browserSessions.$inferSelect,
  | 'id'
  | 'accountId'
  | 'tokenHash'
  | 'deviceKeyHash'
  | 'amr'
  | 'userAgent'
  | 'clientIp'
  | 'asn'
  | 'country'
  | 'city'
>;

export type BrowserSignInHistory = Pick<
  BrowserSignIn,
  'accountId' | 'amr' | 'userAgent' | 'clientIp' | 'asn' | 'country' | 'city'
>;

/**
 * Composable CTE definitions recording a browser sign-in into the statement that inserts the
 * `inserted_session` browser session. Every write is gated on `inserted_session`, so a session
 * the insert refused performs no history, notice, or network writes. Callers prune sign-ins in a
 * separate statement afterwards (`pruneSignIns`), so the retention trigger sees the new row.
 */
export function browserSignInHistoryCtes(input: BrowserSignInHistory): SQL {
  const { accountId, userAgent, clientIp, asn, country, city } = input;
  const details = JSON.stringify({
    sessionKind: 'browser',
    deviceKind: 'browser',
    country: country ?? undefined,
    city: city ?? undefined,
    methods: input.amr,
  });
  return sql`
    baseline AS (
      SELECT (
        EXISTS (SELECT 1 FROM ${knownNetworks} WHERE account_id = ${accountId})
        OR EXISTS (SELECT 1 FROM ${signIns} WHERE account_id = ${accountId})
        OR EXISTS (SELECT 1 FROM ${deviceSessions}
          WHERE account_id = ${accountId} AND status = 'active'
            AND id IS DISTINCT FROM (SELECT id FROM inserted_session))
        OR EXISTS (SELECT 1 FROM ${browserSessions}
          WHERE account_id = ${accountId} AND status = 'active'
            AND id IS DISTINCT FROM (SELECT id FROM inserted_session))
      ) AS known,
      CASE
        WHEN ${asn}::integer IS NOT NULL THEN 'as' || ${asn}::integer
        WHEN ${clientIp}::inet IS NOT NULL THEN 'net:' ||
          network(set_masklen(${clientIp}::inet, CASE family(${clientIp}::inet) WHEN 4 THEN 24 ELSE 48 END))::text
      END AS network_key
    ),
    known_network AS (
      INSERT INTO ${knownNetworks} AS known (account_id, network_key, first_seen_at, last_seen_at)
      SELECT ${accountId}, baseline.network_key, now(), now()
      FROM baseline
      CROSS JOIN inserted_session
      WHERE baseline.network_key IS NOT NULL
      ON CONFLICT (account_id, network_key) DO UPDATE SET
        last_seen_at = now(),
        first_seen_at = CASE WHEN known.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
          THEN now() ELSE known.first_seen_at END
      RETURNING first_seen_at = now() AS fresh
    ),
    network_new AS (
      SELECT EXISTS (SELECT 1 FROM known_network WHERE fresh) AS fresh
    ),
    new_notice AS (
      INSERT INTO ${notices} (account_id, kind, details)
      SELECT ${accountId}, 'new_device_network', ${details}::jsonb
      FROM baseline, network_new
      WHERE baseline.known AND network_new.fresh
        AND EXISTS (SELECT 1 FROM inserted_session)
      RETURNING id
    ),
    inserted_sign_in AS (
      INSERT INTO ${signIns} (
        account_id, session_kind, browser_session_id, device_session_id, amr,
        device_label, platform, client_ip, asn, country, city, new_device, new_network, notice_id
      )
      SELECT
        ${accountId}, 'browser', inserted_session.id, null,
        ${sql.param(input.amr, signIns.amr)}, nullif(left(${userAgent}, 128), ''), null,
        ${clientIp}, ${asn}, ${country}, ${city},
        true, network_new.fresh, (SELECT id FROM new_notice)
      FROM network_new
      CROSS JOIN inserted_session
      RETURNING 1
    )`;
}

/** Record only a session issued with a sign-in cookie, never a bridged legacy handle. */
export async function recordBrowserSignIn(tx: UtsDb, row: BrowserSignIn): Promise<void> {
  if (row.tokenHash === null) return;
  return recordSignIn(tx, {
    ...row,
    sessionKind: 'browser',
    sessionId: row.id,
    deviceKind: 'browser',
    deviceKey: row.deviceKeyHash,
    deviceLabel: sql`nullif(left(${row.userAgent}, 128), '')`,
    platform: null,
  });
}

type DeviceSignIn = Pick<
  typeof refreshGrants.$inferSelect,
  'accountId' | 'deviceSessionId' | 'dpopJkt' | 'parentGrantId'
> & {
  amr: typeof deviceSessions.$inferSelect.amr;
  clientClass: typeof deviceSessions.$inferSelect.clientClass;
  deviceLabel: typeof deviceSessions.$inferSelect.deviceLabel;
  platform: typeof deviceSessions.$inferSelect.platform;
  clientIp: typeof deviceSessions.$inferSelect.clientIp;
  asn: typeof deviceSessions.$inferSelect.asn;
  country: typeof deviceSessions.$inferSelect.country;
  city: typeof deviceSessions.$inferSelect.city;
};

/** Record only first-party root grants, never a widget grant derived from one. */
export async function recordDeviceSignIn(tx: UtsDb, row: DeviceSignIn): Promise<void> {
  if (row.parentGrantId !== null) return;
  return recordSignIn(tx, {
    accountId: row.accountId,
    sessionKind: 'device',
    sessionId: row.deviceSessionId,
    deviceKey: row.dpopJkt,
    deviceKind: row.clientClass,
    deviceLabel: row.deviceLabel,
    platform: row.platform,
    amr: row.amr,
    clientIp: row.clientIp,
    asn: row.asn,
    country: row.country,
    city: row.city,
  });
}
