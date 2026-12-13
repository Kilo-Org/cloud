import {
  ENVIRONMENT_SETUP_LIMITS,
  loadEnvironmentForSandbox,
  mergeRequiredHosts,
  ProfileNotFoundError,
  type EnvironmentForSession,
  type EnvironmentOwner,
  type EnvironmentReference,
  type EnvironmentSandboxRepository,
  type EnvironmentForSandboxResolution,
  type MergeProfileConfigurationArgs,
  type MergeProfileConfigurationResult,
} from '@kilocode/cloud-agent-profile';
import {
  allocationSupportsMultiRepository,
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import { egressDomainSchema } from '@kilocode/worker-utils/egress-allowlist';
import type { WorkerDb } from '@kilocode/db/client';
import type { SessionEnvironmentReference } from '../environment-build/reference.js';
import { sessionReferenceOf } from '../environment-build/reference.js';
import {
  awsNetworkSecretReferences,
  recordEnvironmentSecretRead,
} from '../environment-secret-reads.js';
import type { ControlPlaneWorkspaceRoot } from '../shared/control-plane-protocol.js';
import {
  environmentWorkspace,
  ISOLATED_CONTAINER_WORKSPACE_PATH,
} from '../shared/environment-workspace.js';
import { isRetiredSandboxAllocation } from '../sandbox-selection.js';
import type { V1Provider, V1ResolvedPlacement, V1Size } from './admission.js';
import { PROVIDER_SIZES } from './admission.js';
import { conflict, forbidden, invalid, unavailable } from './errors.js';
import type { Env } from '../types.js';
import type { CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';
import { getWorktreeWorkspacePath } from '../workspace.js';

/** One repository a caller names on a create, before it is resolved. */
export type SandboxRepositoryInput = {
  platform: 'github' | 'gitlab' | 'bitbucket';
  fullName: string;
  branch?: string;
};

/** One repository the Worker resolves, with the environment's canonical clone URL. */
export type SandboxRepositoryRequest = SandboxRepositoryInput & { cloneUrl?: string | null };

/** The authenticated caller of one `/v1` create or chat attachment. */
export type SandboxPrincipal = { userId: string; orgId: string | null };

export type SandboxEnvironment = {
  environment: EnvironmentForSession;
  repositories: EnvironmentSandboxRepository[];
};

/**
 * The side effects a layer resolution needs from the Worker. Tests provide their
 * own; the route supplies the real Git token service, default-branch lookup,
 * environment loader and explicit-only profile merge.
 */
export type SandboxLayerDeps = {
  principal: SandboxPrincipal;
  /** The environment of this owner, or null when it does not exist or is not owned. */
  loadEnvironment(environmentId: string): Promise<SandboxEnvironment | null>;
  resolvePlacement(input: { provider?: V1Provider; size?: V1Size }): Promise<V1ResolvedPlacement>;
  mergeProfile(args: MergeProfileConfigurationArgs): Promise<MergeProfileConfigurationResult>;
  resolveGitCredential(repository: SandboxRepositoryRequest): Promise<SandboxGitCredential>;
  resolveDefaultBranch(
    repository: SandboxRepositoryRequest,
    credential: SandboxGitCredential
  ): Promise<string>;
  decryptSecrets(encrypted: Record<string, unknown>): Promise<Record<string, string>>;
};

/** The Git token of one repository and, for GitLab, the instance that minted it. */
export type SandboxGitCredential = {
  token: string;
  instanceUrl?: string;
};

export type SandboxLayerInput = {
  /** The workspace identity whose directory a non-environment sandbox uses. */
  worktreeId: CloudAgentWorktreeId;
  provider?: V1Provider;
  size?: V1Size;
  /**
   * The provider a prior registration already fixed. It constrains the choice
   * but is not the caller's placement, so the environment's saved allocation may
   * still supply the size.
   */
  requiredProvider?: V1Provider;
  /** The already adopted placement of a workspace that must not be re-placed. */
  placement?: V1ResolvedPlacement;
  environmentId?: string;
  profileId?: string;
  repositories?: readonly SandboxRepositoryInput[];
};

/** One repository a sandbox prepares, with the branch it checks out. */
export type SandboxLayerRepository = { fullName: string; branch: string };

export type SandboxLayers = {
  mode: 'blank' | 'repository' | 'environment';
  directory: string;
  provider: V1Provider;
  allocation: SandboxAllocation;
  binding: V1ResolvedPlacement['binding'];
  egressMode?: 'allowlist' | 'unrestricted';
  egressAllowlist?: string[];
  environment: SessionEnvironmentReference | null;
  environmentSetupCommandCount: number;
  profileId: string | null;
  repositories: SandboxLayerRepository[];
  /** The launch repository: the environment's first member, or the one named repository. */
  git: { url: string; platform: 'github' | 'gitlab' } | null;
  /** The repositories of a multi-repository environment. */
  roots: ControlPlaneWorkspaceRoot[] | null;
  /** The merged plaintext environment variables, secrets included. */
  env: Record<string, string> | undefined;
  /** The merged encrypted network-secret references for the egress proxy. */
  networkSecrets: Record<string, unknown> | undefined;
  setupCommands: string[];
  startCommands: string[];
  /** The Git token for `git`, when the launch repository is cloned. */
  launchCredential: string | null;
  /** Per-repository Git credentials for a multi-repository workspace. */
  hostCredentials: Array<{ url: string; token: string; platform: 'github' | 'gitlab' }>;
};

export function environmentOwner(principal: SandboxPrincipal): EnvironmentOwner {
  return principal.orgId === null
    ? { type: 'user', id: principal.userId }
    : { type: 'organization', id: principal.orgId };
}

/** The platform a clone and its credential use; Bitbucket is refused for now. */
function supportedPlatform(repository: { platform: SandboxRepositoryInput['platform'] }) {
  if (repository.platform === 'bitbucket') {
    throw invalid(
      'unsupported_repository_platform',
      'Bitbucket repositories are not supported by the sandbox API yet'
    );
  }
  return repository.platform;
}

/** The display path of one canonical clone URL, as the Sandbox DO reads it back. */
export function fullNameOfCloneUrl(url: string): string {
  return new URL(url).pathname.slice(1).replace(/\.git$/, '');
}

/** The credential-free clone URL of one repository. */
export function cloneUrlOf(repository: {
  platform: 'github' | 'gitlab';
  fullName: string;
  cloneUrl?: string | null;
}): string {
  if (repository.platform === 'gitlab') {
    return repository.cloneUrl ?? `https://gitlab.com/${repository.fullName}`;
  }
  return `https://github.com/${repository.fullName}`;
}

/**
 * The environment's saved allocation as one provider and size this API offers.
 * A retired allocation is skipped, so the default placement applies. Any other
 * allocation the API cannot express is refused instead of silently running on
 * another instance.
 */
function placementOfSavedAllocation(
  saved: string
): { provider: V1Provider; size: V1Size } | undefined {
  const allocation = sandboxAllocationSchema.safeParse(saved);
  if (allocation.success && isRetiredSandboxAllocation(allocation.data)) return undefined;
  for (const provider of Object.keys(PROVIDER_SIZES) as V1Provider[]) {
    for (const [size, allocation] of Object.entries(PROVIDER_SIZES[provider])) {
      if (allocation === saved) return { provider, size: size as V1Size };
    }
  }
  throw invalid(
    'unsupported_environment_allocation',
    'The environment uses a sandbox allocation this API cannot request; specify provider and size'
  );
}

/**
 * The saved egress policy of an environment, plus the hosts its secondary pinned
 * repositories clone from. The launch URL host is already compiled into every
 * sandbox policy, but a secondary self-hosted GitLab root is neither in the
 * environment's saved allowlist nor the launch URL, so it must be listed here or
 * the root cannot clone.
 */
function environmentEgress(
  environment: EnvironmentForSession,
  repositories: readonly ResolvedRepository[]
): {
  egressMode?: 'allowlist' | 'unrestricted';
  egressAllowlist?: string[];
} {
  if (environment.egressMode !== 'allowlist') return {};
  const repositoryHosts = repositories.map(repository => {
    const host = URL.canParse(repository.cloneUrl)
      ? new URL(repository.cloneUrl).hostname
      : undefined;
    const parsed = host === undefined ? null : egressDomainSchema.safeParse(host);
    if (parsed === null || !parsed.success) {
      throw invalid(
        'invalid_repository',
        'The repository host cannot be added to the sandbox allowlist'
      );
    }
    return parsed.data;
  });
  const allowlist =
    mergeRequiredHosts(environment.egressAllowlist ?? [], [
      ...(environment.egressRequiredHosts ?? []),
      ...repositoryHosts,
    ]) ?? [];
  if (allowlist.length > ENVIRONMENT_SETUP_LIMITS.MAX_EFFECTIVE_ALLOWLIST) {
    throw invalid(
      'egress_allowlist_too_large',
      "The environment's allowlist and required hosts together exceed 100 hostnames"
    );
  }
  return { egressMode: 'allowlist', egressAllowlist: allowlist };
}

/** One repository to clone, as the environment or the caller named it. */
type RepositorySource = {
  platform: SandboxRepositoryInput['platform'];
  fullName: string;
  cloneUrl: string | null;
  branch?: string;
};

/**
 * Applies the caller's branch overrides to the environment's repositories. An
 * entry that names a repository the environment does not contain is refused, so
 * a create never adds a repository the environment did not authorize.
 */
function environmentRepositorySources(
  environment: SandboxEnvironment,
  requested: readonly SandboxRepositoryInput[] | undefined
): RepositorySource[] {
  const overrides = new Map<string, string | undefined>();
  for (const repository of requested ?? []) {
    const match = environment.repositories.find(
      candidate => candidate.repoFullName.toLowerCase() === repository.fullName.toLowerCase()
    );
    if (match === undefined) {
      throw invalid(
        'repositories_not_in_environment',
        `The environment does not contain the repository ${repository.fullName}`
      );
    }
    if (match.identity.platform !== repository.platform) {
      throw invalid(
        'invalid_repository',
        `The repository ${repository.fullName} is not a ${repository.platform} repository`
      );
    }
    if (overrides.has(match.repoFullName.toLowerCase())) {
      throw invalid(
        'invalid_repository',
        `The repository ${repository.fullName} is listed more than once`
      );
    }
    overrides.set(match.repoFullName.toLowerCase(), repository.branch);
  }
  return environment.repositories.map(repository => ({
    platform: repository.identity.platform,
    fullName: repository.repoFullName,
    cloneUrl: repository.cloneUrl,
    branch: overrides.get(repository.repoFullName.toLowerCase()),
  }));
}

type ResolvedRepository = {
  platform: 'github' | 'gitlab';
  fullName: string;
  cloneUrl: string;
  branch: string;
  credential: string;
};

async function resolveRepositories(
  deps: SandboxLayerDeps,
  sources: readonly RepositorySource[]
): Promise<ResolvedRepository[]> {
  const resolved: ResolvedRepository[] = [];
  for (const source of sources) {
    const platform = supportedPlatform(source);
    const request: SandboxRepositoryRequest = {
      platform,
      fullName: source.fullName,
      cloneUrl: source.cloneUrl,
      ...(source.branch === undefined ? {} : { branch: source.branch }),
    };
    const resolvedCredential = await deps.resolveGitCredential(request);
    const branch = source.branch ?? (await deps.resolveDefaultBranch(request, resolvedCredential));
    resolved.push({
      platform,
      fullName: source.fullName,
      cloneUrl: cloneUrlOf({ platform, fullName: source.fullName, cloneUrl: source.cloneUrl }),
      branch,
      credential: resolvedCredential.token,
    });
  }
  return resolved;
}

type ResolvedProfile = MergeProfileConfigurationResult & {
  envVars: Record<string, string>;
};

/**
 * The authorized profile merge of one resolution: the explicit profile over the
 * environment layer. It decrypts nothing, so a caller that needs only the
 * network-secret references never reads an ordinary environment secret.
 */
async function mergeProfileLayers(
  deps: SandboxLayerDeps,
  input: Pick<SandboxLayerInput, 'profileId'>,
  environment: EnvironmentForSession | undefined
): Promise<MergeProfileConfigurationResult | undefined> {
  if (environment === undefined && input.profileId === undefined) return undefined;
  try {
    // A sandbox resolves profiles explicitly: only the profile it names is
    // layered. No repository binding and no default profile may contribute,
    // because a sandbox may only run the profile its caller chose.
    return await deps.mergeProfile({
      ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
      owner: environmentOwner(deps.principal),
      ...(deps.principal.orgId === null ? {} : { userId: deps.principal.userId }),
      ...(environment === undefined ? {} : { environment: environment.layer }),
    });
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      throw forbidden('profile_access_denied', 'The profile is unavailable to this account');
    }
    throw error;
  }
}

async function resolveProfile(
  deps: SandboxLayerDeps,
  input: Pick<SandboxLayerInput, 'profileId'>,
  environment: EnvironmentForSession | undefined
): Promise<ResolvedProfile | undefined> {
  const merged = await mergeProfileLayers(deps, input, environment);
  if (merged === undefined) return undefined;
  const encrypted = merged.encryptedSecrets ?? {};
  let secrets: Record<string, string>;
  try {
    secrets = Object.keys(encrypted).length === 0 ? {} : await deps.decryptSecrets(encrypted);
  } catch {
    throw unavailable(
      'environment_secrets_unavailable',
      'The environment secrets are unavailable',
      2
    );
  }
  return {
    ...merged,
    envVars: { ...(merged.envVars ?? {}), ...secrets },
  };
}

/**
 * The environment a `/v1` sandbox is created from, proven owned by the caller.
 * An AWS network secret read records the marker the cleanup honors, then reads
 * the environment again so a concurrent cleanup or edit cannot hand this create
 * a reference that no longer exists.
 */
export async function loadSandboxEnvironment(
  env: Pick<Env, 'ENVIRONMENT_BUILD'>,
  db: WorkerDb,
  owner: EnvironmentOwner,
  environmentId: string
): Promise<SandboxEnvironment | null> {
  const loaded = environmentFromLoad(await loadEnvironmentForSandbox(db, { owner, environmentId }));
  if (loaded === null) return null;
  return await protectEnvironmentSecrets(
    {
      env,
      reload: async id =>
        environmentFromLoad(await loadEnvironmentForSandbox(db, { owner, environmentId: id })),
    },
    owner,
    loaded
  );
}

/** The launchable environment of one by-id load, or the refusal the caller decides. */
export function environmentFromLoad(
  loaded: EnvironmentForSandboxResolution
): SandboxEnvironment | null {
  if (loaded.status === 'not-found') return null;
  if (loaded.status === 'draft') {
    throw invalid('environment_not_ready', 'The environment is a draft and cannot be launched');
  }
  return { environment: loaded.environment, repositories: loaded.repositories };
}

export type EnvironmentSecretProtection = {
  env: Pick<Env, 'ENVIRONMENT_BUILD'>;
  reload(environmentId: string): Promise<SandboxEnvironment | null>;
};

/**
 * The fail-closed AWS secret-read protection. The marker must commit before the
 * reference is accepted, and the environment read again must still name the same
 * parameters; otherwise the create refuses instead of starting with a reference
 * the cleanup may already have deleted. The refreshed read is the one the caller
 * uses, so an edit between the two loads is not pinned stale.
 */
export async function protectEnvironmentSecrets(
  deps: EnvironmentSecretProtection,
  owner: EnvironmentOwner,
  environment: SandboxEnvironment
): Promise<SandboxEnvironment> {
  const before = awsNetworkSecretReferences(environment.environment.layer);
  if (before === '[]') return environment;
  try {
    await recordEnvironmentSecretRead(
      deps.env,
      owner,
      environment.environment.reference.environmentId
    );
  } catch {
    throw unavailable(
      'environment_secret_protection_unavailable',
      'The environment secret protection could not be recorded; retry',
      2
    );
  }
  const refreshed = await deps.reload(environment.environment.reference.environmentId);
  if (refreshed === null || awsNetworkSecretReferences(refreshed.environment.layer) !== before) {
    throw conflict(
      'environment_changed',
      'The environment changed while the sandbox was being prepared; retry'
    );
  }
  return refreshed;
}

/**
 * Whether a sandbox's pinned environment is still the environment the caller
 * owns. Its revision advances on every configuration change, so an equal
 * revision means the values a chat merges are the ones the sandbox was created
 * with.
 */
export function samePinnedEnvironment(
  pinned: SessionEnvironmentReference,
  current: EnvironmentReference
): boolean {
  return (
    pinned.environmentId === current.environmentId &&
    pinned.owner.type === current.owner.type &&
    pinned.owner.id === current.owner.id &&
    pinned.configurationRevision === current.configurationRevision
  );
}

/**
 * The environment a chat on a pinned sandbox may merge: its current row at the
 * pinned reference, or a clear refusal when it was removed or changed.
 */
export async function loadChatEnvironment(
  env: Pick<Env, 'ENVIRONMENT_BUILD'>,
  db: WorkerDb,
  owner: EnvironmentOwner,
  pinned: SessionEnvironmentReference
): Promise<SandboxEnvironment> {
  const loaded = await loadSandboxEnvironment(env, db, owner, pinned.environmentId);
  if (loaded === null) {
    throw conflict('environment_unavailable', 'The environment of this sandbox no longer exists');
  }
  if (!samePinnedEnvironment(pinned, loaded.environment.reference)) {
    throw conflict(
      'environment_changed',
      'The environment changed after this sandbox was created; create a new sandbox'
    );
  }
  return loaded;
}

/** The caller's environment, or the refusal a caller without access receives. */
async function layerEnvironment(
  deps: SandboxLayerDeps,
  environmentId: string | undefined
): Promise<SandboxEnvironment | undefined> {
  if (environmentId === undefined) return undefined;
  const environment = await deps.loadEnvironment(environmentId);
  if (environment === null) {
    throw forbidden('environment_access_denied', 'The environment is unavailable to this account');
  }
  return environment;
}

/**
 * The network-secret references a sleeping sandbox renews its grants from: only
 * the environment and the explicit profile that hold them. It resolves no
 * repository and mints no Git credential, so a wake of a verified disk neither
 * waits for a clone nor fails when a repository is unavailable.
 */
export async function resolveSandboxNetworkSecrets(
  deps: SandboxLayerDeps,
  input: { environmentId: string | undefined; profileId: string | undefined }
): Promise<Record<string, unknown> | undefined> {
  const environment = await layerEnvironment(deps, input.environmentId);
  const merged = await mergeProfileLayers(
    deps,
    { profileId: input.profileId },
    environment?.environment
  );
  return merged?.networkSecrets;
}

/**
 * Resolves everything one `/v1` sandbox create records: the environment and
 * profile layers, the repositories and their branches, the placement and egress,
 * and the values its first preparation runs with. Every failure is a definitive
 * `/v1` refusal; nothing here writes.
 */
export async function resolveSandboxLayers(
  deps: SandboxLayerDeps,
  input: SandboxLayerInput
): Promise<SandboxLayers> {
  const environment = await layerEnvironment(deps, input.environmentId);
  const sources =
    environment === undefined
      ? (input.repositories ?? []).map(repository => ({
          platform: repository.platform,
          fullName: repository.fullName,
          cloneUrl: null,
          branch: repository.branch,
        }))
      : environmentRepositorySources(environment, input.repositories);
  if (environment === undefined && sources.length > 1) {
    throw invalid('unsupported_repositories', 'One repository per sandbox is supported');
  }
  for (const source of sources) supportedPlatform(source);

  // A caller that pins the placement, or names a provider or a size, has placed
  // the sandbox. The environment's saved allocation is a default for callers
  // that name neither, so an allocation this API cannot express never overrides
  // an explicit placement or pair. A start or an adopted retry passes only the
  // pinned placement, so it must never translate the saved allocation.
  const explicitPlacement =
    input.placement !== undefined || input.provider !== undefined || input.size !== undefined;
  const savedAllocation =
    explicitPlacement || environment?.environment.sandboxAllocation == null
      ? undefined
      : placementOfSavedAllocation(environment.environment.sandboxAllocation);
  // The saved allocation describes one provider. It can supply the size only
  // when the provider a registration already fixed is that provider.
  const savedPlacement =
    savedAllocation !== undefined &&
    input.requiredProvider !== undefined &&
    savedAllocation.provider !== input.requiredProvider
      ? undefined
      : savedAllocation;
  const provider = input.requiredProvider ?? input.provider ?? savedPlacement?.provider;
  const size = input.size ?? savedPlacement?.size;
  const placement =
    input.placement ??
    (await deps.resolvePlacement({
      ...(provider === undefined ? {} : { provider }),
      ...(size === undefined ? {} : { size }),
    }));

  const repositories = environment?.environment.layer.repositories;
  if (repositories !== undefined && !allocationSupportsMultiRepository(placement.allocation)) {
    throw invalid(
      'unsupported_allocation',
      'A multi-repository environment cannot run on the shared sandbox'
    );
  }
  const profile = await resolveProfile(deps, input, environment?.environment);
  // The provider stores the final merged secrets: a profile may add a secret or
  // override the environment's representation. Validate before any registration.
  const secretError = networkSecretProviderError(
    placement.provider === 'kilo-managed' ? 'cloudflare-containers' : 'aws-ec2',
    profile?.networkSecrets
  );
  if (secretError !== null) throw invalid('invalid_network_secrets', secretError);

  const resolved = await resolveRepositories(deps, sources);

  let environmentReference: SessionEnvironmentReference | null = null;
  // Adoption requires the identity-derived worktree path for a sandbox that
  // does not run an environment. An environment sandbox uses the build layout
  // below, which is where its snapshot checks out.
  let directory = getWorktreeWorkspacePath(
    deps.principal.orgId ?? undefined,
    deps.principal.userId,
    input.worktreeId
  );
  // A workspace root of a V2 environment always carries the branch to clone.
  // A member without an explicit branch uses the branch resolved for its
  // repository, so the sandbox layer never receives a root without one.
  let roots: Array<ControlPlaneWorkspaceRoot & { branch: string }> | null = null;
  let environmentSetupCommandCount = 0;
  if (environment !== undefined) {
    const [first] = resolved;
    if (first === undefined) {
      throw invalid('invalid_environment', 'The environment has no repository to clone');
    }
    const [launch] = environment.repositories;
    environmentReference = sessionReferenceOf(environment.environment.reference, {
      generatedBranch: first.branch,
      launch: launch?.identity ?? { platform: 'github', repoFullName: first.fullName },
      launchBranch: first.branch,
      requested: resolved.map(repository => ({
        repoFullName: repository.fullName,
        branch: repository.branch,
      })),
    });
    const workspace = environmentWorkspace({
      sessionDirectory: ISOLATED_CONTAINER_WORKSPACE_PATH,
      environment: environmentReference,
    });
    directory = workspace.cwd;
    environmentSetupCommandCount = environment.environment.layer.setupCommands?.length ?? 0;
    if (repositories !== undefined) {
      roots = workspace.roots.flatMap(root => {
        const member = root.repository;
        if (member === null) return [];
        const repository = resolved.find(
          candidate => candidate.fullName.toLowerCase() === member.repoFullName.toLowerCase()
        );
        if (repository === undefined) {
          throw invalid('invalid_environment', 'The environment has no repository to clone');
        }
        return [
          {
            directory: root.directory,
            repoFullName: member.repoFullName,
            git: { url: repository.cloneUrl, platform: repository.platform },
            branch: member.branch ?? repository.branch,
          },
        ];
      });
    }
  }
  const launchRepository = resolved[0];
  // The environment's first repository is its launch member. A multi-repository
  // environment records it as the launch `git` and as one of the roots, so a
  // chat's route authorizes against the same member the preparation checked out.
  const git =
    launchRepository === undefined
      ? null
      : { url: launchRepository.cloneUrl, platform: launchRepository.platform };
  return {
    mode:
      environment !== undefined ? 'environment' : resolved.length === 0 ? 'blank' : 'repository',
    directory,
    provider: placement.provider,
    allocation: placement.allocation,
    binding: placement.binding,
    ...(environment === undefined
      ? {}
      : environmentEgress(environment.environment, resolved.slice(1))),
    environment: environmentReference,
    environmentSetupCommandCount,
    profileId: profile?.resolvedProfileId ?? input.profileId ?? null,
    repositories:
      roots === null
        ? launchRepository === undefined
          ? []
          : [
              {
                fullName: fullNameOfCloneUrl(launchRepository.cloneUrl),
                branch: launchRepository.branch,
              },
            ]
        : roots.map(root => ({ fullName: root.repoFullName, branch: root.branch })),
    git,
    roots,
    env: profile?.envVars,
    networkSecrets: profile?.networkSecrets,
    setupCommands: profile?.setupCommands ?? [],
    startCommands: profile?.startCommands ?? [],
    launchCredential: launchRepository?.credential ?? null,
    // Every non-launch repository keeps its own token, including several on one
    // host. The wrapper selects the matching record for the root it clones or
    // fetches, so the launch token is never reused for another repository.
    hostCredentials:
      roots === null
        ? []
        : resolved.slice(1).map(repository => ({
            url: repository.cloneUrl,
            token: repository.credential,
            platform: repository.platform,
          })),
  };
}
