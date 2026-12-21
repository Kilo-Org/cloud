import { UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS, UTS_SIGNED_IN_PATH } from '@kilocode/uts-contracts';
import { and, desc, eq, gt, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../../db/client';
import { EMAIL_SIGN_IN_PURPOSES, emailCodeLimits, emailCodes } from '../../db/schema';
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
  EMAIL_CODE_ATTEMPT_LIMIT,
  EMAIL_HOURLY_LINK_LIMIT,
  EMAIL_HOURLY_SEND_LIMIT,
  HOUR_WINDOW,
  dayAgo,
  hourAgo,
} from '../../rate-limits';
import {
  accountOfEmail,
  chargeEmailCodeEntry,
  countEmailCodeFailure,
  countEmailNetworkStart,
} from '../rate-store';
import { writeCodeStopNotice, writeSignInAudit } from '../store-effects';

const now = sql<string>`now()`;
/** The email challenge lifetime in SQL. */
const emailChallengeInterval = sql`make_interval(secs => ${UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS})`;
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
  const l = emailCodeLimits;
  await tx.execute(sql`
    insert into ${l} (${col(l.purpose)}, ${col(l.emailHash)}, ${col(l.hourStartedAt)}, ${col(l.dayStartedAt)})
    values ('sign_in', ${limitHash}, now(), now()) on conflict (${col(l.purpose)}, ${col(l.emailHash)}) do nothing
  `);
  const address = and(eq(l.purpose, 'sign_in'), eq(l.emailHash, limitHash));
  const [limit] = await tx
    .select({
      sentInHour: l.sentInHour,
      linksInHour: l.linksInHour,
      failuresInDay: l.failuresInDay,
      hourExpired: lte(l.hourStartedAt, hourAgo),
      dayExpired: lte(l.dayStartedAt, dayAgo),
      stopped: sql<boolean>`(${l.status} = 'stopped' and ${l.stoppedUntil} > now())`,
    })
    .from(l)
    .where(address)
    .for('update');
  const sent = limit.hourExpired ? 0 : limit.sentInHour;
  const links = limit.hourExpired ? 0 : limit.linksInHour;
  const stopStarted = !limit.stopped && sent >= EMAIL_HOURLY_SEND_LIMIT;
  const withCode = !limit.stopped && !stopStarted;
  const capped = !withCode && links >= EMAIL_HOURLY_LINK_LIMIT;
  await tx
    .update(l)
    .set({
      hourStartedAt: limit.hourExpired ? now : sql`${l.hourStartedAt}`,
      sentInHour: withCode ? sent + 1 : sent,
      linksInHour: withCode || capped ? links : links + 1,
      dayStartedAt: limit.dayExpired ? now : sql`${l.dayStartedAt}`,
      failuresInDay: limit.dayExpired ? 0 : limit.failuresInDay,
      status: withCode ? 'open' : 'stopped',
      stoppedUntil: withCode
        ? null
        : stopStarted
          ? sql`now() + ${HOUR_WINDOW}`
          : sql`${l.stoppedUntil}`,
    })
    .where(address);
  if (stopStarted) {
    const holder = await accountOfEmail(tx, input.email);
    if (holder) await writeCodeStopNotice(tx, input.environment, holder.id, 'code_cap');
  }
  if (capped) return { outcome: 'send_limited' };

  const c = emailCodes;
  const purpose = recovery ? 'mailbox_recovery' : 'sign_in';
  const deadline = recovery?.expiresAt.toISOString() ?? null;
  const { rows } = await tx.execute<{ id: string; expires_at: string }>(sql`
    insert into ${c} (${col(c.purpose)}, ${col(c.emailHash)}, ${col(c.email)}, ${col(c.linkHash)},
      ${col(c.codeHash)}, ${col(c.binderHash)}, ${col(c.returnTo)}, ${col(c.turnstilePassed)},
      ${col(c.expiresAt)}, ${col(c.mailboxRecovery)})
    values (${purpose}, ${hash}, ${input.email}, ${bytes(input.linkHash)},
      ${withCode ? bytes(input.codeHash) : null}, ${bytes(input.binderHash)}, ${input.returnTo},
      ${input.turnstilePassed}, least(now() + ${emailChallengeInterval}, ${deadline}::timestamptz),
      ${recovery?.sealed ?? null})
    returning ${c.id}, ${c.expiresAt}
  `);
  return { outcome: 'stored', id: rows[0].id, withCode, expiresAt: new Date(rows[0].expires_at) };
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
  const l = emailCodeLimits;
  await tx
    .select({ purpose: l.purpose })
    .from(l)
    .where(and(eq(l.purpose, 'sign_in'), eq(l.emailHash, limitHash)))
    .for('update');
  const c = emailCodes;
  if (!input.delivered) {
    await tx
      .update(c)
      .set({ status: 'exhausted', attempts: EMAIL_CODE_ATTEMPT_LIMIT })
      .where(
        and(
          inArray(c.purpose, EMAIL_SIGN_IN_PURPOSES),
          eq(c.emailHash, hash),
          eq(c.status, 'pending'),
          sql`${c.codeHash} is not null`,
          eq(c.id, input.id)
        )
      );
    return;
  }
  const [settled] = await tx
    .select({ createdAt: c.createdAt, id: c.id, purpose: c.purpose })
    .from(c)
    .where(eq(c.id, input.id));
  if (!settled) return;
  // Only rows strictly older than the settled start are superseded: two delivered starts whose
  // settlements overlap must never exhaust each other, whatever order they land in.
  await tx
    .update(c)
    .set({ status: 'exhausted', attempts: EMAIL_CODE_ATTEMPT_LIMIT })
    .where(
      and(
        eq(c.purpose, settled.purpose),
        eq(c.emailHash, hash),
        eq(c.status, 'pending'),
        sql`${c.codeHash} is not null`,
        sql`(${c.createdAt}, ${c.id}) < (${settled.createdAt}::timestamptz, ${settled.id}::uuid)`
      )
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
    const entriesLeft = EMAIL_CODE_ATTEMPT_LIMIT - attempts;
    // The guess was compared with every pending code fetched here, so every one of them spends
    // an attempt: an older code never keeps guesses the newest code's count does not see.
    for (const compared of pending) {
      if (compared.codeHash === null) continue;
      const comparedAttempts = compared.attempts + 1;
      await tx
        .update(c)
        .set({
          attempts: comparedAttempts,
          status: comparedAttempts >= EMAIL_CODE_ATTEMPT_LIMIT ? 'exhausted' : 'pending',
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
  await tx.update(c).set({ status: 'consumed', consumedAt: now }).where(eq(c.id, row.id));
  if (input.redeemOnly)
    return {
      outcome: 'redeemed_email',
      email: proof.email,
      returnTo: proof.returnTo,
      turnstilePassed: proof.turnstilePassed,
      bound,
      ...(proof.mailboxRecovery === null ? {} : { mailboxRecovery: proof.mailboxRecovery }),
    };
  return finishEmailSignIn(tx, input, proof, 'email_code', undefined, sso);
}

function emailLinkFilter(hash: Uint8Array, includeRecovery: boolean) {
  return and(
    eq(emailCodes.linkHash, bytes(hash)),
    includeRecovery
      ? inArray(emailCodes.purpose, EMAIL_SIGN_IN_PURPOSES)
      : eq(emailCodes.purpose, 'sign_in'),
    inArray(emailCodes.status, ['pending', 'exhausted']),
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
    };
  return finishEmailSignIn(tx, input, { ...proof, returnTo }, 'email_link', undefined, sso);
}

export async function finishEmailSignIn(
  tx: UtsDb,
  input: Pick<
    ResolvedEmailSignIn,
    'environment' | 'sessionTokenHash' | 'network' | 'recoveryObservedAt'
  >,
  proof: { email: string; returnTo: string },
  method: 'email_code' | 'email_link',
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

export async function useTierACode(
  tx: UtsDb,
  accountId: string,
  address: 'current' | 'new',
  emailHash: Uint8Array | null,
  codeHash: Uint8Array | null
) {
  if (emailHash === null) return null;
  const c = emailCodes;
  const [code] = await tx
    .select({ id: c.id, hash: c.codeHash, attempts: c.attempts })
    .from(c)
    .where(
      and(
        eq(c.emailHash, bytes(emailHash)),
        eq(c.purpose, 'tier_a'),
        eq(c.address, address),
        eq(c.status, 'pending'),
        eq(c.accountId, accountId),
        gt(c.expiresAt, now)
      )
    )
    .orderBy(desc(c.createdAt))
    .limit(1)
    .for('update');
  if (!code) return null;
  const correct =
    code.hash === null || codeHash === null ? code.hash === codeHash : code.hash.equals(codeHash);
  if (!correct) {
    const attempts = code.attempts + 1;
    await tx
      .update(c)
      .set({ attempts, status: attempts >= EMAIL_CODE_ATTEMPT_LIMIT ? 'exhausted' : 'pending' })
      .where(eq(c.id, code.id));
    return null;
  }
  return code.id;
}
