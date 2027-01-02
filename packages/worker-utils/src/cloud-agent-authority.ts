import { z } from 'zod';
import { DIRECT_CLOUD_AGENT_MODES } from '@kilocode/app-shared/agent-profile';
import {
  CLOUD_AGENT_SESSION_ID_PATTERN,
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  fullCommitShaCaseInsensitiveSchema,
  isWorkspaceAnchorSessionId,
  MAX_GIT_BRANCH_LENGTH,
  MESSAGE_ID_PATTERN,
  sessionIdSchema,
  toolDisplayModeSchema,
  toolPartDetailRequestSchema,
  workspaceAnchorSessionId,
  WORKSPACE_SESSION_ID_PREFIX,
} from '@kilocode/session-ingest-contracts';
import {
  AttachmentsSchema,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
} from './cloud-agent-attachments';
import { CLOUD_AGENT_NEXT_AUDIENCE, KILO_API_AUDIENCE } from './internal-service-token-audiences';
import { KILO_TOKEN_VERSION } from './kilo-token-version';
import {
  ENVIRONMENT_SETUP_PROCEDURE_PREFIX,
  environmentSetupAgentOperations,
  environmentSetupChildOperations,
  environmentSetupClaimSchema,
  environmentSetupProcedure,
} from './environment-setup-authority';

export const PARENT_WORKSPACE_CALLBACK_URL = 'workspace:new-chat';
export const WORKSPACE_SESSION_CALLBACK_PREFIX = 'workspace:';
export const CLOUD_AGENT_STACK_TARGET_DENIED =
  'Stack target must be this workspace or a direct child workspace';
export { WORKSPACE_SESSION_ID_PREFIX };
const WORKSPACE_SESSION_CALLBACK_URL_PATTERN = new RegExp(
  String.raw`^workspace:${CLOUD_AGENT_SESSION_ID_PATTERN}$`
);
export const ParentWorkspaceCallbackTargetSchema = z
  .object({
    url: z.literal(PARENT_WORKSPACE_CALLBACK_URL),
    launchingSessionId: cloudAgentSessionIdSchema.optional(),
  })
  .strict()
  .describe(
    'Open a new chat in the spawning parent workspace and use this child result as its first message. Omit for no callback.'
  );
export const ParentWorkspaceSessionCallbackTargetSchema = z
  .object({
    url: z.string().regex(WORKSPACE_SESSION_CALLBACK_URL_PATTERN),
  })
  .strict()
  .describe(
    'Notify one existing chat in the spawning parent workspace. Use the workspace session id from the cloud-agent-context in your messages.'
  );
export const ParentCallbackTargetSchema = z
  .union([ParentWorkspaceCallbackTargetSchema, ParentWorkspaceSessionCallbackTargetSchema])
  .describe(
    'Open a new chat in the spawning parent workspace, or notify one existing chat in that workspace. Omit for no callback.'
  );

export type ParentWorkspaceSessionCallbackTarget = z.infer<
  typeof ParentWorkspaceSessionCallbackTargetSchema
>;

export function parseWorkspaceSessionCallbackTarget(url: string): string | null {
  if (!WORKSPACE_SESSION_CALLBACK_URL_PATTERN.test(url)) return null;
  return url.slice(WORKSPACE_SESSION_CALLBACK_PREFIX.length);
}

export function isWorkspaceCallbackTargetUrl(url: string): boolean {
  return url === PARENT_WORKSPACE_CALLBACK_URL || parseWorkspaceSessionCallbackTarget(url) !== null;
}

export const CloudAgentSpawnProcedureSchema = z.enum([
  'cloudAgentNext.prepareSession',
  'organizations.cloudAgentNext.prepareSession',
]);

export { isWorkspaceAnchorSessionId, workspaceAnchorSessionId };

export const CloudAgentAuthoritySchema = z
  .object({
    version: z.literal(1),
    ownerId: z.string().min(1),
    parentSessionId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    authorizationId: z.uuid(),
    expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    environmentSetup: environmentSetupClaimSchema.optional(),
  })
  .strict();

export type CloudAgentAuthority = z.infer<typeof CloudAgentAuthoritySchema>;

const numericDate = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const scopedTokenClaimsSchema = z
  .object({
    version: z.literal(KILO_TOKEN_VERSION),
    kiloUserId: z.string().min(1),
    apiTokenPepper: z.string().nullable(),
    env: z.string().optional(),
    aud: z.union([
      z.enum([KILO_API_AUDIENCE, CLOUD_AGENT_NEXT_AUDIENCE]),
      z.array(z.enum([KILO_API_AUDIENCE, CLOUD_AGENT_NEXT_AUDIENCE])).length(1),
    ]),
    iat: numericDate,
    exp: numericDate,
    tokenPurpose: z.literal('delegated-workload'),
    credentialExchange: z.literal(false),
    organizationId: z.string().min(1).optional(),
    tokenSource: z.string().optional(),
    cloudAgentAuthority: CloudAgentAuthoritySchema,
  })
  .strict()
  .superRefine((claims, ctx) => {
    if (
      claims.cloudAgentAuthority.ownerId !== claims.kiloUserId ||
      claims.cloudAgentAuthority.organizationId !== (claims.organizationId ?? null) ||
      claims.exp !== claims.cloudAgentAuthority.expiresAt ||
      claims.exp <= claims.iat
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid Cloud Agent authority token binding' });
    }
  });

