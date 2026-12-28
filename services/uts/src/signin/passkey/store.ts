import { and, eq, gt, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import {
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { UtsDb } from '../../db/client';
import { touchLiveSession } from '../../bff/issuer-session';
import {
  browserSessionTouchInterval,
  recentSignInInterval,
  recentSignInSql,
} from '../../bff/session-queries';
import { browserSessionLivenessSql } from '../../subjects/predicates';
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
  signInSsoFenceOf,
  ssoDomain,
} from '../identity-settlement';
import type {
  AssertionInput,
  AssertionRead,
  ChallengeInput,
  ChallengeResult,
  PasskeyDescriptor,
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
/** Maximum passkeys an account may register; enforced by createChallenge and registerPasskey. */
export const PASSKEY_ACCOUNT_LIMIT = 20;
/** The challenge lifetime in SQL. */
const passkeyChallengeInterval = sql`make_interval(secs => ${UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS})`;
const sessionRefresh = sql<boolean>`${browserSessions.lastSeenAt} < now() - ${browserSessionTouchInterval}`;
const c = webauthnChallenges;
const p = passkeyCredentials;

function liveBrowserSessionWhere(tokenHash: Uint8Array) {
  const b = browserSessions;
  return and(
    eq(b.tokenHash, bytes(tokenHash)),
    eq(accounts.status, 'active'),
    browserSessionLivenessSql({
      status: b.status,
      idleExpiresAt: b.idleExpiresAt,
      expiresAt: b.expiresAt,
      accountId: b.accountId,
      issuedAt: b.createdAt,
      accountRevokedBefore: accounts.revokedBefore,
    })
  );
}

function sessionSsoLive(
  session: Parameters<typeof browserSessionProofMatches>[1],
  sessionSso?: OrgAuthority | null
): boolean {
  if (session.ssoConnectionId !== null && sessionSso !== undefined) {
    if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
    if (!browserSessionProofMatches(sessionSso, session)) return false;
  }
  return true;
}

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
      provenAuthTime: b.provenAuthTime,
      amr: b.amr,
      email: accounts.primaryEmail,
      importedAt: accounts.importedAt,
      ssoConnectionId: b.ssoConnectionId,
      ssoOrganizationId: b.ssoOrganizationId,
      selectedSsoActivation: b.selectedSsoActivation,
      recent: recentSignInSql(b.authTime),
      provenRecent: sql<boolean>`(${recentSignInSql(b.provenAuthTime)}) is true`,
      refresh: sessionRefresh,
      hasHandle: sql<boolean>`${b.handleHash} is not null`,
    })
    .from(b)
    .innerJoin(accounts, eq(accounts.id, b.accountId))
    .where(liveBrowserSessionWhere(tokenHash));
  // A caller that already holds `lockAccount` re-reads with the session row locked FOR SHARE,
  // so a sign-out (which updates only `browser_sessions`) serializes against its writes:
  // accounts first, then the session row, matching the session-end order, so no cycle. The
  // first, naming read stays unlocked so it never takes the session row before the account.
  const [session] = await (lockSession ? query.for('share') : query);
  if (session && !sessionSsoLive(session, sessionSso)) return undefined;
  return session;
}

export type LiveBrowserSession = NonNullable<Awaited<ReturnType<typeof liveBrowserSession>>>;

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
  sessionId?: string | SQL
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
  input: Pick<ChallengeInput, 'ceremony' | 'challengeHash' | 'rpId'>,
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

export type StepUpChallengeResult =
  | { outcome: 'created'; registration: null; passkeys: PasskeyDescriptor[] }
  | { outcome: 'no_passkey'; recent: boolean; sso: boolean; email: string | null }
  | { outcome: 'hardware_passkey_required' };

