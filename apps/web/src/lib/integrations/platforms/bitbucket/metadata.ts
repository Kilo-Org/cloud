import { z } from 'zod';

import { NonEmptyBitbucketMetadataStringSchema } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export {
  BITBUCKET_WORKSPACE_DISCONNECTING_KEY,
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
  BitbucketWorkspaceAccessTokenMetadataSchema,
  BitbucketWorkspaceWorkflowGrantMetadataSchema,
  NonEmptyBitbucketMetadataStringSchema,
  hasBitbucketWorkspaceDisconnectingMetadata,
  parseBitbucketWorkspaceWorkflowGrantMetadata,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
export type {
  BitbucketWorkspaceAccessTokenMetadata,
  BitbucketWorkspaceWorkflowGrantMetadata,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export const MAX_BITBUCKET_WORKSPACES = 500;

export const BitbucketWorkspaceSchema = z
  .object({
    uuid: NonEmptyBitbucketMetadataStringSchema,
    slug: NonEmptyBitbucketMetadataStringSchema,
    name: NonEmptyBitbucketMetadataStringSchema,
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
