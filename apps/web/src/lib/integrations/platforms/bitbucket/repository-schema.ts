import { z } from 'zod';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

export const BitbucketRepositorySchema = z
  .object({
    id: z.uuid(),
    workspaceUuid: z.uuid(),
    name: z.string().min(1),
    fullName: z.string().min(3),
    private: z.boolean(),
    defaultBranch: z.string().min(1).optional(),
  })
  .strict();

export type BitbucketRepository = z.infer<typeof BitbucketRepositorySchema>;

const BitbucketRepositoryListSchema = z
  .array(BitbucketRepositorySchema)
  .max(BITBUCKET_MAX_REPOSITORY_ITEMS);

const BitbucketRepositoryListAvailableResultSchema = z
  .object({
    status: z.literal('available'),
    repositories: BitbucketRepositoryListSchema,
  })
  .strict();

const BitbucketSyncedRepositoryListAvailableResultSchema = z
  .object({
    status: z.literal('available'),
    repositories: BitbucketRepositoryListSchema,
    syncedAt: z.iso.datetime(),
  })
  .strict();

const BitbucketRepositoryListFailureSchemas = {
  invalid_request: z.object({ status: z.literal('invalid_request') }).strict(),
  not_connected: z.object({ status: z.literal('not_connected') }).strict(),
  workspace_selection_required: z
    .object({ status: z.literal('workspace_selection_required') })
    .strict(),
  reconnect_required: z.object({ status: z.literal('reconnect_required') }).strict(),
  insufficient_permissions: z.object({ status: z.literal('insufficient_permissions') }).strict(),
  temporarily_unavailable: z.object({ status: z.literal('temporarily_unavailable') }).strict(),
} as const;

export const BitbucketRepositoryListResultSchema = z.discriminatedUnion('status', [
  BitbucketRepositoryListAvailableResultSchema,
  BitbucketRepositoryListFailureSchemas.invalid_request,
  BitbucketRepositoryListFailureSchemas.not_connected,
  BitbucketRepositoryListFailureSchemas.reconnect_required,
  BitbucketRepositoryListFailureSchemas.insufficient_permissions,
  BitbucketRepositoryListFailureSchemas.temporarily_unavailable,
]);

export type BitbucketRepositoryListResult = z.infer<typeof BitbucketRepositoryListResultSchema>;

export const CachedBitbucketRepositoryListResultSchema = z.discriminatedUnion('status', [
  BitbucketSyncedRepositoryListAvailableResultSchema,
  BitbucketRepositoryListFailureSchemas.not_connected,
  BitbucketRepositoryListFailureSchemas.workspace_selection_required,
  BitbucketRepositoryListFailureSchemas.reconnect_required,
  BitbucketRepositoryListFailureSchemas.insufficient_permissions,
  BitbucketRepositoryListFailureSchemas.temporarily_unavailable,
  BitbucketRepositoryListFailureSchemas.invalid_request,
]);

export type CachedBitbucketRepositoryListResult = z.infer<
  typeof CachedBitbucketRepositoryListResultSchema
>;

export const BitbucketOrganizationRepositoryListResultSchema =
  CachedBitbucketRepositoryListResultSchema;
export type BitbucketOrganizationRepositoryListResult = CachedBitbucketRepositoryListResult;

export const BitbucketWorkspaceAccessTokenRepositoryListResultSchema = z.discriminatedUnion(
  'status',
  [
    BitbucketSyncedRepositoryListAvailableResultSchema,
    BitbucketRepositoryListFailureSchemas.not_connected,
    BitbucketRepositoryListFailureSchemas.reconnect_required,
    BitbucketRepositoryListFailureSchemas.insufficient_permissions,
    BitbucketRepositoryListFailureSchemas.temporarily_unavailable,
    BitbucketRepositoryListFailureSchemas.invalid_request,
  ]
);

export type BitbucketWorkspaceAccessTokenRepositoryListResult = z.infer<
  typeof BitbucketWorkspaceAccessTokenRepositoryListResultSchema
>;
