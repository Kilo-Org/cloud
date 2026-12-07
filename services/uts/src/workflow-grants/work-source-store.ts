import {
  type UtsEnvironment,
  type WorkGrantExchangeRule,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import { type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import {
  accounts,
  orgMemberships,
  orgSsoPolicies,
  revocations,
  ssoConnections,
  workflowGrants,
  workSources as sources,
} from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import { lockSubject } from '../subjects/authority-locks';
import { organizationAuthorityUnheld } from '../subjects/selected-sso';
import {
  createWorkflowGrant,
  readWorkflowAuthorizer,
  revokeWorkflowGrant,
  type CreateWorkflowGrantResult,
  type WorkflowGrantInput,
} from './store';

type Source = Pick<WorkGrantExchangeRule, 'subjectAudience' | 'principal'> & {
  source: WorkGrantExchangeRule['source'] | 'root';
  target: string;
};
type RootLookup = {
  environment: UtsEnvironment;
  grantId: string;
  actor: string;
  rule: WorkGrantExchangeRule;
};
type ExchangeInput = RootLookup & {
  target: string;
  resolvedSubject: string | null;
  linkValidated: boolean;
};

const Exchanged = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    token_id: z.uuid(),
    subject_id: z.string().min(1),
    org_id: z.uuid().nullable(),
    parent_grant_id: z.uuid().nullable(),
  }),
  z.object({
    outcome: z.literal('validate_link'),
    parent_grant_id: z.uuid(),
    root: z.string(),
    org_id: z.uuid().nullable(),
  }),
  z.object({ outcome: z.literal('resolve_principal'), org_id: z.uuid() }),
  z.object({ outcome: z.literal('invalid_grant') }),
]);

type WorkSourceExchange = z.infer<typeof Exchanged>;

export type WorkSources = {
  create(input: WorkflowGrantInput & Source): Promise<CreateWorkflowGrantResult>;
  findRoot(input: RootLookup): Promise<{ target: string; org_id: string | null } | null>;
  derive(input: RootLookup & { target: string }): Promise<string | null>;
  exchange(input: ExchangeInput): Promise<WorkSourceExchange>;
  revoke(input: {
    environment: UtsEnvironment;
    actor: string;
    grantId: string;
    target: string;
  }): Promise<{ outcome: 'revoked' | 'not_found'; feed_entries: FeedEntry[] }>;
};

const parentSource = alias(sources, 'parent_source');
const grantRow = alias(workflowGrants, 'grant_row');

