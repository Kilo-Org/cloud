import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import {
  backchannelLogoutOutbox,
  thirdPartyClients,
  thirdPartyGrantFamilies,
} from '../db/schema';
import type { UtsConfig } from '../env';
import { backchannelLogoutUriOfDocument } from '../third-party/metadata';
import type { LogoutTokenSignerAccess } from '../token/mint';
import {
  type BackchannelLogoutOutcome,
  sendBackchannelLogout,
} from './backchannel-logout-dispatch';

/**
 * Durable OIDC OP Back-Channel Logout 1.0 outbox (section 2.5): every session or grant-family
 * revocation enqueues matching OIDC targets atomically in `uts.backchannel_logout_outbox`.
 * `/logout` triggers an immediate best-effort sweep via `ctx.waitUntil`, and the minute cron
 * (`src/scheduled.ts`) claims due rows with `FOR UPDATE SKIP LOCKED` and retries transient RP
 * errors with exponential backoff up to `BACKCHANNEL_LOGOUT_MAX_ATTEMPTS` within 24 hours.
 */

export const BACKCHANNEL_LOGOUT_MAX_ATTEMPTS = 6;
export const BACKCHANNEL_LOGOUT_CLAIM_LEASE_SECONDS = 120;
export const BACKCHANNEL_LOGOUT_SWEEP_BATCH = 20;
export const BACKCHANNEL_LOGOUT_SWEEP_ROUNDS = 3;
export const BACKCHANNEL_LOGOUT_SWEEP_DEADLINE_MS = 25_000;
export const BACKCHANNEL_LOGOUT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const BACKCHANNEL_LOGOUT_RETENTION_BATCH = 500;
const OUTBOX_CONCURRENCY = 4;

export type ClaimedBackchannelLogout = {
  id: string;
  claimId: string;
  clientId: string;
  subject: string;
  sid: string;
  backchannelLogoutUri: string;
  attempts: number;
  createdAt: Date;
};

export type SettleBackchannelLogoutResult =
  | { status: 'sent' | 'pending' | 'failed' }
  | { status: 'stale_claim' };

export type BackchannelLogoutOutboxStore = {
  claim(limit: number, now: Date): Promise<ClaimedBackchannelLogout[]>;
  settle(
    claimed: ClaimedBackchannelLogout,
    outcome: BackchannelLogoutOutcome,
    now: Date
  ): Promise<SettleBackchannelLogoutResult>;
  prune(batch?: number): Promise<number>;
};

export type BackchannelLogoutOutboxAccess = <Result>(
  work: (store: BackchannelLogoutOutboxStore) => Promise<Result>
) => Promise<Result>;

/**
 * Exponential backoff delay for retryable delivery failures: 60s, 120s, 240s, 480s, 960s, 1920s.
 */
export function backchannelLogoutBackoffSeconds(completedAttempts: number): number {
  const exponent = Math.max(0, Math.min(5, completedAttempts - 1));
  return 60 * 2 ** exponent;
}

/**
 * Classifies an unsuccessful `sendBackchannelLogout` outcome: `refused` (SSRF or invalid claims)
 * and non-retryable 4xx RP responses (`400`, `401`, `403`, `404`, `410`) settle as `failed` at
 * once; `408`, `429`, `5xx`, `network_error`, and signer `unavailable` retry with backoff.
 */
export function isRetryableBackchannelLogoutFailure(outcome: BackchannelLogoutOutcome): boolean {
  if (outcome.status === 'sent' || outcome.status === 'refused') return false;
  if (
    outcome.reason === 'network_error' ||
    outcome.reason === 'unavailable' ||
    outcome.reason === 'http_408' ||
    outcome.reason === 'http_429'
  ) {
    return true;
  }
  const match = /^http_(\d{3})$/.exec(outcome.reason);
  if (match === null) return false;
  const code = Number(match[1]);
  return code >= 500 && code < 600;
}

