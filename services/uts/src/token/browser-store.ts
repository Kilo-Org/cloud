import { randomUUID } from 'node:crypto';
import type { SECRET_CRUD_APPROVAL_ACTIONS } from '@kilocode/sts-contracts/service-names';
import {
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_WEB_CLIENT_ID,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  STS_SECRET_CRUD_SCOPE,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  hasInteractiveBrowserSignIn,
  isPersonalRuntimeControlScope,
  type UtsDecisionBinding,
  type UtsOrgRole,
} from '@kilocode/uts-contracts';
import { and, eq, exists, gt, lt, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import {
  browserHandleEndedSql,
  browserSessionIdleInterval,
  browserSessionTouchInterval,
  byteaParameter,
  preflightWebSessionStateWithAssertion,
  webSessionStateWithAssertion,
  type BrowserSessionProjection,
  type WebSessionStateWithProof,
} from '../bff/session-queries';
import type { MintInput, MintRefusalOutcome, MintResult, PrepareMintResult } from '../bff/store';
import type { UtsDb } from '../db/client';
import { browserSessions, secretCrudConfirmations, webauthnChallenges } from '../db/schema';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { staffStepUpPurposeForScope } from '../signin/passkey/step-up-purpose';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityAnswerVersion,
  authorityFenceSql,
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
} from '../subjects/selected-sso';
import { accessTokenLifetimeSeconds } from './mint';

const session = browserSessions;
const now = sql`now()`;
const touchBefore = sql`now() - ${browserSessionTouchInterval}`;
const deadline = sql<string>`least(${session.idleExpiresAt}, ${session.expiresAt})::text`;

type MintBase = {
  live: BrowserSessionProjection;
  mintTime: Date;
  needsTouch: boolean;
  freshPasskey: boolean;
  fenceVersion: number | undefined;
  handleAuthTime: string;
  handleAmr: string[];
  connectionLive: boolean;
};

/** The shared pre-write screening of a mint snapshot, preserving the statement's refusal order. */
function screenMintSnapshot(
  input: MintInput,
  snapshot: WebSessionStateWithProof,
  authority: OrgAuthorityAnswer | null
): { outcome: MintRefusalOutcome } | MintBase {
  const { state, proofAccepted, connectionLive, subjectLocked } = snapshot;
  if (state?.sessionLive && !state.accountActive && state.accountHeld) {
    return { outcome: 'temporarily_unavailable' };
  }
  if (state === undefined || !state.sessionLive || !state.accountActive) {
    return { outcome: 'invalid_session' };
  }
  // A dead original connection is an invalid session, except that an organization-bound mint
  // first classifies against the organization's live authority below: a proof that names
  // another organization's authority is `org_denied` there, not a dead session. The check
  // still refuses after that block when the organization admits the proof but the connection
  // itself is gone.
  if (!connectionLive && input.orgId === null) {
    return { outcome: 'invalid_session' };
  }
  const live = state.session;
  if (!live.handleAmr || !live.handleAuthTime) return { outcome: 'invalid_session' };
  const mintTime = new Date(state.at);
  if (!proofAccepted) {
    return { outcome: 'assertion_replay' };
  }
  // A staff-only scope is minted only for an account on the staff list; the passkey step-up below
  // is a second gate, not a substitute.
  if (input.staff !== undefined && !input.staff.accountIds.has(live.accountId)) {
    return { outcome: 'staff_required' };
  }
  if (isPersonalRuntimeControlScope(input.scope)) {
    if (input.orgId !== null) return { outcome: 'org_denied' };
    if (!hasInteractiveBrowserSignIn(live.handleAmr)) {
      return { outcome: 'invalid_session' };
    }
  }
  if (!subjectLocked) orgAuthorityUnavailable();
  // The shared subject lock was acquired in the snapshot statement, strictly before the
  // row-lock statements below, so their projected authority fence reads a fresh snapshot.
  const boundAuthority = authorityForBoundRow(input.orgId, authority);
  const fenceVersion = input.orgId === null ? undefined : authorityAnswerVersion(boundAuthority);
  return {
    live,
    mintTime,
    needsTouch: state.needsTouch,
    freshPasskey: state.freshPasskey,
    fenceVersion,
    handleAuthTime: live.handleAuthTime,
    handleAmr: live.handleAmr,
    connectionLive,
  };
}

