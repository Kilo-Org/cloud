import type {
  ControlPlaneRouteSpec,
  ControlPlaneSessionCredentialsPayload,
} from '../../../src/shared/control-plane-protocol.js';
import { credentialFreeGitUrl } from '../control/git-credentials.js';
import { WrapperBootstrapError } from '../bootstrap-error.js';
import { mapWithConcurrency } from '../utils.js';
import type { WorkspaceInspection } from './workspace-stamp.js';

/** At most this many roots inspect, adopt or clone at once. */
export const RECONCILE_ROOT_CONCURRENCY = 4;

/**
 * The git roots of a route (plan "Wrapper: one workspace model"). A route has
 * one root at its directory, or, for a V2 environment, the roots its frame
 * lists. Every preparation step that touches git runs once for each root; the
 * route directory is the cwd and is not a git root unless it is the only one.
 */

/** One repository checkout, as the one-directory preparation functions take it. */
export type PrepareRoot = {
  directory: string;
  /** Names the repository in a failure and a progress line; absent for a route with one legacy root. */
  repoFullName: string | undefined;
  /**
   * Whether this root shares its route with others. A lone root needs no name
   * in its progress: "Cloning repository" already says which checkout it is.
   */
  namesRepositoryInProgress: boolean;
  /** The route spec narrowed to this root: its directory, remote and branch. */
  spec: ControlPlaneRouteSpec;
};

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The control alias that serves a root's host: the launch repository's own, or
 * the one the grant holds for another host. Without one a root clones with no
 * alias, as a launch repository with no grant does.
 */
export type PrepareCredentials = Pick<
  ControlPlaneSessionCredentialsPayload,
  'git' | 'gitCredentials'
>;

/**
 * The control alias that serves a root: the root's own repository entry first,
 * then the launch repository's token when the hosts match, then the entry for
 * another host. The exact URL match is what gives two repositories on one host
 * their own repository-scoped tokens.
 */
function aliasForRoot(
  rootGit: NonNullable<ControlPlaneRouteSpec['git']>,
  spec: ControlPlaneRouteSpec,
  credentials: PrepareCredentials | undefined
): string | undefined {
  const host = hostOf(rootGit.url);
  if (host === undefined) return undefined;
  const url = credentialFreeGitUrl(rootGit.url);
  const repository = credentials?.gitCredentials?.find(
    entry => credentialFreeGitUrl(entry.url) === url
  );
  if (repository !== undefined) return repository.token;
  if (spec.git && hostOf(spec.git.url) === host) return spec.git.token ?? credentials?.git?.token;
  return credentials?.gitCredentials?.find(entry => hostOf(entry.url) === host)?.token;
}

/**
 * The roots of a route. A frame without `roots` is every V1 frame and any frame
 * an older Worker sent: one root at the route directory, which is what the
 * wrapper always did.
 */
export function prepareRoots(
  spec: ControlPlaneRouteSpec,
  credentials: PrepareCredentials | undefined
): PrepareRoot[] {
  // Each root has its own branch and base; the route's belong to the launch repository.
  const {
    roots,
    branch: _branch,
    requestedBranch: _requestedBranch,
    branchMode: _branchMode,
    baseBranch: _baseBranch,
    baseSha: _baseSha,
    ...route
  } = spec;
  if (roots === undefined) {
    // A private repository prepared without `roots` still needs the offered
    // credential: clone reads `spec.git.token`, so it must be applied here.
    const single =
      spec.git !== undefined &&
      spec.git.token === undefined &&
      credentials?.git?.token !== undefined
        ? { ...spec, git: { ...spec.git, token: credentials.git.token } }
        : spec;
    return [
      {
        directory: spec.directory,
        repoFullName: undefined,
        namesRepositoryInProgress: false,
        spec: single,
      },
    ];
  }
  const namesRepositoryInProgress = roots.length > 1;
  return roots.map(root => {
    const token = aliasForRoot(root.git, spec, credentials);
    return {
      directory: root.directory,
      repoFullName: root.repoFullName,
      namesRepositoryInProgress,
      spec: {
        ...route,
        directory: root.directory,
        branch: root.branch,
        ...(root.requestedBranch ? { requestedBranch: root.requestedBranch } : {}),
        ...(root.branchMode ? { branchMode: root.branchMode } : {}),
        ...(root.baseBranch ? { baseBranch: root.baseBranch } : {}),
        ...(root.baseSha ? { baseSha: root.baseSha } : {}),
        git: {
          url: root.git.url,
          platform: root.git.platform,
          ...(token ? { token } : {}),
          ...(spec.git?.author ? { author: spec.git.author } : {}),
        },
      },
    };
  });
}

