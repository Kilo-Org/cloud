import {
  isReservedEnvironmentKey,
  MAX_ENVIRONMENT_KEY_LENGTH,
  MAX_PROFILE_VARS,
} from '@kilocode/app-shared/agent-profile';
export { isReservedEnvironmentKey };

import {
  gitUrlHost,
  parseGitRemoteUrl,
  stripGitSuffix,
} from '@kilocode/app-shared/git-url-project';
import { gitlabProjectPathSchema } from '@kilocode/worker-utils/cloud-agent-authority';
import { parseGitLabCloneUrl } from '@kilocode/worker-utils/gitlab-url';
import { SETUP_SCRIPT_LIMITS } from './setup-script';
import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import type { AadBoundEnvelope } from '@kilocode/encryption';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import type {
  NetworkSecretInput,
  NetworkSecretChange,
  NetworkSecretPolicy,
  NetworkSecrets,
} from '@kilocode/worker-utils/network-secrets';
import { MASKED_SECRET_VALUE, type ProfileOwner } from './types';

export const ENVIRONMENT_SECRET_PLACEHOLDER = '<unchanged>';

/** Owner of a repository environment - exactly one of organization or user. */
export type EnvironmentOwner = ProfileOwner;

export type EnvironmentPlatform = 'github' | 'gitlab' | 'bitbucket';

const repoFullNameSchema = z.string().transform(normalizeRepoFullName).pipe(z.string().min(1));
const gitlabCloneUrlSchema = z.string().transform(normalizeGitlabCloneUrl).pipe(z.string().min(1));
const bitbucketUuidSchema = z.string().trim().pipe(z.uuid()).transform(normalizeBitbucketUuid);

export const environmentRepositoryEntrySchema = z.discriminatedUnion('platform', [
  z.strictObject({ platform: z.literal('github'), repoFullName: repoFullNameSchema }),
  z.strictObject({
    platform: z.literal('gitlab'),
    repoFullName: repoFullNameSchema,
    gitlabCloneUrl: gitlabCloneUrlSchema,
  }),
  z.strictObject({
    platform: z.literal('bitbucket'),
    repoFullName: repoFullNameSchema,
    bitbucketWorkspaceUuid: bitbucketUuidSchema,
    bitbucketRepositoryUuid: bitbucketUuidSchema,
  }),
]);

export type EnvironmentRepositoryEntry = z.infer<typeof environmentRepositoryEntrySchema>;

/**
 * An environment has one setup script. Per-field caps survive every later boundary.
 * Launch input allows 50
 * vars, 128-char keys, 256-char resolved plaintext values, and 20 scripts of
 * 16,000 characters; the control-plane frame allows 8192-char env values, which is why a
 * secret plaintext may be longer than a plaintext var.
 */
export const ENVIRONMENT_LIMITS = {
  MAX_NAME_LENGTH: 100,
  MAX_KEY_LENGTH: MAX_ENVIRONMENT_KEY_LENGTH,
  MAX_PLAINTEXT_VALUE_LENGTH: 256,
  MAX_SECRET_VALUE_LENGTH: 8192,
  MAX_VARS: MAX_PROFILE_VARS,
  MAX_COMMANDS: 1,
  MAX_COMMAND_LENGTH: SETUP_SCRIPT_LIMITS.MAX_LENGTH,
  MAX_REPOSITORIES: 100,
} as const;

export const ENVIRONMENT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The reserved environment-key predicate is owned by
// `@kilocode/app-shared/agent-profile` and re-exported above; this package
// consumes the same canonical declaration as the web, mobile, and Worker code.

export type EnvironmentRepositoryIdentity =
  | { platform: 'github'; repoFullName: string }
  | { platform: 'gitlab'; cloneUrl: string }
  | { platform: 'bitbucket'; workspaceUuid: string; repositoryUuid: string };

/**
 * One repository of a V2 environment as a session sees it: the provider identity
 * used for matching and authorization, the canonical path the clone URL is built
 * from (a Bitbucket identity holds only UUIDs), and the directory the repository
 * checks out at under `/workspace`.
 */