/** The organization-membership, SSO-proof, connection and role gate of a mint. */
function orgRoleForMint(
  input: MintInput,
  live: BrowserSessionProjection,
  authority: OrgAuthorityAnswer | null,
  connectionLive: boolean,
  personal: PersonalGrantSso = noPersonalGrantSso
): { outcome: MintRefusalOutcome } | { orgRole: UtsOrgRole | null } {
  const { orgId, inheritedMembership } = input;
  if (inheritedMembership !== undefined && orgId === null) {
    return { outcome: 'org_denied' };
  }
  let orgRole: UtsOrgRole | null = null;
  if (orgId !== null) {
    // Web's live answer already carries inherited memberships, so an asserted inherited role
    // proves nothing on its own: the live membership, its SSO proof and its role decide.
    if (!orgAuthorityIsMember(authority) || !browserSessionSatisfiesOrgSso(authority, live)) {
      return { outcome: 'org_denied' };
    }
    orgRole = orgAuthorityRole(authority);
    if (inheritedMembership !== undefined && orgRole !== 'admin' && orgRole !== 'owner') {
      return { outcome: 'org_denied' };
    }
  } else if (
    !personalGrantSsoAllows(
      personal,
      {
        connection: live.ssoConnectionId,
        organization: live.ssoOrganizationId,
      },
      {
        flow: 'browser_token',
        clientKind: 'first_party',
        grantId: live.id,
      }
    )
  ) {
    return { outcome: 'invalid_session' };
  }
  if (!connectionLive) return { outcome: 'invalid_session' };
  if (!roleAllowsScopes([input.scope], orgRole)) return { outcome: 'org_denied' };
  return { orgRole };
}

/** The staff step-up and decision-binding gate for a non-confirmation mint. */
function stepUpForMint(
  input: MintInput,
  live: BrowserSessionProjection,
  freshPasskey: boolean
): { outcome: MintRefusalOutcome } | { decisionBinding?: UtsDecisionBinding } {
  if (input.scope !== UTS_KEYS_REVOKE_KID_SCOPE && !input.stepUp) {
    if (input.scope === UTS_RECOVERY_CLEAR_SCOPE) {
      if (input.recoveryClear === undefined) return { outcome: 'step_up_required' };
      return {
        decisionBinding: {
          action: 'recovery_clear',
          subject: input.recoveryClear.subject,
          operation_id: input.recoveryClear.operation_id,
        },
      };
    }
    return {};
  }
  // Only the staff step-up ceremony's own proof for this exact scope opens a step-up-gated
  // staff scope: a generic step-up, a legacy unbound `staff` proof, or a proof for another
  // scope never does.
  const expectedPurpose = staffStepUpPurposeForScope(input.scope);
  if (
    !input.stepUp ||
    !freshPasskey ||
    expectedPurpose === null ||
    live.handleStepUpPurpose !== expectedPurpose
  ) {
    return { outcome: 'step_up_required' };
  }
  if (input.scope === UTS_KEYS_REVOKE_KID_SCOPE) {
    if (input.revokeKid === undefined) return { outcome: 'step_up_required' };
    return { decisionBinding: { action: 'revoke_kid', kid: input.revokeKid } };
  }
  if (input.scope === STS_SECRET_CRUD_SCOPE && input.secretCrudWrite !== undefined) {
    return {
      decisionBinding: {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: input.secretCrudWrite.request_id,
        value_sha256: input.secretCrudWrite.value_sha256,
      },
    };
  }
  if (input.scope === INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE && input.readProxyMint !== undefined) {
    return {
      decisionBinding: {
        action: 'read_proxy_mint',
        service: input.readProxyMint.service,
        ttl_days: input.readProxyMint.ttl_days,
        params_hash: input.readProxyMint.params_hash,
      },
    };
  }
  return {};
}

/** The consumed passkey step-up proof of a confirmation row. */
function verifiedChallenge(tx: UtsDb, live: BrowserSessionProjection) {
  return tx
    .select({ at: sql<string>`${webauthnChallenges.consumedAt}::text` })
    .from(webauthnChallenges)
    .where(
      and(
        eq(webauthnChallenges.challengeHash, secretCrudConfirmations.challengeHash),
        eq(webauthnChallenges.ceremony, 'step_up'),
        eq(webauthnChallenges.status, 'consumed'),
        eq(webauthnChallenges.accountId, live.accountId),
        eq(webauthnChallenges.browserSessionId, live.id)
      )
    );
}

