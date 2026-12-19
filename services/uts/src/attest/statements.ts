import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { auditClientId } from '../audit/write';
import { statementFailure, type UtsDb } from '../db/client';
import {
  appAttestKeys,
  authorizationCodes,
  codeAttestations,
  playDecodeBudget,
} from '../db/schema';
import { bytes, col, dbInputError, requireInputs } from '../signin/identity-settlement';
import { clientNetwork } from '../signin/rate-store';
import { writeSignInAudit } from '../signin/store-effects';
import type { AppAttestKey, ClaimInput, ClaimResult, SettleInput, SettleOutcome } from './store';

const now = sql<string>`now()`;
const expiredLease = sql<string>`now() - interval '15 seconds'`;
const claim = codeAttestations;
const code = authorizationCodes;
const key = appAttestKeys;
const budget = playDecodeBudget;
/** The Play Integrity decodes one account's code exchanges may spend on one Pacific day. */
const ACCOUNT_PLAY_DECODES_PER_DAY = 5;
/**
 * The Play Integrity decodes one client network's code exchanges may spend on one Pacific day,
 * counted as an `account`-scope budget row keyed by the network, so no second budget table is
 * needed. It bounds how fast one network can drain the project budget across many accounts.
 */
const NETWORK_PLAY_DECODES_PER_DAY = 20;
/**
 * The Play Integrity decodes every code exchange together may spend on one Pacific day: half of
 * Google's default 10,000, beside the email start's own 5,000 (`email_start_play_decode_budget`).
 */
const EXCHANGE_PLAY_DECODES_PER_DAY = 5000;
/** The day Google's Play Integrity quota resets on, as the `play_decode_budget_guard` trigger reads it. */
const pacificDay = sql<string>`(now() at time zone 'America/Los_Angeles')::date`;

export async function claimCodeAttestation(tx: UtsDb, input: ClaimInput): Promise<ClaimResult> {
  requireInputs(
    input.codeHash,
    input.clientId,
    input.redirectUri,
    input.codeChallenge,
    input.dpopJkt,
    input.claimId
  );
  const { proof } = input;
  const keylessProof =
    proof !== null && (proof.type === 'play_integrity' || proof.type === 'e2e_ed25519');
  if (proof && keylessProof !== (proof.keyId === null)) throw dbInputError('22004');
  const hash = bytes(input.codeHash);
  const [storedCode] = await tx
    .select({
      status: code.status,
      accountId: code.accountId,
      matches: sql<boolean>`
    (${code.expiresAt} > now() and ${code.clientKind} = 'first_party' and ${code.clientId} = ${input.clientId}
      and ${code.redirectUri} = ${input.redirectUri} and ${code.codeChallenge} = ${input.codeChallenge}
      and ${code.dpopJkt} = ${bytes(input.dpopJkt)}) is true`,
    })
    .from(code)
    .where(eq(code.codeHash, hash))
    .for('update');
  if (!storedCode) return { outcome: 'invalid_grant' };
  if (!storedCode.matches)
    return { outcome: storedCode.status === 'consumed' ? 'reused' : 'invalid_grant' };

  const [existing] = await tx
    .select({ state: claim.state, busy: gt(claim.claimedAt, expiredLease) })
    .from(claim)
    .where(eq(claim.codeHash, hash))
    .for('update');
  if (existing?.state === 'attested' || existing?.state === 'exempt')
    return { outcome: 'attested' };
  if (existing?.state === 'refused') return { outcome: 'refused' };
  if (storedCode.status === 'consumed') return { outcome: 'invalid_grant' };
  if (existing?.busy) return { outcome: 'busy' };
  if (!proof) return { outcome: 'proof_required' };

  const keyId = proof.keyId === null ? null : bytes(proof.keyId);
  let storedKey: Extract<ClaimResult, { outcome: 'claimed' }>['storedKey'] = null;
  if (proof.type === 'app_attest_assertion') {
    const [stored] = await tx
      .select({ publicKey: key.publicKey, signCount: key.signCount })
      .from(key)
      .where(eq(key.keyId, sql`${keyId}`));
    if (!stored) return { outcome: 'unknown_key' };
    storedKey = { publicKey: stored.publicKey, signCount: Number(stored.signCount) };
  }
  await tx.execute(sql`
    insert into ${claim} (${col(claim.codeHash)}, ${col(claim.attestationType)}, ${col(claim.keyId)}, ${col(claim.claimId)})
    values (${hash}, ${proof.type}, ${keyId}, ${input.claimId})
    on conflict on constraint code_attestations_pkey do update
    set ${col(claim.attestationType)} = excluded.attestation_type, ${col(claim.keyId)} = excluded.key_id,
    ${col(claim.claimId)} = excluded.claim_id, ${col(claim.claimedAt)} = now()
  `);
  return { outcome: 'claimed', accountId: storedCode.accountId, storedKey };
}

