import { z } from 'zod';

/**
 * Runtime-neutral Sandbox v1 public wire contracts shared by the SDK and the
 * Worker. This module depends only on `zod` and must stay free of workspace
 * imports so `@kilocode/sandbox` builds standalone.
 */

export const SANDBOX_V1_SCOPES = {
  read: 'cloud-agent-next:sandboxes.v1.read',
  use: 'cloud-agent-next:sandboxes.v1.use',
  config: 'cloud-agent-next:sandboxes.v1.config',
} as const;
export type SandboxV1Scope = (typeof SANDBOX_V1_SCOPES)[keyof typeof SANDBOX_V1_SCOPES];
export const SANDBOX_V1_SCOPE_VALUES = Object.values(SANDBOX_V1_SCOPES) as unknown as readonly [
  SandboxV1Scope,
  ...SandboxV1Scope[],
];

/** The clean public provider vocabulary of the `/v1` API. */
export const SANDBOX_V1_PUBLIC_PROVIDERS = ['aws-ec2', 'kilo-managed'] as const;
export type SandboxV1PublicProvider = (typeof SANDBOX_V1_PUBLIC_PROVIDERS)[number];
/** A sandbox read can still name the retired `vercel` provider. */
export const SANDBOX_V1_STORED_PROVIDERS = ['aws-ec2', 'vercel', 'kilo-managed'] as const;
export type SandboxV1StoredProvider = (typeof SANDBOX_V1_STORED_PROVIDERS)[number];
export const SANDBOX_V1_SIZES = ['small', 'medium', 'large'] as const;
export type SandboxV1Size = (typeof SANDBOX_V1_SIZES)[number];
export const SANDBOX_V1_STATUSES = [
  'starting',
  'running',
  'stopping',
  'stopped',
  'unreachable',
  'unknown',
  'failed',
  'deleted',
] as const;
export const SANDBOX_V1_PERSISTENCE_MODES = ['durable', 'ephemeral'] as const;
export const SANDBOX_V1_WORKSPACE_MODES = ['blank', 'repository', 'environment'] as const;
export const SANDBOX_V1_DELETION_STATES = ['active', 'deleting', 'deleted'] as const;
export const SANDBOX_V1_REPOSITORY_PLATFORMS = ['github', 'gitlab', 'bitbucket'] as const;
export type SandboxV1RepositoryPlatform = (typeof SANDBOX_V1_REPOSITORY_PLATFORMS)[number];
export const SANDBOX_V1_REPOSITORY_POLICY = 'isolated-read-only' as const;
export const SANDBOX_V1_PROCESS_SIGNALS = ['TERM', 'KILL', 'INT'] as const;

export const SANDBOX_V1_IDLE_TIMEOUT_MIN_SECONDS = 60;
export const SANDBOX_V1_IDLE_TIMEOUT_MAX_SECONDS = 1_800;
export const SANDBOX_V1_MAX_REPOSITORIES = 100;
export const SANDBOX_V1_MAX_BRANCH_LENGTH = 256;

export const sandboxV1ProviderSchema = z.enum(SANDBOX_V1_PUBLIC_PROVIDERS);
export const sandboxV1StoredProviderSchema = z.enum(SANDBOX_V1_STORED_PROVIDERS);
export const sandboxV1SizeSchema = z.enum(SANDBOX_V1_SIZES);
export const sandboxV1StatusSchema = z.enum(SANDBOX_V1_STATUSES);
export const sandboxV1PersistenceSchema = z.enum(SANDBOX_V1_PERSISTENCE_MODES);
export const sandboxV1WorkspaceModeSchema = z.enum(SANDBOX_V1_WORKSPACE_MODES);
export const sandboxV1DeletionStateSchema = z.enum(SANDBOX_V1_DELETION_STATES);
export const sandboxV1RepositoryPlatformSchema = z.enum(SANDBOX_V1_REPOSITORY_PLATFORMS);
export const sandboxV1RepositoryPolicySchema = z.literal(SANDBOX_V1_REPOSITORY_POLICY);
export const sandboxV1ProcessSignalSchema = z.enum(SANDBOX_V1_PROCESS_SIGNALS);

/** Shared repository selection fields, wrapped strictly by the Worker and loosely by the SDK. */
export const sandboxV1RepositoryFields = {
  platform: sandboxV1RepositoryPlatformSchema,
  fullName: z
    .string()
    .min(3)
    .max(500)
    .regex(
      /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/,
      'expected a repository path with at least owner/name'
    )
    .refine(
      value => value.split('/').every(segment => segment !== '.' && segment !== '..'),
      'repository path segments must not be . or ..'
    ),
  branch: z.string().min(1).max(SANDBOX_V1_MAX_BRANCH_LENGTH).optional(),
} as const;

/**
 * The buffered `/exec` result fields. `timedOut` is a boolean on the HTTP wire
 * result; the SDK overrides it to nullable for disconnect recovery through
 * process polling, where timeout state is unknown.
 */
export const sandboxV1ExecResultFields = {
  pid: z.string().min(1),
  exitCode: z.int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
  truncated: z.boolean(),
} as const;
