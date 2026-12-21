import { z } from 'zod';
import {
  CLOUD_AGENT_SESSION_ID_PATTERN,
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  isWorkspaceAnchorSessionId,
  MESSAGE_ID_PATTERN,
  sessionIdSchema,
  toolDisplayModeSchema,
  workspaceAnchorSessionId,
  WORKSPACE_SESSION_ID_PREFIX,
} from '@kilocode/session-ingest-contracts';
import { AttachmentsSchema } from './cloud-agent-attachments';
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

const repositoryName = z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/);
const repositoryPlatform = z.enum(['github', 'gitlab', 'bitbucket']);
const childTarget = z.object({ cloudAgentSessionId: cloudAgentSessionIdSchema }).strict();
const childSessionTarget = z.object({ sessionId: cloudAgentSessionIdSchema }).strict();
const discoveryInput = z.object({ forceRefresh: z.boolean().optional() }).strict();
const nativeId = z.string().min(1).max(256);
const branchOperationInput = childTarget.extend({
  baseBranch: z.string().min(1).max(256).optional(),
  upstreamSha: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
    .optional(),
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
    githubRepo: repositoryName.optional(),
    gitlabProject: z
      .string()
      .regex(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/)
      .optional(),
    bitbucketRepo: z
      .object({ fullName: repositoryName, workspaceUuid: z.uuid(), repositoryUuid: z.uuid() })
      .strict()
      .optional(),
    publicRepoUrl: z.url({ protocol: /^https$/ }).optional(),
    model: z.string().min(1).max(200),
    mode: z.enum(['code', 'plan', 'debug', 'orchestrator', 'ask', 'build', 'architect']),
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
export const MODELS_LIST_PROCEDURE = 'models.list';
const modelsListInputSchema = z.object({}).strict();
// The environment catalog route is shared by personal and organization scope
// (there is no organizations.* mirror), so authority binding is enforced here.
export const CLOUD_ENVIRONMENTS_LIST_PROCEDURE = 'cloudEnvironments.list';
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
    schema: childSessionTarget.extend({
      kiloSessionId: sessionIdSchema.optional(),
      messageId: nativeId,
      partId: nativeId,
      callId: nativeId.optional(),
    }),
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
  listGitHubRepositories: { kind: 'query', schema: discoveryInput },
  listGitLabRepositories: { kind: 'query', schema: discoveryInput },
  listBitbucketRepositories: { kind: 'query', schema: discoveryInput },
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
        contentLength: z
          .number()
          .int()
          .positive()
          .max(20 * 1024 * 1024),
        extension: z
          .string()
          .regex(/^[a-z0-9]{1,16}$/)
          .optional(),
      })
      .strict(),
  },
  releasePendingUploads: {
    kind: 'mutation',
    schema: z.object({ objectKeys: z.array(z.string().min(1).max(1024)).min(1).max(5) }).strict(),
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

const WORKSPACE_FOLDER_PROCEDURE_PREFIX = 'workspaceFolders.';
const scopedFolderOperations = {
  'workspaceFolders.list': { kind: 'query', schema: z.object({}).strict() },
  // The scoped MCP gate asks whether the workspace still holds a live sidebar
  // grant. It shares the folder procedures' organization pinning and is the only
  // folder path that answers a visibility question instead of touching folders.
  'workspaceFolders.grantStatus': { kind: 'query', schema: z.object({}).strict() },
  'workspaceFolders.moveWorktree': {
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

function isModelsListProcedure(procedure: string): boolean {
  return procedure === MODELS_LIST_PROCEDURE;
}

function isCloudEnvironmentsListProcedure(procedure: string): boolean {
  return procedure === CLOUD_ENVIRONMENTS_LIST_PROCEDURE;
}

function isFolderProcedure(procedure: string): boolean {
  return procedure.startsWith(WORKSPACE_FOLDER_PROCEDURE_PREFIX);
}

export function cloudAgentAuthorityIsFolderProcedure(procedure: string): boolean {
  return isFolderProcedure(procedure);
}

/**
 * The tRPC path for one of the authority's base procedures. Folder, model,
 * environment-catalog, and environment-setup procedures are shared across
 * scopes and stay unprefixed; every other scoped operation lives under the
 * authority's personal or organization prefix derived from the canonical
 * registry.
 */
export function cloudAgentAuthorityProcedurePath(
  authority: CloudAgentAuthority,
  procedure: string
): string {
  if (
    isFolderProcedure(procedure) ||
    isCloudEnvironmentsListProcedure(procedure) ||
    isModelsListProcedure(procedure) ||
    procedure.startsWith(ENVIRONMENT_SETUP_PROCEDURE_PREFIX)
  ) {
    return procedure;
  }
  return `${cloudAgentNextProcedurePrefix(authority)}.${procedure}`;
}

/**
 * The organizationId field the advertised schema shows a caller. A folder
 * procedure and an organization authority both pin the authority's own
 * organization; a personal authority outside folders refuses the field.
 */
function advertisedOrganizationIdField(authority: CloudAgentAuthority, folder: boolean) {
  if (folder || authority.organizationId !== null) {
    return z.literal(authority.organizationId);
  }
  return z.never().optional();
}

/**
 * The organizationId field the validator parses. It parses permissively so that
 * assertAuthorityOrganization owns the refusal and reports it with the authority
 * error rather than a schema message. A folder procedure pins the value, because
 * the folder body names the organization it belongs to.
 */
function requestOrganizationIdField(authority: CloudAgentAuthority, folder: boolean) {
  if (folder) {
    return z.literal(authority.organizationId);
  }
  return z.string().min(1).optional();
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
    (!isFolderProcedure(procedure) &&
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

export function cloudAgentAuthorityProcedures(authority: CloudAgentAuthority): string[] {
  const prefix = cloudAgentNextProcedurePrefix(authority);
  return [
    ...Object.keys(scopedChildOperations)
      .filter(name => name !== 'listBitbucketRepositories' || authority.organizationId !== null)
      .map(name => `${prefix}.${name}`),
    MODELS_LIST_PROCEDURE,
    CLOUD_ENVIRONMENTS_LIST_PROCEDURE,
    ...Object.keys(scopedFolderOperations),
    ...(authority.environmentSetup
      ? [
          `${prefix}.getEgressAudit`,
          ...Object.keys(environmentSetupAgentOperations).map(name =>
            environmentSetupProcedure(name as keyof typeof environmentSetupAgentOperations)
          ),
        ]
      : []),
  ];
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
  if (!cloudAgentAuthorityProcedures(authority).includes(procedure)) {
    throw new Error('Cloud Agent launch exceeds its authority');
  }
  if (isModelsListProcedure(procedure)) {
    return z.toJSONSchema(modelsListInputSchema, { io: 'input' });
  }
  if (isCloudEnvironmentsListProcedure(procedure)) {
    return z.toJSONSchema(
      cloudEnvironmentsListInputSchema.extend({
        organizationId: advertisedOrganizationIdField(authority, false),
      }),
      { io: 'input' }
    );
  }
  const environmentSetupOperation = environmentSetupAgentOperation(procedure);
  if (environmentSetupOperation) {
    const jsonSchema = z.toJSONSchema(environmentSetupOperation.schema, { io: 'input' });
    const properties = { ...jsonSchema.properties };
    delete properties['runId'];
    const required = jsonSchema.required?.filter(key => key !== 'runId');
    return { ...jsonSchema, properties, required: required ?? [] };
  }
  const operationSchema =
    procedure === cloudAgentAuthorityProcedure(authority)
      ? scopedPrepareSessionSchema.omit({
          verificationOf: true,
          ...(authority.environmentSetup ? { requestedEnvironment: true as const } : {}),
        })
      : scopedOperation(procedure).schema;
  return z.toJSONSchema(
    operationSchema.extend({
      organizationId: advertisedOrganizationIdField(authority, isFolderProcedure(procedure)),
    }),
    { io: 'input' }
  );
}

export function cloudAgentAuthorityProcedure(authority: CloudAgentAuthority) {
  return `${cloudAgentNextProcedurePrefix(authority)}.prepareSession`;
}

function validatePrepareSessionRequest(scope: CloudAgentAuthority, input: unknown) {
  const request = scopedPrepareSessionSchema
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
    })
    .parse(input);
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
  if (scope.expiresAt <= nowSeconds || !cloudAgentAuthorityProcedures(scope).includes(procedure)) {
    throw new Error('Cloud Agent authority does not permit this procedure');
  }
  if (isModelsListProcedure(procedure)) {
    return modelsListInputSchema.optional().parse(input);
  }
  if (isCloudEnvironmentsListProcedure(procedure)) {
    const request = cloudEnvironmentsListInputSchema
      .extend({ organizationId: requestOrganizationIdField(scope, false) })
      .parse(input);
    assertAuthorityOrganization(scope, procedure, request.organizationId);
    return request;
  }
  if (procedure.startsWith(ENVIRONMENT_SETUP_PROCEDURE_PREFIX)) {
    const claim = scope.environmentSetup;
    const environmentSetupOperation = environmentSetupAgentOperation(procedure);
    if (!claim || !environmentSetupOperation) {
      throw new Error('Cloud Agent authority does not permit this procedure');
    }
    return environmentSetupOperation.schema.extend({ runId: z.literal(claim.runId) }).parse(input);
  }
  if (procedure === cloudAgentAuthorityProcedure(scope)) {
    return validatePrepareSessionRequest(scope, input);
  }
  const operation = scopedOperation(procedure);
  const request = operation.schema
    .extend({ organizationId: requestOrganizationIdField(scope, isFolderProcedure(procedure)) })
    .parse(input);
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
  const allowed = cloudAgentAuthorityProcedures(authority);
  return paths.length > 0 && paths.every(path => allowed.includes(path));
}