export type EnvironmentReferenceRepository = {
  identity: EnvironmentRepositoryIdentity;
  repoFullName: string;
  leaf: string;
};

/** The identity a V1 environment is created with. */
export type EnvironmentIdentityInput = {
  platform: EnvironmentPlatform;
  repoFullName: string;
  gitlabCloneUrl?: string | null;
  bitbucketWorkspaceUuid?: string | null;
  bitbucketRepositoryUuid?: string | null;
};

/** Normalized identity columns as stored on `cloud_agent_environments`. */
export type EnvironmentIdentityColumns = {
  repo_full_name: string;
  gitlab_clone_url: string | null;
  bitbucket_workspace_uuid: string | null;
  bitbucket_repository_uuid: string | null;
};

type EnvironmentCreateInputBase = {
  /** A caller that must make a retry recoverable preallocates the stored id. */
  id?: string;
  owner: EnvironmentOwner;
  createdByUserId: string;
  name: string;
  plainVars?: Record<string, string>;
  secrets?: Record<string, string>;
  networkSecrets?: NetworkSecretInput[];
  commands?: string[];
  /** Commands run in every session after setup. Not a build input. */
  startCommands?: string[];
  /** Saved sandbox allocation key; null or absent uses the owner's default. */
  sandboxAllocation?: string | null;
  /** Saved network policy; absent keeps the legacy unrestricted behavior. */
  egressMode?: EgressMode;
  /** Additional allowed exact hostnames; requires allowlist mode. */
  egressAllowlist?: string[];
};

/** A V1 environment: one repository, stored in the identity columns. */
export type EnvironmentV1CreateInput = EnvironmentCreateInputBase &
  EnvironmentIdentityInput & { repositories?: never };

/** A V2 environment: one or more repositories, stored in `repositories`. */
export type EnvironmentV2CreateInput = EnvironmentCreateInputBase & {
  repositories: EnvironmentRepositoryEntry[];
  platform?: never;
  repoFullName?: never;
  gitlabCloneUrl?: never;
  bitbucketWorkspaceUuid?: never;
  bitbucketRepositoryUuid?: never;
};

/**
 * Exactly one alternative. A caller that bypasses the types with neither or both
 * gets a bad-request error from `createEnvironment`.
 */
export type EnvironmentCreateInput = EnvironmentV1CreateInput | EnvironmentV2CreateInput;

export type EnvironmentSecretChange =
  | { key: string; value: string }
  | { key: string; delete: true };

export type EnvironmentUpdateInput = {
  owner: EnvironmentOwner;
  environmentId: string;
  name?: string;
  /** Replaces repositories, converting V1 to V2 when needed; absent preserves them. */
  repositories?: EnvironmentRepositoryEntry[];
  plainVars?: Record<string, string>;
  secrets?: EnvironmentSecretChange[];
  networkSecrets?: NetworkSecretChange[];
  commands?: string[];
  /** Replaces the start commands when supplied. Never advances the revision. */
  startCommands?: string[];
  /** Absent keeps the stored allocation; null clears it. */
  sandboxAllocation?: string | null;
  /** Absent keeps the stored policy; a supplied mode replaces it. */
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  /** Replaces the hosts the setup agent requires; absent keeps them. */
  requiredHosts?: string[];
};

/** The primitives a repository environment contributes to a session. */
export type EnvironmentSessionLayer = {
  envVars?: Record<string, string>;
  /** Legacy RSA envelopes, or KMS envelopes bound to their row AAD. */
  encryptedSecrets?: Record<string, AadBoundEnvelope>;
  networkSecrets?: NetworkSecrets;
  setupCommands?: string[];
  /**
   * Commands every session runs after setup, including a session whose
   * environment snapshot already ran the setup commands.
   */
  startCommands?: string[];
  /** Present for a V2 environment only: its repositories. Absence means V1. */
  repositories?: EnvironmentReferenceRepository[];
};

type EnvironmentReferenceBase = {
  environmentId: string;
  owner: EnvironmentOwner;
  configurationRevision: number;
};

