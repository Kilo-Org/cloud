import { KILO_WEB_CLIENT_ID, audienceOfScope, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { accounts, authorizationCodes, browserSessions, stepUps } from '../db/schema';
import { roleAllowsScopes, selectTokenScopes } from '../grants/refresh-queries';
import { needsPerSessionMint } from '../scopes/policy';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  lockSelectedOrgAuthority,
  orgAuthorityRole,
  originalConnectionLive,
} from '../subjects/selected-sso';
import { liveFeedEntries } from '../revocation/store';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { writeSessionAudit } from './session-audit';
import {
  acceptClientAssertion,
  browserSessionColumns,
  browserSessionIdleInterval,
  byteaParameter,
  subjectNotRevoked,
  type BrowserSessionProjection,
} from './session-queries';
import type { WebCodeInput, WebCodeResult, WebSession } from './store';

/** The current handle's sign-in facts of a stored browser session, built once for the isolate. */
const CurrentHandleSessionSchema = z.object({
  handleAuthTime: z.string(),
  handleIssuedAt: z.string(),
  handleAmr: z.array(z.string()).min(1),
});

export function currentHandleSession(row: BrowserSessionProjection): WebSession {
  const current = CurrentHandleSessionSchema.parse(row);
  return {
    sessionId: row.id,
    subject: row.accountId,
    authTime: new Date(current.handleAuthTime),
    amr: current.handleAmr,
    sso:
      row.ssoConnectionId === null
        ? null
        : { connection: row.ssoConnectionId, organization: row.ssoOrganizationId },
    issuedAt: new Date(current.handleIssuedAt),
    idleExpiresAt: new Date(row.idleExpiresAt),
    expiresAt: new Date(row.expiresAt),
  };
}

async function tokenDetails(row: BrowserSessionProjection, scopes: string[], at: string) {
  const session = currentHandleSession(row);
  const mintTime = new Date(at);
  const tokenIds = scopes.map(() => crypto.randomUUID());
  const lifetime = scopes.map(accessTokenLifetimeSeconds);
  const cap = Math.max(
    0,
    Math.floor(session.idleExpiresAt.getTime() / 1000) - Math.floor(mintTime.getTime() / 1000)
  );
  const attributes = {
    tokenRefs: tokenIds,
    scopes,
    audiences: scopes.map(audienceOfScope),
    tokenLifetimeSeconds: lifetime.map(String),
    tokenLifetimeCapSeconds: lifetime.map(seconds => String(Math.min(seconds, cap))),
  };
  return {
    attributes,
    minted: {
      session,
      mintTime,
      subjectId: session.subject,
      ssoOrganizationId: session.sso?.organization ?? null,
      authTime: session.authTime,
      amr: session.amr,
      tokenIds,
      scopes,
    },
  };
}

/**
 * The exchange's account: active, or masked by a prepared authority hold that saved an active
 * account. One statement answers both from one snapshot, so a hold that began on an account
 * blocked already stays `blocked`. An unknown account is terminal.
 */
async function accountStanding(
  tx: UtsDb,
  accountId: string
): Promise<'active' | 'held' | 'blocked'> {
  const [state] = await tx
    .select({
      active: sql<boolean>`${accounts.status} = 'active'`,
      held: sql<boolean>`(${accounts.status} = 'blocked' AND EXISTS (
        SELECT 1 FROM uts.authority_holds AS h
        WHERE h.subject = ${accounts.id}
          AND h.state = 'prepared'
          AND h.saved_status = 'active'
      ))`,
    })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (state === undefined) return 'blocked';
  if (state.active) return 'active';
  return state.held ? 'held' : 'blocked';
}