export async function settleCodeAttestation(tx: UtsDb, input: SettleInput): Promise<SettleOutcome> {
  const { result } = input;
  requireInputs(input.environment, input.codeHash, input.claimId);
  if (result.kind === 'refused' && !/^[a-z_]{1,48}$/.test(result.reason))
    throw dbInputError('22004');
  const hash = bytes(input.codeHash);
  const [existing] = await tx
    .select({
      state: claim.state,
      claimId: claim.claimId,
      type: claim.attestationType,
      keyId: claim.keyId,
    })
    .from(claim)
    .where(eq(claim.codeHash, hash))
    .for('update');
  if (!existing || existing.claimId !== input.claimId || existing.state !== 'verifying')
    return 'stale';
  if (result.kind === 'released') {
    await releaseClaim(tx, hash, input.claimId);
    return 'released';
  }

  let refusal = result.kind === 'refused' ? result.reason : null;
  if (result.kind === 'attested') {
    const { publicKey, signCount } = result;
    if (existing.type === 'app_attest_key') {
      if (publicKey === null || signCount !== null) throw dbInputError('22004');
      const inserted = await tx.execute(sql`
        insert into ${key} (${col(key.keyId)}, ${col(key.publicKey)}, ${col(key.signCount)}, ${col(key.lastCodeHash)})
        values (${existing.keyId}, ${bytes(publicKey)}, 0, ${hash}) on conflict on constraint app_attest_keys_pkey do nothing
        returning ${key.keyId}
      `);
      if (inserted.rowCount === 0) {
        await releaseClaim(tx, hash, input.claimId);
        return 'key_known';
      }
    } else if (existing.type === 'app_attest_assertion') {
      if (publicKey !== null || signCount === null) throw dbInputError('22004');
      const count = String(signCount);
      const updated = await tx
        .update(key)
        .set({ signCount: count, lastCodeHash: sql`${hash}` })
        .where(and(eq(key.keyId, sql`${existing.keyId}`), lt(key.signCount, count)))
        .returning({ id: key.keyId });
      if (updated.length === 0) refusal = 'counter_not_increased';
    } else if (publicKey !== null || signCount !== null) {
      throw dbInputError('22004');
    }
  }
  const outcome = refusal === null ? 'attested' : 'refused';
  await tx
    .update(claim)
    .set({ state: outcome, settledAt: now })
    .where(and(eq(claim.codeHash, hash), eq(claim.claimId, input.claimId)));
  if (refusal !== null) {
    const [owner] = await tx
      .select({ accountId: code.accountId, clientId: code.clientId })
      .from(code)
      .where(eq(code.codeHash, hash));
    // A refused Play verdict stops this account's decode spending for the rest of the Pacific
    // day: exhaust its five-decode budget (each row may only rise by one per statement).
    if (existing.type === 'play_integrity') {
      while (await countPlayDecode(tx, 'account', owner.accountId, ACCOUNT_PLAY_DECODES_PER_DAY)) {
        // Each counted decode raises the account row by one until the cap refuses it.
      }
    }
    await writeSignInAudit(
      tx,
      input.environment,
      'ai.kilo.uts.token.denied',
      6003,
      1,
      'denied',
      'attestation refused',
      owner.accountId,
      {
        grantType: 'authorization_code',
        clientId: await auditClientId(owner.clientId),
        claimId: input.claimId,
        codeRef: hash.toString('base64url').slice(0, 8),
        attestationType: existing.type,
        reason: refusal,
      }
    );
  }
  return outcome;
}