/**
 * The authorized identity of the environment a session admitted: who owns it,
 * its repository or repositories, and the configuration revision whose values
 * the session merged. A V1 reference stores `repository`; a V2 reference stores
 * `repositories`. Exactly one alternative.
 */
export type EnvironmentReference = EnvironmentReferenceBase &
  (
    | { repository: EnvironmentRepositoryIdentity; repositories?: never }
    | { repositories: EnvironmentReferenceRepository[]; repository?: never }
  );

/** What session preflight loads for the environment of a session's repository. */
export type EnvironmentForSession = {
  layer: EnvironmentSessionLayer;
  reference: EnvironmentReference;
  /** Saved allocation key, unvalidated; the Worker checks eligibility. */
  sandboxAllocation: string | null;
  /** Saved policy; both null means the legacy unrestricted default. */
  egressMode: EgressMode | null;
  egressAllowlist: string[] | null;
  /** Hosts the setup agent found; always part of an allowlist policy. */
  egressRequiredHosts?: string[];
};

type EnvironmentBuildInputBase = {
  /**
   * The environment's saved network policy. Build admission reads it so the
   * build target skips the same saved defaults as a session of this environment.
   * Present on current readers; old persisted build inputs omit the network policy.
   */
  egressMode?: EgressMode | null;
  egressAllowlist?: string[] | null;
  reference: EnvironmentReference;
  commands: string[];
  plainVars: Record<string, string>;
  /** Legacy RSA envelopes, or KMS envelopes bound to their row AAD. */
  encryptedSecrets: Record<string, AadBoundEnvelope>;
  networkSecrets?: NetworkSecrets;
  /**
   * The environment's saved allocation key, unvalidated. Build admission
   * resolves it with the repository and context settings to pin one target.
   */
  sandboxAllocation: string | null;
};

/**
 * The immutable inputs of one environment build, read consistently from the
 * environment row and its variable rows. Secrets stay encrypted envelopes until
 * the builder needs them. A V1 build stores `repoFullName`, the display path the
 * clone URL is built from. A V2 build stores every repository and has no launch
 * repository. Exactly one alternative.
 */
export type EnvironmentBuildInput = EnvironmentBuildInputBase &
  (
    | { repoFullName: string; repositories?: never }
    | { repositories: EnvironmentReferenceRepository[]; repoFullName?: never }
  );

export type EnvironmentPlainVarResponse = {
  key: string;
  value: string;
  createdAt: string;
  updatedAt: string;
};

export type EnvironmentV1IdentityResponse = {
  platform: EnvironmentPlatform;
  repoFullName: string;
  gitlabCloneUrl: string | null;
  bitbucketWorkspaceUuid: string | null;
  bitbucketRepositoryUuid: string | null;
  repositories?: never;
};

export type EnvironmentV2IdentityResponse = {
  repositories: EnvironmentRepositoryEntry[];
  platform?: never;
  repoFullName?: never;
  gitlabCloneUrl?: never;
  bitbucketWorkspaceUuid?: never;
  bitbucketRepositoryUuid?: never;
};

/** The repository part of a response, V1 or V2. */
export type EnvironmentIdentityResponse =
  | EnvironmentV1IdentityResponse
  | EnvironmentV2IdentityResponse;

/** A V1 response carries the identity scalars; a V2 response carries `repositories`. */
export type EnvironmentResponse = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  plainVars: EnvironmentPlainVarResponse[];
  commands: string[];
  startCommands: string[];
  configurationRevision: number;
  sandboxAllocation: string | null;
  /** Saved policy; both null means the legacy unrestricted default. */
  egressMode: EgressMode | null;
  egressAllowlist: string[] | null;
  egressRequiredHosts: string[];
  /** A draft is invisible to session matching, lists and builds until published. */
  isDraft: boolean;
  /** Secret key names only. Values and envelopes are never returned. */
  secretKeys: string[];
  networkSecrets?: Array<NetworkSecretPolicy & { key: string }>;
} & EnvironmentIdentityResponse;

/** A V1 summary carries the identity scalars; a V2 summary carries `repositories`. */
export type EnvironmentSummary = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  plainVarCount: number;
  secretCount: number;
  commandCount: number;
  configurationRevision: number;
  sandboxAllocation: string | null;
} & EnvironmentIdentityResponse;

