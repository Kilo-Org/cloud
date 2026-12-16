import { eq, sql, type SQL } from 'drizzle-orm';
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
  const {
    rows: [baseline],
  } = await tx.execute<{ known: boolean; network_key: string | null }>(sql`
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
  `);

  let deviceNew = true;
  if (deviceKey !== null) {
    const {
      rows: [seen],
    } = await tx.execute<{ fresh: boolean }>(sql`
      INSERT INTO ${knownDevices} AS known (account_id, device_key, first_seen_at, last_seen_at)
      VALUES (${accountId}, ${deviceKey}, now(), now())
      ON CONFLICT (account_id, device_key) DO UPDATE SET
        last_seen_at = now(),
        first_seen_at = CASE WHEN known.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
          THEN now() ELSE known.first_seen_at END
      RETURNING first_seen_at = now() AS fresh
    `);
    deviceNew = seen.fresh;
  }
  let networkNew = false;
  if (baseline.network_key !== null) {
    const {
      rows: [seen],
    } = await tx.execute<{ fresh: boolean }>(sql`
      INSERT INTO ${knownNetworks} AS known (account_id, network_key, first_seen_at, last_seen_at)
      VALUES (${accountId}, ${baseline.network_key}, now(), now())
      ON CONFLICT (account_id, network_key) DO UPDATE SET
        last_seen_at = now(),
        first_seen_at = CASE WHEN known.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
          THEN now() ELSE known.first_seen_at END
      RETURNING first_seen_at = now() AS fresh
    `);
    networkNew = seen.fresh;
  }

  let noticeId = null;
  if (baseline.known && deviceNew && networkNew) {
    const details = JSON.stringify({
      sessionKind: input.sessionKind,
      deviceKind: input.deviceKind,
      country: input.country ?? undefined,
      city: input.city ?? undefined,
      methods: input.amr,
    });
    const {
      rows: [notice],
    } = await tx.execute<{ id: string }>(sql`
      INSERT INTO ${notices} (account_id, kind, details)
      VALUES (${accountId}, 'new_device_network', ${details}::jsonb) RETURNING id
    `);
    noticeId = notice.id;
  }

  await tx.execute(sql`
    INSERT INTO ${signIns} (
      account_id, session_kind, browser_session_id, device_session_id, amr,
      device_label, platform, client_ip, asn, country, city, new_device, new_network, notice_id
    ) VALUES (
      ${accountId}, ${input.sessionKind},
      ${input.sessionKind === 'browser' ? sessionId : null},
      ${input.sessionKind === 'device' ? sessionId : null},
      ${sql.param(input.amr, signIns.amr)}, ${input.deviceLabel}, ${input.platform},
      ${clientIp}, ${asn}, ${input.country}, ${input.city}, ${deviceNew}, ${networkNew}, ${noticeId}
    )
  `);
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
>;

/** Record only first-party root grants, never a widget grant derived from one. */
export async function recordDeviceSignIn(tx: UtsDb, row: DeviceSignIn): Promise<void> {
  if (row.parentGrantId !== null) return;
  const [session] = await tx
    .select({
      amr: deviceSessions.amr,
      deviceKind: deviceSessions.clientClass,
      deviceLabel: deviceSessions.deviceLabel,
      platform: deviceSessions.platform,
      clientIp: deviceSessions.clientIp,
      asn: deviceSessions.asn,
      country: deviceSessions.country,
      city: deviceSessions.city,
    })
    .from(deviceSessions)
    .where(eq(deviceSessions.id, row.deviceSessionId));
  return recordSignIn(tx, {
    ...session,
    accountId: row.accountId,
    sessionKind: 'device',
    sessionId: row.deviceSessionId,
    deviceKey: row.dpopJkt,
  });
}