export function validateCloudAgentAuthorityClaims(claims: unknown): CloudAgentAuthority {
  return scopedTokenClaimsSchema.parse(claims).cloudAgentAuthority;
}

/**
 * The environment the user selected, and the branch of each additional
 * repository of a multi-repository environment. The worker checks both against
 * the owner and the launch repository, and validates each branch.
 */
export const requestedEnvironmentSchema = z
  .object({
    id: z.uuid(),
    repositories: z
      .array(
        z
          .object({
            repoFullName: z.string().min(1).max(500),
            branch: z.string().min(1).max(255).optional(),
          })
          .strict()
      )
      .max(100)
      .optional(),
  })
  .strict();

export type RequestedEnvironment = z.infer<typeof requestedEnvironmentSchema>;

function repositoryPathSchema(pattern: RegExp, message: string) {
  return z
    .string()
    .regex(pattern, message)
    .refine(
      value => value.split('/').every(segment => segment !== '.' && segment !== '..'),
      'Repository path segments must not be . or ..'
    );
}

/**
 * Canonical repository path schemas. GitHub and Bitbucket use exactly
 * `owner/repo`; GitLab accepts nested `group[/subgroup]/project` paths. Both
 * reject `.` and `..` path segments.
 */
export const githubRepoPathSchema = repositoryPathSchema(
  /^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/,
  'Invalid repository format'
);
export const gitlabProjectPathSchema = repositoryPathSchema(
  /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/,
  'Invalid project path format. Expected: group/project or group/subgroup/project'
);
const repositoryPlatform = z.enum(['github', 'gitlab', 'bitbucket']);
const childTarget = z.object({ cloudAgentSessionId: cloudAgentSessionIdSchema }).strict();
const childSessionTarget = z.object({ sessionId: cloudAgentSessionIdSchema }).strict();
const discoveryInput = z.object({ forceRefresh: z.boolean().optional() }).strict();
const branchOperationInput = childTarget.extend({
  baseBranch: z.string().min(1).max(MAX_GIT_BRANCH_LENGTH).optional(),
  upstreamSha: fullCommitShaCaseInsensitiveSchema.optional(),
});

/**
 * The one rule for a cloud-agent prompt: non-blank after trim, length-bounded.
 * Every boundary that accepts a first-user-instruction prompt applies it here
 * instead of keeping its own copy. A prepare boundary is always strict: its
 * prompt is the whole launch instruction, so a blank one is refused even when
 * attachments ride along. The grouped `start` and `send` boundaries, whose
 * message may be files only, apply the same trim rule through an
 * attachment-aware check.
 */
export const cloudAgentPromptSchema = z
  .string()
  .min(1)
  .max(100_000)
  .refine(prompt => prompt.trim().length > 0, { message: 'Prompt is required' });

const scopedPrepareSessionSchema = z
  .object({
    githubRepo: githubRepoPathSchema.optional(),
    gitlabProject: gitlabProjectPathSchema.optional(),
    bitbucketRepo: z
      .object({
        fullName: githubRepoPathSchema,
        workspaceUuid: z.uuid(),
        repositoryUuid: z.uuid(),
      })
      .strict()
      .optional(),
    publicRepoUrl: z.url({ protocol: /^https$/ }).optional(),
    model: z.string().min(1).max(200),
    mode: z.enum(DIRECT_CLOUD_AGENT_MODES),
    prompt: cloudAgentPromptSchema,
    variant: z.string().min(1).max(50).optional(),
    upstreamBranch: z.string().min(1).max(500).optional(),
    stackOnWorktreeId: cloudAgentWorktreeIdSchema
      .describe(
        "Use this workspace's or a direct child's worktree ID. The server resolves its pushed branch; omit other repository fields and upstreamBranch."
      )
      .optional(),
    autoCommit: z.boolean().optional(),
    autoInitiate: z.literal(true),
    operationKey: z
      .uuid()
      .optional()
      .describe('Use a fresh UUID for each child workspace. Reuse it only for the same launch.'),
    callbackTarget: ParentCallbackTargetSchema.optional(),
    requestedEnvironment: requestedEnvironmentSchema.optional(),
    attachments: AttachmentsSchema.optional(),
    verificationOf: z.object({ runId: z.uuid() }).strict().optional(),
  })
  .strict();

// Discovery is scope-neutral; auth context pins any signed organization, and the
// shared input stays empty so it cannot carry one.
const MODELS_LIST_PROCEDURE = 'models.list';
const modelsListInputSchema = z.object({}).strict();
// The environment catalog route is shared by personal and organization scope
// (there is no organizations.* mirror), so authority binding is enforced here.
const CLOUD_ENVIRONMENTS_LIST_PROCEDURE = 'cloudEnvironments.list';
const REPOSITORY_LIST_PROCEDURE_NAMES = {
  github: 'listGitHubRepositories',
  gitlab: 'listGitLabRepositories',
  bitbucket: 'listBitbucketRepositories',
} as const;
type RepositoryListPlatform = keyof typeof REPOSITORY_LIST_PROCEDURE_NAMES;