/**
 * A git root of a prepared route, for the steps that run after preparation:
 * auto-commit, the diff and recovery. Unlike `PrepareRoot` it needs no clone
 * URL or credential.
 */
export type RouteRoot = {
  directory: string;
  /** Names the repository in output; absent for a route with one legacy root. */
  repoFullName: string | undefined;
  /** The clone URL, to match the route's launch repository when several roots exist. */
  gitUrl?: string;
  /**
   * The branch somebody asked this root to check out. Absent for a legacy root
   * and for a root on the session's generated branch, which the frame marks
   * `branchMode: 'working'` by the Worker's `rootBranchMode` rule.
   */
  requestedBranch: string | undefined;
};

/** The roots of a route, one per repository; a route without `roots` has one at its directory. */
export function routeRoots(
  spec: Pick<
    ControlPlaneRouteSpec,
    'directory' | 'roots' | 'branch' | 'branchMode' | 'requestedBranch' | 'git'
  >
): RouteRoot[] {
  if (spec.roots === undefined) {
    return [
      {
        directory: spec.directory,
        repoFullName: undefined,
        gitUrl: spec.git?.url,
        requestedBranch:
          spec.requestedBranch ??
          (spec.branchMode === 'working' || spec.branchMode === 'observed'
            ? undefined
            : spec.branch),
      },
    ];
  }
  return spec.roots.map(root => ({
    directory: root.directory,
    repoFullName: root.repoFullName,
    gitUrl: root.git.url,
    requestedBranch:
      root.requestedBranch ??
      (root.branchMode === 'working' || root.branchMode === 'observed' ? undefined : root.branch),
  }));
}

/** Whether two root lists name the same checkout, repository and requested branch in each position. */
export function sameRoots(a: readonly RouteRoot[], b: readonly RouteRoot[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((root, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      root.directory === other.directory &&
      root.repoFullName === other.repoFullName &&
      root.requestedBranch === other.requestedBranch
    );
  });
}

/**
 * Whether a re-prepare keeps the repositories the prepared route checked out.
 * A root the route never prepared is not on disk, so the route is prepared
 * again and each root is inspected, adopted or cloned.
 */
export function sameRouteRoots(
  stored: Pick<ControlPlaneRouteSpec, 'directory' | 'roots'>,
  incoming: Pick<ControlPlaneRouteSpec, 'directory' | 'roots'>
): boolean {
  return sameRoots(routeRoots(stored), routeRoots(incoming));
}

/**
 * The one test that tells a V2 root from a V1 one: a V2 root names its repository,
 * the one root of a V1 or no-environment route does not (`routeRoots`).
 */
export function isEnvironmentRoot<Root extends { repoFullName: string | undefined }>(
  root: Root
): root is Root & { repoFullName: string } {
  return root.repoFullName !== undefined;
}

/** Whether the roots belong to a V2 environment, each naming its repository. */
export function hasEnvironmentRoots(
  roots: readonly { repoFullName: string | undefined }[]
): boolean {
  return roots.length > 0 && roots.every(isEnvironmentRoot);
}

/**
 * A progress detail that says which repository it is about, when the route has
 * several. The action is always part of the line: a bare repository name does
 * not say whether it is being cloned, restored or checked out.
 */
export function rootProgressDetail(
  root: PrepareRoot,
  detail: string | undefined,
  action: string
): string | undefined {
  if (!root.namesRepositoryInProgress || !isEnvironmentRoot(root)) return detail;
  return `${root.repoFullName}: ${detail ?? action}`;
}

/**
 * The same failure with the repository named in its message, so the log line
 * that ends a preparation says which of several repositories it stopped on. The
 * wire frame keeps its closed step, subtype and bounded diagnostics.
 */
