// Which cloud environment a new session in the selected repository uses. This
// shares its state machine with the web through `@kilocode/cloud-agent-sdk`, so
// the same repository keeps producing the same pick: one match needs no choice,
// several need one, and the server fails a start that names none.
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type EnvironmentSelection as SharedEnvironmentSelection } from '@kilocode/cloud-agent-sdk/environment-selection';
import {
  normalizeRepositoryName,
  normalizeRepositoryUuid,
} from '@kilocode/app-shared/git-url-project';
import { type NewSessionRepository } from '@/components/agents/new-session-repository-state';

/** One row of `cloudEnvironments.list`, scoped to the selected repository. */
export type EnvironmentSummaryRow =
  inferRouterOutputs<MobileRouter>['cloudEnvironments']['list'][number];

/** The repository identity `cloudEnvironments.list` compares against. */
export type EnvironmentRepositoryInput =
  | { platform: 'github'; fullName: string }
  | { platform: 'gitlab'; projectPath: string }
  | { platform: 'bitbucket'; workspaceUuid: string; repositoryUuid: string };

/**
 * The repository field of `cloudEnvironments.list`. A Bitbucket row without its
 * uuid pair cannot name a repository, so it lists nothing rather than every
 * environment of the account.
 */
export function toEnvironmentRepositoryInput(
  repository: NewSessionRepository | null
): EnvironmentRepositoryInput | null {
  if (repository === null) {
    return null;
  }
  if (repository.platform === 'github') {
    return { platform: 'github', fullName: repository.fullName };
  }
  if (repository.platform === 'gitlab') {
    return { platform: 'gitlab', projectPath: repository.fullName };
  }
  return repository.workspaceUuid && repository.repositoryUuid
    ? {
        platform: 'bitbucket',
        workspaceUuid: repository.workspaceUuid,
        repositoryUuid: repository.repositoryUuid,
      }
    : null;
}

/**
 * The identity the last environment choice is remembered under: one record per
 * repository and personal/organization scope, like the web's stored key.
 */
export function environmentChoiceKey(
  organizationId: string | undefined,
  repository: NewSessionRepository
): string {
  const scope = organizationId ?? 'personal';
  if (repository.platform === 'bitbucket') {
    return `${scope}|bitbucket|${normalizeRepositoryUuid(
      repository.workspaceUuid ?? ''
    )}:${normalizeRepositoryUuid(repository.repositoryUuid ?? '')}`;
  }
  return `${scope}|${repository.platform}|${normalizeRepositoryName(repository.fullName)}`;
}

/**
 * The environment decision for one repository. `idle` is a form with no
 * repository yet, which asks the server nothing.
 */
export type EnvironmentSelection =
  | SharedEnvironmentSelection<EnvironmentSummaryRow>
  | { status: 'idle' };

/**
 * The environment id the form is working with: a pick made on this screen
 * first, then the one remembered for this repository and scope.
 *
 * The stored map only moves when its write lands, and a refused write drops the
 * pending value, so a pick that waits for storage would put the picker back on
 * "choose" — and keep Start disabled — with no way out.
 */
export function chosenEnvironmentId(
  madeChoice: { key: string; environmentId: string } | null,
  stored: Record<string, string>,
  choiceKey: string | null
): string | null {
  if (choiceKey === null) {
    return null;
  }
  if (madeChoice?.key === choiceKey) {
    return madeChoice.environmentId;
  }
  return stored[choiceKey] ?? null;
}

export {
  selectEnvironment,
  selectedEnvironment,
  environmentBlocksStart,
  requestedEnvironmentForSelection,
  requiresEnvironmentChoice,
} from '@kilocode/cloud-agent-sdk/environment-selection';