/** One repository of an environment, flattened across V1 and V2 storage. */
export type EnvironmentRepositoryMember = {
  platform: EnvironmentPlatform;
  repoFullName: string;
  gitlabCloneUrl: string | null;
  bitbucketWorkspaceUuid: string | null;
  bitbucketRepositoryUuid: string | null;
};

export function environmentRepositoryMemberOf(
  entry: EnvironmentRepositoryEntry
): EnvironmentRepositoryMember {
  return {
    platform: entry.platform,
    repoFullName: entry.repoFullName,
    gitlabCloneUrl: entry.platform === 'gitlab' ? entry.gitlabCloneUrl : null,
    bitbucketWorkspaceUuid: entry.platform === 'bitbucket' ? entry.bitbucketWorkspaceUuid : null,
    bitbucketRepositoryUuid: entry.platform === 'bitbucket' ? entry.bitbucketRepositoryUuid : null,
  };
}

/**
 * The repositories of an environment: the V2 list, or the V1 identity as one
 * repository. A stored environment always has at least one.
 */
export function environmentRepositoryMembers(
  environment: EnvironmentIdentityResponse
): EnvironmentRepositoryMember[] {
  if (environment.repositories !== undefined) {
    return environment.repositories.map(environmentRepositoryMemberOf);
  }
  return [
    {
      platform: environment.platform,
      repoFullName: environment.repoFullName,
      gitlabCloneUrl: environment.gitlabCloneUrl,
      bitbucketWorkspaceUuid: environment.bitbucketWorkspaceUuid,
      bitbucketRepositoryUuid: environment.bitbucketRepositoryUuid,
    },
  ];
}

function badRequest(message: string): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message });
}

export function validateEnvironmentName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > ENVIRONMENT_LIMITS.MAX_NAME_LENGTH) {
    throw badRequest(`Environment name must be 1-${ENVIRONMENT_LIMITS.MAX_NAME_LENGTH} characters`);
  }
  return trimmed;
}

export function assertValidEnvironmentKey(key: string): void {
  if (key.length > ENVIRONMENT_LIMITS.MAX_KEY_LENGTH || !ENVIRONMENT_KEY_PATTERN.test(key)) {
    throw badRequest('Invalid environment variable key');
  }
  if (isReservedEnvironmentKey(key)) {
    throw badRequest(`Reserved environment variable key: ${key}`);
  }
}

export function validateEnvironmentPlainVars(
  vars: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars ?? {})) {
    assertValidEnvironmentKey(key);
    if (value.length > ENVIRONMENT_LIMITS.MAX_PLAINTEXT_VALUE_LENGTH) {
      throw badRequest(
        `Plaintext environment variable values are limited to ${ENVIRONMENT_LIMITS.MAX_PLAINTEXT_VALUE_LENGTH} characters`
      );
    }
    out[key] = value;
  }
  return out;
}

export function validateEnvironmentSecretValue(value: string): string {
  if (value === MASKED_SECRET_VALUE || value === ENVIRONMENT_SECRET_PLACEHOLDER) {
    throw badRequest('A masked placeholder is not a secret value');
  }
  if (value.length > ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH) {
    throw badRequest(
      `Secret values are limited to ${ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH} characters`
    );
  }
  return value;
}

export function validateEnvironmentSecrets(
  secrets: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(secrets ?? {})) {
    assertValidEnvironmentKey(key);
    out[key] = validateEnvironmentSecretValue(value);
  }
  return out;
}

export function validateEnvironmentCommands(
  commands: string[] | undefined,
  kind: 'Setup' | 'Start' = 'Setup'
): string[] {
  const list = commands ?? [];
  if (list.length > ENVIRONMENT_LIMITS.MAX_COMMANDS) {
    throw badRequest(
      `Maximum ${ENVIRONMENT_LIMITS.MAX_COMMANDS} ${kind.toLowerCase()} commands allowed`
    );
  }
  for (const command of list) {
    if (command.length === 0 || command.length > ENVIRONMENT_LIMITS.MAX_COMMAND_LENGTH) {
      throw badRequest(
        `${kind} commands must be 1-${ENVIRONMENT_LIMITS.MAX_COMMAND_LENGTH} characters`
      );
    }
  }
  return [...list];
}

