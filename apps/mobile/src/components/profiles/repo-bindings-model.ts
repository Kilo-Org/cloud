/**
 * Pure view-model helpers for the repo-profile bindings surface.
 *
 * Ports the web `RepoProfileBindingsDialog` option/merge logic
 * (`apps/web/src/components/cloud-agent/RepoProfileBindingsDialog.tsx:122-147`)
 * and the `RepoPinsSection` per-profile filter
 * (`apps/web/src/components/cloud-agent/ProfilesListDialog.tsx:952-957`) to the
 * phone. No React and no React Native imports: every function is unit-tested
 * directly in `repo-bindings-model.test.ts`.
 */

import { pickReadError } from '@/components/profiles/profile-read-error-view';
import { foldForSearch } from '@/i18n/fold-for-search';
import { toRepositorySelectionKey } from '@/lib/repo-key';
import { filterRepoPickerOptions } from '@/lib/repo-picker-filter';

/** The two providers a binding can name; Bitbucket has no profile bindings. */
export type RepoBindingPlatform = 'github' | 'gitlab';

/** One repository as a picker option, merged from the two provider lists. */
export type RepoOption = Readonly<{
  platform: RepoBindingPlatform;
  fullName: string;
  private: boolean;
  /** `fullName` folded once at construction time for search filtering. */
  foldedFullName?: string;
}>;

/** The provider row shape the merge reads; only the fields the option needs. */
export type RepoSource = Readonly<{ fullName: string; private: boolean }>;

/** The binding row shape `listRepoBindings` returns, structurally. */
export type RepoBindingLike = Readonly<{
  repoFullName: string;
  platform: string;
  profileId: string;
  profileName: string;
}>;

/**
 * Merge the GitHub and GitLab repository lists into one option list, GitHub
 * first — the web dialog's `unifiedRepositories` order.
 */
export function mergeRepositoryOptions(
  github: readonly RepoSource[],
  gitlab: readonly RepoSource[]
): RepoOption[] {
  return [
    ...github.map(repo => ({
      platform: 'github' as const,
      fullName: repo.fullName,
      private: repo.private,
      foldedFullName: foldForSearch(repo.fullName),
    })),
    ...gitlab.map(repo => ({
      platform: 'gitlab' as const,
      fullName: repo.fullName,
      private: repo.private,
      foldedFullName: foldForSearch(repo.fullName),
    })),
  ];
}

/** The stable identity of a picker row: platform plus full name. */
export function repositoryOptionKey(repo: RepoOption): string {
  return toRepositorySelectionKey(repo);
}

/** One provider page as the append-only merge consumes it. */
export type RepoPageSource = Readonly<{ repositories: readonly RepoSource[] }>;

/** One provider page already placed in the accumulated option list. */
export type RepoPageEntry = Readonly<{
  provider: RepoBindingPlatform;
  pageIndex: number;
  source: readonly RepoSource[];
  options: readonly RepoOption[];
}>;

/** The accumulated, append-only provider pages and their flattened options. */
export type RepoPagesState = Readonly<{
  entries: readonly RepoPageEntry[];
  repositories: readonly RepoOption[];
}>;

const EMPTY_REPO_PAGES_STATE: RepoPagesState = { entries: [], repositories: [] };

function repoPageOptions(
  provider: RepoBindingPlatform,
  source: readonly RepoSource[]
): readonly RepoOption[] {
  return provider === 'github'
    ? mergeRepositoryOptions(source, [])
    : mergeRepositoryOptions([], source);
}

function repoPageKey(provider: RepoBindingPlatform, pageIndex: number): string {
  return `${provider}:${pageIndex}`;
}

/**
 * Add newly arrived provider pages to the end of the accumulated option list.
 *
 * Page indices cannot order the rows on their own: when one provider's next page
 * arrives before its sibling's, sorting by `(provider, pageIndex)` on every
 * update inserts the late sibling above rows already on screen. Instead, each
 * provider page is appended once, in page order only among pages that arrive
 * together (GitHub before GitLab), so already rendered rows never move. A page
 * whose data changes in place (a refetch) updates its own rows without
 * reordering the other pages.
 */
