import { z } from 'zod';

import { BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS } from '@kilocode/app-shared/integrations-errors';
import { PlatformRepositoryFieldsSchema } from '@kilocode/db/schema-types';
import { ProviderCredentialTimestampSchema } from './provider-credential-timestamp';

export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME =
  'bitbucket-workspace-access-token-rsa-aes-256-gcm';
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_VERSION = 1;
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM = 'bitbucket';
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE = 'workspace_access_token';
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE =
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE;
export const BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME =
  'bitbucket-oauth-credential-rsa-aes-256-gcm';
export const BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_VERSION = 1;
export const BITBUCKET_ACCESS_TOKEN_FAMILY_PREFIX = 'ATCT';
/**
 * The most repositories one Bitbucket workspace listing may hold. Every reader
 * and cache of that listing applies this same ceiling, so a listing within the
 * provider page walk's own budget always fits.
 */
export const BITBUCKET_MAX_REPOSITORY_ITEMS = 5000;
export const BITBUCKET_REPOSITORY_PAGE_LENGTH = 50;
export const BITBUCKET_MAX_REPOSITORY_PAGES = 100;

/**
 * The persisted `platform_integrations.repositories` row for one Bitbucket
 * repository. Every reader of the stored cache validates against this schema.
 */
export const CachedBitbucketRepositorySchema = PlatformRepositoryFieldsSchema.extend({
  id: z.uuid(),
  name: z.string().min(1),
  full_name: z.string().min(3),
  default_branch: z.string().min(1).optional(),
}).strict();

export type CachedBitbucketRepository = z.infer<typeof CachedBitbucketRepositorySchema>;

export const CachedBitbucketRepositoryListSchema = z
  .array(CachedBitbucketRepositorySchema)
  .max(BITBUCKET_MAX_REPOSITORY_ITEMS);

/**
 * The API shape of one Bitbucket repository returned by the token service and
 * surfaced through web listings. Every web reader validates against this schema.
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

export const BitbucketRepositoryListSchema = z
  .array(BitbucketRepositorySchema)
  .max(BITBUCKET_MAX_REPOSITORY_ITEMS);

const BitbucketRepositoryProviderStringSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(value => value.trim() === value);

export const BitbucketRepositoryPayloadSchema = z.object({
  uuid: z.string(),
  name: BitbucketRepositoryProviderStringSchema,
  slug: z.string().min(1),
  full_name: z.string().min(3),
  is_private: z.boolean(),
  workspace: z.object({
    uuid: z.string(),
    slug: z.string().min(1),
  }),
  mainbranch: z.object({ name: BitbucketRepositoryProviderStringSchema }).nullable().optional(),
});

export type BitbucketRepositoryPayload = z.infer<typeof BitbucketRepositoryPayloadSchema>;

export const BitbucketRepositoryPageSchema = z
  .object({
    pagelen: z.number().int().positive().max(BITBUCKET_REPOSITORY_PAGE_LENGTH),
    values: z.array(BitbucketRepositoryPayloadSchema).max(BITBUCKET_REPOSITORY_PAGE_LENGTH),
    next: z.string().min(1).optional(),
  })
  .refine(page => page.values.length <= page.pagelen);

export function buildBitbucketRepositoriesEndpoint(workspaceSlug: string): string {
  return `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(workspaceSlug)}?pagelen=${BITBUCKET_REPOSITORY_PAGE_LENGTH}`;
}

export function belongsToBitbucketWorkspace(fullName: string, workspaceSlug: string): boolean {
  const segments = fullName.split('/');
  return segments.length === 2 && segments[0] === workspaceSlug && (segments[1]?.length ?? 0) > 0;
}

export function hasUniqueBitbucketRepositoryIdentities(
  repositories: readonly { id: string; fullName: string }[]
): boolean {
  const ids = new Set<string>();
  const fullNames = new Set<string>();
  for (const repository of repositories) {
    if (ids.has(repository.id) || fullNames.has(repository.fullName)) return false;
    ids.add(repository.id);
    fullNames.add(repository.fullName);
  }
  return true;
}

/** Projects one stored snake_case row to the camelCase API shape. */
export function projectCachedBitbucketRepository(
  repository: CachedBitbucketRepository,
  workspaceUuid: string
): BitbucketRepository {
  return {
    id: repository.id,
    workspaceUuid,
    name: repository.name,
    fullName: repository.full_name,
    private: repository.private,
    defaultBranch: repository.default_branch,
  };
}