async function loadAccountPasskeys(tx: UtsDb, accountId: string, rpId: string) {
  const credentials = await tx
    .select({
      credentialId: p.credentialId,
      transports: p.transports,
      backupEligible: p.backupEligible,
      rpId: p.rpId,
      userHandle: p.userHandle,
    })
    .from(p)
    .where(eq(p.accountId, accountId))
    .orderBy(p.addedAt);
  const passkeys: PasskeyDescriptor[] = credentials
    .filter(key => key.rpId === rpId)
    .map(({ credentialId, transports, backupEligible }) => ({
      credentialId,
      transports,
      backupEligible,
    }));
  return { credentials, passkeys };
}

export async function createStepUpChallengeForSession(
  tx: UtsDb,
  live: LiveBrowserSession,
  input: Pick<ChallengeInput, 'challengeHash' | 'rpId' | 'deviceBoundOnly'>
): Promise<StepUpChallengeResult> {
  await touchLiveSession(tx, live);
  const { passkeys } = await loadAccountPasskeys(tx, live.accountId, input.rpId);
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
  await insertChallenge(
    tx,
    { ceremony: 'step_up', challengeHash: input.challengeHash, rpId: input.rpId },
    live.accountId,
    live.id,
    null
  );
  return { outcome: 'created', registration: null, passkeys: allowed };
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
  if (input.ceremony === 'step_up') return createStepUpChallengeForSession(tx, live, input);
  await touchLiveSession(tx, live);
  if (input.ceremony === 'registration' && live.importedAt !== null)
    return { outcome: 'account_managed_by_web' };
  const { credentials, passkeys } = await loadAccountPasskeys(tx, live.accountId, input.rpId);
  if (credentials.length >= PASSKEY_ACCOUNT_LIMIT) return { outcome: 'limit_reached' };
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
  if (input.ceremony === 'sign_in') {
    const [row] = await tx
      .select({
        challengeRpId: c.rpId,
        passkeyId: p.id,
        accountId: p.accountId,
        publicKey: p.publicKey,
        signCount: p.signCount,
        userHandle: p.userHandle,
        transports: p.transports,
        backupEligible: p.backupEligible,
      })
      .from(c)
      .leftJoin(p, and(eq(p.credentialId, bytes(input.credentialId)), eq(p.rpId, c.rpId)))
      .where(usableChallenge(input.challengeHash, 'sign_in'));
    if (!row) return { outcome: 'unknown_challenge' };
    if (
      row.passkeyId === null ||
      row.accountId === null ||
      row.publicKey === null ||
      row.signCount === null ||
      row.userHandle === null ||
      row.transports === null ||
      row.backupEligible === null
    )
      return { outcome: 'unknown_passkey' };
    return {
      outcome: 'ok',
      passkeyId: row.passkeyId,
      accountId: row.accountId,
      publicKey: row.publicKey,
      signCount: BigInt(row.signCount),
      userHandle: row.userHandle,
      transports: row.transports,
      backupEligible: row.backupEligible,
    };
  }
  if (input.sessionTokenHash === null)
    return {
      outcome: input.expectedSessionId !== undefined ? 'session_mismatch' : 'unknown_challenge',
    };
  const b = browserSessions;
  const [row] = await tx
    .select({
      sessionId: b.id,
      ssoConnectionId: b.ssoConnectionId,
      ssoOrganizationId: b.ssoOrganizationId,
      selectedSsoActivation: b.selectedSsoActivation,
      refresh: sessionRefresh,
      challengeRpId: c.rpId,
      passkeyId: p.id,
      accountId: p.accountId,
      publicKey: p.publicKey,
      signCount: p.signCount,
      userHandle: p.userHandle,
      transports: p.transports,
      backupEligible: p.backupEligible,
    })
    .from(b)
    .innerJoin(accounts, eq(accounts.id, b.accountId))
    .leftJoin(c, usableChallenge(input.challengeHash, 'step_up', sql<string>`${b.id}`))
    .leftJoin(
      p,
      and(
        eq(p.credentialId, bytes(input.credentialId)),
        eq(p.rpId, c.rpId),
        eq(p.accountId, c.accountId)
      )
    )
    .where(liveBrowserSessionWhere(input.sessionTokenHash));
  if (!row || !sessionSsoLive(row, sessionSso))
    return {
      outcome: input.expectedSessionId !== undefined ? 'session_mismatch' : 'unknown_challenge',
    };
  // The cookie may have been replaced by another tab since the options were issued. Only a
  // match renews the session, and only once the challenge itself proves to be this ceremony's.
  if (input.expectedSessionId !== undefined && row.sessionId !== input.expectedSessionId)
    return { outcome: 'session_mismatch' };
  if (row.challengeRpId === null) return { outcome: 'unknown_challenge' };
  if (
    row.passkeyId === null ||
    row.accountId === null ||
    row.publicKey === null ||
    row.signCount === null ||
    row.userHandle === null ||
    row.transports === null ||
    row.backupEligible === null
  )
    return { outcome: 'unknown_passkey' };
  if (row.refresh) await touchLiveSession(tx, { id: row.sessionId, refresh: row.refresh });
  return {
    outcome: 'ok',
    passkeyId: row.passkeyId,
    accountId: row.accountId,
    publicKey: row.publicKey,
    signCount: BigInt(row.signCount),
    userHandle: row.userHandle,
    transports: row.transports,
    backupEligible: row.backupEligible,
  };
}

