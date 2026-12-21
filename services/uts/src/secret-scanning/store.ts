import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, ne, sql } from 'drizzle-orm';
import { type AuditWrite, writeAuditEvent, writeAuditEvents } from '../audit/write';
import { byteaParameter } from '../bff/session-queries';
import {
  IdentityStoreError,
  type UtsDb,
  type WaitUntil,
  createIdentityStoreSession,
  statementFailure,
} from '../db/client';
import { accounts, notices, orgBotKeys, personalAccessTokens, revocations } from '../db/schema';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import { feedPublisher } from '../revocation/publish';
import { liveFeedEntries } from '../revocation/store';
import type { Window } from '../windows';
import { githubKeyCache, githubPublicKey } from './github-keys';
import type { SecretScanningDeps } from './route';

/** One leaked credential, offline-valid and hashed in memory; the raw value never reaches here. */
export type Leak = {
  kind: 'pat' | 'bot_key';
  /** SHA-256 of the whole credential, the stored `token_hash`. */
  hash: Uint8Array;
  /** `secretReference` of the credential: the only name a log or audit row carries. */
  reference: string;
  /** Where GitHub found it (`content`, `commit`, ...). */
  source: string;
};

export type LeakOutcome = {
  /** `failed`: the identity store refused or lost this leak; nothing of it committed. */
  status: 'revoked' | 'already_revoked' | 'not_found' | 'failed';
  /** The entries the feed must hold: new for `revoked`, still live for `already_revoked`. */
  feedEntries: FeedEntry[];
  /**
   * The owner's `credential_leaked` notice this revocation wrote; null unless `revoked` and the
   * owner account still exists (a service-account bot key outlives its creator's account).
   */
  noticeId: string | null;
};

/**
 * Revokes every leak, one outcome per leak in order. Leaks commit in chunks: a chunk revokes its
 * credentials with a bounded number of bulk statements and falls back to one savepoint per leak
 * when a permanent refusal rejects the chunk, so one refused leak or one failed chunk never undoes
 * the others; a failed leak answers `failed`. Throws only on an error that is not the identity
 * store's.
 */
export type LeakRevocation = (leaks: readonly Leak[]) => Promise<LeakOutcome[]>;

/** Leaks one transaction revokes at most: a chunk stays far inside its 10-second bound. */
export const LEAK_CHUNK_SIZE = 20;
const FAILED: LeakOutcome = { status: 'failed', feedEntries: [], noticeId: null };

const now = sql`now()`;
const ACTOR = { kind: 'system', id: 'github_secret_scanning' } as const;
const REASON = 'github_secret_scanning';

/**
 * The feed entry and audit event the credential lifecycle trigger requires of a revocation in the
 * same transaction (migration 0079): the event names the credential id, its reference and the
 * leak's source, never the value. The owner (the PAT's account, the bot key's creator) gets a
 * `credential_leaked` notice tied to that event; the security page always shows it, and push and
 * email follow best-effort.
 */
