import type {
  EnvironmentBuildInput,
  EnvironmentBuildGit,
} from '../shared/environment-build-protocol.js';
import { GcpKmsTransientError } from '@kilocode/encryption';
import { ScmCapabilityIssueError } from '../scm-broker/failure.js';
import { AwsScmContainmentError } from '../scm-broker/aws-policy.js';
import { EnvironmentMemberCredentialError } from '../sandbox-control/session-credential-members.js';
import {
  BuildInactiveError,
  BuildRepositoryUnsupportedError,
  BuilderStateInvalidError,
  BuilderTargetMismatchError,
} from './builder-errors.js';
import {
  isManagedRepositoryProvider,
  type ManagedRepositoryProvider,
} from '../shared/sandbox-provider.js';
import { buildInputMembers, environmentBuildRunnerInput } from './build-input.js';
import { buildNetworkSecretEnvironment } from './network-secrets.js';
import { parseBuildInput, type BuildRow } from './store.js';

type PreparationRefusal =
  | { refused: 'gone' | 'unavailable' | 'repository_unauthorized' }
  | { refused: 'input_unavailable'; detail: string };

/**
 * One provider's repository authority for its builds: aliases for the runner, their retirement,
 * and the check that none is live before capture. No builder receives a provider token.
 */
export type BuildScmServices = {
  /** Runs in the transaction that starts preparing the build; only providers that need it. */
  admit?(buildId: string): void;
  input(buildId: string): Promise<EnvironmentBuildGit[]>;
  retireScm(buildId: string): void;
  assertReady(buildId: string): void;
};

/** Runner data and artifact checks. Compute and egress transport have separate owners. */
export interface BuilderPreparation {
  /** The build starts preparing; runs in the transaction that records it. */
  admit(build: BuildRow): void;
  prepareInput(build: BuildRow): Promise<EnvironmentBuildInput | PreparationRefusal>;
  /** The runner removed repository credentials from the builder. */
  retireScm(build: BuildRow): 'ok' | { refused: 'gone' | 'unavailable' };
  confirmArtifact(build: BuildRow): 'ready' | 'cleanup_failed';
}

type PreparationDeps = {
  decryptSecrets(
    encrypted: Record<string, unknown>
  ): Promise<Record<string, string>> | Record<string, string>;
  scm: Partial<Record<ManagedRepositoryProvider, BuildScmServices>>;
};

const UNSERVABLE_GITLAB = {
  invalid_gitlab_url: 'The GitLab repository URL is not supported',
  unsupported_gitlab_instance: 'The GitLab instance is not supported',
} as const;

/**
 * A known refusal is final for the build; anything else stays retryable within its deadline. Of
 * several repository failures, the first final one decides.
 */
function refusalOf(error: unknown): PreparationRefusal {
  if (error instanceof AggregateError)
    return (
      error.errors.map(refusalOf).find(refusal => refusal.refused !== 'unavailable') ?? {
        refused: 'unavailable',
      }
    );
  const cause = error instanceof EnvironmentMemberCredentialError ? error.cause : error;
  if (cause instanceof BuildInactiveError) return { refused: 'gone' };
  // More than one eligible installation is no access denial; workspace grants retry it too.
  if (cause instanceof ScmCapabilityIssueError && cause.ambiguousInstallation)
    return { refused: 'unavailable' };
  if (cause instanceof ScmCapabilityIssueError && cause.kind === 'denied')
    return { refused: 'repository_unauthorized' };
  if (cause instanceof ScmCapabilityIssueError && cause.unservableGitLab)
    return { refused: 'input_unavailable', detail: UNSERVABLE_GITLAB[cause.unservableGitLab] };
  if (
    cause instanceof AwsScmContainmentError ||
    cause instanceof BuildRepositoryUnsupportedError ||
    cause instanceof BuilderStateInvalidError ||
    cause instanceof BuilderTargetMismatchError
  )
    return { refused: 'input_unavailable', detail: cause.message };
  return { refused: 'unavailable' };
}

export function createBuilderPreparation(deps: PreparationDeps): BuilderPreparation {
  /** A build without a target ran before targets were pinned, on Cloudflare. */
  function scmOf(build: BuildRow): BuildScmServices | undefined {
    const provider = parseBuildInput(build).target?.provider ?? 'cloudflare-containers';
    return isManagedRepositoryProvider(provider) ? deps.scm[provider] : undefined;
  }

  return {
    admit(build) {
      scmOf(build)?.admit?.(build.id);
    },
    async prepareInput(build) {
      const input = parseBuildInput(build);
      if (buildInputMembers(input).length === 0)
        return { refused: 'input_unavailable', detail: 'build has no repository' };
      if (build.allocation_id === null) return { refused: 'gone' };
      let secrets: Record<string, string>;
      let networkEnv: Record<string, string>;
      try {
        secrets =
          build.encrypted_secrets === null
            ? {}
            : await deps.decryptSecrets(
                JSON.parse(build.encrypted_secrets) as Record<string, unknown>
              );
        networkEnv = buildNetworkSecretEnvironment(build);
      } catch (error) {
        // A transient Cloud KMS failure can succeed later within the deadline; anything else is final.
        if (error instanceof GcpKmsTransientError) return { refused: 'unavailable' };
        return { refused: 'input_unavailable', detail: 'secrets could not be decrypted' };
      }
      const scm = scmOf(build);
      if (!scm) return { refused: 'unavailable' };
      let sources: EnvironmentBuildGit[];
      try {
        sources = await scm.input(build.id);
      } catch (error) {
        return refusalOf(error);
      }
      return environmentBuildRunnerInput({
        common: {
          environmentId: input.reference.environmentId,
          buildId: build.id,
          allocationId: build.allocation_id,
          commands: input.commands,
          env: { ...input.plainVars, ...secrets, ...networkEnv },
          secretKeys: [...Object.keys(secrets), ...Object.keys(networkEnv)],
          deadlineAt: build.deadline_at,
          retireScm: true,
        },
        reference: input.reference,
        sources,
      });
    },
    retireScm(build) {
      const scm = scmOf(build);
      if (!scm) return { refused: 'unavailable' };
      try {
        scm.retireScm(build.id);
        return 'ok';
      } catch (error) {
        return { refused: error instanceof BuildInactiveError ? 'gone' : 'unavailable' };
      }
    },
    confirmArtifact(build) {
      const scm = scmOf(build);
      if (!scm) return 'cleanup_failed';
      try {
        scm.assertReady(build.id);
        return 'ready';
      } catch {
        return 'cleanup_failed';
      }
    },
  };
}
