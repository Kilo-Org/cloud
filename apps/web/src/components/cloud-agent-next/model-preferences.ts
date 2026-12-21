import { safeLocalStorage } from '@/lib/localStorage';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import type { RepositoryOption, RepositoryPlatform } from '@/components/shared/RepositoryCombobox';

const REPO_STORAGE_KEY_PREFIX = 'cloud-agent:last-used-repo';

type LastUsedRepo = {
  fullName: string;
  platform: RepositoryPlatform;
  platformIntegrationId?: string;
};

export function getLastUsedRepoStorageKey(organizationId?: string) {
  return organizationId
    ? `${REPO_STORAGE_KEY_PREFIX}:organization:${organizationId}`
    : `${REPO_STORAGE_KEY_PREFIX}:personal`;
}

export function parseLastUsedRepo(rawValue: string | null): LastUsedRepo | null {
  if (!rawValue) return null;
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'fullName' in parsed &&
      typeof parsed.fullName === 'string' &&
      'platform' in parsed &&
      (parsed.platform === 'github' ||
        parsed.platform === 'gitlab' ||
        parsed.platform === 'bitbucket')
    ) {
      return {
        fullName: parsed.fullName,
        platform: parsed.platform,
        platformIntegrationId:
          'platformIntegrationId' in parsed && typeof parsed.platformIntegrationId === 'string'
            ? parsed.platformIntegrationId
            : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function getLastUsedRepo(organizationId?: string): LastUsedRepo | null {
  return parseLastUsedRepo(safeLocalStorage.getItem(getLastUsedRepoStorageKey(organizationId)));
}

export function setLastUsedRepo(
  fullName: string,
  platform: RepositoryPlatform,
  organizationId?: string,
  platformIntegrationId?: string
) {
  safeLocalStorage.setItem(
    getLastUsedRepoStorageKey(organizationId),
    JSON.stringify({ fullName, platform, platformIntegrationId } satisfies LastUsedRepo)
  );
}

export function getPreferredInitialRepo({
  availableRepos,
  recentRepos,
  onlyAvailableRepo,
  lastUsedRepo,
  isLoadingGitHubRepos,
  isLoadingGitLabRepos,
  isLoadingBitbucketRepos,
}: {
  availableRepos: RepositoryOption[];
  recentRepos: RepositoryOption[];
  onlyAvailableRepo?: RepositoryOption;
  lastUsedRepo: LastUsedRepo | null;
  isLoadingGitHubRepos: boolean;
  isLoadingGitLabRepos: boolean;
  isLoadingBitbucketRepos: boolean;
}): RepositoryOption | undefined {
  if (lastUsedRepo) {
    const matches = availableRepos.filter(
      repo =>
        repo.fullName === lastUsedRepo.fullName &&
        repo.platform === lastUsedRepo.platform &&
        (lastUsedRepo.platformIntegrationId === undefined ||
          repo.platformIntegrationId === lastUsedRepo.platformIntegrationId)
    );
    if (matches.length === 1) return matches[0];

    const isSavedRepoLoading =
      lastUsedRepo.platform === 'github'
        ? isLoadingGitHubRepos
        : lastUsedRepo.platform === 'gitlab'
          ? isLoadingGitLabRepos
          : isLoadingBitbucketRepos;
    if (isSavedRepoLoading) return undefined;
  }

  if (isLoadingGitHubRepos || isLoadingGitLabRepos || isLoadingBitbucketRepos) return undefined;

  return recentRepos[0] ?? onlyAvailableRepo;
}

export function getPreferredInitialModel({
  modelOptions,
  lastUsedModel,
  defaultModel,
}: {
  modelOptions: ModelOption[];
  lastUsedModel: string | null;
  defaultModel?: string;
}) {
  if (lastUsedModel && modelOptions.some(model => model.id === lastUsedModel)) {
    return lastUsedModel;
  }

  if (defaultModel && modelOptions.some(model => model.id === defaultModel)) {
    return defaultModel;
  }

  return modelOptions[0]?.id;
}

export function getPreferredInitialVariant({
  availableVariants,
  lastUsedVariant,
  currentVariant,
}: {
  availableVariants: string[];
  lastUsedVariant: string | null;
  currentVariant?: string;
}): string | undefined {
  if (availableVariants.length === 0) return undefined;

  if (lastUsedVariant && availableVariants.includes(lastUsedVariant)) {
    return lastUsedVariant;
  }

  if (currentVariant && availableVariants.includes(currentVariant)) {
    return currentVariant;
  }

  return availableVariants[0];
}
