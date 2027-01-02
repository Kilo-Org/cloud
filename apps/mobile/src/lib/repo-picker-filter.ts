import { foldForSearch } from '@/i18n/fold-for-search';

type NamedRepository = { fullName: string; foldedFullName?: string };

/**
 * Prepare a repository snapshot for repeated searches: fold each row's full
 * name once, reuse a `foldedFullName` the caller already computed, and copy
 * each row instead of mutating the input snapshot. The caller can keep the
 * result while only the query changes, so search updates normalize the query
 * alone instead of every repository name.
 */
export function prefoldRepoPickerOptions<T extends NamedRepository>(
  repositories: readonly T[]
): (T & { foldedFullName: string })[] {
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
  repositories: readonly T[];
  search: string;
}): T[] {
  if (search.trim() === '') {
    return repositories as T[];
  }
  const query = foldForSearch(search).trim();
  if (!query) {
    return repositories as T[];
  }
  return repositories.filter(repo =>
    (repo.foldedFullName ?? foldForSearch(repo.fullName)).includes(query)
  );
}
