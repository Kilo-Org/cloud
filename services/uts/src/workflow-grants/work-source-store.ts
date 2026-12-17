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
import {
  accounts,
  authorityHolds,
  revocations,
  workflowGrants,
  workSources as sources,
} from '../db/schema';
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
type WorkGrantLinkInput = {
  grant_id: string;
  root: string;
  org: string | null;
  target: string;
  scope: string;
};

type PrincipalInput = { org: string; target: string; grant_id: string };

type ExchangeCallbacks = {
  validateLink?: (input: WorkGrantLinkInput) => Promise<'valid' | 'not_found' | 'unavailable'>;
  resolvePrincipal?: (
    input: PrincipalInput
  ) => Promise<{ status: 'resolved'; subject: string } | { status: 'not_found' | 'unavailable' }>;
};

type ExchangeInput = RootLookup &
  ExchangeCallbacks & {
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
  z.object({ outcome: z.literal('unavailable') }),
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

function sourceQuery(db: UtsDb, input: RootLookup, exchange: ExchangeInput | undefined) {
  const { environment, grantId, actor, rule } = input;
  const grant = grantRow;
  const identity = and(
    eq(grant.id, grantId),
    eq(grant.requestingWorkload, actor),
    eq(grant.status, 'active')
  );

  return db
    .select({
      target: sources.target,
      orgId: grant.orgId,
      authorizer: grant.accountId,
      createdAt: grant.createdAt,
      principal: sources.principal,
      parentGrantId: sources.parentGrantId,
      root: parentSource.target,
      ssoConnectionId: sources.ssoConnectionId,
      ssoOrganizationId: sources.ssoOrganizationId,
    })
    .from(grant)
    .innerJoin(sources, eq(sources.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
    .leftJoin(parentSource, eq(parentSource.grantId, sources.parentGrantId))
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
          and ${revocations.revokedBefore} >= ${grant.createdAt})`
      )
    );
}

type ExchangePreflight = { child: LiveSource; parent: LiveSource | null };

async function preflightExchange(
  db: UtsDb,
  input: ExchangeInput
): Promise<ExchangePreflight | null> {
  const [child] = await sourceQuery(db, input, input);
  if (child === undefined) return null;
  let parent: LiveSource | null = null;
  if (child.parentGrantId !== null) {
    const [row] = await sourceQuery(db, { ...input, grantId: child.parentGrantId }, undefined);
    if (row === undefined || row.parentGrantId !== null) return null;
    parent = row;
  }
  const heldSubjects = parent === null ? [child.authorizer] : [child.authorizer, parent.authorizer];
  const [held] = await db
    .select({ subject: authorityHolds.subject })
    .from(authorityHolds)
    .where(and(inArray(authorityHolds.subject, heldSubjects), eq(authorityHolds.state, 'prepared')))
    .limit(1);
  if (held !== undefined) return null;
  return { child, parent };
}

const matchesLocked = (current: LiveSource, expected: LiveSource): boolean =>
  current.target === expected.target &&
  current.orgId === expected.orgId &&
  current.authorizer === expected.authorizer &&
  current.createdAt === expected.createdAt &&
  current.principal === expected.principal &&
  current.parentGrantId === expected.parentGrantId &&
  current.root === expected.root &&
  current.ssoConnectionId === expected.ssoConnectionId &&
  current.ssoOrganizationId === expected.ssoOrganizationId;

async function liveSource(
  tx: UtsDb,
  input: RootLookup,
  authority: OrgAuthorityAnswer | null,
  ancestorAuthority: OrgAuthorityAnswer | null | undefined,
  exchange?: ExchangeInput,
  preflight?: ExchangePreflight
): Promise<LiveSource | null> {
  const grant = grantRow;
  if (exchange !== undefined && preflight !== undefined) {
    // Take the ancestor lock before the child, then recheck both rows against the preflight.
    if (preflight.parent !== null) {
      if (ancestorAuthority === undefined || preflight.child.parentGrantId === null) return null;
      const [parent] = await sourceQuery(
        tx,
        { ...input, grantId: preflight.child.parentGrantId },
        undefined
      ).for('share', { of: grant });
      if (
        parent === undefined ||
        parent.parentGrantId !== null ||
        !matchesLocked(parent, preflight.parent)
      )
        return null;
      if (await subjectAuthorityHeld(tx, parent.authorizer)) return null;
      if (
        parent.orgId !== null &&
        (await authorityAnswerFenced(tx, parent.authorizer, ancestorAuthority))
      )
        return null;
      if (!authorityAdmits(parent, ancestorAuthority, input.rule, false)) return null;
    } else if (preflight.child.parentGrantId !== null) {
      return null;
    }
    const [current] = await sourceQuery(tx, input, exchange).for('share', { of: grant });
    if (current === undefined || !matchesLocked(current, preflight.child)) return null;
    if (await subjectAuthorityHeld(tx, current.authorizer)) return null;
    if (current.orgId !== null && (await authorityAnswerFenced(tx, current.authorizer, authority)))
      return null;
    return authorityAdmits(current, authority, input.rule, true) ? current : null;
  }
  const [current] = await sourceQuery(tx, input, exchange).for('share', { of: grant });
  if (current === undefined) return null;
  if (await subjectAuthorityHeld(tx, current.authorizer)) return null;
  if (current.orgId !== null && (await authorityAnswerFenced(tx, current.authorizer, authority)))
    return null;
  return authorityAdmits(current, authority, input.rule, exchange !== undefined) ? current : null;
}

export async function lockLiveWorkSourceRoot(
  tx: UtsDb,
  input: RootLookup,
  authority: OrgAuthorityAnswer | null,
  ancestorAuthority: OrgAuthorityAnswer | null | undefined
): Promise<boolean> {
  return (await liveSource(tx, input, authority, ancestorAuthority)) !== null;
}

type LiveSource = {
  target: string;
  orgId: string | null;
  authorizer: string;
  createdAt: string;
  principal: string;
  parentGrantId: string | null;
  root: string | null;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

type ChainEntry = { accountId: string; orgId: string | null; answer: OrgAuthorityAnswer | null };

type AuthorityBinding = { accountId: string; orgId: string | null };

async function resolvedAuthorities(
  ports: AuthorityPorts,
  bindings: readonly AuthorityBinding[]
): Promise<(OrgAuthorityAnswer | null)[]> {
  const answers = new Map<string, Promise<OrgAuthorityAnswer | null>>();
  return await Promise.all(
    bindings.map(binding => {
      const key = `${binding.accountId}\u0000${binding.orgId ?? ''}`;
      let answer = answers.get(key);
      if (answer === undefined) {
        answer = resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
        answers.set(key, answer);
      }
      return answer;
    })
  );
}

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
  const answers = await resolvedAuthorities(ports, chain);
  return chain.map((binding, index) => ({
    accountId: binding.accountId,
    orgId: binding.orgId,
    answer: answers[index] ?? null,
  }));
}

function membershipFromAuthority(answer: OrgAuthorityAnswer | null): OrgMembership | null {
  if (answer === null) return null;
  if (answer.kind === 'unavailable') return { kind: 'unavailable' };
  const version =
    answer.authorityVersion === undefined ? {} : { authorityVersion: answer.authorityVersion };
  return answer.kind === 'member'
    ? { kind: 'ok', organization: answer.organization, ...version }
    : { kind: 'absent', ...version };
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
        if (binding === undefined) return null;
        return store.transaction(async tx => {
          await lockSubject(tx, binding.accountId);
          await assertAuthorityFence(tx, binding.accountId, binding.answer);
          if (parent !== undefined) await assertAuthorityFence(tx, parent.accountId, parent.answer);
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
            .where(
              and(
                eq(g.id, grantId),
                eq(g.requestingWorkload, actor),
                eq(g.accountId, binding.accountId)
              )
            )
            .for('update', { of: g });
          if (
            root === undefined ||
            (await liveSource(tx, input, binding.answer, parent?.answer)) === null
          )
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
      const {
        environment,
        grantId,
        actor,
        rule,
        target,
        resolvedSubject,
        linkValidated,
        validateLink,
        resolvePrincipal,
      } = input;
      return withIdentityStore(connectionString, context, async store => {
        const preflight = await store.drizzle(db => preflightExchange(db, input));
        if (preflight === null) return { outcome: 'invalid_grant' };
        const source = preflight.child;
        const bindings: AuthorityBinding[] = [
          { accountId: source.authorizer, orgId: source.orgId },
        ];
        if (preflight.parent !== null) {
          bindings.push({
            accountId: preflight.parent.authorizer,
            orgId: preflight.parent.orgId,
          });
        }
        const answers = await resolvedAuthorities(ports, bindings);
        const authority = answers[0] ?? null;
        const ancestor = preflight.parent === null ? undefined : (answers[1] ?? null);
        if (preflight.parent !== null) {
          if (ancestor === undefined || !authorityAdmits(preflight.parent, ancestor, rule, false)) {
            return { outcome: 'invalid_grant' };
          }
        }
        if (!authorityAdmits(source, authority, rule, true)) return { outcome: 'invalid_grant' };

        if (source.parentGrantId !== null && !linkValidated) {
          if (source.root === null) throw new Error('Validated ancestor has no root target');
          if (validateLink === undefined) {
            return {
              outcome: 'validate_link',
              parent_grant_id: source.parentGrantId,
              root: source.root,
              org_id: source.orgId,
            };
          }
          const validation = await validateLink({
            grant_id: source.parentGrantId,
            root: source.root,
            org: source.orgId,
            target,
            scope: rule.targetScope,
          });
          if (validation === 'unavailable') return { outcome: 'unavailable' };
          if (validation !== 'valid') return { outcome: 'invalid_grant' };
        }

        let effectiveSubject: string | null = null;
        let membership: OrgMembership | null = null;
        if (
          source.principal === 'webhook_bot' ||
          (source.principal === 'security_actor' && source.orgId !== null)
        ) {
          const orgId = source.orgId;
          if (orgId === null) return { outcome: 'invalid_grant' };
          if (source.principal === 'webhook_bot') {
            effectiveSubject = webhookBot(orgId);
          } else if (resolvedSubject === null) {
            if (resolvePrincipal === undefined)
              return { outcome: 'resolve_principal', org_id: orgId };
            const resolved = await resolvePrincipal({
              org: orgId,
              target: target.split(':', 2).join(':'),
              grant_id: grantId,
            });
            if (resolved.status === 'unavailable') return { outcome: 'unavailable' };
            if (resolved.status !== 'resolved') return { outcome: 'invalid_grant' };
            effectiveSubject = resolved.subject;
          } else {
            effectiveSubject = resolvedSubject;
          }
          membership =
            effectiveSubject === source.authorizer
              ? membershipFromAuthority(authority)
              : await exchangedMembership(ports, orgId, rule, effectiveSubject);
          // The subject's live membership is read before the transaction; a failed read refuses.
        }

        return store.transaction<WorkSourceExchange>(async tx => {
          const live = await liveSource(tx, input, authority, ancestor, input, preflight);
          if (live === null) return { outcome: 'invalid_grant' };
          if (live.parentGrantId !== null && live.parentGrantId !== source.parentGrantId)
            return { outcome: 'invalid_grant' };

          let subject = live.authorizer;
          if (effectiveSubject !== null) {
            const orgId = live.orgId;
            if (orgId === null) return { outcome: 'invalid_grant' };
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
                  sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${live.createdAt}::timestamptz)`,
                  sql`not exists (select 1 from ${revocations} where ${revocations.kind} = 'subject'
                and ${revocations.subjectId} = ${accounts.id} and ${revocations.revokedBefore} >= ${live.createdAt}::timestamptz)`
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
              org: live.orgId,
              scopes: [rule.targetScope],
              audiences: [rule.targetScope.slice(0, rule.targetScope.indexOf(':'))],
              tokenRefs: [tokenId],
            },
          });
          return {
            outcome: 'issued',
            token_id: tokenId,
            subject_id: subject,
            org_id: live.orgId,
            parent_grant_id: live.parentGrantId,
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
