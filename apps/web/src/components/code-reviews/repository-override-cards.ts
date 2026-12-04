import { repositoryIdKey, type RepositoryId } from '@/lib/code-reviews/core/repository-id';

/**
 * The per-repository configuration card shown in the Code Review settings page.
 *
 * One card exists per repository that has a saved setting of any kind, plus the
 * repositories the user added in this session. A card is a view over three
 * independent saved lists (`repository_model_overrides`,
 * `repository_excluded_base_branches`, `council_enabled_repository_ids`); the
 * review scope is NOT one of them and never creates or removes a card.
 */
export type RepositoryOverrideCard = {
  repositoryId: RepositoryId;
  repoFullName: string;
  /** Whether the provider repository list currently offers this repository. */
  availability: 'available' | 'unavailable' | 'unknown';
  /** False when the repository is not reviewed automatically (or scope is unknown). */
  inScope: boolean;
};

export type RepositoryOverrideEntry = {
  repositoryId: RepositoryId;
  repoFullName: string;
};

/** The model and reasoning level saved for one repository. */
export type RepositoryModelOverrideValue = {
  repoFullName: string;
  modelSlug: string;
  thinkingEffort: string | null;
};

export type RepositoryOverrideCardSources = {
  modelOverrides: readonly RepositoryOverrideEntry[];
  branchEntries: readonly RepositoryOverrideEntry[];
  /** Pass an empty list when the council UI is unavailable for this owner. */
  councilRepositoryIds: readonly RepositoryId[];
  /** Repositories added in this session that have no saved setting yet. */
  drafts: readonly RepositoryOverrideEntry[];
};

export type RepositoryOverrideCardOptions = {
  /** The provider repository picker: fetched integration repositories plus legacy manual entries. */
  repositories: readonly { id: RepositoryId; full_name: string }[];
  /** True when every repository is reviewed, so no card is outside the review scope. */
  reviewAllRepositories: boolean;
  selectedRepositoryIds: readonly RepositoryId[];
  /**
   * False while the provider list is loading or failed. Saved entries then stay
   * visible without an "unavailable" claim, because the list is unknown.
   */
  repositoriesLoaded: boolean;
};

type CardAccumulator = {
  repositoryId: RepositoryId;
  repoFullName: string;
  savedName: string;
};

/**
 * Build one card per repository from the union of the saved per-repository
 * settings and the session's added repositories. Scope edits cannot remove a
 * card, and a card whose repository left the picker stays visible.
 */
export function buildRepositoryOverrideCards(
  sources: RepositoryOverrideCardSources,
  options: RepositoryOverrideCardOptions
): RepositoryOverrideCard[] {
  const cards = new Map<string, CardAccumulator>();
  const add = (entry: RepositoryOverrideEntry) => {
    const key = repositoryIdKey(entry.repositoryId);
    if (cards.has(key)) return;
    cards.set(key, {
      repositoryId: entry.repositoryId,
      repoFullName: entry.repoFullName,
      savedName: entry.repoFullName,
    });
  };

  for (const override of sources.modelOverrides) add(override);
  for (const entry of sources.branchEntries) add(entry);
  for (const repositoryId of sources.councilRepositoryIds) {
    add({ repositoryId, repoFullName: `Repository ${repositoryId}` });
  }
  for (const draft of sources.drafts) add(draft);

  const repositoryNames = new Map(
    options.repositories.map(repository => [repositoryIdKey(repository.id), repository.full_name])
  );
  const selectedKeys = new Set(options.selectedRepositoryIds.map(repositoryIdKey));

  return Array.from(cards.entries())
    .map(([key, card]): RepositoryOverrideCard => {
      const pickerName = repositoryNames.get(key);
      return {
        repositoryId: card.repositoryId,
        // The picker name wins: a renamed repository shows its current name.
        repoFullName: pickerName ?? card.savedName,
        availability: pickerName
          ? 'available'
          : options.repositoriesLoaded
            ? 'unavailable'
            : 'unknown',
        inScope: options.reviewAllRepositories || selectedKeys.has(key),
      };
    })
    .sort(
      (left, right) =>
        left.repoFullName.localeCompare(right.repoFullName, undefined, {
          sensitivity: 'base',
        }) || repositoryIdKey(left.repositoryId).localeCompare(repositoryIdKey(right.repositoryId))
    );
}

