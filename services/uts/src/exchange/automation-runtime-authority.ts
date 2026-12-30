import {
  AUTOMATION_RUNTIME_PRINCIPAL_ROLES,
  type AutomationRuntimeSource,
  type UtsEnvironment,
  type UtsOrgRole,
  type WorkGrantExchangeRule,
  orgMemberRoleAllowsScope,
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE,
  UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE,
  utsExchangeRules,
  utsScopeEntry,
  utsWorkGrantActorForScope,
  webhookBotUserId,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { UtsDb } from '../db/client';
import { accounts as accountRows, revocations, workflowGrants, workSources } from '../db/schema';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockAccounts } from '../subjects/authority-locks';
import {
  orgAuthorityIsMember,
  orgAuthorityRole,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
  subjectsAuthorityFenced,
} from '../subjects/selected-sso';
import { effectiveSsoBinding } from '../workflow-grants/effective-sso';
import {
  lockLiveWorkSourceRoot,
  workSourceRoleAllowed,
} from '../workflow-grants/work-source-store';

/**
 * The authorities an automation runtime source rests on, read live before its transaction: the
 * grant owner's membership, the principal's membership, the root owner's membership where the
 * source names a root grant, and the live authority of the source's original WorkOS connection.
 */
export type AutomationAuthorities = {
  org: OrgAuthorityAnswer | null;
  principal: OrgAuthorityAnswer | null;
  root: OrgAuthorityAnswer | null;
  rootSso: OrgAuthority | null;
  sessionSso: OrgAuthority | null;
};

const accounts = alias(accountRows, 'runtime_authorizer');
const grant = alias(workflowGrants, 'runtime_grant');
const principal = alias(accountRows, 'runtime_principal');

