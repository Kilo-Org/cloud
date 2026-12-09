import { randomUUID } from 'node:crypto';
import {
  STS_SECRET_CRUD_APPROVE_SCOPE,
  isPersonalRuntimeControlScope,
  type UtsOrgRole,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import { acceptClientAssertion, byteaParameter, readWebSession } from '../bff/session-queries';
import type { MintInput, MintResult } from '../bff/store';
import type { UtsDb } from '../db/client';
import { browserSessions, secretCrudConfirmations } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  browserSessionSatisfiesInheritedOrgSso,
  browserSessionSatisfiesOrgSso,
  lockSelectedOrgAuthority,
  orgAuthorityIsMember,
  orgAuthorityRole,
} from '../subjects/selected-sso';
import { accessTokenLifetimeSeconds } from './mint';

const session = browserSessions;
const now = sql`now()`;
const touchBefore = sql`now() - interval '5 minutes'`;
const trustedAmr = ['oauth', 'sso', 'email_link', 'email_code', 'passkey', 'access_code'];
const deadline = sql<string>`least(${session.idleExpiresAt}, ${session.expiresAt})::text`;
const ClockRow = z.object({ mint_time: z.string() });

const FreshnessRow = z.object({ needs_touch: z.boolean(), fresh_passkey: z.boolean() });

export async function mintBrowserToken(
  tx: UtsDb,
  input: MintInput,
  authority: OrgAuthorityAnswer | null
): Promise<MintResult> {
  const { environment, scope, orgId, assertion, inheritedMembership } = input;
  const { rows } = await tx.execute(sql`select now()::text as mint_time, ${scope}::uts.scope`);
  const mintTime = new Date(ClockRow.parse(rows[0]).mint_time);
  // One snapshot classifies the session before the assertion is spent: an ended, expired or
  // revoked session is terminal, and a live session whose active account a prepared hold masks is
  // a retryable 503, so the retry's proof still works and delivery resumes after the abort.
  const hash = byteaParameter(input.handleHash);
  const read = await readWebSession(tx, hash);
  if (read.outcome === 'temporarily_unavailable') {
    return { outcome: 'temporarily_unavailable' };
  }
  if (read.outcome === 'invalid_session') return { outcome: 'invalid_session' };
  const live = read.session;
  if (!live.handleAmr || !live.handleAuthTime) return { outcome: 'invalid_session' };
  if (!(await acceptClientAssertion(tx, assertion.jkt, assertion.jti, assertion.expiresAt))) {
    return { outcome: 'assertion_replay' };
  }
  // A staff-only scope is minted only for an account on the staff list; the passkey step-up below
  // is a second gate, not a substitute.
  if (input.staff !== undefined && !input.staff.accountIds.has(live.accountId)) {
    return { outcome: 'staff_required' };
  }
  if (isPersonalRuntimeControlScope(scope)) {
    if (orgId !== null) return { outcome: 'org_denied' };
    if (
      live.handleAmr.includes('legacy_session') ||
      !live.handleAmr.some(method => trustedAmr.includes(method))
    ) {
      return { outcome: 'invalid_session' };
    }
  }
  const freshness = await tx.execute(sql`select
    ${live.lastSeenAt}::timestamptz < ${touchBefore} as needs_touch,
    ${live.handleAmr.includes('passkey')} and
      ${live.handleAuthTime}::timestamptz > now() - interval '10 minutes' as fresh_passkey`);
  const { needs_touch, fresh_passkey } = FreshnessRow.parse(freshness.rows[0]);
  let touch = needs_touch;
  let sessionDeadline: Date | undefined;
  if (needs_touch) {
    const [locked] = await tx
      .select({
        stale: sql<boolean>`${session.lastSeenAt}::timestamptz < ${touchBefore}`,
        deadline,
      })
      .from(session)
      .where(
        and(eq(session.id, live.id), eq(session.handleHash, hash), eq(session.status, 'active'))
      )
      .for('update');
    if (!locked) return { outcome: 'invalid_session' };
    touch = locked.stale;
    sessionDeadline = new Date(locked.deadline);
  }
  let orgRole: UtsOrgRole | null = null;
  if (inheritedMembership !== undefined) {
    const { role } = inheritedMembership;
    if (orgId === null || (role !== 'admin' && role !== 'owner')) return { outcome: 'org_denied' };
    if (!browserSessionSatisfiesInheritedOrgSso(authority, live)) return { outcome: 'org_denied' };
    orgRole = role;
  } else if (orgId !== null) {
    await lockSelectedOrgAuthority(tx, live.accountId, orgId);
    if (!orgAuthorityIsMember(authority) || !browserSessionSatisfiesOrgSso(authority, live))
      return { outcome: 'org_denied' };
    orgRole = orgAuthorityRole(authority);
  }
  const scopes = [scope];
  if (!roleAllowsScopes(scopes, orgRole)) return { outcome: 'org_denied' };
  let decisionBinding:
    | { action: 'secret_crud_approve' | 'secret_crud_reject'; request_id: string; nonce: string }
    | undefined;
  if (scope === STS_SECRET_CRUD_APPROVE_SCOPE) {
    // The binding comes exclusively from the consumed UTS-origin confirmation record:
    // the caller presents only the single-use code, never the binding fields.
    if (input.confirmationCodeHash === undefined) return { outcome: 'step_up_required' };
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
          gt(secretCrudConfirmations.expiresAt, sql`now()`)
        )
      )
      .returning({
        action: secretCrudConfirmations.action,
        requestId: secretCrudConfirmations.requestId,
        nonce: secretCrudConfirmations.nonce,
      });
    if (!confirmation) return { outcome: 'step_up_required' };
    decisionBinding = {
      action: confirmation.action as 'secret_crud_approve' | 'secret_crud_reject',
      request_id: confirmation.requestId,
      nonce: confirmation.nonce,
    };
  } else if (input.stepUp && !fresh_passkey) {
    return { outcome: 'step_up_required' };
  }
  if (touch) {
    const [touched] = await tx
      .update(session)
      .set({
        lastSeenAt: now,
        idleExpiresAt: sql`least(${session.expiresAt}, now() + interval '14 days')`,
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
      clientId: 'kilo-web',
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
    authTime: new Date(live.handleAuthTime),
    amr: live.handleAmr,
    tokenIds: [tokenId],
    scopes,
    ...(decisionBinding === undefined ? {} : { decisionBinding }),
  };
}
