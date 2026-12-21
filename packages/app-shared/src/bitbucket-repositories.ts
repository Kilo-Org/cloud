import { z } from 'zod';

/**
 * The most repositories one Bitbucket workspace listing may hold. Every reader
 * and cache of that listing applies this same ceiling, so a listing within the
 * provider page walk's own budget always fits.
 */
export const BITBUCKET_MAX_REPOSITORY_ITEMS = 5000;

/** Every repository-list status any Bitbucket surface may return. */
export const BITBUCKET_REPOSITORY_LIST_STATUSES = [
  'available',
  'not_connected',
  'workspace_selection_required',
  'reconnect_required',
  'insufficient_permissions',
  'temporarily_unavailable',
  'invalid_request',
] as const;

export type BitbucketRepositoryListStatus = (typeof BITBUCKET_REPOSITORY_LIST_STATUSES)[number];

export const BitbucketRepositoryListStatusSchema = z.enum(BITBUCKET_REPOSITORY_LIST_STATUSES);

/**
 * The persisted shape of one row in `platform_integrations.repositories`. The
 * UUID id is what binds a cached row to a repository on every reader; extra
 * legacy JSONB keys are tolerated so a previously readable row stays a cache
 * hit instead of becoming a miss.
 */
export const CachedBitbucketRepositorySchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().min(1).optional(),
  })
  .passthrough();

export type CachedBitbucketRepository = z.infer<typeof CachedBitbucketRepositorySchema>;

export const CachedBitbucketRepositoryListSchema = z
  .array(CachedBitbucketRepositorySchema)
  .max(BITBUCKET_MAX_REPOSITORY_ITEMS);

/**
 * The provider-projected shape of one repository returned by the token service
 * and every repository-list endpoint.
 */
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

/** Status-only result arms shared by every Bitbucket repository-list result. */
export const BitbucketRepositoryStatusResultSchemas = {
  not_connected: z.object({ status: z.literal('not_connected') }).strict(),
  workspace_selection_required: z
    .object({ status: z.literal('workspace_selection_required') })
    .strict(),
  reconnect_required: z.object({ status: z.literal('reconnect_required') }).strict(),
  insufficient_permissions: z.object({ status: z.literal('insufficient_permissions') }).strict(),
  temporarily_unavailable: z.object({ status: z.literal('temporarily_unavailable') }).strict(),
  invalid_request: z.object({ status: z.literal('invalid_request') }).strict(),
} as const;

export const BitbucketRepositoryAvailableResultSchema = z
  .object({
    status: z.literal('available'),
    repositories: z.array(BitbucketRepositorySchema).max(BITBUCKET_MAX_REPOSITORY_ITEMS),
  })
  .strict();

export const BitbucketRepositoryAvailableSyncedResultSchema = z
  .object({
    status: z.literal('available'),
    repositories: z.array(BitbucketRepositorySchema).max(BITBUCKET_MAX_REPOSITORY_ITEMS),
    syncedAt: z.iso.datetime(),
  })
  .strict();