export function isRepositoryListProcedureAllowed(
  procedure: string,
  organization: boolean
): boolean {
  return organization || procedure !== REPOSITORY_LIST_PROCEDURE_NAMES.bitbucket;
}

export function cloudAgentRepositoryListInputSchema(authority: CloudAgentAuthority) {
  const organization = authority.organizationId !== null;
  const platformNames = Object.keys(REPOSITORY_LIST_PROCEDURE_NAMES) as RepositoryListPlatform[];
  const platforms = platformNames.filter(platform =>
    isRepositoryListProcedureAllowed(REPOSITORY_LIST_PROCEDURE_NAMES[platform], organization)
  ) as [RepositoryListPlatform, ...RepositoryListPlatform[]];
  return discoveryInput.extend({ platform: z.enum(platforms) });
}
const WORKSPACE_FOLDER_PROCEDURE_PREFIX = 'workspaceFolders.';
const WORKSPACE_FOLDER_PROCEDURE_NAMES = {
  list: `${WORKSPACE_FOLDER_PROCEDURE_PREFIX}list`,
  grantStatus: `${WORKSPACE_FOLDER_PROCEDURE_PREFIX}grantStatus`,
  moveWorktree: `${WORKSPACE_FOLDER_PROCEDURE_PREFIX}moveWorktree`,
} as const;
const cloudEnvironmentRepositorySchema = z.discriminatedUnion('platform', [
  z.object({ platform: z.literal('github'), fullName: z.string().min(1).max(500) }).strict(),
  z.object({ platform: z.literal('gitlab'), projectPath: z.string().min(1).max(500) }).strict(),
  z
    .object({ platform: z.literal('bitbucket'), workspaceUuid: z.uuid(), repositoryUuid: z.uuid() })
    .strict(),
]);
const cloudEnvironmentsListInputSchema = z
  .object({ repository: cloudEnvironmentRepositorySchema })
  .strict();
const scopedChildOperations = {
  prepareSession: { kind: 'mutation', schema: scopedPrepareSessionSchema },
  listChildSessions: {
    kind: 'query',
    workerManagement: true,
    schema: z
      .object({ limit: z.number().int().min(1).max(50).default(20), cursor: z.uuid().optional() })
      .strict(),
  },
  getSession: {
    kind: 'query',
    workerManagement: true,
    schema: childTarget.extend({ stackOnWorktreeId: cloudAgentWorktreeIdSchema.optional() }),
  },
  getMessageResult: {
    kind: 'query',
    workerManagement: true,
    schema: z
      .object({
        cloudAgentSessionId: cloudAgentSessionIdSchema,
        messageId: z.string().regex(MESSAGE_ID_PATTERN),
        expectedWorktreeId: cloudAgentWorktreeIdSchema.optional(),
      })
      .strict(),
  },
  interruptSession: {
    kind: 'mutation',
    workerManagement: true,
    schema: z.object({ sessionId: cloudAgentSessionIdSchema }).strict(),
  },
  getSessionMessagesPage: {
    kind: 'query',
    workerManagement: true,
    schema: childSessionTarget.extend({
      cursor: z.string().min(1).max(2048).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      kiloSessionId: sessionIdSchema.optional(),
      toolDisplay: toolDisplayModeSchema.optional(),
    }),
  },
  getSessionToolPartDetail: {
    kind: 'query',
    workerManagement: true,
    schema: childSessionTarget.extend(toolPartDetailRequestSchema.shape),
  },
  getPendingInteractions: { kind: 'query', workerManagement: true, schema: childTarget },
  answerQuestion: {
    kind: 'mutation',
    workerManagement: true,
    schema: childSessionTarget.extend({
      questionId: z.string().min(1),
      answers: z.array(z.array(z.string())),
    }),
  },
  rejectQuestion: {
    kind: 'mutation',
    workerManagement: true,
    schema: childSessionTarget.extend({ questionId: z.string().min(1) }),
  },
  listWorkspaceArtifacts: { kind: 'query', workerManagement: true, schema: childTarget },
  getWorkspaceArtifactDownloadUrl: {
    kind: 'query',
    workerManagement: true,
    // The path rules belong to the procedure input. A scoped authority must not
    // turn an invalid path into a FORBIDDEN answer before that parsing runs.
    schema: childTarget.extend({ relativePath: z.string() }),
  },
  cancelQueuedMessage: {
    kind: 'mutation',
    workerManagement: true,
    schema: childSessionTarget.extend({ messageId: z.string().regex(MESSAGE_ID_PATTERN) }),
  },
  createWorktreeChat: {
    kind: 'mutation',
    workerManagement: true,
    schema: childTarget.extend({
      operationKey: z.uuid(),
      kiloSessionId: sessionIdSchema.optional(),
    }),
  },
  syncWorktreeBranch: { kind: 'mutation', workerManagement: true, schema: branchOperationInput },
  restackWorktreeBranch: { kind: 'mutation', workerManagement: true, schema: branchOperationInput },
  [REPOSITORY_LIST_PROCEDURE_NAMES.github]: { kind: 'query', schema: discoveryInput },
  [REPOSITORY_LIST_PROCEDURE_NAMES.gitlab]: { kind: 'query', schema: discoveryInput },
  [REPOSITORY_LIST_PROCEDURE_NAMES.bitbucket]: { kind: 'query', schema: discoveryInput },
  listRepositoryBranches: {
    kind: 'query',
    schema: z
      .object({
        platform: repositoryPlatform,
        repository: z.object({ fullName: z.string().min(1).max(500) }).strict(),
      })
      .strict(),
  },
  getAttachmentUploadUrl: {
    kind: 'mutation',
    schema: z
      .object({
        messageUuid: z.uuid(),
        attachmentId: z.uuid(),
        contentType: z.string().min(1).max(128),
        contentLength: z.number().int().positive().max(CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES),
        extension: z.string().regex(CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX).optional(),
      })
      .strict(),
  },
  releasePendingUploads: {
    kind: 'mutation',
    schema: z
      .object({
        objectKeys: z
          .array(z.string().min(1).max(1024))
          .min(1)
          .max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
      })
      .strict(),
  },
  sendMessage: {
    kind: 'mutation',
    // The worker management route keeps its legacy sendMessageV2 path name; the
    // raw sendMessage path is a scoped operation, not a management procedure.
    workerManagement: { path: 'sendMessageV2' },
    schema: z
      .object({
        cloudAgentSessionId: cloudAgentSessionIdSchema,
        messageId: z.string().regex(MESSAGE_ID_PATTERN),
        payload: z
          .object({
            type: z.literal('prompt'),
            prompt: cloudAgentPromptSchema,
            mode: scopedPrepareSessionSchema.shape.mode,
            model: scopedPrepareSessionSchema.shape.model,
            variant: scopedPrepareSessionSchema.shape.variant,
          })
          .strict(),
        attachments: AttachmentsSchema.optional(),
        autoCommit: z.boolean().optional(),
        expectedWorktreeId: cloudAgentWorktreeIdSchema.optional(),
      })
      .strict(),
  },
} as const;

