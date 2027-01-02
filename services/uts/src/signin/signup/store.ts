import {
  UTS_PENDING_SIGNUP_LIFETIME_SECONDS,
  UTS_SIGN_IN_PROVIDERS,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../../db/client';
import { SIGN_UP_METHODS, signInPendingSignups } from '../../db/schema';
import { randomCredential, sha256 } from '../../token/credentials';
import { loggedOutUpstream } from '../providers/backchannel-logout-markers';
import {
  type SsoDecision,
  bytes,
  col,
  dbInputError,
  signInWithMethod,
} from '../identity-settlement';
import { lockReplacedSession } from '../../bff/session-end';
import { consumeEmailChallenge } from '../email/store';
import type {
  BeginSignUpInput,
  CompleteSignUpInput,
  CompleteSignUpResult,
  PendingSignUp,
  SignUpMethod,
  SignUpProvider,
} from '../providers/store';

const now = sql<string>`now()`;
const p = signInPendingSignups;

/** The providers the table's enum admits for a pending sign-up. */
const SignUpProviderSchema = z.enum(UTS_SIGN_IN_PROVIDERS);
const SignUpMethodSchema = z.enum(SIGN_UP_METHODS);

function signUpProvider(value: string): SignUpProvider {
  return SignUpProviderSchema.parse(value);
}

/** The three session methods a pending sign-up records; the table's check admits no other. */
function signUpMethod(value: string): SignUpMethod {
  const parsed = SignUpMethodSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error('a pending sign-up holds a sign-up method');
}

/**
 * Starts a pending sign-up: one row carrying the proven identity the card will create an account
 * for, one admission id (the Web user id the create will make), and the hash of the browser's
 * binder secret. The row lives 10 minutes; the cookie and the row are the only proof of the
 * identity, so a POST cannot choose whose account it creates. Null when OpenAI logged this sign-in
 * out before it could be parked; an OpenAI sign-up needs a transaction, which holds that answer.
 */
export async function beginSignUp(
  tx: UtsDb,
  input: BeginSignUpInput
): Promise<{ id: string; secret: string } | null> {
  if (input.emailChallenge !== undefined) {
    const consumed = await consumeEmailChallenge(
      tx,
      input.emailChallenge.id,
      input.emailChallenge.method
    );
    if (!consumed) return null;
  }
  if (
    input.provider === 'openai' &&
    input.providerIssuer != null &&
    input.clientId !== null &&
    (await loggedOutUpstream(tx, {
      issuer: input.providerIssuer,
      clientId: input.clientId,
      subject: input.subject,
      sid: input.providerSid ?? null,
      startedAt: input.flowStartedAt,
    }))
  )
    return null;
  const secret = randomCredential();
  // Only the app-owned columns: the database's `created_at` keeps its default, and no statement
  // may name it or `consumed_at`, which the app role cannot insert.
  const hasProviderSid =
    input.providerIssuer != null &&
    input.providerIssuer.length > 0 &&
    input.providerSid != null &&
    input.providerSid.length > 0;
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into ${p} (${col(p.admissionId)}, ${col(p.provider)}, ${col(p.subject)}, ${col(p.email)},
      ${col(p.emailProven)}, ${col(p.method)}, ${col(p.turnstilePassed)}, ${col(p.clientId)},
      ${col(p.hostedDomain)}, ${col(p.name)}, ${col(p.imageUrl)}, ${col(p.returnTo)},
      ${col(p.cookieHash)}, ${col(p.vercelJa4)}, ${col(p.providerIssuer)}, ${col(p.providerSid)},
      ${col(p.provenAuthTime)}, ${col(p.expiresAt)})
    values (${crypto.randomUUID()}, ${input.provider}, ${input.subject}, ${input.email},
      ${input.emailProven}, ${input.method}, ${input.turnstilePassed}, ${input.clientId},
      ${input.hostedDomain}, ${input.name}, ${input.imageUrl}, ${input.returnTo},
      ${bytes(await sha256(secret))}, ${input.vercelJa4 ?? null},
      ${hasProviderSid ? input.providerIssuer : null}, ${hasProviderSid ? input.providerSid : null},
      ${input.provenAuthTime?.toISOString() ?? null}, now() + make_interval(secs => ${UTS_PENDING_SIGNUP_LIFETIME_SECONDS}))
    returning ${col(p.id)}
  `);
  const row = inserted.rows[0];
  if (row === undefined) throw dbInputError('22004');
  return { id: row.id, secret };
}

/** The pending sign-up a card request names, or null when it is gone, expired or consumed. */
export async function readSignUp(
  db: UtsDb,
  id: string,
  cookieHash: Uint8Array
): Promise<PendingSignUp | null> {
  const [row] = await db
    .select({
      id: p.id,
      admissionId: p.admissionId,
      provider: p.provider,
      subject: p.subject,
      email: p.email,
      emailProven: p.emailProven,
      method: p.method,
      turnstilePassed: p.turnstilePassed,
      clientId: p.clientId,
      hostedDomain: p.hostedDomain,
      name: p.name,
      imageUrl: p.imageUrl,
      returnTo: p.returnTo,
      vercelJa4: p.vercelJa4,
      providerIssuer: p.providerIssuer,
      providerSid: p.providerSid,
    })
    .from(p)
    .where(
      and(
        eq(p.id, id),
        eq(p.cookieHash, bytes(cookieHash)),
        isNull(p.consumedAt),
        gt(p.expiresAt, now)
      )
    );
  return row === undefined
    ? null
    : { ...row, provider: signUpProvider(row.provider), method: signUpMethod(row.method) };
}

export async function consumeSignUp(tx: UtsDb, id: string, cookieHash: Uint8Array): Promise<void> {
  await tx
    .update(p)
    .set({ consumedAt: now })
    .where(and(eq(p.id, id), eq(p.cookieHash, bytes(cookieHash)), isNull(p.consumedAt)));
}

/**
 * The card's one completion: lock the pending row, sign the proven method in, and consume the row
 * in the same transaction. The lock makes a double submit safe: the second request finds the row
 * consumed (or expires with it) and answers `expired`. A create that already made the Web account
 * is idempotent on the row's one admission id, so a retried POST signs in to that account.
 */
export async function completeSignUp(
  tx: UtsDb,
  input: CompleteSignUpInput,
  sso: SsoDecision
): Promise<CompleteSignUpResult> {
  const [row] = await tx
    .select({
      id: p.id,
      provider: p.provider,
      subject: p.subject,
      email: p.email,
      method: p.method,
      returnTo: p.returnTo,
      clientId: p.clientId,
      providerIssuer: p.providerIssuer,
      providerSid: p.providerSid,
      createdAt: p.createdAt,
      provenAuthTime: p.provenAuthTime,
    })
    .from(p)
    .where(
      and(
        eq(p.id, input.id),
        eq(p.cookieHash, bytes(input.cookieHash)),
        isNull(p.consumedAt),
        gt(p.expiresAt, now)
      )
    )
    .for('update');
  if (row === undefined) return { outcome: 'expired' };
  // After locking the parked row FOR UPDATE and before `signInWithMethod` takes account/session
  // locks: matches `applyBackchannelLogout`'s `sign_in_pending_signups -> subject -> accounts`
  // order so a concurrent OpenAI logout cannot deadlock against a browser with a live session.
  await lockReplacedSession(tx, input.replacedSessionTokenHash, sso);
  const method = signUpMethod(row.method);
  const provenAuthTime = method === 'oauth' ? row.provenAuthTime : row.createdAt;
  const providerSession =
    row.providerIssuer !== null && row.clientId !== null && row.providerSid !== null
      ? { issuer: row.providerIssuer, clientId: row.clientId, sid: row.providerSid }
      : undefined;
  const settled = await signInWithMethod(
    tx,
    {
      environment: input.environment,
      network: input.network,
      sessionTokenHash: input.sessionTokenHash,
      ...(input.replacedSessionTokenHash === undefined
        ? {}
        : { replacedSessionTokenHash: input.replacedSessionTokenHash }),
      ...(providerSession === undefined ? {} : { providerSession }),
      // The user was proved before the card opened, not when it is submitted.
      ...(provenAuthTime === null ? {} : { provenAuthTime: new Date(provenAuthTime) }),
    },
    {
      provider: row.provider,
      subject: row.subject,
      email: row.email,
      connectionId: null,
      workosOrganizationId: null,
    },
    method,
    input.expectedAccount,
    sso,
    null,
    null
  );
  if (settled.outcome !== 'signed_in') return { outcome: settled.outcome };
  await tx
    .update(p)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(p.id, row.id), isNull(p.consumedAt)));
  return {
    outcome: 'signed_in',
    signedIn: settled.signedIn,
    returnTo: row.returnTo,
    provider: signUpProvider(row.provider),
    method,
  };
}
