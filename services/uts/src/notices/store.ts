import {
  UTS_NOTICE_ATTEMPT_OUTCOMES,
  UTS_NOTICE_DELIVERY_MAX_ROUNDS,
  UTS_NOTICE_DELIVERY_STATES,
  UTS_NOTICE_KINDS,
  UTS_NOTICE_OUT_OF_BAND_CHANNELS,
  UTS_NOTICE_SENT_ATTEMPT_OUTCOME,
  UTS_NOTICE_TERMINAL_ATTEMPT_OUTCOMES,
} from '@kilocode/uts-contracts';
import { sql, type SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import {
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, knownDevices, knownNetworks, noticeAttempts, notices } from '../db/schema';
import type { NoticeKind, OutOfBandChannel } from './kinds';
import type { ChannelOutcome } from './transports';

/** A notice claimed for one delivery round. */
export type ClaimedNotice = {
  noticeId: string;
  claimId: string;
  accountId: string;
  kind: NoticeKind;
  details: Record<string, unknown>;
  createdAt: Date;
  round: number;
  /** The account's primary email when the notice was written. */
  recipientEmail: string;
  /** The account's primary email when the notice was claimed; also emailed when it differs. */
  primaryEmail: string;
  /** The address an email change replaced; set only for `primary_email_changed`. */
  oldEmail: string | null;
  /** Channels an earlier round settled (sent, no target, not configured, refused). */
  settledChannels: OutOfBandChannel[];
};

export type NoticeAttempt = {
  channel: OutOfBandChannel;
  outcome: ChannelOutcome;
  attemptedAt: Date;
};

export type FinishInput = {
  noticeId: string;
  claimId: string;
  planned: readonly OutOfBandChannel[];
  /** This round's attempts, in the order tried. */
  attempts: readonly NoticeAttempt[];
};

/** `stale_claim`: the claim was not the notice's current one; nothing changed. */
export type FinishResult =
  | { outcome: 'finished'; delivery: 'pending' | 'delivered' | 'failed' }
  | { outcome: 'stale_claim' };

/**
 * The identity of one created credential's notice (design 5.13): the JSON `credential` field and
 * the kind-specific identifier field the create statement writes into the notice `details`.
 */
export type CredentialCreatedKey =
  | { credential: 'pat'; patId: string }
  | { credential: 'bot_key'; botKeyId: string }
  | { credential: 'oidc_policy'; policyId: string };

export function credentialCreatedKey(
  credential: 'pat' | 'bot_key' | 'oidc_policy',
  credentialId: string
): CredentialCreatedKey {
  if (credential === 'pat') return { credential: 'pat', patId: credentialId };
  if (credential === 'bot_key') return { credential: 'bot_key', botKeyId: credentialId };
  return { credential: 'oidc_policy', policyId: credentialId };
}

/**
 * Days a known device or network stays known: a sign-in after this gap is new again, and cleanup
 * deletes the observations older than it.
 */
export const KNOWN_SIGN_IN_CONTEXT_DAYS = 90;

function sqlTable(table: Parameters<typeof getTableConfig>[0]): string {
  const { name, schema } = getTableConfig(table);
  const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
  return schema === undefined ? quote(name) : `${quote(schema)}.${quote(name)}`;
}

// `batch` is validated as an integer before use; inlining it keeps the single statement a
// prebuilt raw SQL chunk, avoiding per-call SQL template assembly on the cron path.
const RETENTION_SQL = `
  WITH stale_devices AS (
    SELECT device.account_id, device.device_key
    FROM ${sqlTable(knownDevices)} AS device
    WHERE device.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
    LIMIT __BATCH__
    FOR UPDATE SKIP LOCKED
  ), deleted_devices AS (
    DELETE FROM ${sqlTable(knownDevices)} AS device
    USING stale_devices
    WHERE device.account_id = stale_devices.account_id
      AND device.device_key = stale_devices.device_key
      AND device.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
    RETURNING 1
  ), stale_networks AS (
    SELECT network.account_id, network.network_key
    FROM ${sqlTable(knownNetworks)} AS network
    WHERE network.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
    LIMIT __BATCH__
    FOR UPDATE SKIP LOCKED
  ), deleted_networks AS (
    DELETE FROM ${sqlTable(knownNetworks)} AS network
    USING stale_networks
    WHERE network.account_id = stale_networks.account_id
      AND network.network_key = stale_networks.network_key
      AND network.last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
    RETURNING 1
  ), stale_notices AS (
    SELECT notice.id
    FROM ${sqlTable(notices)} AS notice
    WHERE notice.delivery IN ('delivered', 'failed')
      AND notice.created_at < now() - interval '400 days'
    LIMIT __BATCH__
    FOR UPDATE SKIP LOCKED
  ), deleted_notices AS (
    DELETE FROM ${sqlTable(notices)} AS notice
    USING stale_notices
    WHERE notice.id = stale_notices.id
      AND notice.delivery IN ('delivered', 'failed')
      AND notice.created_at < now() - interval '400 days'
    RETURNING 1
  )
  SELECT
    (SELECT count(*)::int FROM deleted_devices) AS known_devices,
    (SELECT count(*)::int FROM deleted_networks) AS known_networks,
    (SELECT count(*)::int FROM deleted_notices) AS notices
`;

export type NoticeStore = {
  claimNotice(noticeId: string): Promise<ClaimedNotice | null>;
  claimCredentialNotice(
    accountId: string,
    key: CredentialCreatedKey
  ): Promise<ClaimedNotice | null>;
  claimDueNotices(limit: number): Promise<ClaimedNotice[]>;
  finishNotice(input: FinishInput): Promise<FinishResult>;
  /** One retention step; answers how many rows of each kind it deleted. */
  maintainNoticeRows(batch: number): Promise<{ kind: string; deleted: number }[]>;
};

export type NoticesAccessOptions = {
  connectionTimeoutMillis?: number;
  connectDeadlineMillis?: number;
  operationDeadlineMillis?: number;
};

/** Runs `work` with the notice store of one identity-store connection. */
export type NoticesAccess = <Result>(
  work: (store: NoticeStore) => Promise<Result>,
  options?: NoticesAccessOptions
) => Promise<Result>;

const OUT_OF_BAND_CHANNEL_PATTERN = UTS_NOTICE_OUT_OF_BAND_CHANNELS.join('|');

/** `pg` returns an enum array as an array literal such as `{email,push}`. */
const ChannelListSchema = z
  .string()
  .regex(
    new RegExp(
      `^\\{((?:${OUT_OF_BAND_CHANNEL_PATTERN})(?:,(?:${OUT_OF_BAND_CHANNEL_PATTERN}))*)?\\}$`
    )
  )
  .transform(literal => (literal === '{}' ? [] : literal.slice(1, -1).split(',')))
  .pipe(z.array(z.enum(UTS_NOTICE_OUT_OF_BAND_CHANNELS)));

type RetentionRow = {
  known_devices?: unknown;
  known_networks?: unknown;
  notices?: unknown;
};

function parseRetentionCounts(row: RetentionRow | undefined) {
  const read = (key: keyof RetentionRow): number => {
    const count = row?.[key];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new Error(`retention delete returned an invalid ${key} count`);
    }
    return count;
  };
  return {
    known_devices: read('known_devices'),
    known_networks: read('known_networks'),
    notices: read('notices'),
  };
}

