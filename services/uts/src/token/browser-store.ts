import { randomUUID } from 'node:crypto';
import { isPersonalRuntimeControlScope, type UtsOrgRole } from '@kilocode/uts-contracts';
import { and, eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import { acceptClientAssertion, byteaParameter, liveWebSession } from '../bff/session-queries';
import type { MintInput, MintResult } from '../bff/store';
import type { UtsDb } from '../db/client';
import { browserSessions, orgMemberships, orgSsoPolicies } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { orgRequirementMet } from '../subjects/selected-sso';
import { accessTokenLifetimeSeconds } from './mint';

const session = browserSessions;
const membership = orgMemberships;
const policy = orgSsoPolicies;
const now = sql`now()`;
const touchBefore = sql`now() - interval '5 minutes'`;
const trustedAmr = ['oauth', 'sso', 'email_link', 'email_code', 'passkey', 'access_code'];
const deadline = sql<string>`least(${session.idleExpiresAt}, ${session.expiresAt})::text`;
const ClockRow = z.object({ mint_time: z.string() });

const FreshnessRow = z.object({ needs_touch: z.boolean(), fresh_passkey: z.boolean() });

export async function mintBrowserToken(tx: UtsDb, input: MintInput): Promise<MintResult> {
  const { environment, scope, orgId, assertion, inheritedMembership } = input;
  const { rows } = await tx.execute(sql`select now()::text as mint_time, ${scope}::uts.scope`);
  const mintTime = new Date(ClockRow.parse(rows[0]).mint_time);
  if (!(await acceptClientAssertion(tx, assertion.jkt, assertion.jti, assertion.expiresAt))) {
    return { outcome: 'assertion_replay' };
  }

  const hash = byteaParameter(input.handleHash);
  let live = await liveWebSession(tx, hash);
  if (!live || !live.handleAmr || !live.handleAuthTime) return { outcome: 'invalid_session' };
  if (isPersonalRuntimeControlScope(scope)) {
    if (orgId !== null) return { outcome: 'org_denied' };
    if (
      live.handleAmr.includes('legacy_session') ||
      !live.handleAmr.some(method => trustedAmr.includes(method))
    ) {
      return { outcome: 'invalid_session' };
    }
  }
  let orgRole: UtsOrgRole | null = null;
  if (inheritedMembership !== undefined) {
    const { role } = inheritedMembership;
    if (orgId === null || (role !== 'admin' && role !== 'owner')) return { outcome: 'org_denied' };
    const [rule] = await tx
      .select({ enforcement: policy.enforcement })
      .from(policy)
      .where(eq(policy.orgId, orgId));
    if (!orgRequirementMet(orgId, 'active', rule?.enforcement ?? null, live.handleAmr)) {
      return { outcome: 'org_denied' };
    }
    orgRole = role;
  } else if (orgId !== null) {
    const [member] = await tx
      .select({ role: membership.role, enforcement: policy.enforcement })
      .from(membership)
      .leftJoin(policy, eq(policy.orgId, membership.orgId))
      .where(
        and(
          eq(membership.orgId, orgId),
          eq(membership.accountId, live.accountId),
          eq(membership.status, 'active')
        )
      );
    if (!member || !orgRequirementMet(orgId, 'active', member.enforcement, live.handleAmr)) {
      return { outcome: 'org_denied' };
    }
    orgRole = member.role;
  }
  const scopes = [scope];
  if (!roleAllowsScopes(scopes, orgRole)) return { outcome: 'org_denied' };
  const freshness = await tx.execute(sql`select
    ${live.lastSeenAt}::timestamptz < ${touchBefore} as needs_touch,
    ${live.handleAmr.includes('passkey')} and
      ${live.handleAuthTime}::timestamptz > now() - interval '10 minutes' as fresh_passkey`);
  const { needs_touch, fresh_passkey } = FreshnessRow.parse(freshness.rows[0]);
  if (input.stepUp && !fresh_passkey) return { outcome: 'step_up_required' };
  let sessionDeadline: Date | undefined;
  if (needs_touch) {
    const [touched] = await tx
      .update(session)
      .set({
        lastSeenAt: now,
        idleExpiresAt: sql`least(${session.expiresAt}, now() + interval '14 days')`,
      })
      .where(
        and(
          eq(session.id, live.id),
          lt(session.lastSeenAt, touchBefore),
          eq(session.handleHash, hash),
          eq(session.status, 'active')
        )
      )
      .returning({ deadline });
    if (touched) sessionDeadline = new Date(touched.deadline);
    else {
      live = await liveWebSession(tx, hash);
      if (!live || !live.handleAmr || !live.handleAuthTime) return { outcome: 'invalid_session' };
    }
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
    orgId,
    orgRole,
    authTime: new Date(live.handleAuthTime),
    amr: live.handleAmr,
    tokenIds: [tokenId],
    scopes,
  };
}