async function releaseClaim(tx: UtsDb, hash: Buffer, claimId: string) {
  await tx
    .update(claim)
    .set({ claimedAt: expiredLease, claimId: sql`gen_random_uuid()` })
    .where(and(eq(claim.codeHash, hash), eq(claim.claimId, claimId)));
}

/** Counts one decode against one budget row of today's Pacific day; false once it holds `cap`. */
async function countPlayDecode(
  tx: UtsDb,
  scope: 'account' | 'project',
  budgetKey: string,
  cap: number
): Promise<boolean> {
  const rows = await tx
    .insert(budget)
    .values({ scope, key: budgetKey, day: pacificDay, decodes: 1 })
    .onConflictDoUpdate({
      target: [budget.scope, budget.key, budget.day],
      set: { decodes: sql`${budget.decodes} + 1` },
      setWhere: sql`${budget.decodes} < ${cap}`,
    })
    .returning({ decodes: budget.decodes });
  return rows.length !== 0;
}

/**
 * Reserves one Play Integrity decode for a claimed code exchange before Google is asked: one of
 * its account's 5, one of its network's 20 and one of the exchange's 5,000 on today's Pacific
 * day, all or neither. False when any is spent. A reservation is never refunded, so a decode
 * that fails still counts. A request without a connecting address counts against the shared
 * unknown-network budget, never for free.
 *
 * The three budget rows are inserted or incremented in one autocommit statement, so the shared
 * daily exchange row's lock is held for no network round trip. They are touched in one global
 * order (the shared project row first, then the account rows), so a concurrent reservation that
 * does not see a just-committed row in its snapshot still cannot acquire the account row before
 * the project row and deadlock. A first-insert-of-day race that updates only some of the three
 * rows raises SQLSTATE 22012, rolling the partial write back. Only an autocommit caller
 * (store.drizzle) translates that rollback to false; inside an explicit transaction it propagates,
 * so the transaction aborts rather than swallowing it.
 */
export async function reservePlayDecode(
  tx: UtsDb,
  accountId: string,
  clientIp?: string | null,
  autocommit = false
): Promise<boolean> {
  requireInputs(accountId);
  const networkKey =
    clientIp === null || clientIp === undefined
      ? sql<string>`'network:0.0.0.0/32'`
      : sql<string>`'network:' || ${clientNetwork(clientIp)}::text`;
  try {
    const { rows } = await tx.execute(sql`
      WITH wanted(tier, scope, key, cap) AS (
        VALUES
          (0, 'project'::text, 'exchange'::text, ${EXCHANGE_PLAY_DECODES_PER_DAY}::int),
          (1, 'account'::text, ${accountId}::text, ${ACCOUNT_PLAY_DECODES_PER_DAY}::int),
          (1, 'account'::text, ${networkKey}, ${NETWORK_PLAY_DECODES_PER_DAY}::int)
      ),
      budget_day AS (
        SELECT ${pacificDay} AS day
      ),
      allowed AS MATERIALIZED (
        SELECT NOT EXISTS (
          SELECT 1
          FROM wanted w
          JOIN ${budget} b
            ON b.${col(budget.scope)} = w.scope AND b.${col(budget.key)} = w.key
            AND b.${col(budget.day)} = (SELECT day FROM budget_day)
          WHERE b.${col(budget.decodes)} >= w.cap
        ) AS ok
      ),
      upserted AS (
        INSERT INTO ${budget} (
          ${col(budget.scope)}, ${col(budget.key)}, ${col(budget.day)}, ${col(budget.decodes)}
        )
        SELECT w.scope, w.key, d.day, 1
        FROM wanted w CROSS JOIN budget_day d
        WHERE (SELECT ok FROM allowed)
        ORDER BY w.tier, w.scope, w.key
        ON CONFLICT ON CONSTRAINT play_decode_budget_pkey DO UPDATE
        SET ${col(budget.decodes)} = ${budget.decodes} + 1
        WHERE ${budget.decodes} < (
          SELECT w.cap FROM wanted w WHERE w.scope = excluded.scope AND w.key = excluded.key
        )
        RETURNING 1
      )
      SELECT count(*)::int / CASE WHEN count(*) IN (0, 3) THEN 1 ELSE 0 END AS reserved
      FROM upserted
    `);
    return Number((rows[0] as { reserved?: unknown } | undefined)?.reserved) === 3;
  } catch (error) {
    if (autocommit && statementFailure(error)?.sqlState === '22012') return false;
    throw error;
  }
}