/** The token's decision binding built only from the confirmation record's own columns. */
function decisionBindingOf(confirmation: {
  action: string;
  requestId: string;
  nonce: string;
}): UtsDecisionBinding {
  return {
    action: confirmation.action as (typeof SECRET_CRUD_APPROVAL_ACTIONS)[number],
    request_id: confirmation.requestId,
    nonce: confirmation.nonce,
  };
}

/** The session deadline a preflight can project without touching the session row. */
function projectedSessionDeadline(
  live: BrowserSessionProjection,
  mintTime: Date,
  needsTouch: boolean
): Date {
  const absolute = Date.parse(live.expiresAt);
  const deadlineMs = needsTouch
    ? Math.min(absolute, mintTime.getTime() + UTS_BROWSER_SESSION_IDLE_SECONDS * 1000)
    : Math.min(Date.parse(live.idleExpiresAt), absolute);
  return new Date(deadlineMs);
}

/**
 * Read-only preflight of a browser-session mint: validates the session, assertion, organization
 * authority, role and confirmation code without inserting into `dpop_proofs`, updating
 * `browser_sessions` or `secret_crud_confirmations`, or writing an audit event. The caller signs
 * the returned claims and only then commits the mint with the returned token id.
 */
export async function prepareBrowserToken(
  tx: UtsDb,
  input: MintInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<PrepareMintResult> {
  const hash = byteaParameter(input.handleHash);
  const snapshot = await preflightWebSessionStateWithAssertion(
    tx,
    hash,
    input.assertion,
    sessionSso,
    true
  );
  const screened = screenMintSnapshot(input, snapshot, authority);
  if ('outcome' in screened) return screened;
  const { live, mintTime, needsTouch, freshPasskey, fenceVersion, handleAuthTime, handleAmr } =
    screened;
  // Read-only equivalent of the mint's projected authority fence: a prepared hold or a newer
  // subject operation still refuses the preflight before any signer RPC, and so does a session
  // or account a revocation ended between the snapshot and the subject lock.
  const { rows } = await tx.execute<{ fenced: boolean; ended: boolean }>(sql`
    SELECT (${authorityFenceSql(live.accountId, fenceVersion)}) AS fenced,
      ${browserHandleEndedSql(live.id, input.handleHash)} AS ended
  `);
  if (rows[0]?.fenced === true) orgAuthorityUnavailable();
  if (rows[0]?.ended === true) return { outcome: 'invalid_session' };
  const effectivePersonal =
    personal === noPersonalGrantSso && sessionSso !== undefined
      ? { ...personal, sessionSso }
      : personal;
  const org = orgRoleForMint(input, live, authority, snapshot.connectionLive, effectivePersonal);
  if ('outcome' in org) return org;
  const { orgRole } = org;
  const scopes = [input.scope];
  let decisionBinding: UtsDecisionBinding | undefined;
  let authTime = handleAuthTime;
  let amr = handleAmr;
  if (input.scope === STS_SECRET_CRUD_APPROVE_SCOPE) {
    // The binding comes exclusively from the confirmed UTS-origin confirmation record: the
    // caller presents only the single-use code, never the binding fields. The confirmation's
    // passkey proof is its own spent step-up challenge, which never moved the session handle, so
    // the token's `auth_time` is that challenge's verification and its `amr` names the passkey.
    if (input.confirmationCodeHash === undefined) return { outcome: 'step_up_required' };
    const verified = verifiedChallenge(tx, live);
    const [confirmation] = await tx
      .select({
        action: secretCrudConfirmations.action,
        requestId: secretCrudConfirmations.requestId,
        nonce: secretCrudConfirmations.nonce,
        verifiedAt: sql<string>`(${verified})`,
      })
      .from(secretCrudConfirmations)
      .where(
        and(
          eq(
            secretCrudConfirmations.confirmationCodeHash,
            byteaParameter(input.confirmationCodeHash)
          ),
          eq(secretCrudConfirmations.accountId, live.accountId),
          eq(secretCrudConfirmations.browserSessionId, live.id),
          eq(secretCrudConfirmations.status, 'confirmed'),
          gt(secretCrudConfirmations.expiresAt, sql`now()`),
          exists(verified)
        )
      )
      .limit(1);
    if (!confirmation) return { outcome: 'step_up_required' };
    decisionBinding = decisionBindingOf(confirmation);
    authTime = confirmation.verifiedAt;
    amr = amr.includes('passkey') ? amr : [...amr, 'passkey'];
  } else {
    const stepUp = stepUpForMint(input, live, freshPasskey);
    if ('outcome' in stepUp) return stepUp;
    decisionBinding = stepUp.decisionBinding;
  }
  const sessionDeadline = projectedSessionDeadline(live, mintTime, needsTouch);
  return {
    outcome: 'prepared',
    sessionId: live.id,
    sessionDeadline,
    mintTime,
    subjectId: live.accountId,
    ssoOrganizationId: live.ssoOrganizationId,
    orgId: input.orgId,
    orgRole,
    authTime: new Date(authTime),
    amr,
    tokenIds: [randomUUID()],
    scopes,
    ...(decisionBinding === undefined ? {} : { decisionBinding }),
  };
}

export async function mintBrowserToken(
  tx: UtsDb,
  input: MintInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<MintResult> {
  const { environment, scope, orgId, inheritedMembership } = input;
  // One snapshot classifies the session before the assertion is spent: an ended, expired or
  // revoked session is terminal, and a live session whose active account a prepared hold masks is
  // a retryable 503, so the retry's proof still works and delivery resumes after the abort. The
  // same statement carries the transaction `now()` and the freshness flags, so neither the mint
  // time nor a touch/step-up decision needs a second clock read.
  const hash = byteaParameter(input.handleHash);
  const snapshot = await webSessionStateWithAssertion(tx, hash, input.assertion, sessionSso, true);
  const screened = screenMintSnapshot(input, snapshot, authority);
  if ('outcome' in screened) return screened;
  const { live, mintTime, needsTouch, freshPasskey, fenceVersion, handleAuthTime, handleAmr } =
    screened;
  let touch = false;
  let sessionDeadline: Date | undefined;
  if (needsTouch) {
    // Claim the idle refresh with NO KEY UPDATE so concurrent foreign-key KEY SHARE checks
    // (gate passes, authorization codes, sign-ins, ...) never block on the non-key update
    // of last_seen_at/idle_expires_at. SKIP LOCKED lets followers skip the touch instead of
    // queuing behind the winner.
    const [claimed] = await tx
      .select({
        id: session.id,
        fenced: authorityFenceSql(live.accountId, fenceVersion),
        ended: browserHandleEndedSql(live.id, input.handleHash),
      })
      .from(session)
      .where(
        and(
          eq(session.id, live.id),
          eq(session.handleHash, hash),
          eq(session.status, 'active'),
          lt(session.lastSeenAt, touchBefore)
        )
      )
      .for('no key update', { skipLocked: true });
    if (claimed?.fenced) orgAuthorityUnavailable();
    if (claimed?.ended) return { outcome: 'invalid_session' };
    touch = claimed !== undefined;
  }
  if (!touch) {
    // Even without a touch, lock the exact handle being minted from: a concurrent exchange
    // rotating `handle_hash` or revoking the session must not let a mint from a superseded handle
    // complete. SHARE is compatible across concurrent mints, so followers wake up and complete in
    // parallel once the touch commits, reading the refreshed deadline.
    const [current] = await tx
      .select({
        id: session.id,
        deadline,
        fenced: authorityFenceSql(live.accountId, fenceVersion),
        ended: browserHandleEndedSql(live.id, input.handleHash),
      })
      .from(session)
      .where(
        and(eq(session.id, live.id), eq(session.handleHash, hash), eq(session.status, 'active'))
      )
      .for('share');
    if (!current) return { outcome: 'invalid_session' };
    if (current.fenced) orgAuthorityUnavailable();
    if (current.ended) return { outcome: 'invalid_session' };
    sessionDeadline = new Date(current.deadline);
  }
  const effectivePersonal =
    personal === noPersonalGrantSso && sessionSso !== undefined
      ? { ...personal, sessionSso }
      : personal;
  const org = orgRoleForMint(input, live, authority, snapshot.connectionLive, effectivePersonal);
  if ('outcome' in org) return org;
  const { orgRole } = org;
  const scopes = [scope];
  let decisionBinding: UtsDecisionBinding | undefined;
  /** The token's proof: the session handle's, or for an approval its confirmation's own. */
  let authTime = handleAuthTime;
  let amr = handleAmr;
  if (scope === STS_SECRET_CRUD_APPROVE_SCOPE) {
    // The binding comes exclusively from the consumed UTS-origin confirmation record:
    // the caller presents only the single-use code, never the binding fields. The confirmation's
    // passkey proof is its own spent step-up challenge, which never moved the session handle, so
    // the token's `auth_time` is that challenge's verification and its `amr` names the passkey.
    if (input.confirmationCodeHash === undefined) return { outcome: 'step_up_required' };
    const verified = verifiedChallenge(tx, live);
    const [confirmation] = await tx
      .update(secretCrudConfirmations)
      .set({ status: 'redeemed', consumedAt: sql`now()` })
      .where(
        and(
          eq(
            secretCrudConfirmations.confirmationCodeHash,
            byteaParameter(input.confirmationCodeHash)
          ),
          eq(secretCrudConfirmations.accountId, live.accountId),
          eq(secretCrudConfirmations.browserSessionId, live.id),
          eq(secretCrudConfirmations.status, 'confirmed'),
          gt(secretCrudConfirmations.expiresAt, sql`now()`),
          exists(verified)
        )
      )
      .returning({
        action: secretCrudConfirmations.action,
        requestId: secretCrudConfirmations.requestId,
        nonce: secretCrudConfirmations.nonce,
        verifiedAt: sql<string>`(${verified})`,
      });
    if (!confirmation) return { outcome: 'step_up_required' };
    decisionBinding = decisionBindingOf(confirmation);
    authTime = confirmation.verifiedAt;
    amr = amr.includes('passkey') ? amr : [...amr, 'passkey'];
  } else {
    const stepUp = stepUpForMint(input, live, freshPasskey);
    if ('outcome' in stepUp) return stepUp;
    decisionBinding = stepUp.decisionBinding;
  }
  if (touch) {
    const [touched] = await tx
      .update(session)
      .set({
        lastSeenAt: now,
        idleExpiresAt: sql`least(${session.expiresAt}, now() + ${browserSessionIdleInterval})`,
      })
      .where(
        and(eq(session.id, live.id), eq(session.handleHash, hash), eq(session.status, 'active'))
      )
      .returning({ deadline });
    if (!touched) return { outcome: 'invalid_session' };
    sessionDeadline = new Date(touched.deadline);
  }
  sessionDeadline ??= new Date(
    Math.min(Date.parse(live.idleExpiresAt), Date.parse(live.expiresAt))
  );
  const tokenId = input.tokenId ?? randomUUID();
  const lifetime = accessTokenLifetimeSeconds(scope);
  const cap = Math.min(
    lifetime,
    Math.max(
      0,
      Math.floor(sessionDeadline.getTime() / 1000) - Math.floor(mintTime.getTime() / 1000)
    )
  );
  await writeAuditEvent(tx, {
    environment,
    type: 'ai.kilo.uts.token.issued',
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId: live.accountId,
    attributes: {
      grantType: 'browser_session',
      clientId: KILO_WEB_CLIENT_ID,
      clientKind: 'confidential_web',
      sessionId: live.id,
      handleRef: hash.toString('base64url', 0, 6),
      tokenRefs: [tokenId],
      scopes,
      audiences: [scope.split(':', 1)[0]],
      tokenLifetimeSeconds: [String(lifetime)],
      tokenLifetimeCapSeconds: [String(cap)],
      org: orgId,
      ...(inheritedMembership === undefined ? {} : { membershipSource: 'inherited' }),
    },
  });
  return {
    outcome: 'issued',
    sessionId: live.id,
    sessionDeadline,
    mintTime,
    subjectId: live.accountId,
    ssoOrganizationId: live.ssoOrganizationId,
    orgId,
    orgRole,
    authTime: new Date(authTime),
    amr,
    tokenIds: [tokenId],
    scopes,
    ...(decisionBinding === undefined ? {} : { decisionBinding }),
  };
}
