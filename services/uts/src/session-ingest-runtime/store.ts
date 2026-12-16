import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, revocations, sessionIngestRuntimeParents } from '../db/schema';
import { runtimeParentBinding } from '../sso-authority/prefetch';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import {
  lockAccount,
  lockSessionIngestParent,
  lockSubjectShared,
} from '../subjects/authority-locks';
import {
  authorityForBoundRow,
  lockSelectedOrgAuthority,
  orgAuthorityIsMember,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';

const parents = sessionIngestRuntimeParents;

export type RuntimeTokenInput = {
  environment: UtsEnvironment;
  workload: string;
  parentId: string;
  rootSessionId: string;
  orgId: string | null;
  maxLifetimeSeconds: number;
};

export type RuntimeTokenDenial =
  | 'unknown_parent'
  | 'parent_ended'
  | 'binding_mismatch'
  | 'account_inactive'
  | 'membership_denied';

/** `expiresAt`: the token's absolute expiry in epoch seconds, never past the parent's expiry. */
export type RuntimeTokenResult =
  | {
      outcome: 'issued';
      tokenId: string;
      accountId: string;
      expiresAt: number;
      /** DB statement time of the mint, for the token's `iat`; absent only in stand-ins. */
      issuedAt?: number;
    }
  | { outcome: RuntimeTokenDenial };

export type RuntimeTokenStore = (input: RuntimeTokenInput) => Promise<RuntimeTokenResult>;

export function identityStoreRuntimeTokens(
  store: IdentityStore,
  ports: AuthorityPorts
): RuntimeTokenStore {
  return async input => {
    const binding = await store.drizzle(db =>
      runtimeParentBinding(db, {
        parentId: input.parentId,
        environment: input.environment,
        rootSessionId: input.rootSessionId,
        orgId: input.orgId?.toLowerCase() ?? null,
      })
    );
    const authority =
      binding === null
        ? null
        : await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
    return store.transaction<RuntimeTokenResult>(async tx => {
      if (
        !Number.isInteger(input.maxLifetimeSeconds) ||
        input.maxLifetimeSeconds < 1 ||
        input.maxLifetimeSeconds > 300
      ) {
        throw new IdentityStoreError('permanent', {
          sqlState: '22023',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });
      }

      const [located] = await tx
        .select({ accountId: parents.accountId })
        .from(parents)
        .where(eq(parents.id, input.parentId));
      if (!located) return { outcome: 'unknown_parent' };
      // Subject lock first, account row second: membership removal holds the exclusive
      // subject lock across its account `FOR UPDATE`, so minting in the opposite order
      // deadlocks against it. The parent and account state below is re-read under both.
      await lockSubjectShared(tx, located.accountId);
      const [account] = await lockAccount(tx, located.accountId, 'share');
      await lockSelectedOrgAuthority(tx, located.accountId, authority);
      const [locked] = await lockSessionIngestParent(tx, input.parentId, located.accountId);
      if (!locked) return { outcome: 'unknown_parent' };

      const [parent] = await tx
        .select({
          accountId: parents.accountId,
          environment: parents.environment,
          rootSessionId: parents.rootSessionId,
          orgId: parents.orgId,
          endedAt: parents.endedAt,
          expired: sql<boolean>`${parents.expiresAt} <= clock_timestamp()`,
          revoked: sql<boolean>`exists (
          select 1 from ${revocations}
          where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${parents.accountId}
            and ${revocations.revokedBefore} >= ${parents.createdAt}
        ) or exists (
          select 1 from ${accounts}
          where ${accounts.id} = ${parents.accountId}
            and ${accounts.revokedBefore} >= ${parents.createdAt}
        )`,
          // The DB time this mint would carry as `iat`, and whether a subject cut-off at or
          // after it already stands: a revocation committing now must refuse, never mint a
          // token whose `iat` a verifier would accept past the cut-off.
          issuedAt: sql<number>`extract(epoch from date_trunc('second', clock_timestamp()))::double precision`,
          revokedAtIssued: sql<boolean>`exists (
          select 1 from ${revocations}
          where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${parents.accountId}
            and ${revocations.revokedBefore} >= date_trunc('second', clock_timestamp())
        ) or exists (
          select 1 from ${accounts}
          where ${accounts.id} = ${parents.accountId}
            and ${accounts.revokedBefore} >= date_trunc('second', clock_timestamp())
        )`,
        })
        .from(parents)
        .where(eq(parents.id, input.parentId));
      if (parent === undefined) throw new Error('Locked runtime parent disappeared');
      const decide = async (): Promise<RuntimeTokenResult> => {
        if (parent.endedAt !== null || parent.expired) return { outcome: 'parent_ended' };
        if (
          input.workload !== 'cloud-agent-next' ||
          parent.environment !== input.environment ||
          parent.rootSessionId !== input.rootSessionId ||
          parent.orgId !== (input.orgId?.toLowerCase() ?? null)
        )
          return { outcome: 'binding_mismatch' };
        if (account?.status !== 'active' || parent.revoked || parent.revokedAtIssued)
          return { outcome: 'account_inactive' };
        if (!orgAuthorityIsMember(authorityForBoundRow(parent.orgId, authority)))
          return { outcome: 'membership_denied' };
        if (selectedOrgSsoRequirement(authorityForBoundRow(parent.orgId, authority)) === 'required')
          return { outcome: 'membership_denied' };

        const deadline = sql`date_trunc('second', least(
          clock_timestamp() + make_interval(secs => ${input.maxLifetimeSeconds}::integer),
          ${parents.expiresAt}
        ))`;
        const expiry = tx
          .select({ deadline: deadline.as('deadline') })
          .from(parents)
          .where(eq(parents.id, input.parentId))
          .as('expiry');
        const [token] = await tx
          .select({
            expiresAt: sql<number>`extract(epoch from ${expiry.deadline})::double precision`,
          })
          .from(expiry)
          .where(sql`${expiry.deadline} > clock_timestamp()`);
        return token === undefined || token.expiresAt <= parent.issuedAt
          ? { outcome: 'parent_ended' }
          : {
              outcome: 'issued',
              tokenId: crypto.randomUUID(),
              accountId: parent.accountId,
              expiresAt: token.expiresAt,
              issuedAt: parent.issuedAt,
            };
      };
      const result = await decide();
      // Every decision on a known parent is audited in the transaction that makes it (G1).
      const issued = result.outcome === 'issued';
      await writeAuditEvent(tx, {
        environment: input.environment,
        type: issued ? 'ai.kilo.uts.token.issued' : 'ai.kilo.uts.token.denied',
        classUid: 6003,
        activityId: 1,
        outcome: issued ? 'success' : 'denied',
        outcomeDetail: issued ? null : result.outcome,
        accountId: parent.accountId,
        actor: { kind: 'workload', id: input.workload },
        attributes: {
          grantType: 'session_ingest_runtime',
          parentId: input.parentId,
          org: parent.orgId,
          ...(issued ? { tokenRefs: [result.tokenId] } : {}),
        },
      });
      return result;
    });
  };
}

/** Each call opens one identity-store connection and closes it in the background. */
export function runtimeTokenStore(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts
): RuntimeTokenStore {
  return input =>
    withIdentityStore(connectionString, context, store =>
      identityStoreRuntimeTokens(store, ports)(input)
    );
}