async function recordRevocation(
  tx: UtsDb,
  environment: UtsEnvironment,
  leak: Leak,
  row: { id: string; accountId: string; orgId: string | null }
): Promise<LeakOutcome> {
  const { rows } = await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values (${leak.kind}, ${row.id}, now() + interval '15 minutes')
    on conflict (kind, subject_id) do nothing
    returning kind, subject_id as id, null as revoked_before,
      floor(extract(epoch from revoked_at) * 1000)::float8 as revoked_at,
      floor(extract(epoch from feed_expires_at) * 1000)::float8 as expires_at
  `);
  const eventId = await writeAuditEvent(tx, {
    environment,
    type: `ai.kilo.uts.${leak.kind}.revoked`,
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId: row.accountId,
    actor: ACTOR,
    attributes:
      leak.kind === 'pat'
        ? { patId: row.id, patRef: leak.reference, reason: REASON, source: leak.source }
        : {
            botKeyId: row.id,
            botKeyRef: leak.reference,
            org: row.orgId,
            reason: REASON,
            source: leak.source,
          },
  });
  const details =
    leak.kind === 'pat'
      ? { credential: 'pat', patId: row.id }
      : { credential: 'bot_key', botKeyId: row.id, org: row.orgId };
  // `org_bot_keys.created_by` keeps no foreign key: a creator's deleted account leaves the key,
  // and the revocation still stands without a notice to nobody.
  const { rows: noticeRows } = await tx.execute<{ id: string }>(sql`
    insert into ${notices} (account_id, kind, audit_event_id, details)
    select ${row.accountId}, 'credential_leaked', ${eventId}, ${JSON.stringify(details)}::jsonb
    where exists (select 1 from ${accounts} where id = ${row.accountId})
    returning id
  `);
  return {
    status: 'revoked',
    feedEntries: StatementFeedEntriesSchema.parse(rows),
    noticeId: noticeRows[0]?.id ?? null,
  };
}

/** Revokes the credential stored under `leak.hash`, if any; repeating it changes nothing. */
export async function revokeLeak(
  tx: UtsDb,
  environment: UtsEnvironment,
  leak: Leak
): Promise<LeakOutcome> {
  const hash = byteaParameter(leak.hash);
  if (leak.kind === 'pat') {
    const pats = personalAccessTokens;
    const [revoked] = await tx
      .update(pats)
      .set({ status: 'revoked', revokedAt: now, revokeReason: 'admin_revoke' })
      .where(and(eq(pats.tokenHash, hash), eq(pats.status, 'active')))
      .returning({ id: pats.id, accountId: pats.accountId, orgId: pats.orgId });
    if (revoked) return await recordRevocation(tx, environment, leak, revoked);
    const [existing] = await tx.select({ id: pats.id }).from(pats).where(eq(pats.tokenHash, hash));
    return existing
      ? {
          status: 'already_revoked',
          feedEntries: await liveFeedEntries(tx, 'pat', existing.id),
          noticeId: null,
        }
      : { status: 'not_found', feedEntries: [], noticeId: null };
  }
  const keys = orgBotKeys;
  const [revoked] = await tx
    .update(keys)
    .set({ status: 'revoked', revokedAt: now, revokedBy: null })
    .where(and(eq(keys.tokenHash, hash), ne(keys.status, 'revoked')))
    .returning({ id: keys.id, accountId: keys.createdBy, orgId: keys.orgId });
  if (revoked) return await recordRevocation(tx, environment, leak, revoked);
  const [existing] = await tx.select({ id: keys.id }).from(keys).where(eq(keys.tokenHash, hash));
  return existing
    ? {
        status: 'already_revoked',
        feedEntries: await liveFeedEntries(tx, 'bot_key', existing.id),
        noticeId: null,
      }
    : { status: 'not_found', feedEntries: [], noticeId: null };
}

/** This isolate's GitHub key set and per-network request windows: plain data, never a Promise. */
const keyCache = githubKeyCache();
const windows = new Map<string, Window>();

/** The partner endpoint over GitHub's key endpoint, the identity store and the revocation feed. */
export function secretScanningDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  deliverNotice: SecretScanningDeps['deliverNotice']
): SecretScanningDeps {
  const binding = identityStoreBinding(env);
  return {
    environment: config.environment,
    publicKey: identifier =>
      githubPublicKey(identifier, keyCache, (url, init) => fetch(url, init), Date.now()),
    store:
      binding.kind === 'unprovisioned'
        ? null
        : {
            revoke: identityStoreLeakRevocation(
              binding.connectionString,
              context,
              config.environment
            ),
            publish: feedPublisher(env, config, context),
          },
    windows,
    deliverNotice,
    context,
  };
}

type RevokedRow = {
  id: string;
  account_id: string;
  org_id: string | null;
  hash: string;
};

type ExistingRow = { id: string; hash: string };

type RevocationRow = {
  kind: Leak['kind'];
  id: string;
  revoked_before: number | null;
  revoked_at: number;
  expires_at: number;
};

const leakKey = (kind: Leak['kind'], hash: Uint8Array): string =>
  `${kind}\u0000${byteaParameter(hash).toString('hex')}`;

async function revokeActiveCredentials(
  tx: UtsDb,
  kind: Leak['kind'],
  hashes: readonly Uint8Array[]
): Promise<RevokedRow[]> {
  if (hashes.length === 0) return [];
  const buffers = hashes.map(byteaParameter);
  if (kind === 'pat') {
    const { rows } = await tx.execute<RevokedRow>(sql`
      update ${personalAccessTokens}
         set status = 'revoked', revoked_at = now(), revoke_reason = 'admin_revoke'
       where token_hash = any(${sql.param(buffers)}::bytea[])
         and status = 'active'
      returning id, account_id, org_id, encode(token_hash, 'hex') as hash
    `);
    return rows;
  }
  const { rows } = await tx.execute<RevokedRow>(sql`
    update ${orgBotKeys}
       set status = 'revoked', revoked_at = now(), revoked_by = null
     where token_hash = any(${sql.param(buffers)}::bytea[])
       and status <> 'revoked'
    returning id, created_by as account_id, org_id, encode(token_hash, 'hex') as hash
  `);
  return rows;
}

async function findExistingCredentials(
  tx: UtsDb,
  kind: Leak['kind'],
  hashes: readonly Uint8Array[]
): Promise<ExistingRow[]> {
  if (hashes.length === 0) return [];
  const table = kind === 'pat' ? personalAccessTokens : orgBotKeys;
  const buffers = hashes.map(byteaParameter);
  const { rows } = await tx.execute<ExistingRow>(sql`
    select id, encode(token_hash, 'hex') as hash
      from ${table}
     where token_hash = any(${sql.param(buffers)}::bytea[])
  `);
  return rows;
}

async function insertRevocations(
  tx: UtsDb,
  entries: readonly { kind: Leak['kind']; id: string }[]
): Promise<FeedEntry[]> {
  if (entries.length === 0) return [];
  const kinds = entries.map(entry => entry.kind);
  const ids = entries.map(entry => entry.id);
  const { rows } = await tx.execute<RevocationRow>(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    select item.kind::uts.revocation_kind, item.subject_id, now() + interval '15 minutes'
      from unnest(${sql.param(kinds)}::text[], ${sql.param(ids)}::text[]) as item(kind, subject_id)
    on conflict (kind, subject_id) do nothing
    returning kind, subject_id as id, null as revoked_before,
      floor(extract(epoch from revoked_at) * 1000)::float8 as revoked_at,
      floor(extract(epoch from feed_expires_at) * 1000)::float8 as expires_at
  `);
  return StatementFeedEntriesSchema.parse(rows);
}

