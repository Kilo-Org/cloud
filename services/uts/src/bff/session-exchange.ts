import {
  KILO_WEB_CLIENT_ID,
  UTS_BROWSER_SESSION_READ_SCOPE,
  audienceOfScope,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { accounts, authorizationCodes, browserSessions, stepUps } from '../db/schema';
import { roleAllowsScopes, selectTokenScopes } from '../grants/refresh-queries';
import { needsPerSessionMint } from '../scopes/policy';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { tryLockSubjectShared } from '../subjects/authority-locks';
import { browserSessionLivenessSql, preparedHoldAccountMaskSql } from '../subjects/predicates';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  lockSelectedOrgAuthority,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  originalConnectionLive,
  preparedHoldSql,
} from '../subjects/selected-sso';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { writeSessionAudit } from './session-audit';
import {
  acceptClientAssertion,
  browserSessionColumns,
  browserSessionIdleInterval,
  byteaParameter,
  type BrowserSessionProjection,
} from './session-queries';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../grants/personal-sso';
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

type ExchangeCode = Pick<
  typeof authorizationCodes.$inferSelect,
  | 'accountId'
  | 'browserSessionId'
  | 'clientId'
  | 'clientKind'
  | 'redirectUri'
  | 'codeChallenge'
  | 'scopes'
  | 'orgId'
  | 'authTime'
  | 'createdAt'
  | 'expiresAt'
  | 'status'
  | 'amr'
  | 'dpopJkt'
>;

type ExchangeCodeKey = keyof ExchangeCode;

function exchangeCodeColumnsOf<Table extends Record<ExchangeCodeKey, AnyPgColumn>>(
  table: Table
): Pick<Table, ExchangeCodeKey> {
  return {
    accountId: table.accountId,
    browserSessionId: table.browserSessionId,
    clientId: table.clientId,
    clientKind: table.clientKind,
    redirectUri: table.redirectUri,
    codeChallenge: table.codeChallenge,
    scopes: table.scopes,
    orgId: table.orgId,
    authTime: table.authTime,
    createdAt: table.createdAt,
    expiresAt: table.expiresAt,
    status: table.status,
    amr: table.amr,
    dpopJkt: table.dpopJkt,
  };
}

const exchangeCodeColumns: Pick<typeof authorizationCodes, ExchangeCodeKey> =
  exchangeCodeColumnsOf(authorizationCodes);

type AccountStanding = 'active' | 'held' | 'blocked';

function standingOf(
  active: boolean | null | undefined,
  held: boolean | null | undefined
): AccountStanding {
  if (active === true) return 'active';
  return held === true ? 'held' : 'blocked';
}

const accountHeldSql = preparedHoldAccountMaskSql(accounts.status, accounts.id);

type UpdatedSessionRow = {
  id: string;
  account_id: string;
  idle_expires_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoke_reason: BrowserSessionProjection['revokeReason'];
  handle_issued_at: string | null;
  handle_auth_time: string | null;
  handle_amr: BrowserSessionProjection['handleAmr'];
  sso_connection_id: string | null;
  sso_organization_id: string | null;
  handle_step_up_purpose: string | null;
};

function updatedSessionProjection(row: UpdatedSessionRow): BrowserSessionProjection {
  return {
    id: row.id,
    accountId: row.account_id,
    idleExpiresAt: row.idle_expires_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
    handleIssuedAt: row.handle_issued_at,
    handleAuthTime: row.handle_auth_time,
    handleAmr: row.handle_amr,
    ssoConnectionId: row.sso_connection_id,
    ssoOrganizationId: row.sso_organization_id,
    handleStepUpPurpose: row.handle_step_up_purpose,
  };
}

