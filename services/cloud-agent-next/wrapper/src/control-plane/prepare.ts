import type { KiloRuntimeConfig } from '../../../src/shared/runtime-environment.js';
import { InvalidKiloConfigurationError, serializeKiloConfig } from '../kilo-server-auth.js';
import { kilo2RuntimeEnvironment, runtimeHarness } from './runtime-harness.js';
import { spawn } from 'node:child_process';
import type { HistoryPageRequest } from './history-requests.js';
import { createWorkspaceHistoryPreloader } from './workspace-history.js';
import { runSetupScript } from '../setup-script.js';
import {
  createRuntimeProfileMaterializer,
  RuntimeProfileMismatchError,
  withRuntimeProfileEnvironment,
} from './runtime-profile.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CONTROL_PLANE_COMMAND_FAILURES_MAX,
  CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH,
  CONTROL_PLANE_REMOTE_BRANCH_REF_COUNT_MAX,
  type AttachmentSpec,
  type ControlPlaneCommandFailure,
  type ControlPlaneFailureReason,
  type ControlPlanePreparationStep,
  type ControlPlaneReviewCheckoutDiagnostics,
  type ControlPlaneRouteSpec,
  type ControlPlaneSessionCredentialsPayload,
  type ControlPlaneSetupCommandKind,
  type ControlPlaneWorkspaceOutcome,
  type ControlPlaneWrapperFrame,
  type SandboxPrepareCredentials,
  type SandboxPrepareOutcome,
  type SandboxPrepareSpec,
  type WorkspaceConfig,
  type WorkspaceHistorySession,
} from '../../../src/shared/control-plane-protocol.js';
import type { ControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';
import {
  MULTI_MEMBER_GIT_CREDENTIAL_ENV,
  commitReadTimeoutSubtypeEnabled,
} from '../../../src/shared/runtime-environment.js';
import type { Harness } from './harness.js';
import { isPermanentRulesetFailure, SessionRulesetError } from '../kilo-api.js';
import {
  git,
  runProcess,
  withTimeoutAndAbort,
  type ExecResult,
  type ProcessOptions,
  type ProcessSpawn,
} from '../utils.js';
import { WrapperBootstrapError, workspaceBootstrapError } from '../bootstrap-error.js';
import {
  formatGitResultFailure,
  gitOperationError,
  isMissingRemoteRef,
  type GitRouteClass,
} from '../git-errors.js';
import {
  additionalHostCredentials,
  credentialFreeGitUrl,
  normalizeOriginCredential,
  writeGitCredentialRecordSet,
  writeGitCredentialRecords,
} from '../control/git-credentials.js';
import {
  checkoutSyntheticReviewRef,
  isSyntheticReviewRef,
  REVIEW_HISTORY_STEPS,
  type ReviewCheckoutProbe,
  type ReviewCheckoutSnapshot,
} from '../git-review-ref.js';
import { lastKnownRemoteRef } from '../control/worktree-git-operations.js';
import {
  buildWorktreeKiloEnvironment,
  type WorktreeKiloAuth,
} from '../control/worktree-runtime.js';
import { createSecretRedactor, redactSecrets } from '../redact-output.js';
import {
  KiloWorktreeCredentialClassMismatchError,
  KiloWorktreeMcpMismatchError,
  KiloWorktreePolicyMismatchError,
} from './kilo-runtime.js';
import { configureWorkspaceGitAuthor, createGitProgressReporter } from '../session-bootstrap.js';
import type { RestoreRoots } from '../restore-roots.js';
import { reportRestoreIncomplete } from '../restore-incomplete.js';
import { restoreWorktreeRecovery } from './worktree-recovery.js';
import type { ControlWorkload } from '../control/workload-cgroup.js';
import { refreshAdoptedRepository } from './workspace-adoption.js';
import { fetchIsolatedWorkspace, setIsolatedWorkspaceHead } from './workspace-network-git.js';
import {
  classifyWorkspace,
  readWorkspaceStamp,
  snapshotProvenanceMismatch,
  writeWorkspaceStamp,
  type SnapshotProvenanceMismatch,
  type WorkspaceInspection,
  type WorkspaceStamp,
} from './workspace-stamp.js';
import {
  SETUP_COMMAND_HARD_TIMEOUT_MS,
  SETUP_COMMAND_INACTIVITY_TIMEOUT_MS,
} from '../../../src/shared/setup-script.js';
import {
  LOCAL_GIT_TIMEOUT_MS,
  createRepositoryPreparation,
  isSingleBranchCloneEligible,
  managedGitHubPreparationGitArgs,
  reviewCloneBase,
  withGitLfsDisabledEnv,
  type RunSetupCommand,
} from './repository-preparation.js';
import { createStepBudget, type StepBudget } from './step-budget.js';
import { defaultHomeRoots, routeHome, type HomeRoots } from './workspace-home.js';
import { workspaceConfigRuntimeKey } from '../../../src/shared/workspace-config.js';
import { restoreRootRecoveries } from './root-recovery.js';
import {
  hasEnvironmentRoots,
  prepareRoots,
  reconcileRoots,
  rootProgressDetail,
  routeRoots,
  sameRouteRoots,
  type PrepareRoot,
  type RouteRoot,
} from './workspace-roots.js';

type CredentialEntry = {
  url: string;
  token: string | undefined;
  platform: 'github' | 'gitlab' | 'bitbucket' | undefined;
};

function hostOfGitUrl(url: string): string | undefined {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * One pathless record per host: the launch repository first, then each other
 * host. The helper answers only when exactly one record names the host, so a
 * host may appear once. Repositories of one host share that record after
 * preparation, when the session grant takes over; a root's own clone and fetch
 * run with its own record instead.
 */
function hostCredentialEntries(
  launch: CredentialEntry | undefined,
  additional: readonly CredentialEntry[]
): Array<{ url: string; token: string; platform: 'github' | 'gitlab' | 'bitbucket' }> {
  const seen = new Set<string>();
  const entries: Array<{
    url: string;
    token: string;
    platform: 'github' | 'gitlab' | 'bitbucket';
  }> = [];
  const add = (entry: CredentialEntry) => {
    if (entry.token === undefined) return;
    const host = hostOfGitUrl(entry.url);
    if (host === undefined || seen.has(host)) return;
    seen.add(host);
    entries.push({
      url: credentialFreeGitUrl(entry.url),
      token: entry.token,
      platform: entry.platform ?? 'github',
    });
  };
  if (launch !== undefined) add(launch);
  for (const entry of additional) add(entry);
  return entries;
}

/**
 * The record for one root's own clone or fetch. It replaces the record set, so
 * the helper sees exactly one pathless record for the contacted host: the token
 * resolved for this root, even when another root uses the same host.
 */
async function writeRootGitCredential(
  home: string | undefined,
  git: ControlPlaneRouteSpec['git']
): Promise<void> {
  if (home === undefined || git?.token === undefined) return;
  try {
    await writeGitCredentialRecords({
      home,
      credentials: [
        { url: credentialFreeGitUrl(git.url), token: git.token, platform: git.platform },
      ],
    });
  } catch {
    throw new WrapperBootstrapError({
      code: 'WORKSPACE_SETUP_FAILED',
      message: 'Git credential setup failed',
      retryable: true,
    });
  }
}

/** Spec §7: Kilo runtime start and Kilo session each get one retry. */
const STEP_RETRY_ATTEMPTS = 2;
/**
 * Release cleanup bounds. Aborting a released route's Kilo session tree is best
 * effort: it must terminate and never block the route release, so the walk is
 * capped by depth, node count and a shared deadline, with one retry per step.
 */
const RELEASE_CLEANUP_DEADLINE_MS = 10_000;

/**
 * A recorded base that is no longer an ancestor of `origin/<baseBranch>`.
 * A fresh create can be retried (the web router resolves a new SHA); a rebuilt
 * workspace keeps its recorded base, so retrying would loop on the same stale
 * SHA. Exported for the focused retryability test.
 */
export function stackedBaseMismatchError(
  baseBranch: string,
  stale: boolean
): WrapperBootstrapError {
  return workspaceBootstrapError(
    stale ? 'base_branch_stale' : 'base_branch_changed',
    stale
      ? `Base branch \`${baseBranch}\` no longer contains this workspace's recorded base; recreate the stacked workspace`
      : `Base branch \`${baseBranch}\` changed while the workspace was starting; try again`,
    undefined,
    !stale
  );
}

export type PrepareRuntimePort = {
  ensure(input: {
    key: string;
    directory: string;
    env: Record<string, string>;
    config: KiloRuntimeConfig;
    secretEnvKeys?: readonly string[];
    workload?: ControlWorkload;
  }): Promise<Harness>;
  installCredentials(
    key: string,
    env: Record<string, string>,
    cloudAgentMcp: ControlPlaneSessionCredentialsPayload['cloudAgentMcp'],
    config: KiloRuntimeConfig
  ): Promise<void>;
  /** True when the runtime is gone or has spent its restart budget. */
  isUnavailable(key: string): boolean;
  /**
   * The runtime's client only while it is live; undefined during a restart, when
   * unavailable, or after shutdown. Never throws.
   */
  getLiveClient(key: string): Harness | undefined;
  remove(key: string): void;
  release(key: string): void;
};

import { pinWorkspaceDirectory } from './sandbox-files.js';
import { networkEnvironment } from './sandbox-exec.js';
import { sandboxPreparationEnvironments } from './sandbox-prepare-environment.js';
import {
  ensureWorkloadHome,
  handOverWorkspace,
  protectWrapperState,
  runWorkloadGit,
  workloadOwnsDirectory,
  type WorkloadIdentity,
} from './workload-identity.js';

export type PrepareDeps = {
  timers: ControlPlaneTimers;
  emit: (frame: ControlPlaneWrapperFrame) => void;
  /**
   * True when the connected Worker echoed the `gitFailureEvidence` capability.
   * Absent or false on a Worker that predates it, which keeps `session.failed`
   * free of the git evidence so its strict frame schema cannot drop the whole
   * failure.
   */
  supportsGitFailureEvidence?: () => boolean;
  /** Reads one page of a session's Cloud history over the control connection. */
  readHistoryPage?: (request: HistoryPageRequest) => Promise<unknown>;
  readRecentHistory?: (request: {
    sessionId: string;
    signal?: AbortSignal;
  }) => Promise<WorkspaceHistorySession[]>;
  runtimes: PrepareRuntimePort;
  /** This wrapper's allocation; a workspace stamped by another one came from a snapshot. */
  allocationId: string;
  log?: (message: string) => void;
  onDiagnostic?: ControlDiagnosticReporter;
  onNativeDiagnostic?: ControlDiagnosticReporter;
  onPreparedRoute?: (spec: ControlPlaneRouteSpec) => void;
  /**
   * Called with the binding a prepared route is leaving, before that route's
   * runtime is released, so work attached to it settles first.
   */
  onSupersededRoute?: (spec: ControlPlaneRouteSpec) => void;
  runtimeEnvironment?: (
    spec: ControlPlaneRouteSpec,
    env: Record<string, string>
  ) => Promise<Record<string, string>>;
  runGit?: (args: string[], options?: ProcessOptions) => Promise<ExecResult>;
  sandboxWorkload?: WorkloadIdentity;
  runSetup?: RunSetupCommand;
  runSkillInstall?: typeof runProcess;
  /** Starts the default setup command, e.g. inside the setup cgroup. */
  spawnSetup?: ProcessSpawn;
  recoverWorktree?: typeof restoreWorktreeRecovery;
  configureGitAuthor?: typeof configureWorkspaceGitAuthor;
  mkdir?: (directory: string) => Promise<void>;
  hasGit?: (directory: string) => Promise<boolean>;
  readStamp?: (directory: string) => Promise<WorkspaceStamp | null>;
  writeStamp?: (directory: string, stamp: WorkspaceStamp) => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  inheritedEnv?: NodeJS.ProcessEnv;
  homeRoots?: HomeRoots;
  /** Bounds release cleanup; defaults to `RELEASE_CLEANUP_DEADLINE_MS`. */
  releaseCleanupDeadlineMs?: number;
  /** Test-only opt-in for `file://` origins; production callers omit it. */
  allowFileProtocolForTest?: boolean;
};

type PreparedRoute = {
  key: string;
  spec: ControlPlaneRouteSpec;
  directory: string;
  home: string;
  kilo: WorktreeKiloAuth;
};

type PreparingRoute = {
  attemptId: string | undefined;
  promise: Promise<void>;
  controller: AbortController;
  /** `runtimeKey(spec)` captured before the first await, for last-route release. */
  runtimeKey: string;
  /** A credentials frame that arrived before the route was prepared. */
  pendingCredentials?: ControlPlaneSessionCredentialsPayload;
};

/** What one workspace-first preparation produced. */
export type PrepareSandboxResult = {
  outcome: SandboxPrepareOutcome;
  /** True when this preparation ran the workspace's setup/start commands. */
  setupExecuted: boolean;
  commandFailures: number;
};

/** A workspace-first preparation refusal, mapped to the wire error by the caller. */
export class SandboxPrepareError extends Error {
  constructor(
    readonly reason: 'workspace_setup_failed' | 'aborted' | 'sandbox_exec_isolation_unavailable',
    readonly subtype: string | undefined,
    readonly retryable: boolean,
    message: string
  ) {
    super(message);
    this.name = 'SandboxPrepareError';
  }
}

export type PreparationManager = {
  prepare(
    spec: ControlPlaneRouteSpec,
    credentials?: ControlPlaneSessionCredentialsPayload
  ): Promise<void>;
  /**
   * The configuration the route's runtime uses: the retained one while another
   * route holds the runtime key, otherwise `offered`, which becomes retained.
   */
  workspaceConfiguration(spec: AttachmentSpec, offered: WorkspaceConfig): WorkspaceConfig;
  release(sessionId: string): void;
  isPrepared(sessionId: string): boolean;
  /**
   * The prepared route's runtime identity, or null while the route is not yet
   * attached. Live native reads use it to reach the exact runtime and directory
   * the route was prepared for (spec §10).
   */
  preparedRoute(
    sessionId: string
  ): { runtimeKey: string; directory: string; roots: RouteRoot[] } | null;
  isPreparing(): boolean;
  /** In-flight prepares, for the native status line. */
  preparingCount(): number;
  /** Prepared sessions, for the native status line. */
  sessionCount(): number;
  installCredentials(credentials: ControlPlaneSessionCredentialsPayload): Promise<void>;
  /**
   * Prepares a workspace that has no chat: restore, clone or create it, run
   * setup, and stamp it. It starts no model runtime and issues no inference
   * authority. A later `session.prepare` of the first chat reuses the stamp and
   * skips the duplicate setup.
   */
  prepareSandbox(
    spec: SandboxPrepareSpec,
    credentials?: SandboxPrepareCredentials,
    signal?: AbortSignal
  ): Promise<PrepareSandboxResult>;
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function defaultHasGit(directory: string): Promise<boolean> {
  const gitDirectory = path.resolve(directory, '.git');
  const pin =
    process.platform === 'linux'
      ? pinWorkspaceDirectory('/', path.relative('/', gitDirectory))
      : pinWorkspaceDirectory(gitDirectory, undefined);
  if (pin === null) return false;
  try {
    return (await fs.lstat(path.join(pin.cwd, 'HEAD'))).isFile();
  } catch {
    return false;
  } finally {
    pin.close();
  }
}

/** Keep existing allocations on their original runtime and HOME identities. */
export function runtimeKey(spec: ControlPlaneRouteSpec): string {
  return workspaceConfigRuntimeKey(spec);
}

/**
 * Whether a prepared route may answer a later `prepare` with `workspace: 'same'`:
 * only when the incoming spec names the same workspace binding — the native
 * session it serves, the checkout it runs in and the runtime that holds it.
 */
export function sameRouteBinding(
  stored: ControlPlaneRouteSpec,
  incoming: ControlPlaneRouteSpec
): boolean {
  return (
    stored.kiloSessionId === incoming.kiloSessionId &&
    stored.directory === incoming.directory &&
    runtimeKey(stored) === runtimeKey(incoming)
  );
}

function isTimeoutMessage(step: ControlPlanePreparationStep, error: unknown): boolean {
  return error instanceof Error && error.message === `${step} timed out`;
}

/** The branch a root checks out: its requested branch, or the session's generated one. */
function checkoutBranch(spec: ControlPlaneRouteSpec): string {
  return spec.branch ?? `session/${spec.kilo?.scopeId ?? spec.sessionId}`;
}

/**
 * Counts the clone's remote-tracking branches from a `for-each-ref --format=.`
 * run: one dot per ref, so no ref name leaves the command. Undefined when the
 * command failed or its output was truncated, so a partial list never reads as
 * "few branches".
 */
function countRemoteBranchRefs(result: ExecResult): number | undefined {
  if (result.exitCode !== 0 || result.stdoutTruncated === true) return undefined;
  const count = result.stdout.split('\n').filter(line => line !== '').length;
  return Math.min(count, CONTROL_PLANE_REMOTE_BRANCH_REF_COUNT_MAX);
}

/**
 * A fresh synthetic review checkout fetches the provider's review ref and
 * materializes its whole working tree. Its checkout diagnostics are collected
 * only for this path.
 */
function usesSyntheticReviewCheckout(spec: ControlPlaneRouteSpec): boolean {
  return spec.branchMode !== 'working' && isSyntheticReviewRef(checkoutBranch(spec));
}

/**
 * Review checkout diagnostics belong to code-review preparations only. The
 * checkout path itself is unchanged for any session that asks for the ref.
 */
function collectsReviewCheckoutDiagnostics(spec: ControlPlaneRouteSpec): boolean {
  return spec.createdOnPlatform === 'code-review' && usesSyntheticReviewCheckout(spec);
}

type InflightCleanup = {
  promise: Promise<void>;
  controller: AbortController;
  /** The binding this walk releases: the runtime key, directory and native session. */
  key: string;
  directory: string;
  kiloSessionId: string;
};

type ReviewPreparation = {
  cloneStartedAt?: number;
  cloneMs?: number;
  cloneScope?: ControlPlaneReviewCheckoutDiagnostics['cloneScope'];
  timeoutSource?: ControlPlaneReviewCheckoutDiagnostics['reviewTimeoutSource'];
  checkout?: ReviewCheckoutSnapshot;
  probe?: ReviewCheckoutProbe;
};

export function createPreparationManager(deps: PrepareDeps): PreparationManager {
  const timers = deps.timers.wrapper;
  const log = deps.log ?? ((): void => undefined);
  // Roots belong to one preparation attempt. Late completions from an aborted
  // Git command or probe must never overwrite a retry's measurements.
  const reviewPreparations = new WeakMap<PrepareRoot, ReviewPreparation>();

  /**
   * Combines the synchronous checkout timings with the probe only if it already
   * settled. Nothing here waits for the probe.
   */
  function takeReviewCheckoutDiagnostics(
    roots: readonly PrepareRoot[]
  ): ControlPlaneReviewCheckoutDiagnostics | undefined {
    const review = reviewPreparations.get(roots[0]);
    if (!review) return undefined;
    const snapshot = review.checkout?.();
    if (!snapshot && !review.timeoutSource) return undefined;
    return {
      rootLfsRule: 'unknown',
      ...review.probe,
      ...(review.cloneStartedAt === undefined
        ? {}
        : {
            cloneMs: review.cloneMs ?? Math.round(performance.now() - review.cloneStartedAt),
            cloneScope: review.cloneScope,
          }),
      ...(snapshot?.timings ?? { reviewRefFetchMs: 0, checkoutMs: 0 }),
      ...(review.timeoutSource
        ? {
            reviewTimeoutPhase: snapshot?.phase ?? 'clone',
            reviewTimeoutSource: review.timeoutSource,
          }
        : {}),
    };
  }
  const backend = runtimeHarness();
  function validateRuntimeConfig(env: Record<string, string>, config: KiloRuntimeConfig): void {
    serializeKiloConfig(config, backend.supportsConfigContentFile);
    if (backend.kind === 'kilo2') {
      serializeKiloConfig(
        kilo2RuntimeEnvironment({ env, config }).config,
        backend.supportsConfigContentFile
      );
    }
  }
  const workspaceHistory = createWorkspaceHistoryPreloader({
    readRecent: deps.readRecentHistory,
    readPage: deps.readHistoryPage,
    log,
  });
  const inheritedEnv = deps.inheritedEnv ?? process.env;
  const profileMaterializer = createRuntimeProfileMaterializer();
  const workspaceConfigurations = new Map<string, WorkspaceConfig>();
  const workspaceMcpGrants = new Map<
    string,
    NonNullable<ControlPlaneSessionCredentialsPayload['cloudAgentMcp']>
  >();

  function workspaceMcpGrant(
    key: string,
    offered: ControlPlaneSessionCredentialsPayload['cloudAgentMcp']
  ): ControlPlaneSessionCredentialsPayload['cloudAgentMcp'] {
    const retained = workspaceMcpGrants.get(key);
    if (offered && (!retained || offered.expiresAt >= retained.expiresAt)) return offered;
    return retained;
  }

  function commitWorkspaceMcpGrant(
    key: string,
    grant: ControlPlaneSessionCredentialsPayload['cloudAgentMcp']
  ): void {
    if (!grant) return;
    const retained = workspaceMcpGrants.get(key);
    if (!retained || grant.expiresAt >= retained.expiresAt) workspaceMcpGrants.set(key, grant);
  }

  function newestMcpGrant(
    first: ControlPlaneSessionCredentialsPayload['cloudAgentMcp'],
    second: ControlPlaneSessionCredentialsPayload['cloudAgentMcp']
  ): ControlPlaneSessionCredentialsPayload['cloudAgentMcp'] {
    if (!first) return second;
    if (!second) return first;
    return second.expiresAt >= first.expiresAt ? second : first;
  }

  const runGit =
    deps.runGit ??
    (async (args: string[], options?: ProcessOptions) => {
      const workload = deps.sandboxWorkload;
      if (
        workload !== undefined &&
        options?.cwd !== undefined &&
        (await workloadOwnsDirectory(options.cwd, workload.uid))
      ) {
        return runWorkloadGit(workload, inheritedEnv.PATH, args, options);
      }
      return git(args, options);
    });

  function setupRunner(spawnSetup?: ProcessSpawn): RunSetupCommand {
    return (command, directory, env, onOutput, signal) =>
      runSetupScript(command, {
        cwd: directory,
        env,
        inheritEnv: false,
        ...(spawnSetup ? { spawn: spawnSetup } : {}),
        ...(signal ? { signal } : {}),
        inactivityTimeoutMs: SETUP_COMMAND_INACTIVITY_TIMEOUT_MS,
        hardTimeoutMs: SETUP_COMMAND_HARD_TIMEOUT_MS,
        ...(onOutput ? { onOutput } : {}),
      });
  }

  const runSetup = deps.runSetup ?? setupRunner(deps.spawnSetup);
  const configureGitAuthor = deps.configureGitAuthor ?? configureWorkspaceGitAuthor;
  const sleep = deps.sleep ?? defaultSleep;
  const homeRoots = deps.homeRoots ?? defaultHomeRoots();
  const prepared = new Map<string, PreparedRoute>();
  const preparing = new Map<string, PreparingRoute>();
  // Every in-flight walk of a session, kept per binding: after a rapid
  // binding change several walks of one session can still be running, and one
  // must never replace another before it settles.
  const releaseCleanups = new Map<string, Set<InflightCleanup>>();
  const releaseCleanupDeadlineMs = deps.releaseCleanupDeadlineMs ?? RELEASE_CLEANUP_DEADLINE_MS;
  // Spec §7: clone/checkout/setup mutate one shared worktree, so they must not
  // run concurrently for two sessions on the same directory. The lock is keyed
  // by directory, mirroring legacy `serializeWorkspacePreparation`.
  const workspacePreparations = new Map<string, Promise<void>>();

  const hasGit = deps.hasGit ?? defaultHasGit;
  const readStamp = deps.readStamp ?? readWorkspaceStamp;
  const writeStamp =
    deps.writeStamp ??
    (async (directory: string, stamp: WorkspaceStamp) =>
      writeWorkspaceStamp(directory, await hasGit(directory), stamp));
  const mkdir = deps.mkdir ?? (dir => fs.mkdir(dir, { recursive: true }).then(() => undefined));
  const repository = createRepositoryPreparation({
    runGit,
    runSetup,
    sleep,
    mkdir,
    hasGit,
    log,
    ...(deps.allowFileProtocolForTest ? { allowFileProtocolForTest: true } : {}),
    // Launch-owned gate, read from this wrapper's trusted startup env before any
    // per-session merge. Off (or not exactly `1`) keeps the legacy subtype.
    headCommitTimeoutSubtype: commitReadTimeoutSubtypeEnabled(inheritedEnv)
      ? 'commit_read_timeout'
      : 'workspace_setup_unknown',
  });
  const { runNetworkGit, headCommit } = repository;
  const wrapperNetwork = networkEnvironment(inheritedEnv).wrapper;

  /**
   * The wrapper's own clone, fetch and checkout keep the launch proxy even when
   * it carries credentials. The runtime environment they start from does not have
   * it, and `runWorkloadGit` replaces this environment for a workload-owned root.
   */
  function wrapperGitEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
    const merged: Record<string, string> = { ...wrapperNetwork };
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  }

  async function runWorkspaceNetworkGit(
    root: PrepareRoot,
    args: string[],
    options: ProcessOptions,
    redact: (text: string) => string,
    signal: AbortSignal,
    legacyRun: (args: string[], options: ProcessOptions) => Promise<ExecResult>,
    writeRootCredential = true
  ): Promise<ExecResult> {
    if (writeRootCredential) await writeRootGitCredential(options.env?.HOME, root.spec.git);
    const workload = deps.sandboxWorkload;
    const repo = root.spec.git;
    if (
      deps.runGit !== undefined ||
      workload === undefined ||
      repo === undefined ||
      !(await workloadOwnsDirectory(root.directory, workload.uid))
    ) {
      return legacyRun(args, { ...options, env: wrapperGitEnvironment(options.env ?? {}) });
    }
    const home = options.env?.HOME;
    if (home === undefined || path.resolve(home) === path.resolve(workload.home))
      throw sandboxIsolationError();
    const { cloneEnv } = sandboxPreparationEnvironments(
      root.spec,
      inheritedEnv,
      home,
      workload.home
    );
    const sessionHome = options.env?.SESSION_HOME;
    const isolated = {
      remoteUrl: credentialFreeGitUrl(repo.url),
      reviewHistoryStep: args.includes('--no-write-fetch-head')
        ? REVIEW_HISTORY_STEPS.find(step => args.includes(step))
        : undefined,
      expectedHeadSha: root.spec.expectedHeadSha,
      remoteConfig: managedGitHubPreparationGitArgs(root.spec, 'fetch'),
      remoteEnv: {
        ...cloneEnv,
        ...(writeRootCredential ? {} : MULTI_MEMBER_GIT_CREDENTIAL_ENV),
        ...(sessionHome === undefined ? {} : { SESSION_HOME: sessionHome }),
      },
      options,
      workloadGid: workload.gid,
      runRemote: (remoteArgs: string[], remoteOptions: ProcessOptions) =>
        runNetworkGit(remoteArgs, remoteOptions, redact, signal),
      runLocal: (localArgs: string[], localOptions: ProcessOptions) =>
        runWorkloadGit(workload, inheritedEnv.PATH, localArgs, localOptions),
    };
    return args[0] === 'remote'
      ? setIsolatedWorkspaceHead(isolated)
      : fetchIsolatedWorkspace(isolated, args[args.indexOf('origin') + 1]);
  }

  function emitProgress(
    sessionId: string,
    step: ControlPlanePreparationStep,
    detail?: string
  ): void {
    deps.emit({
      type: 'session.progress',
      sessionId,
      step,
      ...(detail === undefined
        ? {}
        : {
            detail:
              detail.length > CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH
                ? `${detail.slice(0, CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH - 1)}…`
                : detail,
          }),
    });
  }

  function emitSessionReadyNative(sessionId: string): void {
    // Closed native record; the directory stays in the file log.
    deps.onNativeDiagnostic?.('wrapper.lifecycle', {
      phase: 'session_ready',
      sessionId,
    });
  }

  function reportPreparationFailure(
    step: ControlPlanePreparationStep,
    subtype: string | undefined
  ) {
    // Keep the free-text error and git failure in the file log.
    deps.onDiagnostic?.('wrapper.lifecycle', {
      phase: 'prepare_failed',
      preparationStep: step,
      ...(subtype === undefined ? {} : { subtype }),
    });
  }

  function emitFailure(
    sessionId: string,
    step: ControlPlanePreparationStep,
    {
      error,
      reviewCheckout,
      reason,
    }: {
      error?: unknown;
      reviewCheckout?: ControlPlaneReviewCheckoutDiagnostics;
      reason?: ControlPlaneFailureReason;
    } = {}
  ): void {
    // The ruleset apply runs inside the same session step that commits the
    // import, so both ruleset failures report the session-import reason instead
    // of the generic workspace one.
    const subtype =
      error instanceof SessionRulesetError
        ? 'kilo_import_failed'
        : error instanceof WrapperBootstrapError
          ? error.subtype
          : undefined;
    const checkoutDiagnostics =
      reviewCheckout?.reviewTimeoutPhase !== undefined ||
      reviewCheckout?.expectedHeadFallback === 'verification_failed'
        ? reviewCheckout
        : undefined;
    // A missing requested branch carries the clone's own ref count; no other
    // failure inspects the clone.
    const remoteBranchRefCount =
      subtype === 'git_branch_missing' && error instanceof WrapperBootstrapError
        ? error.remoteBranchRefCount
        : undefined;
    const gitFailureEvidence =
      error instanceof WrapperBootstrapError && deps.supportsGitFailureEvidence?.() === true
        ? error.gitFailureEvidence
        : undefined;
    deps.emit({
      type: 'session.failed',
      sessionId,
      reason:
        reason ??
        (error instanceof RuntimeProfileMismatchError ||
        error instanceof InvalidKiloConfigurationError ||
        error instanceof KiloWorktreePolicyMismatchError
          ? 'invalid_configuration'
          : 'workspace_setup_failed'),
      step,
      ...(subtype === undefined ? {} : { subtype }),
      ...(gitFailureEvidence === undefined ? {} : { gitFailure: gitFailureEvidence }),
      ...(checkoutDiagnostics === undefined ? {} : { reviewCheckout: checkoutDiagnostics }),
      ...(remoteBranchRefCount === undefined ? {} : { remoteBranchRefCount }),
    });
    reportPreparationFailure(step, subtype);
  }

  async function withinStep<T>(
    step: ControlPlanePreparationStep,
    timeoutMs: number,
    preparationSignal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`${step} timed out`)), timeoutMs);
    try {
      const signal = AbortSignal.any([preparationSignal, controller.signal]);
      signal.throwIfAborted();
      return await withTimeoutAndAbort(operation(signal), {
        timeoutMs,
        timeoutMessage: `${step} timed out`,
        abortMessage: `${step} aborted`,
      });
    } catch (error) {
      if (error instanceof WrapperBootstrapError) throw error;
      if (isTimeoutMessage(step, error)) {
        throw new WrapperBootstrapError({
          code: 'WORKSPACE_SETUP_FAILED',
          ...(step === 'clone'
            ? { subtype: 'git_clone_timeout' as const }
            : step === 'kilo_session'
              ? { subtype: 'kilo_import_timeout' as const }
              : {}),
          message: error instanceof Error ? error.message : `${step} timed out`,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs `prepare` after every earlier preparation of the same directory. */
  async function withWorkspaceLock<T>(directory: string, prepare: () => Promise<T>): Promise<T> {
    const previous = workspacePreparations.get(directory) ?? Promise.resolve();
    const run = previous.then(prepare, prepare);
    const tracked = run.then(
      () => undefined,
      () => undefined
    );
    workspacePreparations.set(directory, tracked);
    try {
      return await run;
    } finally {
      if (workspacePreparations.get(directory) === tracked) workspacePreparations.delete(directory);
    }
  }

  function isPermanentSessionFailure(error: unknown): boolean {
    return error instanceof InvalidKiloConfigurationError || isPermanentRulesetFailure(error);
  }

  async function withOneRetry<T>(
    operation: (attempt: number) => Promise<T>,
    isCurrent: () => boolean
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= STEP_RETRY_ATTEMPTS; attempt += 1) {
      try {
        return await operation(attempt);
      } catch (error) {
        if (!isCurrent() || isPermanentSessionFailure(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async function cloneWorkspace(
    root: PrepareRoot,
    runtimeEnv: Record<string, string>,
    redact: (text: string) => string,
    signal: AbortSignal,
    onCheckout: () => void,
    cloneCwd?: string,
    writeRootCredential = true
  ): Promise<void> {
    const { spec, directory } = root;
    if (writeRootCredential) await writeRootGitCredential(runtimeEnv.HOME, spec.git);
    const review = reviewPreparations.get(root);
    const cloned = await repository.cloneRepository({
      git: spec.git,
      sessionId: spec.sessionId,
      createdOnPlatform: spec.createdOnPlatform,
      branch: spec.branch,
      branchMode: spec.branchMode,
      ...(spec.baseSha === undefined ? {} : { baseSha: spec.baseSha }),
      reviewBaseBranch: review ? spec.reviewBaseBranch : undefined,
      onCloneAttempt: scope => {
        if (!review) return;
        review.cloneStartedAt ??= performance.now();
        review.cloneScope = scope;
      },
      directory,
      cloneCwd,
      env: wrapperGitEnvironment(runtimeEnv),
      redact,
      signal,
      onProgress: detail =>
        emitProgress(
          spec.sessionId,
          'clone',
          rootProgressDetail(root, detail, 'Cloning repository')
        ),
    });
    if (!spec.git) return;
    onCheckout();
    if (review?.cloneStartedAt !== undefined)
      review.cloneMs = Math.round(performance.now() - review.cloneStartedAt);
    await checkoutWorkspace(
      root,
      runtimeEnv,
      redact,
      signal,
      false,
      undefined,
      writeRootCredential,
      cloned.singleBranch
    );
  }

  /**
   * Spec §7 "Checkout, branch restore" (legacy apply-attach branch logic), then the
   * git author. Shared by a fresh clone and an adopted snapshot.
   */
  async function checkoutWorkspace(
    root: PrepareRoot,
    env: Record<string, string>,
    redact: (text: string) => string,
    signal: AbortSignal,
    restoring: boolean,
    startRef?: string,
    writeRootCredential = true,
    singleBranchClone = false
  ): Promise<void> {
    const { spec, directory } = root;
    const gitEnv = withGitLfsDisabledEnv(wrapperGitEnvironment(env));
    emitProgress(
      spec.sessionId,
      'checkout',
      rootProgressDetail(root, undefined, 'Checking out branch')
    );
    const gitRoute: GitRouteClass = spec.git?.token ? 'managed' : 'direct';
    const runBranchGit = (args: string[], options?: ProcessOptions): Promise<ExecResult> =>
      runGit([...managedGitHubPreparationGitArgs(spec, args[0]), ...args], {
        ...options,
        cwd: directory,
        env: gitEnv,
        inheritEnv: false,
        signal,
      });
    /**
     * A fetch that cannot use the isolated transfer path still gets the shared
     * bounded retry budget, so a transient remote refusal does not fail the
     * preparation on its first answer. Checkout itself keeps its single attempt.
     */
    const runBoundedFetch = (args: string[], options: ProcessOptions): Promise<ExecResult> =>
      runNetworkGit(
        [...managedGitHubPreparationGitArgs(spec, 'fetch'), ...args],
        options,
        redact,
        signal
      );
    // `default` keeps the repository's own branch. The clone's origin/HEAD
    // names it; a restored snapshot may point elsewhere, so read the remote's
    // head again and give that branch to the checkout below.
    const resolveDefaultBranchName = async (): Promise<string> => {
      const readHead = () => runBranchGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
      let resolved = await readHead();
      if (resolved.exitCode !== 0) {
        const refreshed = await runWorkspaceNetworkGit(
          root,
          ['remote', 'set-head', 'origin', '--auto'],
          { cwd: directory, env: gitEnv, inheritEnv: false, signal },
          redact,
          signal,
          runBoundedFetch,
          writeRootCredential
        );
        if (refreshed.exitCode === 0) resolved = await readHead();
      }
      const prefix = 'refs/remotes/origin/';
      const name = resolved.exitCode === 0 ? resolved.stdout.trim() : '';
      if (!name.startsWith(prefix) || name.length === prefix.length) {
        throw workspaceBootstrapError(
          'git_branch_missing',
          'The repository default branch could not be resolved',
          formatGitResultFailure(resolved, 'git symbolic-ref failed', redact),
          true
        );
      }
      return name.slice(prefix.length);
    };
    // Spec §7 "Checkout, branch restore" (legacy apply-attach branch logic):
    // `-B <branch> origin/<branch>` breaks a working branch or a `session/*`
    // branch that has no upstream, so resolve the refs first.
    let branch = checkoutBranch(spec);
    if (spec.branchMode === 'default') branch = await resolveDefaultBranchName();
    const mayUseSingleBranchClone = singleBranchClone || isSingleBranchCloneEligible(spec);
    if (usesSyntheticReviewCheckout(spec)) {
      const review = reviewPreparations.get(root);
      await checkoutSyntheticReviewRef({
        runGit: async (args, options) => {
          const result = await (args[0] === 'fetch'
            ? runWorkspaceNetworkGit(
                root,
                args,
                { ...options, cwd: directory, env: gitEnv, inheritEnv: false, signal },
                redact,
                signal,
                runBoundedFetch,
                writeRootCredential
              )
            : runBranchGit(args, options));
          // Git may return an abort result before the deadline race rejects.
          // Keep the shared budget's reason instead of classifying stderr.
          signal.throwIfAborted();
          return result;
        },
        workspacePath: directory,
        branchName: branch,
        // Reusing an unstamped clone skips onCloneAttempt, but the alias and
        // comparison history may still need to be prepared on this attempt.
        reviewBaseBranch:
          review && review.cloneScope !== 'default_branch' ? reviewCloneBase(spec) : undefined,
        signal,
        redact,
        route: gitRoute,
        singleBranchClone: mayUseSingleBranchClone,
        ...(spec.expectedHeadSha === undefined ? {} : { expectedHeadSha: spec.expectedHeadSha }),
        // A restored snapshot already has the working tree's blobs. Only a
        // fresh code-review checkout collects the timings and the probe; neither
        // is awaited before a lifecycle frame.
        ...(review
          ? {
              onReviewCheckout: snapshot => {
                review.checkout = snapshot;
              },
              onReviewCheckoutProbe: probe => {
                review.probe = probe;
              },
            }
          : {}),
      });
    } else {
      let checkoutArgs = ['checkout', '-B', branch, `origin/${branch}`];
      /**
       * Creates a stacked working branch from exactly the recorded base SHA.
       * `--no-track` is required: without it the new branch tracks
       * `origin/<baseBranch>` and the first auto-commit would push to the parent.
       */
      const stackedCheckoutTarget = async (): Promise<string> => {
        const baseBranch = spec.baseBranch as string;
        emitProgress(
          spec.sessionId,
          'checkout',
          rootProgressDetail(root, `Fetching base branch ${baseBranch}...`, 'Checking out branch')
        );
        const fetched = await runWorkspaceNetworkGit(
          root,
          ['fetch', '--no-tags', 'origin', baseBranch],
          { cwd: directory, env: gitEnv, inheritEnv: false, signal },
          redact,
          signal,
          runBoundedFetch,
          writeRootCredential
        );
        signal.throwIfAborted();
        if (fetched.exitCode !== 0) {
          if (isMissingRemoteRef(fetched)) {
            throw workspaceBootstrapError(
              'base_branch_missing',
              `Base branch \`${baseBranch}\` has not been pushed`,
              formatGitResultFailure(fetched, 'git fetch failed', redact),
              false
            );
          }
          throw gitOperationError(fetched, 'checkout', redact, gitRoute);
        }
        const baseRef = `refs/remotes/origin/${baseBranch}`;
        const exists = await runBranchGit(['show-ref', '--verify', '--quiet', baseRef]);
        signal.throwIfAborted();
        if (exists.exitCode !== 0) {
          if (exists.exitCode !== 1) {
            throw gitOperationError(exists, 'checkout', redact, gitRoute);
          }
          throw workspaceBootstrapError(
            'base_branch_missing',
            `Base branch \`${baseBranch}\` has not been pushed`,
            undefined,
            false
          );
        }
        if (spec.baseSha === undefined) return baseRef;
        const ancestor = await runBranchGit(['merge-base', '--is-ancestor', spec.baseSha, baseRef]);
        signal.throwIfAborted();
        if (ancestor.exitCode === 0) return spec.baseSha;
        if (ancestor.exitCode === 1) {
          // A rebuilt workspace keeps its recorded base; a retry cannot
          // re-resolve it, so a rewritten base is a terminal stale-base error.
          throw stackedBaseMismatchError(
            baseBranch,
            restoring || spec.worktreeRecovery !== undefined
          );
        }
        throw gitOperationError(ancestor, 'checkout', redact, gitRoute);
      };
      if (startRef) {
        // An adopted snapshot whose working branch was never pushed starts from
        // the remote default; a stacked workspace starts from its recorded base.
        const startsFromDefault = startRef === 'refs/remotes/origin/HEAD';
        checkoutArgs = [
          'checkout',
          ...(startsFromDefault ? ['--no-track'] : []),
          '-B',
          branch,
          startsFromDefault && spec.baseBranch !== undefined
            ? await stackedCheckoutTarget()
            : startRef,
        ];
      } else if (!spec.branch || spec.branchMode === 'working' || spec.branchMode === 'observed') {
        const existingBranch = await runBranchGit([
          'show-ref',
          '--verify',
          '--quiet',
          `refs/heads/${branch}`,
        ]);
        signal.throwIfAborted();
        if (existingBranch.exitCode !== 0 && existingBranch.exitCode !== 1) {
          const lookup = gitOperationError(existingBranch, 'checkout', redact, gitRoute);
          throw new WrapperBootstrapError({
            code: 'WORKSPACE_SETUP_FAILED',
            subtype: lookup.subtype,
            ...(lookup.gitFailure === undefined ? {} : { gitFailure: lookup.gitFailure }),
            ...(lookup.gitFailureEvidence === undefined
              ? {}
              : { gitFailureEvidence: lookup.gitFailureEvidence }),
            message: formatGitResultFailure(existingBranch, 'git branch lookup failed', redact),
            retryable: true,
          });
        }
        checkoutArgs = ['checkout', branch];
        if (existingBranch.exitCode === 1) {
          const checkRemoteBranch = async (): Promise<ExecResult> => {
            const checked = await runBranchGit([
              'show-ref',
              '--verify',
              '--quiet',
              `refs/remotes/origin/${branch}`,
            ]);
            signal.throwIfAborted();
            if (checked.exitCode !== 0 && checked.exitCode !== 1) {
              const lookup = gitOperationError(checked, 'checkout', redact, gitRoute);
              throw new WrapperBootstrapError({
                code: 'WORKSPACE_SETUP_FAILED',
                subtype: lookup.subtype,
                ...(lookup.gitFailure === undefined ? {} : { gitFailure: lookup.gitFailure }),
                ...(lookup.gitFailureEvidence === undefined
                  ? {}
                  : { gitFailureEvidence: lookup.gitFailureEvidence }),
                message: formatGitResultFailure(checked, 'git branch lookup failed', redact),
                retryable: true,
              });
            }
            return checked;
          };
          let remoteBranch = await checkRemoteBranch();
          if (
            remoteBranch.exitCode === 1 &&
            mayUseSingleBranchClone &&
            spec.branchMode !== 'default'
          ) {
            const fetchedBranch = await runWorkspaceNetworkGit(
              root,
              ['fetch', '--no-tags', 'origin', branch],
              { cwd: directory, env: gitEnv, inheritEnv: false, signal },
              redact,
              signal,
              runBoundedFetch,
              writeRootCredential
            );
            signal.throwIfAborted();
            if (fetchedBranch.exitCode !== 0 && !isMissingRemoteRef(fetchedBranch)) {
              throw gitOperationError(fetchedBranch, 'checkout', redact, gitRoute);
            }
            if (fetchedBranch.exitCode === 0) {
              remoteBranch = await checkRemoteBranch();
            }
          }
          if (remoteBranch.exitCode === 0) {
            checkoutArgs = ['checkout', '-b', branch, '--track', `origin/${branch}`];
          } else if (spec.baseBranch !== undefined) {
            checkoutArgs = ['checkout', '-b', branch, '--no-track', await stackedCheckoutTarget()];
          } else {
            checkoutArgs = ['checkout', '-b', branch];
          }
        }
      } else {
        // The route asked for a branch recorded at admission, so the fresh clone
        // must advertise it. Name a missing ref here, at the choice that depends
        // on it: `git checkout -B <branch> origin/<branch>` prints a message no
        // classifier recognizes, which used to collapse into the unknown subtype.
        const remoteBranch = await runBranchGit([
          'show-ref',
          '--verify',
          '--quiet',
          `refs/remotes/origin/${branch}`,
        ]);
        signal.throwIfAborted();
        if (remoteBranch.exitCode === 1) {
          // The clone fetched every advertised branch, so its own ref count tells
          // an absent branch from an incomplete advertisement.
          const originRefs = await runBranchGit([
            'for-each-ref',
            '--format=.',
            '--exclude=refs/remotes/origin/HEAD',
            'refs/remotes/origin',
          ]);
          const refCount = countRemoteBranchRefs(originRefs);
          throw new WrapperBootstrapError({
            code: 'WORKSPACE_SETUP_FAILED',
            subtype: 'git_branch_missing',
            message: 'Requested repository branch was not found',
            ...(refCount === undefined ? {} : { remoteBranchRefCount: refCount }),
            retryable: false,
          });
        }
        if (remoteBranch.exitCode !== 0) {
          throw gitOperationError(remoteBranch, 'checkout', redact, gitRoute);
        }
      }
      const checked = await runBranchGit(['checkout', '--progress', ...checkoutArgs.slice(1)], {
        onOutput: createGitProgressReporter(progressText =>
          emitProgress(
            spec.sessionId,
            'checkout',
            rootProgressDetail(
              root,
              `Checking out branch... ${progressText}`,
              'Checking out branch'
            )
          )
        ),
      });
      signal.throwIfAborted();
      if (checked.exitCode !== 0) throw gitOperationError(checked, 'checkout', redact, gitRoute);
    }
    // Seed the durable last-known own-branch ref so a later branch operation can
    // verify its force-push lease without assuming the remote matches HEAD.
    if (spec.git && !isSyntheticReviewRef(branch)) {
      const remoteRef = `refs/remotes/origin/${branch}`;
      const resolved = await runBranchGit([
        'rev-parse',
        '--verify',
        '--quiet',
        `${remoteRef}^{commit}`,
      ]);
      if (
        resolved.exitCode === 0 &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(resolved.stdout.trim())
      ) {
        const ancestor = await runBranchGit(['merge-base', '--is-ancestor', remoteRef, 'HEAD']);
        if (ancestor.exitCode === 0) {
          let durableRef: string | undefined;
          try {
            durableRef = lastKnownRemoteRef(branch);
          } catch {
            // Seeding is best effort: a branch outside the durable-ref bounds
            // skips the seed instead of failing preparation.
            durableRef = undefined;
          }
          if (durableRef !== undefined) {
            await runBranchGit(['update-ref', durableRef, resolved.stdout.trim()]);
          }
        }
      }
    }
    await configureGitAuthor(
      directory,
      (args, options) =>
        runGit(args, { ...options, cwd: directory, env: gitEnv, inheritEnv: false }),
      spec.git?.author,
      signal
    );
  }

  /**
   * Reconcile one root restored from a repository snapshot with this route:
   * refresh the repository, then the ordinary branch logic. A failure propagates
   * and fails the preparation; it never silently clears or clones over the snapshot.
   */
  async function adoptWorkspace(
    root: PrepareRoot,
    env: Record<string, string>,
    redact: (text: string) => string,
    setStep: (step: ControlPlanePreparationStep) => void,
    restoreBudget: StepBudget,
    preparationSignal: AbortSignal,
    writeRootCredential = true
  ): Promise<void> {
    const { spec, directory } = root;
    const git = spec.git;
    setStep('restore');
    if (!git) {
      throw workspaceBootstrapError(
        'workspace_setup_unknown',
        'A snapshot workspace requires a repository',
        undefined,
        false
      );
    }
    await restoreBudget.spend(remainingMs =>
      withinStep('restore', remainingMs, preparationSignal, async signal => {
        emitProgress(
          spec.sessionId,
          'restore',
          rootProgressDetail(root, undefined, 'Updating repository')
        );
        const startRef = await refreshAdoptedRepository({
          remoteUrl: credentialFreeGitUrl(git.url),
          route: git.token ? 'managed' : 'direct',
          redact,
          branch: spec.branch,
          branchMode: spec.branchMode,
          baseBranch: spec.baseBranch,
          git: (args, options) =>
            options?.network
              ? runWorkspaceNetworkGit(
                  root,
                  args,
                  { cwd: directory, env, inheritEnv: false, signal },
                  redact,
                  signal,
                  (networkArgs, networkOptions) =>
                    runNetworkGit(networkArgs, networkOptions, redact, signal),
                  writeRootCredential
                )
              : runGit(args, { cwd: directory, env, inheritEnv: false, signal }),
        });
        signal.throwIfAborted();
        setStep('checkout');
        await checkoutWorkspace(root, env, redact, signal, true, startRef, writeRootCredential);
      })
    );
  }

  async function inspectWorkspace(
    directory: string
  ): Promise<{ inspection: WorkspaceInspection; stamp: WorkspaceStamp | null }> {
    const stamp = await readStamp(directory);
    const inspection = classifyWorkspace({
      hasGit: await hasGit(directory),
      stamp,
      allocationId: deps.allocationId,
    });
    return { inspection, stamp };
  }

  /**
   * Bring the route's roots to a prepared workspace and report how. The
   * filesystem alone decides (spec: workspace stamp): a workspace whose every
   * root has a stamp from this allocation needs nothing, a root with one from
   * another allocation is a restored environment snapshot to adopt, and anything
   * else is cloned. An adopt failure fails the preparation; it never clears the
   * root to clone over the snapshot. Environment build commands run only in an
   * environment build, so every start skips them. Session setup and start
   * commands run once, at the route directory, after every root is in place;
   * their failures are reported non-fatally. A workspace tail snapshot restore
   * runs no commands at all. Repository stamps stay per root. Registered
   * workspace identity is stamped after runtime preparation succeeds.
   */
  async function prepareWorkspace(
    spec: ControlPlaneRouteSpec,
    roots: readonly PrepareRoot[],
    home: string,
    additionalGit: ReturnType<typeof additionalHostCredentials>,
    env: Record<string, string>,
    redact: (text: string) => string,
    setStep: (step: ControlPlanePreparationStep) => void,
    signal: AbortSignal,
    onReplacementWorkspace?: () => Promise<boolean>,
    /**
     * The roots the stored prepared route already prepared, when this
     * preparation re-prepares that route. Empty for a fresh preparation.
     */
    preparedRoots: readonly RouteRoot[] = [],
    /**
     * Where setup progress events go. A chat preparation reports them as
     * `session.events`; a zero-chat workspace preparation must not create a
     * Session DO, so it passes a no-op.
     */
    report: (frame: ControlPlaneWrapperFrame) => void = deps.emit,
    workspaceId = spec.kilo?.scopeId,
    sandbox?: {
      handover: () => Promise<void>;
      workload: WorkloadIdentity;
      env: Record<string, string>;
      runSetup: RunSetupCommand;
      runGit: (args: string[], options?: ProcessOptions) => Promise<ExecResult>;
    },
    /** The launch credential offered with this prepare, when the spec carries none. */
    offeredGit?: ControlPlaneSessionCredentialsPayload['git']
  ): Promise<{
    outcome: ControlPlaneWorkspaceOutcome;
    deferredStamps: Array<{ directory: string; commit: string; workspacePrepared?: false }> | null;
    /** Non-fatal session setup/start failures, reported on `session.ready`. */
    commandFailures: ControlPlaneCommandFailure[];
  }> {
    const workspaceStartedAt = Date.now();
    const readHead = (directory: string) => headCommit(directory, env, signal, sandbox?.runGit);
    let sessionInspection: WorkspaceInspection | undefined;
    let sessionStamp: WorkspaceStamp | null = null;
    if (spec.workspaceSnapshot !== undefined) {
      setStep('restore');
      const inspected = await inspectWorkspace(spec.directory);
      sessionInspection = inspected.inspection;
      sessionStamp = inspected.stamp;
      let mismatch: SnapshotProvenanceMismatch | 'git_missing' | 'directory_missing' | null =
        snapshotProvenanceMismatch({
          stamp: sessionStamp,
          snapshot: spec.workspaceSnapshot,
          directory: spec.directory,
          scopeId: workspaceId,
          allocationId: deps.allocationId,
        });
      const gitRoots = roots.filter(root => root.spec.git !== undefined);
      if (
        mismatch === null &&
        (await Promise.all(gitRoots.map(root => hasGit(root.directory)))).some(present => !present)
      )
        mismatch = 'git_missing';
      if (
        mismatch === null &&
        !(await fs.stat(spec.directory).then(
          stat => stat.isDirectory(),
          () => false
        ))
      )
        mismatch = 'directory_missing';
      if (mismatch !== null) {
        log(
          `workspace snapshot provenance mismatch session=${spec.sessionId} check=${mismatch} stampAllocation=${sessionStamp?.allocationId ?? 'none'} sourceAllocation=${spec.workspaceSnapshot.sourceAllocationId} allocation=${deps.allocationId}`
        );
        throw new WrapperBootstrapError({
          code: 'WORKSPACE_SETUP_FAILED',
          message: 'Workspace snapshot provenance does not match the prepared workspace',
          retryable: false,
        });
      }
    }
    // Validate raw repository URLs before normalization strips their userinfo
    // or an unsupported route reaches repository setup.
    try {
      if (spec.git) repository.validateCloneUrl(spec.git.url);
      for (const root of roots) {
        if (root.spec.git) repository.validateCloneUrl(root.spec.git.url);
      }
    } catch (error) {
      setStep('clone');
      throw error;
    }
    // Git authenticates through the pinned helper's per-session record, never
    // through `origin`. A reused workspace is refreshed here too, so a renewed
    // grant reaches the next `git push` without touching the remote. The host
    // set is the fallback between roots: a clone or fetch writes its root's own
    // record, and every stage that ends preparation restores this set.
    const writeHostCredentialRecords = async (): Promise<void> => {
      if (!spec.git) return;
      // The wire spec may strip the launch token; the offered credential is the
      // same fallback `aliasForRoot` uses for the launch root.
      const launchGit = spec.git;
      try {
        await writeGitCredentialRecords({
          home,
          credentials: hostCredentialEntries(
            {
              url: launchGit.url,
              token: launchGit.token ?? offeredGit?.token,
              platform: launchGit.platform ?? offeredGit?.platform,
            },
            additionalGit
          ),
        });
      } catch {
        setStep('clone');
        throw new WrapperBootstrapError({
          code: 'WORKSPACE_SETUP_FAILED',
          message: 'Git credential setup failed',
          retryable: true,
        });
      }
    };
    await writeHostCredentialRecords();
    // A workspace tail restores every root without checkout or environment adoption.
    // The workspace stamp binds the route directory; repository stamps remain per root.
    if (spec.workspaceSnapshot !== undefined) {
      log(
        `control-plane workspace inspect session=${spec.sessionId} inspection=${sessionInspection} elapsedMs=${Date.now() - workspaceStartedAt}`
      );
      await sandbox?.handover();
      if (sessionInspection === 'same' || sessionStamp?.allocationId === deps.allocationId)
        return { outcome: 'same', deferredStamps: null, commandFailures: [] };
      if (report === deps.emit) emitProgress(spec.sessionId, 'restore', 'Using workspace snapshot');
      await withinStep('restore', timers.restoreMs, signal, async stepSignal => {
        for (const root of roots) {
          if (!root.spec.git) continue;
          await configureGitAuthor(
            root.directory,
            (args, options) =>
              (sandbox?.runGit ?? runGit)(args, {
                ...options,
                cwd: root.directory,
                env,
                inheritEnv: false,
              }),
            root.spec.git.author,
            stepSignal
          );
        }
      });
      // A workspace snapshot restores files and no processes. Nothing setup or
      // start produced is running, and the agent can start what it needs, so no
      // command runs on this path.
      return {
        outcome: 'adopted',
        deferredStamps: [
          {
            directory: spec.directory,
            commit: await readHead(spec.directory),
            ...(sessionStamp?.workspacePrepared === false ? { workspacePrepared: false } : {}),
          },
        ],
        commandFailures: [],
      };
    }
    const inspectStartedAt = Date.now();
    // One budget for all roots: the route attempt has one deadline, so a slow
    // second repository must not wait past it for its own full allowance.
    const restoreBudget = createStepBudget(timers.restoreMs);
    const cloneBudget = createStepBudget(timers.cloneMs);
    // Concurrent roots of one route must not overwrite the single pathless
    // credential record with each other's root. Install one path-qualified
    // record per repository in a private SESSION_HOME for the reconcile
    // processes, ask Git for the request path there, and leave the shared
    // home's pathless host set installed for sibling sessions throughout.
    const multiRootCredentials = roots.length > 1;
    let reconcileHome: string | undefined;
    if (multiRootCredentials) {
      try {
        reconcileHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-reconcile-home-'));
        await writeGitCredentialRecordSet({
          home: reconcileHome,
          entries: roots.flatMap(root => {
            const rootGit = root.spec.git;
            return rootGit?.token === undefined
              ? []
              : [
                  {
                    url: credentialFreeGitUrl(rootGit.url),
                    token: rootGit.token,
                    platform: rootGit.platform,
                  },
                ];
          }),
        });
      } catch {
        if (reconcileHome !== undefined) {
          await fs.rm(reconcileHome, { recursive: true, force: true }).catch(() => undefined);
        }
        setStep('clone');
        throw new WrapperBootstrapError({
          code: 'WORKSPACE_SETUP_FAILED',
          message: 'Git credential setup failed',
          retryable: true,
        });
      }
    }
    const reconcileEnv = withGitLfsDisabledEnv(
      reconcileHome === undefined
        ? env
        : { ...env, SESSION_HOME: reconcileHome, ...MULTI_MEMBER_GIT_CREDENTIAL_ENV }
    );
    const writeRootCredential = !multiRootCredentials;
    let reconciled: Awaited<ReturnType<typeof reconcileRoots>>;
    // Other roots can finish while one fails; the failing operation's step wins
    // and no later success may overwrite it.
    let reconcileFailed = false;
    const guardedSetStep = (step: ControlPlanePreparationStep): void => {
      if (!reconcileFailed) setStep(step);
    };
    try {
      reconciled = await reconcileRoots(
        roots,
        {
          inspect: async (root, rootSignal) => {
            rootSignal.throwIfAborted();
            const { inspection } = await inspectWorkspace(root.directory);
            return inspection;
          },
          adopt: async (root, rootSignal) => {
            let checkoutStarted = false;
            try {
              return await adoptWorkspace(
                root,
                reconcileEnv,
                redact,
                step => {
                  if (step === 'checkout') checkoutStarted = true;
                  guardedSetStep(step);
                },
                restoreBudget,
                rootSignal,
                writeRootCredential
              );
            } catch (error) {
              if (!reconcileFailed) {
                reconcileFailed = true;
                setStep(checkoutStarted ? 'checkout' : 'restore');
              }
              throw error;
            }
          },
          clone: async (root, rootSignal) => {
            let checkoutStarted = false;
            if (roots.length === 1 && collectsReviewCheckoutDiagnostics(root.spec)) {
              reviewPreparations.set(root, {});
            }
            try {
              if (
                sandbox !== undefined &&
                (await workloadOwnsDirectory(root.directory, sandbox.workload.uid))
              ) {
                // A retry may find a checkout that this wrapper already gave to the
                // workload. Reuse it without cloning into a workload-owned path.
                if (root.spec.git === undefined) return;
                checkoutStarted = true;
                guardedSetStep('checkout');
                return await cloneBudget.spend(remainingMs =>
                  withinStep('checkout', remainingMs, rootSignal, stepSignal =>
                    checkoutWorkspace(
                      root,
                      reconcileEnv,
                      redact,
                      stepSignal,
                      false,
                      undefined,
                      writeRootCredential
                    )
                  )
                );
              }
              guardedSetStep('clone');
              return await cloneBudget.spend(remainingMs =>
                withinStep('clone', remainingMs, rootSignal, stepSignal =>
                  cloneWorkspace(
                    root,
                    reconcileEnv,
                    redact,
                    stepSignal,
                    () => {
                      checkoutStarted = true;
                      guardedSetStep('checkout');
                    },
                    sandbox && home,
                    writeRootCredential
                  )
                )
              );
            } catch (error) {
              // Capture the deadline before nameRepository prefixes the message.
              const review = reviewPreparations.get(root);
              if (review && error instanceof WrapperBootstrapError) {
                if (isTimeoutMessage('clone', error) || isTimeoutMessage('checkout', error)) {
                  review.timeoutSource = 'shared_budget';
                } else if (
                  error.subtype === 'git_clone_timeout' ||
                  error.subtype === 'git_checkout_timeout'
                ) {
                  review.timeoutSource = 'command';
                }
              }
              if (!reconcileFailed) {
                reconcileFailed = true;
                setStep(checkoutStarted ? 'checkout' : 'clone');
              }
              throw error;
            }
          },
          log,
        },
        signal
      );
    } finally {
      if (reconcileHome !== undefined) {
        await fs.rm(reconcileHome, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    signal.throwIfAborted();
    log(
      `control-plane workspace inspect session=${spec.sessionId} inspection=${reconciled.inspections.join(',')} elapsedMs=${Date.now() - inspectStartedAt}`
    );
    // The skip is only for a re-prepare that keeps every prepared root unchanged
    // and adds roots: every stored prepared root is still there and inspected
    // `same` (nothing adopted or cloned it), with its branch unchanged, and every
    // root that needed work is one the stored route never prepared. A removed
    // root, a changed branch, or a re-cloned checkout runs the commands again.
    const keptPreparedRoots = preparedRoots.every(stored => {
      // A route without `roots` prepares its one repository at the route
      // directory, which is the workspace itself: a re-prepare keeps that root
      // by keeping the route directory, even when its roots now live inside it.
      if (stored.repoFullName === undefined) return stored.directory === spec.directory;
      const index = roots.findIndex(root => root.directory === stored.directory);
      const incoming = index < 0 ? undefined : roots[index];
      if (incoming === undefined) return false;
      // Derive the requested branch exactly as `routeRoots` does for the stored
      // route: an observed root keeps the branch the user asked for, and
      // recomputing it from `branch` alone would never match.
      const requestedBranch = routeRoots(incoming.spec)[0]?.requestedBranch;
      return reconciled.inspections[index] === 'same' && requestedBranch === stored.requestedBranch;
    });
    const preparedDirectories = new Set(preparedRoots.map(root => root.directory));
    const addedOnlyNewRoots = roots.every(
      (root, index) =>
        reconciled.inspections[index] === 'same' || !preparedDirectories.has(root.directory)
    );
    const skipCommands = preparedRoots.length > 0 && keptPreparedRoots && addedOnlyNewRoots;
    await sandbox?.handover();
    // A clone or fetch left its root's own record. Restore the host set before
    // setup commands and the agent run: their git commands contact any host.
    await writeHostCredentialRecords();
    if (reconciled.kind === 'same' && keptPreparedRoots)
      return { outcome: 'same', deferredStamps: null, commandFailures: [] };
    const adopted = reconciled.kind === 'prepared' ? reconciled.adopted : false;
    const cloning = reconciled.kind === 'prepared' ? reconciled.cloning : false;
    setStep('setup');
    const fromEnvironmentSnapshot = reconciled.inspections.every(
      inspection => inspection === 'foreign'
    );
    // The leading commands belong to the environment's build and run only there.
    // This applies to a fresh start too, not only an adopted snapshot.
    const skippedSetupCommands = spec.environmentSetupCommandCount ?? 0;
    const setupCommands = (spec.setupCommands ?? []).slice(skippedSetupCommands);
    const startCommands = spec.startCommands ?? [];
    log(
      skipCommands
        ? `control-plane workspace setup skipped session=${spec.sessionId} reason=prepared_workspace_roots_added sessionSetupCommands=${setupCommands.length} startCommands=${startCommands.length}`
        : `control-plane workspace setup session=${spec.sessionId} fromEnvironmentSnapshot=${fromEnvironmentSnapshot} preparedWorkspaceReused=${preparedRoots.length > 0} environmentBuildCommands=${skippedSetupCommands} sessionSetupCommands=${setupCommands.length} startCommands=${startCommands.length}`
    );
    if (!skipCommands && preparedRoots.length > 0) {
      // A prepared workspace whose roots changed: the commands run as a fresh
      // preparation does, because that workspace is no longer the one prepared.
      log(
        `control-plane workspace setup repeated session=${spec.sessionId} reason=prepared_roots_changed sessionSetupCommands=${setupCommands.length} startCommands=${startCommands.length}`
      );
    }
    const commandFailures: ControlPlaneCommandFailure[] = [];
    if (!skipCommands) {
      await runPreparationCommands(
        spec,
        setupCommands,
        'session_setup',
        sandbox?.env ?? env,
        redact,
        commandFailures,
        signal,
        report,
        sandbox?.runSetup
      );
      await runPreparationCommands(
        spec,
        startCommands,
        'start',
        sandbox?.env ?? env,
        redact,
        commandFailures,
        signal,
        report,
        sandbox?.runSetup
      );
    }
    // The callback reports whether the recovery steps actually applied. A clone
    // with no `.git` yet, or a surviving workspace, never runs it.
    const recoveryApplied =
      cloning || adopted ? ((await onReplacementWorkspace?.()) ?? false) : false;
    // A surviving workspace whose prepared root set changed runs its commands
    // again but is still the same workspace: nothing was cloned or adopted.
    const preparedOutcome: ControlPlaneWorkspaceOutcome =
      reconciled.kind === 'same' ? 'same' : adopted ? 'adopted' : 'cloned';
    const stamps: Array<{ directory: string; commit: string }> = [];
    for (const root of roots) {
      stamps.push({
        directory: root.directory,
        commit: await readHead(root.directory),
      });
    }
    // Recovery requested but not applied: defer the current-allocation stamp until
    // after the deferred import, so a crash in between cannot leave a stamp that
    // makes the next preparation look like a surviving workspace.
    if (!spec.freshAllocation && spec.worktreeRecovery !== undefined && !recoveryApplied) {
      log(
        `control-plane workspace stamp deferred session=${spec.sessionId} elapsedMs=${Date.now() - workspaceStartedAt}`
      );
      return {
        outcome: preparedOutcome,
        deferredStamps: stamps,
        commandFailures: commandFailures.slice(0, CONTROL_PLANE_COMMAND_FAILURES_MAX),
      };
    }
    for (const stamp of stamps) {
      await writeStamp(stamp.directory, { allocationId: deps.allocationId, commit: stamp.commit });
    }
    log(
      `control-plane workspace prepared session=${spec.sessionId} outcome=${preparedOutcome} elapsedMs=${Date.now() - workspaceStartedAt}`
    );
    return {
      outcome: preparedOutcome,
      deferredStamps: null,
      commandFailures: commandFailures.slice(0, CONTROL_PLANE_COMMAND_FAILURES_MAX),
    };
  }

  /**
   * Run one command list at the route directory. Session setup and start
   * commands are non-fatal: failures are collected for `session.ready` and the
   * next command still runs.
   */
  async function runPreparationCommands(
    spec: ControlPlaneRouteSpec,
    commands: readonly string[],
    kind: ControlPlaneSetupCommandKind,
    env: Record<string, string>,
    redact: (text: string) => string,
    failures: ControlPlaneCommandFailure[],
    signal: AbortSignal,
    report: (frame: ControlPlaneWrapperFrame) => void = deps.emit,
    execute?: RunSetupCommand
  ): Promise<void> {
    if (commands.length === 0) return;
    // The setup events create the kind-specific preparation phase; a generic
    // `setup` progress line would leave an empty phase before them.
    // The Session renders the setup events as per-command preparation steps.
    const reported = await repository.runSetupCommands(
      {
        commands: [...commands],
        kind,
        directory: spec.directory,
        env,
        redact,
        signal,
        continueOnFailure: true,
        onEvent: event =>
          report({ type: 'session.events', sessionId: spec.sessionId, events: [event] }),
        logContext: `sessionId=${spec.sessionId} kiloSessionId=${spec.kiloSessionId} attemptId=${spec.attemptId} kind=${kind}`,
      },
      execute
    );
    failures.push(...reported);
  }

  async function resolveKiloSession(
    spec: ControlPlaneRouteSpec,
    directory: string,
    env: Record<string, string>,
    config: KiloRuntimeConfig,
    client: Harness,
    signal: AbortSignal,
    restoreFiles: boolean,
    restoreRoots: RestoreRoots | undefined,
    snapshotRestore: NonNullable<Parameters<Harness['open']>[0]['snapshotRestore']>
  ): Promise<void> {
    const readHistoryPage = spec.freshAllocation ? undefined : deps.readHistoryPage;
    await workspaceHistory.open(client, {
      sessionId: spec.kiloSessionId,
      ...(readHistoryPage
        ? {
            readHistoryPage: (cursor: string | undefined) =>
              readHistoryPage({
                sessionId: spec.sessionId,
                kiloSessionId: spec.kiloSessionId,
                cursor,
                signal,
              }),
          }
        : {}),
      directory,
      env,
      config,
      signal,
      restoreFiles,
      ...(spec.freshAllocation ? { freshAllocation: true } : {}),
      snapshotRestore,
      ...(restoreRoots === undefined ? {} : { roots: restoreRoots }),
      onRestore: () => emitProgress(spec.sessionId, 'kilo_session', 'Loading session history'),
    });
  }

  async function withRuntimeStartRetry<T>(
    key: string,
    operation: () => Promise<T>,
    isCurrent: () => boolean
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= STEP_RETRY_ATTEMPTS; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        // An MCP, credential-class, or authorization-policy drift against the shared runtime is
        // permanent for this key; retrying would drop the existing runtime and accept the changed
        // configuration.
        if (
          !isCurrent() ||
          error instanceof KiloWorktreeMcpMismatchError ||
          error instanceof KiloWorktreeCredentialClassMismatchError ||
          error instanceof InvalidKiloConfigurationError ||
          error instanceof KiloWorktreePolicyMismatchError
        ) {
          throw error;
        }
        lastError = error;
        // M1: a hung spawn leaves `ensure` returning the same pending promise,
        // so drop the runtime before the retry starts a fresh one.
        deps.runtimes.remove(key);
      }
    }
    throw lastError;
  }

  /**
   * Whether any route other than `excludeSessionId` still holds `key`. Counts
   * prepared routes and in-flight prepares that are not themselves released, so
   * a route releasing while a sibling prepare is still running is not the last.
   */
  function hasRoutesForKey(key: string, excludeSessionId: string): boolean {
    for (const [sessionId, route] of prepared) {
      if (sessionId !== excludeSessionId && route.key === key) return true;
    }
    for (const [sessionId, record] of preparing) {
      if (sessionId === excludeSessionId || record.controller.signal.aborted) continue;
      if (record.runtimeKey === key) return true;
    }
    return false;
  }

  /**
   * Whether `prepare` for `sessionId` reuses its current runtime and ignores a
   * newly offered configuration: an unreleased in-flight prepare, or a prepared
   * route whose runtime is still available.
   */
  function callerKeepsRuntime(sessionId: string, key: string): boolean {
    const record = preparing.get(sessionId);
    if (record && !record.controller.signal.aborted && record.runtimeKey === key) return true;
    const route = prepared.get(sessionId);
    return route?.key === key && !deps.runtimes.isUnavailable(key);
  }

  /**
   * Finish a route that left `prepared`, or never reached it. When it was the
   * last holder of its runtime key the process is released: the runtime's owned
   * process scope reaps the background processes it started, so walking a dying
   * client would only emit false unreaped-process diagnostics. When a sibling
   * still holds the key, the route's Kilo session tree is aborted instead.
   */
  function finishReleasedRoute(input: {
    key: string;
    sessionId: string;
    spec: ControlPlaneRouteSpec;
  }): void {
    if (!hasRoutesForKey(input.key, input.sessionId)) {
      deps.runtimes.release(input.key);
      profileMaterializer.release(routeHome(input.spec, homeRoots));
      workspaceConfigurations.delete(input.key);
      workspaceMcpGrants.delete(input.key);
      return;
    }
    // Resolve the CURRENT live client: a restart replaces the runtime on a new
    // port, and reading `.client` during a restart throws. When no client is
    // live the old process is gone, so its sessions are dead and cleanup is a
    // no-op rather than an error.
    const client = deps.runtimes.getLiveClient(input.key);
    if (!client) return;
    const entry: InflightCleanup = {
      controller: new AbortController(),
      promise: Promise.resolve(),
      key: input.key,
      directory: input.spec.directory,
      kiloSessionId: input.spec.kiloSessionId,
    };
    entry.promise = client
      .release({
        directory: input.spec.directory,
        sessionId: input.spec.kiloSessionId,
        deadlineMs: releaseCleanupDeadlineMs,
        signal: entry.controller.signal,
      })
      .then(result => {
        if (!result.ok) {
          log(
            `control-plane release cleanup incomplete session=${input.sessionId} sessions=${result.sessions} failures=${result.failures}`
          );
        }
        // Closed native record: counts only, never a handle or session body.
        deps.onNativeDiagnostic?.('session.task', {
          phase: result.ok ? 'finished' : 'failed',
          stage: 'process_cleanup',
          ok: result.ok,
          sessionCount: result.sessions,
          failureCount: result.failures,
          elapsedMs: result.elapsedMs,
          sessionId: input.sessionId,
        });
      })
      .catch(() => undefined);
    const walkers = releaseCleanups.get(input.sessionId) ?? new Set<InflightCleanup>();
    releaseCleanups.set(input.sessionId, walkers);
    walkers.add(entry);
    void entry.promise.finally(() => {
      walkers.delete(entry);
      if (walkers.size === 0) releaseCleanups.delete(input.sessionId);
    });
  }

  /**
   * Stop any release cleanup still walking the binding being prepared before it
   * resolves the same Kilo session. Cleanups for another binding — a superseded
   * native session on a shared runtime, or an older binding of this session
   * still walking — are left to finish on their own. Bounded by each cleanup's
   * own deadline.
   */
  async function settleReleaseCleanup(binding: {
    sessionId: string;
    key: string;
    directory: string;
    kiloSessionId: string;
  }): Promise<void> {
    const walkers = releaseCleanups.get(binding.sessionId);
    if (!walkers) return;
    const matching = [...walkers].filter(
      entry =>
        entry.key === binding.key &&
        entry.directory === binding.directory &&
        entry.kiloSessionId === binding.kiloSessionId
    );
    if (matching.length === 0) return;
    for (const entry of matching) entry.controller.abort();
    await Promise.all(matching.map(entry => entry.promise));
  }

  /**
   * The single finalizer for a preparing record: run it exactly when this owner
   * is the active record leaving `preparing` and its session never made it into
   * `prepared`.
   */
  function finalizePreparingOwner(owner: PreparingRoute, spec: ControlPlaneRouteSpec): void {
    if (preparing.get(spec.sessionId) !== owner) return;
    preparing.delete(spec.sessionId);
    if (prepared.has(spec.sessionId)) return;
    finishReleasedRoute({
      key: owner.runtimeKey,
      sessionId: spec.sessionId,
      spec,
    });
  }

  async function runPrepare(
    spec: ControlPlaneRouteSpec,
    credentials: ControlPlaneSessionCredentialsPayload | undefined,
    owner: PreparingRoute,
    /**
     * The roots the stored prepared route already prepared, when this
     * preparation re-prepares that route. Empty for a fresh preparation.
     */
    preparedRoots: readonly RouteRoot[] = []
  ): Promise<void> {
    const sessionId = spec.sessionId;
    const signal = owner.controller.signal;
    let currentStep: ControlPlanePreparationStep = 'kilo_runtime';
    const kiloConfig = spec.kilo;
    // Spec §6: behind the runtime credential proxy the wrapper talks to the
    // Worker facade with the scope's runtime-proxy handle; otherwise it uses the
    // spec's alias and targets.
    const kiloToken = credentials?.proxy?.handle ?? credentials?.kilo.token ?? kiloConfig?.token;
    if (!kiloConfig || !kiloToken) {
      log(`control-plane prepare is missing the Kilo context session=${sessionId}`);
      emitFailure(sessionId, 'kilo_runtime');
      return;
    }
    if (spec.freshAllocation && spec.workspaceSnapshot) {
      emitFailure(sessionId, 'restore', { reason: 'invalid_configuration' });
      return;
    }
    const key = runtimeKey(spec);
    // The route directory is the Kilo cwd. The git roots are where repositories
    // are cloned; they are the directory itself only for a route with one root.
    const directory = spec.directory;
    const roots = prepareRoots(spec, credentials);
    const kiloAuth: WorktreeKiloAuth = {
      scopeId: kiloConfig.scopeId,
      token: kiloToken,
      ...(kiloConfig.containmentEnabled === undefined
        ? {}
        : { containmentEnabled: kiloConfig.containmentEnabled }),
      ...(kiloConfig.organizationId === undefined
        ? {}
        : { organizationId: kiloConfig.organizationId }),
      targets: credentials?.proxy?.targets ?? kiloConfig.targets,
    };
    const home = routeHome(spec, homeRoots);
    log(`control-plane prepare received session=${sessionId} directory=${directory}`);

    try {
      // Built inside the failure scope: an over-limit CLI config must surface as
      // `session.failed`, not reject the prepare promise (which the caller
      // swallows while the route waits out its timeout).
      const previousMcpGrant = workspaceMcpGrants.get(key);
      const cloudAgentMcp = spec.freshAllocation
        ? undefined
        : workspaceMcpGrant(key, credentials?.cloudAgentMcp);
      const { env, config } = buildWorktreeKiloEnvironment(
        directory,
        home,
        kiloAuth,
        spec.env ?? {},
        inheritedEnv,
        spec.mcp,
        {
          ...spec,
          ...(cloudAgentMcp === undefined ? {} : { cloudAgentMcp }),
          gitSigning: credentials?.git?.signing,
        }
      );
      const builtEnv = withRuntimeProfileEnvironment(env, spec);
      const runtimeEnvironment = deps.runtimeEnvironment;
      const preflightEnv =
        backend.kind === 'kilo2' && spec.cloudWakeup && runtimeEnvironment
          ? await withOneRetry(
              () =>
                withinStep('kilo_runtime', timers.kiloRuntimeStartMs, signal, () =>
                  runtimeEnvironment(spec, builtEnv)
                ),
              () => !signal.aborted
            )
          : undefined;
      validateRuntimeConfig(preflightEnv ?? builtEnv, config);
      const redact = createSecretRedactor(
        inheritedEnv,
        [
          spec.env ?? {},
          {
            ...builtEnv,
            ...(credentials?.git?.token ? { GIT_TOKEN: credentials.git.token } : {}),
            ...(cloudAgentMcp ? { CLOUD_AGENT_MCP_TOKEN: cloudAgentMcp.token } : {}),
          },
        ],
        spec.secretEnvKeys ?? [],
        config
      );
      const needsWorkspace =
        spec.workspaceSnapshot !== undefined ||
        Boolean(spec.git) ||
        (spec.setupCommands?.length ?? 0) > 0 ||
        (spec.startCommands?.length ?? 0) > 0;
      // M3: clone/checkout/setup mutate a shared worktree. Serialize per
      // directory and inspect the stamp inside the lock, so a waiting session
      // sees the finished workspace and skips the work.
      let workspace: ControlPlaneWorkspaceOutcome | undefined;
      let workspaceCommandFailures: ControlPlaneCommandFailure[] = [];
      let replacementWorkspace = false;
      let localRecoveryApplied = false;
      let deferredRuntimeStarted = false;
      let runtimeWasReused = false;
      const recovery = spec.freshAllocation ? undefined : spec.worktreeRecovery;
      // The roots whose saved changes are back. A root whose changes were not
      // restored keeps ingest restoration; one that was must not get older diffs.
      const recoveredRoots = new Set<string>();
      // Older ingest restoration must not overwrite newer local recovery. That is
      // proven for a replacement workspace whose recovery applied, and for a
      // surviving workspace this allocation already stamped (a wrapper restart
      // after the stamp but before import). An unstamped repository is a partial
      // preparation, not proof of recovery, so it keeps ingest restoration.
      // A continued session clones the source transcript but must not let
      // historical ingest files overwrite the pushed branch, which is the source
      // of truth. `spec.continuation` is the server-only marker for that case;
      // transcript import still runs for the message history.
      const restoreFilesFor = (): boolean =>
        spec.freshAllocation !== true &&
        spec.workspaceSnapshot === undefined &&
        spec.continuation !== true &&
        !(replacementWorkspace && localRecoveryApplied) &&
        !(recovery !== undefined && workspace === 'same');
      // One owner for runtime profile, runtime start and session resolution, shared
      // by the normal path after the lock and the deferred path inside it.
      const ensureRuntimeAndSession = async (restoreFiles: boolean): Promise<void> => {
        const installsSkills = spec.runtimeSkills?.some(skill => skill.source !== undefined);
        currentStep = installsSkills ? 'setup' : 'kilo_runtime';
        signal.throwIfAborted();
        await profileMaterializer.materialize(home, spec, {
          run: (command, args, options) =>
            (deps.runSkillInstall ?? runProcess)(command, args, {
              ...options,
              spawn: deps.spawnSetup,
            }),
          signal,
          ...(deps.sandboxWorkload === undefined
            ? {}
            : {
                trustedUid: deps.sandboxWorkload.uid,
                trustedOwner: { uid: deps.sandboxWorkload.uid, gid: deps.sandboxWorkload.gid },
              }),
          onProgress: detail => {
            if (!signal.aborted) emitProgress(sessionId, 'setup', detail);
          },
        });
        if (signal.aborted) return;
        currentStep = 'kilo_runtime';
        emitProgress(sessionId, 'kilo_runtime');
        runtimeWasReused = !deps.runtimes.isUnavailable(key);
        const client = await withRuntimeStartRetry(
          key,
          () =>
            withinStep('kilo_runtime', timers.kiloRuntimeStartMs, signal, async () => {
              // Removing a failed runtime revokes its wakeup secret.
              const env = (await runtimeEnvironment?.(spec, builtEnv)) ?? builtEnv;
              signal.throwIfAborted();
              return deps.runtimes.ensure({
                key,
                directory,
                env,
                config,
                ...(spec.secretEnvKeys === undefined ? {} : { secretEnvKeys: spec.secretEnvKeys }),
              });
            }),
          () => !signal.aborted
        );
        if (!runtimeWasReused) commitWorkspaceMcpGrant(key, cloudAgentMcp);
        if (signal.aborted) return;
        currentStep = 'kilo_session';
        emitProgress(sessionId, 'kilo_session');
        await settleReleaseCleanup({
          sessionId,
          key,
          directory,
          kiloSessionId: spec.kiloSessionId,
        });
        signal.throwIfAborted();
        await withOneRetry(
          async attempt => {
            const snapshotRestore: NonNullable<Parameters<Harness['open']>[0]['snapshotRestore']> =
              { timings: {} };
            let failed = false;
            let final = false;
            try {
              await withinStep('kilo_session', timers.kiloSessionMs, signal, async stepSignal => {
                await Promise.all([
                  resolveKiloSession(
                    spec,
                    directory,
                    builtEnv,
                    config,
                    client,
                    stepSignal,
                    restoreFiles,
                    // A V2 route sends each restored diff to the root that contains it.
                    hasEnvironmentRoots(roots)
                      ? {
                          directories: roots.map(root => root.directory),
                          recovered: [...recoveredRoots],
                        }
                      : undefined,
                    snapshotRestore
                  ),
                  workspaceHistory.preload(client, spec, { env: builtEnv, config }, stepSignal),
                ]);
              });
            } catch (error) {
              failed = true;
              final = isPermanentSessionFailure(error);
              throw error;
            } finally {
              if (snapshotRestore.startedAt !== undefined) {
                try {
                  const result =
                    snapshotRestore.result ??
                    ({
                      outcome: signal.aborted ? 'cancelled' : 'failed',
                      reason: 'restore_error',
                    } as const);
                  deps.emit({
                    type: 'session.restore_attempt',
                    sessionId,
                    attempt,
                    ...snapshotRestore.timings,
                    durationMs:
                      snapshotRestore.durationMs ??
                      Math.round(performance.now() - snapshotRestore.startedAt),
                    ...result,
                    willRetry: failed && !final && !signal.aborted && attempt < STEP_RETRY_ATTEMPTS,
                  });
                } catch {
                  // Diagnostic delivery must not change preparation's result.
                }
              }
            }
          },
          () => !signal.aborted
        );
      };
      await withWorkspaceLock(directory, async () => {
        signal.throwIfAborted();
        if (!needsWorkspace) {
          await mkdir(directory);
          return;
        }
        const preparedWorkspace = await prepareWorkspace(
          spec,
          roots,
          home,
          additionalHostCredentials(credentials?.gitCredentials),
          builtEnv,
          redact,
          step => {
            currentStep = step;
          },
          signal,
          async () => {
            replacementWorkspace = true;
            if (!recovery || signal.aborted) return false;
            currentStep = 'restore';
            try {
              emitProgress(sessionId, 'restore', 'Restoring saved worktree changes');
              const diffs = await restoreRootRecoveries({
                cwd: directory,
                roots: routeRoots(spec),
                recovery,
                env: builtEnv,
                signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
                restore: deps.recoverWorktree ?? restoreWorktreeRecovery,
                onRoot: (rootDirectory, recovered) => {
                  if (recovered) recoveredRoots.add(rootDirectory);
                },
              });
              log(
                `local worktree recovery session=${sessionId} applied=${diffs.applied} skipped=${diffs.skipped} total=${diffs.total}`
              );
              localRecoveryApplied = recoveredRoots.size === roots.length;
              const incomplete = await reportRestoreIncomplete({
                diffs,
                identity: `kiloSessionId=${spec.kiloSessionId}`,
                log,
              });
              if (incomplete) emitProgress(sessionId, 'restore', incomplete.message);
              return localRecoveryApplied;
            } catch {
              signal.throwIfAborted();
              log(`local worktree recovery session=${sessionId} failed; continuing`);
              emitProgress(
                sessionId,
                'restore',
                'Saved worktree changes could not be restored; continuing'
              );
              return false;
            }
          },
          preparedRoots,
          deps.emit,
          spec.kilo?.scopeId,
          undefined,
          credentials?.git
        );
        workspace = preparedWorkspace.outcome;
        workspaceCommandFailures = preparedWorkspace.commandFailures;
        if (spec.git) {
          for (const root of roots) {
            signal.throwIfAborted();
            const origin = await normalizeOriginCredential({
              git: args =>
                runGit(args, {
                  cwd: root.directory,
                  env: builtEnv,
                  inheritEnv: false,
                  timeoutMs: LOCAL_GIT_TIMEOUT_MS,
                  signal,
                }),
              directory: root.directory,
            });
            signal.throwIfAborted();
            if (origin === 'failed') {
              log(`control-plane Git origin normalization failed session=${sessionId}`);
            }
          }
        }
        if (preparedWorkspace.deferredStamps === null || signal.aborted) return;
        // Recovery import completes under the workspace lock before stamping.
        deferredRuntimeStarted = true;
        await ensureRuntimeAndSession(restoreFilesFor());
        if (!signal.aborted) {
          for (const stamp of preparedWorkspace.deferredStamps) {
            await writeStamp(stamp.directory, {
              allocationId: deps.allocationId,
              commit: stamp.commit,
              ...(stamp.workspacePrepared === false ? { workspacePrepared: false } : {}),
            });
          }
        }
      });
      if (signal.aborted) {
        return;
      }
      if (recovery && !replacementWorkspace) {
        log(`local worktree recovery session=${sessionId} skipped reason=surviving_workspace`);
      }
      if (!deferredRuntimeStarted) {
        await ensureRuntimeAndSession(restoreFilesFor());
      }
      if (signal.aborted) return;
      if (!needsWorkspace) {
        await withWorkspaceLock(directory, async () => {
          if (await readStamp(directory)) return;
          await writeStamp(directory, {
            allocationId: deps.allocationId,
            ...(spec.kilo?.scopeId.startsWith('worktree_')
              ? { workspaceId: spec.kilo.scopeId, directory }
              : {}),
            commit: '',
            workspacePrepared: false,
          });
        });
      }
      if (spec.kilo?.scopeId.startsWith('worktree_')) {
        await withWorkspaceLock(directory, async () => {
          const stamp = await readStamp(directory);
          await writeStamp(directory, {
            allocationId: deps.allocationId,
            commit: await headCommit(directory, builtEnv, signal),
            workspaceId: spec.kilo?.scopeId,
            directory,
            ...(stamp?.workspacePrepared === false ? { workspacePrepared: false } : {}),
          });
        });
      }
      if (signal.aborted) return;
      prepared.set(sessionId, {
        key,
        spec,
        directory,
        home,
        kilo: kiloAuth,
      });
      // A credentials frame that arrived while this route was preparing is
      // applied before the route reports ready; a release during the apply
      // suppresses ready and leaves the already-released route torn down.
      const pending = owner.pendingCredentials;
      owner.pendingCredentials = undefined;
      const grantChanged = cloudAgentMcp !== previousMcpGrant;
      if (pending || (grantChanged && (runtimeWasReused || hasRoutesForKey(key, sessionId)))) {
        const installCredentials = pending ?? {
          ...credentials,
          sessionId,
          kilo: credentials?.kilo ?? { token: kiloToken },
          cloudAgentMcp: undefined,
        };
        const retainedGrant = workspaceMcpGrants.get(key);
        const prepareGrant = newestMcpGrant(cloudAgentMcp, pending?.cloudAgentMcp);
        const installGrant =
          retainedGrant === previousMcpGrant
            ? prepareGrant
            : newestMcpGrant(prepareGrant, retainedGrant);
        try {
          await applyCredentialsFor(installCredentials, installGrant);
        } catch (error) {
          log(
            `control-plane buffered credential apply failed session=${sessionId} error=${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
      if (signal.aborted) return;
      deps.onPreparedRoute?.(spec);
      emitSessionReadyNative(sessionId);
      const reviewCheckout = takeReviewCheckoutDiagnostics(roots);
      deps.emit({
        type: 'session.ready',
        sessionId,
        ...(workspace ? { workspace } : {}),
        ...(reviewCheckout === undefined ? {} : { reviewCheckout }),
        ...(workspaceCommandFailures.length > 0
          ? { commandFailures: workspaceCommandFailures }
          : {}),
      });
      log(`control-plane prepare ready session=${sessionId} directory=${directory}`);
    } catch (error) {
      if (signal.aborted) return;
      log(
        `control-plane prepare failed session=${sessionId} step=${currentStep} error=${redactSecrets(
          error instanceof Error ? error.message : String(error),
          credentials?.cloudAgentMcp ? [credentials.cloudAgentMcp.token] : []
        )}${
          error instanceof WrapperBootstrapError && error.gitFailure ? ` ${error.gitFailure}` : ''
        }`
      );
      const reviewCheckout = takeReviewCheckoutDiagnostics(roots);
      emitFailure(sessionId, currentStep, { error, reviewCheckout });
    }
  }

  async function installCredentialsFor(
    credentials: ControlPlaneSessionCredentialsPayload
  ): Promise<void> {
    const route = prepared.get(credentials.sessionId);
    if (!route) {
      const preparation = preparing.get(credentials.sessionId);
      if (preparation && !preparation.controller.signal.aborted)
        preparation.pendingCredentials = credentials;
      return;
    }
    await applyCredentialsFor(credentials, workspaceMcpGrant(route.key, credentials.cloudAgentMcp));
  }

  async function applyCredentialsFor(
    credentials: ControlPlaneSessionCredentialsPayload,
    cloudAgentMcp: ControlPlaneSessionCredentialsPayload['cloudAgentMcp']
  ): Promise<void> {
    const route = prepared.get(credentials.sessionId);
    if (!route) {
      const preparation = preparing.get(credentials.sessionId);
      if (preparation && !preparation.controller.signal.aborted)
        preparation.pendingCredentials = credentials;
      return;
    }
    const { env, config } = buildWorktreeKiloEnvironment(
      route.directory,
      route.home,
      {
        ...route.kilo,
        token: credentials.proxy?.handle ?? credentials.kilo.token,
        targets: credentials.proxy?.targets ?? route.kilo.targets,
      },
      route.spec.env ?? {},
      inheritedEnv,
      route.spec.mcp,
      {
        ...route.spec,
        ...(cloudAgentMcp === undefined ? {} : { cloudAgentMcp }),
        gitSigning: credentials.git?.signing,
      }
    );
    const nextEnv = withRuntimeProfileEnvironment(env, route.spec);
    const runtimeEnv = (await deps.runtimeEnvironment?.(route.spec, nextEnv)) ?? nextEnv;
    validateRuntimeConfig(runtimeEnv, config);
    await deps.runtimes.installCredentials(route.key, runtimeEnv, cloudAgentMcp, config);
    commitWorkspaceMcpGrant(route.key, cloudAgentMcp);
    if (credentials.git?.token && route.spec.git) {
      // The helper re-reads the record on the next git command, so the agent's
      // push/fetch picks up the renewed token while `origin` stays credential-free.
      try {
        await writeGitCredentialRecords({
          home: route.home,
          credentials: [
            {
              url: credentialFreeGitUrl(route.spec.git.url),
              token: credentials.git.token,
              platform: credentials.git.platform ?? route.spec.git.platform,
            },
            ...additionalHostCredentials(credentials.gitCredentials),
          ],
        });
      } catch {
        log(`control-plane Git credential record refresh failed session=${credentials.sessionId}`);
      }
    }
  }

  function sandboxIsolationError(): SandboxPrepareError {
    log('sandbox_workload_isolation_failed');
    return new SandboxPrepareError(
      'sandbox_exec_isolation_unavailable',
      undefined,
      false,
      'Workload isolation is unavailable'
    );
  }

  async function prepareSandbox(
    input: SandboxPrepareSpec,
    credentials: SandboxPrepareCredentials | undefined,
    externalSignal?: AbortSignal
  ): Promise<PrepareSandboxResult> {
    const routeSpec: ControlPlaneRouteSpec = {
      sessionId: input.sessionId,
      kiloSessionId: input.sessionId,
      directory: input.directory,
      createdOnPlatform: 'sandbox-v1',
      attemptId: input.attemptId,
      ...(input.git === undefined ? {} : { git: { ...input.git, token: credentials?.git?.token } }),
      ...(input.branch === undefined ? {} : { branch: input.branch }),
      ...(input.branchMode === undefined ? {} : { branchMode: input.branchMode }),
      ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
      ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
      ...(input.roots === undefined ? {} : { roots: input.roots }),
      ...(input.workspaceSnapshot === undefined
        ? {}
        : { workspaceSnapshot: input.workspaceSnapshot }),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.setupCommands === undefined ? {} : { setupCommands: input.setupCommands }),
      ...(input.startCommands === undefined ? {} : { startCommands: input.startCommands }),
      ...(input.environmentSetupCommandCount === undefined
        ? {}
        : { environmentSetupCommandCount: input.environmentSetupCommandCount }),
    };
    const home = routeHome(routeSpec, homeRoots);
    const roots = prepareRoots(routeSpec, credentials);
    const workload = deps.sandboxWorkload;
    if (workload === undefined || path.resolve(home) === path.resolve(workload.home))
      throw sandboxIsolationError();
    const { cloneEnv, setupEnv } = sandboxPreparationEnvironments(
      routeSpec,
      inheritedEnv,
      home,
      workload.home
    );
    const runSandboxGit =
      deps.runGit ??
      ((args, options) => runWorkloadGit(workload, inheritedEnv.PATH, args, options));
    const spawnSetup = deps.spawnSetup ?? spawn;
    const isolatedSetup =
      deps.runSetup ??
      setupRunner((command, args, options) =>
        spawnSetup(command, args, { ...options, uid: workload.uid, gid: workload.gid })
      );
    const redact = createSecretRedactor(
      inheritedEnv,
      [
        input.env ?? {},
        ...(credentials?.git?.token === undefined ? [] : [{ GIT_TOKEN: credentials.git.token }]),
      ],
      []
    );
    const controller = new AbortController();
    const signal =
      externalSignal === undefined
        ? controller.signal
        : AbortSignal.any([externalSignal, controller.signal]);
    log(`control-plane sandbox prepare received directory=${input.directory} mode=${input.mode}`);
    let currentStep: ControlPlanePreparationStep = 'sandbox_start';
    try {
      await mkdir(input.directory);
      const result = await withWorkspaceLock(input.directory, async () => {
        try {
          await mkdir(home);
          await protectWrapperState([home]);
          ensureWorkloadHome(workload);
        } catch {
          throw sandboxIsolationError();
        }
        if (input.retainedAllocationId !== undefined && (await readStamp(input.directory))) {
          // A lost prepare reply can leave a valid stamp on the verified root.
          // Use the strict restore path for that stamp. An unstamped root still
          // needs preparation on this disk.
          routeSpec.workspaceSnapshot = {
            sourceAllocationId: input.retainedAllocationId,
            workspaceId: input.workspaceId,
            directory: input.directory,
          };
        }
        const prepared = await prepareWorkspace(
          routeSpec,
          roots,
          home,
          additionalHostCredentials(credentials?.gitCredentials),
          cloneEnv,
          redact,
          step => {
            currentStep = step;
          },
          signal,
          undefined,
          [],
          () => undefined,
          input.workspaceId,
          {
            env: setupEnv,
            workload,
            runSetup: isolatedSetup,
            runGit: runSandboxGit,
            handover: async () => {
              try {
                await handOverWorkspace(workload, input.directory, signal);
              } catch (error) {
                if (signal.aborted) throw error;
                throw sandboxIsolationError();
              }
            },
          },
          credentials?.git
        );
        if (routeSpec.workspaceSnapshot !== undefined) {
          for (const root of roots) {
            if (root.directory === input.directory) continue;
            await writeStamp(root.directory, {
              allocationId: deps.allocationId,
              commit: await headCommit(root.directory, cloneEnv, signal, runSandboxGit),
            });
          }
        }
        await writeStamp(input.directory, {
          allocationId: deps.allocationId,
          commit: await headCommit(input.directory, cloneEnv, signal, runSandboxGit),
          workspaceId: input.workspaceId,
          directory: input.directory,
        });
        return prepared;
      });
      const commands =
        Math.max(
          0,
          (input.setupCommands?.length ?? 0) - (input.environmentSetupCommandCount ?? 0)
        ) + (input.startCommands?.length ?? 0);
      return {
        outcome: input.mode === 'blank' ? 'blank' : result.outcome,
        setupExecuted:
          routeSpec.workspaceSnapshot === undefined && result.outcome !== 'same' && commands > 0,
        commandFailures: result.commandFailures.length,
      };
    } catch (error) {
      signal.throwIfAborted();
      const subtype = error instanceof WrapperBootstrapError ? error.subtype : undefined;
      log(
        `control-plane sandbox prepare failed workspace=${input.workspaceId} step=${currentStep}${
          subtype === undefined ? '' : ` subtype=${subtype}`
        } error=${redact(error instanceof Error ? error.message : String(error))}${
          error instanceof WrapperBootstrapError && error.gitFailure ? ` ${error.gitFailure}` : ''
        }`
      );
      reportPreparationFailure(currentStep, subtype);
      if (error instanceof SandboxPrepareError) throw error;
      if (error instanceof WrapperBootstrapError) {
        throw new SandboxPrepareError(
          'workspace_setup_failed',
          error.subtype,
          error.retryable,
          error.message
        );
      }
      throw new SandboxPrepareError(
        'workspace_setup_failed',
        undefined,
        true,
        error instanceof Error ? error.message : 'workspace preparation failed'
      );
    }
  }

  return {
    prepareSandbox,
    workspaceConfiguration(spec, offered) {
      const key = workspaceConfigRuntimeKey(spec);
      const retained =
        callerKeepsRuntime(spec.sessionId, key) || hasRoutesForKey(key, spec.sessionId)
          ? workspaceConfigurations.get(key)
          : undefined;
      if (retained !== undefined) return retained;
      workspaceConfigurations.set(key, offered);
      return offered;
    },
    prepare: function prepare(spec, credentials) {
      const existing = preparing.get(spec.sessionId);
      if (
        existing &&
        !existing.controller.signal.aborted &&
        existing.attemptId === spec.attemptId
      ) {
        return existing.promise;
      }
      if (existing) {
        existing.controller.abort();
        const owner: PreparingRoute = {
          attemptId: spec.attemptId,
          promise: Promise.resolve(),
          controller: new AbortController(),
          runtimeKey: runtimeKey(spec),
        };
        owner.promise = existing.promise
          .then(() => {
            if (owner.controller.signal.aborted) return;
            preparing.delete(spec.sessionId);
            // A frame buffered on this owner would be lost when the re-entrant
            // prepare creates a fresh owner for the same session.
            const pending = owner.pendingCredentials;
            const next = prepare(spec, credentials);
            if (pending) {
              const created = preparing.get(spec.sessionId);
              if (created) created.pendingCredentials = pending;
            }
            return next;
          })
          .finally(() => finalizePreparingOwner(owner, spec));
        preparing.set(spec.sessionId, owner);
        return owner.promise;
      }
      const owner: PreparingRoute = {
        attemptId: spec.attemptId,
        promise: Promise.resolve(),
        controller: new AbortController(),
        runtimeKey: runtimeKey(spec),
      };
      const route = prepared.get(spec.sessionId);
      if (route) {
        // A prepared route reuses its runtime without a new policy check: the
        // route spec is fixed when the session registers and the runtime
        // contract is pinned per allocation, so a re-prepare offers the
        // permission map and review target that `ensure` already admitted.
        // M2: a failed route (spent restart budget / dead runtime) must start
        // fresh (spec §7), not short-circuit to `ready`.
        if (deps.runtimes.isUnavailable(route.key)) {
          prepared.delete(spec.sessionId);
        } else if (!sameRouteBinding(route.spec, spec)) {
          // The acknowledgement belongs to the binding that was prepared. A
          // prepare that names another binding first settles the work still
          // attached to the old one, then prepares the new binding.
          log(
            `control-plane re-prepare binding changed session=${spec.sessionId} runtimeKey=${
              route.key
            }->${runtimeKey(spec)} nativeSession=${route.spec.kiloSessionId}->${
              spec.kiloSessionId
            } directory=${route.directory}->${spec.directory}`
          );
          deps.onSupersededRoute?.(route.spec);
          prepared.delete(spec.sessionId);
          finishReleasedRoute({
            key: route.key,
            sessionId: spec.sessionId,
            spec: route.spec,
          });
        } else {
          // The binding matched, so the fast path serves exactly this runtime.
          owner.runtimeKey = route.key;
          // A root this route never prepared is not on disk, so the roots are
          // inspected, adopted or cloned on the full path. The runtime and the
          // acknowledgement stay the route's own.
          const rootsAdded = !sameRouteRoots(route.spec, spec);
          if (rootsAdded) {
            // The roots the stored route prepared: a re-prepare that keeps them
            // unchanged and only adds roots skips the setup and start commands.
            const preparedRoots = routeRoots(route.spec);
            log(
              `control-plane re-prepare prepares new roots session=${spec.sessionId} directory=${route.directory}`
            );
            prepared.delete(spec.sessionId);
            const running = runPrepare(spec, credentials, owner, preparedRoots).finally(() =>
              finalizePreparingOwner(owner, spec)
            );
            owner.promise = running;
            preparing.set(spec.sessionId, owner);
            return running;
          }
          // Any other field of the incoming spec (review target, platform
          // origin, …) is the binding the turn now runs.
          route.spec = spec;
          const running = (async () => {
            if (credentials) {
              try {
                await installCredentialsFor(credentials);
              } catch (error) {
                log(
                  `control-plane credential refresh on re-prepare failed session=${spec.sessionId} error=${
                    error instanceof Error ? error.message : String(error)
                  }`
                );
              }
            }
            if (!owner.controller.signal.aborted) {
              deps.onPreparedRoute?.(spec);
              emitSessionReadyNative(spec.sessionId);
              deps.emit({ type: 'session.ready', sessionId: spec.sessionId, workspace: 'same' });
            }
          })().finally(() => finalizePreparingOwner(owner, spec));
          owner.promise = running;
          preparing.set(spec.sessionId, owner);
          return running;
        }
      }
      const running = runPrepare(spec, credentials, owner).finally(() =>
        finalizePreparingOwner(owner, spec)
      );
      owner.promise = running;
      preparing.set(spec.sessionId, owner);
      return running;
    },
    release(sessionId) {
      const preparation = preparing.get(sessionId);
      preparation?.controller.abort();
      const route = prepared.get(sessionId);
      if (!route) return;
      prepared.delete(sessionId);
      const owner = preparing.get(sessionId);
      if (owner) {
        // The in-flight prepare's finalizer owns the decision.
        return;
      }
      finishReleasedRoute({
        key: route.key,
        sessionId,
        spec: route.spec,
      });
    },
    isPrepared: sessionId => prepared.has(sessionId),
    preparedRoute: sessionId => {
      const route = prepared.get(sessionId);
      return route === undefined
        ? null
        : { runtimeKey: route.key, directory: route.directory, roots: routeRoots(route.spec) };
    },
    isPreparing: () => preparing.size > 0,
    preparingCount: () => preparing.size,
    sessionCount: () => prepared.size,
    installCredentials: installCredentialsFor,
  };
}