const scopedFolderOperations = {
  [WORKSPACE_FOLDER_PROCEDURE_NAMES.list]: { kind: 'query', schema: z.object({}).strict() },
  // The scoped MCP gate asks whether the workspace still holds a live sidebar
  // grant. It shares the folder procedures' organization pinning and is the only
  // folder path that answers a visibility question instead of touching folders.
  [WORKSPACE_FOLDER_PROCEDURE_NAMES.grantStatus]: {
    kind: 'query',
    schema: z.object({}).strict(),
  },
  [WORKSPACE_FOLDER_PROCEDURE_NAMES.moveWorktree]: {
    kind: 'mutation',
    schema: z
      .object({
        cloudAgentSessionId: cloudAgentSessionIdSchema,
        worktreeId: cloudAgentWorktreeIdSchema,
        folderId: z.uuid().nullable(),
      })
      .strict(),
  },
} as const;

/**
 * Canonical names of the procedures the Cloud Agent authority permits, derived
 * from the operation registries so tool surfaces cannot drift from what the
 * authority actually validates.
 */
export const cloudAgentScopedProcedureNames = {
  modelsList: MODELS_LIST_PROCEDURE,
  cloudEnvironmentsList: CLOUD_ENVIRONMENTS_LIST_PROCEDURE,
  workspaceFolderPrefix: WORKSPACE_FOLDER_PROCEDURE_PREFIX,
  workspaceFolders: WORKSPACE_FOLDER_PROCEDURE_NAMES,
  repositoryList: REPOSITORY_LIST_PROCEDURE_NAMES,
  childOperations: Object.fromEntries(
    Object.keys(scopedChildOperations).map(name => [name, name])
  ) as { readonly [Name in keyof typeof scopedChildOperations]: Name },
} as const;

function scopedOperation(procedure: string) {
  if (Object.hasOwn(scopedFolderOperations, procedure)) {
    return scopedFolderOperations[procedure as keyof typeof scopedFolderOperations];
  }
  const match = /^(?:organizations\.)?cloudAgentNext\.([A-Za-z]+)$/.exec(procedure);
  const name = match?.[1];
  if (name && Object.hasOwn(scopedChildOperations, name)) {
    return scopedChildOperations[name as keyof typeof scopedChildOperations];
  }
  if (name && Object.hasOwn(environmentSetupChildOperations, name)) {
    return environmentSetupChildOperations[name as keyof typeof environmentSetupChildOperations];
  }
  throw new Error('Cloud Agent authority does not permit this procedure');
}

function environmentSetupAgentOperation(procedure: string) {
  if (!procedure.startsWith(ENVIRONMENT_SETUP_PROCEDURE_PREFIX)) return null;
  const name = procedure.slice(ENVIRONMENT_SETUP_PROCEDURE_PREFIX.length);
  return Object.hasOwn(environmentSetupAgentOperations, name)
    ? environmentSetupAgentOperations[name as keyof typeof environmentSetupAgentOperations]
    : null;
}

