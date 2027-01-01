import { and, eq, lt, sql, type SQL } from 'drizzle-orm';
import {
  PLAY_INTEGRITY_DAILY_DECODE_BUDGETS,
  isKeylessAttestationType,
} from '@kilocode/uts-contracts';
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
import { ROW_MAINTENANCE_BATCH } from '../audit/row-maintenance';
import type { AppAttestKey, ClaimInput, ClaimResult, SettleInput, SettleOutcome } from './store';

const now = sql<string>`now()`;
/** The claim lease cutoff the `guard_attestation_claim` trigger enforces. */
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
/** The day Google's Play Integrity quota resets on, as the `play_decode_budget_guard` trigger reads it. */
const pacificDay = sql<string>`(now() at time zone 'America/Los_Angeles')::date`;

type ClaimRow = {
  outcome: string;
  recheck: boolean | null;
  accountId: string | null;
  publicKey: Uint8Array | null;
  signCount: string | null;
};

const MAX_CLAIM_ATTEMPTS = 2;
const NON_CLAIMED_OUTCOMES = [
  'attested',
  'browser_verified',
  'proof_required',
  'unknown_key',
  'busy',
  'refused',
  'reused',
  'invalid_grant',
] as const;
type NonClaimedOutcome = (typeof NON_CLAIMED_OUTCOMES)[number];

function isNonClaimedOutcome(outcome: string): outcome is NonClaimedOutcome {
  return (NON_CLAIMED_OUTCOMES as readonly string[]).includes(outcome);
}

function codeMatches(input: ClaimInput): SQL {
  return sql`(c.expires_at > now() and c.client_kind = 'first_party'
    and c.client_id = ${input.clientId} and c.redirect_uri = ${input.redirectUri}
    and c.code_challenge = ${input.codeChallenge}
    and c.dpop_jkt = ${bytes(input.dpopJkt)})`;
}

function claimDecision(proofType: string | null, tail: SQL): SQL {
  return sql`case
    when not b.code_found then 'invalid_grant'
    when not b.matches then
      case when b.code_status = 'consumed' then 'reused' else 'invalid_grant' end
    when b.claim_state in ('attested', 'exempt') then 'attested'
    when b.claim_state = 'refused' then 'refused'
    when b.code_status = 'consumed' then
      case when b.mobile_browser_verified and b.claim_state is null then 'reused' else 'invalid_grant' end
    when b.busy then 'busy'
    when ${proofType}::text is null then
      case when b.mobile_browser_verified and b.claim_state is null then 'browser_verified' else 'proof_required' end
    ${tail}
  end`;
}

function mapClaimRow(row: ClaimRow): ClaimResult {
  if (row.outcome === 'claimed') {
    if (row.accountId === null) {
      throw new Error('claimCodeAttestation claimed without an account');
    }
    return {
      outcome: 'claimed',
      accountId: row.accountId,
      storedKey:
        row.publicKey === null
          ? null
          : { publicKey: row.publicKey, signCount: Number(row.signCount) },
    };
  }
  if (isNonClaimedOutcome(row.outcome)) return { outcome: row.outcome };
  throw new Error(`claimCodeAttestation returned unexpected outcome ${row.outcome}`);
}

/**
 * Fresh READ COMMITTED decision read used only when the single-statement claim flagged a recheck:
 * `browser_verified`, `proof_required`, `unknown_key`, a conflicting upsert (`claimed` with no
 * upserted row), or `invalid_grant` with `consumed_recheck`. All CTEs of one statement share a
 * snapshot taken before `locked_code` waits, so they cannot see an attestation inserted by the
 * transaction that held that lock; this second, unlocked statement takes its snapshot after that
 * transaction committed.
 */
async function readClaimDecision(
  tx: UtsDb,
  input: ClaimInput,
  hash: Buffer,
  proofType: string | null,
  keyId: Buffer | null
): Promise<string> {
  const { rows } = await tx.execute<{ outcome: string }>(sql`
    select ${claimDecision(
      proofType,
      sql`when ${proofType}::text = 'app_attest_assertion'
          and not exists (select 1 from ${key} k where k.key_id = ${keyId}) then 'unknown_key'
        else 'claimable'`
    )} as outcome
    from (
      select
        (c.code_hash is not null) as code_found,
        ${codeMatches(input)} is true as matches,
        c.status::text as code_status,
        coalesce(c.mobile_browser_verified, false) as mobile_browser_verified,
        a.state::text as claim_state,
        coalesce(a.claimed_at > ${expiredLease}, false) as busy
      from (select 1) anchor
      left join ${code} c on c.code_hash = ${hash}
      left join ${claim} a on a.code_hash = ${hash}
    ) b
  `);
  const row = rows[0];
  if (!row) throw new Error('claimCodeAttestation decision returned no row');
  return row.outcome;
}

