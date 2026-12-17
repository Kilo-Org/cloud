import { randomUUID } from 'node:crypto';
import {
  KILO_WEB_CLIENT_ID,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  hasInteractiveBrowserSignIn,
  isPersonalRuntimeControlScope,
  type UtsDecisionBinding,
  type UtsOrgRole,
} from '@kilocode/uts-contracts';
import { and, eq, exists, gt, sql } from 'drizzle-orm';
import { auditEventValues } from '../audit/write';
import {
  browserSessionIdleInterval,
  browserSessionTouchInterval,
  byteaParameter,
  webSessionStateWithAssertion,
} from '../bff/session-queries';
import type { MintInput, MintResult } from '../bff/store';
import type { UtsDb } from '../db/client';
import { auditEvents, secretCrudConfirmations, webauthnChallenges } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
} from '../subjects/selected-sso';
import { accessTokenLifetimeSeconds } from './mint';

const touchBefore = sql`now() - ${browserSessionTouchInterval}`;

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
  const { state, proofAccepted, connectionLive } = await webSessionStateWithAssertion(
    tx,
    hash,
    assertion,
    sessionSso
  );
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
  const needs_touch = state.needsTouch;
  const fresh_passkey = state.freshPasskey;
  // The shared subject advisory lock was acquired by the snapshot statement, so this statement's
  // READ COMMITTED snapshot is strictly after the lock is held.
  const authorityVersion =
    orgId === null || authority === null || authority.kind === 'unavailable'
      ? undefined
      : authority.authorityVersion;
  const versionFenced =
    authorityVersion === undefined
      ? sql`false`
      : sql`EXISTS (
          SELECT 1 FROM uts.subject_operations AS o
          WHERE o.target = ${live.accountId}
            AND o.source_version > ${String(authorityVersion)}
        )`;
  const held = sql`EXISTS (
    SELECT 1 FROM uts.authority_holds AS h
    WHERE h.subject = ${live.accountId}
      AND h.state = 'prepared'
  )`;
  const scopes = [scope];
  const usesConfirmation = scope === STS_SECRET_CRUD_APPROVE_SCOPE;
  const redeemsConfirmation = usesConfirmation && input.confirmationCodeHash !== undefined;
  let orgRole: UtsOrgRole | null = null;
  let refusal: MintResult | undefined;
  let validationError: unknown;
  let hasValidationError = false;
  // Resolve the organization, connection, scope and step-up decisions from the snapshot and the
  // prefetched answer before the row lock, so a successful no-touch mint can carry its audit
  // insert in the lock/fence statement. The lock/fence outcomes still run first below: a
  // concurrently rotated/revoked handle is `invalid_session` and a held or version-fenced subject
  // rolls the transaction back with a retryable `40001` (preserving the spent assertion proof)
  // rather than committing a refusal.
  try {
    if (inheritedMembership !== undefined && orgId === null) {
      refusal = { outcome: 'org_denied' };
    } else if (orgId !== null) {
      // Web's live answer already carries inherited memberships, so an asserted inherited role
      // proves nothing on its own: the live membership, its SSO proof and its role decide.
      authorityForBoundRow(orgId, authority);
      if (!orgAuthorityIsMember(authority) || !browserSessionSatisfiesOrgSso(authority, live)) {
        refusal = { outcome: 'org_denied' };
      } else {
        orgRole = orgAuthorityRole(authority);
        if (inheritedMembership !== undefined && orgRole !== 'admin' && orgRole !== 'owner') {
          refusal = { outcome: 'org_denied' };
        }
      }
    }
    if (refusal === undefined) {
      if (!connectionLive) {
        refusal = { outcome: 'invalid_session' };
      } else if (!roleAllowsScopes(scopes, orgRole)) {
        refusal = { outcome: 'org_denied' };
      } else if (usesConfirmation) {
        if (!redeemsConfirmation) refusal = { outcome: 'step_up_required' };
      } else if (input.stepUp && !(fresh_passkey && live.handleStepUpPurpose === 'staff')) {
        // Only the staff step-up ceremony's own proof opens a step-up-gated staff scope: a
        // generic step-up (device or consent page) or a secret-CRUD confirmation never does.
        refusal = { outcome: 'step_up_required' };
      }
    }
  } catch (error) {
    hasValidationError = true;
    validationError = error;
  }
  let decisionBinding: UtsDecisionBinding | undefined;
  /** The token's proof: the session handle's, or for an approval its confirmation's own. */
  let authTime = live.handleAuthTime;
  let amr = live.handleAmr;
  const buildAudit = (deadline: Date, tokenId: string, lifetime: number) =>
    auditEventValues({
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
        tokenLifetimeCapSeconds: [
          String(
            Math.min(
              lifetime,
              Math.max(
                0,
                Math.floor(deadline.getTime() / 1000) - Math.floor(mintTime.getTime() / 1000)
              )
            )
          ),
        ],
        org: orgId,
        ...(inheritedMembership === undefined ? {} : { membershipSource: 'inherited' }),
      },
    });
  const fastIssued =
    !needs_touch && refusal === undefined && !hasValidationError && !redeemsConfirmation;
  let fast: { tokenId: string; values: ReturnType<typeof auditEventValues>['values'] } | undefined;
  if (fastIssued) {
    const tokenId = randomUUID();
    const deadline = new Date(Math.min(Date.parse(live.idleExpiresAt), Date.parse(live.expiresAt)));
    fast = {
      tokenId,
      values: buildAudit(deadline, tokenId, accessTokenLifetimeSeconds(scope)).values,
    };
  }
  let touch: boolean;
  let sessionDeadline: Date;
  if (needs_touch) {
    // Lock the exact handle being minted from FOR UPDATE so a concurrent idle refresh coalesces
    // through EvalPlanQual, and read the subject fences under the same snapshot.
    const { rows } = await tx.execute<{
      stale: boolean;
      deadline: string;
      refreshed_deadline: string;
      held: boolean;
      version_fenced: boolean;
    }>(sql`
      SELECT
        (bs.last_seen_at < ${touchBefore}) AS stale,
        least(bs.idle_expires_at, bs.expires_at)::text AS deadline,
        least(bs.expires_at, now() + ${browserSessionIdleInterval})::text AS refreshed_deadline,
        ${held} AS held,
        ${versionFenced} AS version_fenced
      FROM uts.browser_sessions AS bs
      WHERE bs.id = ${live.id}
        AND bs.handle_hash = ${hash}
        AND bs.status = 'active'
      FOR UPDATE
    `);
    const locked = rows[0];
    if (!locked) return { outcome: 'invalid_session' };
    if (locked.held || locked.version_fenced) orgAuthorityUnavailable();
    if (hasValidationError) throw validationError;
    if (refusal !== undefined) return refusal;
    touch = locked.stale;
    sessionDeadline = new Date(touch ? locked.refreshed_deadline : locked.deadline);
  } else {
    const { rows } = fast
      ? await tx.execute<{ held: boolean; version_fenced: boolean }>(sql`
          WITH locked AS (
            SELECT
              ${held} AS held,
              ${versionFenced} AS version_fenced
            FROM uts.browser_sessions AS bs
            WHERE bs.id = ${live.id}
              AND bs.handle_hash = ${hash}
              AND bs.status = 'active'
            FOR SHARE
          ), audit AS (
            INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
            SELECT ${fast.values} FROM locked
            WHERE NOT held AND NOT version_fenced
          )
          SELECT held, version_fenced FROM locked
        `)
      : await tx.execute<{ held: boolean; version_fenced: boolean }>(sql`
          SELECT
            ${held} AS held,
            ${versionFenced} AS version_fenced
          FROM uts.browser_sessions AS bs
          WHERE bs.id = ${live.id}
            AND bs.handle_hash = ${hash}
            AND bs.status = 'active'
          FOR SHARE
        `);
    const locked = rows[0];
    if (!locked) return { outcome: 'invalid_session' };
    if (locked.held || locked.version_fenced) orgAuthorityUnavailable();
    if (hasValidationError) throw validationError;
    if (refusal !== undefined) return refusal;
    touch = false;
    sessionDeadline = new Date(
      Math.min(Date.parse(live.idleExpiresAt), Date.parse(live.expiresAt))
    );
    if (fast) {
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
        tokenIds: [fast.tokenId],
        scopes,
      };
    }
  }
  if (redeemsConfirmation) {
    // The binding comes exclusively from the consumed UTS-origin confirmation record:
    // the caller presents only the single-use code, never the binding fields. The confirmation's
    // passkey proof is its own spent step-up challenge, which never moved the session handle, so
    // the token's `auth_time` is that challenge's verification and its `amr` names the passkey.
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
            byteaParameter(input.confirmationCodeHash!)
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
  }
  const tokenId = randomUUID();
  const lifetime = accessTokenLifetimeSeconds(scope);
  const audit = buildAudit(sessionDeadline, tokenId, lifetime);
  if (touch) {
    const { rows: touched } = await tx.execute<{ deadline: string }>(sql`
      WITH updated AS (
        UPDATE uts.browser_sessions AS bs
        SET last_seen_at = now(),
            idle_expires_at = least(bs.expires_at, now() + ${browserSessionIdleInterval})
        WHERE bs.id = ${live.id}
          AND bs.handle_hash = ${hash}
          AND bs.status = 'active'
        RETURNING least(bs.idle_expires_at, bs.expires_at)::text AS deadline
      ), audit AS (
        INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
        SELECT ${audit.values} FROM updated
      )
      SELECT deadline FROM updated
    `);
    const touchedRow = touched[0];
    if (!touchedRow) return { outcome: 'invalid_session' };
    sessionDeadline = new Date(touchedRow.deadline);
  } else {
    await tx.execute(sql`
      INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
      VALUES (${audit.values})
    `);
  }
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