type WorkerManagementMarker = true | { readonly path: string };

type WorkerManagementPathOf<Name extends string, Operation> = Operation extends {
  readonly workerManagement: true;
}
  ? Name
  : Operation extends { readonly workerManagement: { readonly path: infer Path extends string } }
    ? Path
    : never;

type WorkerManagedPaths<Operations> = {
  [Name in keyof Operations & string]: WorkerManagementPathOf<Name, Operations[Name]>;
}[keyof Operations & string];

export type CloudAgentManagementPath =
  | WorkerManagedPaths<typeof scopedChildOperations>
  | WorkerManagedPaths<typeof environmentSetupChildOperations>;

export type CloudAgentManagementProcedure = {
  readonly base: string;
  readonly kind: 'query' | 'mutation';
};

function workerManagementPath(
  name: string,
  operation: { readonly workerManagement?: WorkerManagementMarker }
): string | null {
  const marker = operation.workerManagement;
  if (marker === undefined) return null;
  return marker === true ? name : marker.path;
}

function collectManagementProcedures(
  operations: Record<
    string,
    { readonly kind: 'query' | 'mutation'; readonly workerManagement?: WorkerManagementMarker }
  >
): [string, CloudAgentManagementProcedure][] {
  const procedures: [string, CloudAgentManagementProcedure][] = [];
  for (const [name, operation] of Object.entries(operations)) {
    const path = workerManagementPath(name, operation);
    if (path !== null) procedures.push([path, { base: name, kind: operation.kind }]);
  }
  return procedures;
}

/**
 * The worker management routes have their base authority procedure and kind
 * derived from the canonical child-operation registries, so a management path
 * can never drift from the procedure the authority actually permits.
 */
export const cloudAgentManagementProcedures = Object.fromEntries([
  ...collectManagementProcedures(scopedChildOperations),
  ...collectManagementProcedures(environmentSetupChildOperations),
]) as Record<CloudAgentManagementPath, CloudAgentManagementProcedure>;

function managementOperation(base: string): { readonly schema: z.ZodObject } {
  if (Object.hasOwn(scopedChildOperations, base)) {
    return scopedChildOperations[base as keyof typeof scopedChildOperations];
  }
  if (Object.hasOwn(environmentSetupChildOperations, base)) {
    return environmentSetupChildOperations[base as keyof typeof environmentSetupChildOperations];
  }
  throw new Error('Cloud Agent management procedure has no operation schema');
}

/**
 * Extracts the child target from a management request using the canonical
 * operation schema fields and validators, so target routing and ID validation
 * cannot drift from the authority registries.
 */
export function parseCloudAgentManagementTarget(
  path: CloudAgentManagementPath,
  rawInput: unknown
): { childSessionId: string; expectedWorktreeId?: string } | undefined {
  const spec = cloudAgentManagementProcedures[path];
  const shape = managementOperation(spec.base).schema.shape as Record<string, z.ZodType>;
  const sessionField =
    'sessionId' in shape
      ? { name: 'sessionId' as const, schema: shape['sessionId'] }
      : 'cloudAgentSessionId' in shape
        ? { name: 'cloudAgentSessionId' as const, schema: shape['cloudAgentSessionId'] }
        : null;
  if (sessionField === null) return undefined;
  const expectedWorktreeSchema = shape['expectedWorktreeId'];
  const parsed = z
    .object({
      [sessionField.name]: sessionField.schema,
      ...(expectedWorktreeSchema === undefined
        ? {}
        : { expectedWorktreeId: expectedWorktreeSchema }),
    })
    .passthrough()
    .safeParse(rawInput);
  if (!parsed.success) return undefined;
  const data = parsed.data as Record<string, unknown>;
  const childSessionId = data[sessionField.name];
  if (typeof childSessionId !== 'string') return undefined;
  const expectedWorktreeId = data['expectedWorktreeId'];
  return {
    childSessionId,
    ...(typeof expectedWorktreeId === 'string' ? { expectedWorktreeId } : {}),
  };
}

function isModelsListProcedure(procedure: string): boolean {
  return procedure === MODELS_LIST_PROCEDURE;
}

function isCloudEnvironmentsListProcedure(procedure: string): boolean {
  return procedure === CLOUD_ENVIRONMENTS_LIST_PROCEDURE;
}

export function isCloudAgentFolderProcedure(procedure: string): boolean {
  return procedure.startsWith(WORKSPACE_FOLDER_PROCEDURE_PREFIX);
}

type JsonSchema = Record<string, unknown>;
type ZodObjectSchema = z.ZodObject;
type ExtendedSchema<Schema extends ZodObjectSchema, Field extends z.ZodType> =
  Schema extends z.ZodObject<infer Shape> ? z.ZodObject<Shape & { organizationId: Field }> : never;
type FolderPersonalSchema<Schema extends ZodObjectSchema> = ExtendedSchema<
  Schema,
  z.ZodLiteral<null>