async function liveSource(
  tx: UtsDb,
  input: RootLookup,
  exchange?: ExchangeInput
): Promise<LiveSource | null> {
  const { environment, grantId, actor, rule } = input;
  const grant = grantRow;
  const identity = and(
    eq(grant.id, grantId),
    eq(grant.requestingWorkload, actor),
    eq(grant.status, 'active')
  );
  const [candidate] = await tx.select({ orgId: grant.orgId }).from(grant).where(identity);
  if (candidate === undefined || !(await organizationAuthorityUnheld(tx, candidate.orgId)))
    return null;

  const member = orgMemberships;
  const requirement = utsScopeEntry(rule.targetScope)?.subjects;
  const query = tx
    .select({
      target: sources.target,
      orgId: grant.orgId,
      authorizer: grant.accountId,
      createdAt: grant.createdAt,
      principal: sources.principal,
      parentGrantId: sources.parentGrantId,
      root: parentSource.target,
    })
    .from(grant)
    .innerJoin(sources, eq(sources.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
    .leftJoin(parentSource, eq(parentSource.grantId, sources.parentGrantId))
    .leftJoin(member, and(eq(member.orgId, grant.orgId), eq(member.accountId, grant.accountId)))
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, grant.orgId))
    .where(
      and(
        identity,
        eq(sources.environment, environment),
        eq(grant.purpose, rule.purpose),
        exchange === undefined
          ? eq(sources.kind, 'root')
          : and(
              eq(sources.kind, rule.source),
              eq(sources.audience, rule.subjectAudience),
              eq(sources.target, exchange.target),
              eq(sources.principal, rule.principal),
              sql`${sources.kind} <> 'root'`,
              sql`(${grant.purpose} not in ('security-auto-analysis', 'code-review') or ${sources.parentGrantId} is not null)`
            ),
        sql`${rule.targetScope} = any(${grant.allowedScopes})`,
        eq(accounts.status, 'active'),
        sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${grant.createdAt})`,
        sql`not exists (select 1 from ${revocations}
        where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${grant.accountId}
          and ${revocations.revokedBefore} >= ${grant.createdAt})`,
        sql`(${grant.orgId} is null or (
        ${member.status} = 'active' and
        (${member.role} in ('owner', 'admin')
          or (${sources.principal} = 'security_actor' and ${member.role} = 'billing_manager')
          or (${exchange !== undefined} and ${sources.principal} = 'session'))
        and (${orgSsoPolicies.enforcement} is distinct from 'required' or exists (
          select 1 from ${ssoConnections}
          where ${ssoConnections.orgId} = ${grant.orgId} and ${ssoConnections.status} = 'active'
            and ${ssoConnections.workosConnectionId} = ${sources.ssoConnectionId}
            and ${ssoConnections.workosOrganizationId} = ${sources.ssoOrganizationId}
        ))
      ))`,
        requirement?.kind === 'org_member' && requirement.roles !== 'any'
          ? or(isNull(grant.orgId), inArray(member.role, [...requirement.roles]))
          : undefined
      )
    );
  if (exchange !== undefined) {
    // Take the ancestor lock before the child, then recheck the child after waiting.
    const [matched] = await query;
    if (matched === undefined) return null;
    if (
      matched.parentGrantId !== null &&
      (await liveSource(tx, { ...input, grantId: matched.parentGrantId })) === null
    )
      return null;
  }
  const [current] = await query.for('share', { of: grant });
  return current ?? null;
}

export async function lockLiveWorkSourceRoot(tx: UtsDb, input: RootLookup): Promise<boolean> {
  return (await liveSource(tx, input)) !== null;
}

type LiveSource = {
  target: string;
  orgId: string | null;
  authorizer: string;
  createdAt: string;
  principal: string;
  parentGrantId: string | null;
  root: string | null;
};

export function workSources(connectionString: string, context: WaitUntil): WorkSources {
  return {
    create(input) {
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          const live = await readWorkflowAuthorizer(tx, input.handleHash);
          if (live === undefined) return { outcome: 'invalid_session' };
          await lockSubject(tx, live.accountId);
          const { orgId, principal, source } = input;
          if (!(await organizationAuthorityUnheld(tx, orgId))) return { outcome: 'org_denied' };
          if (input.purpose === 'webhook-trigger') {
            const prefix =
              orgId === null ? `user/${live.accountId}/` : `org/${orgId.toLowerCase()}/`;
            if (
              !input.target.startsWith(prefix) ||
              !/^[a-zA-Z0-9_-]+$/.test(input.target.slice(prefix.length))
            ) {
              return { outcome: 'org_denied' };
            }
          }
          if (
            principal === 'webhook_bot' ||
            (orgId !== null && (principal === 'security_actor' || source === 'root'))
          ) {
            if (orgId === null) return { outcome: 'org_denied' };
            const [member] = await tx
              .select({ role: orgMemberships.role })
              .from(orgMemberships)
              .where(
                and(
                  eq(orgMemberships.orgId, orgId),
                  eq(orgMemberships.accountId, live.accountId),
                  eq(orgMemberships.status, 'active')
                )
              );
            const allowed = member?.role === 'owner' || member?.role === 'admin';
            if (
              member === undefined ||
              (principal === 'security_actor' && !allowed && member.role !== 'billing_manager') ||
              ((principal === 'webhook_bot' || (source === 'root' && principal === 'session')) &&
                !allowed)
            ) {
              return { outcome: 'org_denied' };
            }
            if (principal === 'webhook_bot') {
              const [bot] = await tx
                .select({ id: accounts.id })
                .from(accounts)
                .innerJoin(orgMemberships, eq(orgMemberships.accountId, accounts.id))
                .where(
                  and(
                    eq(accounts.id, `bot-webhook-${orgId.toLowerCase()}`),
                    eq(accounts.status, 'active'),
                    eq(orgMemberships.orgId, orgId),
                    eq(orgMemberships.status, 'active'),
                    inArray(orgMemberships.role, ['owner', 'member'])
                  )
                );
              if (bot === undefined) return { outcome: 'org_denied' };
            }
          }
          const result = await createWorkflowGrant(tx, input, true);
          if (result.outcome === 'created') {
            await tx.insert(sources).values({
              grantId: result.grantId,
              environment: input.environment,
              kind: source,
              audience: input.subjectAudience,
              target: input.target,
              principal,
              ssoConnectionId: live.ssoConnectionId,
              ssoOrganizationId: live.ssoOrganizationId,
            });
          }
          return result;
        })
      );
    },
    findRoot(input) {
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          const root = await liveSource(tx, input);
          return root === null ? null : { target: root.target, org_id: root.orgId };
        })
      );
    },
    derive(input) {
      const { environment, grantId, actor, rule, target } = input;
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          const g = grantRow;
          const [root] = await tx
            .select({
              accountId: g.accountId,
              purpose: g.purpose,
              orgId: g.orgId,
              clientId: g.clientId,
              audience: sources.audience,
              principal: sources.principal,
              ssoConnectionId: sources.ssoConnectionId,
              ssoOrganizationId: sources.ssoOrganizationId,
            })
            .from(g)
            .innerJoin(sources, and(eq(sources.grantId, g.id), eq(sources.kind, 'root')))
            .where(and(eq(g.id, grantId), eq(g.requestingWorkload, actor)))
            .for('update', { of: g });
          if (root === undefined || (await liveSource(tx, input)) === null) return null;

          const [existing] = await tx
            .select({ id: g.id, status: g.status })
            .from(g)
            .innerJoin(sources, eq(sources.grantId, g.id))
            .where(
              and(
                eq(sources.parentGrantId, grantId),
                eq(sources.target, target),
                eq(sources.derivationScope, rule.targetScope)
              )
            );
          if (existing !== undefined) return existing.status === 'active' ? existing.id : null;

          const {
            rows: [child],
          } = await tx.execute<{ id: string }>(sql`
          insert into ${workflowGrants} (account_id, purpose, org_id, requesting_workload, client_id, allowed_scopes, source_bound)
          values (${root.accountId}, ${root.purpose}, ${root.orgId}, ${actor}, ${root.clientId}, array[${rule.targetScope}]::text[], true)
          returning id
        `);
          await tx.insert(sources).values({
            grantId: child.id,
            environment,
            kind: rule.source,
            audience: root.audience,
            target,
            principal: root.principal,
            ssoConnectionId: root.ssoConnectionId,
            ssoOrganizationId: root.ssoOrganizationId,
            parentGrantId: grantId,
            derivationScope: rule.targetScope,
          });
          await writeAuditEvent(tx, {
            environment,
            type: 'ai.kilo.uts.workflow_grant.created',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId: root.accountId,
            attributes: {
              grantId: child.id,
              parentGrantId: grantId,
              purpose: root.purpose,
              requestingWorkload: actor,
              org: root.orgId,
              scopes: [rule.targetScope],
            },
          });
          return child.id;
        })
      );
    },
    exchange(input) {
      const { environment, grantId, actor, rule, resolvedSubject, linkValidated } = input;
      return withIdentityStore(connectionString, context, store =>
        store.transaction<WorkSourceExchange>(async tx => {
          const source = await liveSource(tx, input, input);
          if (source === null) return { outcome: 'invalid_grant' };
          if (source.parentGrantId !== null && !linkValidated) {
            if (source.root === null) throw new Error('Validated ancestor has no root target');
            return {
              outcome: 'validate_link',
              parent_grant_id: source.parentGrantId,
              root: source.root,
              org_id: source.orgId,
            };
          }

          let subject = source.authorizer;
          if (
            source.principal === 'webhook_bot' ||
            (source.principal === 'security_actor' && source.orgId !== null)
          ) {
            const orgId = source.orgId;
            if (orgId === null) return { outcome: 'invalid_grant' };
            const effectiveSubject =
              source.principal === 'webhook_bot' ? `bot-webhook-${orgId}` : resolvedSubject;
            if (effectiveSubject === null) return { outcome: 'resolve_principal', org_id: orgId };
            const [eligible] = await tx
              .select({ id: accounts.id })
              .from(accounts)
              .innerJoin(orgMemberships, eq(orgMemberships.accountId, accounts.id))
              .where(
                and(
                  eq(accounts.id, effectiveSubject),
                  eq(accounts.status, 'active'),
                  eq(orgMemberships.orgId, orgId),
                  eq(orgMemberships.status, 'active'),
                  inArray(orgMemberships.role, ['owner', 'member']),
                  sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${source.createdAt}::timestamptz)`,
                  sql`not exists (select 1 from ${revocations} where ${revocations.kind} = 'subject'
                and ${revocations.subjectId} = ${accounts.id} and ${revocations.revokedBefore} >= ${source.createdAt}::timestamptz)`
                )
              );
            if (eligible === undefined) return { outcome: 'invalid_grant' };
            subject = eligible.id;
          }
          const tokenId = crypto.randomUUID();
          await writeAuditEvent(tx, {
            environment,
            type: 'ai.kilo.uts.workflow_token.issued',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId: subject,
            attributes: {
              grantId,
              purpose: rule.purpose,
              requestingWorkload: actor,
              org: source.orgId,
              scopes: [rule.targetScope],
              audiences: [rule.targetScope.slice(0, rule.targetScope.indexOf(':'))],
              tokenRefs: [tokenId],
            },
          });
          return {
            outcome: 'issued',
            token_id: tokenId,
            subject_id: subject,
            org_id: source.orgId,
            parent_grant_id: source.parentGrantId,
          };
        })
      );
    },
    revoke({ environment, actor, grantId, target }) {
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          const g = grantRow;
          const s = sources;
          const allowed =
            actor === 'web'
              ? or(
                  and(
                    eq(s.kind, 'root'),
                    or(
                      and(
                        eq(g.requestingWorkload, 'security-auto-analysis'),
                        eq(g.purpose, 'security-auto-analysis')
                      ),
                      and(
                        eq(g.requestingWorkload, 'kilo-code-review-worker'),
                        eq(g.purpose, 'code-review')
                      )
                    )
                  ),
                  /^installation:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
                    target
                  )
                    ? and(
                        eq(s.kind, 'installation'),
                        eq(g.requestingWorkload, 'web'),
                        isNull(s.parentGrantId),
                        inArray(g.purpose, ['slack-bot', 'github-bot', 'discord-bot'])
                      )
                    : undefined
                )
              : eq(g.requestingWorkload, actor);
          const [source] = await tx
            .select({ id: g.id, accountId: g.accountId, status: g.status })
            .from(g)
            .innerJoin(s, eq(s.grantId, g.id))
            .where(
              and(eq(g.id, grantId), eq(s.target, target), eq(s.environment, environment), allowed)
            )
            .for('update', { of: g });
          if (source === undefined) return { outcome: 'not_found', feed_entries: [] };
          if (source.status === 'active') {
            await revokeWorkflowGrant(tx, source.id);
            await writeAuditEvent(tx, {
              environment,
              type: 'ai.kilo.uts.workflow_grant.revoked',
              classUid: 3002,
              activityId: 2,
              outcome: 'success',
              accountId: source.accountId,
              attributes: { grantId: source.id, requestingWorkload: actor },
            });
          }
          return {
            outcome: 'revoked',
            feed_entries: await liveFeedEntries(tx, 'workflow_grant', source.id),
          };
        })
      );
    },
  };
}