export function validateEnvironmentVarCount(total: number): void {
  if (total > ENVIRONMENT_LIMITS.MAX_VARS) {
    throw badRequest(`Maximum ${ENVIRONMENT_LIMITS.MAX_VARS} variables and secrets allowed`);
  }
}

const uuidSchema = z.uuid();

/** GitHub repository identity is trimmed and lowercased before comparison. */
export function normalizeRepoFullName(repoFullName: string): string {
  return repoFullName.trim().toLowerCase();
}

/** GitLab identity is the clone URL, trimmed before storage. */
export function normalizeGitlabCloneUrl(cloneUrl: string): string {
  return cloneUrl.trim();
}

function normalizeGitlabProjectPath(path: string): string {
  return stripGitSuffix(path.trim().replace(/\/+$/, '')).replace(/\/+$/, '').toLowerCase();
}

function parseGitlabClonePath(cloneUrl: string): string | null {
  const parsed = parseGitRemoteUrl(cloneUrl.trim());
  if (!parsed || parsed.hasEmptySegment) return null;
  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'ssh:' &&
    parsed.protocol !== 'scp'
  ) {
    return null;
  }
  const projectPath = stripGitSuffix(parsed.rawSegments.join('/')).replace(/\/+$/, '');
  return gitlabProjectPathSchema.safeParse(projectPath).success ? projectPath : null;
}

/**
 * Canonical GitLab project path used for identity comparisons: derived from the
 * clone URL when present, falling back to the saved repository name, with any
 * `.git` suffix or trailing slash removed and the path lowercased.
 */
export function gitlabProjectPath(
  repoFullName: string,
  cloneUrl: string | null | undefined
): string {
  const trimmed = cloneUrl?.trim();
  if (!trimmed) {
    return normalizeGitlabProjectPath(repoFullName);
  }
  const clonePath = parseGitlabClonePath(trimmed);
  if (clonePath === null) {
    return normalizeGitlabProjectPath(repoFullName);
  }
  if (gitUrlHost(trimmed) === 'gitlab.com') {
    const parsed = parseGitLabCloneUrl(trimmed);
    return normalizeGitlabProjectPath(parsed.success ? parsed.projectPath : clonePath);
  }
  return normalizeGitlabProjectPath(clonePath);
}

/** Canonical GitLab repository identity key, shared by the server and web. */
export function gitlabRepositoryKey(
  repoFullName: string,
  cloneUrl: string | null | undefined
): string {
  return `gitlab:${gitlabProjectPath(repoFullName, cloneUrl)}`;
}

/**
 * Canonical GitLab clone URL comparison identity: the lowercased host and path,
 * without the scheme, credentials, query, fragment, `.git` suffix or trailing
 * slash. The host stays qualified so different GitLab instances never alias.
 */
export function normalizeGitlabCloneUrlIdentity(cloneUrl: string): string {
  const trimmed = cloneUrl.trim();
  const parsed = parseGitRemoteUrl(trimmed);
  if (parsed) {
    const path = stripGitSuffix(parsed.rawSegments.join('/')).replace(/\/+$/, '');
    return (path === '' ? parsed.host : `${parsed.host}/${path}`).toLowerCase();
  }
  return normalizeGitlabProjectPath(trimmed);
}

/** Bitbucket UUID identity is lowercased before storage and comparison. */
export function normalizeBitbucketUuid(uuid: string): string {
  return uuid.toLowerCase();
}

/**
 * Whether two repository identities name the same repository, after
 * normalization. GitLab compares canonical host and path without regard to case.
 */