>;
type FolderOrganizationSchema<Schema extends ZodObjectSchema> = ExtendedSchema<Schema, z.ZodString>;
type OrganizationAdvertisedJsonSchema = JsonSchema & {
  properties: {
    organizationId: { const: string };
    [key: string]: unknown;
  };
};
type AdvertisedSchemaVariants = {
  personal: JsonSchema;
  organization: OrganizationAdvertisedJsonSchema;
};

const ORGANIZATION_ID_PLACEHOLDER = '__cloud_agent_organization_id__';

function scopedProcedures(
  prefix: 'cloudAgentNext' | 'organizations.cloudAgentNext',
  organization: boolean,
  environmentSetup: boolean
): readonly string[] {
  return [
    ...Object.keys(scopedChildOperations)
      .filter(name => isRepositoryListProcedureAllowed(name, organization))
      .map(name => `${prefix}.${name}`),
    MODELS_LIST_PROCEDURE,
    CLOUD_ENVIRONMENTS_LIST_PROCEDURE,
    ...Object.keys(scopedFolderOperations),
    ...(environmentSetup
      ? [
          `${prefix}.getEgressAudit`,
          ...Object.keys(environmentSetupAgentOperations).map(name =>
            environmentSetupProcedure(name as keyof typeof environmentSetupAgentOperations)
          ),
        ]
      : []),
  ];
}

const personalProcedures = scopedProcedures('cloudAgentNext', false, false);
const personalSetupProcedures = scopedProcedures('cloudAgentNext', false, true);
const organizationProcedures = scopedProcedures('organizations.cloudAgentNext', true, false);
const organizationSetupProcedures = scopedProcedures('organizations.cloudAgentNext', true, true);
const personalProcedureSet: ReadonlySet<string> = new Set(personalProcedures);
const personalSetupProcedureSet: ReadonlySet<string> = new Set(personalSetupProcedures);
const organizationProcedureSet: ReadonlySet<string> = new Set(organizationProcedures);
const organizationSetupProcedureSet: ReadonlySet<string> = new Set(organizationSetupProcedures);

function authorityProcedureSet(authority: CloudAgentAuthority): ReadonlySet<string> {
  const organization = authority.organizationId !== null;
  const environmentSetup = Boolean(authority.environmentSetup);
  if (organization) {
    return environmentSetup ? organizationSetupProcedureSet : organizationProcedureSet;
  }
  return environmentSetup ? personalSetupProcedureSet : personalProcedureSet;
}

function toAdvertisedJsonSchema(
  schema: ZodObjectSchema,
  organizationIdField: z.ZodType
): JsonSchema {
  return z.toJSONSchema(schema.extend({ organizationId: organizationIdField }), { io: 'input' });
}

function toOrganizationAdvertisedJsonSchema(
  schema: ZodObjectSchema
): OrganizationAdvertisedJsonSchema {
  return toAdvertisedJsonSchema(
    schema,
    z.literal(ORGANIZATION_ID_PLACEHOLDER)
  ) as OrganizationAdvertisedJsonSchema;
}

function advertisedSchemaVariants(schema: ZodObjectSchema): AdvertisedSchemaVariants {
  return {
    personal: toAdvertisedJsonSchema(schema, z.never().optional()),
    organization: toOrganizationAdvertisedJsonSchema(schema),
  };
}

const modelsListValidationSchema = modelsListInputSchema.optional();
const cloudEnvironmentsListValidationSchema = cloudEnvironmentsListInputSchema.extend({
  organizationId: z.string().min(1).optional(),
});

const prepareSessionValidationSchema = scopedPrepareSessionSchema
  .extend({ organizationId: z.string().min(1).optional() })
  .refine(
    input =>
      [
        input.githubRepo,
        input.gitlabProject,
        input.bitbucketRepo,
        input.publicRepoUrl,
        input.stackOnWorktreeId,
      ].filter(value => value !== undefined).length === 1,
    { message: 'Choose exactly one repository source or stack target' }
  )
  .refine(input => input.stackOnWorktreeId === undefined || input.upstreamBranch === undefined, {
    message: 'A stacked workspace cannot use an upstream branch',
    path: ['upstreamBranch'],
  });

const nonFolderValidationSchemas = new Map<object, ZodObjectSchema>();
for (const operation of [
  ...Object.values(scopedChildOperations),
  ...Object.values(environmentSetupChildOperations),
]) {
  nonFolderValidationSchemas.set(
    operation,
    operation.schema.extend({ organizationId: z.string().min(1).optional() })
  );
}

const folderValidationSchemas = new Map<
  object,
  { personal: ZodObjectSchema; organization: ZodObjectSchema }
>();
for (const operation of Object.values(scopedFolderOperations)) {
  folderValidationSchemas.set(operation, {
    personal: operation.schema.extend({ organizationId: z.literal(null) }),
    organization: operation.schema.extend({ organizationId: z.string().min(1) }),
  });
}

