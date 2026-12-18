import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, ne, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import { byteaParameter } from '../bff/session-queries';
import { type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { notices, orgBotKeys, personalAccessTokens, revocations } from '../db/schema';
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
  status: 'revoked' | 'already_revoked' | 'not_found';
  /** The entries the feed must hold: new for `revoked`, still live for `already_revoked`. */
  feedEntries: FeedEntry[];
  /** The owner's `credential_leaked` notice this revocation wrote; null unless `revoked`. */
  noticeId: string | null;
};

/** Revokes every leak in one transaction; throws `IdentityStoreError` and commits nothing. */
export type LeakRevocation = (leaks: readonly Leak[]) => Promise<LeakOutcome[]>;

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
  const { rows: noticeRows } = await tx.execute<{ id: string }>(sql`
    insert into ${notices} (account_id, kind, audit_event_id, details)
    values (${row.accountId}, 'credential_leaked', ${eventId}, ${JSON.stringify(details)}::jsonb)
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
    const [existing] = await tx
      .select({ id: pats.id })
      .from(pats)
      .where(eq(pats.tokenHash, hash));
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

/** The identity-store port: one connection, one transaction for the whole alert batch. */
export function identityStoreLeakRevocation(
  connectionString: string,
  context: WaitUntil,
  environment: UtsEnvironment
): LeakRevocation {
  return leaks =>
    withIdentityStore(connectionString, context, store =>
      store.transaction(async tx => {
        const outcomes: LeakOutcome[] = [];
        for (const leak of leaks) outcomes.push(await revokeLeak(tx, environment, leak));
        return outcomes;
      })
    );
}