export function nameRepository(root: PrepareRoot, error: unknown): unknown {
  if (!isEnvironmentRoot(root) || !(error instanceof Error)) return error;
  const message = `${root.repoFullName}: ${error.message}`;
  if (!(error instanceof WrapperBootstrapError)) return new Error(message, { cause: error });
  return new WrapperBootstrapError({
    code: error.code,
    ...(error.subtype === undefined ? {} : { subtype: error.subtype }),
    message,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    ...(error.gitFailure === undefined ? {} : { gitFailure: error.gitFailure }),
    ...(error.gitFailureEvidence === undefined
      ? {}
      : { gitFailureEvidence: error.gitFailureEvidence }),
    ...(error.remoteBranchRefCount === undefined
      ? {}
      : { remoteBranchRefCount: error.remoteBranchRefCount }),
    retryable: error.retryable,
  });
}

export type RootOperations = {
  inspect: (root: PrepareRoot, signal: AbortSignal) => Promise<WorkspaceInspection>;
  /** Reconciles a restored repository with the route; a failure propagates and fails the preparation. */
  adopt: (root: PrepareRoot, signal: AbortSignal) => Promise<void>;
  hasGit: (directory: string, signal: AbortSignal) => Promise<boolean>;
  /** Clones when there is no repository, then checks out the root's branch. */
  clone: (root: PrepareRoot, signal: AbortSignal) => Promise<void>;
  log: (message: string) => void;
};

export type ReconciledRoots = {
  /** What each root's filesystem said before any work, in root order. */
  inspections: WorkspaceInspection[];
} &
  /** Every root has this allocation's stamp: a restart or a sibling session. */
  (
    | { kind: 'same' }
    | {
        kind: 'prepared';
        /** Every root that needed work was adopted from a snapshot; none was cloned. */
        adopted: boolean;
        /** At least one root had no repository and was cloned from scratch. */
        cloning: boolean;
      }
  );

/**
 * Brings every root to a checked-out repository. A root that is `same` is left
 * as it is. A `foreign` one is adopted from a snapshot; an adopt failure stops
 * here, before any setup, and names the repository, so the preparation fails
 * rather than clearing the root to clone over the snapshot. The others are
 * cloned when they have no repository and always checked out. A clone failure
 * also stops here, before any setup, and names the repository.
 */
export async function reconcileRoots(
  roots: readonly PrepareRoot[],
  operations: RootOperations,
  signal?: AbortSignal
): Promise<ReconciledRoots> {
  const inspections = await mapWithConcurrency(
    roots,
    RECONCILE_ROOT_CONCURRENCY,
    (root, _index, rootSignal) => operations.inspect(root, rootSignal),
    signal
  );
  if (inspections.every(inspection => inspection === 'same')) return { kind: 'same', inspections };
  const needWork = roots.filter((_root, index) => inspections[index] !== 'same');
  const adoptedRoots = new Set<PrepareRoot>();
  const foreignRoots = roots.filter((_root, index) => inspections[index] === 'foreign');
  await mapWithConcurrency(
    foreignRoots,
    RECONCILE_ROOT_CONCURRENCY,
    async (root, _index, rootSignal) => {
      const startedAt = Date.now();
      try {
        await operations.adopt(root, rootSignal);
      } catch (error) {
        throw nameRepository(root, error);
      }
      operations.log(
        `control-plane workspace adopt done session=${root.spec.sessionId} adopted=true elapsedMs=${Date.now() - startedAt}`
      );
      adoptedRoots.add(root);
    },
    signal
  );
  const cloneRoots = needWork.filter(root => !adoptedRoots.has(root));
  const clonedFlags = await mapWithConcurrency(
    cloneRoots,
    RECONCILE_ROOT_CONCURRENCY,
    async (root, _index, rootSignal) => {
      // A clone happens only when there is no repository yet; a partly prepared
      // workspace is reused, as before.
      const cloned =
        Boolean(root.spec.git) && !(await operations.hasGit(root.directory, rootSignal));
      // A sibling failure or cancellation can land while hasGit is in flight;
      // never start a clone for a root whose work was already abandoned.
      rootSignal.throwIfAborted();
      try {
        await operations.clone(root, rootSignal);
      } catch (error) {
        throw nameRepository(root, error);
      }
      return cloned;
    },
    signal
  );
  const cloning = clonedFlags.some(cloned => cloned);
  return { kind: 'prepared', inspections, adopted: adoptedRoots.size === needWork.length, cloning };
}