/** Projects one API-shape repository to the stored snake_case row. */
export function toCachedBitbucketRepository(repository: {
  id: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch?: string;
}): CachedBitbucketRepository {
  return {
    id: repository.id,
    name: repository.name,
    full_name: repository.fullName,
    private: repository.private,
    default_branch: repository.defaultBranch,
  };
}

export type ParsedCachedBitbucketRepository = BitbucketRepository;

export type ParsedCachedBitbucketRepositories = {
  status: 'available';
  repositories: ParsedCachedBitbucketRepository[];
  syncedAt: string;
};

/**
 * Validates a stored repository cache row and projects it to the API shape.
 * Rejects malformed rows, rows outside the workspace slug, duplicate identities,
 * and lists over the provider cap.
 */
export function parseCachedBitbucketRepositories(
  repositoriesValue: unknown,
  repositoriesSyncedAt: string | null,
  workspace: { uuid: string; slug: string }
): ParsedCachedBitbucketRepositories | null {
  if (repositoriesValue === null || repositoriesSyncedAt === null) return null;
  if (
    !Array.isArray(repositoriesValue) ||
    repositoriesValue.length > BITBUCKET_MAX_REPOSITORY_ITEMS
  ) {
    return null;
  }
  const repositories = CachedBitbucketRepositoryListSchema.safeParse(repositoriesValue);
  if (!repositories.success) return null;

  const syncedAt = new Date(repositoriesSyncedAt);
  if (!Number.isFinite(syncedAt.getTime())) return null;

  const projected = repositories.data.map(repository => {
    if (!belongsToBitbucketWorkspace(repository.full_name, workspace.slug)) return null;
    return projectCachedBitbucketRepository(repository, workspace.uuid);
  });
  if (projected.some(repository => repository === null)) return null;
  const validRepositories = projected as ParsedCachedBitbucketRepository[];
  if (!hasUniqueBitbucketRepositoryIdentities(validRepositories)) return null;

  return {
    status: 'available',
    repositories: validRepositories,
    syncedAt: syncedAt.toISOString(),
  };
}

/** Provider repository-list answer with every status arm the token service may emit. */
export const BitbucketRepositoryListResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      repositories: BitbucketRepositoryListSchema,
    })
    .strict(),
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.invalid_request,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.not_connected,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.reconnect_required,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.insufficient_permissions,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.temporarily_unavailable,
]);

export type BitbucketRepositoryListResult = z.infer<typeof BitbucketRepositoryListResultSchema>;

/** Cached/organization repository-list answer carrying the cache sync timestamp. */
export const BitbucketCachedRepositoryListResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      repositories: BitbucketRepositoryListSchema,
      syncedAt: z.iso.datetime(),
    })
    .strict(),
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.not_connected,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.workspace_selection_required,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.reconnect_required,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.insufficient_permissions,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.temporarily_unavailable,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.invalid_request,
]);

export type BitbucketCachedRepositoryListResult = z.infer<
  typeof BitbucketCachedRepositoryListResultSchema
>;

/** Metadata keys written to `platform_integrations.metadata` for a bound workspace grant. */
export const BITBUCKET_WORKSPACE_GRANT_ID_KEY = 'workflowGrantId';
export const BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY = 'workflowGrantSubjectId';
export const BITBUCKET_WORKSPACE_DISCONNECTING_KEY = 'disconnecting';

export const NonEmptyBitbucketMetadataStringSchema = z
  .string()
  .min(1)
  .refine(value => value.trim() === value);

const BitbucketWorkspaceWorkflowGrantMetadataFields = {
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
  workflowGrantSubjectId: NonEmptyBitbucketMetadataStringSchema.nullable().optional(),
  [BITBUCKET_WORKSPACE_DISCONNECTING_KEY]: z.boolean().optional(),
};

export const BitbucketWorkspaceWorkflowGrantMetadataSchema = z.object(
  BitbucketWorkspaceWorkflowGrantMetadataFields
);

export const BitbucketWorkspaceAccessTokenMetadataSchema = z
  .object({
    displayName: NonEmptyBitbucketMetadataStringSchema,
    ...BitbucketWorkspaceWorkflowGrantMetadataFields,
  })
  .strict();

