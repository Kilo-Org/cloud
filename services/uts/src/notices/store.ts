import { UTS_NOTICE_DELIVERY_MAX_ROUNDS } from '@kilocode/uts-contracts';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { noticeAttemptOutcome, noticeChannel, noticeKind } from '../db/tables';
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
  | { credential: 'bot_key'; botKeyId: string };

export function credentialCreatedKey(
  credential: 'pat' | 'bot_key',
  credentialId: string
): CredentialCreatedKey {
  return credential === 'pat'
    ? { credential: 'pat', patId: credentialId }
    : { credential: 'bot_key', botKeyId: credentialId };
}

/** The `details` fields that name this credential's notice; the claim matches on these. */
export function credentialNoticeMatch(key: CredentialCreatedKey): Record<string, string> {
  return key.credential === 'pat'
    ? { credential: 'pat', patId: key.patId }
    : { credential: 'bot_key', botKeyId: key.botKeyId };
}

/** The `details` the create statement writes: the notice identity plus its kind-specific fields. */
export function credentialCreatedDetails(
  key: CredentialCreatedKey,
  extra: Readonly<Record<string, string | null>>
): Record<string, string | null> {
  return { ...credentialNoticeMatch(key), ...extra };
}

/**
 * Days a known device or network stays known: a sign-in after this gap is new again, and cleanup
 * deletes the observations older than it.
 */
export const KNOWN_SIGN_IN_CONTEXT_DAYS = 90;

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

/** Runs `work` with the notice store of one identity-store connection. */
export type NoticesAccess = <Result>(
  work: (store: NoticeStore) => Promise<Result>
) => Promise<Result>;

const OUT_OF_BAND = noticeChannel.enumValues.filter(
  (channel): channel is OutOfBandChannel => channel !== 'in_app'
);

/** `pg` returns an enum array as an array literal such as `{email,push}`. */
const ChannelListSchema = z
  .string()
  .regex(/^\{((push|email)(,(push|email))*)?\}$/)
  .transform(literal => (literal === '{}' ? [] : literal.slice(1, -1).split(',')))
  .pipe(z.array(z.enum(OUT_OF_BAND)));

const ClaimedRowSchema = z
  .object({
    notice_id: z.uuid(),
    claim_id: z.uuid(),
    account_id: z.string(),
    kind: z.enum(noticeKind.enumValues),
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

const pending = sql`delivery = 'pending' AND next_attempt_at <= now()
  AND created_at >= now() - interval '24 hours'`;
const expiredClaim = sql`delivery = 'sending' AND claimed_at < now() - interval '5 minutes'`;
const retry = sql`${expiredClaim} AND rounds < ${UTS_NOTICE_DELIVERY_MAX_ROUNDS}
  AND created_at >= now() - interval '24 hours'`;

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
          AND attempt.outcome IN ('sent', 'no_target', 'not_configured', 'permanent_failure')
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
      const match = Object.entries(credentialNoticeMatch(key)).map(
        ([name, value]) => sql`${name}::text, ${value}::text`
      );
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
          WITH given_up AS (
            SELECT id, EXISTS (
              SELECT 1 FROM ${noticeAttempts} AS attempt
              WHERE attempt.notice_id = stale.id AND attempt.outcome = 'sent'
            ) AS sent
            FROM ${notices} AS stale
            WHERE (delivery = 'pending' AND next_attempt_at <= now()
                AND created_at < now() - interval '24 hours')
              OR (${expiredClaim} AND rounds = ${UTS_NOTICE_DELIVERY_MAX_ROUNDS})
              OR (${expiredClaim} AND created_at < now() - interval '24 hours')
            LIMIT 500
            FOR UPDATE SKIP LOCKED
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
      const roundAttempts = attempts.map((attempt, index) => ({
        noticeId,
        position: index + 1,
        channel: attempt.channel,
        outcome: z.enum(noticeAttemptOutcome.enumValues).parse(attempt.outcome),
        attemptedAt: attempt.attemptedAt.toISOString(),
      }));
      return store.transaction<FinishResult>(async tx => {
        const [claim] = await tx
          .select({ round: notices.rounds })
          .from(notices)
          .where(
            and(
              eq(notices.id, noticeId),
              eq(notices.claimId, claimId),
              eq(notices.delivery, 'sending')
            )
          )
          .for('update');
        if (!claim) return { outcome: 'stale_claim' };

        if (roundAttempts.length) {
          await tx
            .insert(noticeAttempts)
            .values(roundAttempts.map(attempt => ({ ...attempt, round: claim.round })));
        }

        const history = await tx
          .select({ channel: noticeAttempts.channel, outcome: noticeAttempts.outcome })
          .from(noticeAttempts)
          .where(eq(noticeAttempts.noticeId, noticeId));
        const unsettled = planned.some(
          channel =>
            !history.some(
              attempt => attempt.channel === channel && attempt.outcome !== 'retryable_failure'
            )
        );
        const sent = history.some(attempt => attempt.outcome === 'sent');
        const delivery =
          unsettled && claim.round < UTS_NOTICE_DELIVERY_MAX_ROUNDS
            ? 'pending'
            : sent
              ? 'delivered'
              : 'failed';

        await tx
          .update(notices)
          .set({
            delivery,
            claimId: null,
            claimedAt: null,
            ...(delivery === 'pending'
              ? {
                  nextAttemptAt:
                    claim.round === 1
                      ? sql`now() + interval '1 minute'`
                      : sql`now() + interval '5 minutes'`,
                }
              : {
                  recipientEmail: null,
                  oldEmail: null,
                  deliveredAt: delivery === 'delivered' ? sql`now()` : null,
                  failedAt: delivery === 'failed' ? sql`now()` : null,
                }),
          })
          .where(eq(notices.id, noticeId));
        return { outcome: 'finished', delivery };
      });
    },

    async maintainNoticeRows(batch) {
      requireBatchSize(batch, 5000);
      return store.transaction(async tx => {
        const devices = await tx.execute(sql`
          DELETE FROM ${knownDevices}
          WHERE (account_id, device_key) IN (
            SELECT account_id, device_key FROM ${knownDevices}
            WHERE last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS}) LIMIT ${batch}
          ) AND last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
        `);
        const networks = await tx.execute(sql`
          DELETE FROM ${knownNetworks}
          WHERE (account_id, network_key) IN (
            SELECT account_id, network_key FROM ${knownNetworks}
            WHERE last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS}) LIMIT ${batch}
          ) AND last_seen_at < now() - make_interval(days => ${KNOWN_SIGN_IN_CONTEXT_DAYS})
        `);
        const finished = sql`delivery IN ('delivered', 'failed')
          AND created_at < now() - interval '400 days'`;
        const oldNotices = await tx.execute(sql`
          DELETE FROM ${notices} WHERE id IN (
            SELECT id FROM ${notices} WHERE ${finished} LIMIT ${batch}
          ) AND ${finished}
        `);
        return [
          { kind: 'known_devices', deleted: devices.rowCount ?? 0 },
          { kind: 'known_networks', deleted: networks.rowCount ?? 0 },
          { kind: 'notices', deleted: oldNotices.rowCount ?? 0 },
        ];
      });
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function noticesAccess(connectionString: string, context: WaitUntil): NoticesAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreNotices(store)));
}
