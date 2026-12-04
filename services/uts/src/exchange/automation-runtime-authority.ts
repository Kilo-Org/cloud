import {
  type AutomationRuntimeSource,
  type UtsEnvironment,
  type WorkGrantExchangeRule,
  utsExchangeRules,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { UtsDb } from '../db/client';
import {
  accounts as accountRows,
  orgMemberships,
  orgSsoPolicies,
  revocations,
  ssoConnections,
  workflowGrants,
  workSources,
} from '../db/schema';
import { lockAccount } from '../subjects/authority-locks';
import { organizationAuthorityUnheld } from '../subjects/selected-sso';
import { lockLiveWorkSourceRoot } from '../workflow-grants/work-source-store';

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
const principalMember = alias(orgMemberships, 'runtime_principal_member');

export async function automationRuntimePurpose(
  tx: UtsDb,
  environment: UtsEnvironment,
  source: AutomationRuntimeSource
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
  if (!(await organizationAuthorityUnheld(tx, org))) return null;

  const root = 'rootGrantId' in source ? source.rootGrantId : null;
  if (
    root !== null &&
    !(await lockLiveWorkSourceRoot(tx, { environment, grantId: root, actor, rule }))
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
  await lockAccount(tx, candidate.owner, 'share');
  if (candidate.owner !== source.subject) await lockAccount(tx, source.subject, 'share');
  const [authority] = await tx
    .select({
      owner: grant.accountId,
      authorizerRole: orgMemberships.role,
      principalRole: principalMember.role,
      principalStatus: principalMember.status,
    })
    .from(grant)
    .innerJoin(workSources, eq(workSources.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
    .innerJoin(principal, eq(principal.id, source.subject))
    .leftJoin(
      orgMemberships,
      and(eq(orgMemberships.orgId, grant.orgId), eq(orgMemberships.accountId, grant.accountId))
    )
    .leftJoin(
      principalMember,
      and(eq(principalMember.orgId, grant.orgId), eq(principalMember.accountId, principal.id))
    )
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, grant.orgId))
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
        and ${revocations.revokedBefore} >= ${grant.createdAt})`,
        org === null
          ? undefined
          : and(
              eq(orgMemberships.status, 'active'),
              sql`(${orgSsoPolicies.enforcement} is distinct from 'required' or exists (
          select 1 from ${ssoConnections} where ${ssoConnections.orgId} = ${grant.orgId}
            and ${ssoConnections.status} = 'active'
            and ${ssoConnections.workosConnectionId} = ${workSources.ssoConnectionId}
            and ${ssoConnections.workosOrganizationId} = ${workSources.ssoOrganizationId}
        ))`
            )
      )
    );
  if (authority === undefined) return null;
  const role = authority.authorizerRole;
  const requirement = utsScopeEntry(source.scope)?.subjects;
  if (
    org !== null &&
    requirement?.kind === 'org_member' &&
    requirement.roles !== 'any' &&
    !requirement.roles.some(allowed => allowed === role)
  )
    return null;
  const activePrincipal =
    authority.principalStatus === 'active' &&
    (authority.principalRole === 'owner' || authority.principalRole === 'member');
  switch (source.scope) {
    case 'cloud-agent-next:webhook.org-bot.execute':
      if (
        source.subject !== `bot-webhook-${org}` ||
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
