import { z } from 'zod';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';

/**
 * The sandbox grant routes' two statements (migration `0046_sandbox_grant_routes.sql`,
 * `uts.issue_sandbox_grant` and `uts.mint_sandbox_token`). Both one-statement entry points keep
 * the binding, membership and scope checks in the identity store, so the Worker never reads a
 * grant with a second round trip.
 */

export type SandboxGrantInput = {
  accountId: string;
  orgId: string | null;
  sessionId: string;
  authorizationId: string;
  allocationId: string;
  /** A canonical scope set: strictly ascending, no repeats. */
  scopes: readonly string[];
  ttlSeconds: number;
};

export type SandboxGrantResult =
  | { outcome: 'issued' | 'existing'; grantId: string }
  | { outcome: 'account_inactive' | 'membership_denied' | 'session_conflict' };

export type SandboxTokenInput = { grantId: string; scope: string };

export type SandboxTokenResult =
  | {
      outcome: 'issued';
      tokenId: string;
      accountId: string;
      orgId: string | null;
      lifetimeSeconds: number;
    }
  | { outcome: 'unknown_grant' | 'grant_ended' | 'scope_not_granted' | 'account_inactive' };

export type SandboxGrantStore = {
  issue(input: SandboxGrantInput): Promise<SandboxGrantResult>;
  mint(input: SandboxTokenInput): Promise<SandboxTokenResult>;
};

/** Runs `work` with the sandbox grant store of one identity-store connection. */
export type SandboxGrantAccess = <Result>(
  work: (store: SandboxGrantStore) => Promise<Result>
) => Promise<Result>;

const IssueRowSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.enum(['issued', 'existing']), grant_id: z.uuid() }),
  z.object({
    outcome: z.enum(['account_inactive', 'membership_denied', 'session_conflict']),
    grant_id: z.null(),
  }),
]);

const TokenRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    token_id: z.uuid(),
    account_id: z.string(),
    org_id: z.uuid().nullable(),
    lifetime_seconds: z.number().int().positive(),
  }),
  z.object({
    outcome: z.enum(['unknown_grant', 'grant_ended', 'scope_not_granted', 'account_inactive']),
    token_id: z.null(),
    account_id: z.null(),
    org_id: z.null(),
    lifetime_seconds: z.null(),
  }),
]);

export function identityStoreSandboxGrants(store: IdentityStore): SandboxGrantStore {
  return {
    async issue(input) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.issue_sandbox_grant($1, $2, $3, $4, $5, $6, $7)',
          values: [
            input.accountId,
            input.orgId,
            input.sessionId,
            input.authorizationId,
            input.allocationId,
            [...input.scopes],
            input.ttlSeconds,
          ],
        },
        IssueRowSchema
      );
      if (row === null) throw new Error('uts.issue_sandbox_grant returned no row');
      return row.outcome === 'issued' || row.outcome === 'existing'
        ? { outcome: row.outcome, grantId: row.grant_id }
        : { outcome: row.outcome };
    },
    async mint(input) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.mint_sandbox_token($1, $2)',
          values: [input.grantId, input.scope],
        },
        TokenRowSchema
      );
      if (row === null) throw new Error('uts.mint_sandbox_token returned no row');
      return row.outcome === 'issued'
        ? {
            outcome: 'issued',
            tokenId: row.token_id,
            accountId: row.account_id,
            orgId: row.org_id,
            lifetimeSeconds: row.lifetime_seconds,
          }
        : { outcome: row.outcome };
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
