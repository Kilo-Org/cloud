import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type IdentityStore, type WaitUntil, withIdentityStore } from '../db/client';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import type { JtiUse } from '../bff/client-auth';

/**
 * The durable workflow grant statements (migration `0044_workflow_grants.sql`): one SECURITY
 * DEFINER function each for the consent (`uts.create_workflow_grant`) and the mint
 * (`uts.mint_workflow_token`), which also records the audit row. Results arrive as one row whose
 * `outcome` column picks the shape.
 */

export type WorkflowGrantInput = {
  environment: UtsEnvironment;
  handleHash: Uint8Array;
  assertion: JtiUse;
  purpose: string;
  requestingWorkload: string;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
  orgId: string | null;
};

export type CreateWorkflowGrantResult =
  | { outcome: 'created'; grantId: string }
  | { outcome: 'invalid_session' | 'org_denied' | 'assertion_replay' };

export type MintWorkflowTokenInput = {
  environment: UtsEnvironment;
  workload: string;
  grantId: string;
  scope: string;
  /** The purposes the caller's policy allows for this scope; the grant's purpose must be one. */
  purposes: readonly string[];
  lifetimeSeconds: number;
};

export type MintWorkflowTokenResult =
  | {
      outcome: 'issued';
      tokenId: string;
      subjectId: string;
      orgId: string | null;
      purpose: string;
      grantId: string;
    }
  | {
      outcome:
        | 'grant_inactive'
        | 'wrong_workload'
        | 'account_inactive'
        | 'membership_denied'
        | 'scope_not_granted'
        | 'purpose_not_allowed';
    };

export type WorkflowGrantStore = {
  create(input: WorkflowGrantInput): Promise<CreateWorkflowGrantResult>;
  mint(input: MintWorkflowTokenInput): Promise<MintWorkflowTokenResult>;
  /** Ends the organization's Bitbucket workspace access-token grant; see the migration. */
  revokeBitbucketWorkspaceAccessToken(input: {
    environment: UtsEnvironment;
    grantId: string;
    organizationId: string;
  }): Promise<FeedEntry[]>;
  revokeBitbucketCodeReview(input: {
    environment: UtsEnvironment;
    grantId: string;
    organizationId: string;
  }): Promise<FeedEntry[]>;
};

/** Runs `work` with the workflow-grant store of one identity-store connection. */
export type WorkflowGrantAccess = <Result>(
  work: (store: WorkflowGrantStore) => Promise<Result>
) => Promise<Result>;

const CreateRowSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('created'), grant_id: z.uuid() }),
  z.object({
    outcome: z.enum(['invalid_session', 'org_denied', 'assertion_replay']),
    grant_id: z.uuid().nullable(),
  }),
]);

const MintDenials = [
  'grant_inactive',
  'wrong_workload',
  'account_inactive',
  'membership_denied',
  'scope_not_granted',
  'purpose_not_allowed',
] as const;

const MintRowSchema = z.object({
  outcome: z.enum(['issued', ...MintDenials]),
  token_id: z.uuid().nullable(),
  subject_id: z.string().min(1).nullable(),
  org_id: z.uuid().nullable(),
  purpose: z.string().min(1).nullable(),
  grant_id: z.uuid().nullable(),
});

/** The denial outcomes of `uts.mint_workflow_token`, shared with the route. */
export const MINT_WORKFLOW_TOKEN_DENIALS = MintDenials;
export type MintWorkflowTokenDenial = (typeof MintDenials)[number];

export function identityStoreWorkflowGrants(store: IdentityStore): WorkflowGrantStore {
  async function one<Row extends z.ZodType>(
    text: string,
    values: readonly unknown[],
    row: Row
  ): Promise<z.output<Row>> {
    const result = await store.maybeOne({ text, values }, row);
    if (result === null) throw new Error('a workflow-grant function returned no row');
    return result;
  }

  return {
    async create(input) {
      const row = await one(
        'SELECT * FROM uts.create_workflow_grant($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [
          input.environment,
          input.handleHash,
          input.assertion.jkt,
          input.assertion.jti,
          input.assertion.expiresAt,
          input.purpose,
          input.requestingWorkload,
          input.scopes,
          input.orgId,
        ],
        CreateRowSchema
      );
      return row.outcome === 'created'
        ? { outcome: 'created', grantId: row.grant_id }
        : { outcome: row.outcome };
    },

    async mint(input) {
      const row = await one(
        'SELECT * FROM uts.mint_workflow_token($1, $2, $3, $4, $5, $6)',
        [
          input.environment,
          input.workload,
          input.grantId,
          input.scope,
          input.purposes,
          input.lifetimeSeconds,
        ],
        MintRowSchema
      );
      if (row.outcome !== 'issued') return { outcome: row.outcome };
      if (
        row.token_id === null ||
        row.subject_id === null ||
        row.purpose === null ||
        row.grant_id === null
      ) {
        throw new Error('an issued workflow token returned no token, subject, purpose or grant');
      }
      return {
        outcome: 'issued',
        tokenId: row.token_id,
        subjectId: row.subject_id,
        orgId: row.org_id,
        purpose: row.purpose,
        grantId: row.grant_id,
      };
    },

    async revokeBitbucketWorkspaceAccessToken(input) {
      const row = await one(
        'SELECT uts.revoke_bitbucket_workspace_access_token_grant($1, $2, $3) AS feed_entries',
        [input.environment, input.grantId, input.organizationId],
        z.object({ feed_entries: StatementFeedEntriesSchema })
      );
      return row.feed_entries;
    },

    async revokeBitbucketCodeReview(input) {
      const row = await one(
        'SELECT uts.revoke_bitbucket_code_review_grant($1, $2, $3) AS feed_entries',
        [input.environment, input.grantId, input.organizationId],
        z.object({ feed_entries: StatementFeedEntriesSchema })
      );
      return row.feed_entries;
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function workflowGrantAccess(
  connectionString: string,
  context: WaitUntil
): WorkflowGrantAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreWorkflowGrants(store)));
}