const ClaimedRowSchema = z
  .object({
    notice_id: z.uuid(),
    claim_id: z.uuid(),
    account_id: z.string(),
    kind: z.enum(UTS_NOTICE_KINDS),
    details: z.record(z.string(), z.unknown()),
    created_at: z
      .string()
      .transform(value => new Date(value))
      .pipe(z.date()),
    round: z.number().int().min(1).max(UTS_NOTICE_DELIVERY_MAX_ROUNDS),
    recipient_email: z.string(),
    primary_email: z.string(),
    old_email: z.string().nullable(),
    settled_channels: ChannelListSchema,
  })
  .transform((row): ClaimedNotice => ({
    noticeId: row.notice_id,
    claimId: row.claim_id,
    accountId: row.account_id,
    kind: row.kind,
    details: row.details,
    createdAt: row.created_at,
    round: row.round,
    recipientEmail: row.recipient_email,
    primaryEmail: row.primary_email,
    oldEmail: row.old_email,
    settledChannels: row.settled_channels,
  }));

const FinishRowSchema = z
  .object({
    outcome: z.enum(['finished', 'stale_claim']),
    delivery: z.enum(UTS_NOTICE_DELIVERY_STATES).nullable(),
  })
  .transform((row): FinishResult => {
    if (row.outcome === 'stale_claim') return { outcome: 'stale_claim' };
    if (row.delivery === null || row.delivery === 'sending') {
      throw new Error('finished notice without a final delivery');
    }
    return { outcome: 'finished', delivery: row.delivery };
  });