export function appendRepositoryPages(
  previous: RepoPagesState | null,
  githubPages: readonly RepoPageSource[] | undefined,
  gitlabPages: readonly RepoPageSource[] | undefined
): RepoPagesState {
  const pagesFor = (provider: RepoBindingPlatform) =>
    provider === 'github' ? githubPages : gitlabPages;

  const seen = new Set<string>();
  const existing: RepoPageEntry[] = [];
  let changed = previous === null;
  for (const entry of previous?.entries ?? []) {
    const source = pagesFor(entry.provider)?.[entry.pageIndex]?.repositories;
    if (source === undefined) {
      changed = true;
    } else {
      seen.add(repoPageKey(entry.provider, entry.pageIndex));
      if (source === entry.source) {
        existing.push(entry);
      } else {
        changed = true;
        existing.push({
          ...entry,
          source,
          options: repoPageOptions(entry.provider, source),
        });
      }
    }
  }

  const appended: RepoPageEntry[] = [];
  const pageCount = Math.max(githubPages?.length ?? 0, gitlabPages?.length ?? 0);
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    for (const provider of ['github', 'gitlab'] as const) {
      const key = repoPageKey(provider, pageIndex);
      const source = pagesFor(provider)?.[pageIndex]?.repositories;
      if (source !== undefined && !seen.has(key)) {
        seen.add(key);
        appended.push({
          provider,
          pageIndex,
          source,
          options: repoPageOptions(provider, source),
        });
      }
    }
  }

  if (previous !== null && !changed && appended.length === 0) {
    return previous;
  }
  const entries = [...existing, ...appended];
  if (entries.length === 0) {
    return EMPTY_REPO_PAGES_STATE;
  }
  const repositories =
    !changed && previous !== null
      ? [...previous.repositories, ...appended.flatMap(entry => entry.options)]
      : entries.flatMap(entry => entry.options);
  return { entries, repositories };
}

/** The page size the picker fetches from the provider listing endpoints. */
export const REPO_PICKER_PAGE_SIZE = 50;

/** Case- and diacritic-insensitive full-name search; a blank query returns every option. */
export function filterRepositoryOptions(
  repositories: readonly RepoOption[],
  query: string
): readonly RepoOption[] {
  return filterRepoPickerOptions({ repositories, search: query });
}

/** The number of pinned repository rows the Overview mounts per page. */
export const PROFILE_REPO_PINS_PAGE_SIZE = 20;

/** The visible subset of pinned rows and whether further rows remain. */
export type VisibleRepoBindings<T> = Readonly<{ visible: readonly T[]; hasMore: boolean }>;

/**
 * The pinned repository rows to mount for the current page. The bindings query
 * is already filtered by `profileId` on the server, so this only takes the
 * visible prefix and never scans the full response; when every binding fits it
 * returns the input array without copying it.
 */
export function visibleRepoBindings<T>(
  bindings: readonly T[],
  visibleCount: number
): VisibleRepoBindings<T> {
  const pageSize = Math.max(0, visibleCount);
  if (pageSize >= bindings.length) {
    return { visible: bindings, hasMore: false };
  }
  return { visible: bindings.slice(0, pageSize), hasMore: true };
}

/** The two-letter provider badge the web dialog renders (`GH`/`GL`). */
export function repoPlatformBadge(platform: string): 'GH' | 'GL' {
  return platform === 'gitlab' ? 'GL' : 'GH';
}

/**
 * The i18n key of the provider's display name, for the accessible name of a row
 * that keeps the badge decorative. An unknown platform reads as GitHub, exactly
 * as {@link repoPlatformBadge} labels it.
 */
export function repoPlatformLabelKey(platform: string): 'common.github' | 'common.gitlab' {
  return platform === 'gitlab' ? 'common.gitlab' : 'common.github';
}

/** One provider's read state, as much as the picker's view gate needs. */
type RepoProviderState = Readonly<{
  isPending: boolean;
  isError: boolean;
  /** Whether the query holds rows from a settled or cached result. */
  hasData?: boolean;
  error: unknown;
}>;

/** The two provider reads that feed the merged repository list. */
export type RepoPickerProviders = Readonly<{
  github: RepoProviderState;
  gitlab: RepoProviderState;
}>;

/** What the picker surface shows for the current provider states. */
type RepoPickerView =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; error: unknown }>
  | Readonly<{ kind: 'list' }>;

/**
 * Whether one provider read has a usable result (even an empty one). A failed
 * background refetch keeps cached data while setting `isError`, so data
 * presence counts as resolved instead of hiding rows the reader can already
 * pick.
 */
function providerSucceeded(state: RepoProviderState): boolean {
  return state.hasData === true || (!state.isPending && !state.isError);
}

/**
 * Choose the picker's top-level view from the two provider reads.
 *
 * Any succeeded provider makes its rows selectable immediately, even while the
 * sibling is still pending or has failed. Loading shows only while no provider
 * has succeeded and at least one is still pending; the full error shows only
 * when no provider has succeeded and every provider has failed, classifying the
 * combined failure with the same terminal-first rule as before.
 */
export function selectRepoPickerView(providers: RepoPickerProviders): RepoPickerView {
  const states = [providers.github, providers.gitlab];
  if (states.some(state => providerSucceeded(state))) {
    return { kind: 'list' };
  }
  if (states.some(state => state.isPending)) {
    return { kind: 'loading' };
  }
  return {
    kind: 'error',
    error: pickReadError(states.map(state => state.error)),
  };
}
