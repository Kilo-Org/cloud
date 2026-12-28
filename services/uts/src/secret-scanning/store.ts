import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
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
import {
  credentialFeedExpiry,
  type FeedEntry,
  StatementFeedEntriesSchema,
} from '../revocation/entries';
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
 * Revokes every leak, one outcome per leak in order. Leaks commit in chunks; a chunk runs as one
 * batch of bulk statements and falls back to per-leak savepoints only when a permanent refusal
 * needs isolating, so one refused leak or one failed chunk never undoes the others; a failed leak
 * answers `failed`. Throws only on an error that is not the identity store's.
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
    values (${leak.kind}, ${row.id}, ${credentialFeedExpiry})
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

type RevokedCredential = {
  kind: Leak['kind'];
  hash: string;
  id: string;
  accountId: string;
  orgId: string | null;
};

function hashKey(hash: Uint8Array): string {
  let key = '';
  for (const byte of hash) key += byte.toString(16).padStart(2, '0');
  return key;
}

function leakKey(leak: Pick<Leak, 'kind' | 'hash'>): string {
  return `${leak.kind}:${hashKey(leak.hash)}`;
}

function auditWriteFor(
  environment: UtsEnvironment,
  leak: Leak,
  row: RevokedCredential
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

function noticeDetailsFor(leak: Leak, row: RevokedCredential): Record<string, unknown> {
  return leak.kind === 'pat'
    ? { credential: 'pat', patId: row.id }
    : { credential: 'bot_key', botKeyId: row.id, org: row.orgId };
}

/**
 * Revokes a whole chunk in O(1) statements: bulk credential updates, one multi-row revocation
 * insert, one multi-row audit insert, one multi-row notice insert and batched live-entry reads.
 * The credential lifecycle trigger checks at COMMIT; a refusal rolls the transaction back and
 * `identityStoreLeakRevocation` falls back to per-leak savepoints.
 */
async function revokeChunk(
  tx: UtsDb,
  environment: UtsEnvironment,
  leaks: readonly Leak[]
): Promise<LeakOutcome[]> {
  const unique = new Map<string, Leak>();
  for (const leak of leaks) {
    const key = leakKey(leak);
    if (!unique.has(key)) unique.set(key, leak);
  }

  const patLeaks: Leak[] = [];
  const botLeaks: Leak[] = [];
  for (const leak of unique.values()) {
    if (leak.kind === 'pat') patLeaks.push(leak);
    else botLeaks.push(leak);
  }

  const updated: RevokedCredential[] = [];
  if (patLeaks.length > 0) {
    const pats = personalAccessTokens;
    const rows = await tx
      .update(pats)
      .set({ status: 'revoked', revokedAt: now, revokeReason: 'admin_revoke' })
      .where(
        and(
          inArray(
            pats.tokenHash,
            patLeaks.map(leak => byteaParameter(leak.hash))
          ),
          eq(pats.status, 'active')
        )
      )
      .returning({
        id: pats.id,
        accountId: pats.accountId,
        orgId: pats.orgId,
        tokenHash: pats.tokenHash,
      });
    for (const row of rows) {
      updated.push({
        kind: 'pat',
        hash: hashKey(row.tokenHash),
        id: row.id,
        accountId: row.accountId,
        orgId: row.orgId,
      });
    }
  }
  if (botLeaks.length > 0) {
    const keys = orgBotKeys;
    const rows = await tx
      .update(keys)
      .set({ status: 'revoked', revokedAt: now, revokedBy: null })
      .where(
        and(
          inArray(
            keys.tokenHash,
            botLeaks.map(leak => byteaParameter(leak.hash))
          ),
          ne(keys.status, 'revoked')
        )
      )
      .returning({
        id: keys.id,
        accountId: keys.createdBy,
        orgId: keys.orgId,
        tokenHash: keys.tokenHash,
      });
    for (const row of rows) {
      updated.push({
        kind: 'bot_key',
        hash: hashKey(row.tokenHash),
        id: row.id,
        accountId: row.accountId,
        orgId: row.orgId,
      });
    }
  }

  const updatedByKey = new Map<string, RevokedCredential>();
  for (const row of updated) updatedByKey.set(`${row.kind}:${row.hash}`, row);

  const outcomes = new Map<string, LeakOutcome>();
  if (updated.length > 0) {
    const revocationValues = sql.join(
      updated.map(
        row => sql`(${row.kind}::uts.revocation_kind, ${row.id}, ${credentialFeedExpiry})`
      ),
      sql`, `
    );
    const { rows: revocationRows } = await tx.execute(sql`
      insert into ${revocations} (kind, subject_id, feed_expires_at)
      values ${revocationValues}
      on conflict (kind, subject_id) do nothing
      returning kind, subject_id as id, null as revoked_before,
        floor(extract(epoch from revoked_at) * 1000)::float8 as revoked_at,
        floor(extract(epoch from feed_expires_at) * 1000)::float8 as expires_at
    `);
    const feedEntries = StatementFeedEntriesSchema.parse(revocationRows);
    const feedBySubject = new Map(
      feedEntries.map(entry => [`${entry.kind}:${entry.id}`, entry] as const)
    );

    const auditInputs: AuditWrite[] = updated.map(row => {
      const leak = unique.get(`${row.kind}:${row.hash}`);
      if (leak === undefined) throw new Error('revoked credential has no matching leak');
      return auditWriteFor(environment, leak, row);
    });
    const eventIds = await writeAuditEvents(tx, auditInputs);

    const pendingNotices = updated.map((row, index) => {
      const leak = unique.get(`${row.kind}:${row.hash}`);
      if (leak === undefined) throw new Error('revoked credential has no matching leak');
      return {
        credentialKey: `${row.kind}:${row.hash}`,
        accountId: row.accountId,
        auditEventId: eventIds[index] ?? '',
        details: noticeDetailsFor(leak, row),
      };
    });
    // `uts_app` holds column-level INSERT grants on `notices` that exclude `id`, so let the
    // table default assign it and key the returned ids by the audit event they link to.
    const noticeValues = sql.join(
      pendingNotices.map(
        notice =>
          sql`(${notice.accountId}::uts.account_id,
            ${notice.auditEventId}::uuid, ${JSON.stringify(notice.details)}::jsonb)`
      ),
      sql`, `
    );
    const { rows: noticeRows } = await tx.execute<{ id: string; audit_event_id: string }>(sql`
      insert into ${notices} (account_id, kind, audit_event_id, details)
      select candidate.account_id, 'credential_leaked'::uts.notice_kind,
        candidate.audit_event_id, candidate.details
      from (values ${noticeValues}) as candidate(account_id, audit_event_id, details)
      where exists (select 1 from ${accounts} where ${accounts.id} = candidate.account_id)
      returning id, audit_event_id
    `);
    const createdNotices = new Map(noticeRows.map(row => [row.audit_event_id, row.id]));
    for (const notice of pendingNotices) {
      const row = updatedByKey.get(notice.credentialKey);
      if (row === undefined) continue;
      const feedEntry = feedBySubject.get(`${row.kind}:${row.id}`);
      outcomes.set(notice.credentialKey, {
        status: 'revoked',
        feedEntries: feedEntry === undefined ? [] : [feedEntry],
        noticeId: createdNotices.get(notice.auditEventId) ?? null,
      });
    }
  }

  const foundByKey = new Map<string, string>();
  const readUnmatched = async (kind: Leak['kind'], unmatched: readonly Leak[]) => {
    if (unmatched.length === 0) return;
    const hashes = unmatched.map(leak => byteaParameter(leak.hash));
    if (kind === 'pat') {
      const pats = personalAccessTokens;
      const rows = await tx
        .select({ id: pats.id, tokenHash: pats.tokenHash })
        .from(pats)
        .where(inArray(pats.tokenHash, hashes));
      for (const row of rows) foundByKey.set(`pat:${hashKey(row.tokenHash)}`, row.id);
      return;
    }
    const keys = orgBotKeys;
    const rows = await tx
      .select({ id: keys.id, tokenHash: keys.tokenHash })
      .from(keys)
      .where(inArray(keys.tokenHash, hashes));
    for (const row of rows) foundByKey.set(`bot_key:${hashKey(row.tokenHash)}`, row.id);
  };

  const unmatchedPats = patLeaks.filter(leak => !updatedByKey.has(leakKey(leak)));
  const unmatchedBots = botLeaks.filter(leak => !updatedByKey.has(leakKey(leak)));
  await readUnmatched('pat', unmatchedPats);
  await readUnmatched('bot_key', unmatchedBots);

  for (const leak of [...unmatchedPats, ...unmatchedBots]) {
    const key = leakKey(leak);
    const existingId = foundByKey.get(key);
    outcomes.set(
      key,
      existingId === undefined
        ? { status: 'not_found', feedEntries: [], noticeId: null }
        : { status: 'already_revoked', feedEntries: [], noticeId: null }
    );
  }

  const feedIds: Record<Leak['kind'], Set<string>> = {
    pat: new Set<string>(),
    bot_key: new Set<string>(),
  };
  for (const [key, outcome] of outcomes) {
    if (outcome.status !== 'already_revoked') continue;
    const [kind, hash] = key.split(':') as [Leak['kind'], string];
    const id = foundByKey.get(`${kind}:${hash}`);
    if (id !== undefined) feedIds[kind].add(id);
  }
  const seen = new Set<string>();
  const duplicateKeys = new Set<string>();
  for (const leak of leaks) {
    const key = leakKey(leak);
    if (seen.has(key)) {
      duplicateKeys.add(key);
      continue;
    }
    seen.add(key);
  }
  for (const key of duplicateKeys) {
    const outcome = outcomes.get(key);
    if (outcome?.status !== 'revoked' && outcome?.status !== 'already_revoked') continue;
    const credential = updatedByKey.get(key);
    const id = credential?.id ?? foundByKey.get(key);
    if (id !== undefined && credential !== undefined) feedIds[credential.kind].add(id);
    else {
      const kind = key.slice(0, key.indexOf(':')) as Leak['kind'];
      if (id !== undefined) feedIds[kind].add(id);
    }
  }

  const liveBySubject = new Map<string, FeedEntry[]>();
  for (const kind of ['pat', 'bot_key'] as const) {
    const ids = [...feedIds[kind]];
    if (ids.length === 0) continue;
    const entries = await liveFeedEntries(tx, kind, ids);
    for (const entry of entries) {
      const subject = `${entry.kind}:${entry.id}`;
      const held = liveBySubject.get(subject) ?? [];
      held.push(entry);
      liveBySubject.set(subject, held);
    }
  }
  const liveFor = (kind: Leak['kind'], id: string) => liveBySubject.get(`${kind}:${id}`) ?? [];

  const returned = new Set<string>();
  return leaks.map(leak => {
    const key = leakKey(leak);
    const base = outcomes.get(key);
    if (base === undefined) return { status: 'not_found', feedEntries: [], noticeId: null };
    const first = !returned.has(key);
    returned.add(key);
    if (first) {
      if (base.status !== 'already_revoked') return base;
      const id = foundByKey.get(key);
      return { ...base, feedEntries: id === undefined ? [] : liveFor(leak.kind, id) };
    }
    if (base.status === 'revoked' || base.status === 'already_revoked') {
      const id = updatedByKey.get(key)?.id ?? foundByKey.get(key);
      return {
        status: 'already_revoked',
        feedEntries: id === undefined ? [] : liveFor(leak.kind, id),
        noticeId: null,
      };
    }
    return base;
  });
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
            store.transaction(async tx => revokeChunk(tx, environment, chunk))
          );
          outcomes.push(...chunkOutcomes);
        } catch (error) {
          if (!(error instanceof IdentityStoreError)) throw error;
          if (error.failure === 'retryable') {
            console.error(
              JSON.stringify({
                event: 'uts.secret_scanning.chunk_failed',
                leaks: chunk.length,
                failure: error.failure,
                sqlState: error.sqlState,
              })
            );
            outcomes.push(...chunk.map(() => FAILED));
            break;
          }
          const only = chunk.length === 1 ? chunk[0] : undefined;
          if (only !== undefined) {
            console.error(
              JSON.stringify({
                event: 'uts.secret_scanning.leak_refused',
                kind: only.kind,
                sqlState: error.sqlState,
                constraint: error.constraint,
              })
            );
            outcomes.push(FAILED);
            continue;
          }
          console.error(
            JSON.stringify({
              event: 'uts.secret_scanning.chunk_failed',
              leaks: chunk.length,
              failure: error.failure,
              sqlState: error.sqlState,
            })
          );
          try {
            const fallback = await session.access(store =>
              store.transaction(async tx => {
                const committed: LeakOutcome[] = [];
                for (const leak of chunk) {
                  committed.push(await isolatedLeak(tx, environment, leak));
                }
                return committed;
              })
            );
            outcomes.push(...fallback);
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
          }
        }
      }
      while (outcomes.length < leaks.length) outcomes.push(FAILED);
      return outcomes;
    });
  };
}
