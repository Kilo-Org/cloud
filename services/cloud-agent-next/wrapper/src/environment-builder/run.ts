import { mkdir } from 'node:fs/promises';
import {
  MULTI_MEMBER_GIT_CREDENTIAL_ENV,
  SYSTEM_GIT_CONFIG_ENV,
  isReservedProfileEnvVar,
  isStrippedGitConfigEnvVar,
  isStrippedInheritedEnvVar,
  isStrippedRepositorySelectionGitEnvVar,
} from '../../../src/shared/runtime-environment.js';
import {
  CONTROL_PLANE_SETUP_COMMAND_LABELS,
  CONTROL_PLANE_SETUP_EVENTS,
  type ControlPlaneSetupEvent,
} from '../../../src/shared/control-plane-protocol.js';
import type {
  EnvironmentBuildGit,
  EnvironmentBuildInput,
  EnvironmentBuildResult,
  EnvironmentBuildRunnerFailure,
  EnvironmentBuildRunnerStep,
} from '../../../src/shared/environment-build-protocol.js';
import {
  clearGitCredentialRecord,
  credentialFreeGitUrl,
  writeGitCredentialRecord,
  writeGitCredentialRecordSet,
} from '../control/git-credentials.js';
import { WrapperBootstrapError } from '../bootstrap-error.js';
import { createSecretRedactor } from '../redact-output.js';
import {
  isTimeoutTermination,
  mapWithConcurrency,
  type ExecResult,
  type GitOptions,
} from '../utils.js';
import { WORKLOAD_HARDENED_GIT_CONFIG_ARGS } from '../control-plane/workload-identity.js';
import {
  LOCAL_GIT_TIMEOUT_MS,
  type RepositoryPreparation,
} from '../control-plane/repository-preparation.js';
import type { WorkspaceStamp } from '../control-plane/workspace-stamp.js';
import { directoryHome, fixedHomeEnvironment } from '../control-plane/workspace-home.js';
import type { CleanupInput } from './cleanup.js';
import type { BuildReporter } from './reporter.js';

/**
 * One environment build inside its dedicated container (plan step 5 to 7 of
 * "Execution order"): clone the default branch and pin its commit, run the
 * environment's setup commands in the canonical workspace with the fixed home,
 * stop setup descendants, remove credentials, stamp the workspace with this
 * builder's allocation and report ready. The coordinator then captures.
 */

/**
 * The setup environment: the builder's inherited process environment without
 * the build credential and the names the platform sets — the control-runtime
 * names and the session-identity names — then the environment's variables and
 * secrets, then the fixed home and the XDG directories under it, as a
 * session's setup sees them, so caches land in the same paths.
 * `KILO_ENVIRONMENT_BUILD=1` tells setup it runs in the builder; the reserved
 * `KILO` prefix keeps environment variables from setting it.
 */
export function builderSetupEnvironment(input: {
  inherited: NodeJS.ProcessEnv;
  vars: Record<string, string>;
  home: string;
  directory: string;
  /** A V2 build can hold a different token for each repository of one host, so Git must send the request path. */
  isV2: boolean;
}): Record<string, string> {
  // The platform sets the control-runtime and session-identity names, and the
  // fixed home and XDG paths below; PWD stays the canonical workspace.
  const builderOwned = (name: string): boolean =>
    name === 'PWD' || name.startsWith('ENVIRONMENT_BUILD_');
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.inherited)) {
    if (
      value !== undefined &&
      !isStrippedInheritedEnvVar(name) &&
      !builderOwned(name) &&
      !isStrippedGitConfigEnvVar(name) &&
      !isStrippedRepositorySelectionGitEnvVar(name)
    ) {
      env[name] = value;
    }
  }
  for (const [name, value] of Object.entries(input.vars)) {
    if (
      !isReservedProfileEnvVar(name) &&
      !builderOwned(name) &&
      !isStrippedGitConfigEnvVar(name) &&
      !isStrippedRepositorySelectionGitEnvVar(name)
    ) {
      env[name] = value;
    }
  }
  return {
    ...env,
    ...fixedHomeEnvironment(input.directory, input.home),
    ...SYSTEM_GIT_CONFIG_ENV,
    ...(input.isV2 ? MULTI_MEMBER_GIT_CREDENTIAL_ENV : {}),
    GIT_TERMINAL_PROMPT: '0',
    KILO_ENVIRONMENT_BUILD: '1',
  };
}

