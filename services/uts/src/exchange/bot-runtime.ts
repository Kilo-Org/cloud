import {
  AutomationRuntimeSourceSchema,
  automationWorkspaceId,
  readAutomationRuntimeSource,
  type AutomationRuntimeSource,
  BOT_LAUNCH_PURPOSES,
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BotRuntimePurposeSchema,
  BotRuntimeIssueSchema,
  BotRuntimeLinkSchema,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_WEB_CLIENT_ID,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UtsAccessTokenClaimsSchema,
  type BotRuntimeLink,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import { and, eq, gt, isNotNull, isNull, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import type { AccessTokenKeys } from '../account/bearer';
import {
  createIdentityStoreSession,
  type IdentityStore,
  identityStoreForSession,
  releaseIdentityStore,
  SHARED_OPERATION_DEADLINE_MS,
  type UtsDb,
  withIdentityStore,
  type WaitUntil,
} from '../db/client';
import {
  accounts,
  botRuntimeDelegations as leases,
  botRuntimeStops as stops,
  revocations,
  runtimeDelegationPepperGenerations as peppers,
  runtimeDelegationRevokedKeys as revokedKeys,
  workflowGrants,
  workSources,
} from '../db/schema';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import { StatementFeedEntriesSchema } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import {
  botLeaseGrant,
  workflowGrantBinding,
  workflowGrantBindings,
  type OrgBinding,
} from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import {
  automationRuntimePurpose,
  type AutomationAuthorities,
} from './automation-runtime-authority';
import {
  botRuntimeSource,
  liveBotRuntimeLease,
  lockBotRuntime,
  lockRuntimePepper,
} from './bot-runtime-authority';
import type { PepperProof } from './delegations';
import { verifyExchangeCaller, verifySubject } from './endpoint';
import { exchangeRetryAfter, type ExchangeWindows } from './limits';

const launchPurposes = Object.entries(BOT_LAUNCH_PURPOSES);
const Issued = z.object({
  outcome: z.literal('issued'),
  grant_id: z.uuid(),
  subject: z.string(),
  organization_id: z.uuid().nullable(),
  purpose: z.union([
    BotRuntimePurposeSchema,
    z.enum(['security-auto-analysis', 'code-review', 'webhook-trigger']),
  ]),
  token_id: z.uuid(),
  lifetime_seconds: z.number().int().positive(),
});
const Registered = z.object({
  status: z.enum(['registered', 'invalid_grant', 'pepper_unavailable']),
  issued: Issued.optional(),
});
const IssueResult = z.discriminatedUnion('outcome', [
  Issued,
  z.object({ outcome: z.literal('pepper_unavailable') }),
]);
const Revoked = z.object({ entries: StatementFeedEntriesSchema });

export type ValidateBotRuntimeLink = (
  link: BotRuntimeLink
) => Promise<'valid' | 'invalid' | 'unavailable'>;
export type RuntimeLink = BotRuntimeLink | AutomationRuntimeSource;

type Lease = { environment: UtsEnvironment; id: string };
type Register = Lease & {
  link: RuntimeLink;
  scope: string;
  issuedAt: Date;
  kid: string;
  deadline: Date;
  pepper: PepperProof;
  /** When present, issue the first access token and its audit event in this same transaction. */
  tokenIssuedAt?: Date;
};

export type BotRuntimeStore = {
  withStore?<Result>(work: (store: IdentityStore) => Promise<Result>): Promise<Result>;
  register(input: Register): Promise<z.infer<typeof Registered> | null>;
  read(input: Lease, store?: IdentityStore): Promise<RuntimeLink | null>;
  issue(
    input: Lease & { pepper: PepperProof; issuedAt: Date; link?: RuntimeLink },
    store?: IdentityStore
  ): Promise<z.infer<typeof IssueResult> | null>;
  revoke(input: Lease, store?: IdentityStore): Promise<z.infer<typeof Revoked> | null>;
};

type ReadBinding = (grantId: string) => Promise<OrgBinding | null>;
type ReadBindings = (grantIds: readonly string[]) => Promise<Map<string, OrgBinding>>;
type ReleaseStore = () => void;

export function botRuntimeDelegations(
  connection: string,
  context: WaitUntil,
  ports: AuthorityPorts
): BotRuntimeStore {
  const withStore = <Result>(work: (store: IdentityStore) => Promise<Result>) => {
    const session = createIdentityStoreSession(connection, context, {
      operationDeadlineMillis: SHARED_OPERATION_DEADLINE_MS,
    });
    return session.scope(() => work(identityStoreForSession(session)));
  };
  const usingStore = <Result>(
    store: IdentityStore | undefined,
    work: (store: IdentityStore) => Promise<Result>
  ) => (store === undefined ? withStore(work) : work(store));
  function transaction<T>(work: (tx: UtsDb) => Promise<T>, store?: IdentityStore) {
    return usingStore(store, shared => shared.transaction(work));
  }
  /** The grant owner's live membership and original WorkOS connection, read before the transaction names them. */
  async function authorityOf(readBinding: ReadBinding, release: ReleaseStore, grantId: string) {
    const binding = await readBinding(grantId);
    if (binding === null) return null;
    const connectionId = binding.ssoConnectionId ?? null;
    if (binding.orgId === null && connectionId === null) {
      return { authority: null, sessionSso: null };
    }
    // The binding read is done: release the held primary connection before the outbound reads.
    release();
    const [authority, sessionSso] = await Promise.all([
      resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId),
      connectionId === null
        ? Promise.resolve(null)
        : ssoAuthorityForConnection(ports.sso, connectionId),
    ]);
    return { authority, sessionSso };
  }
  /** The memberships and original WorkOS connection an automation source rests on, read before its transaction. */
  async function automationAuthorities(
    readBindings: ReadBindings,
    release: ReleaseStore,
    source: AutomationRuntimeSource
  ): Promise<AutomationAuthorities> {
    const org = source.organizationId;
    const rootId = 'rootGrantId' in source ? source.rootGrantId : null;
    const resolutions = new Map<string, Promise<OrgAuthorityAnswer | null>>();
    const resolve = (accountId: string, orgId: string | null) => {
      const key = `${accountId}\u0000${orgId ?? ''}`;
      let pending = resolutions.get(key);
      if (pending === undefined) {
        pending = resolveOrgAuthorityOrNull(ports, accountId, orgId);
        resolutions.set(key, pending);
      }
      return pending;
    };
    const principal = org === null ? Promise.resolve(null) : resolve(source.subject, org);
    // The principal lookup starts while the binding read runs. Mark it handled so an early
    // rejection does not surface as unhandled before the bindings phase settles.
    void principal.catch(() => undefined);
    const bindingsRead = readBindings(
      rootId === null ? [source.grantId] : [source.grantId, rootId]
    );
    const bindings = bindingsRead.then(resolved => {
      // Release the held lookup connection before any outbound authority call derived from it.
      release();
      return resolved;
    });
    const orgAuthority = bindings.then(bindings => {
      const owner = org === null ? undefined : bindings.get(source.grantId.toLowerCase());
      return owner === undefined || org === null ? null : resolve(owner.accountId, org);
    });
    const rootAuthority = bindings.then(bindings => {
      const root = rootId === null ? undefined : bindings.get(rootId.toLowerCase());
      return root === undefined ? null : resolve(root.accountId, root.orgId);
    });
    const readConnection = (grantId: string) =>
      bindings.then((resolved): Promise<OrgAuthority | null> => {
        const connectionId = resolved.get(grantId.toLowerCase())?.ssoConnectionId ?? null;
        return connectionId === null
          ? Promise.resolve(null)
          : ssoAuthorityForConnection(ports.sso, connectionId);
      });
    const [resolvedOrg, resolvedPrincipal, resolvedRoot, rootSso, sessionSso] = await Promise.all([
      orgAuthority,
      principal,
      rootAuthority,
      rootId === null ? null : readConnection(rootId),
      readConnection(source.grantId),
    ]);
    return {
      org: resolvedOrg,
      principal: resolvedPrincipal,
      root: resolvedRoot,
      rootSso,
      sessionSso,
    };
  }
  /** What a delegation lease rests on, read before its transaction opens. */
  async function leaseAuthority(
    readLease: () => Promise<{ grantId: string; automationSource: unknown } | null>,
    readBinding: ReadBinding,
    readBindings: ReadBindings,
    release: ReleaseStore
  ) {
    const lease = await readLease();
    if (lease === null) return null;
    const parsed =
      lease.automationSource === null
        ? null
        : AutomationRuntimeSourceSchema.safeParse(lease.automationSource);
    if (parsed?.success === true) {
      return {
        authorities: await automationAuthorities(readBindings, release, parsed.data),
        authority: null,
        sessionSso: null,
      };
    }
    const resolved = await authorityOf(readBinding, release, lease.grantId);
    return {
      authorities: null,
      authority: resolved?.authority ?? null,
      sessionSso: resolved?.sessionSso ?? null,
    };
  }
  /** What an already-read delegation lease rests on, without re-reading the lease row. */
  async function leaseAuthorityOf(
    readBinding: ReadBinding,
    readBindings: ReadBindings,
    release: ReleaseStore,
    link: RuntimeLink
  ) {
    if ('scope' in link) {
      return {
        authorities: await automationAuthorities(readBindings, release, link),
        authority: null,
        sessionSso: null,
      };
    }
    const resolved = await authorityOf(readBinding, release, link.grantId);
    return {
      authorities: null,
      authority: resolved?.authority ?? null,
      sessionSso: resolved?.sessionSso ?? null,
    };
  }
  return {
    withStore,
    register: async ({
      environment,
      id,
      link,
      scope,
      issuedAt,
      kid,
      deadline,
      pepper,
      tokenIssuedAt,
    }) => {
      const lifetime =
        tokenIssuedAt === undefined
          ? null
          : Math.min(
              UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
              Math.floor((deadline.getTime() - tokenIssuedAt.getTime()) / 1000)
            );
      if (lifetime !== null && lifetime < 1) return { status: 'invalid_grant' };
      const run = <Result>(work: (store: IdentityStore) => Promise<Result>) =>
        withIdentityStore(connection, context, work, {
          operationDeadlineMillis: SHARED_OPERATION_DEADLINE_MS,
        });
      const readBinding: ReadBinding = grantId =>
        run(store => store.drizzle(db => workflowGrantBinding(db, grantId)));
      const readBindings: ReadBindings = grantIds =>
        run(store => store.drizzle(db => workflowGrantBindings(db, grantIds)));
      const release: ReleaseStore = () => undefined;
      const authorities =
        'scope' in link ? await automationAuthorities(readBindings, release, link) : null;
      const botAuthorities =
        authorities === null ? await authorityOf(readBinding, release, link.grantId) : null;
      const authority = botAuthorities?.authority ?? null;
      const sessionSso = botAuthorities?.sessionSso ?? null;
      return run(store =>
        store.transaction(async tx => {
          await lockBotRuntime(tx, environment, id);
          if ((await lockRuntimePepper(tx, environment)) !== pepper.generation) {
            return { status: 'pepper_unavailable' };
          }
          const source = 'scope' in link ? link : null;
          const normalizedId = id.toLowerCase();
          if (
            normalizedId === link.grantId.toLowerCase() ||
            (source && 'rootGrantId' in source && normalizedId === source.rootGrantId.toLowerCase())
          ) {
            return { status: 'invalid_grant' };
          }
          // A lease publishes its revocation as `workflow_grant` under its own id, and that entry
          // is written once per id. An id any earlier entry names can therefore never register
          // again: its own later revocation would leave no feed entry behind.
          const {
            rows: [valid],
          } = await tx.execute<{ active: boolean }>(sql`
          select ${deadline}::timestamptz > clock_timestamp()
            and not exists (select 1 from ${revokedKeys} where ${revokedKeys.kid} = ${kid})
            and not exists (select 1 from ${revocations}
              where ${revocations.kind} = 'workflow_grant' and ${revocations.subjectId} = ${normalizedId})
            and not exists (select 1 from ${stops} where ${stops.id} = ${id}
              and ${stops.environment} = ${environment} and ${stops.expiresAt} > clock_timestamp()) as active
        `);
          if (!valid?.active || (await subjectRevoked(tx, link.subject, issuedAt.toISOString()))) {
            return { status: 'invalid_grant' };
          }
          let botSource: Awaited<ReturnType<typeof botRuntimeSource>> = null;
          let automationPurpose: Awaited<ReturnType<typeof automationRuntimePurpose>> = null;
          if (source !== null) {
            automationPurpose =
              authorities === null
                ? null
                : await automationRuntimePurpose(tx, environment, source, authorities);
            if (automationPurpose === null) return { status: 'invalid_grant' };
          } else {
            botSource = await botRuntimeSource(
              tx,
              environment,
              link.grantId,
              scope,
              authority,
              sessionSso
            );
            if (
              botSource === null ||
              botSource.subject !== link.subject ||
              botSource.target !== link.target ||
              botSource.organizationId !== (link.organizationId?.toLowerCase() ?? null)
            )
              return { status: 'invalid_grant' };
          }
          const launchScope = source?.scope ?? scope;
          const {
            rows: [inserted],
          } = await tx.execute<{ id: string }>(sql`
          insert into ${leases} (id, environment, work_grant_id, launch_scope, launch_kid, launch_issued_at,
            deadline, pepper_generation, pepper_tag, automation_source)
          values (${id}, ${environment}, ${link.grantId}, ${launchScope}, ${kid}, ${issuedAt.toISOString()},
            ${deadline.toISOString()}, ${pepper.generation}, ${Buffer.from(pepper.tag)},
            ${source === null ? null : JSON.stringify(source)}::jsonb)
          on conflict (id) do nothing
          returning id
        `);
          if (inserted === undefined) {
            const [existing] = await tx
              .select({ id: leases.id, launchIssuedAt: leases.launchIssuedAt })
              .from(leases)
              .where(
                and(
                  eq(leases.id, id),
                  eq(leases.environment, environment),
                  eq(leases.workGrantId, link.grantId),
                  eq(leases.launchScope, launchScope),
                  eq(leases.deadline, deadline.toISOString()),
                  gt(leases.deadline, sql`clock_timestamp()`),
                  eq(leases.pepperGeneration, pepper.generation),
                  eq(leases.pepperTag, Buffer.from(pepper.tag)),
                  isNull(leases.revokedAt),
                  notExists(
                    tx.select().from(revokedKeys).where(eq(revokedKeys.kid, leases.launchKid))
                  ),
                  source === null
                    ? isNull(leases.automationSource)
                    : sql`${leases.automationSource} = ${JSON.stringify(source)}::jsonb`
                )
              )
              .for('update');
            if (existing === undefined) return { status: 'invalid_grant' };
            if (await subjectRevoked(tx, link.subject, existing.launchIssuedAt))
              return { status: 'invalid_grant' };
          } else if (
            await freshLeaseRevoked(
              tx,
              link.subject,
              issuedAt.toISOString(),
              kid,
              deadline.toISOString()
            )
          ) {
            return { status: 'invalid_grant' };
          }
          if (tokenIssuedAt === undefined || lifetime === null) return { status: 'registered' };
          const tokenId = crypto.randomUUID();
          let live: {
            grantId: string;
            subject: string;
            organizationId: string | null;
            purpose: string;
          };
          if (source === null) {
            if (botSource === null) return { status: 'invalid_grant' };
            live = {
              grantId: link.grantId,
              subject: botSource.subject,
              organizationId: botSource.organizationId,
              purpose: botSource.purpose,
            };
          } else {
            if (automationPurpose === null) return { status: 'invalid_grant' };
            live = {
              grantId: source.grantId,
              subject: source.subject,
              organizationId: source.organizationId,
              purpose: automationPurpose,
            };
          }
          await writeAuditEvent(tx, {
            environment,
            type: 'ai.kilo.uts.workflow_token.issued',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId: live.subject,
            attributes: {
              grantId: live.grantId,
              delegationId: id,
              purpose: live.purpose,
              requestingWorkload: UTS_RUNTIME_DELEGATION_ACTOR,
              org: live.organizationId,
              scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
              tokenRefs: [tokenId],
            },
          });
          return {
            status: 'registered',
            issued: Issued.parse({
              outcome: 'issued',
              grant_id: live.grantId,
              subject: live.subject,
              organization_id: live.organizationId,
              purpose: live.purpose,
              lifetime_seconds: lifetime,
              token_id: tokenId,
            }),
          };
        })
      );
    },
    read: ({ environment, id }, sharedStore) =>
      usingStore(sharedStore, async store =>
        store.drizzle(async db => {
          const sourceRow = alias(workSources, 'source_row');
          const parentGrant = alias(workflowGrants, 'parent_grant');
          const principalAccount = alias(accounts, 'principal_account');
          const [row] = await db
            .select({
              automationSource: leases.automationSource,
              grantId: leases.workGrantId,
              subject: workflowGrants.accountId,
              organizationId: workflowGrants.orgId,
              purpose: workflowGrants.purpose,
              target: sql<
                string | null
              >`CASE WHEN ${sourceRow.kind} = 'installation' THEN ${sourceRow.target} ELSE NULL END`,
            })
            .from(leases)
            .innerJoin(
              peppers,
              and(
                eq(peppers.environment, leases.environment),
                eq(peppers.generation, leases.pepperGeneration)
              )
            )
            .innerJoin(workflowGrants, eq(workflowGrants.id, leases.workGrantId))
            .innerJoin(accounts, eq(accounts.id, workflowGrants.accountId))
            .innerJoin(
              principalAccount,
              eq(
                principalAccount.id,
                sql`coalesce(${leases.automationSource}->>'subject', ${workflowGrants.accountId})`
              )
            )
            .innerJoin(sourceRow, eq(sourceRow.grantId, leases.workGrantId))
            .leftJoin(parentGrant, eq(parentGrant.id, sourceRow.parentGrantId))
            .where(
              and(
                eq(leases.id, id),
                eq(leases.environment, environment),
                isNull(leases.revokedAt),
                gt(leases.deadline, sql`clock_timestamp()`),
                eq(workflowGrants.status, 'active'),
                eq(sourceRow.environment, environment),
                eq(accounts.status, 'active'),
                eq(principalAccount.status, 'active'),
                or(
                  isNull(accounts.revokedBefore),
                  sql`${accounts.revokedBefore} < ${workflowGrants.createdAt}`
                ),
                or(
                  isNull(principalAccount.revokedBefore),
                  sql`${principalAccount.revokedBefore} < least(${leases.launchIssuedAt}, ${workflowGrants.createdAt})`
                ),
                or(isNull(sourceRow.parentGrantId), eq(parentGrant.status, 'active')),
                notExists(
                  db.select().from(revokedKeys).where(eq(revokedKeys.kid, leases.launchKid))
                ),
                notExists(
                  db
                    .select()
                    .from(revocations)
                    .where(
                      and(
                        eq(revocations.kind, 'subject'),
                        eq(revocations.subjectId, accounts.id),
                        sql`${revocations.revokedBefore} >= ${workflowGrants.createdAt}`
                      )
                    )
                ),
                notExists(
                  db
                    .select()
                    .from(revocations)
                    .where(
                      and(
                        eq(revocations.kind, 'subject'),
                        eq(revocations.subjectId, principalAccount.id),
                        sql`${revocations.revokedBefore} >= least(${leases.launchIssuedAt}, ${workflowGrants.createdAt})`
                      )
                    )
                )
              )
            );
          if (row === undefined) return null;
          if (row.automationSource !== null) {
            const source = AutomationRuntimeSourceSchema.safeParse(row.automationSource);
            return source.success ? source.data : null;
          }
          const link = BotRuntimeLinkSchema.safeParse({
            grantId: row.grantId,
            subject: row.subject,
            purpose: row.purpose,
            target: row.target,
            organizationId: row.organizationId,
          });
          return link.success ? link.data : null;
        })
      ),
    issue: async ({ environment, id, pepper, issuedAt, link }, sharedStore) => {
      const readVia = <Result>(work: (store: IdentityStore) => Promise<Result>) =>
        sharedStore === undefined
          ? withIdentityStore(connection, context, work, {
              operationDeadlineMillis: SHARED_OPERATION_DEADLINE_MS,
            })
          : work(sharedStore);
      const readBinding: ReadBinding = grantId =>
        readVia(store => store.drizzle(db => workflowGrantBinding(db, grantId)));
      const readBindings: ReadBindings = grantIds =>
        readVia(store => store.drizzle(db => workflowGrantBindings(db, grantIds)));
      const release: ReleaseStore = () => {
        if (sharedStore !== undefined) releaseIdentityStore(sharedStore);
      };
      const lease =
        link === undefined
          ? await leaseAuthority(
              () => readVia(store => store.drizzle(db => botLeaseGrant(db, environment, id))),
              readBinding,
              readBindings,
              release
            )
          : await leaseAuthorityOf(readBinding, readBindings, release, link);
      if (lease === null) return null;
      return readVia(store =>
        store.transaction(async tx => {
          const live =
            lease.authorities !== null
              ? await liveAutomationLease(tx, environment, id, lease.authorities)
              : await liveBotRuntimeLease(tx, environment, id, lease.authority, lease.sessionSso);
          if (live === null) return null;
          const lifetime = Math.min(
            UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
            Math.floor((Date.parse(live.deadline) - issuedAt.getTime()) / 1000)
          );
          if (lifetime < 1) return null;
          if (live.pepperGeneration !== pepper.generation) return { outcome: 'pepper_unavailable' };
          const [match] = await tx
            .select({ id: leases.id })
            .from(leases)
            .where(and(eq(leases.id, id), eq(leases.pepperTag, Buffer.from(pepper.tag))));
          if (match === undefined) return null;
          const tokenId = crypto.randomUUID();
          await writeAuditEvent(tx, {
            environment,
            type: 'ai.kilo.uts.workflow_token.issued',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId: live.subject,
            attributes: {
              grantId: live.grantId,
              delegationId: id,
              purpose: live.purpose,
              requestingWorkload: UTS_RUNTIME_DELEGATION_ACTOR,
              org: live.organizationId,
              scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
              tokenRefs: [tokenId],
            },
          });
          return Issued.parse({
            outcome: 'issued',
            grant_id: live.grantId,
            subject: live.subject,
            organization_id: live.organizationId,
            purpose: live.purpose,
            lifetime_seconds: lifetime,
            token_id: tokenId,
          });
        })
      );
    },
    revoke: ({ environment, id }, store) =>
      transaction(async tx => {
        await lockBotRuntime(tx, environment, id);
        const identity = and(eq(leases.id, id), eq(leases.environment, environment));
        const [revoked] = await tx
          .update(leases)
          .set({ revokedAt: sql`now()` })
          .where(and(identity, isNull(leases.revokedAt)))
          .returning({ id: leases.id });
        if (revoked === undefined) {
          const [existing] = await tx.select({ id: leases.id }).from(leases).where(identity);
          if (existing === undefined) {
            // Revoke arrived before any lease row existed. Leave an
            // environment-scoped stop marker that register checks under the
            // same advisory lock, so a register racing ahead of this revoke
            // cannot bypass it. The 20-minute expiry matches the revocation
            // feed window and bounds delegation id reuse; maintenance deletes
            // expired markers once they no longer block registration.
            await tx
              .insert(stops)
              .values({ environment, id, expiresAt: sql`now() + interval '20 minutes'` })
              .onConflictDoNothing({ target: [stops.environment, stops.id] });
            return { entries: [] };
          }
        }
        const entries = await tx
          .select({
            kind: revocations.kind,
            id: revocations.subjectId,
            revoked_before: sql`null`,
            revoked_at: sql`floor(extract(epoch from ${revocations.revokedAt}) * 1000)`.mapWith(
              Number
            ),
            expires_at: sql`floor(extract(epoch from ${revocations.feedExpiresAt}) * 1000)`.mapWith(
              Number
            ),
          })
          .from(revocations)
          .where(
            and(
              eq(revocations.kind, 'workflow_grant'),
              eq(revocations.subjectId, revoked?.id ?? id.toLowerCase()),
              gt(revocations.feedExpiresAt, sql`now()`)
            )
          );
        return Revoked.parse({ entries });
      }, store),
  };
}

function subjectRevokedSql(subject: string, issuedAt: string): SQL {
  return sql`(exists (select 1 from ${accounts} where ${accounts.id} = ${subject}
    and ${accounts.revokedBefore} >= ${issuedAt}::timestamptz)
    or exists (select 1 from ${revocations} where ${revocations.kind} = 'subject'
      and ${revocations.subjectId} = ${subject}
      and ${revocations.revokedBefore} >= ${issuedAt}::timestamptz))`;
}

async function subjectRevoked(tx: UtsDb, subject: string, issuedAt: string) {
  const {
    rows: [row],
  } = await tx.execute<{ revoked: boolean }>(sql`
    select ${subjectRevokedSql(subject, issuedAt)} as revoked
  `);
  return row.revoked;
}

/**
 * A fresh insert cannot rely on the pre-insert probes: signing-key revocations do not take the
 * shared subject lock and a revocation can commit after the probes but before this transaction
 * commits. Re-check in a fresh statement after the write, including the lease deadline.
 */
async function freshLeaseRevoked(
  tx: UtsDb,
  subject: string,
  issuedAt: string,
  kid: string,
  deadline: string
) {
  const {
    rows: [row],
  } = await tx.execute<{ revoked: boolean }>(sql`
    select (${deadline}::timestamptz <= clock_timestamp()
      or exists (select 1 from ${revokedKeys} where ${revokedKeys.kid} = ${kid})
      or ${subjectRevokedSql(subject, issuedAt)}) as revoked
  `);
  return row?.revoked === true;
}

async function liveAutomationLease(
  tx: UtsDb,
  environment: UtsEnvironment,
  id: string,
  authorities: AutomationAuthorities
) {
  const pepperGeneration = await lockRuntimePepper(tx, environment);
  if (pepperGeneration === null) return null;
  const [lease] = await tx
    .select({
      source: leases.automationSource,
      issuedAt: leases.launchIssuedAt,
      deadline: leases.deadline,
    })
    .from(leases)
    .where(
      and(
        eq(leases.id, id),
        eq(leases.environment, environment),
        eq(leases.pepperGeneration, pepperGeneration),
        isNull(leases.revokedAt),
        gt(leases.deadline, sql`clock_timestamp()`),
        isNotNull(leases.automationSource),
        notExists(tx.select().from(revokedKeys).where(eq(revokedKeys.kid, leases.launchKid)))
      )
    )
    .for('share');
  if (lease === undefined) return null;
  const source = AutomationRuntimeSourceSchema.parse(lease.source);
  if (await subjectRevoked(tx, source.subject, lease.issuedAt)) return null;
  const purpose = await automationRuntimePurpose(tx, environment, source, authorities);
  return purpose === null
    ? null
    : {
        source,
        grantId: source.grantId,
        subject: source.subject,
        organizationId: source.organizationId,
        purpose,
        pepperGeneration,
        deadline: lease.deadline,
      };
}

export type BotRuntime = {
  config: UtsConfig;
  store: BotRuntimeStore;
  validateLink: ValidateBotRuntimeLink;
  validateAutomation?: (
    link: AutomationRuntimeSource,
    sessionId: string,
    phase: 'lease' | 'renew'
  ) => Promise<'valid' | 'invalid' | 'unavailable'>;
  publish: FeedPublish;
  sign: SignerAccess;
};

const invalidGrant = () => oauthError('invalid_grant', 400);

export type BotRuntimeRenewal =
  | { status: 'invalid_grant' }
  | { status: 'unavailable' }
  | { status: 'issued'; now: number; link: RuntimeLink; row: z.infer<typeof Issued> };

async function issuedTokenResponse(
  runtime: BotRuntime,
  id: string,
  now: number,
  clock: () => number,
  first: boolean,
  link: RuntimeLink,
  row: z.infer<typeof Issued>
) {
  if (
    row.grant_id !== link.grantId ||
    row.subject !== link.subject ||
    row.organization_id !== link.organizationId
  )
    return invalidGrant();
  const claims = UtsAccessTokenClaimsSchema.parse({
    iss: runtime.config.endpoints.issuer,
    aud: KILO_GATEWAY_AUDIENCE,
    sub: row.subject,
    client_id: KILO_WEB_CLIENT_ID,
    iat: now,
    exp: now + row.lifetime_seconds,
    jti: row.token_id,
    scope: KILO_GATEWAY_INFERENCE_SCOPE,
    sid: id,
    act: { sub: UTS_RUNTIME_DELEGATION_ACTOR },
    req: UTS_RUNTIME_DELEGATION_ACTOR,
    workflow_grant: true,
    workflow_root: 'rootGrantId' in link ? link.rootGrantId : row.grant_id,
    ...('scope' in link ? { automation_runtime: true } : {}),
    ...('rootGrantId' in link ? { workflow_source: row.grant_id } : {}),
    ...('scope' in link && link.scope === 'cloud-agent-next:webhook.org-bot.execute'
      ? { bot_user: true }
      : {}),
    ...('purpose' in link
      ? { bot_purpose: link.purpose, bot_provider: BOT_RUNTIME_PROVIDER_BY_PURPOSE[link.purpose] }
      : {}),
    target: `workspace_${id}`,
    ...(row.organization_id === null ? {} : { org: row.organization_id }),
    env: runtime.config.environment,
  });
  const signed = await runtime.sign(id, [claims]);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') return oauthError('server_error', 500);
  const expiresIn = Math.floor((claims.exp * 1000 - clock()) / 1000);
  if (expiresIn <= 0) return temporarilyUnavailable();
  const response = TokenExchangeResponseSchema.parse({
    access_token: signed.tokens[0],
    issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
    token_type: 'Bearer',
    expires_in: expiresIn,
    scope: KILO_GATEWAY_INFERENCE_SCOPE,
    ...(first ? { delegation_id: id } : {}),
  });
  return jsonResponse(response, 200, { Pragma: 'no-cache' });
}

export async function readBotRuntimeRenewalLink(
  runtime: BotRuntime,
  id: string,
  store?: IdentityStore
): Promise<RuntimeLink | null> {
  return runtime.store.read({ environment: runtime.config.environment, id }, store);
}

/** Validates before issuing; without a caller-held store, issues in a fresh store scope. */
export async function issueBotRuntimeRenewal(
  runtime: BotRuntime,
  id: string,
  pepper: PepperProof,
  clock: () => number,
  link: RuntimeLink | null,
  store?: IdentityStore
): Promise<BotRuntimeRenewal> {
  if (link === null) return { status: 'invalid_grant' };
  const current =
    'scope' in link
      ? await runtime.validateAutomation?.(link, `workspace_${id}`, 'renew')
      : await runtime.validateLink(link);
  if (current === 'unavailable') return { status: 'unavailable' };
  if (current !== 'valid') return { status: 'invalid_grant' };
  const now = Math.floor(clock() / 1000);
  const row = await runtime.store.issue(
    {
      environment: runtime.config.environment,
      id,
      pepper,
      issuedAt: new Date(now * 1000),
      link,
    },
    store
  );
  if (row === null) return { status: 'invalid_grant' };
  if (row.outcome === 'pepper_unavailable') return { status: 'unavailable' };
  return { status: 'issued', now, link, row };
}

export async function botRuntimeRenewalResponse(
  runtime: BotRuntime,
  id: string,
  clock: () => number,
  renewal: BotRuntimeRenewal
) {
  if (renewal.status === 'invalid_grant') return invalidGrant();
  if (renewal.status === 'unavailable') return temporarilyUnavailable();
  return issuedTokenResponse(runtime, id, renewal.now, clock, false, renewal.link, renewal.row);
}

export async function issueBotRuntime(
  request: Request,
  runtime: BotRuntime,
  deps: {
    callers: ServiceTokenVerifier;
    keys: AccessTokenKeys;
    pepper: (id: string) => Promise<PepperProof | null>;
    windows: ExchangeWindows;
    now: () => number;
  }
): Promise<Response> {
  if (request.method !== 'POST')
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  const caller = await verifyExchangeCaller(deps, request, {
    scope: UTS_BOT_RUNTIME_ISSUE_SCOPE,
    workload: UTS_RUNTIME_DELEGATION_ACTOR,
  });
  if (caller instanceof Response) return caller;
  try {
    const nowMs = deps.now();
    const now = Math.floor(nowMs / 1000);
    const callerWait = exchangeRetryAfter(deps.windows, 'caller', caller.workload, nowMs);
    if (callerWait !== null)
      return jsonResponse({ error: 'slow_down', limit: 'caller' }, 429, {
        'Retry-After': String(callerWait),
      });
    const input = BotRuntimeIssueSchema.safeParse(await readBoundedJson(request, 8192));
    if (!input.success || input.data.session_deadline <= now)
      return oauthError('invalid_request', 400);
    const { launch_token, session_id, session_deadline, request_id } = input.data;
    const verified = await verifySubject(
      launch_token,
      runtime.config,
      deps.keys,
      'cloud-agent-next',
      now,
      'work_launch'
    );
    if (verified.status === 'unavailable') return temporarilyUnavailable();
    if (verified.status !== 'ok') return invalidGrant();
    const { claims, kid } = verified.subject;
    if (claims.exp <= now) return invalidGrant();
    const subjectWait = exchangeRetryAfter(deps.windows, 'subject', claims.sid, nowMs);
    if (subjectWait !== null)
      return jsonResponse({ error: 'slow_down', limit: 'subject' }, 429, {
        'Retry-After': String(subjectWait),
      });
    const automation = readAutomationRuntimeSource(claims, request_id);
    let link: RuntimeLink;
    let current: 'valid' | 'invalid' | 'unavailable' | undefined;
    const maximumDeadline =
      claims.iat + runtimeAuthorizationMaximumLifetimeMs('cloud-agent-next') / 1000;
    if (automation !== null) {
      if (
        !runtime.validateAutomation ||
        automation.source.scope === 'cloud-agent-next:review-session.resume' ||
        session_id !== (await automationWorkspaceId(automation.source)) ||
        session_deadline > maximumDeadline
      )
        return invalidGrant();
      link = automation.source;
      current = await runtime.validateAutomation(link, session_id, 'lease');
    } else {
      if (
        request_id !== undefined ||
        claims.client_id !== KILO_WEB_CLIENT_ID ||
        claims.workflow_grant !== true ||
        claims.workflow_root !== undefined ||
        claims.workflow_source !== undefined ||
        claims.act?.sub !== 'web' ||
        claims.act.act !== undefined ||
        claims.req !== 'web' ||
        session_id !== `workspace_${claims.jti}` ||
        session_deadline !== maximumDeadline
      )
        return invalidGrant();
      const purpose = launchPurposes.find(([scope]) => scope === claims.scope)?.[1];
      const installation = BotRuntimeLinkSchema.safeParse({
        grantId: claims.sid,
        subject: claims.sub,
        purpose,
        target: claims.target,
        organizationId: claims.org ?? null,
      });
      if (!installation.success) return invalidGrant();
      link = installation.data;
      current = await runtime.validateLink(link);
    }
    if (current === 'unavailable') return temporarilyUnavailable();
    if (current !== 'valid') return invalidGrant();
    const id = session_id.slice('workspace_'.length);
    const pepper = await deps.pepper(id);
    if (pepper === null) return temporarilyUnavailable();
    const tokenNow = Math.floor(deps.now() / 1000);
    const registered = await runtime.store.register({
      environment: runtime.config.environment,
      id,
      link,
      scope: claims.scope,
      issuedAt: new Date(claims.iat * 1000),
      kid,
      deadline: new Date(session_deadline * 1000),
      pepper,
      tokenIssuedAt: new Date(tokenNow * 1000),
    });
    if (registered === null || registered.status === 'pepper_unavailable')
      return temporarilyUnavailable();
    if (registered.status !== 'registered' || registered.issued === undefined)
      return invalidGrant();
    return issuedTokenResponse(runtime, id, tokenNow, deps.now, true, link, registered.issued);
  } catch (error) {
    return failureResponse(error, 'bot_runtime_issue');
  }
}