export async function revokeGitForgeGrant(
  connectionString: string,
  context: WaitUntil,
  environment: UtsEnvironment,
  grantId: string,
  scope: string
) {
  return withIdentityStore(connectionString, context, store =>
    store.transaction(async tx => {
      const id = grantId.toLowerCase();
      const where = eq(workflowGrants.id, id);
      const [grant] = await tx
        .select({
          accountId: workflowGrants.accountId,
          status: workflowGrants.status,
          purpose: workflowGrants.purpose,
          requestingWorkload: workflowGrants.requestingWorkload,
          scopes: workflowGrants.allowedScopes,
        })
        .from(workflowGrants)
        .where(where)
        .for('update');
      if (
        grant &&
        (grant.purpose !== 'git-forge' ||
          grant.requestingWorkload !== 'web' ||
          scope !== 'git-token-service:github-user-authorizations.read' ||
          grant.scopes.length !== 1 ||
          grant.scopes[0] !== scope)
      ) {
        return { outcome: 'not_found' as const, feed_entries: [] };
      }
      if (grant?.status === 'active') {
        await revokeWorkflowGrant(tx, id);
        await writeAuditEvent(tx, {
          environment,
          type: 'ai.kilo.uts.workflow_grant.revoked',
          classUid: 3002,
          activityId: 2,
          outcome: 'success',
          accountId: grant.accountId,
          attributes: { grantId: id, requestingWorkload: 'web' },
        });
      }
      return {
        outcome: 'revoked' as const,
        feed_entries: await liveFeedEntries(tx, 'workflow_grant', id),
      };
    })
  );
}
