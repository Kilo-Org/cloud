import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import {
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { UtsDb } from '../../db/client';
import { touchLiveSession } from '../../bff/issuer-session';
import { subjectNotRevoked } from '../../bff/session-queries';
import { browserSessionProofMatches, type OrgAuthority } from '../../sso-authority/ports';
import { orgAuthorityUnavailable } from '../../subjects/selected-sso';
import {
  accounts,
  browserSessions,
  gatePasses,
  passkeyCredentials,
  secretCrudConfirmations,
  stepUps,
  webauthnChallenges,
} from '../../db/schema';
import {
  type SsoDecision,
  accountSignInDenied,
  authorityUnavailable,
  bytes,
  col,
  lockAccount,
  openBrowserSession,
  ssoDomain,
} from '../identity-settlement';
import type {
  AssertionInput,
  AssertionRead,
  ChallengeInput,
  ChallengeResult,
  PasskeySignal,
  PasskeyUse,
  PasskeyUser,
  RegistrationInput,
  RegistrationResult,
  SignInInput,
  SignInResult,
  StepUpInput,
  StepUpResult,
} from '../store';
import { claimSessionDeniedAudit } from '../rate-store';
import { writeSignInAudit, writeSignInNotice } from '../store-effects';
import { base64url } from '../../token/credentials';
import { deviceBound } from './hardware';

const now = sql<string>`now()`;
/** The challenge lifetime in SQL. */
const passkeyChallengeInterval = sql`make_interval(secs => ${UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS})`;
const c = webauthnChallenges;
const p = passkeyCredentials;

/**
 * The live session a token names. `sessionSso` is the live authority of the session's stored
 * WorkOS connection, resolved by the caller before the transaction: when it is supplied, a
 * session whose stored proof no longer names that authority (a disabled or rotated connection)
 * is not live, and a missing or unavailable authority fails closed. A caller that resolved no
 * authority (no SSO port) leaves it out and the stored proof is not re-checked.
 */
export async function liveBrowserSession(
  tx: UtsDb,
  tokenHash: Uint8Array | null,
  sessionSso?: OrgAuthority | null,
  lockSession = false
) {
  if (tokenHash === null) return;
  const b = browserSessions;
  const query = tx
    .select({
      id: b.id,
      accountId: b.accountId,
      authTime: b.authTime,
      amr: b.amr,
      email: accounts.primaryEmail,
      importedAt: accounts.importedAt,
      ssoConnectionId: b.ssoConnectionId,
      ssoOrganizationId: b.ssoOrganizationId,
      selectedSsoActivation: b.selectedSsoActivation,
      recent: sql<boolean>`${b.authTime} > now() - interval '10 minutes' and ${b.authTime} <= now()`,
      refresh: sql<boolean>`${b.lastSeenAt} < now() - interval '5 minutes'`,
    })
    .from(b)
    .innerJoin(accounts, eq(accounts.id, b.accountId))
    .where(
      and(
        eq(b.tokenHash, bytes(tokenHash)),
        eq(b.status, 'active'),
        eq(accounts.status, 'active'),
        gt(b.idleExpiresAt, now),
        gt(b.expiresAt, now),
        subjectNotRevoked(tx, b.accountId, b.createdAt)
      )
    );
  // A caller that already holds `lockAccount` re-reads with the session row locked FOR SHARE,
  // so a sign-out (which updates only `browser_sessions`) serializes against its writes:
  // accounts first, then the session row, matching the session-end order, so no cycle. The
  // first, naming read stays unlocked so it never takes the session row before the account.
  const [session] = await (lockSession ? query.for('share') : query);
  if (session && session.ssoConnectionId !== null && sessionSso !== undefined) {
    if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
    if (!browserSessionProofMatches(sessionSso, session)) return undefined;
  }
  return session;
}

export async function auditSessionGateRefusal(
  tx: UtsDb,
  environment: UtsEnvironment,
  session: { id: string; accountId: string },
  action: typeof gatePasses.$inferInsert.action,
  reason: string
) {
  if (!(await claimSessionDeniedAudit(tx, session.id))) return;
  const tier = [
    'passkey_add',
    'passkey_remove',
    'method_add',
    'method_remove',
    'email_change',
  ].includes(action)
    ? 'a'
    : 'b';
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.gate.refused',
    3001,
    99,
    'denied',
    reason,
    session.accountId,
    { action, tier, sessionId: session.id }
  );
}