async function insertLeakNotices(
  tx: UtsDb,
  noticesToWrite: readonly { accountId: string; eventId: string; details: object }[]
): Promise<{ id: string; audit_event_id: string }[]> {
  if (noticesToWrite.length === 0) return [];
  const accountIds = noticesToWrite.map(row => row.accountId);
  const eventIds = noticesToWrite.map(row => row.eventId);
  const details = noticesToWrite.map(row => JSON.stringify(row.details));
  const { rows } = await tx.execute<{ id: string; audit_event_id: string }>(sql`
    insert into ${notices} (account_id, kind, audit_event_id, details)
    select item.account_id::uts.account_id, 'credential_leaked', item.audit_event_id::uuid,
      item.details::jsonb
      from unnest(${sql.param(accountIds)}::text[], ${sql.param(eventIds)}::uuid[],
        ${sql.param(details)}::text[]) as item(account_id, audit_event_id, details)
     where exists (select 1 from ${accounts} where id = item.account_id::uts.account_id)
    returning id, audit_event_id
  `);
  return rows;
}

function revocationAudit(
  environment: UtsEnvironment,
  leak: Leak,
  row: { id: string; accountId: string; orgId: string | null }
): AuditWrite {
  return {
    environment,
    type: `ai.kilo.uts.${leak.kind}.revoked`,
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId: row.accountId,
    actor: ACTOR,
    attributes:
      leak.kind === 'pat'
        ? { patId: row.id, patRef: leak.reference, reason: REASON, source: leak.source }
        : {
            botKeyId: row.id,
            botKeyRef: leak.reference,
            org: row.orgId,
            reason: REASON,
            source: leak.source,
          },
  };
}

/**
 * Revokes one chunk with a bounded number of statements: one bulk UPDATE per credential kind, one
 * conditional SELECT for unmatched hashes, one multi-row INSERT each for revocations, audit events
 * and notices, and one live-feed read per kind with already-revoked credentials. The deferred
 * lifecycle trigger checks every updated credential at COMMIT; a refusal rolls the chunk back and
 * the caller falls back to per-leak savepoints.
 */
