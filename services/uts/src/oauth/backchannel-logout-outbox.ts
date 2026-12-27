import { UTS_OPENID_EMAIL_SCOPE, UTS_OPENID_SCOPE } from '@kilocode/uts-contracts';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { type IdentityStore, type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { backchannelLogoutOutbox, thirdPartyClients, thirdPartyGrantFamilies } from '../db/schema';
import type { UtsConfig } from '../env';
import type { ClientIdTokenAlg } from '../keys/ed25519';
import {
  asksUnservedIdTokenAlg,
  backchannelLogoutUriOfDocument,
  signedResponseAlgOfDocument,
} from '../third-party/metadata';
import type { LogoutTokenSignerAccess } from '../token/mint';
import {
  type BackchannelLogoutOutcome,
  type BackchannelLogoutTarget,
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
export const BACKCHANNEL_LOGOUT_MAX_AGE_HOURS = 24;
export const BACKCHANNEL_LOGOUT_RETENTION_DAYS = 7;
export const BACKCHANNEL_LOGOUT_MAX_AGE_MS = BACKCHANNEL_LOGOUT_MAX_AGE_HOURS * 60 * 60 * 1000;
export const BACKCHANNEL_LOGOUT_RETENTION_BATCH = 500;
const OUTBOX_CONCURRENCY = 4;

export type ClaimBackchannelLogoutsOptions = {
  /** Scope the claim to these specific `sid` values (used by the immediate `/logout` kick). */
  sids?: readonly string[];
  /** Optional hard cap on rows claimed per receiver host in one claim round. */
  perHostLimit?: number;
};

export type ClaimedBackchannelLogout = {
  id: string;
  claimId: string;
  clientId: string;
  subject: string;
  sid: string;
  backchannelLogoutUri: string;
  attempts: number;
  createdAt: Date;
  /** False when the client was blocked or deleted after enqueue. */
  clientActive?: boolean;
  /** Current validated `backchannel_logout_uri` from the client's cached document, if active. */
  currentLogoutUri?: string | null;
  /** The algorithm the client's cached document asks for now. */
  signedResponseAlg?: ClientIdTokenAlg;
  /** The client's cached document asks for an algorithm UTS does not serve. */
  idTokenAlgUnserved?: boolean;
};

export type SettleBackchannelLogoutResult =
  | { status: 'sent' | 'pending' | 'failed' }
  | { status: 'stale_claim' };

export type BackchannelLogoutOutboxStore = {
  claim(
    limit: number,
    now: Date,
    options?: ClaimBackchannelLogoutsOptions
  ): Promise<ClaimedBackchannelLogout[]>;
  settle(
    claimed: ClaimedBackchannelLogout,
    outcome: BackchannelLogoutOutcome,
    now: Date,
    environment?: string
  ): Promise<SettleBackchannelLogoutResult>;
  release?(rows: readonly ClaimedBackchannelLogout[]): Promise<void>;
  prune(batch?: number): Promise<number>;
};

export type BackchannelLogoutOutboxAccess = <Result>(
  work: (store: BackchannelLogoutOutboxStore) => Promise<Result>
) => Promise<Result>;

/**
 * Exponential backoff delay after retryable delivery failures (completed attempts 1..5 before
 * the 6th and final attempt): 60s, 120s, 240s, 480s, 960s (1m to 16m).
 */
export function backchannelLogoutBackoffSeconds(completedAttempts: number): number {
  const exponent = Math.max(0, Math.min(4, completedAttempts - 1));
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
        sql`${thirdPartyGrantFamilies.scopes} && ARRAY[${UTS_OPENID_SCOPE}, ${UTS_OPENID_EMAIL_SCOPE}]::text[]`,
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

type ClaimedRowSql = {
  id: string;
  client_id: string;
  subject_id: string;
  sid: string;
  logout_uri: string;
  attempts: number;
  created_at: string;
  client_status: string | null;
  client_document: unknown;
};

/**
 * Claims up to `limit` due pending outbox rows within the 24-hour max age using
 * `FOR UPDATE SKIP LOCKED`, reclaiming stale claims older than
 * `BACKCHANNEL_LOGOUT_CLAIM_LEASE_SECONDS`.
 *
 * - When `options.sids` is provided (immediate `/logout` kick), claims only rows for those `sid`s.
 * - Otherwise (global cron sweep), claims first attempts ahead of retries and orders each group
 *   round-robin across the host of `logout_uri`, so a slow receiver cannot starve new logouts by
 *   publishing many `client_id`s (with an optional hard `perHostLimit` per claim round).
 * - Joins `uts.third_party_clients` to re-check current client status and `backchannel_logout_uri`.
 */
export async function claimDueBackchannelLogouts(
  tx: UtsDb,
  limit: number,
  now: Date,
  options?: ClaimBackchannelLogoutsOptions
): Promise<ClaimedBackchannelLogout[]> {
  const sids = options?.sids;
  if (sids !== undefined && sids.length === 0) return [];
  const claimId = crypto.randomUUID();
  const nowIso = now.toISOString();
  const leaseCutoffIso = new Date(
    now.getTime() - BACKCHANNEL_LOGOUT_CLAIM_LEASE_SECONDS * 1000
  ).toISOString();
  const maxAgeCutoffIso = new Date(now.getTime() - BACKCHANNEL_LOGOUT_MAX_AGE_MS).toISOString();
  const perHostLimit =
    options?.perHostLimit !== undefined ? Math.max(1, options.perHostLimit) : undefined;
  const { rows } =
    sids !== undefined
      ? await tx.execute<ClaimedRowSql>(sql`
          WITH due AS (
            SELECT id, client_id
            FROM ${backchannelLogoutOutbox}
            WHERE status = 'pending'
              AND sid = ANY(${sql.param(sids)}::uuid[])
              AND created_at > ${maxAgeCutoffIso}::timestamptz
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
          LEFT JOIN ${thirdPartyClients} AS c ON c.client_id = due.client_id
          WHERE o.id = due.id
          RETURNING
            o.id,
            o.client_id,
            o.subject_id,
            o.sid,
            o.logout_uri,
            o.attempts,
            o.created_at::text AS created_at,
            c.status AS client_status,
            c.document AS client_document
        `)
      : await tx.execute<ClaimedRowSql>(sql`
          WITH ranked AS (
            SELECT
              id,
              attempts > 0 AS retried,
              next_attempt_at,
              created_at,
              row_number() OVER (
                PARTITION BY lower(substring(logout_uri from '^https://([^/:?#]+)'))
                ORDER BY attempts > 0 ASC, next_attempt_at ASC, created_at ASC
              ) AS host_rank
            FROM ${backchannelLogoutOutbox}
            WHERE status = 'pending'
              AND created_at > ${maxAgeCutoffIso}::timestamptz
              AND next_attempt_at <= ${nowIso}::timestamptz
              AND (claimed_at IS NULL OR claimed_at < ${leaseCutoffIso}::timestamptz)
          ),
          due AS (
            SELECT o.id, o.client_id
            FROM ${backchannelLogoutOutbox} AS o
            INNER JOIN ranked ON ranked.id = o.id
            WHERE o.status = 'pending'
              AND o.created_at > ${maxAgeCutoffIso}::timestamptz
              AND o.next_attempt_at <= ${nowIso}::timestamptz
              AND (o.claimed_at IS NULL OR o.claimed_at < ${leaseCutoffIso}::timestamptz)
              ${perHostLimit !== undefined ? sql`AND ranked.host_rank <= ${perHostLimit}` : sql``}
            ORDER BY ranked.retried ASC, ranked.host_rank ASC, ranked.next_attempt_at ASC,
              ranked.created_at ASC
            LIMIT ${limit}
            FOR UPDATE OF o SKIP LOCKED
          )
          UPDATE ${backchannelLogoutOutbox} AS o
          SET claimed_at = ${nowIso}::timestamptz,
              claim_id = ${claimId}::uuid
          FROM due
          LEFT JOIN ${thirdPartyClients} AS c ON c.client_id = due.client_id
          WHERE o.id = due.id
          RETURNING
            o.id,
            o.client_id,
            o.subject_id,
            o.sid,
            o.logout_uri,
            o.attempts,
            o.created_at::text AS created_at,
            c.status AS client_status,
            c.document AS client_document
        `);
  return rows.map(row => {
    const clientActive = row.client_status === 'active';
    const currentLogoutUri = clientActive
      ? backchannelLogoutUriOfDocument(row.client_document)
      : null;
    const signedResponseAlg = signedResponseAlgOfDocument(row.client_document);
    return {
      id: row.id,
      claimId,
      clientId: row.client_id,
      subject: row.subject_id,
      sid: row.sid,
      // A row queued before UTS stored the canonical form is compared, and sent, in that form.
      backchannelLogoutUri:
        backchannelLogoutUriOfDocument({ backchannel_logout_uri: row.logout_uri }) ??
        row.logout_uri,
      attempts: row.attempts,
      createdAt: new Date(row.created_at),
      clientActive,
      currentLogoutUri,
      ...(signedResponseAlg === undefined ? {} : { signedResponseAlg }),
      ...(asksUnservedIdTokenAlg(row.client_document) ? { idTokenAlgUnserved: true } : {}),
    };
  });
}

/**
 * Settles one claimed outbox row after a delivery attempt. Refuses stale claims (`claim_id`
 * mismatch) without mutating the row.
 */
export async function settleBackchannelLogout(
  tx: UtsDb,
  claimed: ClaimedBackchannelLogout,
  outcome: BackchannelLogoutOutcome,
  now: Date,
  environment?: string
): Promise<SettleBackchannelLogoutResult> {
  const nextAttempts = claimed.attempts + 1;
  const nowIso = now.toISOString();
  if (outcome.status !== 'refused' && outcome.tokenJti !== undefined && environment !== undefined) {
    await writeAuditEvent(tx, {
      environment,
      type: 'ai.kilo.uts.backchannel_logout.issued',
      classUid: 3002,
      activityId: 2,
      outcome: outcome.status === 'sent' ? 'success' : 'failure',
      ...(outcome.status === 'sent' ? {} : { outcomeDetail: outcome.reason.slice(0, 128) }),
      accountId: claimed.subject,
      actor: { kind: 'system', id: 'uts' },
      attributes: {
        clientId: await auditClientId(claimed.clientId),
        sid: claimed.sid,
        jti: outcome.tokenJti,
        attempt: nextAttempts,
        ...(claimed.signedResponseAlg === undefined ? {} : { alg: claimed.signedResponseAlg }),
        ...(outcome.status === 'sent'
          ? { httpStatus: outcome.httpStatus }
          : { reason: outcome.reason.slice(0, 128) }),
      },
    });
  }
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

/**
 * Releases claims on pending rows that were not delivered before the sweep deadline so the next
 * tick can claim them immediately without waiting for the 120s lease to expire.
 */
export async function releaseBackchannelLogoutClaims(
  tx: UtsDb,
  rows: readonly ClaimedBackchannelLogout[]
): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map(row => row.id);
  const claimIds = rows.map(row => row.claimId);
  await tx.execute(sql`
    UPDATE ${backchannelLogoutOutbox} AS o
    SET claimed_at = NULL,
        claim_id = NULL
    FROM unnest(
      ${sql.param(ids)}::uuid[],
      ${sql.param(claimIds)}::uuid[]
    ) AS v(id, claim_id)
    WHERE o.id = v.id
      AND o.claim_id = v.claim_id
      AND o.status = 'pending'
  `);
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
      WHERE (
        status IN ('sent', 'failed')
        AND created_at < now() - make_interval(days => ${BACKCHANNEL_LOGOUT_RETENTION_DAYS})
      )
         OR (
           status = 'pending'
           AND created_at < now() - make_interval(hours => ${BACKCHANNEL_LOGOUT_MAX_AGE_HOURS})
         )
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
    claim: (limit, now, options) =>
      store.transaction(tx => claimDueBackchannelLogouts(tx, limit, now, options)),
    settle: (claimed, outcome, now, environment) =>
      store.transaction(tx => settleBackchannelLogout(tx, claimed, outcome, now, environment)),
    release: rows => store.transaction(tx => releaseBackchannelLogoutClaims(tx, rows)),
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
  sids?: readonly string[];
  perHostLimit?: number;
};

export type SweepBackchannelLogoutsSummary = {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  pruned: number;
};

function staleClientRefusal(row: ClaimedBackchannelLogout): BackchannelLogoutOutcome | null {
  if (row.clientActive === false) {
    return { clientId: row.clientId, status: 'refused', reason: 'client_inactive' };
  }
  if (row.currentLogoutUri !== undefined && row.currentLogoutUri !== row.backchannelLogoutUri) {
    return { clientId: row.clientId, status: 'refused', reason: 'logout_uri_changed' };
  }
  if (row.idTokenAlgUnserved === true) {
    return { clientId: row.clientId, status: 'refused', reason: 'id_token_alg_unserved' };
  }
  return null;
}

/**
 * Claims due outbox rows, delivers Logout Tokens outside any DB transaction (bounded concurrency),
 * settles each concurrency slice immediately with per-row error isolation, enforces `deadlineMs`
 * before each slice, and optionally prunes aged completed rows.
 */
export async function sweepBackchannelLogouts(
  deps: SweepBackchannelLogoutsDeps
): Promise<SweepBackchannelLogoutsSummary> {
  const nowFn = deps.now ?? (() => new Date());
  const maxRounds = deps.maxRounds ?? BACKCHANNEL_LOGOUT_SWEEP_ROUNDS;
  const batchSize = deps.batchSize ?? BACKCHANNEL_LOGOUT_SWEEP_BATCH;
  const deadlineMs = deps.deadlineMs ?? BACKCHANNEL_LOGOUT_SWEEP_DEADLINE_MS;
  const claimOptions: ClaimBackchannelLogoutsOptions | undefined =
    deps.sids !== undefined || deps.perHostLimit !== undefined
      ? {
          ...(deps.sids !== undefined ? { sids: deps.sids } : {}),
          ...(deps.perHostLimit !== undefined ? { perHostLimit: deps.perHostLimit } : {}),
        }
      : undefined;
  const startedAt = nowFn().getTime();
  const summary: SweepBackchannelLogoutsSummary = {
    claimed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    pruned: 0,
  };

  let deadlineReached = false;
  for (let round = 0; round < maxRounds; round += 1) {
    if (deadlineReached || (round > 0 && nowFn().getTime() - startedAt >= deadlineMs)) break;
    const claimed = await deps.outbox(store => store.claim(batchSize, nowFn(), claimOptions));
    if (claimed.length === 0) break;
    summary.claimed += claimed.length;

    // Deliver in bounded-concurrency slices outside any DB transaction and settle each slice
    // immediately over one shared outbox connection with per-row error isolation.
    for (let i = 0; i < claimed.length; i += OUTBOX_CONCURRENCY) {
      if (i > 0 && nowFn().getTime() - startedAt >= deadlineMs) {
        deadlineReached = true;
        const unprocessed = claimed.slice(i);
        summary.claimed -= unprocessed.length;
        try {
          await deps.outbox(async store => {
            if (store.release !== undefined) await store.release(unprocessed);
          });
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'uts.op_backchannel_logout.release_failed',
              count: unprocessed.length,
              error: error instanceof Error ? error.name : 'unknown',
            })
          );
        }
        break;
      }
      const slice = claimed.slice(i, i + OUTBOX_CONCURRENCY);
      const settled = await Promise.all(
        slice.map(async row => {
          const refused = staleClientRefusal(row);
          if (refused !== null) return { row, outcome: refused };
          return {
            row,
            outcome: await sendBackchannelLogout(
              {
                clientId: row.clientId,
                subject: row.subject,
                sid: row.sid,
                backchannelLogoutUri: row.backchannelLogoutUri,
                ...(row.signedResponseAlg === undefined
                  ? {}
                  : { signedResponseAlg: row.signedResponseAlg }),
              },
              {
                config: deps.config,
                signLogoutToken: deps.signLogoutToken,
                auditIssuance: record => {
                  console.log(
                    JSON.stringify({
                      event: 'uts.op_backchannel_logout.token_issued',
                      environment: record.environment,
                      jti: record.jti,
                      ...(record.alg === undefined ? {} : { alg: record.alg }),
                    })
                  );
                },
                ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
                nowSeconds: () => Math.floor(nowFn().getTime() / 1000),
              }
            ),
          };
        })
      );

      await deps.outbox(async store => {
        for (const { row, outcome } of settled) {
          try {
            const result = await store.settle(row, outcome, nowFn(), deps.config.environment);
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
          } catch (error) {
            console.error(
              JSON.stringify({
                event: 'uts.op_backchannel_logout.settle_failed',
                attempt: row.attempts + 1,
                error: error instanceof Error ? error.name : 'unknown',
              })
            );
          }
        }
      });
    }

    if (claimed.length < batchSize) break;
  }

  if (deps.prune === true) {
    summary.pruned = await deps.outbox(store => store.prune());
  }
  return summary;
}