/** One readable line per setup event; command text is not repeated in the log. */
export function setupEventLine(event: ControlPlaneSetupEvent): string | null {
  const properties = event.properties as Record<string, unknown>;
  const command = typeof properties.command === 'number' ? properties.command : undefined;
  const kind = properties.kind;
  const label =
    kind === 'build' || kind === 'session_setup' || kind === 'start'
      ? CONTROL_PLANE_SETUP_COMMAND_LABELS[kind]
      : CONTROL_PLANE_SETUP_COMMAND_LABELS.fallback;
  switch (event.type) {
    case CONTROL_PLANE_SETUP_EVENTS.started:
      return `▶ ${label} ${command} of ${String(properties.commandCount)}`;
    case CONTROL_PLANE_SETUP_EVENTS.output:
      return typeof properties.output === 'string' ? properties.output.replace(/\n$/, '') : null;
    case CONTROL_PLANE_SETUP_EVENTS.finished:
      return properties.exitCode === 0
        ? `✓ ${label} ${command} finished`
        : `✗ ${typeof properties.safeError === 'string' ? properties.safeError : `${label} ${command} failed`} (exit ${String(properties.exitCode)})`;
    default:
      return null;
  }
}

export type BuildRunDeps = {
  input: EnvironmentBuildInput;
  reporter: Pick<BuildReporter, 'setStep' | 'line'>;
  repository: Pick<
    RepositoryPreparation,
    'validateCloneUrl' | 'cloneRepository' | 'runSetupCommands'
  >;
  runGit: (args: string[], options?: GitOptions) => Promise<ExecResult>;
  stopProcesses: () => Promise<void>;
  /** Acknowledged authority retirement after setup descendants stop. */
  retireScm?: () => Promise<void>;
  cleanup: (input: CleanupInput) => Promise<string | null>;
  writeStamp: (directory: string, stamp: WorkspaceStamp) => Promise<void>;
  /** Aborted on a cancel reply or at the build deadline. */
  signal: AbortSignal;
  inherited: NodeJS.ProcessEnv;
  logPath: string | undefined;
  homeRoot?: string;
  now?: () => number;
};

function failure(
  step: EnvironmentBuildRunnerStep,
  reason: EnvironmentBuildRunnerFailure,
  detail?: string
): EnvironmentBuildResult {
  return { outcome: 'failed', step, reason, ...(detail === undefined ? {} : { detail }) };
}

/** Leading Git flags that keep repository-local configuration inert. */
const BUILDER_GIT_CONFIG_ARGS = [
  '--no-pager',
  ...WORKLOAD_HARDENED_GIT_CONFIG_ARGS,
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.required=false',
] as const;

/**
 * The minimal Git environment for commands run outside the sealed owned process
 * scope: only PATH from the setup environment, plus platform-pinned config.
 */