async function revokeLeakChunk(
  tx: UtsDb,
  environment: UtsEnvironment,
  chunk: readonly Leak[]
): Promise<LeakOutcome[]> {
  const hashesByKind: Record<Leak['kind'], Map<string, Uint8Array>> = {
    pat: new Map(),
    bot_key: new Map(),
  };
  for (const leak of chunk) {
    hashesByKind[leak.kind].set(byteaParameter(leak.hash).toString('hex'), leak.hash);
  }

  const activeByKey = new Map<string, RevokedRow>();
  const existingIdByKey = new Map<string, string>();
  for (const kind of ['pat', 'bot_key'] as const) {
    const hashes = hashesByKind[kind];
    if (hashes.size === 0) continue;
    const updated = await revokeActiveCredentials(tx, kind, [...hashes.values()]);
    for (const row of updated) activeByKey.set(`${kind}\u0000${row.hash}`, row);
    const unmatched = [...hashes.entries()]
      .filter(([hash]) => !activeByKey.has(`${kind}\u0000${hash}`))
      .map(([, bytes]) => bytes);
    if (unmatched.length === 0) continue;
    const existing = await findExistingCredentials(tx, kind, unmatched);
    for (const row of existing) existingIdByKey.set(`${kind}\u0000${row.hash}`, row.id);
  }

  const firstIndexByKey = new Map<string, number>();
  const revoked: { index: number; leak: Leak; row: RevokedRow }[] = [];
  for (const [index, leak] of chunk.entries()) {
    const key = leakKey(leak.kind, leak.hash);
    const row = activeByKey.get(key);
    if (row === undefined || firstIndexByKey.has(key)) continue;
    firstIndexByKey.set(key, index);
    revoked.push({ index, leak, row });
  }

  const primaryByIndex = new Map<number, LeakOutcome>();
  if (revoked.length > 0) {
    const entries = await insertRevocations(
      tx,
      revoked.map(({ leak, row }) => ({ kind: leak.kind, id: row.id }))
    );
    const entryById = new Map<string, FeedEntry>();
    for (const entry of entries) entryById.set(`${entry.kind}\u0000${entry.id}`, entry);
    const eventIds = await writeAuditEvents(
      tx,
      revoked.map(({ leak, row }) =>
        revocationAudit(environment, leak, {
          id: row.id,
          accountId: row.account_id,
          orgId: row.org_id,
        })
      )
    );
    const noticeRows = await insertLeakNotices(
      tx,
      revoked.flatMap(({ leak, row }, index) => {
        const eventId = eventIds[index];
        if (eventId === undefined) return [];
        return [
          {
            accountId: row.account_id,
            eventId,
            details:
              leak.kind === 'pat'
                ? { credential: 'pat', patId: row.id }
                : { credential: 'bot_key', botKeyId: row.id, org: row.org_id },
          },
        ];
      })
    );
    const noticeByEventId = new Map(noticeRows.map(row => [row.audit_event_id, row.id]));
    revoked.forEach(({ index, leak, row }, position) => {
      const entry = entryById.get(`${leak.kind}\u0000${row.id}`);
      const eventId = eventIds[position];
      primaryByIndex.set(index, {
        status: 'revoked',
        feedEntries: entry === undefined ? [] : [entry],
        noticeId: eventId === undefined ? null : (noticeByEventId.get(eventId) ?? null),
      });
    });
  }

  const alreadyRevoked = new Map<number, { kind: Leak['kind']; id: string }>();
  for (const [index, leak] of chunk.entries()) {
    if (primaryByIndex.has(index)) continue;
    const key = leakKey(leak.kind, leak.hash);
    const active = activeByKey.get(key);
    if (active !== undefined && firstIndexByKey.has(key)) {
      alreadyRevoked.set(index, { kind: leak.kind, id: active.id });
      continue;
    }
    const existingId = existingIdByKey.get(key);
    if (existingId !== undefined) {
      alreadyRevoked.set(index, { kind: leak.kind, id: existingId });
    }
  }

  const liveByKey = new Map<string, FeedEntry>();
  for (const kind of ['pat', 'bot_key'] as const) {
    const ids = new Set<string>();
    for (const { kind: existingKind, id } of alreadyRevoked.values()) {
      if (existingKind === kind) ids.add(id);
    }
    if (ids.size === 0) continue;
    for (const entry of await liveFeedEntries(tx, kind, [...ids])) {
      liveByKey.set(`${entry.kind}\u0000${entry.id}`, entry);
    }
  }

  const outcomes = new Array<LeakOutcome>(chunk.length);
  for (let index = 0; index < chunk.length; index++) {
    const primary = primaryByIndex.get(index);
    if (primary !== undefined) {
      outcomes[index] = primary;
      continue;
    }
    const existing = alreadyRevoked.get(index);
    if (existing === undefined) {
      outcomes[index] = { status: 'not_found', feedEntries: [], noticeId: null };
      continue;
    }
    const live = liveByKey.get(`${existing.kind}\u0000${existing.id}`);
    outcomes[index] = {
      status: 'already_revoked',
      feedEntries: live === undefined ? [] : [live],
      noticeId: null,
    };
  }
  return outcomes;
}