export async function automationRuntimePurpose(
  tx: UtsDb,
  environment: UtsEnvironment,
  source: AutomationRuntimeSource,
  authorities: AutomationAuthorities
) {
  if (source.scope === UTS_REVIEW_SESSION_RESUME_SCOPE) return null;
  const actor = utsWorkGrantActorForScope(source.scope);
  if (actor === null) return null;
  const rule = utsExchangeRules(actor).find(
    (entry): entry is WorkGrantExchangeRule =>
      entry.source !== 'access_token' && entry.targetScope === source.scope
  );
  if (rule === undefined) return null;
  const org = source.organizationId;
  if (org === null ? rule.organization === 'required' : rule.organization === 'personal') {
    return null;
  }
  const root = 'rootGrantId' in source ? source.rootGrantId : null;
  if (
    root !== null &&
    !(await lockLiveWorkSourceRoot(
      tx,
      { environment, grantId: root, actor, rule },
      { answer: authorities.root, sessionSso: authorities.rootSso }
    ))
  ) {
    return null;
  }
  const identity = and(
    eq(grant.id, source.grantId),
    eq(grant.status, 'active'),
    eq(grant.purpose, rule.purpose),
    eq(grant.requestingWorkload, actor)
  );
  const [candidate] = await tx
    .select({ owner: grant.accountId })
    .from(grant)
    .where(identity)
    .for('share');
  if (candidate === undefined) return null;
  await lockAccounts(tx, [candidate.owner, source.subject], 'share');
  // Fence every prefetched membership this mint rests on — the grant owner's and the automation
  // principal's (the subject the token acts as) — not only the authorizer: a prepared hold, or a
  // subject operation newer than either answer, refuses the source. The root answer is fenced
  // inside `lockLiveWorkSourceRoot` above.
  const authorityVersions = new Map<string, number>();
  if (org !== null) {
    for (const [subject, answer] of [
      [candidate.owner, authorities.org],
      [source.subject, authorities.principal],
    ] as const) {
      if (answer === null || answer.kind === 'unavailable') continue;
      const version = answer.authorityVersion;
      if (version === undefined) continue;
      const current = authorityVersions.get(subject);
      authorityVersions.set(subject, current === undefined ? version : Math.min(current, version));
    }
  }
  if (await subjectsAuthorityFenced(tx, [candidate.owner, source.subject], authorityVersions))
    return null;
  const [authority] = await tx
    .select({
      owner: grant.accountId,
      ...effectiveSsoBinding(grant),
    })
    .from(grant)
    .innerJoin(workSources, eq(workSources.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
    .innerJoin(principal, eq(principal.id, source.subject))
    .where(
      and(
        identity,
        sql`${grant.orgId} is not distinct from ${org}::uuid`,
        sql`${source.scope} = any(${grant.allowedScopes})`,
        eq(workSources.environment, environment),
        eq(workSources.target, source.target),
        eq(workSources.kind, rule.source),
        eq(workSources.principal, rule.principal),
        eq(workSources.audience, rule.subjectAudience),
        sql`${workSources.parentGrantId} is not distinct from ${root}::uuid`,
        root === null ? undefined : eq(workSources.derivationScope, source.scope),
        eq(accounts.status, 'active'),
        eq(principal.status, 'active'),
        sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${grant.createdAt})`,
        sql`(${principal.revokedBefore} is null or ${principal.revokedBefore} < ${grant.createdAt})`,
        sql`not exists (select 1 from ${revocations} where ${revocations.kind} = 'subject'
        and ${revocations.subjectId} in (${accounts.id}, ${principal.id})
        and ${revocations.revokedBefore} >= ${grant.createdAt})`
      )
    );
  if (authority === undefined) return null;
  if (
    !originalConnectionLive(authorities.sessionSso, {
      connection: authority.ssoConnectionId,
      organization: authority.ssoOrganizationId,
    })
  )
    return null;
  const role = orgAuthorityRole(authorities.org);
  const entry = utsScopeEntry(source.scope);
  if (
    org !== null &&
    (!orgAuthorityIsMember(authorities.org) ||
      !selectedOrgAuthorityIsCurrent(authorities.org, {
        connection: authority.ssoConnectionId,
        organization: authority.ssoOrganizationId,
      }))
  )
    return null;
  if (
    org !== null &&
    entry !== null &&
    entry.subjects.kind === 'org_member' &&
    entry.subjects.roles !== 'any' &&
    !orgMemberRoleAllowsScope(entry, role)
  )
    return null;
  const principalRole = orgAuthorityRole(authorities.principal);
  const allowedPrincipalRoles: readonly UtsOrgRole[] | undefined =
    AUTOMATION_RUNTIME_PRINCIPAL_ROLES[source.scope];
  const roleAllowed = (candidate: UtsOrgRole | null) =>
    allowedPrincipalRoles !== undefined &&
    allowedPrincipalRoles.some(allowed => allowed === candidate);
  switch (source.scope) {
    case UTS_WEBHOOK_CREATOR_EXECUTE_SCOPE:
      if (
        org === null ||
        source.subject !== authority.owner ||
        !orgAuthorityIsMember(authorities.principal) ||
        !roleAllowed(role) ||
        !roleAllowed(principalRole)
      )
        return null;
      break;
    case UTS_WEBHOOK_ORG_BOT_EXECUTE_SCOPE:
      if (
        org === null ||
        source.subject !== webhookBotUserId(org) ||
        !workSourceRoleAllowed(role, rule.principal, source.scope, false) ||
        !orgAuthorityIsMember(authorities.principal) ||
        !roleAllowed(principalRole)
      )
        return null;
      break;
    case UTS_SECURITY_ANALYSIS_CONTROL_SCOPE:
      if (org !== null) {
        if (
          !workSourceRoleAllowed(role, rule.principal, source.scope, false) ||
          !orgAuthorityIsMember(authorities.principal) ||
          !roleAllowed(principalRole)
        )
          return null;
        break;
      }
      if (source.subject !== authority.owner) return null;
      break;
    default:
      if (source.subject !== authority.owner) return null;
  }
  return rule.purpose;
}