/**
 * Runs one single-statement claim inside a bounded transaction, rechecking in a fresh statement
 * only when the statement's snapshot could have missed a concurrent claim or key (a conflict,
 * missing proof, unknown key, or a matched code consumed while the claim waited on its lock). The
 * fast path remains one statement.
 */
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
  const keylessProof = proof !== null && isKeylessAttestationType(proof.type);
  if (proof && keylessProof !== (proof.keyId === null)) throw dbInputError('22004');
  const hash = bytes(input.codeHash);
  const proofType = proof?.type ?? null;
  const keyId = proof?.keyId ? bytes(proof.keyId) : null;
  for (let attempt = 0; ; attempt += 1) {
    const { rows } = await tx.execute<ClaimRow>(sql`
    with locked_code as materialized (
      select
        c.status::text as status,
        c.account_id::text as account_id,
        c.mobile_browser_verified as mobile_browser_verified,
        ${codeMatches(input)} is true as matches
      from ${code} c
      where c.code_hash = ${hash}
      for update of c
    ),
    locked_claim as materialized (
      select
        a.state::text as state,
        (a.claimed_at > ${expiredLease}) as busy
      from ${claim} a
      join locked_code c on c.matches
      where a.code_hash = ${hash}
      for update of a
    ),
    claim_base as materialized (
      select
        exists (select 1 from locked_code) as code_found,
        (select status from locked_code) as code_status,
        (select account_id from locked_code) as account_id,
        coalesce((select mobile_browser_verified from locked_code), false) as mobile_browser_verified,
        coalesce((select matches from locked_code), false) as matches,
        (select state from locked_claim) as claim_state,
        coalesce((select busy from locked_claim), false) as busy
    ),
    eligible as materialized (
      select
        b.account_id,
        ${claimDecision(proofType, sql`else 'check_key'`)} as preliminary,
        (b.matches and b.code_status = 'consumed') as consumed_recheck
      from claim_base b
    ),
    stored_key as materialized (
      select k.public_key, k.sign_count
      from ${key} k
      cross join eligible e
      where e.preliminary = 'check_key'
        and ${proofType}::text = 'app_attest_assertion'
        and k.key_id = ${keyId}
    ),
    decision as materialized (
      select
        case
          when e.preliminary = 'check_key' then
            case
              when ${proofType}::text = 'app_attest_assertion'
                and not exists (select 1 from stored_key) then 'unknown_key'
              else 'claimed'
            end
          else e.preliminary
        end as outcome,
        e.account_id,
        e.consumed_recheck
      from eligible e
    ),
    upserted as (
      insert into ${claim} (
        ${col(claim.codeHash)}, ${col(claim.attestationType)},
        ${col(claim.keyId)}, ${col(claim.claimId)}
      )
      select
        ${hash}::bytea, ${proofType}::uts.attestation_type,
        ${keyId}::bytea, ${input.claimId}::uuid
      from decision
      where outcome = 'claimed'
      on conflict on constraint code_attestations_pkey do update
      set ${col(claim.attestationType)} = excluded.attestation_type,
        ${col(claim.keyId)} = excluded.key_id,
        ${col(claim.claimId)} = excluded.claim_id,
        ${col(claim.claimedAt)} = now()
      where ${claim.state} = 'verifying'
        and ${claim.claimedAt} <= ${expiredLease}
      returning 1
    )
    select
      case
        when d.outcome = 'claimed' and not exists (select 1 from upserted) then 'busy'
        else d.outcome
      end as outcome,
      (
        d.outcome in ('browser_verified', 'proof_required', 'unknown_key')
        or (d.outcome = 'claimed' and not exists (select 1 from upserted))
        or (d.outcome = 'invalid_grant' and d.consumed_recheck)
      ) as recheck,
      d.account_id as "accountId",
      k.public_key as "publicKey",
      k.sign_count::text as "signCount"
    from decision d
    left join stored_key k on d.outcome = 'claimed'
  `);
    const row = rows[0];
    if (!row) throw new Error('claimCodeAttestation returned no row');
    if (!row.recheck) return mapClaimRow(row);
    const decision = await readClaimDecision(tx, input, hash, proofType, keyId);
    if (decision === 'claimable') {
      if (attempt + 1 < MAX_CLAIM_ATTEMPTS) continue;
      return { outcome: 'busy' };
    }
    if (isNonClaimedOutcome(decision)) return { outcome: decision };
    throw new Error(`claimCodeAttestation returned unexpected outcome ${decision}`);
  }
}

