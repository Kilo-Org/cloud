import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, ne, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import { byteaParameter } from '../bff/session-queries';
import {
  IdentityStoreError,
  type UtsDb,
  type WaitUntil,
  statementFailure,
  withIdentityStore,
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
 * Revokes every leak, one outcome per leak in order. Leaks commit in chunks, each leak in its own
 * savepoint, so one refused leak or one failed chunk never undoes the others; a failed leak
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
    const outcomes: LeakOutcome[] = [];
    try {
      await withIdentityStore(connectionString, context, async store => {
        for (let start = 0; start < leaks.length; start += LEAK_CHUNK_SIZE) {
          const chunk = leaks.slice(start, start + LEAK_CHUNK_SIZE);
          try {
            outcomes.push(
              ...(await store.transaction(async tx => {
                const chunkOutcomes: LeakOutcome[] = [];
                for (const leak of chunk) {
                  chunkOutcomes.push(await isolatedLeak(tx, environment, leak));
                }
                return chunkOutcomes;
              }))
            );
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
            outcomes.push(...chunk.map(() => FAILED));
            if (error.failure === 'retryable') break;
          }
        }
      });
    } catch (error) {
      if (!(error instanceof IdentityStoreError)) throw error;
      console.error(
        JSON.stringify({
          event: 'uts.secret_scanning.chunk_failed',
          leaks: leaks.length - outcomes.length,
          failure: error.failure,
          sqlState: error.sqlState,
        })
      );
    }
    while (outcomes.length < leaks.length) outcomes.push(FAILED);
    return outcomes;
  };
}