/**
 * One branch entry per repository with the union of every saved entry's
 * branches. The review matcher reads every stored entry, so a save must keep
 * the branches of a duplicate entry instead of replacing them with the first.
 * Branch names are compared exactly, like the matcher.
 */
export function mergeRepositoryBranchEntries<TId extends RepositoryId>(
  entries: readonly { repositoryId: TId; repoFullName: string; branches: readonly string[] }[]
): Array<{ repositoryId: TId; repoFullName: string; branches: string[] }> {
  const merged = new Map<string, { repositoryId: TId; repoFullName: string; branches: string[] }>();
  for (const entry of entries) {
    const key = repositoryIdKey(entry.repositoryId);
    const current = merged.get(key);
    if (!current) {
      merged.set(key, {
        repositoryId: entry.repositoryId,
        repoFullName: entry.repoFullName,
        branches: [...entry.branches],
      });
      continue;
    }
    for (const branch of entry.branches) {
      if (!current.branches.includes(branch)) current.branches.push(branch);
    }
  }
  return Array.from(merged.values());
}

/**
 * Store each entry under the provider's current repository name.
 *
 * The review runner matches an override on the exact repository name, so a
 * repository that the provider renamed must be saved under its new name or the
 * override silently stops applying. An entry whose repository the current
 * provider list does not offer keeps its stored name.
 */
export function withCurrentRepositoryNames<
  T extends { repositoryId: RepositoryId; repoFullName: string },
>(entries: readonly T[], repositories: readonly { id: RepositoryId; full_name: string }[]): T[] {
  const names = new Map(
    repositories.map(repository => [repositoryIdKey(repository.id), repository.full_name])
  );
  return entries.map(entry => {
    const currentName = names.get(repositoryIdKey(entry.repositoryId));
    if (currentName === undefined || currentName === entry.repoFullName) return entry;
    return { ...entry, repoFullName: currentName };
  });
}

/** True when the two selections hold different repositories. Order is irrelevant. */
export function repositorySelectionChanged(
  current: readonly RepositoryId[],
  saved: readonly RepositoryId[]
): boolean {
  if (current.length !== saved.length) return true;
  const savedKeys = new Set(saved.map(repositoryIdKey));
  return current.some(repositoryId => !savedKeys.has(repositoryIdKey(repositoryId)));
}

export type RepositoryOverridePayload<TId extends RepositoryId = RepositoryId> = {
  repositoryModelOverrides: Array<{
    repositoryId: TId;
    repoFullName: string;
    modelSlug: string;
    thinkingEffort: string | null;
  }>;
  repositoryExcludedBaseBranches: Array<{
    repositoryId: TId;
    repoFullName: string;
    branches: string[];
  }>;
  councilEnabledRepositoryIds: TId[];
};

/**
 * The saved per-repository settings to submit. The review scope is not part of
 * this payload, so a settings-only save can never change review authorization.
 * A card with no model override, no branch and no council opt-in contributes
 * nothing, which is what keeps an empty added card out of storage.
 */
export function buildRepositoryOverridePayload<TId extends RepositoryId>(input: {
  modelOverrides: ReadonlyArray<{
    repositoryId: TId;
    repoFullName: string;
    modelSlug: string;
    thinkingEffort: string | null;
  }>;
  branchEntries: ReadonlyArray<{
    repositoryId: TId;
    repoFullName: string;
    branches: readonly string[];
  }>;
  councilEnabledRepositoryIds: readonly TId[];
  /** False when the council UI is unavailable: the save must not touch council settings. */
  includeCouncil: boolean;
}): RepositoryOverridePayload<TId> {
  const seenModelKeys = new Set<string>();
  const repositoryModelOverrides = input.modelOverrides.filter(override => {
    const key = repositoryIdKey(override.repositoryId);
    if (seenModelKeys.has(key)) return false;
    seenModelKeys.add(key);
    return true;
  });

  const repositoryExcludedBaseBranches = mergeRepositoryBranchEntries(input.branchEntries).filter(
    entry => entry.branches.length > 0
  );

  const councilEnabledRepositoryIds = input.includeCouncil
    ? Array.from(
        new Map(
          input.councilEnabledRepositoryIds.map(repositoryId => [
            repositoryIdKey(repositoryId),
            repositoryId,
          ])
        ).entries()
      )
        .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
        .map(([, repositoryId]) => repositoryId)
    : [];

  return {
    repositoryModelOverrides,
    repositoryExcludedBaseBranches,
    councilEnabledRepositoryIds,
  };
}
