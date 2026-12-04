import {
  SANDBOX_GRANT_DENIALS,
  type SandboxGrantDenial,
  type SandboxTokenDenial,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { IdentityStoreError, type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, orgMemberships, sandboxGrants } from '../db/schema';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';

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

export type SandboxGrantResult =
  | { outcome: 'issued' | 'existing'; grantId: string; expiresAt: number }
  | { outcome: SandboxGrantDenial | 'scope_denied' };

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
  | { outcome: SandboxTokenDenial | 'reset_pending' };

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

const IssueRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.enum(['issued', 'existing']),
    grant_id: z.uuid(),
    expires_at: z.number().int().positive(),
  }),
  z.object({
    outcome: z.enum([...SANDBOX_GRANT_DENIALS, 'scope_denied']),
    grant_id: z.null(),
    expires_at: z.null(),
  }),
]);

export function identityStoreSandboxGrants(store: IdentityStore): SandboxGrantStore {
  return {
    async issue(input) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.issue_sandbox_grant($1, $2, $3, $4, $5, $6, $7, $8)',
          values: [
            input.accountId,
            input.orgId,
            input.sessionId,
            input.authorizationId,
            input.allocationId,
            [...input.scopes],
            input.ttlSeconds,
            input.requestedAt,
          ],
        },
        IssueRowSchema
      );
      if (row === null) throw new Error('uts.issue_sandbox_grant returned no row');
      return row.outcome === 'issued' || row.outcome === 'existing'
        ? { outcome: row.outcome, grantId: row.grant_id, expiresAt: row.expires_at }
        : { outcome: row.outcome };
    },
    mint(input) {
      return store.transaction<SandboxTokenResult>(async tx => {
        if (!/^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9_.-]{0,62}$/.test(input.scope)) {
          throw new IdentityStoreError('permanent', {
            sqlState: '22023', table: undefined, constraint: undefined, systemCode: undefined,
          });
        }
        const key = eq(sandboxGrants.id, input.grantId);
        const [owner] = await tx.select({ accountId: sandboxGrants.accountId }).from(sandboxGrants)
          .where(key);
        if (owner === undefined) return { outcome: 'unknown_grant' };
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${owner.accountId}, 0))`);
        const [grant] = await tx.select({
          id: sandboxGrants.id,
          accountId: sandboxGrants.accountId,
          allowedScopes: sandboxGrants.allowedScopes,
          orgId: sandboxGrants.orgId,
          status: sandboxGrants.status,
        }).from(sandboxGrants).where(key).for('share');
        if (grant === undefined) return { outcome: 'unknown_grant' };
        if (grant.status !== 'active') return { outcome: 'grant_ended' };
        const [live] = await tx.select({ expired: sql<boolean>`${sandboxGrants.expiresAt} <= clock_timestamp()` })
          .from(sandboxGrants).where(key);
        if (live?.expired !== false) return { outcome: 'grant_ended' };
        if (!grant.allowedScopes.includes(input.scope)) return { outcome: 'scope_not_granted' };

        const [account] = await tx.select({ status: accounts.status, cutoff: accounts.revokedBefore })
          .from(accounts).where(eq(accounts.id, grant.accountId));
        if (account?.status !== 'active') return { outcome: 'account_inactive' };
        let role: string | null = null;
        if (grant.orgId !== null) {
          const [membership] = await tx.select({ role: orgMemberships.role }).from(orgMemberships)
            .where(and(eq(orgMemberships.orgId, grant.orgId), eq(orgMemberships.accountId, grant.accountId),
              eq(orgMemberships.status, 'active')));
          if (membership === undefined) return { outcome: 'membership_denied' };
          role = membership.role;
        }
        if (input.scope !== 'kilo-api:profile.read' && input.scope !== 'kilo-gateway:inference' &&
          !(input.scope === 'ai-attribution:identity.read' && (role === 'owner' || role === 'member'))
        ) return { outcome: 'scope_not_granted' };

        const timing = tx.select({
          issuedAt: sql<number>`floor(extract(epoch from clock_timestamp()))::integer`.as('issued_at'),
          leaseExpiresAt: sql<number>`floor(extract(epoch from ${sandboxGrants.expiresAt}))::integer`.as('lease_expires_at'),
        }).from(sandboxGrants).where(key).as('timing');
        const [times] = await tx.select({
          issuedAt: timing.issuedAt,
          expiresAt: sql<number>`least(${timing.issuedAt} + 300, ${timing.leaseExpiresAt})`,
          resetPending: sql<boolean>`coalesce(to_timestamp(${timing.issuedAt}) <= ${account.cutoff}::timestamptz, false)`,
        }).from(timing);
        if (times === undefined) throw new Error('Locked sandbox grant disappeared');
        if (times.resetPending) return { outcome: 'reset_pending' };
        if (times.expiresAt <= times.issuedAt) return { outcome: 'grant_ended' };
        return {
          outcome: 'issued', tokenId: crypto.randomUUID(), grantId: grant.id,
          accountId: grant.accountId, orgId: grant.orgId,
          issuedAt: times.issuedAt, expiresAt: times.expiresAt,
        };
      });
    },
    async end(input) {
      const row = await store.maybeOne(
        {
          text: 'SELECT uts.end_sandbox_grant($1, $2, $3, $4) AS entries',
          values: [input.environment, input.sessionId, input.authorizationId, input.allocationId],
        },
        z.object({ entries: StatementFeedEntriesSchema.nullable() })
      );
      if (row === null) throw new Error('uts.end_sandbox_grant returned no row');
      return row.entries;
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function sandboxGrantAccess(
  connectionString: string,
  context: WaitUntil
): SandboxGrantAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreSandboxGrants(store)));
}
