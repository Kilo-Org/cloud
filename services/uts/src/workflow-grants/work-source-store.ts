import {
  BOT_RUNTIME_PURPOSES,
  GITHUB_USER_TOKEN_SCOPE,
  SecurityPrincipalRequestSchema,
  UTS_GIT_FORGE_PURPOSE,
  UTS_GIT_FORGE_WORKLOAD,
  type UtsEnvironment,
  type WorkGrantExchangeRule,
  WorkGrantLinkSchema,
  orgMemberRoleAllowsScope,
  utsScopeEntry,
  webhookBotUserId,
} from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import {
  SHARED_OPERATION_DEADLINE_MS,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, revocations, workflowGrants, workSources as sources } from '../db/schema';
import {
  resolvePersonalDomainSsoMode,
  type PersonalDomainSsoMode,
} from '../grants/personal-domain-sso-mode';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  resolvePersonalGrantSso,
  type PersonalGrantSso,
  type PersonalGrantSsoTelemetry,
  type PersonalGrantSsoTelemetryEvent,
} from '../grants/personal-sso';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import {
  liveHandleAuthorityTarget,
  workSourceChain,
  workSourceExchangeCandidate,
  type WorkSourceExchangeBinding,
  type WorkSourceExchangeCandidate,
} from '../sso-authority/prefetch';
import {
  orgMembershipOf,
  resolveOrgAuthorityOrNull,
  sessionSsoAuthority,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgMembership,
} from '../sso-authority/ports';
import { lockSubject } from '../subjects/authority-locks';
import {
  assertAuthorityFence,
  authorityAnswerVersion,
  membershipAdmits,
  membershipAuthorityFenced,
  orgAuthorityIsMember,
  orgAuthorityUnavailable,
  orgAuthorityRole,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
  subjectsAuthorityFenced,
} from '../subjects/selected-sso';
import { effectiveSsoBinding } from './effective-sso';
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
export type WorkGrantLinkValidator = (
  input: z.infer<typeof WorkGrantLinkSchema>
) => Promise<'valid' | 'not_found' | 'unavailable'>;

export type SecurityPrincipalResolver = (
  input: z.infer<typeof SecurityPrincipalRequestSchema>
) => Promise<{ status: 'resolved'; subject: string } | { status: 'not_found' | 'unavailable' }>;