export async function completeSignIn(
  tx: UtsDb,
  input: SignInInput,
  sso: SsoDecision
): Promise<SignInResult> {
  const { rows } = await tx.execute<{
    rp_id: string | null;
    status: string | null;
    email: string | null;
    account_id: string | null;
  }>(sql`
    with consumed as (
      update ${c}
      set ${col(c.status)} = 'consumed', ${col(c.consumedAt)} = now()
      where ${usableChallenge(input.challengeHash, 'sign_in')}
      returning ${col(c.rpId)} as rp_id
    ),
    target as (
      select p.${col(p.accountId)} as account_id, consumed.rp_id
      from ${p} as p
      join consumed on p.${col(p.rpId)} = consumed.rp_id
      where p.${col(p.id)} = ${input.passkeyId}
    ),
    locked as materialized (
      select a.${col(accounts.id)} as id,
        a.${col(accounts.status)} as status,
        a.${col(accounts.primaryEmail)} as email
      from ${accounts} as a
      where a.${col(accounts.id)} = (select account_id from target)
      for no key update
    ),
    moved as (
      update ${p} as p
      set ${col(p.signCount)} = ${input.newCount.toString()},
        ${col(p.backedUp)} = ${input.backedUp} and p.${col(p.backupEligible)},
        ${col(p.lastChallengeHash)} = ${bytes(input.challengeHash)}
      from locked
      join consumed on true
      where p.${col(p.id)} = ${input.passkeyId}
        and p.${col(p.accountId)} = locked.id
        and p.${col(p.rpId)} = consumed.rp_id
        and p.${col(p.signCount)} = ${input.previousCount.toString()}
      returning p.${col(p.accountId)} as account_id
    )
    select
      (select rp_id from consumed) as rp_id,
      (select status from locked) as status,
      (select email from locked) as email,
      (select account_id from moved) as account_id
  `);
  const row = rows[0];
  if (!row || !row.rp_id) return { outcome: 'challenge_used' };
  const accountId = row.account_id;
  if (!accountId) return { outcome: 'counter_conflict' };
  if (row.status !== 'active' || row.email === null) return { outcome: 'account_inactive' };
  // The policy was read before the account's lock. Verify domain match here; `openBrowserSession`
  // fences `uts.authority_holds` and newer `subject_operations` purely in SQL (zero in-tx HTTP).
  if (sso.checkedAccountId !== accountId || ssoDomain(row.email) !== sso.checkedDomain)
    throw authorityUnavailable();
  if (sso.required) {
    await accountSignInDenied(tx, input.environment, accountId, 'sso_required', {
      method: 'passkey',
      passkeyId: input.passkeyId,
    });
    return { outcome: 'sso_required', email: row.email };
  }
  const session = await openBrowserSession(
    tx,
    input,
    accountId,
    'passkey',
    { passkeyId: input.passkeyId },
    { ssoFence: signInSsoFenceOf(sso) }
  );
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
  session: { id: string; accountId: string },
  options: { rejectSecretCrudConfirmation?: boolean } = {}
): Promise<'spent' | 'challenge_used' | 'counter_conflict'> {
  // A secret-CRUD confirmation challenge counts for that one decision alone: the generic
  // step-up spend must never accept a challenge a confirmation row references.
  const confirmationGuard = options.rejectSecretCrudConfirmation
    ? sql`and not exists (
        select 1 from ${secretCrudConfirmations} as confirmation
        where confirmation.${col(secretCrudConfirmations.challengeHash)} = ${bytes(input.challengeHash)}
      )`
    : sql``;
  const { rows } = await tx.execute<{
    rp_id: string | null;
    locked_id: string | null;
    account_id: string | null;
  }>(sql`
    with consumed as (
      update ${c}
      set ${col(c.status)} = 'consumed', ${col(c.consumedAt)} = now()
      where ${usableChallenge(input.challengeHash, 'step_up', session.id)}
        ${confirmationGuard}
      returning ${col(c.rpId)} as rp_id
    ),
    target as (
      select p.${col(p.accountId)} as account_id
      from ${p} as p
      join consumed on p.${col(p.rpId)} = consumed.rp_id
      where p.${col(p.id)} = ${input.passkeyId}
        and p.${col(p.accountId)} = ${session.accountId}
    ),
    locked as materialized (
      select a.${col(accounts.id)} as id
      from ${accounts} as a
      where a.${col(accounts.id)} = (select account_id from target)
      for no key update
    ),
    moved as (
      update ${p} as p
      set ${col(p.signCount)} = ${input.newCount.toString()},
        ${col(p.backedUp)} = ${input.backedUp} and p.${col(p.backupEligible)},
        ${col(p.lastChallengeHash)} = ${bytes(input.challengeHash)}
      from locked
      join consumed on true
      where p.${col(p.id)} = ${input.passkeyId}
        and p.${col(p.accountId)} = locked.id
        and p.${col(p.rpId)} = consumed.rp_id
        and p.${col(p.signCount)} = ${input.previousCount.toString()}
      returning p.${col(p.accountId)} as account_id
    )
    select
      (select rp_id from consumed) as rp_id,
      (select id from locked) as locked_id,
      (select account_id from moved) as account_id
  `);
  const row = rows[0];
  if (!row || !row.rp_id) return 'challenge_used';
  return row.account_id ? 'spent' : 'counter_conflict';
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
  const spent = await spendStepUpAssertion(tx, input, live, {
    rejectSecretCrudConfirmation: true,
  });
  if (spent !== 'spent') return { outcome: spent };
  const s = stepUps;
  const b = browserSessions;
  const { rows } = await tx.execute<{
    id: string;
    expires_at: string;
    handle_updated: boolean;
  }>(sql`
    with inserted as (
      insert into ${s} (${col(s.accountId)}, ${col(s.browserSessionId)}, ${col(s.purpose)}, ${col(s.passkeyCredentialId)}, ${col(s.challengeHash)}, ${col(s.expiresAt)})
      values (${live.accountId}, ${live.id}, 'gate', ${input.passkeyId}, ${bytes(input.challengeHash)}, now() + ${recentSignInInterval})
      returning ${col(s.id)} as id, ${col(s.expiresAt)} as expires_at
    ),
    updated as (
      update ${b} as b
      set ${col(b.handleAuthTime)} = now(),
        ${col(b.handleAmr)} = case when coalesce(b.${col(b.handleAmr)}, ARRAY[]::uts.auth_method[]) @> ARRAY['passkey']::uts.auth_method[]
          then b.${col(b.handleAmr)}
          else coalesce(b.${col(b.handleAmr)}, ARRAY[]::uts.auth_method[]) || ARRAY['passkey']::uts.auth_method[] end,
        ${col(b.handleStepUpPurpose)} = ${input.purpose === 'generic' ? null : input.purpose}
      where b.${col(b.id)} = ${live.id}
        and b.${col(b.handleHash)} is not null
        and b.${col(b.status)} = 'active'
        and b.${col(b.expiresAt)} > now()
        and b.${col(b.idleExpiresAt)} > now()
      returning b.${col(b.id)} as id
    )
    select
      id,
      expires_at,
      exists(select 1 from updated) as handle_updated
    from inserted
  `);
  const stepUpId = rows[0].id;
  // Fold the completed ceremony into the session's BFF handle: the mint's freshness check then
  // sees the passkey proof this ceremony just made, even when the session signed in another way
  // (`sso`) first. A staff ceremony stamps the exact scope-bound purpose it was started for; any
  // other step-up replaces the proof and clears that mark. A UTS-only session has no handle
  // columns, and `browser_sessions_handle_shape` allows either none or all.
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
    handleUpdated: rows[0].handle_updated === true,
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
  const credentialId = bytes(input.credentialId);
  const g = gatePasses;
  const { rows: preRows } = await tx.execute<{
    rp_id: string | null;
    user_handle: Uint8Array | null;
    duplicate: boolean;
    key_count: number;
    existing: { credentialId: string; userHandle: string; beforeNow?: boolean }[];
  }>(sql`
    with challenge as materialized (
      select ${col(c.rpId)} as rp_id, ${col(c.userHandle)} as user_handle
      from ${c}
      where ${usableChallenge(input.challengeHash, 'registration', live.id)}
      for update
    )
    select
      (select rp_id from challenge) as rp_id,
      (select user_handle from challenge) as user_handle,
      exists(
        select 1 from ${p}
        where ${col(p.credentialId)} = ${credentialId}
      ) as duplicate,
      (select count(*)::int from ${p} where ${col(p.accountId)} = ${live.accountId}) as key_count,
      coalesce((
        select json_agg(
          json_build_object(
            'credentialId', encode(${col(p.credentialId)}, 'hex'),
            'userHandle', encode(${col(p.userHandle)}, 'hex'),
            'beforeNow', ${col(p.addedAt)} <= now()
          )
          order by ${col(p.addedAt)}
        )
        from ${p}
        where ${col(p.accountId)} = ${live.accountId}
          and ${col(p.rpId)} = (select rp_id from challenge)
      ), '[]'::json) as existing
  `);
  const pre = preRows[0];
  if (!pre || !pre.rp_id || pre.user_handle === null) return { outcome: 'challenge_used' };
  const userHandle = pre.user_handle;
  if (pre.duplicate) return { outcome: 'already_registered' };
  if (pre.key_count >= PASSKEY_ACCOUNT_LIMIT) return { outcome: 'limit_reached' };
  const { rows: savedRows } = await tx.execute<{
    gate_pass_id: string | null;
    passkey_id: string | null;
  }>(sql`
    with pass as materialized (
      select ${col(g.id)} as id
      from ${g}
      where ${col(g.accountId)} = ${live.accountId}
        and ${col(g.browserSessionId)} = ${live.id}
        and ${col(g.action)} = 'passkey_add'
        and ${col(g.status)} = 'open'
        and ${col(g.expiresAt)} > now()
      order by ${col(g.passedAt)} desc
      limit 1
      for update
    ),
    consumed_challenge as (
      update ${c}
      set ${col(c.status)} = 'consumed', ${col(c.consumedAt)} = now()
      where ${col(c.challengeHash)} = ${bytes(input.challengeHash)}
        and exists (select 1 from pass)
      returning ${col(c.challengeHash)} as challenge_hash
    ),
    consumed_pass as (
      update ${g}
      set ${col(g.status)} = 'consumed', ${col(g.consumedAt)} = now()
      where ${col(g.id)} = (select id from pass)
      returning ${col(g.id)} as id
    ),
    inserted as (
      insert into ${p} (${col(p.accountId)}, ${col(p.credentialId)}, ${col(p.publicKey)}, ${col(p.signCount)},
        ${col(p.aaguid)}, ${col(p.transports)}, ${col(p.backupEligible)}, ${col(p.backedUp)}, ${col(p.rpId)},
        ${col(p.name)}, ${col(p.userHandle)}, ${col(p.gatePassId)}, ${col(p.registrationChallengeHash)})
      select ${live.accountId}, ${credentialId}, ${bytes(input.publicKey)}, ${input.signCount.toString()},
        ${input.aaguid}, ${sql.param(input.transports)}::text[], ${input.backupEligible}, ${input.backedUp && input.backupEligible},
        ${pre.rp_id}, ${input.name}, ${bytes(userHandle)}, pass.id, ${bytes(input.challengeHash)}
      from pass
      where exists (select 1 from consumed_challenge)
        and exists (select 1 from consumed_pass)
      returning ${col(p.id)} as id
    )
    select
      (select id from pass) as gate_pass_id,
      (select id from inserted) as passkey_id
  `);
  const saved = savedRows[0];
  if (!saved || !saved.gate_pass_id || !saved.passkey_id) {
    await auditSessionGateRefusal(
      tx,
      input.environment,
      live,
      'passkey_add',
      'tier A gate pass required'
    );
    return { outcome: 'gate_required' };
  }
  const passkeyId = saved.passkey_id;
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
      rpId: pre.rp_id,
      gatePassId: saved.gate_pass_id,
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
  const existingRows = pre.existing ?? [];
  const existing: { credentialId: Uint8Array; userHandle: Uint8Array }[] = existingRows.map(
    row => ({
      credentialId: new Uint8Array(Buffer.from(row.credentialId, 'hex')),
      userHandle: new Uint8Array(Buffer.from(row.userHandle, 'hex')),
    })
  );
  // Under concurrent registrations, a later-started transaction can acquire the account lock
  // and commit first with `added_at > now()`. Placing the new credential (inserted with default
  // `added_at = now()`) before any such rows keeps `ORDER BY added_at` without a post-insert read.
  const firstAfterNow = existingRows.findIndex(row => row.beforeNow === false);
  const insertAt = firstAfterNow === -1 ? existing.length : firstAfterNow;
  existing.splice(insertAt, 0, { credentialId, userHandle: bytes(userHandle) });
  return {
    outcome: 'registered',
    passkeyId,
    accepted: groupPasskeyUsers(existing),
  };
}

function groupPasskeyUsers(
  rows: { credentialId: Uint8Array; userHandle: Uint8Array }[]
): PasskeyUser[] {
  const users = new Map<string, string[]>();
  for (const row of rows) {
    const userId = base64url(row.userHandle);
    const credentialIds = users.get(userId);
    if (credentialIds === undefined) users.set(userId, [base64url(row.credentialId)]);
    else credentialIds.push(base64url(row.credentialId));
  }
  return [...users].map(([userId, credentialIds]) => ({ userId, credentialIds }));
}

/** `accountId`'s passkeys for `rpId`, oldest first, grouped by the user handle of each. */
async function passkeyUsers(tx: UtsDb, accountId: string, rpId: string): Promise<PasskeyUser[]> {
  const rows = await tx
    .select({ credentialId: p.credentialId, userHandle: p.userHandle })
    .from(p)
    .where(and(eq(p.accountId, accountId), eq(p.rpId, rpId)))
    .orderBy(p.addedAt);
  return groupPasskeyUsers(rows);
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