/**
 * One leak inside its own savepoint. The credential lifecycle trigger is deferred to COMMIT, so
 * the leak checks it here (`SET CONSTRAINTS ... IMMEDIATE` fires its pending checks at once) and
 * a refusal rolls back this leak alone instead of the whole chunk at COMMIT.
 */
async function isolatedLeak(
  tx: UtsDb,
  environment: UtsEnvironment,
  leak: Leak
): Promise<LeakOutcome> {
  await tx.execute(sql`SAVEPOINT secret_scanning_leak`);
  try {
    const outcome = await revokeLeak(tx, environment, leak);
    await tx.execute(sql`SET CONSTRAINTS uts.personal_access_tokens_lifecycle_evidence,
      uts.org_bot_keys_lifecycle_evidence IMMEDIATE`);
    await tx.execute(sql`SET CONSTRAINTS uts.personal_access_tokens_lifecycle_evidence,
      uts.org_bot_keys_lifecycle_evidence DEFERRED`);
    await tx.execute(sql`RELEASE SAVEPOINT secret_scanning_leak`);
    return outcome;
  } catch (error) {
    const failure = statementFailure(error);
    if (failure?.failure !== 'permanent') throw error;
    console.error(
      JSON.stringify({
        event: 'uts.secret_scanning.leak_refused',
        kind: leak.kind,
        sqlState: failure.sqlState,
        constraint: failure.constraint,
      })
    );
    // Restores the deferred constraint mode too; a lost connection throws here and fails the chunk.
    await tx.execute(sql`ROLLBACK TO SAVEPOINT secret_scanning_leak`);
    await tx.execute(sql`RELEASE SAVEPOINT secret_scanning_leak`);
    return FAILED;
  }
}

/**
 * The identity-store port: one `pg.Client` per request, committing leaks in bounded transactions
 * of `LEAK_CHUNK_SIZE`. Stops immediately on a retryable identity-store outage so a large batch
 * fails fast (503) instead of exhausting the webhook timeout on doomed retries.
 */
export function identityStoreLeakRevocation(
  connectionString: string,
  context: WaitUntil,
  environment: UtsEnvironment
): LeakRevocation {
  return async leaks => {
    if (leaks.length === 0) return [];
    const session = createIdentityStoreSession(connectionString, context);
    return await session.scope(async () => {
      const outcomes: LeakOutcome[] = [];
      for (let start = 0; start < leaks.length; start += LEAK_CHUNK_SIZE) {
        const chunk = leaks.slice(start, start + LEAK_CHUNK_SIZE);
        try {
          const chunkOutcomes = await session.access(store =>
            store.transaction(tx => revokeLeakChunk(tx, environment, chunk))
          );
          outcomes.push(...chunkOutcomes);
        } catch (error) {
          if (!(error instanceof IdentityStoreError)) throw error;
          console.error(
            JSON.stringify({
              event: 'uts.secret_scanning.chunk_failed',
              leaks: chunk.length,
              failure: error.failure,
              sqlState: error.sqlState,
            })
          );
          if (error.failure === 'permanent' && chunk.length > 1) {
            try {
              const isolated = await session.access(store =>
                store.transaction(async tx => {
                  const committed: LeakOutcome[] = [];
                  for (const leak of chunk) {
                    committed.push(await isolatedLeak(tx, environment, leak));
                  }
                  return committed;
                })
              );
              outcomes.push(...isolated);
              continue;
            } catch (fallbackError) {
              if (!(fallbackError instanceof IdentityStoreError)) throw fallbackError;
              console.error(
                JSON.stringify({
                  event: 'uts.secret_scanning.chunk_failed',
                  leaks: chunk.length,
                  failure: fallbackError.failure,
                  sqlState: fallbackError.sqlState,
                })
              );
              outcomes.push(...chunk.map(() => FAILED));
              if (fallbackError.failure === 'retryable') break;
              continue;
            }
          }
          outcomes.push(...chunk.map(() => FAILED));
          if (error.failure === 'retryable') break;
        }
      }
      while (outcomes.length < leaks.length) outcomes.push(FAILED);
      return outcomes;
    });
  };
}
