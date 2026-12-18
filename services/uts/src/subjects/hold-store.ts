import {
  AuthorityHoldStateSchema,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  type AuthorityHoldCancelRequest,
  type AuthorityHoldPrepare,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import {
  accounts,
  authorityHoldEffects,
  authorityHolds,
  passkeyCredentials,
  signInMethods,
  subjectOperations,
} from '../db/schema';
import { lockAccount, lockSubject } from './authority-locks';
import { authorityEffectDigest, maskHeldAccount, restoreHeldAccount } from './held-effects';
import { freshReadiness } from './readiness-store';
import type { AuthorityHoldInput } from './store';

const readinessExpired = Symbol();
const h = authorityHolds;
const e = authorityHoldEffects;

function refuse(error: Extract<AuthorityHoldAnswer, { outcome: 'refused' }>['error']) {
  return { outcome: 'refused', error } as const;
}

function holdAudit(
  tx: UtsDb,
  environment: UtsEnvironment,
  state: string,
  subject: string,
  intentId: string,
  lastVersion: string
) {
  return writeAuditEvent(tx, {
    environment,
    type: `ai.kilo.uts.authority_hold.${state}`,
    classUid: 3001,
    activityId: 99,
    accountId: subject,
    outcome: 'success',
    actor: { kind: 'workload', id: 'web' },
    attributes: { intentId, sourceVersion: Number(lastVersion) },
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
  const [prior] = await tx
    .select({
      subject: h.subject,
      state: h.state,
      count: h.appliedCount,
      digest: h.batchDigest,
      matches: sql<boolean>`${h.batchDigest} = ${digest}`,
    })
    .from(h)
    .where(eq(h.intentId, intentId));
  if (
    requireFreshHold &&
    prior?.subject !== subject &&
    (await freshReadiness(tx, environment)).length === 0
  ) {
    return refuse('heartbeat_stale');
  }
  if (prior) {
    return prior.subject === subject && prior.matches
      ? AuthorityHoldStateSchema.parse({
          outcome: prior.state,
          intent_id: intentId,
          batch_digest: prior.digest.toString('hex'),
          applied_count: prior.count,
        })
      : refuse('intent_conflict');
  }
  const [pending] = await tx
    .select({ id: h.intentId })
    .from(h)
    .where(and(eq(h.subject, subject), eq(h.state, 'prepared')));
  const opIds = effects.map(effect => effect.body.operation_id);
  const [collision] = await tx
    .select({ id: e.operationId })
    .from(e)
    .where(inArray(e.operationId, opIds))
    .unionAll(
      tx
        .select({ id: subjectOperations.operationId })
        .from(subjectOperations)
        .where(inArray(subjectOperations.operationId, opIds))
    )
    .limit(1);
  if (pending || collision) return refuse('intent_conflict');

  const [committed] = await tx
    .select({ lastVersion: h.lastVersion })
    .from(h)
    .where(and(eq(h.subject, subject), eq(h.state, 'committed')))
    .orderBy(desc(h.lastVersion))
    .limit(1);
  const a = accounts;
  const predecessorVersion = String(predecessor);
  const [account] = await tx
    .select({
      copyVersion: a.credentialImportVersion,
      versionConflict: sql<boolean>`greatest(${a.statusVersion}, ${a.emailVersion}, ${a.credentialImportVersion}) > ${predecessorVersion}::bigint`,
    })
    .from(a)
    .where(eq(a.id, subject));
  if (account?.versionConflict) return refuse('version_conflict');
  // A reconciled snapshot may advance the subject past its last held effect.
  if (
    committed &&
    committed.lastVersion !== predecessorVersion &&
    (BigInt(committed.lastVersion) > BigInt(predecessorVersion) ||
      account?.copyVersion !== predecessorVersion)
  ) {
    return refuse('version_conflict');
  }
  const accountExists = (await lockAccount(tx, subject, 'update')).length !== 0;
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
): Promise<AuthorityHoldAnswer> {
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
  try {
    return await store.transaction(async tx => {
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
        })
        .from(h)
        .where(target);
      if (!held) return refuse('intent_unknown');
      let outcome = held.state;
      if (action !== 'status') {
        if (held.state !== 'prepared') {
          if ((held.state === 'committed') !== (action === 'commit'))
            return refuse('already_resolved');
        } else {
          if (action === 'commit') {
            if (held.count !== Number(held.lastVersion) - Number(held.predecessorVersion))
              return refuse('effects_pending');
            if (held.status === 'active') {
              const {
                rows: [recovery],
              } = await tx.execute<{ required: boolean }>(sql`
                SELECT EXISTS (SELECT 1 FROM ${accounts} WHERE id = ${subject} AND credential_import_version IS NOT NULL)
                AND EXISTS (SELECT 1 FROM ${e} WHERE intent_id = ${intentId} AND effect_kind IN ('email', 'credential-removal', 'credential-reset', 'workos-relink'))
                AND NOT EXISTS (SELECT 1 FROM ${signInMethods} WHERE account_id = ${subject}
                  UNION ALL SELECT 1 FROM ${passkeyCredentials} WHERE account_id = ${subject}) AS required
              `);
              if (recovery.required) return refuse('credential_recovery_required');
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
