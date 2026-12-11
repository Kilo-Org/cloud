import { repositoryLeaf, sameRepositoryIdentity } from '@kilocode/cloud-agent-profile';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import { launchRepositoryIdentity, memberCloneUrl } from '../../session/environment-launch.js';
import type {
  ControlPlaneRouteGit,
  ControlPlaneWorkspaceRoot,
} from '../../shared/control-plane-protocol.js';
import {
  environmentWorkspace,
  isMultiRepositoryEnvironment,
  ISOLATED_CONTAINER_WORKSPACE_PATH,
} from '../../shared/environment-workspace.js';
import { getControlPlaneSessionDirectory } from '../../workspace.js';

/**
 * Whether a root runs on the session's generated `kilo/<slug>` branch, rather
 * than on a branch somebody requested. A requested branch must exist on the
 * remote. A generated one is created when the remote has none, so only it is
 * checked out in `working` mode. A root with no branch at all keeps the
 * repository's default branch (`default` mode) and creates nothing.
 */
export function rootBranchMode(
  branch: string | undefined,
  generatedBranch: string | undefined,
  observedBranch?: string
): 'working' | 'default' | 'observed' | undefined {
  if (branch === undefined) return 'default';
  if (observedBranch !== undefined && branch === observedBranch) return 'observed';
  if (generatedBranch !== undefined && branch === generatedBranch) return 'working';
  return undefined;
}

/**
 * The shared checkout layout for route preparation and worktree capture.
 */
export function sessionWorkspaceLayout(metadata: SessionMetadata, sessionDirectory?: string) {
  // Sandbox v1 prepares the worktree before any chat registers. Use the directory
  // recorded at adoption even when the sandbox key has a standalone session prefix.
  const adoptedDirectory =
    metadata.identity.createdOnPlatform === 'sandbox-v1' && metadata.workspace?.worktreeId
      ? metadata.workspace.workspacePath
      : undefined;
  // A multi-repository environment is laid out under `/workspace`, which the
  // sandbox-v1 spec records as its directory. The layout function derives the
  // same cwd from the isolated root, so the adopted directory is not passed.
  const directory =
    sessionDirectory ??
    (adoptedDirectory !== undefined && isMultiRepositoryEnvironment(metadata.environment)
      ? ISOLATED_CONTAINER_WORKSPACE_PATH
      : adoptedDirectory) ??
    getControlPlaneSessionDirectory({
      workspacePath: metadata.workspace?.workspacePath,
      sandboxId: metadata.workspace?.sandboxId,
      sandboxKind: metadata.workspace?.sandboxKind,
      orgId: metadata.identity.orgId,
      userId: metadata.identity.userId,
      sessionId: metadata.identity.sessionId,
    });
  const hosted = metadata.hostedGitHubRepositories;
  if (hosted) {
    const generatedBranch = metadata.workspace?.generatedBranchName;
    if (generatedBranch === undefined)
      throw new Error('Hosted workspace is missing its generated branch');
    return environmentWorkspace({
      sessionDirectory: directory,
      environment: {
        repositories: [hosted.primary, ...hosted.additional].map(({ id, fullName }) => ({
          id,
          identity: { platform: 'github' as const, repoFullName: fullName },
          repoFullName: fullName,
          leaf: repositoryLeaf(fullName),
          branch:
            id === hosted.primary.id
              ? (metadata.workspace?.observedBranchName ??
                metadata.workspace?.branchName ??
                metadata.repository?.upstreamBranch ??
                generatedBranch)
              : generatedBranch,
        })),
      },
      isLaunch: member => member.id === hosted.primary.id,
    });
  }
  const launch =
    metadata.repository === undefined ? undefined : launchRepositoryIdentity(metadata.repository);
  // The observed branch takes the launch repository on restore/resume. Other
  // environment repositories keep the branch the environment or client gave
  // them.
  const observedBranch = metadata.workspace?.observedBranchName;
  const environment =
    observedBranch !== undefined && metadata.environment?.repositories !== undefined
      ? {
          ...metadata.environment,
          repositories: metadata.environment.repositories.map(member =>
            launch !== undefined && sameRepositoryIdentity(member.identity, launch)
              ? { ...member, branch: observedBranch }
              : member
          ),
        }
      : metadata.environment;
  return environmentWorkspace({
    sessionDirectory: directory,
    environment,
    isLaunch: member => launch !== undefined && sameRepositoryIdentity(member.identity, launch),
  });
}

export function sessionWorkspace(
  metadata: SessionMetadata,
  launchGit: ControlPlaneRouteGit | undefined
): { directory: string; roots?: ControlPlaneWorkspaceRoot[] } {
  const workspace = sessionWorkspaceLayout(metadata);
  const generatedBranch = metadata.workspace?.generatedBranchName;
  const observedBranch = metadata.workspace?.observedBranchName;
  const requestedBranch = metadata.repository?.upstreamBranch;
  const baseBranch = metadata.repository?.baseBranch;
  const baseSha = metadata.repository?.baseSha;
  const roots = workspace.roots.flatMap((root): ControlPlaneWorkspaceRoot[] => {
    const { repository } = root;
    if (repository === null) return [];
    const url = root.launch && launchGit ? launchGit.url : memberCloneUrl(repository);
    const mode = root.launch
      ? metadata.hostedGitHubRepositories &&
        requestedBranch !== undefined &&
        observedBranch === undefined
        ? undefined
        : rootBranchMode(repository.branch, generatedBranch, observedBranch)
      : rootBranchMode(repository.branch, generatedBranch);
    return [
      {
        directory: root.directory,
        repoFullName: repository.repoFullName,
        git: { url, platform: repository.identity.platform },
        branch: repository.branch,
        ...(mode ? { branchMode: mode } : {}),
        // Only the launch repository keeps the branch the user asked for, for
        // the auto-commit main/master guard.
        ...(root.launch && requestedBranch !== undefined ? { requestedBranch } : {}),
        // A stacked base names a branch of the launch repository only.
        ...(root.launch && baseBranch !== undefined ? { baseBranch } : {}),
        ...(root.launch && baseSha !== undefined ? { baseSha } : {}),
      },
    ];
  });
  return { directory: workspace.cwd, ...(roots.length > 0 ? { roots } : {}) };
}