type ExchangeInput = RootLookup & {
  target: string;
  resolvedSubject: string | null;
  linkValidated: boolean;
  validateLink?: WorkGrantLinkValidator;
  resolvePrincipal?: SecurityPrincipalResolver;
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

const grantRow = alias(workflowGrants, 'grant_row');

/** The Webhook bot account an organization's inbound triggers act as. */
const webhookBot = (orgId: string) => webhookBotUserId(orgId.toLowerCase());

/**
 * Whether an organization role may act for a work source: the scope registry's `org_member` role
 * list (when `targetScope` is given), owner/admin for every principal, billing_manager for the
 * Security actor, and any member role for an exchanging session.
 */
export function workSourceRoleAllowed(
  role: string | null,
  principal: string,
  targetScope: string | null,
  exchanging: boolean
): boolean {
  if (targetScope !== null) {
    const entry = utsScopeEntry(targetScope);
    if (entry?.subjects.kind === 'org_member' && !orgMemberRoleAllowsScope(entry, role))
      return false;
  }
  if (role === 'owner' || role === 'admin') return true;
  if (principal === 'security_actor' && role === 'billing_manager') return true;
  return exchanging && principal === 'session';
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
  authority: SourceAuthority,
  rule: WorkGrantExchangeRule,
  exchanging: boolean,
  grantId: string,
  telemetry?: PersonalGrantSsoTelemetry
): boolean {
  const proof = {
    connection: current.ssoConnectionId,
    organization: current.ssoOrganizationId,
  };
  if (current.orgId === null) {
    const personal =
      authority.personal ??
      ({
        mode: noPersonalGrantSso.mode,
        sessionSso: authority.sessionSso,
        domainSso: undefined,
      } satisfies PersonalGrantSso);
    return personalGrantSsoAllows(
      personal,
      proof,
      {
        flow: 'workflow_grant',
        clientKind: 'first_party',
        grantId,
      },
      telemetry === undefined ? undefined : { telemetry }
    );
  }
  if (!orgAuthorityIsMember(authority.answer)) return false;
  if (
    !workSourceRoleAllowed(
      orgAuthorityRole(authority.answer),
      current.principal,
      rule.targetScope,
      exchanging
    )
  )
    return false;
  return selectedOrgAuthorityIsCurrent(authority.answer, proof);
}

function sourceQuery(tx: UtsDb, input: RootLookup, exchange?: ExchangeInput) {
  const { environment, grantId, actor, rule } = input;
  const grant = grantRow;
  const identity = and(
    eq(grant.id, grantId),
    eq(grant.requestingWorkload, actor),
    eq(grant.status, 'active')
  );
  return tx
    .select({
      target: sources.target,
      orgId: grant.orgId,
      authorizer: grant.accountId,
      createdAt: grant.createdAt,
      principal: sources.principal,
      parentGrantId: sources.parentGrantId,
      ...effectiveSsoBinding(grant),
    })
    .from(grant)
    .innerJoin(sources, eq(sources.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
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

function sourceFenceVersion(orgId: string | null, authority: SourceAuthority): number | undefined {
  return orgId === null ? undefined : authorityAnswerVersion(authority.answer);
}

function addFenceVersion(
  versions: Map<string, number>,
  subject: string,
  version: number | undefined
) {
  if (version === undefined) return;
  const current = versions.get(subject);
  if (current === undefined || version < current) versions.set(subject, version);
}

function liveSourceAllows(
  current: {
    orgId: string | null;
    principal: string;
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
  },
  authority: SourceAuthority,
  rule: WorkGrantExchangeRule,
  exchanging: boolean,
  grantId: string,
  admitted: boolean | undefined
): boolean {
  if (
    !originalConnectionLive(authority.sessionSso, {
      connection: current.ssoConnectionId,
      organization: current.ssoOrganizationId,
    })
  )
    return false;
  if (admitted === false) return false;
  if (admitted === undefined && !authorityAdmits(current, authority, rule, exchanging, grantId))
    return false;
  return true;
}

async function liveSource(
  tx: UtsDb,
  input: RootLookup,
  authority: SourceAuthority
): Promise<LiveSource | null> {
  const [current] = await sourceQuery(tx, input).for('share', { of: grantRow });
  if (current === undefined) return null;
  const versions = new Map<string, number>();
  addFenceVersion(versions, current.authorizer, sourceFenceVersion(current.orgId, authority));
  if (await subjectsAuthorityFenced(tx, [current.authorizer], versions)) orgAuthorityUnavailable();
  if (!liveSourceAllows(current, authority, input.rule, false, input.grantId, undefined))
    return null;
  return { ...current, root: null };
}

/**
 * Locks the exchange's source rows parent-before-child, without a redundant unlocked pre-read.
 * The candidate pre-read already matched the grant, so only the transactional fences, account
 * revocation and row locks remain here.
 */
async function lockExchangeSource(
  tx: UtsDb,
  input: ExchangeInput,
  authority: SourceAuthority,
  ancestorAuthority: SourceAuthority | undefined,
  candidate: WorkSourceExchangeCandidate,
  admitted: boolean,
  parentAdmitted: boolean | undefined,
  effectiveFence?: { subject: string; authorityVersion: number | undefined }
): Promise<LiveSource | null> {
  const parentGrantId = candidate.source.parentGrantId;
  let parent: Omit<LiveSource, 'root'> | undefined;
  let parentTarget: string | null = null;
  if (parentGrantId !== null) {
    if (
      ancestorAuthority === undefined ||
      candidate.parent === null ||
      parentAdmitted === undefined
    )
      return null;
    [parent] = await sourceQuery(tx, { ...input, grantId: parentGrantId }).for('share', {
      of: grantRow,
    });
    if (parent === undefined) return null;
    if (
      parent.orgId !== candidate.parent.orgId ||
      parent.principal !== candidate.parent.principal ||
      parent.ssoConnectionId !== candidate.parent.ssoConnectionId ||
      parent.ssoOrganizationId !== candidate.parent.ssoOrganizationId
    )
      return null;
    parentTarget = parent.target;
  }
  const [current] = await sourceQuery(tx, input, input).for('share', { of: grantRow });
  if (current === undefined) return null;
  if (current.parentGrantId !== parentGrantId) return null;
  if (
    current.orgId !== candidate.source.orgId ||
    current.principal !== candidate.source.principal ||
    current.ssoConnectionId !== candidate.source.ssoConnectionId ||
    current.ssoOrganizationId !== candidate.source.ssoOrganizationId
  )
    return null;
  const subjects = [current.authorizer];
  const versions = new Map<string, number>();
  addFenceVersion(versions, current.authorizer, sourceFenceVersion(current.orgId, authority));
  if (parent !== undefined && ancestorAuthority !== undefined) {
    subjects.push(parent.authorizer);
    addFenceVersion(
      versions,
      parent.authorizer,
      sourceFenceVersion(parent.orgId, ancestorAuthority)
    );
  }
  if (effectiveFence !== undefined) {
    subjects.push(effectiveFence.subject);
    addFenceVersion(versions, effectiveFence.subject, effectiveFence.authorityVersion);
  }
  if (await subjectsAuthorityFenced(tx, subjects, versions)) orgAuthorityUnavailable();
  if (
    parent !== undefined &&
    ancestorAuthority !== undefined &&
    (parentGrantId === null ||
      !liveSourceAllows(
        parent,
        ancestorAuthority,
        input.rule,
        false,
        parentGrantId,
        parentAdmitted
      ))
  )
    return null;
  if (!liveSourceAllows(current, authority, input.rule, true, input.grantId, admitted)) return null;
  return { ...current, root: parentGrantId === null ? null : parentTarget };
}

export async function lockLiveWorkSourceRoot(
  tx: UtsDb,
  input: RootLookup,
  authority: SourceAuthority
): Promise<boolean> {
  return (await liveSource(tx, input, authority)) !== null;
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

type SourceAuthority = {
  answer: OrgAuthorityAnswer | null;
  sessionSso: OrgAuthority | null;
  personal?: PersonalGrantSso;
};
type ChainEntry = SourceAuthority & { accountId: string; orgId: string | null };

/**
 * Resolves the authority of each binding in a chain, once per identical binding, so a derived
 * child that repeats its parent's account, organization and SSO proof does not duplicate RPCs.
 */
async function resolveChainAuthorities(
  ports: AuthorityPorts,
  chain: readonly WorkSourceExchangeBinding[],
  personalMode: PersonalDomainSsoMode
): Promise<ChainEntry[]> {
  const cache = new Map<string, Promise<SourceAuthority>>();
  const resolve = (binding: WorkSourceExchangeBinding): Promise<SourceAuthority> => {
    const key = JSON.stringify([
      binding.accountId,
      binding.orgId,
      binding.ssoConnectionId,
      binding.primaryEmail,
    ]);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const pending = (async (): Promise<SourceAuthority> => {
      if (binding.orgId === null) {
        const personal = await resolvePersonalGrantSso(
          ports,
          {
            accountId: binding.accountId,
            orgId: null,
            ssoConnectionId: binding.ssoConnectionId,
            primaryEmail: binding.primaryEmail,
          },
          personalMode
        );
        return {
          answer: null,
          sessionSso: personal.sessionSso ?? null,
          personal,
        };
      }
      const [answer, sessionSso] = await Promise.all([
        resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId),
        sessionSsoAuthority(ports.sso, binding.ssoConnectionId),
      ]);
      return { answer, sessionSso };
    })();
    cache.set(key, pending);
    return pending;
  };
  return await Promise.all(
    chain.map(async binding => ({
      ...(await resolve(binding)),
      accountId: binding.accountId,
      orgId: binding.orgId,
    }))
  );
}

/**
 * The authority chain a work source check walks, read on the request's connection before its
 * transaction: the grant itself and, when it derives from another, that ancestor.
 */
function authorityBindings(chain: readonly WorkSourceExchangeBinding[]) {
  return chain.map(binding => ({
    accountId: binding.accountId,
    orgId: binding.orgId,
    ssoConnectionId: binding.ssoConnectionId,
    primaryEmail: binding.primaryEmail ?? null,
  }));
}

async function chainAuthorities(
  store: IdentityStore,
  ports: AuthorityPorts,
  grantId: string,
  personalMode: PersonalDomainSsoMode
): Promise<ChainEntry[]> {
  const chain = await store.drizzle(db => workSourceChain(db, grantId));
  return await resolveChainAuthorities(ports, authorityBindings(chain), personalMode);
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
  ports: AuthorityPorts,
  options: { personalDomainSsoMode?: PersonalDomainSsoMode } = {}
): WorkSources {
  const personalMode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);
  return {
    async create(input) {
      return withIdentityStore(connectionString, context, async store => {
        const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
        const accountId = target?.accountId ?? null;
        let authority: OrgAuthorityAnswer | null = null;
        let sessionSso: OrgAuthority | null | undefined = undefined;
        let personal: PersonalGrantSso = noPersonalGrantSso;
        let botMembership: OrgMembership | null = null;
        if (input.orgId === null) {
          personal = await resolvePersonalGrantSso(
            ports,
            target === null
              ? null
              : {
                  accountId: target.accountId,
                  orgId: null,
                  ssoConnectionId: target.connection,
                  primaryEmail: target.primaryEmail ?? null,
                },
            personalMode
          );
          sessionSso = target === null ? undefined : personal.sessionSso;
        } else {
          [authority, sessionSso, botMembership] = await Promise.all([
            accountId === null
              ? Promise.resolve(null)
              : resolveOrgAuthorityOrNull(ports, accountId, input.orgId),
            target === null
              ? Promise.resolve<OrgAuthority | null | undefined>(undefined)
              : target.connection === null
                ? Promise.resolve<OrgAuthority | null | undefined>(null)
                : ssoAuthorityForConnection(ports.sso, target.connection),
            accountId === null || input.principal !== 'webhook_bot'
              ? Promise.resolve(null)
              : orgMembershipOf(ports.orgs, webhookBot(input.orgId), input.orgId),
          ]);
        }
        return store.transaction(async tx => {
          const admission = await admitWorkflowAuthorizer(
            tx,
            input,
            authority,
            sessionSso,
            personal
          );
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
            const roleRequired =
              principal === 'webhook_bot' ||
              principal === 'security_actor' ||
              (source === 'root' && principal === 'session');
            if (
              !orgAuthorityIsMember(authority) ||
              (roleRequired &&
                !workSourceRoleAllowed(orgAuthorityRole(authority), principal, null, false))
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
        });
      });
    },
    async findRoot(input) {
      return withIdentityStore(connectionString, context, async store => {
        const [authority] = await chainAuthorities(store, ports, input.grantId, personalMode);
        if (authority === undefined) return null;
        return store.transaction(async tx => {
          const root = await liveSource(tx, input, authority);
          return root === null ? null : { target: root.target, org_id: root.orgId };
        });
      });
    },
    async derive(input) {
      const { environment, grantId, actor, rule, target } = input;
      return withIdentityStore(connectionString, context, async store => {
        const chain = await store.drizzle(db => workSourceChain(db, grantId));
        if (chain.length !== 1) return null;
        const [binding] = await resolveChainAuthorities(
          ports,
          authorityBindings(chain),
          personalMode
        );
        if (binding === undefined) return null;
        return store.transaction(async tx => {
          await lockSubject(tx, binding.accountId);
          await assertAuthorityFence(tx, binding.accountId, binding.answer, {
            subjectLocked: true,
          });
          const g = grantRow;
          const [root] = await tx
            .select({
              accountId: g.accountId,
              purpose: g.purpose,
              orgId: g.orgId,
              clientId: g.clientId,
              audience: sources.audience,
              principal: sources.principal,
              ...effectiveSsoBinding(g),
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
                eq(g.purpose, rule.purpose),
                eq(sources.environment, environment),
                sql`${rule.targetScope} = any(${g.allowedScopes})`,
                eq(accounts.status, 'active'),
                sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${g.createdAt})`,
                sql`not exists (select 1 from ${revocations}
                  where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${g.accountId}
                    and ${revocations.revokedBefore} >= ${g.createdAt})`
              )
            )
            .for('update', { of: g });
          if (
            root === undefined ||
            !originalConnectionLive(binding.sessionSso, {
              connection: root.ssoConnectionId,
              organization: root.ssoOrganizationId,
            }) ||
            !authorityAdmits(root, binding, rule, false, grantId)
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
          insert into ${workflowGrants} (account_id, purpose, org_id, requesting_workload, client_id, allowed_scopes, source_bound, sso_connection_id, sso_organization_id)
          values (${root.accountId}, ${root.purpose}, ${root.orgId}, ${actor}, ${root.clientId}, array[${rule.targetScope}]::text[], true, ${root.ssoConnectionId}, ${root.ssoOrganizationId})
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
      const { environment, grantId, actor, rule, target, linkValidated } = input;
      const { validateLink, resolvePrincipal } = input;
      let resolvedSubject = input.resolvedSubject;
      return withIdentityStore(
        connectionString,
        context,
        async store => {
          const candidate = await store.drizzle(db =>
            workSourceExchangeCandidate(db, {
              environment,
              grantId,
              actor,
              target,
              rule: {
                purpose: rule.purpose,
                source: rule.source,
                subjectAudience: rule.subjectAudience,
                principal: rule.principal,
                targetScope: rule.targetScope,
              },
            })
          );
          if (candidate === null) return { outcome: 'invalid_grant' };
          const source = candidate.source;

          const checkAuthorities = async (
            telemetry?: PersonalGrantSsoTelemetry
          ): Promise<{
            authority: ChainEntry;
            ancestor: ChainEntry | undefined;
            admitted: boolean;
            parentAdmitted: boolean | undefined;
          } | null> => {
            const [authority, ancestor] = await resolveChainAuthorities(
              ports,
              candidate.chain,
              personalMode
            );
            if (authority === undefined) return null;
            if (
              source.parentGrantId !== null &&
              (ancestor === undefined || candidate.parent === null)
            )
              return null;
            let parentAdmitted: boolean | undefined;
            if (
              source.parentGrantId !== null &&
              candidate.parent !== null &&
              ancestor !== undefined
            ) {
              if (
                !originalConnectionLive(ancestor.sessionSso, {
                  connection: candidate.parent.ssoConnectionId,
                  organization: candidate.parent.ssoOrganizationId,
                })
              )
                return null;
              parentAdmitted = authorityAdmits(
                candidate.parent,
                ancestor,
                rule,
                false,
                source.parentGrantId,
                telemetry
              );
              if (!parentAdmitted) return null;
            }
            if (
              !originalConnectionLive(authority.sessionSso, {
                connection: source.ssoConnectionId,
                organization: source.ssoOrganizationId,
              })
            )
              return null;
            const admitted = authorityAdmits(source, authority, rule, true, grantId, telemetry);
            if (!admitted) return null;
            return { authority, ancestor, admitted, parentAdmitted };
          };

          // Personal-SSO telemetry records one decision per grant per exchange. A callback can
          // change policy, so a post-callback refresh replaces the preliminary decisions; the
          // events are flushed once, from whichever decision governed this exchange.
          const telemetryEvents: PersonalGrantSsoTelemetryEvent[] = [];
          const collectTelemetry: PersonalGrantSsoTelemetry = event => {
            telemetryEvents.push(event);
          };
          let telemetryFlushed = false;
          const flushTelemetry = () => {
            if (telemetryFlushed) return;
            telemetryFlushed = true;
            for (const event of telemetryEvents) console.warn(JSON.stringify(event));
          };

          let membership: OrgMembership | null = null;
          const checkMembership = async (): Promise<boolean> => {
            if (source.principal === 'webhook_bot') {
              if (source.orgId === null) return false;
              membership = await exchangedMembership(ports, source.orgId, rule, null);
            } else if (
              source.principal === 'security_actor' &&
              source.orgId !== null &&
              resolvedSubject !== null
            ) {
              membership = await exchangedMembership(ports, source.orgId, rule, resolvedSubject);
            } else {
              membership = null;
              return true;
            }
            return membershipAdmits(membership);
          };

          let checked: Awaited<ReturnType<typeof checkAuthorities>> = null;
          let pendingLink: {
            parentGrantId: string;
            root: string | null;
            orgId: string | null;
          } | null = null;
          let pendingResolve = false;
          try {
            checked = await checkAuthorities(collectTelemetry);
            if (checked === null) return { outcome: 'invalid_grant' };
            if (!(await checkMembership())) return { outcome: 'invalid_grant' };

            let validated = linkValidated;
            let callbackRan = false;
            if (source.parentGrantId !== null && !validated) {
              if (validateLink === undefined) {
                pendingLink = {
                  parentGrantId: source.parentGrantId,
                  root: source.root,
                  orgId: source.orgId,
                };
              } else {
                const link = WorkGrantLinkSchema.safeParse({
                  grant_id: source.parentGrantId,
                  root: source.root,
                  org: source.orgId,
                  target,
                  scope: rule.targetScope,
                });
                if (!link.success) return { outcome: 'invalid_grant' };
                const validation = await validateLink(link.data);
                callbackRan = true;
                if (validation === 'unavailable') return { outcome: 'unavailable' };
                if (validation !== 'valid') return { outcome: 'invalid_grant' };
                validated = true;
              }
            }

            if (
              pendingLink === null &&
              source.principal === 'security_actor' &&
              source.orgId !== null &&
              resolvedSubject === null
            ) {
              if (resolvePrincipal === undefined) {
                pendingResolve = true;
              } else {
                const request = SecurityPrincipalRequestSchema.parse({
                  org: source.orgId,
                  target: target.split(':', 2).join(':'),
                  grant_id: grantId,
                });
                const resolved = await resolvePrincipal(request);
                callbackRan = true;
                if (resolved.status === 'unavailable') return { outcome: 'unavailable' };
                if (resolved.status !== 'resolved') return { outcome: 'invalid_grant' };
                resolvedSubject = resolved.subject;
              }
            }

            // The horizontal authority and membership reads above run before the external
            // callbacks. A policy, connection or membership change during those callbacks must be
            // observed before a token is issued, so refresh them once when a callback ran.
            if (callbackRan) {
              telemetryEvents.length = 0;
              const refreshed = await checkAuthorities(collectTelemetry);
              if (refreshed === null) return { outcome: 'invalid_grant' };
              checked = refreshed;
              if (!(await checkMembership())) return { outcome: 'invalid_grant' };
            }
          } finally {
            flushTelemetry();
          }
          if (checked === null) return { outcome: 'invalid_grant' };
          const { authority, ancestor, admitted, parentAdmitted } = checked;

          return store.transaction<WorkSourceExchange>(async tx => {
            let effectiveFence:
              | { subject: string; authorityVersion: number | undefined }
              | undefined;
            if (pendingLink === null && !pendingResolve) {
              const { principal, orgId } = candidate.source;
              if (
                orgId !== null &&
                (principal === 'webhook_bot' || principal === 'security_actor')
              ) {
                const effectiveSubject =
                  principal === 'webhook_bot' ? webhookBot(orgId) : resolvedSubject;
                if (effectiveSubject !== null) {
                  effectiveFence = {
                    subject: effectiveSubject,
                    authorityVersion:
                      membership === null || membership.kind === 'unavailable'
                        ? undefined
                        : membership.authorityVersion,
                  };
                }
              }
            }
            const live = await lockExchangeSource(
              tx,
              input,
              authority,
              ancestor,
              candidate,
              admitted,
              parentAdmitted,
              effectiveFence
            );
            if (live === null) return { outcome: 'invalid_grant' };
            if (pendingLink !== null) {
              if (live.parentGrantId === null || live.root === null)
                throw new Error('Validated ancestor has no root target');
              return {
                outcome: 'validate_link',
                parent_grant_id: live.parentGrantId,
                root: live.root,
                org_id: live.orgId,
              };
            }
            if (pendingResolve) {
              if (live.orgId === null) return { outcome: 'invalid_grant' };
              return { outcome: 'resolve_principal', org_id: live.orgId };
            }

            let subject = live.authorizer;
            if (
              live.principal === 'webhook_bot' ||
              (live.principal === 'security_actor' && live.orgId !== null)
            ) {
              const orgId = live.orgId;
              if (orgId === null) return { outcome: 'invalid_grant' };
              const effectiveSubject =
                live.principal === 'webhook_bot' ? webhookBot(orgId) : resolvedSubject;
              if (effectiveSubject === null) return { outcome: 'resolve_principal', org_id: orgId };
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
        },
        { operationDeadlineMillis: SHARED_OPERATION_DEADLINE_MS }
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
                        inArray(g.purpose, BOT_RUNTIME_PURPOSES)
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
        (grant.purpose !== UTS_GIT_FORGE_PURPOSE ||
          grant.requestingWorkload !== UTS_GIT_FORGE_WORKLOAD ||
          scope !== GITHUB_USER_TOKEN_SCOPE ||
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
          attributes: { grantId: id, requestingWorkload: UTS_GIT_FORGE_WORKLOAD },
        });
      }
      return {
        outcome: 'revoked' as const,
        feed_entries: await liveFeedEntries(tx, 'workflow_grant', id),
      };
    })
  );
}
