import {
  SANDBOX_GRANT_DENIALS,
  SANDBOX_TOKEN_DENIALS,
  type SandboxGrantDenial,
  type SandboxTokenDenial,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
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

const TokenRowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    token_id: z.uuid(),
    account_id: z.string(),
    org_id: z.uuid().nullable(),
    grant_id: z.uuid(),
    issued_at: z.number().int().positive(),
    expires_at: z.number().int().positive(),
  }),
  z.object({
    outcome: z.enum([...SANDBOX_TOKEN_DENIALS, 'reset_pending']),
    token_id: z.null(),
    account_id: z.null(),
    org_id: z.null(),
    grant_id: z.null(),
    issued_at: z.null(),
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
            grantId: row.grant_id,
            issuedAt: row.issued_at,
            expiresAt: row.expires_at,
          }
        : { outcome: row.outcome };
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