const pending = sql`delivery = 'pending' AND next_attempt_at <= now()
  AND created_at >= now() - interval '24 hours'`;
const expiredClaim = sql`delivery = 'sending' AND claimed_at < now() - interval '5 minutes'`;
const retry = sql`${expiredClaim} AND rounds < ${UTS_NOTICE_DELIVERY_MAX_ROUNDS}
  AND created_at >= now() - interval '24 hours'`;
const terminalOutcomes = sql.join(
  UTS_NOTICE_TERMINAL_ATTEMPT_OUTCOMES.map(outcome => sql.raw(`'${outcome}'`)),
  sql`, `
);
const sentOutcome = sql.raw(`'${UTS_NOTICE_SENT_ATTEMPT_OUTCOME}'`);

function requireBatchSize(size: number, maximum: number) {
  if (!Number.isInteger(size) || size < 1 || size > maximum) {
    throw new IdentityStoreError('permanent', {
      sqlState: '22023',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  }
}

async function claim(tx: UtsDb, ids: SQL) {
  // Keep the candidate limit ahead of SKIP LOCKED, as in the original claim. An
  // overlapping runner may return a short batch, without waiting on the other claim.
  const { rows } = await tx.execute(sql`
    WITH due AS (
      SELECT id FROM ${notices}
      WHERE id IN (${ids}) AND ((${pending}) OR (${retry}))
      FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE ${notices} AS notice
      SET delivery = 'sending', claim_id = gen_random_uuid(), claimed_at = now(),
        rounds = notice.rounds + 1
      FROM due
      WHERE notice.id = due.id
      RETURNING notice.id, notice.claim_id, notice.account_id, notice.kind, notice.details,
        notice.created_at, notice.rounds, notice.recipient_email, notice.old_email
    )
    SELECT claimed.id AS notice_id, claimed.claim_id, claimed.account_id::text, claimed.kind,
      claimed.details, claimed.created_at, claimed.rounds AS round, claimed.recipient_email::text,
      account.primary_email::text, claimed.old_email::text,
      ARRAY(
        SELECT DISTINCT attempt.channel FROM ${noticeAttempts} AS attempt
        WHERE attempt.notice_id = claimed.id
          AND attempt.outcome IN (${terminalOutcomes})
        ORDER BY attempt.channel
      ) AS settled_channels
    FROM claimed
    JOIN ${accounts} AS account ON account.id = claimed.account_id
  `);
  return rows.map(row => ClaimedRowSchema.parse(row));
}

export function identityStoreNotices(store: IdentityStore): NoticeStore {
  async function claimOne(ids: SQL) {
    const rows = await store.transaction(tx => claim(tx, ids));
    if (rows.length > 1) throw new Error('Expected at most one row');
    return rows[0] ?? null;
  }

  return {
    claimNotice(noticeId) {
      return claimOne(sql`SELECT ${noticeId}::uuid`);
    },

    claimCredentialNotice(accountId, key) {
      const match = Object.entries(key).map(([name, value]) => sql`${name}::text, ${value}::text`);
      return claimOne(sql`
        SELECT id FROM ${notices}
        WHERE account_id = ${accountId} AND created_at > now() - interval '1 hour'
          AND delivery = 'pending' AND kind = 'credential_created'
          AND details @> jsonb_build_object(${sql.join(match, sql`, `)})
      `);
    },

    async claimDueNotices(limit) {
      requireBatchSize(limit, 100);
      return store.transaction(async tx => {
        await tx.execute(sql`
          WITH stale_ids AS (
            SELECT id FROM (
              (SELECT id, created_at AS ordered_at FROM ${notices}
               WHERE delivery = 'pending' AND created_at < now() - interval '24 hours'
                 AND next_attempt_at <= now()
               ORDER BY created_at LIMIT 500)
              UNION ALL
              (SELECT id, claimed_at AS ordered_at FROM ${notices}
               WHERE (${expiredClaim} AND rounds = ${UTS_NOTICE_DELIVERY_MAX_ROUNDS})
                 OR (${expiredClaim} AND created_at < now() - interval '24 hours')
               ORDER BY claimed_at LIMIT 500)
            ) AS stale_candidates
            ORDER BY ordered_at LIMIT 500
          ), given_up AS (
            SELECT stale.id, EXISTS (
              SELECT 1 FROM ${noticeAttempts} AS attempt
              WHERE attempt.notice_id = stale.id AND attempt.outcome = ${sentOutcome}
            ) AS sent
            FROM ${notices} AS stale
            JOIN stale_ids ON stale_ids.id = stale.id
            WHERE (delivery = 'pending' AND next_attempt_at <= now()
                AND created_at < now() - interval '24 hours')
              OR (${expiredClaim} AND rounds = ${UTS_NOTICE_DELIVERY_MAX_ROUNDS})
              OR (${expiredClaim} AND created_at < now() - interval '24 hours')
            FOR UPDATE OF stale SKIP LOCKED
          )
          UPDATE ${notices} AS notice
          SET delivery = CASE WHEN given_up.sent THEN 'delivered' ELSE 'failed' END::uts.notice_delivery,
            delivered_at = CASE WHEN given_up.sent THEN now() END,
            failed_at = CASE WHEN given_up.sent THEN NULL ELSE now() END,
            claim_id = NULL, claimed_at = NULL, recipient_email = NULL, old_email = NULL
          FROM given_up
          WHERE notice.id = given_up.id
        `);
        return claim(
          tx,
          sql`
          SELECT due.id FROM (
            (SELECT id, next_attempt_at AS due_at FROM ${notices}
             WHERE ${pending} ORDER BY next_attempt_at LIMIT ${limit})
            UNION ALL
            (SELECT id, claimed_at FROM ${notices}
             WHERE ${retry} ORDER BY claimed_at LIMIT ${limit})
          ) AS due
          ORDER BY due.due_at LIMIT ${limit}
        `
        );
      });
    },

    async finishNotice({ noticeId, claimId, planned, attempts }) {
      const channels = attempts.map(attempt => attempt.channel);
      const outcomes = attempts.map(attempt =>
        z.enum(UTS_NOTICE_ATTEMPT_OUTCOMES).parse(attempt.outcome)
      );
      const attemptedAts = attempts.map(attempt => attempt.attemptedAt.toISOString());
      return store.transaction<FinishResult>(async tx => {
        const { rows } = await tx.execute(sql`
          WITH claimed AS (
            SELECT id, rounds
            FROM ${notices}
            WHERE id = ${noticeId}::uuid
              AND claim_id = ${claimId}::uuid
              AND delivery = 'sending'
            FOR UPDATE
          ), inserted AS (
            INSERT INTO ${noticeAttempts} (notice_id, round, position, channel, outcome, attempted_at)
            SELECT claimed.id, claimed.rounds, a.ordinal::smallint, a.channel, a.outcome,
              a.attempted_at
            FROM claimed
            CROSS JOIN LATERAL unnest(
              ${sql.param(channels)}::uts.notice_channel[],
              ${sql.param(outcomes)}::uts.notice_attempt_outcome[],
              ${sql.param(attemptedAts)}::timestamptz[]
            ) WITH ORDINALITY AS a(channel, outcome, attempted_at, ordinal)
            RETURNING notice_id, round, position, channel, outcome
          ), history AS (
            SELECT attempt.channel, attempt.outcome
            FROM ${noticeAttempts} AS attempt
            WHERE attempt.notice_id IN (SELECT id FROM claimed)
            UNION ALL
            SELECT inserted.channel, inserted.outcome FROM inserted
          ), decided AS (
            SELECT claimed.id, claimed.rounds,
              (
                EXISTS (
                  SELECT 1
                  FROM unnest(${sql.param(planned)}::uts.notice_channel[]) AS p(channel)
                  WHERE NOT EXISTS (
                    SELECT 1 FROM history AS h
                    WHERE h.channel = p.channel AND h.outcome IN (${terminalOutcomes})
                  )
                )
                AND claimed.rounds < ${UTS_NOTICE_DELIVERY_MAX_ROUNDS}
              ) AS unsettled,
              EXISTS (SELECT 1 FROM history AS h WHERE h.outcome = ${sentOutcome}) AS sent
            FROM claimed
          ), resolution AS (
            SELECT id, rounds,
              CASE
                WHEN unsettled THEN 'pending'
                WHEN sent THEN 'delivered'
                ELSE 'failed'
              END::uts.notice_delivery AS delivery
            FROM decided
          ), updated AS (
            UPDATE ${notices} AS notice
            SET delivery = resolution.delivery,
              claim_id = NULL,
              claimed_at = NULL,
              next_attempt_at = CASE
                WHEN resolution.delivery = 'pending' THEN now() + CASE resolution.rounds
                  WHEN 1 THEN interval '1 minute'
                  ELSE interval '5 minutes'
                END
                ELSE notice.next_attempt_at
              END,
              recipient_email = CASE
                WHEN resolution.delivery = 'pending' THEN notice.recipient_email
                ELSE NULL
              END,
              old_email = CASE
                WHEN resolution.delivery = 'pending' THEN notice.old_email
                ELSE NULL
              END,
              delivered_at = CASE
                WHEN resolution.delivery = 'delivered' THEN now()
                ELSE NULL
              END,
              failed_at = CASE
                WHEN resolution.delivery = 'failed' THEN now()
                ELSE NULL
              END
            FROM resolution
            WHERE notice.id = resolution.id
            RETURNING notice.delivery
          )
          SELECT
            CASE WHEN updated.delivery IS NULL THEN 'stale_claim' ELSE 'finished' END AS outcome,
            updated.delivery::text AS delivery
          FROM (SELECT 1) AS one
          LEFT JOIN updated ON true
        `);
        return FinishRowSchema.parse(rows[0]);
      });
    },

    async maintainNoticeRows(batch) {
      requireBatchSize(batch, 5000);
      const statement = sql.raw(RETENTION_SQL.replaceAll('__BATCH__', String(batch)));
      return store.transaction(async tx => {
        const { rows } = await tx.execute(statement);
        const counts = parseRetentionCounts(rows[0]);
        return [
          { kind: 'known_devices', deleted: counts.known_devices },
          { kind: 'known_networks', deleted: counts.known_networks },
          { kind: 'notices', deleted: counts.notices },
        ];
      });
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function noticesAccess(connectionString: string, context: WaitUntil): NoticesAccess {
  return (work, options) => {
    const run = (store: IdentityStore) => work(identityStoreNotices(store));
    return options === undefined
      ? withIdentityStore(connectionString, context, run)
      : withIdentityStore(connectionString, context, run, options);
  };
}