export type BitbucketWorkspaceAccessTokenMetadata = z.infer<
  typeof BitbucketWorkspaceAccessTokenMetadataSchema
>;

export type BitbucketWorkspaceWorkflowGrantMetadata = {
  workflowGrantId: string | null;
  workflowGrantSubjectId: string | null;
  hasWorkflowGrantMetadata: boolean;
};

export const MAX_BITBUCKET_WORKSPACES = 500;

export const BitbucketWorkspaceSchema = z
  .object({
    uuid: NonEmptyBitbucketMetadataStringSchema,
    slug: NonEmptyBitbucketMetadataStringSchema,
    name: NonEmptyBitbucketMetadataStringSchema,
  })
  .strict();

export type BitbucketWorkspace = z.infer<typeof BitbucketWorkspaceSchema>;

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

export type BitbucketIntegrationMetadata = z.infer<typeof BitbucketIntegrationMetadataSchema>;

function hasBitbucketWorkspaceMetadataKey(metadata: unknown, key: string): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    Object.hasOwn(metadata, key)
  );
}

export function hasBitbucketWorkspaceDisconnectingMetadata(metadata: unknown): boolean {
  return hasBitbucketWorkspaceMetadataKey(metadata, BITBUCKET_WORKSPACE_DISCONNECTING_KEY);
}

/**
 * Read the workflow grant metadata from the shared `platform_integrations.metadata` column.
 *
 * Any malformed, partial, tombstoned or disconnecting grant metadata fails closed: the caller
 * learns that grant metadata is present (`hasWorkflowGrantMetadata: true`) but receives no grant
 * id or subject, so it can never be mistaken for an unenrolled connection.
 */
export function parseBitbucketWorkspaceWorkflowGrantMetadata(
  metadata: unknown
): BitbucketWorkspaceWorkflowGrantMetadata {
  const hasGrantIdKey = hasBitbucketWorkspaceMetadataKey(
    metadata,
    BITBUCKET_WORKSPACE_GRANT_ID_KEY
  );
  const hasSubjectKey = hasBitbucketWorkspaceMetadataKey(
    metadata,
    BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY
  );
  const hasDisconnectingKey = hasBitbucketWorkspaceMetadataKey(
    metadata,
    BITBUCKET_WORKSPACE_DISCONNECTING_KEY
  );
  const hasWorkflowGrantMetadata = hasGrantIdKey || hasSubjectKey || hasDisconnectingKey;
  if (!hasWorkflowGrantMetadata) {
    return {
      workflowGrantId: null,
      workflowGrantSubjectId: null,
      hasWorkflowGrantMetadata: false,
    };
  }

  const failClosed: BitbucketWorkspaceWorkflowGrantMetadata = {
    workflowGrantId: null,
    workflowGrantSubjectId: null,
    hasWorkflowGrantMetadata: true,
  };
  const parsed = BitbucketWorkspaceWorkflowGrantMetadataSchema.safeParse(metadata);
  if (!parsed.success) return failClosed;
  if (hasDisconnectingKey) return failClosed;

  const { workflowGrantId, workflowGrantSubjectId } = parsed.data;
  if (workflowGrantId === undefined) return failClosed;
  if (hasSubjectKey && (workflowGrantSubjectId === null || workflowGrantSubjectId === undefined)) {
    return failClosed;
  }

  return {
    workflowGrantId,
    workflowGrantSubjectId: workflowGrantSubjectId ?? null,
    hasWorkflowGrantMetadata: true,
  };
}

export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_INVALIDATION_REASONS = [
  'expired',
  'provider_rejected',
  'workspace_mismatch',
  'encryption_unreadable',
] as const;
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES = [
  'account',
  'repository',
  'repository:write',
  'pullrequest',
  'webhook',
] as const;
export type BitbucketWorkspaceAccessTokenInvalidationReason =
  (typeof BITBUCKET_WORKSPACE_ACCESS_TOKEN_INVALIDATION_REASONS)[number];
export type BitbucketWorkspaceAccessTokenRequiredScope =
  (typeof BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES)[number];
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_SCOPE_LABELS = {
  account: 'Account Read',
  repository: 'Repository Read',
  'repository:write': 'Repository Write',
  pullrequest: 'Pull request Read',
  webhook: 'Webhooks Read and Write',
} satisfies Record<BitbucketWorkspaceAccessTokenRequiredScope, string>;
export const BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_PERMISSION_LABELS =
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES.map(
    scope => BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_SCOPE_LABELS[scope]
  );