/**
 * Thrown inside the claim transaction when the Play decode budget cannot be reserved, so the
 * bounded transaction rolls back the code claim instead of committing it.
 */
export class PlayDecodeBudgetExhausted extends Error {
  override name = 'PlayDecodeBudgetExhausted';
  constructor() {
    super('the daily Play decode budget is exhausted');
  }
}

/**
 * Claims one Play Integrity code exchange and reserves its decode in one bounded transaction:
 * a non-claimed outcome reserves nothing, and a spent budget or a partial first-insert-of-day
 * race rolls the claim back so it is never committed.
 */
export async function claimPlayCodeAttestation(
  tx: UtsDb,
  input: ClaimInput,
  clientIp?: string | null
): Promise<ClaimResult> {
  const claimed = await claimCodeAttestation(tx, input);
  if (claimed.outcome !== 'claimed') return claimed;
  let reserved: boolean;
  try {
    reserved = await reservePlayDecode(tx, claimed.accountId, clientIp);
  } catch (error) {
    if (statementFailure(error)?.sqlState === '22012') throw new PlayDecodeBudgetExhausted();
    throw error;
  }
  if (!reserved) throw new PlayDecodeBudgetExhausted();
  return claimed;
}

export async function settleCodeAttestation(tx: UtsDb, input: SettleInput): Promise<SettleOutcome> {
  const { result } = input;
  requireInputs(input.environment, input.codeHash, input.claimId);
  if (result.kind === 'refused' && !/^[a-z_]{1,48}$/.test(result.reason))
    throw dbInputError('22004');
  const hash = bytes(input.codeHash);
  if (result.kind === 'released') {
    return (await releaseClaim(tx, hash, input.claimId)) ? 'released' : 'stale';
  }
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

async function releaseClaim(tx: UtsDb, hash: Buffer, claimId: string): Promise<boolean> {
  const released = await tx
    .update(claim)
    .set({ claimedAt: expiredLease, claimId: sql`gen_random_uuid()` })
    .where(and(eq(claim.codeHash, hash), eq(claim.claimId, claimId), eq(claim.state, 'verifying')))
    .returning({ codeHash: claim.codeHash });
  return released.length > 0;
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
 * its account's 5, one of its network's 20 and one of the exchange's 4,000 on today's Pacific
 * day, all or neither. False when any is spent. A reservation is never refunded, so a decode
 * that fails still counts. A request without a connecting address counts against the shared
 * unknown-network budget, never for free.
 *
 * The three budget rows are inserted or incremented in one autocommit statement, so the shared
 * daily exchange row's lock is held for no network round trip. They are touched in one global
 * order (the shared project row first, then the account rows), so a concurrent reservation that
 * does not see a just-committed row in its snapshot still cannot acquire the account row before
 * the project row and deadlock. A first-insert-of-day race that updates only some of the three
 * rows raises SQLSTATE 22012, rolling the partial write back. An autocommit caller
 * (store.drizzle) translates that rollback to false; inside an explicit transaction it propagates
 * to `claimPlayCodeAttestation`, which rolls the claim transaction back as budget exhausted.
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
          (0, 'project'::text, 'exchange'::text, ${PLAY_INTEGRITY_DAILY_DECODE_BUDGETS.utsExchange}::int),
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
    .limit(ROW_MAINTENANCE_BATCH);
  // Rechecked on the row itself: a key used between the subquery and the lock must survive, and
  // deleting it would make the retention trigger roll back the whole batch.
  const { rowCount } = await tx.delete(key).where(and(unused, sql`${key.keyId} in (${stale})`));
  return [{ kind: 'app_attest_keys', deleted: rowCount ?? 0 }];
}
