import { canonicalRepoFullName } from '@kilocode/cloud-agent-profile';
import {
  SELECTABLE_SANDBOX_ALLOCATIONS,
  getSandboxAllocationRequest,
  type SandboxDestination,
  type SelectableSandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  formatSandboxCapacity,
  formatSandboxInstance,
  formatSandboxProviderName,
} from '../sandbox-selection';
import {
  describeDefaultSandbox,
  getEligibleAllocationChoices,
  groupChoicesByProvider,
  type DefaultSandboxDescription,
  type SandboxAllocationChoice,
  type SandboxAllocationGroup,
} from '@kilocode/app-shared/cloud-agent';

export {
  describeDefaultSandbox,
  getEligibleAllocationChoices,
  groupChoicesByProvider,
  type DefaultSandboxDescription,
  type SandboxAllocationChoice,
  type SandboxAllocationGroup,
};

function toChoice(
  allocation: SelectableSandboxAllocation,
  destination: SandboxDestination
): SandboxAllocationChoice {
  const provider = formatSandboxProviderName(destination.provider);
  return {
    allocation,
    provider,
    instance: formatSandboxInstance(destination),
    summary: `${provider} · ${formatSandboxCapacity(destination)}`,
  };
}

export function withSavedChoice(
  choices: SandboxAllocationChoice[],
  saved: string | null,
  unavailableReason: string | undefined
): SandboxAllocationChoice[] {
  const allocation = toSelectableAllocation(saved);
  if (!allocation || choices.some(choice => choice.allocation === allocation)) return choices;
  return [
    ...choices,
    {
      ...toChoice(allocation, getSandboxAllocationRequest(allocation)),
      unavailableReason: unavailableReason ?? 'This sandbox is unavailable',
    },
  ];
}

export function describeUnavailableSandbox(reason: string): string {
  const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  return `${sentence} Sessions use the next available default.`;
}

export function toSelectableAllocation(value: string | null): SelectableSandboxAllocation | null {
  if (!value) return null;
  return SELECTABLE_SANDBOX_ALLOCATIONS.find(allocation => allocation === value) ?? null;
}

export function repositoryRowKey(fullName: string, platform: string): string {
  return `${platform}:${canonicalRepoFullName(fullName)}`;
}

export function splitRepositoryName(fullName: string): { owner: string; name: string } {
  const separator = fullName.lastIndexOf('/') + 1;
  return { owner: fullName.slice(0, separator), name: fullName.slice(separator) };
}

export function excludeListedRepositories<
  T extends { fullName: string; platform: 'github' | 'gitlab' },
>(
  repositories: T[],
  listed: ReadonlyArray<{ repositoryFullName: string; repositoryPlatform: string }>
): T[] {
  const listedKeys = new Set(
    listed.map(row => repositoryRowKey(row.repositoryFullName, row.repositoryPlatform))
  );
  return repositories.filter(
    repo => !listedKeys.has(repositoryRowKey(repo.fullName, repo.platform))
  );
}
