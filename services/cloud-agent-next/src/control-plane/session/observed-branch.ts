import { sameRepositoryIdentity } from '@kilocode/cloud-agent-profile';
import { repoFullNameFromGitUrl } from '@kilocode/worker-utils/git-url';
import { launchRepositoryIdentity } from '../../session/environment-launch.js';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import type { ControlPlaneRouteSpec } from '../../shared/control-plane-protocol.js';
import { sessionWorkspace } from './workspace-roots.js';

/** The branch and repository a completed turn reported. */
export type ObservedBranch = { branch: string; repoFullName?: string };

/**
 * Whether a turn's observed checkout may become the session's observed branch.
 * A code-review checkout uses a synthetic ref, and a stacked workspace owns its
 * working branch: checking out the base for inspection is not a branch change
 * that its workspace row may mirror.
 */
export function shouldAdoptObservedBranch(metadata: SessionMetadata): boolean {
  if (metadata.workspace === undefined) return false;
  if (metadata.identity.createdOnPlatform === 'code-review') return false;
  if (metadata.repository?.baseBranch !== undefined) return false;
  return true;
}

/**
 * The launch repository's full name. A V2 environment names it on the launch
 * member; a single-repository session takes it from the repository.
 */
export function launchRepoFullName(metadata: SessionMetadata): string | undefined {
  const repository = metadata.repository;
  if (repository === undefined) return undefined;
  const launch = launchRepositoryIdentity(repository);
  const member =
    launch === undefined
      ? undefined
      : metadata.environment?.repositories?.find(candidate =>
          sameRepositoryIdentity(candidate.identity, launch)
        );
  if (member !== undefined) return member.repoFullName;
  if (repository.type === 'github') return repository.repo;
  if (repository.type === 'gitlab') return repoFullNameFromGitUrl(repository.url, repository.url);
  return undefined;
}

/** Whether the observation belongs to the launch repository. */
export function isLaunchObservation(
  metadata: SessionMetadata,
  observation: ObservedBranch
): boolean {
  if (observation.repoFullName === undefined) return true;
  const launch = launchRepoFullName(metadata);
  if (launch === undefined) return true;
  return observation.repoFullName.toLowerCase() === launch.toLowerCase();
}

/**
 * The registration spec after adoption. A roots route updates the matching
 * repository's root and leaves every other root alone. A route without roots
 * carries its one repository at the route level and is updated only for the
 * launch repository.
 */
export function nextRegistrationSpecForObservedBranch(
  spec: ControlPlaneRouteSpec,
  observation: ObservedBranch,
  launch: boolean
): ControlPlaneRouteSpec {
  if (spec.roots !== undefined) {
    const observed = observation.repoFullName?.toLowerCase();
    return {
      ...spec,
      roots: spec.roots.map(root =>
        root.repoFullName.toLowerCase() === observed
          ? { ...root, branch: observation.branch, branchMode: 'observed' as const }
          : root
      ),
    };
  }
  return launch ? { ...spec, branch: observation.branch, branchMode: 'observed' } : spec;
}

/**
 * The registration spec after a switch back to the repository default branch on
 * a session that configures no branch. The launch root returns to
 * `branchMode: 'default'`, so the next preparation resolves the remote default
 * instead of trusting a possibly stale local branch.
 */
export function nextRegistrationSpecForDefaultBranch(
  spec: ControlPlaneRouteSpec,
  metadata: SessionMetadata
): ControlPlaneRouteSpec {
  if (spec.roots !== undefined) {
    const launch = launchRepoFullName(metadata)?.toLowerCase();
    if (launch === undefined) return spec;
    return {
      ...spec,
      roots: spec.roots.map(root => {
        if (root.repoFullName.toLowerCase() !== launch) return root;
        const { branch: _branch, ...rest } = root;
        return { ...rest, branchMode: 'default' as const };
      }),
    };
  }
  const { branch: _branch, ...rest } = spec;
  return { ...rest, branchMode: 'default' };
}

/**
 * The registration spec after the agent switches back to the branch the
 * session configures. Only the launch root changes; its branch and checkout
 * mode return to what preparation derives without an observation.
 */
export function nextRegistrationSpecForConfiguredBranch(
  spec: ControlPlaneRouteSpec,
  metadata: SessionMetadata
): ControlPlaneRouteSpec {
  const cleared =
    metadata.workspace?.observedBranchName === undefined
      ? metadata
      : (() => {
          const { observedBranchName: _observed, ...workspace } = metadata.workspace;
          return { ...metadata, workspace };
        })();
  const configured = cleared.workspace?.branchName ?? cleared.workspace?.generatedBranchName;
  if (configured === undefined) return spec;
  if (spec.roots !== undefined) {
    const launch = launchRepoFullName(cleared)?.toLowerCase();
    if (launch === undefined) return spec;
    // Take the launch root from the workspace layout itself: it resolves the
    // branch and mode for the configured branch, including the hosted and
    // stacked cases, rather than re-deriving them here.
    const restored = sessionWorkspace(cleared, spec.git).roots?.find(
      root => root.repoFullName.toLowerCase() === launch
    );
    if (restored === undefined) return spec;
    return {
      ...spec,
      roots: spec.roots.map(root => {
        if (root.repoFullName.toLowerCase() !== launch) return root;
        const { branchMode: _branchMode, ...rest } = root;
        return {
          ...rest,
          branch: restored.branch ?? configured,
          ...(restored.branchMode === undefined ? {} : { branchMode: restored.branchMode }),
        };
      }),
    };
  }
  // A single-repository route follows the attach payload's rule: the session's
  // own generated branch (held in `branchName`) checks out in `working` mode,
  // while a branch the user requested stays explicit. Without this, an unpushed
  // generated branch is treated as a requested branch and the resume fails.
  const mode =
    cleared.workspace?.branchName === configured && cleared.repository?.upstreamBranch === undefined
      ? ('working' as const)
      : undefined;
  const { branchMode: _branchMode, ...rest } = spec;
  return { ...rest, branch: configured, ...(mode === undefined ? {} : { branchMode: mode }) };
}