const modelsListAdvertisedSchema = z.toJSONSchema(modelsListInputSchema, { io: 'input' });
const cloudEnvironmentsListAdvertisedSchemas = advertisedSchemaVariants(
  cloudEnvironmentsListInputSchema
);
const prepareSessionPlainAdvertisedSchemas = advertisedSchemaVariants(
  scopedPrepareSessionSchema.omit({ verificationOf: true })
);
const prepareSessionSetupAdvertisedSchemas = advertisedSchemaVariants(
  scopedPrepareSessionSchema.omit({ verificationOf: true, requestedEnvironment: true })
);

const environmentSetupAdvertisedSchemas = new Map<object, JsonSchema>();
for (const operation of Object.values(environmentSetupAgentOperations)) {
  const jsonSchema = z.toJSONSchema(operation.schema, { io: 'input' });
  const properties = { ...(jsonSchema.properties as Record<string, unknown>) };
  delete properties['runId'];
  const required = jsonSchema.required?.filter(key => key !== 'runId');
  environmentSetupAdvertisedSchemas.set(operation, {
    ...jsonSchema,
    properties,
    required: required ?? [],
  });
}

const nonFolderAdvertisedSchemas = new Map<object, AdvertisedSchemaVariants>();
for (const operation of [
  ...Object.values(scopedChildOperations),
  ...Object.values(environmentSetupChildOperations),
]) {
  nonFolderAdvertisedSchemas.set(operation, advertisedSchemaVariants(operation.schema));
}

const folderAdvertisedSchemas = new Map<object, AdvertisedSchemaVariants>();
for (const operation of Object.values(scopedFolderOperations)) {
  folderAdvertisedSchemas.set(operation, {
    personal: toAdvertisedJsonSchema(operation.schema, z.literal(null)),
    organization: toOrganizationAdvertisedJsonSchema(operation.schema),
  });
}

function instantiateAdvertisedSchema(
  variants: AdvertisedSchemaVariants,
  organizationId: string | null
): JsonSchema {
  if (organizationId === null) return structuredClone(variants.personal);
  const schema = structuredClone(variants.organization);
  schema.properties.organizationId.const = organizationId;
  return schema;
}

function precomputedSchemaFor<Schema extends ZodObjectSchema>(
  schemas: Map<object, ZodObjectSchema>,
  operation: object
): Schema {
  const schema = schemas.get(operation);
  if (!schema) throw new Error('Cloud Agent authority does not permit this procedure');
  return schema as unknown as Schema;
}

/**
 * The procedure prefix and the request's organizationId must both name the
 * authority's organization. The environment catalog procedure is shared by
 * personal and organization scope (it has no organizations.* mirror), so only its
 * organizationId is scope-bearing.
 */
function assertAuthorityOrganization(
  authority: CloudAgentAuthority,
  procedure: string,
  organizationId: string | null | undefined
): void {
  const organizationProcedure = procedure.startsWith('organizations.');
  if (
    (!isCloudAgentFolderProcedure(procedure) &&
      !isCloudEnvironmentsListProcedure(procedure) &&
      organizationProcedure !== (authority.organizationId !== null)) ||
    (organizationId ?? null) !== authority.organizationId
  ) {
    throw new Error('Cloud Agent launch exceeds its authority');
  }
}

export function cloudAgentNextProcedurePrefix(
  authority: CloudAgentAuthority
): 'cloudAgentNext' | 'organizations.cloudAgentNext' {
  return authority.organizationId === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
}

export function cloudAgentScopedProcedure(
  authority: CloudAgentAuthority,
  procedure: string
): string {
  if (
    isModelsListProcedure(procedure) ||
    isCloudEnvironmentsListProcedure(procedure) ||
    isCloudAgentFolderProcedure(procedure)
  ) {
    return procedure;
  }
  return `${cloudAgentNextProcedurePrefix(authority)}.${procedure}`;
}

export function cloudAgentAuthorityProcedures(authority: CloudAgentAuthority): string[] {
  const organization = authority.organizationId !== null;
  const environmentSetup = Boolean(authority.environmentSetup);
  const procedures = organization
    ? environmentSetup
      ? organizationSetupProcedures
      : organizationProcedures
    : environmentSetup
      ? personalSetupProcedures
      : personalProcedures;
  return [...procedures];
}

export function cloudAgentAuthorityProcedureKind(procedure: string): 'query' | 'mutation' {
  if (isModelsListProcedure(procedure) || isCloudEnvironmentsListProcedure(procedure)) {
    return 'query';
  }
  const environmentSetupOperation = environmentSetupAgentOperation(procedure);
  if (environmentSetupOperation) return environmentSetupOperation.kind;
  return scopedOperation(procedure).kind;
}

