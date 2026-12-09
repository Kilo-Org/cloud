import { z } from 'zod';

export const MAX_BITBUCKET_WORKSPACES = 500;

/** The two metadata keys a bound workspace grant writes; either key means the row enrolled. */
export const BITBUCKET_WORKSPACE_GRANT_ID_KEY = 'workflowGrantId';
export const BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY = 'workflowGrantSubjectId';
export const BITBUCKET_WORKSPACE_DISCONNECTING_KEY = 'disconnecting';

export function hasBitbucketWorkspaceDisconnectingMetadata(metadata: unknown): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    Object.hasOwn(metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY)
  );
}

const NonEmptyMetadataStringSchema = z
  .string()
  .min(1)
  .refine(value => value.trim() === value);

export const BitbucketWorkspaceSchema = z
  .object({
    uuid: NonEmptyMetadataStringSchema,
    slug: NonEmptyMetadataStringSchema,
    name: NonEmptyMetadataStringSchema,
  })
  .strict();

export const BitbucketWorkspaceAccessTokenMetadataSchema = z
  .object({
    displayName: NonEmptyMetadataStringSchema,
    /**
     * The durable `git-forge` workflow grant the connecting member gave at connect. Only a
     * release token minted from exactly this grant, for its subject, is admitted; disconnect
     * deletes the row and with it the grant's eligibility.
     */
    workflowGrantId: z.uuid().optional(),
    /**
     * The member whose consent the bound grant records. A replacement token is a new consent given
     * by the member replacing it, while `created_by_user_id` keeps the first connector's audit
     * identity; the broker admits the recorded consent subject.
     * The broker treats null as a tombstone during disconnect, not as an unenrolled credential.
     */
    workflowGrantSubjectId: NonEmptyMetadataStringSchema.nullable().optional(),
    [BITBUCKET_WORKSPACE_DISCONNECTING_KEY]: z.boolean().optional(),
  })
  .strict();

const PendingBitbucketIntegrationMetadataSchema = z
  .object({
    state: z.literal('workspace_selection_required'),
    availableWorkspaces: z.array(BitbucketWorkspaceSchema).min(1).max(MAX_BITBUCKET_WORKSPACES),
  })
  .strict();

const ActiveBitbucketIntegrationMetadataSchema = z
  .object({
    state: z.literal('active'),
    workspace: BitbucketWorkspaceSchema,
  })
  .strict();

export const BitbucketIntegrationMetadataSchema = z.discriminatedUnion('state', [
  PendingBitbucketIntegrationMetadataSchema,
  ActiveBitbucketIntegrationMetadataSchema,
]);

export type BitbucketWorkspace = z.infer<typeof BitbucketWorkspaceSchema>;
export type BitbucketIntegrationMetadata = z.infer<typeof BitbucketIntegrationMetadataSchema>;
