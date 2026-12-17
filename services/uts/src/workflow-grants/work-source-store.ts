import {
  type UtsEnvironment,
  type WorkGrantExchangeRule,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import { type IdentityStore, type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, revocations, workflowGrants, workSources as sources } from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import {
  handleAccountId,
  liveHandleAuthorityTarget,
  workSourceChain,
} from '../sso-authority/prefetch';
import {
  orgMembershipOf,
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgMembership,
} from '../sso-authority/ports';
import { lockSubject } from '../subjects/authority-locks';
import {
  assertAuthorityFence,
  authorityAnswerFenced,
  membershipAuthorityFenced,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  selectedOrgAuthorityIsCurrent,
  subjectAuthorityHeld,
} from '../subjects/selected-sso';
import {
  admitWorkflowAuthorizer,
  insertWorkflowGrant,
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

const grantRow = alias(workflowGrants, 'grant_row');

/** The Webhook bot account an organization's inbound triggers act as. */
const webhookBot = (orgId: string) => `bot-webhook-${orgId.toLowerCase()}`;

/**
 * Whether the live membership admits the bot or principal an exchange acts as: an active
 * membership with a role the work source may name. A read that cannot answer refuses to retry.
 */
function membershipAdmits(membership: OrgMembership | null): boolean {
  if (membership === null) return false;
  if (membership.kind === 'unavailable') orgAuthorityUnavailable();
  return (
    membership.kind === 'ok' &&
    (membership.organization.role === 'owner' || membership.organization.role === 'member')
  );
}

/**
 * Whether the hoisted authority admits the grant's organization: an active membership with a role
 * the source's principal may act on, and, where the organization requires SSO, the source's stored
 * proof naming its live authority.
 */
function authorityAdmits(
  current: {
    orgId: string | null;
    principal: string;
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
  },
  authority: OrgAuthorityAnswer | null,
  rule: WorkGrantExchangeRule,
  exchanging: boolean
): boolean {
  if (current.orgId === null) return true;
  if (!orgAuthorityIsMember(authority)) return false;
  const role = orgAuthorityRole(authority);
  const requirement = utsScopeEntry(rule.targetScope)?.subjects;
  if (
    requirement?.kind === 'org_member' &&
    requirement.roles !== 'any' &&
    (role === null || !requirement.roles.some(allowed => allowed === role))
  )
    return false;
  if (
    role !== 'owner' &&
    role !== 'admin' &&
    !(current.principal === 'security_actor' && role === 'billing_manager') &&
    !(exchanging && current.principal === 'session')
  )
    return false;
  return selectedOrgAuthorityIsCurrent(authority, {
    connection: current.ssoConnectionId,
    organization: current.ssoOrganizationId,
  });
}

type SourceFences = {
  heldAuthorizer: string | null;
  fencedAnswer: { authorizer: string; version: number | null } | null;
};

/**
 * The authority reads a locked work source needs: the subject hold under its shared lock and the
 * answer's version fence. A derived exchange checks its ancestor and child; when both rows share
 * an authorizer (and, for the version fence, an organization presence and authority version) the
 * second check reuses the first read.
 */
async function sourceAdmitted(
  tx: UtsDb,
  current: SourceRow,
  authority: OrgAuthorityAnswer | null,
  rule: WorkGrantExchangeRule,
  exchanging: boolean,
  fences: SourceFences
): Promise<boolean> {
  if (fences.heldAuthorizer !== current.authorizer) {
    fences.heldAuthorizer = current.authorizer;
    if (await subjectAuthorityHeld(tx, current.authorizer)) return false;
  }
  if (current.orgId !== null) {
    const version =
      authority === null || authority.kind === 'unavailable'
        ? null
        : (authority.authorityVersion ?? null);
    const prior = fences.fencedAnswer;
    if (prior === null || prior.authorizer !== current.authorizer || prior.version !== version) {
      fences.fencedAnswer = { authorizer: current.authorizer, version };
      if (await authorityAnswerFenced(tx, current.authorizer, authority)) return false;
    }
  }
  return authorityAdmits(current, authority, rule, exchanging);
}

function sourceQuery(tx: UtsDb, input: RootLookup, exchange?: ExchangeInput) {
  const { environment, grantId, actor, rule } = input;
  const grant = grantRow;
  return tx
    .select({
      grantId: grant.id,
      target: sources.target,
      orgId: grant.orgId,
      authorizer: grant.accountId,
      createdAt: grant.createdAt,
      principal: sources.principal,
      parentGrantId: sources.parentGrantId,
      ssoConnectionId: sources.ssoConnectionId,
      ssoOrganizationId: sources.ssoOrganizationId,
    })
    .from(grant)
    .innerJoin(sources, eq(sources.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
    .where(
      and(
        eq(grant.id, grantId),
        eq(grant.requestingWorkload, actor),
        eq(grant.status, 'active'),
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
          and ${revocations.revokedBefore} >= ${grant.createdAt})`
      )
    );
}

async function liveSource(
  tx: UtsDb,
  input: RootLookup,
  authority: OrgAuthorityAnswer | null,
  ancestorAuthority: OrgAuthorityAnswer | null | undefined,
  exchange?: ExchangeInput,
  ancestorGrantId?: string
): Promise<LiveSource | null> {
  const grant = grantRow;
  if (exchange === undefined) {
    const [current] = await sourceQuery(tx, input).for('share', { of: grant });
    if (current === undefined) return null;
    const fences: SourceFences = { heldAuthorizer: null, fencedAnswer: null };
    return (await sourceAdmitted(tx, current, authority, input.rule, false, fences))
      ? { ...current, root: null }
      : null;
  }
  if (ancestorGrantId !== undefined) {
    // Lock the ancestor root before the child, then verify the child still names it.
    const [ancestor] = await sourceQuery(tx, { ...input, grantId: ancestorGrantId }).for('share', {
      of: grant,
    });
    if (ancestor === undefined) return null;
    const [current] = await sourceQuery(tx, input, exchange).for('share', { of: grant });
    if (current === undefined) return null;
    if (current.parentGrantId !== ancestor.grantId) return null;
    const fences: SourceFences = { heldAuthorizer: null, fencedAnswer: null };
    if (!(await sourceAdmitted(tx, ancestor, ancestorAuthority ?? null, input.rule, false, fences)))
      return null;
    if (!(await sourceAdmitted(tx, current, authority, input.rule, true, fences))) return null;
    return { ...current, root: ancestor.target };
  }
  const [current] = await sourceQuery(tx, input, exchange).for('share', { of: grant });
  if (current === undefined) return null;
  if (current.parentGrantId !== null) return null;
  const fences: SourceFences = { heldAuthorizer: null, fencedAnswer: null };
  return (await sourceAdmitted(tx, current, authority, input.rule, true, fences))
    ? { ...current, root: null }
    : null;
}

export async function lockLiveWorkSourceRoot(
  tx: UtsDb,
  input: RootLookup,
  authority: OrgAuthorityAnswer | null,
  ancestorAuthority: OrgAuthorityAnswer | null | undefined
): Promise<boolean> {
  return (await liveSource(tx, input, authority, ancestorAuthority)) !== null;
}

type SourceRow = {
  grantId: string;
  target: string;
  orgId: string | null;
  authorizer: string;
  createdAt: string;
  principal: string;
  parentGrantId: string | null;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

type LiveSource = SourceRow & { root: string | null };

type ChainEntry = {
  grantId: string;
  accountId: string;
  orgId: string | null;
  answer: OrgAuthorityAnswer | null;
};

/**
 * The authority chain a work source check walks, read on the request's connection before its
 * transaction: the grant itself and, when it derives from another, that ancestor.
 */
async function chainAuthorities(
  store: IdentityStore,
  ports: AuthorityPorts,
  grantId: string
): Promise<ChainEntry[]> {
  const chain = await store.drizzle(db => workSourceChain(db, grantId));
  return await Promise.all(
    chain.map(async binding => ({
      grantId: binding.grantId,
      accountId: binding.accountId,
      orgId: binding.orgId,
      answer: await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId),
    }))
  );
}

/**
 * The live membership the exchange's effective subject must hold, read before the transaction for
 * the organization the grant binds: the Webhook bot the organization acts as, or the principal Web
 * resolved for a Security organization.
 */
async function exchangedMembership(
  ports: AuthorityPorts,
  orgId: string | null,
  rule: WorkGrantExchangeRule,
  resolvedSubject: string | null
): Promise<OrgMembership | null> {
  if (orgId === null) return null;
  if (rule.principal === 'webhook_bot')
    return await orgMembershipOf(ports.orgs, webhookBot(orgId), orgId);
  if (rule.principal === 'security_actor' && resolvedSubject !== null)
    return await orgMembershipOf(ports.orgs, resolvedSubject, orgId);
  return null;
}

export function workSources(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts
): WorkSources {
  return {
    async create(input) {
      const target = await withIdentityStore(connectionString, context, store =>
        store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash))
      );
      const accountId =
        target?.accountId ??
        (await withIdentityStore(connectionString, context, store =>
          store.drizzle(db => handleAccountId(db, input.handleHash))
        ));
      const authority =
        accountId === null ? null : await resolveOrgAuthorityOrNull(ports, accountId, input.orgId);
      const sessionSso: OrgAuthority | null | undefined =
        target === null
          ? undefined
          : target.connection === null
            ? null
            : await ssoAuthorityForConnection(ports.sso, target.connection);
      const botMembership =
        accountId === null || input.principal !== 'webhook_bot' || input.orgId === null
          ? null
          : await orgMembershipOf(ports.orgs, webhookBot(input.orgId), input.orgId);
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          const admission = await admitWorkflowAuthorizer(tx, input, authority, sessionSso);
          if (admission.outcome !== 'admitted') return admission;
          const { live } = admission;
          const { orgId, principal, source } = input;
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
            const role = orgAuthorityRole(authority);
            const allowed = role === 'owner' || role === 'admin';
            if (
              !orgAuthorityIsMember(authority) ||
              (principal === 'security_actor' && !allowed && role !== 'billing_manager') ||
              ((principal === 'webhook_bot' || (source === 'root' && principal === 'session')) &&
                !allowed)
            ) {
              return { outcome: 'org_denied' };
            }
            if (principal === 'webhook_bot') {
              const [bot] = await tx
                .select({ id: accounts.id })
                .from(accounts)
                .where(and(eq(accounts.id, webhookBot(orgId)), eq(accounts.status, 'active')));
              // The bot is the subject this grant acts as: fence its prefetched membership
              // (prepared hold or a newer subject operation) as well as the authorizer's.
              if (
                bot === undefined ||
                !membershipAdmits(botMembership) ||
                (await membershipAuthorityFenced(
                  tx,
                  webhookBot(orgId),
                  botMembership === null || botMembership.kind === 'unavailable'
                    ? undefined
                    : botMembership.authorityVersion
                ))
              )
                return { outcome: 'org_denied' };
            }
          }
          const result = await insertWorkflowGrant(tx, input, live, true);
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
          return result;
        })
      );
    },
    async findRoot(input) {
      return withIdentityStore(connectionString, context, async store => {
        const chain = await chainAuthorities(store, ports, input.grantId);
        const authority = chain[0]?.answer ?? null;
        const ancestor = chain[1]?.answer;
        return store.transaction(async tx => {
          const root = await liveSource(tx, input, authority, ancestor);
          return root === null ? null : { target: root.target, org_id: root.orgId };
        });
      });
    },
    async derive(input) {
      const { environment, grantId, actor, rule, target } = input;
      return withIdentityStore(connectionString, context, async store => {
        const [binding, parent] = await chainAuthorities(store, ports, grantId);
        if (binding === undefined || parent !== undefined) return null;
        return store.transaction(async tx => {
          await lockSubject(tx, binding.accountId);
          await assertAuthorityFence(tx, binding.accountId, binding.answer);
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
            .innerJoin(accounts, eq(accounts.id, g.accountId))
            .where(
              and(
                eq(g.id, grantId),
                eq(g.requestingWorkload, actor),
                eq(g.accountId, binding.accountId),
                eq(g.status, 'active'),
                eq(sources.environment, environment),
                eq(g.purpose, rule.purpose),
                sql`${rule.targetScope} = any(${g.allowedScopes})`,
                eq(accounts.status, 'active'),
                sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${g.createdAt})`,
                sql`not exists (select 1 from ${revocations}
                where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${g.accountId}
                  and ${revocations.revokedBefore} >= ${g.createdAt})`
              )
            )
            .for('update', { of: g });
          if (root === undefined || !authorityAdmits(root, binding.answer, rule, false))
            return null;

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
        });
      });
    },
    async exchange(input) {
      const { environment, grantId, actor, rule, resolvedSubject, linkValidated } = input;
      return withIdentityStore(connectionString, context, async store => {
        const chain = await chainAuthorities(store, ports, grantId);
        const authority = chain[0]?.answer ?? null;
        const ancestor = chain[1];
        // The subject's live membership is read before the transaction; a failed read refuses.
        const membership = await exchangedMembership(
          ports,
          chain[0]?.orgId ?? null,
          rule,
          resolvedSubject
        );
        return store.transaction<WorkSourceExchange>(async tx => {
          const source = await liveSource(
            tx,
            input,
            authority,
            ancestor?.answer,
            input,
            ancestor?.grantId
          );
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
              source.principal === 'webhook_bot' ? webhookBot(orgId) : resolvedSubject;
            if (effectiveSubject === null) return { outcome: 'resolve_principal', org_id: orgId };
            // The token's subject is reassigned to this effective subject, so fence its
            // prefetched membership here (shared subject lock + prepared hold + version), not
            // only the authorizer fenced in `liveSource`.
            if (
              await membershipAuthorityFenced(
                tx,
                effectiveSubject,
                membership === null || membership.kind === 'unavailable'
                  ? undefined
                  : membership.authorityVersion
              )
            )
              return { outcome: 'invalid_grant' };
            const [eligible] = await tx
              .select({ id: accounts.id })
              .from(accounts)
              .where(
                and(
                  eq(accounts.id, effectiveSubject),
                  eq(accounts.status, 'active'),
                  sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${source.createdAt}::timestamptz)`,
                  sql`not exists (select 1 from ${revocations} where ${revocations.kind} = 'subject'
                and ${revocations.subjectId} = ${accounts.id} and ${revocations.revokedBefore} >= ${source.createdAt}::timestamptz)`
                )
              );
            if (eligible === undefined || !membershipAdmits(membership))
              return { outcome: 'invalid_grant' };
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
        });
      });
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