export type BackchannelLogoutKickDeps = {
  signLogoutToken?: LogoutTokenSignerAccess;
  backchannelOutbox?: BackchannelLogoutOutboxAccess;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetchImpl?: typeof fetch;
};

/**
 * Triggers an immediate best-effort outbox sweep scoped to the sessions just revoked in a
 * browser sign-out transaction so reachable RPs receive Logout Tokens right away (marking outbox
 * rows `sent` to avoid duplicate cron sends), while transient failures or Worker eviction are
 * retried by the minute cron.
 */
export async function kickBackchannelLogouts(
  config: UtsConfig,
  targets: readonly BackchannelLogoutTarget[],
  deps?: BackchannelLogoutKickDeps
): Promise<void> {
  if (
    deps?.signLogoutToken === undefined ||
    deps.backchannelOutbox === undefined ||
    targets.length === 0
  ) {
    return;
  }
  const sids = [...new Set(targets.map(target => target.sid))];
  const work = sweepBackchannelLogouts({
    outbox: deps.backchannelOutbox,
    config,
    signLogoutToken: deps.signLogoutToken,
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    sids,
    batchSize: sids.length,
    maxRounds: 1,
    prune: false,
  }).catch(error => {
    console.error(
      JSON.stringify({
        event: 'uts.op_backchannel_logout.kick_failed',
        error: error instanceof Error ? error.name : 'unknown',
      })
    );
  });
  if (deps.waitUntil !== undefined) deps.waitUntil(work);
  else await work;
}