export function cloudAgentAuthorityInputSchema(
  authority: CloudAgentAuthority,
  procedure = cloudAgentAuthorityProcedure(authority)
): Record<string, unknown> {
  if (!authorityProcedureSet(authority).has(procedure)) {
    throw new Error('Cloud Agent launch exceeds its authority');
  }
  if (isModelsListProcedure(procedure)) {
    return structuredClone(modelsListAdvertisedSchema);
  }
  if (isCloudEnvironmentsListProcedure(procedure)) {
    return instantiateAdvertisedSchema(
      cloudEnvironmentsListAdvertisedSchemas,
      authority.organizationId
    );
  }
  const environmentSetupOperation = environmentSetupAgentOperation(procedure);
  if (environmentSetupOperation) {
    const schema = environmentSetupAdvertisedSchemas.get(environmentSetupOperation);
    if (!schema) throw new Error('Cloud Agent launch exceeds its authority');
    return structuredClone(schema);
  }
  if (procedure === cloudAgentAuthorityProcedure(authority)) {
    const variants = authority.environmentSetup
      ? prepareSessionSetupAdvertisedSchemas
      : prepareSessionPlainAdvertisedSchemas;
    return instantiateAdvertisedSchema(variants, authority.organizationId);
  }
  const operation = scopedOperation(procedure);
  const variants = isCloudAgentFolderProcedure(procedure)
    ? folderAdvertisedSchemas.get(operation)
    : nonFolderAdvertisedSchemas.get(operation);
  if (!variants) throw new Error('Cloud Agent launch exceeds its authority');
  return instantiateAdvertisedSchema(variants, authority.organizationId);
}

export function cloudAgentAuthorityProcedure(authority: CloudAgentAuthority) {
  return cloudAgentScopedProcedure(
    authority,
    cloudAgentScopedProcedureNames.childOperations.prepareSession
  );
}

function validatePrepareSessionRequest(scope: CloudAgentAuthority, input: unknown) {
  const request = prepareSessionValidationSchema.parse(input);
  assertAuthorityOrganization(scope, cloudAgentAuthorityProcedure(scope), request.organizationId);
  if (request.bitbucketRepo !== undefined && scope.organizationId === null) {
    throw new Error('Bitbucket requires an organization Cloud Agent workspace');
  }
  const environment = request.requestedEnvironment;
  const verification = request.verificationOf;
  if (
    (verification !== undefined && environment === undefined) ||
    (scope.environmentSetup && environment !== undefined && verification === undefined)
  ) {
    throw new Error('Cloud Agent launch exceeds its authority');
  }
  if (environment !== undefined && verification !== undefined) {
    const claim = scope.environmentSetup;
    if (!claim || environment.id !== claim.environmentId || verification.runId !== claim.runId) {
      throw new Error('Cloud Agent launch exceeds its authority');
    }
  }
  return request;
}

export function validateCloudAgentAuthorityRequest(
  authority: unknown,
  procedure: string,
  input: unknown,
  nowSeconds = Math.floor(Date.now() / 1000)
) {
  const scope = CloudAgentAuthoritySchema.parse(authority);
  if (scope.expiresAt <= nowSeconds || !authorityProcedureSet(scope).has(procedure)) {
    throw new Error('Cloud Agent authority does not permit this procedure');
  }
  if (isModelsListProcedure(procedure)) {
    return modelsListValidationSchema.parse(input);
  }
  if (isCloudEnvironmentsListProcedure(procedure)) {
    const request = cloudEnvironmentsListValidationSchema.parse(input);
    assertAuthorityOrganization(scope, procedure, request.organizationId);
    return request;
  }
  if (procedure.startsWith(ENVIRONMENT_SETUP_PROCEDURE_PREFIX)) {
    const claim = scope.environmentSetup;
    const environmentSetupOperation = environmentSetupAgentOperation(procedure);
    if (!claim || !environmentSetupOperation) {
      throw new Error('Cloud Agent authority does not permit this procedure');
    }
    const request = environmentSetupOperation.schema.parse(input);
    if (request.runId !== claim.runId) {
      throw new Error('Cloud Agent launch exceeds its authority');
    }
    return request;
  }
  if (procedure === cloudAgentAuthorityProcedure(scope)) {
    return validatePrepareSessionRequest(scope, input);
  }
  const operation = scopedOperation(procedure);
  if (isCloudAgentFolderProcedure(procedure)) {
    const variants = folderValidationSchemas.get(operation);
    if (!variants) throw new Error('Cloud Agent authority does not permit this procedure');
    const schema =
      scope.organizationId === null
        ? (variants.personal as unknown as FolderPersonalSchema<typeof operation.schema>)
        : (variants.organization as unknown as FolderOrganizationSchema<typeof operation.schema>);
    const request = schema.parse(input);
    assertAuthorityOrganization(scope, procedure, request.organizationId);
    return request;
  }
  const schema = precomputedSchemaFor<
    ExtendedSchema<typeof operation.schema, z.ZodOptional<z.ZodString>>
  >(nonFolderValidationSchemas, operation);
  const request = schema.parse(input);
  assertAuthorityOrganization(scope, procedure, request.organizationId);
  return request;
}

export function isCloudAgentAuthorityHttpPathAllowed(
  authority: CloudAgentAuthority,
  pathname: string | undefined
): boolean {
  if (authority.expiresAt <= Math.floor(Date.now() / 1000)) return false;
  if (pathname === '/api/user') return true;
  if (!pathname?.startsWith('/api/trpc/')) return false;
  const paths = pathname.slice('/api/trpc/'.length).split(',');
  const allowed = authorityProcedureSet(authority);
  return paths.length > 0 && paths.every(path => allowed.has(path));
}