function usableChallenge(
  hash: Uint8Array,
  ceremony: ChallengeInput['ceremony'],
  sessionId?: string
) {
  return and(
    eq(c.challengeHash, bytes(hash)),
    eq(c.ceremony, ceremony),
    eq(c.status, 'issued'),
    gt(c.expiresAt, now),
    sessionId === undefined ? undefined : eq(c.browserSessionId, sessionId)
  );
}

async function insertChallenge(
  tx: UtsDb,
  input: ChallengeInput,
  accountId: string | null,
  sessionId: string | null,
  userHandle: Uint8Array | null
) {
  // A session ceremony keeps at most one challenge outstanding: a new one spends the session's
  // earlier issued challenges of the same ceremony, so repeated option calls cannot pile up rows.
  // The session row is locked first, so concurrent option calls of one session run one at a time
  // and each sees the challenge the previous one issued. A challenge another transaction holds is
  // being completed, which spends it and then touches this session: skipping it, instead of
  // waiting, keeps that challenge-then-session lock order from meeting this session-then-challenge
  // order.
  if (sessionId !== null) {
    await tx
      .select({ id: browserSessions.id })
      .from(browserSessions)
      .where(eq(browserSessions.id, sessionId))
      .for('no key update');
    const superseded = tx
      .select({ challengeHash: c.challengeHash })
      .from(c)
      .where(
        and(
          eq(c.browserSessionId, sessionId),
          eq(c.ceremony, input.ceremony),
          eq(c.status, 'issued')
        )
      )
      .for('update', { skipLocked: true });
    await tx
      .update(c)
      .set({ status: 'consumed', consumedAt: now })
      .where(inArray(c.challengeHash, superseded));
  }
  return tx.execute(sql`
    insert into ${c} (${col(c.challengeHash)}, ${col(c.ceremony)}, ${col(c.rpId)}, ${col(c.accountId)},
      ${col(c.browserSessionId)}, ${col(c.userHandle)}, ${col(c.expiresAt)})
    values (${bytes(input.challengeHash)}, ${input.ceremony}, ${input.rpId}, ${accountId},
      ${sessionId}, ${userHandle === null ? null : bytes(userHandle)}, now() + ${passkeyChallengeInterval})
  `);
}