/**
 * Atomically enqueues durable Back-Channel Logout outbox rows for any OIDC third-party grant
 * families in `familyIds` whose active client publishes a valid `backchannel_logout_uri`.
 * Excludes service-account and non-OIDC families and deduplicates by `(client_id, sid)`.
 */
export async function enqueueBackchannelLogoutsForFamilies(
  tx: UtsDb,
  familyIds: readonly string[]
): Promise<number> {
  if (familyIds.length === 0) return 0;
  const rows = await tx
    .select({
      clientId: thirdPartyGrantFamilies.clientId,
      subject: thirdPartyGrantFamilies.accountId,
      sid: thirdPartyGrantFamilies.id,
      document: thirdPartyClients.document,
    })
    .from(thirdPartyGrantFamilies)
    .innerJoin(
      thirdPartyClients,
      and(
        eq(thirdPartyClients.clientId, thirdPartyGrantFamilies.clientId),
        eq(thirdPartyClients.status, 'active')
      )
    )
    .where(
      and(
        sql`${thirdPartyGrantFamilies.id} = ANY(${sql.param(familyIds)}::uuid[])`,
        isNull(thirdPartyGrantFamilies.serviceAccountId),
        sql`${thirdPartyGrantFamilies.scopes} && ARRAY['uts:openid', 'uts:openid.email']::text[]`,
        sql`${thirdPartyClients.document} ? 'backchannel_logout_uri'`
      )
    );
  const valid = rows
    .map(row => {
      const uri = backchannelLogoutUriOfDocument(row.document);
      return uri === null ? null : { ...row, uri };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (valid.length === 0) return 0;

  // Explicit column list honors the least-privilege column-level INSERT grant on uts_app.
  const clientIds = valid.map(entry => entry.clientId);
  const subjectIds = valid.map(entry => entry.subject);
  const sids = valid.map(entry => entry.sid);
  const uris = valid.map(entry => entry.uri);
  const { rows: inserted } = await tx.execute<{ id: string }>(sql`
    INSERT INTO ${backchannelLogoutOutbox} (client_id, subject_id, sid, logout_uri)
    SELECT c, s, sid, u
    FROM unnest(
      ${sql.param(clientIds)}::text[],
      ${sql.param(subjectIds)}::text[],
      ${sql.param(sids)}::uuid[],
      ${sql.param(uris)}::text[]
    ) AS v(c, s, sid, u)
    ON CONFLICT (client_id, sid) DO NOTHING
    RETURNING id
  `);
  return inserted.length;
}

/**
 * Claims up to `limit` due pending outbox rows using `FOR UPDATE SKIP LOCKED`, reclaiming any
 * stale claim whose lease expired more than `BACKCHANNEL_LOGOUT_CLAIM_LEASE_SECONDS` ago.
 */
export async function claimDueBackchannelLogouts(
  tx: UtsDb,
  limit: number,
  now: Date
): Promise<ClaimedBackchannelLogout[]> {
  const claimId = crypto.randomUUID();
  const nowIso = now.toISOString();
  const leaseCutoffIso = new Date(
    now.getTime() - BACKCHANNEL_LOGOUT_CLAIM_LEASE_SECONDS * 1000
  ).toISOString();
  const { rows } = await tx.execute<{
    id: string;
    client_id: string;
    subject_id: string;
    sid: string;
    logout_uri: string;
    attempts: number;
    created_at: string;
  }>(sql`
    WITH due AS (
      SELECT id
      FROM ${backchannelLogoutOutbox}
      WHERE status = 'pending'
        AND next_attempt_at <= ${nowIso}::timestamptz
        AND (claimed_at IS NULL OR claimed_at < ${leaseCutoffIso}::timestamptz)
      ORDER BY next_attempt_at ASC, created_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${backchannelLogoutOutbox} AS o
    SET claimed_at = ${nowIso}::timestamptz,
        claim_id = ${claimId}::uuid
    FROM due
    WHERE o.id = due.id
    RETURNING o.id, o.client_id, o.subject_id, o.sid, o.logout_uri, o.attempts, o.created_at::text AS created_at
  `);
  return rows.map(row => ({
    id: row.id,
    claimId,
    clientId: row.client_id,
    subject: row.subject_id,
    sid: row.sid,
    backchannelLogoutUri: row.logout_uri,
    attempts: row.attempts,
    createdAt: new Date(row.created_at),
  }));
}

/**
 * Settles one claimed outbox row after a delivery attempt. Refuses stale claims (`claim_id`
 * mismatch) without mutating the row.
 */
export async function settleBackchannelLogout(
  tx: UtsDb,
  claimed: ClaimedBackchannelLogout,
  outcome: BackchannelLogoutOutcome,
  now: Date
): Promise<SettleBackchannelLogoutResult> {
  const nextAttempts = claimed.attempts + 1;
  const nowIso = now.toISOString();
  if (outcome.status === 'sent') {
    const { rows } = await tx.execute<{ status: string }>(sql`
      UPDATE ${backchannelLogoutOutbox}
      SET status = 'sent',
          attempts = ${nextAttempts},
          completed_at = ${nowIso}::timestamptz,
          claimed_at = NULL,
          claim_id = NULL,
          last_error = NULL
      WHERE id = ${claimed.id}::uuid
        AND claim_id = ${claimed.claimId}::uuid
        AND status = 'pending'
      RETURNING status
    `);
    return rows.length === 0 ? { status: 'stale_claim' } : { status: 'sent' };
  }

  const errorText = outcome.reason.slice(0, 128);
  const expired = now.getTime() - claimed.createdAt.getTime() >= BACKCHANNEL_LOGOUT_MAX_AGE_MS;
  const retryable =
    !expired &&
    nextAttempts < BACKCHANNEL_LOGOUT_MAX_ATTEMPTS &&
    isRetryableBackchannelLogoutFailure(outcome);

  if (retryable) {
    const nextAttemptIso = new Date(
      now.getTime() + backchannelLogoutBackoffSeconds(nextAttempts) * 1000
    ).toISOString();
    const { rows } = await tx.execute<{ status: string }>(sql`
      UPDATE ${backchannelLogoutOutbox}
      SET attempts = ${nextAttempts},
          next_attempt_at = ${nextAttemptIso}::timestamptz,
          claimed_at = NULL,
          claim_id = NULL,
          last_error = ${errorText}
      WHERE id = ${claimed.id}::uuid
        AND claim_id = ${claimed.claimId}::uuid
        AND status = 'pending'
      RETURNING status
    `);
    return rows.length === 0 ? { status: 'stale_claim' } : { status: 'pending' };
  }

  const { rows } = await tx.execute<{ status: string }>(sql`
    UPDATE ${backchannelLogoutOutbox}
    SET status = 'failed',
        attempts = ${nextAttempts},
        completed_at = ${nowIso}::timestamptz,
        claimed_at = NULL,
        claim_id = NULL,
        last_error = ${errorText}
    WHERE id = ${claimed.id}::uuid
      AND claim_id = ${claimed.claimId}::uuid
      AND status = 'pending'
    RETURNING status
  `);
  return rows.length === 0 ? { status: 'stale_claim' } : { status: 'failed' };
}

/** Deletes completed outbox rows older than 7 days (and abandoned pending rows older than 24h). */
export async function pruneBackchannelLogoutOutbox(
  tx: UtsDb,
  batch = BACKCHANNEL_LOGOUT_RETENTION_BATCH
): Promise<number> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    WITH stale AS (
      SELECT id
      FROM ${backchannelLogoutOutbox}
      WHERE (status IN ('sent', 'failed') AND created_at < now() - interval '7 days')
         OR (status = 'pending' AND created_at < now() - interval '24 hours')
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${backchannelLogoutOutbox} AS o
    USING stale
    WHERE o.id = stale.id
    RETURNING o.id
  `);
  return rows.length;
}

export function identityStoreBackchannelLogoutOutbox(
  store: IdentityStore
): BackchannelLogoutOutboxStore {
  return {
    claim: (limit, now) => store.transaction(tx => claimDueBackchannelLogouts(tx, limit, now)),
    settle: (claimed, outcome, now) =>
      store.transaction(tx => settleBackchannelLogout(tx, claimed, outcome, now)),
    prune: batch => store.transaction(tx => pruneBackchannelLogoutOutbox(tx, batch)),
  };
}

export function backchannelLogoutOutboxAccess(
  connectionString: string,
  context: WaitUntil
): BackchannelLogoutOutboxAccess {
  return work =>
    withIdentityStore(connectionString, context, store =>
      work(identityStoreBackchannelLogoutOutbox(store))
    );
}

export type SweepBackchannelLogoutsDeps = {
  outbox: BackchannelLogoutOutboxAccess;
  config: UtsConfig;
  signLogoutToken: LogoutTokenSignerAccess;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  maxRounds?: number;
  batchSize?: number;
  deadlineMs?: number;
  prune?: boolean;
};

export type SweepBackchannelLogoutsSummary = {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  pruned: number;
};

/**
 * Claims due outbox rows, delivers Logout Tokens outside any DB transaction (bounded concurrency),
 * settles each attempt, and optionally prunes aged completed rows.
 */
export async function sweepBackchannelLogouts(
  deps: SweepBackchannelLogoutsDeps
): Promise<SweepBackchannelLogoutsSummary> {
  const nowFn = deps.now ?? (() => new Date());
  const maxRounds = deps.maxRounds ?? BACKCHANNEL_LOGOUT_SWEEP_ROUNDS;
  const batchSize = deps.batchSize ?? BACKCHANNEL_LOGOUT_SWEEP_BATCH;
  const deadlineMs = deps.deadlineMs ?? BACKCHANNEL_LOGOUT_SWEEP_DEADLINE_MS;
  const startedAt = nowFn().getTime();
  const summary: SweepBackchannelLogoutsSummary = {
    claimed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    pruned: 0,
  };

  for (let round = 0; round < maxRounds; round += 1) {
    if (round > 0 && nowFn().getTime() - startedAt >= deadlineMs) break;
    const claimed = await deps.outbox(store => store.claim(batchSize, nowFn()));
    if (claimed.length === 0) break;
    summary.claimed += claimed.length;

    // Deliver with bounded concurrency outside any database connection.
    const results: Array<{ row: ClaimedBackchannelLogout; outcome: BackchannelLogoutOutcome }> = [];
    for (let i = 0; i < claimed.length; i += OUTBOX_CONCURRENCY) {
      const slice = claimed.slice(i, i + OUTBOX_CONCURRENCY);
      const settled = await Promise.all(
        slice.map(async row => ({
          row,
          outcome: await sendBackchannelLogout(
            {
              clientId: row.clientId,
              subject: row.subject,
              sid: row.sid,
              backchannelLogoutUri: row.backchannelLogoutUri,
            },
            {
              config: deps.config,
              signLogoutToken: deps.signLogoutToken,
              ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
              nowSeconds: () => Math.floor(nowFn().getTime() / 1000),
            }
          ),
        }))
      );
      results.push(...settled);
    }

    await deps.outbox(async store => {
      for (const { row, outcome } of results) {
        const result = await store.settle(row, outcome, nowFn());
        if (result.status === 'sent') summary.sent += 1;
        else if (result.status === 'pending') summary.retried += 1;
        else if (result.status === 'failed') summary.failed += 1;
        console.log(
          JSON.stringify({
            event: 'uts.op_backchannel_logout.outbox',
            outcome: outcome.status,
            settled: result.status,
            attempt: row.attempts + 1,
            ...(outcome.status === 'sent'
              ? { httpStatus: outcome.httpStatus }
              : { reason: outcome.reason }),
          })
        );
      }
    });

    if (claimed.length < batchSize) break;
  }

  if (deps.prune === true) {
    summary.pruned = await deps.outbox(store => store.prune());
  }
  return summary;
}
