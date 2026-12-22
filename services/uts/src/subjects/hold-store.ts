import {
  AuthorityHoldStateSchema,
  UTS_CREDENTIAL_AUTHORITY_KINDS,
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  type AuthorityHoldCancelRequest,
  type AuthorityHoldPrepare,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import {
  accounts,
  authorityHoldEffects,
  authorityHolds,
  passkeyCredentials,
  signInMethods,
  subjectOperations,
  webAuthorityReadiness,
} from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import { verifiedFeedEntries } from '../revocation/store';
import { lockSubject } from './authority-locks';
import { containCredentialRecovery } from './credential-authority';
import { authorityEffectDigest, maskHeldAccount, restoreHeldAccount } from './held-effects';
import { replayFeedEntries } from './operation-receipts';
import { freshReadiness, freshReadinessPredicate } from './readiness-store';
import type { AuthorityHoldInput, AuthorityHoldStoreAnswer } from './store';

const readinessExpired = Symbol();
const h = authorityHolds;
const e = authorityHoldEffects;

function refuse(error: Extract<AuthorityHoldAnswer, { outcome: 'refused' }>['error']) {
  return { outcome: 'refused', error } as const;
}

function storedFeedEntries(entries: readonly FeedEntry[]) {
  return entries.map(entry => ({
    kind: entry.kind,
    id: entry.id,
    revoked_before: entry.revokedBefore,
    revoked_at: entry.revokedAt,
    expires_at: entry.expiresAt,
  }));
}

async function recoveryRefusal(
  tx: UtsDb,
  subject: string,
  stored: unknown
): Promise<AuthorityHoldStoreAnswer> {
  return {
    ...refuse(UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED),
    feedEntries: await replayFeedEntries(
      tx,
      subject,
      await verifiedFeedEntries(tx, StatementFeedEntriesSchema.parse(stored))
    ),
  };
}

function holdAudit(
  tx: UtsDb,
  environment: UtsEnvironment,
  state: string,
  subject: string,
  intentId: string,
  lastVersion: string,
  attributes: Record<string, unknown> = {}
) {
  return writeAuditEvent(tx, {
    environment,
    type: `ai.kilo.uts.authority_hold.${state}`,
    classUid: 3001,
    activityId: 99,
    accountId: subject,
    outcome: 'success',
    actor: { kind: 'workload', id: 'web' },
    attributes: { intentId, sourceVersion: Number(lastVersion), ...attributes },
  });
}

async function prepare(
  tx: UtsDb,
  environment: UtsEnvironment,
  request: AuthorityHoldPrepare,
  requireFreshHold: boolean
) {
  const { subject, predecessor_version: predecessor, effects } = request;
  const intentId = request.intent_id.toLowerCase();
  const lastVersion = String(predecessor + effects.length);
  const digest = sql`sha256(convert_to(jsonb_build_object('intent_id', ${intentId}::uuid, 'subject', ${subject}::text,
    'predecessor_version', ${String(predecessor)}::bigint, 'mutation_digest', ${request.mutation_digest}::text,
    'effects', ${JSON.stringify(effects)}::jsonb)::text, 'UTF8'))`;
  const opIds = effects.map(effect => effect.body.operation_id);
  const {
    rows: [context],
  } = await tx.execute<{
    prior_subject: string | null;
    prior_state: string | null;
    prior_count: number | null;
    prior_digest: Buffer | null;
    prior_matches: boolean;
    heartbeat_stale: boolean;
    pending_present: boolean;
    collision_present: boolean;
    committed_last_version: string | null;
  }>(sql`
    SELECT
      prior.subject AS prior_subject,
      prior.state AS prior_state,
      prior.applied_count AS prior_count,
      prior.batch_digest AS prior_digest,
      (prior.batch_digest = ${digest}) AS prior_matches,
      (${requireFreshHold} AND prior.subject IS DISTINCT FROM ${subject}::text AND NOT EXISTS (
        SELECT 1 FROM ${webAuthorityReadiness}
        WHERE ${freshReadinessPredicate(environment)}
      )) AS heartbeat_stale,
      EXISTS (
        SELECT 1 FROM ${h} AS pending
        WHERE pending.subject = ${subject} AND pending.state = 'prepared'
      ) AS pending_present,
      EXISTS (
        SELECT 1 FROM ${e} AS effect
        WHERE effect.operation_id = ANY(${sql.param(opIds)}::uuid[])
        UNION ALL
        SELECT 1 FROM ${subjectOperations} AS operation
        WHERE operation.operation_id = ANY(${sql.param(opIds)}::uuid[])
      ) AS collision_present,
      (
        SELECT committed.last_version::text FROM ${h} AS committed
        WHERE committed.subject = ${subject} AND committed.state = 'committed'
        ORDER BY committed.last_version DESC
        LIMIT 1
      ) AS committed_last_version
    FROM (SELECT 1) AS singleton
    LEFT JOIN ${h} AS prior ON prior.intent_id = ${intentId}::uuid
  `);
  if (!context) throw new Error('expected authority hold prepare context row');
  if (context.heartbeat_stale) return refuse('heartbeat_stale');
  if (context.prior_subject !== null) {
    if (
      context.prior_subject === subject &&
      context.prior_matches &&
      context.prior_digest !== null &&
      context.prior_count !== null
    ) {
      return AuthorityHoldStateSchema.parse({
        outcome: context.prior_state,
        intent_id: intentId,
        batch_digest: context.prior_digest.toString('hex'),
        applied_count: context.prior_count,
      });
    }
    return refuse('intent_conflict');
  }
  if (context.pending_present || context.collision_present) return refuse('intent_conflict');

  const predecessorVersion = String(predecessor);
  const committedLastVersion = context.committed_last_version;
  if (committedLastVersion !== null && BigInt(committedLastVersion) > BigInt(predecessorVersion)) {
    return refuse('version_conflict');
  }
  const a = accounts;
  const [account] = await tx
    .select({
      copyVersion: a.credentialImportVersion,
      versionConflict: sql<boolean>`greatest(${a.statusVersion}, ${a.emailVersion}, ${a.credentialImportVersion}) > ${predecessorVersion}::bigint`,
    })
    .from(a)
    .where(eq(a.id, subject))
    .for('update');
  if (account?.versionConflict) return refuse('version_conflict');
  // A reconciled snapshot may advance the subject past its last held effect.
  if (
    committedLastVersion !== null &&
    String(committedLastVersion) !== predecessorVersion &&
    account?.copyVersion !== predecessorVersion
  ) {
    return refuse('version_conflict');
  }
  const accountExists = account !== undefined;
  const {
    rows: [prepared],
  } = await tx.execute<{ digest: Buffer }>(sql`
    INSERT INTO ${h} (intent_id, subject, batch_digest, predecessor_version, last_version, state)
    VALUES (${intentId}, ${subject}, ${digest}, ${String(predecessor)}, ${lastVersion}, 'prepared')
    RETURNING batch_digest AS digest
  `);
  await tx.execute(sql`
    INSERT INTO ${e} (operation_id, intent_id, position, effect_kind, effect_digest)
    VALUES ${sql.join(
      effects.map(
        ({ body, kind }, index) =>
          sql`(${body.operation_id}, ${intentId}, ${index + 1}, ${kind}, ${authorityEffectDigest(kind, body)})`
      ),
      sql`, `
    )}
  `);
  if (accountExists) await maskHeldAccount(tx, subject, intentId);
  await holdAudit(tx, environment, 'prepared', subject, intentId, lastVersion);
  // Recheck after mutating: the readiness lease can expire while an effect row is blocked.
  if (requireFreshHold && (await freshReadiness(tx, environment)).length === 0)
    throw readinessExpired;
  return {
    outcome: 'prepared',
    intent_id: intentId,
    batch_digest: prepared.digest.toString('hex'),
    applied_count: 0,
  } as const;
}

export async function authorityHold(
  store: IdentityStore,
  input: AuthorityHoldInput,
  requireFreshHold: boolean
): Promise<AuthorityHoldStoreAnswer> {
  const { environment, request, action, workload } = input;
  if (workload !== 'web')
    throw new IdentityStoreError('permanent', {
      sqlState: '22004',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  const intentId = request.intent_id.toLowerCase();
  const { subject } = request;
  if (action === 'status') {
    const target = and(
      eq(h.intentId, intentId),
      eq(h.subject, subject),
      eq(h.batchDigest, Buffer.from(input.request.batch_digest, 'hex'))
    );
    return await store.drizzle(async db => {
      const [held] = await db
        .select({
          state: h.state,
          count: h.appliedCount,
          recoveryFeedEntries: h.recoveryFeedEntries,
        })
        .from(h)
        .where(target);
      if (!held) return refuse('intent_unknown');
      if (
        held.state === 'committed' &&
        held.recoveryFeedEntries !== null &&
        held.recoveryFeedEntries !== undefined
      )
        return await recoveryRefusal(db, subject, held.recoveryFeedEntries);
      return AuthorityHoldStateSchema.parse({
        outcome: held.state,
        intent_id: intentId,
        batch_digest: input.request.batch_digest,
        applied_count: held.count,
      });
    });
  }
  try {
    return await store.transaction(async (tx): Promise<AuthorityHoldStoreAnswer> => {
      await lockSubject(tx, subject);
      if (action === 'prepare') return prepare(tx, environment, input.request, requireFreshHold);
      const target = and(
        eq(h.intentId, intentId),
        eq(h.subject, subject),
        eq(h.batchDigest, Buffer.from(input.request.batch_digest, 'hex'))
      );
      const [held] = await tx
        .select({
          state: h.state,
          count: h.appliedCount,
          status: h.savedStatus,
          lastVersion: h.lastVersion,
          predecessorVersion: h.predecessorVersion,
          recoveryFeedEntries: h.recoveryFeedEntries,
        })
        .from(h)
        .where(target);
      if (!held) return refuse('intent_unknown');
      let outcome = held.state;
      if (held.state !== 'prepared') {
        if ((held.state === 'committed') !== (action === 'commit'))
          return refuse('already_resolved');
        if (held.recoveryFeedEntries !== null && held.recoveryFeedEntries !== undefined)
          return await recoveryRefusal(tx, subject, held.recoveryFeedEntries);
      } else {
        if (action === 'commit') {
          if (held.count !== Number(held.lastVersion) - Number(held.predecessorVersion))
            return refuse('effects_pending');
          if (held.status === 'active') {
            const {
              rows: [recovery],
            } = await tx.execute<{ required: boolean }>(sql`
              SELECT EXISTS (SELECT 1 FROM ${accounts} WHERE id = ${subject} AND credential_import_version IS NOT NULL)
              AND EXISTS (SELECT 1 FROM ${e} WHERE intent_id = ${intentId} AND effect_kind IN (${sql.join(
                UTS_CREDENTIAL_AUTHORITY_KINDS.map(kind => sql`${kind}`),
                sql`, `
              )}))
              AND NOT EXISTS (SELECT 1 FROM ${signInMethods} WHERE account_id = ${subject}
                UNION ALL SELECT 1 FROM ${passkeyCredentials} WHERE account_id = ${subject}) AS required
            `);
            if (recovery.required) {
              const feedEntries = await containCredentialRecovery(
                tx,
                subject,
                'credential_change',
                environment,
                'credential',
                { refreshBlockedAt: true }
              );
              await tx
                .update(h)
                .set({
                  state: 'committed',
                  resolvedAt: sql`now()`,
                  savedStatus: null,
                  savedBlockedAt: null,
                  recoveryFeedEntries: storedFeedEntries(feedEntries),
                })
                .where(target);
              await tx
                .update(e)
                .set({ settledResult: sql`${e.settledResult} - 'feed_entries'` })
                .where(and(eq(e.intentId, intentId), sql`${e.settledResult} IS NOT NULL`));
              await holdAudit(tx, environment, 'committed', subject, intentId, held.lastVersion, {
                recoveryRequired: true,
              });
              return { ...refuse(UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED), feedEntries };
            }
          }
        } else if (held.count !== 0) return refuse('effects_started');
        outcome = action === 'commit' ? 'committed' : 'aborted';
        await restoreHeldAccount(tx, subject, intentId);
        await tx
          .update(h)
          .set({
            state: outcome,
            resolvedAt: sql`now()`,
            savedStatus: null,
            savedBlockedAt: null,
          })
          .where(target);
        await tx
          .update(e)
          .set({ settledResult: sql`${e.settledResult} - 'feed_entries'` })
          .where(and(eq(e.intentId, intentId), sql`${e.settledResult} IS NOT NULL`));
        await holdAudit(tx, environment, outcome, subject, intentId, held.lastVersion);
      }
      return AuthorityHoldStateSchema.parse({
        outcome,
        intent_id: intentId,
        batch_digest: input.request.batch_digest,
        applied_count: held.count,
      });
    });
  } catch (error) {
    if (error !== readinessExpired) throw error;
    return refuse('heartbeat_stale');
  }
}

/**
 * Web's cancel of an intent it reserved, for an intent whose prepare never answered a digest. No
 * hold for the intent: nothing was prepared, so Web may drop it. A prepared hold no effect has
 * touched: aborted, as an abort would. Any other state is a refusal Web keeps the intent for.
 */
export async function cancelHold(
  store: IdentityStore,
  input: { environment: UtsEnvironment; workload: string; request: AuthorityHoldCancelRequest }
): Promise<AuthorityHoldCancelAnswer> {
  const { environment, workload, request } = input;
  if (workload !== 'web')
    throw new IdentityStoreError('permanent', {
      sqlState: '22004',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  const intentId = request.intent_id.toLowerCase();
  const { subject } = request;
  return await store.transaction(async (tx): Promise<AuthorityHoldCancelAnswer> => {
    await lockSubject(tx, subject);
    const [held] = await tx
      .select({
        subject: h.subject,
        state: h.state,
        count: h.appliedCount,
        digest: h.batchDigest,
        lastVersion: h.lastVersion,
      })
      .from(h)
      .where(eq(h.intentId, intentId));
    if (!held) return { outcome: 'canceled', intent_id: intentId, subject };
    if (held.subject !== subject) return refuse('intent_conflict');
    if (held.state === 'aborted' && held.count === 0) {
      return {
        outcome: 'aborted',
        intent_id: intentId,
        batch_digest: held.digest.toString('hex'),
        applied_count: 0,
        subject,
      };
    }
    if (held.state !== 'prepared') return refuse('already_resolved');
    if (held.count !== 0) return refuse('effects_started');
    const target = and(eq(h.intentId, intentId), eq(h.subject, subject));
    await restoreHeldAccount(tx, subject, intentId);
    await tx
      .update(h)
      .set({ state: 'aborted', resolvedAt: sql`now()`, savedStatus: null, savedBlockedAt: null })
      .where(target);
    await holdAudit(tx, environment, 'aborted', subject, intentId, held.lastVersion);
    return {
      outcome: 'aborted',
      intent_id: intentId,
      batch_digest: held.digest.toString('hex'),
      applied_count: 0,
      subject,
    };
  });
}
