import {
  isRuntimeDelegationScopePair,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_MAX_SECONDS,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  createIdentityStoreSession,
  type IdentityStore,
  identityStoreForSession,
  releaseIdentityStore,
  SHARED_OPERATION_DEADLINE_MS,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import {
  deviceSessions,
  refreshGrants,
  revocations,
  runtimeDelegationPepperGenerations as peppers,
  runtimeDelegations as leases,
} from '../db/schema';
import { resolvePersonalDomainSsoMode } from '../grants/personal-domain-sso-mode';
import { resolvePersonalGrantSso, type PersonalDomainSsoMode } from '../grants/personal-sso';
import type { DelegatedExchangeInput, DelegatedExchangeResult } from '../grants/store';
import { grantFeedExpiry, type FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import { grantBinding, runtimeDelegationBinding, type OrgBinding } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import type { UtsSecrets } from '../secrets';
import { lockSubjectShared } from '../subjects/authority-locks';
import {
  authorityAnswerVersion,
  authorityFenceSql,
  orgAuthorityUnavailable,
} from '../subjects/selected-sso';
import { exchangeDelegated } from '../token/delegated-store';

import {
  activeGrant,
  grantAuthority,
  grantIdentity,
  leaseAuthority,
  selectedOrgCurrent,
} from './personal-runtime-authority';

const RenewedSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    token_id: z.uuid(),
    account_id: z.string(),
    client_id: z.string(),
    grant_id: z.uuid(),
    org_id: z.uuid().nullable(),
    lifetime_seconds: z.number().int().positive(),
  }),
  z.object({ outcome: z.literal('pepper_unavailable') }),
]);

export type PepperProof = { generation: number; tag: Uint8Array };
const PepperSchema = /^([1-9][0-9]{0,9}):([^\s]{32,})$/;

type Delegation = { environment: UtsEnvironment; actor: string; id: string };

/**
 * Locks the environment's pepper row FOR SHARE and evaluates the subject authority fence in the
 * same statement, strictly after the shared subject lock and before any lease or grant read.
 */
async function lockRuntimePepperFenced(
  tx: UtsDb,
  environment: UtsEnvironment,
  subject: string,
  authority: OrgAuthorityAnswer | null
): Promise<number | null> {
  const { rows } = await tx.execute<{ generation: number; fenced: boolean }>(sql`
    select ${peppers.generation} as generation,
      ${authorityFenceSql(subject, authorityAnswerVersion(authority))} as fenced
    from ${peppers}
    where ${peppers.environment} = ${environment}
    for share
  `);
  const row = rows[0];
  if (row?.fenced === true) orgAuthorityUnavailable();
  return row?.generation ?? null;
}
export type RuntimeDelegations = {
  withStore?<Result>(work: (store: IdentityStore) => Promise<Result>): Promise<Result>;
  create(
    input: DelegatedExchangeInput & {
      id: string;
      deadline: Date;
      pepper: PepperProof;
      /** The `exp` the first token will carry; refused if past the stored deadline. */
      tokenExpiresAt: Date;
    }
  ): Promise<DelegatedExchangeResult | { outcome: 'pepper_unavailable' }>;
  renew(
    input: Delegation & { pepper: PepperProof; issuedAt: Date; maxLifetimeSeconds: number },
    store?: IdentityStore
  ): Promise<z.infer<typeof RenewedSchema> | null>;
  /**
   * Deletes the lease and returns its live `runtime_lease` feed entry, which a retried revoke
   * returns again so the caller republishes it.
   */
  revoke(input: Delegation, store?: IdentityStore): Promise<FeedEntry[]>;
  /**
   * Deletes a just-created lease that the exchange never returned to its caller. Unlike `revoke`
   * it writes no revocation entry and publishes nothing: no `delegation_id` escaped, so there is
   * nothing to revoke, and a retry creates a fresh id.
   */
  discard(input: Delegation, store?: IdentityStore): Promise<void>;
};