export function sameRepositoryIdentity(
  left: EnvironmentRepositoryIdentity,
  right: EnvironmentRepositoryIdentity
): boolean {
  switch (left.platform) {
    case 'github':
      return (
        right.platform === 'github' &&
        normalizeRepoFullName(left.repoFullName) === normalizeRepoFullName(right.repoFullName)
      );
    case 'gitlab':
      return (
        right.platform === 'gitlab' &&
        normalizeGitlabCloneUrlIdentity(left.cloneUrl) ===
          normalizeGitlabCloneUrlIdentity(right.cloneUrl)
      );
    case 'bitbucket':
      return (
        right.platform === 'bitbucket' &&
        normalizeBitbucketUuid(left.workspaceUuid) ===
          normalizeBitbucketUuid(right.workspaceUuid) &&
        normalizeBitbucketUuid(left.repositoryUuid) === normalizeBitbucketUuid(right.repositoryUuid)
      );
  }
}

/**
 * The directory a repository checks out at under `/workspace`: the last path
 * segment of `repoFullName`. A trailing slash gives an empty leaf, which is
 * unsafe.
 */
export function repositoryLeaf(repoFullName: string): string {
  return repoFullName.slice(repoFullName.lastIndexOf('/') + 1);
}

/** The clone URL of a Bitbucket Cloud repository, from its `workspace/slug` name. */
export function bitbucketCloneUrl(repoFullName: string): string {
  return `https://bitbucket.org/${repoFullName}.git`;
}

// An unsafe leaf is one that does not name one ordinary directory directly under
// `/workspace`. These are unsafe:
// - an empty leaf, `.` and `..`;
// - a leaf with a path separator, whitespace, a control character or a non-ASCII
//   character: the allowlist is ASCII letters, digits, `_`, `.` and `-`, which is
//   every character a GitHub, GitLab or Bitbucket repository name uses;
// - a leaf that starts with `-`, which a command could read as an option;
// - `.git`, in any case: a member checked out at `/workspace/.git` would turn the
//   multi-member workspace root into a repository that runs that member's config;
// - a leaf over 255 characters, the longest directory name a file system allows.
// `.github` and similar names stay valid.
const MAX_REPOSITORY_LEAF_LENGTH = 255;
const SAFE_REPOSITORY_LEAF = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

/** Whether a leaf names one ordinary directory under `/workspace`. */
export function isSafeRepositoryLeaf(leaf: string): boolean {
  return (
    leaf.length <= MAX_REPOSITORY_LEAF_LENGTH &&
    leaf !== '.' &&
    leaf !== '..' &&
    leaf.toLowerCase() !== '.git' &&
    SAFE_REPOSITORY_LEAF.test(leaf)
  );
}

export function resolveEnvironmentIdentity(
  input: EnvironmentIdentityInput
): EnvironmentIdentityColumns {
  const repoFullName = normalizeRepoFullName(input.repoFullName);
  if (repoFullName.length === 0) throw badRequest('Repository name is required');

  switch (input.platform) {
    case 'github':
      return {
        repo_full_name: repoFullName,
        gitlab_clone_url: null,
        bitbucket_workspace_uuid: null,
        bitbucket_repository_uuid: null,
      };
    case 'gitlab': {
      const cloneUrl = normalizeGitlabCloneUrl(input.gitlabCloneUrl ?? '');
      if (cloneUrl.length === 0) throw badRequest('GitLab clone URL is required');
      return {
        repo_full_name: repoFullName,
        gitlab_clone_url: cloneUrl,
        bitbucket_workspace_uuid: null,
        bitbucket_repository_uuid: null,
      };
    }
    case 'bitbucket': {
      const workspaceUuid = input.bitbucketWorkspaceUuid?.trim() ?? '';
      const repositoryUuid = input.bitbucketRepositoryUuid?.trim() ?? '';
      if (!uuidSchema.safeParse(workspaceUuid).success) {
        throw badRequest('Bitbucket workspace UUID is required');
      }
      if (!uuidSchema.safeParse(repositoryUuid).success) {
        throw badRequest('Bitbucket repository UUID is required');
      }
      return {
        repo_full_name: repoFullName,
        gitlab_clone_url: null,
        bitbucket_workspace_uuid: normalizeBitbucketUuid(workspaceUuid),
        bitbucket_repository_uuid: normalizeBitbucketUuid(repositoryUuid),
      };
    }
  }
}
