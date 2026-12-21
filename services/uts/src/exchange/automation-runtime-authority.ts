import {
  type AutomationRuntimeSource,
  type UtsEnvironment,
  type WorkGrantExchangeRule,
  utsExchangeRules,
  utsScopeEntry,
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
import { lockLiveWorkSourceRoot } from '../workflow-grants/work-source-store';

/**
 * The authorities an automation runtime source rests on, read live before its transaction: the
 * grant owner's membership, the principal's membership, the root owner's membership where the
 * source names a root grant, and the live authority of the source's original WorkOS connection.
 */
export type AutomationAuthorities = {
  org: OrgAuthorityAnswer | null;
  principal: OrgAuthorityAnswer | null;
  root: OrgAuthorityAnswer | null;
  sessionSso: OrgAuthority | null;
};

const actors = {
  'cloud-agent-next:security-analysis.control': 'security-auto-analysis',
  'cloud-agent-next:review-session.start': 'kilo-code-review-worker',
  'cloud-agent-next:webhook.personal.execute': 'cloudflare-webhook-agent-ingest',
  'cloud-agent-next:webhook.creator.execute': 'cloudflare-webhook-agent-ingest',
  'cloud-agent-next:webhook.org-bot.execute': 'cloudflare-webhook-agent-ingest',
} satisfies Record<
  Exclude<AutomationRuntimeSource['scope'], 'cloud-agent-next:review-session.resume'>,
  string
>;

const accounts = alias(accountRows, 'runtime_authorizer');
const grant = alias(workflowGrants, 'runtime_grant');
const principal = alias(accountRows, 'runtime_principal');

export async function automationRuntimePurpose(
  tx: UtsDb,
  environment: UtsEnvironment,
  source: AutomationRuntimeSource,
  authorities: AutomationAuthorities
) {
  if (source.scope === 'cloud-agent-next:review-session.resume') return null;
  const actor = actors[source.scope];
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
      authorities.root,
      undefined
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
      ssoConnectionId: sql<
        string | null
      >`coalesce(${workSources.ssoConnectionId}, ${grant.ssoConnectionId})`,
      ssoOrganizationId: sql<
        string | null
      >`coalesce(${workSources.ssoOrganizationId}, ${grant.ssoOrganizationId})`,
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
  const requirement = utsScopeEntry(source.scope)?.subjects;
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
    requirement?.kind === 'org_member' &&
    requirement.roles !== 'any' &&
    !requirement.roles.some(allowed => allowed === role)
  )
    return null;
  const principalRole = orgAuthorityRole(authorities.principal);
  const activePrincipal =
    orgAuthorityIsMember(authorities.principal) &&
    (principalRole === 'owner' || principalRole === 'member');
  switch (source.scope) {
    case 'cloud-agent-next:webhook.org-bot.execute':
      if (
        org === null ||
        source.subject !== webhookBotUserId(org) ||
        (role !== 'owner' && role !== 'admin') ||
        !activePrincipal
      )
        return null;
      break;
    case 'cloud-agent-next:security-analysis.control':
      if (org !== null) {
        if (
          (role !== 'owner' && role !== 'admin' && role !== 'billing_manager') ||
          !activePrincipal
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