export function runtimeDelegations(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  options: { personalDomainSsoMode?: PersonalDomainSsoMode } = {}
): RuntimeDelegations {
  const personalMode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);
  const prefetchedAuthority = async (binding: OrgBinding | null, orgId: string | null) => {
    // The subject token (or stored lease) selects the organization. The parent grant still
    // determines whether to check personal domain SSO and its original WorkOS connection.
    const [personal, authority, sessionSso] = await Promise.all([
      resolvePersonalGrantSso(ports, binding, personalMode),
      binding === null
        ? Promise.resolve(null)
        : resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId ?? orgId, {
            requireSsoAuthority: binding.orgId !== null && binding.requireSsoAuthority === true,
          }),
      binding === null || binding.orgId === null || binding.ssoConnectionId == null
        ? Promise.resolve(null)
        : ssoAuthorityForConnection(ports.sso, binding.ssoConnectionId),
    ]);
    return { personal, authority, sessionSso };
  };

  const withStore = <Result>(work: (store: IdentityStore) => Promise<Result>) => {
    const session = createIdentityStoreSession(connectionString, context, {
      operationDeadlineMillis: SHARED_OPERATION_DEADLINE_MS,
    });
    return session.scope(() => work(identityStoreForSession(session)));
  };
  const usingStore = <Result>(
    store: IdentityStore | undefined,
    work: (store: IdentityStore) => Promise<Result>
  ) => (store === undefined ? withStore(work) : work(store));

  return {
    withStore,
    create: async input => {
      const binding = await withIdentityStore(connectionString, context, store =>
        store.drizzle(db => grantBinding(db, input.grantId))
      );
      const { personal, authority, sessionSso } = await prefetchedAuthority(binding, input.orgId);
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          if (
            input.actor !== UTS_RUNTIME_DELEGATION_ACTOR ||
            !isRuntimeDelegationScopePair({
              subjectScope: input.subjectScope,
              targetScope: input.scope,
            })
          )
            return { outcome: 'invalid_scope' };
          // Subject lock before the pepper and grant rows: the same hierarchy membership
          // removal takes (exclusive subject, then grant rows), so creation serializes
          // against a removal instead of deadlocking or minting through one.
          await lockSubjectShared(tx, input.accountId);
          if (
            (await lockRuntimePepperFenced(tx, input.environment, input.accountId, authority)) !==
            input.pepper.generation
          ) {
            return { outcome: 'pepper_unavailable' };
          }
          const [current] = await tx
            .select({
              deadline: sql<string>`least(${input.deadline.toISOString()}::timestamptz, now() + make_interval(secs => ${UTS_RUNTIME_DELEGATION_MAX_SECONDS}::integer), ${refreshGrants.expiresAt})::text`,
            })
            .from(refreshGrants)
            .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
            .where(and(grantIdentity(input), activeGrant()));
          const subjectIssuedAt = input.subjectIssuedAt.toISOString();
          if (
            current === undefined ||
            Date.parse(current.deadline) < input.tokenExpiresAt.getTime()
          ) {
            return { outcome: 'invalid_grant' };
          }
          const issuance = await exchangeDelegated(tx, input, authority, sessionSso, personal, {
            subjectLocked: true,
            authorityFenceChecked: true,
            isRevoked: async (revocationTx, revoked) =>
              !(await leaseAuthority(
                revocationTx,
                revoked.accountId,
                revoked.subjectIssuedAt.toISOString(),
                revoked.subjectKid,
                input.tokenExpiresAt.toISOString()
              )),
          });
          if (issuance.outcome !== 'issued') return issuance;
          await tx.insert(leases).values({
            id: input.id,
            actor: input.actor,
            environment: input.environment,
            accountId: input.accountId,
            grantId: input.grantId,
            clientId: input.clientId,
            orgId: input.orgId,
            subjectScope: input.subjectScope,
            subjectIssuedAt,
            subjectTokenId: input.subjectTokenId,
            subjectKid: input.subjectKid,
            scope: input.scope,
            deadline: current.deadline,
            pepperGeneration: input.pepper.generation,
            pepperTag: Buffer.from(input.pepper.tag),
          });
          return issuance;
        })
      );
    },
    renew: async (
      { environment, actor, id, pepper, issuedAt, maxLifetimeSeconds },
      sharedStore
    ) => {
      const readBinding = (store: IdentityStore) =>
        store.drizzle(db => runtimeDelegationBinding(db, id));
      const binding =
        sharedStore === undefined
          ? await withIdentityStore(connectionString, context, readBinding)
          : await readBinding(sharedStore);
      if (binding === null) return null;
      // A personal lease owns this id: release the shared request connection before the
      // outbound authority reads. A missing personal binding keeps the connection for the bot
      // store's fallback lookup, and revoke keeps it for both stores' deletes.
      if (sharedStore !== undefined) releaseIdentityStore(sharedStore);
      const { personal, authority, sessionSso } = await prefetchedAuthority(
        binding,
        binding.leaseOrgId
      );
      const runTransaction = <Result>(work: (tx: UtsDb) => Promise<Result>) =>
        sharedStore === undefined
          ? withIdentityStore(connectionString, context, store => store.transaction(work))
          : sharedStore.transaction(work);
      return runTransaction(async tx => {
        // Subject lock before the lease row: renewal used to lock the lease, then the
        // parent grant inside `exchangeDelegated`, while a membership removal holds the
        // exclusive subject lock across that grant update and the lease delete — a
        // lock-order cycle. Holding the shared subject lock while waiting for nothing
        // else makes the two serialize.
        await lockSubjectShared(tx, binding.accountId);
        const generation = await lockRuntimePepperFenced(
          tx,
          environment,
          binding.accountId,
          authority
        );
        if (generation === null) return null;
        const issued = issuedAt.toISOString();
        const [lease] = await tx
          .select({
            accountId: leases.accountId,
            clientId: leases.clientId,
            grantId: leases.grantId,
            orgId: leases.orgId,
            subjectScope: leases.subjectScope,
            subjectIssuedAt: leases.subjectIssuedAt,
            subjectTokenId: leases.subjectTokenId,
            subjectKid: leases.subjectKid,
            scope: leases.scope,
            deadline: leases.deadline,
            lifetimeSeconds:
              sql`least(${maxLifetimeSeconds}::integer, floor(extract(epoch from ${leases.deadline} - ${issued}::timestamptz)))::integer`.mapWith(
                Number
              ),
            tagMatches: sql<boolean>`${leases.pepperTag} = ${Buffer.from(pepper.tag)}::bytea`,
          })
          .from(leases)
          .where(
            and(
              eq(leases.id, id),
              eq(leases.actor, actor),
              eq(leases.environment, environment),
              eq(leases.pepperGeneration, generation),
              gt(leases.deadline, sql`greatest(now(), ${issued}::timestamptz)`)
            )
          )
          .for('share');
        if (lease === undefined || lease.lifetimeSeconds < 1) return null;
        if (generation !== pepper.generation) {
          if (
            !(await leaseAuthority(
              tx,
              lease.accountId,
              lease.subjectIssuedAt,
              lease.subjectKid,
              lease.deadline
            ))
          )
            return null;
          const current = await grantAuthority(tx, lease);
          return current?.live &&
            current.scopeHeld &&
            selectedOrgCurrent(authority, lease, current, personal)
            ? { outcome: 'pepper_unavailable' }
            : null;
        }
        if (!lease.tagMatches) return null;
        const issuance = await exchangeDelegated(
          tx,
          {
            ...lease,
            environment,
            actor,
            clientKind: 'first_party',
            subjectIssuedAt: new Date(lease.subjectIssuedAt),
          },
          authority,
          sessionSso,
          personal,
          {
            subjectLocked: lease.accountId === binding.accountId,
            authorityFenceChecked: lease.accountId === binding.accountId,
            isRevoked: async (revocationTx, revoked) =>
              !(await leaseAuthority(
                revocationTx,
                revoked.accountId,
                revoked.subjectIssuedAt.toISOString(),
                revoked.subjectKid,
                lease.deadline
              )),
          }
        );
        if (issuance.outcome !== 'issued') return null;
        return RenewedSchema.parse({
          outcome: 'issued',
          token_id: issuance.tokenId,
          account_id: lease.accountId,
          client_id: lease.clientId,
          grant_id: lease.grantId,
          org_id: lease.orgId,
          lifetime_seconds: lease.lifetimeSeconds,
        });
      });
    },
    revoke: ({ environment, actor, id }, sharedStore) =>
      usingStore(sharedStore, store =>
        store.transaction(async tx => {
          const deleted = await tx
            .delete(leases)
            .where(
              and(eq(leases.id, id), eq(leases.environment, environment), eq(leases.actor, actor))
            )
            .returning({ id: leases.id });
          // Only a lease this store held gets an entry: the route revokes the same id in the bot
          // runtime store too, which publishes its own.
          if (deleted.length !== 0)
            await tx.execute(sql`
              INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
              VALUES ('runtime_lease', ${id}, ${grantFeedExpiry})
              ON CONFLICT (kind, subject_id) DO NOTHING
            `);
          return liveFeedEntries(tx, 'runtime_lease', id);
        })
      ),
    discard: ({ environment, actor, id }, sharedStore) =>
      usingStore(sharedStore, store =>
        store.transaction(async tx => {
          await tx
            .delete(leases)
            .where(
              and(eq(leases.id, id), eq(leases.environment, environment), eq(leases.actor, actor))
            );
        })
      ),
  };
}

export async function delegationPepper(
  secrets: () => Promise<UtsSecrets>,
  id: string
): Promise<PepperProof | null> {
  const bundle = await secrets();
  if (bundle.status !== 'read' || bundle.stale) return null;
  const secret = bundle.values.UTS_RUNTIME_DELEGATION_PEPPER;
  const parsed = secret === undefined ? null : PepperSchema.exec(secret);
  if (parsed === null) return null;
  const [, generationText, pepper] = parsed;
  const generation = Number(generationText);
  if (generation > 2147483647) return null;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pepper),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return {
    generation,
    tag: new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(id))),
  };
}