export async function createChallenge(
  tx: UtsDb,
  input: ChallengeInput,
  sessionSso?: OrgAuthority | null
): Promise<ChallengeResult> {
  if (input.ceremony === 'sign_in') {
    await insertChallenge(tx, input, null, null, null);
    return { outcome: 'created', passkeys: [], registration: null };
  }
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  if (!live)
    return { outcome: input.expectedSessionId !== undefined ? 'session_mismatch' : 'no_session' };
  // The page named the session it was rendered for: the cookie must still be that session
  // before any challenge is issued, and only a match renews the session.
  if (input.expectedSessionId !== undefined && live.id !== input.expectedSessionId)
    return { outcome: 'session_mismatch' };
  await touchLiveSession(tx, live);
  if (input.ceremony === 'registration' && live.importedAt !== null)
    return { outcome: 'account_managed_by_web' };
  const credentials = await tx
    .select({
      credentialId: p.credentialId,
      transports: p.transports,
      backupEligible: p.backupEligible,
      rpId: p.rpId,
      userHandle: p.userHandle,
    })
    .from(p)
    .where(eq(p.accountId, live.accountId))
    .orderBy(p.addedAt);
  const passkeys = credentials
    .filter(key => key.rpId === input.rpId)
    .map(({ credentialId, transports, backupEligible }) => ({
      credentialId,
      transports,
      backupEligible,
    }));
  if (input.ceremony === 'step_up') {
    if (passkeys.length === 0) {
      return {
        outcome: 'no_passkey',
        recent: live.recent,
        sso: live.ssoConnectionId !== null,
        email: live.email,
      };
    }
    // Under the hardware rule only a device-bound passkey may answer, and an account holding
    // none gets no challenge, so a refused step-up never supersedes the session's pending one.
    const allowed = input.deviceBoundOnly === true ? passkeys.filter(deviceBound) : passkeys;
    if (allowed.length === 0) return { outcome: 'hardware_passkey_required' };
    await insertChallenge(tx, input, live.accountId, live.id, null);
    return { outcome: 'created', registration: null, passkeys: allowed };
  }
  if (credentials.length >= 20) return { outcome: 'limit_reached' };
  // No gate pass, no challenge: this early check avoids starting WebAuthn when no open
  // `passkey_add` pass exists. A registration challenge issued without one would let the browser
  // create a credential the register statement must then refuse, orphaning it on the
  // authenticator. `registerPasskey` rechecks and atomically consumes the pass under its lock.
  const [gatePass] = await tx
    .select({ id: gatePasses.id })
    .from(gatePasses)
    .where(
      and(
        eq(gatePasses.accountId, live.accountId),
        eq(gatePasses.browserSessionId, live.id),
        eq(gatePasses.action, 'passkey_add'),
        eq(gatePasses.status, 'open'),
        gt(gatePasses.expiresAt, now)
      )
    )
    .limit(1);
  if (!gatePass) return { outcome: 'gate_required' };
  const userHandle = credentials.at(-1)?.userHandle ?? input.newUserHandle;
  await insertChallenge(tx, input, live.accountId, live.id, userHandle);
  if (live.email === null || userHandle === null)
    throw new Error('a registration challenge returned no user');
  return { outcome: 'created', registration: { accountEmail: live.email, userHandle }, passkeys };
}

export async function readAssertion(
  tx: UtsDb,
  input: AssertionInput,
  sessionSso?: OrgAuthority | null
): Promise<AssertionRead> {
  const live =
    input.ceremony === 'step_up'
      ? await liveBrowserSession(tx, input.sessionTokenHash, sessionSso)
      : undefined;
  if (input.ceremony === 'step_up' && !live)
    return {
      outcome: input.expectedSessionId !== undefined ? 'session_mismatch' : 'unknown_challenge',
    };
  // The cookie may have been replaced by another tab since the options were issued. Only a
  // match renews the session, and only once the challenge itself proves to be this ceremony's.
  if (
    live !== undefined &&
    input.expectedSessionId !== undefined &&
    live.id !== input.expectedSessionId
  )
    return { outcome: 'session_mismatch' };
  const [challenge] = await tx
    .select({ rpId: c.rpId, accountId: c.accountId })
    .from(c)
    .where(usableChallenge(input.challengeHash, input.ceremony, live?.id));
  if (!challenge) return { outcome: 'unknown_challenge' };
  const [key] = await tx
    .select({
      passkeyId: p.id,
      accountId: p.accountId,
      publicKey: p.publicKey,
      signCount: p.signCount,
      userHandle: p.userHandle,
      transports: p.transports,
      backupEligible: p.backupEligible,
    })
    .from(p)
    .where(
      and(
        eq(p.credentialId, bytes(input.credentialId)),
        eq(p.rpId, challenge.rpId),
        input.ceremony === 'step_up' ? eq(p.accountId, sql`${challenge.accountId}`) : undefined
      )
    );
  if (!key) return { outcome: 'unknown_passkey' };
  if (live !== undefined) await touchLiveSession(tx, live);
  return {
    outcome: 'ok',
    ...key,
    signCount: BigInt(key.signCount),
  };
}

async function usePasskey(tx: UtsDb, input: PasskeyUse, rpId: string, account?: string) {
  const [key] = await tx
    .select({ accountId: p.accountId })
    .from(p)
    .where(
      and(
        eq(p.id, input.passkeyId),
        account === undefined ? undefined : eq(p.accountId, account),
        eq(p.rpId, rpId)
      )
    );
  if (!key || !(await lockAccount(tx, key.accountId))) return;
  const [updated] = await tx
    .update(p)
    .set({
      signCount: input.newCount.toString(),
      backedUp: sql`${input.backedUp} and ${p.backupEligible}`,
      lastChallengeHash: sql`${bytes(input.challengeHash)}`,
    })
    .where(
      and(
        eq(p.id, input.passkeyId),
        eq(p.accountId, key.accountId),
        eq(p.rpId, rpId),
        eq(p.signCount, input.previousCount.toString())
      )
    )
    .returning({ accountId: p.accountId });
  return updated?.accountId;
}

