import {
  audienceOfScope,
  type SandboxGrantDenial,
  type SandboxTokenDenial,
  type UtsEnvironment,
  UTS_SANDBOX_GRANT_MAX_SCOPES,
  UTS_SANDBOX_GRANT_MAX_TTL_SECONDS,
  UTS_SANDBOX_GRANT_MIN_TTL_SECONDS,
  UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_SANDBOX_WORKLOAD,
  UTS_SCOPE_PATTERN,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, retiredSandboxSessions, sandboxGrants } from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import { sandboxGrantBinding } from '../sso-authority/prefetch';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import {
  assertAuthorityFence,
  authorityForBoundRow,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';

export type SandboxGrantInput = {
  accountId: string;
  orgId: string | null;
  sessionId: string;
  authorizationId: string;
  allocationId: string;
  /** A canonical scope set: strictly ascending, no repeats. */
  scopes: readonly string[];
  ttlSeconds: number;
  /** When the issue request arrived, before its caller was verified. */
  requestedAt: Date;
};

/**
 * `sso_required`: the organization requires SSO, and a sandbox grant carries no WorkOS proof, so
 * no launch under it may act for the organization.
 */
export type SandboxGrantResult =
  | { outcome: 'issued' | 'existing'; grantId: string; expiresAt: number }
  | { outcome: SandboxGrantDenial | 'scope_denied' | 'sso_required' };

export type SandboxTokenInput = { grantId: string; scope: string };

export type SandboxTokenResult =
  | {
      outcome: 'issued';
      tokenId: string;
      accountId: string;
      orgId: string | null;
      grantId: string;
      issuedAt: number;
      expiresAt: number;
    }
  | { outcome: SandboxTokenDenial | 'reset_pending' | 'sso_required' };

type SandboxEndInput = Pick<SandboxGrantInput, 'sessionId' | 'authorizationId' | 'allocationId'> & {
  environment: string;
};

export type SandboxGrantStore = {
  issue(input: SandboxGrantInput): Promise<SandboxGrantResult>;
  mint(input: SandboxTokenInput): Promise<SandboxTokenResult>;
  end(input: SandboxEndInput): Promise<FeedEntry[] | null>;
};

/** Runs `work` with the sandbox grant store of one identity-store connection. */
export type SandboxGrantAccess = <Result>(
  work: (store: SandboxGrantStore) => Promise<Result>
) => Promise<Result>;

function scopeAllowed(scope: string, role: string | null): boolean {
  return (
    scope === 'kilo-api:profile.read' ||
    scope === 'kilo-gateway:inference' ||
    (scope === 'ai-attribution:identity.read' && (role === 'owner' || role === 'member'))
  );
}

// These opaque inputs can contain arbitrary strings. Correlate them without logging their values.
function auditRef(id: string): string {
  return `sha256:${createHash('sha256').update(id).digest('hex')}`;
}

function invalidInput(): never {
  throw new IdentityStoreError('permanent', {
    sqlState: '22023',
    table: undefined,
    constraint: undefined,
    systemCode: undefined,
  });
}

export function identityStoreSandboxGrants(
  store: IdentityStore,
  ports: AuthorityPorts,
  environment: UtsEnvironment
): SandboxGrantStore {
  return {
    async issue(input) {
      if (
        !Number.isInteger(input.ttlSeconds) ||
        input.ttlSeconds < UTS_SANDBOX_GRANT_MIN_TTL_SECONDS ||
        input.ttlSeconds > UTS_SANDBOX_GRANT_MAX_TTL_SECONDS ||
        input.scopes.length < 1 ||
        input.scopes.length > UTS_SANDBOX_GRANT_MAX_SCOPES ||
        input.scopes.some(
          (scope, i) => !UTS_SCOPE_PATTERN.test(scope) || (i > 0 && input.scopes[i - 1] >= scope)
        ) ||
        !/^.+:(0|[1-9][0-9]*)$/s.test(input.sessionId) ||
        [input.sessionId, input.authorizationId, input.allocationId].some(id => {
          const length = [...id].length;
          return length < 1 || length > 256;
        })
      )
        invalidInput();
      const authority = await resolveOrgAuthorityOrNull(ports, input.accountId, input.orgId);
      const authorityVersion =
        authority === null || authority.kind === 'unavailable'
          ? undefined
          : authority.authorityVersion;
      const stale =
        authorityVersion === undefined
          ? sql`false`
          : sql`EXISTS (
              SELECT 1 FROM uts.subject_operations
              WHERE target = ${input.accountId} AND source_version > ${String(authorityVersion)}::bigint
            )`;
      return store.transaction<SandboxGrantResult>(async tx => {
        await tx.execute(sql`
          SELECT
            pg_advisory_xact_lock(hashtextextended('uts.sandbox_session:' || ${input.sessionId}, 0)),
            pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${input.accountId}::text, 0))
        `);
        const {
          rows: [precheck],
        } = await tx.execute<{
          retired: boolean;
          held: boolean;
          stale: boolean;
          account_status: string | null;
          subject_reset: boolean;
        }>(sql`
          SELECT
            r.sandbox_session_id IS NOT NULL AS retired,
            EXISTS (
              SELECT 1 FROM uts.authority_holds
              WHERE subject = ${input.accountId} AND state = 'prepared'
            ) AS held,
            ${stale} AS stale,
            a.status::text AS account_status,
            coalesce(
              a.revoked_before >= least(${input.requestedAt.toISOString()}::timestamptz, now()),
              false
            ) AS subject_reset
          FROM (SELECT 1) AS anchor
          LEFT JOIN uts.retired_sandbox_sessions AS r
            ON r.sandbox_session_id = ${input.sessionId}
          LEFT JOIN uts.accounts AS a
            ON a.id = ${input.accountId}
        `);
        if (precheck?.retired === true) return { outcome: 'session_conflict' };
        if (precheck?.held === true || precheck?.stale === true) orgAuthorityUnavailable();
        if (precheck?.account_status !== 'active') return { outcome: 'account_inactive' };
        if (precheck?.subject_reset === true) return { outcome: 'subject_reset' };
        if (!orgAuthorityIsMember(authority)) return { outcome: 'membership_denied' };
        if (selectedOrgSsoRequirement(authority) === 'required') return { outcome: 'sso_required' };
        if (input.scopes.some(scope => !scopeAllowed(scope, orgAuthorityRole(authority))))
          return { outcome: 'scope_denied' };

        const scopes = [...input.scopes];
        const expiresAt = sql<number>`floor(extract(epoch from ${sandboxGrants.expiresAt}))::integer`;
        const [created] = await tx
          .insert(sandboxGrants)
          .values({
            accountId: input.accountId,
            sandboxSessionId: input.sessionId,
            authorizationId: input.authorizationId,
            allocationId: input.allocationId,
            allowedScopes: scopes,
            orgId: input.orgId,
            expiresAt: sql`date_trunc('second', statement_timestamp()) + make_interval(secs => ${input.ttlSeconds}::integer)`,
          })
          .onConflictDoNothing({ target: sandboxGrants.sandboxSessionId })
          .returning({ grantId: sandboxGrants.id, expiresAt });
        if (created !== undefined) {
          await writeAuditEvent(tx, {
            environment,
            type: 'ai.kilo.uts.sandbox_grant.created',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId: input.accountId,
            actor: { kind: 'workload', id: UTS_SANDBOX_WORKLOAD },
            attributes: {
              grantId: created.grantId,
              org: input.orgId,
              scopes,
              sessionRef: auditRef(input.sessionId),
              authorizationRef: auditRef(input.authorizationId),
              allocationRef: auditRef(input.allocationId),
              expiresAt: created.expiresAt,
            },
          });
          return { outcome: 'issued', ...created };
        }

        const [existing] = await tx
          .select({ grantId: sandboxGrants.id, expiresAt })
          .from(sandboxGrants)
          .where(
            and(
              eq(sandboxGrants.sandboxSessionId, input.sessionId),
              eq(sandboxGrants.status, 'active'),
              sql`${sandboxGrants.expiresAt} > clock_timestamp()`,
              eq(sandboxGrants.accountId, input.accountId),
              eq(sandboxGrants.authorizationId, input.authorizationId),
              eq(sandboxGrants.allocationId, input.allocationId),
              sql`${sandboxGrants.orgId} is not distinct from ${input.orgId}::uuid`,
              eq(sandboxGrants.allowedScopes, scopes)
            )
          );
        return existing === undefined
          ? { outcome: 'session_conflict' }
          : { outcome: 'existing', ...existing };
      });
    },
    async mint(input) {
      if (!UTS_SCOPE_PATTERN.test(input.scope)) invalidInput();
      const binding = await store.drizzle(db => sandboxGrantBinding(db, input.grantId));
      const authority =
        binding === null
          ? null
          : await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
      return store.transaction<SandboxTokenResult>(async tx => {
        const key = eq(sandboxGrants.id, input.grantId);
        const [owner] = await tx
          .select({ accountId: sandboxGrants.accountId })
          .from(sandboxGrants)
          .where(key);
        if (owner === undefined) return { outcome: 'unknown_grant' };
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${owner.accountId}, 0))`
        );
        const [grant] = await tx
          .select({
            id: sandboxGrants.id,
            accountId: sandboxGrants.accountId,
            allowedScopes: sandboxGrants.allowedScopes,
            orgId: sandboxGrants.orgId,
            status: sandboxGrants.status,
          })
          .from(sandboxGrants)
          .where(key)
          .for('share');
        if (grant === undefined) return { outcome: 'unknown_grant' };
        if (grant.status !== 'active') return { outcome: 'grant_ended' };
        const [live] = await tx
          .select({ expired: sql<boolean>`${sandboxGrants.expiresAt} <= clock_timestamp()` })
          .from(sandboxGrants)
          .where(key);
        if (live?.expired !== false) return { outcome: 'grant_ended' };
        if (!grant.allowedScopes.includes(input.scope)) return { outcome: 'scope_not_granted' };

        const [account] = await tx
          .select({ status: accounts.status, cutoff: accounts.revokedBefore })
          .from(accounts)
          .where(eq(accounts.id, grant.accountId));
        if (account?.status !== 'active') return { outcome: 'account_inactive' };
        authorityForBoundRow(grant.orgId, authority);
        await assertAuthorityFence(tx, grant.accountId, authority);
        if (!orgAuthorityIsMember(authority)) return { outcome: 'membership_denied' };
        if (selectedOrgSsoRequirement(authority) === 'required') return { outcome: 'sso_required' };
        if (!scopeAllowed(input.scope, orgAuthorityRole(authority)))
          return { outcome: 'scope_not_granted' };

        const timing = tx
          .select({
            issuedAt: sql<number>`floor(extract(epoch from clock_timestamp()))::integer`.as(
              'issued_at'
            ),
            leaseExpiresAt:
              sql<number>`floor(extract(epoch from ${sandboxGrants.expiresAt}))::integer`.as(
                'lease_expires_at'
              ),
          })
          .from(sandboxGrants)
          .where(key)
          .as('timing');
        const [times] = await tx
          .select({
            issuedAt: timing.issuedAt,
            expiresAt: sql<number>`least(${timing.issuedAt} + ${UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS}::integer, ${timing.leaseExpiresAt})`,
            resetPending: sql<boolean>`coalesce(to_timestamp(${timing.issuedAt}) <= ${account.cutoff}::timestamptz, false)`,
          })
          .from(timing);
        if (times === undefined) throw new Error('Locked sandbox grant disappeared');
        if (times.resetPending) return { outcome: 'reset_pending' };
        if (times.expiresAt <= times.issuedAt) return { outcome: 'grant_ended' };
        const tokenId = crypto.randomUUID();
        await writeAuditEvent(tx, {
          environment,
          type: 'ai.kilo.uts.sandbox_token.issued',
          classUid: 6003,
          activityId: 1,
          outcome: 'success',
          accountId: grant.accountId,
          actor: { kind: 'workload', id: UTS_SANDBOX_WORKLOAD },
          attributes: {
            grantType: 'sandbox_grant',
            grantId: grant.id,
            org: grant.orgId,
            tokenRefs: [tokenId],
            scopes: [input.scope],
            audiences: [audienceOfScope(input.scope)],
            expiresAt: times.expiresAt,
          },
        });
        return {
          outcome: 'issued',
          tokenId,
          grantId: grant.id,
          accountId: grant.accountId,
          orgId: grant.orgId,
          issuedAt: times.issuedAt,
          expiresAt: times.expiresAt,
        };
      });
    },
    end(input) {
      return store.transaction<FeedEntry[] | null>(async tx => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended('uts.sandbox_session:' || ${input.sessionId}, 0)
          )
        `);
        const { rows } = await tx.execute<{
          retired: boolean;
          retired_authorization_id: string | null;
          retired_allocation_id: string | null;
          grant_id: string | null;
          grant_authorization_id: string | null;
          grant_allocation_id: string | null;
          grant_status: string | null;
        }>(sql`
          WITH locked_grant AS MATERIALIZED (
            SELECT id, authorization_id, allocation_id, status
            FROM uts.sandbox_grants
            WHERE sandbox_session_id = ${input.sessionId}
            FOR UPDATE
          )
          SELECT
            r.sandbox_session_id IS NOT NULL AS retired,
            r.authorization_id AS retired_authorization_id,
            r.allocation_id AS retired_allocation_id,
            g.id AS grant_id,
            g.authorization_id AS grant_authorization_id,
            g.allocation_id AS grant_allocation_id,
            g.status::text AS grant_status
          FROM (SELECT 1) AS anchor
          LEFT JOIN uts.retired_sandbox_sessions AS r
            ON r.sandbox_session_id = ${input.sessionId}
          LEFT JOIN locked_grant AS g ON true
        `);
        const row = rows[0];
        if (row === undefined) throw new Error('Sandbox retirement pre-check returned no row');
        if (
          row.retired &&
          (row.retired_authorization_id !== input.authorizationId ||
            row.retired_allocation_id !== input.allocationId)
        )
          return null;
        if (
          row.grant_id !== null &&
          (row.grant_authorization_id !== input.authorizationId ||
            row.grant_allocation_id !== input.allocationId)
        )
          return null;

        if (!row.retired) {
          await tx.execute(sql`insert into ${retiredSandboxSessions}
            (sandbox_session_id, authorization_id, allocation_id)
            values (${input.sessionId}, ${input.authorizationId}, ${input.allocationId})
            on conflict do nothing`);
        }
        if (row.grant_id === null) return [];
        if (row.grant_status === 'active') {
          const [ended] = await tx
            .update(sandboxGrants)
            .set({ status: 'ended', endedAt: sql`statement_timestamp()` })
            .where(and(eq(sandboxGrants.id, row.grant_id), eq(sandboxGrants.status, 'active')))
            .returning({ accountId: sandboxGrants.accountId, orgId: sandboxGrants.orgId });
          if (ended !== undefined) {
            await writeAuditEvent(tx, {
              environment: input.environment,
              type: 'ai.kilo.uts.grant.revoked',
              classUid: 3002,
              activityId: 2,
              outcome: 'success',
              accountId: ended.accountId,
              actor: { kind: 'system', id: 'uts' },
              attributes: { grantId: row.grant_id, reason: 'sandbox_ended', org: ended.orgId },
            });
          }
        }
        return liveFeedEntries(tx, 'sandbox_grant', row.grant_id);
      });
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function sandboxGrantAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  environment: UtsEnvironment
): SandboxGrantAccess {
  return work =>
    withIdentityStore(connectionString, context, store =>
      work(identityStoreSandboxGrants(store, ports, environment))
    );
}