export function formatBitbucketWorkspaceAccessTokenRequiredPermissions(
  labels: readonly string[] = BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_PERMISSION_LABELS
): string {
  if (labels.length <= 1) return labels.join('');
  if (labels.length === 2) return labels.join(' and ');
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1] ?? ''}`;
}

export const BITBUCKET_OAUTH_SCOPES = [
  'account',
  'repository:write',
  'pullrequest',
  'webhook',
] as const;

export type BitbucketOAuthScope = (typeof BITBUCKET_OAUTH_SCOPES)[number];

export const BITBUCKET_OAUTH_SCOPE_ALIASES: Record<string, readonly string[]> = {
  'read:account:bitbucket-legacy': ['account'],
  'read:email:bitbucket-legacy': ['email'],
  'read:repository:bitbucket-legacy': ['repository'],
  'write:repository:bitbucket-legacy': ['repository:write'],
  'read:webhook:bitbucket-legacy': ['webhook'],
  'write:webhook:bitbucket-legacy': ['webhook'],
  'admin:webhook:bitbucket-legacy': ['webhook'],
  pullrequest: ['pullrequest'],
  'read:pullrequest:bitbucket-legacy': ['pullrequest'],
  offline_access: [],
};

function expandBitbucketOAuthScopeClosure(scopes: Iterable<string>): Set<string> {
  const closure = new Set(scopes);
  if (closure.has('repository:write')) {
    closure.add('repository');
  }
  if (closure.has('account')) {
    closure.add('email');
  }
  return closure;
}

export type BitbucketOAuthScopeNormalizationResult =
  | { status: 'valid'; scopes: string[] }
  | {
      status: 'invalid';
      missingScopes: BitbucketOAuthScope[];
      observedScopes: string[];
    };

export function normalizeBitbucketOAuthScopes(
  scopeHeader: string
): BitbucketOAuthScopeNormalizationResult {
  const canonicalScopes = new Set<string>();
  for (const rawScope of scopeHeader.split(/\s+/).filter(Boolean)) {
    for (const canonicalScope of BITBUCKET_OAUTH_SCOPE_ALIASES[rawScope.toLowerCase()] ?? [
      rawScope.toLowerCase(),
    ]) {
      canonicalScopes.add(canonicalScope);
    }
  }

  const returnedScopes = expandBitbucketOAuthScopeClosure(canonicalScopes);
  const observedScopes = [...returnedScopes].sort();
  const missingScopes = BITBUCKET_OAUTH_SCOPES.filter(
    requiredScope => !returnedScopes.has(requiredScope)
  );
  if (missingScopes.length > 0) {
    return { status: 'invalid', missingScopes, observedScopes };
  }

  const allowedScopes = expandBitbucketOAuthScopeClosure(BITBUCKET_OAUTH_SCOPES);
  return {
    status: 'valid',
    scopes: observedScopes.filter(scope => allowedScopes.has(scope)),
  };
}

export const BitbucketOAuthCredentialRowSchema = z
  .object({
    id: z.string().min(1),
    platform_integration_id: z.string().min(1),
    platform: z.string().nullable().optional(),
    authorized_by_user_id: z.string().min(1),
    provider_subject_id: z.string().min(1),
    provider_subject_login: z.string().min(1),
    provider_base_url: z.null(),
    access_token_encrypted: z.string().min(1),
    access_token_expires_at: ProviderCredentialTimestampSchema.nullable(),
    refresh_token_encrypted: z.string().min(1),
    refresh_token_expires_at: ProviderCredentialTimestampSchema.nullable(),
    oauth_client_secret_encrypted: z.null(),
    credential_version: z.number().int().positive(),
    revoked_at: ProviderCredentialTimestampSchema.nullable(),
    revocation_reason: z.string().nullable(),
    last_used_at: ProviderCredentialTimestampSchema.nullable(),
    created_at: ProviderCredentialTimestampSchema,
    updated_at: ProviderCredentialTimestampSchema,
  })
  .strict();

export type BitbucketOAuthCredentialRow = z.infer<typeof BitbucketOAuthCredentialRowSchema>;

export const BitbucketWorkspaceAccessTokenCredentialRowSchema = z
  .object({
    id: z.string().min(1),
    platform_integration_id: z.string().min(1),
    owned_by_organization_id: z.string().nullable().optional(),
    platform: z.string().nullable().optional(),
    integration_type: z.string().nullable().optional(),
    token_encrypted: z.string().min(1),
    expires_at: ProviderCredentialTimestampSchema.nullable(),
    provider_credential_type: z.literal(BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE),
    provider_resource_id: z.null(),
    provider_base_url: z.null(),
    authorized_by_user_id: z.null(),
    provider_metadata: z.null(),
    provider_scopes: z.array(z.string().min(1)),
    provider_verified_at: ProviderCredentialTimestampSchema,
    credential_version: z.number().int().positive(),
    last_validated_at: ProviderCredentialTimestampSchema,
    last_used_at: ProviderCredentialTimestampSchema.nullable(),
    created_at: ProviderCredentialTimestampSchema,
    updated_at: ProviderCredentialTimestampSchema,
  })
  .strict();

export type BitbucketWorkspaceAccessTokenCredentialRow = z.infer<
  typeof BitbucketWorkspaceAccessTokenCredentialRowSchema
>;

export function buildBitbucketOwnerCredentialLockKey(owner: {
  type: 'user' | 'org';
  id: string;
}): string {
  return `bitbucket-oauth-owner:${owner.type}:${owner.id}`;
}

export function buildBitbucketOrganizationCredentialLockKey(organizationId: string): string {
  return buildBitbucketOwnerCredentialLockKey({ type: 'org', id: organizationId });
}

export type BitbucketWorkspaceAccessTokenAadInput = {
  credentialId: string;
  integrationId: string;
  organizationId: string;
  credentialVersion: number;
};

export function buildBitbucketWorkspaceAccessTokenAad(
  input: BitbucketWorkspaceAccessTokenAadInput
): string {
  return JSON.stringify({
    scheme: BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
    version: BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_VERSION,
    platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
    credentialId: input.credentialId,
    integrationId: input.integrationId,
    owner: { type: 'org', id: input.organizationId },
    integrationType: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
    credentialVersion: input.credentialVersion,
  });
}

export type BitbucketOAuthCredentialAadInput = {
  credentialId: string;
  integrationId: string;
  owner: { type: 'user' | 'org'; id: string };
  authorizedByUserId: string;
  kind: 'access' | 'refresh';
};

export function buildBitbucketOAuthCredentialAad(input: BitbucketOAuthCredentialAadInput): string {
  return JSON.stringify({
    scheme: BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
    version: BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_VERSION,
    platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
    credentialId: input.credentialId,
    integrationId: input.integrationId,
    owner: input.owner,
    authorizedByUserId: input.authorizedByUserId,
    kind: input.kind,
  });
}

export function hasBitbucketAccessTokenFamilyPrefix(token: string): boolean {
  return token.startsWith(BITBUCKET_ACCESS_TOKEN_FAMILY_PREFIX);
}

export function hasNonVisibleAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return true;
  }
  return false;
}

export function isValidBitbucketRepositoryPaginationUrl(
  value: string,
  workspaceSlug: string
): boolean {
  const expectedPath = `/2.0/repositories/${encodeURIComponent(workspaceSlug)}`;
  const rawUrl = /^https:\/\/api\.bitbucket\.org([^?#]*)(\?[^#]*)?$/.exec(value);
  if (!rawUrl || rawUrl[1] !== expectedPath) return false;

  if (hasNonVisibleAscii(value)) return false;

  let parsed: URL;
  try {
    parsed = new URL(value);
    decodeURIComponent(`${parsed.pathname}${parsed.search}`);
  } catch {
    return false;
  }

  const queryParameterNames = [...parsed.searchParams.keys()];
  const hasRole = queryParameterNames.some(name => name.toLowerCase() === 'role');
  const hasCaseVariantPageLength = queryParameterNames.some(
    name => name !== 'pagelen' && name.toLowerCase() === 'pagelen'
  );
  const pageLengths = parsed.searchParams.getAll('pagelen');
  const pageLength = pageLengths[0];
  return (
    parsed.protocol === 'https:' &&
    parsed.origin === 'https://api.bitbucket.org' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.port === '' &&
    parsed.pathname === expectedPath &&
    parsed.href === value &&
    !hasRole &&
    !hasCaseVariantPageLength &&
    pageLengths.length <= 1 &&
    (pageLength === undefined ||
      (/^[1-9][0-9]*$/.test(pageLength) && Number(pageLength) <= BITBUCKET_REPOSITORY_PAGE_LENGTH))
  );
}

export type BitbucketRepositoryTraversalErrorCode =
  | 'invalid_response'
  | 'workspace_mismatch'
  | 'invalid_pagination'
  | 'page_limit_exceeded'
  | 'item_limit_exceeded';

export type CollectBitbucketWorkspaceRepositoriesOptions = {
  workspace: { uuid: string; slug: string };
  fetchPage: (endpoint: string) => Promise<unknown>;
  createError: (code: BitbucketRepositoryTraversalErrorCode) => Error;
  initialPage?: unknown;
};

export async function collectBitbucketWorkspaceRepositories(
  options: CollectBitbucketWorkspaceRepositoriesOptions
): Promise<BitbucketRepository[]> {
  const { workspace, fetchPage, createError } = options;
  const repositories: BitbucketRepository[] = [];
  const repositoryIds = new Set<string>();
  const repositoryFullNames = new Set<string>();
  const visited = new Set<string>();
  let endpoint: string | undefined = buildBitbucketRepositoriesEndpoint(workspace.slug);

  for (let pageNumber = 0; endpoint; pageNumber += 1) {
    if (pageNumber >= BITBUCKET_MAX_REPOSITORY_PAGES) {
      throw createError('page_limit_exceeded');
    }
    if (visited.has(endpoint)) throw createError('invalid_pagination');
    visited.add(endpoint);

    const payload =
      pageNumber === 0 && 'initialPage' in options
        ? options.initialPage
        : await fetchPage(endpoint);
    const page = BitbucketRepositoryPageSchema.safeParse(payload);
    if (!page.success) throw createError('invalid_response');

    for (const repositoryPayload of page.data.values) {
      const id = normalizeBitbucketUuid(repositoryPayload.uuid);
      const repositoryWorkspaceUuid = normalizeBitbucketUuid(repositoryPayload.workspace.uuid);
      if (
        !id ||
        !repositoryWorkspaceUuid ||
        !BitbucketWorkspaceSlugSchema.safeParse(repositoryPayload.slug).success
      ) {
        throw createError('invalid_response');
      }
      if (
        repositoryWorkspaceUuid !== workspace.uuid ||
        repositoryPayload.workspace.slug !== workspace.slug ||
        repositoryPayload.full_name !== `${workspace.slug}/${repositoryPayload.slug}`
      ) {
        throw createError('workspace_mismatch');
      }

      const repository: BitbucketRepository = {
        id,
        workspaceUuid: workspace.uuid,
        name: repositoryPayload.name,
        fullName: repositoryPayload.full_name,
        private: repositoryPayload.is_private,
        ...(repositoryPayload.mainbranch
          ? { defaultBranch: repositoryPayload.mainbranch.name }
          : {}),
      };
      if (repositoryIds.has(repository.id) || repositoryFullNames.has(repository.fullName)) {
        throw createError('invalid_response');
      }
      repositoryIds.add(repository.id);
      repositoryFullNames.add(repository.fullName);
      repositories.push(repository);
      if (repositories.length > BITBUCKET_MAX_REPOSITORY_ITEMS) {
        throw createError('item_limit_exceeded');
      }
    }

    if (!page.data.next) return repositories;
    if (repositories.length >= BITBUCKET_MAX_REPOSITORY_ITEMS) {
      throw createError('item_limit_exceeded');
    }
    if (!isValidBitbucketRepositoryPaginationUrl(page.data.next, workspace.slug)) {
      throw createError('invalid_pagination');
    }
    endpoint = page.data.next;
  }

  return repositories;
}

export function normalizeBitbucketWorkspaceAccessTokenScopes(scopeHeader: string): string[] {
  return [
    ...new Set(
      scopeHeader
        .split(/[\s,]+/)
        .map(scope => scope.trim().toLowerCase())
        .filter(Boolean)
    ),
  ].sort();
}

export function getUnexpectedBitbucketWorkspaceAccessTokenScopes(
  observedScopes: readonly string[]
): string[] {
  const expectedScopes = new Set<string>(
    BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES
  );
  expectedScopes.add('pullrequest:write');
  return normalizeBitbucketWorkspaceAccessTokenScopes(observedScopes.join(' ')).filter(
    scope => !expectedScopes.has(scope)
  );
}

function buildBitbucketWorkspaceAccessTokenEffectiveScopeSet(
  observedScopes: readonly string[]
): Set<string> {
  const effectiveScopes = new Set(
    observedScopes.map(scope => scope.trim().toLowerCase()).filter(Boolean)
  );

  // Keep documented Bitbucket implications out of normalization so stored
  // provider evidence stays exact.
  if (effectiveScopes.has('pullrequest:write')) {
    effectiveScopes.add('pullrequest');
    effectiveScopes.add('repository:write');
  }
  if (effectiveScopes.has('repository:write')) {
    effectiveScopes.add('repository');
  }
  if (effectiveScopes.has('project')) {
    effectiveScopes.add('repository');
  }

  return effectiveScopes;
}

export function getMissingBitbucketWorkspaceAccessTokenScopes(
  observedScopes: readonly string[]
): BitbucketWorkspaceAccessTokenRequiredScope[] {
  const effectiveScopes = buildBitbucketWorkspaceAccessTokenEffectiveScopeSet(observedScopes);
  return BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES.filter(
    scope => !effectiveScopes.has(scope)
  );
}

export function hasRequiredBitbucketWorkspaceAccessTokenScopes(
  observedScopes: readonly string[]
): boolean {
  return getMissingBitbucketWorkspaceAccessTokenScopes(observedScopes).length === 0;
}

/**
 * Canonical Bitbucket Code Reviewer webhook callback path. The web app builds
 * callback URLs with the builder and git-token-service validates them with the
 * parser so the path contract cannot drift between the two services.
 */
export const BITBUCKET_CODE_REVIEW_WEBHOOK_CALLBACK_PATH_PREFIX = '/api/webhooks/bitbucket';

/** Canonical lowercase RFC 4122 UUID used for Bitbucket workspace/provider identities. */
export const CanonicalBitbucketUuidSchema = z
  .string()
  .uuid()
  .refine(value => value === value.toLowerCase());

/**
 * Normalizes a Bitbucket provider UUID: strips at most one matching pair of
 * outer braces, lowercases, and validates the canonical form. Returns null for
 * nullish, empty, or malformed input.
 */
export function normalizeBitbucketUuid(value: string | null | undefined): string | null {
  if (!value) return null;
  const withoutBraces = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
  const parsed = CanonicalBitbucketUuidSchema.safeParse(withoutBraces.toLowerCase());
  return parsed.success ? parsed.data : null;
}

/** Canonical Bitbucket workspace/repository slug: lowercase, 1..255 chars. */
export const BitbucketWorkspaceSlugSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9][a-z0-9_.-]*$/);

export type BitbucketWorkspaceIdentity = { uuid: string; slug: string };

export type BitbucketWorkspaceIdentityInput = {
  uuid?: string | null;
  slug?: string | null;
};

/**
 * Parses one Bitbucket workspace identity: normalizes the provider UUID via
 * `normalizeBitbucketUuid` and validates the slug against the canonical schema.
 * Returns null when either part is missing or malformed.
 */
export function parseBitbucketWorkspaceIdentity(
  input: BitbucketWorkspaceIdentityInput | null | undefined
): BitbucketWorkspaceIdentity | null {
  const uuid = normalizeBitbucketUuid(input?.uuid);
  if (!uuid) return null;
  const slug = BitbucketWorkspaceSlugSchema.safeParse(input?.slug);
  if (!slug.success) return null;
  return { uuid, slug: slug.data };
}

export function buildBitbucketCodeReviewWebhookCallbackPath(integrationId: string): string {
  const parsed = CanonicalBitbucketUuidSchema.parse(integrationId);
  return `${BITBUCKET_CODE_REVIEW_WEBHOOK_CALLBACK_PATH_PREFIX}/${parsed}`;
}

export function parseBitbucketCodeReviewWebhookCallbackPath(pathname: string): string | null {
  const prefix = `${BITBUCKET_CODE_REVIEW_WEBHOOK_CALLBACK_PATH_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const integrationId = pathname.slice(prefix.length);
  const parsed = CanonicalBitbucketUuidSchema.safeParse(integrationId);
  if (!parsed.success) return null;
  if (pathname !== buildBitbucketCodeReviewWebhookCallbackPath(parsed.data)) return null;
  return parsed.data;
}
