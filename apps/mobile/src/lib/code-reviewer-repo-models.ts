import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';

import { type ConfigPatch } from '@/lib/code-reviewer-config';

/** One repository a provider list can override: its platform id and display name. */
export type OverridableRepository = Readonly<{
  id: number | string;
  fullName: string;
}>;

/** Whether the current provider list still carries an overridden repository. */
type RepositoryModelOverrideAvailability = 'available' | 'unavailable' | 'unknown';

/** One row of the per-repository overrides section: a saved override or a session draft. */
export type RepositoryModelOverrideItem = Readonly<{
  repositoryId: number | string;
  repoFullName: string;
  availability: RepositoryModelOverrideAvailability;
  inScope: boolean;
  override: RepositoryModelOverrideInput | null;
}>;

/** Stable key that keeps numeric and string repository ids distinct. */
export function repositoryIdKey(repositoryId: number | string): string {
  return JSON.stringify(repositoryId);
}

/**
 * The rows the per-repository overrides section renders: the union of every
 * saved override and the repositories added in this session. Review scope is
 * only reported through `inScope`; it never filters a saved override out, so a
 * repository that leaves the automatic scope or the provider list keeps its
 * saved settings visible and editable.
 *
 * Repository ids keep JavaScript Map/Set identity, so numeric and string ids
 * (1 and '1') never collide. Duplicate saved entries keep the first one, and
 * every provider lookup and dedupe is linear in the input lengths.
 */
export function buildRepositoryModelOverrideItems({
  overrides,
  drafts = [],
  repositories,
  repositoriesLoaded,
  reviewAllRepositories,
  selectedRepositoryIds,
}: Readonly<{
  overrides: readonly RepositoryModelOverrideInput[];
  drafts?: readonly OverridableRepository[];
  repositories: readonly OverridableRepository[];
  repositoriesLoaded: boolean;
  reviewAllRepositories: boolean;
  selectedRepositoryIds: readonly (number | string)[];
}>): RepositoryModelOverrideItem[] {
  const providerNames = new Map<number | string, string>();
  for (const repository of repositories) {
    const repositoryId = repository.id;
    if (!providerNames.has(repositoryId)) {
      providerNames.set(repositoryId, repository.fullName);
    }
  }
  const selectedIds = new Set(selectedRepositoryIds);
  const listedIds = new Set<number | string>();
  const items: RepositoryModelOverrideItem[] = [];
  const append = (
    repositoryId: number | string,
    savedName: string,
    override: RepositoryModelOverrideInput | null
  ) => {
    if (listedIds.has(repositoryId)) {
      return;
    }
    listedIds.add(repositoryId);
    const available = providerNames.has(repositoryId);
    let availability: RepositoryModelOverrideAvailability = 'unknown';
    if (available) {
      availability = 'available';
    } else if (repositoriesLoaded) {
      availability = 'unavailable';
    } else {
      availability = 'unknown';
    }
    items.push({
      repositoryId,
      // The provider's current name wins so a renamed repository never shows
      // a stale saved name while it is still listed.
      repoFullName: available ? (providerNames.get(repositoryId) ?? savedName) : savedName,
      availability,
      inScope: reviewAllRepositories || selectedIds.has(repositoryId),
      override,
    });
  };
  for (const override of overrides) {
    const repositoryId = override.repositoryId;
    append(repositoryId, override.repoFullName, override);
  }
  for (const draft of drafts) {
    const repositoryId = draft.id;
    append(repositoryId, draft.fullName, null);
  }
  return items;
}

/** Provider repositories that do not yet appear in the overrides list. */
export function addableRepositoryOptions(
  repositories: readonly OverridableRepository[],
  listedRepositoryIds: Iterable<number | string>
): OverridableRepository[] {
  const listedIds = new Set(listedRepositoryIds);
  return repositories.filter(repository => !listedIds.has(repository.id));
}

/**
 * The handlers that edit the per-repository model overrides (the web form's
 * Advanced section). The list is persisted whole, so each edit replaces the
 * stored entry for its repository and leaves every other repository's entry
 * alone. Matching uses strict identity, so numeric and string ids never collide.
 */
export function repositoryModelOverrideHandlers(
  overrides: RepositoryModelOverrideInput[],
  save: (patch: ConfigPatch) => void
) {
  const set = (override: RepositoryModelOverrideInput) => {
    save({
      repositoryModelOverrides: [
        ...overrides.filter(entry => entry.repositoryId !== override.repositoryId),
        override,
      ],
    });
  };
  const remove = (repositoryId: number | string) => {
    save({
      repositoryModelOverrides: overrides.filter(entry => entry.repositoryId !== repositoryId),
    });
  };
  return { set, remove };
}