function builderGitCommandEnvironment(env: Record<string, string>): Record<string, string> {
  return {
    ...(env.PATH === undefined ? {} : { PATH: env.PATH }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
}

function setupFailureReason(error: unknown): EnvironmentBuildRunnerFailure {
  return error instanceof WrapperBootstrapError && error.subtype === 'setup_command_timeout'
    ? 'setup_timeout'
    : 'setup_failed';
}

/** Raised when a cloned target has no valid default-branch detection. */
class DefaultBranchResolutionError extends Error {}

/** A clone failure with a safe detail naming the repository when it is known. */
class TargetCloneError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

const ENVIRONMENT_BUILD_FAILURE_DETAIL_MAX_LENGTH = 200;

function cloneFailureDetail(repoFullName: string | undefined, detail: string): string {
  const named = repoFullName === undefined ? detail : `${repoFullName}: ${detail}`;
  return named.length > ENVIRONMENT_BUILD_FAILURE_DETAIL_MAX_LENGTH
    ? `${named.slice(0, ENVIRONMENT_BUILD_FAILURE_DETAIL_MAX_LENGTH - 1)}…`
    : named;
}

/** At most this many target repositories clone, clean up or stamp at once. */
export const ENVIRONMENT_BUILD_CONCURRENCY = 4;

/** One repository a build checks out: its clone source and its target directory. */
type BuildTarget = {
  directory: string;
  url: string;
  token: string | undefined;
  platform: EnvironmentBuildGit['platform'];
  /** Present only for a V2 build. */
  repoFullName: string | undefined;
};

/** Prefix subsequent progress lines with the repository when the build is V2. */
function targetProgressLine(target: BuildTarget, detail: string | undefined): string {
  if (target.repoFullName === undefined) return detail ?? 'Cloning the default branch';
  return detail === undefined
    ? `Cloning ${target.repoFullName}`
    : `${target.repoFullName}: ${detail}`;
}

/** Run one build. Never throws: every outcome is a result the coordinator records. */
export async function runEnvironmentBuild(deps: BuildRunDeps): Promise<EnvironmentBuildResult> {
  const { input, reporter, repository, signal } = deps;
  const now = deps.now ?? Date.now;
  const directory = input.directory;
  const home = directoryHome(directory, deps.homeRoot);
  // A V1 build serves the `git` shape at the isolated directory. A V2 build
  // serves `members`, each with the directory a session gives it, and `directory`
  // is the session cwd. Every repository is cloned at its default branch and
  // stamped, and setup runs once at the cwd, as in a session.
  const membersInput = input.members;
  const gitInput = input.git;
  const isV2 = membersInput !== undefined;
  const targets: BuildTarget[] = membersInput
    ? membersInput.map(member => ({
        directory: member.directory,
        url: member.url,
        token: member.token,
        platform: member.platform,
        repoFullName: member.repoFullName,
      }))
    : gitInput
      ? [
          {
            directory,
            url: gitInput.url,
            token: gitInput.token,
            platform: gitInput.platform,
            repoFullName: undefined,
          },
        ]
      : [];
  if (targets.length === 0) return failure('clone', 'clone_failed', 'no repository to clone');
  const issuedTokens = targets.flatMap(target =>
    target.token === undefined ? [] : [target.token]
  );
  const env = builderSetupEnvironment({
    inherited: deps.inherited,
    vars: input.env,
    home,
    directory,
    isV2,
  });
  const gitEnv = builderGitCommandEnvironment(env);
  const redact = createSecretRedactor(
    {},
    [
      Object.fromEntries(input.secretKeys.map(key => [key, input.env[key]])),
      ...targets.map((target, index) => ({ [`GIT_TOKEN_${index}`]: target.token })),
    ],
    input.secretKeys
  );
  const startedAt = now();

  let step: EnvironmentBuildRunnerStep = 'clone';
  try {
    reporter.setStep('clone');
    for (const target of targets) {
      try {
        repository.validateCloneUrl(target.url);
      } catch (error) {
        if (target.repoFullName === undefined || !(error instanceof WrapperBootstrapError)) {
          throw error;
        }
        throw new TargetCloneError(cloneFailureDetail(target.repoFullName, 'clone failed'));
      }
    }
    if (isV2) {
      await writeGitCredentialRecordSet({
        home,
        entries: targets.flatMap(target =>
          target.token === undefined || target.repoFullName === undefined
            ? []
            : [
                {
                  url: credentialFreeGitUrl(target.url),
                  token: target.token,
                  platform: target.platform,
                },
              ]
        ),
      });
    } else {
      const first = targets[0];
      if (first === undefined) return failure('clone', 'clone_failed', 'no repository to clone');
      await writeGitCredentialRecord({
        home,
        url: credentialFreeGitUrl(first.url),
        token: first.token,
        platform: first.platform,
      });
    }
    const resolved = await mapWithConcurrency(
      targets,
      ENVIRONMENT_BUILD_CONCURRENCY,
      async (target, _index, targetSignal) => {
        try {
          await repository.cloneRepository({
            git: { url: target.url, token: target.token, platform: target.platform },
            directory: target.directory,
            env,
            redact,
            signal: targetSignal,
            onProgress: detail => reporter.line(targetProgressLine(target, detail)),
          });
          targetSignal.throwIfAborted();
          // One invocation resolves both the pinned commit and the default branch.
          const headResult = await deps.runGit(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], {
            cwd: target.directory,
            env: gitEnv,
            inheritEnv: false,
            configArgs: BUILDER_GIT_CONFIG_ARGS,
            timeoutMs: LOCAL_GIT_TIMEOUT_MS,
            signal: targetSignal,
          });
          targetSignal.throwIfAborted();
          if (isTimeoutTermination(headResult)) {
            throw new DefaultBranchResolutionError('reading the repository commit timed out');
          }
          const [commit = '', branch = ''] =
            headResult.exitCode === 0 ? headResult.stdout.trim().split(/\r?\n/) : [];
          const resolvedCommit = commit.trim();
          const resolvedBranch = branch.trim();
          if (
            !/^[0-9a-f]{40}$/.test(resolvedCommit) ||
            resolvedBranch.length === 0 ||
            resolvedBranch === 'HEAD'
          ) {
            throw new DefaultBranchResolutionError('default branch could not be resolved');
          }
          return {
            directory: target.directory,
            repoFullName: target.repoFullName,
            commit: resolvedCommit,
            branch: resolvedBranch,
          };
        } catch (error) {
          const aborted =
            error === targetSignal.reason ||
            (error instanceof Error && error.name === 'AbortError');
          if (target.repoFullName === undefined || aborted) throw error;
          const detail =
            error instanceof DefaultBranchResolutionError ? error.message : 'clone failed';
          throw new TargetCloneError(cloneFailureDetail(target.repoFullName, detail));
        }
      },
      signal
    );
    const pinned = resolved.map(({ directory: pinnedDirectory, commit, branch }) => ({
      directory: pinnedDirectory,
      commit,
      branch,
    }));
    const multiPins = resolved.flatMap(({ repoFullName, commit, branch }) =>
      repoFullName === undefined ? [] : [{ repoFullName, commit, branch }]
    );
    const firstPin = pinned[0];
    if (firstPin === undefined) return failure('clone', 'clone_failed', 'no repository to clone');
    if (!isV2) reporter.line(`Default branch ${firstPin.branch} at ${firstPin.commit}`);

    step = 'setup';
    reporter.setStep('setup');
    const runtimeDirectory = env.XDG_RUNTIME_DIR;
    if (runtimeDirectory !== undefined && runtimeDirectory.length > 0) {
      await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
    }
    if (input.commands.length === 0) reporter.line('No setup commands');
    await repository.runSetupCommands({
      commands: input.commands,
      kind: 'build',
      directory,
      env,
      redact,
      signal,
      onEvent: event => {
        const line = setupEventLine(event);
        if (line !== null) reporter.line(line);
      },
      logContext: `environmentId=${input.environmentId} buildId=${input.buildId}`,
    });
    const setupDurationMs = Math.max(0, now() - startedAt);

    step = 'cleanup';
    reporter.setStep('cleanup');
    signal.throwIfAborted();
    await deps.stopProcesses();
    await deps.retireScm?.();
    signal.throwIfAborted();
    const cleanupFailures = await mapWithConcurrency(
      targets,
      ENVIRONMENT_BUILD_CONCURRENCY,
      (target, index, targetSignal) =>
        deps.cleanup({
          git: args =>
            deps.runGit(args, {
              cwd: target.directory,
              env: gitEnv,
              inheritEnv: false,
              configArgs: BUILDER_GIT_CONFIG_ARGS,
              timeoutMs: LOCAL_GIT_TIMEOUT_MS,
              signal: targetSignal,
            }),
          directory: target.directory,
          home,
          bareUrl: credentialFreeGitUrl(target.url),
          canaries: issuedTokens,
          logPath: deps.logPath,
          includeSharedCleanup: index === 0,
        }),
      signal
    );
    const cleanupFailure = cleanupFailures.find(failed => failed !== null);
    if (cleanupFailure !== undefined && cleanupFailure !== null)
      return failure('cleanup', 'cleanup_failed', cleanupFailure);
    // One stamp per repository, with its own commit. The cwd of several
    // repositories is not a git root and is never stamped.
    await mapWithConcurrency(
      pinned,
      ENVIRONMENT_BUILD_CONCURRENCY,
      entry =>
        deps.writeStamp(entry.directory, {
          allocationId: input.allocationId,
          commit: entry.commit,
        }),
      signal
    );
    reporter.line('Workspace prepared; waiting for the snapshot');
    if (isV2) {
      return { outcome: 'ready', members: { members: multiPins }, setupDurationMs };
    }
    return {
      outcome: 'ready',
      commit: firstPin.commit,
      branch: firstPin.branch,
      setupDurationMs,
    };
  } catch (error) {
    if (signal.aborted) return failure(step, 'canceled');
    if (step === 'clone')
      return failure(
        'clone',
        'clone_failed',
        error instanceof TargetCloneError
          ? error.detail
          : error instanceof DefaultBranchResolutionError
            ? error.message
            : undefined
      );
    if (step === 'setup') return failure('setup', setupFailureReason(error));
    return failure('cleanup', 'cleanup_failed', 'cleanup did not complete');
  } finally {
    await clearGitCredentialRecord(home).catch(() => false);
  }
}