export async function completeSignIn(
  tx: UtsDb,
  input: SignInInput,
  sso: SsoDecision
): Promise<SignInResult> {
  const [challenge] = await tx
    .update(c)
    .set({ status: 'consumed', consumedAt: now })
    .where(usableChallenge(input.challengeHash, 'sign_in'))
    .returning({ rpId: c.rpId });
  if (!challenge) return { outcome: 'challenge_used' };
  const accountId = await usePasskey(tx, input, challenge.rpId);
  if (!accountId) return { outcome: 'counter_conflict' };
  const [account] = await tx
    .select({ status: accounts.status, email: accounts.primaryEmail })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (account?.status !== 'active') return { outcome: 'account_inactive' };
  // The policy was read before the account's lock. Its mailbox is the gate, so the current
  // domain must still be the one that was checked; a change is a retry, never an admission.
  if (sso.checkedAccountId !== accountId || ssoDomain(account.email) !== sso.checkedDomain)
    throw authorityUnavailable();
  if (sso.required) {
    await accountSignInDenied(tx, input.environment, accountId, 'sso_required', {
      method: 'passkey',
      passkeyId: input.passkeyId,
    });
    return { outcome: 'sso_required', email: account.email };
  }
  const session = await openBrowserSession(tx, input, accountId, 'passkey', {
    passkeyId: input.passkeyId,
  });
  return {
    outcome: 'signed_in',
    session: { accountId, sessionId: session.id, authTime: session.authTime, amr: ['passkey'] },
  };
}

/**
 * Spends a verified step-up assertion: its challenge, issued to this session, and its passkey's
 * counter move. The step-up page and the secret-CRUD confirmation both prove a passkey this way;
 * what the proof then counts for is each caller's own write.
 */
export async function spendStepUpAssertion(
  tx: UtsDb,
  input: PasskeyUse,
  session: { id: string; accountId: string }
): Promise<'spent' | 'challenge_used' | 'counter_conflict'> {
  const [challenge] = await tx
    .update(c)
    .set({ status: 'consumed', consumedAt: now })
    .where(usableChallenge(input.challengeHash, 'step_up', session.id))
    .returning({ rpId: c.rpId });
  if (!challenge) return 'challenge_used';
  if (!(await usePasskey(tx, input, challenge.rpId, session.accountId))) return 'counter_conflict';
  return 'spent';
}

