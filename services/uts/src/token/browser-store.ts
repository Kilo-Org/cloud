import { randomUUID } from 'node:crypto';
import {
  KILO_WEB_CLIENT_ID,
  STS_SECRET_CRUD_APPROVE_SCOPE,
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
  browserSessionIdleInterval,
  browserSessionTouchInterval,
  byteaParameter,
  webSessionStateWithAssertion,
} from '../bff/session-queries';
import type { MintInput, MintResult } from '../bff/store';
import type { UtsDb } from '../db/client';
import { browserSessions, secretCrudConfirmations, webauthnChallenges } from '../db/schema';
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

export async function mintBrowserToken(
  tx: UtsDb,
  input: MintInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
): Promise<MintResult> {
  const { environment, scope, orgId, assertion, inheritedMembership } = input;
  // One snapshot classifies the session before the assertion is spent: an ended, expired or
  // revoked session is terminal, and a live session whose active account a prepared hold masks is
  // a retryable 503, so the retry's proof still works and delivery resumes after the abort. The
  // same statement carries the transaction `now()` and the freshness flags, so neither the mint
  // time nor a touch/step-up decision needs a second clock read.
  const hash = byteaParameter(input.handleHash);
  const { state, proofAccepted, connectionLive, subjectLocked } =
    await webSessionStateWithAssertion(tx, hash, assertion, sessionSso, true);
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
  if (!connectionLive && orgId === null) {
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
  if (isPersonalRuntimeControlScope(scope)) {
    if (orgId !== null) return { outcome: 'org_denied' };
    if (!hasInteractiveBrowserSignIn(live.handleAmr)) {
      return { outcome: 'invalid_session' };
    }
  }
  if (!subjectLocked) orgAuthorityUnavailable();
  // The shared subject lock was acquired in the snapshot statement, strictly before the
  // row-lock statements below, so their projected authority fence reads a fresh snapshot.
  const boundAuthority = authorityForBoundRow(orgId, authority);
  const fenceVersion = orgId === null ? undefined : authorityAnswerVersion(boundAuthority);
  const needs_touch = state.needsTouch;
  const fresh_passkey = state.freshPasskey;
  let touch = false;
  let sessionDeadline: Date | undefined;
  if (needs_touch) {
    // Claim the idle refresh with NO KEY UPDATE so concurrent foreign-key KEY SHARE checks
    // (gate passes, authorization codes, sign-ins, ...) never block on the non-key update
    // of last_seen_at/idle_expires_at. SKIP LOCKED lets followers skip the touch instead of
    // queuing behind the winner.
    const [claimed] = await tx
      .select({ id: session.id, fenced: authorityFenceSql(live.accountId, fenceVersion) })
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
      })
      .from(session)
      .where(
        and(eq(session.id, live.id), eq(session.handleHash, hash), eq(session.status, 'active'))
      )
      .for('share');
    if (!current) return { outcome: 'invalid_session' };
    if (current.fenced) orgAuthorityUnavailable();
    sessionDeadline = new Date(current.deadline);
  }
  let orgRole: UtsOrgRole | null = null;
  if (inheritedMembership !== undefined && orgId === null) return { outcome: 'org_denied' };
  if (orgId !== null) {
    // Web's live answer already carries inherited memberships, so an asserted inherited role
    // proves nothing on its own: the live membership, its SSO proof and its role decide.
    if (!orgAuthorityIsMember(authority) || !browserSessionSatisfiesOrgSso(authority, live))
      return { outcome: 'org_denied' };
    orgRole = orgAuthorityRole(authority);
    if (inheritedMembership !== undefined && orgRole !== 'admin' && orgRole !== 'owner')
      return { outcome: 'org_denied' };
  }
  if (!connectionLive) return { outcome: 'invalid_session' };
  const scopes = [scope];
  if (!roleAllowsScopes(scopes, orgRole)) return { outcome: 'org_denied' };
  let decisionBinding: UtsDecisionBinding | undefined;
  /** The token's proof: the session handle's, or for an approval its confirmation's own. */
  let authTime = live.handleAuthTime;
  let amr = live.handleAmr;
  if (scope === STS_SECRET_CRUD_APPROVE_SCOPE) {
    // The binding comes exclusively from the consumed UTS-origin confirmation record:
    // the caller presents only the single-use code, never the binding fields. The confirmation's
    // passkey proof is its own spent step-up challenge, which never moved the session handle, so
    // the token's `auth_time` is that challenge's verification and its `amr` names the passkey.
    if (input.confirmationCodeHash === undefined) return { outcome: 'step_up_required' };
    const verified = tx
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
    decisionBinding = {
      action: confirmation.action as 'secret_crud_approve' | 'secret_crud_reject',
      request_id: confirmation.requestId,
      nonce: confirmation.nonce,
    };
    authTime = confirmation.verifiedAt;
    amr = amr.includes('passkey') ? amr : [...amr, 'passkey'];
  } else if (scope === UTS_KEYS_REVOKE_KID_SCOPE || input.stepUp) {
    // Only the staff step-up ceremony's own proof for this exact scope opens a step-up-gated
    // staff scope: a generic step-up, a legacy unbound `staff` proof, or a proof for another
    // scope never does.
    const expectedPurpose = staffStepUpPurposeForScope(scope);
    if (
      !input.stepUp ||
      !fresh_passkey ||
      expectedPurpose === null ||
      live.handleStepUpPurpose !== expectedPurpose
    ) {
      return { outcome: 'step_up_required' };
    }
    if (scope === UTS_KEYS_REVOKE_KID_SCOPE) {
      if (input.revokeKid === undefined) return { outcome: 'step_up_required' };
      decisionBinding = { action: 'revoke_kid', kid: input.revokeKid };
    }
  } else if (scope === UTS_RECOVERY_CLEAR_SCOPE && input.recoveryClear !== undefined) {
    decisionBinding = {
      action: 'recovery_clear',
      subject: input.recoveryClear.subject,
      operation_id: input.recoveryClear.operation_id,
    };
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
  const tokenId = randomUUID();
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
