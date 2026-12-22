import {
  SESSION_INGEST_RUNTIME_ACTOR,
  SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import { advisoryLockSql } from '../db/advisory-locks';
import {
  createIdentityStoreSession,
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
} from '../db/client';
import { accounts, revocations, sessionIngestRuntimeParents } from '../db/schema';
import { runtimeParentBinding } from '../sso-authority/prefetch';
import {
  orgMembershipOf,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
  type OrgMembership,
} from '../sso-authority/ports';
import { lockSubjectShared } from '../subjects/authority-locks';
import {
  authorityFenceSql,
  authorityForBoundRow,
  orgAuthorityIsMember,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';

const parents = sessionIngestRuntimeParents;

/**
 * The prefetched membership in the authority-answer shape the transaction's membership checks
 * read. Session-ingest mints never present an SSO proof, so the SSO authority is never resolved
 * and a policy that requires it is refused by the transaction.
 */
function authorityAnswerOf(membership: OrgMembership): OrgAuthorityAnswer {
  if (membership.kind === 'unavailable') return { kind: 'unavailable' };
  const version =
    membership.authorityVersion === undefined
      ? {}
      : { authorityVersion: membership.authorityVersion };
  return membership.kind === 'absent'
    ? { kind: 'not_member', ...version }
    : {
        kind: 'member',
        organization: membership.organization,
        sso: { kind: 'not_checked' },
        ...version,
      };
}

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
  ports: AuthorityPorts,
  release?: () => void
): RuntimeTokenStore {
  return async input => {
    if (
      !Number.isInteger(input.maxLifetimeSeconds) ||
      input.maxLifetimeSeconds < 1 ||
      input.maxLifetimeSeconds > SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS
    ) {
      throw new IdentityStoreError('permanent', {
        sqlState: '22023',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
    }

    const requestedOrgId = input.orgId?.toLowerCase() ?? null;
    // A personal parent names no organization, so there is no authority to resolve and no reason
    // to read the parent before the transaction.
    const binding =
      requestedOrgId === null
        ? null
        : await store.drizzle(db =>
            runtimeParentBinding(db, {
              parentId: input.parentId,
              environment: input.environment,
              rootSessionId: input.rootSessionId,
              orgId: requestedOrgId,
            })
          );
    // A session-ingest mint never presents an organization SSO proof, so only the membership is
    // read: asking Web for the SSO authority would be unused work (and a needless network
    // dependency) before the transaction answers `membership_denied` for a required policy.
    let authority: OrgAuthorityAnswer | null = null;
    if (binding !== null && binding.orgId !== null) {
      // Release the lookup connection before awaiting the outbound membership read; the mint
      // transaction below opens a fresh one.
      release?.();
      authority = authorityAnswerOf(
        await orgMembershipOf(ports.orgs, binding.accountId, binding.orgId)
      );
    }
    const authorityVersion =
      authority === null || authority.kind === 'unavailable'
        ? undefined
        : authority.authorityVersion;

    return store.transaction<RuntimeTokenResult>(async tx => {
      let accountId: string;
      if (binding !== null) {
        accountId = binding.accountId;
        await lockSubjectShared(tx, accountId);
      } else {
        // Subject lock first, account and parent rows second: membership removal holds the
        // exclusive subject lock across its account `FOR UPDATE`, so minting in the opposite
        // order deadlocks against it. Locating the subject and taking the lock is one statement,
        // before any row lock, so a READ COMMITTED snapshot under the lock sees the removal.
        const located = await tx.execute<{ account_id: string }>(sql`
          with located as (
            select account_id from ${parents} where id = ${input.parentId}
          )
          select account_id,
                 ${advisoryLockSql('subject', sql`account_id::text`, 'shared')}
          from located
        `);
        const found = located.rows[0];
        if (found === undefined) return { outcome: 'unknown_parent' };
        accountId = found.account_id;
      }

      // One statement runs under the shared subject lock: it takes the row locks first (the
      // materialized join), then evaluates `clock_timestamp()` once, checks the authority fence
      // and standing against that single timestamp, and computes the token's capped expiry.
      const { rows } = await tx.execute<{
        account_id: string;
        environment: string;
        root_session_id: string;
        org_id: string | null;
        account_status: string;
        ended_at: string | null;
        parent_expired: boolean;
        revoked: boolean;
        fenced: boolean;
        issued_at: number;
        expires_at: number;
        deadline_passed: boolean;
      }>(sql`
        with locked as materialized (
          select
            a.id as account_id,
            a.status as account_status,
            a.revoked_before as account_revoked_before,
            p.environment,
            p.root_session_id,
            p.org_id,
            p.created_at as parent_created_at,
            p.ended_at,
            p.expires_at as parent_expires_at
          from ${accounts} as a
          inner join ${parents} as p on p.account_id = a.id
          where a.id = ${accountId} and p.id = ${input.parentId}
          for share of a, p
        )
        select
          locked.account_id,
          locked.environment,
          locked.root_session_id,
          locked.org_id,
          locked.account_status,
          locked.ended_at,
          locked.parent_expires_at <= t.ts as parent_expired,
          (
            exists (
              select 1 from ${revocations} as r
              where r.kind = 'subject'
                and r.subject_id = locked.account_id
                and r.revoked_before >= least(locked.parent_created_at, t.issued_ts)
            )
            or (
              locked.account_revoked_before is not null
              and locked.account_revoked_before >= least(locked.parent_created_at, t.issued_ts)
            )
          ) as revoked,
          ${authorityFenceSql(accountId, authorityVersion)} as fenced,
          extract(epoch from t.issued_ts)::double precision as issued_at,
          extract(epoch from t.deadline)::double precision as expires_at,
          t.deadline <= t.ts as deadline_passed
        from locked
        cross join lateral (
          select
            c.ts,
            date_trunc('second', c.ts) as issued_ts,
            date_trunc('second', least(
              c.ts + make_interval(secs => ${input.maxLifetimeSeconds}::integer),
              locked.parent_expires_at
            )) as deadline
          from (select clock_timestamp() as ts offset 0) c
        ) t
      `);
      const row = rows[0];
      if (row === undefined) return { outcome: 'unknown_parent' };
      if (row.fenced)
        throw new IdentityStoreError('retryable', {
          sqlState: '40001',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });

      let result: RuntimeTokenResult;
      if (row.ended_at !== null || row.parent_expired) {
        result = { outcome: 'parent_ended' };
      } else if (
        input.workload !== SESSION_INGEST_RUNTIME_ACTOR ||
        row.environment !== input.environment ||
        row.root_session_id !== input.rootSessionId ||
        row.org_id !== requestedOrgId
      ) {
        result = { outcome: 'binding_mismatch' };
      } else if (row.account_status !== 'active' || row.revoked) {
        result = { outcome: 'account_inactive' };
      } else {
        const boundAuthority = authorityForBoundRow(row.org_id, authority);
        if (
          !orgAuthorityIsMember(boundAuthority) ||
          selectedOrgSsoRequirement(boundAuthority) === 'required'
        ) {
          result = { outcome: 'membership_denied' };
        } else if (row.deadline_passed || row.expires_at <= row.issued_at) {
          result = { outcome: 'parent_ended' };
        } else {
          result = {
            outcome: 'issued',
            tokenId: crypto.randomUUID(),
            accountId: row.account_id,
            expiresAt: row.expires_at,
            issuedAt: row.issued_at,
          };
        }
      }

      // Every decision on a known parent is audited in the transaction that makes it (G1).
      const issued = result.outcome === 'issued';
      await writeAuditEvent(tx, {
        environment: input.environment,
        type: issued ? 'ai.kilo.uts.token.issued' : 'ai.kilo.uts.token.denied',
        classUid: 6003,
        activityId: 1,
        outcome: issued ? 'success' : 'denied',
        outcomeDetail: issued ? null : result.outcome,
        accountId: row.account_id,
        actor: { kind: 'workload', id: input.workload },
        attributes: {
          grantType: 'session_ingest_runtime',
          parentId: input.parentId,
          org: row.org_id,
          ...(result.outcome === 'issued' ? { tokenRefs: [result.tokenId] } : {}),
        },
      });
      return result;
    });
  };
}

export function runtimeTokenStore(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts
): RuntimeTokenStore {
  return input => {
    const session = createIdentityStoreSession(connectionString, context);
    const store = {
      drizzle: <Result>(work: (db: UtsDb) => PromiseLike<Result>) =>
        session.access(inner => inner.drizzle(work)),
      transaction: <Result>(
        work: (tx: UtsDb) => PromiseLike<Result>,
        options?: Parameters<IdentityStore['transaction']>[1]
      ) => session.access(inner => inner.transaction(work, options)),
    } as unknown as IdentityStore;
    return session.scope(() =>
      identityStoreRuntimeTokens(store, ports, () => session.release())(input)
    );
  };
}