export async function completeStepUp(
  tx: UtsDb,
  input: StepUpInput,
  sessionSso?: OrgAuthority | null
): Promise<StepUpResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  if (!live) return { outcome: 'no_session' };
  // The page was rendered for one session. If another tab replaced the cookie, the ceremony
  // must not stamp the new session's handle, and nothing of this challenge is consumed.
  if (input.expectedSessionId !== undefined && live.id !== input.expectedSessionId) {
    return { outcome: 'session_mismatch' };
  }
  // A secret-CRUD confirmation challenge counts for that one decision alone: the generic
  // step-up spend must never accept a challenge a confirmation row references.
  const [confirmation] = await tx
    .select({ id: secretCrudConfirmations.id })
    .from(secretCrudConfirmations)
    .where(eq(secretCrudConfirmations.challengeHash, bytes(input.challengeHash)))
    .limit(1);
  if (confirmation) return { outcome: 'challenge_used' };
  const spent = await spendStepUpAssertion(tx, input, live);
  if (spent !== 'spent') return { outcome: spent };
  const s = stepUps;
  const { rows } = await tx.execute<{ id: string; expires_at: string }>(sql`
    insert into ${s} (${col(s.accountId)}, ${col(s.browserSessionId)}, ${col(s.purpose)}, ${col(s.passkeyCredentialId)}, ${col(s.challengeHash)}, ${col(s.expiresAt)})
    values (${live.accountId}, ${live.id}, 'gate', ${input.passkeyId}, ${bytes(input.challengeHash)}, now() + interval '10 minutes')
    returning ${s.id}, ${s.expiresAt}
  `);
  const stepUpId = rows[0].id;
  // Fold the completed ceremony into the session's BFF handle: the mint's freshness check then
  // sees the passkey proof this ceremony just made, even when the session signed in another way
  // (`sso`) first. Only the staff ceremony marks the proof `staff`, which the step-up-gated staff
  // scopes require; any other step-up replaces the proof and clears that mark. A UTS-only session
  // has no handle columns, and `browser_sessions_handle_shape` allows either none or all.
  const updated = await tx
    .update(browserSessions)
    .set({
      handleAuthTime: sql`now()`,
      handleAmr: sql`case when coalesce(${browserSessions.handleAmr}, ARRAY[]::uts.auth_method[]) @> ARRAY['passkey']::uts.auth_method[]
        then ${browserSessions.handleAmr}
        else coalesce(${browserSessions.handleAmr}, ARRAY[]::uts.auth_method[]) || ARRAY['passkey']::uts.auth_method[] end`,
      handleStepUpPurpose: input.purpose === 'staff' ? 'staff' : null,
    })
    .where(
      and(
        eq(browserSessions.id, live.id),
        isNotNull(browserSessions.handleHash),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.expiresAt, sql`now()`),
        gt(browserSessions.idleExpiresAt, sql`now()`)
      )
    )
    .returning({ id: browserSessions.id });
  await writeSignInAudit(
    tx,
    input.environment,
    'ai.kilo.uts.step_up.completed',
    3002,
    99,
    'success',
    null,
    live.accountId,
    { stepUpId, purpose: 'gate', passkeyId: input.passkeyId, sessionId: live.id }
  );
  return {
    outcome: 'completed',
    stepUpId,
    expiresAt: new Date(rows[0].expires_at),
    handleUpdated: updated.length === 1,
  };
}

export async function recordPasskeyFailure(
  tx: UtsDb,
  environment: UtsEnvironment,
  passkeyId: string,
  ceremony: 'sign_in' | 'step_up',
  reason: string
) {
  const [key] = await tx
    .update(p)
    .set({ deniedAuditedAt: now })
    .where(
      and(
        eq(p.id, passkeyId),
        or(isNull(p.deniedAuditedAt), lte(p.deniedAuditedAt, sql`now() - interval '1 minute'`))
      )
    )
    .returning({ accountId: p.accountId });
  if (key)
    await writeSignInAudit(
      tx,
      environment,
      'ai.kilo.uts.passkey.assertion_refused',
      3002,
      1,
      'denied',
      reason,
      key.accountId,
      { passkeyId, ceremony }
    );
}

