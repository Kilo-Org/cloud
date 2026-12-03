import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';

/**
 * The runtime Session Ingest mint's one statement, `uts.mint_session_ingest_runtime_token`
 * (migration `0046_session_ingest_runtime_parents.sql`): the parent lease is live and bound to the
 * workload, environment, root session and organization of the request, and its account is still
 * eligible.
 */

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
  | { outcome: 'issued'; tokenId: string; accountId: string; expiresAt: number }
  | { outcome: RuntimeTokenDenial };

export type RuntimeTokenStore = (input: RuntimeTokenInput) => Promise<RuntimeTokenResult>;

const RowSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    token_id: z.uuid(),
    account_id: z.string().min(1),
    token_expires_at: z.date(),
  }),
  z.object({
    outcome: z.enum([
      'unknown_parent',
      'parent_ended',
      'binding_mismatch',
      'account_inactive',
      'membership_denied',
    ]),
  }),
]);

/** The statement on one identity-store connection. */
export function identityStoreRuntimeTokens(store: IdentityStore): RuntimeTokenStore {
  return async input => {
    const row = await store.maybeOne(
      {
        text: 'SELECT * FROM uts.mint_session_ingest_runtime_token($1, $2, $3, $4, $5, $6)',
        values: [
          input.environment,
          input.workload,
          input.parentId,
          input.rootSessionId,
          input.orgId,
          input.maxLifetimeSeconds,
        ],
      },
      RowSchema
    );
    if (row === null) throw new Error('uts.mint_session_ingest_runtime_token returned no row');
    return row.outcome === 'issued'
      ? {
          outcome: 'issued',
          tokenId: row.token_id,
          accountId: row.account_id,
          expiresAt: Math.floor(row.token_expires_at.getTime() / 1000),
        }
      : { outcome: row.outcome };
  };
}

/** Each call opens one identity-store connection and closes it in the background. */
export function runtimeTokenStore(connectionString: string, context: WaitUntil): RuntimeTokenStore {
  return input =>
    withIdentityStore(connectionString, context, store => identityStoreRuntimeTokens(store)(input));
}