export async function exchangeWebCode(
  tx: UtsDb,
  input: WebCodeInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
): Promise<WebCodeResult> {
  const codeHash = byteaParameter(input.codeHash);
  const handleHash = byteaParameter(input.handleHash);
  const match = eq(authorizationCodes.codeHash, codeHash);
  const prepared = input.recovery;
  if (prepared) {
    if (input.clientId !== KILO_WEB_CLIENT_ID) return { outcome: 'invalid_grant' };
    const [code] = await tx
      .select({ sessionId: authorizationCodes.browserSessionId })
      .from(authorizationCodes)
      .where(
        and(
          match,
          eq(authorizationCodes.clientId, KILO_WEB_CLIENT_ID),
          eq(authorizationCodes.codeChallenge, input.codeChallenge),
          eq(authorizationCodes.accountId, prepared.subject),
          gt(authorizationCodes.authTime, prepared.freshAfter.toISOString()),
          isNull(authorizationCodes.orgId),
          sql`${authorizationCodes.scopes} = ARRAY['uts:browser-session.read']::text[]`,
          gt(authorizationCodes.expiresAt, sql`now()`)
        )
      )
      .for('update');
    if (!code?.sessionId) return { outcome: 'invalid_grant' };
    const [session] = await tx
      .select({ id: browserSessions.id })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.id, code.sessionId),
          eq(browserSessions.accountId, prepared.subject),
          isNotNull(browserSessions.tokenHash),
          gt(browserSessions.authTime, prepared.freshAfter.toISOString())
        )
      )
      .for('update');
    if (!session) return { outcome: 'invalid_grant' };
  }
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  const [row] = await tx
    .select({
      code: authorizationCodes,
      fresh: sql<boolean>`${gt(authorizationCodes.expiresAt, sql`now()`)}`,
    })
    .from(authorizationCodes)
    .where(
      and(
        match,
        eq(authorizationCodes.clientId, input.clientId),
        eq(authorizationCodes.clientKind, 'first_party'),
        isNull(authorizationCodes.dpopJkt),
        eq(authorizationCodes.redirectUri, input.redirectUri),
        eq(authorizationCodes.codeChallenge, input.codeChallenge)
      )
    )
    .for('update');
  const code = row?.code;
  if (!code?.browserSessionId) return { outcome: 'invalid_grant' };
  // RFC 6749 section 4.1.2 / OAuth 2.1 section 4.1.3: every authorization code is strictly
  // single-use. A replay that matches the full binding revokes the issued browser session.
  if (code.status === 'consumed') {
    const [revoked] = await tx
      .update(browserSessions)
      .set({
        status: 'revoked',
        revokedAt: sql`now()`,
        revokeReason: 'reuse_detected',
      })
      .where(
        and(eq(browserSessions.id, code.browserSessionId), eq(browserSessions.status, 'active'))
      )
      .returning({ id: browserSessions.id });
    if (revoked) {
      await writeSessionAudit(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.authorization_code.reused',
        activity: 99,
        detail: 'session revoked',
        accountId: code.accountId,
        attributes: {
          clientId: code.clientId,
          codeRef: codeHash.toString('base64url').slice(0, 8),
          sessionId: code.browserSessionId,
        },
      });
      return {
        outcome: 'invalid_grant',
        feedEntries: await liveFeedEntries(tx, 'session', code.browserSessionId),
      };
    }
    return { outcome: 'invalid_grant' };
  }
  if (!row.fresh) return { outcome: 'invalid_grant' };
  const chosen = selectTokenScopes(code.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
  if (needsPerSessionMint(chosen.scopes, utsScopeEntry)) return { outcome: 'invalid_scope' };
  if (code.orgId !== null) {
    authorityForBoundRow(code.orgId, authority);
    await lockSelectedOrgAuthority(tx, code.accountId, authority);
  }
  // A step-up that completed after this code was issued already moved the session's proof
  // forward. Exchanging the older code would mint a token from the stale proof, so the code is
  // refused before it is consumed or the stepped-up handle is rotated; its timestamp and its
  // methods stay one pair. Postgres compares both sides, so neither loses its microseconds to a
  // JavaScript `Date`. The same lock statement carries the transaction clock the mint uses, so a
  // second `SELECT now()` is unnecessary.
  const [locked] = await tx
    .select({
      session: browserSessionColumns(browserSessions),
      at: sql<string>`now()::text`,
      handleNewerThanCode: sql<boolean>`${browserSessions.handleAuthTime} IS NOT NULL AND ${browserSessions.handleAuthTime} > ${code.createdAt}::timestamptz`,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, code.browserSessionId),
        eq(browserSessions.accountId, code.accountId),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        subjectNotRevoked(tx, browserSessions.accountId, browserSessions.createdAt)
      )
    )
    .for('update');
  if (!locked) return { outcome: 'invalid_grant' };
  const session = locked.session;
  if (locked.handleNewerThanCode) return { outcome: 'invalid_grant' };
  // The code, its session and its proof are valid here, so a prepared hold that masks an
  // otherwise active account answers its own retryable refusal and the code stays unconsumed: the
  // same callback completes once the hold aborts. Every invalid, expired, spent or revoked input
  // returned `invalid_grant` above, so a hold never revives one, and a permanent block stays
  // terminal below.
  if (!browserSessionSatisfiesOrgSso(authority, session)) {
    return { outcome: 'invalid_grant' };
  }
  // The session's original WorkOS connection must still be live, whatever the code's
  // organization policy: a disabled or rotated connection ends admissions from it.
  if (
    !originalConnectionLive(sessionSso, {
      connection: session.ssoConnectionId,
      organization: session.ssoOrganizationId,
    })
  )
    return { outcome: 'invalid_grant' };
  if (!roleAllowsScopes(chosen.scopes, orgAuthorityRole(authority))) {
    return { outcome: 'invalid_scope' };
  }
  const standing = await accountStanding(tx, code.accountId);
  if (standing === 'held') return { outcome: 'account_held' };
  if (standing !== 'active') return { outcome: 'invalid_grant' };
  const [step] = await tx
    .select({ at: sql<string | null>`max(${stepUps.completedAt})::text` })
    .from(stepUps)
    .where(
      and(
        eq(stepUps.accountId, code.accountId),
        eq(stepUps.browserSessionId, session.id),
        gt(stepUps.completedAt, code.authTime),
        lte(stepUps.completedAt, code.createdAt)
      )
    );
  const candidateAuthTime = sql`greatest(${code.authTime}::timestamptz, ${step.at}::timestamptz)`;
  // A step-up that moved the session's proof forward after this code's sign-in stays as the one
  // pair: replacing its timestamp with the older candidate would drop the passkey it proved.
  const keepHandleProof = sql`${browserSessions.handleAuthTime} IS NOT NULL AND ${browserSessions.handleAuthTime} > ${candidateAuthTime}`;
  await tx
    .update(authorizationCodes)
    .set({ status: 'consumed', consumedAt: sql`now()`, grantId: session.id })
    .where(match);
  const candidateAmr =
    step.at !== null && !code.amr.includes('passkey') ? [...code.amr, 'passkey'] : code.amr;
  const amr = sql`${sql.param(candidateAmr)}::uts.auth_method[]`;
  // The purpose a step-up ceremony proved belongs to that exact proof: it survives only while
  // the handle keeps the same time and methods, never beside a newer or different pair.
  const sameHandleProof = sql`(${keepHandleProof}) OR (${browserSessions.handleAuthTime} = ${candidateAuthTime}
    AND ${browserSessions.handleAmr} @> ${amr} AND ${browserSessions.handleAmr} <@ ${amr})`;
  const [live] = await tx
    .update(browserSessions)
    .set({
      handleHash,
      handleIssuedAt: sql`now()`,
      handleAuthTime: sql`CASE WHEN ${keepHandleProof} THEN ${browserSessions.handleAuthTime} ELSE ${candidateAuthTime} END`,
      handleAmr: sql`CASE WHEN ${keepHandleProof} THEN ${browserSessions.handleAmr} ELSE ${amr} END`,
      handleStepUpPurpose: sql`CASE WHEN ${sameHandleProof} THEN ${browserSessions.handleStepUpPurpose} END`,
      lastSeenAt: sql`now()`,
      idleExpiresAt: sql`least(${browserSessions.expiresAt}, now() + ${browserSessionIdleInterval})`,
    })
    .where(eq(browserSessions.id, session.id))
    .returning(browserSessionColumns(browserSessions));
  const { attributes, minted } = await tokenDetails(live, chosen.scopes, locked.at);
  await writeSessionAudit(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.token.issued',
    activity: 1,
    accountId: code.accountId,
    attributes: {
      ...attributes,
      grantType: 'authorization_code',
      clientId: code.clientId,
      clientKind: 'confidential_web',
      sessionId: live.id,
      rotation: 'session_handle',
      codeRef: codeHash.toString('base64url').slice(0, 8),
      handleRef: handleHash.toString('base64url').slice(0, 8),
      org: code.orgId,
    },
  });
  return {
    outcome: 'issued',
    ...minted,
    orgRole: orgAuthorityRole(authority),
    orgId: code.orgId,
  };
}
