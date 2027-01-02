import { UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS, UTS_SIGNED_IN_PATH } from '@kilocode/uts-contracts';
import { type SQL, and, desc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { UtsDb } from '../../db/client';
import {
  EMAIL_CODE_OPEN_STATUSES,
  EMAIL_SIGN_IN_PURPOSES,
  emailCodeLimits,
  emailCodes,
} from '../../db/schema';
import type { EMAIL_SIGN_IN_METHODS } from '../../db/schema';
import {
  type SsoDecision,
  bytes,
  col,
  requireInputs,
  signInWithMethod,
} from '../identity-settlement';
import { consumeFlow } from '../providers/flow-store';
import type {
  EmailLinkInput,
  EmailLinkRead,
  EmailLinkResult,
  RecoveryDeadlineInput,
  ResolvedEmailSignIn,
  StartEmailInput,
  StartEmailResult,
  VerifyCodeInput,
  VerifyCodeResult,
} from '../providers/store';
import {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_START_MAX_LINKS_PER_HOUR,
  EMAIL_START_MAX_SENDS_PER_HOUR,
  RATE_DAY_AGO,
  RATE_HOUR_AGO,
  RATE_HOUR_WINDOW,
} from '../rate-limits';
import {
  accountOfEmail,
  chargeEmailCodeEntry,
  countEmailCodeFailure,
  countEmailNetworkStart,
} from '../rate-store';
import { writeCodeStopNotice, writeSignInAudit } from '../store-effects';

const now = sql<string>`now()`;
const sqlDialect = new PgDialect();
const staticSql = (fragment: SQL) => {
  const compiled = sqlDialect.sqlToQuery(fragment);
  if (compiled.params.length !== 0) {
    throw new Error('Static email sign-in SQL fragment must not contain bound parameters');
  }
  return sql.raw(compiled.sql);
};
/** The email challenge lifetime in SQL. */
const emailChallengeInterval = sql.raw(
  `make_interval(secs => ${UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS})`
);
const maxSendsPerHour = sql.raw(String(EMAIL_START_MAX_SENDS_PER_HOUR));
const maxLinksPerHour = sql.raw(String(EMAIL_START_MAX_LINKS_PER_HOUR));
const maxCodeAttempts = sql.raw(String(EMAIL_CODE_MAX_ATTEMPTS));
const signInPurposesSql = sql.raw(
  EMAIL_SIGN_IN_PURPOSES.map(purpose => `'${purpose}'::uts.email_code_purpose`).join(', ')
);

// Precompile the static SQL skeletons once at module load so each start/settlement only binds its
// runtime values instead of rebuilding and walking a large Drizzle SQL tree per request.
const START_LOCK_PREFIX = staticSql(sql`
  with locked as materialized (
    select
      ${emailCodeLimits.sentInHour} as sent_in_hour,
      ${emailCodeLimits.linksInHour} as links_in_hour,
      ${emailCodeLimits.failuresInDay} as failures_in_day,
      (${emailCodeLimits.hourStartedAt} <= ${RATE_HOUR_AGO}) as hour_expired,
      (${emailCodeLimits.dayStartedAt} <= ${RATE_DAY_AGO}) as day_expired,
      (${emailCodeLimits.status} = 'stopped' and ${emailCodeLimits.stoppedUntil} > now()) as stopped
    from ${emailCodeLimits}
    where ${emailCodeLimits.purpose} = 'sign_in' and ${emailCodeLimits.emailHash} = `);
const START_UPDATE_MID = staticSql(sql`
    for update
  ),
  computed as (
    select
      locked.failures_in_day,
      locked.hour_expired,
      locked.day_expired,
      locked.stopped,
      case when locked.hour_expired then 0 else locked.sent_in_hour end as sent,
      case when locked.hour_expired then 0 else locked.links_in_hour end as links,
      (not locked.stopped
        and (case when locked.hour_expired then 0 else locked.sent_in_hour end) >= ${maxSendsPerHour}) as stop_started
    from locked
  ),
  decided as (
    select computed.*, (not computed.stopped and not computed.stop_started) as with_code
    from computed
  ),
  updated as (
    update ${emailCodeLimits} as stored
    set
      ${col(emailCodeLimits.hourStartedAt)} = case when decided.hour_expired then now() else stored.${col(emailCodeLimits.hourStartedAt)} end,
      ${col(emailCodeLimits.sentInHour)} = case when decided.with_code then decided.sent + 1 else decided.sent end,
      ${col(emailCodeLimits.linksInHour)} = case when decided.with_code or decided.links >= ${maxLinksPerHour} then decided.links else decided.links + 1 end,
      ${col(emailCodeLimits.dayStartedAt)} = case when decided.day_expired then now() else stored.${col(emailCodeLimits.dayStartedAt)} end,
      ${col(emailCodeLimits.failuresInDay)} = case when decided.day_expired then 0 else decided.failures_in_day end,
      ${col(emailCodeLimits.status)} = case when decided.with_code then 'open'::uts.email_code_limit_status else 'stopped'::uts.email_code_limit_status end,
      ${col(emailCodeLimits.stoppedUntil)} = case when decided.with_code then null when decided.stop_started then now() + ${RATE_HOUR_WINDOW} else stored.${col(emailCodeLimits.stoppedUntil)} end
    from decided
    where stored.${col(emailCodeLimits.purpose)} = 'sign_in' and stored.${col(emailCodeLimits.emailHash)} = `);
const START_INSERT_PREFIX = staticSql(sql`
    returning 1
  ),
  signed as (
    select
      decided.with_code,
      decided.stop_started,
      (not decided.with_code and decided.links >= ${maxLinksPerHour}) as capped
    from updated
    join decided on true
  ),
  inserted as (
    insert into ${emailCodes} (${col(emailCodes.purpose)}, ${col(emailCodes.emailHash)}, ${col(emailCodes.email)}, ${col(emailCodes.linkHash)},
      ${col(emailCodes.codeHash)}, ${col(emailCodes.binderHash)}, ${col(emailCodes.returnTo)}, ${col(emailCodes.turnstilePassed)},
      ${col(emailCodes.expiresAt)}, ${col(emailCodes.mailboxRecovery)})
    select `);
const START_INSERT_SUFFIX = staticSql(sql`
    from signed
    where not signed.capped
    returning ${emailCodes.id}, ${emailCodes.expiresAt}
  )
  select
    signed.with_code,
    signed.stop_started,
    signed.capped,
    inserted.id,
    inserted.expires_at
  from signed
  left join inserted on true`);
const START_COLD_INSERT_PREFIX = staticSql(sql`
  insert into ${emailCodeLimits} (${col(emailCodeLimits.purpose)}, ${col(emailCodeLimits.emailHash)}, ${col(emailCodeLimits.hourStartedAt)}, ${col(emailCodeLimits.dayStartedAt)})
  values ('sign_in', `);
const START_COLD_INSERT_SUFFIX = staticSql(sql`, now(), now())
  on conflict (${col(emailCodeLimits.purpose)}, ${col(emailCodeLimits.emailHash)}) do nothing`);

// The materialized aggregate CTE always yields one row, so the limit row is locked before the
// code update even when the mailbox has no limit row yet.
const SETTLE_LOCK_PREFIX = staticSql(sql`
  with locked as materialized (
    select 1
    from ${emailCodeLimits}
    where ${emailCodeLimits.purpose} = 'sign_in' and ${emailCodeLimits.emailHash} = `);
const SETTLE_UNDELIVERED_MID = staticSql(sql`
    for update
  ),
  limit_lock as (select count(*) as n from locked)
  update ${emailCodes} as code
  set
    ${col(emailCodes.status)} = 'exhausted'::uts.email_code_status,
    ${col(emailCodes.attempts)} = ${maxCodeAttempts}
  from limit_lock
  where limit_lock.n >= 0
    and code.${col(emailCodes.purpose)} in (${signInPurposesSql})
    and code.${col(emailCodes.emailHash)} = `);
const SETTLE_UNDELIVERED_ID = staticSql(sql`
    and code.${col(emailCodes.status)} = 'pending'::uts.email_code_status
    and code.${col(emailCodes.codeHash)} is not null
    and code.${col(emailCodes.id)} = `);
const SETTLE_UNDELIVERED_SUFFIX = sql.raw('::uuid');
const SETTLE_DELIVERED_MID = staticSql(sql`
    for update
  ),
  limit_lock as (select count(*) as n from locked),
  settled as (
    select
      ${emailCodes.createdAt} as created_at,
      ${emailCodes.id} as id,
      ${emailCodes.purpose} as purpose
    from ${emailCodes}
    where ${emailCodes.id} = `);
const SETTLE_DELIVERED_HASH = staticSql(sql`::uuid
  )
  update ${emailCodes} as code
  set
    ${col(emailCodes.status)} = 'exhausted'::uts.email_code_status,
    ${col(emailCodes.attempts)} = ${maxCodeAttempts}
  from limit_lock, settled
  where limit_lock.n >= 0
    and code.${col(emailCodes.purpose)} = settled.purpose
    and code.${col(emailCodes.emailHash)} = `);
const SETTLE_DELIVERED_SUFFIX = staticSql(sql`
    and code.${col(emailCodes.status)} = 'pending'::uts.email_code_status
    and code.${col(emailCodes.codeHash)} is not null
    and (code.${col(emailCodes.createdAt)}, code.${col(emailCodes.id)}) < (settled.created_at, settled.id)`);

const emailProjection = {
  email: emailCodes.email,
  binderHash: emailCodes.binderHash,
  returnTo: emailCodes.returnTo,
  turnstilePassed: emailCodes.turnstilePassed,
  mailboxRecovery: emailCodes.mailboxRecovery,
};
const EmailProofSchema = z.object({
  email: z.string(),
  returnTo: z.string(),
  turnstilePassed: z.boolean(),
  mailboxRecovery: z.string().nullable(),
});
const EmailLinkSchema = EmailProofSchema.extend({ binderHash: z.instanceof(Uint8Array) });

export async function startEmail(tx: UtsDb, input: StartEmailInput): Promise<StartEmailResult> {
  requireInputs(
    input.email,
    input.emailHash,
    input.sendLimitHash,
    input.linkHash,
    input.codeHash,
    input.binderHash,
    input.returnTo
  );
  // Every start charges its network's durable 30 an hour (migration
  // `network_email_sign_in_starts`): a capped network writes no limit row, stops no codes and
  // mails nothing. The native endpoint counts this only after the device proof passed, so a
  // failed proof never spends a send.
  const counted = await countEmailNetworkStart(tx, input.clientIp);
  if (!counted.allowed) {
    return { outcome: 'rate_limited', retryAfterSeconds: counted.retryAfterSeconds };
  }
  const recovery = input.recovery;
  if (
    recovery &&
    (recovery.expiresAt.getTime() <= Date.now() ||
      !(await consumeFlow(
        tx,
        recovery.stateHash,
        recovery.binderHash,
        recovery.provider,
        'sign_in'
      )))
  )
    return { outcome: 'invalid_recovery' };

  const hash = bytes(input.emailHash);
  const limitHash = bytes(input.sendLimitHash);
  const linkHash = bytes(input.linkHash);
  const codeHash = bytes(input.codeHash);
  const binderHash = bytes(input.binderHash);
  const purpose = recovery ? 'mailbox_recovery' : 'sign_in';
  const deadline = recovery?.expiresAt.toISOString() ?? null;
  // One update-first statement locks the limit row, applies its window/stop transition, and
  // stores the start's code row while the lock is held. The insert only reads the updated
  // limit row, so `uts_app`'s column-level grants and both mailbox triggers still apply.
  const statement = sql`${START_LOCK_PREFIX}${limitHash}${START_UPDATE_MID}${limitHash}${START_INSERT_PREFIX}${purpose}::uts.email_code_purpose, ${hash}::bytea, ${input.email}::text, ${linkHash}::bytea, case when signed.with_code then ${codeHash}::bytea else null end, ${binderHash}::bytea, ${input.returnTo}::text, ${input.turnstilePassed}::boolean, least(now() + ${emailChallengeInterval}, ${deadline}::timestamptz), ${recovery?.sealed ?? null}::text${START_INSERT_SUFFIX}`;
  type StartRow = {
    with_code: boolean;
    stop_started: boolean;
    capped: boolean;
    id: string | null;
    expires_at: string | null;
  };
  let { rows } = await tx.execute<StartRow>(statement);
  if (rows.length === 0) {
    // A mailbox's first start has no limit row to lock yet; create it without overwriting a
    // concurrent insert, then rerun the update-first statement so the transition still applies.
    await tx.execute(sql`${START_COLD_INSERT_PREFIX}${limitHash}${START_COLD_INSERT_SUFFIX}`);
    ({ rows } = await tx.execute<StartRow>(statement));
  }
  const row = rows[0];
  if (row.stop_started) {
    const holder = await accountOfEmail(tx, input.email);
    if (holder) await writeCodeStopNotice(tx, input.environment, holder.id, 'code_cap');
  }
  if (row.capped || row.id === null || row.expires_at === null) return { outcome: 'send_limited' };
  return {
    outcome: 'stored',
    id: row.id,
    withCode: row.with_code,
    expiresAt: new Date(row.expires_at),
  };
}

/**
 * Settles one start after its mailer answered. The start itself no longer exhausts the
 * address's earlier codes: only a delivered replacement of the same purpose supersedes them, so a failed resend
 * leaves the code already in the user's inbox valid. An undelivered start exhausts only its
 * own row. The limit row lock `startEmail` and `verifyEmailCode` take first keeps this ordered
 * against a concurrent start or entry for the same address.
 */
export async function settleEmailStart(
  tx: UtsDb,
  input: { emailHash: Uint8Array; sendLimitHash: Uint8Array; id: string; delivered: boolean }
): Promise<void> {
  const hash = bytes(input.emailHash);
  const limitHash = bytes(input.sendLimitHash);
  if (!input.delivered) {
    await tx.execute(
      sql`${SETTLE_LOCK_PREFIX}${limitHash}${SETTLE_UNDELIVERED_MID}${hash}${SETTLE_UNDELIVERED_ID}${input.id}${SETTLE_UNDELIVERED_SUFFIX}`
    );
    return;
  }
  // Only rows strictly older than the settled start are superseded: two delivered starts whose
  // settlements overlap must never exhaust each other, whatever order they land in.
  await tx.execute(
    sql`${SETTLE_LOCK_PREFIX}${limitHash}${SETTLE_DELIVERED_MID}${input.id}${SETTLE_DELIVERED_HASH}${hash}${SETTLE_DELIVERED_SUFFIX}`
  );
}

export async function readRecoveryDeadline(tx: UtsDb, input: RecoveryDeadlineInput) {
  if (input.binderHashes.length === 0) return undefined;
  const c = emailCodes;
  const [row] = await tx
    .select({ expiresAt: c.expiresAt })
    .from(c)
    .where(
      and(
        eq(c.emailHash, bytes(input.emailHash)),
        eq(c.purpose, 'mailbox_recovery'),
        inArray(
          c.binderHash,
          input.binderHashes.map(hash => bytes(hash))
        ),
        eq(c.status, 'pending'),
        isNotNull(c.codeHash),
        gt(c.expiresAt, now)
      )
    )
    .orderBy(desc(c.createdAt))
    .limit(1);
  return row === undefined ? undefined : new Date(row.expiresAt);
}

/**
 * Consumes an open deferred email challenge in the caller's transaction. Conditional on the
 * challenge still being open for a sign-in purpose, unexpired, and (for codes) carrying a code
 * hash, so a concurrent settlement lets at most one caller win.
 */
export async function consumeEmailChallenge(
  tx: UtsDb,
  id: string,
  method: (typeof EMAIL_SIGN_IN_METHODS)[number]
): Promise<boolean> {
  const consumed = await tx
    .update(emailCodes)
    .set({ status: 'consumed', consumedAt: now })
    .where(
      and(
        eq(emailCodes.id, id),
        inArray(emailCodes.purpose, EMAIL_SIGN_IN_PURPOSES),
        method === 'email_code'
          ? eq(emailCodes.status, 'pending')
          : inArray(emailCodes.status, EMAIL_CODE_OPEN_STATUSES),
        method === 'email_code' ? isNotNull(emailCodes.codeHash) : undefined,
        gt(emailCodes.expiresAt, now)
      )
    )
    .returning({ id: emailCodes.id });
  return consumed.length > 0;
}

export async function verifyEmailCode(
  tx: UtsDb,
  input: VerifyCodeInput,
  sso: SsoDecision
): Promise<VerifyCodeResult> {
  requireInputs(
    input.environment,
    input.emailHash,
    input.sendLimitHash,
    input.codeHash,
    input.sessionTokenHash
  );
  const ip = input.network.clientIp;
  const hash = bytes(input.emailHash);
  const limitHash = bytes(input.sendLimitHash);
  const l = emailCodeLimits;
  // Lock the mailbox's limit row before its codes, the order `startEmail` uses. Reading the stop
  // state under this lock keeps a wrong entry that stops the mailbox and a concurrent start from
  // taking the two rows in opposite orders, which would deadlock them. No row means no code was
  // ever started for this address. The row is keyed by the send-limit address (`+tag` stripped).
  const [limit] = await tx
    .select({ stopped: sql<boolean>`(${l.status} = 'stopped' and ${l.stoppedUntil} > now())` })
    .from(l)
    .where(and(eq(l.purpose, 'sign_in'), eq(l.emailHash, limitHash)))
    .for('update');
  // The stop is answered only after this entry's network charge below: an entry against a
  // stopped mailbox still spends one of its network's wrong-code entries, never a free probe.
  const stopped = limit?.stopped === true;

  const c = emailCodes;
  // A resend whose mail is still in flight (or failed) leaves the earlier code pending beside
  // the new one, so the entered code is matched against the address's recent pending codes,
  // newest first; a wrong entry counts against every code it was compared with.
  const pending = await tx
    .select({
      id: c.id,
      ...emailProjection,
      codeHash: c.codeHash,
      attempts: c.attempts,
      expiresAt: c.expiresAt,
      correct: eq(c.codeHash, bytes(input.codeHash)),
    })
    .from(c)
    .where(
      and(
        eq(c.emailHash, hash),
        eq(c.purpose, input.purpose ?? 'sign_in'),
        input.purpose === 'mailbox_recovery'
          ? inArray(
              c.binderHash,
              input.binderHashes.map(hash => bytes(hash))
            )
          : undefined,
        eq(c.status, 'pending'),
        // A link-only row (no code) never counts as the pending code a wrong guess is charged
        // against: it would swallow the attempt accounting of an older live code.
        isNotNull(c.codeHash),
        gt(c.expiresAt, now)
      )
    )
    .orderBy(desc(c.createdAt))
    .limit(5)
    .for('update');
  const row = pending.find(entry => entry.correct && entry.codeHash !== null) ?? pending[0];
  const correct = Boolean(row?.correct) && row?.codeHash !== null;
  // Every entry is charged to its network before it is answered: a miss and a wrong guess keep
  // the charge, and a correct code only proves the network is under its cap. Concurrent entries
  // serialize on the network's counter row, so none compares a guess past the cap for free.
  // An entry against a stopped mailbox always spends a failure slot (never rolled back on a match).
  if (!(await chargeEmailCodeEntry(tx, ip, !stopped && correct)))
    return { outcome: 'network_limited' };
  if (stopped) return { outcome: 'codes_stopped', bound: false };
  if (!row || row.codeHash === null)
    return { outcome: 'invalid_code', entriesLeft: 0, returnTo: null, bound: false };
  // Only the browser that started this email follows its stored return path: a start from
  // another browser may name an authorization request or a device code of its own choosing.
  const rowBinderHash = row.binderHash;
  const bound =
    rowBinderHash !== null &&
    input.binderHashes.some(binderHash => bytes(binderHash).equals(rowBinderHash));
  const proof = EmailProofSchema.parse({
    ...row,
    returnTo: bound ? row.returnTo : input.unboundReturnTo,
  });
  if (!correct) {
    const attempts = row.attempts + 1;
    const entriesLeft = EMAIL_CODE_MAX_ATTEMPTS - attempts;
    // The guess was compared with every pending code fetched here, so every one of them spends
    // an attempt: an older code never keeps guesses the newest code's count does not see.
    for (const compared of pending) {
      if (compared.codeHash === null) continue;
      const comparedAttempts = compared.attempts + 1;
      await tx
        .update(c)
        .set({
          attempts: comparedAttempts,
          status: comparedAttempts >= EMAIL_CODE_MAX_ATTEMPTS ? 'exhausted' : 'pending',
        })
        .where(eq(c.id, compared.id));
    }
    const stoppedNow = await countEmailCodeFailure(
      tx,
      input.environment,
      limitHash,
      hash,
      proof.email
    );
    const holder = await accountOfEmail(tx, proof.email);
    if (holder) {
      const reason = stoppedNow
        ? 'codes_stopped'
        : entriesLeft === 0
          ? 'code_locked'
          : 'wrong_code';
      await writeSignInAudit(
        tx,
        input.environment,
        'ai.kilo.uts.sign_in.denied',
        3002,
        1,
        'denied',
        reason,
        holder.id,
        { method: 'email_code', reason, entriesLeft }
      );
    }
    // The entry that activates the mailbox stop answers the stop itself, so the app offers the
    // emailed link or another method on the same attempt.
    if (stoppedNow) return { outcome: 'codes_stopped', bound };
    return entriesLeft === 0
      ? { outcome: 'code_locked', returnTo: proof.returnTo, bound }
      : {
          outcome: 'invalid_code',
          entriesLeft,
          returnTo: proof.returnTo,
          bound,
          ...(bound && proof.mailboxRecovery !== null
            ? { recoveryDeadline: new Date(row.expiresAt) }
            : {}),
        };
  }
  if (proof.mailboxRecovery !== null && (!bound || !input.redeemOnly))
    return { outcome: 'invalid_code', entriesLeft: 0, returnTo: null, bound: false };
  const deferConsume = input.redeemOnly === true && input.deferConsume === true;
  if (!deferConsume)
    await tx.update(c).set({ status: 'consumed', consumedAt: now }).where(eq(c.id, row.id));
  if (input.redeemOnly)
    return {
      outcome: 'redeemed_email',
      email: proof.email,
      returnTo: proof.returnTo,
      turnstilePassed: proof.turnstilePassed,
      bound,
      ...(proof.mailboxRecovery === null ? {} : { mailboxRecovery: proof.mailboxRecovery }),
      ...(deferConsume ? { challengeId: row.id } : {}),
    };
  return finishEmailSignIn(tx, input, proof, 'email_code', undefined, sso);
}

function emailLinkFilter(hash: Uint8Array, includeRecovery: boolean) {
  return and(
    eq(emailCodes.linkHash, bytes(hash)),
    includeRecovery
      ? inArray(emailCodes.purpose, EMAIL_SIGN_IN_PURPOSES)
      : eq(emailCodes.purpose, 'sign_in'),
    inArray(emailCodes.status, EMAIL_CODE_OPEN_STATUSES),
    gt(emailCodes.expiresAt, now)
  );
}

export async function readEmailLink(tx: UtsDb, hash: Uint8Array): Promise<EmailLinkRead> {
  const [code] = await tx
    .select(emailProjection)
    .from(emailCodes)
    .where(emailLinkFilter(hash, true));
  if (!code) return null;
  const { mailboxRecovery, ...proof } = EmailLinkSchema.parse(code);
  return mailboxRecovery === null ? proof : { ...proof, recovery: true };
}

export async function completeEmailLink(
  tx: UtsDb,
  input: EmailLinkInput,
  sso: SsoDecision
): Promise<EmailLinkResult> {
  requireInputs(input.environment, input.linkHash, input.otherBrowser, input.sessionTokenHash);
  const [row] = await tx
    .select({ ...emailProjection, id: emailCodes.id })
    .from(emailCodes)
    .where(emailLinkFilter(input.linkHash, input.redeemOnly === true))
    .for('update');
  if (!row) return { outcome: 'invalid_link' };
  const proof = EmailLinkSchema.parse(row);
  const bound = input.binderHash !== null && bytes(proof.binderHash).equals(input.binderHash);
  if (proof.mailboxRecovery !== null && (!bound || !input.redeemOnly))
    return { outcome: 'invalid_link' };
  if (!input.otherBrowser && !bound) {
    return { outcome: 'confirm_other_browser', email: proof.email, returnTo: proof.returnTo };
  }
  // A link confirmed in another browser never follows the starter's stored return path (it may
  // name that browser's device code): it lands on the signed-in path, as an unbound code entry
  // does instead of its start's path.
  const returnTo = bound ? proof.returnTo : UTS_SIGNED_IN_PATH;
  const deferConsume = input.redeemOnly === true && input.deferConsume === true;
  if (!deferConsume)
    await tx
      .update(emailCodes)
      .set({ status: 'consumed', consumedAt: now })
      .where(eq(emailCodes.id, row.id));
  if (input.redeemOnly)
    return {
      outcome: 'redeemed_email',
      email: proof.email,
      returnTo,
      turnstilePassed: proof.turnstilePassed,
      bound,
      ...(proof.mailboxRecovery === null ? {} : { mailboxRecovery: proof.mailboxRecovery }),
      ...(deferConsume ? { challengeId: row.id } : {}),
    };
  return finishEmailSignIn(tx, input, { ...proof, returnTo }, 'email_link', undefined, sso);
}

export async function finishEmailSignIn(
  tx: UtsDb,
  input: Pick<
    ResolvedEmailSignIn,
    | 'environment'
    | 'sessionTokenHash'
    | 'replacedSessionTokenHash'
    | 'network'
    | 'provenAuthTime'
    | 'recoveryObservedAt'
  >,
  proof: { email: string; returnTo: string },
  method: (typeof EMAIL_SIGN_IN_METHODS)[number],
  expectedAccount: string | undefined,
  sso: SsoDecision
) {
  const result = await signInWithMethod(
    tx,
    input,
    {
      provider: 'email',
      subject: proof.email,
      email: proof.email,
      connectionId: null,
      workosOrganizationId: null,
    },
    method,
    expectedAccount,
    sso,
    null,
    null
  );
  return result.outcome === 'signed_in'
    ? {
        ...result,
        signedIn: { ...result.signedIn, methodLinked: false },
        returnTo: proof.returnTo,
      }
    : { ...result, returnTo: proof.returnTo };
}