export async function registerPasskey(
  tx: UtsDb,
  input: RegistrationInput,
  sessionSso?: OrgAuthority | null
): Promise<RegistrationResult> {
  const initial = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  if (initial?.importedAt != null) return { outcome: 'account_managed_by_web' };
  if (!initial) return { outcome: 'no_session' };
  if (!(await lockAccount(tx, initial.accountId))) return { outcome: 'no_session' };
  // A sign-out or subject revocation that committed between the first read and the account
  // lock must not race this insert: re-read the session under the lock and require the same
  // session and account before anything is stored.
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso, true);
  if (!live || live.id !== initial.id || live.accountId !== initial.accountId)
    return { outcome: 'no_session' };
  if (live.importedAt != null) return { outcome: 'account_managed_by_web' };
  const [challenge] = await tx
    .select({ rpId: c.rpId, userHandle: c.userHandle })
    .from(c)
    .where(usableChallenge(input.challengeHash, 'registration', live.id))
    .for('update');
  if (!challenge) return { outcome: 'challenge_used' };
  const credentialId = bytes(input.credentialId);
  const duplicates = await tx.select({ id: p.id }).from(p).where(eq(p.credentialId, credentialId));
  if (duplicates.length !== 0) return { outcome: 'already_registered' };
  if ((await tx.$count(p, eq(p.accountId, live.accountId))) >= 20)
    return { outcome: 'limit_reached' };
  const g = gatePasses;
  const [pass] = await tx
    .select({ id: g.id })
    .from(g)
    .where(
      and(
        eq(g.accountId, live.accountId),
        eq(g.browserSessionId, live.id),
        eq(g.action, 'passkey_add'),
        eq(g.status, 'open'),
        gt(g.expiresAt, now)
      )
    )
    .orderBy(desc(g.passedAt))
    .limit(1)
    .for('update');
  if (!pass) {
    await auditSessionGateRefusal(
      tx,
      input.environment,
      live,
      'passkey_add',
      'tier A gate pass required'
    );
    return { outcome: 'gate_required' };
  }
  await tx
    .update(c)
    .set({ status: 'consumed', consumedAt: now })
    .where(eq(c.challengeHash, bytes(input.challengeHash)));
  await tx.update(g).set({ status: 'consumed', consumedAt: now }).where(eq(g.id, pass.id));
  const { rows } = await tx.execute<{ id: string }>(sql`
    insert into ${p} (${col(p.accountId)}, ${col(p.credentialId)}, ${col(p.publicKey)}, ${col(p.signCount)},
      ${col(p.aaguid)}, ${col(p.transports)}, ${col(p.backupEligible)}, ${col(p.backedUp)}, ${col(p.rpId)},
      ${col(p.name)}, ${col(p.userHandle)}, ${col(p.gatePassId)}, ${col(p.registrationChallengeHash)})
    values (${live.accountId}, ${credentialId}, ${bytes(input.publicKey)}, ${input.signCount.toString()},
      ${input.aaguid}, ${sql.param(input.transports)}::text[], ${input.backupEligible}, ${input.backedUp && input.backupEligible},
      ${challenge.rpId}, ${input.name}, ${challenge.userHandle}, ${pass.id}, ${bytes(input.challengeHash)})
    returning ${p.id}
  `);
  const passkeyId = rows[0].id;
  const auditId = await writeSignInAudit(
    tx,
    input.environment,
    'ai.kilo.uts.passkey.registered',
    3001,
    1,
    'success',
    null,
    live.accountId,
    {
      passkeyId,
      aaguid: input.aaguid,
      backupEligible: input.backupEligible,
      rpId: challenge.rpId,
      gatePassId: pass.id,
      sessionId: live.id,
    }
  );
  await writeSignInNotice(
    tx,
    live.accountId,
    'sign_in_method_changed',
    { change: 'passkey_added', passkeyId },
    auditId
  );
  return {
    outcome: 'registered',
    passkeyId,
    accepted: await passkeyUsers(tx, live.accountId, challenge.rpId),
  };
}

/** `accountId`'s passkeys for `rpId`, oldest first, grouped by the user handle of each. */
async function passkeyUsers(tx: UtsDb, accountId: string, rpId: string): Promise<PasskeyUser[]> {
  const rows = await tx
    .select({ credentialId: p.credentialId, userHandle: p.userHandle })
    .from(p)
    .where(and(eq(p.accountId, accountId), eq(p.rpId, rpId)))
    .orderBy(p.addedAt);
  const users = new Map<string, string[]>();
  for (const row of rows) {
    const userId = base64url(row.userHandle);
    const credentialIds = users.get(userId);
    if (credentialIds === undefined) users.set(userId, [base64url(row.credentialId)]);
    else credentialIds.push(base64url(row.credentialId));
  }
  return [...users].map(([userId, credentialIds]) => ({ userId, credentialIds }));
}

/**
 * The passkey page's WebAuthn Level 3 signal: the account's address and its passkeys for `rpId`.
 * Only an account Web does not manage (`imported_at` null, the same rule that lets this store
 * register its passkeys) has its list here as the authority, so only that one is `accepted`.
 */
export async function readPasskeySignal(
  tx: UtsDb,
  accountId: string,
  rpId: string
): Promise<PasskeySignal | null> {
  const [account] = await tx
    .select({ email: accounts.primaryEmail, importedAt: accounts.importedAt })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account) return null;
  return {
    name: account.email,
    users: await passkeyUsers(tx, accountId, rpId),
    accepted: account.importedAt === null,
  };
}
