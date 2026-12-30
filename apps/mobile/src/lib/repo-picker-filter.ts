import { foldForSearch } from '@/i18n/fold-for-search';

type NamedRepository = { fullName: string; foldedFullName?: string };

/** A repository with the search text the filter compares against, built once. */
export type PreparedRepository<T extends NamedRepository> = T & {
  readonly foldedFullName: string;
};

/**
 * Builds each row's folded search text once, so a query only compares it
 * instead of normalizing the whole repository name again. Callers that keep a
 * catalog across queries prepare it once per catalog rather than per query.
 */
export function prepareRepoPickerOptions<T extends NamedRepository>(
  repositories: readonly T[]
): PreparedRepository<T>[] {
  return repositories.map(repo => ({
    ...repo,
    foldedFullName: repo.foldedFullName ?? foldForSearch(repo.fullName),
  }));
}

/**
 * The rows a repository picker keeps for a query: a case- and diacritic-
 * insensitive substring of the provider's `owner/name`, in the order the caller
 * passed them.
 *
 * A blank query matches every row, so clearing the search field restores the
 * list a reader started from. Filtering decides what is drawn and nothing else:
 * a selection is stored by repository id, so a row the query hides keeps its
 * selection and reappears checked when the query clears.
 */
export function filterRepoPickerOptions<T extends NamedRepository>({
  repositories,
  search,
}: {
  repositories: T[];
  search: string;
}): T[] {
  if (search.trim() === '') {
    return repositories;
  }
  const query = foldForSearch(search).trim();
  if (!query) {
    return repositories;
  }
  return repositories.filter(repo =>
    (repo.foldedFullName ?? foldForSearch(repo.fullName)).includes(query)
  );
}