/**
 * The App Attest key an assertion names, as the native email start reads it. Null when UTS holds
 * no key with that id, which the start answers as `attestation_required`.
 */
export async function readAppAttestKey(tx: UtsDb, keyId: Uint8Array): Promise<AppAttestKey | null> {
  requireInputs(keyId);
  const [stored] = await tx
    .select({ publicKey: key.publicKey, signCount: key.signCount })
    .from(key)
    .where(eq(key.keyId, bytes(keyId)));
  return stored ? { publicKey: stored.publicKey, signCount: Number(stored.signCount) } : null;
}

/** Stores one verified App Attest key; `key_known` when UTS holds its id already. */
export async function registerAppAttestKey(
  tx: UtsDb,
  input: { keyId: Uint8Array; publicKey: Uint8Array }
): Promise<'registered' | 'key_known'> {
  requireInputs(input.keyId, input.publicKey);
  const inserted = await tx.execute(sql`
    insert into ${key} (${col(key.keyId)}, ${col(key.publicKey)}, ${col(key.signCount)})
    values (${bytes(input.keyId)}, ${bytes(input.publicKey)}, 0)
    on conflict on constraint app_attest_keys_pkey do nothing
    returning ${key.keyId}
  `);
  return inserted.rowCount === 0 ? 'key_known' : 'registered';
}

/**
 * Advances one key's sign counter; false when the presented counter did not increase. The
 * `app_attest_key_counter_stamp` trigger stamps `last_used_at` (migration 0030 revoked its write
 * from the app login).
 */
export async function advanceAppAttestKey(
  tx: UtsDb,
  input: { keyId: Uint8Array; signCount: number }
): Promise<boolean> {
  requireInputs(input.keyId);
  const count = String(input.signCount);
  const advanced = await tx
    .update(key)
    .set({ signCount: count })
    .where(and(eq(key.keyId, bytes(input.keyId)), lt(key.signCount, count)))
    .returning({ keyId: key.keyId });
  return advanced.length !== 0;
}

export async function maintainAttestationRows(tx: UtsDb) {
  const unused = lt(key.lastUsedAt, sql`now() - interval '400 days'`);
  const stale = tx
    .select({ keyId: key.keyId })
    .from(key)
    .where(unused)
    .orderBy(key.lastUsedAt)
    .limit(5000);
  // Rechecked on the row itself: a key used between the subquery and the lock must survive, and
  // deleting it would make the retention trigger roll back the whole batch.
  const { rowCount } = await tx.delete(key).where(and(unused, sql`${key.keyId} in (${stale})`));
  return [{ kind: 'app_attest_keys', deleted: rowCount ?? 0 }];
}