export async function exchangeWebCode(
  tx: UtsDb,
  input: WebCodeInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<WebCodeResult> {
  const codeHash = byteaParameter(input.codeHash);
  const handleHash = byteaParameter(input.handleHash);
  const match = eq(authorizationCodes.codeHash, codeHash);
  const prepared = input.recovery;

  let recovered:
    | {
        code: ExchangeCode;
        session: BrowserSessionProjection;
        at: string;
        sessionValid: boolean;
      }
    | undefined;
  if (prepared) {
    if (input.clientId !== KILO_WEB_CLIENT_ID) return { outcome: 'invalid_grant' };
    // Aliases keep Drizzle's `FOR UPDATE OF` relation names unqualified, as PostgreSQL requires.
    const lockedCode = alias(authorizationCodes, 'authorization_codes');
    const lockedSession = alias(browserSessions, 'browser_sessions');
    const recoveryCodePredicates = and(
      eq(lockedCode.codeHash, codeHash),
      eq(lockedCode.clientId, KILO_WEB_CLIENT_ID),
      eq(lockedCode.codeChallenge, input.codeChallenge),
      eq(lockedCode.accountId, prepared.subject),
      gt(lockedCode.authTime, prepared.freshAfter.toISOString()),
      isNull(lockedCode.orgId),
      sql`${lockedCode.scopes} = ARRAY[${UTS_BROWSER_SESSION_READ_SCOPE}]::text[]`,
      gt(lockedCode.expiresAt, sql`now()`)
    );
    const recoverySessionPredicates = and(
      eq(lockedSession.accountId, prepared.subject),
      isNotNull(lockedSession.tokenHash),
      // The code's `auth_time` is the session's creation, which a silent provider sign-in renews.
      gt(lockedSession.provenAuthTime, prepared.freshAfter.toISOString())
    );
    const recoverySessionLive = browserSessionLivenessSql({
      status: lockedSession.status,
      idleExpiresAt: lockedSession.idleExpiresAt,
      expiresAt: lockedSession.expiresAt,
      accountId: lockedSession.accountId,
      issuedAt: lockedSession.createdAt,
    });
    // Recovery locks the joined code and session rows once, before spending the assertion, and
    // projects every fact needed to validate the remaining predicates from that locked snapshot.
    const [row] = await tx
      .select({
        code: exchangeCodeColumnsOf(lockedCode),
        session: browserSessionColumns(lockedSession),
        at: sql<string>`now()::text`,
        handleNewerThanCode: sql<boolean>`${lockedSession.handleAuthTime} IS NOT NULL AND ${lockedSession.handleAuthTime} > ${lockedCode.createdAt}::timestamptz`,
        sessionLive: sql<boolean>`(${recoverySessionLive ?? sql`true`}) IS TRUE`,
        handleMatches: sql<boolean>`${lockedSession.handleHash} = ${handleHash}`,
      })
      .from(lockedCode)
      .innerJoin(lockedSession, eq(lockedSession.id, lockedCode.browserSessionId))
      .where(and(recoveryCodePredicates, recoverySessionPredicates))
      .for('update', { of: [lockedCode, lockedSession] });
    if (row === undefined) return { outcome: 'invalid_grant' };
    const { jkt, jti, expiresAt } = input.assertion;
    if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
      return { outcome: 'assertion_replay' };
    if (
      row.code.browserSessionId === null ||
      row.code.clientId !== input.clientId ||
      row.code.clientKind !== 'first_party' ||
      row.code.dpopJkt !== null ||
      row.code.redirectUri !== input.redirectUri ||
      row.code.codeChallenge !== input.codeChallenge
    )
      return { outcome: 'invalid_grant' };
    recovered = {
      code: row.code,
      session: row.session,
      at: row.at,
      sessionValid:
        row.sessionLive &&
        !row.handleNewerThanCode &&
        (row.code.status !== 'consumed' || row.handleMatches),
    };
  } else {
    const { jkt, jti, expiresAt } = input.assertion;
    if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
      return { outcome: 'assertion_replay' };
  }

  let code: ExchangeCode;
  if (recovered !== undefined) {
    code = recovered.code;
  } else {
    const [selected] = await tx
      .select(exchangeCodeColumns)
      .from(authorizationCodes)
      .where(
        and(
          match,
          gt(authorizationCodes.expiresAt, sql`now()`),
          eq(authorizationCodes.clientId, input.clientId),
          eq(authorizationCodes.clientKind, 'first_party'),
          isNull(authorizationCodes.dpopJkt),
          eq(authorizationCodes.redirectUri, input.redirectUri),
          eq(authorizationCodes.codeChallenge, input.codeChallenge)
        )
      )
      .for('update');
    if (!selected?.browserSessionId) return { outcome: 'invalid_grant' };
    code = selected;
  }
  if (!code.browserSessionId) return { outcome: 'invalid_grant' };
  const retry = code.status === 'consumed';
  const chosen = selectTokenScopes(code.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
  if (needsPerSessionMint(chosen.scopes, utsScopeEntry)) return { outcome: 'invalid_scope' };
  if (code.orgId !== null) {
    authorityForBoundRow(code.orgId, authority);
    await lockSelectedOrgAuthority(tx, code.accountId, authority);
  } else if (!(await tryLockSubjectShared(tx, code.accountId))) {
    // A personal exchange is fenced against a concurrent authority hold before reading the
    // session or account standing and before consuming the code or rotating the handle. The
    // non-blocking lock refuses retryably rather than queueing behind the hold.
    orgAuthorityUnavailable();
  }

  let session: BrowserSessionProjection;
  let at: string;
  if (recovered !== undefined) {
    if (!recovered.sessionValid) return { outcome: 'invalid_grant' };
    session = recovered.session;
    at = recovered.at;
  } else {
    // The alias keeps `FOR UPDATE OF` unqualified, as PostgreSQL requires.
    const lockedSession = alias(browserSessions, 'browser_sessions');
    const [locked] = await tx
      .select({
        session: browserSessionColumns(lockedSession),
        at: sql<string>`now()::text`,
        handleNewerThanCode: sql<boolean>`${lockedSession.handleAuthTime} IS NOT NULL AND ${lockedSession.handleAuthTime} > ${code.createdAt}::timestamptz`,
      })
      .from(lockedSession)
      .where(
        and(
          eq(lockedSession.id, code.browserSessionId),
          eq(lockedSession.accountId, code.accountId),
          browserSessionLivenessSql({
            status: lockedSession.status,
            idleExpiresAt: lockedSession.idleExpiresAt,
            expiresAt: lockedSession.expiresAt,
            accountId: lockedSession.accountId,
            issuedAt: lockedSession.createdAt,
          }),
          retry ? eq(lockedSession.handleHash, handleHash) : undefined
        )
      )
      .for('update', { of: lockedSession });
    if (!locked) return { outcome: 'invalid_grant' };
    if (locked.handleNewerThanCode) return { outcome: 'invalid_grant' };
    session = locked.session;
    at = locked.at;
  }
  // The code, its session and its proof are valid here, so a prepared hold that masks an
  // otherwise active account answers its own retryable refusal and the code stays unconsumed: the
  // same callback completes once the hold aborts. Every invalid, expired, spent or revoked input
  // returned `invalid_grant` above, so a hold never revives one, and a permanent block stays
  // terminal below.
  if (!browserSessionSatisfiesOrgSso(authority, session)) {
    return { outcome: 'invalid_grant' };
  }
  // The session's original WorkOS connection must still be live, whatever the code's
  // organization policy: a disabled or rotated connection ends admissions from it. For a
  // personal web code (`orgId === null`), also check primary-email domain SSO honoring mode.
  const proof = {
    connection: session.ssoConnectionId,
    organization: session.ssoOrganizationId,
  };
  if (code.orgId === null) {
    const effectivePersonal =
      personal === noPersonalGrantSso && sessionSso !== undefined
        ? { ...personal, sessionSso }
        : personal;
    if (
      !personalGrantSsoAllows(effectivePersonal, proof, {
        flow: 'web_authorization_code',
        clientKind: 'first_party',
        grantId: session.id,
      })
    ) {
      return { outcome: 'invalid_grant' };
    }
  } else if (!originalConnectionLive(sessionSso, proof)) {
    return { outcome: 'invalid_grant' };
  }
  if (!roleAllowsScopes(chosen.scopes, orgAuthorityRole(authority))) {
    return { outcome: 'invalid_scope' };
  }
  // A separate statement after the session row lock takes a fresh READ COMMITTED snapshot: a
  // prepared hold or step-up that committed while this transaction waited for the row lock is
  // visible here, where folding it into the locking statement would have read the pre-wait
  // snapshot. On a code retry the handle is not rotated, so no step-up timestamp is folded.
  const stepAtSql = retry
    ? sql<string | null>`null::text`
    : sql<string | null>`(SELECT max(${stepUps.completedAt})::text
        FROM uts.step_ups
        WHERE ${stepUps.accountId} = ${code.accountId}
          AND ${stepUps.browserSessionId} = ${session.id}
          AND ${stepUps.completedAt} > ${code.authTime}
          AND ${stepUps.completedAt} <= ${code.createdAt})`;
  // Recovery read its session before the subject lock, so a subject revocation can have committed
  // since. Its rows stay locked, so only the revocation cutoffs can have moved.
  const sessionEndedSql =
    recovered === undefined
      ? sql<boolean>`false`
      : sql<boolean>`(NOT EXISTS (
          SELECT 1 FROM uts.browser_sessions AS recovered_session
          WHERE recovered_session.id = ${session.id}
            AND ${browserSessionLivenessSql({
              status: sql`recovered_session.status`,
              idleExpiresAt: sql`recovered_session.idle_expires_at`,
              expiresAt: sql`recovered_session.expires_at`,
              accountId: sql`recovered_session.account_id`,
              issuedAt: sql`recovered_session.created_at`,
            })}
        ))`;
  const [account] = await tx
    .select({
      sessionEnded: sessionEndedSql,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      accountHeld: accountHeldSql,
      preparedHold: preparedHoldSql(code.accountId),
      stepAt: stepAtSql,
    })
    .from(accounts)
    .where(eq(accounts.id, code.accountId));
  if (account?.sessionEnded === true) return { outcome: 'invalid_grant' };
  const standing = standingOf(account?.accountActive, account?.accountHeld);
  const stepAt = account?.stepAt ?? null;
  if (standing === 'held') return { outcome: 'account_held' };
  if (standing !== 'active') return { outcome: 'invalid_grant' };
  if (account?.preparedHold === true) orgAuthorityUnavailable();
  let live = session;
  if (!retry) {
    const candidateAuthTime = sql`greatest(${code.authTime}::timestamptz, ${stepAt}::timestamptz)`;
    // A step-up that moved the session's proof forward after this code's sign-in stays as the one
    // pair: replacing its timestamp with the older candidate would drop the passkey it proved.
    const keepHandleProof = sql`${browserSessions.handleAuthTime} IS NOT NULL AND ${browserSessions.handleAuthTime} > ${candidateAuthTime}`;
    const candidateAmr =
      stepAt !== null && !code.amr.includes('passkey') ? [...code.amr, 'passkey'] : code.amr;
    const amr = sql`${sql.param(candidateAmr)}::uts.auth_method[]`;
    // The purpose a step-up ceremony proved belongs to that exact proof: it survives only while
    // the handle keeps the same time and methods, never beside a newer or different pair.
    const sameHandleProof = sql`(${keepHandleProof}) OR (${browserSessions.handleAuthTime} = ${candidateAuthTime}
      AND ${browserSessions.handleAmr} @> ${amr} AND ${browserSessions.handleAmr} <@ ${amr})`;
    // The code consumption and handle rotation commit atomically as one writable CTE.
    const { rows } = await tx.execute<UpdatedSessionRow>(sql`
      WITH consumed_code AS (
        UPDATE uts.authorization_codes
        SET status = 'consumed', consumed_at = now(), grant_id = ${session.id}
        WHERE ${match}
      ),
      rotated_session AS (
        UPDATE uts.browser_sessions
        SET handle_hash = ${handleHash},
            handle_issued_at = now(),
            handle_auth_time = CASE WHEN ${keepHandleProof} THEN handle_auth_time ELSE ${candidateAuthTime} END,
            handle_amr = CASE WHEN ${keepHandleProof} THEN handle_amr ELSE ${amr} END,
            handle_step_up_purpose = CASE WHEN ${sameHandleProof} THEN handle_step_up_purpose END,
            last_seen_at = now(),
            idle_expires_at = least(expires_at, now() + ${browserSessionIdleInterval})
        WHERE id = ${session.id}
        RETURNING
          id, account_id,
          idle_expires_at::text AS idle_expires_at, expires_at::text AS expires_at,
          revoked_at::text AS revoked_at, revoke_reason,
          handle_issued_at::text AS handle_issued_at,
          handle_auth_time::text AS handle_auth_time, handle_amr::text[] AS handle_amr,
          sso_connection_id, sso_organization_id, handle_step_up_purpose
      )
      SELECT * FROM rotated_session
    `);
    const updated = rows[0];
    if (updated === undefined) throw new Error('Exchange did not rotate the browser session');
    live = updatedSessionProjection(updated);
  }
  const { attributes, minted } = await tokenDetails(live, chosen.scopes, at);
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
      rotation: retry ? 'code_retry' : 'session_handle',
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
